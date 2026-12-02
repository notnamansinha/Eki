import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Ajv2020 } from "ajv/dist/2020";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import openApi from "../openapi.json";

// Boots the real server.ts middleware stack with Firebase, workers and token
// verification replaced, so the HTTP edge (CORS, auth, parsers, fallbacks) is
// exercised exactly as wired in production without contacting any project.
const offline = () => Promise.reject(Object.assign(new Error("firebase offline"), { code: "unavailable" }));
function firebaseStub(): unknown {
  const target = function () { return firebaseStub(); };
  return new Proxy(target, {
    get(_target, property) {
      if (property === "then") return undefined;
      if (["get", "set", "update", "once", "transaction", "commit", "create", "delete"].includes(String(property))) {
        return offline;
      }
      return firebaseStub();
    },
    apply: () => firebaseStub(),
  });
}
vi.mock("./lib/firebaseAdmin", () => ({
  db: firebaseStub(), rtdb: firebaseStub(), auth: firebaseStub(), firebaseAdminApp: {},
}));
vi.mock("./services/workerCoordinator", () => ({ startWorkerCoordinator: () => async () => undefined }));
vi.mock("./services/telemetryRouteService", async importOriginal => ({
  ...(await importOriginal<typeof import("./services/telemetryRouteService")>()),
  startTelemetryRouteWatcher: () => () => undefined,
}));
vi.mock("./services/authTokenVerifier", () => ({
  AuthVerificationCapacityError: class extends Error {},
  verifyRevocationAwareIdToken: async (token: string) => {
    if (token === "admin") return { uid: "admin-1", admin: true, role: "admin", authorizationVersion: "v1" };
    if (token === "passenger") return { uid: "passenger-1", role: "passenger", authorizationVersion: "v1" };
    throw Object.assign(new Error("Firebase ID token has expired."), { code: "auth/id-token-expired" });
  },
}));
// The projection never starts here (workers are replaced); report a known status.
const projectionStatus = vi.hoisted(() => ({ scheduled: 3, processed: 3, coalesced: 0, failed: 0, rejected: 0, routeClaims: 1,
  leafWriteAttempts: 2, leafWrites: 2, leafWriteDenials: 0, leafWriteFallbacks: 0, leafWriteDrifts: 0, publicBytes: 180, writeMode: "leaf" }));
vi.mock("./services/liveBusProjection", async importOriginal => ({
  ...(await importOriginal<typeof import("./services/liveBusProjection")>()),
  getLiveBusProjectionStatus: () => projectionStatus,
}));
// Credential and Firestore checks are covered in devicesTelemetry.test.ts; here
// an accepted report lets the real stack answer a device POST with its 202.
vi.mock("./services/deviceDiagnostics", async importOriginal => ({
  ...(await importOriginal<typeof import("./services/deviceDiagnostics")>()),
  ingestDeviceDiagnostics: async () => "accepted",
}));
vi.mock("./services/userAuthorization", async importOriginal => ({
  ...(await importOriginal<typeof import("./services/userAuthorization")>()),
  authorizationIsCurrent: async () => true,
}));

let server: Server;
let origin = "";

beforeAll(async () => {
  process.env.PORT = "0";
  process.env.CORS_ORIGIN = "https://eki.example";
  // What the backend deploy job bakes in and what Cloud Run sets (issue #504).
  process.env.EKI_SOURCE_SHA = "f925ebd723949c3470cf2bf0eb9581638148ad6d";
  process.env.K_SERVICE = "eki-backend-staging";
  process.env.K_REVISION = "eki-backend-staging-00010-abc";
  const listen = vi.spyOn(http.Server.prototype, "listen");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await import("./server");
  server = listen.mock.instances[0] as unknown as Server;
  listen.mockRestore();
  if (!server.listening) await new Promise(resolve => server.once("listening", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

// node:http rather than fetch so methods such as TRACE can be sent.
const request = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<Response>((resolve, reject) => {
    const outgoing = http.request(`${origin}${path}`, { method, headers }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on("data", chunk => chunks.push(chunk));
      // A Response with a null-body status (204 for a CORS preflight) cannot carry a body.
      incoming.on("end", () => resolve(new Response([204, 205, 304].includes(incoming.statusCode ?? 0) ? null : Buffer.concat(chunks), {
        status: incoming.statusCode,
        headers: Object.entries(incoming.headers).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, Array.isArray(value) ? value.join(", ") : value] as [string, string]]),
      })));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });

describe("HTTP edge as wired by server.ts", () => {
  it.each([
    ["GET", "/no-such-path", {}],
    ["POST", "/health", {}],
    ["PROPFIND", "/live", {}],
    ["GET", "/api/no-such-resource", { Authorization: "Bearer passenger" }],
  ])("answers unmatched %s %s with the documented JSON error shape", async (method, path, headers) => {
    const response = await request(method, path, headers);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({ error: "Not found.", code: "NOT_FOUND" });
  });

  // Issue #517: these operations document their 400 as OperationError, which
  // requires `code` and forbids extra properties. The shared body parser must
  // answer malformed JSON with that envelope, not a bare `{ error }`.
  it.each([
    "/api/v2/route-geometry-previews",
    "/api/v2/route-geometry-previews/{operationId}/recovery",
    "/api/v2/fleet-reconciliation-jobs",
    "/api/v2/fleet-reconciliation-jobs/{operationId}/recovery",
    "/api/v2/fleet-reconciliation-jobs/lock/recovery",
  ])("answers malformed JSON on POST %s with the documented 400 schema", async path => {
    const target = path.replace("{operationId}", "op-1");
    const response = await request("POST", target, { "Content-Type": "application/json" }, "x");
    expect(response.status).toBe(400);
    const body: unknown = await response.json();
    expect(body).toEqual({ error: "Invalid JSON body.", code: "INVALID_JSON_BODY" });
    const documented = (openApi.paths as Record<string, { post: { responses: Record<string, {
      content: { "application/json": { schema: object } };
    }> } }>)[path].post.responses["400"].content["application/json"].schema;
    const validate = new Ajv2020({ strict: false, validateFormats: false })
      .compile({ ...documented, components: openApi.components });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  });

  // Issue #589: the four device-credential routes drop browser-only headers;
  // every other route, admin device routes included, keeps them.
  it("trims browser-only headers on device ingress errors but not on admin device routes", async () => {
    const browserOnly = ["content-security-policy", "strict-transport-security", "x-frame-options", "access-control-allow-origin", "ratelimit-limit", "etag", "x-powered-by"];
    const origin = { Origin: "https://eki.example", "Content-Type": "application/json" };
    for (const [method, path] of [["POST", "/api/devices/d1/telemetry"], ["POST", "/api/devices/d1/diagnostics"],
      ["POST", "/api/devices/d1/firmware/installation"], ["GET", "/api/devices/d1/firmware"]] as const) {
      const response = await request(method, path, origin, method === "POST" ? "{}" : undefined);
      expect(response.status, path).toBeGreaterThanOrEqual(400);
      for (const name of browserOnly) expect(response.headers.has(name), `${path} ${name}`).toBe(false);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    for (const path of ["/api/devices", "/api/health"]) {
      const response = await request("GET", path, { ...origin, Authorization: "Bearer admin" });
      for (const name of ["content-security-policy", "strict-transport-security", "x-frame-options", "access-control-allow-origin"]) {
        expect(response.headers.has(name), `${path} ${name}`).toBe(true);
      }
    }
    const unauthenticated = await request("GET", "/api/devices", origin);
    expect(unauthenticated.headers.has("content-security-policy")).toBe(true);
    expect(unauthenticated.headers.has("access-control-allow-origin")).toBe(true);
  });

  // Issue #589 step 4: the admin diagnostics read shares its path with the
  // device diagnostics POST, so only the method separates the two answers.
  it("trims an accepted device diagnostics POST but not the admin GET on the same path", async () => {
    const path = "/api/devices/d1/diagnostics";
    const posted = await request("POST", path, {
      Origin: "https://eki.example", "Content-Type": "application/json", Authorization: `Device ${"a".repeat(20)}`,
    }, JSON.stringify({
      firmwareVersion: "gnss-compiletime-v1", uptimeMs: 30_000, freeHeapBytes: 180_000, rssiDbm: -55, queueDepth: 2,
      queueHighWater: 9, queueOverflowDrops: 0, queueStaleDrops: 0, acceptedFixes: 10, rejectedFixes: 0,
      nmeaChecksumFailures: 0, uartBufferOverflows: 0, uartFifoOverflows: 0, resetTotal: 1, fault: "none",
      flashEncryption: false, secureBoot: false, timestamp: 1_760_000_000_000,
    }));
    expect(posted.status).toBe(202);
    for (const name of ["content-security-policy", "strict-transport-security", "x-frame-options", "cross-origin-opener-policy",
      "referrer-policy", "access-control-allow-origin", "access-control-expose-headers", "vary", "ratelimit", "ratelimit-policy",
      "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "etag", "x-powered-by"]) {
      expect(posted.headers.has(name), `POST ${name}`).toBe(false);
    }
    expect(posted.headers.get("x-content-type-options")).toBe("nosniff");
    expect(posted.headers.get("cache-control")).toBe("no-store");
    expect(posted.headers.get("content-type")).toMatch(/^application\/json/);
    const text = await posted.text();
    expect(text).toBe(JSON.stringify({ accepted: true }));
    expect(posted.headers.get("content-length")).toBe(String(text.length));

    const admin = await request("GET", path, { Origin: "https://eki.example", Authorization: "Bearer admin" });
    expect(admin.status).not.toBe(404);
    for (const name of ["content-security-policy", "strict-transport-security", "x-frame-options", "cross-origin-opener-policy",
      "referrer-policy", "x-content-type-options", "access-control-allow-origin", "access-control-expose-headers", "vary"]) {
      expect(admin.headers.has(name), `GET ${name}`).toBe(true);
    }
    expect(admin.headers.get("access-control-allow-origin")).toBe("https://eki.example");
    expect(admin.headers.get("cache-control")).toBe("no-store");
  });

  it("reflects only an exact configured origin", async () => {
    for (const candidate of ["https://eki.example/", "HTTPS://EKI.EXAMPLE", "https://eki.example.evil.test", "null"]) {
      const response = await request("GET", "/live", { Origin: candidate });
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
    const allowed = await request("GET", "/live", { Origin: "https://eki.example" });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://eki.example");
  });

  it.each([
    ["no credentials", "/api/health", {}, 401],
    ["an expired token", "/api/health", { Authorization: "Bearer expired" }, 401],
    ["the wrong role", "/api/health", { Authorization: "Bearer passenger" }, 403],
    ["an unknown resource", "/api/no-such-resource", { Authorization: "Bearer passenger" }, 404],
  ])("marks API responses for %s as not cacheable", async (_label, path, headers, status) => {
    const response = await request("GET", path, headers);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["malformed JSON", "{", 400],
    ["an oversized body", JSON.stringify({ message: "x".repeat(20_000) }), 413],
  ])("marks the body parser's rejection of %s as not cacheable", async (_label, body, status) => {
    const response = await request("POST", "/api/feedback", { "Content-Type": "application/json" }, body);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("marks the CORS preflight for an API path as not cacheable", async () => {
    const response = await request("OPTIONS", "/api/health", {
      Origin: "https://eki.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization",
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://eki.example");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("leaves the operational probes outside /api with their own cache header", async () => {
    for (const path of ["/live", "/health"]) {
      expect((await request("GET", path)).headers.get("cache-control")).toBe("no-store");
    }
  });

  it("keeps TRACE rejected and operational health admin-only", async () => {
    const trace = await request("TRACE", "/live");
    expect(trace.status).toBe(405);
    expect(await trace.json()).toEqual({ error: "Method not allowed.", code: "METHOD_NOT_ALLOWED" });
    expect((await request("GET", "/api/health")).status).toBe(401);
    expect((await request("GET", "/api/health", { Authorization: "Bearer expired" })).status).toBe(401);
    expect((await request("GET", "/api/health", { Authorization: "Bearer passenger" })).status).toBe(403);
    const admin = await request("GET", "/api/health", { Authorization: "Bearer admin" });
    expect(admin.status).toBe(503);
    expect(await admin.json()).toMatchObject({ status: "degraded", telemetry: { transport: "https" } });
    const publicHealth = await request("GET", "/health");
    expect(await publicHealth.json()).toEqual({ status: "degraded" });
  });

  it("reports the public projection write mode and leaf-write counters on the admin health", async () => {
    const admin = await request("GET", "/api/health", { Authorization: "Bearer admin" });
    expect((await admin.json()).telemetry.workQueues.publicProjection).toEqual(projectionStatus);
  });

  it("names the serving build and revision on the admin health only", async () => {
    const admin = await request("GET", "/api/health", { Authorization: "Bearer admin" });
    expect((await admin.json()).release).toEqual({
      sourceSha: "f925ebd723949c3470cf2bf0eb9581638148ad6d",
      service: "eki-backend-staging",
      revision: "eki-backend-staging-00010-abc",
    });
    expect(await (await request("GET", "/health")).json()).toEqual({ status: "degraded" });
    expect(await (await request("GET", "/live")).json()).toEqual({ status: "alive" });
  });
});
