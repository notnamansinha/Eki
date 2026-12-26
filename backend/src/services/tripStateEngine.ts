import { lockCheckRecentlyFailed, rememberFailedLockCheck, clearFailedLockChecks } from "../lib/lockCheckNegativeCache";
import { assertWorkerLeadership, bindWorkerCallback, bindWorkerContext, workerTransaction, workerRtdbTransaction } from "../lib/workerFence";
import { BoundedKeyedExecutor } from "../lib/boundedKeyedExecutor";
import { createStaleBusSweeper } from "./staleBusSweeper";
import { createPagedLifecycleReplay } from "./pagedLifecycleReplay";
import { endpointSnapshotVersion } from "../lib/endpointSnapshotVersion";
import { db, rtdb } from "../lib/firebaseAdmin";
import { FieldPath, FieldValue, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import type { DataSnapshot } from "firebase-admin/database";
import type { Reference } from "firebase-admin/database";
import { LruCache } from "../lib/lruCache";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import {
  automaticTurnaroundDirection,
  automaticTurnaroundIsReady,
} from "../lib/automaticRideDirection";
import { haversineMeters } from "../lib/geo";
import { withoutLiveRouteContext } from "../lib/liveRouteContext";
import { SerializedChangeWriter } from "./serializedChangeWriter";
import { subscribeRouteCatalog } from "./routeCatalogWatcher";
import { restoreDurableRide } from "./durableRideRecovery";
import { returnIntentHolds } from "./durableRideRecoveryPolicy";
import { UNHEARD_START_MS } from "./routeTravel";
import { reconcileSilentRide } from "./abandonedRideReconciler";
import { rideSilenceSince, silencePassedIntoNewService } from "./abandonedRideReconciliationLogic";
import { lifecycleIntakeFingerprint } from "./lifecycleIntake";
import { reduceTripState, visitedStopIndex, type TerminalArrivalEvidence } from "./tripStateReducer";
import { missingStopHistory } from "./rideProgressHistory";
import { journeyLocation, newerJourneyLocation } from "./journeyLocation";
import {
  normalizeRideDirection,
  stopsInRideDirection,
  type RideDirection,
} from "../lib/rideDirection";
import {
  drainDynamicPromises,
  normalizeIdentifier,
  normalizeLiveBusData,
} from "./tripStateLifecycle";

interface RouteStop { id: string; lat: number; lng: number; name: string; }
interface PendingCompletion {
  timeoutId: NodeJS.Timeout;
  run: () => Promise<void>;
}
// Bounded in-memory state (issue #37): every long-lived map is LRU-capped so
// a long-running engine cannot leak memory as bus/route keys churn. The two
// remaining plain collections self-clean — routeLoadPromises holds only
// in-flight loads (each deletes itself on settle) and backgroundTasks holds
// only tracked tasks (each removes itself in finally) — so they are bounded
// by concurrency, not by history.
const MAX_CACHE_ENTRIES = 1_000;
const routeStopsCache = new LruCache<string, RouteStop[]>(MAX_CACHE_ENTRIES);
const routeLoadPromises = new Map<string, Promise<RouteStop[]>>();
const missingRouteUntil = new LruCache<string, number>(MAX_CACHE_ENTRIES);
const completedTimeouts = new LruCache<string, PendingCompletion>(
  MAX_CACHE_ENTRIES,
  (key, completion) => {
    // Evicting a completion must not drop terminal state: retire the session
    // immediately instead of waiting for its 30s timer.
    clearTimeout(completion.timeoutId);
    void completion.run();
  },
);
// Serialized change-only writers: per-key FIFO queues plus fingerprint dedup
// for the durable fleet projection, the active-ride projection and telemetry.
const durableExecution = new BoundedKeyedExecutor<string>();
const fleetWrites = new SerializedChangeWriter(MAX_CACHE_ENTRIES, { executor: durableExecution });
const activeRideWrites = new SerializedChangeWriter(MAX_CACHE_ENTRIES, { executor: durableExecution });
const telemetryWrites = new SerializedChangeWriter(MAX_CACHE_ENTRIES);
let filteredLifecycleEvents = 0;
let requestLifecycleReplay: (() => void) | null = null;
let replayStatus: (() => { requested: boolean; inFlight: boolean; scanned: number; failures: number; pageSize: number }) | null = null;

let staleSweepStatus: (() => ReturnType<ReturnType<typeof createStaleBusSweeper>["snapshot"]>) | null = null;

export function getTripStateQueueStatus() {
  return { lifecycle: durableExecution.snapshot(), intake: telemetryWrites.snapshot(),
    staleSweep: staleSweepStatus?.() ?? null, filteredLifecycleEvents,
    recovery: replayStatus?.() ?? { requested: false, inFlight: false, scanned: 0, failures: 0, pageSize: 25 } };
}
const backgroundTasks = new Set<Promise<void>>();
interface TelemetrySample {
  sessionId?: string;
  direction?: string | null;
  timestamp: number;
  lat: number;
  lng: number;
  gpsHdop?: number | null;
  motionState?: "moving" | "stopped" | "uncertain";
}
interface RideCheckpoint {
  tripState: "pre_departure" | "in_service";
  currentStopIndex: number;
  hasDepartedOrigin: boolean;
  terminalArrival?: TerminalArrivalEvidence | null;
  lastRouteVersion?: number;
}
const processedTelemetry = new LruCache<string, TelemetrySample>(MAX_CACHE_ENTRIES);

export function lifecycleDirection(data: Record<string, unknown>) {
  return normalizeRideDirection(data.direction);
}

/**
 * Parses an environment-derived interval with a fallback and a lower bound.
 *
 * Returns `fallback` when `value` is blank, not a finite number or below
 * `minimum`; otherwise the floored parsed value. `Number("")` is 0, so a
 * blank value must be rejected before parsing.
 */
export function readIntervalMs(value: string | undefined, fallback: number, minimum: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}

const STALE_BUS_MS = readIntervalMs(process.env.BUS_STALE_MS, 300_000, 90_000);
const AUTOMATIC_TURNAROUND_DWELL_MS = readIntervalMs(
  process.env.AUTOMATIC_TURNAROUND_DWELL_MS,
  30_000,
  0,
);
const TURNAROUND_CLAIM_STALE_MS = 60_000;
const MISSING_ROUTE_TTL_MS = 60_000;
const ENGINE_SHUTDOWN_TIMEOUT_MS = 8_000;
const ENGINE_COMPLETION_FLUSH_MS = 2_000;

/** Normalizes a raw RTDB fleet event into the durable lifecycle state shape. */
function fleetLifecycleState(data: Record<string, unknown>) {
  return {
    sessionId: normalizeIdentifier(data.sessionId),
    routeId: normalizeIdentifier(data.routeId),
    driverId: typeof data.driverId === "string" ? data.driverId : null,
    status: typeof data.status === "string" ? data.status : "active",
    deviceState: typeof data.deviceState === "string" ? data.deviceState : "online",
    tripState: typeof data.tripState === "string" ? data.tripState : "pre_departure",
    // Direction is deliberately nullable for device-only and newly armed
    // pending nodes. Do not silently classify an unresolved ride as forward.
    direction: lifecycleDirection(data),
    // Persist the live GNSS state so analytics can count signal loss; without
    // it the admin panel's signalLost count under-reported (issue #48 L2).
    motionState: typeof data.motionState === "string" ? data.motionState : null,
  };
}

/**
 * Fingerprints the lifecycle-relevant fields of a fleet event so unchanged
 * state can be skipped by the serialized writer's dedup.
 */
function lifecycleFingerprint(
  state: ReturnType<typeof fleetLifecycleState>,
): string {
  // Moving <-> stopped flips are not fingerprinted (issue #596, D9): only losing
  // or regaining the signal ("uncertain") forces a write. The current value is
  // still saved whenever another field changes.
  return JSON.stringify({
    ...state,
    motionState: state.motionState === "uncertain",
  });
}

/** Clamps a delay value to a non-negative safe integer, defaulting to 0. */
function delayRevision(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : 0;
}

/** Clamps a delay in minutes to 0..1440 (one day), defaulting to 0. */
function normalizedDelayMinutes(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1440
    ? Number(value)
    : 0;
}

/**
 * Whether the ride an automatic turnaround arms is the admin-only return (#662
 * D1: not passenger-visible, not boardable): the reverse ride from the last
 * stop Z back to the first stop A, after a forward ride ended at Z. It is
 * decided by direction, never by alternation, so a chain that began in reverse
 * (an automatic start at Z) still turns into a passenger-visible forward ride.
 * Every forward ride stays passenger-visible, and so does a loop route's next
 * lap (it keeps the completed lap's direction) and the return on a route that
 * sets `returnTripPassengerVisible: true` (a morning pickup route).
 */
export const TURNED_BACK_COMPLETION_REASON = "turned_back";

/** Whether route processing proved that this ride's bus is driving its route backwards (`routeTravel.ts`). */
function rideTurnedBack(data: Record<string, unknown>): boolean {
  const mark = data.turnedBack as { sessionId?: unknown } | null | undefined;
  return typeof data.sessionId === "string" && mark?.sessionId === data.sessionId;
}

/**
 * The return of a ride that ended because its bus turned back arms on any
 * fresh, reliable fix: the bus is under way, so it never stands at the
 * destination as `automaticTurnaroundIsReady` asks.
 */
function turnaroundReady(live: Record<string, unknown>, destination: RouteStop, now: number): boolean {
  const position = { lat: Number(live.lat), lng: Number(live.lng) };
  return automaticTurnaroundIsReady({
    now,
    telemetryTimestamp: Number(live.timestamp),
    eligibleAt: Number(live.turnaroundEligibleAt),
    minimumSampleTimestamp: Number(live.turnaroundSampledAt ?? live.turnaroundEligibleAt),
    motionState: rideTurnedBack(live) && live.motionState !== "uncertain" ? "stopped" : live.motionState,
    gpsHdop: live.gpsHdop,
    position,
    destination: rideTurnedBack(live) ? position : destination,
  });
}

export function adminOnlyReturnTrip(
  completedDirection: RideDirection,
  direction: RideDirection,
  route: Record<string, unknown> | undefined,
): boolean {
  return completedDirection === "forward" && direction === "reverse" && route?.returnTripPassengerVisible !== true;
}

/**
 * Claims and arms the next ride after a completed bus has dwelled stopped at
 * the endpoint: the opposite direction, or the same one for a loop route. RTDB supplies the cross-replica claim; Firestore supplies
 * the durable unique-bus lock. A crash after the durable commit is recovered
 * on the leader's completed-node snapshot or the next accepted telemetry fix,
 * reusing the lock-owned return session rather than creating another claim.
 * Returns "void" when the durable check refused because the return can never
 * arm (another operator, route assignment or stops), so the caller releases it.
 */
async function maybeArmAutomaticTurnaround(
  data: Record<string, unknown>,
  naturalStops: RouteStop[],
  nodeRef: Reference,
): Promise<boolean | "void"> {
  const previousDirection = lifecycleDirection(data);
  if (!previousDirection) return false;
  const completedStops = stopsInRideDirection(naturalStops, previousDirection);
  const completedDestination = completedStops.at(-1);
  const previousSessionId = normalizeIdentifier(data.sessionId);
  const busId = normalizeIdentifier(data.busId);
  const routeId = normalizeIdentifier(data.routeId);
  const driverId = normalizeIdentifier(data.driverId);
  const now = Date.now();
  if (
    !completedDestination ||
    !previousSessionId ||
    !busId ||
    !routeId ||
    !driverId ||
    !turnaroundReady(data, completedDestination, now)
  ) {
    return false;
  }

  // A bus that turned back and is already at the first stop has made its return: the next service is what is ahead.
  const alreadyBack = rideTurnedBack(data) && previousDirection === "forward" &&
    haversineMeters({ lat: Number(data.lat), lng: Number(data.lng) }, naturalStops[0]) <= RETURN_END_RADIUS_M;
  const direction = alreadyBack ? previousDirection : automaticTurnaroundDirection(naturalStops, previousDirection);
  const stops = stopsInRideDirection(naturalStops, direction);
  const origin = stops[0];
  const destination = stops.at(-1)!;
  const sessionRef = db.collection("ride_sessions").doc();
  const claim = await workerRtdbTransaction(nodeRef, (current) => {
    const live = current as Record<string, unknown> | null;
    const claimedAt = Number(live?.turnaroundClaimedAt);
    const claimIsFresh =
      typeof live?.turnaroundClaimId === "string" &&
      Number.isFinite(claimedAt) &&
      now - claimedAt < TURNAROUND_CLAIM_STALE_MS;
    if (
      !live ||
      live.sessionId !== previousSessionId ||
      live.tripState !== "completed" ||
      claimIsFresh ||
      !turnaroundReady(live, completedDestination, now)
    ) {
      return;
    }
    return {
      ...live,
      turnaroundClaimId: sessionRef.id,
      turnaroundClaimedAt: now,
    };
  });
  if (!claim.committed) return false;

  const lockRef = db.collection("_active_bus_locks").doc(busId);
  const completedSessionRef = db.collection("ride_sessions").doc(previousSessionId);
  const activeRideRef = db.collection("active_rides").doc(`${busId}_${routeId}`);
  const driverRef = db.collection("drivers").doc(driverId);
  const busRef = db.collection("buses").doc(busId);
  let durableCreated = false;
  let returnVoid = false;
  let adminOnlyReturn = false;
  try {
    durableCreated = await workerTransaction(db, async (transaction) => {
      returnVoid = false;
      const [lock, completedSession, driver, bus, fleet, routeDoc] = await Promise.all([
        transaction.get(lockRef),
        transaction.get(completedSessionRef),
        transaction.get(driverRef),
        transaction.get(busRef),
        transaction.get(db.collection("bus_locations").doc(busId)),
        transaction.get(db.collection("routes").doc(routeId)),
      ]);
      const completed = completedSession.data();
      const assignedRoutes = Array.isArray(bus.data()?.assignedRoutes)
        ? bus.data()?.assignedRoutes
        : typeof bus.data()?.assignedRouteId === "string"
          ? [bus.data()?.assignedRouteId]
          : [];
      // These never change back by themselves; waiting on them only holds the
      // bus. A held lock or a missing intent is the durable restore's to settle.
      const journey = fleet.data()?.terminalJourney;
      returnVoid = !lock.exists && (
        (journey?.sessionId === previousSessionId && journey?.consumedBy === null &&
          journey?.directionEndpointVersion !== endpointSnapshotVersion(naturalStops)) ||
        !driver.exists ||
        driver.data()?.assignedBusId !== busId ||
        !bus.exists ||
        !assignedRoutes.includes(routeId));
      if (
        lock.exists ||
        !completedSession.exists ||
        completed?.status !== "completed" ||
        completed?.direction !== previousDirection ||
        !Number.isFinite(completed?.terminalArrivalConfirmedAt) ||
        fleet.data()?.terminalJourney?.sessionId !== previousSessionId ||
        fleet.data()?.terminalJourney?.direction !== previousDirection ||
        fleet.data()?.terminalJourney?.consumedBy !== null ||
        fleet.data()?.terminalJourney?.directionEndpointVersion !== endpointSnapshotVersion(naturalStops) ||
        completed?.busId !== busId ||
        completed?.routeId !== routeId ||
        completed?.driverId !== driverId ||
        !driver.exists ||
        driver.data()?.assignedBusId !== busId ||
        !bus.exists ||
        !assignedRoutes.includes(routeId)
      ) {
        return false;
      }
      adminOnlyReturn = adminOnlyReturnTrip(previousDirection, direction, routeDoc.data());
      transaction.create(sessionRef, {
        id: sessionRef.id,
        busId,
        driverId,
        routeId,
        adminOnlyReturn,
        direction,
        originStopId: origin.id,
        destinationStopId: destination.id,
        armedAt: now,
        status: "armed",
        directionState: "resolved",
        directionEndpointVersion: endpointSnapshotVersion(naturalStops),
        directionFirestoreSynced: true,
        automaticTurnaround: true,
        previousSessionId,
        passengers: {},
        stopsReached: {},
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.create(lockRef, {
        busId,
        routeId,
        driverId,
        sessionId: sessionRef.id,
        direction,
        directionState: "resolved",
        directionEndpointVersion: endpointSnapshotVersion(naturalStops),
        directionFirestoreSynced: true,
        automaticTurnaround: true,
        adminOnlyReturn,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.set(activeRideRef, {
        sessionId: sessionRef.id,
        busId,
        driverId,
        routeId,
        direction,
        originStopId: origin.id,
        destinationStopId: destination.id,
        status: "active",
        tripState: "pre_departure",
        currentStopIndex: 0,
        hasDepartedOrigin: false,
        delayMinutes: 0,
        delayUpdatedAt: 0,
        directionState: "resolved",
        directionEndpointVersion: endpointSnapshotVersion(naturalStops),
        directionFirestoreSynced: true,
        automaticTurnaround: true,
        adminOnlyReturn,
        previousSessionId,
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.set(db.collection("bus_locations").doc(busId), {
        terminalJourney: { consumedBy: sessionRef.id },
      }, { merge: true });
      return true;
    });
    if (!durableCreated) return returnVoid ? "void" : false;
    clearFailedLockChecks(busId);

    const activated = await workerRtdbTransaction(nodeRef, (current) => {
      const live = current as Record<string, unknown> | null;
      if (
        !live ||
        live.sessionId !== previousSessionId ||
        live.tripState !== "completed" ||
        live.turnaroundClaimId !== sessionRef.id
      ) {
        return;
      }
      return {
        ...withoutLiveRouteContext(live),
        sessionId: sessionRef.id,
        driverId,
        direction,
        originStopId: origin.id,
        destinationStopId: destination.id,
        status: "active",
        deviceState: "online",
        tripState: "pre_departure",
        currentStopIndex: 0,
        hasDepartedOrigin: false,
        terminalArrival: null,
        // It began before this fix, so stops already behind it may have passed unobserved.
        gnssGap: rideTurnedBack(live) && direction === "forward" ? { sessionId: sessionRef.id, since: now - UNHEARD_START_MS } : null,
        delayMinutes: 0,
        delayUpdatedAt: 0,
        directionState: "resolved",
        directionEndpointVersion: endpointSnapshotVersion(naturalStops),
        directionFirestoreSynced: true,
        automaticTurnaround: true,
        adminOnlyReturn,
        previousSessionId,
        completedAt: null,
        turnaroundEligibleAt: null,
        turnaroundSampledAt: null,
        turnaroundClaimId: null,
        turnaroundClaimedAt: null,
        turnedBack: null,
        // A literal time: telemetry transactions copy the node back, so a
        // server-value placeholder would return as the SDK's local estimate.
        lifecycleUpdatedAt: Date.now(),
      };
    });
    if (activated.committed) {
      activeRideWrites.invalidate(`${busId}_${routeId}`);
    }
    return activated.committed;
  } finally {
    if (!durableCreated) {
      await workerRtdbTransaction(nodeRef, (current) => {
        const live = current as Record<string, unknown> | null;
        if (!live || live.turnaroundClaimId !== sessionRef.id) return;
        return {
          ...live,
          turnaroundClaimId: null,
          turnaroundClaimedAt: null,
        };
      });
    }
  }
}

/**
 * Ride fields a completed node drops when its return window passes; lastCompleted* stay for passenger feedback.
 * The direction's resolution source and time go too: the next session resolves its own.
 */
const EXPIRED_COMPLETION_FIELDS = [
  "sessionId", "driverId", "direction", "directionState", "directionEndpointVersion", "directionFirestoreSynced",
  "directionResolutionSource", "directionResolvedAt",
  "originStopId", "destinationStopId", "tripState", "currentStopIndex", "hasDepartedOrigin", "terminalArrival",
  "terminalArrivalConfirmedAt", "gnssGap", "atStop", "unobservedStops", "delayMinutes", "delayUpdatedAt",
  "automaticTurnaround", "previousSessionId", "completedAt", "turnaroundEligibleAt", "turnaroundSampledAt",
  "turnaroundClaimId", "turnaroundClaimedAt", "adminOnlyReturn", "turnedBack",
] as const;

/**
 * Returns a completed bus whose return can no longer arm to device presence,
 * so the next accepted fix goes through automatic admission, which voids the
 * durable intent, instead of the node holding the old session indefinitely.
 * The return can no longer arm once its window passed with the bus away from
 * the completed destination, at once when the route's stops changed, and when
 * the turnaround's durable check found another operator or route assignment
 * (`returnVoid`).
 */
async function retireExpiredCompletion(
  data: Record<string, unknown>,
  naturalStops: RouteStop[],
  nodeRef: Reference,
  returnVoid = false,
): Promise<boolean> {
  const direction = lifecycleDirection(data);
  const destination = direction ? stopsInRideDirection(naturalStops, direction).at(-1) : undefined;
  const endpointVersion = endpointSnapshotVersion(naturalStops);
  // An unreadable route (no version) says nothing about the stops.
  const stopsChanged = (live: Record<string, unknown>) => endpointVersion !== null &&
    typeof live.directionEndpointVersion === "string" && live.directionEndpointVersion !== endpointVersion;
  const holds = (live: Record<string, unknown>, now: number) =>
    !returnVoid && !stopsChanged(live) && returnIntentHolds(live, now, live, destination);
  if (!destination || holds(data, Date.now())) return false;
  const retired = await workerRtdbTransaction(nodeRef, (current) => {
    const live = current as Record<string, unknown> | null;
    const now = Date.now();
    const claimedAt = Number(live?.turnaroundClaimedAt);
    if (
      !live ||
      live.sessionId !== data.sessionId ||
      live.tripState !== "completed" ||
      holds(live, now) ||
      (typeof live.turnaroundClaimId === "string" && Number.isFinite(claimedAt) && now - claimedAt < TURNAROUND_CLAIM_STALE_MS)
    ) {
      return;
    }
    const next = withoutLiveRouteContext(live);
    for (const field of EXPIRED_COMPLETION_FIELDS) delete next[field];
    return { ...next, status: "offline", lifecycleUpdatedAt: now };
  });
  if (retired.committed) {
    console.info("[TripState] Return can no longer arm; bus back to automatic service", {
      busId: data.busId, routeId: data.routeId, sessionId: data.sessionId,
    });
  }
  return retired.committed;
}

/** A waking bus is at an end of its return within this distance: the first fixes after a cold start can be a few hundred metres off. */
const RETURN_END_RADIUS_M = 500;

/**
 * Whether a ride whose tracker just woke is left over from an earlier service,
 * and would take over or hide the one that starts now:
 * - a new service window of its route began during the silence. The clock
 *   decides, as it does for a route change. Two waiting rides stay: a return
 *   whose bus still stands at the return's first stop, because that empty
 *   drive is still ahead and must stay admin-only, and the passenger ride that
 *   a finished return armed, because that is the coming service's own ride;
 * - a return, unless passengers are riding it, whose bus is at the return's
 *   last stop: it was driven with the tracker off.
 * A return woken on the way within the same service is kept, so the drive back
 * stays admin-only however late its first fix is.
 */
function isLeftoverRide(data: Record<string, unknown>, naturalStops: RouteStop[]): boolean {
  const newService = silencePassedIntoNewService(data);
  const waiting = data.automaticTurnaround === true && data.tripState === "pre_departure";
  const direction = lifecycleDirection(data);
  const adminOnly = data.adminOnlyReturn === true;
  if (!adminOnly && !(waiting && direction === "reverse")) return newService && !waiting;
  const stops = direction ? stopsInRideDirection(naturalStops, direction) : [];
  if (stops.length < 2) return newService;
  const position = { lat: Number(data.lat), lng: Number(data.lng) };
  const toFirst = haversineMeters(position, stops[0]), toLast = haversineMeters(position, stops[stops.length - 1]);
  if (toLast <= RETURN_END_RADIUS_M && toLast < toFirst) return true;
  return newService && (!waiting || toFirst > RETURN_END_RADIUS_M);
}

/**
 * Settles a ride whose tracker came back after a silence that ingest marked
 * with `rideSilence` (over 15 min for a ride under way). Under
 * wake-on-traffic the waking fix reaches the ride before any reconciler pass,
 * and would otherwise refresh its activity so it is never closed. The
 * reconciler decides from the time the silence began: an abandoned ride is
 * interrupted, and a ride that reached no stop for the no-progress threshold
 * is completed; either way its live node is removed, so the next fix goes to
 * automatic admission. A ride left over from an earlier service ends without a
 * time limit (`isLeftoverRide`). Any other ride drops the marker and carries on.
 */
async function settleSilentRide(data: Record<string, unknown>, naturalStops: RouteStop[], nodeRef: Reference): Promise<void> {
  const sessionId = String(data.sessionId);
  const since = rideSilenceSince(data);
  const outcome = isLeftoverRide(data, naturalStops)
    ? await reconcileSilentRide(sessionId, { leftover: true })
    : await reconcileSilentRide(sessionId);
  if (outcome === "interrupted" || outcome === "completed") {
    console.info("[TripState] Silent ride closed on its tracker's return", {
      busId: data.busId, routeId: data.routeId, sessionId, outcome,
    });
    return;
  }
  await workerRtdbTransaction(nodeRef, (current) => {
    const live = current as Record<string, unknown> | null;
    if (!live || live.sessionId !== sessionId || rideSilenceSince(live) !== since) return;
    const next = { ...live };
    delete next.rideSilence;
    return next;
  });
}

/** Tracks non-blocking lifecycle work so shutdown can still flush it. */
function trackBackgroundTask(
  task: Promise<unknown>,
  failureMessage: string,
): Promise<void> {
  const tracked = task
    .then(() => undefined)
    .catch((error) => {
      // Surface through the failure tracker too (issue #38): sustained
      // failures escalate to an error-level alert and show up on /health.
      recordBackgroundFailure(
        "tripState.backgroundTask",
        "Trip-state background task",
        failureMessage,
        error,
      );
    })
    .finally(() => {
      backgroundTasks.delete(tracked);
    });
  backgroundTasks.add(tracked);
  return tracked;
}

/**
 * Signal-loss history for one raw fix. An engine restart replays every live
 * node, so a fix whose loss is already recorded keeps its original time.
 */
function signalLossFields(location: NonNullable<ReturnType<typeof journeyLocation>>, recorded: unknown) {
  const key = `lost_${location.sampledAt}_${location.seq ?? 0}`;
  if (recorded && typeof recorded === "object" && key in recorded) return {};
  const observedAt = Date.now();
  return { lastSignalLostAt: observedAt,
    connectionEvents: { [key]: { type: "signal_lost", observedAt, location } } };
}

/**
 * Firestore is the durable fleet-state store, not a second telemetry stream.
 * Persist lifecycle changes and a final raw fix at signal loss/completion;
 * ordinary location heartbeats remain in RTDB.
 */
function persistFleetState(
  data: Record<string, unknown>,
  lastSeen: string,
): void {
  const busId = normalizeIdentifier(data.busId);
  if (!busId) return;

  const state = fleetLifecycleState(data);
  const sessionId = normalizeIdentifier(data.sessionId);
  if (!sessionId) return;
  const fingerprint = lifecycleFingerprint(state);

  // RTDB child events can arrive faster than Firestore commits. Serialize
  // lifecycle writes per bus so an older transition cannot finish after a
  // newer one and overwrite the durable fleet state.
  void fleetWrites.enqueue(busId, fingerprint, async () => {
    const lockRef = db.collection("_active_bus_locks").doc(busId);
    const locationRef = db.collection("bus_locations").doc(busId);
    // A failed lock check is remembered for 30 s instead of repeated per fix.
    if (lockCheckRecentlyFailed(busId, sessionId)) { fleetWrites.retry(busId, fingerprint); return; }
    try {
      const persisted = await workerTransaction(db, async (transaction) => {
        const lock = await transaction.get(lockRef);
        const sessionRef = db.collection("ride_sessions").doc(sessionId);
        const session = data.deviceState === "offline" ? await transaction.get(sessionRef) : null;
        if (!lock.exists || normalizeIdentifier(lock.data()?.sessionId) !== sessionId) {
          return false;
        }
        transaction.set(locationRef, { ...state, lastSeen }, { merge: true });
        const lastKnownLocation = newerJourneyLocation(data, session?.data()?.lastKnownLocation);
        if (session?.exists && lastKnownLocation) {
          transaction.set(sessionRef, { lastKnownLocation,
            ...signalLossFields(lastKnownLocation, session.data()?.connectionEvents) }, { merge: true });
          transaction.set(locationRef, { lastKnownLocation }, { merge: true });
        }
        return true;
      });
      // The lock check failed, so this state was not persisted. Allow a later
      // identical event to retry instead of suppressing it as a no-change.
      if (!persisted) { fleetWrites.retry(busId, fingerprint); rememberFailedLockCheck(busId, sessionId); }
    } catch (error) {
      // Do not discard a newer fingerprint when an earlier queued write fails.
      fleetWrites.retry(busId, fingerprint);
      console.warn("[TripState] Failed to persist fleet lifecycle state:", error);
      requestLifecycleReplay?.();
    }
  }).catch(error => {
    requestLifecycleReplay?.();
    recordBackgroundFailure("worker.lifecycleAdmission", "Lifecycle admission", "[TripState] Fleet write not admitted:", error);
  });
}

/**
 * Persists an offline fleet projection only when no newer session owns the
 * bus. Reading the active lock in the same Firestore transaction prevents a
 * completed node on one route from racing a fresh shift on another route.
 * The projection says the device is offline, except for a completed ride's
 * node (`mirrorDevicePresence`): its tracker may still be reporting, and
 * device presence there is the node's, which telemetry keeps.
 */
async function persistOfflineFleetState(
  data: Record<string, unknown>,
  lastSeen: string,
  confirmMissing?: () => Promise<boolean>,
  signalLost = false,
  { mirrorDevicePresence = false }: { mirrorDevicePresence?: boolean } = {},
): Promise<boolean> {
  const busId = normalizeIdentifier(data.busId);
  if (!busId) return false;
  const expectedSessionId = normalizeIdentifier(data.sessionId);
  const state = fleetLifecycleState({
    ...data,
    status: "offline",
    deviceState: mirrorDevicePresence && data.deviceState === "online" ? "online" : "offline",
  });
  // A completed ride's projection does not record a signal loss.
  const recordSignalLoss = signalLost || data.signalState === "lost" || Boolean(confirmMissing);
  const fingerprint = JSON.stringify([lifecycleFingerprint(state), recordSignalLoss ? journeyLocation(data) : null]);
  const lockRef = db.collection("_active_bus_locks").doc(busId);
  const locationRef = db.collection("bus_locations").doc(busId);
  try {
    const persisted = await fleetWrites.enqueue(busId, fingerprint, async () => {
      if (confirmMissing && !(await confirmMissing())) return false;
      return workerTransaction(db, async (transaction) => {
        const lock = await transaction.get(lockRef);
        const sessionRef = expectedSessionId ? db.collection("ride_sessions").doc(expectedSessionId) : null;
        const session = sessionRef ? await transaction.get(sessionRef) : null;
        const lockSessionId = normalizeIdentifier(lock.data()?.sessionId);
        if (
          lock.exists &&
          (!expectedSessionId || lockSessionId !== expectedSessionId)
        ) {
          return false;
        }
        transaction.set(locationRef, { ...state, lastSeen }, { merge: true });
        const lastKnownLocation = newerJourneyLocation(data, session?.data()?.lastKnownLocation);
        if (lastKnownLocation) {
          transaction.set(locationRef, { lastKnownLocation }, { merge: true });
          if (sessionRef && session?.exists) transaction.set(sessionRef, {
            lastKnownLocation,
            ...(recordSignalLoss ? signalLossFields(lastKnownLocation, session.data()?.connectionEvents) : {}),
          }, { merge: true });
        }
        return true;
      });
    });
    // The lock check failed, so this state was not persisted. Allow a later
    // identical event to retry instead of suppressing it as a no-change.
    if (!persisted) fleetWrites.retry(busId, fingerprint);
    return persisted;
  } catch (error) {
    fleetWrites.retry(busId, fingerprint);
    requestLifecycleReplay?.();
    throw error;
  }
}

/** Loads one route with request coalescing and a short cache for missing IDs. */
async function ensureRouteLoaded(routeId: string): Promise<RouteStop[]> {
  const cached = routeStopsCache.get(routeId);
  if (cached) return cached;
  const suppressUntil = missingRouteUntil.get(routeId);
  if (suppressUntil && Date.now() < suppressUntil) return [];
  if (suppressUntil) missingRouteUntil.delete(routeId);
  const pending = routeLoadPromises.get(routeId);
  if (pending) return pending;

  const load = (async () => {
    try {
      const routeDoc = await db.collection("routes").doc(routeId).get();
      if (!routeDoc.exists) {
        missingRouteUntil.set(routeId, Date.now() + MISSING_ROUTE_TTL_MS);
        cacheRoute(routeId, undefined);
        return [];
      }
      const routeData = routeDoc.data();
      missingRouteUntil.delete(routeId);
      cacheRoute(routeId, routeData);
      return routeStopsCache.get(routeId) ?? [];
    } catch (err) {
      console.error(`[TripState] Failed to load route ${routeId}:`, err);
      // An unreadable route is not an empty one: reducing against no stops
      // rewinds progress. Use what the watcher delivered meanwhile, or fail
      // the sample so the per-node queue retries it through replay.
      const delivered = routeStopsCache.get(routeId);
      if (delivered) return delivered;
      throw err;
    } finally {
      routeLoadPromises.delete(routeId);
    }
  })();
  routeLoadPromises.set(routeId, load);
  return load;
}

/** Replaces the validated stop cache for one route, or evicts a deleted route. */
function cacheRoute(routeId: string, routeData: Record<string, any> | undefined): void {
  if (!routeData) {
    routeStopsCache.delete(routeId);
    return;
  }
  const stops = Array.isArray(routeData.stops)
    ? routeData.stops.filter(
        (stop: any) =>
          Number.isFinite(stop?.lat) &&
          stop.lat >= -90 &&
          stop.lat <= 90 &&
          Number.isFinite(stop?.lng) &&
          stop.lng >= -180 &&
          stop.lng <= 180,
      ).map((stop: any) => ({
        id: typeof stop.id === "string" ? stop.id : "",
        lat: stop.lat,
        lng: stop.lng,
        name: typeof stop.name === "string" ? stop.name : "",
      }))
    : [];
  routeStopsCache.set(routeId, stops);
}

/** Builds the durable active-ride document ID from normalized identifiers. */
function activeRideDocumentId(
  data: Record<string, unknown>,
): string | null {
  const busId = normalizeIdentifier(data.busId);
  const routeId = normalizeIdentifier(data.routeId);
  return busId && routeId
    ? `${busId}_${routeId}`
    : null;
}

/** An open GNSS gap belongs to one session; never carry it into another ride. */
function liveGnssGapSince(data: Record<string, unknown>): number | null {
  const gap = data.gnssGap as { sessionId?: unknown; since?: unknown } | null | undefined;
  return gap && typeof data.sessionId === "string" && gap.sessionId === data.sessionId &&
    typeof gap.since === "number" && Number.isFinite(gap.since) ? gap.since : null;
}

/** How long after an outage its start still matters to an engine that has no earlier fix of the ride. */
const RECENT_OUTAGE_MS = 5 * 60_000;

/**
 * When the outage that just ended for this ride began, as ingest recorded it.
 * An engine that started with the first fix after it has not seen the fix
 * before, and would otherwise measure the outage from now.
 */
function recentOutageSince(data: Record<string, unknown>): number | null {
  const outage = data.outage as { sessionId?: unknown; since?: unknown; until?: unknown } | null | undefined;
  return outage && typeof data.sessionId === "string" && outage.sessionId === data.sessionId &&
    typeof outage.since === "number" && typeof outage.until === "number" &&
    Number(data.timestamp) - outage.until <= RECENT_OUTAGE_MS ? outage.since : null;
}

/** When telemetry became continuous again after this session's open gap, if it has. */
function liveGnssGapUntil(data: Record<string, unknown>): number | null {
  const since = liveGnssGapSince(data);
  const until = (data.gnssGap as { until?: unknown } | null | undefined)?.until;
  return since !== null && typeof until === "number" && Number.isFinite(until) && until >= since ? until : null;
}

/** The highest stop index that gap's outage could have hidden, once telemetry resumed. */
function liveGnssGapHiddenThrough(data: Record<string, unknown>): number | null {
  const through = (data.gnssGap as { hiddenThrough?: unknown } | null | undefined)?.hiddenThrough;
  return liveGnssGapUntil(data) !== null && Number.isSafeInteger(through) ? through as number : null;
}

/**
 * Stops this session passed without observing them (GNSS gap or outside the
 * arrival corridor). Bounded by the itinerary; never carried into another ride.
 */
function liveUnobservedStops(data: Record<string, unknown>, stopCount: number): number[] {
  const record = data.unobservedStops as { sessionId?: unknown; indices?: unknown } | null | undefined;
  if (!record || typeof data.sessionId !== "string" || record.sessionId !== data.sessionId) return [];
  const raw = Array.isArray(record.indices) ? record.indices
    : record.indices && typeof record.indices === "object" ? Object.values(record.indices) : [];
  return mergedStopIndices(raw, [], stopCount);
}

function mergedStopIndices(existing: readonly unknown[], added: readonly number[], stopCount: number): number[] {
  return [...new Set([...existing, ...added])]
    .filter((index): index is number => Number.isSafeInteger(index) && Number(index) >= 0 && Number(index) < stopCount)
    .sort((left, right) => left - right);
}

/** The stop this session's bus is at; another ride's value never carries over. */
function liveAtStopIndex(data: Record<string, unknown>): number | null {
  const record = data.atStop as { sessionId?: unknown; index?: unknown } | null | undefined;
  return record && typeof data.sessionId === "string" && record.sessionId === data.sessionId &&
    Number.isSafeInteger(record.index) && Number(record.index) >= 0 ? Number(record.index) : null;
}

/** The engine handles a live fix within seconds of its receipt; an older one is a replay. */
const REPLAYED_FIX_AGE_MS = 60_000;

/** Serializes the durable active-ride lifecycle write for one ride. */
function persistActiveRideLifecycle(
  data: Record<string, unknown>,
  tripState: "pre_departure" | "in_service",
  currentStopIndex: number,
  hasDepartedOrigin: boolean,
  stops: RouteStop[],
  terminalArrival: TerminalArrivalEvidence | null = null,
  gnssGapSince: number | null = null,
  skippedStopIndices: readonly number[] = [],
  unobservedStopIndices: readonly number[] = [],
): Promise<RideCheckpoint | undefined> {
  const documentId = activeRideDocumentId(data);
  const busId = normalizeIdentifier(data.busId);
  const sessionId = normalizeIdentifier(data.sessionId);
  const direction = lifecycleDirection(data);
  if (
    !documentId ||
    !busId ||
    !sessionId ||
    data.status !== "active" ||
    typeof data.driverId !== "string" ||
    !direction
  ) {
    return Promise.resolve(undefined);
  }
  const delayUpdatedAt = delayRevision(data.delayUpdatedAt);
  const delayMinutes = normalizedDelayMinutes(data.delayMinutes);
  const state = {
    sessionId,
    busId: data.busId,
    driverId: data.driverId,
    routeId: data.routeId,
    direction,
    originStopId: normalizeIdentifier(data.originStopId),
    destinationStopId: normalizeIdentifier(data.destinationStopId),
    status: "active",
    tripState,
    currentStopIndex,
    hasDepartedOrigin,
    terminalArrival,
    gnssGapSince,
    adminOnlyReturn: data.adminOnlyReturn === true,
    hasTelemetry: journeyLocation(data) !== null,
    lastRouteVersion: Number.isSafeInteger(data.routeVersion) && Number(data.routeVersion) > 0 ? Number(data.routeVersion) : 0,
    delayMinutes,
    delayUpdatedAt,
  };
  const fingerprint = JSON.stringify(state);
  // A server that wakes re-reads every live node. The last fix of a tracker that
  // went silent before the server slept is saved again then, but is not ride
  // activity: refreshing updatedAt would keep a ride nobody runs open for longer.
  const receivedAt = Number(data.backendReceivedAt ?? data.receivedAt);
  const replayed = receivedAt > 0 && Date.now() - receivedAt > REPLAYED_FIX_AGE_MS;

  return activeRideWrites.enqueue(documentId, fingerprint, async () => {
    const activeRideRef = db.collection("active_rides").doc(documentId);
    const lockRef = db.collection("_active_bus_locks").doc(busId);
    const sessionRef = db.collection("ride_sessions").doc(sessionId);
    if (lockCheckRecentlyFailed(busId, sessionId)) { activeRideWrites.retry(documentId, fingerprint); return undefined; }
    try {
      const persisted = await workerTransaction(db, async (transaction) => {
        const [activeRide, lock, session] = await Promise.all([
          transaction.get(activeRideRef),
          transaction.get(lockRef),
          transaction.get(sessionRef),
        ]);
        if (
          !lock.exists ||
          normalizeIdentifier(lock.data()?.sessionId) !== sessionId
        ) {
          return false;
        }
        const durableRevision = delayRevision(activeRide.data()?.delayUpdatedAt);
        const durable = activeRide.data();
        const sameSession = durable?.sessionId === sessionId;
        // Bound the durable index by the itinerary only when it is known, so a
        // same-session checkpoint is never discarded for an unreadable route.
        const durableIndex = sameSession && Number.isSafeInteger(durable?.currentStopIndex) &&
          durable.currentStopIndex >= 0 && (stops.length === 0 || durable.currentStopIndex < stops.length)
          ? Number(durable.currentStopIndex) : 0;
        const checkpoint: RideCheckpoint = {
          tripState: sameSession && durable?.tripState === "in_service" ? "in_service" : tripState,
          currentStopIndex: Math.max(currentStopIndex, durableIndex),
          hasDepartedOrigin: hasDepartedOrigin || (sameSession && durable?.hasDepartedOrigin === true),
          terminalArrival: sameSession && durable?.terminalArrival?.lastSampledAt > Number(data.timestamp)
            ? durable.terminalArrival : terminalArrival,
          lastRouteVersion: Math.max(state.lastRouteVersion,
            sameSession && Number.isSafeInteger(durable?.lastRouteVersion) ? Number(durable.lastRouteVersion) : 0),
        };
        const sessionData = session.data();
        if (session.exists && ["pending", "armed", "active"].includes(sessionData?.status)) {
          const stopsReached = missingStopHistory(
            stops, checkpoint.tripState, checkpoint.currentStopIndex, sessionData?.stopsReached,
            FieldValue.serverTimestamp(), Number(data.currentStopIndex), skippedStopIndices, unobservedStopIndices,
          );
          const activating = checkpoint.tripState === "in_service" && sessionData?.status !== "active";
          const firstLocation = !sessionData?.firstKnownLocation ? journeyLocation(data) : null;
          if (activating || firstLocation || Object.keys(stopsReached).length > 0) {
            transaction.set(sessionRef, {
              ...(firstLocation ? { firstKnownLocation: firstLocation, firstTelemetryAt: firstLocation.sampledAt } : {}),
              ...(activating ? {
                status: "active",
                startTime: sessionData?.startTime ?? Date.now(),
                activatedAt: FieldValue.serverTimestamp(),
              } : {}),
              ...(Object.keys(stopsReached).length > 0 ? { stopsReached } : {}),
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
          }
        }
        transaction.set(activeRideRef, {
          ...state,
          ...checkpoint,
          ...(durableRevision > delayUpdatedAt
            ? {
                delayMinutes: normalizedDelayMinutes(activeRide.data()?.delayMinutes),
                delayUpdatedAt: durableRevision,
              }
            : {}),
          ...(replayed && sameSession && durable?.updatedAt ? {} : { updatedAt: FieldValue.serverTimestamp() }),
        }, { merge: true });
        return checkpoint;
      });
      // The lock check failed, so this state was not persisted. Allow a later
      // identical event to retry instead of suppressing it as a no-change.
      if (!persisted) { activeRideWrites.retry(documentId, fingerprint); rememberFailedLockCheck(busId, sessionId); }
      else if (
        persisted.tripState !== tripState || persisted.currentStopIndex !== currentStopIndex ||
        persisted.hasDepartedOrigin !== hasDepartedOrigin
      ) activeRideWrites.retry(documentId, fingerprint);
      return persisted || undefined;
    } catch (error) {
      activeRideWrites.retry(documentId, fingerprint);
      console.warn(
        `[TripState] Failed to persist active ride ${documentId}:`,
        error,
      );
      // Surface to the telemetry handler, which logs its own context.
      throw error;
    }
  });
}

/** Starts the leader-owned trip engine and returns its idempotent async stop hook. */
export function startTripStateEngine(): () => Promise<void> {
  console.log("🚀 Trip State Engine started, listening to RTDB /activeBuses");
  const busesRef = rtdb.ref("activeBuses");
  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  const intakeFingerprints = new LruCache<string, string>(MAX_CACHE_ENTRIES);
  type ReplayItem = { kind: "live"; snapshot: DataSnapshot } | { kind: "fleet"; document: QueryDocumentSnapshot };
  const replay = createPagedLifecycleReplay<ReplayItem>({
    hasCapacity: () => {
      const intake = telemetryWrites.snapshot(); const durable = durableExecution.snapshot();
      return !stopping && intake.pending + 25 <= intake.maxPending && durable.pending + 25 <= durable.maxPending;
    },
    async readPage(cursor, limit) {
      assertWorkerLeadership();
      if (!cursor?.startsWith("fleet:")) {
        let query = busesRef.orderByKey();
        if (cursor) query = query.startAfter(cursor.slice("live:".length));
        const snapshot = await query.limitToFirst(limit).once("value");
        const items: ReplayItem[] = [];
        snapshot.forEach(child => { items.push({ kind: "live", snapshot: child }); });
        return { items, nextCursor: items.length === limit ? `live:${(items.at(-1)! as { snapshot: DataSnapshot }).snapshot.key}` : "fleet:" };
      }
      let query = db.collection("bus_locations").orderBy(FieldPath.documentId()).limit(limit);
      if (cursor !== "fleet:") query = query.startAfter(cursor.slice("fleet:".length));
      const page = await query.get();
      return { items: page.docs.map(document => ({ kind: "fleet" as const, document })),
        nextCursor: page.size === limit ? `fleet:${page.docs.at(-1)!.id}` : null };
    },
    async admit(item) {
      assertWorkerLeadership();
      if (stopping) return false;
      if (item.kind === "live") return enqueueLiveSnapshot(item.snapshot, true);
      const data = item.document.data();
      const busId = item.document.id; const routeId = normalizeIdentifier(data.routeId);
      if (!routeId || data.status === "offline") return true;
      // A dropped child_removed event is discoverable from durable fleet state.
      // Read current presence and ownership; never borrow a newer route's lock.
      const live = await rtdb.ref(`activeBuses/${busId}_${routeId}`).once("value");
      if (live.exists()) return true;
      const canonical = await workerTransaction(db, async transaction => {
        const [lock, ride] = await Promise.all([
          transaction.get(db.collection("_active_bus_locks").doc(busId)),
          transaction.get(db.collection("active_rides").doc(`${busId}_${routeId}`)),
        ]);
        return { owner: lock.data(), ride: ride.data() };
      });
      const { owner, ride } = canonical;
      if (owner && (owner.routeId !== routeId || owner.driverId !== data.driverId)) return true;
      if (owner && (!ride || ride.sessionId !== owner.sessionId || ride.routeId !== routeId || ride.driverId !== owner.driverId)) return true;
      await persistOfflineFleetState({ ...data, ...(owner ? ride : {}), busId,
        sessionId: owner?.sessionId ?? data.sessionId ?? null }, new Date().toISOString(),
        async () => !(await rtdb.ref(`activeBuses/${busId}_${routeId}`).once("value")).exists());
      return true;
    },
    onError: error => recordBackgroundFailure("worker.lifecycleReplay", "Lifecycle replay", "[TripState] Lifecycle recovery page failed:", error),
  });
  const requestReplay = () => { intakeFingerprints.clear(); replay.request(); };
  requestLifecycleReplay = requestReplay;
  replayStatus = replay.snapshot;
  const replayTimer = setInterval(() => { void replay.tick(); }, 1_000);
  replayTimer.unref();
  // Cold start must also discover missed removals in durable fleet state.
  replay.request();
  // The stop cache rides on the process's shared `routes` listener (issue
  // #596); routeCatalogWatcher.ts owns the 1 s to 30 s reconnect backoff.
  let routeCacheUnsubscribe: (() => void) | null = subscribeRouteCatalog({
    snapshot: (snapshot) => {
      if (stopping) return;
      snapshot.docChanges().forEach((change) => {
        const routeId = change.doc.id;
        if (change.type === "removed") {
          missingRouteUntil.set(routeId, Date.now() + MISSING_ROUTE_TTL_MS);
          cacheRoute(routeId, undefined);
          return;
        }
        missingRouteUntil.delete(routeId);
        cacheRoute(routeId, change.doc.data());
      });
    },
    error: (error) => {
      if (stopping) return;
      console.error("[TripState] Route cache watcher failed:", error);
    },
  });

  /** Applies one ordered RTDB telemetry snapshot to lifecycle state. */
  const processLiveSnapshot = async (
    snapshot: import("firebase-admin/database").DataSnapshot,
  ) => {
    const data = normalizeLiveBusData(snapshot.val(), snapshot.key);
    if (!data) return;
    const nodeKey = snapshot.key || `${data.busId}_${data.routeId}`;

    // Ordinary offline nodes have no ride lifecycle to advance. Completed
    // nodes remain eligible for a guarded automatic turnaround below.
    if (data.status === "offline" && data.tripState !== "completed") {
      if (completedTimeouts.has(nodeKey)) {
        clearTimeout(completedTimeouts.get(nodeKey)!.timeoutId);
        completedTimeouts.delete(nodeKey);
      }
      await persistOfflineFleetState(data, new Date().toISOString());
      return;
    }
    const naturalStops = await ensureRouteLoaded(data.routeId);
    if (data.tripState === "completed") {
      try {
        if (await restoreDurableRide({ busId: data.busId, routeId: data.routeId }, undefined,
          typeof data.turnaroundClaimId === "string" ? data.turnaroundClaimId : null, false)) return;
        const armed =
          Number.isFinite(data.lat) && Number.isFinite(data.lng)
            ? await maybeArmAutomaticTurnaround(
                data,
                naturalStops,
                snapshot.ref,
              )
            : false;
        if (armed !== true && !(await retireExpiredCompletion(data, naturalStops, snapshot.ref, armed === "void"))) {
          await persistOfflineFleetState(data, new Date().toISOString(), undefined, false, { mirrorDevicePresence: true });
        }
      } catch (error) {
        requestReplay();
        console.warn(
          `[TripState] Failed to arm automatic turnaround for ${nodeKey}:`,
          error,
        );
      }
      return;
    }
    // Decide whether a ride waking from a silence was abandoned or stalled
    // before this fix can move it or refresh its activity.
    if (rideSilenceSince(data) !== null) {
      try {
        await settleSilentRide(data, naturalStops, snapshot.ref);
      } catch (error) {
        // The mark stays so the ride is still not moved by its waking fix;
        // a replay asks the leader to settle it again instead of leaving it frozen.
        requestReplay();
        console.warn(`[TripState] Failed to settle silent ride for ${nodeKey}:`, error);
      }
      return;
    }
    if (!Number.isFinite(data.lat) || !Number.isFinite(data.lng)) return;
    const direction = lifecycleDirection(data);
    // Pending direction is operational state, not an implicit forward ride.
    // Keep fleet visibility, but wait for telemetryRouteService to claim a
    // direction before deriving stops, completion, or an active-ride mirror.
    if (!direction) {
      persistFleetState(data, new Date().toISOString());
      return;
    }
    const directionStops = stopsInRideDirection(naturalStops, direction);
    // An admin-only return drives straight from the last stop to the first one
    // (#662 D1): it tracks only those two, so it records no intermediate stop.
    const directTerminalLeg = data.adminOnlyReturn === true;
    const stops = directTerminalLeg && directionStops.length > 2
      ? [directionStops[0], directionStops[directionStops.length - 1]]
      : directionStops;
    // A missing or all-invalid route says nothing about position. Keep fleet
    // visibility but never reduce, checkpoint or publish progress against it.
    if (stops.length === 0) {
      persistFleetState(data, new Date().toISOString());
      return;
    }

    const telemetryTimestamp = Number(data.timestamp);
    const cachedTelemetry = processedTelemetry.get(nodeKey);
    const previousTelemetry = cachedTelemetry && cachedTelemetry.sessionId === data.sessionId && cachedTelemetry.direction === direction ? cachedTelemetry : undefined;
    const isNewTelemetry =
      Number.isFinite(telemetryTimestamp) &&
      (!previousTelemetry || telemetryTimestamp > previousTelemetry.timestamp);
    const reduced = isNewTelemetry
      ? reduceTripState({
      lat: data.lat,
      lng: data.lng,
      previousPosition: previousTelemetry
        ? previousTelemetry
        : undefined,
      motionState: data.motionState || "moving",
      currentTripState: data.tripState || "pre_departure",
      currentStopIndex: Number.isInteger(data.currentStopIndex) ? data.currentStopIndex : 0,
      stops,
      hasDepartedOrigin: data.hasDepartedOrigin === true,
      terminalArrival: data.terminalArrival,
      // With no earlier fix on record for this in-service ride (restart, leader
      // handoff or a restored live record), stops may have passed unobserved.
      gnssGapSince: liveGnssGapSince(data) ??
        (!previousTelemetry && data.tripState === "in_service" ? recentOutageSince(data) ?? telemetryTimestamp : null),
      gnssGapUntil: liveGnssGapUntil(data),
      gnssGapHiddenThrough: liveGnssGapHiddenThrough(data),
      rideDirection: direction,
      // Its first stop is judged without the straight line from the last one.
      ...(directTerminalLeg ? { directTerminalLeg: true } : {}),
      timestamp: telemetryTimestamp,
      now: Date.now(),
      gpsHdop: data.gpsHdop,
      speed: data.speed,
      heading: Number.isFinite(data.heading) ? Number(data.heading) : undefined,
      })
      : {
          tripState: data.tripState,
          currentStopIndex: data.currentStopIndex,
          hasDepartedOrigin: data.hasDepartedOrigin === true,
          terminalArrival: data.terminalArrival ?? null,
          gnssGapSince: liveGnssGapSince(data) ?? undefined,
          gnssGapUntil: liveGnssGapUntil(data) ?? undefined,
          gnssGapHiddenThrough: liveGnssGapHiddenThrough(data) ?? undefined,
          skippedStopIndices: undefined,
          unobservedStopIndices: undefined,
        };
    let { tripState, currentStopIndex, hasDepartedOrigin, terminalArrival } = reduced;
    // The bus is driving the other way, so this ride is over wherever the tracker last saw it.
    const turnedBack = tripState === "in_service" && rideTurnedBack(data);
    if (turnedBack) { tripState = "completed"; terminalArrival = null; }
    const gnssGapSince = reduced.gnssGapSince ?? null;
    const gnssGapUntil = gnssGapSince !== null && typeof reduced.gnssGapUntil === "number" &&
      reduced.gnssGapUntil >= gnssGapSince ? reduced.gnssGapUntil : null;
    const gnssGapHiddenThrough = gnssGapUntil !== null && Number.isSafeInteger(reduced.gnssGapHiddenThrough)
      ? reduced.gnssGapHiddenThrough! : null;
    const freshFix = Number.isFinite(telemetryTimestamp) && Math.abs(Date.now() - telemetryTimestamp) <= 60_000;
    // Replaying a swept-offline receiver's old fix (engine restart, leader
    // handoff) cannot move the ride. Persisting it would refresh
    // active_rides.updatedAt, which the abandoned-ride reconciler reads as
    // activity, so a silent ride would never time out. The live write below is
    // refused for offline nodes too.
    const offlineReplay = data.deviceState === "offline" && !freshFix;

    if ((tripState === "pre_departure" || tripState === "in_service") && !offlineReplay) {
      // Commit lifecycle and all crossed-stop history together before exposing
      // the next index. A failed write leaves the same sample retryable.
      const checkpoint = await persistActiveRideLifecycle(data, tripState, currentStopIndex, hasDepartedOrigin, stops,
        terminalArrival ?? null, gnssGapSince, reduced.skippedStopIndices, reduced.unobservedStopIndices);
      if (checkpoint) ({ tripState, currentStopIndex, hasDepartedOrigin, terminalArrival } = checkpoint);
    }
    // Passengers see unobserved stops as passed-but-unconfirmed, and the stop
    // the bus is at as arrived the moment it gets there, not one stop later.
    const unobservedStops = mergedStopIndices(liveUnobservedStops(data, stops.length),
      [...reduced.skippedStopIndices ?? [], ...reduced.unobservedStopIndices ?? []], stops.length)
      .filter(index => index < currentStopIndex);
    const atStopIndex = freshFix ? visitedStopIndex({ lat: data.lat, lng: data.lng,
      motionState: data.motionState || "moving", gpsHdop: data.gpsHdop, stops, tripState, currentStopIndex,
      hasDepartedOrigin, unobservedStopIndices: unobservedStops }) : null;
    const liveStateChanged = tripState !== data.tripState || currentStopIndex !== data.currentStopIndex ||
      hasDepartedOrigin !== (data.hasDepartedOrigin === true) ||
      JSON.stringify(terminalArrival ?? null) !== JSON.stringify(data.terminalArrival ?? null) ||
      gnssGapSince !== liveGnssGapSince(data) || gnssGapUntil !== liveGnssGapUntil(data) ||
      gnssGapHiddenThrough !== liveGnssGapHiddenThrough(data) || atStopIndex !== liveAtStopIndex(data) ||
      unobservedStops.join(",") !== liveUnobservedStops(data, stops.length).join(",");
    if (liveStateChanged && tripState !== "completed") {
      try {
        // Guarded write: the plain update() could recreate a node the stale
        // sweep removed (phantom bus with no coords/timestamp) or clobber a
        // newer session that reused this key (issue #66). The transaction
        // aborts when the node is gone, belongs to another session, or has
        // reached a terminal/offline state.
        await workerRtdbTransaction(snapshot.ref, (current) => {
          const live = current as Record<string, unknown> | null;
          if (!live) return;
          if (
            typeof data.sessionId === "string" &&
            live.sessionId !== data.sessionId
          ) {
            return;
          }
          if (lifecycleDirection(live) !== direction) return;
          if (
            live.tripState === "completed" ||
            live.deviceState === "offline"
          ) {
            return;
          }
          return {
            ...live,
            tripState,
            currentStopIndex,
            hasDepartedOrigin,
            terminalArrival: terminalArrival ?? null,
            gnssGap: gnssGapSince !== null && typeof data.sessionId === "string"
              ? { sessionId: data.sessionId, since: gnssGapSince, ...(gnssGapUntil !== null ? { until: gnssGapUntil,
                ...(gnssGapHiddenThrough !== null ? { hiddenThrough: gnssGapHiddenThrough } : {}) } : {}) } : null,
            atStop: atStopIndex !== null && typeof data.sessionId === "string"
              ? { sessionId: data.sessionId, index: atStopIndex } : null,
            unobservedStops: unobservedStops.length > 0 && typeof data.sessionId === "string"
              ? { sessionId: data.sessionId, indices: unobservedStops } : null,
          };
        });
      } catch (error) {
        requestReplay();
        console.error(
          `[TripState] Failed to update live state for ${nodeKey}:`,
          error,
        );
        return;
      }
    }

    if (data.tripState !== "completed" && completedTimeouts.has(nodeKey)) {
      clearTimeout(completedTimeouts.get(nodeKey)!.timeoutId);
      completedTimeouts.delete(nodeKey);
    }

    if (tripState === "completed" && data.tripState !== "completed") {
      let completionTimeMs = Date.now();
      let completionTimestamp = new Date(completionTimeMs).toISOString();
      // A passenger ride stays published as completed for the dwell, so its passengers are told it
      // ended. An admin-only return has nobody to tell, and the next service is already running.
      let turnaroundEligibleAt = completionTimeMs + (turnedBack && directTerminalLeg ? 0 : AUTOMATIC_TURNAROUND_DWELL_MS);
      const completionId =
        typeof data.sessionId === "string" && data.sessionId
          ? data.sessionId
          : nodeKey;
      const activeRideId = activeRideDocumentId(data);
      const completedRef = db.collection("completed_trips").doc(completionId);
      try {
        const persistedCompletion = await workerTransaction(db, async (transaction) => {
          const activeRideRef = activeRideId
            ? db.collection("active_rides").doc(activeRideId)
            : null;
          const lockRef = db.collection("_active_bus_locks").doc(data.busId);
          const sessionRef = typeof data.sessionId === "string"
            ? db.collection("ride_sessions").doc(data.sessionId)
            : null;
          const [activeRide, lock, session, existingCompletion] = await Promise.all([
            activeRideRef ? transaction.get(activeRideRef) : Promise.resolve(null),
            transaction.get(lockRef),
            sessionRef ? transaction.get(sessionRef) : Promise.resolve(null),
            transaction.get(completedRef),
          ]);
          if (sessionRef) {
            const sessionStatus = session?.data()?.status;
            if (sessionStatus === "completed") {
              // Firestore completion and RTDB publication are separate commits.
              // Recover the original terminal projection after a lost RTDB
              // response or process crash, without moving its retention date or
              // touching a replacement ride's lock.
              const completed = existingCompletion.data();
              const completedAtMs = Date.parse(completed?.completedAt);
              if (
                !existingCompletion.exists ||
                completed?.sessionId !== data.sessionId ||
                completed?.busId !== data.busId ||
                completed?.routeId !== data.routeId ||
                completed?.direction !== direction ||
                !Number.isFinite(completedAtMs) ||
                (lock.exists && lock.data()?.sessionId !== data.sessionId) ||
                (activeRide?.exists && activeRide.data()?.sessionId !== data.sessionId)
              ) return null;
              return {
                completedAtMs,
                eligibleAt: Number.isFinite(completed?.automaticTurnaroundEligibleAt)
                  ? Number(completed?.automaticTurnaroundEligibleAt)
                  : completedAtMs + AUTOMATIC_TURNAROUND_DWELL_MS,
              };
            }
            if (
              !session?.exists ||
              lock.data()?.sessionId !== data.sessionId ||
              (sessionStatus !== "pending" &&
                sessionStatus !== "armed" &&
                sessionStatus !== "active")
            ) {
              return null;
            }
          }
          transaction.set(completedRef, {
            busId: data.busId,
            driverId: data.driverId || "unknown",
            routeId: data.routeId,
            direction,
            originStopId: normalizeIdentifier(data.originStopId) ?? stops[0]?.id ?? null,
            destinationStopId:
              normalizeIdentifier(data.destinationStopId) ?? stops.at(-1)?.id ?? null,
            completedAt: completionTimestamp,
            automaticTurnaroundEligibleAt: turnaroundEligibleAt,
            stopCount: stops.length,
            stopNames: stops.map(s => s.name),
            sessionId: typeof data.sessionId === "string" ? data.sessionId : null,
          }, { merge: true });
          if (typeof data.sessionId === "string") {
            const stopsReached = missingStopHistory(
              // It was not seen at the last stop, so that stop is not recorded as reached.
              stops, turnedBack ? "in_service" : tripState, currentStopIndex, session?.data()?.stopsReached,
              FieldValue.serverTimestamp(), Number(data.currentStopIndex),
            );
            transaction.set(sessionRef!, {
              status: "completed",
              ...(newerJourneyLocation(data, session?.data()?.lastKnownLocation)
                ? { lastKnownLocation: newerJourneyLocation(data, session?.data()?.lastKnownLocation) } : {}),
              terminalArrivalConfirmedAt: completionTimeMs,
              ...(turnedBack ? { completionReason: TURNED_BACK_COMPLETION_REASON } : {}),
              endTime: Date.now(),
              ...(Object.keys(stopsReached).length > 0 ? { stopsReached } : {}),
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
          }
          if (activeRideRef && activeRide?.data()?.sessionId === data.sessionId) {
            transaction.delete(activeRideRef);
          }
          if (
            typeof data.sessionId === "string" &&
            data.sessionId.length > 0 &&
            lock.data()?.sessionId === data.sessionId
          ) {
            transaction.delete(lockRef);
          }
          // A bounded operational checkpoint survives transient RTDB cleanup.
          // History alone must never recreate an already consumed return.
          const checkpointDriverId = normalizeIdentifier(data.driverId);
          const checkpointSessionId = normalizeIdentifier(data.sessionId);
          if (checkpointDriverId && checkpointSessionId) transaction.set(db.collection("bus_locations").doc(data.busId), {
            terminalJourney: {
              busId: data.busId, routeId: data.routeId, driverId: checkpointDriverId,
              sessionId: checkpointSessionId, direction,
              directionEndpointVersion: endpointSnapshotVersion(naturalStops),
              completedAt: completionTimeMs, turnaroundEligibleAt,
              turnaroundSampledAt: Math.max(Number(data.timestamp), turnaroundEligibleAt), consumedBy: null,
              currentStopIndex, hasDepartedOrigin: true,
              originStopId: stops[0]?.id ?? null, destinationStopId: stops.at(-1)?.id ?? null,
              // A completed admin-only return rebuilt from this checkpoint stays off the passenger view.
              adminOnlyReturn: data.adminOnlyReturn === true,
            },
          }, { merge: true });
          return { completedAtMs: completionTimeMs, eligibleAt: turnaroundEligibleAt };
        });
        // A concurrent manual termination or replacement session won. Do not
        // overwrite its interrupted history or publish a stale completion.
        if (!persistedCompletion) return;
        completionTimeMs = persistedCompletion.completedAtMs;
        completionTimestamp = new Date(completionTimeMs).toISOString();
        turnaroundEligibleAt = persistedCompletion.eligibleAt;
        console.info("[TripState] Terminal service confirmed", {
          busId: data.busId, routeId: data.routeId, sessionId: data.sessionId,
          direction, sampledAt: telemetryTimestamp, completedAt: completionTimeMs, turnaroundEligibleAt,
        });
        if (activeRideId) {
          activeRideWrites.invalidate(activeRideId);
        }
        await workerRtdbTransaction(snapshot.ref, (current) => {
          const live = current as Record<string, unknown> | null;
          if (!live || live.sessionId !== data.sessionId) return;
          return {
            ...live,
            tripState,
            currentStopIndex,
            hasDepartedOrigin,
            terminalArrival: null,
            gnssGap: null,
            terminalArrivalConfirmedAt: completionTimeMs,
            completedAt: completionTimeMs,
            ...(typeof data.sessionId === "string" ? { lastCompletedSessionId: data.sessionId, lastCompletedAt: completionTimeMs, lastCompletedRouteId: data.routeId } : {}),
            turnaroundEligibleAt,
            turnaroundSampledAt: turnaroundEligibleAt === completionTimeMs
              ? Number(data.timestamp)
              : turnaroundEligibleAt,
            turnaroundClaimId: null,
            turnaroundClaimedAt: null,
          };
        });
      } catch (error) {
        requestReplay();
        console.warn(
          `[TripState] Failed to persist completion ${completionId}:`,
          error,
        );
        return;
      }

      let cleanupPromise: Promise<void> | null = null;
      /** Retires this completed session once and persists its final fleet state. */
      const runCleanup = bindWorkerContext((): Promise<void> => {
        if (cleanupPromise) return cleanupPromise;
        if (completedTimeouts.get(nodeKey)?.run === runCleanup) {
          completedTimeouts.delete(nodeKey);
        }
        cleanupPromise = trackBackgroundTask((async () => {
          // Do not recreate a node removed by the stale sweep, and do not mark a
          // newer shift offline if the same bus/route key was reused meanwhile.
          const retirement = await workerRtdbTransaction(snapshot.ref, (current) => {
            const live = current as Record<string, unknown> | null;
            if (
              !live ||
              live.tripState !== "completed" ||
              live.sessionId !== data.sessionId
            ) {
              return;
            }
            // Device presence (deviceState) belongs to telemetry and the stale
            // sweep: a tracker still reporting stays online. The time is a
            // literal, not a server-value placeholder, because every telemetry
            // transaction copies the node back with the SDK's local estimate
            // of it, which can be earlier than the server's value.
            return {
              ...live,
              status: "offline",
              lifecycleUpdatedAt: Date.now(),
            };
          });
          // In normal operation the committed RTDB child_changed event writes
          // the fleet projection in order. During shutdown listeners are
          // detached, so persist the guarded terminal projection explicitly.
          if (stopping && retirement.committed) {
            const committed = retirement.snapshot.val() as Record<string, unknown> | null;
            await persistOfflineFleetState(
              {
                ...data,
                deviceState: typeof committed?.deviceState === "string" ? committed.deviceState : data.deviceState,
                status: "offline",
                tripState: "completed",
              },
              completionTimestamp,
              undefined,
              false,
              { mirrorDevicePresence: true },
            );
          }
        })(), `[TripState] Failed to retire completed session ${data.sessionId}:`);
        return cleanupPromise;
      });
      if (stopping) {
        void runCleanup();
      } else {
        const timeoutId = setTimeout(() => void runCleanup(), 30_000);
        const previousCompletion = completedTimeouts.get(nodeKey);
        if (previousCompletion) clearTimeout(previousCompletion.timeoutId);
        completedTimeouts.set(nodeKey, { timeoutId, run: runCleanup });
      }
    }

    if (isNewTelemetry) {
      processedTelemetry.set(nodeKey, { timestamp: telemetryTimestamp, lat: data.lat, lng: data.lng,
        gpsHdop: data.gpsHdop, motionState: data.motionState, sessionId: data.sessionId, direction });
    }
    persistFleetState({ ...data, tripState }, new Date().toISOString());
  };

  /** Queues live snapshots per RTDB node to preserve telemetry ordering. */
  const enqueueLiveSnapshot = (
    snapshot: import("firebase-admin/database").DataSnapshot,
    replayed = false,
  ): boolean => {
    if (stopping) return false;
    assertWorkerLeadership();
    const nodeKey = snapshot.key;
    if (!nodeKey) return false;
    const fingerprint = lifecycleIntakeFingerprint(snapshot.val());
    if (!replayed && intakeFingerprints.get(nodeKey) === fingerprint) { filteredLifecycleEvents++; return true; }
    const admitted = telemetryWrites.canEnqueue(nodeKey);
    if (admitted) intakeFingerprints.set(nodeKey, fingerprint);
    void telemetryWrites.enqueue(nodeKey, null, async () => {
      try {
        // A replay page may wait behind newer live events. Resolve its authority
        // only after reaching this node's serialized queue.
        const current = replayed ? await rtdb.ref(`activeBuses/${nodeKey}`).once("value") : snapshot;
        if (!replayed || current.exists()) await processLiveSnapshot(current);
      } catch (error) {
        intakeFingerprints.delete(nodeKey);
        console.error(`[TripState] Failed to process telemetry for ${nodeKey}:`, error);
        replay.request();
      }
    }).catch(error => {
      intakeFingerprints.delete(nodeKey);
      replay.request();
      recordBackgroundFailure("worker.lifecycleAdmission", "Lifecycle admission", "[TripState] Live event not admitted:", error);
    });
    return admitted;
  };
  const liveSnapshotHandler = bindWorkerCallback((snapshot: import("firebase-admin/database").DataSnapshot) => {
    enqueueLiveSnapshot(snapshot);
  });

  /** Persists the terminal offline state for a removed live-presence node. */
  const childRemovedHandler = bindWorkerCallback((snapshot: import("firebase-admin/database").DataSnapshot) => {
    if (stopping) return;
    const data = normalizeLiveBusData(snapshot.val(), snapshot.key);
    if (!data) return;

    const nodeKey = snapshot.key || `${data.busId}_${data.routeId || ""}`;
    intakeFingerprints.delete(nodeKey);
    // RTDB is the live-presence source. Preserve the final offline lifecycle
    // state only if a newer session has not claimed this bus.
    trackBackgroundTask(
      persistOfflineFleetState(data, new Date().toISOString(), undefined, true),
      `[TripState] Failed to persist removed node ${nodeKey}:`,
    );
    processedTelemetry.delete(nodeKey);
    const activeRideId = activeRideDocumentId(data);
    if (activeRideId) {
      // The next event for this ride may belong to a fresh session with
      // identical lifecycle fields, so drop the dedup fingerprint.
      activeRideWrites.forgetFingerprint(activeRideId);
    }
    if (completedTimeouts.has(nodeKey)) {
      clearTimeout(completedTimeouts.get(nodeKey)!.timeoutId);
      completedTimeouts.delete(nodeKey);
    }
  });

  busesRef.on("child_added", liveSnapshotHandler);
  busesRef.on("child_changed", liveSnapshotHandler);
  busesRef.on("child_removed", childRemovedHandler);

  // Hardware trackers cannot register an RTDB onDisconnect handler. Sweep only
  // nodes whose server timestamp has exceeded the client freshness horizon.
  let staleSweepInFlight: Promise<void> | null = null;
  const staleSweeper = createStaleBusSweeper(busesRef, STALE_BUS_MS, error =>
    recordBackgroundFailure("worker.staleSweep", "Stale presence scan", "[TripState] Stale bus page failed:", error));
  const sweepStatus = staleSweeper.snapshot;
  staleSweepStatus = sweepStatus;
  const runStaleSweep = () => staleSweeper.tick();
  const staleSweepTimer = setInterval(() => {
    if (stopping || staleSweepInFlight) return;
    const sweep = runStaleSweep().finally(() => {
      if (staleSweepInFlight === sweep) staleSweepInFlight = null;
    });
    staleSweepInFlight = sweep;
  }, 1_000);
  staleSweepTimer.unref();

  return bindWorkerContext(() => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      replay.stop(); clearInterval(replayTimer);
      if (requestLifecycleReplay === requestReplay) { requestLifecycleReplay = null; replayStatus = null; }
      const deadlineMs = Date.now() + ENGINE_SHUTDOWN_TIMEOUT_MS;
      const handlerDeadlineMs = deadlineMs - ENGINE_COMPLETION_FLUSH_MS;

      routeCacheUnsubscribe?.();
      routeCacheUnsubscribe = null;
      busesRef.off("child_added", liveSnapshotHandler);
      busesRef.off("child_changed", liveSnapshotHandler);
      busesRef.off("child_removed", childRemovedHandler);
      clearInterval(staleSweepTimer);
      staleSweeper.stop();
      if (staleSweepStatus === sweepStatus) staleSweepStatus = null;

      const getPendingTasks = () => [
        ...telemetryWrites.pending(),
        ...fleetWrites.pending(),
        ...activeRideWrites.pending(),
        ...backgroundTasks.values(),
        ...(replay.pending() ? [replay.pending()!] : []),
        ...(staleSweepInFlight ? [staleSweepInFlight] : []),
      ];

      // Finish handlers already past RTDB off() before collecting completion
      // timers; those handlers may still enqueue lifecycle writes or cleanup.
      const handlersDrained = await drainDynamicPromises(
        getPendingTasks,
        handlerDeadlineMs,
      );
      if (!handlersDrained) {
        console.warn("[TripState] Timed out draining active handlers during shutdown.");
      }

      let writesDrained = false;
      do {
        const pendingCompletions = Array.from(completedTimeouts.values());
        completedTimeouts.clear();
        for (const completion of pendingCompletions) {
          clearTimeout(completion.timeoutId);
          void completion.run();
        }
        writesDrained = await drainDynamicPromises(getPendingTasks, deadlineMs);
      } while (completedTimeouts.size > 0 && Date.now() < deadlineMs);
      if (completedTimeouts.size > 0) {
        writesDrained = false;
        for (const completion of completedTimeouts.values()) {
          clearTimeout(completion.timeoutId);
          void completion.run();
        }
        completedTimeouts.clear();
      }
      if (!writesDrained) {
        console.warn("[TripState] Timed out flushing lifecycle writes during shutdown.");
      }

      processedTelemetry.clear();
      fleetWrites.clear();
      activeRideWrites.clear();
      telemetryWrites.clear();
      missingRouteUntil.clear();
      routeStopsCache.clear();
      console.log("[TripState] Engine stopped.");
    })();
    return stopPromise;
  });
}
