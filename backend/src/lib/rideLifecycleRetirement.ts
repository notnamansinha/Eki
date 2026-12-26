import { withoutLiveRouteContext } from "./liveRouteContext";
import { MANUAL_END_EARLY_PAUSE_REASON } from "./manualPauseRelease";

/**
 * The one definition of retiring a live ride node. The stop route and the
 * stale-node reconciler both use it, so a ride ended either way leaves the
 * same record behind.
 *
 * `pause` is true only when an operator ended the ride (End ride early,
 * `interruptionReason: "manual_end_early"`): the bus then stays paused until
 * Resume tracking, a manual start, or the bus next reporting from the first
 * stop of its route (manualPauseRelease.ts). Any other retirement leaves the pause
 * fields as they were, because cleanup without an operator pause must not hold
 * the bus paused (automaticServiceAdmission.ts).
 */
export function retireRideLifecycle(
  value: Record<string, unknown>,
  { pause }: { pause: boolean },
): Record<string, unknown> {
  const retired = withoutLiveRouteContext(value);
  for (const field of [
    "sessionId",
    "driverId",
    "direction",
    "directionState",
    "directionEndpointVersion",
    "directionFirestoreSynced",
    "originStopId",
    "destinationStopId",
    "tripState",
    "currentStopIndex",
    "hasDepartedOrigin",
    "gnssGap",
    "delayMinutes",
    "delayUpdatedAt",
    "automaticTurnaround",
    "adminOnlyReturn",
    "turnedBack",
    "outage",
    "previousSessionId",
    "completedAt",
    "turnaroundEligibleAt",
    "turnaroundSampledAt",
    "turnaroundClaimId",
    "turnaroundClaimedAt",
    "passengers",
    "stopsReached",
  ]) {
    delete retired[field];
  }
  return {
    ...retired,
    status: "offline",
    ...(pause ? {
      automaticServicePaused: true,
      automaticServiceState: "paused",
      automaticPauseReason: MANUAL_END_EARLY_PAUSE_REASON,
      automaticPauseDeparted: false,
      automaticPausedAt: { ".sv": "timestamp" },
    } : {}),
    serviceSetupPending: false,
    lifecycleUpdatedAt: { ".sv": "timestamp" },
  };
}
