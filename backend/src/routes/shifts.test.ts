import { contractFetch } from "../../test-support/openapi";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  assignmentReads: 0,
  driverBus: "bus_1",
  liveNode: {} as Record<string, unknown>,
  lock: null as Record<string, unknown> | null,
  docSets: [] as { id: string; data: Record<string, unknown> }[],
  batchSets: [] as { id: string; data: Record<string, unknown> }[],
  rtdbUpdates: [] as Record<string, unknown>[],
  activeRide: null as Record<string, unknown> | null,
  eventLog: [] as string[],
  afterRtdbTransaction: null as (() => void) | null,
  failActiveRidesWrite: false,
  authorizationCurrent: true,
  authorizationError: false,
  coldLiveTransaction: false,
  uncommittedLiveTransaction: false,
  routeStops: [
    { id: "stop_1", name: "Stop 1", lat: 23.0, lng: 72.5 },
    { id: "stop_2", name: "Stop 2", lat: 23.2, lng: 72.7 },
  ] as Record<string, unknown>[],
  session: { status: "active" } as Record<string, unknown> | null,
  user: {
    uid: "driver_uid",
    role: "driver",
    driverId: "driver_1",
    assignedBusId: "bus_1",
  } as Record<string, unknown>,
}));

vi.mock("../services/userAuthorization", async importOriginal => ({
  ...await importOriginal<typeof import("../services/userAuthorization")>(),
  authorizationIsCurrent: vi.fn(async () => {
    if (harness.authorizationError) throw new Error("authorization store unavailable");
    return harness.authorizationCurrent;
  }),
}));
vi.mock("../middleware/requireAuth", () => ({
  requireAuth: (
    req: { user?: Record<string, unknown> },
    _res: unknown,
    next: () => void,
  ) => {
    req.user = harness.user;
    next();
  },
}));

vi.mock("../lib/firebaseAdmin", () => {
  const snapshot = (exists: boolean, data?: Record<string, unknown>) => ({
    exists,
    data: () => data,
  });
  const document = (collectionName: string, id?: string) => ({
    collectionName,
    id: id ?? "new_session_1",
    get: async () => {
      if (collectionName === "drivers") {
        harness.assignmentReads++;
        return snapshot(true, { authUid: "driver_uid", assignedBusId: harness.driverBus });
      }
      if (collectionName === "buses") {
        harness.assignmentReads++;
        return snapshot(true, { assignedRoutes: ["route_1"] });
      }
      if (collectionName === "routes") {
        return snapshot(true, { stops: harness.routeStops });
      }
      if (collectionName === "_active_bus_locks") {
        return snapshot(harness.lock !== null, harness.lock ?? undefined);
      }
      if (collectionName === "ride_sessions" && id) {
        return snapshot(
          harness.session !== null,
          harness.session ?? undefined,
        );
      }
      if (collectionName === "active_rides") {
        return snapshot(harness.activeRide !== null, harness.activeRide ?? undefined);
      }
      return snapshot(false);
    },
    set: async (data: unknown) => {
      if (collectionName === "active_rides" && harness.failActiveRidesWrite) {
        throw new Error("simulated Firestore failure");
      }
      harness.docSets.push({
        id: id ?? "new_session_1",
        data: data as Record<string, unknown>,
      });
    },
  });

  return {
    db: {
      collection: (collectionName: string) => ({
        doc: (id?: string) => document(collectionName, id),
      }),
      runTransaction: async (
        callback: (transaction: {
          get: (ref: unknown) => Promise<ReturnType<typeof snapshot>>;
          set: (ref: unknown, data: unknown) => void;
          create: (ref: { id: string }, data: unknown) => void;
          delete: (ref: unknown) => void;
        }) => Promise<unknown>,
      ) => {
        return callback({
          get: async (ref) => {
            const typedRef = ref as { collectionName?: string };
            if (typedRef.collectionName === "active_rides") {
              return snapshot(
                harness.activeRide !== null,
                harness.activeRide ?? undefined,
              );
            }
            if (typedRef.collectionName === "ride_sessions") {
              return snapshot(
                harness.session !== null,
                harness.session ?? undefined,
              );
            }
            if (typedRef.collectionName === "routes") {
              return snapshot(true, { stops: harness.routeStops });
            }
            return snapshot(harness.lock !== null, harness.lock ?? undefined);
          },
          set: (ref, data) => {
            const typedRef = ref as { collectionName?: string; id?: string };
            if (typedRef.collectionName === "active_rides") {
              if (harness.failActiveRidesWrite) {
                throw new Error("simulated Firestore failure");
              }
              harness.activeRide = {
                ...(harness.activeRide ?? {}),
                ...(data as Record<string, unknown>),
              };
              harness.eventLog.push("firestore");
            }
            if (typedRef.collectionName === "ride_sessions") {
              harness.session = {
                ...(harness.session ?? {}),
                ...(data as Record<string, unknown>),
              };
            }
            harness.docSets.push({
              id: typedRef.id ?? "lock",
              data: data as Record<string, unknown>,
            });
          },
          create: async (ref, data) => {
            harness.docSets.push({
              id: ref.id,
              data: data as Record<string, unknown>,
            });
          },
          delete: async (ref) => {
            const typedRef = ref as { collectionName?: string };
            if (typedRef.collectionName === "active_rides") {
              harness.activeRide = null;
            }
            if (typedRef.collectionName === "_active_bus_locks") {
              harness.lock = null;
            }
          },
        });
      },
      batch: () => ({
        set: (ref: { id: string }, data: unknown) => {
          harness.batchSets.push({
            id: ref.id,
            data: data as Record<string, unknown>,
          });
        },
        commit: async () => {},
      }),
    },
    rtdb: {
      ref: () => ({
        once: async () => ({ val: () => harness.liveNode }),
        update: async (data: Record<string, unknown>) => {
          harness.rtdbUpdates.push(data);
        },
        transaction: async (callback: (value: unknown) => unknown) => {
          if (harness.coldLiveTransaction) {
            harness.coldLiveTransaction = false;
            // Firebase first runs against an empty local cache: undefined aborts
            // locally; null sends a compare-and-set and re-runs on server data.
            if (callback(null) === undefined) return { committed: false, snapshot: { val: () => harness.liveNode } };
          }
          if (harness.uncommittedLiveTransaction) return { committed: false, snapshot: { val: () => harness.liveNode } };
          const result = callback(harness.liveNode);
          if (result === undefined) {
            return {
              committed: false,
              snapshot: { val: () => harness.liveNode },
            };
          }
          harness.liveNode = result as Record<string, unknown>;
          harness.eventLog.push("rtdb");
          harness.afterRtdbTransaction?.();
          return {
            committed: true,
            snapshot: { val: () => harness.liveNode },
          };
        },
      }),
    },
  };
});

import shiftsRouter, { rideSessionsRouter } from "./shifts";

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/shifts", shiftsRouter);
  app.use("/api/v2/ride-sessions", rideSessionsRouter);
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  harness.assignmentReads = 0; harness.driverBus = "bus_1"; harness.authorizationCurrent = true; harness.authorizationError = false; harness.coldLiveTransaction = false; harness.uncommittedLiveTransaction = false;
  harness.docSets = [];
  harness.batchSets = [];
  harness.rtdbUpdates = [];
  harness.activeRide = null;
  harness.eventLog = [];
  harness.afterRtdbTransaction = null;
  harness.lock = null;
  harness.failActiveRidesWrite = false;
  harness.routeStops = [
    { id: "stop_1", name: "Stop 1", lat: 23.0, lng: 72.5 },
    { id: "stop_2", name: "Stop 2", lat: 23.2, lng: 72.7 },
  ];
  harness.session = { status: "active" };
  harness.user = {
    uid: "driver_uid",
    role: "driver",
    driverId: "driver_1",
    assignedBusId: "bus_1",
  };
});

async function startShift(
  driverId?: string,
  extra: Record<string, unknown> = {},
) {
  return contractFetch(`${baseUrl}/api/shifts/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ busId: "bus_1", routeId: "route_1", driverId, ...extra }),
  });
}

async function stopShift() {
  return contractFetch(`${baseUrl}/api/shifts/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
      sessionId: "session_live",
    }),
  });
}

describe("manual shift termination", () => {
  beforeEach(() => {
    harness.session = {
      status: "active",
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
    };
    harness.activeRide = {
      status: "active",
      sessionId: "session_live",
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
    };
    harness.lock = {
      sessionId: "session_live",
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
    };
    harness.liveNode = {
      status: "active",
      deviceState: "online",
      sessionId: "session_live",
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
      direction: "forward",
      directionState: "resolved",
      tripState: "in_service",
      currentStopIndex: 1,
      activeRouteId: "route_1:reroute:2",
      lat: 23.1,
      lng: 72.6,
      timestamp: Date.now(),
      motionState: "stopped",
    };
  });

  it("records an interrupted history row and retires only the matching live lifecycle", async () => {
    const response = await stopShift();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      stopped: true,
      interrupted: true,
      alreadyInterrupted: false,
    });
    expect(harness.session).toMatchObject({
      status: "interrupted",
      interruptionReason: "manual_end_early",
      interruptedBy: "driver_uid",
    });
    expect(typeof harness.session?.endTime).toBe("number");
    expect(harness.activeRide).toBeNull();
    expect(harness.lock).toBeNull();
    expect(harness.liveNode).toMatchObject({
      status: "offline",
      automaticServicePaused: true,
      deviceState: "online",
      busId: "bus_1",
      routeId: "route_1",
      lat: 23.1,
      lng: 72.6,
    });
    expect(harness.liveNode).not.toHaveProperty("sessionId");
    expect(harness.liveNode).not.toHaveProperty("tripState");
    expect(harness.liveNode).not.toHaveProperty("activeRouteId");
  });

  it("does not pause a replacement session when an old stop is retried",async()=>{
    harness.session!.status="interrupted";
    harness.liveNode={...harness.liveNode,sessionId:"replacement"};
    harness.lock={...harness.lock,sessionId:"replacement"};
    harness.activeRide={...harness.activeRide,sessionId:"replacement"};
    expect((await stopShift()).status).toBe(200);
    expect(harness.docSets.some(write=>write.data.automaticServicePaused===true)).toBe(false);
    expect(harness.liveNode.sessionId).toBe("replacement");
  });

  it("is idempotent and repairs a lingering matching live node", async () => {
    harness.session!.status = "interrupted";
    harness.activeRide = null;
    harness.lock = null;

    const response = await stopShift();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      alreadyInterrupted: true,
    });
    expect(harness.liveNode).not.toHaveProperty("sessionId");
  });

  it("does not retire a replacement session that won the route key", async () => {
    harness.liveNode.sessionId = "replacement_session";

    const response = await stopShift();

    expect(response.status).toBe(200);
    expect(harness.liveNode.sessionId).toBe("replacement_session");
  });

  const CURRENT_ADMIN = { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" };
  it("lets a current administrator end a ride after its operator was reassigned, by the ride's own identity", async () => {
    harness.user = CURRENT_ADMIN;
    harness.driverBus = "bus_9";
    const response = await stopShift();
    expect(response.status).toBe(200);
    expect(harness.session).toMatchObject({ status: "interrupted", interruptedBy: "admin_uid" });
    expect(harness.assignmentReads).toBe(0);
  });

  it("lets a current administrator end a ride whose live projection lacks the driver", async () => {
    harness.user = CURRENT_ADMIN;
    const response = await contractFetch(`${baseUrl}/api/shifts/stop`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ busId: "bus_1", routeId: "route_1", sessionId: "session_live" }),
    });
    expect(response.status).toBe(200);
    expect(harness.session).toMatchObject({ status: "interrupted" });
  });

  it("still requires an administrator's stop to name the ride's own bus, route and driver", async () => {
    harness.user = CURRENT_ADMIN;
    for (const body of [
      { busId: "bus_2", routeId: "route_1", driverId: "driver_1", sessionId: "session_live" },
      { busId: "bus_1", routeId: "route_1", driverId: "driver_2", sessionId: "session_live" },
      { busId: "bus/1", routeId: "route_1", sessionId: "session_live" },
      { busId: "bus_1", routeId: "route_1", driverId: 7, sessionId: "session_live" },
    ]) {
      const response = await contractFetch(`${baseUrl}/api/shifts/stop`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect([403, 404]).toContain(response.status);
    }
    expect(harness.session).toMatchObject({ status: "active" });
  });

  it.each([
    ["a passenger token with a stray admin flag", { uid: "p", role: "passenger", admin: true, authorizationVersion: "v1" }, true],
    ["a driver token with a stray admin flag", { uid: "d", role: "driver", admin: true, driverId: "driver_9", assignedBusId: "bus_9", authorizationVersion: "v1" }, true],
    ["a legacy admin token without an authorization version", { uid: "a", role: "admin", admin: true }, true],
    ["a revoked admin authorization", CURRENT_ADMIN, false],
  ])("does not give %s the reassignment bypass", async (_name, user, current) => {
    harness.user = user;
    harness.authorizationCurrent = current as boolean;
    harness.driverBus = "bus_9";
    const response = await stopShift();
    expect(response.status).toBe(403);
    expect(harness.session).toMatchObject({ status: "active" });
  });

  it("does not let a revoked administrator stop a ride through the operator assignment check", async () => {
    harness.user = CURRENT_ADMIN;
    harness.authorizationCurrent = false;
    const response = await stopShift();
    expect(response.status).toBe(403);
    expect(harness.session).toMatchObject({ status: "active" });
  });

  it("keeps the ride running when administrator authority cannot be read", async () => {
    harness.user = CURRENT_ADMIN;
    harness.authorizationError = true;
    const response = await stopShift();
    expect(response.status).toBe(500);
    expect(harness.session).toMatchObject({ status: "active" });
  });

  it("still refuses a driver who has been reassigned away from the bus", async () => {
    harness.driverBus = "bus_9";
    const response = await stopShift();
    expect(response.status).toBe(403);
    expect(harness.session).toMatchObject({ status: "active" });
  });

  it("retires the live ride even when the RTDB cache is cold, so passengers stop seeing it", async () => {
    harness.coldLiveTransaction = true;
    const response = await stopShift();
    expect(response.status).toBe(200);
    expect(harness.liveNode).toMatchObject({ status: "offline", automaticServicePaused: true });
    expect(harness.liveNode).not.toHaveProperty("sessionId");
  });

  it("reports a live record that was not cleared instead of answering stopped", async () => {
    harness.uncommittedLiveTransaction = true;
    const response = await stopShift();
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Ride ended, but the live record was not cleared; retry End ride early." });
    expect(harness.session).toMatchObject({ status: "interrupted" });
    expect(harness.liveNode.sessionId).toBe("session_live");
    // The retry repairs the lingering node.
    harness.uncommittedLiveTransaction = false;
    const retry = await stopShift();
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toMatchObject({ stopped: true, alreadyInterrupted: true });
    expect(harness.liveNode).not.toHaveProperty("sessionId");
  });

  it("does not report an error when a replacement session owns the live key", async () => {
    harness.uncommittedLiveTransaction = true;
    harness.liveNode.sessionId = "replacement_session";
    const response = await stopShift();
    expect(response.status).toBe(200);
  });

  it("keeps natural completion terminal and idempotent", async () => {
    harness.session!.status = "completed";

    const response = await stopShift();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ alreadyCompleted: true });
    expect(harness.liveNode.sessionId).toBe("session_live");
  });
});

describe("shift delay updates", () => {
  beforeEach(() => {
    harness.liveNode = {
      busId: "bus_1",
      driverId: "driver_1",
      routeId: "route_1",
      status: "active",
      tripState: "in_service",
      sessionId: "session_live",
      delayMinutes: 5,
      delayUpdatedAt: 100,
    };
    harness.activeRide = {
      busId: "bus_1",
      driverId: "driver_1",
      routeId: "route_1",
      status: "active",
      tripState: "in_service",
      sessionId: "session_live",
      delayMinutes: 5,
      delayUpdatedAt: 100,
    };
  });

  async function setDelay(delayMinutes: number, driverId?: string) {
    return contractFetch(`${baseUrl}/api/shifts/delay`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ busId: "bus_1", routeId: "route_1", delayMinutes, driverId }),
    });
  }

  it("publishes the delay to RTDB first and mirrors it with a timestamp", async () => {
    const response = await setDelay(15);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.saved).toBe(true);
    expect(body.delayMinutes).toBe(15);
    expect(body.durable).toBe(true);

    expect(harness.liveNode.delayMinutes).toBe(15);
    expect(typeof harness.liveNode.delayUpdatedAt).toBe("number");
    expect(harness.eventLog).toEqual(["rtdb", "firestore"]);

    const durable = harness.docSets.find((entry) => entry.id === "bus_1_route_1");
    expect(durable?.data.delayMinutes).toBe(15);
    expect(typeof durable?.data.delayUpdatedAt).toBe("number");
  });

  it("lets an administrator update the assigned operator's ride", async () => {
    harness.user = { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" };
    const response = await setDelay(8, "driver_1");
    expect(response.status).toBe(200);
    expect(harness.liveNode.delayMinutes).toBe(8);
  });

  it.each([
    ["a revoked admin authorization", { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" }, false],
    ["a legacy admin token without an authorization version", { uid: "admin_uid", role: "admin", admin: true }, true],
    ["a driver token with a stray admin flag", { uid: "other_uid", role: "driver", admin: true, driverId: "driver_9", assignedBusId: "bus_9" }, true],
  ])("refuses a delay on another operator's ride from %s", async (_name, user, current) => {
    harness.user = user;
    harness.authorizationCurrent = current as boolean;
    const response = await setDelay(8, "driver_1");
    expect(response.status).toBe(400);
    expect(harness.liveNode.delayMinutes).toBe(5);
  });

  it("keeps the live delay when the durable write fails", async () => {
    harness.failActiveRidesWrite = true;
    const response = await setDelay(15);
    // The passenger-facing RTDB value is the source of truth: a Firestore
    // hiccup must not turn the driver's delay update into a 500.
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.saved).toBe(true);
    expect(body.durable).toBe(false);
    expect(harness.liveNode.delayMinutes).toBe(15);
    expect(harness.docSets.find((entry) => entry.id === "bus_1_route_1")).toBeUndefined();
  });

  it("does not mirror a delay into a replacement session", async () => {
    harness.afterRtdbTransaction = () => {
      harness.activeRide = {
        ...harness.activeRide,
        sessionId: "session_replacement",
        delayMinutes: 0,
        delayUpdatedAt: 0,
      };
    };
    const response = await setDelay(15);
    expect(response.status).toBe(200);
    expect((await response.json()).durable).toBe(false);
    expect(harness.activeRide?.sessionId).toBe("session_replacement");
    expect(harness.activeRide?.delayMinutes).toBe(0);
  });

  it("advances the live revision monotonically across clock skew", async () => {
    const futureRevision = Date.now() + 60_000;
    harness.liveNode.delayUpdatedAt = futureRevision;
    harness.activeRide!.delayUpdatedAt = futureRevision;
    const response = await setDelay(20);
    expect(response.status).toBe(200);
    expect(harness.liveNode.delayUpdatedAt).toBe(futureRevision + 1);
    expect(harness.activeRide?.delayUpdatedAt).toBe(futureRevision + 1);
  });

  it("rejects a delay with no active shift", async () => {
    harness.liveNode = { status: "offline", sessionId: "session_live" };
    const response = await setDelay(15);
    expect(response.status).toBe(409);
  });

  it("rejects a delay after the shift has reached its terminal state", async () => {
    harness.liveNode.tripState = "completed";
    const response = await setDelay(15);
    expect(response.status).toBe(409);
    expect(harness.eventLog).toEqual([]);
    expect(harness.liveNode.delayMinutes).toBe(5);
  });

  it("rejects fractional delay values before touching either store", async () => {
    const response = await setDelay(1.5);
    expect(response.status).toBe(400);
    expect(harness.eventLog).toEqual([]);
    expect(harness.liveNode.delayMinutes).toBe(5);
  });
});

describe("shift start after automatic completion", () => {
  it("resumes an intentionally paused receiver without claiming an unobserved origin arrival", async () => {
    harness.liveNode={busId:"bus_1",lat:23,lng:72.5,timestamp:Date.now(),motionState:"stopped",gpsHdop:2,automaticServicePaused:true};
    const response=await startShift();
    expect(response.status).toBe(201);
    expect(harness.liveNode.tripState).toBe("pre_departure");
    expect(Object.keys(harness.session?.stopsReached ?? {})).toEqual([]);
  });
  it("lets an administrator arm a ride for an assigned operator", async () => {
    harness.user = { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" };
    harness.liveNode = {
      busId: "bus_1",
      lat: 23.0,
      lng: 72.5,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };

    const response = await startShift("driver_1");
    expect(response.status).toBe(201);
    expect(harness.liveNode.driverId).toBe("driver_1");
  });

  it.each([
    ["a revoked admin authorization", { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" }, false],
    ["a legacy admin token without an authorization version", { uid: "admin_uid", role: "admin", admin: true }, true],
    ["a role-only admin token", { uid: "admin_uid", role: "admin", authorizationVersion: "v1" }, true],
  ])("refuses to arm a ride for %s even when the operator assignment matches", async (_name, user, current) => {
    harness.user = user;
    harness.authorizationCurrent = current as boolean;
    harness.liveNode = { busId: "bus_1", lat: 23.0, lng: 72.5, timestamp: Date.now(), motionState: "stopped", gpsHdop: 2 };
    const response = await startShift("driver_1");
    expect(response.status).toBe(403);
    expect(harness.liveNode.driverId).toBeUndefined();
  });

  it("starts a fresh session instead of resurrecting the completed ride", async () => {
    // Live node left by the engine right after completion: status is still
    // "active" with the old sessionId and terminal tripState "completed",
    // while the 30s cleanup has not run yet (lock already released).
    harness.liveNode = {
      busId: "bus_1",
      driverId: "driver_1",
      routeId: "route_1",
      status: "active",
      tripState: "completed",
      sessionId: "session_completed",
      currentStopIndex: 3,
      hasDepartedOrigin: true,
      delayMinutes: 12,
      delayUpdatedAt: 9_000,
      activeRouteId: "route_1:reroute:7",
      activeRoutePolyline: "old-polyline",
      routeVersion: 7,
      routeSource: "dynamic-reroute",
      routeDirection: "forward",
      routeSessionId: "session_completed",
      routeState: "ON_NEW_ROUTE",
      matchedLocation: { lat: 23.19, lng: 72.69 },
      rerouteRequestId: "old-request",
      lat: 23.2,
      lng: 72.7,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };
    harness.lock = null;

    const response = await startShift();
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.resumed).toBe(false);
    expect(body.sessionId).toBe("new_session_1");

    // Z is the inferred origin for the reverse return ride.
    expect(harness.liveNode.tripState).toBe("in_service");
    expect(harness.liveNode.sessionId).toBe("new_session_1");
    expect(harness.liveNode.currentStopIndex).toBe(0);
    expect(harness.liveNode.hasDepartedOrigin).toBe(false);
    expect(harness.liveNode.delayMinutes).toBe(0);
    expect(harness.liveNode.delayUpdatedAt).toBe(0);
    expect(harness.liveNode).not.toHaveProperty("activeRouteId");
    expect(harness.liveNode).not.toHaveProperty("activeRoutePolyline");
    expect(harness.liveNode).not.toHaveProperty("routeVersion");
    expect(harness.liveNode).not.toHaveProperty("routeSource");
    expect(harness.liveNode).not.toHaveProperty("routeDirection");
    expect(harness.liveNode).not.toHaveProperty("routeSessionId");
    expect(harness.liveNode).not.toHaveProperty("routeState");
    expect(harness.liveNode).not.toHaveProperty("matchedLocation");
    expect(harness.liveNode).not.toHaveProperty("rerouteRequestId");
    expect(harness.liveNode.lat).toBe(23.2);
    expect(harness.liveNode.lng).toBe(72.7);

    // The new ride session is armed; the completed session was NOT revived.
    const sessionSet = harness.batchSets.find((entry) => entry.id === "new_session_1");
    expect(sessionSet?.data.status).toBe("active");
    expect(sessionSet?.data.direction).toBe("reverse");
    const activeRideSet = harness.batchSets.find((entry) => entry.id === "bus_1_route_1");
    expect(activeRideSet?.data.delayMinutes).toBe(0);
    expect(activeRideSet?.data.delayUpdatedAt).toBe(0);
    expect(harness.docSets.map((entry) => entry.id)).not.toContain("session_completed");
    expect(harness.batchSets.map((entry) => entry.id)).not.toContain("session_completed");
  });

  it("infers a reverse ride from the route terminus with immutable direction metadata", async () => {
    harness.liveNode = {
      busId: "bus_1",
      lat: 23.2,
      lng: 72.7,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };

    const response = await startShift();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ direction: "reverse", resumed: false });
    expect(harness.liveNode).toMatchObject({
      direction: "reverse",
      originStopId: "stop_2",
      destinationStopId: "stop_1",
      tripState: "in_service",
      currentStopIndex: 0,
    });
    const sessionSet = harness.batchSets.find((entry) => entry.id === "new_session_1");
    expect(sessionSet?.data).toMatchObject({
      direction: "reverse",
      originStopId: "stop_2",
      destinationStopId: "stop_1",
    });
  });

  it("infers a forward ride from the first endpoint", async () => {
    harness.liveNode = {
      busId: "bus_1",
      lat: 23.0,
      lng: 72.5,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };

    const response = await startShift(undefined, { direction: "reverse" });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ direction: "forward" });
    expect(harness.liveNode).toMatchObject({
      direction: "forward",
      originStopId: "stop_1",
      destinationStopId: "stop_2",
    });
  });

  it("keeps an ambiguous start pending until later eligible telemetry resolves it", async () => {
    harness.liveNode = {
      busId: "bus_1",
      lat: 23.1,
      lng: 72.6,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };
    const response = await startShift();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ direction: null, pending: true });
    expect(harness.liveNode).toMatchObject({
      direction: null,
      directionState: "pending",
      tripState: "pre_departure",
    });
    expect(harness.batchSets.find((entry) => entry.id === "bus_1_route_1")).toBeUndefined();
  });

  it("keeps an unresolved resumed session pending in Firestore", async () => {
    harness.liveNode = {
      busId: "bus_1",
      driverId: "driver_1",
      routeId: "route_1",
      status: "active",
      tripState: "pre_departure",
      sessionId: "session_live",
      direction: null,
    };
    harness.lock = {
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
      sessionId: "session_live",
    };

    const response = await startShift();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resumed: true, pending: true });
    expect(harness.docSets.find((entry) => entry.id === "session_live")?.data)
      .toMatchObject({ status: "pending", directionState: "pending" });
  });

  it("rejects malformed endpoint snapshots before creating a session", async () => {
    harness.routeStops = [
      { id: "stop_1", name: "Stop 1", lat: 23.0, lng: 72.5 },
      { id: "stop_2", name: "Stop 2", lat: Number.NaN, lng: 72.7 },
    ];
    harness.liveNode = {
      busId: "bus_1",
      lat: 23.0,
      lng: 72.5,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };

    const response = await startShift();

    expect(response.status).toBe(422);
    expect(harness.docSets).toEqual([]);
    expect(harness.batchSets).toEqual([]);
  });

  it("clears an automatic pause when a manual start reuses the recovered lock", async () => {
    harness.liveNode = { busId: "bus_1", lat: 23.1, lng: 72.6, timestamp: Date.now(), motionState: "stopped", gpsHdop: 2, automaticServicePaused: true };
    harness.lock = { busId: "bus_1", routeId: "route_1", driverId: "driver_1", sessionId: "session_existing" };
    harness.session = { status: "pending", direction: "reverse", armedAt: 1234 };

    expect((await startShift()).status).toBe(200);
    expect(harness.docSets).toContainEqual({ id: "bus_1", data: expect.objectContaining({ automaticServicePaused: false }) });
  });

  it("derives endpoints from the direction already held by a recovered lock", async () => {
    harness.liveNode = {
      busId: "bus_1",
      lat: 23.1,
      lng: 72.6,
      timestamp: Date.now(),
      motionState: "stopped",
      gpsHdop: 2,
    };
    harness.lock = {
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
      sessionId: "session_existing",
    };
    harness.session = {
      status: "pending",
      direction: "reverse",
      armedAt: 1234,
    };

    const response = await startShift();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resumed: true,
      direction: "reverse",
      pending: false,
    });
    expect(harness.liveNode).toMatchObject({
      direction: "reverse",
      originStopId: "stop_2",
      destinationStopId: "stop_1",
    });
    expect(harness.batchSets.find((entry) => entry.id === "session_existing")?.data)
      .toMatchObject({
        direction: "reverse",
        originStopId: "stop_2",
        destinationStopId: "stop_1",
      });
  });

  it("still resumes an in-service shift (regression guard)", async () => {
    harness.liveNode = {
      busId: "bus_1",
      driverId: "driver_1",
      routeId: "route_1",
      status: "active",
      tripState: "in_service",
      sessionId: "session_live",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
      delayMinutes: 0,
      lat: 23.0,
      lng: 72.5,
      timestamp: Date.now(),
      motionState: "moving",
    };
    harness.lock = {
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_1",
      sessionId: "session_live",
    };

    const response = await startShift();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.resumed).toBe(true);
    expect(body.sessionId).toBe("session_live");
  });

  it("refuses to touch an active shift owned by another driver", async () => {
    // An in-service node owned by a different driver must not be resumed or
    // claimed: the resume branch requires the same driver, and the claim
    // refuses to replace an active, non-completed session.
    harness.liveNode = {
      busId: "bus_1",
      driverId: "driver_other",
      routeId: "route_1",
      status: "active",
      tripState: "in_service",
      sessionId: "session_live",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
      delayMinutes: 0,
      lat: 23.0,
      lng: 72.5,
      timestamp: Date.now(),
      motionState: "moving",
    };
    harness.lock = {
      busId: "bus_1",
      routeId: "route_1",
      driverId: "driver_other",
      sessionId: "session_live",
    };

    const response = await startShift();
    expect(response.status).toBe(409);
    expect(harness.liveNode.sessionId).toBe("session_live");
    expect(harness.liveNode.tripState).toBe("in_service");
  });
});

describe("new shifts resolve their own direction", () => {
  it.each([
    ["completed forward at B", "completed", "forward", 23.2, 72.7, "reverse", "pipe"],
    ["completed reverse at A", "completed", "reverse", 23.0, 72.5, "forward", "pipe"],
    ["device-only forward at B", "device", "forward", 23.2, 72.7, "reverse", "hash"],
    ["device-only with unified endpoint version", "device", "forward", 23.2, 72.7, "reverse", "pipe"],
  ])("%s", async (_label, state, oldDirection, lat, lng, expected, versionKind) => {
    const { routeGeometrySignature } = await import("../lib/routeGeometrySignature");
    const version = versionKind === "pipe"
      ? harness.routeStops.map(s => `${s.id}:${Number(s.lat).toFixed(6)}:${Number(s.lng).toFixed(6)}`).join("|")
      : `0:${routeGeometrySignature(harness.routeStops as never)}`;
    harness.liveNode = {
      busId: "bus_1", routeId: "route_1", lat, lng,
      timestamp: Date.now(), motionState: "stopped", gpsHdop: 2,
      direction: oldDirection, directionState: "resolved", directionEndpointVersion: version,
      ...(state === "completed" ? {
        driverId: "driver_1", sessionId: "session_completed", status: "active",
        tripState: "completed", hasDepartedOrigin: true, currentStopIndex: 1,
      } : {}),
    };
    harness.session = { status: "completed" };
    const response = await startShift();
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.direction).toBe(expected);
  });
});


describe("R20 request-local assignment reuse", () => {
  const session = () => { harness.session = { status: "active", busId: "bus_1", routeId: "route_1", driverId: "driver_1", passengers: {} }; };
  it("keeps both driver assignment reads fresh on every GET and denies immediate reassignment", async () => {
    session();
    expect((await contractFetch(`${baseUrl}/api/v2/ride-sessions/session_live`)).status).toBe(200);
    expect(harness.assignmentReads).toBe(2);
    harness.driverBus = "bus_2";
    expect((await contractFetch(`${baseUrl}/api/v2/ride-sessions/session_live`)).status).toBe(403);
    expect(harness.assignmentReads).toBe(4);
  });
  it.each(["admin", "member"])("avoids irrelevant driver authorization for an already allowed %s", async mode => {
    session();
    if (mode === "admin") harness.user = { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" };
    else harness.session!.passengers = { driver_uid: { userId: "driver_uid" } };
    expect((await contractFetch(`${baseUrl}/api/v2/ride-sessions/session_live`)).status).toBe(200);
    expect(harness.assignmentReads).toBe(0);
  });
  it("denies the ride read to an administrator whose authority is no longer current", async () => {
    session();
    harness.user = { uid: "admin_uid", role: "admin", admin: true, authorizationVersion: "v1" };
    harness.authorizationCurrent = false;
    expect((await contractFetch(`${baseUrl}/api/v2/ride-sessions/session_live`)).status).toBe(403);
  });
  it("shares assignment checks only between the v2 PATCH stages of one request", async () => {
    session(); harness.liveNode = { busId: "bus_1", routeId: "route_1", driverId: "driver_1", sessionId: "session_live", status: "active", tripState: "in_service" };
    harness.activeRide = { sessionId: "session_live", status: "active" };
    const patch = () => contractFetch(`${baseUrl}/api/v2/ride-sessions/session_live`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ delayMinutes: 2 }) });
    expect((await patch()).status).toBe(200); expect(harness.assignmentReads).toBe(2);
    harness.driverBus = "bus_2";
    expect((await patch()).status).toBe(403); expect(harness.assignmentReads).toBe(4);
  });
});
