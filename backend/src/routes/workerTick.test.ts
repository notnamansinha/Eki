import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

const state = vi.hoisted(() => ({ verify: vi.fn(), ensure: vi.fn(), wait: vi.fn() }));
vi.mock("../lib/workerTickAuth", () => ({ verifyWorkerTick: state.verify }));
vi.mock("../services/workerStartup", () => ({ ensureWorkersStarted: state.ensure, waitForWorkerLeadership: state.wait }));
import { workerTickHandler, WORKER_TICK_WAIT_MS } from "./workerTick";

function call() {
  const res = { set: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), json: vi.fn(), end: vi.fn() };
  return workerTickHandler({ get: () => "Bearer t" } as unknown as Request, res as unknown as Response).then(() => res);
}

beforeEach(() => {
  state.verify.mockReset().mockResolvedValue(true);
  state.ensure.mockReset();
  state.wait.mockReset().mockResolvedValue(true);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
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

  it("still answers 204 when a peer holds the lease", async () => {
    state.wait.mockResolvedValue(false);
    const res = await call();
    expect(res.status).toHaveBeenCalledWith(204);
    expect(console.warn).toHaveBeenCalled();
  });
});
