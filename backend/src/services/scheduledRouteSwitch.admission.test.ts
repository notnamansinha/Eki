import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldValue } from "firebase-admin/firestore";

/**
 * The scheduled switch, automatic admission and the ride start together, over
 * one in-memory Firestore and RTDB: a bus that has just been moved to its
 * scheduled route must be able to start its ride there.
 */
const h = vi.hoisted(() => ({ db: {} as any, rtdb: {} as any }));
vi.mock("../lib/firebaseAdmin", () => ({
  db: { collection: (name: string) => h.db.collection(name), runTransaction: (work: any) => h.db.runTransaction(work), batch: () => h.db.batch() },
  rtdb: { ref: (path: string) => h.rtdb.ref(path) },
}));
vi.mock("../lib/backgroundFailureTracker", () => ({ recordBackgroundFailure: vi.fn() }));
import { switchToScheduledRoute } from "./scheduledRouteSwitch";
import { drainAutomaticServiceAdmission, invalidateAutomaticServiceAdmission, scheduleAutomaticServiceAdmission } from "./automaticServiceAdmission";

type Doc = Record<string, any>;
const TZ = "Asia/Kolkata";
const MORNING = "route_01", EVENING = "route_02";
const schedule = [{ routeId: MORNING, start: "06:00", end: "12:00" }, { routeId: EVENING, start: "17:00", end: "21:00" }];
/** 2026-12-22 at HH:mm India time, as epoch ms. */
const ist = (hhmm: string) => Date.UTC(2026, 11, 22, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3))) - 330 * 60_000;
const CIRCLE = { lat: 23.14, lng: 72.54 }, CAMPUS = { lat: 23.05, lng: 72.6 };
const STOPS: Record<string, Doc[]> = {
  [MORNING]: [{ id: "circle", name: "Circle", ...CIRCLE }, { id: "campus", name: "Campus", ...CAMPUS }],
  [EVENING]: [{ id: "campus", name: "Campus", ...CAMPUS }, { id: "circle", name: "Circle", ...CIRCLE }],
};

let docs: Record<string, Record<string, Doc>>;
let live: Record<string, any>;

const plain = (value: unknown): value is Doc => !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
function write(target: Doc, data: Doc): Doc {
  for (const [field, value] of Object.entries(data)) {
    if (field === "__proto__" || field === "constructor" || field === "prototype") continue;
    if (value instanceof FieldValue) {
      if (value.isEqual(FieldValue.delete())) delete target[field];
      else if (value.isEqual(FieldValue.increment(1))) target[field] = Number(target[field] ?? 0) + 1;
      else target[field] = Date.now();
    } else target[field] = plain(value) ? write(plain(target[field]) ? target[field] : {}, value) : value;
  }
  return target;
}

/** Serialized transactions, as Firestore isolates them; RTDB nodes drop nulls and resolve server times. */
function install() {
  let created = 0;
  const snap = (collection: string, id: string) => ({ id, exists: docs[collection]?.[id] !== undefined,
    data: () => (docs[collection]?.[id] === undefined ? undefined : structuredClone(docs[collection][id])) });
  const query = (collection: string, filters: [string, unknown][] = []): any => ({
    where: (field: string, _op: string, value: unknown) => query(collection, [...filters, [field, value]]),
    limit: () => query(collection, filters),
    get: async () => {
      const list = Object.entries(docs[collection] ?? {}).filter(([, value]) => filters.every(([field, wanted]) => value[field] === wanted))
        .map(([id]) => snap(collection, id));
      return { docs: list, size: list.length, empty: list.length === 0 };
    },
  });
  const put = (ref: any, data: Doc, options?: { merge?: boolean }) => {
    docs[ref.collection] ??= {};
    docs[ref.collection][ref.id] = write(options?.merge ? docs[ref.collection][ref.id] ?? {} : {}, data);
  };
  let chain: Promise<unknown> = Promise.resolve();
  h.db = {
    collection: (name: string) => ({ ...query(name), doc: (id = `ride_${++created}`) => ({ collection: name, id, get: async () => snap(name, id) }) }),
    batch: () => ({ set: () => undefined, commit: async () => { throw new Error("unexpected batch"); } }),
    runTransaction: (work: (transaction: any) => Promise<unknown>) => {
      const run = chain.then(async () => {
        const writes: Array<() => void> = [];
        const result = await work({
          get: async (ref: any) => (ref.collection ? snap(ref.collection, ref.id) : ref.get()),
          set: (ref: any, data: Doc, options?: { merge?: boolean }) => writes.push(() => put(ref, data, options)),
          update: (ref: any, data: Doc) => writes.push(() => put(ref, data, { merge: true })),
          create: (ref: any, data: Doc) => writes.push(() => {
            if (docs[ref.collection]?.[ref.id]) throw new Error(`${ref.collection}/${ref.id} exists`);
            put(ref, data);
          }),
          delete: (ref: any) => writes.push(() => { delete docs[ref.collection]?.[ref.id]; }),
        });
        writes.forEach(apply => apply());
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
  const stored = (value: Doc): Doc => Object.fromEntries(Object.entries(value).filter(([, child]) => child !== null && child !== undefined)
    .map(([field, child]) => [field, child?.[".sv"] ? Date.now() : child]));
  h.rtdb = { ref: (path: string) => {
    const key = path.replace("activeBuses/", "");
    return {
      once: async () => ({ val: () => structuredClone(live[key] ?? null) }),
      transaction: async (update: (value: any) => any) => {
        const next = update(structuredClone(live[key] ?? null));
        if (next === null) delete live[key];
        else if (next !== undefined) live[key] = stored(next);
        return { committed: next !== undefined, snapshot: { val: () => structuredClone(live[key] ?? null) } };
      },
    };
  } };
}

/** The bus finished `from`; its automatic return is armed on `from` and has not left the terminus. */
function returnArmedOn(from: string, at: number) {
  const completedAt = at - 8 * 3_600_000;
  docs = {
    drivers: { driver: { assignedBusId: "Bus01" } },
    devices: { device_01: { deviceId: "device_01", busId: "Bus01", routeId: from, enabled: true, assignmentRevision: 3 } },
    buses: { Bus01: { assignedRoutes: [MORNING, EVENING], routeSchedule: schedule } },
    routes: { [MORNING]: { stops: STOPS[MORNING] }, [EVENING]: { stops: STOPS[EVENING] } },
    ride_sessions: {
      completed_ride: { status: "completed", busId: "Bus01", routeId: from, driverId: "driver", direction: "forward", terminalArrivalConfirmedAt: completedAt },
      return_ride: { status: "armed", busId: "Bus01", routeId: from, driverId: "driver", direction: "reverse", automaticTurnaround: true,
        previousSessionId: "completed_ride", armedAt: completedAt + 60_000, stopsReached: {} },
    },
    active_rides: { [`Bus01_${from}`]: { sessionId: "return_ride", busId: "Bus01", routeId: from, status: "active", tripState: "pre_departure", hasDepartedOrigin: false } },
    _active_bus_locks: { Bus01: { sessionId: "return_ride", busId: "Bus01", routeId: from, driverId: "driver" } },
    bus_locations: { Bus01: { automaticServiceEpoch: 6, terminalJourney: { sessionId: "completed_ride", busId: "Bus01", routeId: from, driverId: "driver",
      direction: "forward", completedAt, turnaroundEligibleAt: completedAt + 30_000, consumedBy: "return_ride" } } },
  };
  live = { [`Bus01_${from}`]: { busId: "Bus01", routeId: from, deviceId: "device_01", assignmentRevision: 3, driverId: "driver", status: "active",
    sessionId: "return_ride", tripState: "pre_departure", hasDepartedOrigin: false, deviceState: "online", timestamp: at - 60_000 } };
}

/** Moves the bus's tracker from revision `revision` on `from`, as ingest does for the first fix of a window. */
const move = (from: string, to: string, revision = 3) => switchToScheduledRoute(
  { deviceId: "device_01", busId: "Bus01", routeId: from, assignmentRevision: revision, targetRouteId: to, now: Date.now() },
  { firestore: h.db, realtimeDatabase: h.rtdb, timeZone: TZ, publishInvalidation: async id => invalidateAutomaticServiceAdmission(id) });

/** A fix stopped at the route's first stop: stored as ingest stores it, then offered to admission. */
function fix(routeId: string, assignmentRevision: number) {
  const now = Date.now(), key = `Bus01_${routeId}`;
  const sample = { lat: STOPS[routeId][0].lat as number, lng: STOPS[routeId][0].lng as number, speed: 0, heading: 0, gpsHdop: 1,
    motionState: "stopped" as const, seq: 1, timestamp: now, deviceSentAt: now };
  // Ingest refuses a fix from an assignment the node was retired from.
  if (!(Number(live[key]?.retiredAssignmentRevision) > assignmentRevision)) {
    const node = { status: "offline", ...live[key] };
    delete node.retiredAssignmentRevision;
    live[key] = { ...node, busId: "Bus01", routeId, deviceId: "device_01", assignmentRevision, deviceState: "online", ...sample };
  }
  scheduleAutomaticServiceAdmission({ busId: "Bus01", routeId, deviceId: "device_01", assignmentRevision }, sample);
}
async function admit(routeId: string, assignmentRevision: number) {
  fix(routeId, assignmentRevision);
  await drainAutomaticServiceAdmission();
}

const openRides = () => Object.entries(docs.ride_sessions).filter(([, ride]) => ["pending", "armed", "active"].includes(ride.status));

beforeEach(() => {
  invalidateAutomaticServiceAdmission("device_01");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  install();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("the first ride after a scheduled route switch", () => {
  it.each([
    ["morning to evening", MORNING, EVENING, "17:00"],
    ["evening to morning", EVENING, MORNING, "06:00"],
  ])("starts on the new route when the switch ended the return armed on the old one (%s)", async (_name, from, to, at) => {
    vi.setSystemTime(ist(at) + 5_000);
    returnArmedOn(from, Date.now());
    expect(await move(from, to)).toEqual({ result: "switched", revision: 4, endedSessionId: "return_ride" });
    await admit(to, 4);
    expect(live[`Bus01_${to}`].automaticServiceState).toBeUndefined();
    expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ busId: "Bus01", routeId: to, status: "armed", direction: "forward" })]]);
    expect(docs._active_bus_locks.Bus01).toMatchObject({ routeId: to, sessionId: openRides()[0][0] });
    expect(live[`Bus01_${to}`]).toMatchObject({ status: "active", tripState: "pre_departure", sessionId: openRides()[0][0] });
    expect(docs.bus_locations.Bus01).not.toHaveProperty("terminalJourney");
    expect(docs.ride_sessions.return_ride).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch" });
  });

  it.each([
    ["the morning after the evening ride", EVENING, MORNING, "06:00"],
    ["in the evening after the morning ride", MORNING, EVENING, "17:00"],
  ])("starts %s when the bus drove off on its admin-only return and was parked with it open", async (_name, from, to, at) => {
    vi.setSystemTime(ist(at) + 5_000);
    returnArmedOn(from, Date.now());
    Object.assign(docs.ride_sessions.return_ride, { status: "active", adminOnlyReturn: true, startTime: Date.now() - 7 * 3_600_000 });
    Object.assign(docs.active_rides[`Bus01_${from}`], { tripState: "in_service", hasDepartedOrigin: true });
    Object.assign(live[`Bus01_${from}`], { tripState: "in_service", hasDepartedOrigin: true, adminOnlyReturn: true });
    // The first fix of the window: no 60 s on the old route, where a new ride could start and hold the bus.
    expect(await move(from, to)).toEqual({ result: "switched", revision: 4, endedSessionId: "return_ride" });
    await admit(to, 4);
    expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ busId: "Bus01", routeId: to, status: "armed", direction: "forward" })]]);
    expect(openRides()[0][1].adminOnlyReturn).not.toBe(true);
    expect(live[`Bus01_${to}`]).toMatchObject({ status: "active", tripState: "pre_departure", sessionId: openRides()[0][0] });
    expect(live[`Bus01_${to}`]).not.toHaveProperty("adminOnlyReturn", true);
  });

  const startsAfterAnUnfinishedRide = async (from: string, to: string, at: string) => {
    vi.setSystemTime(ist(at) + 5_000);
    returnArmedOn(from, Date.now());
    // Not a return: the bus's own passenger ride, left open when the driver turned back and switched off.
    delete docs.bus_locations.Bus01.terminalJourney; delete docs.ride_sessions.completed_ride;
    const lastFix = Date.now() - 10 * 3_600_000;
    docs.ride_sessions.return_ride = { status: "active", busId: "Bus01", routeId: from, driverId: "driver", direction: "forward",
      startTime: lastFix - 70 * 60_000, stopsReached: { 0: { stopIndex: 0 } }, passengers: { rider: true } };
    Object.assign(docs.active_rides[`Bus01_${from}`], { tripState: "in_service", hasDepartedOrigin: true });
    Object.assign(live[`Bus01_${from}`], { tripState: "in_service", hasDepartedOrigin: true, deviceState: "offline", timestamp: lastFix });
    expect(await move(from, to)).toEqual({ result: "switched", revision: 4, endedSessionId: "return_ride" });
    await admit(to, 4);
    expect(live[`Bus01_${to}`].automaticServiceState).toBeUndefined();
    expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ busId: "Bus01", routeId: to, status: "armed", direction: "forward" })]]);
    expect(docs._active_bus_locks.Bus01).toMatchObject({ routeId: to, sessionId: openRides()[0][0] });
    expect(live[`Bus01_${from}`]).not.toHaveProperty("sessionId");
    // The ended ride keeps its stops and its passengers, who can still give feedback.
    expect(docs.ride_sessions.return_ride).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", endTime: lastFix,
      stopsReached: { 0: { stopIndex: 0 } }, passengers: { rider: true } });
  };

  it("starts the morning on time after an evening ride that never reached its last stop", () =>
    startsAfterAnUnfinishedRide(EVENING, MORNING, "06:00"));

  it("starts the evening on time after a morning ride that never reached its last stop", () =>
    startsAfterAnUnfinishedRide(MORNING, EVENING, "17:00"));

  it("starts on the new route when the old route's return was still waiting to arm (control)", async () => {
    vi.setSystemTime(ist("17:00") + 5_000);
    returnArmedOn(MORNING, Date.now());
    delete docs.ride_sessions.return_ride; delete docs.active_rides.Bus01_route_01; delete docs._active_bus_locks.Bus01;
    docs.bus_locations.Bus01.terminalJourney.consumedBy = null;
    live.Bus01_route_01 = { busId: "Bus01", routeId: MORNING, deviceId: "device_01", assignmentRevision: 3, status: "offline", deviceState: "offline", timestamp: Date.now() - 60_000 };
    expect(await move(MORNING, EVENING)).toEqual({ result: "switched", revision: 4, endedSessionId: null });
    await admit(EVENING, 4);
    expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ routeId: EVENING })]]);
  });

  it.each([
    ["the abandoned-ride timeout", { status: "interrupted", interruptionReason: "abandoned_ride_timeout" }],
    ["an administrator", { status: "interrupted", interruptionReason: "manual_end_early" }],
    ["a failed start", { status: "failed" }],
  ])("starts on the new route when the old route's return was ended by %s before the switch", async (_name, ended) => {
    vi.setSystemTime(ist("06:00") + 5_000);
    returnArmedOn(EVENING, Date.now());
    Object.assign(docs.ride_sessions.return_ride, ended);
    delete docs.active_rides.Bus01_route_02; delete docs._active_bus_locks.Bus01;
    live.Bus01_route_02 = { busId: "Bus01", routeId: EVENING, deviceId: "device_01", assignmentRevision: 3, status: "offline", deviceState: "offline", timestamp: Date.now() - 60_000 };
    expect(await move(EVENING, MORNING)).toEqual({ result: "switched", revision: 4, endedSessionId: null });
    await admit(MORNING, 4);
    expect(live.Bus01_route_01.automaticServiceState).toBeUndefined();
    expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ busId: "Bus01", routeId: MORNING, status: "armed" })]]);
    expect(docs.bus_locations.Bus01).not.toHaveProperty("terminalJourney");
  });

  it("keeps the bus waiting when the ended ride that holds the return intent was another bus's", async () => {
    vi.setSystemTime(ist("06:00") + 5_000);
    returnArmedOn(EVENING, Date.now());
    docs.ride_sessions.foreign = { status: "interrupted", busId: "Bus02", routeId: EVENING };
    docs.bus_locations.Bus01.terminalJourney.consumedBy = "foreign";
    await move(EVENING, MORNING);
    await admit(MORNING, 4);
    expect(live.Bus01_route_01.automaticServiceState).toBe("awaiting_return");
    expect(docs.bus_locations.Bus01.terminalJourney.consumedBy).toBe("foreign");
  });

  it("keeps the bus waiting while another ride owns the return intent", async () => {
    vi.setSystemTime(ist("17:00") + 5_000);
    returnArmedOn(MORNING, Date.now());
    docs.ride_sessions.other_ride = { status: "armed", busId: "Bus01", routeId: MORNING };
    docs.bus_locations.Bus01.terminalJourney.consumedBy = "other_ride";
    expect(await move(MORNING, EVENING)).toMatchObject({ result: "switched", endedSessionId: "return_ride" });
    await admit(EVENING, 4);
    expect(docs.bus_locations.Bus01.terminalJourney.consumedBy).toBe("other_ride");
    expect(live.Bus01_route_02.automaticServiceState).toBe("awaiting_return");
  });

  it("starts the next service although an admin ended the last ride early half an hour before the window", async () => {
    vi.setSystemTime(ist("16:30"));
    returnArmedOn(MORNING, Date.now());
    docs.ride_sessions = { ended: { status: "interrupted", interruptionReason: "manual_end_early", busId: "Bus01", routeId: MORNING, endTime: Date.now() } };
    docs.active_rides = {}; docs._active_bus_locks = {};
    docs.bus_locations.Bus01 = { automaticServiceEpoch: 6, automaticServicePaused: true, automaticPauseReason: "manual_end_early", automaticPausedAt: Date.now() };
    vi.setSystemTime(ist("17:00"));
    expect(await move(MORNING, EVENING)).toMatchObject({ result: "switched", endedSessionId: null });
    await admit(EVENING, 4);
    expect(openRides()).toHaveLength(1);
    expect(openRides()[0][1]).toMatchObject({ busId: "Bus01", routeId: EVENING });
    expect(live[`Bus01_${EVENING}`].automaticServicePaused).not.toBe(true);
  });

  it("moves once and starts one ride when the switch is retried and races fixes on both routes", async () => {
    vi.setSystemTime(ist("17:00") + 5_000);
    returnArmedOn(MORNING, Date.now());
    // The window's first fixes, authenticated before the move, reach the backend together.
    const moves = Promise.all([move(MORNING, EVENING), move(MORNING, EVENING)]);
    fix(MORNING, 3); fix(EVENING, 4);
    expect((await moves).map(outcome => outcome.result).sort()).toEqual(["stale", "switched"]);
    await drainAutomaticServiceAdmission();
    // The attempt that ran before the move committed was refused; a later fix is the retry.
    invalidateAutomaticServiceAdmission("device_01");
    fix(MORNING, 3);
    await admit(EVENING, 4);
    await admit(EVENING, 4);
    expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ routeId: EVENING })]]);
    expect(docs._active_bus_locks.Bus01).toMatchObject({ routeId: EVENING, sessionId: openRides()[0][0] });
    expect(live.Bus01_route_01).not.toHaveProperty("sessionId");
    expect(docs.devices.device_01).toMatchObject({ routeId: EVENING, assignmentRevision: 4 });
  });

  it("starts each service over two days of switching back and forth", async () => {
    vi.setSystemTime(ist("06:00") + 5_000);
    returnArmedOn(EVENING, Date.now());
    let revision = 3;
    for (const [from, to, at] of [[EVENING, MORNING, "06:00"], [MORNING, EVENING, "17:00"], [EVENING, MORNING, "06:00"], [MORNING, EVENING, "17:00"]] as const) {
      if (revision > 3) {
        // The last service completed and its return armed, as the turnaround writes them.
        const [[done]] = openRides();
        Object.assign(docs.ride_sessions[done], { status: "completed", terminalArrivalConfirmedAt: Date.now() });
        const back = `return_${revision}`;
        docs.ride_sessions[back] = { status: "armed", busId: "Bus01", routeId: from, driverId: "driver", automaticTurnaround: true, previousSessionId: done };
        docs.active_rides[`Bus01_${from}`] = { sessionId: back, tripState: "pre_departure", hasDepartedOrigin: false };
        docs._active_bus_locks.Bus01 = { sessionId: back, busId: "Bus01", routeId: from, driverId: "driver" };
        docs.bus_locations.Bus01.terminalJourney = { sessionId: done, routeId: from, driverId: "driver", consumedBy: back };
        Object.assign(live[`Bus01_${from}`], { sessionId: back, tripState: "pre_departure", hasDepartedOrigin: false });
        vi.setSystemTime(Date.now() + 11 * 3_600_000 + (at === "06:00" ? 2 * 3_600_000 : 0));
      }
      expect(await move(from, to, revision)).toMatchObject({ result: "switched", revision: revision + 1 });
      revision += 1;
      await admit(to, revision);
      expect(openRides()).toEqual([[expect.any(String), expect.objectContaining({ routeId: to })]]);
    }
  });
});
