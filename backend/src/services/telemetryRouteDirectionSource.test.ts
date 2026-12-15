import { beforeEach, describe, expect, it, vi } from "vitest";

// A ride session records how telemetry resolved its direction
// (`directionResolutionSource`), copied from the live node when the direction
// is first written to the session. A node can still carry the source of an
// earlier ride (ST-04, field test 14 Dec 2026), so the copy is made only when
// that write gives the session its direction.
const store = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
  session: undefined as Record<string, unknown> | undefined,
  route: undefined as Record<string, unknown> | undefined,
  sessionWrites: [] as Record<string, unknown>[],
}));

vi.mock("../lib/firebaseAdmin", () => {
  const ref = (collectionName: string, id: string) => ({
    collectionName,
    id,
    get: async () => ({ exists: store.route !== undefined, data: () => store.route }),
  });
  return {
    db: {
      collection: (collectionName: string) => ({ doc: (id: string) => ref(collectionName, id) }),
      runTransaction: async (work: (transaction: unknown) => Promise<unknown>) => work({
        get: async (target: { collectionName: string }) => {
          const data = target.collectionName === "ride_sessions" ? store.session
            : target.collectionName === "_active_bus_locks" ? { sessionId: "session-new" }
              : target.collectionName === "routes" ? store.route : undefined;
          return { exists: data !== undefined, data: () => data };
        },
        set: (target: { collectionName: string }, data: Record<string, unknown>) => {
          if (target.collectionName === "ride_sessions") store.sessionWrites.push(data);
        },
      }),
    },
    rtdb: {
      ref: () => ({
        once: async () => ({ val: () => store.current }),
        transaction: async (update: (value: unknown) => unknown) => {
          const value = update(store.current);
          if (value !== undefined) store.current = value as Record<string, unknown>;
          return { committed: value !== undefined, snapshot: { val: () => store.current } };
        },
      }),
    },
  };
});

import { encodePolyline } from "../lib/polylineUtils";
import { drainTelemetryRouteProcessing, scheduleTelemetryRouteProcessing } from "./telemetryRouteService";

const stops = [{ id: "A", lat: 23, lng: 72 }, { id: "B", lat: 23.01, lng: 72.01 }];
const path = stops.map(({ lat, lng }) => ({ lat, lng }));
const assignment = { busId: "source_bus", routeId: "source_route" };

function liveNode(timestamp: number, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    busId: assignment.busId, routeId: assignment.routeId, status: "active", sessionId: "session-new", driverId: "driver",
    tripState: "pre_departure", lat: 23, lng: 72, speed: 0, motionState: "stopped", gpsHdop: 1, timestamp, seq: 2, ...extra,
  };
}

async function processFix(timestamp: number) {
  scheduleTelemetryRouteProcessing(assignment, { lat: 23, lng: 72, speed: 0, heading: 0, motionState: "stopped",
    gpsHdop: 1, timestamp, deviceSentAt: timestamp, seq: 2 });
  await drainTelemetryRouteProcessing();
}

describe("direction source copied to the ride session", () => {
  beforeEach(() => {
    store.sessionWrites = [];
    store.route = { stops, forwardPolyline: encodePolyline(path), reversePolyline: encodePolyline([...path].reverse()) };
  });

  it("copies the source of the resolution that gives a pending session its direction", async () => {
    const now = Date.now();
    store.session = { status: "pending", busId: assignment.busId, routeId: assignment.routeId, driverId: "driver", direction: null };
    store.current = liveNode(now, { direction: null, directionState: "pending" });
    await processFix(now);
    expect(store.sessionWrites[0]).toMatchObject({ status: "armed", direction: "forward", directionResolutionSource: "endpoint_fix" });
  });

  it("does not copy an earlier ride's source onto a session whose direction was set when it started", async () => {
    const now = Date.now();
    // Started with a chosen direction on a node that still holds the last ride's resolution.
    store.session = { status: "pending", busId: assignment.busId, routeId: assignment.routeId, driverId: "driver", direction: "forward" };
    store.current = liveNode(now, {
      direction: "forward", directionState: "resolved", directionFirestoreSynced: false,
      directionResolutionSource: "departure_trajectory", directionResolvedAt: now - 3_600_000,
    });
    await processFix(now);
    expect(store.sessionWrites).toHaveLength(1);
    expect(store.sessionWrites[0]).toMatchObject({ status: "armed", direction: "forward", directionState: "resolved" });
    expect(store.sessionWrites[0]).not.toHaveProperty("directionResolutionSource");
  });
});
