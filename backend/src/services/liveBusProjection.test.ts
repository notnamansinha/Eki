import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerFence } from "../lib/workerFence";
const fixture = vi.hoisted(() => ({ data: {} as Record<string, any>, listeners: new Map<string, (s: any) => void>(), reads: [] as { path: string; limit?: number }[], updates: [] as { path: string; values: Record<string, any> }[], denyLeafWrites: false, beforeUpdate: null as ((path: string) => void) | null, fail: false, gate: null as Promise<void> | null, heldPath: "", holdTransaction: false, routes: new Set<string>() }));
vi.mock("../lib/firebaseAdmin", () => {
  const snapshot = (value: any, key: string | null = null): any => ({ key, val: () => value,
    exists: () => value !== null && value !== undefined && !(typeof value === "object" && Object.keys(value).length === 0),
    forEach: (fn: (s: any) => void) => Object.entries(value ?? {}).forEach(([k, v]) => fn(snapshot(v, k))) });
  const read = (path: string) => path.split("/").reduce((v, k) => v?.[k], fixture.data) ?? null;
  const write = (path: string, value: any) => {
    const parts = path.split("/"); let target = fixture.data;
    for (const part of parts.slice(0, -1)) target = target[part] ??= {};
    target[parts.at(-1)!] = structuredClone(value);
  };
  const reference = (path: string, after = "", limit?: number, match?: { child: string; value?: unknown }): any => ({
    path,
    on: (event: string, fn: (s: any) => void) => fixture.listeners.set(event, fn),
    off: (event: string) => fixture.listeners.delete(event),
    orderByKey: () => reference(path, after, limit, match), startAfter: (key: string) => reference(path, key, limit, match),
    limitToFirst: (n: number) => reference(path, after, n, match),
    orderByChild: (child: string) => reference(path, after, limit, { child }),
    equalTo: (value: unknown) => reference(path, after, limit, { child: match!.child, value }),
    once: async () => { fixture.reads.push({ path, limit }); if (!fixture.holdTransaction && fixture.heldPath === path) await fixture.gate;
      const stored = read(path);
      const value = match ? Object.fromEntries(Object.entries(stored ?? {}).filter(([, v]: [string, any]) => v?.[match.child] === match.value)) : stored;
      return snapshot(limit ? Object.fromEntries(Object.entries(value ?? {}).filter(([k]) => k > after).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit)) : structuredClone(value)); },
    transaction: async (update: (v: any) => any, _done: any, speculative: boolean) => {
      expect(speculative).toBe(false);
      if (fixture.holdTransaction && fixture.heldPath === path) await fixture.gate;
      if (fixture.fail) { fixture.fail = false; throw new Error("injected unavailable"); }
      const next = update(structuredClone(read(path)));
      if (next !== undefined) write(path, next);
      return { committed: next !== undefined, snapshot: snapshot(structuredClone(read(path))) };
    },
    // Stands in for the rules-bound writer: applies a multi-path update only
    // under the conditions database.rules.json evaluates for it.
    update: async (values: Record<string, any>) => {
      fixture.updates.push({ path, values: structuredClone(values) });
      fixture.beforeUpdate?.(path);
      const current = read(path), next = structuredClone(current ?? {}), touched = new Set<string>();
      for (const [child, value] of Object.entries(values)) {
        const parts = child.split("/"); let target = next;
        for (const part of parts.slice(0, -1)) target = target[part] ??= {};
        if (value === null) delete target[parts.at(-1)!]; else target[parts.at(-1)!] = structuredClone(value);
        if ((parts[0] === "buses" || parts[0] === "adminBuses") && parts[1]) touched.add(`${parts[0]}/${parts[1]}`);
      }
      // `$other` refuses any child of a route but these four.
      const known = Object.keys(values).every(child => ["buses", "adminBuses", "revision", "_workerGeneration"].includes(child.split("/")[0]));
      const allowed = known && !fixture.denyLeafWrites && typeof current?._workerGeneration === "number" &&
        next._workerGeneration === current._workerGeneration && next.revision === current.revision + 1 &&
        [...touched].every(entry => {
          const [group, key] = entry.split("/"); const bus = next[group]?.[key];
          return !bus || (typeof bus.busId === "string" && typeof bus.routeId === "string" &&
            path === `publicRouteBuses/route:${bus.routeId}` && key === `node:${bus.busId}_${bus.routeId}`);
        });
      if (!allowed) throw Object.assign(new Error("PERMISSION_DENIED: Permission denied"), { code: "PERMISSION_DENIED" });
      write(path, next);
    },
  });
  // Firestore stands in only for the route catalog prune: `routes/{id}` exists when listed in fixture.routes.
  const db = { collection: (name: string) => ({ doc: (id: string) => ({ id, name }) }),
    getAll: async (...refs: { id: string; name: string }[]) => refs.map(ref => ({ id: ref.id, exists: ref.name === "routes" && fixture.routes.has(ref.id) })) };
  return { db, rtdb: { ref: (path: string) => reference(path) }, liveProjectionWriterRtdb: () => ({ ref: (path: string) => reference(path) }) };
});
import { gateWouldHold, getLiveBusProjectionStatus, parseGateMs, parsePublicFormat, projectionLeafChanges, publicLiveBus, routeAvailability, startLiveBusProjection } from "./liveBusProjection";
import { lifecycleIntakeFingerprint } from "./lifecycleIntake";
import { getInlinePublisher } from "../lib/inlinePublishState";
let stop: (() => Promise<void>) | undefined;
const live = (sessionId = "s1") => ({ busId: "bus1", routeId: "route1", sessionId, deviceState: "online", status: "active", tripState: "in_service", timestamp: Date.now(), lat: 23, lng: 72 });
const emit = (event: string, value: any) => fixture.listeners.get(event)?.({ key: "bus1_route1", val: () => value });
async function settle() { for (let n = 0; n < 40; n++) await Promise.resolve(); }
function start(generation = 1, lifetime = 100_000) { const fence = new WorkerFence("test", generation, performance.now() + lifetime); stop = fence.run(startLiveBusProjection); return fence; }
beforeEach(() => { vi.useFakeTimers(); fixture.data = {}; fixture.listeners.clear(); fixture.reads = []; fixture.updates = []; fixture.denyLeafWrites = false; fixture.beforeUpdate = null; fixture.fail = false; fixture.gate = null; fixture.heldPath = ""; fixture.holdTransaction = false; fixture.routes = new Set(); });
afterEach(async () => { await stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllEnvs(); });
const node = "node:bus1_route1", routePath = "publicRouteBuses/route:route1";
const route = () => fixture.data.publicRouteBuses["route:route1"];
async function publish(value: any) { fixture.data.activeBuses = { bus1_route1: value }; emit("child_changed", value); await settle(); }
describe("public live projection", () => {
  it("removes retired assignment presence from both the public view and route catalog", async () => {
    const retired = { ...live(), status: undefined, sessionId: undefined, deviceState: "offline", retiredAssignmentRevision: 2 };
    fixture.data.activeBuses = { bus1_route1: live() }; start(); emit("child_changed", live()); await settle();
    fixture.data.activeBuses.bus1_route1 = retired;
    emit("child_changed", retired); await settle();
    expect(publicLiveBus(retired)).toBeNull();
    expect(fixture.data.publicRouteBuses["route:route1"].buses).toEqual({});
    expect(fixture.data.liveRouteCatalog.values["route:route1"]).toMatchObject({ active: 0, available: 0 });
  });
  it("keeps an admin-only return trip out of the passenger contract", () => {
    expect(publicLiveBus({ ...live(), adminOnlyReturn: true })).toBeNull();
    expect(publicLiveBus({ ...live(), adminOnlyReturn: false })).not.toBeNull();
  });
  it("whitelists nested and scalar fields without history, claims or worker state", () => {
    expect(publicLiveBus({ ...live(), _workerGeneration: 9, recentSamples: [{ secret: true }], turnaroundClaimId: "private", telemetryRouteContext: { private: true },
      rawLocation: { lat: 23, secret: "private" }, matchedLocation: { lat: 24, history: [] } })).toEqual({ ...live(), rawLocation: { lat: 23 }, matchedLocation: { lat: 24 } });
    expect(publicLiveBus({ ...live(), routeId: "bad/path" })).toBeNull();
  });
  it("publishes the visited stop and this session's unobserved stops, bounded and validated", () => {
    expect(publicLiveBus({ ...live(), atStop: { sessionId: "s1", index: 1 }, unobservedStops: { sessionId: "s1", indices: [3, 2, 2, -1, 1.5, "4", 600] } }))
      .toMatchObject({ atStopIndex: 1, unobservedStopIndices: [2, 3] });
    // A stale value from the previous ride (or a bare field) is never published.
    expect(publicLiveBus({ ...live("s2"), atStop: { sessionId: "s1", index: 1 } })).not.toHaveProperty("atStopIndex");
    expect(publicLiveBus({ ...live(), atStopIndex: 1 })).not.toHaveProperty("atStopIndex");
    expect(publicLiveBus({ ...live(), atStop: { sessionId: "s1", index: -1 } })).not.toHaveProperty("atStopIndex");
    // RTDB may return a sparse array as an object.
    expect(publicLiveBus({ ...live(), unobservedStops: { sessionId: "s1", indices: { 0: 4, 2: 5 } } }))
      .toMatchObject({ unobservedStopIndices: [4, 5] });
    // Another ride's evidence never leaks into this one.
    expect(publicLiveBus({ ...live("s2"), unobservedStops: { sessionId: "s1", indices: [2] } })).not.toHaveProperty("unobservedStopIndices");
    expect(publicLiveBus({ ...live(), unobservedStops: { sessionId: "s1", indices: [] } })).not.toHaveProperty("unobservedStopIndices");
    expect(publicLiveBus({ ...live(), unobservedStops: { sessionId: "s1", indices: [2] } })).not.toHaveProperty("unobservedStops");
  });
  it("excludes matcher metadata from intake but retains same-fix lifecycle/session changes", () => {
    const input = live(); const fingerprint = lifecycleIntakeFingerprint(input);
    expect(lifecycleIntakeFingerprint({ ...input, recentSamples: [1], mapMatchSeq: 4, _workerGeneration: 2 })).toBe(fingerprint);
    for (const change of [{ sessionId: "s2" }, { tripState: "completed" }, { deviceState: "offline" }, { turnaroundClaimId: "new" }]) {
      expect(lifecycleIntakeFingerprint({ ...input, ...change })).not.toBe(fingerprint);
    }
  });
  it("counts active rides separately from fresh sessionless previews", () => {
    expect(routeAvailability({ active: { ...live(), timestamp: 600_001 }, stale: { deviceState: "online", timestamp: 1 }, fresh: { deviceState: "online", timestamp: 600_001 }, done: { ...live(), tripState: "completed" } }, 600_001)).toEqual({ active: 1, available: 1, freshestAt: 600_000, activeReceipts: [600_000], availableReceipts: [600_000], inServiceReceipts: [] });
  });
  it.each([
    { deviceState: "offline" }, { automaticServicePaused: true }, { automaticServiceState: "paused" },
    { timestamp: 509_999 }, { timestamp: 610_001 }, { timestamp: NaN },
    { timestamp: 509_999, backendReceivedAt: 600_000 },
  ])("does not advertise an unavailable durable ride: %j", change => {
    expect(routeAvailability({ bus: { ...live(), timestamp: 600_000, ...change } }, 600_000).active).toBe(0);
  });
  // A paused bus's node recreated after the stale sweep carries the pause only
  // as automaticServiceState (admission blocked); passengers read either field.
  it("does not list a sessionless bus paused only by automaticServiceState", () => {
    const preview = { busId: "bus1", routeId: "route1", deviceState: "online", status: "offline", timestamp: 600_000 };
    expect(routeAvailability({ bus: { ...preview, automaticServiceState: "paused" } }, 600_000)).toMatchObject({ active: 0, available: 0 });
    for (const state of ["awaiting_return", "assignment_required", "setup_pending"]) {
      expect(routeAvailability({ bus: { ...preview, automaticServiceState: state } }, 600_000)).toMatchObject({ active: 0, available: 1 });
    }
  });
  it("keeps a fresh bus selectable when another bus on its route goes silent", () => {
    expect(routeAvailability({ stale: { ...live(), timestamp: 500_000 }, fresh: { ...live("s2"), timestamp: 600_000 } }, 600_000)).toMatchObject({ active: 1, activeReceipts: [600_000] });
  });
  describe("in-service receipts: when each running ride was last seen, tracker silent or not", () => {
    const now = 100 * 60_000;
    const ride = (change: Record<string, unknown> = {}) => ({ ...live(), direction: "forward", timestamp: now, ...change });
    const receipts = (...buses: Record<string, unknown>[]) =>
      routeAvailability(Object.fromEntries(buses.map((bus, index) => [`bus${index}`, bus])), now).inServiceReceipts;
    it("keeps a silent ride's last fix without advertising it as active or available", () => {
      const lastFix = now - 45 * 60_000;
      expect(routeAvailability({ bus: ride({ deviceState: "offline", signalState: "lost", timestamp: lastFix }) }, now))
        .toEqual({ active: 0, available: 0, freshestAt: 0, activeReceipts: [], availableReceipts: [], inServiceReceipts: [lastFix] });
      // Before the stale sweep has marked it offline, too.
      expect(routeAvailability({ bus: ride({ timestamp: now - 2 * 60_000 }) }, now)).toMatchObject({ active: 0, inServiceReceipts: [now - 2 * 60_000] });
    });
    // Home reads the lease already published by the last fix, so a bus that stops
    // reporting needs no further write (none may come for BUS_STALE_MS).
    it("carries the same 30s lease as the active receipt while the ride reports", () => {
      const at = (sample: number) => routeAvailability({ bus: ride({ timestamp: sample }) }, sample);
      expect(at(600_001)).toMatchObject({ active: 1, activeReceipts: [600_000], inServiceReceipts: [600_000] });
      expect(at(600_001)).toEqual(at(629_999));
    });
    // The map expires the bus by the same time; a later one here would offer "View status" for a bus already gone.
    it("dates a fix that arrived more than 10 s late by its sample, as the map does", () => {
      const late = (sampleAgo: number, delay: number) => receipts(ride({ deviceState: "offline", timestamp: now - sampleAgo, backendReceivedAt: now - sampleAgo + delay }));
      expect(late(601_000, 50_000)).toEqual([now - 630_000]);
      expect(late(601_000, 10_001)).toEqual([now - 630_000]);
      expect(late(601_000, 10_000)).toEqual([now - 600_000]);
      expect(late(90 * 60_000, 50_000)).toEqual([]);
      // Live counts keep their own, wider rule.
      expect(routeAvailability({ bus: ride({ timestamp: now - 50_000, backendReceivedAt: now }) }, now))
        .toMatchObject({ active: 1, activeReceipts: [now], inServiceReceipts: [now - 60_000] });
    });
    it("holds two buses on one route apart, one reporting and one silent", () => {
      expect(routeAvailability({ silent: ride({ deviceState: "offline", timestamp: now - 600_000 }), fresh: ride({ sessionId: "s2" }) }, now))
        .toEqual({ active: 1, available: 0, freshestAt: now, activeReceipts: [now], availableReceipts: [], inServiceReceipts: [now - 600_000, now] });
    });
    it.each([
      ["completed", { tripState: "completed" }], ["ended or interrupted", { status: "offline" }], ["awaiting departure", { tripState: "pre_departure" }],
      ["without a session", { sessionId: undefined }], ["with an empty session", { sessionId: "" }],
      ["with its direction pending", { directionState: "pending" }], ["without a direction", { direction: undefined }],
      ["paused", { automaticServicePaused: true }], ["paused by state", { automaticServiceState: "paused" }],
      ["without a timestamp", { timestamp: undefined }], ["with a bad timestamp", { timestamp: NaN }], ["stamped in the future", { timestamp: now + 10_001 }],
    ])("does not list a ride %s", (_case, change) => {
      expect(receipts(ride({ deviceState: "offline", timestamp: now - 600_000, ...change }))).toEqual([]);
    });
    it("stops 90 minutes after the last fix", () => {
      expect(receipts(ride({ deviceState: "offline", timestamp: now - 89 * 60_000 }))).toEqual([now - 89 * 60_000]);
      expect(receipts(ride({ deviceState: "offline", timestamp: now - 90 * 60_000 }))).toEqual([]);
    });
  });
  it("does not rewrite catalog leases on every fix, but renews them across 30s buckets", () => {
    const availability = (at: number) => routeAvailability({ bus: { ...live(), timestamp: at } }, at);
    expect(availability(600_001)).toEqual(availability(629_999));
    expect(availability(630_000)).not.toEqual(availability(629_999));
    // Quantization never extends availability beyond the actual 90s deadline.
    expect(routeAvailability({ bus: { ...live(), timestamp: 629_999 } }, 690_001).active).toBe(0);
  });
  it("keeps a ride's last-seen lease through its outage and drops it in the write that ends or replaces the ride", async () => {
    const ride = { ...live(), direction: "forward" }, lease = Math.floor(ride.timestamp / 30_000) * 30_000;
    const entry = () => fixture.data.liveRouteCatalog.values["route:route1"];
    start(1, 3_600_000); await publish(ride);
    expect(entry()).toMatchObject({ active: 1, inServiceReceipts: [lease] });
    await vi.advanceTimersByTimeAsync(301_000);
    const silent = { ...ride, deviceState: "offline", signalState: "lost" };
    await publish(silent);
    expect(entry()).toMatchObject({ active: 0, available: 0, inServiceReceipts: [lease] });
    await publish({ ...silent, tripState: "completed", status: "offline" });
    expect(entry().inServiceReceipts ?? []).toEqual([]);
    await publish(silent); expect(entry().inServiceReceipts).toEqual([lease]);
    await publish({ ...silent, sessionId: "s2", tripState: "pre_departure" });
    expect(entry().inServiceReceipts ?? []).toEqual([]);
  });
  it("re-reads authority instead of publishing a queued stale session and suppresses internal-only events", async () => {
    const old = live(); fixture.data.activeBuses = { bus1_route1: live("s2") }; start(); emit("child_changed", old); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"].buses["node:bus1_route1"].sessionId).toBe("s2");
    emit("child_changed", { ...old, telemetryRouteContext: { retry: 7 } }); await settle();
    expect(getLiveBusProjectionStatus()).toMatchObject({ events: 2, skipped: 1, sourceReads: 1, committed: 1 });
    delete fixture.data.activeBuses.bus1_route1; emit("child_removed", old); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"].buses).toEqual({});
    expect(fixture.data.liveRouteCatalog.values["route:route1"].active).toBe(0);
  });
  it("periodically repairs failed publication and orphaned removals using bounded pages", async () => {
    fixture.data.activeBuses = { bus1_route1: live() }; fixture.fail = true; start(); emit("child_changed", live()); await settle();
    await vi.advanceTimersByTimeAsync(4000); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"].buses["node:bus1_route1"].sessionId).toBe("s1");
    delete fixture.data.activeBuses.bus1_route1;
    await vi.advanceTimersByTimeAsync(65_000); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"].buses).toEqual({});
    expect(fixture.reads.filter(r => r.limit).every(r => r.limit! <= 25)).toBe(true);
  });
  it("cannot overwrite a newer generation's public state", async () => {
    fixture.data.activeBuses = { bus1_route1: live("old") };
    fixture.data.publicRouteBuses = { "route:route1": { _workerGeneration: 10, revision: 5, buses: { "node:bus1_route1": live("new") } } };
    fixture.data.liveRouteCatalog = { _workerGeneration: 10, values: { "route:route1": { active: 1, available: 0, freshestAt: 0 } } };
    start(9); emit("child_changed", live("old")); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"].buses["node:bus1_route1"].sessionId).toBe("new");
    expect(fixture.data.publicRouteBuses["route:route1"].revision).toBe(5);
  });
  it("claims unchanged route and catalog destinations on worker takeover", async () => {
    const bus = publicLiveBus(live())!; fixture.data.activeBuses = { bus1_route1: bus };
    fixture.data.publicRouteBuses = { "route:route1": { _workerGeneration: 1, revision: 5, buses: { "node:bus1_route1": bus } } };
    fixture.data.liveRouteCatalog = { _workerGeneration: 1, revisions: { "route:route1": 5 }, values: { "route:route1": routeAvailability({ bus }) } };
    start(2); emit("child_changed", bus); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"]._workerGeneration).toBe(2);
    expect(fixture.data.publicRouteBuses["route:route1"].revision).toBe(5);
    expect(fixture.data.liveRouteCatalog._workerGeneration).toBe(2);
  });
  it("preserves completion proof when dispatch rereads the already activated automatic return", async () => {
    fixture.data.activeBuses = { bus1_route1: { ...live("return"), tripState: "pre_departure", automaticTurnaround: true, previousSessionId: "s1" } };
    start(); emit("child_changed", { ...live(), tripState: "completed" }); await settle();
    expect(fixture.data.publicRouteBuses["route:route1"].buses["node:bus1_route1"]).toMatchObject({ sessionId: "return", previousSessionId: "s1", automaticTurnaround: true });
  });
  it("bounds shutdown with an unsettled source read and ignores detached callbacks and late replies", async () => {
    let release!: () => void; fixture.gate = new Promise<void>(resolve => { release = resolve; });
    fixture.heldPath = "activeBuses/bus1_route1"; fixture.data.activeBuses = { bus1_route1: live() };
    start(); const callback = fixture.listeners.get("child_changed")!;
    emit("child_changed", live()); await settle();
    const stopping = stop!(); expect(stop!()).toBe(stopping);
    const reads = fixture.reads.length; callback({ key: "bus1_route1", val: () => live("late") });
    await vi.advanceTimersByTimeAsync(8000); await stopping;
    release(); await settle();
    expect(fixture.reads).toHaveLength(reads);
    expect(fixture.data.publicRouteBuses).toBeUndefined();
    expect(fixture.listeners.size).toBe(0);
  });
  it("rejects a dispatched transaction after leadership is revoked", async () => {
    let release!: () => void; fixture.gate = new Promise<void>(resolve => { release = resolve; });
    fixture.heldPath = "publicRouteBuses/route:route1"; fixture.holdTransaction = true;
    fixture.data.activeBuses = { bus1_route1: live() };
    const fence = start(); emit("child_changed", live()); await settle();
    fence.revoke(); release(); await settle();
    expect(fixture.data.publicRouteBuses).toBeUndefined();
  });
  it("reduces a change to its leaves, with null for a removed field and whole values where that is smaller", () => {
    const raw = { lat: 23, lng: 72, speed: 10, heading: 90, gpsHdop: 1.2, motionState: "moving", seq: 1, sampledAt: 1_800_000_000_000 };
    const before = { ...live(), driverId: "driver1", direction: "forward", atStopIndex: 2, rawLocation: raw, unobservedStopIndices: [1, 2] };
    const one = (change: Record<string, unknown>) => projectionLeafChanges("buses/k", before, { ...before, ...change });
    expect(one({ lat: 23.5 })).toEqual({ "buses/k/lat": 23.5 });
    expect(one({ rawLocation: { ...raw, lat: 23.5 } })).toEqual({ "buses/k/rawLocation/lat": 23.5 });
    // Most of the nested map changed: one replacement beats six full paths.
    const moved = { lat: 23.5, lng: 72.5, speed: 11, heading: 91, gpsHdop: 1.2, motionState: "moving", seq: 2, sampledAt: 1_800_000_001_000 };
    expect(one({ rawLocation: moved })).toEqual({ "buses/k/rawLocation": moved });
    expect(one({ unobservedStopIndices: [1, 2, 3] })).toEqual({ "buses/k/unobservedStopIndices": [1, 2, 3] });
    expect(one({ matchedLocation: { lat: 23.5 } })).toEqual({ "buses/k/matchedLocation": { lat: 23.5 } });
    const without = Object.fromEntries(Object.entries(before).filter(([key]) => key !== "atStopIndex" && key !== "rawLocation"));
    expect(projectionLeafChanges("buses/k", before, without)).toEqual({ "buses/k/atStopIndex": null, "buses/k/rawLocation": null });
    expect(projectionLeafChanges("buses/k", before, structuredClone(before))).toEqual({});
    expect(projectionLeafChanges("buses/k", null, before)).toEqual({ "buses/k": before });
    expect(projectionLeafChanges("buses/k", before, null)).toEqual({ "buses/k": null });
    // Nearly every field differs: the bus is replaced as one value.
    const other = { busId: "bus1", routeId: "route1", sessionId: "s9", deviceState: "offline", status: "idle", tripState: "completed", timestamp: 5, lat: 1, lng: 2 };
    expect(projectionLeafChanges("buses/k", before, other)).toEqual({ "buses/k": other });
  });
  it("publishes a position fix as only its changed leaves, stamped with its generation and the next revision", async () => {
    const raw = { lat: 23, lng: 72, speed: 10, heading: 90, gpsHdop: 1.2, motionState: "moving", seq: 1, sampledAt: 1_800_000_000_000 };
    const first = { ...live(), seq: 1, rawLocation: raw };
    start(7); await publish(first);
    expect(fixture.updates).toEqual([{ path: routePath, values: { _workerGeneration: 7, revision: 2, ["buses/" + node]: publicLiveBus(first) } }]);
    const moved = { ...first, lat: 23.001, seq: 2, rawLocation: { ...raw, lat: 23.001, seq: 2 } };
    await publish(moved);
    expect(fixture.updates.at(-1)).toEqual({ path: routePath, values: { _workerGeneration: 7, revision: 3,
      [`buses/${node}/lat`]: 23.001, [`buses/${node}/seq`]: 2, [`buses/${node}/rawLocation/lat`]: 23.001, [`buses/${node}/rawLocation/seq`]: 2 } });
    expect(route()).toEqual({ _workerGeneration: 7, revision: 3, buses: { [node]: publicLiveBus(moved) } });
    expect(getLiveBusProjectionStatus()).toMatchObject({ writeMode: "leaf", routeClaims: 1, leafWrites: 2, committed: 2, leafWriteDenials: 0 });
  });
  it("writes null for a field that left the public value and removes a bus that left the route", async () => {
    start(); await publish({ ...live(), atStop: { sessionId: "s1", index: 2 }, matchedLocation: { lat: 23, lng: 72 } });
    expect(route().buses[node]).toMatchObject({ atStopIndex: 2, matchedLocation: { lat: 23, lng: 72 } });
    await publish(live());
    expect(fixture.updates.at(-1)!.values).toEqual({ _workerGeneration: 1, revision: 3, [`buses/${node}/atStopIndex`]: null, [`buses/${node}/matchedLocation`]: null });
    expect(route().buses[node]).toEqual(publicLiveBus(live()));
    delete fixture.data.activeBuses.bus1_route1; emit("child_removed", live()); await settle();
    expect(fixture.updates.at(-1)!.values).toEqual({ _workerGeneration: 1, revision: 4, ["buses/" + node]: null });
    expect(route().buses).toEqual({});
  });
  it("has its leaf write denied once a successor claims the route, and never falls back to overwrite it", async () => {
    start(4); await publish(live("old"));
    // Generation 5 takes over the route and the catalog, then publishes its own state.
    // As claimRoute leaves it: a new generation, the revision unchanged, so only
    // the generation comparison can deny the former leader's next revision.
    Object.assign(route(), { _workerGeneration: 5, buses: { [node]: publicLiveBus(live("new")) } });
    const revision = route().revision;
    fixture.data.liveRouteCatalog._workerGeneration = 5;
    const writes = fixture.updates.length;
    const catalog = structuredClone(fixture.data.liveRouteCatalog);
    const catalogAttempts = (getLiveBusProjectionStatus() as unknown as Record<string, number>).catalogTransactionAttempts;
    await publish({ ...live("old"), lat: 99 });
    // The route is the successor's: this generation publishes no catalog either.
    expect(fixture.data.liveRouteCatalog).toEqual(catalog);
    expect((getLiveBusProjectionStatus() as unknown as Record<string, number>).catalogTransactionAttempts).toBe(catalogAttempts);
    expect(fixture.updates).toHaveLength(writes + 1);
    expect(fixture.updates.at(-1)!.values).toMatchObject({ _workerGeneration: 4, revision: revision + 1, [`buses/${node}/lat`]: 99 });
    expect(route()).toEqual({ _workerGeneration: 5, revision, buses: { [node]: publicLiveBus(live("new")) } });
    expect(getLiveBusProjectionStatus()).toMatchObject({ leafWriteDenials: 1, leafWriteFallbacks: 0, writeMode: "leaf" });
  });
  it("adopts a route only from a claim that committed, never from an abort", async () => {
    start(4); await publish(live());
    const claims = getLiveBusProjectionStatus() as unknown as Record<string, number>;
    // An erased bus without a revision change forces a denial and a fresh claim.
    delete route().buses[node];
    await publish({ ...live(), lat: 24 });
    const after = getLiveBusProjectionStatus() as unknown as Record<string, number>;
    // The claim wrote the unchanged node back rather than aborting, so it was confirmed.
    expect(after.routeClaims - claims.routeClaims).toBe(1);
    expect(route()).toMatchObject({ _workerGeneration: 4, buses: { [node]: publicLiveBus({ ...live(), lat: 24 }) } });
  });
  it("claims again and repairs the destination when it changed behind the leader's copy", async () => {
    start(4); await publish(live());
    // The bus was erased without a revision change: a leaf write would leave a partial record.
    delete route().buses[node];
    await publish({ ...live(), lat: 24 });
    expect(route().buses[node]).toEqual(publicLiveBus({ ...live(), lat: 24 }));
    // The revision moved without this leader: its next write must not land on the unknown state.
    route().revision += 3; route().buses[node].tripState = "completed";
    await publish({ ...live(), lat: 25 });
    expect(route().buses[node]).toEqual(publicLiveBus({ ...live(), lat: 25 }));
    expect(getLiveBusProjectionStatus()).toMatchObject({ leafWriteDenials: 2, leafWriteFallbacks: 0, routeClaims: 3, writeMode: "leaf" });
  });
  it.each([
    ["leaf", "its public bus"], ["leaf", "the whole route"],
    ["transaction", "its public bus"], ["transaction", "the whole route"],
  ])("%s mode restores a stationary bus on the first recovery pass after %s was erased", async (mode, erased) => {
    if (mode === "transaction") vi.stubEnv("LIVE_PROJECTION_WRITE_MODE", "transaction");
    start(4); await publish(live());
    // The startup pass ends with a claim; the next fix leaves the leader a copy confirmed after it.
    await vi.advanceTimersByTimeAsync(5000); await settle();
    const latest = { ...live(), lat: 24 }; await publish(latest);
    expect(route().buses[node]).toEqual(publicLiveBus(latest));
    // Erased without a revision change, while the bus sends nothing new: only recovery can restore it.
    if (erased === "the whole route") delete fixture.data.publicRouteBuses["route:route1"]; else delete route().buses[node];
    const passes = (getLiveBusProjectionStatus() as unknown as Record<string, number>).reconstructionReads;
    // The 60 s pass starts at 60 s and needs one 1 s tick per page; the next starts at 120 s.
    await vi.advanceTimersByTimeAsync(60_000); await settle();
    expect((getLiveBusProjectionStatus() as unknown as Record<string, number>).reconstructionReads - passes).toBe(1);
    expect(route()).toMatchObject({ _workerGeneration: 4, buses: { [node]: publicLiveBus(latest) } });
    expect(fixture.data.liveRouteCatalog.values["route:route1"]).toMatchObject({ active: 1 });
  });
  it("keeps publishing through the fenced transaction where rules do not grant the leaf writer, then probes again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fixture.denyLeafWrites = true; start(4, 1_000_000); await publish(live());
    expect(route().buses[node]).toEqual(publicLiveBus(live()));
    expect(getLiveBusProjectionStatus()).toMatchObject({ writeMode: "transaction-fallback", leafWriteAttempts: 2, leafWriteDenials: 2, leafWriteFallbacks: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    await publish({ ...live(), lat: 24 });
    expect(route().buses[node].lat).toBe(24);
    expect(getLiveBusProjectionStatus()).toMatchObject({ leafWriteAttempts: 2 });
    fixture.denyLeafWrites = false; await vi.advanceTimersByTimeAsync(5 * 60_000); await settle();
    await publish({ ...live(), lat: 25 });
    expect(route().buses[node].lat).toBe(25);
    expect(getLiveBusProjectionStatus()).toMatchObject({ writeMode: "leaf", leafWriteAttempts: 3, leafWriteFallbacks: 1 });
    warn.mockRestore();
  });
  it("does not mistake a route that moved under a confirmed claim for missing rules", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    start(4, 1_000_000); await publish(live());
    // Something else advances the stored revision just before each leaf write lands.
    fixture.beforeUpdate = path => { const stored = fixture.data.publicRouteBuses[path.split("/")[1]]; stored.revision += 1; };
    await publish({ ...live(), lat: 24 });
    fixture.beforeUpdate = null;
    expect(route().buses[node].lat).toBe(24);
    expect(getLiveBusProjectionStatus()).toMatchObject({ writeMode: "leaf", leafWriteDenials: 2, leafWriteDrifts: 1, leafWriteFallbacks: 0 });
    expect(warn).not.toHaveBeenCalled();
    // The next publication claims afresh and goes back to leaf writes.
    const leafWrites = (getLiveBusProjectionStatus() as unknown as Record<string, number>).leafWrites;
    await publish({ ...live(), lat: 25 });
    expect(route().buses[node].lat).toBe(25);
    expect((getLiveBusProjectionStatus() as unknown as Record<string, number>).leafWrites).toBe(leafWrites + 1);
    warn.mockRestore();
  });
  it("publishes by whole-route transaction only when LIVE_PROJECTION_WRITE_MODE=transaction", async () => {
    vi.stubEnv("LIVE_PROJECTION_WRITE_MODE", "transaction");
    start(4); await publish(live()); await publish({ ...live(), lat: 24 });
    expect(route()).toMatchObject({ _workerGeneration: 4, revision: 2, buses: { [node]: { lat: 24 } } });
    expect(fixture.updates).toHaveLength(0);
    expect(getLiveBusProjectionStatus()).toMatchObject({ writeMode: "transaction", committed: 2, leafWrites: 0 });
  });
  it("does not continue replay or admit work after a stalled page resolves during shutdown", async () => {
    let release!: () => void; fixture.gate = new Promise<void>(resolve => { release = resolve; });
    fixture.heldPath = "activeBuses"; fixture.data.activeBuses = { bus1_route1: live() };
    start(); await vi.advanceTimersByTimeAsync(1000);
    const stopping = stop!(); await vi.advanceTimersByTimeAsync(8000); await stopping;
    release(); await settle();
    expect(fixture.data.publicRouteBuses).toBeUndefined();
    expect(fixture.reads).toEqual([{ path: "activeBuses", limit: 25 }]);
  });
});

const counter = (name: string) => (getLiveBusProjectionStatus() as unknown as Record<string, number>)[name];
const match = (seq: number, at: number, extra: Record<string, unknown> = {}) => ({ lat: 23.001, lng: 72.001, segmentIndex: 2, segmentFraction: 0.5, alongRouteDistanceM: 120, distanceToRouteM: 3, matchConfidence: 0.9, seq, sampledAt: at, routeVersion: 7, ...extra });
/** A moving on-route bus whose newest fix has `seq`; the match is for `matchedSeq`. */
const onRoute = (seq: number, matchedSeq = seq - 1, extra: Record<string, unknown> = {}) => {
  const at = 1_800_000_000_000 + seq * 1000;
  return { ...live(), timestamp: at, seq, receivedAt: at + 50, backendReceivedAt: at + 40, routeState: "ON_ROUTE", direction: "forward", routeDirection: "forward", routeVersion: 7,
    motionState: "moving", mapMatchSeq: matchedSeq, mapMatchSampledAt: 1_800_000_000_000 + matchedSeq * 1000, matchedLocation: match(matchedSeq, 1_800_000_000_000 + matchedSeq * 1000), ...extra };
};
const publications = () => fixture.updates.filter(update => Object.keys(update.values).some(key => key.startsWith("buses/")));
describe("packed public format and the one-publication gate", () => {
  it("publishes today's record when LIVE_PROJECTION_PUBLIC_FORMAT is unset", async () => {
    start(); await publish(onRoute(5, 5));
    expect(route().buses[node]).toMatchObject({ lat: 23, lng: 72, seq: 5 });
    expect(route().buses[node]).not.toHaveProperty("f");
    expect(fixture.data.clientProjectionStatus.public.schemaVersion).toBe(1);
  });
  it("publishes slow leaves plus one packed leaf f when the format is packed, and schemaVersion 2", async () => {
    vi.stubEnv("LIVE_PROJECTION_PUBLIC_FORMAT", "packed");
    start(); await publish(onRoute(5, 5)); await vi.advanceTimersByTimeAsync(1000);
    const bus = route().buses[node];
    expect(bus.f).toMatch(/^2;/);
    expect(bus).toMatchObject({ busId: "bus1", routeId: "route1", status: "active", tripState: "in_service", routeVersion: 7, motionState: "moving" });
    for (const gone of ["lat", "lng", "timestamp", "seq", "rawLocation", "matchedLocation", "mapMatchSeq", "backendReceivedAt"]) expect(bus).not.toHaveProperty(gone);
    expect(fixture.data.clientProjectionStatus.public.schemaVersion).toBe(2);
    expect(routeAvailability({ [node]: bus }, 1_800_000_005_000)).toMatchObject({ active: 1 });
  });
  it("publishes both the full record and f when the format is dual, with schemaVersion 1", async () => {
    vi.stubEnv("LIVE_PROJECTION_PUBLIC_FORMAT", "dual");
    start(); await publish(onRoute(5, 5)); await vi.advanceTimersByTimeAsync(1000);
    expect(route().buses[node]).toMatchObject({ lat: 23, seq: 5, f: expect.stringMatching(/^2;/) });
    expect(fixture.data.clientProjectionStatus.public.schemaVersion).toBe(1);
  });
  it("falls back to the full record for a bus whose fix cannot be packed", async () => {
    vi.stubEnv("LIVE_PROJECTION_PUBLIC_FORMAT", "packed");
    start(); await publish(onRoute(5, 5, { motionState: "moving", rawLocation: { lat: 23, lng: 72, motionState: "has space" } }));
    expect(route().buses[node]).toMatchObject({ lat: 23 });
    expect(route().buses[node]).not.toHaveProperty("f");
  });
  it("parses the two flags: unknown format is full, unset gate is 400 ms, zero turns it off, large values stop at 2000", () => {
    expect([undefined, "", "PACKED", " dual ", "nonsense"].map(parsePublicFormat)).toEqual(["full", "full", "packed", "dual", "full"]);
    expect([undefined, "", "0", "250", "-5", "abc", "99999"].map(parseGateMs)).toEqual([400, 400, 0, 250, 400, 400, 2000]);
  });
  it("holds a raw publication only while the app would hold the marker", () => {
    expect(gateWouldHold(onRoute(5))).toBe(true);
    expect(gateWouldHold(onRoute(5, 5))).toBe(false);
    expect(gateWouldHold(onRoute(5, 4, { routeState: "POSSIBLE_OFF_ROUTE" }))).toBe(true);
    // The last match may be for the previous fix or the one before; after that the app shows the raw position.
    expect(gateWouldHold(onRoute(5, 3))).toBe(true);
    expect(gateWouldHold(onRoute(5, 2))).toBe(false);
    for (const [name, change] of Object.entries({ offRoute: { routeState: "OFF_ROUTE" }, rerouting: { routeState: "REROUTING" }, noRouteState: { routeState: undefined },
      directionPending: { direction: "pending" }, directionDiffers: { routeDirection: "reverse" }, offline: { deviceState: "offline" }, uncertain: { motionState: "uncertain" },
      completed: { tripState: "completed" }, paused: { status: "paused" }, otherRouteVersion: { routeVersion: 8 }, noMatch: { matchedLocation: undefined },
      lowConfidence: { matchedLocation: match(4, 1_800_000_004_000, { matchConfidence: 0.3 }) }, staleMatch: { matchedLocation: match(1, 1_799_999_940_000), mapMatchSeq: 1 } })) {
      expect([name, gateWouldHold({ ...onRoute(5), ...change })]).toEqual([name, false]);
    }
  });
  it("holds a stopped-heartbeat fix whose last match is 3 s old, but not a stale or reconnected one", () => {
    // A 3 s stopped heartbeat: the previous fix and its match are 3 s (plus jitter) before this one.
    const stopped = (seq: number, matchedSeq: number, matchAgeMs: number) => {
      const at = 1_800_000_000_000 + 60_000, matchedAt = at - matchAgeMs;
      return { ...onRoute(seq, matchedSeq), motionState: "stopped", timestamp: at, receivedAt: at + 50, backendReceivedAt: at + 40,
        mapMatchSampledAt: matchedAt, matchedLocation: match(matchedSeq, matchedAt) };
    };
    for (const ageMs of [2_600, 3_000, 3_400, 3_900]) expect([ageMs, gateWouldHold(stopped(5, 4, ageMs))]).toEqual([ageMs, true]);
    // One stopped fix lost on the way: the app is waiting for the first fix after its last match.
    expect(gateWouldHold(stopped(5, 3, 6_200))).toBe(true);
    // Stale: three fixes without a match, the app already shows the raw position.
    expect(gateWouldHold(stopped(5, 2, 9_300))).toBe(false);
    // Reconnected after the app's signal-lost time: the app shows the raw position at once.
    expect(gateWouldHold(stopped(5, 4, 30_001))).toBe(false);
    expect(gateWouldHold(stopped(5, 4, 30_000))).toBe(true);
  });
  it("publishes once per fix: the raw fix is held and the match releases it", async () => {
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    fixture.data.activeBuses.bus1_route1 = onRoute(5); emit("child_changed", onRoute(5)); await settle();
    expect(publications()).toHaveLength(before);
    expect(counter("gateHeld")).toBe(1);
    await vi.advanceTimersByTimeAsync(150);
    fixture.data.activeBuses.bus1_route1 = onRoute(5, 5); emit("child_changed", onRoute(5, 5)); await settle();
    expect(publications()).toHaveLength(before + 1);
    expect(route().buses[node]).toMatchObject({ seq: 5, mapMatchSeq: 5 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(publications()).toHaveLength(before + 1);
    expect(counter("gateReleasedByMatch")).toBe(1);
    expect(counter("gateTimeouts")).toBe(0);
  });
  it("releases the held fix at the cap when no match arrives", async () => {
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    fixture.data.activeBuses.bus1_route1 = onRoute(5); emit("child_changed", onRoute(5)); await settle();
    await vi.advanceTimersByTimeAsync(399); expect(publications()).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(2); expect(publications()).toHaveLength(before + 1);
    expect(route().buses[node]).toMatchObject({ seq: 5, mapMatchSeq: 4 });
    expect(counter("gateTimeouts")).toBe(1);
  });
  it("honors LIVE_PROJECTION_GATE_MS and publishes at once when it is 0", async () => {
    vi.stubEnv("LIVE_PROJECTION_GATE_MS", "0");
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    await publish(onRoute(5));
    expect(publications()).toHaveLength(before + 1);
    expect(counter("gateHeld")).toBe(0);
  });
  it("releases a held fix at once when a newer fix arrives, without holding the newer one", async () => {
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    await publish(onRoute(5));
    await vi.advanceTimersByTimeAsync(100);
    await publish(onRoute(6));
    expect(publications()).toHaveLength(before + 1);
    expect(route().buses[node]).toMatchObject({ seq: 6 });
    expect(counter("gateReleasedByNewer")).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(publications()).toHaveLength(before + 1);
  });
  it("releases a held fix at once on a lifecycle change", async () => {
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    await publish(onRoute(5));
    await publish(onRoute(5, 4, { tripState: "completed" }));
    expect(publications()).toHaveLength(before + 1);
    expect(route().buses[node]).toMatchObject({ tripState: "completed" });
    expect(counter("gateReleasedByChange")).toBe(1);
  });
  it("never holds an off-route fix", async () => {
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    await publish(onRoute(5, 4, { routeState: "OFF_ROUTE" }));
    expect(publications()).toHaveLength(before + 1);
    expect(counter("gateHeld")).toBe(0);
  });
  it("ignores a change outside the public record while a fix is held", async () => {
    start(); await publish(onRoute(4, 4));
    const before = publications().length;
    await publish(onRoute(5));
    await publish({ ...onRoute(5), privateRetryState: 3 });
    expect(publications()).toHaveLength(before);
    expect(counter("gateReleasedByChange")).toBe(0);
    await vi.advanceTimersByTimeAsync(401);
    expect(publications()).toHaveLength(before + 1);
  });
  it("drops a held fix when its bus is removed or retired, and clears timers on stop", async () => {
    start(); await publish(onRoute(4, 4));
    await publish(onRoute(5));
    fixture.listeners.get("child_removed")?.({ key: "bus1_route1", val: () => onRoute(5) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(counter("gateTimeouts")).toBe(0);
    await publish(onRoute(6, 5));
    await stop!(); stop = undefined;
    const before = publications().length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(publications()).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("inline publication of a committed fix", () => {
  const inline = (fence: WorkerFence | null) => {
    const publisher = getInlinePublisher()!; const call = () => publisher.publish("bus1_route1", "route1");
    return fence ? fence.run(call) : call();
  };
  it("publishes the fix in one packed write under the fence, and the listener's later pass writes nothing more", async () => {
    vi.stubEnv("LIVE_PROJECTION_PUBLIC_FORMAT", "packed");
    const fence = start(); fixture.data.activeBuses = { bus1_route1: onRoute(5, 5) };
    expect(await inline(fence)).toBe(true);
    expect(publications()).toHaveLength(1);
    expect(route().buses[node].f).toMatch(/^2;/);
    expect(fixture.updates[0].values._workerGeneration).toBe(1);
    emit("child_changed", onRoute(5, 5)); await settle();
    expect(publications()).toHaveLength(1);
  });
  it("writes nothing without the worker's fence", async () => {
    start(); fixture.data.activeBuses = { bus1_route1: onRoute(5, 5) };
    expect(await inline(null)).toBe(false);
    expect(fixture.updates).toHaveLength(0);
    expect(fixture.data.publicRouteBuses).toBeUndefined();
  });
  it("writes nothing under another generation's fence", async () => {
    start(2); fixture.data.activeBuses = { bus1_route1: onRoute(5, 5) };
    expect(await new WorkerFence("other", 1, performance.now() + 10_000).run(() => getInlinePublisher()!.publish("bus1_route1", "route1"))).toBe(false);
    expect(fixture.data.publicRouteBuses).toBeUndefined();
  });
  it("reports a publication refused because a successor owns the route as not published, and does not overwrite it", async () => {
    fixture.data.publicRouteBuses = { "route:route1": { _workerGeneration: 10, revision: 5, buses: { [node]: live("new") } } };
    fixture.data.liveRouteCatalog = { _workerGeneration: 10, values: { "route:route1": { active: 1, available: 0, freshestAt: 0 } } };
    const fence = start(9); fixture.data.activeBuses = { bus1_route1: live("old") };
    expect(await inline(fence)).toBe(false);
    expect(route().buses[node].sessionId).toBe("new"); expect(route().revision).toBe(5);
  });
  it("keeps the revision lineage across inline and listener publications on one route", async () => {
    const fence = start(); fixture.data.activeBuses = { bus1_route1: onRoute(5, 5) };
    expect(await inline(fence)).toBe(true); expect(route().revision).toBe(2);
    fixture.data.activeBuses = { bus1_route1: onRoute(6, 6) }; emit("child_changed", onRoute(6, 6)); await settle();
    expect(route().revision).toBe(3);
    fixture.data.activeBuses = { bus1_route1: onRoute(7, 7) };
    expect(await inline(fence)).toBe(true); expect(route().revision).toBe(4);
    expect(route().buses[node].seq).toBe(7);
  });
  it("stops publishing inline once the projection stops", async () => {
    const fence = start(); fixture.data.activeBuses = { bus1_route1: onRoute(5, 5) };
    await stop!(); stop = undefined;
    expect(getInlinePublisher()).toBeNull();
    expect(fixture.updates).toHaveLength(0); expect(fence).toBeDefined();
  });
});
describe("route catalog prune (issue #577, D6)", () => {
  const empty = { active: 0, available: 0, freshestAt: 0, activeReceipts: [], availableReceipts: [], inServiceReceipts: [] };
  const bus = (busId: string, routeId: string, change: Record<string, unknown> = {}) => ({ ...live(), busId, routeId, ...change });
  const emitBus = (event: string, key: string, value: any) => fixture.listeners.get(event)?.({ key, val: () => value });
  it("prunes a deleted route five minutes after start and then hourly, keeping routes that exist or still run a bus", async () => {
    fixture.routes = new Set(["route1"]);
    fixture.data.activeBuses = { bus1_route1: live(), bus3_running: bus("bus3", "running") };
    fixture.data.liveRouteCatalog = { values: { "route:route1": empty, "route:gone": empty, "route:running": empty },
      revisions: { "route:route1": 1, "route:gone": 4, "route:running": 1 }, generations: { "route:route1": 1, "route:gone": 1, "route:running": 1 } };
    fixture.data.publicRouteBuses = { "route:gone": { buses: {}, revision: 4, _workerGeneration: 1 } };
    // The fence must outlive the fake clock.
    start(1, 3 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000);
    expect(fixture.data.liveRouteCatalog.values).toHaveProperty("route:gone");
    await vi.advanceTimersByTimeAsync(1_000); await settle();
    const catalog = fixture.data.liveRouteCatalog;
    for (const map of [catalog.values, catalog.revisions, catalog.generations]) {
      expect(map).not.toHaveProperty("route:gone");
      expect(map).toHaveProperty("route:route1");
      // No Firestore document, but a bus still runs on it.
      expect(map).toHaveProperty("route:running");
    }
    expect(fixture.data.publicRouteBuses["route:gone"] ?? null).toBeNull();
    // A route deleted later is pruned on the hourly run (an hour after start), not before.
    fixture.data.liveRouteCatalog.values["route:later"] = empty;
    await vi.advanceTimersByTimeAsync(55 * 60_000 - 1_000);
    expect(fixture.data.liveRouteCatalog.values).toHaveProperty("route:later");
    await vi.advanceTimersByTimeAsync(1_000); await settle();
    expect(fixture.data.liveRouteCatalog.values).not.toHaveProperty("route:later");
  });
  it("registers a pruned route afresh when a route with the same ID gets a bus again", async () => {
    fixture.data.activeBuses = { bus2_gone: bus("bus2", "gone") };
    start(1, 3 * 60 * 60_000); emitBus("child_changed", "bus2_gone", fixture.data.activeBuses.bus2_gone); await settle();
    expect(fixture.data.liveRouteCatalog.values).toHaveProperty("route:gone");
    delete fixture.data.activeBuses.bus2_gone; emitBus("child_removed", "bus2_gone", bus("bus2", "gone")); await settle();
    expect(fixture.data.publicRouteBuses["route:gone"].buses).toEqual({});
    await vi.advanceTimersByTimeAsync(5 * 60_000); await settle();
    expect(fixture.data.liveRouteCatalog.values).not.toHaveProperty("route:gone");
    // The route is created again and an offline bus appears: its availability
    // equals the last one published, so only a fresh registration lists it.
    fixture.routes.add("gone");
    const offline = bus("bus2", "gone", { deviceState: "offline", sessionId: undefined, status: "offline", tripState: undefined });
    fixture.data.activeBuses = { bus2_gone: offline };
    emitBus("child_changed", "bus2_gone", offline); await settle();
    expect(fixture.data.liveRouteCatalog.values["route:gone"]).toEqual(empty);
    expect(fixture.data.publicRouteBuses["route:gone"].buses).toHaveProperty("node:bus2_gone");
    // Recovery covers the registered route again.
    fixture.reads = [];
    await vi.advanceTimersByTimeAsync(61_000); await settle();
    expect(fixture.reads.map(read => read.path)).toContain("liveRouteCatalog/revisions/route:gone");
  });

  // Staging, 2026-12-12: the prune logged a deleted QA route as pruned, and a
  // recovery pass that had listed it restored its node and catalog entry
  // seconds later. The two interleavings below each brought the route back.
  const deletedRoute = () => {
    fixture.data.liveRouteCatalog = { values: { "route:gone": empty }, revisions: { "route:gone": 4 }, generations: { "route:gone": 1 } };
    fixture.data.publicRouteBuses = { "route:gone": { buses: {}, revision: 4, _workerGeneration: 1 } };
  };
  const expectGone = () => {
    const catalog = fixture.data.liveRouteCatalog;
    for (const map of [catalog.values, catalog.revisions, catalog.generations]) expect(map ?? {}).not.toHaveProperty("route:gone");
    expect(fixture.data.publicRouteBuses?.["route:gone"] ?? null).toBeNull();
  };
  it("does not restore a deleted route that a recovery pass was reading when the prune ran", async () => {
    deletedRoute();
    // The startup pass lists the route, then waits on its lineage read through the prune.
    let release!: () => void;
    fixture.gate = new Promise<void>(resolve => { release = resolve; });
    fixture.heldPath = "liveRouteCatalog/revisions/route:gone";
    start(1, 3 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000); await settle();
    release(); await settle();
    await vi.advanceTimersByTimeAsync(2_000); await settle();
    expectGone();
    // Later passes leave it gone.
    await vi.advanceTimersByTimeAsync(3 * 60_000); await settle();
    expectGone();
  });
  it("does not restore a deleted route that a recovery pass listed while the prune was removing it", async () => {
    deletedRoute();
    start(1, 3 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000); await settle();
    expect(fixture.data.liveRouteCatalog.values).toHaveProperty("route:gone");
    // The prune holds the route's node; the pass a second later lists the route.
    let release!: () => void;
    fixture.gate = new Promise<void>(resolve => { release = resolve; });
    fixture.heldPath = "publicRouteBuses/route:gone"; fixture.holdTransaction = true; fixture.reads = [];
    await vi.advanceTimersByTimeAsync(3_000); await settle();
    expect(fixture.reads.some(read => read.path === "liveRouteCatalog/values" && read.limit === 1)).toBe(true);
    release(); await settle();
    await vi.advanceTimersByTimeAsync(2_000); await settle();
    expectGone();
    await vi.advanceTimersByTimeAsync(3 * 60_000); await settle();
    expectGone();
  });
});

// #662: the automatic return after a ride is admin-only. It is published for
// admins under `adminBuses` (admin-read only in database.rules.json), never
// under the passengers' `buses`, and never counted in the route catalog.
describe("admin-only return projection (#662)", () => {
  const adminOnly = (extra: Record<string, unknown> = {}) => ({ ...live("return"), direction: "reverse", adminOnlyReturn: true, ...extra });
  const adminRecord = (value: Record<string, unknown>) => ({ ...publicLiveBus({ ...value, adminOnlyReturn: false }), adminOnlyReturn: true });
  it("publishes an admin-only return under adminBuses for admins, never under buses or in the catalog", async () => {
    start(); await publish(adminOnly());
    expect(route().adminBuses[node]).toEqual(adminRecord(adminOnly()));
    expect(route().buses?.[node]).toBeUndefined();
    expect(fixture.data.liveRouteCatalog.values["route:route1"]).toMatchObject({ active: 0, available: 0 });
  });
  it("keeps a silent admin-only return out of the catalog's in-service receipts", async () => {
    start(); await publish(adminOnly({ deviceState: "offline", timestamp: Date.now() - 600_000 }));
    expect(fixture.data.liveRouteCatalog.values["route:route1"]).toMatchObject({ active: 0, available: 0 });
    expect(fixture.data.liveRouteCatalog.values["route:route1"].inServiceReceipts ?? []).toEqual([]);
  });
  it("moves the bus between buses and adminBuses in one write as rides change, and keeps the catalog to passenger rides", async () => {
    start(); await publish(live("s1"));
    expect(route().buses[node].sessionId).toBe("s1");
    await publish(adminOnly());
    expect(fixture.updates.at(-1)!.values).toEqual({ _workerGeneration: 1, revision: 3,
      [`buses/${node}`]: null, [`adminBuses/${node}`]: adminRecord(adminOnly()) });
    expect(route().buses[node]).toBeUndefined();
    expect(fixture.data.liveRouteCatalog.values["route:route1"].active).toBe(0);
    // The return completes at the first stop and the next passenger service starts.
    await publish(live("next"));
    expect(fixture.updates.at(-1)!.values).toEqual({ _workerGeneration: 1, revision: 4,
      [`adminBuses/${node}`]: null, [`buses/${node}`]: publicLiveBus(live("next")) });
    expect(route().adminBuses?.[node]).toBeUndefined();
    expect(fixture.data.liveRouteCatalog.values["route:route1"].active).toBe(1);
  });
  it("removes an admin-only bus from adminBuses when its node is retired or removed", async () => {
    start(); await publish(adminOnly());
    await publish({ ...adminOnly(), status: undefined, sessionId: undefined, deviceState: "offline", retiredAssignmentRevision: 2 });
    expect(route().adminBuses?.[node]).toBeUndefined();
    await publish(adminOnly({ sessionId: "return-2" }));
    expect(route().adminBuses[node].sessionId).toBe("return-2");
    delete fixture.data.activeBuses.bus1_route1; emit("child_removed", adminOnly({ sessionId: "return-2" })); await settle();
    expect(route().adminBuses?.[node]).toBeUndefined();
    expect(route().buses?.[node]).toBeUndefined();
  });
  it("publishes the admin-only record in the configured packed format", async () => {
    vi.stubEnv("LIVE_PROJECTION_PUBLIC_FORMAT", "packed");
    start(); await publish(adminOnly({ seq: 5 }));
    expect(route().adminBuses[node]).toMatchObject({ busId: "bus1", routeId: "route1", adminOnlyReturn: true, f: expect.stringMatching(/^2;/) });
    expect(route().adminBuses[node]).not.toHaveProperty("lat");
  });
  it("moves the bus the same way through whole-route transactions", async () => {
    vi.stubEnv("LIVE_PROJECTION_WRITE_MODE", "transaction");
    start(4); await publish(live("s1")); await publish(adminOnly());
    expect(route()).toMatchObject({ _workerGeneration: 4, adminBuses: { [node]: adminRecord(adminOnly()) } });
    expect(route().buses?.[node]).toBeUndefined();
    await publish(live("next"));
    expect(route().adminBuses?.[node]).toBeUndefined();
    expect(route().buses[node].sessionId).toBe("next");
    expect(fixture.updates).toHaveLength(0);
  });
  it("recovery removes an orphaned adminBuses entry", async () => {
    start(4); await publish(adminOnly());
    await vi.advanceTimersByTimeAsync(5000); await settle();
    expect(route().adminBuses[node].sessionId).toBe("return");
    // The source node went away without a removal event reaching this leader.
    delete fixture.data.activeBuses.bus1_route1;
    await vi.advanceTimersByTimeAsync(65_000); await settle();
    expect(route().adminBuses?.[node]).toBeUndefined();
  });
  it("reaches ready while an admin-only return keeps reporting, without rescanning activeBuses on every fix", async () => {
    let seq = 0;
    const fix = (motionState: string) => adminOnly({ seq: ++seq, timestamp: Date.now(), motionState });
    fixture.data.activeBuses = { bus1_route1: fix("moving") };
    // The previous leader published the forward ride, and a second route is listed:
    // a startup pass pages activeBuses, then each listed route, over at least four 1 s ticks.
    const empty = { active: 0, available: 0, freshestAt: 0, activeReceipts: [], availableReceipts: [] };
    fixture.data.liveRouteCatalog = { _workerGeneration: 1, values: { "route:route1": empty, "route:route2": empty },
      revisions: { "route:route1": 3, "route:route2": 1 }, generations: { "route:route1": 1, "route:route2": 1 } };
    fixture.data.publicRouteBuses = { "route:route1": { _workerGeneration: 1, revision: 3, buses: { [node]: publicLiveBus(live("s1")) } },
      "route:route2": { _workerGeneration: 1, revision: 1, buses: {} } };
    start(2, 10 * 60_000);
    // 1 Hz while moving, then the parked tracker's ~3 s heartbeat; all inside the first 60 s recovery interval.
    for (let second = 0; second < 20; second++) { await publish(fix("moving")); await vi.advanceTimersByTimeAsync(1000); }
    for (let beat = 0; beat < 10; beat++) { await publish(fix("stopped")); await vi.advanceTimersByTimeAsync(3000); }
    expect(fixture.data.clientProjectionStatus.public.ready).toBe(true);
    // Only the startup pass pages activeBuses.
    expect(fixture.reads.filter(read => read.path === "activeBuses")).toHaveLength(1);
    expect(route().adminBuses[node]).toMatchObject({ seq, motionState: "stopped", adminOnlyReturn: true });
  });
});
