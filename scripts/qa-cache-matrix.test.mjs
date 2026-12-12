import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import {
  HOSTING_DEFAULT_CACHE_CONTROL, LIVE_BOUNDS, LIVE_ORIGINS, NOT_FOUND_PATH,
  assertCleanLiveCheckout, buildPlan, compareSnapshots, comparisonProblems, createLimiter, discoverAssets, evaluateMatrix, expectedHeaders,
  exportCoverage, extractBuildId, hostingConfig, matrixVerdict, observe, parseCacheMatrixArgs, policyProblems, requestHeaders, routeRequest,
  routesFromPageFiles,
} from './qa/cache-matrix.mjs';
import { GENERATED_CSP_HASHES } from './qa/working-tree.mjs';

const repository = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf8'));
const realHosting = hostingConfig(repository);
const appRoutes = routesFromPageFiles(readdirSync(new URL('../frontend/src/app', import.meta.url), { recursive: true })
  .map(String).filter(file => /^page\.(tsx|ts|jsx|js|mdx)$/.test(basename(file))));

const STATIC = 'public, max-age=31536000, immutable';
const NO_STORE = 'no-cache, no-store, must-revalidate';
const NO_CACHE = 'no-cache';
const IMAGE = 'public, max-age=2592000, stale-while-revalidate=86400';
const fixtureHosting = hostingConfig({ hosting: {
  public: 'out', cleanUrls: true, trailingSlash: false,
  headers: [
    { source: '**', headers: [{ key: 'X-Frame-Options', value: 'DENY' }, { key: 'Strict-Transport-Security', value: 'max-age=31536000' }] },
    { source: '/{,admin}', headers: [{ key: 'Cache-Control', value: NO_CACHE }] },
    { source: '/404.html', headers: [{ key: 'Cache-Control', value: NO_STORE }] },
    { source: '/sw.js', headers: [{ key: 'Cache-Control', value: NO_CACHE }, { key: 'Service-Worker-Allowed', value: '/' }] },
    { source: '/_next/static/**', headers: [{ key: 'Cache-Control', value: STATIC }] },
    { source: '**/*.@(png|svg)', headers: [{ key: 'Cache-Control', value: IMAGE }] },
    { regex: '^/legacy/.*\\.json$', headers: [{ key: 'Cache-Control', value: 'max-age=60' }] },
  ],
  redirects: [{ source: '/old-install', destination: '/admin', type: 301 }],
  rewrites: [{ source: '/app/**', destination: '/index.html' }, { source: '/api/**', run: { serviceId: 'backend' } }],
} });
const fixtureFiles = new Set(['/index.html', '/admin.html', '/404.html', '/_not-found.html', '/sw.js', '/robots.txt', '/sitemap.xml', '/manifest.webmanifest',
  '/_next/static/chunks/main.js', '/_next/static/chunks/app.css', '/_next/static/media/font.woff2', '/_next/static/media/icon.png',
  '/logo.png', '/index.txt']);
const BUILD = 'a'.repeat(32), NEXT_BUILD = 'b'.repeat(32);
const html = (build = BUILD) => `<!DOCTYPE html><html><head><link rel="manifest" href="/manifest.webmanifest"/>
<link rel="icon" href="/logo.png?logo.123.png"/><link rel="stylesheet" href="/_next/static/chunks/app.css"/>
<link rel="preload" href="/_next/static/media/font.woff2"/><img src="https://elsewhere.example/a.png"/>
<script src="/_next/static/chunks/main.js"></script></head><body><script>self.__next_f.push([1,"0:{\\"P\\":null,\\"b\\":\\"${build}\\"}\\n"])</script></body></html>`;

// ------------------------------------------------------------ derivation

test('the real firebase.json gives every class the policy it needs', () => {
  assert.ok(appRoutes.includes('/') && appRoutes.length >= 5, appRoutes.join(', '));
  // A page added without a no-cache rule falls back to Hosting's one-hour default and fails here.
  for (const route of appRoutes) assert.deepEqual(policyProblems('document', expectedHeaders(realHosting, route).cacheControl), [], route);
  const sw = expectedHeaders(realHosting, '/sw.js');
  assert.deepEqual(policyProblems('service-worker', sw.cacheControl, Object.fromEntries(sw.headers)), []);
  assert.deepEqual(policyProblems('next-static', expectedHeaders(realHosting, '/_next/static/chunks/x.js').cacheControl), []);
  for (const image of ['/icon-192.png', '/images/hero-background.webp', '/uni-logo.webp', '/google-g.svg']) {
    assert.deepEqual(policyProblems('image', expectedHeaders(realHosting, image).cacheControl), [], image);
  }
  const notFound = expectedHeaders(realHosting, NOT_FOUND_PATH, { notFound: true });
  assert.deepEqual(policyProblems('not-found', notFound.cacheControl), []);
  assert.ok(notFound.sources.includes('/404.html'));
  for (const path of ['/manifest.webmanifest', '/robots.txt', '/sitemap.xml']) {
    assert.deepEqual([expectedHeaders(realHosting, path).cacheControl, expectedHeaders(realHosting, path).cacheControlFrom],
      [HOSTING_DEFAULT_CACHE_CONTROL, 'hosting-default'], path);
  }
});

test('header rules apply in file order, and the 404 page merges 404.html with the requested path', () => {
  assert.equal(expectedHeaders(fixtureHosting, '/').cacheControl, NO_CACHE);
  assert.equal(expectedHeaders(fixtureHosting, '/admin/x').cacheControl, HOSTING_DEFAULT_CACHE_CONTROL);
  // Both /_next/static/** and the image rule match; the later image rule wins.
  assert.equal(expectedHeaders(fixtureHosting, '/_next/static/media/icon.png').cacheControl, IMAGE);
  assert.equal(expectedHeaders(fixtureHosting, '/_next/static/media/font.woff2').cacheControl, STATIC);
  assert.equal(expectedHeaders(fixtureHosting, '/legacy/a.json').cacheControl, 'max-age=60');
  assert.equal(expectedHeaders(fixtureHosting, '/legacy/a.json.bak').cacheControl, HOSTING_DEFAULT_CACHE_CONTROL);
  const missing = expectedHeaders(fixtureHosting, '/nothing.png', { notFound: true });
  assert.equal(missing.cacheControl, IMAGE, 'the requested path is matched after 404.html');
  assert.deepEqual(missing.sources, ['**', '/404.html', '**/*.@(png|svg)']);
  const bare = hostingConfig({ hosting: { headers: [] } });
  assert.deepEqual([expectedHeaders(bare, '/x', { notFound: true }).cacheControl, expectedHeaders(bare, '/x', { notFound: true }).cacheControlFrom],
    [null, 'unmodelled']);
  assert.throws(() => hostingConfig({ hosting: [{}, {}] }), /exactly one hosting site/);
});

test('routing follows the Hosting priority order, cleanUrls and trailingSlash', () => {
  const has = path => fixtureFiles.has(path);
  assert.deepEqual(routeRequest(fixtureHosting, '/__/auth/handler', has), { kind: 'reserved' });
  assert.deepEqual(routeRequest(fixtureHosting, '/old-install', has), { kind: 'redirect', status: 301, location: '/admin' });
  assert.deepEqual(routeRequest(fixtureHosting, '/admin.html', has), { kind: 'redirect', status: 301, location: '/admin' });
  assert.deepEqual(routeRequest(fixtureHosting, '/index.html', has), { kind: 'redirect', status: 301, location: '/' });
  assert.deepEqual(routeRequest(fixtureHosting, '/admin/', has), { kind: 'redirect', status: 301, location: '/admin' });
  assert.equal(routeRequest(fixtureHosting, '//evil.example/', has).location, '/evil.example', 'never a protocol-relative Location');
  assert.deepEqual(routeRequest(fixtureHosting, '/admin', has), { kind: 'file', status: 200, file: '/admin.html' });
  assert.deepEqual(routeRequest(fixtureHosting, '/', has), { kind: 'file', status: 200, file: '/index.html' });
  assert.equal(routeRequest(fixtureHosting, '/app/deep/link', has).file, '/index.html');
  assert.deepEqual(routeRequest(fixtureHosting, '/api/buses', has), { kind: 'backend', rewrite: '/api/**' });
  assert.deepEqual(routeRequest(fixtureHosting, '/missing', has), { kind: 'not-found', status: 404, file: '/404.html' });
});

test('page files map to the routes the export serves', () => {
  assert.deepEqual(routesFromPageFiles(['page.tsx', 'admin/page.tsx', '(marketing)/install/page.tsx', 'trip/[id]/page.tsx',
    '_private/page.tsx', '@modal/page.tsx', 'a\\b\\page.tsx']), ['/', '/a/b', '/admin', '/install']);
});

test('the real firebase.json keeps /404 and /_not-found, which the export serves with status 200, out of caches', () => {
  for (const path of ['/404', '/_not-found']) {
    const expected = expectedHeaders(realHosting, path);
    assert.equal(expected.cacheControlFrom, 'firebase.json', path);
    assert.deepEqual(policyProblems('internal-document', expected.cacheControl), [], path);
  }
  // The custom 404 answer still takes its no-store value from the /404.html rule.
  const notFound = expectedHeaders(realHosting, NOT_FOUND_PATH, { notFound: true });
  assert.deepEqual(notFound.sources, ['**', '/404.html']);
  assert.deepEqual(policyProblems('not-found', notFound.cacheControl), []);
});

// ------------------------------------------------------------ discovery and plan

test('discovery reads same-origin assets and the Next.js 16 build ID', () => {
  const assets = discoverAssets(html());
  assert.deepEqual(assets, { js: '/_next/static/chunks/main.js', css: '/_next/static/chunks/app.css',
    font: '/_next/static/media/font.woff2', images: ['/logo.png'], manifest: '/manifest.webmanifest' });
  assert.equal(extractBuildId(html()), BUILD);
  assert.equal(extractBuildId('<script src="/_next/static/abcdef123456/_buildManifest.js">'), 'abcdef123456');
  assert.equal(extractBuildId('<p>no build here</p>'), null);
});

test('the live plan stays inside its request budget and sends no cache-busting query', () => {
  const plan = buildPlan({ hosting: realHosting, documents: appRoutes, html: html(), live: true,
    publicImages: ['/google-g.svg', '/icon-192.png', '/images/hero-background.webp', '/uni-logo.webp'] });
  assert.ok(plan.probes.length <= LIVE_BOUNDS.maxRequests, `${plan.probes.length} requests`);
  assert.ok(plan.probes.every(probe => ['primary', 'alias'].includes(probe.origin) && probe.path.startsWith('/') && !/[?#]/.test(probe.path)));
  assert.equal(plan.probes.at(-1).variant, 'repeat', 'repeats run last');
  assert.deepEqual(plan.paths.filter(entry => entry.class === 'redirect').map(entry => [entry.path, entry.location]),
    [['/admin.html', '/admin'], ['/admin/', '/admin']]);
  const local = buildPlan({ hosting: realHosting, documents: appRoutes, html: html(), live: false });
  assert.deepEqual([...new Set(local.probes.map(probe => probe.variant))].sort(), ['credentials', 'plain']);
  assert.equal(requestHeaders({ variant: 'credentials' }).authorization, 'Bearer eki-cache-matrix-dummy');
  assert.equal(requestHeaders({ variant: 'plain' })['accept-encoding'], 'identity');
  assert.match(requestHeaders({ variant: 'plain' })['user-agent'], /^Eki-QA-cache-matrix\//);
});

// ------------------------------------------------------------ evaluation

const RELEASE = 'Fri, 20 Nov 2026 11:59:57 GMT';
const body = path => Buffer.from(path === '/' || path === '/admin' || path === NOT_FOUND_PATH ? html() : `content of ${path}`);

/** A synthetic Hosting answer built from the fixture config, with CDN headers. */
function respond(probe, { build = BUILD, stamp = RELEASE } = {}) {
  const has = path => fixtureFiles.has(path);
  const route = routeRequest(fixtureHosting, probe.path, has);
  const expected = expectedHeaders(fixtureHosting, probe.path, { notFound: route.kind === 'not-found' });
  const headers = { ...Object.fromEntries(expected.headers), 'cache-control': expected.cacheControl, 'x-cache': 'MISS', 'x-cache-hits': '0',
    'x-served-by': 'cache-bom-1-BOM', 'last-modified': stamp, date: 'Mon, 23 Nov 2026 19:26:20 GMT', vary: 'x-fh-requested-host, accept-encoding',
    etag: `"${probe.path}"`, 'content-security-policy': "default-src 'self'" };
  if (route.kind === 'redirect') return { status: 301, headers: { ...headers, location: route.location }, body: Buffer.alloc(0) };
  const path = route.kind === 'not-found' ? NOT_FOUND_PATH : probe.path;
  let content = path === '/' || path === '/admin' || path === NOT_FOUND_PATH ? Buffer.from(html(build)) : body(path);
  headers['content-type'] = path.endsWith('.js') ? 'text/javascript' : /^\/(admin)?$/.test(path) || route.kind === 'not-found' ? 'text/html; charset=utf-8' : 'text/plain';
  let status = route.kind === 'not-found' ? 404 : 200;
  if (probe.variant === 'repeat' && /immutable|public/.test(headers['cache-control'])) headers['x-cache'] = 'HIT';
  if (['if-none-match', 'if-modified-since'].includes(probe.variant)) {
    status = /no-store/.test(headers['cache-control']) ? 200 : 304;
    if (status === 304) content = Buffer.alloc(0);
  }
  if (probe.variant === 'range') {
    headers['content-range'] = `bytes 0-99/${content.length}`;
    content = Buffer.concat([content, Buffer.alloc(200)]).subarray(0, 100);
    status = 206;
  }
  if (probe.variant === 'br') { headers['content-encoding'] = 'br'; content = brotliCompressSync(content); }
  if (probe.variant === 'gzip') { headers['content-encoding'] = 'gzip'; content = gzipSync(content); }
  return { status, headers, body: content };
}

function run({ mode = 'live', change = () => {}, options = {} } = {}) {
  const plan = buildPlan({ hosting: fixtureHosting, documents: ['/', '/admin'], html: html(), live: mode === 'live' });
  const classOf = path => plan.paths.find(entry => entry.path === path)?.class ?? 'other';
  const observations = plan.probes.map(probe => {
    const response = respond(probe, options);
    change(probe, response);
    return observe(probe, response, classOf(probe.path));
  });
  return { plan, observations, result: evaluateMatrix({ mode, hosting: fixtureHosting, plan, observations, documents: ['/', '/admin'],
    exportFiles: mode === 'local' ? fixtureFiles : null }) };
}
const status = (result, name) => result.checks.find(entry => entry.name === name).status;
const failures = (result, name) => result.checks.find(entry => entry.name === name).failures.join('\n');

test('a Hosting that follows firebase.json fails no check, and its findings make the verdict WARN', () => {
  const { result } = run();
  assert.equal(result.verdict, 'WARN', JSON.stringify(result.checks.filter(entry => entry.status === 'FAIL'), null, 1));
  assert.deepEqual(result.checks.filter(entry => entry.status === 'WARN').map(entry => entry.name), ['cache-policy-by-class']);
  assert.match(result.checks[0].warnings.join('\n'), /^\/404: Cache-Control lacks no-store/m, '/404 with the one-hour default is a finding');
  assert.equal(status(result, 'conditional'), 'PASS', 'the no-cache documents and sw.js answer a conditional request with 304');
  assert.equal(result.identity.buildId, BUILD);
  assert.deepEqual(result.identity.pops, ['cache-bom-1-BOM']);
  assert.equal(result.rows.find(row => row.path === NOT_FOUND_PATH).status, 404);
});

test('each deviation fails its own check', () => {
  const cases = [
    ['not-found', (probe, response) => { if (probe.path === NOT_FOUND_PATH) response.status = 200; }, /answered 200|status 200/],
    ['cache-policy-by-class', (probe, response) => { if (probe.path === '/sw.js') response.headers['cache-control'] = 'max-age=3600'; }, /Cache-Control "max-age=3600"/],
    ['no-set-cookie', (probe, response) => { if (probe.path === '/logo.png') response.headers['set-cookie'] = ['a=1']; }, /sets a cookie on a storable/],
    ['auth-invariance', (probe, response) => { if (probe.variant === 'credentials' && probe.path === '/admin') response.body = Buffer.from('hello user'); }, /differs/],
    ['auth-invariance', (probe, response) => { if (probe.path === '/') response.headers.vary = 'Cookie'; }, /Vary names Cookie/],
    ['conditional', (probe, response) => { if (probe.variant === 'if-none-match' && probe.path.endsWith('.js')) response.status = 200; }, /answered 200, not 304$/m],
    ['range', (probe, response) => { if (probe.variant === 'range') response.status = 200; }, /status 200, expected 206/],
    ['compression', (probe, response) => { if (probe.variant === 'br') response.headers.vary = 'x-fh-requested-host'; }, /lacks Accept-Encoding/],
    ['compression', (probe, response) => { if (probe.variant === 'gzip') { response.body = response.body.subarray(0, 0); delete response.headers['content-encoding']; } }, /Content-Encoding "none"/],
    ['cdn-cache', (probe, response) => { if (probe.variant === 'repeat' && probe.path === NOT_FOUND_PATH) response.headers['x-cache'] = 'HIT'; }, /\(repeat\): X-Cache "HIT"/],
    ['conditional', (probe, response) => { if (probe.variant === 'if-none-match' && probe.path === '/sw.js') response.status = 200; }, /^\/sw\.js: if-none-match answered 200, not 304$/m],
    ['conditional', (probe, response) => { if (probe.variant === 'if-modified-since' && probe.path === '/admin') response.status = 200; }, /^\/admin: if-modified-since answered 200, not 304$/m],
    // A no-cache page that answers 200 to a conditional request saves nothing: this is the preview-channel revert rule.
    ['conditional', (probe, response) => { if (probe.variant === 'if-none-match' && probe.path === '/') response.status = 200; }, /\/: if-none-match answered 200, not 304$/m],
    ['configured-headers', (probe, response) => { if (probe.path === '/') delete response.headers['x-frame-options']; }, /x-frame-options missing/],
    ['build-consistency', (probe, response) => { if (probe.path === '/admin') response.body = Buffer.from(html(NEXT_BUILD)); }, /build IDs/],
    ['alias', (probe, response) => { if (probe.origin === 'alias' && probe.path === '/sw.js') response.body = Buffer.from('old worker'); }, /alias body differs/],
    ['redirects', (probe, response) => { if (probe.path === '/admin/') response.headers.location = '/'; }, /Location \//],
  ];
  for (const [name, change, pattern] of cases) {
    const { result } = run({ change });
    assert.equal(status(result, name), 'FAIL', `${name} should fail`);
    assert.match(failures(result, name), pattern, name);
    assert.equal(result.verdict, 'FAIL');
  }
  const pageHit = run({ change: (probe, response) => { if (probe.variant === 'repeat' && probe.path === '/admin') response.headers['x-cache'] = 'HIT'; } }).result;
  assert.equal(status(pageHit, 'cdn-cache'), 'PASS', 'a no-cache page may be held by the CDN, because every use is revalidated');
  // Each response is judged by its own Cache-Control: a no-cache first answer must not exempt a no-store repeat.
  const repeatNoStore = run({ change: (probe, response) => {
    if (probe.variant === 'repeat' && probe.path === '/admin') Object.assign(response.headers, { 'cache-control': NO_STORE, 'x-cache': 'HIT' });
  } }).result;
  assert.equal(status(repeatNoStore, 'cdn-cache'), 'FAIL', 'a no-store repeat served from the CDN fails even when the first answer was no-cache');
  assert.match(failures(repeatNoStore, 'cdn-cache'), /^\/admin \(repeat\): X-Cache "HIT"/m);
  const hsts = run({ change: (probe, response) => { response.headers['strict-transport-security'] = 'max-age=31556926; includeSubDomains; preload'; } }).result;
  assert.equal(status(hsts, 'configured-headers'), 'WARN', 'a replaced header value is a finding, not a failure');
  assert.equal(hsts.verdict, 'WARN');
});

test('the verdict is PASS only without findings', () => {
  const named = (...statuses) => statuses.map((value, index) => ({ name: `c${index}`, status: value }));
  assert.equal(matrixVerdict(named('PASS', 'LIVE_ONLY', 'NOT_APPLICABLE', 'LOCAL_ONLY')), 'PASS');
  assert.equal(matrixVerdict(named('PASS', 'WARN', 'LIVE_ONLY')), 'WARN');
  assert.equal(matrixVerdict(named('WARN', 'FAIL', 'PASS')), 'FAIL');
});

test('a local run marks CDN checks live-only and checks every exported file', () => {
  const { result } = run({ mode: 'local' });
  for (const name of ['conditional', 'range', 'compression', 'cdn-cache', 'alias']) assert.equal(status(result, name), 'LIVE_ONLY', name);
  const coverage = result.checks.find(entry => entry.name === 'export-coverage');
  assert.equal(coverage.status, 'WARN');
  assert.match(coverage.warnings.join('\n'), /\/_next\/static\/media\/icon\.png: next-static gets "public, max-age=2592000/);
  const uncovered = exportCoverage(fixtureHosting, new Set([...fixtureFiles, '/install.html']), ['/', '/admin', '/install']);
  assert.equal(uncovered.status, 'FAIL');
  assert.match(uncovered.failures.join('\n'), /\/install: document gets "max-age=3600" from hosting-default/);
  const noScope = hostingConfig({ hosting: { headers: fixtureHosting.headers.filter(rule => rule.source !== '/sw.js')
    .concat([{ source: '/sw.js', headers: [{ key: 'Cache-Control', value: NO_STORE }] }]) } });
  assert.match(exportCoverage(noScope, fixtureFiles, ['/', '/admin']).failures.join('\n'), /service-worker-allowed is missing/);
  // The image class is wider than the image rule on purpose: a format the rule misses is reported.
  for (const real of [fixtureHosting, realHosting]) {
    const formats = exportCoverage(real, new Set(['/index.html', '/hero.gif', '/photo.avif']), ['/']);
    assert.match(formats.warnings.join('\n'), /2 file\(s\), for example \/hero\.gif, \/photo\.avif: image gets "max-age=3600" from hosting-default: Cache-Control lacks public/);
  }
});

test('observations keep no cookie or CSP value and decode compressed bodies', () => {
  const response = { status: 200, body: gzipSync(Buffer.from('<p>x</p>')), headers: { 'content-encoding': 'gzip', 'content-type': 'text/html',
    'set-cookie': ['session=secret-value'], 'content-security-policy': "script-src 'sha256-x'", 'x-cache': 'HIT\r\nInjected: 1' } };
  const entry = observe({ origin: 'primary', variant: 'gzip', path: '/' }, response, 'document');
  assert.equal(entry.setCookieCount, 1);
  assert.equal(entry.cspPresent, true);
  assert.doesNotMatch(JSON.stringify(entry), /secret-value|sha256-x/);
  assert.equal(entry.headers['x-cache'], 'HIT??Injected: 1');
  const identity = observe({ origin: 'primary', variant: 'plain', path: '/' }, { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<p>x</p>') }, 'document');
  assert.equal(entry.bodySha256, identity.bodySha256);
  const broken = observe({ origin: 'primary', variant: 'br', path: '/' }, { status: 200, headers: { 'content-encoding': 'br' }, body: Buffer.from('not brotli') }, 'document');
  assert.equal(broken.bodySha256, null);
  assert.ok(broken.decodeError);
});

// ------------------------------------------------------------ after deploy

const snapshot = ({ build, stamp, worker = build, alias = build }) => {
  const { result, observations } = run({ options: { build, stamp } });
  for (const entry of observations) if (entry.origin === 'alias' && entry.buildId) entry.buildId = alias;
  return { mode: 'live', identity: { ...result.identity, swSha256: `sw-${worker}` }, observations };
};
const LATER = 'Tue, 24 Nov 2026 09:00:00 GMT';

test('the comparator accepts a clean invalidation and names each stale signal', () => {
  const before = snapshot({ build: BUILD, stamp: RELEASE });
  assert.equal(compareSnapshots(before, snapshot({ build: NEXT_BUILD, stamp: LATER })).verdict, 'INVALIDATED');
  const staleAlias = compareSnapshots(before, snapshot({ build: NEXT_BUILD, stamp: LATER, alias: BUILD }));
  assert.equal(staleAlias.verdict, 'STALE');
  assert.match(staleAlias.checks.find(entry => entry.name === 'no-stale-html').failures.join('\n'), /alias \/ \(plain\) still carries build a{32}/);
  const oldWorker = compareSnapshots(before, snapshot({ build: NEXT_BUILD, stamp: LATER, worker: BUILD }));
  assert.equal(oldWorker.verdict, 'STALE');
  // Last-Modified as a release stamp is a premise under test: a different stamp or an old Age is a finding, not STALE.
  const oldStamp = snapshot({ build: NEXT_BUILD, stamp: LATER });
  oldStamp.observations.find(entry => entry.path === '/logo.png').headers['last-modified'] = RELEASE;
  const stamped = compareSnapshots(before, oldStamp);
  assert.equal(stamped.verdict, 'INVALIDATED');
  assert.equal(status(stamped, 'age-reset'), 'WARN');
  assert.match(stamped.checks.find(entry => entry.name === 'age-reset').warnings.join('\n'), /\/logo\.png \(plain\): Last-Modified Fri, 20 Nov/);
  const aged = snapshot({ build: NEXT_BUILD, stamp: LATER });
  Object.assign(aged.observations.find(entry => entry.path === '/logo.png').headers, { age: '90000', date: 'Tue, 24 Nov 2026 09:10:00 GMT' });
  assert.match(compareSnapshots(before, aged).checks.find(entry => entry.name === 'age-reset').warnings.join('\n'), /Age 90000 s, but \/ was stamped 600 s earlier/);
  assert.equal(compareSnapshots(before, snapshot({ build: BUILD, stamp: LATER })).verdict, 'NO_FRONTEND_CHANGE');
  // A new build is a new release whatever Last-Modified says; neither changing is no release.
  assert.equal(compareSnapshots(before, snapshot({ build: NEXT_BUILD, stamp: RELEASE })).verdict, 'INVALIDATED');
  assert.equal(compareSnapshots(before, snapshot({ build: BUILD, stamp: RELEASE })).verdict, 'NOT_A_NEW_RELEASE');
});

/** A whole live report, as run-cache-matrix.mjs writes it and --compare reads it. */
const liveReport = (startedAt, fields, extra = {}) => ({ ...snapshot(fields), verdict: 'WARN', dirty: false, sourceCommit: '78ea81c0', startedAt, ...extra });
const BEFORE_AT = '2026-11-23T19:35:34.000Z', AFTER_AT = '2026-11-24T10:00:00.000Z';

test('a comparison refuses swapped or unfinished reports and reports without a build ID or sw.js hash', () => {
  const before = liveReport(BEFORE_AT, { build: BUILD, stamp: RELEASE });
  const after = liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: LATER });
  assert.deepEqual(comparisonProblems(before, after), []);
  assert.deepEqual(comparisonProblems(before, { ...after, verdict: 'FAIL' }), [], 'a failed live run still names its release');
  // Swapped around a stale release, the comparator alone reads INVALIDATED: the new build ID is taken as the old one.
  const staleAfter = liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: LATER, alias: BUILD });
  assert.equal(compareSnapshots(before, staleAfter).verdict, 'STALE');
  assert.equal(compareSnapshots(staleAfter, before).verdict, 'INVALIDATED');
  assert.deepEqual(comparisonProblems(staleAfter, before), [`the after report started at ${BEFORE_AT}, not later than the before report (${AFTER_AT}): pass <before.json> <after.json> in that order`]);
  assert.match(comparisonProblems(before, { ...after, startedAt: BEFORE_AT }).join('\n'), /not later than the before report/);
  assert.deepEqual(comparisonProblems(before, { ...after, startedAt: undefined }), ['each report needs its startedAt time']);
  // A run that ran out of budget recorded no identity; it is refused, not labelled NOT_A_NEW_RELEASE.
  const blocked = { mode: 'live', verdict: 'BLOCKED', setupError: 'request budget of 80 exhausted', dirty: false, startedAt: AFTER_AT,
    identity: null, observations: after.observations.slice(0, 1) };
  assert.equal(compareSnapshots(before, blocked).verdict, 'NOT_A_NEW_RELEASE');
  assert.deepEqual(comparisonProblems(before, blocked), ['the after report is BLOCKED (request budget of 80 exhausted), so the run did not finish']);
  assert.match(comparisonProblems({ ...blocked, startedAt: BEFORE_AT }, after)[0], /^the before report is BLOCKED/);
  // Without a build ID before, no stale document can match it: a fully stale release reads INVALIDATED.
  const nobuild = liveReport(BEFORE_AT, { build: BUILD, stamp: RELEASE }, { verdict: 'FAIL' });
  nobuild.identity = { ...nobuild.identity, buildId: null, swSha256: 'sw-unknown' };
  const allStale = liveReport(AFTER_AT, { build: BUILD, stamp: LATER });
  assert.equal(compareSnapshots(nobuild, allStale).verdict, 'INVALIDATED');
  assert.deepEqual(comparisonProblems(nobuild, allStale), ['the before report recorded no build ID for /']);
  assert.deepEqual(comparisonProblems(before, { ...after, identity: { ...after.identity, buildId: null } }), ['the after report recorded no build ID for /']);
  assert.deepEqual(comparisonProblems({ ...before, mode: 'local' }, after), ['the before report is not a live report']);
  assert.deepEqual(comparisonProblems(before, { ...after, mode: 'local' }), ['the after report is not a live report']);
  // evaluateMatrix records no sw.js hash when /sw.js does not answer 200; an unknown worker cannot be compared.
  const noWorker = report => ({ ...report, verdict: 'FAIL', identity: { ...report.identity, swSha256: null } });
  const oldWorker = liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: LATER, worker: BUILD });
  assert.equal(compareSnapshots(before, oldWorker).verdict, 'STALE');
  assert.equal(compareSnapshots(noWorker(before), oldWorker).verdict, 'INVALIDATED');
  assert.deepEqual(comparisonProblems(noWorker(before), oldWorker), ['the before report recorded no sw.js hash (/sw.js did not answer 200)']);
  assert.equal(compareSnapshots(before, noWorker(after)).verdict, 'INVALIDATED');
  assert.deepEqual(comparisonProblems(before, noWorker(after)), ['the after report recorded no sw.js hash (/sw.js did not answer 200)']);
});

test('a dirty report or a Last-Modified that goes backwards is a finding, not a refusal', () => {
  const before = liveReport(BEFORE_AT, { build: BUILD, stamp: RELEASE });
  const dirtyAfter = liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: LATER }, { dirty: true });
  // The comparison of 24 November used a dirty report (EKI-EVD-065), so a dirty report is still compared.
  assert.deepEqual(comparisonProblems(before, dirtyAfter), []);
  const dirty = compareSnapshots(before, dirtyAfter);
  assert.equal(dirty.verdict, 'INVALIDATED');
  assert.equal(status(dirty, 'clean-checkout'), 'WARN');
  assert.match(dirty.checks.find(entry => entry.name === 'clean-checkout').warnings.join('\n'), /^the after report comes from a checkout of 78ea81c0 with uncommitted changes/);
  assert.equal(status(compareSnapshots(before, liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: LATER })), 'clean-checkout'), 'PASS');
  // A report that never recorded `dirty` is still compared, and says so; only a live run treats unknown as dirty.
  const unrecorded = liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: LATER }, { dirty: undefined });
  assert.deepEqual(comparisonProblems(before, unrecorded), []);
  assert.match(compareSnapshots(before, unrecorded).checks.find(entry => entry.name === 'clean-checkout').detail, /after not recorded/);
  const rolledBack = compareSnapshots(before, liveReport(AFTER_AT, { build: NEXT_BUILD, stamp: 'Thu, 19 Nov 2026 08:00:00 GMT' }));
  assert.equal(rolledBack.verdict, 'INVALIDATED');
  assert.equal(status(rolledBack, 'new-release'), 'WARN');
  assert.match(rolledBack.checks.find(entry => entry.name === 'new-release').warnings.join('\n'), /went backwards: Hosting serves an older release/);
});

test('a live run refuses a dirty checkout before its first request', () => {
  assert.throws(() => assertCleanLiveCheckout({ dirty: true, ignoredChanges: [] }), /^Error: A live run needs a clean checkout so the evidence names the harness commit$/);
  assert.throws(() => assertCleanLiveCheckout({}), /clean checkout/, 'an unknown state counts as dirty');
  assert.doesNotThrow(() => assertCleanLiveCheckout({ dirty: false, ignoredChanges: [GENERATED_CSP_HASHES] }));
  // The runner calls the guard first, before the limiter or any socket exists.
  const runner = readFileSync(new URL('./qa/run-cache-matrix.mjs', import.meta.url), 'utf8');
  assert.match(runner, /async function runLive\(\) \{\r?\n {2}assertCleanLiveCheckout\(report\);/);
});

// ------------------------------------------------------------ bounds

test('live runs target only the staging Hosting site and its alias, within the bounds', async () => {
  assert.deepEqual(parseCacheMatrixArgs(['--live']), { mode: 'live', port: 20520, origin: LIVE_ORIGINS[0], compare: null });
  assert.equal(parseCacheMatrixArgs(['--live', '--origin', LIVE_ORIGINS[1]]).origin, LIVE_ORIGINS[1]);
  assert.throws(() => parseCacheMatrixArgs(['--live', '--origin', 'https://eki-production.web.app']), /may target only/);
  assert.throws(() => parseCacheMatrixArgs(['--live', '--origin', 'https://bustrack-be165.web.app/']), /may target only/);
  assert.throws(() => parseCacheMatrixArgs(['--origin', LIVE_ORIGINS[0]]), /needs --live/);
  assert.throws(() => parseCacheMatrixArgs(['--port', '8080']), /20000 to 20999/);
  assert.deepEqual(parseCacheMatrixArgs(['--compare', 'a.json', 'b.json']).compare, ['a.json', 'b.json']);
  assert.ok(LIVE_BOUNDS.minDelayMs >= 300 && LIVE_BOUNDS.maxRequests <= 80);
  let clock = 0;
  const waits = [];
  const limiter = createLimiter({ maxRequests: 3, minDelayMs: 300 }, { now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } });
  await limiter.take();
  clock += 100;
  await limiter.take();
  await limiter.take();
  assert.deepEqual(waits, [200, 300]);
  await assert.rejects(limiter.take(), /budget of 3 exhausted/);
});
