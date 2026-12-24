import { FieldValue, type Firestore } from "firebase-admin/firestore";
import type { Database } from "firebase-admin/database";
import { db, rtdb } from "../lib/firebaseAdmin";
import { scheduledRouteAt, serviceTimeZone, storedRouteSchedule } from "../lib/busRouteSchedule";
import { retireRideLifecycle } from "../lib/rideLifecycleRetirement";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { retiredDevicePresence } from "./deviceAssignmentRetirement";

/** Interruption reason for a ride ended because its bus's next route window began: undeparted, or an admin-only return. */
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
  /** A passenger ride that has departed (or that this switch cannot prove has not) holds the bus. */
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
 * A ride holds the bus: the switch waits for it to finish. Two rides on the
 * old route do not: one that is still `pending` or `armed` and has not left
 * its first stop (a bus idling between services arms one), and an admin-only
 * return (#662) even after it departed. No passenger sees or boards that
 * return, and a bus parked away from the first stop leaves it open overnight,
 * so waiting for it would run the morning service on last evening's route.
 * Such a ride is ended as `interrupted` with
 * `interruptionReason: "route_schedule_switch"`, and its lock, its ride record
 * and the return intent it consumed are released, so the bus can start its
 * scheduled route. Firestore is written first, guarded by the revision and
 * session ID.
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

  // Read outside the transaction, as a guard only: a node showing a departed
  // ride is never ended. The transaction re-checks the durable state.
  const liveBefore = (await oldNodeRef.once("value")).val() as Record<string, unknown> | null;

  const decision = await firestore.runTransaction(async (transaction) => {
    const lockRef = firestore.collection("_active_bus_locks").doc(busId);
    const oldRideRef = firestore.collection("active_rides").doc(`${busId}_${routeId}`);
    const [device, bus, targetRoute, targetRide, lock, oldRide, targetDevices] = await Promise.all([
      transaction.get(deviceRef),
      transaction.get(firestore.collection("buses").doc(busId)),
      transaction.get(firestore.collection("routes").doc(targetRouteId)),
      transaction.get(firestore.collection("active_rides").doc(`${busId}_${targetRouteId}`)),
      transaction.get(lockRef),
      transaction.get(oldRideRef),
      transaction.get(firestore.collection("devices").where("busId", "==", busId).where("routeId", "==", targetRouteId)),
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
        scheduledRouteAt(storedRouteSchedule(fleet?.routeSchedule, assignedRoutes), now, timeZone) !== targetRouteId ||
        targetDevices.docs.some(candidate => candidate.id !== deviceId)) {
      return { result: "stale" as const };
    }
    if (targetRide.exists) return { result: "ride_in_progress" as const };

    let endSessionId: string | null = null;
    const lockSessionId = lock.data()?.sessionId;
    if (lock.exists || oldRide.exists) {
      if (typeof lockSessionId !== "string" || !SAFE_ID.test(lockSessionId)) return { result: "ride_in_progress" as const };
      if (oldRide.exists && oldRide.data()?.sessionId !== lockSessionId) return { result: "ride_in_progress" as const };
      const sessionRef = firestore.collection("ride_sessions").doc(lockSessionId);
      const busLocationRef = firestore.collection("bus_locations").doc(busId);
      const [session, busLocation] = await Promise.all([transaction.get(sessionRef), transaction.get(busLocationRef)]);
      const ride = session.data();
      const durable = oldRide.data();
      const live = liveBefore?.sessionId === lockSessionId ? liveBefore : null;
      const ownRide = session.exists && ride?.busId === busId && ride?.routeId === routeId;
      const waiting = ride?.status === "pending" || ride?.status === "armed";
      const undeparted = ownRide && waiting && ride?.startTime == null &&
        durable?.hasDepartedOrigin !== true && durable?.tripState !== "in_service" &&
        live?.hasDepartedOrigin !== true && live?.tripState !== "in_service";
      // Only the durable session says a ride is admin-only; the live node is a copy.
      const adminOnlyReturn = ownRide && (waiting || ride?.status === "active") && ride?.adminOnlyReturn === true;
      if (!undeparted && !adminOnlyReturn) return { result: "ride_in_progress" as const };
      endSessionId = lockSessionId;
      transaction.set(sessionRef, {
        status: "interrupted",
        interruptionReason: ROUTE_SCHEDULE_SWITCH_REASON,
        endTime: undeparted ? now : departedRideEnd(ride, live, now),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      if (oldRide.exists) transaction.delete(oldRideRef);
      transaction.delete(lockRef);
      // Admission releases a return intent only for a ride on the bus's current
      // route, so one this ride consumed would hold the new route at "awaiting return".
      const journey = busLocation.data()?.terminalJourney as { consumedBy?: unknown } | null | undefined;
      if (journey?.consumedBy === lockSessionId) {
        transaction.set(busLocationRef, { terminalJourney: FieldValue.delete() }, { merge: true });
      }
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
  if (decision.result !== "switched") return decision;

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
