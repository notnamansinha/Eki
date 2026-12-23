import { rtdb } from "../lib/firebaseAdmin";
import { assertWorkerLeadership, bindWorkerCallback, bindWorkerContext, workerRtdbTransaction, workerGeneration } from "../lib/workerFence";
import { createLiveBusProjectionWriter, projectionRouteKey, type ProjectionChild } from "./liveBusProjectionWriter";
import { createLatestPendingScheduler } from "../lib/latestPendingScheduler";
import { LruCache } from "../lib/lruCache";
import { createPagedLifecycleReplay } from "./pagedLifecycleReplay";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { drainDynamicPromises } from "./tripStateLifecycle";
import { expandPublicBus, packPublicBus } from "../lib/packedBusFix";
import { getInlinePublishStatus, registerInlinePublisher } from "../lib/inlinePublishState";
import { catalogGenerations, pruneDeletedRouteCatalog } from "./routeCatalogPrune";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export { projectionLeafChanges, projectionRouteKey } from "./liveBusProjectionWriter";
const projectionBusKey = (key: string) => `node:${key}`;
const decodeRoute = (key: string) => key.startsWith("route:") ? key.slice(6) : key;
const decodeBus = (key: string) => key.startsWith("node:") ? key.slice(5) : key;
const PUBLIC_FIELDS = [
  "busId", "routeId", "driverId", "sessionId", "lat", "lng", "speed", "heading", "timestamp", "seq",
  "deviceSentAt", "backendReceivedAt", "receivedAt", "status", "deviceState", "signalState", "motionState",
  "tripState", "currentStopIndex", "delayMinutes", "direction", "directionState", "originStopId", "destinationStopId",
  "automaticServicePaused", "automaticServiceState",
  "activeRouteId", "routeVersion", "routeSource", "routeState", "routeDirection", "routeGeometryVersion",
  "routeComputedAt", "routeTrafficState",
  "mapMatchSeq", "mapMatchSampledAt", "mapMatchUpdatedAt", "matchConfidence", "distanceToActiveRoute",
] as const;
const RAW_FIELDS = ["lat", "lng", "speed", "heading", "gpsHdop", "motionState", "seq", "sampledAt"];
const MAX_PUBLIC_STOP_INDEX = 500;
const MATCH_FIELDS = ["lat", "lng", "segmentIndex", "segmentFraction", "alongRouteDistanceM", "distanceToRouteM",
  "headingDifference", "matchConfidence", "seq", "sampledAt", "routeVersion"];
function pick(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(fields.flatMap(field => {
    const item = value[field];
    return (typeof item === "string" && item.length <= 512) || typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item)) ? [[field, item]] : [];
  }));
}

/**
 * Where and as what one live node is published. The automatic return after a
 * ride (#662, `adminOnlyReturn`) is not part of the passenger contract: it goes
 * to `adminBuses`, which database.rules.json lets only an admin read, as the
 * same fields plus `adminOnlyReturn: true`. Every other bus goes to `buses`.
 * Null when the node publishes nothing (retired, invalid identity).
 */
export function projectLiveBus(value: unknown): { child: ProjectionChild; record: Record<string, unknown> } | null {
  const record = contractLiveBus(value);
  if (!record) return null;
  return (value as Record<string, unknown>).adminOnlyReturn === true
    ? { child: "adminBuses", record: { ...record, adminOnlyReturn: true } }
    : { child: "buses", record };
}

/** The passenger contract: null for an admin-only return, which passengers never see. */
export function publicLiveBus(value: unknown): Record<string, unknown> | null {
  const projected = projectLiveBus(value);
  return projected?.child === "buses" ? projected.record : null;
}

/** Explicit public contract: histories, anchors, claims, retry state and worker metadata never escape. */
function contractLiveBus(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const live = value as Record<string, unknown>;
  if (typeof live.retiredAssignmentRevision === "number") return null;
  if (typeof live.busId !== "string" || !SAFE_ID.test(live.busId) ||
      typeof live.routeId !== "string" || !SAFE_ID.test(live.routeId)) return null;
  const output: Record<string, unknown> = pick(live, PUBLIC_FIELDS);
  if (typeof live.lastCompletedSessionId === "string" && SAFE_ID.test(live.lastCompletedSessionId) && typeof live.lastCompletedAt === "number" && Number.isFinite(live.lastCompletedAt) && typeof live.lastCompletedRouteId === "string" && SAFE_ID.test(live.lastCompletedRouteId)) {
    output.lastCompletedSessionId = live.lastCompletedSessionId;
    output.lastCompletedAt = live.lastCompletedAt;
    output.lastCompletedRouteId = live.lastCompletedRouteId;
  }
  // Legacy automatic return activation also carries bounded predecessor proof.
  if (live.automaticTurnaround === true && typeof live.previousSessionId === "string" &&
      SAFE_ID.test(live.previousSessionId) && live.previousSessionId !== live.sessionId) {
    output.automaticTurnaround = true;
    output.previousSessionId = live.previousSessionId;
  }
  // The stop the bus is at, and the stops this ride passed without observing
  // them (a bounded list), published only for the session that recorded them.
  const atStop = live.atStop as { sessionId?: unknown; index?: unknown } | null | undefined;
  if (atStop && typeof live.sessionId === "string" && atStop.sessionId === live.sessionId &&
      Number.isSafeInteger(atStop.index) && Number(atStop.index) >= 0 && Number(atStop.index) < MAX_PUBLIC_STOP_INDEX) {
    output.atStopIndex = Number(atStop.index);
  }
  const unobserved = live.unobservedStops as { sessionId?: unknown; indices?: unknown } | null | undefined;
  if (unobserved && typeof live.sessionId === "string" && unobserved.sessionId === live.sessionId) {
    const raw = Array.isArray(unobserved.indices) ? unobserved.indices
      : unobserved.indices && typeof unobserved.indices === "object" ? Object.values(unobserved.indices) : [];
    const indices = [...new Set(raw.filter((index): index is number =>
      Number.isSafeInteger(index) && Number(index) >= 0 && Number(index) < MAX_PUBLIC_STOP_INDEX))]
      .sort((left, right) => left - right).slice(0, MAX_PUBLIC_STOP_INDEX);
    if (indices.length > 0) output.unobservedStopIndices = indices;
  }
  for (const [field, fields] of [["rawLocation", RAW_FIELDS], ["matchedLocation", MATCH_FIELDS]] as const) {
    const nested = live[field];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const selected = pick(nested as Record<string, unknown>, fields);
      if (Object.keys(selected).length) output[field] = selected;
    }
  }
  return output;
}

/** How long a silent in-service ride stays listed after its last fix. `SILENT_RIDE_RETENTION_MS` in the app's liveBusFreshness.ts is the same rule. */
const SILENT_RIDE_RETENTION_MS = 90 * 60_000;
/** A receipt dates a fix only within this much of its sample. `RECEIPT_LATENESS_MS` in the same app file is the same rule. */
const RECEIPT_LATENESS_MS = 10_000;

/**
 * `active` and `available` count only buses a passenger can follow live now.
 * `inServiceReceipts` is separate: the last fix of every running ride, reporting
 * or silent, so Home can say when a bus whose tracker dropped out was last seen.
 * It has the active receipts' 30 s leases, dated as the app's map dates the
 * bus, so Home and the map drop a silent bus together.
 */
export function routeAvailability(buses: Record<string, Record<string, unknown>>, now = Date.now()) {
  let active = 0; let available = 0; let freshestAt = 0;
  const activeReceipts: number[] = [], availableReceipts: number[] = [], inServiceReceipts: number[] = [];
  for (const stored of Object.values(buses)) {
    // A packed record keeps its timestamps inside `f`.
    const bus = expandPublicBus(stored);
    if (!bus) continue;
    if (bus.tripState === "completed") continue;
    const isRide = bus.status === "active" && typeof bus.sessionId === "string" &&
      (bus.tripState === "pre_departure" || bus.tripState === "in_service");
    const sample = typeof bus.timestamp === "number" ? bus.timestamp : NaN;
    const received = bus.backendReceivedAt;
    const at = typeof received === "number" && Number.isFinite(received) && received - sample >= -10_000 && received - sample <= 60_000 ? received : sample;
    // Paused either way passengers read it (FR-PAS-015): a node recreated after
    // the stale sweep carries the pause only as automaticServiceState.
    const paused = bus.automaticServicePaused === true || bus.automaticServiceState === "paused";
    if (paused || !Number.isFinite(at) || at > now + 10_000) continue;
    const seenAt = at - sample > RECEIPT_LATENESS_MS ? sample : at;
    // In service exactly as the app reads it: a pending direction is not yet a run.
    if (isRide && bus.sessionId !== "" && bus.tripState === "in_service" && bus.directionState !== "pending" &&
        (bus.direction === "forward" || bus.direction === "reverse") && now - seenAt < SILENT_RIDE_RETENTION_MS) {
      inServiceReceipts.push(Math.floor(seenAt / 30_000) * 30_000);
    }
    if (bus.deviceState !== "online" || now - at > 90_000) continue;
    // Conservative 30s leases expire 60–90s after the last fix. Unlike a raw
    // receipt on every fix, this bounds catalog heartbeat writes to 2/min/bus.
    // A durable ride/session alone must never advertise live availability.
    const receipt = Math.floor(at / 30_000) * 30_000;
    if (now - receipt > 90_000) continue;
    if (isRide) { active++; activeReceipts.push(receipt); }
    else { available++; availableReceipts.push(receipt); }
    freshestAt = Math.max(freshestAt, receipt);
  }
  const ascending = (receipts: number[]) => receipts.sort((a, b) => a - b);
  return { active, available, freshestAt, activeReceipts: ascending(activeReceipts), availableReceipts: ascending(availableReceipts), inServiceReceipts: ascending(inServiceReceipts) };
}

export type PublicFormat = "full" | "dual" | "packed";
/** `LIVE_PROJECTION_PUBLIC_FORMAT`: anything but `dual` or `packed` (trimmed, any case) keeps today's record. */
export function parsePublicFormat(value: string | undefined): PublicFormat {
  const normalized = value?.trim().toLowerCase();
  return normalized === "dual" || normalized === "packed" ? normalized : "full";
}
export const DEFAULT_GATE_MS = 400;
const MAX_GATE_MS = 2000;
/** `LIVE_PROJECTION_GATE_MS`: unset or invalid is 400; 0 turns the gate off; larger values stop at 2000 (the app's own match hold is 2 s). */
export function parseGateMs(value: string | undefined): number {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return DEFAULT_GATE_MS;
  return Math.min(Number(text), MAX_GATE_MS);
}
/** The public record in the configured format. `full` is the record itself. */
export function formatPublicBus(live: Record<string, unknown>, format: PublicFormat): Record<string, unknown> {
  if (format === "full") return live;
  const packed = packPublicBus(live);
  return format === "dual" && packed !== live ? { ...live, f: packed.f } : packed;
}

const MIN_HOLD_MATCH_CONFIDENCE = 0.45;
const HOLD_ROUTE_STATES = new Set(["ON_ROUTE", "ON_NEW_ROUTE", "POSSIBLE_OFF_ROUTE"]);
/**
 * The app starts its 2 s `MATCH_PENDING_HOLD_MS` wait when a fix newer than its
 * last match arrives, and restarts it for each newer match, however old that
 * match's sample is. So the age of the last match says little: with a 3 s
 * stopped heartbeat it is already about 3 s. What matters is how many fixes
 * have gone by without a match. The last match may be for the previous fix
 * (the usual case) or the one before (a fix lost on the way, or one the matcher
 * skipped, which the app is still waiting out at 1 Hz); after that the app has
 * given up and shows the raw position, so holding it back would only lag it.
 */
const HOLD_MAX_SEQ_GAP = 2;
/** The app's `SIGNAL_LOST_MS`: a fix this long after the last match is a reconnect, which the app shows raw at once. */
const HOLD_MAX_MATCH_AGE_MS = 30_000;
const isDirection = (value: unknown) => value === "forward" || value === "reverse";
/** The route match of this very fix has landed. */
const matchIsCurrent = (live: Record<string, unknown>) => live.mapMatchSeq === live.seq && live.mapMatchSampledAt === live.timestamp;
/**
 * True only while the app would keep the marker on its last matched point
 * anyway (`match_pending` in the app's marker selection): on route, a direction
 * both sides agree on, a valid earlier match for the current route version, a
 * live signal, and no match yet for this fix. Raw-shown states (off route,
 * direction pending, uncertain signal, a stale or missing match) are never held.
 */
export function gateWouldHold(live: Record<string, unknown>): boolean {
  const matched = live.matchedLocation as Record<string, unknown> | undefined;
  return live.status === "active" && live.deviceState !== "offline" && live.motionState !== "uncertain" &&
    live.tripState !== "completed" &&
    typeof live.seq === "number" && typeof live.timestamp === "number" &&
    HOLD_ROUTE_STATES.has(String(live.routeState)) &&
    isDirection(live.direction) && live.direction === live.routeDirection &&
    !!matched && typeof matched.lat === "number" && typeof matched.lng === "number" &&
    typeof matched.matchConfidence === "number" && matched.matchConfidence >= MIN_HOLD_MATCH_CONFIDENCE &&
    typeof live.routeVersion === "number" && matched.routeVersion === live.routeVersion &&
    typeof matched.seq === "number" && matched.seq < live.seq && live.seq - matched.seq <= HOLD_MAX_SEQ_GAP &&
    typeof matched.sampledAt === "number" && live.timestamp - matched.sampledAt >= 0 && live.timestamp - matched.sampledAt <= HOLD_MAX_MATCH_AGE_MS &&
    !matchIsCurrent(live);
}

/** The first route catalog prune runs this long after the projection starts, once startup recovery has settled. */
export const ROUTE_CATALOG_PRUNE_FIRST_DELAY_MS = 5 * 60_000;
/** Then once an hour, like the abandoned-ride reconciler. */
export const ROUTE_CATALOG_PRUNE_INTERVAL_MS = 60 * 60_000;

let projectionStatus = () => ({ scheduled: 0, processed: 0, coalesced: 0, failed: 0, rejected: 0 });
/** The projection's counters, with the inline-publication counters (`LIVE_PROJECTION_INLINE_PUBLISH`) under `inlinePublish`. */
export function getLiveBusProjectionStatus() { return { ...projectionStatus(), inlinePublish: getInlinePublishStatus() }; }

/** Leader-owned materialization, separate from durable lifecycle FIFO work. */
export function startLiveBusProjection(): () => Promise<void> {
  // Firebase invokes transaction retries from its own async resources. Capture
  // the elected generation here rather than consulting caller context there.
  const generation = workerGeneration();
  const source = rtdb.ref("activeBuses");
  const fingerprints = new LruCache<string, string>(1000);
  const catalogFingerprints = new LruCache<string, string>(1000);
  const registeredRoutes = new LruCache<string, boolean>(1000);
  // Routes this leader pruned from the catalog (issue #577, D6). A recovery
  // pass that listed one before the prune removed it skips it, rather than
  // restoring its node and catalog entry. A bus on the route registers it again.
  const prunedRoutes = new LruCache<string, boolean>(1000);
  // Startup coverage must not wait for a continuously updating fleet to go
  // globally idle. Remember successful publications and only wait for keys
  // whose first publication (or failed recovery) has not settled yet.
  const startupPublished = new LruCache<string, boolean>(1000);
  const startupPending = new Set<string>();
  const counters = { events: 0, skipped: 0, sourceReads: 0, sourceReadBytes: 0, reconstructionReads: 0, reconstructionReadBytes: 0, transactionAttempts: 0, committed: 0, publicBytes: 0, catalogTransactionAttempts: 0, committedCatalogWrites: 0, catalogPublicBytes: 0,
    routeClaims: 0, leafWriteAttempts: 0, leafWrites: 0, leafWriteDenials: 0, leafWriteFallbacks: 0, leafWriteDrifts: 0,
    gateHeld: 0, gateReleasedByMatch: 0, gateReleasedByNewer: 0, gateReleasedByChange: 0, gateTimeouts: 0 };
  const publicFormat = parsePublicFormat(process.env.LIVE_PROJECTION_PUBLIC_FORMAT);
  const gateMs = parseGateMs(process.env.LIVE_PROJECTION_GATE_MS);
  // An unfenced run and LIVE_PROJECTION_WRITE_MODE=transaction keep the
  // whole-node transaction for every publication.
  const writer = createLiveBusProjectionWriter({ generation, counters, isStopped: () => stopped, mode: process.env.LIVE_PROJECTION_WRITE_MODE });
  let stopped = false;
  let initialized = false, readyPublished = false, readinessWrite: Promise<void> | null = null, stopPromise: Promise<void> | null = null;
  const report = (error: unknown) => recordBackgroundFailure("worker.liveProjection", "Public live projection", "[LiveProjection] Materialization/recovery failed:", error);
  /** A per-route FIFO: work for one route runs one item at a time, in order. */
  const routeQueue = () => {
    const tails = new Map<string, Promise<void>>();
    return <T>(routeId: string, work: () => Promise<T>): Promise<T> => {
      const task = (tails.get(routeId) ?? Promise.resolve()).then(work);
      const tail = task.then(() => {}, () => {});
      tails.set(routeId, tail);
      void tail.then(() => { if (tails.get(routeId) === tail) tails.delete(routeId); });
      return task;
    };
  };
  /** One publication at a time per route, so the leader's copy changes in the order its writes land. */
  const inRoute = routeQueue();
  // One recovery pass's work on a route at a time, and never beside that
  // route's catalog prune. Publications do not use it, so recovery (and
  // readiness) never waits for a route whose bus keeps updating. Run beside the
  // prune, a pass that listed a deleted route just before the prune restored
  // its node and catalog entry just after (staging, 2026-12-12).
  const inRecovery = routeQueue();
  // Revisions belong to one publisher generation: catalogGenerations keeps
  // every route's previous lineage when the catalog first advances to a successor.
  async function publishCatalog(routeId: string, view: { buses?: Record<string, Record<string, unknown>>; revision?: number } | null) {
    if (stopped) return;
    assertWorkerLeadership();
    const routeKey = projectionRouteKey(routeId), availability = routeAvailability(view?.buses ?? {});
    const fingerprint = JSON.stringify(availability);
    if (catalogFingerprints.get(routeId) === fingerprint) return;
    const revision = Number(view?.revision ?? 0);
    const catalog = await workerRtdbTransaction(rtdb.ref("liveRouteCatalog"), current => {
      counters.catalogTransactionAttempts++;
      const generations = catalogGenerations(current);
      if (stopped || (generations[routeKey] === generation && Number(current?.revisions?.[routeKey] ?? 0) > revision)) return;
      return { ...current, values: { ...current?.values, [routeKey]: availability }, revisions: { ...current?.revisions, [routeKey]: revision }, generations: { ...generations, [routeKey]: generation } };
    });
    if (catalog.committed) { catalogFingerprints.set(routeId, fingerprint); counters.committedCatalogWrites++; counters.catalogPublicBytes += Buffer.byteLength(JSON.stringify(catalog.snapshot.val()?.values ?? null)); }
  }
  /** True once the leader's copy of this bus is published (or already matched the source). */
  const materialize = async (key: string, routeId: string): Promise<boolean> => {
    if (stopped) return false;
    assertWorkerLeadership();
    const routeKey = projectionRouteKey(routeId), busKey = projectionBusKey(key);
    // Persist discoverability before the view: a crash cannot leave an orphan
    // projection outside the bounded startup/removal reconciliation scan.
    if (!registeredRoutes.get(routeId)) {
      const registered = await workerRtdbTransaction(rtdb.ref("liveRouteCatalog"), current => {
        counters.catalogTransactionAttempts++;
        if (stopped) return;
        if (current?.values?.[routeKey]) return current?._workerGeneration === generation ? undefined : { ...current, generations: catalogGenerations(current) };
        return { ...current, generations: catalogGenerations(current), values: { ...current?.values, [routeKey]: { active: 0, available: 0, freshestAt: 0, activeReceipts: [], availableReceipts: [] } } };
      });
      if (registered.committed) { counters.committedCatalogWrites++; counters.catalogPublicBytes += Buffer.byteLength(JSON.stringify(registered.snapshot.val()?.values ?? null)); }
      if (stopped) return false;
      registeredRoutes.set(routeId, true);
      prunedRoutes.delete(routeId);
    }
    // Replay and queued notifications read current authority, never publish an old captured session.
    counters.sourceReads++;
    const snapshot = await rtdb.ref(`activeBuses/${key}`).once("value");
    counters.sourceReadBytes += Buffer.byteLength(JSON.stringify(snapshot.val()));
    if (stopped) return false;
    const projected = projectLiveBus(snapshot.val());
    const live = projected?.record;
    const value = live?.routeId === routeId && key === `${live.busId}_${routeId}` ? formatPublicBus(live, publicFormat) : null;
    assertWorkerLeadership();
    // The bus leaves the other child in the same write, so it is never under both.
    const publication = await writer.publish(routeId, busKey, value, projected?.child ?? "buses");
    if (stopped || !publication) return false;
    assertWorkerLeadership();
    await publishCatalog(routeId, publication.route);
    return true;
  };
  const scheduler = createLatestPendingScheduler<string, string>(async (key, routeId) => {
    await inRoute(routeId, () => materialize(key, routeId));
    if (!stopped) { startupPublished.set(key, true); startupPending.delete(key); }
  }, (key, error) => {
    startupPublished.delete(key);
    startupPending.delete(key);
    fingerprints.delete(key); replay.request();
    recordBackgroundFailure("worker.liveProjection", "Public live projection", "[LiveProjection] Materialization failed:", error);
  }, () => performance.now(), { maxConcurrent: 2, maxPending: 64, maxQueueAgeMs: 5000 });
  // Publishes one committed fix from a tracker request (LIVE_PROJECTION_INLINE_PUBLISH).
  // It queues behind and ahead of the listener's publications on the same route, so
  // the revision lineage holds and the listener's later pass finds no leaf changes.
  // Only under this generation's fence: an unfenced caller writes nothing.
  const unregisterInline = registerInlinePublisher({
    generation,
    publish: async (key, routeId) => {
      if (stopped || generation <= 0 || workerGeneration() !== generation) return false;
      if (!SAFE_ID.test(routeId) || key !== `${key.slice(0, -(routeId.length + 1))}_${routeId}`) return false;
      return inRoute(routeId, () => materialize(key, routeId));
    },
  });
  const schedule = (key: string, routeId: string) => {
    const busId = key.slice(0, -(routeId.length + 1));
    if (stopped || !SAFE_ID.test(routeId) || !SAFE_ID.test(busId) || key !== `${busId}_${routeId}`) return false;
    const needsStartupPublication = !readyPublished && !startupPublished.get(key);
    const alreadyPending = startupPending.has(key);
    // Enrollment precedes dispatch, including synchronous executor admission.
    if (needsStartupPublication) startupPending.add(key);
    const admitted = scheduler.schedule(key, routeId);
    if (!admitted && !alreadyPending) startupPending.delete(key);
    return admitted;
  };
  type Item = { key: string; routeId: string };
  const replay = createPagedLifecycleReplay<Item>({
    hasCapacity: () => !stopped && scheduler.snapshot().pendingKeys < 32,
    async readPage(cursor, limit) {
      assertWorkerLeadership();
      // A new pass replays every source bus: refresh each route's copy before
      // the first replay compares against it, so this pass repairs it.
      if (!cursor) writer.beginRecoveryPass();
      const position = cursor ? JSON.parse(cursor) : { phase: "live", key: "" };
      if (position.phase === "live") {
        let query = source.orderByKey();
        if (position.key) query = query.startAfter(position.key);
        const page = await query.limitToFirst(limit).once("value");
        const items: Item[] = []; let last = ""; let count = 0;
        page.forEach(child => { count++; last = child.key!; const live = projectLiveBus(child.val())?.record;
          if (live) items.push({ key: child.key!, routeId: live.routeId as string }); });
        return { items, nextCursor: JSON.stringify(count === limit ? { phase: "live", key: last } : { phase: "views", route: "", key: "" }) };
      }
      // Each route's `buses`, then its admin-only `adminBuses` (#662), so an
      // orphan in either child is republished or removed.
      const viewChild: ProjectionChild = position.child === "adminBuses" ? "adminBuses" : "buses";
      let route = position.route as string;
      if (!position.key && viewChild === "buses") {
        let query = rtdb.ref("liveRouteCatalog/values").orderByKey();
        if (route) query = query.startAfter(route);
        const page = await query.limitToFirst(1).once("value");
        route = ""; page.forEach(child => { route = child.key!; });
        if (!route) return { items: [], nextCursor: null };
      }
      if (!SAFE_ID.test(decodeRoute(route))) return { items: [], nextCursor: JSON.stringify({ phase: "views", route, key: "" }) };
      const listed = route, routeId = decodeRoute(listed), canonicalRoute = projectionRouteKey(routeId);
      const nextRoute = JSON.stringify({ phase: "views", route: listed, key: "" });
      return inRecovery(routeId, async () => {
        if (prunedRoutes.get(routeId)) return { items: [], nextCursor: nextRoute };
        let recoveredView: { buses?: Record<string, Record<string, unknown>>; revision?: number } | null = null;
        if (!position.key && viewChild === "buses" && !stopped) {
          // One fixed read per recovery page origin, never per telemetry fix.
          // A destination can disappear within the same generation. Restore its
          // revision lineage above the observed catalog without letting a delayed
          // older publication bypass the ordinary revision fence.
          const floorSnapshot = await rtdb.ref(`liveRouteCatalog/revisions/${canonicalRoute}`).once("value");
          counters.reconstructionReads++;
          counters.reconstructionReadBytes += Buffer.byteLength(JSON.stringify(floorSnapshot.val()));
          if (stopped) return { items: [], nextCursor: null };
          const observed = Number(floorSnapshot.val() ?? 0);
          const floor = Number.isSafeInteger(observed) && observed >= 0 ? observed : 0;
          recoveredView = await writer.restoreLineage(routeId, floor);
        }
        if (stopped) return { items: [], nextCursor: null };
        assertWorkerLeadership();
        let query = rtdb.ref(`publicRouteBuses/${canonicalRoute}/${viewChild}`).orderByKey();
        if (position.key) query = query.startAfter(position.key);
        const page = await query.limitToFirst(limit).once("value");
        const items: Item[] = []; let last = ""; page.forEach(child => { last = child.key!; items.push({ key: decodeBus(child.key!), routeId }); });
        if (!stopped && !position.key && viewChild === "buses" && items.length === 0) {
          // The restored tombstone carries the canonical catalog lineage even
          // when there is no bus task to dispatch.
          await publishCatalog(routeId, recoveredView);
        }
        // A full page continues this child; then `adminBuses` of the same route; then the next route.
        const next = items.length === limit ? { phase: "views", route: listed, child: viewChild, key: last }
          : viewChild === "buses" ? { phase: "views", route: listed, child: "adminBuses", key: "" } : null;
        return { items, nextCursor: next ? JSON.stringify(next) : nextRoute };
      });
    },
    admit: item => schedule(item.key, item.routeId),
    onError: error => recordBackgroundFailure("worker.liveProjectionReplay", "Public view recovery", "[LiveProjection] Recovery failed:", error),
  });
  /**
   * A raw-telemetry publication held for the route match of the same fix. The
   * match runs after the tracker is answered, so most fixes would otherwise
   * publish twice. Nothing is published for the held fix until it is released.
   */
  const gates = new Map<string, { routeId: string; seq: unknown; fingerprint: string; timer: ReturnType<typeof setTimeout> }>();
  const dropGate = (key: string) => {
    const gate = gates.get(key);
    if (gate) { clearTimeout(gate.timer); gates.delete(key); }
    return gate;
  };
  const publishNow = (key: string, routeId: string, fingerprint: string) => {
    if (schedule(key, routeId)) fingerprints.set(key, fingerprint); else replay.request();
  };
  const receive = bindWorkerCallback((snapshot: import("firebase-admin/database").DataSnapshot) => {
    counters.events++;
    // An admin-only return projects too (to adminBuses), so it never reaches
    // the replay request below on every fix and holds readiness back (#662).
    const raw = snapshot.val(); const live = projectLiveBus(raw)?.record; const key = snapshot.key;
    if (key && !live && typeof raw?.retiredAssignmentRevision === "number" &&
        typeof raw.routeId === "string" && key === `${raw.busId}_${raw.routeId}`) {
      dropGate(key);
      fingerprints.delete(key);
      if (!schedule(key, raw.routeId)) replay.request();
      return;
    }
    if (!key || !live) { if (key) dropGate(key); replay.request(); return; }
    const fingerprint = JSON.stringify(live);
    const held = gates.get(key);
    // Only a change to the public record moves a held fix.
    if (held?.fingerprint === fingerprint) { counters.skipped++; return; }
    if (!held && fingerprints.get(key) === fingerprint) { counters.skipped++; return; }
    if (held) {
      dropGate(key);
      if (matchIsCurrent(live)) counters.gateReleasedByMatch++;
      else if (live.seq !== held.seq) counters.gateReleasedByNewer++;
      else counters.gateReleasedByChange++;
      // The publication reads the source when it runs, so it carries this event too.
      publishNow(key, live.routeId as string, fingerprint);
      return;
    }
    if (gateMs > 0 && gateWouldHold(live)) {
      const routeId = live.routeId as string;
      const gateTimer = setTimeout(bindWorkerCallback(() => {
        const gate = dropGate(key);
        if (!gate || stopped) return;
        counters.gateTimeouts++;
        publishNow(key, gate.routeId, gate.fingerprint);
      }), gateMs);
      gateTimer.unref();
      gates.set(key, { routeId, seq: live.seq, fingerprint, timer: gateTimer });
      counters.gateHeld++;
      return;
    }
    publishNow(key, live.routeId as string, fingerprint);
  });
  const removed = bindWorkerCallback((snapshot: import("firebase-admin/database").DataSnapshot) => {
    const live = projectLiveBus(snapshot.val())?.record;
    if (snapshot.key) dropGate(snapshot.key);
    if (snapshot.key && live) { fingerprints.delete(snapshot.key); if (!schedule(snapshot.key, live.routeId as string)) replay.request(); }
  });
  const fail = bindWorkerCallback(() => replay.request());
  source.on("child_added", receive, fail); source.on("child_changed", receive, fail); source.on("child_removed", removed, fail);
  projectionStatus = () => ({ ...scheduler.snapshot(), ...counters, writeMode: writer.writeMode(), publicFormat, gateMs });
  replay.request();
  function publishReadiness(ready: boolean) {
    if (stopped || readinessWrite) return;
    const writing = Promise.resolve().then(() => {
      if (stopped) return null;
      return workerRtdbTransaction(rtdb.ref("clientProjectionStatus"), () => {
      if (stopped) return;
      const recovery = replay.snapshot();
      if (ready && (startupPending.size || recovery.requested || recovery.inFlight)) return;
      return { public: { schemaVersion: publicFormat === "packed" ? 2 : 1, ready } };
      });
    }).then(result => { if (result?.committed && !stopped) { initialized = true; readyPublished = ready; } }).catch(report).finally(() => { if (readinessWrite === writing) readinessWrite = null; });
    readinessWrite = writing;
  }
  publishReadiness(false);
  const timer = setInterval(bindWorkerContext(() => {
    if (stopped) return;
    if (!initialized) { publishReadiness(false); return; }
    void replay.tick().then(() => {
      const recovery = replay.snapshot();
      if (!readyPublished && !stopped && !startupPending.size && !recovery.requested && !recovery.inFlight) publishReadiness(true);
    }).catch(report);
  }), 1000); timer.unref();
  const recover = setInterval(() => replay.request(), 60_000); recover.unref();
  // Catalog entries of routes deleted in Firestore (issue #577, D6). Each
  // route is pruned in its publication and recovery queues, and the publisher
  // then forgets the route, so a route created again under the same ID
  // registers afresh and a recovery pass queued behind the prune skips it.
  let pruning: Promise<void> | null = null;
  const pruneCatalog = bindWorkerContext(() => {
    if (stopped || pruning) return;
    const run = pruneDeletedRouteCatalog({
      inRoute: (routeId, work) => inRoute(routeId, () => inRecovery(routeId, work)), isStopped: () => stopped,
      onPruned: routeId => { registeredRoutes.delete(routeId); catalogFingerprints.delete(routeId); writer.forgetRoute(routeId); prunedRoutes.set(routeId, true); },
    }).then(summary => {
      if (summary.missingRouteIds.length) console.log("[LiveProjection] Route catalog prune", summary);
    }).catch(error => recordBackgroundFailure("worker.routeCatalogPrune", "Route catalog prune", "[LiveProjection] Route catalog prune failed:", error))
      .finally(() => { if (pruning === run) pruning = null; });
    pruning = run;
  });
  const pruneFirst = setTimeout(pruneCatalog, ROUTE_CATALOG_PRUNE_FIRST_DELAY_MS); pruneFirst.unref();
  const pruneTimer = setInterval(pruneCatalog, ROUTE_CATALOG_PRUNE_INTERVAL_MS); pruneTimer.unref();
  return bindWorkerContext(() => {
    if (stopPromise) return stopPromise;
    stopped = true; unregisterInline(); for (const key of [...gates.keys()]) dropGate(key); clearInterval(timer); clearInterval(recover); clearTimeout(pruneFirst); clearInterval(pruneTimer); replay.stop();
    source.off("child_added", receive); source.off("child_changed", receive); source.off("child_removed", removed);
    let drained = false;
    const draining = scheduler.drain().then(() => { drained = true; });
    stopPromise = drainDynamicPromises(() => [...(!drained ? [draining] : []), ...(replay.pending() ? [replay.pending()!] : []), ...(readinessWrite ? [readinessWrite] : []), ...(pruning ? [pruning] : [])], Date.now() + 8000).then(() => {});
    return stopPromise;
  });
}
