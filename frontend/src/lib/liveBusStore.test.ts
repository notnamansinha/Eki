import { describe, expect, it } from "vitest";
import { BUS_EXPIRY_MS, SILENT_RIDE_RETENTION_MS } from "./liveBusFreshness";
import { filterActiveBusEntries } from "./activeBusEntries";
import {
  millisecondsUntilNextPrune,
  pruneExpiredLiveBuses,
  type LiveBusSnapshot,
} from "./liveBusSnapshot";

describe("live bus snapshot expiry", () => {
  const now = 2_000_000_000_000;
  const recentAgeMs = BUS_EXPIRY_MS / 4;
  const olderFreshAgeMs = BUS_EXPIRY_MS / 2;

  it("preserves a snapshot when every entry is fresh", () => {
    const snapshot: LiveBusSnapshot = {
      fresh: { timestamp: now - recentAgeMs },
    };

    expect(pruneExpiredLiveBuses(snapshot, now)).toBe(snapshot);
  });

  it("removes expired and malformed entries", () => {
    const snapshot: LiveBusSnapshot = {
      fresh: { timestamp: now - recentAgeMs },
      expired: { timestamp: now - BUS_EXPIRY_MS },
      missing: {},
    };

    expect(pruneExpiredLiveBuses(snapshot, now)).toEqual({
      fresh: { timestamp: now - recentAgeMs },
    });
  });

  it("keeps a future-looking entry and schedules no immediate prune for it", () => {
    // A lagging viewer clock makes a fresh server receipt look like the
    // future; the passenger normalizers hide it, but the store must not
    // delete it 1 ms after every delivery.
    const snapshot: LiveBusSnapshot = { future: { timestamp: now + 15_000 } };

    expect(pruneExpiredLiveBuses(snapshot, now)).toBe(snapshot);
    expect(millisecondsUntilNextPrune(snapshot, now)).toBe(15_000 + BUS_EXPIRY_MS);
    expect(pruneExpiredLiveBuses(snapshot, now + 15_000 + BUS_EXPIRY_MS)).toEqual({});
  });

  const silentRide = (ageMs: number, extra: Record<string, unknown> = {}) => ({
    timestamp: now - ageMs, status: "active", sessionId: "session_1", tripState: "in_service", direction: "forward",
    deviceState: "offline", ...extra,
  });

  it("keeps a ride in service through a tracker outage and drops it 90 minutes after its last fix", () => {
    expect(SILENT_RIDE_RETENTION_MS).toBe(90 * 60_000);
    const minute = (age: number) => ({ ride: silentRide(age * 60_000) });
    for (const age of [5, 45, 89]) {
      expect(pruneExpiredLiveBuses(minute(age), now)).toEqual(minute(age));
      expect(millisecondsUntilNextPrune(minute(age), now)).toBe((90 - age) * 60_000);
    }
    expect(pruneExpiredLiveBuses(minute(90), now)).toEqual({});
    expect(millisecondsUntilNextPrune(minute(90), now)).toBe(0);
  });

  it.each([
    ["awaiting departure", { tripState: "pre_departure" }],
    ["with its direction pending", { directionState: "pending" }],
    ["without a direction", { direction: undefined }],
    ["paused", { automaticServicePaused: true }],
    ["without a session", { sessionId: undefined }],
    ["that ended", { status: "offline" }],
  ])("still expires a silent ride %s with its telemetry", (_case, change) => {
    expect(pruneExpiredLiveBuses({ bus: silentRide(BUS_EXPIRY_MS, change) }, now)).toEqual({});
    expect(millisecondsUntilNextPrune({ bus: silentRide(BUS_EXPIRY_MS, change) }, now)).toBe(0);
    expect(millisecondsUntilNextPrune({ bus: silentRide(BUS_EXPIRY_MS - 1, change) }, now)).toBe(1);
  });

  it("drops a completed ride at once, however recent its last fix", () => {
    expect(pruneExpiredLiveBuses({ bus: silentRide(0, { tripState: "completed" }) }, now)).toEqual({});
  });

  // The store re-arms a timer from millisecondsUntilNextPrune: if it said "now"
  // for an entry pruning keeps, that timer would fire every millisecond.
  it("never asks for an immediate prune that removes nothing", () => {
    const changes: Record<string, unknown>[] = [{}, { tripState: "pre_departure" }, { directionState: "pending" },
      { deviceState: "online" }, { timestamp: undefined }, { timestamp: NaN }, { status: "offline" }, { tripState: "completed" }];
    for (const change of changes) {
      for (const age of [-15_000, 0, BUS_EXPIRY_MS - 1, BUS_EXPIRY_MS, BUS_EXPIRY_MS + 1,
        SILENT_RIDE_RETENTION_MS - 1, SILENT_RIDE_RETENTION_MS, SILENT_RIDE_RETENTION_MS + 1]) {
        const snapshot = { bus: silentRide(age, change) };
        const removed = pruneExpiredLiveBuses(snapshot, now) !== snapshot;
        expect([change, age, millisecondsUntilNextPrune(snapshot, now) === 0]).toEqual([change, age, removed]);
      }
    }
  });

  it("expires a stale device and a stale ride that never got a direction, like an offline device", () => {
    const snapshot: LiveBusSnapshot = {
      active: {
        timestamp: now - BUS_EXPIRY_MS,
        status: "active",
        sessionId: "session_1",
        tripState: "in_service",
      },
      staleDeviceOnly: {
        timestamp: now - BUS_EXPIRY_MS,
        status: "offline",
        tripState: "pre_departure",
      },
    };

    expect(pruneExpiredLiveBuses(snapshot, now)).toEqual({});
    expect(millisecondsUntilNextPrune(snapshot, now)).toBe(0);
  });

  it("does not retain a stale active ride without a non-empty session", () => {
    const snapshot: LiveBusSnapshot = {
      emptySession: {
        busId: "bus_1",
        timestamp: now - BUS_EXPIRY_MS,
        status: "active",
        sessionId: "",
        tripState: "in_service",
      },
    };

    expect(pruneExpiredLiveBuses(snapshot, now)).toEqual({});
    expect(millisecondsUntilNextPrune(snapshot, now)).toBe(0);
    expect(filterActiveBusEntries(snapshot, now)).toEqual([]);
  });

  it("removes a completed ride immediately even if its final fix is fresh", () => {
    const snapshot: LiveBusSnapshot = {
      completed: {
        timestamp: now - recentAgeMs,
        status: "active",
        sessionId: "session_1",
        tripState: "completed",
      },
    };

    expect(pruneExpiredLiveBuses(snapshot, now)).toEqual({});
    expect(millisecondsUntilNextPrune(snapshot, now)).toBe(0);
  });

  it("schedules one expiry at the earliest deadline, rides included", () => {
    const snapshot: LiveBusSnapshot = {
      later: { timestamp: now - recentAgeMs },
      earlier: {
        timestamp: now - olderFreshAgeMs,
        status: "active",
        sessionId: "session_1",
        tripState: "in_service",
      },
    };

    expect(millisecondsUntilNextPrune(snapshot, now)).toBe(
      BUS_EXPIRY_MS - olderFreshAgeMs,
    );
    const deadline = now + BUS_EXPIRY_MS - olderFreshAgeMs;
    expect(pruneExpiredLiveBuses(snapshot, deadline - 1)).toBe(snapshot);
    expect(pruneExpiredLiveBuses(snapshot, deadline)).toEqual({ later: snapshot.later });
  });

  it("prunes malformed inactive entries without polling", () => {
    expect(millisecondsUntilNextPrune({ malformed: {} }, now)).toBe(0);
  });
  it("uses accepted server receipt for pruning and its exact expiry deadline", () => {
    // A receipt pairs with a sample up to 10 s older (BX-12).
    const bus = { timestamp: now - BUS_EXPIRY_MS - 1, backendReceivedAt: now - BUS_EXPIRY_MS + 9_999 };
    expect(pruneExpiredLiveBuses({ bus }, now)).toEqual({ bus });
    expect(millisecondsUntilNextPrune({ bus }, now)).toBe(9_999);
    expect(pruneExpiredLiveBuses({ bus }, now + 9_999)).toEqual({});
  });
});
