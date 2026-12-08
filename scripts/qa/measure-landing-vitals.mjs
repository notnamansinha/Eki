#!/usr/bin/env node
// Lab LCP / FCP / TBT for the landing page (issue #498, budgets: LCP 2.5 s, Android TBT 600 ms).
// Serves a static export (frontend/out) gzipped on 127.0.0.1 and drives Playwright Chromium over
// CDP with a cold context per run. Usage:
//   node scripts/qa/measure-landing-vitals.mjs [outDir=frontend/out] [label=run] [runs=5] [path=/]
// Writes nothing to the repo; prints per-run values and median/min/max per profile as JSON lines.
import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(path.join(process.cwd(), "package.json"));
const { chromium } = require("@playwright/test");
const [, , outArg = "frontend/out", label = "run", runsArg = "5", pagePath = "/"] = process.argv;
const root = path.resolve(outArg);
const runs = Number(runsArg);
const gzipped = new Set([".html", ".js", ".css", ".json", ".svg", ".txt"]);
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webp": "image/webp", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".txt": "text/plain", ".woff2": "font/woff2", ".ico": "image/x-icon" };

// Resolve a request path to a file strictly inside `root`; null when it escapes or is malformed.
function resolveInsideRoot(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes("\u0000")) return null;
  const candidate = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`);
  const rel = path.relative(root, candidate);
  return rel.startsWith("..") || path.isAbsolute(rel) ? null : candidate;
}

// Read without a separate exists/stat check (no check-then-use race): try the candidates in order.
function readStatic(file) {
  for (const f of [file, `${file}.html`]) {
    try { return { f, body: fs.readFileSync(f) }; } catch { /* EISDIR / ENOENT: try the next candidate */ }
  }
  return null;
}

const server = http.createServer((req, res) => {
  let p = req.url.split("?")[0];
  if (p.endsWith("/")) p += "index.html";
  const file = resolveInsideRoot(p);
  if (!file) { res.writeHead(403); return res.end(); }
  const hit = readStatic(file);
  if (!hit) { res.writeHead(404); return res.end("nf"); }
  const { f, body } = hit;
  const ext = path.extname(f);
  const h = { "content-type": types[ext] || "application/octet-stream", "cache-control": "no-cache" };
  if (gzipped.has(ext)) { h["content-encoding"] = "gzip"; res.writeHead(200, h); return res.end(zlib.gzipSync(body)); }
  res.writeHead(200, h); res.end(body);
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const url = `http://127.0.0.1:${server.address().port}${pagePath}`;

const profiles = {
  desktop: { vp: { width: 1350, height: 940 }, mobile: false, cpu: 1, rtt: 40, kbps: 10240, ua: undefined },
  android: { vp: { width: 412, height: 823 }, mobile: true, cpu: 6, rtt: 562.5, kbps: 1474.56, ua: "Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36" },
};

const browser = await chromium.launch();
const results = {};
for (const [name, pr] of Object.entries(profiles)) {
  results[name] = [];
  for (let i = 0; i < runs; i++) {
    const ctx = await browser.newContext({ viewport: pr.vp, isMobile: pr.mobile, hasTouch: pr.mobile, deviceScaleFactor: pr.mobile ? 2 : 1, userAgent: pr.ua, serviceWorkers: "block" });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: pr.rtt, downloadThroughput: (pr.kbps * 1000) / 8, uploadThroughput: (pr.kbps * 1000) / 8 });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: pr.cpu });
    await page.addInitScript(() => {
      window.__m = { lcp: null, el: null, fcp: null, lt: [] };
      new PerformanceObserver((l) => { for (const e of l.getEntries()) { window.__m.lcp = e.startTime; window.__m.el = `${e.element ? e.element.tagName : "?"} ${e.url || ""} size=${e.size}`; } }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === "first-contentful-paint") window.__m.fcp = e.startTime; }).observe({ type: "paint", buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__m.lt.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
    });
    const response = await page.goto(url, { waitUntil: "load" });
    // A 404 or 403 page would still paint and be measured; stop instead of reporting its numbers.
    if (!response?.ok()) {
      await browser.close();
      server.close();
      throw new Error(`${url} answered ${response ? response.status() : "no response"}; check the outDir and path arguments.`);
    }
    await page.waitForTimeout(pr.cpu > 1 ? 8000 : 4000); // settle: let hydration and late long tasks land
    const m = await page.evaluate(() => window.__m);
    // TBT = sum of (duration - 50 ms) of long tasks that start after FCP.
    const tbt = m.lt.filter(([s]) => s > (m.fcp || 0)).reduce((a, [, d]) => a + Math.max(0, d - 50), 0);
    results[name].push({ lcp: Math.round(m.lcp), fcp: Math.round(m.fcp), tbt: Math.round(tbt), longTasks: m.lt.length, el: m.el });
    await ctx.close();
  }
}
await browser.close();
server.close();

// Median; for an even run count, the mean of the two middle values.
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
for (const [n, r] of Object.entries(results)) {
  console.log(label, n, "runs[lcp,fcp,tbt,longTasks]", JSON.stringify(r.map((x) => [x.lcp, x.fcp, x.tbt, x.longTasks])));
  for (const k of ["lcp", "fcp", "tbt"]) {
    const v = r.map((x) => x[k]);
    console.log(label, n, k, "median", med(v), "min", Math.min(...v), "max", Math.max(...v));
  }
  console.log(label, n, "LCP element:", r[0].el);
}
