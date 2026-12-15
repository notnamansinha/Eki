import { afterEach, describe, expect, it, vi } from "vitest";
import { setServerTimeOffset } from "./serverClock";
import {
  SIGNAL_LOST_MS,
  isLiveBusSignalLost,
  isLiveBusTimestamp,
  liveBusFreshnessTimestamp,
} from "./liveBusFreshness";
import { liveBusHealth } from "./liveBusHealth";

describe("live bus freshness", () => {
  it("uses the same default five-minute expiry in local and deployed builds", async () => {
    // Isolated from a developer's local override; the default is what ships.
    vi.stubEnv("NEXT_PUBLIC_BUS_EXPIRY_MS", "");
    vi.resetModules();
    try { expect((await import("./liveBusFreshness")).BUS_EXPIRY_MS).toBe(300000); }
    finally { vi.unstubAllEnvs(); }
  });
  const now = 1_800_000_000_000;

  it("uses the shared signal-loss threshold", () => {
    expect(isLiveBusSignalLost(now - SIGNAL_LOST_MS, now)).toBe(false);
    expect(isLiveBusSignalLost(now - SIGNAL_LOST_MS - 1, now)).toBe(true);
  });

  it("treats missing, invalid, and excessive future timestamps as lost", () => {
    expect(isLiveBusSignalLost(undefined, now)).toBe(true);
    expect(isLiveBusSignalLost(Number.NaN, now)).toBe(true);
    expect(isLiveBusSignalLost(now + 10_001, now)).toBe(true);
  });

  it("keeps the allowed clock-skew window live", () => {
    expect(isLiveBusTimestamp(now + 10_000, now)).toBe(true);
    expect(isLiveBusSignalLost(now + 10_000, now)).toBe(false);
  });
});

it("uses receipt time for accepted clock skew without refreshing genuinely old samples", () => {
  expect(liveBusFreshnessTimestamp({ timestamp: 91000, backendReceivedAt: 100000 })).toBe(100000);
  expect(liveBusFreshnessTimestamp({ timestamp: 1000, backendReceivedAt: 100000 })).toBe(1000);
  expect(liveBusFreshnessTimestamp({ timestamp: 100000 })).toBe(100000);
});

// BX-12, 14 Dec 2026 ride: a fix sent after an 18 s uplink stall reached the
// backend 19.3 s after its sample and showed as "Live · updated just now".
it("ages a fix that arrived more than 10 s late from its sample time", () => {
  expect(liveBusFreshnessTimestamp({ timestamp: 80_000, backendReceivedAt: 100_000 })).toBe(80_000);
  expect(liveBusHealth({ timestamp: 80_000, backendReceivedAt: 100_000, deviceState: "online", motionState: "moving" }, 100_000).state).toBe("delayed");
  // Uplink slack up to 10 s still counts from the receipt.
  expect(liveBusFreshnessTimestamp({ timestamp: 90_000, backendReceivedAt: 100_000 })).toBe(100_000);
  expect(liveBusFreshnessTimestamp({ timestamp: 89_999, backendReceivedAt: 100_000 })).toBe(89_999);
  expect(liveBusFreshnessTimestamp({ timestamp: 110_000, backendReceivedAt: 100_000 })).toBe(100_000);
  expect(liveBusFreshnessTimestamp({ timestamp: 110_001, backendReceivedAt: 100_000 })).toBe(110_001);
});

describe("viewer clock skew", () => {
  const serverTime = Date.parse("2026-10-27T06:00:00Z");
  // A fix the backend received this very second (server clock).
  const fresh = { timestamp: serverTime - 1_000, backendReceivedAt: serverTime };
  afterEach(() => { setServerTimeOffset(0); vi.useRealTimers(); });

  it.each([
    ["15 s slow", -15_000],
    ["2 min fast", 120_000],
  ])("keeps a just-received fix live on the server timeline when the viewer clock is %s", (_label, skew) => {
    vi.useFakeTimers(); vi.setSystemTime(serverTime + skew);
    setServerTimeOffset(-skew);
    // Admin Live Ops: servicePresentation and liveEntries use these defaults.
    expect(isLiveBusTimestamp(liveBusFreshnessTimestamp(fresh))).toBe(true);
    expect(isLiveBusSignalLost(liveBusFreshnessTimestamp(fresh))).toBe(false);
  });
});
