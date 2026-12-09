import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  context,
  defaultTextMapSetter,
  propagation,
  trace,
  type Context,
  type ContextManager,
} from "@opentelemetry/api";
import { ExportResultCode, W3CTraceContextPropagator, type ExportResult } from "@opentelemetry/core";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  AlwaysOnSampler,
  InMemorySpanExporter,
  ParentBasedSampler,
  SamplingDecision,
  TraceIdRatioBasedSampler,
  TracerProvider,
  createAlwaysRecordSampler,
  type ReadableSpan,
  type Sampler,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ErrorTraceRetentionProcessor,
  RETAINED_ATTRIBUTE,
  samplerFromEnv,
  traceSamplerFromEnv,
  type ErrorTraceRetentionOptions,
} from "./errorTraceRetention";
import { recordBackgroundFailureSpan } from "./instrumentation";

/** Carries the active context across awaits, as the SDK's AsyncLocalStorage manager does. */
class AsyncLocalContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();
  active(): Context { return this.storage.getStore() ?? ROOT_CONTEXT; }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    activeContext: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> {
    return this.storage.run(activeContext, () => fn.call(thisArg, ...args));
  }
  bind<T>(_context: Context, target: T): T { return target; }
  enable(): this { return this; }
  disable(): this { this.storage.disable(); return this; }
}

/** Collects exports; InMemorySpanExporter clears its spans on forceFlush. */
function collectingExporter() {
  const spans: ReadableSpan[] = [];
  const exporter = {
    spans,
    export: vi.fn((batch: ReadableSpan[], done: (result: ExportResult) => void) => {
      spans.push(...batch);
      done({ code: ExportResultCode.SUCCESS });
    }),
    forceFlush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  } satisfies SpanExporter & { spans: ReadableSpan[] };
  return exporter;
}

function batchSpy() {
  const ended: ReadableSpan[] = [];
  const processor = {
    ended,
    onStart: vi.fn(),
    onEnd: vi.fn((span: ReadableSpan) => { ended.push(span); }),
    forceFlush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  } satisfies SpanProcessor & { ended: ReadableSpan[] };
  return processor;
}

const ratioZero = () => createAlwaysRecordSampler(new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0) }));

function setup(options: Partial<ErrorTraceRetentionOptions> = {}, sampler: Sampler = ratioZero()) {
  let clock = 0;
  const sampled = batchSpy();
  const exporter = collectingExporter();
  const processor = new ErrorTraceRetentionProcessor({
    sampled, retainedExporter: exporter, lateSpanGraceMillis: 0, now: () => clock, ...options,
  });
  const provider = new TracerProvider({ sampler, spanProcessors: [processor] });
  const tracer = provider.getTracer("retention-test");
  const child = (parent: ReturnType<typeof tracer.startSpan>, name = "child") =>
    tracer.startSpan(name, {}, trace.setSpan(ROOT_CONTEXT, parent));
  /** An incoming-request root, the kind a 5xx makes ERROR. */
  const server = (name: string) => tracer.startSpan(name, { kind: SpanKind.SERVER });
  return { tracer, child, server, processor, sampled, exporter, provider, tick: (ms: number) => { clock += ms; } };
}

afterEach(() => {
  vi.unstubAllEnvs();
  trace.disable();
  context.disable();
  propagation.disable();
});

describe("error trace retention", () => {
  it("exports an unsampled ERROR root trace whole, once, with the marker and trace flags 00", async () => {
    const { tracer, child, processor, exporter, sampled } = setup();
    const root = tracer.startSpan("GET /fail", { kind: SpanKind.SERVER });
    expect(root.isRecording()).toBe(true);
    expect(root.spanContext().traceFlags).toBe(TraceFlags.NONE);
    child(root, "middleware").end();
    child(root, "request handler").end();
    root.setStatus({ code: SpanStatusCode.ERROR });
    root.end();
    await processor.forceFlush();
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["middleware", "request handler", "GET /fail"]);
    expect(exporter.export).toHaveBeenCalledOnce();
    expect(exporter.spans.at(-1)?.attributes[RETAINED_ATTRIBUTE]).toBe("error");
    expect(exporter.spans.every(span => span.spanContext().traceFlags === TraceFlags.NONE)).toBe(true);
    expect(sampled.ended).toEqual([]);
    expect(processor.stats()).toMatchObject({ retainedTraces: 1, bufferedSpans: 0, openTraces: 0 });
  });

  it("drops OK and UNSET unsampled root traces and frees their buffers", async () => {
    const { tracer, child, processor, exporter } = setup();
    for (const code of [SpanStatusCode.OK, SpanStatusCode.UNSET]) {
      const root = tracer.startSpan("GET /ok", { kind: SpanKind.SERVER });
      child(root).end();
      root.setStatus({ code });
      root.end();
    }
    await processor.forceFlush();
    expect(exporter.spans).toEqual([]);
    expect(processor.stats()).toMatchObject({ retainedTraces: 0, bufferedSpans: 0, openTraces: 0 });
  });

  it("treats a span under a remote unsampled parent as the local root", async () => {
    const { tracer, child, processor, exporter } = setup();
    const remote = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: TraceFlags.NONE, isRemote: true,
    });
    const server = tracer.startSpan("GET /fail", { kind: SpanKind.SERVER }, remote);
    child(server).end();
    server.setStatus({ code: SpanStatusCode.ERROR });
    server.end();
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.spanContext().traceId)).toEqual(["1".repeat(32), "1".repeat(32)]);
    expect(exporter.spans[1].parentSpanContext?.spanId).toBe("2".repeat(16));
    expect(exporter.spans[1].attributes[RETAINED_ATTRIBUTE]).toBe("error");
  });

  it("keeps a background.failure span recorded by recordBackgroundFailureSpan", async () => {
    const { processor, exporter, provider } = setup();
    trace.setGlobalTracerProvider(provider);
    recordBackgroundFailureSpan("worker", "tick", new Error("boom"));
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["background.failure"]);
    expect(exporter.spans[0].attributes).toMatchObject({ [RETAINED_ATTRIBUTE]: "error", "eki.failure.source": "worker" });
  });

  it("keeps a background.failure recorded under an unsampled request that already answered, as its own trace linked to it", async () => {
    const { server, processor, exporter, provider } = setup();
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalContextManager());
    // Fire-and-forget work keeps the request's context, as scheduleDurableRideRestore does after a 202.
    const request = server("POST /api/devices/telemetry");
    let background: Promise<void> = Promise.resolve();
    context.with(trace.setSpan(context.active(), request), () => {
      background = Promise.reject(new Error("restore failed"))
        .catch(error => recordBackgroundFailureSpan("devices.durableRideRestore", "Durable ride recovery", error));
    });
    request.end();
    await background;
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["background.failure"]);
    const [failure] = exporter.spans;
    expect(failure.attributes[RETAINED_ATTRIBUTE]).toBe("error");
    expect(failure.parentSpanContext).toBeUndefined();
    expect(failure.spanContext().traceId).not.toBe(request.spanContext().traceId);
    expect(failure.links.map(link => link.context.spanId)).toEqual([request.spanContext().spanId]);
    expect(processor.stats()).toMatchObject({ retainedTraces: 1, droppedSpans: 0, bufferedSpans: 0, openTraces: 0 });
  });

  it("records a background.failure under a sampled request as a child in that request's trace", async () => {
    const sampledParent = createAlwaysRecordSampler(new ParentBasedSampler({ root: new AlwaysOnSampler() }));
    const { server, processor, exporter, provider, sampled } = setup({}, sampledParent);
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalContextManager());
    const request = server("POST /api/devices/telemetry");
    context.with(trace.setSpan(context.active(), request), () => {
      recordBackgroundFailureSpan("devices.durableRideRestore", "Durable ride recovery", new Error("restore failed"));
    });
    request.end();
    await processor.forceFlush();
    expect(exporter.spans).toEqual([]);
    const [failure] = sampled.ended;
    expect(failure.name).toBe("background.failure");
    expect(failure.spanContext().traceId).toBe(request.spanContext().traceId);
    expect(failure.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    expect(failure.links).toEqual([]);
  });

  it("does not keep outgoing-call or internal roots that end ERROR, and they use none of the per-minute cap", async () => {
    const { tracer, server, child, processor, exporter } = setup({ maxRetainedTracesPerMinute: 1 });
    const ended: ReadableSpan[] = [];
    const recorder = { onStart: () => {}, onEnd: (span: ReadableSpan) => { ended.push(span); },
      forceFlush: async () => {}, shutdown: async () => {} } satisfies SpanProcessor;
    // Real undici instrumentation: global fetch outside any request makes a CLIENT local root, ERROR on a 404.
    const notFound = createServer((_request, response) => { response.statusCode = 404; response.end(); });
    await new Promise<void>(resolve => notFound.listen(0, "127.0.0.1", resolve));
    const undici = new UndiciInstrumentation();
    undici.setTracerProvider(new TracerProvider({ sampler: ratioZero(), spanProcessors: [processor, recorder] }));
    undici.enable();
    try {
      const { port } = notFound.address() as AddressInfo;
      expect((await fetch(`http://127.0.0.1:${port}/missing`)).status).toBe(404);
    } finally {
      undici.disable();
      await new Promise(resolve => notFound.close(resolve));
    }
    expect(ended.map(span => [span.kind, span.status.code, span.parentSpanContext])).toEqual([[SpanKind.CLIENT, SpanStatusCode.ERROR, undefined]]);
    // A gRPC client root (any non-OK code is ERROR, e.g. NOT_FOUND or a closed Listen stream) and an INTERNAL root.
    for (const [name, kind] of [["google.firestore.v1.Firestore/Listen", SpanKind.CLIENT], ["worker.tick", SpanKind.INTERNAL]] as const) {
      const root = tracer.startSpan(name, { kind, attributes: kind === SpanKind.CLIENT ? { "rpc.grpc.status_code": 1 } : {} });
      child(root).end();
      root.setStatus({ code: SpanStatusCode.ERROR });
      root.end();
    }
    const failed = server("GET /fail");
    failed.setStatus({ code: SpanStatusCode.ERROR });
    failed.end();
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["GET /fail"]);
    expect(processor.stats()).toMatchObject({ retainedTraces: 1, rateLimitedTraces: 0, bufferedSpans: 0, openTraces: 0 });
  });

  it("passes sampled spans to the batch processor unchanged without buffering them", async () => {
    const { tracer, child, processor, exporter, sampled } = setup({}, createAlwaysRecordSampler(new AlwaysOnSampler()));
    const root = tracer.startSpan("GET /fail", { kind: SpanKind.SERVER });
    child(root).end();
    root.setStatus({ code: SpanStatusCode.ERROR });
    root.end();
    await processor.forceFlush();
    expect(sampled.ended.map(span => span.name)).toEqual(["child", "GET /fail"]);
    expect(sampled.ended[1].attributes[RETAINED_ATTRIBUTE]).toBeUndefined();
    expect(sampled.onStart).toHaveBeenCalledTimes(2);
    expect(exporter.spans).toEqual([]);
    expect(processor.stats()).toMatchObject({ bufferedSpans: 0, openTraces: 0 });
  });

  it("caps the spans buffered per trace", async () => {
    const { server, child, processor, exporter } = setup({ maxSpansPerTrace: 3 });
    const root = server("GET /fail");
    for (let index = 0; index < 5; index += 1) child(root, `child-${index}`).end();
    root.setStatus({ code: SpanStatusCode.ERROR });
    root.end();
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["child-0", "child-1", "child-2", "GET /fail"]);
    expect(processor.stats().droppedSpans).toBe(2);
  });

  it("caps the total buffer across traces", async () => {
    const { server, child, processor, exporter } = setup({ maxBufferedSpans: 4 });
    const first = server("first");
    const second = server("second");
    for (let index = 0; index < 3; index += 1) child(first, `first-${index}`).end();
    for (let index = 0; index < 3; index += 1) child(second, `second-${index}`).end();
    expect(processor.stats()).toMatchObject({ bufferedSpans: 4, droppedSpans: 2 });
    for (const root of [first, second]) { root.setStatus({ code: SpanStatusCode.ERROR }); root.end(); }
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["first-0", "first-1", "first-2", "first", "second-0", "second"]);
    expect(processor.stats().bufferedSpans).toBe(0);
  });

  it("evicts a trace whose root has not ended after the TTL", async () => {
    const { tracer, server, child, processor, exporter, tick } = setup({ rootTtlMillis: 1_000 });
    const root = server("slow");
    child(root).end();
    expect(processor.stats()).toMatchObject({ bufferedSpans: 1, openTraces: 1 });
    tick(1_001);
    tracer.startSpan("other").end();
    expect(processor.stats()).toMatchObject({ bufferedSpans: 0, openTraces: 0, expiredTraces: 1, droppedSpans: 1 });
    root.setStatus({ code: SpanStatusCode.ERROR });
    root.end();
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["slow"]);
  });

  it("caps retained traces per minute", async () => {
    const { server, processor, exporter, tick } = setup({ maxRetainedTracesPerMinute: 2 });
    const fail = (name: string) => { const span = server(name); span.setStatus({ code: SpanStatusCode.ERROR }); span.end(); };
    fail("one"); fail("two"); fail("three");
    tick(60_000);
    fail("four");
    await processor.forceFlush();
    expect(exporter.spans.map(span => span.name)).toEqual(["one", "two", "four"]);
    expect(exporter.spans.every(span => span.attributes[RETAINED_ATTRIBUTE] === "error")).toBe(true);
    expect(processor.stats().rateLimitedTraces).toBe(1);
  });

  it("adds spans that end shortly after a retained root and drops late spans of other traces", async () => {
    const { tracer, server, child, processor, exporter } = setup({ lateSpanGraceMillis: 20 });
    const failed = server("GET /fail");
    const failedHandler = child(failed, "request handler");
    const passed = tracer.startSpan("GET /ok");
    const passedHandler = child(passed, "request handler");
    failed.setStatus({ code: SpanStatusCode.ERROR });
    failed.end();
    passed.end();
    failedHandler.end();
    passedHandler.end();
    expect(exporter.spans).toEqual([]);
    expect(processor.stats().bufferedSpans).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(exporter.spans.map(span => span.name)).toEqual(["GET /fail", "request handler"]);
    expect(processor.stats()).toMatchObject({ bufferedSpans: 0, openTraces: 0 });
  });

  it("adds a late child of a retained root to its trace while another root of the same remote trace is still open", async () => {
    const { tracer, child, processor, exporter } = setup({ lateSpanGraceMillis: 20 });
    // Two requests that carry the same unsampled traceparent are two local roots of one trace.
    const remote = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: "5".repeat(32), spanId: "6".repeat(16), traceFlags: TraceFlags.NONE, isRemote: true,
    });
    const failed = tracer.startSpan("GET /fail", { kind: SpanKind.SERVER }, remote);
    const passed = tracer.startSpan("GET /ok", { kind: SpanKind.SERVER }, remote);
    const failedHandler = child(failed, "request handler");
    failed.setStatus({ code: SpanStatusCode.ERROR });
    failed.end();
    failedHandler.end(); // inside the grace period, as Express 5 handler spans do
    passed.end(); // the other root ends without failing
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(exporter.spans.map(span => span.name)).toEqual(["GET /fail", "request handler"]);
    expect(processor.stats()).toMatchObject({ bufferedSpans: 0, openTraces: 0 });
  });

  it("exports pending retained traces on forceFlush and shutdown", async () => {
    for (const drain of ["forceFlush", "shutdown"] as const) {
      const { server, processor, exporter, sampled } = setup({ lateSpanGraceMillis: 60_000 });
      const root = server(`GET /fail (${drain})`);
      root.setStatus({ code: SpanStatusCode.ERROR });
      root.end();
      expect(exporter.spans).toEqual([]);
      await processor[drain]();
      expect(exporter.spans.map(span => span.name)).toEqual([`GET /fail (${drain})`]);
      expect(drain === "shutdown" ? exporter.shutdown : exporter.forceFlush).toHaveBeenCalledOnce();
      expect(drain === "shutdown" ? sampled.shutdown : sampled.forceFlush).toHaveBeenCalledOnce();
    }
  });

  it("exports a burst of retained traces one call at a time so the exporter's concurrency limit refuses none", async () => {
    for (const [drain, grace] of [["timers", 0], ["shutdown", 60_000]] as const) {
      // Like OTLPExporterBase: answers asynchronously and refuses a send while too many are in flight (30 there, 1 here).
      const delivered: ReadableSpan[] = [];
      let inFlight = 0, refused = 0, calls = 0;
      const exporter = {
        export: vi.fn((batch: ReadableSpan[], done: (result: ExportResult) => void) => {
          calls += 1;
          if (inFlight >= 1) { refused += 1; done({ code: ExportResultCode.FAILED, error: new Error("Concurrent export limit reached") }); return; }
          inFlight += 1;
          setTimeout(() => { inFlight -= 1; delivered.push(...batch); done({ code: ExportResultCode.SUCCESS }); }, 5);
        }),
        forceFlush: vi.fn(async () => {}),
        shutdown: vi.fn(async () => {}),
      } satisfies SpanExporter;
      const { server, child, processor } = setup({ retainedExporter: exporter, lateSpanGraceMillis: grace });
      for (let index = 0; index < 40; index += 1) {
        const root = server(`GET /fail ${index}`);
        child(root).end();
        root.setStatus({ code: SpanStatusCode.ERROR });
        root.end();
      }
      if (drain === "timers") await processor.forceFlush(); else await processor.shutdown();
      expect(refused, drain).toBe(0);
      expect(delivered.filter(span => span.attributes[RETAINED_ATTRIBUTE] === "error"), drain).toHaveLength(40);
      expect(delivered, drain).toHaveLength(80);
      expect(calls, drain).toBeLessThanOrEqual(2);
      expect(processor.stats(), drain).toMatchObject({ retainedTraces: 40, bufferedSpans: 0 });
    }
  });

  it("keeps the outgoing traceparent flags 00 for an unsampled request", () => {
    const { tracer } = setup();
    const span = tracer.startSpan("GET /fail", { kind: SpanKind.SERVER });
    const carrier: Record<string, string> = {};
    new W3CTraceContextPropagator().inject(trace.setSpan(ROOT_CONTEXT, span), carrier, defaultTextMapSetter);
    expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    span.end();
  });
});

describe("trace sampler from the environment", () => {
  it("does not wrap always_off or parentbased_always_off", () => {
    vi.stubEnv("OTEL_TRACES_SAMPLER", "always_off");
    expect(traceSamplerFromEnv().toString()).toBe("AlwaysOffSampler");
    vi.stubEnv("OTEL_TRACES_SAMPLER", "parentbased_always_off");
    expect(traceSamplerFromEnv().toString()).toMatch(/^ParentBased\{root=AlwaysOffSampler,/);
    vi.stubEnv("OTEL_TRACES_SAMPLER", "parentbased_traceidratio");
    vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", "0.1");
    expect(traceSamplerFromEnv().toString()).toMatch(/^AlwaysRecordSampler\{ParentBased\{root=TraceIdRatioBased\{0\.1\}/);
  });

  it("makes the same decision as the sdk-node sampler for every OTEL_TRACES_SAMPLER value", async () => {
    const cases: Array<[string | undefined, string | undefined]> = [
      [undefined, undefined], ["always_on", undefined], ["always_off", undefined],
      ["parentbased_always_on", undefined], ["parentbased_always_off", undefined],
      ["traceidratio", "0.5"], ["parentbased_traceidratio", "0.5"], ["parentbased_traceidratio", "0.1"],
      ["parentbased_traceidratio", ""], ["parentbased_traceidratio", "2"], ["traceidratio", "-1"],
      ["traceidratio", "not-a-number"], ["bogus", "0.5"],
    ];
    const parents: Array<[string, Context]> = [
      ["root", ROOT_CONTEXT],
      ["remote sampled", trace.setSpanContext(ROOT_CONTEXT, { traceId: "3".repeat(32), spanId: "4".repeat(16), traceFlags: TraceFlags.SAMPLED, isRemote: true })],
      ["remote unsampled", trace.setSpanContext(ROOT_CONTEXT, { traceId: "5".repeat(32), spanId: "6".repeat(16), traceFlags: TraceFlags.NONE, isRemote: true })],
    ];
    vi.stubEnv("OTEL_METRICS_EXPORTER", "none");
    vi.stubEnv("OTEL_LOGS_EXPORTER", "none");
    vi.stubEnv("OTEL_NODE_RESOURCE_DETECTORS", "none");
    vi.stubEnv("OTEL_SDK_DISABLED", "false");
    let compared = 0;
    for (const [name, ratio] of cases) {
      vi.stubEnv("OTEL_TRACES_SAMPLER", name);
      vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", ratio);
      const sdk = new NodeSDK({ traceExporter: new InMemorySpanExporter(), instrumentations: [] });
      sdk.start();
      const ours = samplerFromEnv() ?? new ParentBasedSampler({ root: new AlwaysOnSampler() });
      const wrapped = traceSamplerFromEnv();
      const tracer = trace.getTracer("parity");
      for (const [parentName, parent] of parents) {
        for (let index = 0; index < 40; index += 1) {
          const span = tracer.startSpan("parity", { kind: SpanKind.SERVER }, parent);
          const { traceId, traceFlags } = span.spanContext();
          const sdkDecision = !span.isRecording() ? SamplingDecision.NOT_RECORD
            : traceFlags & TraceFlags.SAMPLED ? SamplingDecision.RECORD_AND_SAMPLED : SamplingDecision.RECORD;
          span.end();
          const label = `${name}/${ratio}/${parentName}`;
          expect(ours.shouldSample(parent, traceId, "parity", SpanKind.SERVER, {}, []).decision, label).toBe(sdkDecision);
          const expectedWrapped = sdkDecision === SamplingDecision.NOT_RECORD
            && name !== "always_off" && name !== "parentbased_always_off" ? SamplingDecision.RECORD : sdkDecision;
          expect(wrapped.shouldSample(parent, traceId, "parity", SpanKind.SERVER, {}, []).decision, label).toBe(expectedWrapped);
          compared += 1;
        }
      }
      await sdk.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    }
    expect(compared).toBe(cases.length * parents.length * 40);
  });
});
