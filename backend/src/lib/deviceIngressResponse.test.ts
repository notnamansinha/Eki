import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { afterEach, describe, expect, it } from "vitest";
import { createDeviceIngressHeaderTrim } from "./deviceIngressResponse";
import { isDeviceIngressRequest } from "./browserAdmission";
import { createTelemetryIngressLimiter } from "../routes/devices";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve()); server.closeAllConnections();
  })));
});

const BODY = { accepted: true, duplicate: false };
async function boot() {
  const app = express();
  app.use(createDeviceIngressHeaderTrim([helmet()]));
  app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.use((req, res, next) => isDeviceIngressRequest(req) ? next() : cors({ origin: "https://x.example" })(req, res, next));
  app.post("/api/devices/:id/telemetry", createTelemetryIngressLimiter(1), (req, res) => {
    res.set("X-Eki-Server-Received-At", "1");
    res.status(req.query.fail ? 503 : 202).json(BODY);
  });
  app.get("/api/devices/:id/firmware", createTelemetryIngressLimiter(100), (_req, res) => res.json({ ok: true }));
  app.get("/api/devices/:id/token-admin", createTelemetryIngressLimiter(100), (_req, res) => res.json({ ok: true }));
  app.get("/api/devices", createTelemetryIngressLimiter(100), (_req, res) => res.json({ ok: true }));
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const dropped = ["content-security-policy", "strict-transport-security", "x-frame-options", "cross-origin-opener-policy",
  "cross-origin-resource-policy", "referrer-policy", "origin-agent-cluster", "x-dns-prefetch-control", "x-download-options",
  "x-permitted-cross-domain-policies", "x-xss-protection", "access-control-allow-origin", "ratelimit", "ratelimit-policy",
  "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "etag", "x-powered-by", "vary"];

describe("device ingress response trim", () => {
  it("drops browser-only headers from a 202 and keeps the body, length and kept headers", async () => {
    const origin = await boot();
    const response = await fetch(`${origin}/api/devices/d1/telemetry`, { method: "POST", headers: { Origin: "https://x.example" } });
    expect(response.status).toBe(202);
    for (const name of dropped) expect(response.headers.has(name), name).toBe(false);
    const text = await response.text();
    expect(text).toBe(JSON.stringify(BODY));
    expect(text.length).toBe(35);
    expect(response.headers.get("content-length")).toBe("35");
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-eki-server-received-at")).toBe("1");
  });

  it("applies the same trim to 503 and 429 answers and keeps Retry-After", async () => {
    const origin = await boot();
    const unavailable = await fetch(`${origin}/api/devices/d1/telemetry?fail=1`, { method: "POST" });
    expect(unavailable.status).toBe(503);
    for (const name of dropped) expect(unavailable.headers.has(name), name).toBe(false);
    const failed = await fetch(`${origin}/api/devices/d1/telemetry?fail=1`, { method: "POST" });
    expect(failed.status).toBe(429);
    for (const name of dropped) expect(failed.headers.has(name), name).toBe(false);
    expect(failed.headers.get("retry-after")).toBe("60");
    expect(failed.headers.get("x-content-type-options")).toBe("nosniff");
    expect(failed.headers.get("cache-control")).toBe("no-store");
  });

  it("trims the device firmware GET but leaves admin and other device routes with helmet, CORS and ETag", async () => {
    const origin = await boot();
    const firmware = await fetch(`${origin}/api/devices/d1/firmware`, { headers: { Origin: "https://x.example" } });
    for (const name of ["content-security-policy", "strict-transport-security", "access-control-allow-origin", "etag", "ratelimit-limit"]) {
      expect(firmware.headers.has(name), name).toBe(false);
    }
    for (const path of ["/api/devices/d1/token-admin", "/api/devices"]) {
      const other = await fetch(`${origin}${path}`, { headers: { Origin: "https://x.example" } });
      for (const name of ["content-security-policy", "strict-transport-security", "x-frame-options", "access-control-allow-origin", "etag"]) {
        expect(other.headers.has(name), `${path} ${name}`).toBe(true);
      }
    }
  });
});
