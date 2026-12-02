import { Timestamp } from "firebase-admin/firestore";
import { db } from "../lib/firebaseAdmin";
import { workerSet } from "../lib/workerFence";

/** The retention sweep runs at most once per this interval. */
export const RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A trigger that arrives slightly early (scheduler jitter, clock skew) still runs, so a sweep is not pushed back a whole extra day. */
export const RETENTION_SWEEP_TOLERANCE_MS = 15 * 60 * 1000;
const STATE = "_retention_state";
const DAILY_SWEEP = "daily_sweep";
const markerRef = () => db.collection(STATE).doc(DAILY_SWEEP);

/** True unless a sweep completed less than 24 h (minus a 15 min tolerance) before `now`. A missing, malformed or future marker means "run". */
export async function retentionSweepIsDue(now: number): Promise<boolean> {
  const completedAt = (await markerRef().get()).data()?.completedAt;
  const millis = completedAt instanceof Timestamp ? completedAt.toMillis() : completedAt;
  if (typeof millis !== "number" || !Number.isSafeInteger(millis) || millis > now) return true;
  return now - millis >= RETENTION_SWEEP_INTERVAL_MS - RETENTION_SWEEP_TOLERANCE_MS;
}

/** Call only after every part of a sweep succeeded. Fenced, so a lost lease throws and leaves the marker alone. */
export async function recordRetentionSweepSuccess(now: number): Promise<void> {
  await workerSet(db, markerRef(), { completedAt: now }, { merge: true });
}
