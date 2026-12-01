import { currentWorkerFence, WorkerLeadershipExpired } from "../lib/workerFence";
import { readBooleanEnv } from "../lib/booleanEnv";
import { processTelemetryRouteNow, scheduleTelemetryRouteProcessing } from "./telemetryRouteService";
import type { DeviceAssignment } from "./deviceTelemetryService";
import type { TelemetryPayload } from "./telemetryPayload";

/**
 * Inline publication (`LIVE_PROJECTION_INLINE_PUBLISH`, default off).
 *
 * The tracker's 202 normally returns right after the raw commit, and the
 * passenger copy is written later by the worker's listener. With the flag on,
 * an accepted fix on the confirmed worker leader first waits, up to a cap, for
 * its route match and one packed publication, so the publication happens while
 * the request still holds the instance's CPU. Every other case falls back to
 * today's path: the listener publishes, nothing is lost, and the reply is the
 * same 202. This module never throws into the request.
 */

export const DEFAULT_INLINE_CAP_MS = 400;
export const DEFAULT_INLINE_SKIP_AFTER_MS = 900;
const MAX_INLINE_MS = 5_000;

/** A non-negative integer of milliseconds; unset or invalid is `fallback`; values above 5000 stop at 5000. */
export function parseInlineMs(value: string | undefined, fallback: number): number {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  return Math.min(Number(text), MAX_INLINE_MS);
}

/** Publishes one committed fix through the route's publication queue; true once it is the leader's published copy. */
export type InlinePublisher = { generation: number; publish: (key: string, routeId: string) => Promise<boolean> };
let publisher: InlinePublisher | null = null;
/** The projection registers its publisher while it runs; the returned function removes it. */
export function registerInlinePublisher(next: InlinePublisher): () => void {
  publisher = next;
  return () => { if (publisher === next) publisher = null; };
}

const counters = { inlineAttempts: 0, inlinePublished: 0, inlineTimeouts: 0, inlineDenied: 0, inlineFailed: 0, inlineSkippedNoLease: 0, inlineSkippedLate: 0 };
const latencies: number[] = [];
const MAX_LATENCY_SAMPLES = 256;
const percentile = (sorted: number[], fraction: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] : 0;

/** Counters for the admin-only `GET /api/health`. */
export function getInlinePublishStatus() {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    enabled: readBooleanEnv("LIVE_PROJECTION_INLINE_PUBLISH", false),
    capMs: parseInlineMs(process.env.LIVE_PROJECTION_INLINE_CAP_MS, DEFAULT_INLINE_CAP_MS),
    skipAfterMs: parseInlineMs(process.env.LIVE_PROJECTION_INLINE_SKIP_AFTER_MS, DEFAULT_INLINE_SKIP_AFTER_MS),
    ...counters,
    inlineLatencyMs: { p50: Math.round(percentile(sorted, 0.5)), p95: Math.round(percentile(sorted, 0.95)) },
  };
}
export function resetInlinePublishStatus(): void {
  for (const key of Object.keys(counters) as Array<keyof typeof counters>) counters[key] = 0;
  latencies.length = 0;
}

/**
 * Called once per accepted fix. Returns null when the fix was handed to the
 * ordinary background matcher (flag off, not the confirmed leader, request
 * already late); otherwise a promise that settles, never rejecting, when the
 * inline step is done or the cap has passed.
 */
export function tryInlinePublish(assignment: DeviceAssignment, sample: TelemetryPayload, serverReceivedAt: number): Promise<void> | null {
  let enabled = false;
  try { enabled = readBooleanEnv("LIVE_PROJECTION_INLINE_PUBLISH", false); } catch { /* An invalid value is off. */ }
  if (!enabled) { scheduleTelemetryRouteProcessing(assignment, sample); return null; }
  const fence = currentWorkerFence();
  const active = publisher;
  if (!fence || !active || active.generation !== fence.generation) {
    counters.inlineSkippedNoLease++;
    scheduleTelemetryRouteProcessing(assignment, sample);
    return null;
  }
  if (Date.now() - serverReceivedAt >= parseInlineMs(process.env.LIVE_PROJECTION_INLINE_SKIP_AFTER_MS, DEFAULT_INLINE_SKIP_AFTER_MS)) {
    counters.inlineSkippedLate++;
    scheduleTelemetryRouteProcessing(assignment, sample);
    return null;
  }
  counters.inlineAttempts++;
  const started = performance.now();
  const key = `${assignment.busId}_${assignment.routeId}`;
  let capped = false;
  const count = (name: "inlinePublished" | "inlineDenied" | "inlineFailed" | "inlineSkippedNoLease") => { if (!capped) counters[name]++; };
  const work = (async (): Promise<boolean> => {
    // The match shares the per-node coalescing queue. Its writes are not
    // fenced publications; only the publication below needs the lease.
    await processTelemetryRouteNow(assignment, sample);
    try {
      // `run` asserts the lease again, so a lapsed lease never reaches a write.
      if (await fence.run(() => active.publish(key, assignment.routeId))) { count("inlinePublished"); return true; }
      count("inlineDenied");
    } catch (error) {
      // The match is already queued and the listener publishes once it can.
      if (error instanceof WorkerLeadershipExpired) count("inlineSkippedNoLease");
      else { count("inlineFailed"); console.warn("[InlinePublish] Publication failed; the listener path will publish:", error instanceof Error ? error.message : error); }
    }
    return false;
  })().catch(() => false);
  const cap = parseInlineMs(process.env.LIVE_PROJECTION_INLINE_CAP_MS, DEFAULT_INLINE_CAP_MS);
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => { capped = true; counters.inlineTimeouts++; resolve(); }, cap);
    void work.then(published => {
      clearTimeout(timer);
      if (published && !capped) {
        latencies.push(performance.now() - started);
        if (latencies.length > MAX_LATENCY_SAMPLES) latencies.shift();
      }
      resolve();
    });
  });
}
