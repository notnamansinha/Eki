import { describe, expect, it } from "vitest";
import { reduceTripState, STOP_ARRIVAL_GEOFENCE_M, type TripStateResult } from "./tripStateReducer";

// Part of #656. APPROXIMATION: the raw 1 Dec 2026 route_02 fixes are not in the
// repository (they live in the staging RTDB export), so this replays synthetic
// 1 Hz fixes built from the closest approaches recorded in issue #656:
//   Thaltej 43.3 m (stopped), Gota 31 m (stopped), Jagatpur 26.6 m (moving),
//   Godrej Garden 28.6 m (moving).
// Stop spacing, speed and which kerb the pins were on are assumed, so the bus is
// driven past with the pins on either kerb. It checks the reducer's rules against
// those distances; it does not prove what the live data would do.
const at = (north: number, east = 0) => ({
  lat: 23 + north / 6_371_000 * 180 / Math.PI,
  lng: 72 + east / (6_371_000 * Math.cos(23 * Math.PI / 180)) * 180 / Math.PI,
});

const NAMES = ["Gate-12", "Thaltej", "Gota", "Jagatpur", "Godrej Garden", "Sidharth Icon"];
// One fix every 8 m (about 29 km/h at 1 Hz). Every pin is a multiple of that, so
// a fix lands abeam each pin and the stopped stops really dwell there.
const STEP_M = 8;
const NORTHS = [0, 504, 1000, 1504, 2000, 2504];
const END_M = 2560;
const GRID = Array.from({ length: END_M / STEP_M + 1 }, (_, i) => i * STEP_M);
const stops = NORTHS.map(n => at(n));
// Closest approach (m) of the bus lane to each pin; the origin and last stop use 3 m.
const APPROACH = [3, 43.3, 31, 26.6, 28.6, 3];
// Stopped at the closest point (as logged for Thaltej and Gota), moving otherwise.
const STOPPED = [false, true, true, false, false, false];
// The drive-past rule credits a stop once the bus is 60 m along the leg past its
// pin (STOP_ARRIVAL_GEOFENCE_M + 20 in the reducer); the first 8 m fix beyond that
// is 64 m past. 70 m allows that fix and fails a credit one fix later, or one that
// waits for the next stop (about 500 m on).
const MAX_PAST_PIN_M = 70;

// Distance (m) of the lane from the pins' line: each stop's closest approach for
// 100 m either side of its pin (past its 40 m corridor and the 64 m drive-past
// fix), tapering to a 3 m lane by 240 m, short of the midpoint between stops.
const laneOffset = (north: number) => {
  let best = 0;
  NORTHS.forEach((n, i) => { if (Math.abs(north - n) < Math.abs(north - NORTHS[best])) best = i; });
  const blend = Math.min(1, Math.max(0, (240 - Math.abs(north - NORTHS[best])) / 140));
  return 3 + (APPROACH[best] - 3) * blend;
};

// How the reducer credited a stop: an observed arrival, passed but unobserved
// (unobservedStopIndices), or hidden by a GNSS gap (skippedStopIndices).
type Credit = "observed" | "unobserved" | "skipped";

function replay(side: 1 | -1) {
  const credited = new Map<number, { kind: Credit; pastPinM: number }>();
  const backwards: string[] = [];
  let ride: Pick<TripStateResult, "tripState" | "currentStopIndex" | "hasDepartedOrigin" | "terminalArrival" | "gnssGapSince" | "gnssGapUntil" | "gnssGapHiddenThrough"> =
    { tripState: "in_service", currentStopIndex: 0, hasDepartedOrigin: false };
  let previous: { lat: number; lng: number; timestamp: number; motionState: "moving" | "stopped" } | undefined;
  let t = 1_000_000;
  for (const north of GRID) {
    const nearest = NORTHS.indexOf(north);
    const dwell = nearest >= 0 && STOPPED[nearest] ? 6 : 1;
    for (let k = 0; k < dwell; k++) {
      const motionState = dwell > 1 ? "stopped" as const : "moving" as const;
      const position = at(north, side * laneOffset(north));
      t += 1000;
      const result = reduceTripState({ ...position, previousPosition: previous && { ...previous, gpsHdop: 1 },
        motionState, gpsHdop: 1, speed: motionState === "moving" ? 30 : 0, timestamp: t, now: t, stops,
        currentTripState: ride.tripState as "in_service", currentStopIndex: ride.currentStopIndex,
        hasDepartedOrigin: ride.hasDepartedOrigin, terminalArrival: ride.terminalArrival,
        gnssGapSince: ride.gnssGapSince, gnssGapUntil: ride.gnssGapUntil, gnssGapHiddenThrough: ride.gnssGapHiddenThrough });
      if (result.currentStopIndex < ride.currentStopIndex) {
        backwards.push(`${ride.currentStopIndex} -> ${result.currentStopIndex} at ${north} m`);
      }
      for (let i = ride.currentStopIndex; i < result.currentStopIndex; i++) {
        if (credited.has(i)) continue;
        const kind: Credit = result.skippedStopIndices?.includes(i) ? "skipped"
          : result.unobservedStopIndices?.includes(i) ? "unobserved" : "observed";
        credited.set(i, { kind, pastPinM: north - NORTHS[i] });
      }
      ride = result;
      previous = { ...position, timestamp: t, motionState };
    }
  }
  return { credited, backwards, ride };
}

// Traffic keeps left (India) and the bus heads north. side 1 runs it east of the
// pins, so they are on its left: the near kerb. side -1 puts them on its right,
// across the median: the far kerb.
const KERBS: { side: 1 | -1; kerb: string; expected: [number, string, Credit][] }[] = [
  { side: 1, kerb: "near kerb", expected: [
    // 43.3 m is outside the arrival radius, so the drive-past rule (#743) credits it.
    [1, NAMES[1], "unobserved"],
    [2, NAMES[2], "observed"],
    [3, NAMES[3], "observed"],
    [4, NAMES[4], "observed"],
  ] },
  { side: -1, kerb: "far kerb", expected: [
    [1, NAMES[1], "unobserved"],
    // The offside gate judges moving fixes only (a stopped bus shows no direction
    // of travel), so the bus stopped 31 m from the pin is an arrival on either kerb.
    [2, NAMES[2], "observed"],
    // Passed moving with the pin well to the offside: refused as an arrival and
    // credited as passed but unobserved once driven past (decided 2026-12-07).
    [3, NAMES[3], "unobserved"],
    [4, NAMES[4], "unobserved"],
  ] },
];

describe("1 Dec 2026 route_02 replay (approximated from #656 closest approaches)", () => {
  it("puts a fix abeam each pin at exactly its logged closest approach", () => {
    expect(NORTHS.every(n => n % STEP_M === 0)).toBe(true);
    NORTHS.forEach((pin, i) => {
      const closest = Math.min(...GRID.map(north => Math.hypot(north - pin, laneOffset(north))));
      expect(closest, NAMES[i]).toBeCloseTo(APPROACH[i], 6);
    });
  });

  it("keeps Thaltej outside the arrival radius and the other three stops inside it", () => {
    expect(APPROACH[1]).toBeGreaterThan(STOP_ARRIVAL_GEOFENCE_M);
    for (const i of [2, 3, 4]) expect(APPROACH[i], NAMES[i]).toBeLessThanOrEqual(STOP_ARRIVAL_GEOFENCE_M);
  });

  for (const { side, kerb, expected } of KERBS) {
    describe(`stops on the bus's ${kerb}`, () => {
      const { credited, backwards, ride } = replay(side);
      it.each(expected)(`credits %i (%s) as %s, no later than ${MAX_PAST_PIN_M} m past its pin`, (index, name, kind) => {
        const credit = credited.get(index);
        expect(credit?.kind, `${name} (${APPROACH[index]} m) credit`).toBe(kind);
        // Never before the bus is inside the arrival radius, never long after the pin.
        expect(credit!.pastPinM, `${name} credited this far past its pin`).toBeGreaterThanOrEqual(-STOP_ARRIVAL_GEOFENCE_M);
        expect(credit!.pastPinM, `${name} credited this far past its pin`).toBeLessThanOrEqual(MAX_PAST_PIN_M);
      });
      it("never moves the current stop backwards", () => {
        expect(backwards).toEqual([]);
      });
      it("ends past Godrej Garden, heading for the last stop", () => {
        expect(ride.currentStopIndex).toBe(NAMES.length - 1);
      });
    });
  }
});
