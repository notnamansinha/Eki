import { beforeEach, describe, expect, it, vi } from "vitest";

// A ride waking after a silence beyond the abandoned-ride threshold carries
// `rideSilence` until the leader settles it. Route processing must not resolve
// its direction (which refreshes ride_sessions.updatedAt and makes the stale
// ride look recent), match or reroute it meanwhile.
const store = vi.hoisted(() => ({
  once: null as Record<string, unknown> | null,
  current: null as Record<string, unknown> | null,
  written: [] as unknown[],
  runTransaction: vi.fn(),
  route: undefined as Record<string, unknown> | undefined,
}));

vi.mock("../lib/firebaseAdmin", () => ({
  db: {
    collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => store.route }) }) }),
    runTransaction: store.runTransaction,
  },
  rtdb: {
    ref: () => ({
      once: async () => ({ val: () => store.once }),
      transaction: async (update: (value: unknown) => unknown) => {
        const value = update(store.current);
        if (value !== undefined) { store.written.push(value); store.current = value as Record<string, unknown>; }
        return { committed: value !== undefined, snapshot: { val: () => store.current } };
      },
    }),
  },
}));

import { encodePolyline } from "../lib/polylineUtils";
import { drainTelemetryRouteProcessing, scheduleTelemetryRouteProcessing } from "./telemetryRouteService";

const stops = [{ id: "A", lat: 23, lng: 72 }, { id: "B", lat: 23.01, lng: 72.01 }];
const path = stops.map(({ lat, lng }) => ({ lat, lng }));
store.route = {
  stops,
  forwardPolyline: encodePolyline(path),
  reversePolyline: encodePolyline([...path].reverse()),
};

const assignment = { busId: "silent_bus", routeId: "silent_route" };

function pendingRide(timestamp: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    busId: assignment.busId, routeId: assignment.routeId, status: "active", sessionId: "old", driverId: "driver",
    tripState: "pre_departure", direction: null, directionState: "pending", lat: 23, lng: 72, speed: 0,
    motionState: "stopped", gpsHdop: 1, timestamp, seq: 2, ...extra,
  };
}

describe("route processing while a ride waits on its silence decision", () => {
  beforeEach(() => {
    store.written = [];
    store.runTransaction.mockReset();
  });

  it("resolves an unmarked pending ride at its origin pin (control)", async () => {
    const now = Date.now();
    store.once = store.current = pendingRide(now);
    scheduleTelemetryRouteProcessing(assignment, { lat: 23, lng: 72, speed: 0, heading: 0, motionState: "stopped",
      gpsHdop: 1, timestamp: now, deviceSentAt: now, seq: 2 });
    await drainTelemetryRouteProcessing();
    expect(store.written[0]).toMatchObject({ direction: "forward", directionResolutionSource: "endpoint_fix" });
  });

  it("does nothing for a fix that carries the marker", async () => {
    const now = Date.now();
    store.once = store.current = pendingRide(now, { rideSilence: { sessionId: "old", since: now - 13 * 3_600_000 } });
    scheduleTelemetryRouteProcessing(assignment, { lat: 23, lng: 72, speed: 0, heading: 0, motionState: "stopped",
      gpsHdop: 1, timestamp: now, deviceSentAt: now, seq: 2 });
    await drainTelemetryRouteProcessing();
    expect(store.written).toEqual([]);
    expect(store.runTransaction).not.toHaveBeenCalled();
  });

  it("refuses to resolve a direction when the marker lands between the read and the transaction", async () => {
    const now = Date.now();
    store.once = pendingRide(now);
    store.current = pendingRide(now, { rideSilence: { sessionId: "old", since: now - 13 * 3_600_000 } });
    scheduleTelemetryRouteProcessing(assignment, { lat: 23, lng: 72, speed: 0, heading: 0, motionState: "stopped",
      gpsHdop: 1, timestamp: now, deviceSentAt: now, seq: 2 });
    await drainTelemetryRouteProcessing();
    expect(store.written).toEqual([]);
    expect(store.runTransaction).not.toHaveBeenCalled();
  });
});
