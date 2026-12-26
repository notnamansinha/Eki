import { bindWorkerContext, assertWorkerLeadership, workerTransaction, workerRtdbTransaction } from "../lib/workerFence";
import { publishRideSweep } from "../lib/rideSweep";
import { FieldValue, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import type { Database, Reference } from "firebase-admin/database";
import { db, rtdb } from "../lib/firebaseAdmin";
import {
  abandonedRideThresholdMs,
  latestActiveRideActivity,
  latestLiveBusActivity,
  matchingSession,
  NO_PROGRESS_COMPLETION_REASON,
  noProgressDecision,
  reconciliationDecision,
  rideNoProgressThresholdMs,
  timestampMillis,
  LEFTOVER_ACTIVITY_GUARD_MS,
} from "./abandonedRideReconciliationLogic";
import { retireRideLifecycle } from "../lib/rideLifecycleRetirement";
import { newerJourneyLocation } from "./journeyLocation";

import { BoundedKeyedExecutor } from "../lib/boundedKeyedExecutor";
import { reconciliationPage, forEachBounded, settleTogether } from "../lib/reconciliationPages";
const backgroundScans = new BoundedKeyedExecutor<string>({ maxConcurrent: 1, maxPending: 1, maxPendingPerKey: 1, maxQueueAgeMs: 5_000 });
const pageExecutions = new BoundedKeyedExecutor<string>({ maxConcurrent: 1, maxPending: 3, maxPendingPerKey: 3, maxQueueAgeMs: 5_000 });

const RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000;
const INTERRUPTION_REASON = "abandoned_session_timeout";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

// An identifier that cannot address a Firestore document or RTDB node would
// throw for the whole page and retain its cursor forever; skip it instead.
function lifecycleKey(session: Record<string, unknown>): string | null {
  return typeof session.busId === "string" && SAFE_ID.test(session.busId) &&
    typeof session.routeId === "string" && SAFE_ID.test(session.routeId)
    ? `${session.busId}_${session.routeId}`
    : null;
}

export interface AbandonedRideReconciliationSummary {
  dryRun: boolean;
  now: number;
  thresholdMs: number;
  noProgressThresholdMs: number;
  scanned: number;
  nextCursor: string | null;
  staleIds: string[];
  interruptedIds: string[];
  /** Active rides with no new stop for noProgressThresholdMs (dry runs list them too). */
  stalledIds: string[];
  /** Stalled rides this run completed with completionReason "no_progress_timeout". */
  completedIds: string[];
  protectedIds: string[];
  skippedIds: string[];
  activeRideIdsDeleted: string[];
  liveNodeKeysRetired: string[];
}

export interface AbandonedRideReconciliationOptions {
  cursor?: string;
  now?: number;
  thresholdMs?: number;
  noProgressThresholdMs?: number;
  dryRun?: boolean;
  firestore?: Firestore;
  realtimeDatabase?: Database;
}

function emptySummary(dryRun: boolean, now: number, thresholdMs: number, noProgressThresholdMs: number): AbandonedRideReconciliationSummary {
  return {
    dryRun, now, thresholdMs, noProgressThresholdMs,
    scanned: 0, nextCursor: null,
    staleIds: [], interruptedIds: [], stalledIds: [], completedIds: [],
    protectedIds: [], skippedIds: [], activeRideIdsDeleted: [], liveNodeKeysRetired: [],
  };
}

function checkedThresholds(options: AbandonedRideReconciliationOptions): { thresholdMs: number; noProgressThresholdMs: number } {
  const thresholdMs = options.thresholdMs ?? abandonedRideThresholdMs();
  if (!Number.isFinite(thresholdMs) || thresholdMs < 60 * 60 * 1000) {
    throw new Error("Abandoned ride threshold must be at least one hour.");
  }
  const noProgressThresholdMs = options.noProgressThresholdMs ?? rideNoProgressThresholdMs();
  if (!Number.isFinite(noProgressThresholdMs) || noProgressThresholdMs < 60 * 60 * 1000) {
    throw new Error("No-progress ride threshold must be at least one hour.");
  }
  return { thresholdMs, noProgressThresholdMs };
}

/**
 * Reconcile one snapshot of abandoned ride sessions. Supplying dryRun=true
 * performs all reads and returns the same candidate IDs without writing.
 * Mutating runs re-check both stores and use conditional transactions so a
 * newly active lifecycle cannot be overwritten by the sweep's earlier read.
 */
export async function runAbandonedRideReconciliation(
  options: AbandonedRideReconciliationOptions = {},
): Promise<AbandonedRideReconciliationSummary> {
  return pageExecutions.run("abandoned", () => runReconciliationPage(options));
}
async function runReconciliationPage(options: AbandonedRideReconciliationOptions): Promise<AbandonedRideReconciliationSummary> {
  assertWorkerLeadership();
  const now = options.now ?? Date.now();
  const { thresholdMs, noProgressThresholdMs } = checkedThresholds(options);
  const dryRun = options.dryRun ?? false;
  const firestore = options.firestore ?? db;
  const realtimeDatabase = options.realtimeDatabase ?? rtdb;
  const cutoff = now - thresholdMs;
  const summary = emptySummary(dryRun, now, thresholdMs, noProgressThresholdMs);

  const page = await reconciliationPage(firestore.collection("ride_sessions")
    .where("status", "in", ["pending", "armed", "active"]), options.cursor);
  summary.scanned = page.docs.length; summary.nextCursor = page.nextCursor;

  await forEachBounded(page.docs, 4, sessionDocument =>
    reconcileSession({ firestore, realtimeDatabase, cutoff, noProgressThresholdMs, now, dryRun },
      sessionDocument.id, sessionDocument.data(), summary));

  summary.staleIds.sort();
  summary.interruptedIds.sort();
  summary.stalledIds.sort();
  summary.completedIds.sort();
  summary.protectedIds = [...new Set(summary.protectedIds)].sort();
  summary.skippedIds.sort();
  summary.activeRideIdsDeleted.sort();
  summary.liveNodeKeysRetired.sort();
  return summary;
}

interface ReconciliationContext {
  firestore: Firestore;
  realtimeDatabase: Database;
  cutoff: number;
  noProgressThresholdMs: number;
  now: number;
  dryRun: boolean;
  leftover?: boolean;
}

/**
 * Re-checks one session. An active ride that reached no stop for the
 * no-progress threshold is completed; otherwise, when it is still abandoned,
 * its live node is retired and then it is interrupted.
 */
async function reconcileSession(
  context: ReconciliationContext,
  sessionId: string,
  initialSession: Record<string, unknown>,
  summary: AbandonedRideReconciliationSummary,
): Promise<void> {
    const { firestore, realtimeDatabase, cutoff, now, dryRun } = context;
    assertWorkerLeadership();
    const key = lifecycleKey(initialSession);
    if (!key) {
      summary.skippedIds.push(sessionId);
      return;
    }
    const activeRideRef = firestore.collection("active_rides").doc(key);
    const busId = typeof initialSession.busId === "string" ? initialSession.busId : "";
    const busLockRef = firestore.collection("_active_bus_locks").doc(busId);
    const liveRef = realtimeDatabase.ref(`activeBuses/${key}`);
    const [initialActiveRideDocument, initialLiveSnapshot] = await settleTogether([activeRideRef.get(), liveRef.once("value")]);
    const initialActiveRide = initialActiveRideDocument.exists
      ? initialActiveRideDocument.data() ?? null
      : null;
    const rawLive = initialLiveSnapshot.val();
    const initialLiveBus = rawLive && typeof rawLive === "object" && !Array.isArray(rawLive) ? rawLive as Record<string, unknown> : null;
    const noProgressCutoff = now - context.noProgressThresholdMs;
    if (noProgressDecision(sessionId, initialSession, initialActiveRide, initialLiveBus, noProgressCutoff).stalled) {
      summary.stalledIds.push(sessionId);
      if (dryRun) return;
      await completeStalledRide(context, { sessionId, key, busId, activeRideRef, busLockRef, liveRef, initialLiveBus, noProgressCutoff }, summary);
      return;
    }
    const initialDecision = reconciliationDecision(
      sessionId,
      initialSession,
      initialActiveRide,
      initialLiveBus,
      cutoff,
      now,
      context.leftover,
    );
    if (!initialDecision.stale) {
      summary.protectedIds.push(sessionId);
      return;
    }
    summary.staleIds.push(sessionId);
    if (dryRun) return;

    let liveBlocked = false;
    let retiredLiveRecord: Record<string, unknown> | null = null;
    await workerRtdbTransaction(liveRef, (currentValue) => {
      liveBlocked = false;
      retiredLiveRecord = null;
      const current = currentValue && typeof currentValue === "object"
        ? currentValue as Record<string, unknown>
        : null;
      // RTDB can start a transaction with an empty local cache. Returning
      // undefined here would abort before the server supplies its real value.
      if (currentValue === null) return null;
      if (!matchingSession(current, sessionId)) return;
      const activity = latestLiveBusActivity(current!);
      if (activity === null || activity > cutoff) {
        liveBlocked = true;
        return;
      }
      retiredLiveRecord = current;
      return null;
    });
    if (liveBlocked) {
      summary.protectedIds.push(sessionId);
      return;
    }

    const transactionResult = await workerTransaction(firestore, async (transaction) => {
      const sessionRef = firestore.collection("ride_sessions").doc(sessionId);
      const [currentSessionDocument, currentActiveRideDocument, currentBusLock] = await settleTogether([
        transaction.get(sessionRef),
        transaction.get(activeRideRef),
        transaction.get(busLockRef),
      ]);
      if (!currentSessionDocument.exists) return { interrupted: false, deleted: false };
      const currentSession = currentSessionDocument.data()!;
      const currentActiveRide = currentActiveRideDocument.exists
        ? currentActiveRideDocument.data() ?? null
        : null;
      const decision = reconciliationDecision(
        sessionId,
        currentSession,
        currentActiveRide,
        retiredLiveRecord,
        cutoff,
        now,
        context.leftover,
      );
      if (!decision.stale || decision.lastActivity === null) {
        return { interrupted: false, deleted: false };
      }

      transaction.set(sessionRef, {
        status: "interrupted",
        endTime: decision.lastActivity,
        interruptionReason: INTERRUPTION_REASON,
        reconciledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      const deleteActiveRide = matchingSession(currentActiveRide, sessionId) &&
        latestActiveRideActivity(currentActiveRide!) !== null &&
        latestActiveRideActivity(currentActiveRide!)! <= cutoff;
      if (deleteActiveRide) transaction.delete(activeRideRef);
      if (currentBusLock.data()?.sessionId === sessionId) {
        transaction.delete(busLockRef);
      }
      return { interrupted: true, deleted: deleteActiveRide };
    });

    if (!transactionResult.interrupted) {
      summary.protectedIds.push(sessionId);
      return;
    }
    summary.interruptedIds.push(sessionId);
    if (transactionResult.deleted) summary.activeRideIdsDeleted.push(key);
    if (retiredLiveRecord) summary.liveNodeKeysRetired.push(key);
}

interface StalledRide {
  sessionId: string;
  key: string;
  busId: string;
  activeRideRef: DocumentReference;
  busLockRef: DocumentReference;
  liveRef: Reference;
  initialLiveBus: Record<string, unknown> | null;
  noProgressCutoff: number;
}

/**
 * Completes an active ride that reached no stop for the no-progress threshold
 * (`completionReason: "no_progress_timeout"`), even while its tracker keeps
 * reporting. Firestore first, guarded by session ID: the session becomes
 * `completed` with `endTime` at its last stop, and the ride record and bus lock
 * are released. The bus's automatic-service epoch moves on, so the next fix
 * admits a fresh ride instead of finding this completed one pinned to its
 * start key; a return intent this ride consumed is released with it. No
 * `completed_trips` record or return intent is written: the bus did not reach
 * its terminus, so no automatic return arms. Then the live node is retired
 * without a pause. If that RTDB write fails, the stale-node pass retires the
 * node once the ride has been over for its grace period.
 */
async function completeStalledRide(
  context: ReconciliationContext,
  ride: StalledRide,
  summary: AbandonedRideReconciliationSummary,
): Promise<void> {
  const { firestore } = context;
  const { sessionId, key, busId, activeRideRef, busLockRef, liveRef, initialLiveBus, noProgressCutoff } = ride;
  const sessionRef = firestore.collection("ride_sessions").doc(sessionId);
  const busLocationRef = firestore.collection("bus_locations").doc(busId);
  const noProgressHours = Math.round(context.noProgressThresholdMs / (60 * 60 * 1000) * 100) / 100;
  const result = await workerTransaction(firestore, async (transaction) => {
    const [sessionDocument, activeRideDocument, busLock, busLocation] = await settleTogether([
      transaction.get(sessionRef),
      transaction.get(activeRideRef),
      transaction.get(busLockRef),
      transaction.get(busLocationRef),
    ]);
    if (!sessionDocument.exists) return null;
    const session = sessionDocument.data()!;
    const activeRide = activeRideDocument.exists ? activeRideDocument.data() ?? null : null;
    const decision = noProgressDecision(sessionId, session, activeRide, initialLiveBus, noProgressCutoff);
    if (!decision.stalled || decision.lastProgress === null) return null;
    const lastKnownLocation = initialLiveBus && matchingSession(initialLiveBus, sessionId)
      ? newerJourneyLocation(initialLiveBus, session.lastKnownLocation)
      : null;
    transaction.set(sessionRef, {
      status: "completed",
      completionReason: NO_PROGRESS_COMPLETION_REASON,
      noProgressHours,
      lastProgressAt: decision.lastProgress,
      endTime: decision.lastProgress,
      ...(lastKnownLocation ? { lastKnownLocation } : {}),
      reconciledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    const deleteActiveRide = matchingSession(activeRide, sessionId);
    if (deleteActiveRide) transaction.delete(activeRideRef);
    const ownsLock = busLock.data()?.sessionId === sessionId;
    if (ownsLock) transaction.delete(busLockRef);
    if (ownsLock || (!busLock.exists && deleteActiveRide)) {
      const journey = busLocation.data()?.terminalJourney as { consumedBy?: unknown } | undefined;
      transaction.set(busLocationRef, {
        automaticServiceEpoch: FieldValue.increment(1),
        ...(journey?.consumedBy === sessionId ? { terminalJourney: FieldValue.delete() } : {}),
      }, { merge: true });
    }
    return { deleted: deleteActiveRide };
  });
  if (!result) {
    summary.protectedIds.push(sessionId);
    return;
  }
  summary.completedIds.push(sessionId);
  if (result.deleted) summary.activeRideIdsDeleted.push(key);
  let retired = false;
  try {
    await workerRtdbTransaction(liveRef, (current) => {
      retired = false;
      // A cold SDK cache supplies null first; null sends the compare-and-set.
      if (current === null) return null;
      if (typeof current !== "object" || (current as Record<string, unknown>).sessionId !== sessionId) return;
      retired = true;
      return retireRideLifecycle(current as Record<string, unknown>, { pause: false });
    });
  } catch (error) {
    retired = false;
    console.error("[RideReconciliation] Stalled ride completed; its live node waits for the stale-node pass:",
      { sessionId, key }, error);
  }
  if (retired) summary.liveNodeKeysRetired.push(key);
}

/**
 * Runs the abandoned-ride decision for one session now. The leader calls it
 * when a ride's tracker comes back after a silence that ingest marked
 * (`rideSilence`), before that fix can move or checkpoint the ride. It is the
 * sweep's own decision and writes, so the ride ends exactly when a sweep just
 * before the waking fix would have ended it, and is otherwise left alone. The
 * one thing the sweep cannot know is where and when the bus woke: `leftover`
 * says that the ride belongs to an earlier service, so no time limit applies.
 */
export async function reconcileSilentRide(
  sessionId: string,
  options: Omit<AbandonedRideReconciliationOptions, "cursor" | "dryRun"> & { leftover?: boolean } = {},
): Promise<"interrupted" | "completed" | "protected" | "skipped"> {
  assertWorkerLeadership();
  const now = options.now ?? Date.now();
  const { thresholdMs, noProgressThresholdMs } = checkedThresholds(options);
  const firestore = options.firestore ?? db;
  const realtimeDatabase = options.realtimeDatabase ?? rtdb;
  const session = await firestore.collection("ride_sessions").doc(sessionId).get();
  if (!session.exists) return "skipped";
  const summary = emptySummary(false, now, thresholdMs, noProgressThresholdMs);
  summary.scanned = 1;
  await reconcileSession({ firestore, realtimeDatabase, cutoff: now - (options.leftover ? LEFTOVER_ACTIVITY_GUARD_MS : thresholdMs),
    noProgressThresholdMs, now, dryRun: false, leftover: options.leftover },
    sessionId, session.data() ?? {}, summary);
  if (summary.interruptedIds.includes(sessionId)) return "interrupted";
  if (summary.completedIds.includes(sessionId)) return "completed";
  return summary.protectedIds.includes(sessionId) ? "protected" : "skipped";
}

/** A live node is retired this long after its session ended, so the End ride request itself is never raced. */
export const STALE_LIVE_NODE_GRACE_MS = 10 * 60 * 1000;
/**
 * Upper bound on session reads per hourly pass. Candidates are taken in key
 * order starting after the last key the previous pass checked, so the ones
 * left over are checked first on the next pass.
 */
export const STALE_LIVE_NODE_MAX_CHECKS = 200;
const ENDED_SESSION_STATUSES = ["interrupted", "completed", "failed"];
/** The only interruption that holds the bus paused after retirement: an operator's End ride early. */
const OPERATOR_END_REASON = "manual_end_early";

export interface StaleLiveNodeSummary {
  dryRun: boolean;
  now: number;
  graceMs: number;
  nodesRead: number;
  sessionsChecked: number;
  deferred: number;
  /** Where the next pass starts (after this key); null when every candidate was checked. */
  nextResumeAfter: string | null;
  liveNodeKeysRetired: string[];
}

function endedAtMs(session: Record<string, unknown>): number | null {
  const times = [session.endTime, session.completedAt, session.reconciledAt, session.failedAt, session.updatedAt]
    .map(timestampMillis).filter((value): value is number => value !== null);
  return times.length > 0 ? Math.max(...times) : null;
}

/**
 * One pass over activeBuses (a single RTDB read, at most
 * STALE_LIVE_NODE_MAX_CHECKS session reads). Retires a node that still
 * publishes a ride whose session is interrupted, completed, failed or missing,
 * once the session has been over for the grace period. A pending, armed or
 * active session is never touched. Safe to repeat: a retired node carries no
 * sessionId and is skipped, and the write only applies to the same session.
 * Only a session an operator ended early keeps the bus paused.
 * `resumeAfter` is the previous pass's `nextResumeAfter`, so more candidates
 * than `maxChecks` are all checked in turn instead of the same first ones.
 */
export async function runStaleLiveNodeRetirement(
  options: Pick<AbandonedRideReconciliationOptions, "now" | "dryRun" | "firestore" | "realtimeDatabase"> & {
    graceMs?: number; maxChecks?: number; resumeAfter?: string | null;
  } = {},
): Promise<StaleLiveNodeSummary> {
  assertWorkerLeadership();
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? STALE_LIVE_NODE_GRACE_MS;
  const maxChecks = options.maxChecks ?? STALE_LIVE_NODE_MAX_CHECKS;
  const dryRun = options.dryRun ?? false;
  const firestore = options.firestore ?? db;
  const realtimeDatabase = options.realtimeDatabase ?? rtdb;
  const summary: StaleLiveNodeSummary = {
    dryRun, now, graceMs, nodesRead: 0, sessionsChecked: 0, deferred: 0, nextResumeAfter: null, liveNodeKeysRetired: [],
  };
  const raw = (await realtimeDatabase.ref("activeBuses").once("value")).val();
  const nodes = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : [];
  summary.nodesRead = nodes.length;
  const candidates = nodes.filter((entry): entry is [string, Record<string, unknown>] => {
    const node = entry[1] as Record<string, unknown> | null;
    return SAFE_ID.test(entry[0]) && !!node && typeof node === "object" &&
      node.status === "active" && node.tripState !== "completed" &&
      typeof node.sessionId === "string" && SAFE_ID.test(node.sessionId);
  });
  candidates.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  // Rotate past the last key the previous pass checked (wrapping to the start).
  const start = options.resumeAfter ? candidates.findIndex(([key]) => key > options.resumeAfter!) : 0;
  const rotated = start > 0 ? [...candidates.slice(start), ...candidates.slice(0, start)] : candidates;
  const checked = rotated.slice(0, maxChecks);
  summary.deferred = candidates.length - checked.length;
  summary.nextResumeAfter = summary.deferred > 0 ? checked[checked.length - 1][0] : null;
  await forEachBounded(checked, 4, async ([key, node]) => {
    assertWorkerLeadership();
    const sessionId = node.sessionId as string;
    const session = await firestore.collection("ride_sessions").doc(sessionId).get();
    summary.sessionsChecked++;
    const data = session.exists ? session.data() ?? {} : null;
    if (data && !ENDED_SESSION_STATUSES.includes(data.status as string)) return;
    // An ended session is timed from its own end; a missing one from the node's last activity.
    const since = (data ? endedAtMs(data) : null) ?? latestLiveBusActivity(node);
    if (since === null || now - since < graceMs) return;
    if (dryRun) { summary.liveNodeKeysRetired.push(key); return; }
    const pause = data?.status === "interrupted" && data.interruptionReason === OPERATOR_END_REASON;
    // Set only by the attempt that rewrites this session's node: a node deleted
    // before the write commits null and is not a retirement.
    let retired = false;
    const result = await workerRtdbTransaction(realtimeDatabase.ref(`activeBuses/${key}`), current => {
      retired = false;
      // A cold SDK cache supplies null first; null sends the compare-and-set.
      if (current === null) return null;
      if (typeof current !== "object" || current.sessionId !== sessionId) return;
      retired = true;
      return retireRideLifecycle(current, { pause });
    });
    if (result.committed && retired) summary.liveNodeKeysRetired.push(key);
  });
  summary.liveNodeKeysRetired.sort();
  return summary;
}

export function startAbandonedRideReconciler(): () => void {
  let stopped = false; let inFlight: Promise<boolean> | null = null;
  // In memory only: a new leader starts the stale-node rotation from the first key.
  let staleResumeAfter: string | null = null;
  const cursorRef = db.collection("_reconciliation_cursors").doc("abandoned-sessions");
  const sweep = async (): Promise<boolean> => {
    let succeeded = true;
    try {
      await backgroundScans.run("abandoned", async () => {
        if (stopped) return;
        try {
          assertWorkerLeadership();
          const saved = await cursorRef.get();
          let cursor = typeof saved.data()?.cursor === "string" ? saved.data()!.cursor as string : undefined;
          do {
            if (stopped) break;
            assertWorkerLeadership();
            const summary = await runAbandonedRideReconciliation({ cursor });
            await workerTransaction(db, async transaction => {
              transaction.set(cursorRef, { cursor: summary.nextCursor, updatedAt: FieldValue.serverTimestamp() });
            });
            console.log("[RideReconciliation] Page complete", summary);
            cursor = summary.nextCursor ?? undefined;
          } while (!stopped && cursor);
        } catch (error) { succeeded = false; console.error("[RideReconciliation] Sweep failed; cursor retained:", error); }
        // A failed abandoned-ride page does not cost the stale-node pass its hour.
        if (stopped) return;
        try {
          assertWorkerLeadership();
          const live = await runStaleLiveNodeRetirement({ resumeAfter: staleResumeAfter });
          staleResumeAfter = live.nextResumeAfter;
          console.log("[RideReconciliation] Stale live nodes", live);
        } catch (error) { succeeded = false; console.error("[RideReconciliation] Stale live node pass failed:", error); }
      });
    } catch (error) { succeeded = false; console.error("[RideReconciliation] Sweep not admitted:", error); }
    return succeeded && !stopped;
  };
  /** One sweep at a time: a caller that arrives during one gets its result. */
  const run = (): Promise<boolean> => inFlight ??= sweep().finally(() => { inFlight = null; });
  void run();
  // The worker tick calls it from an HTTP request; bound, it keeps this leader's authority.
  const withdraw = publishRideSweep(bindWorkerContext(run));
  const timer = setInterval(() => { void run(); }, RECONCILIATION_INTERVAL_MS);
  timer.unref();
  return () => { stopped = true; withdraw(); clearInterval(timer); };
}
