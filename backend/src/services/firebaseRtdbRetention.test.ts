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
  transaction: vi.fn(),
}));
vi.mock("../lib/firebaseAdmin", () => ({
  db: {
    collection: () => ({
      doc: () => ({ get: async () => ({ data: () => fixture.inventory }) }),
      orderBy: () => ({ limit: () => ({ startAfter: () => ({ get: async () => ({ docs: [], size: 0 }) }),
        get: async () => ({ size: fixture.docs.length, docs: fixture.docs.map(d => ({ id: d.id, data: () => ({ path: d.path }), ref: { id: d.id, delete: async () => { fixture.deleted.push(d.path); } } })) }) }) }),
    }),
    runTransaction: async (work: (tx: object) => Promise<unknown>) => {
      fixture.transaction();
      return work({ get: async () => ({ data: () => fixture.inventory }), set: fixture.set });
    },
  },
  rtdb: { ref: (path: string) => ({
    orderByKey: () => ({ limitToFirst: () => ({ once: async () => ({ forEach: (cb: (c: { key: string; val: () => unknown }) => void) => {
      for (const [key, value] of Object.entries(fixture.tree)) cb({ key, val: () => value });
    } }) }) }),
    once: async () => { fixture.reads.push(path); return { exists: () => false, val: () => null }; },
    transaction: async (update: (value: unknown) => unknown) => {
      fixture.updates = fixture.values.map(update);
      return { committed: fixture.updates.at(-1) !== undefined };
    },
  }) },
}));
import { firebaseRtdbRetentionStore } from "./firebaseRtdbRetention";

beforeEach(() => {
  fixture.values = []; fixture.updates = []; fixture.inventory = undefined; fixture.tree = {}; fixture.docs = []; fixture.deleted = []; fixture.reads = [];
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

  it("falls back to a single-path read for a root this sweep did not list", async () => {
    fixture.docs = [{ id: "a", path: "users/u1" }];
    await firebaseRtdbRetentionStore().cleanOrphans(false);
    expect(fixture.reads).toEqual(["users/u1"]);
    expect(fixture.deleted).toEqual(["users/u1"]);
  });
});
