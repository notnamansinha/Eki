import { randomUUID } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../lib/firebaseAdmin";
import { workerTransaction } from "../lib/workerFence";
import { OPERATION_EXECUTOR_ID, trackFleetLock, type OperationExecutionContext } from "./httpOperations";

/** Set by the leader's coordinator (issue #596, D7); a no-op on instances that are not leader. */
let reconcileKick: (() => void) | null = null;
let kickTimer: NodeJS.Timeout | null = null;
/**
 * A reconcile holds the fleet lock for a whole page, so a run that started the
 * moment a change finished would answer the admin's next change with a 409.
 * Wait for a quiet period instead; a burst of edits becomes one run.
 */
export const FLEET_RECONCILE_KICK_DEBOUNCE_MS = 30_000;
export function setFleetReconcileKick(kick: (() => void) | null): void {
  reconcileKick = kick;
  if (!kick && kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
}
/** Asks the leader to run one fleet reconciliation soon, after an admin fleet change. */
export function requestFleetReconcile(): void {
  if (!reconcileKick) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => {
    kickTimer = null;
    try { reconcileKick?.(); } catch { /* the hourly run still happens */ }
  }, FLEET_RECONCILE_KICK_DEBOUNCE_MS);
  kickTimer.unref();
}

export class FleetReconciliationBusy extends Error {
  constructor() {
    super("Fleet authorization is running or awaiting stopped-executor recovery. Inspect GET /api/v2/fleet-reconciliation-jobs/lock and use guarded recovery only after verifying the previous executor has stopped.");
  }
}
/** No expiry takeover; every fleet Auth-changing path shares the same durable mutex. */
export async function withFleetLock<T>(operationId: string | null, work: () => Promise<T>, context?: OperationExecutionContext, auditOperationId: string | null = null, privacyRequestId: string | null = null): Promise<T> {
  const lockRef = db.collection("_fleet_reconciliation_locks").doc("singleton");
  const owner = randomUUID(); const untrack = trackFleetLock(owner);
  try {
    await context?.checkpoint({ phase: "locking" });
    await workerTransaction(db, async transaction => {
      context?.assertActive(); const lock = await transaction.get(lockRef);
      if (lock.exists) throw new FleetReconciliationBusy();
      context?.assertActive();
      transaction.create(lockRef, { owner, operationId, auditOperationId, privacyRequestId, executorId: OPERATION_EXECUTOR_ID, createdAt: FieldValue.serverTimestamp() });
    });
    try { return await work(); }
    finally {
      await db.runTransaction(async transaction => {
        const lock = await transaction.get(lockRef);
        if (lock.data()?.owner === owner) transaction.delete(lockRef);
      });
    }
  } finally { untrack(); }
}
