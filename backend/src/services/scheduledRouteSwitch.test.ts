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
      { sessionId: "s_done", consumedBy: "s_other" }, { consumedBy: "" }, { consumedBy: 7 }, { consumedBy: ["s_idle"] }, { consumedBy: { id: "s_idle" } },
      null, "s_idle", 0, [], ["s_idle"],
    ]) {
      const { docs, live } = armedReturn({ automaticServiceEpoch: 4, terminalJourney });
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toMatchObject({ result: "switched", endedSessionId: "s_idle" });
      expect(docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4, terminalJourney });
    }
  });

  // The turnaround arms a return only from this field, so removing it here means that a return being
  // armed at the changeover is either ended by the switch or never created on the old route.
  it("releases a return intent nothing consumed yet, also when no ride was open", async () => {
    for (const terminalJourney of [{ sessionId: "s_done", consumedBy: null }, { sessionId: "s_done" }]) {
      const ended = armedReturn({ automaticServiceEpoch: 4, terminalJourney });
      expect(await switchToScheduledRoute(request(), dependencies(store(ended.docs, ended.live)))).toMatchObject({ result: "switched", endedSessionId: "s_idle" });
      expect(ended.docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4 });
      const idle = morning({ docs: { bus_locations: { Bus01: { automaticServiceEpoch: 4, terminalJourney } } } });
      expect(await switchToScheduledRoute(request(), dependencies(store(idle.docs, idle.live)))).toMatchObject({ result: "switched", endedSessionId: null });
      expect(idle.docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4 });
    }
  });

  it("writes no bus location when the bus has none, or when an earlier ride consumed the return intent", async () => {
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

  it("releases the return intent a departed ride consumed, so the new route is not held at awaiting return", async () => {
    const { docs, live } = armedReturn({ automaticServiceEpoch: 4, terminalJourney: { sessionId: "s_done", consumedBy: "s_idle" } });
    docs.ride_sessions.s_idle = { ...docs.ride_sessions.s_idle, status: "active", startTime: ist("05:40") };
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "switched", revision: 4, endedSessionId: "s_idle" });
    expect(docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4 });
  });

  /** A passenger ride on the old route, open when the next window begins. */
  const openRide = (ride: Record<string, any> = {}, durable: Record<string, any> = {}, node: Record<string, any> | null = {}) => morning({
    docs: {
      ride_sessions: { s_ride: { busId: "Bus01", routeId: "route_02", driverId: "d1", status: "active", startTime: ist("05:40"), ...ride } },
      active_rides: { Bus01_route_02: { sessionId: "s_ride", tripState: "in_service", hasDepartedOrigin: true, ...durable } },
      _active_bus_locks: { Bus01: { sessionId: "s_ride" } },
      bus_locations: { Bus01: { automaticServiceEpoch: 4 } },
    },
    live: { Bus01_route_02: node === null ? undefined : { busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3, status: "active",
      sessionId: "s_ride", tripState: "in_service", hasDepartedOrigin: true, timestamp: ist("06:04"), ...node } },
  });

  it("ends last evening's ride when the driver turned back before the last stop, and runs the morning route on time", async () => {
    // 24 Dec 2026: 8 of 11 stops reached, tracker off at 19:11, the ride still open the next morning.
    const DAY = 24 * 3_600_000;
    const { docs, live } = openRide({ startTime: ist("18:02") - DAY }, { currentStopIndex: 8 }, { currentStopIndex: 8, timestamp: ist("19:11") - DAY });
    const deps = dependencies(store(docs, live));
    expect(await switchToScheduledRoute(request(), deps)).toEqual({ result: "switched", revision: 4, endedSessionId: "s_ride" });
    expect(docs.ride_sessions.s_ride).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch",
      startTime: ist("18:02") - DAY, endTime: ist("19:11") - DAY });
    expect(docs._active_bus_locks.Bus01).toBeUndefined();
    expect(docs.active_rides.Bus01_route_02).toBeUndefined();
    expect(docs.devices.device_01).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
    expect(deps.publishInvalidation).toHaveBeenCalledWith("device_01");
    // Passengers no longer see it, and the bus is not left paused.
    expect(live.Bus01_route_02).not.toHaveProperty("sessionId");
    expect(live.Bus01_route_02).not.toHaveProperty("tripState");
    expect(live.Bus01_route_02).not.toHaveProperty("automaticServicePaused");
    expect(live.Bus01_route_02).toMatchObject({ status: "offline", retiredAssignmentRevision: 4 });
    expect(docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4 });
  });

  it("goes by the clock whether or not the ride has left its first stop", async () => {
    for (const [ride, durable, node, endTime] of [
      [{ status: "pending", startTime: null }, { tripState: "pre_departure", hasDepartedOrigin: false }, { tripState: "pre_departure", hasDepartedOrigin: false }, ist("06:05")],
      [{ status: "armed", startTime: null }, { tripState: "pre_departure", hasDepartedOrigin: false }, { tripState: "pre_departure", hasDepartedOrigin: false }, ist("06:05")],
      // Departed by any one record: it ended when the bus was last heard.
      [{ status: "active" }, {}, {}, ist("06:04")],
      [{ status: "armed", startTime: null }, { tripState: "pre_departure", hasDepartedOrigin: true }, { tripState: "pre_departure", hasDepartedOrigin: false }, ist("06:04")],
      [{ status: "armed", startTime: null }, { tripState: "pre_departure", hasDepartedOrigin: false }, { tripState: "in_service", hasDepartedOrigin: false }, ist("06:04")],
      [{ status: "armed", startTime: ist("06:03") }, { tripState: "pre_departure", hasDepartedOrigin: false }, { tripState: "pre_departure", hasDepartedOrigin: false }, ist("06:04")],
    ] as const) {
      const { docs, live } = openRide(ride, durable, node);
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "switched", revision: 4, endedSessionId: "s_ride" });
      expect(docs.ride_sessions.s_ride).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", endTime });
      expect(docs.devices.device_01.routeId).toBe("route_01");
    }
  });

  it("ends a departed ride at the switch when its live record is gone or belongs to another ride", async () => {
    for (const node of [null, { sessionId: "s_other" }]) {
      const { docs, live } = openRide({}, {}, node);
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toMatchObject({ result: "switched", endedSessionId: "s_ride" });
      expect(docs.ride_sessions.s_ride.endTime).toBe(ist("06:05"));
      if (node) expect(live.Bus01_route_02.sessionId).toBe("s_other");
    }
  });

  it("leaves a running ride alone while the schedule still names its route, or names none", async () => {
    // The caller's view of the schedule is never trusted: the stored one is read again at the switch.
    for (const now of [ist("18:30"), ist("14:00"), ist("23:30"), ist("05:59")]) {
      const { docs, live } = openRide();
      const before = structuredClone({ docs, live });
      expect(await switchToScheduledRoute(request({ now }), dependencies(store(docs, live)))).toEqual({ result: "stale" });
      expect({ docs, live }).toEqual(before);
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

  it("ends only an open ride of this bus on the old route, and otherwise writes nothing", async () => {
    for (const ride of [
      { busId: "Bus02" }, { routeId: "route_09" }, { status: undefined }, { status: "paused" },
    ]) {
      const { docs, live } = departedReturn(ride);
      const before = structuredClone({ docs, live });
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "ride_in_progress" });
      expect({ docs, live }).toEqual(before);
    }
    // The ride record names another session than the bus lock: neither can be proven to be this bus's ride.
    const split = openRide({}, { sessionId: "s_other" });
    split.docs.ride_sessions.s_other = { busId: "Bus01", routeId: "route_02", status: "active" };
    const before = structuredClone(split);
    expect(await switchToScheduledRoute(request(), dependencies(store(split.docs, split.live)))).toEqual({ result: "ride_in_progress" });
    expect(split).toEqual(before);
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
    const { docs, live } = morning({ docs: { active_rides: { Bus01_route_01: { sessionId: "s_other" } },
      ride_sessions: { s_other: { busId: "Bus01", routeId: "route_01", status: "active" } } } });
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "ride_in_progress" });
    expect(docs.devices.device_01.routeId).toBe("route_02");
  });

  // A record left behind by a ride that is over must not hold the bus on the wrong route for good.
  it.each([
    ["completed", { status: "completed", endTime: 7 }], ["interrupted", { status: "interrupted", endTime: 7 }],
    ["failed", { status: "failed" }], ["deleted from history", undefined],
  ])("clears the records of a ride that is already %s, and switches without touching that ride", async (_name, over) => {
    for (const records of [
      { _active_bus_locks: { Bus01: { sessionId: "s_over" } } },
      { active_rides: { Bus01_route_02: { sessionId: "s_over" } } },
      { active_rides: { Bus01_route_01: { sessionId: "s_over" } } },
      { _active_bus_locks: { Bus01: { sessionId: "s_over" } }, active_rides: { Bus01_route_02: { sessionId: "s_over" }, Bus01_route_01: { sessionId: "s_over" } } },
    ]) {
      const { docs, live } = morning({ docs: { ...structuredClone(records) as any, ...(over ? { ride_sessions: { s_over: { busId: "Bus01", routeId: "route_02", ...over } } } : {}) } });
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "switched", revision: 4, endedSessionId: null });
      expect(docs._active_bus_locks?.Bus01).toBeUndefined();
      expect(Object.keys(docs.active_rides ?? {})).toEqual([]);
      expect(docs.ride_sessions?.s_over).toEqual(over && { busId: "Bus01", routeId: "route_02", ...over });
    }
  });

  it("ends the open ride although the target route still holds an ended ride's record", async () => {
    const { docs, live } = openRide();
    docs.active_rides.Bus01_route_01 = { sessionId: "s_over" };
    docs.ride_sessions.s_over = { busId: "Bus01", routeId: "route_01", status: "completed" };
    expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "switched", revision: 4, endedSessionId: "s_ride" });
    expect(docs.active_rides).toEqual({});
    expect(docs.ride_sessions.s_over.status).toBe("completed");
  });

  it("never removes a lock that names no ride, such as a firmware update's reservation", async () => {
    for (const lock of [{ kind: "firmware", deviceId: "device_01" }, { kind: "firmware", sessionId: "s_over" }, {}, { sessionId: "" }, { sessionId: "a/b" }]) {
      const { docs, live } = morning({ docs: { _active_bus_locks: { Bus01: lock }, ride_sessions: { s_over: { busId: "Bus01", status: "completed" } } } });
      const before = structuredClone(docs);
      expect(await switchToScheduledRoute(request(), dependencies(store(docs, live)))).toEqual({ result: "ride_in_progress" });
      expect(docs).toEqual(before);
    }
  });

  // An admin ends a ride early; the pause belonged to that ride, not to the next service.
  it("lifts an End ride early pause when the bus moves to its next route, and no other pause", async () => {
    const paused = morning({ docs: { bus_locations: { Bus01: { automaticServiceEpoch: 4, automaticServicePaused: true,
      automaticPauseReason: "manual_end_early", automaticPausedAt: ist("05:50"), lastKnownLocation: { lat: 1, lng: 2 } } } } });
    expect(await switchToScheduledRoute(request(), dependencies(store(paused.docs, paused.live)))).toMatchObject({ result: "switched" });
    const { automaticServiceEpoch, ...rest } = paused.docs.bus_locations.Bus01;
    expect(rest).toEqual({ automaticServicePaused: false, lastKnownLocation: { lat: 1, lng: 2 } });
    // A new epoch, so the next admission is not pinned to the ended ride's start key.
    expect(automaticServiceEpoch.isEqual(FieldValue.increment(1))).toBe(true);
    const other = morning({ docs: { bus_locations: { Bus01: { automaticServiceEpoch: 4, automaticServicePaused: true } } } });
    expect(await switchToScheduledRoute(request(), dependencies(store(other.docs, other.live)))).toMatchObject({ result: "switched" });
    expect(other.docs.bus_locations.Bus01).toEqual({ automaticServiceEpoch: 4, automaticServicePaused: true });
  });

  it("is not blocked by a disabled spare tracker on the target route, and says why an enabled one blocks it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const spare = (enabled: boolean) => {
      const world = morning();
      world.docs.devices.device_02 = { busId: "Bus01", routeId: "route_01", enabled };
      return switchToScheduledRoute(request(), dependencies(store(world.docs, world.live)));
    };
    expect(await spare(false)).toMatchObject({ result: "switched" });
    expect(warn).not.toHaveBeenCalled();
    expect(await spare(true)).toEqual({ result: "stale" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("[RouteSchedule] Tracker stays on its route", {
      deviceId: "device_01", busId: "Bus01", from: "route_02", to: "route_01", reason: "another enabled tracker is on the scheduled route" });
    warn.mockRestore();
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
