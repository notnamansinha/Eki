export const DEFAULT_ABANDONED_RIDE_THRESHOLD_MS = 12 * 60 * 60 * 1000;
/**
 * An unused return waits this long for its bus: the drive back to the first
 * stop can start a day later when the service between them was skipped. A
 * return left over from an earlier service (`leftover`) does not wait.
 */
export const AUTOMATIC_RETURN_RETENTION_MS = 24 * 60 * 60 * 1000;
export const RECONCILABLE_RIDE_STATUSES = ["pending", "armed", "active"] as const;

/**
 * An hours setting in milliseconds when it is at least one hour, else the
 * default. A value too large to count in milliseconds also uses the default:
 * an infinite threshold would make the hourly sweep throw on every run.
 */
function thresholdHoursMs(value: string | undefined, fallback: number): number {
  const ms = Math.floor(Number(value) * 60 * 60 * 1000);
  return Number.isFinite(ms) && ms >= 60 * 60 * 1000 ? ms : fallback;
}

/** ABANDONED_RIDE_THRESHOLD_HOURS (at least one hour), else the 12 h default. */
export function abandonedRideThresholdMs(value = process.env.ABANDONED_RIDE_THRESHOLD_HOURS): number {
  return thresholdHoursMs(value, DEFAULT_ABANDONED_RIDE_THRESHOLD_MS);
}

/**
 * The last fix before a silence long enough for ingest to mark the first fix
 * after it (`rideSilence`; see `rideSilenceMarker` for how long that is). With
 * wake-on-traffic the tracker's own waking fix reaches the ride before the
 * reconciler does; that fix is the device returning, not ride activity.
 */
export function rideSilenceSince(record: Record<string, unknown> | null | undefined): number | null {
  const marker = record?.rideSilence as { sessionId?: unknown; since?: unknown } | null | undefined;
  return marker && typeof marker === "object" && typeof record?.sessionId === "string" &&
    marker.sessionId === record.sessionId && typeof marker.since === "number" && Number.isFinite(marker.since)
    ? marker.since
    : null;
}

/**
 * Whether ingest marked the ride's silence as reaching into a new service
 * window of its route: the ride belongs to a service that is over.
 */
export function silencePassedIntoNewService(record: Record<string, unknown> | null | undefined): boolean {
  return rideSilenceSince(record) !== null && (record!.rideSilence as { newService?: unknown }).newService === true;
}

/**
 * How recently something other than the tracker must have used a leftover ride
 * for it to stay open. Its silence lasted longer (`RIDE_SILENCE_CHECK_MS`).
 */
export const LEFTOVER_ACTIVITY_GUARD_MS = 10 * 60 * 1000;

const SECONDS_TO_MILLISECONDS_CUTOFF = 100_000_000_000;

export function timestampMillis(value: unknown): number | null {
  if (value instanceof Date) {
    const millis = value.getTime();
    return Number.isFinite(millis) ? millis : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Math.abs(value) < SECONDS_TO_MILLISECONDS_CUTOFF
      ? value * 1000
      : value;
  }
  if (!value || typeof value !== "object") return null;

  const timestamp = value as {
    toMillis?: () => number;
    toDate?: () => Date;
    seconds?: number;
    nanoseconds?: number;
    _seconds?: number;
    _nanoseconds?: number;
  };
  if (typeof timestamp.toMillis === "function") {
    const millis = timestamp.toMillis();
    return Number.isFinite(millis) ? millis : null;
  }
  if (typeof timestamp.toDate === "function") {
    const millis = timestamp.toDate().getTime();
    return Number.isFinite(millis) ? millis : null;
  }
  const seconds = timestamp.seconds ?? timestamp._seconds;
  const nanoseconds = timestamp.nanoseconds ?? timestamp._nanoseconds ?? 0;
  if (!Number.isFinite(seconds) || !Number.isFinite(nanoseconds)) return null;
  return (seconds as number) * 1000 + (nanoseconds as number) / 1_000_000;
}

function recordValues(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === "object",
    );
  }
  if (!value || typeof value !== "object") return [];
  return Object.values(value).filter((entry): entry is Record<string, unknown> =>
    Boolean(entry) && typeof entry === "object",
  );
}

function activityValues(record: Record<string, unknown>): unknown[] {
  const values: unknown[] = [
    record.createdAt,
    record.armedAt,
    record.startTime,
    record.activatedAt,
    record.updatedAt,
  ];
  for (const stop of recordValues(record.stopsReached)) values.push(stop.timestamp);
  for (const point of recordValues(record.path)) values.push(point.timestamp);
  for (const passenger of recordValues(record.passengers)) values.push(passenger.joinedAt);
  return values;
}

export function latestSessionActivity(record: Record<string, unknown>): number | null {
  const times = activityValues(record)
    .map(timestampMillis)
    .filter((value): value is number => value !== null);
  return times.length > 0 ? Math.max(...times) : null;
}

export function latestActiveRideActivity(record: Record<string, unknown>): number | null {
  const times = [record.updatedAt, record.createdAt]
    .map(timestampMillis)
    .filter((value): value is number => value !== null);
  return times.length > 0 ? Math.max(...times) : null;
}

export function latestLiveBusActivity(record: Record<string, unknown>): number | null {
  const silentSince = rideSilenceSince(record);
  if (silentSince !== null) return timestampMillis(silentSince);
  const newest = (values: unknown[]) => {
    const times = values.map(timestampMillis).filter((value): value is number => value !== null);
    return times.length > 0 ? Math.max(...times) : null;
  };
  const heard = newest([record.timestamp, record.receivedAt]);
  // Marking a silent tracker offline stamps lifecycleUpdatedAt. That is the
  // server noticing the silence, often hours later on a wake, not activity.
  if (record.deviceState === "offline" && heard !== null) return heard;
  return newest([heard, record.lifecycleUpdatedAt]);
}

export function matchingSession(
  record: Record<string, unknown> | null | undefined,
  sessionId: string,
): boolean {
  return record?.sessionId === sessionId;
}

export interface ReconciliationDecision {
  stale: boolean;
  lastActivity: number | null;
  reason: "stale" | "terminal" | "recent" | "unknown_activity" | "ready";
}

/**
 * A ride that has left its first stop but reaches no further stop for this
 * long is completed by the worker (`completionReason: "no_progress_timeout"`),
 * even while its tracker keeps reporting. The hourly sweep closes it between
 * this threshold and one hour later.
 */
export const DEFAULT_RIDE_NO_PROGRESS_MS = 3 * 60 * 60 * 1000;
export const NO_PROGRESS_COMPLETION_REASON = "no_progress_timeout";
/**
 * A ride under way whose tracker was silent for longer than this has its
 * waking fix marked (`rideSilence`), so the leader decides on the ride before
 * that fix can credit a stop and restart the no-progress clock. It is only the
 * trigger: a ride that reached a stop within the threshold loses the mark and
 * carries on. Trackers often drop out for 5 to 80 min, so it stays above the
 * short dropouts and well below the threshold, which is at least one hour.
 */
export const RIDE_SILENCE_CHECK_MS = 15 * 60 * 1000;

/** RIDE_NO_PROGRESS_HOURS (at least one hour), else the 3 h default. */
export function rideNoProgressThresholdMs(value = process.env.RIDE_NO_PROGRESS_HOURS): number {
  return thresholdHoursMs(value, DEFAULT_RIDE_NO_PROGRESS_MS);
}

/** Stops the ride has a record for (reached, skipped or passed unobserved). */
export function reachedStopCount(session: Record<string, unknown>): number {
  return recordValues(session.stopsReached).length;
}

/** When the ride last moved on: its newest stop record, else when it became active. */
export function latestRideProgress(session: Record<string, unknown>): number | null {
  const times = [session.startTime, session.activatedAt, ...recordValues(session.stopsReached).map(stop => stop.timestamp)]
    .map(timestampMillis)
    .filter((value): value is number => value !== null);
  return times.length > 0 ? Math.max(...times) : null;
}

export interface NoProgressDecision {
  stalled: boolean;
  lastProgress: number | null;
  reason: "not_active" | "no_stop_reached" | "completing" | "unknown_progress" | "progressing" | "stalled";
}

/**
 * Whether an active ride stopped progressing: it has a record for at least one
 * stop, and neither a stop record nor its activation is newer than `cutoff`.
 * Telemetry still arriving does not count as progress; only a stop does. A
 * ride whose live or durable state is already confirming the terminal is left
 * to the trip state engine.
 */
export function noProgressDecision(
  sessionId: string,
  session: Record<string, unknown>,
  activeRide: Record<string, unknown> | null,
  liveBus: Record<string, unknown> | null,
  cutoff: number,
): NoProgressDecision {
  if (session.status !== "active") return { stalled: false, lastProgress: null, reason: "not_active" };
  if (reachedStopCount(session) === 0) return { stalled: false, lastProgress: null, reason: "no_stop_reached" };
  if ((matchingSession(liveBus, sessionId) && liveBus?.tripState === "completed") ||
      (matchingSession(activeRide, sessionId) && activeRide?.tripState === "completed")) {
    return { stalled: false, lastProgress: null, reason: "completing" };
  }
  const lastProgress = latestRideProgress(session);
  if (lastProgress === null) return { stalled: false, lastProgress: null, reason: "unknown_progress" };
  return lastProgress <= cutoff
    ? { stalled: true, lastProgress, reason: "stalled" }
    : { stalled: false, lastProgress, reason: "progressing" };
}

export function reconciliationDecision(
  sessionId: string,
  session: Record<string, unknown>,
  activeRide: Record<string, unknown> | null,
  liveBus: Record<string, unknown> | null,
  cutoff: number,
  now = cutoff + DEFAULT_ABANDONED_RIDE_THRESHOLD_MS,
  leftover = false,
): ReconciliationDecision {
  if (!RECONCILABLE_RIDE_STATUSES.includes(
    session.status as (typeof RECONCILABLE_RIDE_STATUSES)[number],
  )) {
    return { stale: false, lastActivity: null, reason: "terminal" };
  }

  // Give an unused return AUTOMATIC_RETURN_RETENTION_MS for overnight recovery, but
  // eventually release its bus lock. Departed/manual rides use the usual policy.
  const unusedAutomaticReturn = session.status === "armed" && session.automaticTurnaround === true && session.startTime == null &&
    matchingSession(activeRide, sessionId) && activeRide?.tripState === "pre_departure" &&
    activeRide.hasDepartedOrigin === false &&
    (!matchingSession(liveBus, sessionId) || liveBus?.tripState === "pre_departure");

  const sessionActivity = latestSessionActivity(session);
  const matchingActiveRide = matchingSession(activeRide, sessionId);
  const matchingLiveBus = matchingSession(liveBus, sessionId);
  const activeRideActivity = matchingActiveRide
    ? latestActiveRideActivity(activeRide!)
    : null;
  const liveBusActivity = matchingLiveBus ? latestLiveBusActivity(liveBus!) : null;

  // A matching lifecycle record without any interpretable timestamp is not
  // safe to destroy automatically.
  if (
    (matchingActiveRide && activeRideActivity === null) ||
    (matchingLiveBus && liveBusActivity === null)
  ) {
    return { stale: false, lastActivity: sessionActivity, reason: "unknown_activity" };
  }

  const activities = [sessionActivity, activeRideActivity, liveBusActivity]
    .filter((value): value is number => value !== null);
  if (activities.length === 0) {
    return { stale: false, lastActivity: null, reason: "unknown_activity" };
  }
  const lastActivity = Math.max(...activities);
  const inactivityCutoff = unusedAutomaticReturn && !leftover
    ? Math.min(cutoff, now - AUTOMATIC_RETURN_RETENTION_MS)
    : cutoff;
  return lastActivity <= inactivityCutoff
    ? { stale: true, lastActivity, reason: "stale" }
    : { stale: false, lastActivity, reason: unusedAutomaticReturn ? "ready" : "recent" };
}
