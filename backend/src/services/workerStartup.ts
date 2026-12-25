import { currentWorkerFence } from "../lib/workerFence";

/** What woke the workers; logged once per process (issue #591). */
export type WorkerTrigger = "boot" | "device" | "admin" | "privacy" | "tick";
export type WorkerStartMode = "eager" | "lazy";

type WorkerStarters = {
  startCoordinator: () => () => Promise<void>;
  startRouteWatcher: () => () => void;
};

let starters: WorkerStarters | null = null;
let started: { stopWorkers: () => Promise<void>; stopRoutes: () => void } | null = null;
let closed = false;

/**
 * Reads WORKER_START_MODE: `eager` (default) starts the workers at listen,
 * `lazy` only after an authenticated trigger. Any other value stops startup.
 */
export function workerStartMode(env: NodeJS.ProcessEnv = process.env): WorkerStartMode {
  const value = env.WORKER_START_MODE?.trim().toLowerCase();
  if (!value) return "eager";
  if (value === "eager" || value === "lazy") return value;
  throw new RangeError("WORKER_START_MODE must be eager or lazy.");
}

/**
 * Supplies the worker constructors. The server registers them once at boot, so
 * route modules can trigger a start without importing the worker graph.
 */
export function configureWorkerStartup(next: WorkerStarters): void {
  starters = next;
}

/**
 * Starts the worker coordinator and the route watcher once per process.
 * Synchronous and non-throwing, so a trigger never slows or fails a response;
 * a no-op after shutdown began or when no starters are registered. Returns
 * true only when this call started them.
 */
export function ensureWorkersStarted(trigger: WorkerTrigger): boolean {
  if (started || closed || !starters) return false;
  try {
    const stopRoutes = starters.startRouteWatcher();
    let stopWorkers: () => Promise<void>;
    try {
      stopWorkers = starters.startCoordinator();
    } catch (error) {
      stopRoutes();
      throw error;
    }
    started = { stopRoutes, stopWorkers };
    console.log(`[Worker] Background workers started (trigger: ${trigger}).`);
    return true;
  } catch (error) {
    console.error("[Worker] Background workers failed to start; the next trigger retries.", error);
    return false;
  }
}

/**
 * True while this process has started workers that shutdown has not stopped.
 * ensureWorkersStarted returns false both for "already running" and for a
 * failed start, so callers that must tell them apart check this afterwards.
 */
export function workersRunning(): boolean {
  return started !== null;
}

/** Resolves at `untilMs` (epoch milliseconds) or as soon as shutdown begins. */
export async function holdUntilDeadline(untilMs: number, pollMs = 250): Promise<void> {
  while (!closed && Date.now() < untilMs) {
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, untilMs - Date.now()))));
  }
}

/**
 * Waits until this process holds the worker lease or the time runs out. It asks
 * the fence, not the leader flag: on an idle instance the lease can lapse
 * before the overdue timer that clears the flag has run.
 */
export async function waitForWorkerLeadership(timeoutMs: number, pollMs = 250): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (currentWorkerFence() === null) {
    if (closed || Date.now() >= deadline) return false;
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
  }
  return true;
}

/** Marks shutdown and stops whatever was started; later triggers do nothing. */
export async function stopStartedWorkers(): Promise<void> {
  closed = true;
  const current = started;
  started = null;
  current?.stopRoutes();
  await current?.stopWorkers();
}

/** Test seam: forget every module-level decision. */
export function resetWorkerStartupForTests(): void {
  starters = null;
  started = null;
  closed = false;
}
