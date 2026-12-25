import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  nodes: {} as Record<string, any>,
  sessionReads: 0,
  pageFails: false,
  rootFails: false,
}));
vi.mock("../lib/firebaseAdmin", () => {
  const query: any = { orderBy: () => query, limit: () => query, startAfter: () => query, where: () => query,
    get: async () => { if (state.pageFails) throw new Error("page read failed"); return { docs: [], size: 0 }; } };
  return {
    db: {
      collection: (name: string) => name === "ride_sessions"
        ? Object.assign(query, { doc: () => ({ get: async () => { state.sessionReads++; return { exists: true, data: () => ({ status: "interrupted", endTime: 1 }) }; } }) })
        : { doc: () => ({ get: async () => ({ data: () => ({}) }) }) },
      runTransaction: async (callback: any) => callback({ set: () => undefined }),
    },
    rtdb: { ref: (path: string) => path === "activeBuses"
      ? { once: async () => { if (state.rootFails) throw new Error("root read failed"); return { val: () => state.nodes }; } }
      : { transaction: async (update: any) => {
          const key = path.slice("activeBuses/".length); const next = update(state.nodes[key] ?? null);
          if (next !== undefined) state.nodes[key] = next;
          return { committed: next !== undefined, snapshot: { val: () => state.nodes[key] } };
        } } },
  };
});
import { startAbandonedRideReconciler } from "./abandonedRideReconciler";
import { sweepRidesNow } from "../lib/rideSweep";

const staleNode = () => ({ Bus01_route_01: { status: "active", tripState: "in_service", sessionId: "s1", timestamp: 1 } });

describe("hourly abandoned-ride reconciler", () => {
  afterEach(() => {
    vi.useRealTimers(); vi.restoreAllMocks();
    state.pageFails = false; state.rootFails = false;
  });

  it("retires a stale live node on the startup pass and again only on the next hourly pass", async () => {
    vi.useFakeTimers();
    state.nodes = staleNode();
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
    stop();
  });

  it("lets the worker tick run a sweep and learn how it ended, joining one already in flight", async () => {
    vi.useFakeTimers();
    state.nodes = {};
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const passes = () => log.mock.calls.filter(([message]) => message === "[RideReconciliation] Page complete").length;
    expect(sweepRidesNow()).toBeNull(); // not the leader
    const stop = startAbandonedRideReconciler();
    const joined = sweepRidesNow();
    await vi.advanceTimersByTimeAsync(50);
    expect(await joined).toBe(true);
    expect(passes()).toBe(1); // the startup sweep, not a second one
    const next = sweepRidesNow();
    await vi.advanceTimersByTimeAsync(50);
    expect(await next).toBe(true);
    expect(passes()).toBe(2);
    for (const failure of ["pageFails", "rootFails"] as const) {
      state[failure] = true;
      const failed = sweepRidesNow();
      await vi.advanceTimersByTimeAsync(50);
      expect(await failed).toBe(false);
      state[failure] = false;
    }
    stop();
    expect(sweepRidesNow()).toBeNull();
  });

  it("still runs the stale live node pass when an abandoned-session page fails", async () => {
    vi.useFakeTimers();
    state.nodes = staleNode();
    state.pageFails = true;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startAbandonedRideReconciler();
    await vi.advanceTimersByTimeAsync(50);
    expect(error).toHaveBeenCalledWith("[RideReconciliation] Sweep failed; cursor retained:", expect.any(Error));
    expect(log).toHaveBeenCalledWith("[RideReconciliation] Stale live nodes", expect.objectContaining({ liveNodeKeysRetired: ["Bus01_route_01"] }));
    expect(state.nodes.Bus01_route_01).toMatchObject({ status: "offline" });
    stop();
  });

  it("reports a failed stale live node pass under its own message, not as a cursor failure", async () => {
    vi.useFakeTimers();
    state.nodes = staleNode();
    state.rootFails = true;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startAbandonedRideReconciler();
    await vi.advanceTimersByTimeAsync(50);
    expect(log).toHaveBeenCalledWith("[RideReconciliation] Page complete", expect.anything());
    expect(error).toHaveBeenCalledWith("[RideReconciliation] Stale live node pass failed:", expect.any(Error));
    expect(error.mock.calls.some(([message]) => String(message).includes("cursor retained"))).toBe(false);
    expect(state.nodes.Bus01_route_01).toMatchObject({ status: "active", sessionId: "s1" });
    stop();
  });
});
