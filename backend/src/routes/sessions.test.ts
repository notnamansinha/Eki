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
  livePosition: { lat: 23, lng: 72.5 } as { lat: unknown; lng: unknown },
}));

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
        return snapshot(true, { stops: [{ id: "stop_1" }, { id: "stop_2" }] });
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
              ...harness.livePosition,
              timestamp: Date.now(),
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
  it("boards a nearby authenticated passenger without a boarding code", async () => {
    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ joined: true, sessionId: "session_1" });
    expect(harness.updates).toHaveLength(1);
  });
  it("cannot modify retained membership after profile retirement", async () => {
    harness.profileExists = false;
    harness.sessionPassengers = { passenger_1: { userId: "passenger_1", userName: "Retained name" } };
    expect((await join({})).status).toBe(403); expect(harness.updates).toEqual([]);
  });
  it("refuses a nearby first-time passenger without a profile with a 403 that carries no too-far code", async () => {
    harness.profileExists = false;
    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "An active passenger profile is required." });
    expect(harness.updates).toEqual([]);
  });
  it.each([undefined, null, "", "sideways", 123])(
    "keeps unresolved direction %p from creating forward boarding options",
    async (direction) => {
      harness.sessionDirection = direction;
      const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "Ride direction is pending; wait for the bus to reach a route endpoint.",
      });
      expect(harness.liveReads).toBe(0);
      expect(harness.updates).toHaveLength(0);
    },
  );

  it("rejects completion between proximity validation and manifest commit", async () => {
    harness.completeBeforeTransaction = true;
    expect((await join({ lat: 23, lng: 72.5, accuracy: 20 })).status).toBe(409);
    expect(harness.updates).toHaveLength(0);
  });

  it("records membership in an indexable passengerIds array for privacy deletion", async () => {
    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

    expect(response.status).toBe(200);
    const args = harness.updates[0];
    const keyIndex = args.indexOf("passengerIds");
    expect(keyIndex).toBeGreaterThan(0);
    expect(args[keyIndex + 1]).toBeInstanceOf(FieldValue);
  });

  it("never lets a passenger board an admin-only return trip", async () => {
    harness.adminOnlyReturn = true;
    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });
    expect(response.status).toBe(409);
    expect(harness.updates).toHaveLength(0);
  });
  it("rejects a first-time passenger without coordinates before live lookup", async () => {
    const response = await join({});

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Location access is required to board this bus.",
    });
    expect(harness.liveReads).toBe(0);
    expect(harness.updates).toHaveLength(0);
  });

  it("tells a first-time passenger when their GPS fix is too imprecise instead of claiming location is missing", async () => {
    const response = await join({ lat: 23, lng: 72.5, accuracy: 250.4 });

    expect(response.status).toBe(400);
    const body = await response.json() as { error: string };
    expect(body.error).toContain("too imprecise");
    expect(body.error).toContain("250 m");
    expect(harness.liveReads).toBe(0);
    expect(harness.updates).toHaveLength(0);
  });

  it("tells a first-time passenger who is too far from the bus how far away they are", async () => {
    const response = await join({ lat: 23.01, lng: 72.5, accuracy: 20 });

    expect(response.status).toBe(403);
    const body = await response.json() as { error: string; code?: string };
    // The client explains only this 403 as "too far" (#669).
    expect(body.code).toBe("TOO_FAR_FROM_BUS");
    expect(body.error).toContain("You must be near the bus to board");
    expect(body.error).toContain("about 1110 m away");
    expect(body.error).toContain("150 m or less");
    expect(harness.updates).toHaveLength(0);
  });

  // A bus exactly at the limit: 150 m or less boards, anything beyond is the too-far refusal (#669, #733).
  it("refuses a passenger just beyond the 150 m boarding radius as too far, and boards one just inside it", async () => {
    const metresPerDegree = 6_371_000 * Math.PI / 180;
    const beyond = await join({ lat: 23 + 150.5 / metresPerDegree, lng: 72.5, accuracy: 20 });
    expect(beyond.status).toBe(403);
    expect((await beyond.json() as { code?: string }).code).toBe("TOO_FAR_FROM_BUS");
    expect(harness.updates).toHaveLength(0);
    expect((await join({ lat: 23 + 149.9 / metresPerDegree, lng: 72.5, accuracy: 20 })).status).toBe(200);
    expect(harness.updates).toHaveLength(1);
  });

  it("requires a destination station so every new manifest entry is useful to administrators", async () => {
    const response = await join({ lat: 23, lng: 72.5, accuracy: 20, alightingStopId: null });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Select valid stops in route order.",
    });
    expect(harness.updates).toHaveLength(0);
  });

  it("performs live proximity validation for first boarding", async () => {
    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

    expect(response.status).toBe(200);
    expect(harness.liveReads).toBe(1);
    expect(harness.updates).toHaveLength(1);
  });

  describe.each(["lat", "lng"] as const)("live bus %s", (axis) => {
    it.each([null, undefined, "", false, "23"])(
      "rejects malformed coordinate %p before recording membership",
      async (value) => {
        harness.livePosition[axis] = value;
        // Match the old coerced coordinate so proximity alone cannot hide the bug.
        const position = { lat: 23, lng: 72.5, [axis]: value === undefined ? 0 : Number(value) };
        const response = await join({ ...position, accuracy: 20 });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual({
          error: "The live bus position is unavailable; wait for a fresh hardware fix.",
        });
        expect(harness.liveReads).toBe(1);
        expect(harness.updates).toHaveLength(0);
      },
    );
  });

  it("allows first boarding at valid numeric zero coordinates", async () => {
    harness.livePosition = { lat: 0, lng: 0 };
    const response = await join({ lat: 0, lng: 0, accuracy: 20 });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ joined: true, sessionId: "session_1" });
    expect(harness.updates).toHaveLength(1);
  });

  it("updates an existing passenger without another location prompt", async () => {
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

  it("rejects a coordinate-free update if membership disappears before commit", async () => {
    harness.sessionPassengers = {
      passenger_1: { userId: "passenger_1", joinedAt: 1234 },
    };
    harness.removePassengerBeforeTransaction = true;

    const response = await join({});

    expect(response.status).toBe(409);
    expect(harness.updates).toHaveLength(0);
  });

  it("does not trust unchecked coordinates if existing membership disappears", async () => {
    harness.sessionPassengers = {
      passenger_1: { userId: "passenger_1", joinedAt: 1234 },
    };
    harness.removePassengerBeforeTransaction = true;

    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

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

    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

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

    const response = await join({ lat: 23, lng: 72.5, accuracy: 20 });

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
