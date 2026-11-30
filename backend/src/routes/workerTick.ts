import type { Request, Response } from "express";
import { verifyWorkerTick } from "../lib/workerTickAuth";
import { ensureWorkersStarted, waitForWorkerLeadership } from "../services/workerStartup";

export const WORKER_TICK_WAIT_MS = 45_000;

/**
 * Daily Cloud Scheduler tick (issue #591). A call without a valid OIDC token
 * gets 401 before anything else runs; a valid one starts the workers and waits
 * up to 45 s for the lease, so the instance stays busy while leadership and the
 * first sweeps begin. Always 204 after authentication: a peer holding the
 * lease is not a failure.
 */
export async function workerTickHandler(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");
  if (!(await verifyWorkerTick(req.get("authorization")))) {
    res.status(401).json({ error: "Invalid worker tick credentials." });
    return;
  }
  ensureWorkersStarted("tick");
  const leader = await waitForWorkerLeadership(WORKER_TICK_WAIT_MS);
  if (!leader) console.warn("[Worker] Tick finished without holding the lease within 45 s.");
  res.status(204).end();
}
