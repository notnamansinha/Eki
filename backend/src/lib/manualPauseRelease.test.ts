import { describe, expect, it } from "vitest";
import {
  MANUAL_END_EARLY_PAUSE_REASON, MANUAL_PAUSE_MAX_AGE_MS, MANUAL_PAUSE_MAX_HOLD_MS, MANUAL_PAUSE_RELEASE_RADIUS_M,
  decideManualPauseRelease, manualPauseState,
} from "./manualPauseRelease";

const first = { lat: 23.0, lng: 72.0 };
// About 55 m per 0.0005 degrees of latitude.
const near = { lat: 23.0005, lng: 72.0 };
const far = { lat: 23.01, lng: 72.0 };

describe("manualPauseState", () => {
  it("only recognises a pause set by End ride early", () => {
    expect(manualPauseState(null)).toBeNull();
    expect(manualPauseState({ automaticServicePaused: true })).toBeNull();
    expect(manualPauseState({ automaticServicePaused: false, automaticPauseReason: MANUAL_END_EARLY_PAUSE_REASON })).toBeNull();
    expect(manualPauseState({ automaticServicePaused: true, automaticPauseReason: MANUAL_END_EARLY_PAUSE_REASON, automaticPausedAt: 5, automaticPauseDeparted: true }))
      .toEqual({ departed: true, pausedAt: 5 });
    expect(manualPauseState({ automaticServicePaused: true, automaticPauseReason: MANUAL_END_EARLY_PAUSE_REASON }))
      .toEqual({ departed: false, pausedAt: null });
  });
});

describe("decideManualPauseRelease", () => {
  it("uses a 100 m radius", () => expect(MANUAL_PAUSE_RELEASE_RADIUS_M).toBe(100));
  it("holds while the bus is away and remembers that it left", () => {
    expect(decideManualPauseRelease({ departed: false, pausedAt: 1 }, far, first, 2)).toBe("mark_departed");
    expect(decideManualPauseRelease({ departed: true, pausedAt: 1 }, far, first, 2)).toBe("hold");
  });
  it("releases when the bus is back at the first stop after leaving", () => {
    expect(decideManualPauseRelease({ departed: true, pausedAt: 1 }, near, first, 2)).toBe("release");
  });
  it("does not release at once for a bus that ended the ride at the first stop", () => {
    expect(decideManualPauseRelease({ departed: false, pausedAt: 1_000 }, near, first, 2_000)).toBe("hold");
  });
  it("releases a bus parked at the first stop after the hold time, so it is never stranded", () => {
    expect(decideManualPauseRelease({ departed: false, pausedAt: 1_000 }, near, first, 1_000 + MANUAL_PAUSE_MAX_HOLD_MS)).toBe("release");
  });
  // Long enough to keep the bus hidden for the rest of its day, shorter than the gap to its next service on the same route.
  it("expires after 12 hours wherever the bus is, so the next day's service never starts paused", () => {
    expect(MANUAL_PAUSE_MAX_AGE_MS).toBe(12 * 60 * 60_000);
    for (const departed of [true, false]) {
      expect(decideManualPauseRelease({ departed, pausedAt: 1_000 }, far, first, 1_000 + MANUAL_PAUSE_MAX_AGE_MS)).toBe("release");
      expect(decideManualPauseRelease({ departed, pausedAt: 1_000 }, far, first, 999 + MANUAL_PAUSE_MAX_AGE_MS)).toBe(departed ? "hold" : "mark_departed");
    }
    // Without a pause time there is no age: only the first stop releases it.
    expect(decideManualPauseRelease({ departed: true, pausedAt: null }, far, first, 10 * MANUAL_PAUSE_MAX_AGE_MS)).toBe("hold");
  });
  // Yesterday's leftover ride ended at 10:00 on a day without a morning service: the pause must not outlast that morning.
  it("ends when the route's next service window begins, wherever the bus is", () => {
    const hour = 60 * 60_000, pausedAt = 10 * hour, windowStart = 12 * hour;
    for (const departed of [true, false]) {
      expect(decideManualPauseRelease({ departed, pausedAt }, far, first, 17 * hour, windowStart)).toBe("release");
      // A ride ended during the window stays paused for the rest of it.
      expect(decideManualPauseRelease({ departed, pausedAt: 16 * hour }, far, first, 17 * hour, windowStart)).toBe(departed ? "hold" : "mark_departed");
      expect(decideManualPauseRelease({ departed, pausedAt: null }, far, first, 17 * hour, windowStart)).toBe(departed ? "hold" : "mark_departed");
    }
  });
  it("holds on an invalid position", () => {
    expect(decideManualPauseRelease({ departed: true, pausedAt: 1 }, { lat: NaN, lng: 0 }, first, 2)).toBe("hold");
  });
});
