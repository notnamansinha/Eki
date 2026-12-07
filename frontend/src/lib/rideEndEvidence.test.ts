import { describe, expect, it } from "vitest";
import { REPORTING_BUS_MS, rideEndEvidence, routeServiceContinues } from "./rideEndEvidence";

const now = 10_000_000;
const ride = { sessionId: "old", busId: "bus", routeId: "A" };
const record = (fields: Record<string, unknown> = {}) => ({
  busId: "bus", routeId: "A", sessionId: "old", driverId: "driver", lat: 23, lng: 72,
  timestamp: now, backendReceivedAt: now, deviceState: "online", status: "active",
  tripState: "in_service", direction: "forward", directionState: "resolved", motionState: "moving",
  ...fields,
});
// What End ride early and the abandoned-ride reconciler leave: the ride fields are gone.
const retired = (fields: Record<string, unknown> = {}) => ({
  busId: "bus", routeId: "A", lat: 23, lng: 72, timestamp: now, backendReceivedAt: now,
  deviceState: "online", status: "offline", ...fields,
});
const evidence = (value: unknown) => rideEndEvidence({ "node:bus_A": value }, ride);

describe("ride end evidence", () => {
  // #716 review: a 5-minute tracker outage read as the end of service.
  it("is none while the record still carries the ride through a tracker outage", () => {
    // The stale sweep marks the device offline but keeps the ride.
    expect(evidence(record({ deviceState: "offline", signalState: "lost" }))).toBeUndefined();
    // Before the sweep, the last fix just passes the passenger bus expiry.
    expect(evidence(record({ timestamp: now - 600_000, backendReceivedAt: now - 600_000 }))).toBeUndefined();
    expect(evidence(record())).toBeUndefined();
  });

  it("is none when the record is missing, or only on another route", () => {
    expect(rideEndEvidence({}, ride)).toBeUndefined();
    expect(rideEndEvidence(null, ride)).toBeUndefined();
    expect(rideEndEvidence({ "node:bus_B": retired({ routeId: "B" }) }, ride)).toBeUndefined();
  });

  it("is completed when a record shows the ride completed or a return names it", () => {
    expect(evidence(record({ tripState: "completed" }))).toBe("completed");
    expect(evidence(record({ sessionId: "next", tripState: "pre_departure", direction: "reverse",
      lastCompletedSessionId: "old", lastCompletedAt: now - 30_000, lastCompletedRouteId: "A" }))).toBe("completed");
    expect(evidence(record({ sessionId: "next", tripState: "pre_departure", automaticTurnaround: true,
      previousSessionId: "old" }))).toBe("completed");
  });

  it("is interrupted when the bus's record no longer carries the ride", () => {
    expect(evidence(retired({ automaticServicePaused: true, automaticServiceState: "paused" }))).toBe("interrupted");
    expect(evidence(retired())).toBe("interrupted");
    expect(evidence(record({ sessionId: "next", tripState: "pre_departure" }))).toBe("interrupted");
  });
});

describe("route service continues", () => {
  it("continues while a ride runs, even through a tracker outage", () => {
    expect(routeServiceContinues({ "node:bus_A": record() }, "A", now)).toBe(true);
    expect(routeServiceContinues({ "node:bus_A": record({ deviceState: "offline", timestamp: now - 600_000,
      backendReceivedAt: now - 600_000 }) }, "A", now)).toBe(true);
    expect(routeServiceContinues({ "node:bus_A": record({ tripState: "pre_departure", directionState: "pending",
      direction: undefined }) }, "A", now)).toBe(true);
  });

  // #716 review: "Service ended" showed after every outbound ride, though the return arms about 30 s later.
  it("continues while a bus whose ride completed is still reporting at the terminus", () => {
    const completed = record({ tripState: "completed", status: "offline", lastCompletedSessionId: "old",
      lastCompletedAt: now - 20_000, lastCompletedRouteId: "A" });
    expect(routeServiceContinues({ "node:bus_A": completed }, "A", now)).toBe(true);
    // The completion cleanup marks the device offline until its next fix.
    expect(routeServiceContinues({ "node:bus_A": { ...completed, deviceState: "offline" } }, "A", now)).toBe(true);
    expect(routeServiceContinues({ "node:bus_A": retired({ automaticServiceState: "awaiting_return" }) }, "A", now)).toBe(true);
  });

  it("ends once that bus stops reporting", () => {
    const at = now - REPORTING_BUS_MS;
    expect(routeServiceContinues({ "node:bus_A": record({ tripState: "completed", timestamp: at, backendReceivedAt: at }) }, "A", now)).toBe(true);
    expect(routeServiceContinues({ "node:bus_A": record({ tripState: "completed", timestamp: at - 1, backendReceivedAt: at - 1 }) }, "A", now)).toBe(false);
  });

  it("ends for a paused bus, another route's bus or no bus", () => {
    expect(routeServiceContinues({ "node:bus_A": retired({ automaticServicePaused: true, automaticServiceState: "paused" }) }, "A", now)).toBe(false);
    expect(routeServiceContinues({ "node:bus_B": record({ routeId: "B" }) }, "A", now)).toBe(false);
    expect(routeServiceContinues({}, "A", now)).toBe(false);
  });
});
