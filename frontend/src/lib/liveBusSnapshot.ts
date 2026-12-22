import { BUS_EXPIRY_MS, SILENT_RIDE_RETENTION_MS, liveBusFreshnessTimestamp } from "./liveBusFreshness";
import { serverNow } from "./serverClock";

export type LiveBusSnapshot = Record<string, Record<string, unknown>>;

// setTimeout's largest delay, less the store's one-millisecond margin.
const MAX_PRUNE_DELAY_MS = 2_147_483_647 - 1;

export function isActiveRideSnapshot(
  bus: Record<string, unknown>,
): boolean {
  return (
    bus.status === "active" &&
    typeof bus.sessionId === "string" && bus.sessionId.length > 0 &&
    (bus.tripState === "pre_departure" ||
      bus.tripState === "in_service")
  );
}

/**
 * A ride in service (not armed, waiting for its direction, or paused) goes on
 * while its tracker is silent, so passengers keep it at its last known position.
 */
export function outlivesTrackerOutage(bus: Record<string, unknown>): boolean {
  return isActiveRideSnapshot(bus) && bus.tripState === "in_service" &&
    bus.directionState !== "pending" && (bus.direction === "forward" || bus.direction === "reverse") &&
    bus.automaticServicePaused !== true && bus.automaticServiceState !== "paused";
}

/** The one age limit for the store's timer and the passenger normalizer, so they never disagree. */
export function passengerRetentionMs(bus: Record<string, unknown>): number {
  return outlivesTrackerOutage(bus) ? SILENT_RIDE_RETENTION_MS : BUS_EXPIRY_MS;
}

function hasExpired(bus: Record<string, unknown>, now: number): boolean {
  if (bus.tripState === "completed") return true;
  const timestamp = liveBusFreshnessTimestamp(bus);
  return typeof timestamp !== "number" || !Number.isFinite(timestamp) ||
    now - timestamp >= passengerRetentionMs(bus);
}

/**
 * Passenger-scope expiry. A ride in service stays through a tracker outage, up
 * to SILENT_RIDE_RETENTION_MS after its last fix; every other entry leaves with
 * its telemetry, and a completed ride at once. The server still retains the
 * ride for recovery. The admin fleet store does not prune at all.
 * An entry that looks future-stamped is kept: the viewer clock may lag the
 * server, and the passenger normalizers already hide it until it is in range.
 */
export function pruneExpiredLiveBuses(
  snapshot: LiveBusSnapshot,
  now = serverNow(),
): LiveBusSnapshot {
  let changed = false;
  const freshEntries = Object.entries(snapshot).filter(([, bus]) => {
    const retain = !hasExpired(bus, now);
    if (!retain) changed = true;
    return retain;
  });
  return changed ? Object.fromEntries(freshEntries) : snapshot;
}

export function millisecondsUntilNextPrune(
  snapshot: LiveBusSnapshot,
  now = serverNow(),
): number | null {
  let nextDelay = Number.POSITIVE_INFINITY;
  for (const bus of Object.values(snapshot)) {
    if (hasExpired(bus, now)) return 0;
    const timestamp = liveBusFreshnessTimestamp(bus) as number;
    nextDelay = Math.min(nextDelay, timestamp + passengerRetentionMs(bus) - now);
  }
  // A far-future entry would overflow setTimeout, which then fires at once
  // and re-arms forever; re-checking it a timer's span later is enough.
  return Number.isFinite(nextDelay)
    ? Math.min(MAX_PRUNE_DELAY_MS, Math.max(0, Math.ceil(nextDelay)))
    : null;
}
