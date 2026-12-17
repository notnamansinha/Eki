import { beforeEach, describe, expect, it, vi } from "vitest";

// Capture what reaches Pino so the serialized details can be read back.
const records = vi.hoisted(() => [] as Array<{ level: string; args: unknown[] }>);
vi.mock("pino", () => {
  const create = () => new Proxy({}, {
    get: (_target, level: string) => (...args: unknown[]) => { records.push({ level, args }); },
  });
  return { default: Object.assign(create, { stdTimeFunctions: { isoTime: () => "" } }) };
});

import { TelemetryExecutionFailure } from "./executionDeadline";
import { logger } from "./logger";

/** The first serialized detail of the last record. */
function lastDetail(): Record<string, unknown> {
  const fields = records.at(-1)?.args[0] as { details: unknown[] };
  return fields.details[0] as Record<string, unknown>;
}

beforeEach(() => { records.length = 0; });

describe("logger robustness", () => {
  it("does not throw on circular objects", () => {
    const value: Record<string, unknown> = { name: "a" };
    value.self = value;
    expect(() => logger.error("circular", value)).not.toThrow();
  });

  it("does not throw on BigInt details", () => {
    expect(() => logger.info("timing", { elapsedNs: 5n })).not.toThrow();
    expect(() => logger.info("timing", 7n)).not.toThrow();
  });

  it("does not throw on an Error with a non-string message, name or stack", () => {
    const error = new Error("x");
    Object.assign(error as unknown as Record<string, unknown>, {
      message: { code: 14 },
      name: 42,
      stack: { frames: [] },
    });
    expect(() => logger.error("odd error", error)).not.toThrow();
  });

  it("does not throw on an object with a throwing getter", () => {
    const value = Object.defineProperty({}, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });
    expect(() => logger.warn("getter", value)).not.toThrow();
  });

  it("does not throw on symbols, functions or objects whose keys cannot be listed", () => {
    const hostile = new Proxy({}, {
      ownKeys() {
        throw new Error("ownKeys");
      },
    });
    expect(() => logger.debug("misc", Symbol("s"), () => undefined, hostile)).not.toThrow();
  });
});

describe("logger error causes", () => {
  it("keeps the cause of a wrapped telemetry failure", () => {
    const inner = new Error("Device credentials changed during verification; retry with the current registry.");
    logger.error("[Devices] HTTPS telemetry ingestion failed:", new TelemetryExecutionFailure("Telemetry service dependency failed.", false, inner));
    expect(lastDetail()).toMatchObject({
      type: "Error",
      message: "Telemetry service dependency failed.",
      cause: { type: "Error", message: "Device credentials changed during verification; retry with the current registry." },
    });
    expect((lastDetail().cause as { stack?: unknown }).stack).toEqual(expect.stringContaining("Device credentials changed"));
  });

  it("keeps a standard Error cause and a non-error cause, redacting sensitive keys", () => {
    logger.warn("wrapped", new Error("outer", { cause: new Error("inner", { cause: "root reason" }) }));
    expect(lastDetail()).toMatchObject({ message: "outer", cause: { message: "inner", cause: "root reason" } });
    logger.warn("wrapped", new Error("outer", { cause: { code: 14, token: "abc", lat: 23.1 } }));
    expect(lastDetail().cause).toEqual({ code: 14, token: "[REDACTED]", lat: "[REDACTED]" });
  });

  it("omits an absent cause and bounds circular and deep cause chains", () => {
    logger.error("plain", new Error("no cause"));
    expect(lastDetail()).not.toHaveProperty("cause");

    const first = new Error("first");
    const second = new Error("second", { cause: first });
    (first as Error & { cause?: unknown }).cause = second;
    expect(() => logger.error("cycle", first)).not.toThrow();
    expect(lastDetail()).toMatchObject({ message: "first", cause: { message: "second", cause: "[TRUNCATED]" } });

    const self = new Error("self");
    (self as Error & { cause?: unknown }).cause = self;
    logger.error("self", self);
    expect(lastDetail()).toMatchObject({ message: "self", cause: "[TRUNCATED]" });

    let deep: Error = new Error("level 0");
    for (let level = 1; level <= 20; level += 1) deep = new Error(`level ${level}`, { cause: deep });
    logger.error("deep", deep);
    expect(JSON.stringify(lastDetail())).toContain("[TRUNCATED]");
    expect(JSON.stringify(lastDetail())).not.toContain("level 10");
  });

  it("does not throw on a cause getter that throws", () => {
    const error = Object.defineProperty(new Error("outer"), "cause", { get() { throw new Error("getter"); } });
    expect(() => logger.error("getter cause", error)).not.toThrow();
    expect(lastDetail()).toMatchObject({ message: "outer", cause: "[UNREADABLE]" });
  });
});
