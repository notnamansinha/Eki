import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

const state = vi.hoisted(() => ({ verify: vi.fn(), ensure: vi.fn(), wait: vi.fn(), hold: vi.fn(), running: vi.fn(), sweep: vi.fn() }));
vi.mock("../lib/workerTickAuth", () => ({ verifyWorkerTick: state.verify }));
vi.mock("../services/workerStartup", () => ({ ensureWorkersStarted: state.ensure, waitForWorkerLeadership: state.wait, holdUntilDeadline: state.hold, workersRunning: state.running }));
vi.mock("../lib/rideSweep", () => ({ sweepRidesNow: state.sweep }));
import { workerTickHandler, WORKER_TICK_RETRY_AFTER_S, WORKER_TICK_WAIT_MS } from "./workerTick";

function call() {
  const res = { set: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), json: vi.fn(), end: vi.fn() };
  return workerTickHandler({ get: () => "Bearer t" } as unknown as Request, res as unknown as Response).then(() => res);
}

beforeEach(() => {
  vi.restoreAllMocks();
  state.verify.mockReset().mockResolvedValue(true);
  state.ensure.mockReset().mockReturnValue(false);
  state.hold.mockReset().mockResolvedValue(undefined);
  state.wait.mockReset().mockResolvedValue(true);
  state.running.mockReset().mockReturnValue(true);
  state.sweep.mockReset().mockResolvedValue(true);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("daily worker tick", () => {
  it("rejects a bad token with 401 before starting or waiting", async () => {
    state.verify.mockResolvedValue(false);
    const res = await call();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(state.ensure).not.toHaveBeenCalled();
    expect(state.wait).not.toHaveBeenCalled();
  });

  it("starts the workers with the tick trigger and waits up to 45 seconds", async () => {
    const res = await call();
    expect(state.ensure).toHaveBeenCalledWith("tick");
    expect(WORKER_TICK_WAIT_MS).toBe(45_000);
    expect(state.wait).toHaveBeenCalledWith(45_000);
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it("holds the request to the 45 s deadline only when this tick started the workers", async () => {
    state.ensure.mockReturnValue(true);
    const before = Date.now();
    await call();
    expect(state.hold).toHaveBeenCalledTimes(1);
    const deadline = state.hold.mock.calls[0][0] as number;
    expect(deadline).toBeGreaterThanOrEqual(before + WORKER_TICK_WAIT_MS);
    expect(deadline).toBeLessThanOrEqual(Date.now() + WORKER_TICK_WAIT_MS);
    state.hold.mockClear();
    state.ensure.mockReturnValue(false);
    await call();
    expect(state.hold).not.toHaveBeenCalled();
  });

  it("logs one line per authenticated tick, including when the workers were already running", async () => {
    await call();
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(console.log).mock.calls[0][0])).toContain("Tick accepted");
    vi.mocked(console.log).mockClear();
    state.verify.mockResolvedValue(false);
    await call();
    expect(console.log).not.toHaveBeenCalled();
  });

  // The server sleeps between calls, so an unfinished sweep would stop with the response.
  it("answers only after the ride sweep settled, also when the workers were already running", async () => {
    for (const startedNow of [true, false]) {
      state.ensure.mockReturnValue(startedNow);
      let finish!: (ok: boolean) => void; let answered = false;
      state.sweep.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
      const response = call().then(res => { answered = true; return res; });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(answered).toBe(false);
      finish(true);
      expect((await response).status).toHaveBeenCalledWith(204);
    }
    expect(state.sweep).toHaveBeenCalledTimes(2);
  });

  it.each([["reports a failure", () => Promise.resolve(false)], ["throws", () => Promise.reject(new Error("lease lost"))]])(
    "answers 503 when the ride sweep %s, so Cloud Scheduler records it and retries", async (_name, sweep) => {
      state.sweep.mockImplementation(sweep);
      const res = await call();
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.set).toHaveBeenCalledWith("Retry-After", String(WORKER_TICK_RETRY_AFTER_S));
      expect(res.end).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalled();
    });

  // The first retention, privacy and fleet passes of a waking server get CPU only while this request is open.
  it("holds a waking server's request to the deadline before answering 503 for a failed ride sweep", async () => {
    state.ensure.mockReturnValue(true);
    state.sweep.mockResolvedValue(false);
    let release!: () => void; let answered = false;
    state.hold.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const response = call().then(res => { answered = true; return res; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(state.hold).toHaveBeenCalledTimes(1);
    expect(answered).toBe(false);
    release();
    expect((await response).status).toHaveBeenCalledWith(503);
  });

  it("stops waiting for a slow ride sweep at the 45 s deadline and answers 204, because its cursor is kept", async () => {
    vi.useFakeTimers();
    state.sweep.mockReturnValue(new Promise<boolean>(() => undefined));
    const response = call();
    await vi.advanceTimersByTimeAsync(WORKER_TICK_WAIT_MS + 1);
    expect((await response).status).toHaveBeenCalledWith(204);
    expect(console.warn).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("answers 204 without a sweep when leadership was lost again before it could start", async () => {
    state.sweep.mockReturnValue(null);
    expect((await call()).status).toHaveBeenCalledWith(204);
  });

  it("still answers 204 when a peer holds the lease", async () => {
    state.wait.mockResolvedValue(false);
    const res = await call();
    expect(state.sweep).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(204);
    expect(console.warn).toHaveBeenCalled();
  });

  it("answers 503 at once, without waiting or logging Tick accepted, when the workers failed to start", async () => {
    state.ensure.mockReturnValue(false);
    state.running.mockReturnValue(false);
    const res = await call();
    expect(state.ensure).toHaveBeenCalledWith("tick");
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith("Retry-After", String(WORKER_TICK_RETRY_AFTER_S));
    expect(res.end).not.toHaveBeenCalled();
    expect(state.wait).not.toHaveBeenCalled();
    expect(state.hold).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  it("answers 204 when the workers were already running before the tick", async () => {
    state.ensure.mockReturnValue(false);
    state.running.mockReturnValue(true);
    const res = await call();
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.status).not.toHaveBeenCalledWith(503);
  });
});
