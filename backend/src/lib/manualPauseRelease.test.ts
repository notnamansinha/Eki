import { describe, expect, it } from "vitest";
import {
  MANUAL_END_EARLY_PAUSE_REASON, MANUAL_PAUSE_MAX_HOLD_MS, MANUAL_PAUSE_RELEASE_RADIUS_M,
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
  it("holds on an invalid position", () => {
    expect(decideManualPauseRelease({ departed: true, pausedAt: 1 }, { lat: NaN, lng: 0 }, first, 2)).toBe("hold");
  });
});
