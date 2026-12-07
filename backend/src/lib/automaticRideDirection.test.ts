import { describe, expect, it } from "vitest";
import {
  TERMINAL_COMPLETION_RADIUS_M,
  TURNAROUND_ARRIVAL_RADIUS_M,
  automaticTurnaroundDirection,
  automaticTurnaroundIsReady,
  inferRideDirectionAtEndpoint,
  inferRideDirectionFromTelemetry,
  oppositeRideDirection,
} from "./automaticRideDirection";

const stops = [
  { lat: 23, lng: 72 },
  { lat: 23.05, lng: 72.05 },
  { lat: 23.1, lng: 72.1 },
];

describe("automatic ride direction", () => {
  it("requires a fix within 10m of either initial endpoint", () => {
    for (const [endpoint, direction] of [[stops[0], "forward"], [stops[2], "reverse"]] as const) {
      for (const [distance, expected] of [[9, direction], [11, null], [15, null]] as const) {
        expect(inferRideDirectionFromTelemetry(stops, {
          now: 100_000, timestamp: 99_000, motionState: "stopped", gpsHdop: 1,
          position: { lat: endpoint.lat + distance / 6_371_000 * 180 / Math.PI, lng: endpoint.lng },
        })).toBe(expected);
      }
    }
  });

  it("infers forward at A and reverse at Z", () => {
    expect(inferRideDirectionAtEndpoint(stops, { lat: 23, lng: 72 })).toBe("forward");
    expect(inferRideDirectionAtEndpoint(stops, { lat: 23.1, lng: 72.1 })).toBe("reverse");
  });

  it("fails closed between endpoints and when endpoints overlap", () => {
    expect(inferRideDirectionAtEndpoint(stops, { lat: 23.05, lng: 72.05 })).toBeNull();
    expect(inferRideDirectionAtEndpoint(
      [{ lat: 23, lng: 72 }, { lat: 23, lng: 72 }],
      { lat: 23, lng: 72 },
    )).toBeNull();
  });

  it("resolves only a fresh, stopped, high-quality fix inside one endpoint geofence", () => {
    const telemetry = {
      now: 100_000,
      timestamp: 99_000,
      motionState: "stopped",
      gpsHdop: 2,
      position: { lat: 23, lng: 72 },
    };
    expect(inferRideDirectionFromTelemetry(stops, telemetry)).toBe("forward");
    expect(inferRideDirectionFromTelemetry(stops, {
      ...telemetry,
      position: { lat: 23.1, lng: 72.1 },
    })).toBe("reverse");
    expect(inferRideDirectionFromTelemetry(stops, {
      ...telemetry,
      motionState: "moving",
    })).toBeNull();
    expect(inferRideDirectionFromTelemetry(stops, {
      ...telemetry,
      gpsHdop: 4.1,
    })).toBeNull();
    expect(inferRideDirectionFromTelemetry(stops, {
      ...telemetry,
      gpsHdop: -1,
    })).toBeNull();
    expect(inferRideDirectionFromTelemetry(stops, {
      ...telemetry,
      timestamp: 39_999,
    })).toBeNull();
    expect(inferRideDirectionFromTelemetry(stops, {
      ...telemetry,
      position: { lat: 23.00025, lng: 72 },
    })).toBeNull();
  });

  it("always selects the opposite return direction", () => {
    expect(oppositeRideDirection("forward")).toBe("reverse");
    expect(oppositeRideDirection("reverse")).toBe("forward");
  });

  it("requires fresh stopped endpoint telemetry after the dwell", () => {
    const ready = {
      now: 200_000,
      telemetryTimestamp: 199_000,
      eligibleAt: 180_000,
      motionState: "stopped",
      gpsHdop: 1,
      position: { lat: 23.1, lng: 72.1 },
      destination: { lat: 23.1, lng: 72.1 },
    };
    expect(automaticTurnaroundIsReady(ready)).toBe(true);
    expect(automaticTurnaroundIsReady({ ...ready, motionState: "moving" })).toBe(false);
    expect(automaticTurnaroundIsReady({ ...ready, telemetryTimestamp: 100_000 })).toBe(false);
    expect(automaticTurnaroundIsReady({ ...ready, telemetryTimestamp: 179_999 })).toBe(false);
    expect(automaticTurnaroundIsReady({ ...ready, now: 170_000 })).toBe(false);
    expect(automaticTurnaroundIsReady({
      ...ready,
      position: { lat: 23.05, lng: 72.05 },
    })).toBe(false);
  });
});

it("allows a return trip on the first stopped sample when no dwell is configured", () => {
  expect(automaticTurnaroundIsReady({ now: 200000, telemetryTimestamp: 200000,
    eligibleAt: 200000, motionState: "stopped", gpsHdop: 1, position: { lat: 23.1, lng: 72.1 },
    destination: { lat: 23.1, lng: 72.1 } })).toBe(true);

});

describe("turnaround after the wider terminal completion radius", () => {
  it("stays reachable for a ride completed at the edge of the terminal completion radius", () => {
    expect(TURNAROUND_ARRIVAL_RADIUS_M).toBeGreaterThanOrEqual(TERMINAL_COMPLETION_RADIUS_M);
    const toDegrees = (m: number) => m / 6_371_000 * 180 / Math.PI;
    const ready = {
      now: 200_000, telemetryTimestamp: 199_000, eligibleAt: 180_000, motionState: "stopped", gpsHdop: 1,
      destination: { lat: 23.1, lng: 72.1 },
    };
    const at = (m: number) => ({ lat: 23.1 + toDegrees(m), lng: 72.1 });
    expect(automaticTurnaroundIsReady({ ...ready, position: at(TERMINAL_COMPLETION_RADIUS_M - 1) })).toBe(true);
    expect(automaticTurnaroundIsReady({ ...ready, position: at(TERMINAL_COMPLETION_RADIUS_M + 30) })).toBe(false);
  });
});

describe("automatic turnaround direction", () => {
  it("turns a linear route around but keeps a loop's direction for the next lap", () => {
    const metresNorth = (m: number) => ({ lat: 23 + m / 111_320, lng: 72 });
    const linear = [metresNorth(0), metresNorth(1_000), metresNorth(2_000)];
    const loop = [metresNorth(0), { lat: 23.005, lng: 72.005 }, { lat: 23.005, lng: 71.995 }, metresNorth(20)];
    const nearlyLoop = [metresNorth(0), { lat: 23.005, lng: 72.005 }, metresNorth(31)];
    expect(automaticTurnaroundDirection(linear, "forward")).toBe("reverse");
    expect(automaticTurnaroundDirection(linear, "reverse")).toBe("forward");
    expect(automaticTurnaroundDirection(loop, "forward")).toBe("forward");
    expect(automaticTurnaroundDirection(loop, "reverse")).toBe("reverse");
    expect(automaticTurnaroundDirection(nearlyLoop, "forward")).toBe("reverse");
  });
});
