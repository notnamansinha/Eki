import { contractFetch } from "../../test-support/openapi";
import type { Server } from "node:http";
import express from "express";
import { FieldValue } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  liveReads: 0,
  profileExists: true,
  removePassengerBeforeTransaction: false,
  sessionPassengers: {} as Record<string, Record<string, unknown>>,
  updates: [] as unknown[][],
  joinUid: "passenger_1",
  sessionDirection: "forward" as unknown,
  sessionStatus: "active",
  adminOnlyReturn: false,
  completeBeforeTransaction: false,
  // The bus's own fix; the passenger never sends one.
  livePosition: { lat: 23, lng: 72.5 } as { lat: unknown; lng: unknown },
  // Other fields of the live record: trip-state progress, fix time, session.
  live: {} as Record<string, unknown>,
  routeStops: null as null | Array<{ id: string; lat: number; lng: number }>,
}));

// Stop 1 is where the bus starts, at its own fix; stops are about 2.2 km apart.
const ROUTE_STOPS = [
  { id: "stop_1", lat: 23, lng: 72.5 },
  { id: "stop_2", lat: 23.02, lng: 72.5 },
  { id: "stop_3", lat: 23.04, lng: 72.5 },
];
const METRES_PER_DEGREE = 6_371_000 * Math.PI / 180;

vi.mock("../middleware/requireAuth", () => ({
  requireAuth: (
    req: { user?: Record<string, unknown> },
    _res: unknown,
    next: () => void,
  ) => {
    req.user = { uid: harness.joinUid, role: "passenger", name: "Token Name" };
    next();
  },
}));

vi.mock("../lib/firebaseAdmin", () => {
  const snapshot = (exists: boolean, data?: Record<string, unknown>) => ({
    exists,
    data: () => data,
  });
  const sessionData = () => ({
    status: harness.sessionStatus,
    adminOnlyReturn: harness.adminOnlyReturn,
    busId: "bus_1",
    routeId: "route_1",
    direction: harness.sessionDirection,
    passengers: harness.sessionPassengers,
  });
  const document = (collectionName: string) => ({
    collectionName,
    get: async () => {
      if (collectionName === "ride_sessions") return snapshot(true, sessionData());
      if (collectionName === "routes") {
        return snapshot(true, { stops: harness.routeStops ?? ROUTE_STOPS });
      }
      if (collectionName === "users") return snapshot(harness.profileExists, { displayName: "Profile Name" });
      return snapshot(false);
    },
  });

  return {
    db: {
      collection: (collectionName: string) => ({
        doc: () => document(collectionName),
      }),
      runTransaction: async (
        callback: (transaction: {
          get: (ref: { collectionName: string }) => Promise<ReturnType<typeof snapshot>>;
          update: (...args: unknown[]) => void;
        }) => Promise<unknown>,
      ) => {
        if (harness.removePassengerBeforeTransaction) harness.sessionPassengers = {};
        if (harness.completeBeforeTransaction) harness.sessionStatus = "completed";
        return callback({
          get: async ref => ref.collectionName === "users" ? snapshot(harness.profileExists, { displayName: "Profile Name" }) : snapshot(true, sessionData()),
          update: (...args: unknown[]) => harness.updates.push(args),
        });
      },
    },
    rtdb: {
      ref: () => ({
        once: async () => {
          harness.liveReads += 1;
          return {
            val: () => ({
              sessionId: "session_1",
              busId: "bus_1",
              routeId: "route_1",
              status: "active",
              deviceState: "online",
              motionState: "stopped",
              currentStopIndex: 0,
              ...harness.livePosition,
              timestamp: Date.now(),
              ...harness.live,
            }),
          };
        },
      }),
    },
  };
});

import sessionsRouter, { rideSessionBoardingRouter } from "./sessions";

let server: Server;
let baseUrl = "";
let v2 = false;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  app.use("/api/v2/ride-sessions", rideSessionBoardingRouter);
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

beforeEach(() => {
  harness.liveReads = 0; harness.profileExists = true;
  harness.removePassengerBeforeTransaction = false;
  harness.sessionPassengers = {};
  harness.updates = [];
  harness.joinUid = "passenger_1";
  harness.sessionDirection = "forward";
  harness.sessionStatus = "active";
  harness.adminOnlyReturn = false;
  harness.completeBeforeTransaction = false;
  harness.livePosition = { lat: 23, lng: 72.5 };
  harness.live = {};
  harness.routeStops = null;
});

async function join(body: Record<string, unknown>) {
  return contractFetch(`${baseUrl}${v2 ? "/api/v2/ride-sessions/session_1/passengers/me" : "/api/sessions/session_1/join"}`, {
    method: v2 ? "PUT" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      boardingStopId: "stop_1",
      alightingStopId: "stop_2",
      ...body,
    }),
  });
}

describe.each([false, true])("session passenger join route v2=%s", mode => {
  beforeEach(() => { v2 = mode; });
  it("boards a passenger without a location or boarding code once the bus is at their stop", async () => {
    const response = await join({});
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ joined: true, sessionId: "session_1" });
    expect(harness.liveReads).toBe(1);
    expect(harness.updates).toHaveLength(1);
  });
  it("ignores coordinates an older client still sends and never stores them", async () => {
    // A position far from the bus and the stop changes nothing: only the bus is judged.
    const response = await join({ lat: 23.5, lng: 72.9, accuracy: 900 });
    expect(response.status).toBe(200);
    const entry = harness.updates[0][2] as Record<string, unknown>;
    expect(entry).not.toHaveProperty("lat");
    expect(entry).not.toHaveProperty("lng");
    expect(entry).not.toHaveProperty("accuracy");
    expect(JSON.stringify(harness.updates)).not.toContain("72.9");
  });
  it("cannot modify retained membership after profile retirement", async () => {
    harness.profileExists = false;
    harness.sessionPassengers = { passenger_1: { userId: "passenger_1", userName: "Retained name" } };
    expect((await join({})).status).toBe(403); expect(harness.updates).toEqual([]);
  });
  it("refuses a first-time passenger without a profile with a 403 that carries no code", async () => {
    harness.profileExists = false;
    const response = await join({});

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "An active passenger profile is required." });
    expect(harness.updates).toEqual([]);
  });
  it.each([undefined, null, "", "sideways", 123])(
    "keeps unresolved direction %p from creating forward boarding options",
    async (direction) => {
      harness.sessionDirection = direction;
      const response = await join({});

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "Ride direction is pending; wait for the bus to reach a route endpoint.",
      });
      expect(harness.liveReads).toBe(0);
      expect(harness.updates).toHaveLength(0);
    },
  );

  it("rejects completion between the arrival check and manifest commit", async () => {
    harness.completeBeforeTransaction = true;
    expect((await join({})).status).toBe(409);
    expect(harness.updates).toHaveLength(0);
  });

  it("records membership in an indexable passengerIds array for privacy deletion", async () => {
    const response = await join({});

    expect(response.status).toBe(200);
    const args = harness.updates[0];
    const keyIndex = args.indexOf("passengerIds");
    expect(keyIndex).toBeGreaterThan(0);
    expect(args[keyIndex + 1]).toBeInstanceOf(FieldValue);
  });

  it("never lets a passenger board an admin-only return trip", async () => {
    harness.adminOnlyReturn = true;
    const response = await join({});
    expect(response.status).toBe(409);
    expect(harness.updates).toHaveLength(0);
  });

  it("waits, with a code, while the bus has not reached the boarding stop", async () => {
    harness.livePosition = { lat: 23 - 1_000 / METRES_PER_DEGREE, lng: 72.5 };
    const response = await join({});

    expect(response.status).toBe(409);
    const body = await response.json() as { error: string; code?: string };
    expect(body.code).toBe("BUS_NOT_AT_STOP");
    expect(body.error).toContain("has not reached your stop");
    expect(harness.updates).toHaveLength(0);
  });

  it("waits for a later boarding stop the bus is still heading to", async () => {
    // At stop 1 and not yet at stop 2.
    const response = await join({ boardingStopId: "stop_2", alightingStopId: "stop_3" });
    expect(response.status).toBe(409);
    expect((await response.json() as { code?: string }).code).toBe("BUS_NOT_AT_STOP");
    expect(harness.updates).toHaveLength(0);
  });

  // The bus's own fix at the limit: 150 m or less from the stop it is heading to boards, beyond waits.
  it("counts the bus at the stop within 150 m of it and not beyond", async () => {
    harness.live = { currentStopIndex: 1 };
    harness.livePosition = { lat: 23.02 - 150.5 / METRES_PER_DEGREE, lng: 72.5 };
    const beyond = await join({ boardingStopId: "stop_2", alightingStopId: "stop_3" });
    expect(beyond.status).toBe(409);
    expect((await beyond.json() as { code?: string }).code).toBe("BUS_NOT_AT_STOP");
    expect(harness.updates).toHaveLength(0);
    harness.livePosition = { lat: 23.02 - 149.9 / METRES_PER_DEGREE, lng: 72.5 };
    expect((await join({ boardingStopId: "stop_2", alightingStopId: "stop_3" })).status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });

  it("does not board at the next stop while the bus waits at the origin within 150 m of it", async () => {
    harness.routeStops = [
      { id: "stop_1", lat: 23, lng: 72.5 },
      { id: "stop_2", lat: 23 + 100 / METRES_PER_DEGREE, lng: 72.5 },
      { id: "stop_3", lat: 23.04, lng: 72.5 },
    ];
    harness.live = { currentStopIndex: 0, atStop: { sessionId: "session_1", index: 0 } };
    const waiting = await join({ boardingStopId: "stop_2", alightingStopId: "stop_3" });
    expect(waiting.status).toBe(409);
    expect((await waiting.json() as { code?: string }).code).toBe("BUS_NOT_AT_STOP");
    expect(harness.updates).toHaveLength(0);
    // Once it leaves the origin it heads to stop 2, 100 m away.
    harness.live = { currentStopIndex: 1, atStop: null, motionState: "moving" };
    expect((await join({ boardingStopId: "stop_2", alightingStopId: "stop_3" })).status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });

  it("boards when trip-state progress has the bus at the boarding stop, whatever its last fix", async () => {
    // Waiting at the origin: marked "at" stop 1 though the last fix is old and 1 km off.
    harness.livePosition = { lat: 23 - 1_000 / METRES_PER_DEGREE, lng: 72.5 };
    harness.live = { currentStopIndex: 0, atStop: { sessionId: "session_1", index: 0 }, timestamp: Date.now() - 10 * 60_000 };
    expect((await join({})).status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });

  it("ignores the stop another session's bus was at", async () => {
    harness.livePosition = { lat: 23.03, lng: 72.5 };
    harness.live = { currentStopIndex: 1, atStop: { sessionId: "older_session", index: 1 } };
    const response = await join({ boardingStopId: "stop_2", alightingStopId: "stop_3" });
    expect(response.status).toBe(409);
    expect((await response.json() as { code?: string }).code).toBe("BUS_NOT_AT_STOP");
  });

  it("boards a passenger whose stop is already behind the bus, even without a fresh fix", async () => {
    // A late or restored passenger: progress alone shows the bus reached the stop.
    harness.livePosition = { lat: 23.01, lng: 72.5 };
    harness.live = { currentStopIndex: 1, timestamp: Date.now() - 10 * 60_000, deviceState: "offline" };
    const response = await join({});
    expect(response.status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });

  it("boards at the destination but refuses once the bus has passed both stops", async () => {
    harness.livePosition = { lat: 23.02, lng: 72.5 };
    harness.live = { currentStopIndex: 2, atStop: { sessionId: "session_1", index: 1 } };
    expect((await join({})).status).toBe(200);
    harness.updates = [];
    harness.livePosition = { lat: 23.03, lng: 72.5 };
    harness.live = { currentStopIndex: 2, atStop: null };
    const passed = await join({});
    expect(passed.status).toBe(409);
    expect((await passed.json() as { code?: string }).code).toBe("TRIP_PASSED");
    expect(harness.updates).toHaveLength(0);
  });

  it("counts stops in the reverse ride's own order", async () => {
    harness.sessionDirection = "reverse";
    // Reverse travel order is stop_3, stop_2, stop_1; stop_3 is behind the bus.
    harness.livePosition = { lat: 23.03, lng: 72.5 };
    harness.live = { currentStopIndex: 1 };
    expect((await join({ boardingStopId: "stop_3", alightingStopId: "stop_1" })).status).toBe(200);
    harness.updates = [];
    const ahead = await join({ boardingStopId: "stop_2", alightingStopId: "stop_1" });
    expect(ahead.status).toBe(409);
    expect((await ahead.json() as { code?: string }).code).toBe("BUS_NOT_AT_STOP");
    expect(harness.updates).toHaveLength(0);
  });

  it("refuses when the live record belongs to another session", async () => {
    harness.live = { sessionId: "older_session", currentStopIndex: 2 };
    const response = await join({});
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "The live bus position is unavailable; wait for a fresh hardware fix.",
    });
    expect(harness.updates).toHaveLength(0);
  });

  it("refuses a stale fix when progress has not reached the stop", async () => {
    harness.live = { timestamp: Date.now() - 61_000 };
    const response = await join({});
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "The live bus position is unavailable; wait for a fresh hardware fix.",
    });
    expect(harness.updates).toHaveLength(0);
  });

  it("requires a destination station so every new manifest entry is useful to administrators", async () => {
    const response = await join({ alightingStopId: null });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Select valid stops in route order.",
    });
    expect(harness.updates).toHaveLength(0);
  });

  it("allows first boarding at valid numeric zero coordinates", async () => {
    harness.routeStops = [{ id: "stop_1", lat: 0, lng: 0 }, { id: "stop_2", lat: 0.02, lng: 0 }];
    harness.livePosition = { lat: 0, lng: 0 };
    const response = await join({});

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ joined: true, sessionId: "session_1" });
    expect(harness.updates).toHaveLength(1);
  });

  describe.each(["lat", "lng"] as const)("live bus %s", (axis) => {
    it.each([null, undefined, "", false, "23"])(
      "rejects malformed coordinate %p before recording membership",
      async (value) => {
        harness.livePosition[axis] = value;
        const response = await join({});

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual({
          error: "The live bus position is unavailable; wait for a fresh hardware fix.",
        });
        expect(harness.liveReads).toBe(1);
        expect(harness.updates).toHaveLength(0);
      },
    );
  });

  it("updates an existing passenger's stops without another arrival check", async () => {
    harness.sessionPassengers = {
      passenger_1: { userId: "passenger_1", joinedAt: 1234 },
    };

    const response = await join({});

    expect(response.status).toBe(200);
    expect(harness.liveReads).toBe(0);
    expect(harness.updates).toHaveLength(1);
    expect(harness.updates[0][2]).toMatchObject({
      userId: "passenger_1",
      userName: "Profile Name",
      boardingStopId: "stop_1",
      alightingStopId: "stop_2",
      joinedAt: 1234,
    });
  });

  it("rejects a stops update if membership disappears before commit", async () => {
    harness.sessionPassengers = {
      passenger_1: { userId: "passenger_1", joinedAt: 1234 },
    };
    harness.removePassengerBeforeTransaction = true;

    const response = await join({});

    expect(response.status).toBe(409);
    expect(harness.liveReads).toBe(0);
    expect(harness.updates).toHaveLength(0);
  });

  it("rejects a new passenger when the ride manifest is at capacity", async () => {
    harness.joinUid = "passenger_new";
    harness.sessionPassengers = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [
        `existing_${index}`,
        { userId: `existing_${index}`, joinedAt: 1 },
      ]),
    );

    const response = await join({});

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "This ride is at capacity; no more passengers can join.",
    });
    expect(harness.updates).toHaveLength(0);
  });

  it("allows a new passenger to fill the last free manifest slot", async () => {
    harness.joinUid = "passenger_new";
    harness.sessionPassengers = Object.fromEntries(
      Array.from({ length: 999 }, (_, index) => [
        `existing_${index}`,
        { userId: `existing_${index}`, joinedAt: 1 },
      ]),
    );

    const response = await join({});

    expect(response.status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });

  it("lets an existing member update their stops even when the ride is full", async () => {
    harness.joinUid = "passenger_full";
    harness.sessionPassengers = {
      passenger_full: { userId: "passenger_full", joinedAt: 1 },
      ...Object.fromEntries(
        Array.from({ length: 999 }, (_, index) => [
          `existing_${index}`,
          { userId: `existing_${index}`, joinedAt: 1 },
        ]),
      ),
    };

    const response = await join({});

    expect(response.status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });
});
