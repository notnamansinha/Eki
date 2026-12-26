import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldValue } from "firebase-admin/firestore";

/**
 * A tracker that drops out and comes back, end to end: the production ingest
 * merge, trip engine, reducer and reconciler over one in-memory RTDB node and
 * Firestore. Engine writes to the node come back as child events, as in RTDB.
 */
type Doc = Record<string, any>;
const fake = vi.hoisted(() => ({
  nodes: new Map<string, any>(), docs: new Map<string, any>(), handlers: new Map<string, (snapshot: any) => void>(),
  sessionReads: { fail: 0, gate: null as Promise<void> | null, count: 0 },
  apply: ((target: any) => target) as (target: any, data: any) => any,
}));

vi.mock("../lib/firebaseAdmin", () => {
  const { nodes, docs, handlers, sessionReads } = fake;
  // RTDB stores no nulls and resolves server timestamps.
  const stored = (value: any): any => {
    if (value === null || value === undefined) return undefined;
    if (Array.isArray(value)) return value.map(stored);
    if (typeof value !== "object") return value;
    if (value[".sv"] === "timestamp") return Date.now();
    const entries = Object.entries(value).map(([key, child]) => [key, stored(child)]).filter(([, child]) => child !== undefined);
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  };
  const snapshot = (key: string): any => ({ key, exists: () => nodes.has(key), ref: nodeRef(key),
    val: () => (nodes.has(key) ? structuredClone(nodes.get(key)) : null) });
  const nodeRef = (key: string): any => ({
    key, once: async () => snapshot(key),
    transaction: async (update: (current: any) => any) => {
      const next = update(nodes.has(key) ? structuredClone(nodes.get(key)) : null);
      if (next === undefined) return { committed: false, snapshot: snapshot(key) };
      const value = stored(next);
      if (value === undefined) nodes.delete(key); else nodes.set(key, value);
      setImmediate(() => handlers.get(nodes.has(key) ? "child_changed" : "child_removed")?.(snapshot(key)));
      return { committed: true, snapshot: snapshot(key) };
    },
  });
  const empty: any = { once: async () => ({ forEach: () => false }), get: async () => ({ docs: [], size: 0, empty: true }) };
  for (const method of ["orderByChild", "orderByKey", "startAt", "startAfter", "endAt", "limitToFirst", "orderBy", "limit", "where"]) empty[method] = () => empty;
  const buses = { ...empty, on: (event: string, handler: any) => { handlers.set(event, handler); }, off: (event: string) => { handlers.delete(event); } };
  const read = (path: string) => ({ exists: docs.has(path), id: path.split("/")[1], data: () => (docs.has(path) ? structuredClone(docs.get(path)) : undefined) });
  const put = (path: string, data: Doc, options?: { merge?: boolean }) => { docs.set(path, fake.apply(options?.merge ? docs.get(path) ?? {} : {}, data)); };
  const docRef = (collection: string, id = "generated"): any => ({
    path: `${collection}/${id}`, id,
    get: async () => {
      if (collection === "ride_sessions") {
        sessionReads.count += 1;
        await sessionReads.gate;
        if (sessionReads.fail > 0) { sessionReads.fail -= 1; throw new Error("UNAVAILABLE"); }
      }
      return read(`${collection}/${id}`);
    },
    set: async (data: Doc, options?: any) => put(`${collection}/${id}`, data, options),
    delete: async () => { docs.delete(`${collection}/${id}`); },
  });
  const writer = (writes: Array<() => void>) => ({
    set: (ref: any, data: Doc, options?: any) => { writes.push(() => put(ref.path, data, options)); },
    create: (ref: any, data: Doc) => { writes.push(() => put(ref.path, data)); },
    update: (ref: any, data: Doc) => { writes.push(() => put(ref.path, data, { merge: true })); },
    delete: (ref: any) => { writes.push(() => docs.delete(ref.path)); },
  });
  const db = {
    collection: (name: string) => ({ ...empty, doc: (id?: string) => docRef(name, id), onSnapshot: () => () => undefined }),
    batch: () => { const writes: Array<() => void> = []; return { ...writer(writes), commit: async () => writes.forEach(write => write()) }; },
    runTransaction: async (work: (transaction: any) => Promise<unknown>) => {
      const writes: Array<() => void> = [];
      const result = await work({ get: async (ref: any) => read(ref.path), ...writer(writes) });
      writes.forEach(write => write());
      return result;
    },
  };
  return { db, rtdb: { ref: (path: string) => (path === "activeBuses" ? buses : nodeRef(path.slice("activeBuses/".length))) } };
});
vi.mock("./durableRideRecovery", () => ({ restoreDurableRide: vi.fn(async () => false) }));
vi.mock("./telemetryRouteService", () => ({ scheduleTelemetryRouteProcessing: vi.fn() }));

import { getTripStateQueueStatus, startTripStateEngine } from "./tripStateEngine";
import { nextTelemetryValue } from "./deviceTelemetryService";
import { resetLockCheckNegativeCacheForTests } from "../lib/lockCheckNegativeCache";

const plain = (value: unknown): value is Doc => !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
fake.apply = (target: Doc, data: Doc): Doc => {
  for (const [field, value] of Object.entries(data)) {
    if (field === "__proto__" || field === "constructor" || field === "prototype") continue;
    if (value instanceof FieldValue) {
      if (value.isEqual(FieldValue.delete())) delete target[field];
      else if (value.isEqual(FieldValue.increment(1))) target[field] = Number(target[field] ?? 0) + 1;
      else target[field] = Date.now();
    } else target[field] = plain(value) ? fake.apply(plain(target[field]) ? target[field] : {}, value) : value;
  }
  return target;
};

const MIN = 60_000;
const BUS = "Bus01", ROUTE = "route_01", SESSION = "morning", KEY = `${BUS}_${ROUTE}`;
const T0 = Date.UTC(2026, 11, 21, 2, 30);
const SPACING_M = 600, LAST = 10;
/** Metres north of the first stop; the bus keeps left of a straight road with a stop every 600 m. */
const at = (y: number, x = 0) => ({ lat: 23.04 + y / 111_320, lng: 72.55 + x / (111_320 * Math.cos(23.04 * Math.PI / 180)) });
const stopIndexes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

let seq = 0, clock = T0;
/** When the service window the bus is in began, as ingest reads it from the bus's route times; null without route times. */
let serviceStart: number | null = null;
const node = () => fake.nodes.get(KEY);
const session = () => fake.docs.get(`ride_sessions/${SESSION}`);
const evidence = (): Record<string, string> => Object.fromEntries(Object.values(session().stopsReached ?? {}).map((stop: any) => [stop.stopIndex, stop.evidence]));

async function settle() {
  for (let turn = 0; turn < 400; turn += 1) {
    await new Promise(resolve => setImmediate(resolve));
    const { intake, lifecycle } = getTripStateQueueStatus();
    if (turn > 6 && intake.active + intake.pending + lifecycle.active + lifecycle.pending === 0) return;
  }
}

/** Stores one fix as ingest does and raises its event; returns the node as ingest left it, or null when it refused the fix. */
function ingest(y: number, moving: boolean, overrides: Doc = {}): Doc | null {
  vi.setSystemTime(clock + 200);
  const next = nextTelemetryValue(node() ?? null, { busId: BUS, routeId: ROUTE, deviceId: "device_01", assignmentRevision: 1 } as any, {
    ...at(y), speed: moving ? 36 : 0, heading: overrides.heading ?? 0, gpsHdop: 0.9, motionState: moving ? "moving" : "stopped",
    timestamp: clock, deviceSentAt: clock, seq: (seq += 1), ...overrides,
  } as any, clock + 200, serviceStart);
  if (!next) return null;
  fake.nodes.set(KEY, { ...next, receivedAt: Date.now() });
  const value = structuredClone(node());
  fake.handlers.get("child_changed")?.({ key: KEY, exists: () => true, val: () => structuredClone(value), ref: rtdbNode() });
  return value;
}
let rtdbNode: () => any = () => undefined;

/** Drives from y to `to` at 36 km/h with a fix every 3 s. */
async function drive(from: number, to: number) {
  const step = from <= to ? 30 : -30;
  for (let y = from; step > 0 ? y <= to : y >= to; y += step) {
    ingest(y, true, { heading: step > 0 ? 0 : 180 });
    await settle();
    clock += 3_000;
  }
}
async function park(y: number, seconds: number) {
  for (let s = 0; s <= seconds; s += 3) { ingest(y, false); await settle(); clock += 3_000; }
}

let stop: (() => Promise<void>) | undefined;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const level of ["log", "info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  fake.nodes.clear(); fake.docs.clear(); seq = 0; clock = T0; serviceStart = null;
  Object.assign(fake.sessionReads, { fail: 0, gate: null, count: 0 });
  resetLockCheckNegativeCacheForTests();
  vi.setSystemTime(T0);
  const { rtdb } = await import("../lib/firebaseAdmin");
  rtdbNode = () => rtdb.ref(`activeBuses/${KEY}`);
  fake.docs.set(`routes/${ROUTE}`, { stops: stopIndexes(0, LAST).map(i => ({ id: `s${i}`, name: `S${i}`, ...at(i * SPACING_M, -8) })) });
  fake.docs.set(`_active_bus_locks/${BUS}`, { sessionId: SESSION, routeId: ROUTE, driverId: "driver" });
  fake.docs.set(`ride_sessions/${SESSION}`, { status: "armed", busId: BUS, routeId: ROUTE, driverId: "driver", direction: "forward", armedAt: T0 });
  fake.docs.set(`bus_locations/${BUS}`, { automaticServiceEpoch: 2 });
  fake.nodes.set(KEY, { busId: BUS, routeId: ROUTE, sessionId: SESSION, driverId: "driver", status: "active", deviceState: "online",
    direction: "forward", tripState: "pre_departure", currentStopIndex: 0, hasDepartedOrigin: false });
  stop = startTripStateEngine();
});
afterEach(async () => { await stop?.(); stop = undefined; vi.useRealTimers(); vi.restoreAllMocks(); });

describe("a ride that stalled hours ago, woken by a tracker that was silent for less than the no-progress threshold", () => {
  // 21 Dec 2026: the morning ride stayed open and evening fixes at the other end credited stops 6-9.
  it("ends at its last stop instead of being credited with the evening's stops", async () => {
    await park(0, 6);
    await drive(30, 5 * SPACING_M + 90);
    expect(evidence()).toEqual(Object.fromEntries(stopIndexes(0, 5).map(i => [i, "gnss_progress"])));
    const lastStopAt = Math.max(...Object.values(session().stopsReached).map((entry: any) => entry.timestamp));
    // One fix after 2 h 50 min of silence: the last stop is still inside the 3 h threshold.
    clock += 170 * MIN;
    ingest(5 * SPACING_M + 90, false); await settle();
    expect(session().status).toBe("active");
    // Then 2 h 30 min more, and the bus is at the far end of the route.
    clock += 150 * MIN;
    await park(9 * SPACING_M, 6);
    await drive(9 * SPACING_M - 30, 7 * SPACING_M);
    expect(evidence()).toEqual(Object.fromEntries(stopIndexes(0, 5).map(i => [i, "gnss_progress"])));
    expect(session()).toMatchObject({ status: "completed", completionReason: "no_progress_timeout", endTime: lastStopAt });
    expect(node()).not.toHaveProperty("sessionId");
    expect(fake.docs.has(`_active_bus_locks/${BUS}`)).toBe(false);
    expect(fake.docs.has(`active_rides/${KEY}`)).toBe(false);
    // The fixes after the one that closed it are presence for the next service, not this ride.
    expect(node()).toMatchObject({ deviceId: "device_01", ...at(7 * SPACING_M) });
    expect(fake.docs.get(`bus_locations/${BUS}`)).toMatchObject({ automaticServiceEpoch: 3 });
  });
});

describe("a healthy ride whose tracker drops out for a while", () => {
  const HIDDEN = [4, 5];
  const expected = Object.fromEntries(stopIndexes(0, LAST).map(i => [i, HIDDEN.includes(i) ? "skipped_gnss_gap" : "gnss_progress"]));
  /** Drives past stop 3, then loses the tracker while the bus passes stops 4 and 5. */
  async function dropOut(minutes: number) {
    await park(0, 6);
    await drive(30, 3 * SPACING_M + 90);
    clock += minutes * MIN;
  }
  const credited = () => Object.fromEntries(Object.entries(session().stopsReached).slice(0, 4).map(([key, value]: any) => [key, value.timestamp]));

  it.each([14, 20, 45, 80])("keeps its stops and finishes the route after a %i min outage", async minutes => {
    await dropOut(minutes);
    const before = credited();
    await drive(6 * SPACING_M - 90, LAST * SPACING_M);
    // Over 15 min the leader decides on the ride, once; a shorter dropout never asks it.
    expect(fake.sessionReads.count).toBe(minutes > 15 ? 1 : 0);
    expect(node()).not.toHaveProperty("rideSilence");
    expect(session().status).toBe("active");
    await park(LAST * SPACING_M, 30);
    expect(evidence()).toEqual(expected);
    expect(credited()).toEqual(before);
    expect(session().status).toBe("completed");
    expect(session()).not.toHaveProperty("completionReason");
    expect(fake.docs.get(`bus_locations/${BUS}`)).toMatchObject({ automaticServiceEpoch: 2, terminalJourney: { sessionId: SESSION, consumedBy: null } });
  });

  it("finishes the route when the outage also restarted the worker", async () => {
    await dropOut(45);
    await stop!();
    stop = startTripStateEngine();
    await drive(6 * SPACING_M - 90, LAST * SPACING_M);
    await park(LAST * SPACING_M, 30);
    expect(session().status).toBe("completed");
    expect(session()).not.toHaveProperty("completionReason");
    expect(Object.keys(evidence())).toEqual(stopIndexes(0, LAST).map(String));
  });

  it.each([[45, "active"], [150, "active"], [185, "interrupted"]])(
    "that reached no stop yet: a new service window ends it only after 3 hours of silence (%i min: %s)", async (minutes, status) => {
      await park(0, 6);
      await drive(30, 90);
      delete session().stopsReached;
      clock += minutes * MIN;
      serviceStart = clock - 30 * MIN;
      ingest(SPACING_M, false); await settle();
      expect(session().status).toBe(status);
      expect(node()?.sessionId).toBe(status === "active" ? SESSION : undefined);
    });

  it("still moves a ride whose tracker manages only one fix every 20 min", async () => {
    await park(0, 6);
    await drive(30, 120);
    for (const index of stopIndexes(1, LAST - 1)) {
      clock += 20 * MIN;
      ingest(index * SPACING_M, false);
      await settle();
      expect(session().status).toBe("active");
      expect(node()).toMatchObject({ sessionId: SESSION, tripState: "in_service", currentStopIndex: index + 1 });
      expect(node()).not.toHaveProperty("rideSilence");
    }
  });

  it("carries on when more fixes, and repeats of them, arrive while the leader is still deciding", async () => {
    await dropOut(45);
    let open!: () => void;
    fake.sessionReads.gate = new Promise<void>(resolve => { open = resolve; });
    ingest(6 * SPACING_M - 90, true);
    for (const y of [60, 30]) {
      clock += 3_000;
      expect(ingest(6 * SPACING_M - y, true)).not.toBeNull();
      expect(ingest(6 * SPACING_M - y, true, { seq })).toBeNull();
    }
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    fake.sessionReads.gate = null; open();
    await settle();
    clock += 3_000;
    await drive(6 * SPACING_M, LAST * SPACING_M);
    await park(LAST * SPACING_M, 30);
    expect(Object.keys(evidence())).toEqual(stopIndexes(0, LAST).map(String));
    expect(session().status).toBe("completed");
    expect(session()).not.toHaveProperty("completionReason");
  });

  it("carries on from the next fix when the leader's decision failed", async () => {
    await dropOut(45);
    fake.sessionReads.fail = 1;
    expect(ingest(6 * SPACING_M - 120, true)).toHaveProperty("rideSilence");
    await settle();
    expect(node()).toMatchObject({ sessionId: SESSION, currentStopIndex: 4, rideSilence: { sessionId: SESSION } });
    clock += 3_000;
    await drive(6 * SPACING_M - 90, LAST * SPACING_M);
    await park(LAST * SPACING_M, 30);
    expect(evidence()).toEqual(expected);
    expect(session().status).toBe("completed");
    expect(session()).not.toHaveProperty("completionReason");
  });
});

describe("a return that never left its first stop, when the next service is skipped", () => {
  const armReturn = () => {
    Object.assign(session(), { automaticTurnaround: true, armedAt: clock });
    Object.assign(node(), { automaticTurnaround: true, adminOnlyReturn: true });
    fake.docs.set(`active_rides/${KEY}`, { sessionId: SESSION, tripState: "pre_departure", hasDepartedOrigin: false, updatedAt: clock });
  };
  /** The server wakes for its nightly tick and re-reads every live node; the tracker is still silent. */
  async function nightlyWake() {
    await stop!();
    vi.setSystemTime(clock);
    stop = startTripStateEngine();
    const value = structuredClone(node());
    fake.handlers.get("child_added")?.({ key: KEY, exists: () => true, val: () => structuredClone(value), ref: rtdbNode() });
    await settle();
  }

  /** The return waits at its first stop, the server wakes half-way through the silence, and the tracker comes back at `y`. */
  async function wakesAfter(hours: number, y: number, { moving = false, newService = false } = {}) {
    await park(0, 6);
    armReturn();
    ingest(0, false); await settle();
    const lastFix = clock;
    clock = lastFix + hours * 30 * MIN;
    await nightlyWake();
    expect(session().status).toBe("armed");
    clock = lastFix + hours * 60 * MIN;
    // Its route's window began an hour before the bus came back.
    if (newService) serviceStart = clock - 60 * MIN;
    ingest(y, moving); await settle();
  }
  const expectEnded = () => {
    expect(session()).toMatchObject({ status: "interrupted", interruptionReason: "abandoned_session_timeout" });
    expect(fake.docs.has(`_active_bus_locks/${BUS}`)).toBe(false);
    expect(fake.docs.has(`active_rides/${KEY}`)).toBe(false);
    expect(node()?.sessionId).toBeUndefined();
  };
  const expectKept = () => {
    expect(session().status).not.toBe("interrupted");
    expect(node()).toMatchObject({ sessionId: SESSION, automaticTurnaround: true });
    expect(node()).not.toHaveProperty("rideSilence");
  };

  // The bus drove the return with its tracker off, so its next service must start with a ride of its own.
  // The first fix after a cold start can be a few hundred metres off.
  it.each([[0.5, 0], [4, 0], [11, 0], [13.5, 0], [22, 0], [22, 400]])(
    "is ended when the bus comes back at the return's last stop after %d hours, with a fix %d m off", async (hours, off) => {
      await wakesAfter(hours, LAST * SPACING_M - off);
      expectEnded();
    });

  // The morning service was skipped and the first fix of the evening service comes while it is already running:
  // yesterday's admin-only return must not hide that service from passengers.
  it.each([0.1, 0.4, 0.6, 0.9])("is ended when its route's next service window has begun and the bus is %d of the way", async part => {
    await wakesAfter(21.5, part * LAST * SPACING_M, { moving: true, newService: true });
    expectEnded();
  });

  it("is kept in a new service window while the bus still stands at the return's first stop", async () => {
    await wakesAfter(19, 0, { newService: true });
    expectKept();
  });

  // The empty drive back must stay admin-only however late its first fix is, and wherever on the way it comes.
  it.each([[4, 0], [12.5, 0], [22, 0], [22, 1_000], [3.2, 0.6 * LAST * SPACING_M], [3.2, 0.8 * LAST * SPACING_M]])(
    "is kept when the bus comes back after %d hours, %d m into the return", async (hours, y) => {
      await wakesAfter(hours, y);
      expectKept();
      expect(node()).toMatchObject({ adminOnlyReturn: true });
    });

  // The turnaround also arms the next passenger ride. Its bus left with the tracker off, so passengers keep that ride.
  it("keeps a passenger ride the turnaround armed when the bus comes back on the way", async () => {
    await park(0, 6);
    armReturn();
    node().adminOnlyReturn = false;
    ingest(0, false); await settle();
    clock += 195 * MIN;
    await drive(0.6 * LAST * SPACING_M, 0.6 * LAST * SPACING_M + 90);
    expect(session().status).toBe("active");
    expect(node()).toMatchObject({ sessionId: SESSION, tripState: "in_service", adminOnlyReturn: false });
  });

  // That ride is the coming service's own: neither a new window nor waking near its last stop makes it a leftover.
  it("completes a passenger ride the turnaround armed when the whole drive was in a dropout", async () => {
    await park(0, 6);
    armReturn();
    node().adminOnlyReturn = false;
    ingest(0, false); await settle();
    clock += 60 * MIN;
    await drive(LAST * SPACING_M - 300, LAST * SPACING_M);
    await park(LAST * SPACING_M, 60);
    expect(session().status).toBe("completed");
    expect(session()).not.toHaveProperty("completionReason");
  });
  it.each([0.4, 0.95])("keeps a passenger ride armed the evening before when the next service is first heard %d of the way", async part => {
    await park(0, 6);
    armReturn();
    node().adminOnlyReturn = false;
    ingest(0, false); await settle();
    clock += 20 * 60 * MIN;
    serviceStart = clock - 60 * MIN;
    await drive(part * LAST * SPACING_M, part * LAST * SPACING_M + 90);
    expect(session().status).toBe("active");
    expect(node()).toMatchObject({ sessionId: SESSION, tripState: "in_service", direction: "forward" });
  });

  // It lost the tracker on the way, and the next service in the same window is already leaving its last stop.
  it("is ended when it was under way and the bus comes back leaving its last stop", async () => {
    await park(0, 6);
    armReturn();
    await drive(30, 2 * SPACING_M);
    expect(node()).toMatchObject({ tripState: "in_service", adminOnlyReturn: true });
    clock += 70 * MIN;
    ingest(LAST * SPACING_M - 200, true); await settle();
    expectEnded();
  });

  it("is not kept for longer than a day", async () => {
    await wakesAfter(25, 0);
    expect(session().status).toBe("interrupted");
  });
});
