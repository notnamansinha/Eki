import type { Request, Response } from "express";
import { verifyWorkerTick } from "../lib/workerTickAuth";
import { ensureWorkersStarted, holdUntilDeadline, waitForWorkerLeadership } from "../services/workerStartup";

export const WORKER_TICK_WAIT_MS = 45_000;

/**
 * Daily Cloud Scheduler tick (issue #591). A call without a valid OIDC token
 * gets 401 before anything else runs; a valid one starts the workers and waits
 * up to 45 s for the lease. When this tick started the workers, the request
 * stays open for the whole 45 s budget, because under request billing the
 * instance gets CPU only while a request is open, and the first retention,
 * privacy, reconciliation and fleet passes need it. Every authenticated tick
 * logs one line. Always 204 after authentication: a peer holding the lease is
 * not a failure.
 */
export async function workerTickHandler(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");
  if (!(await verifyWorkerTick(req.get("authorization")))) {
    res.status(401).json({ error: "Invalid worker tick credentials." });
    return;
  }
  const deadline = Date.now() + WORKER_TICK_WAIT_MS;
  const startedNow = ensureWorkersStarted("tick");
  const leader = await waitForWorkerLeadership(WORKER_TICK_WAIT_MS);
  console.log(`[Worker] Tick accepted (started by this tick: ${startedNow === true}, leader: ${leader}).`);
  if (!leader) console.warn("[Worker] Tick finished without holding the lease within 45 s.");
  if (startedNow === true) await holdUntilDeadline(deadline);
  res.status(204).end();
}
