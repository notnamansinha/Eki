import { haversineMeters, type LatLng } from "./geo";

/**
 * The fixed 250 m allowance admitted a large lateral jump during a short
 * signal disturbance. Keep the receiver uncertainty bounded and account for
 * travel separately using the elapsed time and reported speed.
 */
export const GNSS_ERROR_MIN_M = 15;
export const GNSS_ERROR_MAX_M = 50;
export const GNSS_STATIONARY_SPEED_KMH = 2.5;
export const GNSS_HDOP_MAX = 4;
export const TELEMETRY_MAX_TRANSITION_GAP_MS = 60_000;
export const TELEMETRY_REACQUIRE_AFTER_MS = 5 * 60_000;
// Re-anchoring chain and the reach of a provisional anchor. These match
// GNSS_REANCHOR_* and the 200 km/h cap of ReacquisitionCandidate in
// hardware/include/telemetry_policy.h (telemetryParity.test.ts).
export const REANCHOR_FIXES = 3;
export const REANCHOR_MIN_SPACING_MS = 500;
export const REANCHOR_MAX_SPACING_MS = 5_000;
export const REANCHOR_MAX_SPEED_KMH = 200;
// An anchor accepted unchecked stays provisional until ordinary fixes have
// followed it for longer than this, so a cold-start outlier made of several
// correlated fixes is still replaced as in the firmware.
export const PROVISIONAL_ANCHOR_CONFIRM_MS = 60_000;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

/**
 * Convert the available fix-quality signal into a bounded horizontal error
 * budget. A missing or unusable HDOP is deliberately conservative; it does
 * not discard the raw fix, but it must not make route decisions confident.
 * The optional accuracy argument supports receivers that expose metres
 * directly without changing the current nine-field device contract.
 */
export function adaptiveGnssErrorMeters(
  gpsHdop: number | null | undefined,
  speedKmh: number,
  previousSpeedKmh = speedKmh,
  elapsedMs = 0,
  accuracyMeters?: number | null,
): number {
  const hdop = typeof gpsHdop === "number" ? gpsHdop : Number.NaN;
  const hdopError = Number.isFinite(hdop) && hdop >= 0 && hdop <= 99
    ? GNSS_ERROR_MIN_M + hdop * 7
    : GNSS_ERROR_MAX_M;
  const reportedAccuracy = typeof accuracyMeters === "number" ? accuracyMeters : Number.NaN;
  const qualityError = Number.isFinite(reportedAccuracy) && reportedAccuracy >= 0
    ? reportedAccuracy
    : hdopError;
  const stationary =
    Math.max(speedKmh, previousSpeedKmh, 0) <= GNSS_STATIONARY_SPEED_KMH;
  const multipathAllowance = stationary ? 10 : 0;
  const gapAllowance = clamp(Math.max(0, elapsedMs - 10_000) / 2_000, 0, 10);
  return clamp(qualityError + multipathAllowance + gapAllowance, GNSS_ERROR_MIN_M, GNSS_ERROR_MAX_M);
}

export interface TelemetryMotionSample extends LatLng {
  speed: number;
  timestamp: number;
  gpsHdop?: number | null;
}

export function isPlausibleTelemetryTransition(
  previous: TelemetryMotionSample | null,
  next: TelemetryMotionSample,
): boolean {
  if (!previous) return true;

  const transitionGapMs = Math.max(0, next.timestamp - previous.timestamp);
  // A short outage must not teleport a live marker. After a prolonged outage,
  // however, the vehicle may have legitimately travelled beyond the bounded
  // speed envelope; allow a fresh validated fix to establish a new anchor.
  if (transitionGapMs > TELEMETRY_REACQUIRE_AFTER_MS) return true;
  const elapsedMs = Math.min(
    TELEMETRY_MAX_TRANSITION_GAP_MS,
    transitionGapMs,
  );
  return withinTravelEnvelope(previous, next, elapsedMs);
}

function withinTravelEnvelope(previous: TelemetryMotionSample, next: TelemetryMotionSample, elapsedMs: number): boolean {
  const maximumSpeedKmh = clamp(Math.max(previous.speed, next.speed, 0), 0, 200);
  const errorBudget = Math.max(
    adaptiveGnssErrorMeters(
      previous.gpsHdop,
      previous.speed,
      next.speed,
      elapsedMs,
    ),
    adaptiveGnssErrorMeters(
      next.gpsHdop,
      next.speed,
      previous.speed,
      elapsedMs,
    ),
  );
  const reachableMeters =
    errorBudget + (maximumSpeedKmh / 3.6) * (elapsedMs / 1000);

  return haversineMeters(previous, next) <= reachableMeters;
}

export interface OutageReacquisitionEvidence {
  /** Coherent fixes seen so far, 1 to REANCHOR_FIXES - 1. */
  count: number;
  startedAt: number;
}

type QualifiedMotionSample = TelemetryMotionSample & { motionState: string };
function usableReacquisitionFix(sample: QualifiedMotionSample): boolean {
  return Number.isFinite(sample.lat) && Math.abs(sample.lat) <= 90 &&
    Number.isFinite(sample.lng) && Math.abs(sample.lng) <= 180 &&
    Number.isFinite(sample.speed) && sample.speed >= 0 && sample.speed <= 200 &&
    Number.isSafeInteger(sample.timestamp) &&
    typeof sample.gpsHdop === "number" && Number.isFinite(sample.gpsHdop) &&
    sample.gpsHdop >= 0 && sample.gpsHdop <= GNSS_HDOP_MAX &&
    (sample.motionState === "moving" || sample.motionState === "stopped");
}

/** A longer travel allowance requires three coherent fixes, never one outlier.
 * Evidence shares the transaction with rawLocation and does not advance the
 * accepted anchor until corroborated. This is a bounded policy, not GNSS proof.
 *
 * A provisional anchor (the first fix of a node or the first after more than
 * 5 min, until ordinary fixes have followed it for PROVISIONAL_ANCHOR_CONFIRM_MS)
 * may itself be the outlier. Like
 * the firmware, it is re-anchored without waiting for a 60 s gap, by fixes
 * reachable from it at the 200 km/h cap; a confirmed anchor keeps the
 * reported-speed rule. */
export function evaluateOutageReacquisition(
  previous: TelemetryMotionSample | null,
  next: QualifiedMotionSample,
  priorRaw: unknown,
  evidence: unknown,
  options: { provisional?: boolean } = {},
): { accepted: boolean; pending?: OutageReacquisitionEvidence } {
  if (!previous || !usableReacquisitionFix(next)) return { accepted: false };
  const gap = next.timestamp - previous.timestamp;
  const reachable = options.provisional === true
    // The reference's HDOP counts as unknown, as in the firmware.
    ? withinTravelEnvelope({ ...previous, speed: REANCHOR_MAX_SPEED_KMH, gpsHdop: null },
      { ...next, speed: REANCHOR_MAX_SPEED_KMH }, gap)
    : gap > TELEMETRY_MAX_TRANSITION_GAP_MS && withinTravelEnvelope(previous, next, gap);
  if (gap <= 0 || gap > TELEMETRY_REACQUIRE_AFTER_MS || !reachable) return { accepted: false };

  const first = { accepted: false, pending: { count: 1, startedAt: next.timestamp } };
  if (!priorRaw || typeof priorRaw !== "object" || !evidence || typeof evidence !== "object") return first;
  const raw = priorRaw as Record<string, unknown>;
  const pending = evidence as Record<string, unknown>;
  // Do not coerce missing/null/string fields into an apparently valid fix.
  if (typeof raw.lat !== "number" || typeof raw.lng !== "number" || typeof raw.speed !== "number" ||
      typeof raw.sampledAt !== "number" || typeof raw.motionState !== "string" ||
      typeof raw.gpsHdop !== "number") return first;
  const previousCandidate = { lat: raw.lat, lng: raw.lng, speed: raw.speed,
    timestamp: raw.sampledAt, motionState: raw.motionState, gpsHdop: raw.gpsHdop };
  const candidateGap = next.timestamp - previousCandidate.timestamp;
  const count = pending.count;
  if (!usableReacquisitionFix(previousCandidate) || candidateGap < REANCHOR_MIN_SPACING_MS ||
      candidateGap > REANCHOR_MAX_SPACING_MS ||
      !isPlausibleTelemetryTransition(previousCandidate, next) ||
      typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count >= REANCHOR_FIXES ||
      typeof pending.startedAt !== "number" || !Number.isSafeInteger(pending.startedAt) ||
      pending.startedAt <= previous.timestamp || pending.startedAt > previousCandidate.timestamp ||
      // The chain so far spans count - 1 spacings of 0.5 to 5 s each.
      previousCandidate.timestamp - pending.startedAt < (count - 1) * REANCHOR_MIN_SPACING_MS ||
      previousCandidate.timestamp - pending.startedAt > (count - 1) * REANCHOR_MAX_SPACING_MS) return first;
  if (count + 1 >= REANCHOR_FIXES) return { accepted: true };
  return { accepted: false, pending: { count: count + 1, startedAt: pending.startedAt } };
}
