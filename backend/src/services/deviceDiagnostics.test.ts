import { describe, expect, it } from "vitest";
import { ingestDeviceDiagnostics, parseDeviceDiagnosticsValue } from "./deviceDiagnostics";

function validDiagnostics() {
  return {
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
  };
}

describe("device diagnostics payload", () => {
  it("rejects an invalid document ID before credential or database access", async () => {
    await expect(ingestDeviceDiagnostics("bad/path", "secret", validDiagnostics()))
      .resolves.toBe("credentials");
  });
  it("accepts complete no-fix and last-response evidence while retaining legacy compatibility", () => {
    const payload = { ...validDiagnostics(), gnssFixAvailable: false, gnssNoFixMs: 300000, lastTelemetryResponseCode: 400 };
    expect(parseDeviceDiagnosticsValue(payload)).toEqual({ ok: true, value: payload });
    expect(parseDeviceDiagnosticsValue({ ...payload, gnssFixAvailable: true })).toEqual({ ok: false });
    expect(parseDeviceDiagnosticsValue({ ...payload, gnssNoFixMs: -1 })).toEqual({ ok: false });
    expect(parseDeviceDiagnosticsValue({ ...validDiagnostics(), gnssFixAvailable: false })).toEqual({ ok: false });
    expect(parseDeviceDiagnosticsValue({ ...payload, secret: "no" })).toEqual({ ok: false });
  });
  it("accepts the closed bounded firmware health contract", () => {
    expect(parseDeviceDiagnosticsValue(validDiagnostics())).toEqual({
      ok: true,
      value: validDiagnostics(),
    });
  });

  describe("outage evidence", () => {
    const connected = () => ({ ...validDiagnostics(), gnssFixAvailable: true, gnssNoFixMs: 0, lastTelemetryResponseCode: 202 });
    const outage = () => ({ ...connected(), resetReason: "power-on", wifiDownMs: 59_000, noInternetMs: 3_890_000, wifiRejoins: 21, uplinkRestarts: 3 });

    it("accepts the outage fields on top of the connection fields", () => {
      expect(parseDeviceDiagnosticsValue(outage())).toEqual({ ok: true, value: outage() });
    });

    it.each(["resetReason", "wifiDownMs", "noInternetMs", "wifiRejoins", "uplinkRestarts"])("rejects a report without %s", field => {
      const partial: Record<string, unknown> = outage();
      delete partial[field];
      expect(parseDeviceDiagnosticsValue(partial)).toEqual({ ok: false });
    });

    it("rejects outage fields without the connection fields", () => {
      const rest: Record<string, unknown> = outage();
      for (const field of ["gnssFixAvailable", "gnssNoFixMs", "lastTelemetryResponseCode"]) delete rest[field];
      expect(parseDeviceDiagnosticsValue(rest)).toEqual({ ok: false });
    });

    it.each([
      ["resetReason", "<script>"], ["resetReason", "x".repeat(33)], ["resetReason", 1], ["resetReason", ""],
      ["wifiDownMs", -1], ["wifiDownMs", 0x1_0000_0000], ["noInternetMs", 1.5], ["noInternetMs", "1"],
      ["wifiRejoins", 0x1_0000], ["uplinkRestarts", null],
    ])("rejects %s = %j", (field, value) => {
      expect(parseDeviceDiagnosticsValue({ ...outage(), [field]: value })).toEqual({ ok: false });
    });

    it("rejects an unknown field that replaces a required one", () => {
      const swapped: Record<string, unknown> = { ...outage(), deviceSecret: "no" };
      delete swapped.uplinkRestarts;
      expect(parseDeviceDiagnosticsValue(swapped)).toEqual({ ok: false });
    });

    it("keeps every reset reason the firmware can name", async () => {
      const { readFileSync } = await import("node:fs");
      const header = readFileSync(new URL("../../../hardware/include/reset_stats.h", import.meta.url), "utf8");
      const names = [...header.matchAll(/return "([^"]+)";/g)].map(match => match[1]);
      expect(names.length).toBeGreaterThan(10);
      for (const resetReason of names) {
        expect(parseDeviceDiagnosticsValue({ ...outage(), resetReason }), resetReason).toMatchObject({ ok: true });
      }
    });
  });

  it("rejects unknown fields and unsafe values", () => {
    expect(parseDeviceDiagnosticsValue({
      ...validDiagnostics(),
      deviceSecret: "must-never-be-accepted",
    })).toEqual({ ok: false });
    expect(parseDeviceDiagnosticsValue({
      ...validDiagnostics(),
      rssiDbm: 20,
    })).toEqual({ ok: false });
    expect(parseDeviceDiagnosticsValue({
      ...validDiagnostics(),
      fault: "arbitrary",
    })).toEqual({ ok: false });
    expect(parseDeviceDiagnosticsValue({
      ...validDiagnostics(),
      fault: "wifi-recovery",
    })).toEqual({ ok: false });
  });
});
