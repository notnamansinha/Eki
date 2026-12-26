import { endpointSnapshotVersion } from "../lib/endpointSnapshotVersion";
import { geometryPublicationIsFresh } from "./rtdbRetention";
import { createHash, randomBytes } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db, rtdb } from "../lib/firebaseAdmin";
import {
  computeRouteGeometry,
  LIVE_REROUTE_TIMEOUT_MS,
} from "../lib/googleMaps";
import {
  decodePolyline,
  type LatLng,
} from "../lib/polylineUtils";
import {
  normalizeRideDirection,
  type RideDirection,
  stopsInRideDirection,
} from "../lib/rideDirection";
import { inferRideDirectionFromTelemetry, isAdminOnlyDirection } from "../lib/automaticRideDirection";
import { rideSilenceSince } from "./abandonedRideReconciliationLogic";
import { haversineMeters } from "../lib/geo";
import { departureSamples, inferDepartureDirection } from "./departureDirection";
import { advanceRouteTravel, newRouteTravel, UNHEARD_START_MS, type RouteTravel } from "./routeTravel";
import {
  adaptiveGnssErrorMeters,
  GNSS_HDOP_MAX,
  TELEMETRY_REACQUIRE_AFTER_MS,
} from "../lib/telemetryMotion";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import {
  hasLiveRouteContext,
  withoutLiveRouteContext,
} from "../lib/liveRouteContext";
import { createLatestPendingScheduler } from "../lib/latestPendingScheduler";
import { WorkCapacityError, WorkQueueExpired } from "../lib/boundedKeyedExecutor";
import { LruCache } from "../lib/lruCache";
import { settleTogether } from "../lib/reconciliationPages";
import { invalidateRouteGeometryRead } from "./routeGeometryReads";
import { subscribeRouteCatalog } from "./routeCatalogWatcher";
import { routeGeometrySignature } from "../lib/routeGeometrySignature";
import { readBooleanEnv } from "../lib/booleanEnv";
import {
  decideRerouteClaim,
  getRerouteGuardStatus,
  guardAfterSuccessfulReroute,
  guardAfterTerminusReached,
  readRerouteGuardConfig,
  recordPassedStopsSkipped,
  recordRerouteCapReached,
  recordRerouteHeld,
  recordRoutesCall,
  rerouteHoldLastsLeg,
  rerouteLegKey,
  terminusHoldsReroute,
  withinTerminusRadius,
  type RerouteGuardConfig,
  type RerouteHeldReason,
} from "../lib/rerouteGuard";
import { STOP_ARRIVAL_GEOFENCE_M } from "./tripStateReducer";
import { routeDocumentVersion, routeGeometryVersion } from "../lib/routeSaveContract";
import { readRerouteRetry, rerouteBackoffMs, RerouteProviderCircuit } from "./rerouteRetry";
import type { DeviceAssignment } from "./deviceTelemetryService";
import type { TelemetryPayload } from "./telemetryPayload";
import {
  evaluateRouteAdherence,
  matchRoutePosition,
  ROUTE_MATCH_DISTANCE_M,
  trajectoryHeading,
  plausibleProgressBound,
  PLAUSIBLE_PROGRESS_MAX_ANCHOR_AGE_MS,
  type PreviousRouteMatch,
  type RouteAdherenceState,
  type RouteMatch,
} from "./routeMatching";

const ROUTE_CACHE_MS = 5 * 60_000;
const rerouteProviderCircuit = new RerouteProviderCircuit();
const MATCHED_POSITION_CONFIDENCE = 0.45;
const MAX_ENCODED_POLYLINE_LENGTH = 500_000;

/** GNSS heading is noise while stationary; send it to the provider only when moving. */
function movingHeading(sample: TelemetryPayload): number | undefined {
  return sample.speed >= 3 && sample.motionState === "moving" && Number.isFinite(sample.heading)
    ? sample.heading
    : undefined;
}

interface RouteStop extends LatLng {
  id: string;
}

interface StoredRoute {
  forwardPolyline: string;
  reversePolyline: string;
  forwardCoordinates: LatLng[];
  reverseCoordinates: LatLng[];
  stops: RouteStop[];
  endpointVersion: string;
  geometryVersion: number;
  configVersion: number;
  geometrySignature: string;
  cacheGeneration: number;
  returnTripPassengerVisible: boolean;
}

interface RouteCacheEntry {
  expiresAt: number;
  value: StoredRoute | null;
  signature: string;
}

interface LiveMatchedLocation extends LatLng {
  segmentIndex: number;
  alongRouteDistanceM: number;
  sampledAt: number;
  routeVersion: number;
  speed?: number;
  /** Written from a GNSS-loss (uncertain) fix: shown, never a progress anchor. */
  uncertain?: true;
}

const routeCache = new LruCache<string, RouteCacheEntry>(1_000);
const routeLoads = new Map<string, Promise<StoredRoute | null>>();
let generationSequence = 0;
// Unique generations do not revive old callbacks after tombstone/cache eviction.
const routeCacheGenerations = new LruCache<string, number>(1_000, routeId => {
  routeCache.delete(routeId); routeLoads.delete(routeId);
});
function routeGeneration(routeId: string): number {
  let generation = routeCacheGenerations.get(routeId);
  if (generation === undefined) { generation = ++generationSequence; routeCacheGenerations.set(routeId, generation); }
  return generation;
}
interface RouteProcessingTask {
  assignment: DeviceAssignment;
  sample: TelemetryPayload;
}

function validLatLng(value: unknown): value is LatLng {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.lat === "number" &&
    Number.isFinite(candidate.lat) &&
    candidate.lat >= -90 &&
    candidate.lat <= 90 &&
    typeof candidate.lng === "number" &&
    Number.isFinite(candidate.lng) &&
    candidate.lng >= -180 &&
    candidate.lng <= 180
  );
}

function parseStops(value: unknown): RouteStop[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!validLatLng(candidate)) return [];
    const id = (candidate as { id?: unknown }).id;
    return typeof id === "string" && id.length > 0
      ? [{ id, lat: candidate.lat, lng: candidate.lng }]
      : [];
  });
}

function decodeStoredPolyline(value: unknown): { encoded: string; path: LatLng[] } | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ENCODED_POLYLINE_LENGTH
  ) {
    return null;
  }
  try {
    const path = decodePolyline(value);
    return path.length >= 2 ? { encoded: value, path } : null;
  } catch {
    return null;
  }
}

function catalogEntry(data: Record<string, unknown> | undefined, cacheGeneration: number): RouteCacheEntry {
  const stops = parseStops(data?.stops);
  const forward = decodeStoredPolyline(data?.forwardPolyline ?? data?.polyline);
  const reverse = decodeStoredPolyline(data?.reversePolyline);
  const configVersion = routeDocumentVersion(data), geometryVersion = routeGeometryVersion(data);
  const geometrySignature = routeGeometrySignature(stops);
  const signature = createHash("sha256").update(JSON.stringify([Boolean(data), configVersion, geometryVersion, geometrySignature, forward?.encoded ?? null, reverse?.encoded ?? null, data?.returnTripPassengerVisible === true])).digest("hex");
  return { signature, expiresAt: performance.now() + ROUTE_CACHE_MS,
    value: forward && reverse && stops.length >= 2 ? {
      forwardPolyline: forward.encoded, reversePolyline: reverse.encoded,
      forwardCoordinates: forward.path, reverseCoordinates: reverse.path,
      stops, endpointVersion: endpointSnapshotVersion(stops)!, geometryVersion, configVersion, geometrySignature, cacheGeneration,
      returnTripPassengerVisible: data?.returnTripPassengerVisible === true,
    } : null };
}
/** Read-only route data. Legacy repair belongs to explicit authorized admin work. */
async function loadStoredRoute(routeId: string): Promise<StoredRoute | null> {
  const cached = routeCache.get(routeId);
  // While a route listener is current it keeps every entry up to date, so the
  // 5-min freshness read runs only without one (issue #596).
  if (cached && (catalogWatcherCurrent() || cached.expiresAt > performance.now())) return cached.value;
  const pending = routeLoads.get(routeId);
  if (pending) return pending;
  const generation = routeGeneration(routeId);
  const load = (async () => {
    const snapshot = await db.collection("routes").doc(routeId).get();
    if (!telemetryRouteSnapshotIsCurrent(routeId, generation)) return null;
    let entry = catalogEntry(snapshot.exists ? snapshot.data() : undefined, generation);
    // Freshness reads also invalidate changed data when the watcher missed an edit.
    if (cached && cached.signature !== entry.signature) {
      invalidateTelemetryRoute(routeId);
      entry = catalogEntry(snapshot.exists ? snapshot.data() : undefined, routeGeneration(routeId));
    }
    routeCache.set(routeId, entry);
    return entry.value;
  })().finally(() => { if (routeLoads.get(routeId) === load) routeLoads.delete(routeId); });
  routeLoads.set(routeId, load);
  return load;
}

/** Invalidate matcher data and make already-running work fail its version guard. */
export function invalidateTelemetryRoute(routeId: string): void {
  invalidateRouteGeometryRead(routeId);
  routeCacheGenerations.set(routeId, ++generationSequence);
  routeCache.delete(routeId);
  routeLoads.delete(routeId);
}

export function telemetryRouteSnapshotIsCurrent(
  routeId: string,
  cacheGeneration: number,
): boolean {
  return (routeCacheGenerations.get(routeId) ?? 0) === cacheGeneration;
}

// Subscriptions whose route listener has delivered a snapshot and has not
// failed or stopped since. While one is current, entries do not expire: every
// edit reaches the cache through the listener (issue #596).
const currentCatalogWatchers = new Set<object>();
function catalogWatcherCurrent(): boolean { return currentCatalogWatchers.size > 0; }

/**
 * Watch route documents on every API replica so edits invalidate local matcher
 * caches even when another replica accepted the admin request. The Firestore
 * listener is shared with the trip-state engine (`routeCatalogWatcher.ts`),
 * which also owns the reconnect backoff.
 */
export function startTelemetryRouteWatcher(): () => void {
  const token = {};
  let stopped = false;
  const invalidateCatalog = () => {
    invalidateRouteGeometryRead();
    for (const id of new Set([...routeCache].map(([key]) => key).concat([...routeLoads.keys()]))) invalidateTelemetryRoute(id);
  };

  const unsubscribe = subscribeRouteCatalog({
    snapshot: (snapshot, initial) => {
      if (stopped) return;
      if (initial) {
        const present = new Set(snapshot.docs.map(doc => doc.id));
        // Pending point reads too: one that read a route this snapshot omits must not cache it.
        const known = new Set(routeLoads.keys());
        for (const [id] of routeCache) known.add(id);
        for (const id of known) if (!present.has(id)) invalidateTelemetryRoute(id);
      }
      for (const change of snapshot.docChanges()) {
        const id = change.doc.id;
        invalidateTelemetryRoute(id);
        routeCache.set(id, catalogEntry(change.type === "removed" ? undefined : change.doc.data(), routeGeneration(id)));
      }
      currentCatalogWatchers.add(token);
    },
    error: () => {
      if (stopped) return;
      currentCatalogWatchers.delete(token);
      invalidateCatalog();
      console.warn("[Routes] Catalog watcher failed; freshness reads are required.");
    },
  });

  return () => {
    if (stopped) return;
    stopped = true;
    currentCatalogWatchers.delete(token);
    invalidateCatalog();
    unsubscribe();
  };
}

function validRouteState(value: unknown): RouteAdherenceState | undefined {
  return value === "ON_ROUTE" ||
    value === "POSSIBLE_OFF_ROUTE" ||
    value === "OFF_ROUTE" ||
    value === "REROUTING" ||
    value === "ON_NEW_ROUTE"
    ? value
    : undefined;
}

/**
 * A live reroute finishes within the provider timeout. A claim older than this
 * was lost (replica restart or failed release write), so it must not suppress
 * every later reroute; a late result still fails its request-ID guard.
 */
const STRANDED_REROUTE_AFTER_MS = 60_000;
function adherencePreviousState(live: Record<string, unknown>, now: number): RouteAdherenceState | undefined {
  const state = validRouteState(live.routeState);
  if (state !== "REROUTING") return state;
  const startedAt = Number(live.lastRerouteAttemptAt);
  return Number.isFinite(startedAt) && now - startedAt <= STRANDED_REROUTE_AFTER_MS ? state : "OFF_ROUTE";
}

export function previousMatch(
  value: unknown,
  routeVersion: number,
  currentTimestamp: number,
): PreviousRouteMatch | null {
  if (!value || typeof value !== "object") return null;
  const match = value as Partial<LiveMatchedLocation>;
  return Number.isInteger(match.segmentIndex) &&
    Number.isFinite(match.alongRouteDistanceM) &&
    match.routeVersion === routeVersion &&
    Number.isFinite(match.sampledAt) &&
    Number(match.sampledAt) <= currentTimestamp &&
    currentTimestamp - Number(match.sampledAt) <= TELEMETRY_REACQUIRE_AFTER_MS
    ? {
        segmentIndex: Number(match.segmentIndex),
        alongRouteDistanceM: Number(match.alongRouteDistanceM),
      }
    : null;
}

/**
 * Readings this far apart along the route but this close in space are two legs
 * (either side of a turnaround or loop), not one leg read twice.
 */
const COMPETING_LEG_EXTRA_M = 10;

/** Speed recorded with the previous match; 0 for a record written before speeds were kept. */
export function previousMatchSpeedKmh(value: unknown): number {
  const speed = Number((value as Partial<LiveMatchedLocation> | null | undefined)?.speed);
  return Number.isFinite(speed) && speed > 0 ? speed : 0;
}

export function telemetryIsCurrent(
  live: Record<string, unknown> | null,
  sample: TelemetryPayload,
): boolean {
  return live?.timestamp === sample.timestamp && live?.seq === sample.seq;
}

export function nextMatchedTelemetryValue(
  current: Record<string, unknown> | null,
  sample: TelemetryPayload,
  matchedUpdate: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return telemetryIsCurrent(current, sample)
    ? { ...current, ...matchedUpdate }
    : undefined;
}

function resolvedDirection(value: unknown): RideDirection | null {
  return normalizeRideDirection(value);
}

export function telemetryRouteContextIsCurrent(
  live: Record<string, unknown> | null,
  sample: TelemetryPayload,
  expected: { direction: RideDirection; routeSessionId: string },
): boolean {
  const routeSessionId = typeof live?.sessionId === "string"
    ? live.sessionId
    : "device-only";
  return telemetryIsCurrent(live, sample) &&
    resolvedDirection(live?.direction) === expected.direction &&
    routeSessionId === expected.routeSessionId;
}

/**
 * Only telemetry-resolved, session-bound directions need the one-time
 * Firestore projection repair. Directions created by the shift endpoint are
 * already persisted atomically and therefore have no explicit false marker.
 */
export function directionProjectionNeedsSync(
  live: Record<string, unknown>,
): boolean {
  return live.directionFirestoreSynced === false &&
    typeof live.sessionId === "string" &&
    typeof live.driverId === "string";
}

function directionResolutionIsEligible(
  live: Record<string, unknown>,
  assignment: DeviceAssignment,
): boolean {
  if (
    live.busId !== assignment.busId ||
    live.routeId !== assignment.routeId ||
    live.tripState === "completed" ||
    (typeof live.sessionId === "string" && resolvedDirection(live.direction)) ||
    // The leader first decides whether a ride waking from a long silence was
    // abandoned; a direction write would refresh its session activity.
    rideSilenceSince(live) !== null
  ) {
    return false;
  }
  // A device-only node is eligible. A session-bound node remains eligible
  // only before departure, so an active ride can never have its direction
  // changed by later endpoint telemetry.
  return typeof live.sessionId !== "string" ||
    (live.status === "active" && live.tripState === "pre_departure");
}

async function persistResolvedSessionDirection(
  assignment: DeviceAssignment,
  live: Record<string, unknown>,
  route: StoredRoute,
  direction: RideDirection,
): Promise<boolean> {
  if (typeof live.sessionId !== "string" || typeof live.driverId !== "string") return false;
  const sessionRef = db.collection("ride_sessions").doc(live.sessionId);
  const lockRef = db.collection("_active_bus_locks").doc(assignment.busId);
  const stops = stopsInRideDirection(route.stops, direction);
  const origin = stops[0];
  const destination = stops.at(-1);
  if (!origin || !destination) return false;

  const persisted = await db.runTransaction(async (transaction) => {
    const [session, lock, currentRoute] = await settleTogether([
      transaction.get(sessionRef), transaction.get(lockRef), transaction.get(db.collection("routes").doc(assignment.routeId)),
    ]);
    const currentRouteData = currentRoute.data();
    if (!currentRoute.exists || !telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration) ||
        routeDocumentVersion(currentRouteData) !== route.configVersion || routeGeometryVersion(currentRouteData) !== route.geometryVersion ||
        routeGeometrySignature(parseStops(currentRouteData?.stops)) !== route.geometrySignature) return false;
    const sessionData = session.data();
    const sessionDirection = resolvedDirection(sessionData?.direction);
    if (
      !session.exists ||
      lock.data()?.sessionId !== live.sessionId ||
      sessionData?.busId !== assignment.busId ||
      sessionData?.routeId !== assignment.routeId ||
      sessionData?.driverId !== live.driverId ||
      (sessionData?.status !== "pending" &&
        sessionData?.status !== "armed" &&
        sessionData?.status !== "active") ||
      (sessionDirection && sessionDirection !== direction)
    ) {
      return false;
    }
    const lockData = lock.data();
    // A known direction before departure is `armed` (RIDE_SESSION_CONTRACT §3),
    // so origin passengers can board and the operator can chat while the bus
    // waits. Only the trip state engine makes a ride `active`, on departure,
    // where it records startTime and activatedAt.
    const arm = sessionData?.status === "pending";
    const alreadySynchronized =
      !arm &&
      sessionDirection === direction &&
      sessionData?.directionState === "resolved" &&
      sessionData?.directionEndpointVersion === route.endpointVersion &&
      sessionData?.originStopId === origin.id &&
      sessionData?.destinationStopId === destination.id &&
      (sessionData?.adminOnlyReturn === true) === (live.adminOnlyReturn === true) &&
      lockData?.direction === direction;
    if (alreadySynchronized) return true;
    transaction.set(sessionRef, {
      ...(arm ? { status: "armed" } : {}),
      direction,
      directionState: "resolved",
      directionEndpointVersion: route.endpointVersion,
      // The node's resolution source describes this session's direction only
      // when this write gives the session its direction; a session started
      // with a direction did not get it from telemetry, and the node may still
      // carry an earlier ride's source.
      ...(!sessionDirection && typeof live.directionResolutionSource === "string"
        ? { directionResolutionSource: live.directionResolutionSource }
        : {}),
      adminOnlyReturn: live.adminOnlyReturn === true,
      originStopId: origin.id,
      destinationStopId: destination.id,
      ...(sessionData?.directionResolvedAt == null
        ? { directionResolvedAt: FieldValue.serverTimestamp() }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.set(lockRef, {
      direction,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return true;
  });
  return persisted;
}

async function markDirectionProjectionSynchronized(
  assignment: DeviceAssignment,
  live: Record<string, unknown>,
  route: StoredRoute,
  direction: RideDirection,
): Promise<void> {
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
    // An empty local SDK cache must retry against the authoritative server value.
    if (current === null) return null;
    const currentLive = current as Record<string, unknown> | null;
    if (
      !currentLive || !telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration) ||
      currentLive.sessionId !== live.sessionId ||
      resolvedDirection(currentLive.direction) !== direction ||
      currentLive.directionEndpointVersion !== route.endpointVersion ||
      currentLive.directionFirestoreSynced !== false
    ) {
      return;
    }
    return { ...currentLive, directionFirestoreSynced: true };
  }, undefined, false);
}

/** Undo only our still-provisional projection after a definitive durable refusal. */
async function resetRefusedDirection(assignment: DeviceAssignment, live: Record<string, unknown>, sample: TelemetryPayload): Promise<void> {
  await rtdb.ref(`activeBuses/${assignment.busId}_${assignment.routeId}`).transaction(current => {
    if (current === null) return null;
    if (!telemetryIsCurrent(current, sample) || current.sessionId !== live.sessionId ||
        current.directionEndpointVersion !== live.directionEndpointVersion || current.direction !== live.direction ||
        current.directionFirestoreSynced !== false || current.tripState !== "pre_departure") return;
    return { ...withoutLiveRouteContext(current, { preserveVersion: true }), direction: null, directionState: "pending", directionEndpointVersion: null,
      adminOnlyReturn: false, originStopId: null, destinationStopId: null, directionResolvedAt: null };
  }, undefined, false);
}

/** Movement along the route per live ride; lost with the process, and rebuilt from the next fixes. */
const routeTravels = new LruCache<string, { ride: string; travel: RouteTravel }>(1_000);

/** The direction this fix proves by the bus's own movement along its route, or null (`routeTravel.ts`). */
function provenTravel(nodeKey: string, live: Record<string, unknown>, route: StoredRoute): RideDirection | null {
  const point = { lat: Number(live.lat), lng: Number(live.lng) };
  if (!validLatLng(point) || live.motionState === "uncertain" || typeof live.gpsHdop !== "number" ||
      !(live.gpsHdop >= 0 && live.gpsHdop <= 4) || !Number.isFinite(Number(live.timestamp))) return null;
  // Each phase counts its own movement: a ride opened while the bus still drove
  // to the first stop must not hold that approach against the service itself.
  const ride = JSON.stringify([live.sessionId ?? null, live.direction ?? null, live.tripState === "in_service",
    route.geometrySignature, route.geometryVersion]);
  let entry = routeTravels.get(nodeKey);
  if (entry?.ride !== ride) routeTravels.set(nodeKey, entry = { ride, travel: newRouteTravel() });
  // The stop before the next one is behind a forward ride for good, unless an outage only presumed it passed.
  const reached = live.direction === "forward" && live.tripState === "in_service" && !live.gnssGap &&
    Number.isInteger(live.currentStopIndex) ? route.stops[Number(live.currentStopIndex) - 1] : undefined;
  return advanceRouteTravel(entry.travel, { ...point, timestamp: Number(live.timestamp) },
    { forward: route.forwardCoordinates, reverse: route.reverseCoordinates }, reached);
}

/**
 * Marks a ride whose bus has proved to drive the other way, so the trip state
 * engine completes it:
 * - a passenger ride driven backwards has been to the last stop while the
 *   tracker was off, or turned back before it. Either way the service is over;
 * - an admin-only return driven forwards has been to the first stop unheard,
 *   and would hide the service that is now running from passengers.
 */
async function markTurnedBack(
  nodeKey: string,
  live: Record<string, unknown>,
  sample: TelemetryPayload,
  travelled: RideDirection,
): Promise<boolean> {
  if (live.tripState !== "in_service" || typeof live.sessionId !== "string" || live.direction === travelled ||
      (live.direction !== "forward" && !(live.direction === "reverse" && live.adminOnlyReturn === true))) return false;
  const marked = await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
    // An empty local SDK cache must retry against the authoritative server value.
    if (current === null) return null;
    const node = current as Record<string, unknown>;
    if (node.sessionId !== live.sessionId || node.direction !== live.direction || node.tripState !== "in_service") return;
    return { ...node, turnedBack: { sessionId: live.sessionId, at: sample.timestamp } };
  }, undefined, false);
  return marked.committed;
}

async function resolvePendingDirection(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
  route: StoredRoute,
  travelled: RideDirection | null,
): Promise<{ live: Record<string, unknown>; direction: RideDirection | null } | null> {
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  const now = Date.now();
  const transaction = await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
    // An empty local SDK cache must retry against the authoritative server value.
    if (current === null) return null;
    const live = current as Record<string, unknown> | null;
    if (!live || !telemetryIsCurrent(live, sample) || !telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration)) return;
    const existingDirection = resolvedDirection(live.direction);
    if (existingDirection && typeof live.sessionId === "string") return;
    if (!directionResolutionIsEligible(live, assignment)) return;
    const reliableMoving = live.motionState === "moving" && typeof live.gpsHdop === "number" && Number.isFinite(live.gpsHdop) &&
      live.gpsHdop >= 0 && live.gpsHdop <= 4 && now - Number(live.timestamp) <= 60_000 && Number(live.timestamp) <= now + 10_000;
    const point = { lat: Number(live.lat), lng: Number(live.lng) };
    const nearRoad = reliableMoving && [route.forwardCoordinates, route.reverseCoordinates].some(path => {
      const match = matchRoutePosition(point, path);
      return match && !match.isAmbiguous && match.distanceToRouteM <= 15;
    });
    const pendingDeparture = departureSamples(live.pendingDeparture,
      JSON.stringify([assignment.busId, assignment.routeId, live.sessionId ?? null, route.configVersion, route.geometrySignature]),
      { ...point, timestamp: Number(live.timestamp) }, Boolean(nearRoad));
    const endpointDirection = inferRideDirectionFromTelemetry(route.stops, {
      now,
      timestamp: Number(live.timestamp),
      motionState: live.motionState,
      gpsHdop: live.gpsHdop,
      position: { lat: Number(live.lat), lng: Number(live.lng) },
    });
    const departed = endpointDirection ?? inferDepartureDirection({ samples: pendingDeparture.samples, stops: route.stops,
      forwardPath: route.forwardCoordinates, reversePath: route.reverseCoordinates, now });
    // The endpoints decide where they can. A ride first heard between them
    // would otherwise stay pending for its whole length.
    const direction = departed ?? travelled;
    const pendingDepartureValue = pendingDeparture.samples.length ? pendingDeparture : null;
    if (!direction) {
      return (live.direction === null || live.direction === undefined) &&
        live.directionState === "pending" &&
        !hasLiveRouteContext(live, { ignoreVersion: true })
        && JSON.stringify(live.pendingDeparture ?? null) === JSON.stringify(pendingDepartureValue)
        ? undefined
        : {
            ...withoutLiveRouteContext(live, { preserveVersion: true }),
            direction: null,
            directionState: "pending",
            pendingDeparture: pendingDepartureValue,
          };
    }
    if (direction === existingDirection && live.directionEndpointVersion === route.endpointVersion) return;
    const stops = stopsInRideDirection(route.stops, direction);
    const origin = stops[0];
    const destination = stops.at(-1);
    if (!origin || !destination) return;
    return {
      ...live,
      direction,
      directionState: "resolved",
      pendingDeparture: null,
      directionResolutionSource: endpointDirection ? "endpoint_fix" : departed ? "departure_trajectory" : "route_travel",
      ...(typeof live.sessionId === "string" ? {
        adminOnlyReturn: isAdminOnlyDirection(direction, route),
        // It began unheard, so stops before this fix may have passed unobserved.
        ...(departed ? {} : { gnssGap: { sessionId: live.sessionId, since: Number(live.timestamp) - UNHEARD_START_MS } }),
      } : {}),
      directionEndpointVersion: route.endpointVersion,
      originStopId: origin.id,
      destinationStopId: destination.id,
      directionResolvedAt: { ".sv": "timestamp" },
      directionFirestoreSynced:
        typeof live.sessionId !== "string" || typeof live.driverId !== "string",
    };
  }, undefined, false);
  const live = transaction.snapshot.val() as Record<string, unknown> | null;
  if (!live || !telemetryIsCurrent(live, sample)) return null;
  return { live, direction: resolvedDirection(live.direction) };
}

function recentTrajectory(value: unknown, current: LatLng, sample: TelemetryPayload) {
  const history = Array.isArray(value)
    ? value.flatMap((candidate) => {
        const record = candidate as Record<string, unknown>;
        if (!validLatLng(candidate)) return [];
        return Number.isSafeInteger(record.seq) && Number.isFinite(record.sampledAt)
          ? [{
              lat: candidate.lat,
              lng: candidate.lng,
              seq: Number(record.seq),
              sampledAt: Number(record.sampledAt),
            }]
          : [];
      })
    : [];
  return [
    ...history.filter((point) => point.sampledAt < sample.timestamp).slice(-3),
    { ...current, seq: sample.seq, sampledAt: sample.timestamp },
  ];
}

/** Elapsed fix time must come from the prior route sample, not current live telemetry. */
export function routeMatchingElapsedMs(
  value: unknown,
  currentTimestamp: number,
): number {
  if (!Array.isArray(value) || !Number.isFinite(currentTimestamp)) return 0;
  const previousTimestamp = value.reduce<number | null>((latest, candidate) => {
    if (!candidate || typeof candidate !== "object") return latest;
    const sampledAt = Number((candidate as Record<string, unknown>).sampledAt);
    if (!Number.isFinite(sampledAt) || sampledAt > currentTimestamp) return latest;
    return latest === null || sampledAt > latest ? sampledAt : latest;
  }, null);
  return previousTimestamp === null
    ? 0
    : Math.max(0, currentTimestamp - previousTimestamp);
}

function encodedGeometry(
  route: StoredRoute,
  direction: "forward" | "reverse",
): { path: LatLng[]; polyline: string } {
  if (direction === "forward") {
    return {
      path: route.forwardCoordinates,
      polyline: route.forwardPolyline,
    };
  }
  return {
    path: route.reverseCoordinates,
    polyline: route.reversePolyline,
  };
}

const geometryCache = new Map<string, { path: LatLng[]; polyline: string }>();
const GEOMETRY_CACHE_MAX = 50;

/**
 * Resolve the active geometry for the current route version. Reroute geometry
 * lives in a version-keyed sibling node (`activeRouteGeometry`) rather than the
 * high-frequency `activeBuses` child, so clients never receive the full polyline
 * on every accepted fix. It is cached here to avoid re-reading it each second;
 * configured geometry is always derived from the cached route document.
 */
async function loadActiveGeometry(
  nodeKey: string,
  live: Record<string, unknown>,
  route: StoredRoute,
  direction: "forward" | "reverse",
): Promise<{ path: LatLng[]; polyline: string; source: "configured" | "dynamic-reroute" }> {
  if (
    live.routeSource === "dynamic-reroute" &&
    live.routeDirection === direction &&
    Number.isSafeInteger(live.routeVersion) &&
    Number(live.routeVersion) > 0
  ) {
    const version = Number(live.routeVersion);
    const cacheKey = `${nodeKey}:${live.sessionId}:${direction}:${version}`;
    const cached = geometryCache.get(cacheKey);
    if (cached) return { ...cached, source: "dynamic-reroute" };
    const snapshot = await rtdb.ref(`activeRouteGeometry/${nodeKey}/${version}`).once("value");
    const value = snapshot.val() as { polyline?: unknown; sessionId?: unknown; direction?: unknown } | null;
    if (
      value &&
      (value.sessionId === undefined || value.sessionId === live.sessionId) &&
      (value.direction === undefined || value.direction === direction) &&
      typeof value.polyline === "string" &&
      value.polyline.length <= MAX_ENCODED_POLYLINE_LENGTH
    ) {
      try {
        const path = decodePolyline(value.polyline);
        if (path.length >= 2) {
          if (geometryCache.size >= GEOMETRY_CACHE_MAX) {
            const oldestKey = geometryCache.keys().next().value;
            if (oldestKey) geometryCache.delete(oldestKey);
          }
          geometryCache.set(cacheKey, { path, polyline: value.polyline });
          return { path, polyline: value.polyline, source: "dynamic-reroute" };
        }
      } catch {
        // Fall back to the configured route geometry below.
      }
    }
  }
  return { ...encodedGeometry(route, direction), source: "configured" };
}

function matchedLocation(
  match: RouteMatch,
  sample: TelemetryPayload,
  routeVersion: number,
) {
  return {
    lat: match.point.lat,
    lng: match.point.lng,
    segmentIndex: match.segmentIndex,
    segmentFraction: match.segmentFraction,
    alongRouteDistanceM: Math.round(match.alongRouteDistanceM),
    distanceToRouteM: Number(match.distanceToRouteM.toFixed(1)),
    headingDifference: match.headingDifference === null
      ? null
      : Number(match.headingDifference.toFixed(1)),
    matchConfidence: match.matchConfidence,
    seq: sample.seq,
    sampledAt: sample.timestamp,
    routeVersion,
    speed: Number.isFinite(sample.speed) ? Math.max(0, sample.speed) : 0,
    ...(sample.motionState === "uncertain" ? { uncertain: true as const } : {}),
  };
}

/** A previous match that may anchor progress; legacy records carry no marker. */
function trustworthyMatch(value: unknown): unknown {
  return value && typeof value === "object" && (value as Partial<LiveMatchedLocation>).uncertain === true
    ? undefined : value ?? undefined;
}

function firstRemainingStopIndex(stopCount: number, currentStopIndex: number): number {
  const safeIndex = Math.max(
    0,
    Math.min(Math.trunc(currentStopIndex), stopCount - 1),
  );
  // In service, index zero is the origin. A moving off-route bus should route
  // toward the next required stop, not turn back to its completed origin.
  return safeIndex === 0 && stopCount > 1 ? 1 : safeIndex;
}

export function remainingRerouteStops(
  stops: readonly RouteStop[],
  direction: "forward" | "reverse",
  currentStopIndex: number,
): RouteStop[] {
  const ordered = stopsInRideDirection(stops, direction);
  return ordered.slice(firstRemainingStopIndex(ordered.length, currentStopIndex));
}

/** A leading stop more than this far behind the bus along its configured road has been passed. */
const PASSED_STOP_BEHIND_M = 150;
/** Farther than this from the configured road, the bus's place along it is not evidence. */
const PASSED_STOP_MAX_ROAD_OFFSET_M = 500;
/** The bus must be travelling along the road, not across or against it. */
const PASSED_STOP_MAX_HEADING_DIFFERENCE_DEG = 45;

/**
 * The first stop a reroute plans through (#659). A stop the reducer has not yet
 * credited is left out only when the bus, travelling along its configured road,
 * is clearly past it: an unambiguous projection of the fix and of each stop,
 * the stop more than 150 m behind along the road, behind the bus's heading on
 * the ground and outside its arrival corridor. At most
 * REROUTE_MAX_PASSED_STOPS are left out per reroute, so one bad projection can
 * drop little; the reducer still credits them as passed (unobserved) when the
 * bus reaches a later stop. The terminus is never left out. Stop progress is
 * untouched: currentStopIndex stays the reducer's.
 */
export const REROUTE_MAX_PASSED_STOPS = 2;
export function rerouteFirstStopIndex(
  stops: readonly RouteStop[],
  direction: "forward" | "reverse",
  configuredPath: readonly LatLng[],
  fix: LatLng,
  headingDegrees: number | undefined,
  currentStopIndex: number,
): number {
  const ordered = stopsInRideDirection(stops, direction);
  const required = firstRemainingStopIndex(ordered.length, currentStopIndex);
  const lastSkippable = Math.min(ordered.length - 1, required + REROUTE_MAX_PASSED_STOPS);
  if (headingDegrees === undefined || required >= lastSkippable) return required;
  const bus = matchRoutePosition(fix, configuredPath, headingDegrees);
  if (!bus || bus.isAmbiguous || bus.distanceToRouteM > PASSED_STOP_MAX_ROAD_OFFSET_M ||
      bus.headingDifference === null || bus.headingDifference > PASSED_STOP_MAX_HEADING_DIFFERENCE_DEG) return required;
  let first = required;
  let previousAlongM = Number.NEGATIVE_INFINITY;
  while (first < lastSkippable) {
    const stop = ordered[first];
    // A stop on a shared road (loop, out-and-back) projects ambiguously: keep it.
    const projection = matchRoutePosition(stop, configuredPath);
    // The stop must also lie behind the bus on the ground, so a projection onto
    // the wrong leg of a shared road can never drop a stop still ahead.
    const bearing = haversineMeters(fix, stop) > STOP_ARRIVAL_GEOFENCE_M ? trajectoryHeading([fix, stop], 0) : undefined;
    // The stop's own road must not run against the bus. On an out-and-back or
    // U-shaped route a bus that turned back before its next stop matches the
    // return leg, past stops on the outbound road it never reached.
    const stopRoadHeading = projection
      ? trajectoryHeading([configuredPath[projection.segmentIndex], configuredPath[projection.segmentIndex + 1]], 1)
      : undefined;
    if (!projection || projection.isAmbiguous || projection.alongRouteDistanceM < previousAlongM ||
        bus.alongRouteDistanceM - projection.alongRouteDistanceM <= PASSED_STOP_BEHIND_M ||
        stopRoadHeading === undefined || Math.abs(((stopRoadHeading - headingDegrees + 540) % 360) - 180) >
          180 - PASSED_STOP_MAX_HEADING_DIFFERENCE_DEG ||
        bearing === undefined || Math.abs(((bearing - headingDegrees + 540) % 360) - 180) <= 90) break;
    previousAlongM = projection.alongRouteDistanceM;
    first++;
  }
  return first;
}

/** Itinerary from rerouteFirstStopIndex; counts the stops it left out. */
function rerouteItinerary(
  route: StoredRoute, direction: "forward" | "reverse", sample: TelemetryPayload, currentStopIndex: number,
): { firstStopIndex: number; stops: RouteStop[] } {
  const ordered = stopsInRideDirection(route.stops, direction);
  const firstStopIndex = rerouteFirstStopIndex(route.stops, direction, encodedGeometry(route, direction).path,
    { lat: sample.lat, lng: sample.lng }, movingHeading(sample), currentStopIndex);
  recordPassedStopsSkipped(firstStopIndex - firstRemainingStopIndex(ordered.length, currentStopIndex));
  return { firstStopIndex, stops: ordered.slice(firstStopIndex) };
}

/**
 * Being near the terminus pin is not being at it: the road can pass close by
 * and only return later (a loop, ring road or flyover, or a two-stop loop whose
 * origin is beside its terminus). The bus has reached the terminus only when,
 * travelling along its configured road with an unambiguous place on it, the
 * road left to the terminus is within the radius, or the bus is past it.
 */
function reachedTerminusAlongRoad(
  route: StoredRoute, direction: "forward" | "reverse", sample: TelemetryPayload, terminus: LatLng, radiusM: number,
): boolean {
  const heading = movingHeading(sample);
  if (heading === undefined) return false;
  const path = encodedGeometry(route, direction).path;
  const bus = matchRoutePosition({ lat: sample.lat, lng: sample.lng }, path, heading);
  const end = matchRoutePosition(terminus, path);
  if (!bus || !end || bus.isAmbiguous || end.isAmbiguous || bus.headingDifference === null ||
      bus.headingDifference > PASSED_STOP_MAX_HEADING_DIFFERENCE_DEG) return false;
  return end.alongRouteDistanceM - bus.alongRouteDistanceM <= radiusM;
}

/**
 * The first reliable fix at the terminus (within its radius, and there along
 * the configured road) with only the final stop left is remembered for the
 * leg, on route or not, so a drive-through that does not complete the ride
 * still holds later reroutes (#659).
 */
function terminusReachedGuard(
  live: Record<string, unknown>, route: StoredRoute, direction: "forward" | "reverse",
  sample: TelemetryPayload, config: RerouteGuardConfig, now: number,
): Record<string, unknown> | null {
  if (typeof live.sessionId !== "string" || live.status !== "active" || live.tripState !== "in_service" ||
      sample.motionState === "uncertain" || typeof sample.gpsHdop !== "number" || !Number.isFinite(sample.gpsHdop) ||
      sample.gpsHdop < 0 || sample.gpsHdop > GNSS_HDOP_MAX) return null;
  const remaining = remainingRerouteStops(route.stops, direction,
    Number.isInteger(live.currentStopIndex) ? Number(live.currentStopIndex) : 0);
  if (!withinTerminusRadius(remaining, sample, config)) return null;
  const guard = guardAfterTerminusReached(live.rerouteGuard, live.sessionId, rerouteLegKey(live.sessionId, direction), now);
  return guard && reachedTerminusAlongRoad(route, direction, sample, remaining[0], config.terminusRadiusM)
    ? { rerouteGuard: guard } : null;
}

/**
 * A cap holds for the rest of the leg: leave a dynamic line the bus has left
 * for the configured line, as a new route version, with no Routes call. The
 * next fix is matched against it from scratch.
 */
function configuredRouteFallback(
  live: Record<string, unknown>, routeId: string, direction: "forward" | "reverse",
): Record<string, unknown> {
  return {
    ...live,
    activeRouteId: `${routeId}:configured:${direction}`,
    routeVersion: Number(live.routeVersion) + 1,
    routeSource: "configured",
    routeComputedAt: null,
    routeTrafficState: "fallback",
    routeState: "POSSIBLE_OFF_ROUTE",
    offRouteSampleCount: 0,
    matchedLocation: null,
    routeMatchAnchor: null,
    matchConfidence: 0,
    distanceToActiveRoute: null,
  };
}

export function rerouteContextIsCurrent(
  live: Record<string, unknown> | null,
  expected: {
    requestId: string;
    routeVersion: number;
    sessionId: string;
    direction: "forward" | "reverse";
  },
): boolean {
  return Boolean(
    live &&
    live.status === "active" &&
    live.tripState === "in_service" &&
    live.routeState === "REROUTING" &&
    live.rerouteRequestId === expected.requestId &&
    live.routeVersion === expected.routeVersion &&
    live.sessionId === expected.sessionId &&
    resolvedDirection(live.direction) === expected.direction,
  );
}

async function activateReroute(
  nodeKey: string,
  requestId: string,
  expectedVersion: number,
  expectedSessionId: string,
  direction: "forward" | "reverse",
  routeId: string,
  sample: TelemetryPayload,
  geometry: Awaited<ReturnType<typeof computeRouteGeometry>>,
  cacheGeneration: number,
  departure?: { context: string; phase: string },
  expectedStopIndex?: number,
  /** First stop of the itinerary; may be ahead of expectedStopIndex, which stays the lease (#659). */
  firstStopIndex = expectedStopIndex,
): Promise<boolean> {
  // A new session must never reuse a cached geometry version from an earlier ride.
  const nextVersion = Math.max(expectedVersion + 1, Date.now());
  const publicationCreatedAt = Date.now();
  const path = typeof geometry.encodedPolyline === "string" &&
    geometry.encodedPolyline.length <= MAX_ENCODED_POLYLINE_LENGTH ? decodePolyline(geometry.encodedPolyline) : [];
  // The matcher rejects such geometry on the next fix; never publish it.
  if (path.length < 2) throw new Error("Provider returned unusable reroute geometry.");
  const match = matchRoutePosition(
    { lat: sample.lat, lng: sample.lng },
    path,
    sample.speed >= 3 ? sample.heading : undefined,
    null,
    adaptiveGnssErrorMeters(sample.gpsHdop, sample.speed),
  );
  // A deviation reroute starts at the bus. Geometry snapped far away would
  // immediately confirm off-route again and, having cleared the backoff,
  // re-dispatch a billable request on every fix.
  if (!departure && (!match || match.distanceToRouteM > ROUTE_MATCH_DISTANCE_M)) {
    throw new Error("Reroute geometry does not start at the bus.");
  }
  // Store the full reroute geometry once in a version-keyed sibling node so
  // the live activeBuses child carries only pointer fields and is not
  // rewritten with the encoded polyline on every accepted fix.
  await rtdb.ref(`activeRouteGeometry/${nodeKey}/${nextVersion}`).set({
    polyline: geometry.encodedPolyline,
    routeId,
    direction,
    source: "dynamic-reroute",
    sessionId: expectedSessionId,
    computedAt: publicationCreatedAt,
    routeVersion: nextVersion,
    // Dynamic geometry starts at the bus; this boundary never follows later progress.
    firstStopIndex: departure?.phase === "ready" ? 1 : Math.max(1, firstStopIndex ?? 1),
    createdAt: { ".sv": "timestamp" },
  });
  const publication = await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
    // An empty local SDK cache must retry against the authoritative server value.
    if (current === null) return null;
    const live = current as Record<string, unknown> | null;
    const currentRequest = departure
      ? live?.status === "active" && live.sessionId === expectedSessionId && resolvedDirection(live.direction) === direction &&
        live.routeVersion === expectedVersion && live.departureRoute &&
        (live.departureRoute as Record<string, unknown>).requestId === requestId &&
        (live.departureRoute as Record<string, unknown>).context === departure.context &&
        (departure.phase === "ready" ? live.tripState === "pre_departure" : live.tripState === "in_service") &&
        live.routeState !== "OFF_ROUTE" && live.routeState !== "REROUTING"
      : rerouteContextIsCurrent(live, {
      requestId,
      routeVersion: expectedVersion,
      sessionId: expectedSessionId,
      direction,
      });
    if (!telemetryRouteSnapshotIsCurrent(routeId, cacheGeneration) || !geometryPublicationIsFresh(publicationCreatedAt) || !currentRequest ||
      (expectedStopIndex !== undefined && live?.currentStopIndex !== expectedStopIndex)) {
      return;
    }
    const routeVersion = nextVersion;
    return {
      ...live,
      activeRouteId: `${routeId}:reroute:${routeVersion}`,
      routeVersion,
      routeSource: "dynamic-reroute",
      routeComputedAt: publicationCreatedAt,
      routeTrafficState: geometry.trafficFallback ? "fallback" : "current",
      ...(departure ? { departureRoute: { ...live?.departureRoute as object,
        state: "ready", computedAt: publicationCreatedAt, requestId: null } } : {}),
      routeDirection: direction,
      routeState: "ON_NEW_ROUTE",
      offRouteSampleCount: 0,
      rerouteRequestId: null,
      // A literal time: telemetry transactions copy the node back, so a
      // server-value placeholder would return as the SDK's earlier estimate.
      rerouteCompletedAt: Date.now(),
      rerouteRetry: null,
      rerouteError: null,
      // Only a successful deviation reroute starts the minimum interval; a
      // departure route neither counts nor delays (#594).
      ...(departure ? {} : { rerouteGuard: guardAfterSuccessfulReroute(
        live?.rerouteGuard, expectedSessionId, rerouteLegKey(expectedSessionId, direction), Date.now(), readRerouteGuardConfig()) }),
      ...(telemetryIsCurrent(live, sample)
        ? {
            mapMatchUpdatedAt: { ".sv": "timestamp" },
            mapMatchSeq: sample.seq,
            mapMatchSampledAt: sample.timestamp,
          }
        : {}),
      ...(match && !match.isAmbiguous && match.matchConfidence >= MATCHED_POSITION_CONFIDENCE && telemetryIsCurrent(live, sample)
        ? {
            matchedLocation: matchedLocation(match, sample, routeVersion),
            // A GNSS-loss packet is shown, but never anchors progress on the new route.
            routeMatchAnchor: sample.motionState === "uncertain" ? null : matchedLocation(match, sample, routeVersion),
            matchConfidence: match.matchConfidence,
            distanceToActiveRoute: Number(match.distanceToRouteM.toFixed(1)),
          }
        : {
            matchedLocation: null,
            routeMatchAnchor: null,
            matchConfidence: 0,
            distanceToActiveRoute: null,
          }),
    };
  }, undefined, false);
  return publication.committed;
}

interface DeparturePlan {
  context: string;
  phase: "ready" | "departure";
  due: boolean;
  reuse: boolean;
}

export function departureRoutePlan(live: Record<string, unknown>, route: StoredRoute, now: number): DeparturePlan | null {
  // #662 D5 (default applied): the admin-only return leg makes no Routes call.
  if (live.adminOnlyReturn === true) return null;
  if (!readBooleanEnv("LIVE_DEPARTURE_ROUTES_ENABLED", true) || live.status !== "active" ||
    typeof live.sessionId !== "string" || !resolvedDirection(live.direction) ||
    (live.tripState !== "pre_departure" && live.tripState !== "in_service")) return null;
  const phase = live.tripState === "pre_departure" ? "ready" : "departure";
  const context = createHash("sha256").update(JSON.stringify([
    live.sessionId, live.direction, route.configVersion, route.geometrySignature, phase,
  ])).digest("hex");
  const previous = live.departureRoute as Record<string, unknown> | undefined;
  // Mark a fresh preview as consumed at actual departure. A long parked wait
  // gets a new calculation then, never a periodic billable refresh while idle.
  const readyContext = createHash("sha256").update(JSON.stringify([
    live.sessionId, live.direction, route.configVersion, route.geometrySignature, "ready",
  ])).digest("hex");
  const reuse = phase === "departure" && previous?.context === readyContext && previous.state === "ready" &&
    typeof previous.computedAt === "number" && now >= previous.computedAt && now - previous.computedAt <= ROUTE_CACHE_MS;
  const same = previous?.context === context;
  const done = same && (previous.state === "ready" || Number(previous.attempts) >= 3);
  return { context, phase, reuse, due: !reuse && !done && (!same || now >= Number(previous.nextAttemptAt)) };
}

/** Reuses the bounded provider queue, circuit, version store and publisher. */
async function refreshDepartureRoute(
  assignment: DeviceAssignment, sample: TelemetryPayload, route: StoredRoute,
  direction: RideDirection, expectedVersion: number, sessionId: string,
): Promise<void> {
  const finishProvider = rerouteProviderCircuit.acquire();
  if (!finishProvider) return;
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  const nodeRef = rtdb.ref(`activeBuses/${nodeKey}`);
  const requestId = randomBytes(12).toString("hex");
  const now = Date.now();
  let plan: DeparturePlan | null = null;
  try {
    const claim = await nodeRef.transaction(current => {
      if (current === null) return null;
      const live = current as Record<string, unknown>;
      plan = departureRoutePlan(live, route, now);
      if (!plan?.due || live.sessionId !== sessionId || resolvedDirection(live.direction) !== direction ||
        live.routeVersion !== expectedVersion || live.routeState === "OFF_ROUTE" || live.routeState === "REROUTING" ||
        !telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration)) return;
      const previous = live.departureRoute as Record<string, unknown> | undefined;
      const attempts = previous?.context === plan.context ? Number(previous.attempts) + 1 : 1;
      return { ...live, routeTrafficState: "pending", departureRoute: { context: plan.context, phase: plan.phase,
        state: "pending", requestId, attempts, nextAttemptAt: now + 60_000 } };
    }, undefined, false);
    if (!claim.committed || !plan) return;
    const claimedPlan: DeparturePlan = plan;
    const live = claim.snapshot.val() as Record<string, unknown>;
    try {
      const ordered = stopsInRideDirection(route.stops, direction);
      const itinerary = claimedPlan.phase === "ready" ? null
        : rerouteItinerary(route, direction, sample, Number(live.currentStopIndex) || 0);
      const remaining = itinerary?.stops ?? ordered.slice(1);
      const origin = claimedPlan.phase === "ready" ? ordered[0] : { lat: Number(live.lat), lng: Number(live.lng) };
      if (!origin || !remaining.length || !validLatLng(origin)) throw new Error("No departure itinerary");
      const originHeading = claimedPlan.phase === "ready" ? undefined : movingHeading(sample);
      const geometry = await computeRouteGeometry(origin, remaining.at(-1)!, remaining.slice(0, -1), {
        routingPreference: "TRAFFIC_AWARE_OPTIMAL", timeoutMs: LIVE_REROUTE_TIMEOUT_MS,
        ...(originHeading === undefined ? {} : { originHeading }),
        onRequest: outcome => recordRoutesCall("departure", outcome),
      }).then(result => { finishProvider(true); return result; },
        error => { finishProvider(false); throw error; });
      const published = await activateReroute(nodeKey, requestId, expectedVersion, sessionId, direction,
        assignment.routeId, sample, geometry, route.cacheGeneration, claimedPlan,
        Number.isInteger(live.currentStopIndex) ? Number(live.currentStopIndex) : undefined, itinerary?.firstStopIndex);
      if (!published) throw new Error("Departure context changed");
    } catch {
      await nodeRef.transaction(current => {
        if (current === null) return null;
        const live = current as Record<string, any>;
        if (live.sessionId !== sessionId || live.routeVersion !== expectedVersion || live.departureRoute?.requestId !== requestId) return;
        return { ...live, routeTrafficState: "fallback", departureRoute: { ...live.departureRoute,
          state: "failed", requestId: null,
          nextAttemptAt: Date.now() + rerouteBackoffMs(Number(live.departureRoute.attempts)) } };
      }, undefined, false);
    }
  } finally { finishProvider(); }
}

/**
 * Records a ride that hit its per-ride reroute cap as `rerouteCapReached` on
 * the private live node (`activeBuses`), once per session, plus one
 * `reroute_cap_reached` log line and the `ridesCapped` health counter. The
 * public projection does not copy the flag and no admin API or screen reads it.
 */
async function flagRerouteCapReached(nodeKey: string, sessionId: string, limit: number, leg: string): Promise<void> {
  const flag = { first: false };
  try {
    await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
      if (current === null) return null;
      const live = current as Record<string, unknown>;
      const flagged = live.rerouteCapReached as { sessionId?: unknown } | undefined;
      if (live.sessionId !== sessionId || flagged?.sessionId === sessionId) return;
      flag.first = true;
      return { ...live, rerouteCapReached: { sessionId, limit, at: { ".sv": "timestamp" } } };
    }, undefined, false);
    if (flag.first) recordRerouteCapReached(leg);
  } catch (error) {
    console.warn("reroute_cap_flag_failed", { event: "reroute_cap_flag_failed", error: error instanceof Error ? error.message : "unknown" });
  }
}

async function requestReroute(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
  route: StoredRoute,
  direction: "forward" | "reverse",
  expectedVersion: number,
  expectedSessionId: string,
): Promise<void> {
  const finishProvider = rerouteProviderCircuit.acquire();
  if (!finishProvider) return;
  try {
    const nodeKey = `${assignment.busId}_${assignment.routeId}`;
    const requestId = `${sample.timestamp}-${sample.seq}-${randomBytes(6).toString("hex")}`;
    const now = Date.now();
    const context = createHash("sha256").update(JSON.stringify([
      expectedSessionId, direction, expectedVersion, route.configVersion, route.geometrySignature,
    ])).digest("hex");
    // Choose jitter once; RTDB may rerun the transaction callback.
    const jitter = Math.random();
    const guardConfig = readRerouteGuardConfig();
    const leg = rerouteLegKey(expectedSessionId, direction);
    // An object, so the transaction callback may assign it (RTDB may rerun the callback).
    const hold: { reason: RerouteHeldReason | null; flagged: boolean } = { reason: null, flagged: false };
    const started = await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
      // An empty local SDK cache must retry against the authoritative server value.
      if (current === null) return null;
      hold.reason = null;
      const live = current as Record<string, unknown> | null;
      hold.flagged = (live?.rerouteCapReached as { sessionId?: unknown } | undefined)?.sessionId === expectedSessionId;
      const retry = readRerouteRetry(live?.rerouteRetry, context);
      if (
        !live || !telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration) ||
        live.routeState !== "OFF_ROUTE" ||
        live.routeVersion !== expectedVersion ||
        live.status !== "active" ||
        live.tripState !== "in_service" ||
        // #662 D5 (default applied): no billable reroute on the admin-only return leg.
        live.adminOnlyReturn === true ||
        live.sessionId !== expectedSessionId ||
        resolvedDirection(live.direction) !== direction ||
        (retry !== null && now < retry.nextAttemptAt)
      ) {
        return;
      }
      // Success-rate guard (#594). Declining leaves the node OFF_ROUTE with its
      // last drawn line; telemetry is never blocked. Counted at claim time.
      const decision = decideRerouteClaim(live.rerouteGuard, expectedSessionId, leg, now, guardConfig);
      hold.reason = decision.held;
      if (decision.held) {
        // No reroute for the rest of the leg: a dynamic line the bus has left
        // would otherwise stay drawn, and the ride OFF_ROUTE, for the whole leg.
        return rerouteHoldLastsLeg(decision.held) && live.routeSource === "dynamic-reroute"
          ? configuredRouteFallback(live, assignment.routeId, direction) : undefined;
      }
      return {
        ...live,
        rerouteGuard: decision.guard,
        routeState: "REROUTING",
        rerouteRequestId: requestId,
        lastRerouteAttemptAt: now,
        rerouteError: null,
        // Reserve the delay before billable work so a lost failure write or
        // process restart cannot restore five-second provider retries.
        rerouteRetry: {
          context, failures: Math.min(32, (retry?.failures ?? 0) + 1),
          nextAttemptAt: now + rerouteBackoffMs((retry?.failures ?? 0) + 1, jitter),
        },
      };
    }, undefined, false);
    if (hold.reason) {
      recordRerouteHeld(hold.reason, leg);
      // Flag the ride whether or not the hold also saved the configured-line fallback.
      // A session has one direction, so with the default settings the per-leg
      // cap is the one that stops its rerouting: flag either cap, once.
      if (rerouteHoldLastsLeg(hold.reason) && !hold.flagged) await flagRerouteCapReached(nodeKey, expectedSessionId,
        hold.reason === "leg_cap" ? guardConfig.maxPerLeg : guardConfig.maxPerSession, leg);
    }
    if (!started.committed || hold.reason) return;

    const live = started.snapshot.val() as Record<string, unknown>;
    const retryCurrentRequest = async (message: string) => {
      const failures = readRerouteRetry(live.rerouteRetry, context)?.failures ?? 1;
      const nextAttemptAt = Date.now() + rerouteBackoffMs(failures, jitter);
      await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
        // An empty local SDK cache must retry against the authoritative server value.
        if (current === null) return null;
        const currentLive = current as Record<string, unknown> | null;
        if (!rerouteContextIsCurrent(currentLive, {
          requestId,
          routeVersion: expectedVersion,
          sessionId: live.sessionId as string,
          direction,
        })) return;
        return {
          ...currentLive,
          routeState: "OFF_ROUTE",
          rerouteRequestId: null,
          rerouteError: message,
          rerouteFailedAt: { ".sv": "timestamp" },
          rerouteRetry: {
            context, failures, nextAttemptAt,
          },
        };
      }, undefined, false);
    };
    try {
      if (typeof live.sessionId !== "string") {
        throw new Error("Active trip has no rerouting session.");
      }
      const currentStopIndex = Number.isInteger(live.currentStopIndex) ? Number(live.currentStopIndex) : 0;
      // Never plan a U-turn back to a stop the bus has clearly passed (#659).
      const { firstStopIndex, stops: remainingStops } = rerouteItinerary(route, direction, sample, currentStopIndex);
      if (remainingStops.length === 0 || remainingStops.length > 100) {
        throw new Error("Active trip has no valid rerouting itinerary.");
      }
      const destination = remainingStops[remainingStops.length - 1];
      const intermediates = remainingStops.slice(0, -1);
      if (!telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration)) throw new Error("Route configuration changed before rerouting.");
      const originHeading = movingHeading(sample);
      const geometry = await computeRouteGeometry(
        { lat: sample.lat, lng: sample.lng },
        destination,
        intermediates,
        {
          routingPreference: "TRAFFIC_AWARE",
          timeoutMs: LIVE_REROUTE_TIMEOUT_MS,
          ...(originHeading === undefined ? {} : { originHeading }),
          // One routes_call per Google request: a long itinerary sends several.
          onRequest: outcome => recordRoutesCall("reroute", outcome),
        },
      ).then(result => { finishProvider(true); return result; },
        error => { finishProvider(false); throw error; });
      if (!telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration)) {
        throw new Error("Route configuration changed while rerouting.");
      }
      const published = await activateReroute(
        nodeKey,
        requestId,
        expectedVersion,
        live.sessionId,
        direction,
        assignment.routeId,
        sample,
        geometry,
        route.cacheGeneration,
        undefined,
        // The lease stays the reducer's next stop; the itinerary may start later.
        Number.isInteger(live.currentStopIndex) ? Number(live.currentStopIndex) : undefined,
        firstStopIndex,
      );
      // A successful provider response can still lose its publication lease
      // when stop progress changes. Release only this request so telemetry can
      // retry the current itinerary through the existing persisted backoff.
      if (!published) await retryCurrentRequest("Route changed; retrying with live telemetry.");
    } catch (error) {
      await retryCurrentRequest("Route calculation failed; retrying with live telemetry.");
      throw error;
    }
  } finally { finishProvider(); }
}

async function processTelemetryRoute(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
): Promise<void> {
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  const snapshot = await rtdb.ref(`activeBuses/${nodeKey}`).once("value");
  const initialLive = snapshot.val() as Record<string, unknown> | null;
  if (!telemetryIsCurrent(initialLive, sample)) return;
  if (initialLive?.tripState === "completed") return;
  // A ride waking from a silence that ingest marked is not matched,
  // rerouted or given a direction until the leader settles it.
  if (rideSilenceSince(initialLive) !== null) return;
  // Pending and resolved directions share the watcher-versioned catalog.
  const route = await loadStoredRoute(assignment.routeId);
  if (
    !route ||
    !telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration)
  ) return;

  const travelled = provenTravel(nodeKey, initialLive!, route);
  const resolution = await resolvePendingDirection(assignment, sample, route, travelled);
  if (!resolution?.direction) return;
  const { direction, live } = resolution;
  if (directionProjectionNeedsSync(live)) {
    const synchronized = await persistResolvedSessionDirection(
      assignment,
      live,
      route,
      direction,
    );
    if (!synchronized) {
      // Unknown commit errors throw; never undo a durable outcome on a lost acknowledgement.
      await resetRefusedDirection(assignment, live, sample);
      return;
    }
    await markDirectionProjectionSynchronized(assignment, live, route, direction);
  }
  // The engine ends the ride on this mark; matching it further could only reroute it.
  if (travelled && await markTurnedBack(nodeKey, live, sample, travelled)) return;

  const routeSessionId =
    typeof live?.sessionId === "string" ? live.sessionId : "device-only";
  const contextChanged =
    live?.routeDirection !== direction ||
    live?.routeSessionId !== routeSessionId ||
    live?.routeGeometryVersion !== route.geometryVersion;
  const previousVersion = Number(live?.routeVersion);
  let routeVersion = Number.isSafeInteger(previousVersion) && previousVersion > 0
    ? previousVersion + (contextChanged ? 1 : 0)
    : 1;
  const geometry = contextChanged
    ? { ...encodedGeometry(route, direction), source: "configured" as const }
    : await loadActiveGeometry(nodeKey, live as Record<string, unknown>, route, direction);
  const missingDynamicGeometry = !contextChanged && live.routeSource === "dynamic-reroute" && geometry.source === "configured";
  const matchingContextChanged = contextChanged || missingDynamicGeometry;
  if (missingDynamicGeometry) routeVersion++;
  // The last trustworthy match bounds progress; a GNSS-loss packet never
  // replaces it. Matching starts afresh after a route context change or more
  // than 5 min since the plausibility anchor. Ingestion drops routeMatchAnchor
  // and matchedLocation when it replaces a provisional anchor, which may have
  // been a cold-start outlier, so the prior never pins a match to that outlier.
  // See routeMatchPrior at the end of this file.
  const { progressAnchor, prior } = routeMatchPrior(
    live, sample, routeVersion, matchingContextChanged,
  );
  const acceptedPoint = {
    lat: Number(live?.lat),
    lng: Number(live?.lng),
  };
  if (!validLatLng(acceptedPoint)) return;
  const acceptedSample: TelemetryPayload = {
    ...sample,
    lat: acceptedPoint.lat,
    lng: acceptedPoint.lng,
    speed: Number.isFinite(Number(live?.speed)) ? Number(live?.speed) : sample.speed,
    heading: Number.isFinite(Number(live?.heading)) ? Number(live?.heading) : sample.heading,
    motionState:
      live?.motionState === "moving" ||
      live?.motionState === "stopped" ||
      live?.motionState === "uncertain"
        ? live.motionState
        : sample.motionState,
  };
  const trajectory = recentTrajectory(
    live?.routeMatchHistory,
    acceptedPoint,
    acceptedSample,
  );
  const effectiveHeading = trajectoryHeading(trajectory) ?? acceptedSample.heading;
  const elapsedMs = routeMatchingElapsedMs(
    live?.routeMatchHistory,
    acceptedSample.timestamp,
  );
  const priorSampledAt = Number((progressAnchor as Partial<LiveMatchedLocation> | undefined)?.sampledAt);
  const progressElapsedMs = prior && Number.isFinite(priorSampledAt)
    ? sample.timestamp - priorSampledAt : elapsedMs;
  const positionUncertaintyM = adaptiveGnssErrorMeters(
    acceptedSample.gpsHdop,
    acceptedSample.speed,
    Number(live?.speed),
    elapsedMs,
  );
  // A bus can brake hard between fixes: bound progress by the faster of the two ends.
  const currentSpeedKmh = Math.max(acceptedSample.speed, Number(live?.speed) || 0);
  const anchorSpeedKmh = previousMatchSpeedKmh(progressAnchor);
  const matchWithin = (speedKmh: number) => matchRoutePosition(
    acceptedPoint,
    geometry.path,
    acceptedSample.speed >= 3 && acceptedSample.motionState === "moving"
      ? effectiveHeading
      : undefined,
    prior,
    positionUncertaintyM,
    progressElapsedMs > 0 && progressElapsedMs <= 60_000
      ? (speedKmh + 15) / 3.6 * progressElapsedMs / 1000 + 2 * positionUncertaintyM
      : undefined,
    prior ? plausibleProgressBound(progressElapsedMs, speedKmh, positionUncertaintyM) : undefined,
  );
  let match = matchWithin(Math.max(currentSpeedKmh, anchorSpeedKmh));
  // Past the fresh-anchor age there is no progress penalty, so the faster old
  // speed only widens the window. If the current speed alone admits another leg
  // (the near side of a turnaround), both readings are possible: ambiguous.
  if (match && !match.isAmbiguous && prior && anchorSpeedKmh > currentSpeedKmh &&
      progressElapsedMs > PLAUSIBLE_PROGRESS_MAX_ANCHOR_AGE_MS) {
    const nearer = matchWithin(currentSpeedKmh);
    if (nearer && Math.abs(nearer.alongRouteDistanceM - match.alongRouteDistanceM) >
        haversineMeters(nearer.point, match.point) + COMPETING_LEG_EXTRA_M) {
      // Same confidence discount the matcher applies to its own ambiguous matches.
      match = { ...match, isAmbiguous: true, matchConfidence: Number((match.matchConfidence * 0.55).toFixed(3)) };
    }
  }
  const adherence = evaluateRouteAdherence(
    matchingContextChanged ? undefined : adherencePreviousState(live, Date.now()),
    matchingContextChanged || !Number.isInteger(live?.offRouteSampleCount)
      ? 0
      : Number(live?.offRouteSampleCount),
    match,
    isReliableMovingSample(acceptedSample),
    geometry.source === "dynamic-reroute",
  );
  const departurePlan = matchingContextChanged ? null : departureRoutePlan(live, route, Date.now());
  const guardConfig = readRerouteGuardConfig();
  const matchedAt = Date.now();

  const transaction = await rtdb.ref(`activeBuses/${nodeKey}`).transaction((current) => {
    // An empty local SDK cache must retry against the authoritative server value.
    if (current === null) return null;
    const currentLive = current as Record<string, unknown> | null;
    if (!telemetryRouteSnapshotIsCurrent(assignment.routeId, route.cacheGeneration)) {
      return;
    }
    if (!telemetryRouteContextIsCurrent(currentLive, sample, {
      direction,
      routeSessionId,
    })) return;
    // A reroute can finish while this sample is being matched. Do not replace it with the old path.
    if (currentLive?.routeVersion !== live?.routeVersion) return;
    const terminusGuard = currentLive ? terminusReachedGuard(currentLive, route, direction, acceptedSample, guardConfig, matchedAt) : null;
    return nextMatchedTelemetryValue(currentLive, sample, {
      ...terminusGuard,
      activeRouteId:
        geometry.source === "configured"
          ? `${assignment.routeId}:configured:${direction}`
          : typeof currentLive?.activeRouteId === "string"
            ? currentLive.activeRouteId
            : `${assignment.routeId}:reroute:${routeVersion}`,
      routeVersion,
      routeSource: geometry.source,
      routeDirection: direction,
      routeSessionId,
      routeGeometryVersion: route.geometryVersion,
      ...(matchingContextChanged ? { routeComputedAt: null, routeTrafficState: "fallback", departureRoute: null } : {}),
      ...(departurePlan?.reuse ? { departureRoute: { ...live.departureRoute as object,
        context: departurePlan.context, phase: departurePlan.phase } } : {}),
      routeState: adherence.routeState,
      ...(matchingContextChanged || adherence.routeState === "ON_ROUTE" || adherence.routeState === "ON_NEW_ROUTE"
        ? { rerouteRequestId: null, rerouteError: null, rerouteRetry: null }
        : {}),
      routeMatchHistory: trajectory,
      routeMatchAnchor: match && !match.isAmbiguous && match.matchConfidence >= MATCHED_POSITION_CONFIDENCE &&
        acceptedSample.motionState !== "uncertain"
        ? matchedLocation(match, acceptedSample, routeVersion)
        : matchingContextChanged ? null : live?.routeMatchAnchor ?? trustworthyMatch(live?.matchedLocation) ?? null,
      offRouteSampleCount: adherence.offRouteSampleCount,
      mapMatchUpdatedAt: { ".sv": "timestamp" },
      mapMatchSeq: acceptedSample.seq,
      mapMatchSampledAt: acceptedSample.timestamp,
      matchConfidence: match?.matchConfidence ?? 0,
      distanceToActiveRoute:
        match ? Number(match.distanceToRouteM.toFixed(1)) : null,
      matchedLocation:
        match &&
        !match.isAmbiguous &&
        match.matchConfidence >= MATCHED_POSITION_CONFIDENCE
          ? matchedLocation(match, acceptedSample, routeVersion)
          : null,
    });
  }, undefined, false);

  const committed = transaction.snapshot.val() as Record<string, unknown> | null;
  if (
    transaction.committed &&
    adherence.shouldReroute &&
    committed?.status === "active" &&
    committed?.tripState === "in_service" &&
    committed?.adminOnlyReturn !== true
  ) {
    const remaining = guardConfig.terminusRadiusM > 0
      ? remainingRerouteStops(route.stops, direction,
        Number.isInteger(committed.currentStopIndex) ? Number(committed.currentStopIndex) : 0)
      : [];
    if (typeof committed.sessionId === "string" && terminusHoldsReroute(remaining, acceptedSample, guardConfig,
      committed.rerouteGuard, committed.sessionId, rerouteLegKey(committed.sessionId, direction))) {
      // Only the final stop remains and the bus is at it, or has been and drove
      // on: a reroute would redraw metres or plan back to it.
      recordRerouteHeld("terminus", rerouteLegKey(committed.sessionId, direction));
    } else if (typeof committed.sessionId === "string") {
      rerouteScheduler.schedule(nodeKey, { assignment, sample: acceptedSample, route, direction, routeVersion, sessionId: committed.sessionId });
    }
  } else if (transaction.committed && committed && departureRoutePlan(committed, route, Date.now())?.due &&
    typeof committed.sessionId === "string") {
    rerouteScheduler.schedule(nodeKey, { assignment, sample: acceptedSample, route, direction,
      routeVersion, sessionId: committed.sessionId, departure: true });
  }
}

/**
 * A fix may confirm deviation only when it carries a valid HDOP. Compatibility
 * schemas that map to gpsHdop null must never count a moving sample as
 * reliable — a verifiable fix quality gate is required before rerouting.
 */
export function isReliableMovingSample(acceptedSample: TelemetryPayload): boolean {
  return (
    acceptedSample.motionState === "moving" &&
    acceptedSample.speed >= 3 &&
    typeof acceptedSample.gpsHdop === "number" &&
    Number.isFinite(acceptedSample.gpsHdop) &&
    acceptedSample.gpsHdop >= 0 &&
    acceptedSample.gpsHdop <= GNSS_HDOP_MAX
  );
}

/** Inline callers waiting for the matcher to reach their fix (`LIVE_PROJECTION_INLINE_PUBLISH`). */
const inlineWaiters = new Map<string, Array<{ timestamp: number; resolve: () => void }>>();
/** Releases waiters whose fix this run, or a newer one that replaced it in the coalescing queue, has now matched. */
function settleInlineWaiters(nodeKey: string, upToTimestamp: number): void {
  const waiting = inlineWaiters.get(nodeKey);
  if (!waiting) return;
  const rest = waiting.filter(waiter => waiter.timestamp > upToTimestamp);
  for (const waiter of waiting) if (waiter.timestamp <= upToTimestamp) waiter.resolve();
  if (rest.length) inlineWaiters.set(nodeKey, rest); else inlineWaiters.delete(nodeKey);
}

const routeProcessingScheduler = createLatestPendingScheduler<
  string,
  RouteProcessingTask
>(
  async (nodeKey, task) => {
    try { await processTelemetryRoute(task.assignment, task.sample); }
    finally { settleInlineWaiters(nodeKey, task.sample.timestamp); }
  },
  (nodeKey, error) => {
    // The task's own `finally` already released its waiters. Release the rest only
    // when the queue dropped work (expired or over capacity); a failed matcher must
    // not release a later fix before that fix has been matched.
    if (error instanceof WorkQueueExpired || error instanceof WorkCapacityError) settleInlineWaiters(nodeKey, Infinity);
    recordBackgroundFailure(
      "devices.routeMatching",
      "Telemetry route matching",
      `[Routes] Matching/rerouting failed for ${nodeKey}:`,
      error,
    );
  },
);

/**
 * Keep at most one in-flight and one latest-pending matcher task per live node.
 * Telemetry ingestion and lifecycle listeners remain outside this coalescing
 * queue, so departure/completion transitions are not discarded.
 */
export function scheduleTelemetryRouteProcessing(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
): void {
  routeProcessingScheduler.schedule(
    `${assignment.busId}_${assignment.routeId}`,
    { assignment, sample },
  );
}

/**
 * Same coalescing queue as `scheduleTelemetryRouteProcessing`, but the promise
 * settles once this fix (or a newer one that replaced it) has been matched, or
 * dropped from the queue. It never rejects. Rerouting stays in its own queue.
 */
export function processTelemetryRouteNow(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
): Promise<void> {
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  return new Promise<void>(resolve => {
    const waiter = { timestamp: sample.timestamp, resolve };
    inlineWaiters.set(nodeKey, [...(inlineWaiters.get(nodeKey) ?? []), waiter]);
    if (!routeProcessingScheduler.schedule(nodeKey, { assignment, sample })) {
      const rest = (inlineWaiters.get(nodeKey) ?? []).filter(item => item !== waiter);
      if (rest.length) inlineWaiters.set(nodeKey, rest); else inlineWaiters.delete(nodeKey);
      resolve();
    }
  });
}

/** Operational counters exposed through the authenticated health endpoint. */
export function getRouteProcessingStatus() {
  return { ...routeProcessingScheduler.snapshot(), rerouting: { ...rerouteScheduler.snapshot(), provider: rerouteProviderCircuit.snapshot(), guard: getRerouteGuardStatus() } };
}

// Slow upstream routing must not block matching newer telemetry samples.
const rerouteScheduler = createLatestPendingScheduler<string, {
  assignment: DeviceAssignment; sample: TelemetryPayload; route: StoredRoute;
  direction: RideDirection; routeVersion: number; sessionId: string; departure?: boolean;
}>(async (_key, task) => {
  if (task.departure) await refreshDepartureRoute(task.assignment, task.sample, task.route, task.direction, task.routeVersion, task.sessionId);
  else await requestReroute(task.assignment, task.sample, task.route, task.direction, task.routeVersion, task.sessionId);
}, (key, error) => recordBackgroundFailure("devices.rerouting", "Live rerouting", `[Routes] Rerouting failed for ${key}:`, error),
() => performance.now(), { maxConcurrent: 2, maxPending: 64 });

/** Flush both queues before closing Firebase; routing never blocks ingestion. */
export async function drainTelemetryRouteProcessing(): Promise<void> {
  await routeProcessingScheduler.drain();
  await rerouteScheduler.drain();
}

/**
 * The previous match that bounds this fix's progress, or null when matching
 * must start afresh: a changed route context, or more than 5 min since the
 * plausibility anchor. Ingestion drops routeMatchAnchor and matchedLocation
 * when it replaces a provisional anchor, which may have been an outlier.
 */
export function routeMatchPrior(
  live: Record<string, unknown> | null,
  sample: TelemetryPayload,
  routeVersion: number,
  matchingContextChanged: boolean,
): { progressAnchor: unknown; prior: PreviousRouteMatch | null } {
  const anchor = live?.plausibilityAnchor as Record<string, unknown> | undefined;
  const anchorTimestamp = Number(anchor?.timestamp);
  const requiresReacquisition = Number.isFinite(anchorTimestamp) &&
    sample.timestamp - anchorTimestamp > TELEMETRY_REACQUIRE_AFTER_MS;
  // The anchor is the last trustworthy match; a GNSS-loss packet never replaces it.
  const progressAnchor = live?.routeMatchAnchor ?? trustworthyMatch(live?.matchedLocation);
  const prior = matchingContextChanged || requiresReacquisition
    ? null
    : previousMatch(progressAnchor, routeVersion, sample.timestamp);
  return { progressAnchor, prior };
}
