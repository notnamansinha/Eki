import { contractFetch } from "../../test-support/openapi";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type IngestResult =
  | { ok: true; duplicate: boolean }
  | { ok: false; reason: "credentials" | "unassigned" }
  | { ok: false; reason: "rate_limit"; retryAfterMs: number };

const harness = vi.hoisted(() => ({
  result: { ok: true, duplicate: false } as IngestResult,
  diagnosticsAccepted: "accepted" as "accepted" | "credentials" | "unassigned" | "throttled",
  failure: undefined as Error | undefined,
  realParser: false,
}));

vi.mock("../middleware/requireAdmin", () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../lib/firebaseAdmin", () => ({ db: {} }));

vi.mock("../services/telemetryPayload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/telemetryPayload")>();
  return {
  parseTelemetryValue: (value: unknown, now?: number) => harness.realParser ? actual.parseTelemetryValue(value, now) : ({
    ok: true,
    value: {
      deviceSentAt: Date.now(),
      lat: 23,
      lng: 72,
      speed: 0,
      heading: 0,
      motionState: "stopped",
      seq: 1,
      timestamp: Date.now(),
    },
  }),
  };
});

vi.mock("../services/deviceTelemetryService", () => ({
  authenticateDeviceCredentials: async () => null,
  checkDeviceCredentials: async () => ({ status: "invalid" }),
  ingestDeviceTelemetry: async () => { if (harness.failure) throw harness.failure; return harness.result; },
  invalidateDeviceCredentialCache: () => undefined,
  publishDeviceCredentialInvalidation: async () => undefined,
  parseDeviceAuthorization: (header: string | undefined) =>
    header?.startsWith("Device ") ? header.slice("Device ".length) : null,
  recordTelemetryRejection: () => undefined,
}));

vi.mock("../services/deviceDiagnostics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/deviceDiagnostics")>();
  return {
    ...actual,
    ingestDeviceDiagnostics: async () => harness.diagnosticsAccepted,
  };
});

import { configureWorkerStartup, resetWorkerStartupForTests } from "../services/workerStartup";
import devicesRouter, { createTelemetryIngressLimiter } from "./devices";
import { ExecutionDeadlineError } from "../lib/executionDeadline";

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/devices", devicesRouter);
  app.post("/limited/:deviceId/telemetry", createTelemetryIngressLimiter(4), (_req, res) => res.status(401).end());
  app.post("/short/:deviceId/telemetry", createTelemetryIngressLimiter(2, 10_000), (_req, res) => res.status(202).end());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

const starts = { coordinator: vi.fn(async () => undefined), watcher: vi.fn(() => () => undefined) };

beforeEach(() => {
  resetWorkerStartupForTests();
  starts.coordinator.mockClear(); starts.watcher.mockClear();
  configureWorkerStartup({ startCoordinator: () => starts.coordinator, startRouteWatcher: starts.watcher });
  harness.result = { ok: true, duplicate: false };
  harness.diagnosticsAccepted = "accepted";
  harness.failure = undefined;
  harness.realParser = false;
});

function sendTelemetry() {
  return contractFetch(`${baseUrl}/api/devices/device_1/telemetry`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Device ${"a".repeat(20)}`,
    },
    body: JSON.stringify({ sample: true }),
  });
}

function sendDiagnostics(extra = {}) {
  return contractFetch(`${baseUrl}/api/devices/device_1/diagnostics`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Device ${"a".repeat(20)}`,
    },
    body: JSON.stringify({
      firmwareVersion: "gnss-compiletime-v1",
      uptimeMs: 30_000,
      freeHeapBytes: 180_000,
      rssiDbm: -55,
      queueDepth: 2,
      queueHighWater: 9,
      queueOverflowDrops: 0,
      queueStaleDrops: 1,
      acceptedFixes: 100,
      rejectedFixes: 2,
      nmeaChecksumFailures: 4,
      uartBufferOverflows: 0,
      uartFifoOverflows: 0,
      resetTotal: 3,
      fault: "none",
      flashEncryption: true,
      secureBoot: true,
      timestamp: 1_800_000_000_000,
      ...extra,
    }),
  });
}

describe("worker start triggers on device requests", () => {
  it("starts the workers once after an accepted telemetry sample", async () => {
    expect((await sendTelemetry()).status).toBe(202);
    expect((await sendTelemetry()).status).toBe(202);
    expect(starts.watcher).toHaveBeenCalledTimes(1);
  });
  it("starts the workers after accepted diagnostics", async () => {
    expect((await sendDiagnostics()).status).toBe(202);
    expect(starts.watcher).toHaveBeenCalledTimes(1);
  });
  it("starts nothing on 401, 403, 429, 400 and 503 telemetry or diagnostics", async () => {
    harness.result = { ok: false, reason: "credentials" };
    expect((await sendTelemetry()).status).toBe(401);
    harness.result = { ok: false, reason: "unassigned" };
    expect((await sendTelemetry()).status).toBe(403);
    harness.result = { ok: false, reason: "rate_limit", retryAfterMs: 1_000 };
    expect((await sendTelemetry()).status).toBe(429);
    harness.result = { ok: true, duplicate: false };
    harness.failure = new Error("store down");
    expect((await sendTelemetry()).status).toBe(503);
    harness.failure = undefined;
    harness.diagnosticsAccepted = "credentials";
    expect((await sendDiagnostics()).status).toBe(401);
    const noSecret = await fetch(`${baseUrl}/api/devices/device_1/telemetry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(noSecret.status).toBe(401);
    expect(starts.watcher).not.toHaveBeenCalled();
  });
});

describe("device telemetry HTTP responses", () => {
  it("accepts the complete diagnostic extension through the documented HTTP contract", async () => {
    const response = await sendDiagnostics({ gnssFixAvailable: false, gnssNoFixMs: 60000, lastTelemetryResponseCode: 400 });
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true });
  });
  it.each([false, true])("reports deadline commit uncertainty accurately: %s", async dispatched => {
    harness.failure = new ExecutionDeadlineError("dependency", dispatched);
    const response = await sendTelemetry();
    expect(response.status).toBe(503); expect(response.headers.get("retry-after")).toBe("1");
    await expect(response.json()).resolves.toEqual({ error: "Telemetry service unavailable.", retryAfterMs: 1_000,
      commitState: dispatched ? "unknown" : "not_dispatched" });
  });
  it("returns the accepted and duplicate statuses in the firmware contract", async () => {
    const accepted = await sendTelemetry();
    expect(accepted.status).toBe(202);
    const serverReceivedAt = Number(
      accepted.headers.get("x-eki-server-received-at"),
    );
    const serverRespondedAt = Number(
      accepted.headers.get("x-eki-server-responded-at"),
    );
    expect(Number.isSafeInteger(serverReceivedAt)).toBe(true);
    expect(serverRespondedAt).toBeGreaterThanOrEqual(serverReceivedAt);

    harness.result = { ok: true, duplicate: true };
    expect((await sendTelemetry()).status).toBe(200);
  });

  it("returns a standards-compatible Retry-After delay for device throttling", async () => {
    harness.result = { ok: false, reason: "rate_limit", retryAfterMs: 1_234 };

    const response = await sendTelemetry();

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("2");
    await expect(response.json()).resolves.toEqual({
      error: "Telemetry rate limit exceeded.",
      retryAfterMs: 1_234,
    });
  });

  it.each([
    ["text/plain", "{}"],
    ["application/x-www-form-urlencoded", "lat=23"],
    [undefined, undefined],
  ])("rejects a %s body the JSON parser skipped as invalid, not oversized", async (contentType, body) => {
    harness.realParser = true;
    const response = await fetch(`${baseUrl}/api/devices/device_1/telemetry`, {
      method: "POST",
      headers: {
        ...(contentType ? { "Content-Type": contentType } : {}),
        Authorization: `Device ${"a".repeat(20)}`,
      },
      body,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid telemetry payload." });
  });

  it("does not attach retry guidance to credential rejection", async () => {
    harness.result = { ok: false, reason: "credentials" };

    const response = await sendTelemetry();

    expect(response.status).toBe(401);
    expect(response.headers.get("retry-after")).toBeNull();
  });

  it("accepts authenticated remote diagnostics and rejects bad credentials", async () => {
    expect((await sendDiagnostics()).status).toBe(202);

    harness.diagnosticsAccepted = "credentials";
    expect((await sendDiagnostics()).status).toBe(401);
  });

  it("answers a refused diagnostics credential check with 429 and a 10 s Retry-After, not a latching 401", async () => {
    harness.diagnosticsAccepted = "throttled";
    const response = await sendDiagnostics();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("10");
    await expect(response.json()).resolves.toEqual({ error: "Too many failed device credential checks.", retryAfterMs: 10_000 });
  });

  it("keeps authenticated but unassigned devices retryable on both ingress paths", async () => {
    harness.result = { ok: false, reason: "unassigned" };
    expect((await sendTelemetry()).status).toBe(403);
    harness.diagnosticsAccepted = "unassigned";
    expect((await sendDiagnostics()).status).toBe(403);
  });

  it("accepts two moving buses behind campus NAT without consuming the entire ingress budget", async () => {
    const statuses = await Promise.all(Array.from({ length: 130 }, async (_, attempt) => {
      const deviceId = attempt % 2 === 0 ? "device_1" : "device_2";
      const response = await fetch(`${baseUrl}/api/devices/${deviceId}/telemetry`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Device ${`a`.repeat(20)}`,
        },
        body: JSON.stringify({ sample: true }),
      });
      return response.status;
    }));

    expect(statuses.every((status) => status === 202)).toBe(true);
  });

  it("still caps unauthenticated telemetry by client IP", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const deviceId = attempt % 2 === 0 ? "device_1" : "device_2";
      const response = await fetch(`${baseUrl}/limited/${deviceId}/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sample: true }),
      });
      statuses.push(response.status);
    }

    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
  });

  it("returns the same retry contract when the outer IP limiter rejects", async () => {
    let limited: Response | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await fetch(`${baseUrl}/limited/device_1/telemetry`, { method: "POST" });
      if (response.status === 429) {
        limited = response;
        break;
      }
    }

    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("retry-after")).toBe("60");
    await expect(limited?.json()).resolves.toEqual({
      error: "Telemetry request limit exceeded.",
      retryAfterMs: 60_000,
    });
  });
});


it("uses a short recovery window without trusting supplied device IDs", async () => {
  for (let index = 0; index < 2; index++) {
    expect((await fetch(`${baseUrl}/short/device_${index}/telemetry`, { method: "POST" })).status).toBe(202);
  }
  const response = await fetch(`${baseUrl}/short/different_id/telemetry`, { method: "POST" });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("10");
  expect((await response.json()).retryAfterMs).toBe(10_000);
});

it("keeps telemetry available after the diagnostics IP pool is exhausted", async () => {
  // This checks separate admission pools, not wall-clock throughput. A busy
  // worker may otherwise cross the shared ten-second window during the loop.
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    let response: Response | undefined;
    for (let index = 0; index < 205; index++) response = await sendDiagnostics();
    expect(response?.status).toBe(429);
    expect((await sendTelemetry()).status).toBe(202);
  } finally { clock.mockRestore(); }
}, 15_000);
