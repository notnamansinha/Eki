import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../lib/firebaseAdmin", () => ({ db: {}, rtdb: {} }));
vi.mock("../lib/backgroundFailureTracker", () => ({ recordBackgroundFailure: vi.fn() }));
import { FieldValue } from "firebase-admin/firestore";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { switchToScheduledRoute, type ScheduledSwitchRequest } from "./scheduledRouteSwitch";
beforeEach(() => { vi.mocked(recordBackgroundFailure).mockClear(); });

/** 2026-12-15 at HH:mm India time, as epoch ms. */
const ist = (hhmm: string) => Date.UTC(2026, 11, 15, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3))) - 330 * 60_000;
const schedule = [{ routeId: "route_01", start: "06:00", end: "12:00" }, { routeId: "route_02", start: "17:00", end: "21:00" }];

/** In-memory Firestore and RTDB: merges, deletes and FieldValue.delete() like the SDKs; other sentinels are stored as written. */
function store(docs: Record<string, Record<string, any>>, live: Record<string, any>, opts: { failLive?: boolean } = {}) {
  const snap = (collection: string, id: string) => {
    const value = docs[collection]?.[id];
    return { id, exists: value !== undefined, data: () => (value === undefined ? undefined : structuredClone(value)) };
  };
  const query = (collection: string, filters: [string, unknown][]): any => ({
    where: (field: string, _op: string, value: unknown) => query(collection, [...filters, [field, value]]),
    get: async () => {
      const list = Object.entries(docs[collection] ?? {}).filter(([, value]) => filters.every(([field, wanted]) => value[field] === wanted))
        .map(([id]) => snap(collection, id));
      return { docs: list, size: list.length, empty: list.length === 0 };
    },
  });
  const apply = (target: Record<string, any>, data: Record<string, any>) => {
    for (const [field, value] of Object.entries(data)) {
      if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete target[field];
      else target[field] = value;
    }
  };
  const firestore: any = {
    collection: (name: string) => ({ ...query(name, []), doc: (id: string) => ({ collection: name, id, get: async () => snap(name, id) }) }),
    runTransaction: async (callback: any) => {
      const writes: Array<() => void> = [];
      const result = await callback({
        get: async (ref: any) => ref.collection ? snap(ref.collection, ref.id) : ref.get(),
        set: (ref: any, data: any, options?: { merge?: boolean }) => writes.push(() => {
          docs[ref.collection] ??= {};
          const next = options?.merge ? { ...(docs[ref.collection][ref.id] ?? {}) } : {};
          apply(next, data); docs[ref.collection][ref.id] = next;
        }),
        update: (ref: any, data: any) => writes.push(() => apply(docs[ref.collection][ref.id], data)),
        delete: (ref: any) => writes.push(() => { delete docs[ref.collection]?.[ref.id]; }),
      });
      writes.forEach(write => write());
      return result;
    },
  };
  const realtimeDatabase: any = {
    ref: (path: string) => {
      const key = path.replace("activeBuses/", "");
      return {
        once: async () => ({ val: () => structuredClone(live[key] ?? null) }),
        transaction: async (update: any) => {
          if (opts.failLive) throw new Error("transient rtdb");
          // The first call sees a cold cache, as the SDK does; a null answer is followed by the real value.
          let next = update(null);
          if (next === null && live[key] !== undefined) next = update(structuredClone(live[key]));
          if (next === undefined) return { committed: false };
          if (next === null) delete live[key]; else live[key] = next;
          return { committed: true };
        },
      };
    },
  };
  return { firestore, realtimeDatabase };
}

/** Bus01 runs route_02 in the evening and route_01 in the morning; device_01 is still on route_02 at 06:05. */
function morning(extra: { docs?: Record<string, Record<string, any>>; live?: Record<string, any> } = {}) {
  const docs: Record<string, Record<string, any>> = {
    devices: { device_01: { deviceId: "device_01", busId: "Bus01", routeId: "route_02", enabled: true, assignmentRevision: 3 } },
    buses: { Bus01: { name: "AU", assignedRoutes: ["route_01", "route_02"], routeSchedule: schedule } },
    routes: { route_01: { name: "Vaishnodevi Circle" }, route_02: { name: "Campus to Vaishnodevi" } },
    ...extra.docs,
  };
  const live: Record<string, any> = { Bus01_route_02: { busId: "Bus01", routeId: "route_02", deviceId: "device_01",
    assignmentRevision: 3, status: "offline", deviceState: "online", timestamp: ist("06:04") }, ...extra.live };
  return { docs, live };
}
const request = (overrides: Partial<ScheduledSwitchRequest> = {}): ScheduledSwitchRequest => ({
  deviceId: "device_01", busId: "Bus01", routeId: "route_02", assignmentRevision: 3, targetRouteId: "route_01", now: ist("06:05"), ...overrides,
});
const dependencies = (s: ReturnType<typeof store>) => ({ ...s, timeZone: "Asia/Kolkata", publishInvalidation: vi.fn(async () => {}) });

describe("scheduled route switch", () => {
  it("moves an idle tracker to its scheduled route and tombstones its old node", async () => {
    const { docs, live } = morning();
    const deps = dependencies(store(docs, live));
    expect(await switchToScheduledRoute(request(), deps)).toEqual({ result: "switched", revision: 4, endedSessionId: null });
    expect(docs.devices.device_01).toMatchObject({ busId: "Bus01", routeId: "route_01", assignmentRevision: 4, scheduledRouteSwitchAt: ist("06:05") });
    expect(docs.devices.device_01).not.toHaveProperty("pendingAssignmentRetirement");
    expect(deps.publishInvalidation).toHaveBeenCalledWith("device_01");
    expect(live.Bus01_route_02).toMatchObject({ deviceId: "device_01", retiredAssignmentRevision: 4, deviceState: "offline" });
  });

  it("ends an armed ride on the old route that has not left its first stop, then switches", async () => {
    const { docs, live } = morning({
      docs: {
        ride_sessions: { s_idle: { busId: "Bus01", routeId: "route_02", driverId: "d1", status: "armed", startTime: null } },
        active_rides: { Bus01_route_02: { sessionId: "s_idle", tripState: "pre_departure", hasDepartedOrigin: false } },
        _active_bus_locks: { Bus01: { sessionId: "s_idle" } },
      },
      live: { Bus01_route_02: { busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3, status: "active",
        sessionId: "s_idle", tripState: "pre_departure", hasDepartedOrigin: false, timestamp: ist("06:04") } },
    });
    const outcome = await switchToScheduledRoute(request(), dependencies(store(docs, live)));
    expect(outcome).toEqual({ result: "switched", revision: 4, endedSessionId: "s_idle" });
    expect(docs.ride_sessions.s_idle).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", endTime: ist("06:05") });
    expect(docs._active_bus_locks.Bus01).toBeUndefined();
    expect(docs.active_rides.Bus01_route_02).toBeUndefined();
    expect(docs.devices.device_01.routeId).toBe("route_01");
    // Retired without a pause, then tombstoned for the old revision.
    expect(live.Bus01_route_02).not.toHaveProperty("sessionId");
    expect(live.Bus01_route_02).not.toHaveProperty("automaticServicePaused");
    expect(live.Bus01_route_02).toMatchObject({ status: "offline", retiredAssignmentRevision: 4 });
  });

  /** An armed return on the old route, with whatever return intent the bus holds. */
  const armedReturn = (location?: Record<string, any>) => morning({ docs: {
    ride_sessions: { s_idle: { busId: "Bus01", routeId: "route_02", status: "armed", startTime: null } },
    _active_bus_locks: { Bus01: { sessionId: "s_idle" } },
    ...(location ? { bus_locations: { Bus01: location } } : {}),
  } });

  it("releases the return intent the ended ride consumed, and only that field", async () => {
    const { docs, live } = armedReturn({ automaticServiceEpoch: 4, busId: "Bus01", terminalJourney: { sessionId: "s_done", consumedBy: "s_idle" } });
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toMatchObject({ result: "switched", endedSessionId: "s_idle" });
    expect(docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4, busId: "Bus01" });
  });

  it("leaves any other return intent as it found it", async () => {
    for (const terminalJourney of [
      { sessionId: "s_done", consumedBy: "s_other" }, { sessionId: "s_done", consumedBy: null }, { sessionId: "s_done" },
      { sessionId: "s_idle", consumedBy: null }, { consumedBy: "" }, { consumedBy: 7 }, { consumedBy: ["s_idle"] }, { consumedBy: { id: "s_idle" } },
      null, "s_idle", 0, [], ["s_idle"],
    ]) {
      const { docs, live } = armedReturn({ automaticServiceEpoch: 4, terminalJourney });
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toMatchObject({ result: "switched", endedSessionId: "s_idle" });
      expect(docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4, terminalJourney });
    }
  });

  it("writes no bus location when the bus has none, or when no ride was ended", async () => {
    const without = armedReturn();
    expect(await switchToScheduledRoute(request(), dependencies(store(without.docs, without.live)))).toMatchObject({ endedSessionId: "s_idle" });
    expect(without.docs.bus_locations).toBeUndefined();
    const location = { terminalJourney: { sessionId: "s_done", consumedBy: "s_idle" } };
    const idle = morning({ docs: { bus_locations: { Bus01: structuredClone(location) } } });
    expect(await switchToScheduledRoute(request(), dependencies(store(idle.docs, idle.live)))).toMatchObject({ endedSessionId: null });
    expect(idle.docs.bus_locations.Bus01).toEqual(location);
  });

  it("does not touch a later return intent when the same switch is retried", async () => {
    const { docs, live } = armedReturn({ terminalJourney: { sessionId: "s_done", consumedBy: "s_idle" } });
    const deps = dependencies(store(docs, live));
    expect(await switchToScheduledRoute(request(), deps)).toMatchObject({ result: "switched" });
    const later = { sessionId: "s_next", consumedBy: "s_idle" };
    docs.bus_locations.Bus01.terminalJourney = later;
    const before = structuredClone(docs);
    expect(await switchToScheduledRoute(request(), deps)).toEqual({ result: "stale" });
    expect(await switchToScheduledRoute(request(), deps)).toEqual({ result: "stale" });
    expect(docs).toEqual(before);
  });

  it("keeps a departed ride's return intent, because the ride keeps the bus", async () => {
    const { docs, live } = armedReturn({ terminalJourney: { sessionId: "s_done", consumedBy: "s_idle" } });
    docs.ride_sessions.s_idle = { ...docs.ride_sessions.s_idle, status: "active", startTime: ist("05:40") };
    const before = structuredClone(docs);
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "ride_in_progress" });
    expect(docs).toEqual(before);
  });

  it("waits for a ride that has left its first stop, and writes nothing", async () => {
    for (const [ride, durable, node] of [
      [{ status: "active", startTime: ist("05:40") }, { tripState: "in_service", hasDepartedOrigin: true }, { tripState: "in_service" }],
      [{ status: "armed", startTime: null }, { tripState: "pre_departure", hasDepartedOrigin: true }, { tripState: "pre_departure" }],
      [{ status: "armed", startTime: null }, { tripState: "pre_departure", hasDepartedOrigin: false }, { tripState: "in_service" }],
    ] as const) {
      const { docs, live } = morning({
        docs: {
          ride_sessions: { s_ride: { busId: "Bus01", routeId: "route_02", ...ride } },
          active_rides: { Bus01_route_02: { sessionId: "s_ride", ...durable } },
          _active_bus_locks: { Bus01: { sessionId: "s_ride" } },
        },
        live: { Bus01_route_02: { busId: "Bus01", routeId: "route_02", status: "active", sessionId: "s_ride", ...node } },
      });
      const before = structuredClone({ docs, live });
      const deps = dependencies(store(docs, live));
      expect(await switchToScheduledRoute(request(), deps)).toEqual({ result: "ride_in_progress" });
      expect({ docs, live }).toEqual(before);
      expect(deps.publishInvalidation).not.toHaveBeenCalled();
    }
  });

  /** Last evening's admin-only return left the last stop, and its bus was parked with the ride still open. */
  const departedReturn = (ride: Record<string, any> = {}, node: Record<string, any> = {}) => morning({
    docs: {
      ride_sessions: { s_back: { busId: "Bus01", routeId: "route_02", status: "active", startTime: ist("00:10"), adminOnlyReturn: true, ...ride } },
      active_rides: { Bus01_route_02: { sessionId: "s_back", tripState: "in_service", hasDepartedOrigin: true } },
      _active_bus_locks: { Bus01: { sessionId: "s_back" } },
      bus_locations: { Bus01: { automaticServiceEpoch: 4, terminalJourney: { sessionId: "s_done", consumedBy: "s_back" } } },
    },
    live: { Bus01_route_02: { busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3, status: "active", sessionId: "s_back",
      tripState: "in_service", hasDepartedOrigin: true, adminOnlyReturn: true, timestamp: ist("00:25"), ...node } },
  });

  it("ends an admin-only return that has departed, because no passenger is on it, then switches", async () => {
    const { docs, live } = departedReturn();
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "switched", revision: 4, endedSessionId: "s_back" });
    // It ended when its bus was last heard, not when the next window began.
    expect(docs.ride_sessions.s_back).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", endTime: ist("00:25") });
    expect(docs._active_bus_locks.Bus01).toBeUndefined();
    expect(docs.active_rides.Bus01_route_02).toBeUndefined();
    expect(docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4 });
    expect(docs.devices.device_01).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
    expect(live.Bus01_route_02).not.toHaveProperty("sessionId");
    expect(live.Bus01_route_02).not.toHaveProperty("automaticServicePaused");
  });

  it("ends a departed admin-only return at the switch when its last fix time is unusable", async () => {
    for (const timestamp of [undefined, null, "00:25", Number.NaN, ist("00:05"), ist("06:30")]) {
      const { docs, live } = departedReturn({}, { timestamp });
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toMatchObject({ result: "switched" });
      expect(docs.ride_sessions.s_back.endTime).toBe(ist("06:05"));
    }
    const other = departedReturn({}, { sessionId: "s_other" });
    expect(await switchToScheduledRoute(request(), dependencies(store(other.docs, other.live)))).toMatchObject({ result: "switched" });
    expect(other.docs.ride_sessions.s_back.endTime).toBe(ist("06:05"));
    expect(other.live.Bus01_route_02.sessionId).toBe("s_other");
  });

  it("still waits for a departed ride unless its own session says it is an open admin-only return", async () => {
    for (const ride of [
      { adminOnlyReturn: false }, { adminOnlyReturn: undefined }, { adminOnlyReturn: "true" }, { adminOnlyReturn: 1 },
      { busId: "Bus02" }, { routeId: "route_09" }, { status: "completed" }, { status: "interrupted" }, { status: undefined },
    ]) {
      // The live node claims an admin-only return each time; only the durable session counts.
      const { docs, live } = departedReturn(ride);
      const before = structuredClone({ docs, live });
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "ride_in_progress" });
      expect({ docs, live }).toEqual(before);
    }
  });

  it("does nothing when the registry, schedule or target changed since the credential was read", async () => {
    const changes: Array<(docs: Record<string, Record<string, any>>) => void> = [
      docs => { docs.devices.device_01.assignmentRevision = 4; },
      docs => { docs.devices.device_01.routeId = "route_01"; },
      docs => { docs.devices.device_01.enabled = false; },
      docs => { docs.buses.Bus01.routeSchedule = [{ routeId: "route_02", start: "05:00", end: "21:00" }]; },
      docs => { docs.buses.Bus01.assignedRoutes = ["route_02"]; },
      docs => { delete docs.routes.route_01; },
      docs => { docs.devices.device_02 = { busId: "Bus01", routeId: "route_01" }; },
    ];
    for (const change of changes) {
      const { docs, live } = morning(); change(docs);
      const before = structuredClone(docs);
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "stale" });
      expect(docs).toEqual(before);
    }
  });

  it("waits while the target route already has a ride on this bus", async () => {
    const { docs, live } = morning({ docs: { active_rides: { Bus01_route_01: { sessionId: "s_other" } } } });
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "ride_in_progress" });
    expect(docs.devices.device_01.routeId).toBe("route_02");
  });

  it("finishes an earlier reassignment's unfinished live retirement before switching", async () => {
    const { docs, live } = morning();
    docs.devices.device_01.pendingAssignmentRetirement = { busId: "Bus01", routeId: "route_01", revision: 3 };
    live.Bus01_route_01 = { busId: "Bus01", routeId: "route_01", deviceId: "device_01", assignmentRevision: 2, status: "offline", deviceState: "online" };
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "retirement_completed" });
    expect(docs.devices.device_01).not.toHaveProperty("pendingAssignmentRetirement");
    expect(docs.devices.device_01.routeId).toBe("route_02");
    expect(live.Bus01_route_01).toMatchObject({ retiredAssignmentRevision: 3, deviceState: "offline" });
  });

  it("reports the move once Firestore committed it, even when the old live node cannot be retired", async () => {
    const { docs, live } = morning({
      docs: {
        ride_sessions: { s_idle: { busId: "Bus01", routeId: "route_02", status: "pending", startTime: null } },
        _active_bus_locks: { Bus01: { sessionId: "s_idle" } },
      },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The device is on route_01 now: an error here would store this fix on the retired route_02 assignment.
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live, { failLive: true }))))
        .toEqual({ result: "switched", revision: 4, endedSessionId: "s_idle" });
      expect(errors).toHaveBeenCalled();
    } finally { errors.mockRestore(); }
    expect(recordBackgroundFailure).toHaveBeenCalledWith("devices.routeSchedule", "Scheduled route switch", expect.any(String), expect.any(Error));
    // The ride is ended and the device moved; the retirement stays pending for the next switch or device save.
    expect(docs.ride_sessions.s_idle.status).toBe("interrupted");
    expect(docs.devices.device_01).toMatchObject({ routeId: "route_01", pendingAssignmentRetirement: { busId: "Bus01", routeId: "route_02", revision: 4 } });
  });

  it("still tombstones the old node when the credential invalidation cannot be published", async () => {
    const { docs, live } = morning();
    const deps = dependencies(store(docs, live));
    deps.publishInvalidation.mockRejectedValueOnce(new Error("rtdb set failed"));
    expect(await switchToScheduledRoute(request(), deps)).toEqual({ result: "switched", revision: 4, endedSessionId: null });
    // Another instance that missed the invalidation keeps revision 3 for a while; the tombstone refuses its fixes on route_02.
    expect(live.Bus01_route_02).toMatchObject({ retiredAssignmentRevision: 4, deviceState: "offline" });
    expect(docs.devices.device_01).not.toHaveProperty("pendingAssignmentRetirement");
    expect(recordBackgroundFailure).toHaveBeenCalledWith("devices.routeSchedule", "Scheduled route switch", expect.any(String), expect.any(Error));
  });
});
