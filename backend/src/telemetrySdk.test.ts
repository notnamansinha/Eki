import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ sdk: vi.fn(), start: vi.fn(), logs: vi.fn(), metrics: vi.fn(), http: vi.fn(), spans: vi.fn() }));
vi.mock("@opentelemetry/sdk-trace", async importOriginal => ({
  ...await importOriginal<typeof import("@opentelemetry/sdk-trace")>(),
  BatchSpanProcessor: class {
    constructor(options: unknown) { fixture.spans(options); }
  },
}));
vi.mock("@opentelemetry/sdk-node", () => ({ NodeSDK: class {
  constructor(options: unknown) { fixture.sdk(options); }
  start() { fixture.start(); }
} }));
vi.mock("@opentelemetry/sdk-logs", () => ({ BatchLogRecordProcessor: class {
  constructor(options: unknown) { fixture.logs(options); }
} }));
vi.mock("@opentelemetry/sdk-metrics", () => ({ PeriodicExportingMetricReader: class {
  constructor(options: unknown) { fixture.metrics(options); }
} }));
vi.mock("@opentelemetry/instrumentation-http", () => ({ HttpInstrumentation: class {
  constructor(options: unknown) { fixture.http(options); }
} }));
import { ErrorTraceRetentionProcessor } from "./errorTraceRetention";
import { createTelemetrySdk } from "./telemetrySdk";
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("telemetry SDK export policy", () => {
  it("bounds log and metric exports and redacts private HTTP URLs", () => {
    vi.stubEnv("OTEL_SERVICE_NAME", " test-service ");
    createTelemetrySdk();
    expect(fixture.start).toHaveBeenCalledOnce();
    expect(fixture.sdk.mock.calls[0][0].serviceName).toBe("test-service");
    expect(fixture.logs.mock.calls[0][0]).toMatchObject({
      scheduledDelayMillis: 2_000, exportTimeoutMillis: 10_000, maxQueueSize: 2_048, maxExportBatchSize: 512,
    });
    expect(fixture.metrics.mock.calls[0][0]).toMatchObject({ exportIntervalMillis: 30_000, exportTimeoutMillis: 10_000 });
    const http = fixture.http.mock.calls[0][0];
    expect(http.ignoreIncomingRequestHook({ url: "/health?token=private" })).toBe(true);
    expect(http.ignoreIncomingRequestHook({ url: "/live" })).toBe(true);
    expect(http.ignoreIncomingRequestHook({ url: "/api/sessions" })).toBe(false);
    const attributes: Record<string, string> = { "http.url": "https://example.invalid/?token=private" };
    http.requestHook({ setAttribute: (key: string, value: string) => { attributes[key] = value; } });
    expect(attributes).toEqual({ "http.target": "/[redacted]", "http.url": "[redacted]", "url.full": "[redacted]", "url.path": "/[redacted]", "url.query": "" });
  });

  it("keeps the head-sampling ratio, records unsampled spans for error retention and applies OTEL_BSP settings", () => {
    vi.stubEnv("OTEL_TRACES_SAMPLER", "parentbased_traceidratio");
    vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", "0.1");
    vi.stubEnv("OTEL_BSP_SCHEDULE_DELAY", "500");
    vi.stubEnv("OTEL_BSP_MAX_QUEUE_SIZE", "0");
    vi.stubEnv("OTEL_BSP_EXPORT_TIMEOUT", "");
    vi.stubEnv("OTEL_BSP_MAX_EXPORT_BATCH_SIZE", "256");
    createTelemetrySdk();
    const options = fixture.sdk.mock.calls[0][0];
    expect(options.traceExporter).toBeUndefined();
    expect(options.sampler.toString()).toMatch(/^AlwaysRecordSampler\{ParentBased\{root=TraceIdRatioBased\{0\.1\}/);
    expect(options.spanProcessors).toHaveLength(1);
    expect(options.spanProcessors[0]).toBeInstanceOf(ErrorTraceRetentionProcessor);
    expect(fixture.spans).toHaveBeenCalledOnce();
    expect(fixture.spans.mock.calls[0][0]).toEqual({
      exporter: expect.anything(),
      scheduledDelayMillis: 500, maxQueueSize: undefined, exportTimeoutMillis: undefined, maxExportBatchSize: 256,
    });
  });
});
