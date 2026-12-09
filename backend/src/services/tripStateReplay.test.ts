import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Replay harness: the real trip-state engine and the real reducer, fed 1 Hz
 * fixes through an in-memory RTDB node and Firestore. Each engine write to the
 * node is delivered back as a child_changed event, as RTDB would, so the
 * persisted gap, stop index and terminal evidence round-trip exactly as live.
 */
const fake = vi.hoisted(() => {
  const nodes = new Map<string, any>();
  const docs = new Map<string, any>();
  const faults = { routeReads: 0 };
  const handlers = new Map<string, (snapshot: any) => void>();
  const isPlain = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
  const merge = (target: Record<string, unknown>, source: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...target };
    for (const [key, value] of Object.entries(source)) {
      out[key] = isPlain(value) && isPlain(out[key]) ? merge(out[key] as Record<string, unknown>, value) : value;
    }
    return out;
  };
  // RTDB stores no nulls and resolves server timestamps.
  const rtdbValue = (value: any): any => {
    if (value === null || value === undefined) return undefined;
    if (Array.isArray(value)) return value.map(rtdbValue);
    if (typeof value !== "object") return value;
    if (value[".sv"] === "timestamp") return Date.now();
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const stored = rtdbValue(child);
      if (stored !== undefined) out[key] = stored;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const snapshotOf = (key: string): any => ({
    key,
    exists: () => nodes.has(key),
    val: () => (nodes.has(key) ? structuredClone(nodes.get(key)) : null),
    ref: nodeRef(key),
  });
  const emit = (key: string) => {
    setImmediate(() => handlers.get(nodes.has(key) ? "child_changed" : "child_removed")?.(snapshotOf(key)));
  };
  function nodeRef(key: string): any {
    return {
      key,
      once: async () => snapshotOf(key),
      transaction: async (update: (current: any) => any) => {
        const current = nodes.has(key) ? structuredClone(nodes.get(key)) : null;
        const next = update(current);
        if (next === undefined) return { committed: false, snapshot: snapshotOf(key) };
        const stored = rtdbValue(next);
        if (stored === undefined) nodes.delete(key); else nodes.set(key, stored);
        emit(key);
        return { committed: true, snapshot: snapshotOf(key) };
      },
      update: async (values: Record<string, unknown>) => {
        nodes.set(key, rtdbValue({ ...(nodes.get(key) ?? {}), ...values }));
        emit(key);
      },
    };
  }
  const emptyQuery: any = { once: async () => ({ forEach: () => false }) };
  for (const method of ["orderByChild", "orderByKey", "startAt", "startAfter", "endAt", "limitToFirst"]) {
    emptyQuery[method] = () => emptyQuery;
  }
  const busesRef = {
    ...emptyQuery,
    on: (event: string, handler: (snapshot: any) => void) => { handlers.set(event, handler); },
    off: (event: string) => { handlers.delete(event); },
  };
  const docRef = (collectionName: string, id: string): any => ({
    collectionName, id, path: `${collectionName}/${id}`,
    get: async () => {
      if (collectionName === "routes" && faults.routeReads > 0) {
        faults.routeReads -= 1;
        throw new Error("UNAVAILABLE: route read failed");
      }
      return docSnapshot(`${collectionName}/${id}`);
    },
    set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => setDoc(`${collectionName}/${id}`, data, options),
    delete: async () => { docs.delete(`${collectionName}/${id}`); },
  });
  const docSnapshot = (path: string) => ({
    exists: docs.has(path),
    id: path.split("/")[1],
    data: () => (docs.has(path) ? docs.get(path) : undefined),
  });
  const setDoc = (path: string, data: Record<string, unknown>, options?: { merge?: boolean }) => {
    docs.set(path, options?.merge && docs.has(path) ? merge(docs.get(path), data) : { ...data });
  };
  const emptyCollectionQuery: any = { get: async () => ({ docs: [], size: 0, empty: true }) };
  for (const method of ["orderBy", "startAfter", "limit", "where"]) emptyCollectionQuery[method] = () => emptyCollectionQuery;
  const db = {
    collection: (name: string) => ({
      ...emptyCollectionQuery,
      doc: (id: string) => docRef(name, id),
      onSnapshot: () => () => undefined,
    }),
    batch: () => {
      const writes: Array<() => void> = [];
      return {
        set: (ref: any, data: any, options?: any) => { writes.push(() => setDoc(ref.path, data, options)); },
        delete: (ref: any) => { writes.push(() => docs.delete(ref.path)); },
        commit: async () => { for (const write of writes) write(); },
      };
    },
    runTransaction: async (operation: (transaction: any) => Promise<unknown>) => {
      const writes: Array<() => void> = [];
      const result = await operation({
        get: async (ref: any) => docSnapshot(ref.path),
        set: (ref: any, data: any, options?: any) => { writes.push(() => setDoc(ref.path, data, options)); },
        create: (ref: any, data: any) => { writes.push(() => setDoc(ref.path, data)); },
        update: (ref: any, data: any) => { writes.push(() => setDoc(ref.path, data, { merge: true })); },
        delete: (ref: any) => { writes.push(() => docs.delete(ref.path)); },
      });
      for (const write of writes) write();
      return result;
    },
  };
  const rtdb = { ref: (path: string) => (path === "activeBuses" ? busesRef : nodeRef(path.slice("activeBuses/".length))) };
  return { nodes, docs, faults, handlers, db, rtdb, snapshotOf };
});

vi.mock("../lib/firebaseAdmin", () => ({ db: fake.db, rtdb: fake.rtdb }));
vi.mock("./durableRideRecovery", () => ({ restoreDurableRide: vi.fn(async () => false) }));
vi.mock("./abandonedRideReconciler", () => ({ reconcileSilentRide: vi.fn(async () => "protected") }));

import { getTripStateQueueStatus, startTripStateEngine } from "./tripStateEngine";
import { resetLockCheckNegativeCacheForTests } from "../lib/lockCheckNegativeCache";

const ORIGIN = { lat: 23.04, lng: 72.55 };
const M_PER_LAT = 111_320;
const M_PER_LNG = M_PER_LAT * Math.cos((ORIGIN.lat * Math.PI) / 180);
/** Local metres (x east, y north) to a position. */
const at = (x: number, y: number) => ({ lat: ORIGIN.lat + y / M_PER_LAT, lng: ORIGIN.lng + x / M_PER_LNG });
const T0 = Date.UTC(2026, 11, 1, 12, 30, 0);
const BUS = "Bus01", ROUTE = "route_r", SESSION = "session_r", KEY = `${BUS}_${ROUTE}`;

interface Fix { x: number; y: number; t: number; moving: boolean; heading?: number; speedKmh?: number; hdop?: number }

/** 1 Hz fixes along a polyline at a constant speed, starting at time t. */
function drive(points: Array<[number, number]>, speedMps: number, t: number): Fix[] {
  const fixes: Fix[] = [];
  let carry = 0;
  for (let leg = 0; leg < points.length - 1; leg += 1) {
    const [x0, y0] = points[leg], [x1, y1] = points[leg + 1];
    const length = Math.hypot(x1 - x0, y1 - y0);
    const heading = ((Math.atan2(x1 - x0, y1 - y0) * 180) / Math.PI + 360) % 360;
    for (let along = carry; along < length; along += speedMps) {
      const f = along / length;
      fixes.push({ x: x0 + f * (x1 - x0), y: y0 + f * (y1 - y0), t: t + fixes.length * 1000, moving: true, heading, speedKmh: speedMps * 3.6 });
    }
    carry = (carry + Math.ceil((length - carry) / speedMps) * speedMps) - length;
  }
  const [x, y] = points.at(-1)!;
  fixes.push({ x, y, t: t + fixes.length * 1000, moving: true, heading: fixes.at(-1)?.heading, speedKmh: speedMps * 3.6 });
  return fixes;
}

/** Stopped heartbeats every 3 s at one place, starting at time t. */
function dwell(x: number, y: number, seconds: number, t: number): Fix[] {
  return Array.from({ length: Math.floor(seconds / 3) + 1 }, (_, i) => ({ x, y, t: t + i * 3000, moving: false, speedKmh: 0 }));
}

/** Concatenates segments, each starting 1 s after the previous one ends. */
function ride(...segments: Array<(t: number) => Fix[]>): Fix[] {
  const fixes: Fix[] = [];
  let t = T0;
  for (const segment of segments) {
    const part = segment(t);
    fixes.push(...part);
    t = (part.at(-1)?.t ?? t) + 1000;
  }
  return fixes;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 400; turn += 1) {
    await new Promise(resolve => setImmediate(resolve));
    const { intake, lifecycle } = getTripStateQueueStatus();
    if (turn > 6 && intake.active + intake.pending + lifecycle.active + lifecycle.pending === 0) return;
  }
}

function seed(stops: Array<{ x: number; y: number }>, overrides: Record<string, unknown> = {}) {
  fake.docs.set(`routes/${ROUTE}`, { stops: stops.map((stop, i) => ({ id: `s${i}`, name: `S${i}`, ...at(stop.x, stop.y) })) });
  fake.docs.set(`_active_bus_locks/${BUS}`, { sessionId: SESSION, routeId: ROUTE, driverId: "driver" });
  fake.docs.set(`ride_sessions/${SESSION}`, { status: "active", routeId: ROUTE, busId: BUS });
  fake.nodes.set(KEY, {
    busId: BUS, routeId: ROUTE, sessionId: SESSION, driverId: "driver", status: "active", deviceState: "online",
    direction: "forward", tripState: "pre_departure", currentStopIndex: 0, hasDepartedOrigin: false, ...overrides,
  });
}

let seq = 0;
async function feed(fix: Fix): Promise<any> {
  vi.setSystemTime(fix.t + 300);
  const position = at(fix.x, fix.y);
  const node = fake.nodes.get(KEY);
  if (!node) return undefined;
  fake.nodes.set(KEY, {
    ...node, ...position, timestamp: fix.t, seq: (seq += 1), motionState: fix.moving ? "moving" : "stopped",
    speed: fix.speedKmh ?? 0, gpsHdop: fix.hdop ?? 0.9,
    ...(fix.heading !== undefined ? { heading: fix.heading } : {}),
  });
  fake.handlers.get("child_changed")?.(fake.snapshotOf(KEY));
  await settle();
  return fake.nodes.get(KEY);
}

async function replay(fixes: Fix[], onFix?: (node: any, fix: Fix) => void): Promise<any> {
  let node: any;
  for (const fix of fixes) {
    node = await feed(fix);
    onFix?.(node, fix);
  }
  return node;
}

const evidence = () => Object.fromEntries(Object.values(fake.docs.get(`ride_sessions/${SESSION}`)?.stopsReached ?? {})
  .map((entry: any) => [entry.stopIndex, entry.evidence]));

// Northbound road on x = 0; the forward bus keeps left, so its near kerb is west (x < 0).
const STRAIGHT = [{ x: -8, y: 0 }, { x: -8, y: 600 }, { x: -8, y: 1200 }, { x: -8, y: 1800 }, { x: -8, y: 2400 }];

describe("trip-state replay: engine and reducer together", () => {
  let stop: (() => Promise<void>) | undefined;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake.nodes.clear(); fake.docs.clear(); fake.faults.routeReads = 0; seq = 0;
    // Completing a ride deletes its lock, so the next ride's lock check for
    // the same bus and session would be skipped for 30 s without this.
    resetLockCheckNegativeCacheForTests();
  });
  afterEach(async () => {
    await stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("baseline: observes every stop and completes at the terminus", async () => {
    seed(STRAIGHT);
    stop = startTripStateEngine();
    const node = await replay(ride(
      t => dwell(0, 0, 6, t),
      t => drive([[0, 0], [0, 600]], 10, t), t => dwell(0, 600, 15, t),
      t => drive([[0, 600], [0, 1200]], 10, t), t => dwell(0, 1200, 15, t),
      t => drive([[0, 1200], [0, 1800]], 10, t), t => dwell(0, 1800, 15, t),
      t => drive([[0, 1800], [0, 2400]], 10, t), t => dwell(0, 2400, 21, t),
    ));
    expect(node.tripState).toBe("completed");
    expect(evidence()).toEqual({ 0: "gnss_progress", 1: "gnss_progress", 2: "gnss_progress", 3: "gnss_progress", 4: "gnss_progress" });
  });

  const fullDrive = (gapFrom?: number, gapTo?: number) => ride(
    t => dwell(0, 0, 6, t),
    t => drive([[0, 0], [0, 2400]], 10, t).filter(fix => gapFrom === undefined || fix.y < gapFrom || fix.y > gapTo!),
    t => dwell(0, 2400, 21, t),
  );

  it("a stop pinned on the far kerb is never an arrival while moving, but is credited once driven past", async () => {
    seed(STRAIGHT.map((stop, i) => (i === 2 ? { x: 20, y: stop.y } : stop)));
    stop = startTripStateEngine();
    const indices: number[] = [];
    const node = await replay(fullDrive(), n => indices.push(n.currentStopIndex));
    expect(node.tripState).toBe("completed");
    expect(evidence()[2]).toBe("passed_unobserved");
    expect(Math.max(...indices)).toBe(4);
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
  });

  it.each([
    [39, "gnss_progress"],
    [41, "passed_unobserved"],
  ])("a stop pinned %i m beside the road is labelled %s on a pass without stopping", async (offset, label) => {
    seed(STRAIGHT.map((stop, i) => (i === 2 ? { x: -offset, y: stop.y } : stop)));
    stop = startTripStateEngine();
    const node = await replay(fullDrive());
    expect(node.tripState).toBe("completed");
    expect(evidence()[2]).toBe(label);
  });

  it("an outage across a stop labels only that stop a GNSS gap skip, and the gap then closes", async () => {
    seed(STRAIGHT);
    stop = startTripStateEngine();
    const gaps: Array<unknown> = [];
    const node = await replay(fullDrive(1100, 1300), (n, fix) => { if (fix.y > 1300 && fix.y < 1800) gaps.push(n.gnssGap ?? null); });
    expect(node.tripState).toBe("completed");
    expect(evidence()).toMatchObject({ 1: "gnss_progress", 2: "skipped_gnss_gap", 3: "gnss_progress", 4: "gnss_progress" });
    expect(gaps.at(-1)).toBeNull();
  });

  it("an outage that hides no stop closes on the next continuous fix and labels nothing", async () => {
    seed(STRAIGHT);
    stop = startTripStateEngine();
    const gaps: Array<unknown> = [];
    const node = await replay(fullDrive(800, 950), (n, fix) => { if (fix.y > 950 && fix.y < 1000) gaps.push(n.gnssGap ?? null); });
    expect(gaps.slice(0, 2)).toEqual([expect.objectContaining({ sessionId: SESSION }), null]);
    expect(node.tripState).toBe("completed");
    expect(Object.values(evidence()).every(label => label === "gnss_progress")).toBe(true);
  });

  it("a single fix that jumps 400 m sideways credits nothing and its gap closes", async () => {
    seed(STRAIGHT);
    stop = startTripStateEngine();
    const fixes = fullDrive().map(fix => (fix.moving && fix.y === 900 ? { ...fix, x: 400 } : fix));
    const gaps: Array<unknown> = [];
    const node = await replay(fixes, (n, fix) => { if (fix.y >= 900 && fix.y <= 930) gaps.push(n.gnssGap ?? null); });
    expect(gaps.at(-1)).toBeNull();
    expect(node.tripState).toBe("completed");
    expect(Object.values(evidence()).every(label => label === "gnss_progress")).toBe(true);
  });

  it("an out-of-order older fix never moves the stop index back", async () => {
    seed(STRAIGHT);
    stop = startTripStateEngine();
    const fixes = fullDrive();
    const cut = fixes.findIndex(fix => fix.y >= 1500);
    let node = await replay(fixes.slice(0, cut));
    expect(node.currentStopIndex).toBe(3);
    const stale = fixes.find(fix => fix.moving && fix.y >= 300)!;
    node = await feed({ ...stale, t: fixes[cut - 1].t - 500 });
    expect(node.currentStopIndex).toBe(3);
    node = await replay(fixes.slice(cut));
    expect(node.tripState).toBe("completed");
  });

  it("a bus that turns back before the next stop credits nothing, then completes the route", async () => {
    seed(STRAIGHT);
    stop = startTripStateEngine();
    const indices: number[] = [];
    const node = await replay(ride(
      t => dwell(0, 0, 6, t),
      t => drive([[0, 0], [0, 1000], [-3, 1000], [-3, 50]], 10, t),
      t => dwell(-3, 50, 12, t),
      t => drive([[-3, 50], [0, 60], [0, 2400]], 10, t),
      t => dwell(0, 2400, 21, t),
    ), n => indices.push(n.currentStopIndex));
    expect(indices.slice(0, 140).every(index => index <= 2)).toBe(true);
    expect(node.tripState).toBe("completed");
    expect(Object.values(evidence()).every(label => label === "gnss_progress")).toBe(true);
  });

  it("a reverse ride on the far carriageway is not refused by the offside gate", async () => {
    seed(STRAIGHT, { direction: "reverse" });
    stop = startTripStateEngine();
    const node = await replay(ride(
      t => dwell(8, 2400, 6, t),
      t => drive([[8, 2400], [8, 0]], 10, t),
      t => dwell(8, 0, 21, t),
    ));
    expect(node.tripState).toBe("completed");
    expect(Object.values(evidence()).every(label => label === "gnss_progress")).toBe(true);
  });

  // The 1 Dec terminus pin was about 102 m from where the bus stops (#661).
  const OFF_ROAD_TERMINUS = STRAIGHT.map((stop, i) => (i === 4 ? { x: -100, y: stop.y } : stop));

  it("control: with an off-road terminus and no outage the ride completes", async () => {
    seed(OFF_ROAD_TERMINUS);
    stop = startTripStateEngine();
    const node = await replay(fullDrive());
    expect(node.tripState).toBe("completed");
  });

  it("an outage across the last intermediate stop does not strand a ride whose terminus is off the road", async () => {
    seed(OFF_ROAD_TERMINUS);
    stop = startTripStateEngine();
    const node = await replay(fullDrive(1700, 1900));
    expect(node.currentStopIndex).toBe(4);
    expect(node.tripState).toBe("completed");
    expect(evidence()[3]).toBe("skipped_gnss_gap");
  });

  // Stop 3 is pinned 70 m off the road (inside the 100 m drive-past corridor).
  const OFF_ROAD_TAIL = OFF_ROAD_TERMINUS.map((stop, i) => (i === 3 ? { x: -70, y: stop.y } : stop));

  it("control: with stop 3 and the terminus off the road and no outage the ride completes", async () => {
    seed(OFF_ROAD_TAIL);
    stop = startTripStateEngine();
    const node = await replay(fullDrive());
    expect(node.tripState).toBe("completed");
    expect(evidence()[3]).toBe("passed_unobserved");
  });

  it("an engine restart mid-ride does not strand a ride whose remaining stops are off the road", async () => {
    seed(OFF_ROAD_TAIL);
    stop = startTripStateEngine();
    const fixes = fullDrive();
    const cut = fixes.findIndex(fix => fix.y >= 1500);
    await replay(fixes.slice(0, cut));
    // A deploy or leader handoff: the new engine has no earlier fix on record.
    await stop();
    stop = startTripStateEngine();
    const node = await replay(fixes.slice(cut));
    expect(node.currentStopIndex).toBe(4);
    expect(node.tripState).toBe("completed");
  });

  it("an engine restart with on-road stops recovers from the next stop it observes", async () => {
    seed(STRAIGHT.map((stop, i) => (i === 3 ? { x: -70, y: stop.y } : stop)));
    stop = startTripStateEngine();
    const fixes = fullDrive();
    const cut = fixes.findIndex(fix => fix.y >= 1500);
    await replay(fixes.slice(0, cut));
    await stop();
    stop = startTripStateEngine();
    const node = await replay(fixes.slice(cut));
    expect(node.tripState).toBe("completed");
  });

  it("a failed route read mid-ride never rewinds the stop index", async () => {
    seed(STRAIGHT, { tripState: "in_service", currentStopIndex: 3, hasDepartedOrigin: true });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.faults.routeReads = 1;
    stop = startTripStateEngine();
    const indices: number[] = [];
    const node = await replay(ride(
      t => drive([[0, 1500], [0, 2400]], 10, t),
      t => dwell(0, 2400, 21, t),
    ), n => indices.push(n.currentStopIndex));
    expect(fake.faults.routeReads).toBe(0);
    expect(Math.min(...indices)).toBe(3);
    expect(node.tripState).toBe("completed");
  });
});
