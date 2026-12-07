import { serverNow } from "./serverClock";
import { isLiveBusSignalLost, liveBusFreshnessTimestamp } from "./liveBusFreshness";
import { liveBusGnssLost } from "./liveBusHealth";

/**
 * Automatic service is paused (an operator's "End ride early", until the bus is
 * back at its first stop or Resume tracking): the
 * tracker still reports, but no ride starts. A bus without a ride carries this
 * in the live feed only as `automaticServiceState: "paused"` (1 Dec 2026: Bus01
 * read "Bus online · service not started" to passengers while Live Ops said
 * "Tracking paused"), so both are read.
 */
export function isAutomaticServicePaused(bus: { automaticServicePaused?: unknown; automaticServiceState?: unknown } | undefined): boolean {
  return bus?.automaticServicePaused === true || bus?.automaticServiceState === "paused";
}

/**
 * New passenger selections require live telemetry with a trustworthy fix, not
 * just a durable ride: the backend boarding check rejects uncertain motion,
 * so the passenger UI must not offer what the server will refuse.
 */
export function isPassengerBusSelectable(bus: {
  deviceState?: unknown;
  motionState?: unknown;
  signalState?: unknown;
  timestamp?: unknown;
  backendReceivedAt?: unknown;
  automaticServicePaused?: unknown;
  automaticServiceState?: unknown;
} | undefined, now = serverNow()): boolean {
  return Boolean(bus && bus.deviceState === "online" && !isAutomaticServicePaused(bus) &&
    !liveBusGnssLost(bus) && !isLiveBusSignalLost(liveBusFreshnessTimestamp(bus), now));
}
