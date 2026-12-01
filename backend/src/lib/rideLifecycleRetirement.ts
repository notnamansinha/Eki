import { withoutLiveRouteContext } from "./liveRouteContext";

/**
 * The one definition of retiring a live ride node. The stop route and the
 * stale-node reconciler both use it, so a ride ended either way leaves the
 * same record behind.
 */
export function retireRideLifecycle(
  value: Record<string, unknown>,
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
    automaticServicePaused: true,
    serviceSetupPending: false,
    automaticServiceState: "paused",
    lifecycleUpdatedAt: { ".sv": "timestamp" },
  };
}
