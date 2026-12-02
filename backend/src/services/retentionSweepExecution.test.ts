import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  filters: new Map<string, unknown[][]>(),
  recursiveDelete: vi.fn(async () => undefined),
  rtdbRoots: [] as string[],
  failing: new Set<string>(),
}));
vi.mock("./firebaseRtdbRetention", () => ({ firebaseRtdbRetentionStore: () => ({
  async *entries(path: string) { mocks.rtdbRoots.push(path); yield* []; },
  async read() { return null; }, async observe() { return Date.now(); },
  async removeIfUnchanged() { return false; }, async forget() {}, async cleanOrphans() {},
}) }));
vi.mock("./retentionSweepMarker", () => ({ retentionSweepIsDue: async () => true, recordRetentionSweepSuccess: async () => undefined }));
vi.mock("../lib/firebaseAdmin", () => ({ db: {
  collection: (name: string) => {
    const filters: unknown[][] = [];
    mocks.filters.set(name, filters);
    const query = {
      where: (...args: unknown[]) => { filters.push(args); return query; },
      orderBy: () => query,
      limit: () => query,
      get: async () => {
        if (mocks.failing.has(name)) throw new Error("query unavailable");
        return { empty: true, docs: [], size: 0 };
      },
    };
    return query;
  },
  recursiveDelete: mocks.recursiveDelete,
} }));
import { runRetentionSweep } from "./retentionSweeper";

afterEach(() => vi.unstubAllEnvs());

describe("retention query boundaries", () => {
  it.each([false, true])("runs geometry cleanup and gates legacy roots on retirement=%s", async retired => {
    mocks.rtdbRoots.length = 0; vi.stubEnv("LEGACY_RTDB_RETIRED", String(retired));
    await runRetentionSweep(Date.UTC(2026, 9, 2, 10));
    expect(mocks.rtdbRoots).toEqual(retired ? ["users", "messages", "activeRouteGeometry"] : ["activeRouteGeometry"]);
  });
  it("keeps both ride stores for 180 days and excludes ongoing rides", async () => {
    vi.stubEnv("RIDE_SESSION_RETENTION_DAYS", "");
    vi.stubEnv("COMPLETED_TRIP_RETENTION_DAYS", "");
    const now = Date.UTC(2026, 9, 2, 10);
    const cutoff = now - 180 * 24 * 60 * 60 * 1000;
    await runRetentionSweep(now);
    expect(mocks.filters.get("ride_sessions")).toEqual([
      ["status", "in", ["completed", "failed", "interrupted"]],
      ["endTime", "<", cutoff],
    ]);
    expect(mocks.filters.get("completed_trips")).toEqual([["completedAt", "<", new Date(cutoff).toISOString()]]);
    expect(mocks.filters.has("active_rides")).toBe(false);
    expect(mocks.filters.has("_active_bus_locks")).toBe(false);
    expect(mocks.recursiveDelete).not.toHaveBeenCalled();
  });

  it("falls back to 180 days for malformed or nonpositive ride retention", async () => {
    vi.stubEnv("RIDE_SESSION_RETENTION_DAYS", "-1");
    vi.stubEnv("COMPLETED_TRIP_RETENTION_DAYS", "invalid");
    const now = Date.UTC(2026, 9, 2, 10);
    await runRetentionSweep(now);
    expect(mocks.filters.get("ride_sessions")?.[1]).toEqual(["endTime", "<", now - 180 * 86400000]);
  });
});

describe("retention window configuration bounds", () => {
  it.each(["FEEDBACK_RETENTION_DAYS", "COMPLETED_TRIP_RETENTION_DAYS", "OPERATION_LOG_RETENTION_DAYS", "RIDE_SESSION_RETENTION_DAYS"])(
    "treats an effectively-forever %s as long retention instead of aborting every sweep", async name => {
      mocks.rtdbRoots.length = 0;
      vi.stubEnv(name, "99999999999");
      const now = Date.UTC(2026, 9, 2, 10);
      await expect(runRetentionSweep(now)).resolves.toBe("completed");
      // Every other category and the RTDB sweep still ran.
      expect(mocks.rtdbRoots).toContain("activeRouteGeometry");
      expect(mocks.filters.get("feedbacks")).toHaveLength(1);
      expect(mocks.filters.get("_fleet_lock_recoveries")).toHaveLength(1);
    });
});

describe("retention category isolation", () => {
  it("still runs every other category and the RTDB sweep when one Firestore category fails", async () => {
    mocks.rtdbRoots.length = 0; mocks.filters.clear();
    mocks.failing.add("feedbacks");
    try {
      await expect(runRetentionSweep(Date.UTC(2026, 9, 2, 10))).rejects.toThrow();
    } finally { mocks.failing.clear(); }
    expect(mocks.rtdbRoots).toContain("activeRouteGeometry");
  });
});
