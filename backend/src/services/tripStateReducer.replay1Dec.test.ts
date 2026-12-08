import { describe, expect, it } from "vitest";
import { reduceTripState, type TripStateResult } from "./tripStateReducer";

// Part of #656. APPROXIMATION: the raw 1 Dec 2026 route_02 fixes are not in the
// repository (they live in the staging RTDB export), so this replays synthetic
// 1 Hz fixes built from the closest approaches recorded in issue #656:
//   Thaltej 43.3 m (stopped), Gota 31 m (stopped), Jagatpur 26.6 m (moving),
//   Godrej Garden 28.6 m (moving).
// Stop spacing, speed and which kerb the bus was on are assumed, so the bus is
// driven past on both sides of the pin. It checks the reducer's rules against
// those distances; it does not prove what the live data would do.
const at = (north: number, east = 0) => ({
  lat: 23 + north / 6_371_000 * 180 / Math.PI,
  lng: 72 + east / (6_371_000 * Math.cos(23 * Math.PI / 180)) * 180 / Math.PI,
});

const NAMES = ["Gate-12", "Thaltej", "Gota", "Jagatpur", "Godrej Garden", "Sidharth Icon"];
const NORTHS = [0, 500, 1000, 1500, 2000, 2500];
const stops = NORTHS.map(n => at(n));
// Closest approach (m) of the bus lane to each pin; the origin and last stop use 3 m.
const APPROACH = [3, 43.3, 31, 26.6, 28.6, 3];
// Stopped at the closest point (as logged for Thaltej and Gota), moving otherwise.
const STOPPED = [false, true, true, false, false, false];

function replay(side: 1 | -1) {
  const credited = new Map<number, { at: number; observed: boolean }>();
  let ride: Pick<TripStateResult, "tripState" | "currentStopIndex" | "hasDepartedOrigin" | "terminalArrival" | "gnssGapSince" | "gnssGapUntil" | "gnssGapHiddenThrough"> =
    { tripState: "in_service", currentStopIndex: 0, hasDepartedOrigin: false };
  let previous: { lat: number; lng: number; timestamp: number; motionState: "moving" | "stopped" } | undefined;
  let t = 1_000_000;
  // Lane offset (east) follows the nearest stop's approach distance with a smooth blend.
  const lane = (north: number) => {
    let best = 0;
    NORTHS.forEach((n, i) => { if (Math.abs(north - n) < Math.abs(north - NORTHS[best])) best = i; });
    const d = Math.abs(north - NORTHS[best]);
    const blend = Math.max(0, 1 - d / 120);
    return side * (3 + (APPROACH[best] - 3) * blend);
  };
  for (let north = 0; north <= 2560; north += 8) {
    const nearest = NORTHS.findIndex(n => Math.abs(north - n) < 4);
    const dwell = nearest >= 0 && STOPPED[nearest] ? 6 : 1;
    for (let k = 0; k < dwell; k++) {
      const motionState = dwell > 1 ? "stopped" as const : "moving" as const;
      const position = at(north, lane(north));
      t += 1000;
      const result = reduceTripState({ ...position, previousPosition: previous && { ...previous, gpsHdop: 1 },
        motionState, gpsHdop: 1, speed: motionState === "moving" ? 30 : 0, timestamp: t, now: t, stops,
        currentTripState: ride.tripState as "in_service", currentStopIndex: ride.currentStopIndex,
        hasDepartedOrigin: ride.hasDepartedOrigin, terminalArrival: ride.terminalArrival,
        gnssGapSince: ride.gnssGapSince, gnssGapUntil: ride.gnssGapUntil, gnssGapHiddenThrough: ride.gnssGapHiddenThrough });
      for (let i = ride.currentStopIndex; i < result.currentStopIndex; i++) {
        if (!credited.has(i)) credited.set(i, { at: north, observed: !(result.unobservedStopIndices ?? []).includes(i) });
      }
      ride = result;
      previous = { ...position, timestamp: t, motionState };
    }
  }
  return { credited, ride };
}

describe("1 Dec 2026 route_02 replay (approximated from #656 closest approaches)", () => {
  for (const side of [1, -1] as const) {
    describe(`bus on the ${side === 1 ? "offside (east)" : "near-side (west)"} of the pins`, () => {
      const { credited, ride } = replay(side);
      it.each([1, 2, 3, 4])("credits %i (%s) automatically without a manual mark", index => {
        expect(credited.has(index), `${NAMES[index]} (${APPROACH[index]} m) was not credited`).toBe(true);
      });
      it("never credits a stop out of order", () => {
        const order = [...credited.keys()];
        expect(order).toEqual([...order].sort((a, b) => a - b));
      });
      it("ends past Godrej Garden, heading for the next stop", () => {
        expect(ride.currentStopIndex).toBeGreaterThanOrEqual(5);
      });
    });
  }

  it("records how each stop was credited (observed inside 40 m vs driven past)", () => {
    const summary = [1, -1].map(side => [...replay(side as 1 | -1).credited.entries()]
      .map(([i, v]) => `${NAMES[i]}:${v.observed ? "observed" : "drive-past"}`).join(","));
    // Thaltej (43.3 m) is outside the 40 m radius, so it can only be a drive-past credit.
    for (const line of summary) expect(line).toContain("Thaltej:drive-past");
  });
});
