import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), tripStop: vi.fn(async () => undefined),
  retentionStop: vi.fn(), privacyStop: vi.fn(), rideStop: vi.fn(),
  tripStart: vi.fn(), leadership: vi.fn(), fleet: vi.fn(), cursor: undefined as string | undefined, cursorWrites: [] as any[],
}));
vi.mock("../lib/firebaseAdmin", () => ({ db: {
  collection: () => ({ doc: () => ({ get: async () => ({ data: () => ({ cursor: mocks.cursor }) }) }) }), runTransaction: mocks.transaction,
} }));
vi.mock("./tripStateEngine", () => ({ startTripStateEngine: mocks.tripStart }));
vi.mock("./liveBusProjection", () => ({ startLiveBusProjection: () => async () => undefined }));
vi.mock("./retentionSweeper", () => ({ startRetentionSweeper: () => mocks.retentionStop }));
vi.mock("./privacyDeletionWorker", () => ({ startPrivacyDeletionWorker: () => mocks.privacyStop }));
vi.mock("./abandonedRideReconciler", () => ({ startAbandonedRideReconciler: () => mocks.rideStop }));
vi.mock("../routes/fleet", () => ({ reconcileFleetAuthorization: mocks.fleet }));
vi.mock("../lib/metrics", () => ({ setWorkerLeadership: mocks.leadership, recordWorkerRun: vi.fn() }));
vi.mock("../lib/workerFence", async importOriginal => {
  const actual = await importOriginal<typeof import("../lib/workerFence")>();
  return { ...actual, workerTransaction: async (_store: unknown, callback: any) => {
    actual.assertWorkerLeadership();
    const result = await callback({ set: (_ref: unknown, data: any) => { mocks.cursorWrites.push(data); mocks.cursor = data.cursor ?? undefined; } });
    actual.assertWorkerLeadership(); return result;
  } };
});
import { startWorkerCoordinator, lastLeaseRenewalAt } from "./workerCoordinator";
import { FLEET_RECONCILE_KICK_DEBOUNCE_MS, requestFleetReconcile } from "./fleetMutationLock";
import { currentWorkerFence } from "../lib/workerFence";

describe("worker leadership expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.clearAllMocks();
    mocks.cursor = undefined; mocks.cursorWrites = [];
    mocks.fleet.mockResolvedValue({ checked: 0, repaired: 0, failed: 0, records: [], nextCursor: null, timeBudgetExceeded: false });
    mocks.tripStart.mockReturnValue(mocks.tripStop);
    delete process.env.WORKER_ENABLED;
    mocks.transaction.mockImplementation(async (callback) => callback({
      get: async () => ({ data: () => undefined }), set: vi.fn(), delete: vi.fn(),
    }));
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("stops leader work independently of a permanently stalled renewal", async () => {
    const stop = startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.tripStart).toHaveBeenCalledTimes(1);
    mocks.transaction.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(46_000);
    expect(mocks.tripStop).toHaveBeenCalledTimes(1);
    expect(mocks.retentionStop).toHaveBeenCalledTimes(1);
    expect(mocks.privacyStop).toHaveBeenCalledTimes(1);
    expect(mocks.rideStop).toHaveBeenCalledTimes(1);
    expect(mocks.leadership).toHaveBeenLastCalledWith(false);
    await stop();
  });

  it("hands the confirmed leader's fence to request code and withdraws it with leadership", async () => {
    expect(currentWorkerFence()).toBeNull();
    const stop = startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(0);
    expect(currentWorkerFence()).not.toBeNull();
    mocks.transaction.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(46_000);
    expect(currentWorkerFence()).toBeNull();
    await stop();
  });

  it("orderly shutdown stops leader work before revoking its fence", async () => {
    const { bindWorkerContext, assertWorkerLeadership } = await import("../lib/workerFence");
    let observed = "not stopped";
    let leaderCallback: (() => void) | null = null;
    mocks.tripStart.mockImplementation(() => {
      leaderCallback = bindWorkerContext(() => assertWorkerLeadership());
      // The engine's shutdown flush writes through the fence, like this hook.
      return bindWorkerContext(async () => {
        try { assertWorkerLeadership(); observed = "fence valid"; } catch { observed = "fence revoked"; }
      });
    });
    const stop = startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(5_000);
    await stop();
    expect(observed).toBe("fence valid");
    // Once the flush settles, the fence is revoked.
    expect(leaderCallback).toThrow();
  });

  it("does not activate a lease whose transaction reply arrives after its expiry", async () => {
    let complete!: () => void;
    mocks.transaction.mockImplementation(() => new Promise(resolve => { complete = () => resolve({
      generation: 1, expiresAt: Date.now() - 1,
    }); }));
    startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(46_000);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.tripStart).not.toHaveBeenCalled();
  });

  it("ignores a hung renewal's late success after local revocation", async () => {
    const stop = startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(0);
    let complete!: () => void;
    mocks.transaction.mockImplementation(() => new Promise(resolve => { complete = () => resolve({ generation: 1, expiresAt: Date.now() + 45_000 }); }));
    await vi.advanceTimersByTimeAsync(42_000);
    expect(mocks.tripStop).toHaveBeenCalledTimes(1);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.tripStart).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("extends the independent cutoff only on a timely committed renewal", async () => {
    const stop = startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(30_000);
    mocks.transaction.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(mocks.tripStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.tripStop).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("cuts off leadership even when the wall clock moves backwards", async () => {
    const stop = startWorkerCoordinator();
    await vi.advanceTimersByTimeAsync(0);
    mocks.transaction.mockImplementation(() => new Promise(() => undefined));
    vi.setSystemTime(1);
    await vi.advanceTimersByTimeAsync(42_000);
    expect(mocks.tripStop).toHaveBeenCalledTimes(1);
    await stop();
  });

  it("keeps the takeover generation across release and uses a unique process owner", async () => {
    vi.stubEnv("WORKER_INSTANCE_ID", "shared-label");
    const writes: any[] = [];
    let lease: any = { generation: 7, expiresAt: Timestamp.fromMillis(0) };
    mocks.transaction.mockImplementation(async callback => callback({
      get: async () => ({ data: () => lease }),
      set: (_ref: unknown, data: any, options: any) => { writes.push(data); lease = options?.merge ? { ...lease, ...data } : data; },
    }));
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    expect(writes[0].generation).toBe(8);
    expect(writes[0].ownerId).toMatch(/^shared-label:/);
    await stop();
    expect(lease.generation).toBe(8);
    expect(lease.expiresAt.toMillis()).toBe(0);
    const stopSecond = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    expect(lease.generation).toBe(9);
    expect(lease.ownerId).not.toBe(writes[0].ownerId);
    await stopSecond();
  });

  it("waits out the clock skew allowance before taking over another owner", async () => {
    const write = vi.fn();
    mocks.transaction.mockImplementation(async callback => callback({
      get: async () => ({ data: () => ({ ownerId: "other", generation: 1, expiresAt: Timestamp.fromMillis(Date.now() - 1_000) }) }), set: write,
    }));
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled(); expect(mocks.tripStart).not.toHaveBeenCalled();
    await stop();
  });
  it("continues and checkpoints fleet pages beyond the original prefix", async () => {
    mocks.cursor = "previous-page";
    mocks.fleet.mockResolvedValueOnce({ checked: 100, failed: 0, nextCursor: "page-2" }).mockResolvedValueOnce({ checked: 100, failed: 0, nextCursor: "page-3" }).mockResolvedValueOnce({ checked: 1, failed: 0, nextCursor: null });
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fleet.mock.calls.map(args => args[3])).toEqual(["previous-page", "page-2", "page-3"]);
    expect(mocks.cursorWrites.map(data => data.cursor)).toEqual(["page-2", "page-3", null]); await stop();
  });
  it("exposes the last successful lease renewal while leader and clears it on loss", async () => {
    expect(lastLeaseRenewalAt()).toBeNull();
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    const first = lastLeaseRenewalAt(); expect(first).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(lastLeaseRenewalAt()! - first!).toBe(15_000);
    mocks.transaction.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(46_000);
    expect(lastLeaseRenewalAt()).toBeNull();
    await stop();
  });
  it("reconciles the fleet hourly, and once more after each quiet period following an admin fleet change", async () => {
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fleet).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    expect(mocks.fleet).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(mocks.fleet).toHaveBeenCalledTimes(2);
    requestFleetReconcile(); await vi.advanceTimersByTimeAsync(FLEET_RECONCILE_KICK_DEBOUNCE_MS - 1);
    expect(mocks.fleet).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.fleet).toHaveBeenCalledTimes(3);
    await stop();
    requestFleetReconcile(); await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fleet).toHaveBeenCalledTimes(3);
  });
  it("runs a change made during a reconciliation once that run ends", async () => {
    let settle!: (value: unknown) => void;
    mocks.fleet.mockImplementationOnce(() => new Promise(done => { settle = done; }));
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    requestFleetReconcile(); await vi.advanceTimersByTimeAsync(FLEET_RECONCILE_KICK_DEBOUNCE_MS);
    expect(mocks.fleet).toHaveBeenCalledTimes(1);
    settle({ checked: 0, repaired: 0, failed: 0, records: [], nextCursor: null, timeBudgetExceeded: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fleet).toHaveBeenCalledTimes(2); await stop();
  });
  it("retains the failed page cursor and resumes it on the next scheduled scan", async () => {
    mocks.fleet.mockResolvedValueOnce({ checked: 100, failed: 0, nextCursor: "page-2" }).mockRejectedValueOnce(Error("page unavailable"));
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    expect(mocks.cursor).toBe("page-2");
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(mocks.fleet.mock.calls.at(-1)?.[3]).toBe("page-2"); await stop();
  });
  it("does not checkpoint a held page after independent leadership expiry", async () => {
    let settle!: (value: unknown) => void;
    mocks.fleet.mockImplementationOnce(() => new Promise(done => { settle = done; }));
    const stop = startWorkerCoordinator(); await vi.advanceTimersByTimeAsync(0);
    mocks.transaction.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(46_000);
    settle({ checked: 100, failed: 0, nextCursor: "stale-page" });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.cursorWrites).toEqual([]); expect(mocks.fleet).toHaveBeenCalledOnce(); await stop();
  });
});

describe("WORKER_ENABLED parsing", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.clearAllMocks();
    mocks.fleet.mockResolvedValue({ checked: 0, repaired: 0, failed: 0, records: [], nextCursor: null, timeBudgetExceeded: false });
    mocks.tripStart.mockReturnValue(mocks.tripStop);
    mocks.transaction.mockImplementation(async (callback) => callback({
      get: async () => ({ data: () => undefined }), set: vi.fn(), delete: vi.fn(),
    }));
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  // RETENTION_SWEEPER_ENABLED and OTEL_SDK_DISABLED were already trimmed and
  // case-normalized; WORKER_ENABLED used to honour only the exact "false".
  for (const value of ["false", "FALSE", "False", " false", "0", "no", "off"]) {
    it(`WORKER_ENABLED=${JSON.stringify(value)} disables leader election and leader work`, async () => {
      vi.stubEnv("WORKER_ENABLED", value);
      const stop = startWorkerCoordinator();
      await vi.advanceTimersByTimeAsync(20_000);
      await stop();
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.tripStart).not.toHaveBeenCalled();
      expect(mocks.leadership).toHaveBeenCalledWith(false);
    });
  }

  it("still runs leader election when WORKER_ENABLED is unset or explicitly enabled", async () => {
    for (const value of [undefined, "TRUE", " 1 "]) {
      vi.clearAllMocks();
      if (value === undefined) delete process.env.WORKER_ENABLED; else vi.stubEnv("WORKER_ENABLED", value);
      const stop = startWorkerCoordinator();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.tripStart, String(value)).toHaveBeenCalledTimes(1);
      await stop();
    }
  });

  it("refuses an unrecognized WORKER_ENABLED value instead of silently starting the worker", () => {
    vi.stubEnv("WORKER_ENABLED", "disabled");
    expect(() => startWorkerCoordinator()).toThrow(/WORKER_ENABLED must be/);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
