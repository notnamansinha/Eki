import { FieldValue, type DocumentSnapshot, type Firestore } from "firebase-admin/firestore";
import type { Database } from "firebase-admin/database";
import { db, rtdb } from "../lib/firebaseAdmin";
import { scheduledRouteAt, serviceTimeZone, storedRouteSchedule } from "../lib/busRouteSchedule";
import { retireRideLifecycle } from "../lib/rideLifecycleRetirement";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { retiredDevicePresence } from "./deviceAssignmentRetirement";
import { MANUAL_END_EARLY_PAUSE_REASON } from "../lib/manualPauseRelease";

/** Interruption reason for a ride that was still open when its bus's next route window began. */
export const ROUTE_SCHEDULE_SWITCH_REASON = "route_schedule_switch";
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface ScheduledSwitchRequest {
  deviceId: string;
  busId: string;
  /** The route the device runs now, from its verified assignment. */
  routeId: string;
  assignmentRevision: number;
  /** The route the bus's schedule names at `now`. */
  targetRouteId: string;
  now: number;
}

export type ScheduledSwitchOutcome =
  | { result: "switched"; revision: number; endedSessionId: string | null }
  /** Something other than this bus's own open ride on the old route holds the bus or the target route; nothing was written. */
  | { result: "ride_in_progress" }
  /** The registry, bus, schedule or route changed since the credential was read; nothing was written. */
  | { result: "stale" }
  /** An earlier reassignment's live retirement was unfinished; it was completed and nothing else was written. */
  | { result: "retirement_completed" };

export interface ScheduledSwitchDependencies {
  firestore?: Firestore;
  realtimeDatabase?: Database;
  /** Drops cached credentials for the device in every backend instance. */
  publishInvalidation: (deviceId: string) => Promise<void>;
  timeZone?: string;
}

interface PendingRetirement { busId: string; routeId: string; revision: number }

function pendingRetirement(value: unknown): PendingRetirement | null {
  const pending = value as Partial<PendingRetirement> | null | undefined;
  return pending && typeof pending.busId === "string" && SAFE_ID.test(pending.busId) &&
    typeof pending.routeId === "string" && SAFE_ID.test(pending.routeId) &&
    Number.isSafeInteger(pending.revision) && Number(pending.revision) >= 1
    ? { busId: pending.busId, routeId: pending.routeId, revision: Number(pending.revision) }
    : null;
}

/** True when a stored record names a ride that is over or was deleted, so the record is a leftover that holds nothing. */
function rideIsOver(session: DocumentSnapshot | null): boolean {
  return session !== null && (!session.exists || ["completed", "interrupted", "failed"].includes(String(session.data()?.status)));
}

/** When a departed ride ended: its bus's last fix, or the switch when the live node has no usable one. */
function departedRideEnd(ride: Record<string, unknown> | undefined, live: Record<string, unknown> | null, now: number): number {
  const lastFix = live?.timestamp, started = Number(ride?.startTime ?? 0);
  return typeof lastFix === "number" && lastFix >= started && lastFix <= now ? lastFix : now;
}

/**
 * Moves a tracker to the route its bus's schedule names now, with the same
 * guards as an administrator's device reassignment (`PUT /api/devices/{id}`):
 * the target route is assigned to the bus and has no ride or other device,
 * and the move bumps the assignment revision and tombstones the old live
 * node, so a request authenticated before the move cannot revive it.
 *
 * The clock alone decides, not the state of the last ride. A ride still open
 * on the old route is ended whether or not it left its first stop: a driver
 * who turns back before the last stop leaves it open (24 December 2026), and
 * waiting for the no-progress sweep to close it would start the next service
 * on the old route. It is ended as `interrupted` with
 * `interruptionReason: "route_schedule_switch"`, and its lock, its ride record
 * and the return intent it consumed are released, so the bus can start its
 * scheduled route. A window must therefore begin when no service is running.
 * Records of a ride that is already over are removed, and an "End ride early"
 * pause is lifted: it belonged to the ride that was ended.
 * Firestore is written first, guarded by the revision and session ID.
 */
export async function switchToScheduledRoute(
  request: ScheduledSwitchRequest,
  dependencies: ScheduledSwitchDependencies,
): Promise<ScheduledSwitchOutcome> {
  const { deviceId, busId, routeId, assignmentRevision, targetRouteId, now } = request;
  if (![deviceId, busId, routeId, targetRouteId].every(id => SAFE_ID.test(id)) || routeId === targetRouteId ||
      !Number.isSafeInteger(assignmentRevision) || assignmentRevision < 0) {
    return { result: "stale" };
  }
  const firestore = dependencies.firestore ?? db;
  const realtimeDatabase = dependencies.realtimeDatabase ?? rtdb;
  const timeZone = dependencies.timeZone ?? serviceTimeZone();
  const deviceRef = firestore.collection("devices").doc(deviceId);
  const oldNodeRef = realtimeDatabase.ref(`activeBuses/${busId}_${routeId}`);

  // Read outside the transaction, only for when the bus was last heard. The
  // transaction decides from the durable state.
  const liveBefore = (await oldNodeRef.once("value")).val() as Record<string, unknown> | null;

  const decision = await firestore.runTransaction(async (transaction) => {
    const lockRef = firestore.collection("_active_bus_locks").doc(busId);
    const oldRideRef = firestore.collection("active_rides").doc(`${busId}_${routeId}`);
    const busLocationRef = firestore.collection("bus_locations").doc(busId);
    const targetRideRef = firestore.collection("active_rides").doc(`${busId}_${targetRouteId}`);
    const [device, bus, targetRoute, targetRide, lock, oldRide, targetDevices, busLocation] = await Promise.all([
      transaction.get(deviceRef),
      transaction.get(firestore.collection("buses").doc(busId)),
      transaction.get(firestore.collection("routes").doc(targetRouteId)),
      transaction.get(targetRideRef),
      transaction.get(lockRef),
      transaction.get(oldRideRef),
      transaction.get(firestore.collection("devices").where("busId", "==", busId).where("routeId", "==", targetRouteId)),
      transaction.get(busLocationRef),
    ]);
    const registry = device.data();
    const revision = Number.isSafeInteger(registry?.assignmentRevision) ? Number(registry?.assignmentRevision) : 0;
    if (!device.exists || registry?.enabled === false || registry?.busId !== busId ||
        registry?.routeId !== routeId || revision !== assignmentRevision) {
      return { result: "stale" as const };
    }
    const pending = pendingRetirement(registry?.pendingAssignmentRetirement);
    if (registry?.pendingAssignmentRetirement !== undefined) {
      return pending ? { result: "retirement_pending" as const, pending } : { result: "stale" as const };
    }
    const fleet = bus.data();
    const assignedRoutes: string[] = Array.isArray(fleet?.assignedRoutes) ? fleet.assignedRoutes : [];
    if (!bus.exists || fleet?.active === false || !targetRoute.exists || !assignedRoutes.includes(targetRouteId) ||
        scheduledRouteAt(storedRouteSchedule(fleet?.routeSchedule, assignedRoutes), now, timeZone) !== targetRouteId) {
      return { result: "stale" as const, reason: "the bus, its schedule or the scheduled route changed" };
    }
    // A disabled tracker cannot report, so a spare left on the route does not hold it.
    if (targetDevices.docs.some(candidate => candidate.id !== deviceId && candidate.data().enabled !== false)) {
      return { result: "stale" as const, reason: "another enabled tracker is on the scheduled route" };
    }
    const rideOf = async (record: DocumentSnapshot): Promise<DocumentSnapshot | null> => {
      const id = record.data()?.sessionId;
      return typeof id === "string" && SAFE_ID.test(id) ? transaction.get(firestore.collection("ride_sessions").doc(id)) : null;
    };
    // A firmware update reserves the bus with a lock of its own kind, which no ride state releases.
    const [targetSession, lockSession, oldSession] = await Promise.all([
      targetRide.exists ? rideOf(targetRide) : null,
      lock.exists && lock.data()?.kind !== "firmware" ? rideOf(lock) : null,
      oldRide.exists ? rideOf(oldRide) : null,
    ]);
    if (targetRide.exists && !rideIsOver(targetSession)) {
      return { result: "ride_in_progress" as const, reason: "the scheduled route has an open ride on this bus" };
    }
    const lockIsLeftover = lock.exists && rideIsOver(lockSession);
    const oldRideIsLeftover = oldRide.exists && rideIsOver(oldSession);

    let endSessionId: string | null = null;
    const lockSessionId = lock.data()?.sessionId;
    if ((lock.exists && !lockIsLeftover) || (oldRide.exists && !oldRideIsLeftover)) {
      const held = { result: "ride_in_progress" as const, reason: "the bus is held by something other than its own open ride" };
      if (lockSession === null || typeof lockSessionId !== "string") return held;
      if (oldRide.exists && !oldRideIsLeftover && oldRide.data()?.sessionId !== lockSessionId) return held;
      const ride = lockSession.data();
      const durable = oldRide.data();
      const live = liveBefore?.sessionId === lockSessionId ? liveBefore : null;
      const ownOpenRide = lockSession.exists && ride?.busId === busId && ride?.routeId === routeId &&
        ["pending", "armed", "active"].includes(String(ride?.status));
      if (!ownOpenRide) return held;
      const departed = ride?.status === "active" || ride?.startTime != null ||
        [durable, live].some(record => record?.hasDepartedOrigin === true || record?.tripState === "in_service");
      endSessionId = lockSessionId;
      transaction.set(firestore.collection("ride_sessions").doc(lockSessionId), {
        status: "interrupted",
        interruptionReason: ROUTE_SCHEDULE_SWITCH_REASON,
        endTime: departed ? departedRideEnd(ride, live, now) : now,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }
    // Admission releases a return intent only for a ride on the bus's current
    // route, so one the ended ride consumed would hold the new route at "awaiting
    // return". One nothing consumed yet goes too: the turnaround reads it to arm
    // a return, so this write makes a return being armed right now either visible
    // to this transaction, which ends it, or impossible.
    const journey: unknown = busLocation.data()?.terminalJourney;
    const consumedBy = journey && typeof journey === "object" && !Array.isArray(journey)
      ? (journey as { consumedBy?: unknown }).consumedBy ?? null : undefined;
    const releaseReturnIntent = consumedBy === null || (endSessionId !== null && consumedBy === endSessionId);
    if (targetRide.exists) transaction.delete(targetRideRef);
    if (oldRide.exists) transaction.delete(oldRideRef);
    if (lock.exists) transaction.delete(lockRef);
    const location = busLocation.data();
    const liftPause = location?.automaticServicePaused === true && location.automaticPauseReason === MANUAL_END_EARLY_PAUSE_REASON;
    if (releaseReturnIntent || liftPause) {
      transaction.set(busLocationRef, {
        ...(releaseReturnIntent ? { terminalJourney: FieldValue.delete() } : {}),
        // A new epoch releases the start key pinned to the ended ride, as Resume tracking does.
        ...(liftPause ? { automaticServicePaused: false, automaticServiceEpoch: FieldValue.increment(1),
          automaticPauseReason: FieldValue.delete(), automaticPausedAt: FieldValue.delete() } : {}),
      }, { merge: true });
    }
    const nextRevision = revision + 1;
    transaction.set(deviceRef, {
      routeId: targetRouteId,
      assignmentRevision: nextRevision,
      pendingAssignmentRetirement: { busId, routeId, revision: nextRevision },
      scheduledRouteSwitchAt: now,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { result: "switched" as const, revision: nextRevision, endSessionId };
  });

  if (decision.result === "retirement_pending") {
    await finishRetirement(firestore, realtimeDatabase, deviceId, decision.pending);
    return { result: "retirement_completed" };
  }
  if (decision.result !== "switched") {
    // A registry that merely moved on is routine; anything else keeps the bus on the wrong route until someone acts.
    if ("reason" in decision) {
      console.warn("[RouteSchedule] Tracker stays on its route", { deviceId, busId, from: routeId, to: targetRouteId, reason: decision.reason });
    }
    return { result: decision.result };
  }

  // RTDB after Firestore. Each step is guarded, so repeating it is harmless.
  if (decision.endSessionId) {
    const sessionId = decision.endSessionId;
    try {
      await oldNodeRef.transaction((current) => {
        // A cold SDK cache supplies null first; null sends the compare-and-set.
        if (current === null) return null;
        if (typeof current !== "object" || (current as Record<string, unknown>).sessionId !== sessionId) return;
        return retireRideLifecycle(current as Record<string, unknown>, { pause: false });
      });
    } catch (error) {
      // The stale-node pass retires a node whose session is interrupted.
      console.error("[RouteSchedule] Ended ride's live node not retired; the stale-node pass will:", { busId, routeId }, error);
    }
  }
  // The device has moved, so a failure below never undoes or hides the move:
  // reporting it as an error would store this fix on the retired assignment.
  // Each step is tried on its own, because the tombstone also refuses fixes
  // from instances that missed the invalidation.
  for (const [step, run] of [
    ["credential invalidation", () => dependencies.publishInvalidation(deviceId)],
    ["old live record retirement", () => finishRetirement(firestore, realtimeDatabase, deviceId, { busId, routeId, revision: decision.revision })],
  ] as const) {
    try { await run(); } catch (error) {
      recordBackgroundFailure("devices.routeSchedule", "Scheduled route switch",
        `[RouteSchedule] Tracker ${deviceId} moved to ${targetRouteId}, but its ${step} failed; the next switch or device save completes a pending retirement:`, error);
    }
  }
  console.info("[RouteSchedule] Tracker moved to its scheduled route", {
    deviceId, busId, from: routeId, to: targetRouteId, revision: decision.revision, endedSessionId: decision.endSessionId,
  });
  return { result: "switched", revision: decision.revision, endedSessionId: decision.endSessionId };
}

/** Tombstones the device's presence on its previous node, then clears the pending marker for that revision. */
async function finishRetirement(
  firestore: Firestore, realtimeDatabase: Database, deviceId: string, pending: PendingRetirement,
): Promise<void> {
  await realtimeDatabase.ref(`activeBuses/${pending.busId}_${pending.routeId}`).transaction(
    // A cold SDK cache supplies null first; null sends the compare-and-set, so
    // the server's real node comes back for a second call instead of aborting.
    current => current === null ? null : retiredDevicePresence(current, deviceId, pending.revision), undefined, false,
  );
  const deviceRef = firestore.collection("devices").doc(deviceId);
  await firestore.runTransaction(async transaction => {
    const current = await transaction.get(deviceRef);
    if (current.data()?.pendingAssignmentRetirement?.revision === pending.revision) {
      transaction.update(deviceRef, { pendingAssignmentRetirement: FieldValue.delete() });
    }
  });
}
