import { describe, expect, it, vi } from "vitest";
vi.mock("../lib/firebaseAdmin", () => ({ db: {}, rtdb: {} }));
import { FieldValue } from "firebase-admin/firestore";
import { reconcileSilentRide, runAbandonedRideReconciliation, runStaleLiveNodeRetirement } from "./abandonedRideReconciler";

const HOUR = 60 * 60_000;
const now = 1_800_000_000_000;

/** Firestore and RTDB doubles: shallow merges, sentinels stored as written. */
function store(docs: Record<string, Record<string, any>>, live: Record<string, any>, opts: { failLiveWrites?: number } = {}) {
  let failLiveWrites = opts.failLiveWrites ?? 0;
  const snap = (collection: string, id: string) => {
    const value = docs[collection]?.[id];
    return { id, exists: value !== undefined, data: () => (value === undefined ? undefined : structuredClone(value)) };
  };
  const ref = (collection: string, id: string) => ({ collection, id, get: async () => snap(collection, id) });
  const sessionQuery: any = {
    where: () => sessionQuery, orderBy: () => sessionQuery, limit: () => sessionQuery, startAfter: () => sessionQuery,
    get: async () => {
      const list = Object.entries(docs.ride_sessions ?? {}).filter(([, v]) => ["pending", "armed", "active"].includes(v.status))
        .sort(([a], [b]) => a.localeCompare(b)).map(([id]) => snap("ride_sessions", id));
      return { docs: list, size: list.length };
    },
  };
  const firestore: any = {
    collection: (name: string) => ({ ...sessionQuery, doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: any) => {
      const writes: Array<() => void> = [];
      const result = await callback({
        get: async (r: any) => snap(r.collection, r.id),
        set: (r: any, data: any) => writes.push(() => { docs[r.collection] ??= {}; docs[r.collection][r.id] = { ...(docs[r.collection][r.id] ?? {}), ...data }; }),
        delete: (r: any) => writes.push(() => { delete docs[r.collection]?.[r.id]; }),
      });
      writes.forEach(write => write());
      return result;
    },
  };
  const realtimeDatabase: any = {
    ref: (path: string) => {
      if (path === "activeBuses") return { once: async () => ({ val: () => structuredClone(live) }) };
      const key = path.replace("activeBuses/", "");
      return {
        once: async () => ({ val: () => structuredClone(live[key] ?? null) }),
        transaction: async (update: any) => {
          if (failLiveWrites-- > 0) throw new Error("transient rtdb");
          const next = update(structuredClone(live[key] ?? null));
          if (next === undefined) return { committed: false, snapshot: { val: () => live[key] ?? null } };
          if (next === null) delete live[key]; else live[key] = next;
          return { committed: true, snapshot: { val: () => live[key] ?? null } };
        },
      };
    },
  };
  return { firestore, realtimeDatabase };
}

const stops = (...ages: number[]) => Object.fromEntries(ages.map((hours, index) =>
  [`stop_${index}`, { stopId: `stop_${index}`, stopName: `Stop ${index}`, timestamp: now - hours * HOUR }]));

/** Bus01 on route_02: ten stops credited, the last one 8.5 h ago, the tracker still reporting (14 Dec field ride). */
function stuckRide(extra: { session?: Record<string, any>; location?: Record<string, any> } = {}) {
  const docs: any = {
    ride_sessions: { s1: { status: "active", busId: "Bus01", routeId: "route_02", driverId: "d1", automatic: true,
      startTime: now - 20 * HOUR, activatedAt: now - 20 * HOUR, updatedAt: now - 8.5 * HOUR,
      stopsReached: stops(20, 19, 18, 17, 16, 15, 10, 9, 8.6, 8.5), ...extra.session } },
    active_rides: { Bus01_route_02: { sessionId: "s1", tripState: "in_service", currentStopIndex: 10, updatedAt: now - 60_000 } },
    _active_bus_locks: { Bus01: { sessionId: "s1" } },
    bus_locations: { Bus01: { automaticServiceEpoch: 4, ...extra.location } },
  };
  const live: any = { Bus01_route_02: { sessionId: "s1", busId: "Bus01", routeId: "route_02", status: "active",
    tripState: "in_service", currentStopIndex: 10, hasDepartedOrigin: true, lat: 23.03, lng: 72.5,
    timestamp: now - 2000, receivedAt: now - 1000, motionState: "stationary" } };
  return { docs, live };
}

describe("completing a ride that stopped reaching stops", () => {
  it("completes it after the threshold even while its tracker keeps reporting", async () => {
    const { docs, live } = stuckRide();
    const summary = await runAbandonedRideReconciliation({ ...store(docs, live), now });
    expect(summary).toMatchObject({ stalledIds: ["s1"], completedIds: ["s1"], interruptedIds: [], noProgressThresholdMs: 3 * HOUR,
      activeRideIdsDeleted: ["Bus01_route_02"], liveNodeKeysRetired: ["Bus01_route_02"] });
    expect(docs.ride_sessions.s1).toMatchObject({ status: "completed", completionReason: "no_progress_timeout",
      noProgressHours: 3, lastProgressAt: now - 8.5 * HOUR, endTime: now - 8.5 * HOUR,
      lastKnownLocation: { lat: 23.03, lng: 72.5, sampledAt: now - 2000 } });
    expect(docs.ride_sessions.s1).not.toHaveProperty("interruptionReason");
    expect(docs._active_bus_locks.Bus01).toBeUndefined();
    expect(docs.active_rides.Bus01_route_02).toBeUndefined();
  });

  it("frees the bus for a fresh automatic ride without arming a return", async () => {
    const { docs, live } = stuckRide();
    await runAbandonedRideReconciliation({ ...store(docs, live), now });
    // The completed ride stays pinned to the old start key; a new epoch gives the next fix a new one.
    expect(FieldValue.increment(1).isEqual(docs.bus_locations.Bus01.automaticServiceEpoch)).toBe(true);
    expect(docs.bus_locations.Bus01).not.toHaveProperty("terminalJourney");
    expect(docs.completed_trips).toBeUndefined();
    // Retired like any non-operator cleanup: no ride context and no pause.
    expect(live.Bus01_route_02).toMatchObject({ status: "offline", serviceSetupPending: false, lat: 23.03 });
    for (const field of ["sessionId", "tripState", "currentStopIndex", "automaticServicePaused"]) {
      expect(live.Bus01_route_02).not.toHaveProperty(field);
    }
  });

  it("releases a return intent this ride consumed, and keeps one it did not", async () => {
    const consumed = stuckRide({ location: { terminalJourney: { sessionId: "earlier", consumedBy: "s1" } } });
    await runAbandonedRideReconciliation({ ...store(consumed.docs, consumed.live), now });
    expect(FieldValue.delete().isEqual(consumed.docs.bus_locations.Bus01.terminalJourney)).toBe(true);

    const other = stuckRide({ location: { terminalJourney: { sessionId: "earlier", consumedBy: null } } });
    await runAbandonedRideReconciliation({ ...store(other.docs, other.live), now });
    expect(other.docs.bus_locations.Bus01.terminalJourney).toEqual({ sessionId: "earlier", consumedBy: null });
  });

  it("uses RIDE_NO_PROGRESS_HOURS: a longer threshold leaves the same ride running", async () => {
    const { docs, live } = stuckRide();
    const summary = await runAbandonedRideReconciliation({ ...store(docs, live), now, noProgressThresholdMs: 9 * HOUR });
    expect(summary.completedIds).toEqual([]);
    expect(summary.protectedIds).toEqual(["s1"]);
    expect(docs.ride_sessions.s1.status).toBe("active");
    expect(docs._active_bus_locks.Bus01).toEqual({ sessionId: "s1" });
  });

  it("refuses a threshold under one hour", async () => {
    const { docs, live } = stuckRide();
    await expect(runAbandonedRideReconciliation({ ...store(docs, live), now, noProgressThresholdMs: 30 * 60_000 }))
      .rejects.toThrow("at least one hour");
  });

  it("leaves a ride that reached a stop inside the threshold", async () => {
    const { docs, live } = stuckRide({ session: { stopsReached: stops(5, 2) } });
    const summary = await runAbandonedRideReconciliation({ ...store(docs, live), now });
    expect(summary.completedIds).toEqual([]);
    expect(docs.ride_sessions.s1.status).toBe("active");
    expect(live.Bus01_route_02.sessionId).toBe("s1");
  });

  it("reports stalled rides on a dry run without writing", async () => {
    const { docs, live } = stuckRide();
    const before = structuredClone({ docs, live });
    const summary = await runAbandonedRideReconciliation({ ...store(docs, live), now, dryRun: true });
    expect(summary.stalledIds).toEqual(["s1"]);
    expect(summary.completedIds).toEqual([]);
    expect({ docs, live }).toEqual(before);
  });

  it("keeps a newer session's lock, ride record and live node", async () => {
    const { docs, live } = stuckRide();
    docs._active_bus_locks.Bus01 = { sessionId: "s2" };
    docs.active_rides.Bus01_route_02 = { sessionId: "s2", updatedAt: now };
    live.Bus01_route_02.sessionId = "s2";
    const summary = await runAbandonedRideReconciliation({ ...store(docs, live), now });
    expect(summary.completedIds).toEqual(["s1"]);
    expect(docs._active_bus_locks.Bus01).toEqual({ sessionId: "s2" });
    expect(docs.active_rides.Bus01_route_02.sessionId).toBe("s2");
    expect(live.Bus01_route_02.sessionId).toBe("s2");
    expect(docs.bus_locations.Bus01.automaticServiceEpoch).toBe(4);
  });

  it("completes it in Firestore first; a failed live write is left to the stale-node pass", async () => {
    const { docs, live } = stuckRide();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const summary = await runAbandonedRideReconciliation({ ...store(docs, live, { failLiveWrites: 1 }), now });
      expect(summary.completedIds).toEqual(["s1"]);
      expect(summary.liveNodeKeysRetired).toEqual([]);
      expect(errors).toHaveBeenCalled();
    } finally { errors.mockRestore(); }
    expect(docs.ride_sessions.s1.status).toBe("completed");
    expect(live.Bus01_route_02.sessionId).toBe("s1");
    // The pass counts the grace from when the ride was closed (reconciledAt), not from its last stop.
    docs.ride_sessions.s1.reconciledAt = now;
    docs.ride_sessions.s1.updatedAt = now;
    const later = now + 11 * 60_000;
    const pass = await runStaleLiveNodeRetirement({ ...store(docs, live), now: later });
    expect(pass.liveNodeKeysRetired).toEqual(["Bus01_route_02"]);
    expect(live.Bus01_route_02).not.toHaveProperty("sessionId");
    expect(live.Bus01_route_02).not.toHaveProperty("automaticServicePaused");
  });

  it("completes a stalled ride whose tracker wakes after a silence, rather than interrupting it", async () => {
    const { docs, live } = stuckRide();
    live.Bus01_route_02.rideSilence = { sessionId: "s1", since: now - 13 * HOUR };
    await expect(reconcileSilentRide("s1", { ...store(docs, live), now })).resolves.toBe("completed");
    expect(docs.ride_sessions.s1.status).toBe("completed");
  });

  it("still interrupts an abandoned ride that never reached a stop", async () => {
    const { docs, live } = stuckRide({ session: { stopsReached: {}, updatedAt: now - 13 * HOUR } });
    docs.active_rides.Bus01_route_02.updatedAt = now - 13 * HOUR;
    live.Bus01_route_02.timestamp = now - 13 * HOUR; live.Bus01_route_02.receivedAt = now - 13 * HOUR;
    const summary = await runAbandonedRideReconciliation({ ...store(docs, live), now });
    expect(summary.interruptedIds).toEqual(["s1"]);
    expect(summary.completedIds).toEqual([]);
    expect(docs.ride_sessions.s1).toMatchObject({ status: "interrupted", interruptionReason: "abandoned_session_timeout" });
  });
});
