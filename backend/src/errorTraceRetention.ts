import { diag, SpanKind, SpanStatusCode, TraceFlags, type Context } from "@opentelemetry/api";
import {
  ExportResultCode,
  getNumberFromEnv,
  getStringFromEnv,
  globalErrorHandler,
  internal,
} from "@opentelemetry/core";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  createAlwaysRecordSampler,
  type BatchSpanProcessorOptions,
  type ReadableSpan,
  type Sampler,
  type Span,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";

/** Set on the local root of a trace kept only because it failed (ratio did not sample it). */
export const RETAINED_ATTRIBUTE = "eki.trace.retained";

const DEFAULT_RATIO = 1;

function samplerRatioFromEnv(): number {
  const ratio = getNumberFromEnv("OTEL_TRACES_SAMPLER_ARG");
  if (ratio == null) {
    diag.error(`OTEL_TRACES_SAMPLER_ARG is blank, defaulting to ${DEFAULT_RATIO}.`);
    return DEFAULT_RATIO;
  }
  if (ratio < 0 || ratio > 1) {
    diag.error(`OTEL_TRACES_SAMPLER_ARG=${ratio} was given, but it is out of range ([0..1]), defaulting to ${DEFAULT_RATIO}.`);
    return DEFAULT_RATIO;
  }
  return ratio;
}

/**
 * The sampler sdk-node builds from OTEL_TRACES_SAMPLER(_ARG). sdk-node does not
 * export its builder and ignores the environment once a sampler is passed, so
 * this repeats its mapping. `undefined` means the TracerProvider default,
 * ParentBased(AlwaysOn).
 */
export function samplerFromEnv(): Sampler | undefined {
  const name = getStringFromEnv("OTEL_TRACES_SAMPLER");
  if (name === undefined) return undefined;
  switch (name) {
    case "always_on": return new AlwaysOnSampler();
    case "always_off": return new AlwaysOffSampler();
    case "parentbased_always_on": return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    case "parentbased_always_off": return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case "traceidratio": return new TraceIdRatioBasedSampler(samplerRatioFromEnv());
    case "parentbased_traceidratio":
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(samplerRatioFromEnv()) });
    default:
      diag.error(`unknown OTEL_TRACES_SAMPLER value "${name}", using default`);
      return undefined;
  }
}

/**
 * The environment's sampler, wrapped so that spans it drops are still recorded
 * (never SAMPLED, never exported by the batch path). The sampling decision and
 * the propagated trace flags do not change. Samplers that turn tracing off are
 * not wrapped.
 */
export function traceSamplerFromEnv(): Sampler {
  const name = getStringFromEnv("OTEL_TRACES_SAMPLER");
  const sampler = samplerFromEnv() ?? new ParentBasedSampler({ root: new AlwaysOnSampler() });
  if (name === "always_off" || name === "parentbased_always_off") return sampler;
  return createAlwaysRecordSampler(sampler);
}

function positiveNumberFromEnv(key: string): number | undefined {
  const value = getNumberFromEnv(key);
  if (value != null && value <= 0) {
    diag.warn(`${key} (${value}) is invalid, expected number greater than 0, using default.`);
    return undefined;
  }
  return value;
}

/** The OTEL_BSP_* settings sdk-node applies only on its own traceExporter path. */
export function batchSpanProcessorOptionsFromEnv(): Omit<BatchSpanProcessorOptions, "exporter"> {
  return {
    maxQueueSize: positiveNumberFromEnv("OTEL_BSP_MAX_QUEUE_SIZE"),
    scheduledDelayMillis: positiveNumberFromEnv("OTEL_BSP_SCHEDULE_DELAY"),
    exportTimeoutMillis: positiveNumberFromEnv("OTEL_BSP_EXPORT_TIMEOUT"),
    maxExportBatchSize: positiveNumberFromEnv("OTEL_BSP_MAX_EXPORT_BATCH_SIZE"),
  };
}

export interface ErrorTraceRetentionOptions {
  /** Receives every span; exports only SAMPLED ones (a BatchSpanProcessor). */
  sampled: SpanProcessor;
  /** Exports retained traces; shut down with this processor. */
  retainedExporter: SpanExporter;
  maxSpansPerTrace?: number;
  /**
   * Buffered unsampled child spans across all traces, retained ones waiting
   * included. A failed trace's local root is always kept, so up to
   * `maxRetainedTracesPerMinute` roots a minute can sit above this while export is pending.
   */
  maxBufferedSpans?: number;
  /** A buffered trace whose local root has not ended after this is dropped. */
  rootTtlMillis?: number;
  maxRetainedTracesPerMinute?: number;
  /** Retained traces wait this long for spans that end after their root. */
  lateSpanGraceMillis?: number;
  now?: () => number;
}

export interface ErrorTraceRetentionStats {
  retainedTraces: number;
  droppedSpans: number;
  expiredTraces: number;
  rateLimitedTraces: number;
  untrackedTraces: number;
  bufferedSpans: number;
  openTraces: number;
}

interface OpenTrace {
  startedAt: number;
  openRoots: number;
  spans: ReadableSpan[];
}

interface RetainedTrace {
  spans: ReadableSpan[];
  timer?: NodeJS.Timeout;
}

/** Spans per export call; the batch processor's default too. */
const MAX_EXPORT_BATCH = 512;

const isSampled = (span: ReadableSpan): boolean =>
  (span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0;

/** A span with no parent in this process: no parent, or a remote one. */
const isLocalRoot = (span: ReadableSpan): boolean =>
  !span.parentSpanContext || span.parentSpanContext.isRemote === true;

/** The span name recordBackgroundFailureSpan() in instrumentation.ts uses. */
const BACKGROUND_FAILURE_SPAN = "background.failure";

/**
 * Roots whose ERROR status means a failure worth keeping: an incoming request
 * (the HTTP server span is ERROR on a 5xx) or a recorded background failure.
 * Outgoing calls made outside a request are local roots too, but their
 * instrumentations mark a 4xx answer or any non-OK gRPC code (NOT_FOUND, a
 * closed Listen stream) ERROR, so they are not kept and use none of the cap.
 */
const isRetainableRoot = (span: ReadableSpan): boolean =>
  span.kind === SpanKind.SERVER || span.name === BACKGROUND_FAILURE_SPAN;

/**
 * Head sampling decides before a request's status is known. With the sampler
 * wrapped by traceSamplerFromEnv, spans it did not sample are still recorded
 * (trace flags 00). This processor passes sampled spans to the batch processor
 * unchanged, buffers unsampled ones per trace, and exports a buffered trace only
 * when its local root is a server span or a background.failure span and ends
 * with status ERROR (HTTP 5xx, background failures). Everything else is
 * dropped. Caps bound memory and export volume.
 */
export class ErrorTraceRetentionProcessor implements SpanProcessor {
  private readonly sampled: SpanProcessor;
  private readonly exporter: SpanExporter;
  private readonly maxSpansPerTrace: number;
  private readonly maxBufferedSpans: number;
  private readonly rootTtlMillis: number;
  private readonly maxRetainedPerMinute: number;
  private readonly graceMillis: number;
  private readonly now: () => number;
  private readonly open = new Map<string, OpenTrace>();
  private readonly retained = new Map<string, RetainedTrace>();
  private readonly retainedRoots = new WeakSet<ReadableSpan>();
  /** Retained spans waiting for export; still counted in `buffered`. */
  private readonly ready: ReadableSpan[] = [];
  private draining: Promise<void> | null = null;
  private buffered = 0;
  private windowStart = -Infinity;
  private retainedInWindow = 0;
  private shuttingDown: Promise<void> | null = null;
  private readonly counters = { retainedTraces: 0, droppedSpans: 0, expiredTraces: 0, rateLimitedTraces: 0, untrackedTraces: 0 };

  constructor(options: ErrorTraceRetentionOptions) {
    this.sampled = options.sampled;
    this.exporter = options.retainedExporter;
    this.maxSpansPerTrace = options.maxSpansPerTrace ?? 128;
    this.maxBufferedSpans = options.maxBufferedSpans ?? 2_048;
    this.rootTtlMillis = options.rootTtlMillis ?? 60_000;
    this.maxRetainedPerMinute = options.maxRetainedTracesPerMinute ?? 60;
    this.graceMillis = options.lateSpanGraceMillis ?? 2_000;
    this.now = options.now ?? Date.now;
  }

  stats(): ErrorTraceRetentionStats {
    return { ...this.counters, bufferedSpans: this.buffered, openTraces: this.open.size };
  }

  onStart(span: Span, parentContext: Context): void {
    this.sampled.onStart(span, parentContext);
    if (this.shuttingDown || isSampled(span) || !isLocalRoot(span)) return;
    this.expire();
    const traceId = span.spanContext().traceId;
    const existing = this.open.get(traceId);
    if (existing) { existing.openRoots += 1; return; }
    if (this.open.size >= this.maxBufferedSpans) { this.counters.untrackedTraces += 1; return; }
    this.open.set(traceId, { startedAt: this.now(), openRoots: 1, spans: [] });
  }

  onEnding(span: Span): void {
    if (this.shuttingDown || isSampled(span) || !isLocalRoot(span)) return;
    if (span.status.code !== SpanStatusCode.ERROR || !isRetainableRoot(span) || !this.allowRetention()) return;
    span.setAttribute(RETAINED_ATTRIBUTE, "error");
    this.retainedRoots.add(span);
  }

  onEnd(span: ReadableSpan): void {
    if (isSampled(span)) { this.sampled.onEnd(span); return; }
    if (this.shuttingDown) return;
    this.expire();
    const traceId = span.spanContext().traceId;
    if (isLocalRoot(span)) { this.rootEnded(traceId, span); return; }
    // A retained trace in its grace period comes first: another open root of the
    // same trace may still end without failing, which would drop this span.
    const target = this.retained.get(traceId)?.spans ?? this.open.get(traceId)?.spans;
    if (!target) return; // its root already ended and was not retained
    if (target.length >= this.maxSpansPerTrace || this.buffered >= this.maxBufferedSpans) {
      this.counters.droppedSpans += 1;
      return;
    }
    target.push(span);
    this.buffered += 1;
  }

  async forceFlush(): Promise<void> {
    for (const traceId of [...this.retained.keys()]) this.exportRetained(traceId);
    await this.drained();
    await this.sampled.forceFlush();
    await this.exporter.forceFlush?.();
  }

  shutdown(): Promise<void> {
    this.shuttingDown ??= (async () => {
      for (const traceId of [...this.retained.keys()]) this.exportRetained(traceId);
      this.open.clear();
      await this.drained();
      await this.sampled.shutdown();
      await this.exporter.shutdown();
    })();
    return this.shuttingDown;
  }

  private rootEnded(traceId: string, root: ReadableSpan): void {
    const trace = this.open.get(traceId);
    if (trace) trace.openRoots -= 1;
    if (this.retainedRoots.has(root)) {
      const children = trace?.spans ?? [];
      if (trace) trace.spans = [];
      this.counters.retainedTraces += 1;
      const pending = this.retained.get(traceId);
      if (pending) pending.spans.push(...children, root);
      else this.retained.set(traceId, { spans: [...children, root] });
      this.buffered += 1;
      if (trace?.openRoots === 0) this.open.delete(traceId);
      this.scheduleRetained(traceId);
      return;
    }
    if (trace?.openRoots === 0) {
      this.buffered -= trace.spans.length;
      this.open.delete(traceId);
    }
  }

  private scheduleRetained(traceId: string): void {
    const pending = this.retained.get(traceId);
    if (!pending || pending.timer) return;
    if (this.graceMillis <= 0) { this.exportRetained(traceId); return; }
    pending.timer = setTimeout(() => this.exportRetained(traceId), this.graceMillis);
    pending.timer.unref?.();
  }

  private exportRetained(traceId: string): void {
    const pending = this.retained.get(traceId);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.retained.delete(traceId);
    this.ready.push(...pending.spans);
    this.drain();
  }

  /**
   * Sends ready spans with one export in flight at a time. The OTLP exporter
   * refuses a send once 30 are in flight, so one export per trace would lose
   * traces in a burst (an outage, or shutdown with traces in their grace period).
   */
  private drain(): Promise<void> {
    if (!this.draining) {
      this.draining = (async () => {
        while (this.ready.length > 0) {
          const batch = this.ready.splice(0, MAX_EXPORT_BATCH);
          try {
            await this.exportBatch(batch);
          } catch (error) {
            globalErrorHandler(error instanceof Error ? error : String(error));
          } finally {
            this.buffered -= batch.length;
          }
        }
      })();
      void this.draining.then(() => {
        this.draining = null;
        if (this.ready.length > 0) void this.drain();
      });
    }
    return this.draining;
  }

  private async drained(): Promise<void> {
    while (this.draining || this.ready.length > 0) await this.drain();
  }

  private async exportBatch(spans: ReadableSpan[]): Promise<void> {
    await Promise.all(spans.map(span =>
      span.resource.asyncAttributesPending ? span.resource.waitForAsyncAttributes?.() : undefined));
    const result = await internal._export(this.exporter, spans);
    if (result.code !== ExportResultCode.SUCCESS) {
      throw result.error ?? new Error(`retained trace export failed (status ${result.code})`);
    }
  }

  /** Per-instance fixed one-minute window, so an outage cannot multiply export volume. */
  private allowRetention(): boolean {
    const now = this.now();
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.retainedInWindow = 0;
    }
    if (this.retainedInWindow >= this.maxRetainedPerMinute) {
      this.counters.rateLimitedTraces += 1;
      return false;
    }
    this.retainedInWindow += 1;
    return true;
  }

  /** Open traces are in start order, so expired ones are at the front. */
  private expire(): void {
    const cutoff = this.now() - this.rootTtlMillis;
    for (const [traceId, trace] of this.open) {
      if (trace.startedAt > cutoff) break;
      this.buffered -= trace.spans.length;
      this.counters.droppedSpans += trace.spans.length;
      this.counters.expiredTraces += 1;
      this.open.delete(traceId);
    }
  }
}
