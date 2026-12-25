import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLeaderFence, WorkerFence } from "../lib/workerFence";
import {
  configureWorkerStartup, ensureWorkersStarted, holdUntilDeadline, resetWorkerStartupForTests,
  stopStartedWorkers, waitForWorkerLeadership, workerStartMode, workersRunning,
} from "./workerStartup";

const stopRoutes = vi.fn();
const stopWorkers = vi.fn(async () => undefined);
const startRouteWatcher = vi.fn(() => stopRoutes);
const startCoordinator = vi.fn(() => stopWorkers);

beforeEach(() => {
  resetWorkerStartupForTests();
  vi.clearAllMocks();
  setLeaderFence(null);
  configureWorkerStartup({ startCoordinator, startRouteWatcher });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("ensureWorkersStarted", () => {
  it("starts the coordinator and route watcher once for 100 concurrent triggers", async () => {
    await Promise.all(Array.from({ length: 100 }, async () => ensureWorkersStarted("device")));
    expect(startCoordinator).toHaveBeenCalledTimes(1);
    expect(startRouteWatcher).toHaveBeenCalledTimes(1);
  });

  it("reports true only for the call that started the workers", () => {
    expect(ensureWorkersStarted("tick")).toBe(true);
    expect(ensureWorkersStarted("tick")).toBe(false);
  });

  it("logs the first trigger once", () => {
    ensureWorkersStarted("admin");
    ensureWorkersStarted("device");
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith("[Worker] Background workers started (trigger: admin).");
  });

  it("does nothing once shutdown began", async () => {
    await stopStartedWorkers();
    ensureWorkersStarted("device");
    expect(startCoordinator).not.toHaveBeenCalled();
    expect(startRouteWatcher).not.toHaveBeenCalled();
  });

  it("stops both started workers on shutdown", async () => {
    ensureWorkersStarted("boot");
    await stopStartedWorkers();
    expect(stopRoutes).toHaveBeenCalledTimes(1);
    expect(stopWorkers).toHaveBeenCalledTimes(1);
  });

  it("stops nothing and does not throw when nothing started", async () => {
    await expect(stopStartedWorkers()).resolves.toBeUndefined();
    expect(stopWorkers).not.toHaveBeenCalled();
  });

  it("never throws into a request and lets the next trigger retry", () => {
    startCoordinator.mockImplementationOnce(() => { throw new Error("boom"); });
    expect(() => ensureWorkersStarted("device")).not.toThrow();
    expect(stopRoutes).toHaveBeenCalledTimes(1);
    ensureWorkersStarted("device");
    expect(startCoordinator).toHaveBeenCalledTimes(2);
    expect(console.log).toHaveBeenCalledTimes(1);
  });

  it("reports running only after a successful start and until shutdown", async () => {
    expect(workersRunning()).toBe(false);
    ensureWorkersStarted("tick");
    expect(workersRunning()).toBe(true);
    expect(ensureWorkersStarted("tick")).toBe(false);
    expect(workersRunning()).toBe(true);
    await stopStartedWorkers();
    expect(workersRunning()).toBe(false);
  });

  it("does not report running when a starter throws, so a failed start is not mistaken for an earlier one", () => {
    startRouteWatcher.mockImplementationOnce(() => { throw new Error("boom"); });
    expect(ensureWorkersStarted("tick")).toBe(false);
    expect(workersRunning()).toBe(false);
    startCoordinator.mockImplementationOnce(() => { throw new Error("boom"); });
    expect(ensureWorkersStarted("tick")).toBe(false);
    expect(workersRunning()).toBe(false);
  });

  it("does nothing before the server registers the starters", () => {
    resetWorkerStartupForTests();
    expect(() => ensureWorkersStarted("device")).not.toThrow();
    expect(startCoordinator).not.toHaveBeenCalled();
  });
});

describe("workerStartMode", () => {
  it("defaults to eager and accepts lazy case-insensitively", () => {
    expect(workerStartMode({})).toBe("eager");
    expect(workerStartMode({ WORKER_START_MODE: " " })).toBe("eager");
    expect(workerStartMode({ WORKER_START_MODE: "Lazy" })).toBe("lazy");
    expect(workerStartMode({ WORKER_START_MODE: "eager" })).toBe("eager");
  });
  it("refuses any other value without echoing it", () => {
    expect(() => workerStartMode({ WORKER_START_MODE: "later-secret" })).toThrow("WORKER_START_MODE must be eager or lazy.");
  });
});

describe("waitForWorkerLeadership", () => {
  it("resolves true as soon as the lease is held", async () => {
    vi.useFakeTimers();
    const waiting = waitForWorkerLeadership(45_000);
    await vi.advanceTimersByTimeAsync(500);
    setLeaderFence(new WorkerFence("me", 1, performance.now() + 60_000));
    await vi.advanceTimersByTimeAsync(250);
    await expect(waiting).resolves.toBe(true);
  });
  // An idle instance's timers stop, so the lease can lapse before the timer that clears the flag runs.
  it("does not count a lapsed lease as held, and waits for the renewed one", async () => {
    vi.useFakeTimers();
    setLeaderFence(new WorkerFence("me", 1, performance.now() - 1));
    let held = false;
    const waiting = waitForWorkerLeadership(45_000).then(value => (held = value));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(held).toBe(false);
    setLeaderFence(new WorkerFence("me", 2, performance.now() + 60_000));
    await vi.advanceTimersByTimeAsync(250);
    await expect(waiting).resolves.toBe(true);
  });
  it("gives up false after the timeout", async () => {
    vi.useFakeTimers();
    const waiting = waitForWorkerLeadership(45_000);
    await vi.advanceTimersByTimeAsync(45_500);
    await expect(waiting).resolves.toBe(false);
  });
});

describe("holdUntilDeadline", () => {
  it("resolves at the deadline", async () => {
    vi.useFakeTimers();
    const holding = holdUntilDeadline(Date.now() + 45_000);
    let done = false; void holding.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(done).toBe(true);
  });
  it("returns early once shutdown began", async () => {
    vi.useFakeTimers();
    const holding = holdUntilDeadline(Date.now() + 45_000);
    await stopStartedWorkers();
    await vi.advanceTimersByTimeAsync(300);
    await expect(holding).resolves.toBeUndefined();
  });
});
