import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./apiClient";
import {
  FatalStatusError, JoinedRideStatusPoller, STATUS_BACKOFF_STEPS_MS, isTransientStatusError, jitteredDelayMs,
  type StatusCheckOutcome, type StatusPollerEnv, type StatusPollerHandlers,
} from "./joinedRideStatusPoller";

/** Deterministic clock and timers; random values come from a queue (default 0.5, which is zero jitter). */
function harness(opts: { random?: number[] } = {}) {
  let now = 1_000_000, nextId = 1, visible = true, online = true;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const randoms = [...(opts.random ?? [])];
  const env: StatusPollerEnv = {
    now: () => now, random: () => randoms.length ? randoms.shift()! : 0.5,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: id => { timers.delete(id as number); },
    isEligible: () => visible && online,
  };
  const results: Array<StatusCheckOutcome | Error> = [];
  const checks: number[] = [];
  const signals: AbortSignal[] = [];
  const run = vi.fn(async (signal: AbortSignal) => { checks.push(now); signals.push(signal); const next = results.shift() ?? "nonterminal"; if (next instanceof Error) throw next; return next; });
  const handlers = { run, onFatal: vi.fn(), onPaused: vi.fn(), onTrouble: vi.fn() } satisfies StatusPollerHandlers;
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = Math.max(now, due[1].at); due[1].fn(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    }
    now = end; await Promise.resolve();
  };
  return { env, handlers, checks, signals, results, advance, poller: new JoinedRideStatusPoller(env),
    setVisible: (v: boolean) => { visible = v; }, setOnline: (v: boolean) => { online = v; }, time: () => now };
}

describe("joined-ride status backoff schedule", () => {
  it("first check lands 0-5 s after start", async () => {
    const h = harness({ random: [0.8] }); const t0 = h.time();
    h.poller.start(h.handlers);
    await h.advance(3_999); expect(h.checks).toEqual([]);
    await h.advance(2); expect(h.checks).toEqual([t0 + 4_000]);
  });

  it("then waits 15-30-60-120-240-300-300 s with zero jitter", async () => {
    const h = harness({ random: [0] }); const t0 = h.time();
    h.poller.start(h.handlers);
    await h.advance(30 * 60_000 - 1);
    const gaps = h.checks.slice(1).map((at, i) => at - h.checks[i]);
    expect(h.checks[0]).toBe(t0);
    expect(gaps.slice(0, 6)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000]);
    expect(gaps.slice(5).every(gap => gap === 300_000)).toBe(true);
  });

  it("jitter stays within plus or minus 20% of every step", () => {
    STATUS_BACKOFF_STEPS_MS.forEach((base, level) => {
      expect(jitteredDelayMs(level, () => 0)).toBe(Math.round(base * 0.8));
      expect(jitteredDelayMs(level, () => 0.5)).toBe(base);
      expect(jitteredDelayMs(level, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * 1.2));
    });
    expect(jitteredDelayMs(99, () => 0.5)).toBe(300_000);
  });

  it("a 30 minute outage costs about 10 checks and then pauses", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers);
    await h.advance(60 * 60_000);
    expect(h.checks.length).toBeGreaterThanOrEqual(8); expect(h.checks.length).toBeLessThanOrEqual(11);
    expect(h.checks.at(-1)! - h.checks[0]).toBeLessThanOrEqual(30 * 60_000);
    expect(h.handlers.onPaused).toHaveBeenCalledWith(true);
  });
});

describe("return rule and resume", () => {
  it("returning within 15 s of a check does not check at once", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers); await h.advance(1);
    expect(h.checks).toHaveLength(1);
    await h.advance(5_000); h.poller.resume("return");
    await Promise.resolve(); expect(h.checks).toHaveLength(1);
  });

  it("returning more than 15 s after the last check checks at once", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers); await h.advance(1);
    h.setVisible(false); h.poller.resume("return");
    await h.advance(200_000);
    expect(h.checks).toHaveLength(1);
    h.setVisible(true); h.poller.resume("return"); await Promise.resolve(); await Promise.resolve();
    expect(h.checks).toHaveLength(2);
  });

  it("coming online waits a random 0-5 s before checking", async () => {
    const h = harness({ random: [0, 0.5, 0.6] });
    h.poller.start(h.handlers); await h.advance(1);
    h.setOnline(false); h.poller.resume("return"); await h.advance(100_000);
    h.setOnline(true); h.poller.resume("online");
    await h.advance(2_999); expect(h.checks).toHaveLength(1);
    await h.advance(2); expect(h.checks).toHaveLength(2);
  });

  it("stays paused after 30 min, then resumes on return and on a fresh poller (tap)", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers); await h.advance(60 * 60_000);
    const count = h.checks.length; await h.advance(60 * 60_000);
    expect(h.checks).toHaveLength(count);
    h.poller.resume("return"); await Promise.resolve(); await Promise.resolve();
    expect(h.checks).toHaveLength(count + 1); expect(h.handlers.onPaused).toHaveBeenLastCalledWith(false);
  });
});

describe("backoff survives effect re-runs", () => {
  it("stop then start keeps the level, so the gap keeps growing", async () => {
    const h = harness({ random: [0] }); const t0 = h.time();
    h.poller.start(h.handlers);
    await h.advance(15_000 + 30_000 + 1); // checks at 0, 15, 45
    expect(h.checks).toEqual([t0, t0 + 15_000, t0 + 45_000]);
    for (let i = 0; i < 5; i++) { h.poller.stop(); h.poller.start(h.handlers); await h.advance(1_000); }
    expect(h.checks).toHaveLength(3); // re-runs within 15 s of the last check never check again
    await h.advance(60_000);
    expect(h.checks.at(-1)).toBe(t0 + 45_000 + 60_000); // next gap is the 60 s step, not 15 s
  });

  it("a new poller starts again from the short schedule", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers); await h.advance(50_000); h.poller.stop();
    const fresh = new JoinedRideStatusPoller(h.env); const before = h.checks.length;
    fresh.start(h.handlers); await h.advance(5_000);
    expect(h.checks.length).toBe(before + 1);
    const first = h.checks.at(-1)!;
    await h.advance(15_000); expect(h.checks.at(-1)).toBe(first + 15_000);
  });
});

describe("aborted checks, hidden time and tapped checks", () => {
  it("effect re-runs keep an in-flight check instead of aborting it or firing another", async () => {
    const h = harness({ random: [0] });
    let finish: (outcome: StatusCheckOutcome) => void = () => {};
    let signal: AbortSignal | undefined;
    h.handlers.run.mockImplementationOnce(async (s: AbortSignal) => { signal = s; return new Promise<StatusCheckOutcome>(resolve => { finish = resolve; }); });
    h.poller.start(h.handlers); await h.advance(1);
    expect(h.handlers.run).toHaveBeenCalledOnce();
    const later = { run: h.handlers.run, onFatal: vi.fn(), onPaused: vi.fn(), onTrouble: vi.fn() } satisfies StatusPollerHandlers;
    for (let i = 0; i < 3; i++) { h.poller.stop(); h.poller.start(later); await h.advance(500); }
    expect(h.handlers.run).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(false);
    finish("nonterminal"); await Promise.resolve(); await Promise.resolve();
    expect(later.onTrouble).toHaveBeenCalledWith(false); // the result reaches the handlers attached now
    expect(h.handlers.onTrouble).not.toHaveBeenCalled();
    await h.advance(15_000); expect(h.handlers.run).toHaveBeenCalledTimes(2); // the backoff continues from that check
  });

  it("drops an answer that arrives while detached and checks again at once on the next start", async () => {
    const h = harness({ random: [0] });
    let finish: (outcome: StatusCheckOutcome) => void = () => {};
    h.handlers.run.mockImplementationOnce(async () => new Promise<StatusCheckOutcome>(resolve => { finish = resolve; }));
    h.poller.start(h.handlers); await h.advance(1);
    h.poller.stop(); // a readiness gate closed: the effect returns early and does not re-attach
    finish("done"); await Promise.resolve(); await Promise.resolve();
    expect(h.handlers.onTrouble).not.toHaveBeenCalled();
    h.poller.start(h.handlers); await h.advance(1);
    expect(h.handlers.run).toHaveBeenCalledTimes(2); // "done" was dropped, and the dropped check is not the last check
  });

  it("dispose aborts the in-flight check and never checks again", async () => {
    const h = harness({ random: [0] });
    let signal: AbortSignal | undefined;
    h.handlers.run.mockImplementationOnce(async (s: AbortSignal) => { signal = s; return new Promise<StatusCheckOutcome>(() => {}); });
    h.poller.start(h.handlers); await h.advance(1);
    h.poller.dispose();
    expect(signal?.aborted).toBe(true);
    h.poller.start(h.handlers); h.poller.resume("return"); await h.advance(10 * 60_000);
    expect(h.handlers.run).toHaveBeenCalledOnce();
  });

  it("hidden time does not count towards the 30 minute absence limit", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers); await h.advance(20 * 60_000);
    h.setVisible(false); h.poller.resume("return"); await h.advance(60 * 60_000);
    h.setVisible(true); h.poller.resume("return"); await h.advance(5 * 60_000);
    expect(h.handlers.onPaused).not.toHaveBeenCalled();
    await h.advance(15 * 60_000);
    expect(h.handlers.onPaused).toHaveBeenCalledWith(true);
  });

  it("time hidden before the poller started does not count towards the absence limit either", async () => {
    // The bus left the live data while the phone was locked; the rider unlocks it 35 min later.
    const h = harness({ random: [0] });
    h.setVisible(false); h.poller.start(h.handlers); await h.advance(35 * 60_000);
    expect(h.checks).toHaveLength(0);
    h.setVisible(true); h.poller.resume("return"); await h.advance(1);
    expect(h.checks).toHaveLength(1);
    expect(h.handlers.onPaused).not.toHaveBeenCalled();
  });

  it("flapping connectivity never fires two checks closer than the jittered 15 s step", async () => {
    const h = harness({ random: [0] });
    h.poller.start(h.handlers); await h.advance(1);
    for (let i = 0; i < 120; i++) {
      const online = i % 2 === 1; h.setOnline(online);
      h.poller.resume(online ? "online" : "return"); await h.advance(1_500);
    }
    const gaps = h.checks.slice(1).map((at, i) => at - h.checks[i]);
    expect(gaps.length).toBeGreaterThan(0);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(15_000 * 0.8);
  });

  it("a poller made for a tap checks at once, not after 0-5 s", async () => {
    const h = harness({ random: [0.99] }); const t0 = h.time();
    const tapped = new JoinedRideStatusPoller(h.env, 0);
    tapped.start(h.handlers); await h.advance(1);
    expect(h.checks).toEqual([t0]);
  });
});

describe("errors", () => {
  const transient = [
    new ApiError("x", "NETWORK_TIMEOUT", null), new ApiError("x", "BACKEND_UNAVAILABLE", 503), new ApiError("x", "HTTP_ERROR", 408),
    new ApiError("x", "HTTP_ERROR", 429), new ApiError("x", "HTTP_ERROR", 500), new ApiError("x", "NETWORK_TIMEOUT", null),
    new Error("Ride status authentication timed out."),
  ];
  const fatal = [new ApiError("x", "HTTP_ERROR", 403), new ApiError("x", "HTTP_ERROR", 404), new FatalStatusError("mismatch"), new Error("Ride status is unavailable for this account.")];
  it.each(transient)("treats %j as transient", error => { expect(isTransientStatusError(error)).toBe(true); });
  it.each(fatal)("treats %j as fatal", error => { expect(isTransientStatusError(error)).toBe(false); });

  it("transient failures retry on the backoff, notice only after 3, and clear on success", async () => {
    const h = harness({ random: [0] });
    h.results.push(new ApiError("x", "BACKEND_UNAVAILABLE", 503), new ApiError("x", "BACKEND_UNAVAILABLE", 503), new ApiError("x", "BACKEND_UNAVAILABLE", 503), "nonterminal");
    h.poller.start(h.handlers);
    await h.advance(1 + 15_000 + 30_000);
    expect(h.checks).toHaveLength(3);
    expect(h.handlers.onTrouble).toHaveBeenCalledTimes(1); expect(h.handlers.onTrouble).toHaveBeenCalledWith(true);
    expect(h.handlers.onFatal).not.toHaveBeenCalled();
    await h.advance(60_000);
    expect(h.checks).toHaveLength(4); expect(h.handlers.onTrouble).toHaveBeenLastCalledWith(false);
  });

  it("honours Retry-After when it is longer than the backoff gap", async () => {
    const h = harness({ random: [0] }); const t0 = h.time();
    h.results.push(new ApiError("x", "HTTP_ERROR", 429, undefined, false, 90_000));
    h.poller.start(h.handlers); await h.advance(89_000);
    expect(h.checks).toEqual([t0]); await h.advance(1_001);
    expect(h.checks).toEqual([t0, t0 + 90_000]);
  });

  it.each(fatal)("stops on %j and reports it", async error => {
    const h = harness({ random: [0] }); h.results.push(error);
    h.poller.start(h.handlers); await h.advance(10 * 60_000);
    expect(h.checks).toHaveLength(1); expect(h.handlers.onFatal).toHaveBeenCalledWith(error);
  });

  it("stops after a terminal outcome", async () => {
    const h = harness({ random: [0] }); h.results.push("done");
    h.poller.start(h.handlers); await h.advance(10 * 60_000);
    expect(h.checks).toHaveLength(1);
  });
});
