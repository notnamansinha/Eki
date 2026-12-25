import type { Request, Response } from "express";
import { sweepRidesNow } from "../lib/rideSweep";
import { verifyWorkerTick } from "../lib/workerTickAuth";
import { ensureWorkersStarted, holdUntilDeadline, waitForWorkerLeadership, workersRunning } from "../services/workerStartup";

export const WORKER_TICK_WAIT_MS = 45_000;
export const WORKER_TICK_RETRY_AFTER_S = 60;

async function rideSweepOutcome(deadline: number): Promise<"done" | "failed" | "running"> {
  const sweep = sweepRidesNow();
  if (!sweep) return "done";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = sweep.then(ok => (ok ? "done" as const : "failed" as const), () => "failed" as const);
  const expired = new Promise<"running">(resolve => { timer = setTimeout(() => resolve("running"), Math.max(0, deadline - Date.now())); });
  return Promise.race([settled, expired]).finally(() => clearTimeout(timer));
}

/**
 * Cloud Scheduler tick (issue #591). A call without a valid OIDC token
 * gets 401 before anything else runs; a valid one starts the workers and waits
 * up to 45 s for the lease. When this tick started the workers, the request
 * stays open for the whole 45 s budget, because under request billing the
 * instance gets CPU only while a request is open, and the first retention,
 * privacy, reconciliation and fleet passes need it. When the workers are not
 * running after the start attempt (a starter threw, or shutdown began) the
 * tick answers 503 at once so Cloud Scheduler records a failure and retries.
 * As the leader, the tick also runs the sweep that ends rides left open, or
 * joins the one in flight, and answers after it: 503 when it failed, and 204
 * when it is still running at 45 s, because its cursor is kept for the next one.
 * While the server sleeps nothing else ends a ride whose tracker is off.
 * Otherwise every authenticated tick logs one `Tick accepted` line and answers
 * 204: a peer holding the lease is not a failure.
 */
export async function workerTickHandler(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");
  if (!(await verifyWorkerTick(req.get("authorization")))) {
    res.status(401).json({ error: "Invalid worker tick credentials." });
    return;
  }
  const deadline = Date.now() + WORKER_TICK_WAIT_MS;
  const startedNow = ensureWorkersStarted("tick");
  if (!workersRunning()) {
    console.error("[Worker] Tick could not start the background workers; answering 503 so Cloud Scheduler retries.");
    res.set("Retry-After", String(WORKER_TICK_RETRY_AFTER_S));
    res.status(503).json({ error: "Background workers are not running." });
    return;
  }
  const leader = await waitForWorkerLeadership(WORKER_TICK_WAIT_MS);
  console.log(`[Worker] Tick accepted (started by this tick: ${startedNow === true}, leader: ${leader}).`);
  if (!leader) console.warn("[Worker] Tick finished without holding the lease within 45 s.");
  const sweep = leader ? await rideSweepOutcome(deadline) : "done";
  // Before either answer: the other first passes stop with the response.
  if (startedNow === true) await holdUntilDeadline(deadline);
  if (sweep === "failed") {
    console.error("[Worker] The tick's ride sweep failed; answering 503 so Cloud Scheduler retries.");
    res.set("Retry-After", String(WORKER_TICK_RETRY_AFTER_S));
    res.status(503).json({ error: "The ride sweep failed." });
    return;
  }
  if (sweep === "running") console.warn("[Worker] The tick's ride sweep is still running at 45 s; the next one continues it.");
  res.status(204).end();
}
