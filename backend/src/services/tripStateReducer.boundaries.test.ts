import { describe, expect, it } from "vitest";
import {
  STOP_ARRIVAL_GEOFENCE_M,
  TERMINAL_ARRIVAL_CONFIRMATION_MS,
  TERMINAL_COMPLETION_RADIUS_M,
  reduceTripState,
  visitedStopIndex,
  type TripStateResult,
} from "./tripStateReducer";

// Boundaries and adversarial inputs for #694 (unbounded missed-stop scan),
// #714 (40 m arrival radius, 120 m / pass-then-stop completion) and #743
// (drive-past credit), checked on the combined reducer.
const at = (north: number, east = 0) => ({
  lat: 23 + north / 6_371_000 * 180 / Math.PI,
  lng: 72 + east / (6_371_000 * Math.cos(23 * Math.PI / 180)) * 180 / Math.PI,
});
type Ride = Pick<TripStateResult, "tripState" | "currentStopIndex" | "hasDepartedOrigin" | "terminalArrival" | "gnssGapSince">;
interface Fix { p: { lat: number; lng: number }; motion: "moving" | "stopped" | "uncertain"; t: number; speed?: number; hdop?: number }

/** Runs fixes through the reducer as the trip engine carries state between them. */
function run(stops: { lat: number; lng: number }[], fixes: Fix[], start: Ride, options: { restartBefore?: number } = {}) {
  let ride = start;
  let previous: Fix | undefined;
  const visited: (number | null)[] = [];
  let unobserved: number[] = [];
  let skipped: number[] = [];
  fixes.forEach((fix, i) => {
    if (i === options.restartBefore) previous = undefined;
    const restarted = previous === undefined && i > 0;
    const result = reduceTripState({ ...fix.p, motionState: fix.motion, gpsHdop: fix.hdop ?? 1,
      speed: fix.speed ?? (fix.motion === "moving" ? 30 : 0), timestamp: fix.t, now: fix.t, stops,
      previousPosition: previous && { ...previous.p, motionState: previous.motion, gpsHdop: previous.hdop ?? 1, timestamp: previous.t },
      currentTripState: ride.tripState as "in_service", currentStopIndex: ride.currentStopIndex,
      hasDepartedOrigin: ride.hasDepartedOrigin, terminalArrival: ride.terminalArrival,
      // The engine opens a gap for an in-service ride it has no earlier fix for (restart, leader handoff).
      gnssGapSince: ride.gnssGapSince ?? (restarted && ride.tripState === "in_service" ? fix.t : undefined) });
    unobserved = [...unobserved, ...(result.unobservedStopIndices ?? [])];
    skipped = [...skipped, ...(result.skippedStopIndices ?? [])];
    visited.push(visitedStopIndex({ ...fix.p, motionState: fix.motion, gpsHdop: fix.hdop ?? 1, stops, tripState: result.tripState,
      currentStopIndex: result.currentStopIndex, hasDepartedOrigin: result.hasDepartedOrigin, unobservedStopIndices: unobserved }));
    ride = result;
    previous = fix;
  });
  return { ride, visited, unobserved, skipped };
}
const departed: Ride = { tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true };
const lane = (from: number, to: number, east: number, t0 = 1_000_000): Fix[] => {
  const out: Fix[] = [];
  for (let north = from, i = 0; north <= to; north += 8, i += 1) out.push({ p: at(north, east), motion: "moving", t: t0 + i * 1000 });
  return out;
};
const parked = (north: number, east: number, count: number, t0: number, stepMs = 1000): Fix[] =>
  Array.from({ length: count }, (_, i) => ({ p: at(north, east), motion: "stopped" as const, t: t0 + i * stepMs }));

describe("stop arrival radius boundary (#656, 40 m)", () => {
  const stops = [at(0), at(300), at(600), at(900)];

  it("credits a stop from a stopped fix just inside 40 m of its pin, not just outside", () => {
    expect(STOP_ARRIVAL_GEOFENCE_M).toBe(40);
    const inside = run(stops, parked(300, -(STOP_ARRIVAL_GEOFENCE_M - 0.1), 3, 1_000_000), departed);
    const outside = run(stops, parked(300, -(STOP_ARRIVAL_GEOFENCE_M + 0.1), 3, 1_000_000), departed);
    expect(inside.ride.currentStopIndex).toBe(2);
    expect(inside.visited.at(-1)).toBe(1);
    expect(outside.ride.currentStopIndex).toBe(1);
    expect(outside.visited.every(index => index === null)).toBe(true);
  });

  it("observes B from a lane 39.9 m away; from 40.1 m B is only credited as passed but unobserved once the bus is past it (#743)", () => {
    // The pins are on the bus's near (left) kerb, so the offside gate does not refuse them.
    // One fix lands abreast of B (north 300), so "At B" can be reported.
    const inside = run(stops, lane(4, 884, STOP_ARRIVAL_GEOFENCE_M - 0.1), departed);
    const outside = run(stops, lane(4, 884, STOP_ARRIVAL_GEOFENCE_M + 0.1), departed);
    expect(inside.visited).toContain(1);
    expect(inside.unobserved).toEqual([]);
    expect(inside.ride.currentStopIndex).toBe(3);
    expect(outside.visited).not.toContain(1);
    expect(outside.unobserved).toEqual([1, 2]);
    expect(outside.ride.currentStopIndex).toBe(3);
  });
});

describe("terminal completion radius boundary (#661, 120 m)", () => {
  const stops = [at(0), at(300), at(600)];
  const atTerminal: Ride = { tripState: "in_service", currentStopIndex: 2, hasDepartedOrigin: true };
  const stopShort = (shortM: number) => {
    const approach = lane(400, 600 - shortM - 8, 0);
    const t0 = approach.at(-1)!.t + 1000;
    return run(stops, [...approach, ...parked(600 - shortM, 0, TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000 + 5, t0)], atTerminal);
  };

  it("completes when stopped just inside 120 m short of the pin, never just outside it", () => {
    expect(TERMINAL_COMPLETION_RADIUS_M).toBe(120);
    expect(stopShort(TERMINAL_COMPLETION_RADIUS_M - 0.1).ride.tripState).toBe("completed");
    expect(stopShort(TERMINAL_COMPLETION_RADIUS_M + 0.1).ride.tripState).toBe("in_service");
  });

  it("does not confirm arrival from repeated fixes with the same timestamp (duplicates)", () => {
    const approach = lane(400, 472, 0);
    const t = approach.at(-1)!.t + 1000;
    const duplicates = Array.from({ length: 30 }, () => ({ p: at(480), motion: "stopped" as const, t }));
    expect(run(stops, [...approach, ...duplicates], atTerminal).ride.tripState).toBe("in_service");
  });

  it("keeps the pass evidence across an engine restart and completes on the next stopped fixes", () => {
    // Drives through the pin, on 300 m beyond it, then the engine restarts (no previous fix).
    const through = lane(560, 900, 0);
    const t0 = through.at(-1)!.t + 1000;
    const stopsAfter = parked(900, 0, TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000 + 5, t0);
    const result = run(stops, [...through, ...stopsAfter], atTerminal, { restartBefore: through.length });
    expect(result.ride.tripState).toBe("completed");
  });
});

describe("missed-stop recovery on a loop (#694 review comment)", () => {
  it("does not credit a later stop on the outbound leg that the loop returns to", () => {
    // CodeRabbit's case on #694: stop 4 lies on the leg from 0 to 1 that the bus is driving now.
    const stops = [at(0), at(300), at(600, 100), at(-300, 100), at(150), at(1200)];
    const fixes: Fix[] = [{ p: at(130, 3), motion: "moving", t: 1_000_000 }, { p: at(140, 3), motion: "moving", t: 1_001_000 }];
    const result = run(stops, fixes, departed);
    expect({ index: result.ride.currentStopIndex, unobserved: result.unobserved }).toEqual({ index: 1, unobserved: [] });
  });
});

describe("a bus parked at the first stop overnight", () => {
  it("never departs or credits a stop from 12 h of jittery stopped heartbeats, HDOP spikes and GNSS loss", () => {
    // First stop only 60 m from the origin, so the 40 m corridor nearly reaches the origin.
    const stops = [at(0), at(60), at(400), at(800)];
    let seed = 7;
    const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };
    const fixes: Fix[] = Array.from({ length: 12 * 3600 / 3 }, (_, i) => {
      const roll = random();
      return { p: at((random() - 0.5) * 8, (random() - 0.5) * 8), t: 1_000_000 + i * 3000,
        motion: roll < 0.02 ? "uncertain" : "stopped", hdop: roll > 0.98 ? 9 : 1.2, speed: 0 };
    });
    const result = run(stops, fixes, { tripState: "pre_departure", currentStopIndex: 0, hasDepartedOrigin: false });
    expect(result.ride).toMatchObject({ tripState: "pre_departure", currentStopIndex: 0, hasDepartedOrigin: false });
    expect(result.unobserved).toEqual([]);
    expect(result.skipped).toEqual([]);
  });
});

describe("\"At\" report next to a terminal inside the 40 m corridor (#714 review comment)", () => {
  // Reported to passengers as "At <stop>" (atStopIndex). With a 40 m corridor a terminal 20 to 40 m
  // beyond the previous stop (a short last hop, or a U-turn pair on the opposite kerb) covers that stop.
  it.each([
    ["30 m further along the road", at(330)],
    ["a U-turn pair 20 m across the road", at(300, 20)],
  ])("reports the stop the bus dwells at, not a terminal %s", (_label, terminal) => {
    const stops = [at(0), at(300), terminal];
    const approach = lane(200, 296, 0);
    const result = run(stops, [...approach, ...parked(300, 0, 5, approach.at(-1)!.t + 1000)], departed);
    expect(result.ride).toMatchObject({ tripState: "in_service", currentStopIndex: 2 });
    expect(result.visited.at(-1)).toBe(1);
  });
});
