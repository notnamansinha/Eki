import { describe, expect, it } from "vitest";
import {
  abandonedRideThresholdMs,
  DEFAULT_RIDE_NO_PROGRESS_MS,
  latestRideProgress,
  latestSessionActivity,
  noProgressDecision,
  reconciliationDecision,
  rideNoProgressThresholdMs,
  timestampMillis,
} from "./abandonedRideReconciliationLogic";

describe("no-progress ride completion logic", () => {
  const HOUR = 60 * 60_000;
  const now = 1_800_000_000_000;
  const cutoff = now - 3 * HOUR;
  const activeRide = (stopTimes: number[], extra: Record<string, unknown> = {}) => ({
    status: "active", startTime: now - 10 * HOUR,
    stopsReached: Object.fromEntries(stopTimes.map((timestamp, index) => [`stop_${index}`, { stopId: `stop_${index}`, timestamp }])),
    ...extra,
  });

  it.each([
    [undefined, DEFAULT_RIDE_NO_PROGRESS_MS],
    ["", DEFAULT_RIDE_NO_PROGRESS_MS],
    ["0.5", DEFAULT_RIDE_NO_PROGRESS_MS],
    ["abc", DEFAULT_RIDE_NO_PROGRESS_MS],
    // Finite hours whose milliseconds overflow to Infinity.
    ["1e305", DEFAULT_RIDE_NO_PROGRESS_MS],
    ["1", HOUR],
    ["4", 4 * HOUR],
  ])("reads RIDE_NO_PROGRESS_HOURS %j as %d ms", (value, expected) => {
    expect(rideNoProgressThresholdMs(value)).toBe(expected);
  });

  it("dates progress from the newest stop record, else from activation", () => {
    expect(latestRideProgress(activeRide([now - 9 * HOUR, now - 5 * HOUR]))).toBe(now - 5 * HOUR);
    expect(latestRideProgress({ status: "active", startTime: now - 7 * HOUR })).toBe(now - 7 * HOUR);
    // Firestore timestamps from the trip engine count too.
    expect(latestRideProgress(activeRide([]))).toBe(now - 10 * HOUR);
    expect(latestRideProgress({ stopsReached: { a: { timestamp: { toMillis: () => now - HOUR } } } })).toBe(now - HOUR);
  });

  it("completes an active ride whose last stop is older than the threshold, however fresh its telemetry", () => {
    const live = { sessionId: "s1", tripState: "in_service", timestamp: now - 1000 };
    expect(noProgressDecision("s1", activeRide([now - 8 * HOUR, now - 4 * HOUR]), null, live, cutoff))
      .toEqual({ stalled: true, lastProgress: now - 4 * HOUR, reason: "stalled" });
  });

  it("keeps a ride that reached a stop inside the threshold", () => {
    expect(noProgressDecision("s1", activeRide([now - 2 * HOUR]), null, null, cutoff))
      .toMatchObject({ stalled: false, reason: "progressing" });
  });

  it.each(["pending", "armed", "completed", "interrupted"])("never completes a %s session", status => {
    expect(noProgressDecision("s1", activeRide([now - 8 * HOUR], { status }), null, null, cutoff))
      .toMatchObject({ stalled: false, reason: "not_active" });
  });

  it("leaves an active ride with no stop record to the abandoned-ride rule", () => {
    expect(noProgressDecision("s1", activeRide([]), null, null, cutoff))
      .toMatchObject({ stalled: false, reason: "no_stop_reached" });
  });

  it("leaves a ride that is confirming its terminal to the trip state engine", () => {
    const ride = activeRide([now - 8 * HOUR]);
    expect(noProgressDecision("s1", ride, null, { sessionId: "s1", tripState: "completed" }, cutoff).reason).toBe("completing");
    expect(noProgressDecision("s1", ride, { sessionId: "s1", tripState: "completed" }, null, cutoff).reason).toBe("completing");
    // Another session's terminal state on the same key says nothing about this ride.
    expect(noProgressDecision("s1", ride, null, { sessionId: "s2", tripState: "completed" }, cutoff).stalled).toBe(true);
  });

  it("does not complete a ride whose progress time cannot be read", () => {
    expect(noProgressDecision("s1", { status: "active", stopsReached: { a: { stopId: "a" } } }, null, null, cutoff))
      .toMatchObject({ stalled: false, reason: "unknown_progress" });
  });
});

describe("abandoned ride reconciliation logic", () => {
  const cutoff = 1_800_000_000_000;
  it("preserves an undeparted automatic return across an overnight power-off", () => {
    expect(reconciliationDecision("return", {
      status: "armed", automaticTurnaround: true, armedAt: cutoff - 60_000,
    }, { sessionId: "return", tripState: "pre_departure", hasDepartedOrigin: false, updatedAt: cutoff - 60_000 },
    { sessionId: "return", tripState: "pre_departure", timestamp: cutoff - 60_000 }, cutoff))
      .toMatchObject({ stale: false, reason: "ready" });
  });
  it.each(["manual", "departed"])("still retires stale %s sessions", mode => {
    expect(reconciliationDecision("return", {
      status: mode === "departed" ? "active" : "armed", automaticTurnaround: mode !== "manual", armedAt: cutoff - 60_000,
    }, { sessionId: "return", tripState: mode === "departed" ? "in_service" : "pre_departure",
      hasDepartedOrigin: mode === "departed", updatedAt: cutoff - 60_000 }, null, cutoff).stale).toBe(true);
  });

  it("keeps an unused automatic return for a day, unless its bus already made the trip", () => {
    const now = cutoff + 12 * 60 * 60_000;
    const after = (hours: number, returnAlreadyMade?: boolean) => {
      const old = now - hours * 60 * 60_000;
      return reconciliationDecision("return", { status: "armed", automaticTurnaround: true, armedAt: old },
        { sessionId: "return", tripState: "pre_departure", hasDepartedOrigin: false, updatedAt: old }, null, cutoff, now, returnAlreadyMade).stale;
    };
    expect([13, 23, 24, 25].map(hours => after(hours))).toEqual([false, false, true, true]);
    expect([11, 12, 13, 23].map(hours => after(hours, true))).toEqual([false, true, true, true]);
  });
  it("does not take the server marking a silent tracker offline for activity", () => {
    const now = cutoff + 12 * 60 * 60_000, silent = cutoff - 60_000;
    const live = { sessionId: "s", timestamp: silent, receivedAt: silent, lifecycleUpdatedAt: now - 1_000 };
    const decide = (node: Record<string, unknown>) => reconciliationDecision("s", { status: "armed", armedAt: silent },
      { sessionId: "s", updatedAt: silent }, node, cutoff, now);
    expect(decide({ ...live, deviceState: "offline" })).toMatchObject({ stale: true, lastActivity: silent });
    expect(decide({ ...live, deviceState: "online" }).stale).toBe(false);
    // A node with no fix at all has only its lifecycle time.
    expect(decide({ sessionId: "s", deviceState: "offline", lifecycleUpdatedAt: now - 1_000 }).stale).toBe(false);
  });
  it.each([24, 48, 168])("retires an unused automatic return after %s hours", hours => {
    const now = cutoff + 12 * 60 * 60_000;
    const old = now - hours * 60 * 60_000;
    expect(reconciliationDecision("return", {
      status: "armed", automaticTurnaround: true, armedAt: old,
    }, { sessionId: "return", tripState: "pre_departure", hasDepartedOrigin: false, updatedAt: old },
    null, cutoff)).toMatchObject({ stale: true, lastActivity: old, reason: "stale" });
  });
  it("keeps a return with recent real activity and honors a longer configured threshold", () => {
    const now = cutoff + 12 * 60 * 60_000, old = now - 48 * 60 * 60_000;
    const session = { status: "armed", automaticTurnaround: true, armedAt: old };
    const active = { sessionId: "return", tripState: "pre_departure", hasDepartedOrigin: false, updatedAt: old };
    expect(reconciliationDecision("return", session, active,
      { sessionId: "return", tripState: "pre_departure", timestamp: now - 1000 }, cutoff, now).stale).toBe(false);
    expect(reconciliationDecision("return", session, active, null, now - 72 * 60 * 60_000, now).stale).toBe(false);
    expect(reconciliationDecision("return", session,
      { ...active, updatedAt: undefined }, null, cutoff, now).reason).toBe("unknown_activity");
  });

  it("normalizes legacy and Firestore timestamps", () => {
    expect(timestampMillis(1_750_000_000)).toBe(1_750_000_000_000);
    expect(timestampMillis({ seconds: 1_750_000_000, nanoseconds: 500_000_000 }))
      .toBe(1_750_000_000_500);
    expect(timestampMillis({ toMillis: () => 1_750_000_000_123 }))
      .toBe(1_750_000_000_123);
  });

  it("uses the latest session event as the interruption time", () => {
    expect(latestSessionActivity({
      status: "active",
      startTime: 1_700_000_000_000,
      stopsReached: {
        0: { timestamp: 1_710_000_000_000 },
        1: { timestamp: { toMillis: () => 1_720_000_000_000 } },
      },
      passengers: { user: { joinedAt: 1_715_000_000_000 } },
    })).toBe(1_720_000_000_000);
  });

  it("reconciles a stale session and matching stale lifecycle records", () => {
    expect(reconciliationDecision(
      "session-a",
      { status: "active", startTime: cutoff - 20_000 },
      { sessionId: "session-a", updatedAt: cutoff - 10_000 },
      { sessionId: "session-a", timestamp: cutoff - 5_000 },
      cutoff,
    )).toEqual({ stale: true, lastActivity: cutoff - 5_000, reason: "stale" });
  });

  it("protects sessions with recent canonical or live activity", () => {
    expect(reconciliationDecision(
      "session-a",
      { status: "armed", armedAt: cutoff - 20_000 },
      { sessionId: "session-a", updatedAt: cutoff + 1 },
      null,
      cutoff,
    ).reason).toBe("recent");
    expect(reconciliationDecision(
      "session-a",
      { status: "active", startTime: cutoff - 20_000 },
      null,
      { sessionId: "session-a", timestamp: cutoff + 1 },
      cutoff,
    ).reason).toBe("recent");
  });

  it("fails closed for matching lifecycle records with unknown activity", () => {
    expect(reconciliationDecision(
      "session-a",
      { status: "active", startTime: cutoff - 20_000 },
      { sessionId: "session-a" },
      null,
      cutoff,
    ).reason).toBe("unknown_activity");
  });

  it("ignores lifecycle records belonging to a newer session", () => {
    expect(reconciliationDecision(
      "session-a",
      { status: "active", startTime: cutoff - 20_000 },
      { sessionId: "session-b", updatedAt: cutoff + 1 },
      { sessionId: "session-b", timestamp: cutoff + 1 },
      cutoff,
    ).stale).toBe(true);
  });

  it("dates a ride that woke from a long silence by the fix before the silence, not by the waking fix", () => {
    const woken = { sessionId: "session-a", timestamp: cutoff + 13 * 3_600_000, receivedAt: cutoff + 13 * 3_600_000,
      lifecycleUpdatedAt: cutoff + 13 * 3_600_000, rideSilence: { sessionId: "session-a", since: cutoff - 1_000 } };
    expect(reconciliationDecision("session-a", { status: "active", startTime: cutoff - 20_000 },
      { sessionId: "session-a", updatedAt: cutoff - 10_000 }, woken, cutoff))
      .toEqual({ stale: true, lastActivity: cutoff - 1_000, reason: "stale" });
    // A mark from an earlier session on a reused node is not this ride's evidence.
    expect(reconciliationDecision("session-a", { status: "active", startTime: cutoff - 20_000 }, null,
      { ...woken, rideSilence: { sessionId: "older", since: cutoff - 1_000 } }, cutoff).reason).toBe("recent");
  });

  it("reads the configured abandoned-ride threshold with a one-hour floor", () => {
    expect(abandonedRideThresholdMs("13")).toBe(13 * 3_600_000);
    expect(abandonedRideThresholdMs("0.5")).toBe(12 * 3_600_000);
    expect(abandonedRideThresholdMs(undefined)).toBe(12 * 3_600_000);
    expect(abandonedRideThresholdMs("1e305")).toBe(12 * 3_600_000);
  });
});
