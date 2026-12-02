import { assertWorkerLeadership, workerWrite, workerSet, workerDelete } from "../lib/workerFence";
import { FieldPath, Timestamp, type DocumentReference, type Query } from "firebase-admin/firestore";
import { db } from "../lib/firebaseAdmin";
import { deleteTerminalRideHistory } from "./rideHistoryDeletion";
import { firebaseRtdbRetentionStore } from "./firebaseRtdbRetention";
import { readGeometryUnreferencedRetentionMs, runRtdbRetentionSweep } from "./rtdbRetention";
import { readBooleanEnv } from "../lib/booleanEnv";
import {
  recordRetentionSweepSuccess,
  retentionSweepIsDue,
  RETENTION_SWEEP_INTERVAL_MS,
  RETENTION_SWEEP_TOLERANCE_MS,
} from "./retentionSweepMarker";

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 200;
const DELETION_JOBS = "_retention_deletion_jobs";

// Longer windows predate every record; cap them so a "keep forever" value
// cannot produce an out-of-range Firestore Timestamp and abort every sweep.
const MAX_RETENTION_DAYS = 36_500;

function readDays(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(parsed, MAX_RETENTION_DAYS) : fallback;
}

async function deleteDocuments(query: Query, recursive = false): Promise<number> {
  let deleted = 0;
  while (true) {
    const snapshot = await query.limit(BATCH_SIZE).get();
    if (snapshot.empty) break;
    if (recursive) {
      for (const document of snapshot.docs) await deleteRideSession(document.ref);
    } else {
      await workerWrite(db, batch => { snapshot.docs.forEach((document) => batch.delete(document.ref)); });
    }
    deleted += snapshot.size;
  }
  return deleted;
}

async function deleteRideSession(sessionRef: DocumentReference): Promise<void> {
  const jobRef = db.collection(DELETION_JOBS).doc(sessionRef.id);
  // recursiveDelete can remove the parent even when a descendant fails. Keep
  // an independent durable reference until every descendant was removed, so
  // the next sweep can retry even when the age query no longer finds a parent.
  await workerSet(db, jobRef, { requestedAt: Timestamp.now() }, { merge: true });
  assertWorkerLeadership();
  await db.recursiveDelete(sessionRef);
  await workerDelete(db, jobRef);
}

async function resumeRideDeletions(): Promise<number> {
  let resumed = 0;
  while (true) {
    const jobs = await db.collection(DELETION_JOBS)
      .orderBy(FieldPath.documentId()).limit(BATCH_SIZE).get();
    if (jobs.empty) return resumed;
    for (const job of jobs.docs) {
      assertWorkerLeadership();
      await db.recursiveDelete(db.collection("ride_sessions").doc(job.id));
      await workerDelete(db, job.ref);
      resumed += 1;
    }
  }
}

async function resumeManualHistoryDeletions(): Promise<number> {
  let resumed = 0;
  while (true) {
    const jobs = await db.collection("_ride_history_deletion_jobs")
      .orderBy(FieldPath.documentId()).limit(BATCH_SIZE).get();
    if (jobs.empty) return resumed;
    for (const job of jobs.docs) {
      await deleteTerminalRideHistory(db, job.id);
      resumed += 1;
    }
  }
}

export function isRetentionSweeperEnabled(
  value: string | undefined,
  nodeEnv = process.env.NODE_ENV,
): boolean {
  const normalized = value?.trim().toLowerCase();
  if (nodeEnv === "production" && normalized !== "true") {
    throw new Error(
      "RETENTION_SWEEPER_ENABLED=true is required in production to enforce the approved data-retention schedule.",
    );
  }
  return normalized === "true";
}

export function assertRetentionConfiguration(
  value: string | undefined,
  nodeEnv = process.env.NODE_ENV,
): void {
  void isRetentionSweeperEnabled(value, nodeEnv);
  // A bad period refuses startup instead of failing every sweep.
  void readGeometryUnreferencedRetentionMs();
}

/** `skipped`: the daily gate said not yet. `dry-run`: swept with RTDB deletion off, marker unchanged. */
export type RetentionSweepOutcome = "skipped" | "completed" | "dry-run";

export async function runRetentionSweep(now = Date.now()): Promise<RetentionSweepOutcome> {
  // At most one sweep per 24 h across restarts and replicas. The marker moves
  // only after a fully successful sweep, so a failed or superseded run retries.
  if (!(await retentionSweepIsDue(now))) {
    console.log("[Retention] Sweep skipped: the last successful sweep is less than 24 h old.");
    return "skipped";
  }
  // Dry run covers the RTDB sweep only; it logs candidates and deletes nothing there.
  const rtdbDryRun = readBooleanEnv("RTDB_RETENTION_DRY_RUN", false);
  const geometryRetentionMs = readGeometryUnreferencedRetentionMs();
  const resumedRideDeletions = await resumeRideDeletions();
  const resumedManualHistoryDeletions = await resumeManualHistoryDeletions();
  const rideDays = readDays(process.env.RIDE_SESSION_RETENTION_DAYS, 180);
  const feedbackDays = readDays(process.env.FEEDBACK_RETENTION_DAYS, 180);
  const tripDays = readDays(process.env.COMPLETED_TRIP_RETENTION_DAYS, 180);
  const operationDays = readDays(process.env.OPERATION_LOG_RETENTION_DAYS, 90);

  // Categories are independent: one failing category must not abandon the
  // others mid-flight or skip the RTDB sweep. Failures are reported afterwards.
  const outcomes = await Promise.allSettled([
    deleteDocuments(
      db.collection("ride_sessions")
        .where("status", "in", ["completed", "failed", "interrupted"])
        .where("endTime", "<", now - rideDays * DAY_MS)
        .orderBy("endTime")
        .orderBy(FieldPath.documentId()),
      true,
    ),
    deleteDocuments(
      db.collection("feedbacks")
        .where("timestamp", "<", Timestamp.fromMillis(now - feedbackDays * DAY_MS))
        .orderBy("timestamp")
        .orderBy(FieldPath.documentId()),
    ),
    deleteDocuments(
      db.collection("completed_trips")
        .where("completedAt", "<", new Date(now - tripDays * DAY_MS).toISOString())
        .orderBy("completedAt")
        .orderBy(FieldPath.documentId()),
    ),
    deleteDocuments(
      db.collection("_fleet_operations")
        .where("createdAt", "<", Timestamp.fromMillis(now - operationDays * DAY_MS))
        .orderBy("createdAt")
        .orderBy(FieldPath.documentId()),
    ),
    deleteDocuments(
      db.collection("_route_save_operations")
        .where("createdAt", "<", Timestamp.fromMillis(now - operationDays * DAY_MS))
        .orderBy("createdAt")
        .orderBy(FieldPath.documentId()),
    ),
    deleteDocuments(
      db.collection("_route_geometry_previews")
        .where("completedAt", "<", Timestamp.fromMillis(now - operationDays * DAY_MS))
        .orderBy("completedAt").orderBy(FieldPath.documentId()),
    ),
    deleteDocuments(
      db.collection("_fleet_reconciliation_jobs")
        .where("completedAt", "<", Timestamp.fromMillis(now - operationDays * DAY_MS))
        .orderBy("completedAt").orderBy(FieldPath.documentId()),
    ),
    deleteDocuments(
      db.collection("_fleet_lock_recoveries")
        .where("recoveredAt", "<", Timestamp.fromMillis(now - operationDays * DAY_MS))
        .orderBy("recoveredAt").orderBy(FieldPath.documentId()),
    ),
  ]);
  const failures = outcomes.filter(outcome => outcome.status === "rejected").map(outcome => outcome.reason);
  const [sessions, feedback, trips, fleetOperations, routeSaveOperations, previews, reconciliationJobs, lockRecoveries] =
    outcomes.map(outcome => outcome.status === "fulfilled" ? outcome.value : null);
  console.log(failures.length ? "[Retention] Sweep partially failed" : "[Retention] Sweep complete", {
    resumedRideDeletions,
    resumedManualHistoryDeletions,
    sessions,
    feedback,
    trips,
    fleetOperations,
    routeSaveOperations, previews, reconciliationJobs, lockRecoveries,
  });
  const rtdbSummary = await runRtdbRetentionSweep(firebaseRtdbRetentionStore(), {
    now,
    dryRun: rtdbDryRun,
    legacyRetired: process.env.LEGACY_RTDB_RETIRED === "true",
    geometryRetentionMs,
  });
  console.log("[Retention] RTDB sweep complete", rtdbSummary);
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, `${failures.length} Firestore retention categories failed.`);
  // A dry run deleted nothing in RTDB, so it must not use up the day.
  if (rtdbDryRun) return "dry-run";
  await recordRetentionSweepSuccess(now);
  return "completed";
}

/**
 * How often a leader re-checks the daily gate. A check is one Firestore read of
 * the marker, so a sweep starts within about an hour of becoming due instead of
 * up to 24 h late when the first check came just before the marker expired.
 */
export const RETENTION_GATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export function startRetentionSweeper(): () => void {
  // Development/test remain non-destructive by default. Production is
  // validated before the HTTP listener starts and cannot run with retention
  // omitted or disabled.
  if (!isRetentionSweeperEnabled(process.env.RETENTION_SWEEPER_ENABLED)) {
    console.log("[Retention] Sweeper disabled (set RETENTION_SWEEPER_ENABLED=true to enable)." );
    return () => undefined;
  }
  let running = false;
  // A dry run leaves the durable marker alone, so this process remembers its
  // own dry run to keep hourly checks from repeating it all day.
  let dryRunHeldUntil = 0;
  const attempt = (label: string) => {
    // A sweep can outlast the check interval; never start a second one alongside it.
    if (running) return;
    const startedAt = Date.now();
    if (startedAt < dryRunHeldUntil) return;
    running = true;
    void runRetentionSweep(startedAt)
      .then((outcome) => {
        if (outcome === "dry-run") {
          dryRunHeldUntil = startedAt + RETENTION_SWEEP_INTERVAL_MS - RETENTION_SWEEP_TOLERANCE_MS;
        }
      })
      .catch((error) => { console.error(`[Retention] ${label} sweep failed:`, error); })
      .finally(() => { running = false; });
  };
  attempt("Initial");
  const timer = setInterval(() => attempt("Scheduled"), RETENTION_GATE_CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
