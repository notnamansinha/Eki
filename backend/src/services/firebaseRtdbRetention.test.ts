import { beforeEach, describe, expect, it, vi } from "vitest";
import { retentionFingerprint } from "./rtdbRetention";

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
}));
vi.mock("../lib/firebaseAdmin", () => {
  // Paged fakes: keys and document ids in order, `startAfter` excludes the cursor, the limit caps the page.
  const inventoryPage = (limit: number, cursor: string | null) => ({
    startAfter: (next: string) => inventoryPage(limit, next),
    get: async () => {
      fixture.inventoryCursors.push(cursor);
      const page = [...fixture.docs].sort((a, b) => a.id.localeCompare(b.id))
        .filter(d => cursor === null || d.id > cursor).slice(0, limit);
      return { size: page.length, docs: page.map(d => ({ id: d.id, data: () => ({ path: d.path }), ref: { id: d.id, delete: async () => { fixture.deleted.push(d.path); } } })) };
    },
  });
  const listing = (cursor: string | null) => ({
    startAfter: (next: string) => listing(next),
    limitToFirst: (limit: number) => ({ once: async () => {
      fixture.listCursors.push(cursor);
      const keys = Object.keys(fixture.tree).sort().filter(key => cursor === null || key > cursor).slice(0, limit);
      return { forEach: (cb: (c: { key: string; val: () => unknown }) => void) => { for (const key of keys) cb({ key, val: () => fixture.tree[key] }); } };
    } }),
  });
  return {
    db: {
      collection: () => ({
        doc: () => ({ get: async () => ({ data: () => fixture.inventory }) }),
        orderBy: () => ({ limit: (limit: number) => inventoryPage(limit, null) }),
      }),
      runTransaction: async (work: (tx: object) => Promise<unknown>) => {
        fixture.transaction();
        return work({ get: async () => ({ data: () => fixture.inventory }), set: fixture.set });
      },
    },
    rtdb: { ref: (path: string) => ({
      orderByKey: () => listing(null),
      once: async () => { fixture.reads.push(path); return { exists: () => false, val: () => null }; },
      transaction: async (update: (value: unknown) => unknown) => {
        fixture.updates = fixture.values.map(update);
        return { committed: fixture.updates.at(-1) !== undefined };
      },
    }) },
  };
});
import { firebaseRtdbRetentionStore } from "./firebaseRtdbRetention";

beforeEach(() => {
  fixture.values = []; fixture.updates = []; fixture.inventory = undefined; fixture.tree = {}; fixture.docs = []; fixture.deleted = []; fixture.reads = [];
  fixture.listCursors = []; fixture.inventoryCursors = [];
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
