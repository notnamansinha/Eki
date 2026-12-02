import { readBooleanEnv } from "./booleanEnv";

/**
 * State of the inline publication (`LIVE_PROJECTION_INLINE_PUBLISH`): its
 * settings, the projection's publisher and the counters for `GET /api/health`.
 * Kept free of service imports so the projection can use it without loading
 * the telemetry path.
 */

export const DEFAULT_INLINE_CAP_MS = 400;
export const DEFAULT_INLINE_SKIP_AFTER_MS = 900;
/** The firmware times a request out after 1.5 s, and a waiting request must stay well inside the 8 s response deadline. */
export const MAX_INLINE_CAP_MS = 1_000;
export const MAX_INLINE_SKIP_AFTER_MS = 1_500;

/** A non-negative integer of milliseconds; unset or invalid is `fallback`; values above `max` stop at `max`. */
export function parseInlineMs(value: string | undefined, fallback: number, max: number): number {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  return Math.min(Number(text), max);
}

/** Publishes one committed fix through the route's publication queue; true once it is the leader's published copy. */
export type InlinePublisher = { generation: number; publish: (key: string, routeId: string) => Promise<boolean> };
let publisher: InlinePublisher | null = null;
export const getInlinePublisher = () => publisher;
/** The projection registers its publisher while it runs; the returned function removes it. */
export function registerInlinePublisher(next: InlinePublisher): () => void {
  publisher = next;
  return () => { if (publisher === next) publisher = null; };
}

export const inlineCounters = { inlineAttempts: 0, inlinePublished: 0, inlineTimeouts: 0, inlineDenied: 0, inlineFailed: 0, inlineSkippedNoLease: 0, inlineSkippedLate: 0 };
export const inlineLatencies: number[] = [];
export const MAX_LATENCY_SAMPLES = 256;
const percentile = (sorted: number[], fraction: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] : 0;

/** Counters for the admin-only `GET /api/health`. */
export function getInlinePublishStatus() {
  const sorted = [...inlineLatencies].sort((a, b) => a - b);
  return {
    enabled: (() => { try { return readBooleanEnv("LIVE_PROJECTION_INLINE_PUBLISH", false); } catch { return false; } })(),
    capMs: parseInlineMs(process.env.LIVE_PROJECTION_INLINE_CAP_MS, DEFAULT_INLINE_CAP_MS, MAX_INLINE_CAP_MS),
    skipAfterMs: parseInlineMs(process.env.LIVE_PROJECTION_INLINE_SKIP_AFTER_MS, DEFAULT_INLINE_SKIP_AFTER_MS, MAX_INLINE_SKIP_AFTER_MS),
    ...inlineCounters,
    inlineLatencyMs: { p50: Math.round(percentile(sorted, 0.5)), p95: Math.round(percentile(sorted, 0.95)) },
  };
}
export function resetInlinePublishStatus(): void {
  for (const key of Object.keys(inlineCounters) as Array<keyof typeof inlineCounters>) inlineCounters[key] = 0;
  inlineLatencies.length = 0;
}

