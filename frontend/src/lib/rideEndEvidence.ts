import { rideServiceState } from "./activeBusEntries";
import { liveBusFreshnessTimestamp } from "./liveBusFreshness";
import { isAutomaticServicePaused } from "./passengerAvailability";
import { passengerTripStates } from "./passengerLiveBus";
import type { RideEndOutcome, RideIdentity } from "./rideFeedbackEligibility";

/** The public live records of the routes the passenger subscribes to, as delivered. */
export type PublicLiveRecords = Record<string, unknown> | null | undefined;

/**
 * A bus whose last fix is at most this old is still reporting. It matches the
 * route catalog, which counts an online bus while its receipt is at most 90 s
 * old (`liveBusProjection.ts`, `routeAvailability`).
 */
export const REPORTING_BUS_MS = 90_000;

function routeRecords(records: PublicLiveRecords, routeId: string): Record<string, unknown>[] {
  return Object.values(records ?? {}).filter((value): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && (value as Record<string, unknown>).routeId === routeId);
}

/**
 * Positive evidence, in the public live records, that a ride is over (#664,
 * #665). A ride that only dropped out of the passenger's live list proves
 * nothing: passengers stop seeing a bus that is offline or silent for 5 minutes
 * (FR-PAS-017), while the stale sweep keeps the ride on its record and the ride
 * stays active. So:
 * - `completed`: a record shows this session completed (its `tripState`,
 *   `lastCompletedSessionId`, or a return ride's `previousSessionId`);
 * - `interrupted`: this bus's record on this route is still published but no
 *   longer carries the session, with no completion (End ride early and the
 *   abandoned-ride reconciler strip the ride; only a newer ride replaces it);
 * - `undefined` otherwise, including a missing record (removed, not delivered
 *   or no longer subscribed). Bus and route come from the stored fields.
 */
export function rideEndEvidence(
  records: PublicLiveRecords,
  ride: Pick<RideIdentity, "sessionId" | "busId" | "routeId">,
): RideEndOutcome | undefined {
  if (passengerTripStates(records).get(ride.sessionId) === "completed") return "completed";
  const own = routeRecords(records, ride.routeId).find(record => record.busId === ride.busId);
  if (!own) return undefined;
  return own.sessionId === ride.sessionId ? undefined : "interrupted";
}

/**
 * Whether service on the route can still continue, so it must not read
 * "Service ended" (#664): a ride on it is armed or running (even while its
 * tracker is silent, since the ride outlives an outage), or a bus on it is
 * still reporting without a pause. The second covers a bus at the terminus
 * after its ride completed, whose automatic return arms about 30 s later, and
 * a bus waiting for its ride to start. A paused bus ("End ride early" until
 * Resume) starts nothing.
 */
export function routeServiceContinues(records: PublicLiveRecords, routeId: string, now: number): boolean {
  return routeRecords(records, routeId).some(record => {
    if (isAutomaticServicePaused(record)) return false;
    const state = rideServiceState(record as Parameters<typeof rideServiceState>[0]);
    if (state === "direction_pending" || state === "pre_departure" || state === "in_service") return true;
    const receipt = liveBusFreshnessTimestamp(record);
    if (typeof receipt !== "number" || !Number.isFinite(receipt)) return false;
    const age = now - receipt;
    return age >= -10_000 && age <= REPORTING_BUS_MS;
  });
}
