import { beforeEach, describe, expect, it, vi } from "vitest";
import { retentionFingerprint, runRtdbRetentionSweep } from "./rtdbRetention";

const fixture = vi.hoisted(() => ({
  values: [] as unknown[],
  updates: [] as unknown[],
  inventory: undefined as undefined | { fingerprint: string; firstSeenAt: number },
  set: vi.fn(),
  tree: {} as Record<string, unknown>,
  docs: [] as { id: string; path: string }[],
  deleted: [] as string[],
  reads: [] as string[],
  listCursors: [] as (string | null)[],
  inventoryCursors: [] as (string | null)[],
  transaction: vi.fn(),
  // Set to model the SDK on a path it has no local copy of (no listener).
  cold: null as null | { server: unknown },
  // Whole-store mode for sweeps through policy and adapter together: an RTDB tree
  // the SDK has not cached, and inventory documents by id.
  world: null as null | { rtdb: Record<string, unknown>; inventory: Map<string, Record<string, unknown>> },
}));
vi.mock("../lib/firebaseAdmin", () => {
  const at = (path: string): unknown => path.split("/").reduce<unknown>((node, key) =>
    node && typeof node === "object" ? (node as Record<string, unknown>)[key] ?? null : null, fixture.world!.rtdb);
  const put = (path: string, value: unknown) => {
    const keys = path.split("/"); const last = keys.pop()!;
    const parent = keys.reduce<Record<string, unknown>>((node, key) => (node[key] ??= {}) as Record<string, unknown>, fixture.world!.rtdb);
    if (value === null) delete parent[last]; else parent[last] = value;
  };
  // Paged fakes: keys and document ids in order, `startAfter` excludes the cursor, the limit caps the page.
  const inventoryPage = (limit: number, cursor: string | null) => ({
    startAfter: (next: string) => inventoryPage(limit, next),
    get: async () => {
      fixture.inventoryCursors.push(cursor);
      const docs = fixture.world ? [...fixture.world.inventory].map(([id, data]) => ({ id, path: data.path as string })) : fixture.docs;
      const page = [...docs].sort((a, b) => a.id.localeCompare(b.id))
        .filter(d => cursor === null || d.id > cursor).slice(0, limit);
      return { size: page.length, docs: page.map(d => ({ id: d.id, data: () => ({ path: d.path }), ref: { id: d.id, delete: async () => { fixture.deleted.push(d.path); fixture.world?.inventory.delete(d.id); } } })) };
    },
  });
  const listing = (cursor: string | null, root: string) => ({
    startAfter: (next: string) => listing(next, root),
    limitToFirst: (limit: number) => ({ once: async () => {
      fixture.listCursors.push(cursor);
      const tree = fixture.world ? (at(root) ?? {}) as Record<string, unknown> : fixture.tree;
      const keys = Object.keys(tree).sort().filter(key => cursor === null || key > cursor).slice(0, limit);
      return { forEach: (cb: (c: { key: string; val: () => unknown }) => void) => { for (const key of keys) cb({ key, val: () => tree[key] }); } };
    } }),
  });
  return {
    db: {
      collection: () => ({
        doc: (id: string) => ({ id,
          get: async () => ({ data: () => fixture.world ? fixture.world.inventory.get(id) : fixture.inventory }),
          delete: async () => { fixture.world?.inventory.delete(id); } }),
        orderBy: () => ({ limit: (limit: number) => inventoryPage(limit, null) }),
      }),
      runTransaction: async (work: (tx: object) => Promise<unknown>) => {
        fixture.transaction();
        return work({
          get: async (ref: { id: string }) => ({ data: () => fixture.world ? fixture.world.inventory.get(ref.id) : fixture.inventory }),
          set: (ref: { id: string }, data: Record<string, unknown>) => { fixture.set(ref, data); fixture.world?.inventory.set(ref.id, data); },
        });
      },
    },
    rtdb: { ref: (path: string) => ({
      orderByKey: () => listing(null, path),
      once: async () => {
        fixture.reads.push(path);
        const value = fixture.world ? at(path) : null;
        return { exists: () => value !== null, val: () => value };
      },
      transaction: async (update: (value: unknown) => unknown) => {
        if (fixture.world) fixture.cold = { get server() { return at(path); }, set server(value) { put(path, value); } };
        if (fixture.cold) {
          // Firebase runs the update first on the local cache (null when nothing
          // is cached): undefined aborts there without asking the server; any
          // other value is a compare-and-set that re-runs on the server value.
          let local: unknown = null;
          for (let attempt = 0; attempt < 25; attempt += 1) {
            const next = update(local);
            fixture.updates.push(next);
            if (next === undefined) return { committed: false };
            if (JSON.stringify(local) === JSON.stringify(fixture.cold.server)) { fixture.cold.server = next; return { committed: true }; }
            local = fixture.cold.server;
          }
          throw new Error("maxretry");
        }
        fixture.updates = fixture.values.map(update);
        return { committed: fixture.updates.at(-1) !== undefined };
      },
    }) },
  };
});
import { firebaseRtdbRetentionStore } from "./firebaseRtdbRetention";

beforeEach(() => {
  fixture.values = []; fixture.updates = []; fixture.inventory = undefined; fixture.tree = {}; fixture.docs = []; fixture.deleted = []; fixture.reads = [];
  fixture.listCursors = []; fixture.inventoryCursors = []; fixture.cold = null; fixture.world = null;
  vi.clearAllMocks();
});

describe("Firebase retention adapter", () => {
  it("rechecks the fingerprint on transaction retry and preserves a replacement", async () => {
    const old = { timestamp: 100 }, replacement = { timestamp: 200 };
    fixture.values = [old, replacement];
    expect(await firebaseRtdbRetentionStore().removeIfUnchanged("messages/test", retentionFingerprint(old))).toBe(false);
    expect(fixture.updates).toEqual([null, undefined]);
    fixture.values = [old];
    expect(await firebaseRtdbRetentionStore().removeIfUnchanged("messages/test", retentionFingerprint(old))).toBe(true);
    fixture.values = [null];
    expect(await firebaseRtdbRetentionStore().removeIfUnchanged("messages/test", retentionFingerprint(old))).toBe(false);
  });

  it("deletes an unchanged record the SDK has not cached, as in every sweep", async () => {
    // The sweep's paged listing listener is gone by the time it deletes, so the
    // transaction first runs on null. Aborting there never reaches the server.
    const old = { polyline: "abc", createdAt: 100 };
    fixture.cold = { server: old };
    expect(await firebaseRtdbRetentionStore().removeIfUnchanged("activeRouteGeometry/bus/1", retentionFingerprint(old))).toBe(true);
    expect(fixture.cold.server).toBeNull();
  });

  it("keeps a replaced record and does not count a gone one as deleted, from a cold cache", async () => {
    const old = { polyline: "abc", createdAt: 100 }, replacement = { polyline: "xyz", createdAt: 200 };
    fixture.cold = { server: replacement };
    expect(await firebaseRtdbRetentionStore().removeIfUnchanged("activeRouteGeometry/bus/1", retentionFingerprint(old))).toBe(false);
    expect(fixture.cold.server).toEqual(replacement);
    fixture.cold = { server: null };
    expect(await firebaseRtdbRetentionStore().removeIfUnchanged("activeRouteGeometry/bus/1", retentionFingerprint(old))).toBe(false);
  });

  it("reads quarantine age without writes in dry-run and restarts it for changed content", async () => {
    fixture.inventory = { fingerprint: "same", firstSeenAt: 10 };
    const store = firebaseRtdbRetentionStore();
    expect(await store.observe("messages/test", "same", 100, true)).toBe(10);
    expect(await store.observe("messages/test", "changed", 100, true)).toBe(100);
    expect(fixture.transaction).not.toHaveBeenCalled();
    expect(fixture.set).not.toHaveBeenCalled();
    expect(await store.observe("messages/test", "changed", 100, false)).toBe(100);
    expect(fixture.set).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      path: "messages/test", fingerprint: "changed", firstSeenAt: 100,
    });
  });

  it("skips the billed write when the stored fingerprint is unchanged", async () => {
    fixture.inventory = { fingerprint: "same", firstSeenAt: 10 };
    expect(await firebaseRtdbRetentionStore().observe("messages/test", "same", 100, false)).toBe(10);
    expect(fixture.transaction).not.toHaveBeenCalled();
    expect(fixture.set).not.toHaveBeenCalled();
  });

  it("takes orphan existence from the sweep's own listing without re-reading each path", async () => {
    fixture.tree = { bus1: { 111: { createdAt: 1 } } };
    fixture.docs = [
      { id: "a", path: "activeRouteGeometry/bus1/111" },
      { id: "b", path: "activeRouteGeometry/bus1/222" },
    ];
    const store = firebaseRtdbRetentionStore();
    for await (const _ of store.entries("activeRouteGeometry")) void _;
    await store.cleanOrphans(false);
    expect(fixture.deleted).toEqual(["activeRouteGeometry/bus1/222"]);
    expect(fixture.reads).toEqual([]);
  });

  it("pages the bus listing past 25 nodes and keeps inventory for versions found on page 2", async () => {
    const bus = (n: number) => `bus${String(n).padStart(2, "0")}`;
    for (let n = 1; n <= 30; n += 1) fixture.tree[bus(n)] = { v1: { createdAt: n } };
    // One inventory doc per listed version (30, so the inventory pages too),
    // plus one version that is gone. bus28 is only on the second listing page.
    fixture.docs = Array.from({ length: 30 }, (_, i) => ({ id: `i${String(i + 1).padStart(2, "0")}`, path: `activeRouteGeometry/${bus(i + 1)}/v1` }));
    fixture.docs.push({ id: "i99", path: "activeRouteGeometry/bus28/v2" });
    const store = firebaseRtdbRetentionStore();
    const keys: string[] = [];
    for await (const entry of store.entries("activeRouteGeometry")) keys.push(entry.key);
    expect(keys).toHaveLength(30);
    expect(fixture.listCursors).toEqual([null, "bus25"]);
    await store.cleanOrphans(false);
    expect(fixture.inventoryCursors).toEqual([null, "i25"]);
    // bus26-bus30 survive; only the missing version is forgotten, and the
    // listing ran to the end, so no path was re-read.
    expect(fixture.deleted).toEqual(["activeRouteGeometry/bus28/v2"]);
    expect(fixture.reads).toEqual([]);
  });

  it("treats a root as fully listed only after a short page, even when the last full page ends exactly at 25", async () => {
    for (let n = 1; n <= 25; n += 1) fixture.tree[`bus${String(n).padStart(2, "0")}`] = { v1: {} };
    fixture.docs = [{ id: "a", path: "activeRouteGeometry/bus25/v1" }, { id: "b", path: "activeRouteGeometry/bus26/v1" }];
    const store = firebaseRtdbRetentionStore();
    for await (const _ of store.entries("activeRouteGeometry")) void _;
    expect(fixture.listCursors).toEqual([null, "bus25"]);
    await store.cleanOrphans(false);
    expect(fixture.deleted).toEqual(["activeRouteGeometry/bus26/v1"]);
    expect(fixture.reads).toEqual([]);
  });

  it("re-reads paths of a root whose listing was abandoned before its last page", async () => {
    for (let n = 1; n <= 30; n += 1) fixture.tree[`bus${String(n).padStart(2, "0")}`] = { v1: {} };
    fixture.docs = [{ id: "a", path: "activeRouteGeometry/bus28/v1" }];
    const store = firebaseRtdbRetentionStore();
    for await (const entry of store.entries("activeRouteGeometry")) if (entry.key === "bus03") break;
    await store.cleanOrphans(false);
    expect(fixture.reads).toEqual(["activeRouteGeometry/bus28/v1"]);
  });

  it("falls back to a single-path read for a root this sweep did not list", async () => {
    fixture.docs = [{ id: "a", path: "users/u1" }];
    await firebaseRtdbRetentionStore().cleanOrphans(false);
    expect(fixture.reads).toEqual(["users/u1"]);
    expect(fixture.deleted).toEqual(["users/u1"]);
  });
});

describe("RTDB sweep through the policy and the Firebase adapter", () => {
  const DAY = 24 * 60 * 60 * 1000, T0 = Date.UTC(2026, 11, 8);
  const superseded = { polyline: "old", createdAt: T0 - 2 * DAY }, current = { polyline: "new", createdAt: T0 - DAY };
  const seed = () => {
    fixture.world = { rtdb: { activeBuses: { bus_r: { routeVersion: 2 } }, activeRouteGeometry: { bus_r: { 1: superseded, 2: current } } }, inventory: new Map() };
    return fixture.world;
  };

  it("deletes a superseded version 24 h after it was first seen unreferenced, from a tree the SDK has not cached", async () => {
    const world = seed();
    expect(await runRtdbRetentionSweep(firebaseRtdbRetentionStore(), { now: T0, dryRun: false }))
      .toMatchObject({ currentGeometry: 1, geometryGrace: 1, candidates: 0, deleted: 0 });
    expect(await runRtdbRetentionSweep(firebaseRtdbRetentionStore(), { now: T0 + DAY, dryRun: false }))
      .toMatchObject({ currentGeometry: 1, candidates: 1, deleted: 1, changedDuringDeletion: 0 });
    expect(world.rtdb.activeRouteGeometry).toEqual({ bus_r: { 2: current } });
    expect([...world.inventory.values()].map(doc => doc.path)).toEqual(["activeRouteGeometry/bus_r/2"]);
  });

  it("counts one deletion when two sweeps race on the same version, and keeps the current one", async () => {
    const world = seed();
    await runRtdbRetentionSweep(firebaseRtdbRetentionStore(), { now: T0, dryRun: false });
    const results = await Promise.all([0, 1].map(() => runRtdbRetentionSweep(firebaseRtdbRetentionStore(), { now: T0 + DAY, dryRun: false })));
    expect(results.reduce((sum, result) => sum + result.deleted, 0)).toBe(1);
    expect(world.rtdb.activeRouteGeometry).toEqual({ bus_r: { 2: current } });
  });
});
