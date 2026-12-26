import {
  DEVICE_NOT_FOUND_DISCONNECTED_MS,
  DEVICE_NOT_FOUND_MS,
  DeviceCredentialGuard,
  DeviceCredentialThrottledError,
} from "../lib/deviceCredentialGuard";
import { scheduleAutomaticServiceAdmission, scheduleManualPauseRelease, invalidateAutomaticServiceAdmission, isAutomaticServiceAdmissionDeferred } from "./automaticServiceAdmission";
import { manualPauseState, type ManualPauseState } from "../lib/manualPauseRelease";
import {
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { db, rtdb } from "../lib/firebaseAdmin";
import { createConcurrencyLimiter } from "../lib/concurrency";
import { createBoundedSingleFlight, SingleFlightCapacityError, SingleFlightDeadlineError } from "../lib/boundedSingleFlight";
import { BoundedKeyedExecutor, WorkCapacityError } from "../lib/boundedKeyedExecutor";
import { ExecutionDeadline, TelemetryExecutionFailure, currentExecutionDeadline } from "../lib/executionDeadline";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { evaluateOutageReacquisition, isPlausibleTelemetryTransition, PROVISIONAL_ANCHOR_CONFIRM_MS, TELEMETRY_REACQUIRE_AFTER_MS } from "../lib/telemetryMotion";
import { restoreDurableRide } from "./durableRideRecovery";
import { scheduledRouteAt, scheduledWindowStart, serviceTimeZone, storedRouteSchedule, type RouteWindow } from "../lib/busRouteSchedule";
import { switchToScheduledRoute, type ScheduledSwitchOutcome, type ScheduledSwitchRequest } from "./scheduledRouteSwitch";
import { abandonedRideThresholdMs, RIDE_SILENCE_CHECK_MS, rideNoProgressThresholdMs, rideSilenceSince } from "./abandonedRideReconciliationLogic";
export { durableLifecycle, freshestDelayMinutes, shouldApplyRestoreTelemetry } from "./durableRideRecoveryPolicy";
export type { DelayPreference } from "./durableRideRecoveryPolicy";
import type { TelemetryPayload } from "./telemetryPayload";
import { telemetryDiagnosticCounters } from "./telemetryDiagnosticCounters";
import { tryInlinePublish } from "./inlinePublish";
import {
  AuthenticatedDeviceRateLimiter,
  readDeviceRateLimitConfiguration,
  reserveRateLimitTokens,
  type DistributedTokenReservation,
  type RateBucket,
} from "./deviceRateLimiter";

export {
  evaluateDeviceRateLimit,
  type DeviceRateLimitDecision,
} from "./deviceRateLimiter";

const scryptAsync = promisify(scrypt);
// scrypt is memory-hard; cap concurrent verifications so a burst of credential
// cache misses cannot exhaust CPU/ memory on the request path (issue #48 L1).
const SCRYPT_MAX_CONCURRENT = 4;
const scryptLimiter = createConcurrencyLimiter(SCRYPT_MAX_CONCURRENT);
// Refills of previously verified credentials get their own small KDF lane so
// unauthenticated cache misses can never queue ahead of the fleet.
const verifiedScryptLimiter = createConcurrencyLimiter(2, { maxPending: 8 });
const ingestionExecution = new BoundedKeyedExecutor<string>({ maxConcurrent: 8, maxPending: 32, maxPendingPerKey: 1, maxQueueAgeMs: 2_000 });
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Firestore rejects __*__ document IDs as reserved (INVALID_ARGUMENT). Such an
// ID can never be provisioned, so treat it as an invalid credential instead of
// letting the registry read fail as a retryable dependency outage.
const RESERVED_DOCUMENT_ID = /^__.*__$/;
// A verified pair is trusted for 15 minutes (issue #576 D7). Changing or
// disabling a device publishes an invalidation that deletes it at once, so the
// longer lifetime only saves Firestore reads and scrypt runs. That holds only
// while the RTDB invalidation listener is connected: the SDK reports a cancel
// but not a silent disconnect, so without a connection a verified pair falls
// back to 60 s (and an unknown device ID to 5 s, DEVICE_NOT_FOUND_*).
const CREDENTIAL_CACHE_MS = 15 * 60_000;
const CREDENTIAL_CACHE_DISCONNECTED_MS = 60_000;
// When a verified credential's reserved refill lane is saturated, keep serving
// it for at most this long past expiry. Explicit invalidation still deletes it.
const CREDENTIAL_STALE_GRACE_MS = 10 * 60_000;
const NEGATIVE_CACHE_MS = 5_000;
const MAX_CREDENTIAL_CACHE_ENTRIES = 1_000;
const DEVICE_RATE_LIMIT_PATH = "_deviceRateLimits";
const DEVICE_CREDENTIAL_VERSION_PATH = "_deviceCredentialVersions";
// RTDB raises one child_added per listed device when the version listener's
// initial snapshot arrives. A fill running then is invalidated by them, so the
// first checks wait for that snapshot, but never longer than this.
const CREDENTIAL_VERSIONS_READY_TIMEOUT_MS = 2_000;

export interface DeviceAssignment {
  busId: string;
  routeId: string;
  deviceId?: string;
  assignmentRevision?: number;
}

export type DeviceCredentialResult =
  | { status: "invalid" | "unassigned" }
  | { status: "assigned"; assignment: DeviceAssignment; routeSchedule?: RouteWindow[] };

export class DeviceCredentialVerificationInvalidatedError extends Error {
  constructor() { super("Device credentials changed during verification; retry with the current registry."); }
}

interface CredentialCacheEntry {
  assignment: DeviceAssignment | null;
  /** The bus's route schedule when the credential was read (empty without one). */
  routeSchedule?: RouteWindow[];
  unassigned: boolean;
  secretDigest: Buffer | null;
  expiresAt: number;
  expiresMonotonicAt: number;
}

export interface HttpsTelemetryStatus {
  diagnostics: ReturnType<typeof telemetryDiagnosticCounters>;
  accepted: number;
  rejected: number;
  lastAcceptedAt: string | null;
  lastRejectedAt: string | null;
  credentialCacheHitRate: number | null;
  credentialFills: { activeFills: number; waitingCallers: number };
  kdfExecution: ReturnType<typeof scryptLimiter.snapshot>;
  ingestionExecution: ReturnType<typeof ingestionExecution.snapshot>;
  processingLatencyMs: LatencySummary;
  deviceQueueLatencyMs: LatencySummary;
  networkLatencyMs: LatencySummary;
  deviceToServerLatencyMs: LatencySummary;
  rtdbWriteLatencyMs: LatencySummary;
  rtdbTransactionAttempts: LatencySummary;
  credentialGuard: ReturnType<DeviceCredentialGuard["snapshot"]>;
  rateLimit: {
    mode: "local" | "distributed";
    limitPerMinute: number;
    leaseSize: number;
    replicas: number;
    localDecisions: number;
    leaseHits: number;
    storeTransactions: number;
    storeTransactionRetries: number;
    decisionLatencyMs: LatencySummary;
  };
  serverIngressGapMs: LatencySummary;
}

export interface LatencySummary {
  samples: number;
  average: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

/**
 * A powered device proves only device presence. Ride lifecycle fields are
 * introduced by the transactional arm/direction-resolution flow, never by
 * telemetry ingestion itself.
 */
export function initialDevicePresenceState(): { status: "offline" } {
  return { status: "offline" };
}

export type TelemetryIngestResult =
  | { ok: true; duplicate: boolean }
  | {
      ok: false;
      reason: "credentials" | "unassigned";
    }
  | {
      ok: false;
      reason: "rate_limit";
      retryAfterMs: number;
    };

const credentialCache = new Map<string, CredentialCacheEntry>();
const rejectedCredentialCache = new Map<string, CredentialCacheEntry>();
const credentialFills = createBoundedSingleFlight<DeviceCredentialResult>({
  maxFills: 16, maxWaitersPerFill: 64, responseMs: 5_000,
});
// Reserved for re-verifying a deviceId+secret pair that already verified. An
// unauthenticated caller cannot produce such a key, so a flood of unknown IDs
// or guessed secrets cannot occupy these slots.
const verifiedCredentialFills = createBoundedSingleFlight<DeviceCredentialResult>({
  maxFills: 8, maxWaitersPerFill: 64, responseMs: 5_000,
});
const durableRideRestores = new Map<string, Promise<void>>();
const durableRideRestoreLatest = new Map<string, { assignment: DeviceAssignment; sample: TelemetryPayload; allowAdmission: boolean }>();
const credentialGuard = new DeviceCredentialGuard();
let credentialInvalidationListenerStarted = false;
// The wait for the invalidation listener's initial snapshot while it loads;
// null once it has loaded, been given up, or the listener failed.
let credentialVersionsLoading: Promise<void> | null = null;
// Last `.info/connected` value seen by the invalidation listener. Starts false:
// until the connection is confirmed, a missed invalidation is possible.
let credentialInvalidationConnected = false;
const status: Pick<
  HttpsTelemetryStatus,
  "accepted" | "rejected" | "lastAcceptedAt" | "lastRejectedAt"
> = {
  accepted: 0,
  rejected: 0,
  lastAcceptedAt: null,
  lastRejectedAt: null,
};
export const TELEMETRY_METRIC_SAMPLE_CAPACITY = 512;
const processingLatencySamples: number[] = [];
const deviceQueueLatencySamples: number[] = [];
const networkLatencySamples: number[] = [];
const deviceToServerLatencySamples: number[] = [];
const rtdbWriteLatencySamples: number[] = [];
const rtdbTransactionAttemptSamples: number[] = [];
const rateLimitDecisionLatencySamples: number[] = [];
const serverIngressGapSamples: number[] = [];
const lastServerIngressByDevice = new Map<string, number>();
let credentialCacheHits = 0;
let credentialCacheMisses = 0;
let deviceRateLimitLocalDecisions = 0;
let deviceRateLimitLeaseHits = 0;
let deviceRateLimitStoreTransactions = 0;
let deviceRateLimitStoreTransactionRetries = 0;

const deviceRateLimitConfiguration = readDeviceRateLimitConfiguration();
const authenticatedDeviceRateLimiter = new AuthenticatedDeviceRateLimiter(
  deviceRateLimitConfiguration,
  reserveDistributedDeviceTokens,
);

const DUMMY_SALT = "00000000000000000000000000000000";
const DUMMY_HASH = Buffer.alloc(64);

function recordSample(samples: number[], value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  if (samples.length >= TELEMETRY_METRIC_SAMPLE_CAPACITY) samples.shift();
  samples.push(value);
}

export function telemetryUpdateGapMs(
  previousReceivedAt: number | undefined,
  receivedAt: number,
): number | null {
  if (
    !Number.isFinite(previousReceivedAt) ||
    !Number.isFinite(receivedAt) ||
    receivedAt < Number(previousReceivedAt)
  ) {
    return null;
  }
  return receivedAt - Number(previousReceivedAt);
}

function recordServerIngressGap(deviceId: string, receivedAt: number): void {
  const gap = telemetryUpdateGapMs(
    lastServerIngressByDevice.get(deviceId),
    receivedAt,
  );
  if (gap !== null) recordSample(serverIngressGapSamples, gap);
  if (
    !lastServerIngressByDevice.has(deviceId) &&
    lastServerIngressByDevice.size >= MAX_CREDENTIAL_CACHE_ENTRIES
  ) {
    const oldest = lastServerIngressByDevice.keys().next().value;
    if (oldest) lastServerIngressByDevice.delete(oldest);
  }
  lastServerIngressByDevice.set(deviceId, receivedAt);
}

export function summarizeLatencySamples(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { samples: 0, average: null, p50: null, p95: null, p99: null };
  }
  const ordered = [...samples].sort((left, right) => left - right);
  const percentile = (value: number) =>
    ordered[Math.min(ordered.length - 1, Math.ceil(value * ordered.length) - 1)];
  return {
    samples: ordered.length,
    average: Number((ordered.reduce((sum, value) => sum + value, 0) / ordered.length).toFixed(1)),
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

/**
 * Device sequence numbers survive queued retries but may restart after a cold
 * boot. Device time is therefore the primary ordering key; sequence only
 * disambiguates samples captured in the same millisecond.
 */
export function telemetrySampleIsNewer(
  existingTimestamp: unknown,
  existingSequence: unknown,
  candidate: Pick<TelemetryPayload, "timestamp" | "seq" | "deviceTimestamp">,
  existingDeviceTimestamp?: unknown,
): boolean {
  const timestamp = Number(existingTimestamp);
  if (!Number.isFinite(timestamp)) return true;
  const sequence = Number(existingSequence);
  const hasSequence = Number.isSafeInteger(sequence);
  // Future timestamps are clamped to server time, so two samples from a fast
  // device clock compare by arrival. A candidate whose raw capture time AND
  // sequence both precede the stored fix is a late-delivered older sample.
  // Requiring both keeps a reboot (seq restarts) or a clock correction (raw
  // time goes back) from rejecting legitimate fixes.
  const storedCapture = existingDeviceTimestamp === undefined || existingDeviceTimestamp === null
    ? timestamp
    : Number(existingDeviceTimestamp);
  if (
    hasSequence &&
    Number.isFinite(storedCapture) &&
    candidate.seq < sequence &&
    (candidate.deviceTimestamp ?? candidate.timestamp) < storedCapture
  ) return false;
  if (candidate.timestamp !== timestamp) return candidate.timestamp > timestamp;

  return hasSequence && candidate.seq > sequence;
}

function digestSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

function credentialCacheKey(deviceId: string, secretDigest: Buffer): string {
  return `${deviceId}:${secretDigest.toString("hex")}`;
}

function safeBufferEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function cacheCredential(
  cacheKey: string,
  value: CredentialCacheEntry,
): void {
  // Verified and rejected entries are bounded separately so a flood of guessed
  // device IDs or secrets cannot evict verified fleet credentials. Expired
  // verified entries stay as proof that a deviceId+secret pair verified
  // before, which routes its refill through the reserved lane.
  const target = value.assignment ? credentialCache : rejectedCredentialCache;
  (target === credentialCache ? rejectedCredentialCache : credentialCache).delete(cacheKey);
  if (
    !target.has(cacheKey) &&
    target.size >= MAX_CREDENTIAL_CACHE_ENTRIES
  ) {
    const oldest = target.keys().next().value;
    if (oldest) target.delete(oldest);
  }
  target.set(cacheKey, value);
}

function verifiedCredentialLifetimeMs(): number {
  return credentialInvalidationConnected ? CREDENTIAL_CACHE_MS : CREDENTIAL_CACHE_DISCONNECTED_MS;
}

function deviceNotFoundLifetimeMs(): number {
  return credentialInvalidationConnected ? DEVICE_NOT_FOUND_MS : DEVICE_NOT_FOUND_DISCONNECTED_MS;
}

/**
 * The listener lost its connection, so invalidations may now be missed. Entries
 * cached under the long connected lifetimes are cut to what a disconnected fill
 * would get: verified pairs expire within 60 s (they stay in the map as proof of
 * a past verification for the reserved refill lane), and "not found" entries
 * are dropped, which costs at most one read per unknown device ID.
 */
function shortenCredentialLifetimesAfterDisconnect(): void {
  const wallLimit = Date.now() + CREDENTIAL_CACHE_DISCONNECTED_MS;
  const monotonicLimit = performance.now() + CREDENTIAL_CACHE_DISCONNECTED_MS;
  for (const entry of credentialCache.values()) {
    entry.expiresAt = Math.min(entry.expiresAt, wallLimit);
    entry.expiresMonotonicAt = Math.min(entry.expiresMonotonicAt, monotonicLimit);
  }
  credentialGuard.forgetNotFound();
}

/**
 * Resolves once RTDB has delivered the version listener's initial snapshot,
 * whose value event comes after the child_added events of every device already
 * listed. Never rejects and never waits longer than the cap: a failed or slow
 * read leaves a fill exposed to those events, which is the retryable 503.
 */
function waitForInitialCredentialVersions(versions: { once(event: "value"): Promise<unknown> }): Promise<void> {
  return new Promise<void>(resolve => {
    let settled = false;
    const settle = (warning?: string, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (warning) {
        if (error === undefined) console.warn(warning);
        else console.warn(warning, error);
      }
      resolve();
    };
    const timer = setTimeout(() => settle(
      `[Devices] Credential version snapshot did not load within ${CREDENTIAL_VERSIONS_READY_TIMEOUT_MS} ms; verifying without it.`,
    ), CREDENTIAL_VERSIONS_READY_TIMEOUT_MS);
    timer.unref?.();
    let snapshot: Promise<unknown>;
    try { snapshot = versions.once("value"); } catch (error) { snapshot = Promise.reject(error); }
    snapshot.then(() => settle(), (error: unknown) => settle(
      "[Devices] Credential version snapshot failed; verifying without it:", error,
    ));
  });
}

/**
 * Starts the credential invalidation listener if it is not running. Returns
 * the wait for its initial snapshot while that is still loading, else null.
 */
function ensureDeviceCredentialInvalidationListener(): Promise<void> | null {
  if (credentialInvalidationListenerStarted) return credentialVersionsLoading;
  credentialInvalidationListenerStarted = true;
  let releaseWaiters!: () => void;
  const loading = new Promise<void>(resolve => { releaseWaiters = resolve; });
  const finishLoading = () => {
    releaseWaiters();
    if (credentialVersionsLoading === loading) credentialVersionsLoading = null;
  };
  credentialVersionsLoading = loading;
  const connection = rtdb.ref(".info/connected");
  const trackConnection = (snapshot: { val(): unknown }) => {
    const connected = snapshot.val() === true;
    if (!connected && credentialInvalidationConnected) shortenCredentialLifetimesAfterDisconnect();
    credentialInvalidationConnected = connected;
  };
  connection.on("value", trackConnection);
  const versions = rtdb.ref(DEVICE_CREDENTIAL_VERSION_PATH);
  const invalidate = (snapshot: { key: string | null }) => {
    if (snapshot.key && SAFE_ID.test(snapshot.key)) {
      invalidateDeviceCredentialCache(snapshot.key);
    }
  };
  const handleError = (error: Error) => {
    credentialInvalidationListenerStarted = false;
    credentialInvalidationConnected = false;
    connection.off("value", trackConnection);
    credentialCache.clear();
    rejectedCredentialCache.clear();
    credentialGuard.clear();
    credentialFills.invalidate();
    verifiedCredentialFills.invalidate();
    versions.off("child_added", invalidate);
    versions.off("child_changed", invalidate);
    // Checks waiting for the snapshot go on at once; the next check attaches again.
    finishLoading();
    console.error("[Devices] Credential invalidation listener failed:", error);
  };
  versions.on("child_added", invalidate, handleError);
  versions.on("child_changed", invalidate, handleError);
  void waitForInitialCredentialVersions(versions).then(finishLoading);
  return credentialVersionsLoading;
}

function assignmentFromDevice(
  device: Record<string, unknown> | undefined,
): DeviceAssignment | null {
  const busId = device?.busId;
  const routeId = device?.routeId;
  if (
    device?.enabled === false ||
    typeof busId !== "string" ||
    !SAFE_ID.test(busId) ||
    RESERVED_DOCUMENT_ID.test(busId) ||
    typeof routeId !== "string" ||
    !SAFE_ID.test(routeId) ||
    RESERVED_DOCUMENT_ID.test(routeId)
  ) {
    return null;
  }
  return { busId, routeId,
    ...(typeof device?.deviceId === "string" ? { deviceId: device.deviceId } : {}),
    ...(Number.isSafeInteger(device?.assignmentRevision) ? { assignmentRevision: Number(device?.assignmentRevision) } : {}),
  };
}

export async function verifyDeviceSecretHash(
  secret: string,
  encodedHash: unknown,
  mayDispatch: () => boolean = () => true,
): Promise<boolean> {
  return verifySecretHashWith(scryptLimiter, secret, encodedHash, mayDispatch);
}

async function verifySecretHashWith(
  limiter: typeof scryptLimiter,
  secret: string,
  encodedHash: unknown,
  mayDispatch: () => boolean,
): Promise<boolean> {
  let salt = DUMMY_SALT;
  let storedKey = DUMMY_HASH;
  let storedHashIsValid = false;
  if (typeof encodedHash === "string") {
    const [candidateSalt, candidateKey, ...extra] = encodedHash.split(":");
    if (
      extra.length === 0 &&
      /^[a-f0-9]{32}$/i.test(candidateSalt ?? "") &&
      /^[a-f0-9]{128}$/i.test(candidateKey ?? "")
    ) {
      salt = candidateSalt;
      storedKey = Buffer.from(candidateKey, "hex");
      storedHashIsValid = true;
    }
  }
  const deadline = currentExecutionDeadline();
  const derived = (await limiter.run(() => {
    deadline?.assert();
    if (!mayDispatch()) throw new SingleFlightDeadlineError();
    return scryptAsync(secret, salt, 64);
  })) as Buffer;
  return safeBufferEqual(derived, storedKey) && storedHashIsValid;
}

/** Where a credential check came from; the IP is the normalized rate-limit key. */
export interface DeviceCredentialContext {
  clientIp?: string;
}

/** True while any pair for this device ID has verified since the process started (D10). */
function hasVerifiedPair(deviceId: string): boolean {
  const prefix = `${deviceId}:`;
  for (const key of credentialCache.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export async function checkDeviceCredentials(
  deviceId: string,
  secret: string,
  now: number,
  context: DeviceCredentialContext = {},
): Promise<DeviceCredentialResult> {
  if (RESERVED_DOCUMENT_ID.test(deviceId)) return { status: "invalid" };
  const versionsLoading = ensureDeviceCredentialInvalidationListener();
  // Start no fill while the listener's initial child_added events may still
  // arrive: they would invalidate it and answer a valid device with a 503.
  if (versionsLoading) await versionsLoading;
  const suppliedDigest = digestSecret(secret);
  const cacheKey = credentialCacheKey(deviceId, suppliedDigest);
  const cached = credentialCache.get(cacheKey) ?? rejectedCredentialCache.get(cacheKey);
  if (cached && cached.expiresAt > now && cached.expiresMonotonicAt > performance.now()) {
    credentialCacheHits += 1;
    if (
      cached.assignment &&
      cached.secretDigest &&
      safeBufferEqual(suppliedDigest, cached.secretDigest)
    ) {
      return { status: "assigned", assignment: cached.assignment, routeSchedule: cached.routeSchedule };
    }
    return { status: cached.unassigned && cached.secretDigest && safeBufferEqual(suppliedDigest, cached.secretDigest) ? "unassigned" : "invalid" };
  }

  credentialCacheMisses += 1;
  const previouslyVerified = credentialCache.get(cacheKey);
  const reserved = Boolean(
    previouslyVerified?.assignment &&
    previouslyVerified.secretDigest &&
    safeBufferEqual(suppliedDigest, previouslyVerified.secretDigest),
  );
  if (!reserved) {
    // Unverified pairs only: a pair that verified before is never refused here.
    credentialGuard.assertAdmitted(context.clientIp, deviceId, hasVerifiedPair(deviceId), now);
    if (credentialGuard.isNotFound(deviceId, now)) {
      credentialGuard.recordFailure(context.clientIp, deviceId, now);
      return { status: "invalid" };
    }
  }
  // Count the check as a failure before awaiting, so concurrent checks from one
  // IP cannot all pass the budget read; it is given back unless the pair is invalid.
  if (!reserved) credentialGuard.recordFailure(context.clientIp, deviceId, now);
  try {
    const result = await fillDeviceCredentials(deviceId, secret, now, suppliedDigest, cacheKey, reserved);
    if (!reserved && result.status !== "invalid") credentialGuard.releaseFailure(context.clientIp, deviceId, now);
    return result;
  } catch (error) {
    if (!reserved) credentialGuard.releaseFailure(context.clientIp, deviceId, now);
    // Only a pair that verified before, was never invalidated, and cannot get
    // a reserved refill slot may keep its assignment, for a bounded grace.
    if (
      reserved &&
      previouslyVerified?.assignment &&
      credentialCache.get(cacheKey) === previouslyVerified &&
      (error instanceof SingleFlightCapacityError || error instanceof WorkCapacityError) &&
      previouslyVerified.expiresAt + CREDENTIAL_STALE_GRACE_MS > now &&
      previouslyVerified.expiresMonotonicAt + CREDENTIAL_STALE_GRACE_MS > performance.now()
    ) {
      return { status: "assigned", assignment: previouslyVerified.assignment, routeSchedule: previouslyVerified.routeSchedule };
    }
    throw error;
  }
}

function fillDeviceCredentials(
  deviceId: string,
  secret: string,
  now: number,
  suppliedDigest: Buffer,
  cacheKey: string,
  reserved: boolean,
): Promise<DeviceCredentialResult> {
  const fills = reserved ? verifiedCredentialFills : credentialFills;
  const kdf = reserved ? verifiedScryptLimiter : scryptLimiter;
  return fills.run(cacheKey, deviceId, async isCurrent => {
    if (!isCurrent()) throw new SingleFlightDeadlineError();
    const assertCurrent = () => {
      // An initial version snapshot or concurrent credential update invalidates
      // this read; it is not evidence that the supplied secret is incorrect.
      // Throw so device routes return a retryable 503 instead of latching 401.
      if (!isCurrent()) throw new DeviceCredentialVerificationInvalidatedError();
    };
    const fillStartedAt = performance.now();
    const publish = (value: CredentialCacheEntry) => {
      assertCurrent();
      cacheCredential(cacheKey, value);
      return true;
    };
    const deviceDoc = await db.collection("devices").doc(deviceId).get();
    assertCurrent();
    if (!deviceDoc.exists) credentialGuard.markNotFound(deviceId, now, deviceNotFoundLifetimeMs());
    const device = deviceDoc.data() as Record<string, unknown> | undefined;
    const assignment = deviceDoc.exists ? assignmentFromDevice(device) : null;
    const secretMatches = await verifySecretHashWith(kdf, secret, device?.secretHash, isCurrent);
    assertCurrent();
    if (!assignment || !secretMatches) {
      const unassigned = secretMatches && device?.enabled !== false;
      publish({
        assignment: null,
        unassigned,
        secretDigest: suppliedDigest,
        expiresAt: now + NEGATIVE_CACHE_MS,
        expiresMonotonicAt: fillStartedAt + NEGATIVE_CACHE_MS,
      });
      return { status: unassigned ? "unassigned" : "invalid" };
    }

    const [busDoc, routeDoc] = await Promise.all([
      db.collection("buses").doc(assignment.busId).get(),
      db.collection("routes").doc(assignment.routeId).get(),
    ]);
    const bus = busDoc.data();
    const assignedRoutes = Array.isArray(bus?.assignedRoutes)
      ? bus.assignedRoutes
      : typeof bus?.assignedRouteId === "string"
        ? [bus.assignedRouteId]
        : [];
    if (
      !busDoc.exists ||
      !routeDoc.exists ||
      !assignedRoutes.includes(assignment.routeId)
    ) {
      publish({
        assignment: null,
        unassigned: true,
        secretDigest: suppliedDigest,
        expiresAt: now + NEGATIVE_CACHE_MS,
        expiresMonotonicAt: fillStartedAt + NEGATIVE_CACHE_MS,
      });
      return { status: "unassigned" };
    }

    // Read at publish time, so a fill that outlives a disconnect gets 60 s.
    const lifetimeMs = verifiedCredentialLifetimeMs();
    // An invalid stored schedule reads as none, so the tracker never switches on it.
    const routeSchedule = storedRouteSchedule(bus?.routeSchedule, assignedRoutes);
    const published = publish({
      assignment,
      routeSchedule,
      unassigned: false,
      secretDigest: suppliedDigest,
      expiresAt: now + lifetimeMs,
      expiresMonotonicAt: fillStartedAt + lifetimeMs,
    });
    return published ? { status: "assigned", assignment, routeSchedule } : { status: "invalid" };
  });
}

export async function authenticateDeviceCredentials(deviceId: string, secret: string, now: number): Promise<DeviceAssignment | null> {
  const result = await checkDeviceCredentials(deviceId, secret, now);
  return result.status === "assigned" ? result.assignment : null;
}

async function deviceRateLimitRetryAfterMs(
  deviceId: string,
  now: number,
): Promise<number | null> {
  const startedAt = Date.now();
  try {
    const result = await authenticatedDeviceRateLimiter.consume(deviceId, now);
    if (result.source === "local") deviceRateLimitLocalDecisions += 1;
    if (result.source === "lease") deviceRateLimitLeaseHits += 1;
    return result.retryAfterMs;
  } finally {
    recordSample(rateLimitDecisionLatencySamples, Date.now() - startedAt);
  }
}

async function reserveDistributedDeviceTokens(
  deviceId: string,
  now: number,
  limit: number,
  requested: number,
): Promise<DistributedTokenReservation> {
  const deadline = currentExecutionDeadline();
  deadline?.assert();
  let callbackAttempts = 0;
  let finalDecision: ReturnType<typeof reserveRateLimitTokens> | null = null;
  deviceRateLimitStoreTransactions += 1;
  const transaction = await rtdb
    .ref(`${DEVICE_RATE_LIMIT_PATH}/${deviceId}`)
    .transaction((value) => {
      if (deadline && !deadline.isActive()) return undefined;
      callbackAttempts += 1;
      const record = value as Partial<RateBucket> | null;
      const existing = record
        ? {
            startedAt: Number(record.startedAt),
            count: Number(record.count),
          }
        : undefined;
      finalDecision = reserveRateLimitTokens(existing, now, limit, requested);
      return finalDecision.granted > 0 ? finalDecision.next : undefined;
    })
    .finally(() => {
      deviceRateLimitStoreTransactionRetries += Math.max(0, callbackAttempts - 1);
    });
  if (!finalDecision) {
    throw new Error("Device rate-limit transaction did not evaluate a bucket.");
  }
  const decision = finalDecision as ReturnType<typeof reserveRateLimitTokens>;
  if (decision.granted === 0) {
    return {
      granted: 0,
      expiresAt: decision.next.startedAt + 60_000,
      retryAfterMs: decision.retryAfterMs,
      transactionAttempts: callbackAttempts,
    };
  }
  const bucket = transaction.snapshot.val() as Partial<RateBucket> | null;
  if (
    !transaction.committed ||
    Number(bucket?.startedAt) !== decision.next.startedAt ||
    Number(bucket?.count) !== decision.next.count
  ) {
    throw new Error("Device rate-limit transaction did not commit its token lease.");
  }
  return {
    granted: decision.granted,
    expiresAt: decision.next.startedAt + 60_000,
    retryAfterMs: 0,
    transactionAttempts: callbackAttempts,
  };
}

function scheduleDurableRideRestore(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
  claimId: string | null,
  recoverTerminal: boolean,
  allowAdmission: boolean,
): void {
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  const previous = durableRideRestoreLatest.get(nodeKey);
  const sameAssignment = previous?.assignment.deviceId === assignment.deviceId && previous?.assignment.assignmentRevision === assignment.assignmentRevision;
  durableRideRestoreLatest.set(nodeKey, { assignment, sample, allowAdmission: allowAdmission || (sameAssignment && previous?.allowAdmission === true) });
  if (durableRideRestores.has(nodeKey)) return;

  const restore = restoreDurableRide(assignment, sample, claimId, recoverTerminal)
    .then(restored => {
      const latest = durableRideRestoreLatest.get(nodeKey);
      if (!restored && latest?.allowAdmission) scheduleAutomaticServiceAdmission(latest.assignment, latest.sample);
    })
    .catch((error) => {
      // Surface through the failure tracker too (issue #38): sustained
      // failures escalate to an error-level alert and show up on /health.
      recordBackgroundFailure(
        "devices.durableRideRestore",
        "Durable ride recovery",
        `[Devices] Durable ride recovery failed for ${nodeKey}:`,
        error,
      );
    })
    .finally(() => {
      if (durableRideRestores.get(nodeKey) === restore) {
        durableRideRestores.delete(nodeKey);
        durableRideRestoreLatest.delete(nodeKey);
      }
    });
  durableRideRestores.set(nodeKey, restore);
}

/**
 * Preserve unknown HDOP instead of letting Number(null) turn it into 0.
 * A valid live value may fill an absent, null, or invalid anchor value.
 */
export function previousTelemetryGpsHdop(
  anchor: Record<string, unknown> | undefined,
  live: Record<string, unknown> | null | undefined,
): number | null {
  const anchorHdop = anchor?.gpsHdop;
  if (typeof anchorHdop === "number" && Number.isFinite(anchorHdop)) {
    return anchorHdop;
  }
  const liveHdop = live?.gpsHdop;
  return typeof liveHdop === "number" && Number.isFinite(liveHdop)
    ? liveHdop
    : null;
}

/**
 * Marks the first fix after an open ride was silent longer than the
 * abandoned-ride threshold with the last fix before that silence. The marker
 * is sticky for the session, so the leader decides whether the ride was
 * abandoned from the time the silence began rather than from the waking fix.
 * A ride under way is marked after RIDE_SILENCE_CHECK_MS already: when its last
 * stop is past the no-progress threshold the leader completes it before the
 * waking fix can credit a stop and keep it running; else it drops the marker.
 * So is a return still waiting at its first stop, whose bus may have driven it
 * with the tracker off. `newService` says that the route's current service
 * window (`windowStart`) began during a silence at least as long as the
 * no-progress threshold: the ride is from an earlier service.
 */
function rideSilenceMarker(
  current: Record<string, unknown> | null,
  receivedAt: number,
  windowStart: number | null,
): Record<string, unknown> | null {
  const sessionId = current?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) return null;
  if (rideSilenceSince(current) !== null) return current!.rideSilence as Record<string, unknown>;
  const last = Number(current!.timestamp);
  if ((current!.tripState !== "pre_departure" && current!.tripState !== "in_service") || !Number.isFinite(last)) return null;
  const silence = receivedAt - last;
  const threshold = current!.tripState === "in_service" || current!.automaticTurnaround === true
    ? RIDE_SILENCE_CHECK_MS : abandonedRideThresholdMs();
  const newService = windowStart !== null && last < windowStart && silence >= rideNoProgressThresholdMs();
  return newService ? { sessionId, since: last, newService } : silence > threshold ? { sessionId, since: last } : null;
}

/** A pause between a ride's fixes longer than this is recorded as an outage. */
const RECORDED_OUTAGE_MS = 60_000;

export function nextTelemetryValue(
  current: Record<string, unknown> | null,
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
  backendReceivedAt: number,
  windowStart: number | null = null,
): Record<string, unknown> | undefined {
  if (typeof current?.retiredAssignmentRevision === "number" &&
      (!assignment.deviceId || assignment.deviceId === current.deviceId) &&
      (assignment.assignmentRevision ?? 0) < current.retiredAssignmentRevision) return;
  const existingTimestamp = Number(current?.timestamp);
  if (!telemetrySampleIsNewer(
    existingTimestamp,
    current?.seq,
    sample,
    current?.deviceTimestamp,
  )) {
    return undefined;
  }

  const anchor = current?.plausibilityAnchor as Record<string, unknown> | undefined;
  const previousLat = Number(anchor?.lat ?? current?.lat);
  const previousLng = Number(anchor?.lng ?? current?.lng);
  const previousSpeed = Number(anchor?.speed ?? current?.speed);
  const previousGpsHdop = previousTelemetryGpsHdop(anchor, current);
  const previousTimestamp = Number(anchor?.timestamp ?? current?.timestamp);
  const previous =
    Number.isFinite(previousLat) &&
    Number.isFinite(previousLng) &&
    Number.isFinite(previousSpeed) &&
    Number.isFinite(previousTimestamp)
      ? {
          lat: previousLat,
          lng: previousLng,
          speed: previousSpeed,
          gpsHdop: previousGpsHdop,
          timestamp: previousTimestamp,
        }
      : null;
  const ordinaryTransition = isPlausibleTelemetryTransition(previous, sample);
  // An anchor accepted unchecked carries the time of that acceptance until
  // ordinary fixes have followed it for PROVISIONAL_ANCHOR_CONFIRM_MS.
  const provisionalSince = typeof anchor?.provisionalSince === "number" &&
    Number.isSafeInteger(anchor.provisionalSince) && anchor.provisionalSince <= sample.timestamp
    ? anchor.provisionalSince
    : null;
  const anchorIsProvisional = previous !== null && provisionalSince !== null;
  const reacquisition = ordinaryTransition ? { accepted: false } : evaluateOutageReacquisition(
    previous, sample, current?.rawLocation, current?.plausibilityReacquisition,
    { provisional: anchorIsProvisional },
  );
  const transitionIsPlausible = ordinaryTransition || reacquisition.accepted;
  const acceptedSample = transitionIsPlausible || !previous
    ? sample
    : {
        ...sample,
        lat: previous.lat,
        lng: previous.lng,
        speed: 0,
        heading:
          Number.isFinite(Number(current?.heading))
            ? Number(current?.heading)
            : sample.heading,
        motionState: "uncertain" as const,
      };
  // The firmware's GNSS-loss packet repeats the last coordinates at speed 0
  // with HDOP 99. It is accepted so passengers learn GPS was lost, but it must
  // not become the anchor: judged against a stationary, untrusted anchor, the
  // first good fixes after GPS returns would all be held as implausible jumps
  // and the bus would stay "GPS signal lost" while its receiver has a fix.
  const plausibilityAnchor = (transitionIsPlausible || !previous) && (sample.motionState !== "uncertain" || !previous)
    ? sample
    : previous;
  // A fix accepted unchecked (a new node, including one created by a GNSS-loss
  // packet, or more than 5 min of silence) may be a cold-start outlier, and so
  // may the next few fixes. The anchor stays provisional, so three coherent
  // fixes can replace it as in the firmware, until ordinary fixes have followed
  // it for PROVISIONAL_ANCHOR_CONFIRM_MS.
  const acceptedUnchecked = plausibilityAnchor === sample &&
    (!previous || sample.timestamp - previous.timestamp > TELEMETRY_REACQUIRE_AFTER_MS);
  const confirmed = ordinaryTransition && plausibilityAnchor === sample && provisionalSince !== null &&
    sample.timestamp - provisionalSince > PROVISIONAL_ANCHOR_CONFIRM_MS;
  const nextProvisionalSince = acceptedUnchecked
    ? sample.timestamp
    : anchorIsProvisional && !confirmed ? provisionalSince : null;
  // Map matching continuity was built on the replaced anchor, which may be the
  // outlier. Drop it, as a gap of more than 5 min does, so the next match starts
  // from the true position instead of being pinned to the outlier's projection.
  const reanchoredProvisional = reacquisition.accepted && anchorIsProvisional;

  // Retire only verified obsolete fields. Preserve lifecycle, current matching
  // state, and unknown fields so a rolling deployment cannot erase new state.
  const currentState: Record<string, unknown> = { ...(current ?? initialDevicePresenceState()) };
  delete currentState.rtdbCommittedAt; // Same server timestamp as receivedAt.
  delete currentState.activeRoutePolyline; // Geometry lives in the versioned sibling store.
  delete currentState.plausibilityReacquisition;
  delete currentState.retiredAssignmentRevision;
  delete currentState.deviceTimestamp; // Present only while the accepted sample was clamped.
  if (reanchoredProvisional) {
    // Matching of this fix writes fresh ones; until then nothing points at the outlier.
    delete currentState.routeMatchAnchor;
    delete currentState.routeMatchHistory;
    delete currentState.matchedLocation;
  }
  const rideSilence = rideSilenceMarker(current, backendReceivedAt, windowStart);
  if (rideSilence) currentState.rideSilence = rideSilence;
  else delete currentState.rideSilence; // Belongs to an earlier session.
  // The server often stops during an outage, so the engine that sees this fix
  // may not know the one before it: say when the ride was last heard.
  const lastHeardAt = Number(current?.timestamp);
  if (current?.tripState === "in_service" && typeof current.sessionId === "string" && Number.isFinite(lastHeardAt) &&
      sample.timestamp - lastHeardAt > RECORDED_OUTAGE_MS) {
    currentState.outage = { sessionId: current.sessionId, since: lastHeardAt, until: sample.timestamp };
  }

  return {
    // Device presence is not a ride. Lifecycle fields are introduced only by
    // the transactional arm/direction-resolution path.
    ...currentState,
    ...acceptedSample,
    ...(reacquisition.pending ? { plausibilityReacquisition: reacquisition.pending } : {}),
    // Keep the authenticated GNSS fix independently observable even when
    // plausibility filtering retains the previous accepted live position.
    // Map matching writes a separate matchedLocation and never mutates this.
    rawLocation: {
      lat: sample.lat,
      lng: sample.lng,
      speed: sample.speed,
      heading: sample.heading,
      gpsHdop: sample.gpsHdop,
      motionState: sample.motionState,
      seq: sample.seq,
      sampledAt: sample.timestamp,
    },
    // Keep the last physically accepted fix separate from the monotonic live
    // sample timestamp so held outliers cannot reset reacquisition timing.
    plausibilityAnchor: {
      lat: plausibilityAnchor.lat,
      lng: plausibilityAnchor.lng,
      speed: plausibilityAnchor.speed,
      gpsHdop: plausibilityAnchor.gpsHdop,
      timestamp: plausibilityAnchor.timestamp,
      ...(nextProvisionalSince !== null ? { provisionalSince: nextProvisionalSince } : {}),
    },
    busId: assignment.busId,
    routeId: assignment.routeId,
    ...(assignment.deviceId ? { deviceId: assignment.deviceId } : {}),
    ...(assignment.assignmentRevision !== undefined ? { assignmentRevision: assignment.assignmentRevision } : {}),
    deviceState: "online",
    signalState:
      acceptedSample.motionState === "uncertain"
        ? "gnss_lost"
        : "connected",
    backendReceivedAt,
    receivedAt: { ".sv": "timestamp" },
  };
}

async function persistTelemetry(
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
  backendReceivedAt: number,
  windowStart: number | null,
): Promise<{ committed: boolean; hasSession: boolean; silenced: boolean; needsServiceSetup: boolean; allowAutomaticAdmission: boolean; claimId: string | null; recoverTerminal: boolean; manualPause: ManualPauseState | null }> {
  const deadline = currentExecutionDeadline();
  deadline?.markWriteDispatched();
  const writeStartedAt = Date.now();
  const nodeKey = `${assignment.busId}_${assignment.routeId}`;
  const ref = rtdb.ref(`activeBuses/${nodeKey}`);
  let transactionAttempts = 0;
  const transaction = await ref.transaction((current) => {
    if (deadline && !deadline.isActive()) return undefined;
    transactionAttempts += 1;
    return nextTelemetryValue(
      current as Record<string, unknown> | null,
      assignment,
      sample,
      backendReceivedAt,
      windowStart,
    );
  }, undefined, false);
  const value = transaction.snapshot.val() as Record<string, unknown> | null;
  recordSample(rtdbWriteLatencySamples, Date.now() - writeStartedAt);
  recordSample(rtdbTransactionAttemptSamples, transactionAttempts);
  return {
    committed: transaction.committed,
    needsServiceSetup: value?.serviceSetupPending === true && value?.tripState !== "completed" && value?.automaticServicePaused !== true,
    allowAutomaticAdmission: !value?.sessionId && value?.automaticServicePaused !== true,
    hasSession:
      value?.status === "active" && typeof value.sessionId === "string" && value.sessionId.length > 0 &&
      (value.tripState === "pre_departure" || value.tripState === "in_service"),
    // A ride whose waking fix is marked is the leader's to settle: no restore,
    // map matching, direction or reroute first.
    silenced: rideSilenceSince(value) !== null,
    claimId: typeof value?.turnaroundClaimId === "string" ? value.turnaroundClaimId : null,
    recoverTerminal: typeof value?.sessionId !== "string" || !value.sessionId,
    manualPause: value?.sessionId ? null : manualPauseState(value),
  };
}

export function parseDeviceAuthorization(
  authorization: string | undefined,
): string | null {
  if (!authorization?.startsWith("Device ")) return null;
  const secret = authorization.slice("Device ".length);
  return secret.length >= 20 && secret.length <= 512 ? secret : null;
}

async function authenticateTelemetryDevice(
  deviceId: string,
  secret: string,
  now: number,
  deadline: ExecutionDeadline,
  context: DeviceCredentialContext,
): Promise<DeviceCredentialResult> {
  const credential: DeviceCredentialResult = SAFE_ID.test(deviceId)
    ? await deadline.dependency("credentials", () => checkDeviceCredentials(deviceId, secret, now, context))
    : { status: "invalid" };
  if (credential.status !== "assigned") {
    status.rejected += 1;
    status.lastRejectedAt = new Date(now).toISOString();
  }
  return credential;
}

async function executeDeviceTelemetry(
  deviceId: string,
  assignment: DeviceAssignment,
  sample: TelemetryPayload,
  now: number,
  deadline: ExecutionDeadline,
  windowStart: number | null,
): Promise<TelemetryIngestResult> {
  // One server ingress timestamp for the whole request boundary. `now` is
  // captured when the handler enters, so `backendReceivedAt` and the network
  // latency reflect receipt at the request boundary rather than after
  // authenticate/rate-limit and RTDB transaction work.
  const serverReceivedAt = now;
  const processingStartedAt = now;
  const retryAfterMs = await deadline.dependency("rate limit", () => deviceRateLimitRetryAfterMs(deviceId, now));
  if (retryAfterMs !== null) {
    status.rejected += 1;
    status.lastRejectedAt = new Date(now).toISOString();
    return { ok: false, reason: "rate_limit", retryAfterMs };
  }

  const persisted = await deadline.dependency("telemetry commit", () => persistTelemetry({ ...assignment, deviceId }, sample, serverReceivedAt, windowStart));
  // After "End ride early" the bus stays paused until it is back at the first stop or its next service begins.
  if (persisted.committed && persisted.manualPause) {
    scheduleManualPauseRelease({ ...assignment, deviceId }, sample, persisted.manualPause, windowStart);
  }
  const allowAdmission = persisted.needsServiceSetup || (persisted.committed && persisted.allowAutomaticAdmission);
  if (allowAdmission && isAutomaticServiceAdmissionDeferred({ ...assignment, deviceId })) {
    // A restore already found no ride before this setup started; repeating its
    // Firestore reads on every fix would only lead back to the same admission.
    scheduleAutomaticServiceAdmission({ ...assignment, deviceId }, sample);
  } else if (!persisted.silenced && (!persisted.hasSession || persisted.needsServiceSetup)) {
    // RTDB already contains the accepted fix at this point. Recover the
    // durable lifecycle immediately in the background so the hardware response
    // is not delayed by an additional Firestore read.
    scheduleDurableRideRestore({ ...assignment, deviceId }, sample, persisted.claimId, persisted.recoverTerminal, allowAdmission);
  }
  if (persisted.committed) {
    status.accepted += 1;
    status.lastAcceptedAt = new Date(now).toISOString();
    recordServerIngressGap(deviceId, serverReceivedAt);
    // Flag off (default), not the confirmed leader or already late: this
    // schedules the background matcher exactly as before and returns null.
    // A fix that ended a long ride silence drives no route processing (LC-03).
    if (!persisted.silenced) {
      const inline = tryInlinePublish(assignment, sample, serverReceivedAt);
      if (inline) await inline;
    }
  }
  recordSample(processingLatencySamples, Date.now() - processingStartedAt);
  recordSample(deviceQueueLatencySamples, sample.deviceSentAt - sample.timestamp);
  recordSample(networkLatencySamples, serverReceivedAt - sample.deviceSentAt);
  // Cross-clock values remain estimates until the firmware's request/response
  // timing establishes an offset bound. Use the ingress boundary here so this
  // metric does not also include authentication, rate limiting, or RTDB work.
  const deviceToServerLatency = serverReceivedAt - sample.timestamp;
  if (deviceToServerLatency <= 24 * 60 * 60 * 1000) {
    recordSample(deviceToServerLatencySamples, deviceToServerLatency);
  }
  return { ok: true, duplicate: !persisted.committed };
}

/** After a scheduled switch that did not happen (bus held, changed registry, failure), wait this long before trying again. */
export const SCHEDULED_SWITCH_RETRY_MS = 60_000;
const scheduledSwitchRetryAt = new Map<string, number>();

function deferScheduledSwitch(deviceId: string, now: number): void {
  if (scheduledSwitchRetryAt.size >= 1_000 && !scheduledSwitchRetryAt.has(deviceId)) {
    scheduledSwitchRetryAt.delete(scheduledSwitchRetryAt.keys().next().value!);
  }
  scheduledSwitchRetryAt.set(deviceId, now + SCHEDULED_SWITCH_RETRY_MS);
}

export function resetScheduledSwitchRetriesForTests(): void { scheduledSwitchRetryAt.clear(); }

/**
 * How long a fix waits for its scheduled switch. A slower move (a contended
 * transaction, a cold connection) goes on in the background and the fix is
 * stored on the current route: past the 5 s dependency budget the request
 * would be answered 503 and the tracker would back off for 30 s, and past
 * 2 s a second request from the tracker queued behind this one expires.
 */
export const SCHEDULED_SWITCH_WAIT_MS = 2_000;

class ScheduledSwitchStillRunning extends Error {
  constructor() { super(`The scheduled route switch took longer than ${SCHEDULED_SWITCH_WAIT_MS} ms; it continues in the background.`); }
}

/** Waits at most SCHEDULED_SWITCH_WAIT_MS for a switch; a failure after that is still recorded. */
function awaitScheduledSwitch(deviceId: string, work: Promise<ScheduledSwitchOutcome>): Promise<ScheduledSwitchOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stillRunning = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ScheduledSwitchStillRunning());
      work.catch(error => recordBackgroundFailure("devices.routeSchedule", "Scheduled route switch",
        `[RouteSchedule] Background switch failed for ${deviceId}:`, error));
    }, SCHEDULED_SWITCH_WAIT_MS);
  });
  return Promise.race([work, stillRunning]).finally(() => clearTimeout(timer));
}

export interface ScheduledAssignmentOptions {
  switchRoute: (request: ScheduledSwitchRequest) => Promise<ScheduledSwitchOutcome>;
  /** Verifies the credential again after a switch, so the fix runs on the new assignment and revision. */
  reauthenticate: () => Promise<DeviceCredentialResult>;
  timeZone?: string;
}

/**
 * The assignment a fix runs on. When the bus's route schedule names another
 * of its routes at `now`, the tracker is moved there first
 * (`scheduledRouteSwitch.ts`), so the first fix of a window already runs on
 * the scheduled route. Without a schedule, inside the current route's window
 * or outside every window, this is the verified assignment unchanged and
 * costs no reads. A ride still open on the old route does not delay the
 * switch; it is ended. A switch that cannot happen yet, fails, or is still
 * running after SCHEDULED_SWITCH_WAIT_MS is retried after
 * SCHEDULED_SWITCH_RETRY_MS; the fix is never rejected for it.
 */
export async function scheduledAssignment(
  deviceId: string,
  credential: { assignment: DeviceAssignment; routeSchedule?: RouteWindow[] },
  now: number,
  options: ScheduledAssignmentOptions,
): Promise<DeviceAssignment> {
  const { assignment } = credential;
  if (!credential.routeSchedule?.length) return assignment;
  const target = scheduledRouteAt(credential.routeSchedule, now, options.timeZone ?? serviceTimeZone());
  if (!target || target === assignment.routeId) return assignment;
  if ((scheduledSwitchRetryAt.get(deviceId) ?? 0) > now) return assignment;
  try {
    const outcome = await options.switchRoute({
      deviceId, busId: assignment.busId, routeId: assignment.routeId,
      assignmentRevision: assignment.assignmentRevision ?? 0, targetRouteId: target, now,
    });
    if (outcome.result === "stale") {
      // The registry or bus changed since this credential was cached (another
      // instance moved the tracker, and its invalidation has not arrived). Read
      // it again rather than store fixes on an assignment the tombstone refuses
      // until the cache expires (up to 15 min).
      deferScheduledSwitch(deviceId, now);
      invalidateDeviceCredentialCache(deviceId);
      const current = await options.reauthenticate();
      return current.status === "assigned" ? current.assignment : assignment;
    }
    if (outcome.result !== "switched") {
      // A completed leftover retirement leaves the switch for the next fix.
      if (outcome.result !== "retirement_completed") deferScheduledSwitch(deviceId, now);
      return assignment;
    }
    scheduledSwitchRetryAt.delete(deviceId);
    invalidateDeviceCredentialCache(deviceId);
    const next = await options.reauthenticate();
    if (next.status === "assigned") return next.assignment;
    throw new Error(`Device ${deviceId} could not be verified after its scheduled route switch.`);
  } catch (error) {
    deferScheduledSwitch(deviceId, now);
    recordBackgroundFailure("devices.routeSchedule", "Scheduled route switch", error instanceof ScheduledSwitchStillRunning
      ? `[RouteSchedule] Switch to ${target} for ${deviceId} is still running; this fix stays on ${assignment.routeId}:`
      : `[RouteSchedule] Switch to ${target} failed for ${deviceId}; retrying in ${SCHEDULED_SWITCH_RETRY_MS / 1000} s:`, error);
    return assignment;
  }
}

export async function ingestDeviceTelemetry(
  deviceId: string, secret: string, sample: TelemetryPayload, now = Date.now(),
  context: DeviceCredentialContext = {},
): Promise<TelemetryIngestResult> {
  const deadline = new ExecutionDeadline();
  try {
    // Verify credentials before taking an ingestion slot. Pre-auth work is
    // already bounded by the credential single-flight and KDF limiters; letting
    // it occupy ingestion capacity would let unauthenticated requests stalled on
    // scrypt reject every cached, legitimate device with 503.
    const operation = deadline.run(async (): Promise<TelemetryIngestResult> => {
      deadline.assert();
      let credential: DeviceCredentialResult;
      try {
        credential = await authenticateTelemetryDevice(deviceId, secret, now, deadline, context);
      } catch (error) {
        if (!(error instanceof DeviceCredentialThrottledError)) throw error;
        status.rejected += 1;
        status.lastRejectedAt = new Date(now).toISOString();
        return { ok: false, reason: "rate_limit", retryAfterMs: error.retryAfterMs };
      }
      if (credential.status !== "assigned") {
        return { ok: false, reason: credential.status === "unassigned" ? "unassigned" : "credentials" };
      }
      return ingestionExecution.run(deviceId, async () => {
        deadline.assert();
        const assignment = await scheduledAssignment(deviceId, credential, now, {
          switchRoute: request => deadline.dependency("route schedule", () => awaitScheduledSwitch(deviceId,
            switchToScheduledRoute(request, { publishInvalidation: publishDeviceCredentialInvalidation }))),
          reauthenticate: () => authenticateTelemetryDevice(deviceId, secret, now, deadline, context),
        });
        deadline.assert();
        return executeDeviceTelemetry(deviceId, assignment, sample, now, deadline,
          scheduledWindowStart(credential.routeSchedule, assignment.routeId, now, serviceTimeZone()));
      });
    });
    return await deadline.waitForResponse(operation);
  } catch (error) {
    if (error instanceof TelemetryExecutionFailure) throw error;
    throw new TelemetryExecutionFailure("Telemetry service dependency failed.", deadline.hasUncertainCommit(), error);
  } finally { deadline.dispose(); }
}

export function recordTelemetryRejection(now = Date.now()): void {
  status.rejected += 1;
  status.lastRejectedAt = new Date(now).toISOString();
}

export function invalidateDeviceCredentialCache(deviceId: string): void {
  invalidateAutomaticServiceAdmission(deviceId);
  credentialFills.invalidate(deviceId);
  verifiedCredentialFills.invalidate(deviceId);
  credentialGuard.forgetDevice(deviceId);
  const prefix = `${deviceId}:`;
  for (const cache of [credentialCache, rejectedCredentialCache]) {
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
}

export async function publishDeviceCredentialInvalidation(deviceId: string): Promise<void> {
  if (!SAFE_ID.test(deviceId)) throw new Error("Invalid device ID.");
  invalidateDeviceCredentialCache(deviceId);
  await rtdb.ref(`${DEVICE_CREDENTIAL_VERSION_PATH}/${deviceId}`).set({
    nonce: randomBytes(12).toString("hex"),
    updatedAt: { ".sv": "timestamp" },
  });
}

export function getHttpsTelemetryStatus(): HttpsTelemetryStatus {
  const credentialAttempts = credentialCacheHits + credentialCacheMisses;
  return {
    ...status,
    diagnostics: telemetryDiagnosticCounters(),
    credentialCacheHitRate:
      credentialAttempts === 0
        ? null
        : Number((credentialCacheHits / credentialAttempts).toFixed(3)),
    credentialFills: credentialFills.snapshot(),
    kdfExecution: scryptLimiter.snapshot(),
    ingestionExecution: ingestionExecution.snapshot(),
    processingLatencyMs: summarizeLatencySamples(processingLatencySamples),
    deviceQueueLatencyMs: summarizeLatencySamples(deviceQueueLatencySamples),
    networkLatencyMs: summarizeLatencySamples(networkLatencySamples),
    deviceToServerLatencyMs: summarizeLatencySamples(deviceToServerLatencySamples),
    rtdbWriteLatencyMs: summarizeLatencySamples(rtdbWriteLatencySamples),
    rtdbTransactionAttempts: summarizeLatencySamples(rtdbTransactionAttemptSamples),
    credentialGuard: credentialGuard.snapshot(),
    rateLimit: {
      mode: deviceRateLimitConfiguration.mode,
      limitPerMinute: deviceRateLimitConfiguration.limit,
      leaseSize: deviceRateLimitConfiguration.leaseSize,
      replicas: deviceRateLimitConfiguration.replicas,
      localDecisions: deviceRateLimitLocalDecisions,
      leaseHits: deviceRateLimitLeaseHits,
      storeTransactions: deviceRateLimitStoreTransactions,
      storeTransactionRetries: deviceRateLimitStoreTransactionRetries,
      decisionLatencyMs: summarizeLatencySamples(rateLimitDecisionLatencySamples),
    },
    serverIngressGapMs: summarizeLatencySamples(serverIngressGapSamples),
  };
}

export async function hashDeviceSecret(secret: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptLimiter.run(() => scryptAsync(secret, salt, 64))) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}
