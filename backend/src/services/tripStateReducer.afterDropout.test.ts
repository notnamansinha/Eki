import { describe, expect, it } from "vitest";
import { TERMINAL_ARRIVAL_CONFIRMATION_MS, TERMINAL_COMPLETION_RADIUS_M, reduceTripState, type TripStateResult } from "./tripStateReducer";

/**
 * A tracker that comes back online past a middle stop must still finish its
 * ride. In replays of the morning route with drop-outs, 5 of 80 buses stood at
 * the last stop with good fixes while the ride stayed open: the road's last
 * bend does not follow the straight line between the last two stops, and the
 * bus parks 20 to 30 m from the pin, not within 8 m of it.
 */
const at = (north: number, east = 0) => ({
  lat: 23 + north / 6_371_000 * 180 / Math.PI,
  lng: 72 + east / (6_371_000 * Math.cos(23 * Math.PI / 180)) * 180 / Math.PI,
});
type Point = ReturnType<typeof at>;
type Fix = { p: Point; t: number; motion?: "moving" | "stopped"; hdop?: number | null; speed?: number };
type Ride = Pick<TripStateResult, "tripState" | "currentStopIndex" | "hasDepartedOrigin"> & Partial<TripStateResult> & { hidden: number[] };

/** Feeds fixes the way the trip engine carries reducer state forward. */
function drive(stops: Point[], currentStopIndex: number, previous: Fix, fixes: Fix[]): Ride {
  let ride: Ride = { tripState: "in_service", currentStopIndex, hasDepartedOrigin: true, hidden: [] };
  for (const fix of fixes) {
    if (ride.tripState === "completed") break;
    const motion = fix.motion ?? "stopped";
    const result = reduceTripState({ ...fix.p, stops, motionState: motion, gpsHdop: fix.hdop === undefined ? 1 : fix.hdop,
      speed: fix.speed ?? (motion === "moving" ? 30 : 0), timestamp: fix.t, now: fix.t, currentTripState: "in_service",
      currentStopIndex: ride.currentStopIndex, hasDepartedOrigin: ride.hasDepartedOrigin, terminalArrival: ride.terminalArrival,
      gnssGapSince: ride.gnssGapSince, gnssGapUntil: ride.gnssGapUntil, gnssGapHiddenThrough: ride.gnssGapHiddenThrough,
      previousPosition: { ...previous.p, motionState: previous.motion ?? "stopped", gpsHdop: previous.hdop ?? 1, timestamp: previous.t } });
    ride = { ...result, hidden: [...ride.hidden, ...result.skippedStopIndices ?? [], ...result.unobservedStopIndices ?? []] };
    previous = fix;
  }
  return ride;
}

// The straight line from the third stop to the last runs west; the road's last kilometre runs north.
const ROUTE = [at(0), at(4000), at(5000, 4000), at(5000)];
const LAST = ROUTE.length - 1;
const T0 = 1_000_000;
/** Last fix before the outage: between the first and second stop. */
const LOST: Fix = { p: at(2000), t: T0, motion: "moving" };
const BACK_AT = T0 + 20 * 60_000;
/** Comes back 1 km south of the last stop and drives north to `metresAway` short of its pin, then stands. */
const comesBack = (metresAway: number, stand: Partial<Fix> = {}, seconds = 30): Fix[] => {
  const approach = Array.from({ length: 80 }, (_, i): Fix => ({ p: at(5000 - metresAway - (80 - i) * 10, 5), t: BACK_AT + i * 1000, motion: "moving" }));
  return [...approach, ...Array.from({ length: seconds }, (_, i): Fix => ({ p: at(5000 - metresAway, 5), t: BACK_AT + (80 + i) * 1000, ...stand }))];
};

describe("a tracker that comes back after passing middle stops", () => {
  it.each([5, 25, 60, TERMINAL_COMPLETION_RADIUS_M - 5])("finishes the ride when the bus parks %i m from the last stop", metres => {
    const ride = drive(ROUTE, 1, LOST, comesBack(metres));
    expect(ride.tripState).toBe("completed");
    expect(ride.hidden).toEqual([1, 2]);
  });

  it("finishes the ride when the bus is already parked there when the tracker comes back", () => {
    const ride = drive(ROUTE, 1, LOST, comesBack(25).slice(80));
    expect(ride.tripState).toBe("completed");
    expect(ride.hidden).toEqual([1, 2]);
  });

  it("leaves the ride where it was when the bus parks outside the finish radius", () => {
    expect(drive(ROUTE, 1, LOST, comesBack(TERMINAL_COMPLETION_RADIUS_M + 10))).toMatchObject({ tripState: "in_service", currentStopIndex: 1, hidden: [] });
  });

  it.each([
    ["is still rolling", { motion: "moving" as const, speed: 6 }],
    ["reports a speed above standing", { speed: 3 }],
    ["has a poor fix", { hdop: 4.1 }],
    ["does not report fix quality", { hdop: null }],
  ])("does not credit the last stop from a fix that %s", (_, stand) => {
    expect(drive(ROUTE, 1, LOST, comesBack(60, stand))).toMatchObject({ tripState: "in_service", currentStopIndex: 1, hidden: [] });
  });

  it("does not finish from a stop shorter than the arrival confirmation", () => {
    expect(drive(ROUTE, 1, LOST, comesBack(25, {}, TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000)).tripState).toBe("in_service");
  });

  it("does not credit a last stop the bus could not have reached during the outage", () => {
    const soon = comesBack(25).slice(80).map(fix => ({ ...fix, t: fix.t - 20 * 60_000 + 20_000 }));
    expect(drive(ROUTE, 1, LOST, soon.slice(0, 5))).toMatchObject({ tripState: "in_service", currentStopIndex: 1, hidden: [] });
  });

  it("does not take a red light on a road still to be driven past the last stop for the arrival", () => {
    // The leg from the second to the third stop passes 100 m from the last stop.
    const lollipop = [at(0), at(2000), at(2000, 4000), at(2100, 2000)];
    const light = Array.from({ length: 60 }, (_, i): Fix => ({ p: at(2000, 2000), t: BACK_AT + i * 1000 }));
    expect(drive(lollipop, 1, { p: at(1000), t: T0, motion: "moving" }, light)).toMatchObject({ tripState: "in_service", currentStopIndex: 1, hidden: [] });
  });

  it("does not guess between the last stop and another stop near it", () => {
    const close = [at(0), at(4000), at(5000, 200), at(5000)];
    const between = Array.from({ length: 60 }, (_, i): Fix => ({ p: at(5000, 95), t: BACK_AT + i * 1000 }));
    expect(drive(close, 1, LOST, between)).toMatchObject({ tripState: "in_service", currentStopIndex: 1, hidden: [] });
  });

  it("does not apply without an outage: a bus standing near the last stop has not skipped the others", () => {
    const steady: Fix = { p: at(4940, 5), t: BACK_AT - 1000 };
    const stand = Array.from({ length: 60 }, (_, i): Fix => ({ p: at(4940, 5), t: BACK_AT + i * 1000 }));
    expect(drive(ROUTE, 1, steady, stand)).toMatchObject({ tripState: "in_service", currentStopIndex: 1, hidden: [] });
  });
});
