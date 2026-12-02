import { describe, expect, it, vi } from "vitest";
vi.mock("../lib/firebaseAdmin", () => ({ db: {}, rtdb: {} }));
import { runStaleLiveNodeRetirement, STALE_LIVE_NODE_GRACE_MS } from "./abandonedRideReconciler";

const now = 1_800_000_000_000;
const MIN = 60_000;
const liveNode = (sessionId: string, extra: Record<string, unknown> = {}) => ({
  status: "active", tripState: "in_service", sessionId, busId: "bus", routeId: "route",
  deviceState: "online", lat: 23, lng: 72, timestamp: now - 3 * 60 * MIN, ...extra,
});

function harness(nodes: Record<string, any>, sessions: Record<string, any>) {
  const reads = { root: 0, session: 0, transactions: 0, sessionIds: [] as string[] };
  const store = { nodes: structuredClone(nodes) };
  const firestore: any = { collection: (name: string) => ({ doc: (id: string) => ({ get: async () => {
    if (name === "ride_sessions") { reads.session++; reads.sessionIds.push(id); }
    const data = name === "ride_sessions" ? sessions[id] : undefined;
    return { exists: data !== undefined, data: () => data };
  } }) }) };
  const realtimeDatabase: any = { ref: (path: string) => {
    if (path === "activeBuses") return { once: async () => { reads.root++; return { val: () => store.nodes }; } };
    const key = path.slice("activeBuses/".length);
    return { transaction: async (update: (value: any) => any) => {
      reads.transactions++;
      const next = update(store.nodes[key] ?? null);
      if (next === undefined) return { committed: false, snapshot: { val: () => store.nodes[key] ?? null } };
      if (next === null) delete store.nodes[key]; else store.nodes[key] = next;
      return { committed: true, snapshot: { val: () => store.nodes[key] ?? null } };
    } };
  } };
  return { firestore, realtimeDatabase, reads, store };
}
const run = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) =>
  runStaleLiveNodeRetirement({ firestore: h.firestore, realtimeDatabase: h.realtimeDatabase, now, ...extra });

describe("stale live node retirement", () => {
  it.each(["interrupted", "completed", "failed"])("retires a node whose session is %s after the 10 minute grace", async status => {
    const h = harness({ Bus01_route_01: liveNode("s1") }, { s1: { status, endTime: now - 11 * MIN } });
    const summary = await run(h);
    expect(summary.liveNodeKeysRetired).toEqual(["Bus01_route_01"]);
    expect(h.store.nodes.Bus01_route_01).toMatchObject({ status: "offline", serviceSetupPending: false });
    expect(h.store.nodes.Bus01_route_01).not.toHaveProperty("sessionId");
    expect(h.store.nodes.Bus01_route_01).not.toHaveProperty("tripState");
  });

  // Cleanup without an operator pause must not hold the bus paused
  // (automaticServiceAdmission.ts); only End ride early pauses.
  it("pauses automatic service only for a session an operator ended early", async () => {
    const h = harness({
      manual: liveNode("s1", { automaticServicePaused: false, automaticServiceState: null }),
      abandoned: liveNode("s2", { automaticServicePaused: false, automaticServiceState: null }),
      completed: liveNode("s3", { automaticServicePaused: false, automaticServiceState: null }),
      missing: liveNode("s4", { automaticServicePaused: false, automaticServiceState: null }),
    }, {
      s1: { status: "interrupted", interruptionReason: "manual_end_early", endTime: now - 20 * MIN },
      s2: { status: "interrupted", interruptionReason: "abandoned_session_timeout", endTime: now - 20 * MIN },
      s3: { status: "completed", endTime: now - 20 * MIN },
    });
    expect((await run(h)).liveNodeKeysRetired).toEqual(["abandoned", "completed", "manual", "missing"]);
    expect(h.store.nodes.manual).toMatchObject({ status: "offline", automaticServicePaused: true, automaticServiceState: "paused" });
    for (const key of ["abandoned", "completed", "missing"]) {
      expect(h.store.nodes[key], key).toMatchObject({ status: "offline", automaticServicePaused: false, automaticServiceState: null });
    }
  });

  it("keeps an existing operator pause when a cleanup retirement does not pause", async () => {
    const h = harness({ n1: liveNode("s1", { automaticServicePaused: true }) }, { s1: { status: "failed", updatedAt: now - 20 * MIN } });
    expect((await run(h)).liveNodeKeysRetired).toEqual(["n1"]);
    expect(h.store.nodes.n1).toMatchObject({ status: "offline", automaticServicePaused: true });
  });

  it("does not report a node that was deleted between the read and the write", async () => {
    const h = harness({ n1: liveNode("s1") }, { s1: { status: "interrupted", endTime: now - 20 * MIN } });
    const original = h.realtimeDatabase.ref;
    h.realtimeDatabase.ref = (path: string) => {
      const ref = original(path);
      return path === "activeBuses" ? ref : { transaction: async (update: any) => { delete h.store.nodes.n1; return ref.transaction(update); } };
    };
    const summary = await run(h);
    expect(h.reads.transactions).toBe(1);
    expect(summary.liveNodeKeysRetired).toEqual([]);
    expect(h.store.nodes).not.toHaveProperty("n1");
  });

  it("retires a node whose session document is missing once its last activity is older than the grace", async () => {
    const h = harness({ n1: liveNode("gone") }, {});
    expect((await run(h)).liveNodeKeysRetired).toEqual(["n1"]);
  });

  it("keeps a missing-session node that is still reporting inside the grace", async () => {
    const h = harness({ n1: liveNode("gone", { timestamp: now - 2 * MIN }) }, {});
    expect((await run(h)).liveNodeKeysRetired).toEqual([]);
    expect(h.store.nodes.n1.sessionId).toBe("gone");
  });

  it("never retires inside the grace window, and does at the boundary", async () => {
    const inside = harness({ n1: liveNode("s1") }, { s1: { status: "interrupted", endTime: now - STALE_LIVE_NODE_GRACE_MS + 1 } });
    expect((await run(inside)).liveNodeKeysRetired).toEqual([]);
    expect(inside.reads.transactions).toBe(0);
    const edge = harness({ n1: liveNode("s1") }, { s1: { status: "interrupted", endTime: now - STALE_LIVE_NODE_GRACE_MS } });
    expect((await run(edge)).liveNodeKeysRetired).toEqual(["n1"]);
  });

  it.each(["pending", "armed", "active"])("never retires a live %s ride, however old", async status => {
    const h = harness({ n1: liveNode("s1") }, { s1: { status, updatedAt: now - 48 * 60 * MIN } });
    expect((await run(h)).liveNodeKeysRetired).toEqual([]);
    expect(h.store.nodes.n1.sessionId).toBe("s1");
    expect(h.reads.transactions).toBe(0);
  });

  it("skips nodes that are already offline, completed or carry no session without reading sessions", async () => {
    const h = harness({
      a: { status: "offline", timestamp: 1 }, b: liveNode("s1", { tripState: "completed" }),
      c: { status: "active", timestamp: 1 },
    }, {});
    const summary = await run(h);
    expect(summary).toMatchObject({ nodesRead: 3, sessionsChecked: 0, liveNodeKeysRetired: [] });
  });

  it("does not retire a replacement session that took the key after the read", async () => {
    const h = harness({ n1: liveNode("old") }, { old: { status: "interrupted", endTime: now - 20 * MIN } });
    const original = h.realtimeDatabase.ref;
    h.realtimeDatabase.ref = (path: string) => {
      const ref = original(path);
      return path === "activeBuses" ? ref : { transaction: async (update: any) => { h.store.nodes.n1 = liveNode("new"); return ref.transaction(update); } };
    };
    expect((await run(h)).liveNodeKeysRetired).toEqual([]);
    expect(h.store.nodes.n1.sessionId).toBe("new");
  });

  it("is idempotent: a second pass finds nothing to do and reads no sessions", async () => {
    const h = harness({ n1: liveNode("s1") }, { s1: { status: "interrupted", endTime: now - 20 * MIN } });
    expect((await run(h)).liveNodeKeysRetired).toEqual(["n1"]);
    const second = await run(h);
    expect(second.liveNodeKeysRetired).toEqual([]);
    expect(second.sessionsChecked).toBe(0);
    expect(h.reads.root).toBe(2);
  });

  it("bounds cost to one root read and the configured number of session reads", async () => {
    const nodes: Record<string, any> = {}; const sessions: Record<string, any> = {};
    for (let index = 0; index < 500; index++) {
      nodes[`bus_${index}_route`] = liveNode(`s${index}`);
      sessions[`s${index}`] = { status: "interrupted", endTime: now - 20 * MIN };
    }
    const h = harness(nodes, sessions);
    const summary = await run(h);
    expect(h.reads.root).toBe(1);
    expect(h.reads.session).toBe(200);
    expect(summary).toMatchObject({ sessionsChecked: 200, deferred: 300 });
    expect(summary.liveNodeKeysRetired).toHaveLength(200);
  });

  it("rotates past the previous pass, so more running rides than the cap are all checked in turn", async () => {
    const nodes: Record<string, any> = {}; const sessions: Record<string, any> = {};
    // Running rides are never retired, so without rotation the same first 200 would be read every hour.
    for (let index = 0; index < 250; index++) {
      const key = `bus_${String(index).padStart(3, "0")}_route`;
      nodes[key] = liveNode(`s${index}`);
      sessions[`s${index}`] = { status: "active", updatedAt: now };
    }
    const h = harness(nodes, sessions);
    const first = await run(h);
    expect(first).toMatchObject({ sessionsChecked: 200, deferred: 50, nextResumeAfter: "bus_199_route" });
    const second = await run(h, { resumeAfter: first.nextResumeAfter });
    expect(second).toMatchObject({ sessionsChecked: 200, deferred: 50, nextResumeAfter: "bus_149_route" });
    expect(h.reads.sessionIds.slice(200, 250).sort()).toEqual(Array.from({ length: 50 }, (_, index) => `s${index + 200}`).sort());
    expect(new Set(h.reads.sessionIds).size).toBe(250);
    // A key past every candidate (for example a node that was removed) wraps to the start.
    const wrapped = await run(h, { resumeAfter: "zzz" });
    expect(wrapped.nextResumeAfter).toBe("bus_199_route");
    // With everything inside the cap, no rotation state is kept.
    const small = harness({ a: liveNode("x") }, { x: { status: "active", updatedAt: now } });
    expect((await run(small, { resumeAfter: "a" })).nextResumeAfter).toBeNull();
    expect(small.reads.session).toBe(1);
  });

  it("writes nothing in a dry run but reports the key", async () => {
    const h = harness({ n1: liveNode("s1") }, { s1: { status: "interrupted", endTime: now - 20 * MIN } });
    expect((await run(h, { dryRun: true })).liveNodeKeysRetired).toEqual(["n1"]);
    expect(h.reads.transactions).toBe(0);
  });
});
