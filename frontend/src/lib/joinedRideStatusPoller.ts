import { ApiError } from "./apiClient";

/** Gaps after each check: 15-30-60-120-240 s, then a 300 s ceiling (issue #592 D1). */
export const STATUS_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000, 240_000, 300_000] as const;
export const STATUS_FIRST_CHECK_MAX_MS = 5_000;
export const STATUS_ONLINE_SPREAD_MS = 5_000;
export const STATUS_JITTER = 0.2;
export const STATUS_MIN_RECHECK_MS = 15_000;
export const STATUS_ABSENCE_LIMIT_MS = 30 * 60_000;
export const STATUS_TROUBLE_AFTER_FAILURES = 3;

/** Thrown by the check itself for a failure that must stop polling (identity mismatch). */
export class FatalStatusError extends Error {}

const TRANSIENT_CODES = new Set(["NETWORK_TIMEOUT", "BACKEND_UNAVAILABLE"]);

/** Offline, timeouts, 408, 429, 5xx and the 10 s auth timeout retry; denial, 404 and mismatch stop (D4). */
export function isTransientStatusError(error: unknown): boolean {
  if (error instanceof FatalStatusError) return false;
  if (error instanceof ApiError) {
    if (error.status === null) return true;
    if (error.status === 408 || error.status === 429 || error.status >= 500) return true;
    return TRANSIENT_CODES.has(error.code);
  }
  return error instanceof Error && /timed out/i.test(error.message);
}

export function jitteredDelayMs(level: number, random: () => number): number {
  const base = STATUS_BACKOFF_STEPS_MS[Math.min(Math.max(level, 0), STATUS_BACKOFF_STEPS_MS.length - 1)];
  return Math.round(base * (1 + (random() * 2 - 1) * STATUS_JITTER));
}

export type StatusCheckOutcome = "nonterminal" | "done";
export interface StatusPollerEnv {
  now(): number;
  random(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** True while the tab is visible and the browser is online. */
  isEligible(): boolean;
}
export interface StatusPollerHandlers {
  run(signal: AbortSignal): Promise<StatusCheckOutcome>;
  onFatal(error: unknown): void;
  onPaused(paused: boolean): void;
  onTrouble(trouble: boolean): void;
}

/**
 * Backoff state for one joined session. It outlives effect re-runs: stop() only detaches
 * the timer, so the level, last-check time, absence clock and any in-flight check survive,
 * and the next start() re-attaches to that check instead of firing another (a reconnect on
 * return bumps the effect's deps up to twice while the return check may still be in flight).
 * A check that answers while no effect run is attached (a readiness gate closed) is dropped
 * and does not count as the last check. dispose() aborts the in-flight check; call it when
 * the poller is discarded (bus reappeared, new ride, Retry / Check now, unmount).
 * Create a new poller to reset.
 */
export class JoinedRideStatusPoller {
  private level = 0;
  private failures = 0;
  private lastCheckAt: number | null = null;
  private ineligibleSince: number | null = null;
  private nextDueAt: number | null = null;
  private absenceStartedAt: number | null = null;
  private timer: unknown;
  private running = false;
  private active = false;
  private paused = false;
  private ended = false;
  private disposed = false;
  private controller: AbortController | null = null;
  private handlers: StatusPollerHandlers | null = null;

  /** `firstCheckMaxMs` spreads the first check; 0 checks at once (a person tapped Check now or Retry). */
  constructor(private readonly env: StatusPollerEnv, private readonly firstCheckMaxMs = STATUS_FIRST_CHECK_MAX_MS) {}

  /**
   * Attach to a (new) effect run. A check still in flight from the previous run is kept and
   * reports to these handlers. Otherwise applies the return rule: check at once only if the
   * last check is over 15 s old.
   */
  start(handlers: StatusPollerHandlers) {
    if (this.disposed) return;
    this.handlers = handlers; this.active = true; this.controller ??= new AbortController();
    this.absenceStartedAt ??= this.env.now();
    // Started while hidden or offline (the bus left while the phone was locked): that time is not waiting either.
    if (!this.env.isEligible()) this.ineligibleSince ??= this.env.now();
    if (this.ended || this.paused) return;
    if (this.lastCheckAt === null) { this.nextDueAt ??= this.env.now() + this.env.random() * this.firstCheckMaxMs; this.schedule(); return; }
    this.returned(0);
  }

  /** Detach from an effect run (re-run or early return). Clears the timer but keeps an in-flight check. */
  stop() {
    this.active = false; this.clear();
  }

  /** True while an effect run is attached. A check's answer is only applied while attached. */
  get attached() { return this.active && !this.disposed; }

  /** Discard the poller: abort the in-flight check and never check again. */
  dispose() {
    this.disposed = true; this.active = false; this.running = false; this.clear();
    this.controller?.abort(); this.controller = null;
  }

  /** Tab became visible or hidden, browser went online or offline. */
  resume(kind: "return" | "online" = "return") {
    if (!this.active || this.ended) return;
    // Time spent hidden or offline is not time the passenger waited: keep it out of the absence clock.
    if (!this.env.isEligible()) this.ineligibleSince ??= this.env.now();
    else if (this.ineligibleSince !== null) {
      if (this.absenceStartedAt !== null) this.absenceStartedAt += this.env.now() - this.ineligibleSince;
      this.ineligibleSince = null;
    }
    if (this.paused) {
      if (!this.env.isEligible()) return;
      this.paused = false; this.absenceStartedAt = this.env.now(); this.handlers?.onPaused(false);
    }
    this.returned(kind === "online" ? STATUS_ONLINE_SPREAD_MS : 0);
  }

  private returned(spreadMs: number) {
    if (!this.env.isEligible()) { this.clear(); return; }
    if (this.running) return;
    const last = this.lastCheckAt;
    if (last !== null && this.env.now() - last >= STATUS_MIN_RECHECK_MS) {
      if (spreadMs > 0) { this.nextDueAt = this.env.now() + this.env.random() * spreadMs; this.schedule(); }
      else void this.check();
    } else this.schedule();
  }

  private clear() { if (this.timer !== undefined) { this.env.clearTimer(this.timer); this.timer = undefined; } }

  private schedule() {
    this.clear();
    if (!this.active || this.paused || this.ended || this.running || !this.env.isEligible()) return;
    const delay = Math.max(0, (this.nextDueAt ?? this.env.now()) - this.env.now());
    this.timer = this.env.setTimer(() => { this.timer = undefined; void this.check(); }, delay);
  }

  private async check() {
    if (!this.active || this.paused || this.ended || this.running || !this.env.isEligible() || !this.handlers || !this.controller) return;
    const previousCheckAt = this.lastCheckAt;
    this.clear(); this.running = true; this.lastCheckAt = this.env.now();
    const signal = this.controller.signal;
    // Results go to the handlers attached now, which may belong to a later effect run of the
    // same session than the one that started the check. Only dispose() makes a check stale; an
    // answer that arrives while detached is dropped, so the next start() checks again at once.
    const stale = () => {
      if (this.disposed || signal.aborted) return true;
      if (this.active) return false;
      this.running = false; this.lastCheckAt = previousCheckAt; return true;
    };
    try {
      const outcome = await this.handlers.run(signal);
      if (stale()) return;
      this.running = false; this.failures = 0; this.handlers?.onTrouble(false);
      if (outcome === "done") { this.ended = true; return; }
      this.afterCheck(undefined);
    } catch (error) {
      if (stale()) return;
      this.running = false;
      if (!isTransientStatusError(error)) { this.ended = true; this.handlers?.onFatal(error); return; }
      this.failures += 1;
      if (this.failures >= STATUS_TROUBLE_AFTER_FAILURES) this.handlers?.onTrouble(true);
      this.afterCheck(error instanceof ApiError ? error.retryAfterMs : undefined);
    }
  }

  private afterCheck(retryAfterMs: number | undefined) {
    const now = this.env.now();
    let delay = jitteredDelayMs(this.level, this.env.random);
    this.level = Math.min(this.level + 1, STATUS_BACKOFF_STEPS_MS.length - 1);
    if (retryAfterMs !== undefined && retryAfterMs > delay) delay = retryAfterMs;
    this.nextDueAt = now + delay;
    if (this.nextDueAt - (this.absenceStartedAt ?? now) > STATUS_ABSENCE_LIMIT_MS) {
      this.paused = true; this.handlers?.onPaused(true); return;
    }
    this.schedule();
  }
}

export const browserStatusPollerEnv: StatusPollerEnv = {
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  isEligible: () => document.visibilityState === "visible" && navigator.onLine,
};
