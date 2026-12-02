import { describe, expect, it } from "vitest";
import { isAutomaticServicePaused, isPassengerBusSelectable } from "./passengerAvailability";
import { SIGNAL_LOST_MS } from "./liveBusFreshness";
const now = 1_000_000;
const fresh = { deviceState: "online", timestamp: now };
describe("new passenger bus selections", () => {
  it("accepts stationary fresh GPS without requiring movement or a direction", () => {
    expect(isPassengerBusSelectable(fresh, now)).toBe(true);
    expect(isPassengerBusSelectable({ ...fresh, timestamp: now - SIGNAL_LOST_MS }, now)).toBe(true);
  });
  it.each([undefined, { ...fresh, deviceState: "offline" }, { ...fresh, automaticServicePaused: true },
    // A bus without a ride carries the pause in the live feed only as its state (Bus01, 1 Dec 2026).
    { ...fresh, automaticServiceState: "paused" },
    { ...fresh, timestamp: now - SIGNAL_LOST_MS - 1 }, { ...fresh, timestamp: now + 10_001 },
    { ...fresh, timestamp: NaN }, { ...fresh, timestamp: now - 100_000, backendReceivedAt: now },
  ])("rejects unavailable telemetry while retaining the ride independently: %j", bus => {
    expect(isPassengerBusSelectable(bus, now)).toBe(false);
  });
  it("reads a pause from the flag or the paused state, and no other automatic service state", () => {
    expect(isAutomaticServicePaused({ automaticServicePaused: true })).toBe(true);
    expect(isAutomaticServicePaused({ automaticServiceState: "paused" })).toBe(true);
    for (const state of ["assignment_required", "awaiting_return", "setup_pending", undefined]) {
      expect(isAutomaticServicePaused({ automaticServiceState: state })).toBe(false);
      expect(isPassengerBusSelectable({ ...fresh, automaticServiceState: state }, now)).toBe(true);
    }
    expect(isAutomaticServicePaused(undefined)).toBe(false);
  });
});
