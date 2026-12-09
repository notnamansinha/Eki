const assert = require('node:assert/strict');
const mode = process.argv[2];
const telemetry = require('../src/instrumentation.ts');

async function main() {
  if (mode === 'disabled') {
    assert.equal(await telemetry.startTelemetry(), false);
    assert.equal(Object.keys(require.cache).some(file => /sdk-node|telemetrySdk|instrumentation-http/.test(file)), false);
    await telemetry.shutdownTelemetry();
    return;
  }
  const http = require('node:http');
  const exports = [];
  const collector = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { exports.push({ path: req.url, body: JSON.parse(body) }); res.end('{}'); });
  });
  await new Promise(resolve => collector.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${collector.address().port}`;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
  for (const signal of ['TRACES', 'METRICS', 'LOGS']) {
    process.env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`] = `${endpoint}/v1/${signal.toLowerCase()}`;
  }
  const first = telemetry.startTelemetry();
  assert.equal(first, telemetry.startTelemetry());
  assert.equal(await first, true);
  const { trace, context, TraceFlags, SpanKind } = require('@opentelemetry/api');
  // Respect sampled and unsampled parents even with a zero root ratio. Spans the
  // sampler drops are still recorded (to keep failed traces) but never SAMPLED.
  const tracer = trace.getTracer('r31-smoke');
  for (const sampled of [false, true]) {
    const parent = trace.setSpanContext(context.active(), {
      traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), isRemote: true,
      traceFlags: sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
    });
    const span = tracer.startSpan('parent-check', {}, parent);
    assert.equal(span.isRecording(), true);
    assert.equal(span.spanContext().traceFlags, sampled ? TraceFlags.SAMPLED : TraceFlags.NONE);
    span.end();
  }
  const unsampledRoot = tracer.startSpan('unsampled-root');
  assert.equal(unsampledRoot.isRecording(), true);
  assert.equal(unsampledRoot.spanContext().traceFlags, TraceFlags.NONE);
  unsampledRoot.end();

  // App modules are loaded AFTER awaited SDK start, as in bootstrap.
  const express = require('express');
  const app = express();
  app.get('/ride/:id', (_req, res) => res.json({ ok: true }));
  const received = {};
  app.get('/fail/:id', (req, res) => { received.fail = req.headers.traceparent; res.status(503).json({ ok: false }); });
  app.get('/ok', (req, res) => { received.ok = req.headers.traceparent; res.json({ ok: true }); });
  // Status boundary: a 4xx answer is not a failure; a 5xx answer and a handler that throws (Express answers 500) are.
  // Keyed by the requested status (and 'throw') in a Map, so no request value names an object property.
  const boundary = new Map();
  app.get('/status/:code', (req, res) => { boundary.set(req.params.code, req.headers.traceparent); res.status(Number(req.params.code)).json({}); });
  app.get('/throw/:id', req => { boundary.set('throw', req.headers.traceparent); throw new Error('handler failed'); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const sampledParent = '00-' + 'c'.repeat(32) + '-' + 'd'.repeat(16) + '-01';
  const sampledContext = trace.setSpanContext(context.active(), {
    traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: TraceFlags.SAMPLED, isRemote: true,
  });
  await new Promise((resolve, reject) => {
    context.with(sampledContext, () => http.get(`http://127.0.0.1:${server.address().port}/ride/PRIVATE_ID?search=SECRET_SEARCH`, {
      headers: { traceparent: sampledParent },
    }, res => { res.resume(); res.on('end', resolve); }).on('error', reject));
  });
  // Unsampled roots at ratio 0: the 503 trace is kept, the 200 trace is not.
  for (const path of ['/fail/PRIVATE_ID?search=SECRET_SEARCH', '/ok', '/status/400', '/status/404', '/status/499', '/status/500', '/status/599', '/throw/PRIVATE_ID']) {
    await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${server.address().port}${path}`, res => { res.resume(); res.on('end', resolve); }).on('error', reject);
    });
  }
  for (const header of [received.fail, received.ok]) assert.match(header, /^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/, 'unsampled traceparent flags stay 00');
  const { logs, SeverityNumber } = require('@opentelemetry/api');
  logs.getLogger('r31-smoke').emit({ body: 'r31-log', severityNumber: SeverityNumber.INFO });
  const { metrics } = require('@opentelemetry/api');
  metrics.getMeter('r31-smoke').createCounter('r31.counter').add(1);
  await telemetry.shutdownTelemetry();
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => collector.close(resolve));
  const spans = exports.filter(item => item.path === '/v1/traces')
    .flatMap(item => item.body.resourceSpans ?? [])
    .flatMap(resource => resource.scopeSpans ?? [])
    .flatMap(scope => scope.spans ?? []);
  assert.ok(spans.some(span => span.kind === SpanKind.SERVER + 1), 'HTTP server span exported');
  assert.ok(spans.some(span => span.name.includes('/ride/:id')), 'Express route instrumentation exported');
  const httpSpans = spans.filter(span => span.kind === 2 || span.kind === 3);
  assert.ok(httpSpans.length > 0);
  assert.equal(JSON.stringify(httpSpans).includes('PRIVATE_ID'), false);
  assert.equal(JSON.stringify(httpSpans).includes('SECRET_SEARCH'), false);
  assert.ok(exports.some(item => item.path === '/v1/logs' && JSON.stringify(item.body).includes('r31-log')));
  const traceIdOf = header => header.split('-')[1];
  const attribute = (span, key) => span.attributes?.find(item => item.key === key)?.value?.stringValue;
  const failSpans = spans.filter(span => span.traceId === traceIdOf(received.fail));
  const failServer = failSpans.find(span => span.kind === SpanKind.SERVER + 1);
  assert.ok(failServer, 'unsampled 503 trace exported');
  assert.equal(failServer.status?.code, 2, '503 server span has status ERROR');
  assert.equal(attribute(failServer, 'eki.trace.retained'), 'error', 'retained root carries the marker');
  assert.ok(failSpans.every(span => (span.flags & 0xff) === TraceFlags.NONE), 'retained spans keep trace flags 00');
  assert.ok(failSpans.some(span => span.name.includes('/fail/:id')), 'retained trace includes its Express spans');
  assert.equal(JSON.stringify(failSpans).includes('PRIVATE_ID'), false);
  assert.equal(JSON.stringify(failSpans).includes('SECRET_SEARCH'), false);
  assert.equal(spans.some(span => span.traceId === traceIdOf(received.ok)), false, 'unsampled 200 trace not exported');
  for (const code of ['400', '404', '499']) assert.equal(spans.some(span => span.traceId === traceIdOf(boundary.get(code))), false, `unsampled ${code} trace not exported`);
  for (const key of ['500', '599', 'throw']) {
    const root = spans.find(span => span.traceId === traceIdOf(boundary.get(key)) && span.kind === SpanKind.SERVER + 1);
    assert.ok(root, `unsampled ${key} trace exported`);
    assert.equal(root.status?.code, 2, `${key} server span has status ERROR`);
    assert.equal(attribute(root, 'eki.trace.retained'), 'error', `${key} root carries the marker`);
  }
  assert.equal(JSON.stringify(spans).includes('PRIVATE_ID'), false);
  assert.equal(spans.some(span => span.name === 'unsampled-root'), false, 'unsampled root not exported');
  const parentChecks = spans.filter(span => span.name === 'parent-check');
  assert.equal(parentChecks.length, 1, 'only the sampled-parent span is exported');
  assert.equal(parentChecks[0].flags & 0xff, TraceFlags.SAMPLED);
  assert.ok(exports.some(item => item.path === '/v1/metrics' && JSON.stringify(item.body).includes('r31.counter')));
}
main().then(() => { console.log('R31 smoke passed'); process.exit(0); })
  .catch(error => { console.error(error); process.exit(1); });
