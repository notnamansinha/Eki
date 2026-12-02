import { currentWorkerFence, WorkerLeadershipExpired } from "../lib/workerFence";
import { readBooleanEnv } from "../lib/booleanEnv";
import { DEFAULT_INLINE_CAP_MS, DEFAULT_INLINE_SKIP_AFTER_MS, inlineCounters as counters, inlineLatencies as latencies, MAX_LATENCY_SAMPLES, getInlinePublisher, MAX_INLINE_CAP_MS, MAX_INLINE_SKIP_AFTER_MS, parseInlineMs } from "../lib/inlinePublishState";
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
  const active = getInlinePublisher();
  if (!fence || !active || active.generation !== fence.generation) {
    counters.inlineSkippedNoLease++;
    scheduleTelemetryRouteProcessing(assignment, sample);
    return null;
  }
  if (Date.now() - serverReceivedAt >= parseInlineMs(process.env.LIVE_PROJECTION_INLINE_SKIP_AFTER_MS, DEFAULT_INLINE_SKIP_AFTER_MS, MAX_INLINE_SKIP_AFTER_MS)) {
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
  const cap = parseInlineMs(process.env.LIVE_PROJECTION_INLINE_CAP_MS, DEFAULT_INLINE_CAP_MS, MAX_INLINE_CAP_MS);
  // A request that reached the cap waited the whole cap, so it is sampled at
  // the cap; sampling only the publications that beat it would hide the tail.
  const recordLatency = (ms: number) => {
    latencies.push(ms);
    if (latencies.length > MAX_LATENCY_SAMPLES) latencies.shift();
  };
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => { capped = true; counters.inlineTimeouts++; recordLatency(cap); resolve(); }, cap);
    void work.then(published => {
      clearTimeout(timer);
      if (published && !capped) recordLatency(performance.now() - started);
      resolve();
    });
  });
}
