import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  nodes: {} as Record<string, any>,
  sessionReads: 0,
}));
vi.mock("../lib/firebaseAdmin", () => {
  const query: any = { orderBy: () => query, limit: () => query, startAfter: () => query, where: () => query, get: async () => ({ docs: [], size: 0 }) };
  return {
    db: {
      collection: (name: string) => name === "ride_sessions"
        ? Object.assign(query, { doc: () => ({ get: async () => { state.sessionReads++; return { exists: true, data: () => ({ status: "interrupted", endTime: 1 }) }; } }) })
        : { doc: () => ({ get: async () => ({ data: () => ({}) }) }) },
      runTransaction: async (callback: any) => callback({ set: () => undefined }),
    },
    rtdb: { ref: (path: string) => path === "activeBuses"
      ? { once: async () => ({ val: () => state.nodes }) }
      : { transaction: async (update: any) => {
          const key = path.slice("activeBuses/".length); const next = update(state.nodes[key] ?? null);
          if (next !== undefined) state.nodes[key] = next;
          return { committed: next !== undefined, snapshot: { val: () => state.nodes[key] } };
        } } },
  };
});
import { startAbandonedRideReconciler } from "./abandonedRideReconciler";

describe("hourly abandoned-ride reconciler", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("retires a stale live node on the startup pass and again only on the next hourly pass", async () => {
    vi.useFakeTimers();
    state.nodes = { Bus01_route_01: { status: "active", tripState: "in_service", sessionId: "s1", timestamp: 1 } };
    state.sessionReads = 0;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stop = startAbandonedRideReconciler();
    await vi.advanceTimersByTimeAsync(50);
    expect(state.nodes.Bus01_route_01).toMatchObject({ status: "offline" });
    expect(state.nodes.Bus01_route_01).not.toHaveProperty("sessionId");
    expect(log).toHaveBeenCalledWith("[RideReconciliation] Stale live nodes", expect.objectContaining({ liveNodeKeysRetired: ["Bus01_route_01"] }));
    expect(state.sessionReads).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(state.sessionReads).toBe(1);
    expect(log.mock.calls.filter(([message]) => message === "[RideReconciliation] Stale live nodes")).toHaveLength(2);
    stop(); log.mockRestore();
  });
});
