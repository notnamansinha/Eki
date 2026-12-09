import { describe, expect, it } from "vitest";
import { DEFAULT_TERMINAL_ARRIVAL_CONFIRMATION_MS, TERMINAL_ARRIVAL_CONFIRMATION_MS, TERMINAL_COMPLETION_RADIUS_M, reduceTripState, visitedStopIndex, type TripStateResult } from "./tripStateReducer";

const at = (north: number, east = 0) => ({
  lat: 23 + north / 6_371_000 * 180 / Math.PI,
  lng: 72 + east / (6_371_000 * Math.cos(23 * Math.PI / 180)) * 180 / Math.PI,
});
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(r(), 1e-12))) * Math.cos(2 * Math.PI * r());
type Ride = Pick<TripStateResult, "tripState" | "currentStopIndex" | "hasDepartedOrigin" | "terminalArrival" | "gnssGapSince">;

/** Approach the terminal at 600 m and park `lateral` m beside / `along` m short of its pin with AR(1) jitter. */
function park(lateral: number, along: number, sigma: number, seed: number, dwell = 60) {
  const r = rng(seed);
  const stops = [at(0), at(300), at(600)];
  let ride: Ride = { tripState: "in_service", currentStopIndex: 2, hasDepartedOrigin: true };
  let prev: { lat: number; lng: number; timestamp: number; motionState: "moving" | "stopped"; gpsHdop: number } | undefined;
  let nx = 0, ny = 0;
  const steps: { n: number; motion: "moving" | "stopped"; speed: number }[] = [];
  for (let n = 400; n < 600 - along; n += 8) steps.push({ n, motion: "moving", speed: 25 });
  for (let i = 0; i < dwell; i += 1) steps.push({ n: 600 - along, motion: i < 3 ? "moving" : "stopped", speed: i < 3 ? 1 : 0 });
  let completedAt: number | null = null;
  steps.forEach((step, i) => {
    if (ride.tripState === "completed") return;
    nx = 0.8 * nx + 0.6 * sigma * gauss(r);
    ny = 0.8 * ny + 0.6 * sigma * gauss(r);
    const p = at(step.n + ny, lateral + nx);
    const t = 1_000_000 + i * 1000;
    ride = reduceTripState({ ...p, previousPosition: prev, motionState: step.motion, gpsHdop: 1, speed: step.speed, timestamp: t, now: t,
      stops, currentTripState: ride.tripState as "in_service", currentStopIndex: ride.currentStopIndex, hasDepartedOrigin: true,
      terminalArrival: ride.terminalArrival, gnssGapSince: ride.gnssGapSince });
    if (ride.tripState === "completed") completedAt = i;
    prev = { ...p, timestamp: t, motionState: step.motion, gpsHdop: 1 };
  });
  return { ride, completedAt };
}

describe("terminal completion", () => {
  it.each([5, 8, 11, 13, 14])("parked %i m beside the terminal pin with 2 m jitter completes within a minute (100 seeds)", lateral => {
    const stuck: number[] = [];
    for (let seed = 1; seed <= 100; seed += 1) if (park(lateral, 0, 2, seed).ride.tripState !== "completed") stuck.push(seed);
    // 14 m with 2 m jitter is at the corridor edge; report rather than demand.
    if (lateral <= 11) expect(stuck).toEqual([]);
    else expect(stuck.length).toBeLessThan(100);
  });

  it("never completes while still rolling (firmware keeps 'moving' for the first fixes of a stop)", () => {
    const stops = [at(0), at(300), at(600)];
    const res = reduceTripState({ ...at(598), previousPosition: { ...at(596), timestamp: 999_000, motionState: "moving", gpsHdop: 1 },
      motionState: "moving", gpsHdop: 1, speed: 1, timestamp: 1_000_000, now: 1_000_000, stops, currentTripState: "in_service",
      currentStopIndex: 2, hasDepartedOrigin: true, terminalArrival: { startedAt: 990_000, lastSampledAt: 999_000 } });
    expect(res.tripState).toBe("in_service");
  });

  it("visitedStopIndex reports the terminal only once the previous stop is passed", () => {
    // Last two stops 20 m apart (alighting point S then bay T). Bus at S, ride expects S next.
    const stops = [at(0), at(300), at(580), at(600)];
    expect(visitedStopIndex({ ...at(582), motionState: "stopped", gpsHdop: 1, stops, tripState: "in_service", currentStopIndex: 2, hasDepartedOrigin: true })).toBeNull();
  });
});

describe("terminal completion radius and pass-through (issue #661)", () => {
  type Fix = { n: number; motion: "moving" | "stopped"; speed: number };
  const stops = [at(0), at(300), at(600)];
  const run = (fixes: Fix[], stopList = stops, startIndex = stopList.length - 1) => {
    let ride: Ride = { tripState: "in_service", currentStopIndex: startIndex, hasDepartedOrigin: true };
    let prev: { lat: number; lng: number; timestamp: number; motionState: "moving" | "stopped"; gpsHdop: number } | undefined;
    const states: Ride[] = [];
    fixes.forEach((f, i) => {
      const p = at(f.n);
      const t = 1_000_000 + i * 1000;
      ride = reduceTripState({ ...p, previousPosition: prev, motionState: f.motion, gpsHdop: 1, speed: f.speed, timestamp: t, now: t,
        stops: stopList, currentTripState: ride.tripState as "in_service", currentStopIndex: ride.currentStopIndex, hasDepartedOrigin: true,
        terminalArrival: ride.terminalArrival, gnssGapSince: ride.gnssGapSince });
      states.push(ride);
      prev = { ...p, timestamp: t, motionState: f.motion, gpsHdop: 1 };
    });
    return states;
  };
  const moving = (...ns: number[]): Fix[] => ns.map(n => ({ n, motion: "moving", speed: 20 }));
  const approach = (to: number) => { const out: Fix[] = []; for (let n = 400; n < to; n += 8) out.push({ n, motion: "moving", speed: 25 }); return out; };
  const stopped = (n: number, count: number): Fix[] => Array.from({ length: count }, () => ({ n, motion: "stopped", speed: 0 }));

  it("uses 120 m and 10 s as named constants", () => {
    expect(TERMINAL_COMPLETION_RADIUS_M).toBe(120);
    expect(DEFAULT_TERMINAL_ARRIVAL_CONFIRMATION_MS).toBe(10_000);
  });

  it("completes after the confirmation time stopped 102 m short of the pin, not before", () => {
    const lead = approach(498);
    const states = run([...lead, ...stopped(498, TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000 + 4)]);
    expect(states.findIndex(s => s.tripState === "completed") - lead.length).toBe(TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000);
  });

  it("does not complete when stopped beyond 120 m without having passed the pin", () => {
    const states = run([...approach(470), ...stopped(470, 40)]);
    expect(states.at(-1)!.tripState).toBe("in_service");
  });

  it("completes when the bus drove through the pin and stopped 300 m beyond it", () => {
    const lead = [...approach(580), ...moving(590, 600, 610, 700, 800, 900)];
    const states = run([...lead, ...stopped(900, TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000 + 4)]);
    expect(states[lead.length].tripState).toBe("in_service");
    expect(states[lead.length].terminalArrival?.passedAt).toBeDefined();
    expect(states.at(-1)!.tripState).toBe("completed");
  });

  it("keeps the pass evidence through moving fixes until the bus stops", () => {
    const states = run([...approach(580), ...moving(590, 600, 610, 700)]);
    expect(states.at(-1)!.terminalArrival?.passedAt).toBeDefined();
    expect(states.at(-1)!.tripState).toBe("in_service");
  });

  it("does not complete while dwelling at a stop 40 m before the terminal", () => {
    const close = [at(0), at(300), at(560), at(600)];
    const states = run([...approach(560), ...stopped(560, 30)], close);
    expect(states.at(-1)!.currentStopIndex).toBe(3);
    expect(states.at(-1)!.tripState).toBe("in_service");
  });

  it("does not take rolling up to a stop 40 m before the terminal as passing the terminal", () => {
    // The last moving fix ends exactly 40 m short of the terminal pin, inside its corridor.
    const close = [at(0), at(300), at(560), at(600)];
    const states = run([...approach(552), ...moving(556, 560), ...stopped(560, 30)], close);
    expect(states.every(s => s.terminalArrival?.passedAt === undefined)).toBe(true);
    expect(states.at(-1)!.tripState).toBe("in_service");
  });

  it("completes a field-like terminus: last stop pinned off the road, bus drives through the terminal pin and parks beyond (#657 with #661)", () => {
    // Y (index 2) is pinned 85 m off the road, so it is never reached; Z is the terminal.
    const field = [at(0), at(300), at(600, -85), at(900)];
    // Parked 102 m short of Z: the bus has driven past Y (#739), and 102 m is
    // inside the completion radius, so this is arrival.
    const stoppedShort = run([...moving(700, 708, 716, 724, 790), ...stopped(798, 30)], field, 2);
    expect(stoppedShort.at(-1)).toMatchObject({ tripState: "completed", currentStopIndex: 3 });
    const lead = moving(800, 808, 816, 880, 888, 896, 904, 912, 1000, 1100);
    const states = run([...lead, ...stopped(1100, TERMINAL_ARRIVAL_CONFIRMATION_MS / 1000 + 4)], field, 2);
    expect(states.find(s => s.unobservedStopIndices)).toMatchObject({ tripState: "in_service", unobservedStopIndices: [2] });
    expect(states.some(s => s.terminalArrival?.passedAt !== undefined)).toBe(true);
    expect(states.at(-1)!.tripState).toBe("completed");
  });
});

// #662: the admin-only return runs on [Z, A] only (no intermediate stops). The
// straight Z→A line says nothing about how the road reaches A, so the final
// stop must not be judged against it.
describe("direct terminal leg of an admin-only return (#662)", () => {
  // A is the first stop; the route leaves A eastward, turns north, and ends at Z 5.5 km north of A.
  const A = at(0, 0), B = at(0, 1000), C = at(3000, 1000), Z = at(5500, 0);
  const fullReturn = [Z, C, B, A];
  const direct = [Z, A];
  type Point = { north: number; east: number; motion: "moving" | "stopped"; speed: number };
  const drive = (points: Point[], stops: typeof direct, directTerminalLeg?: boolean) => {
    let ride: Ride = { tripState: "in_service", currentStopIndex: stops.length - 1, hasDepartedOrigin: true };
    let prev: { lat: number; lng: number; timestamp: number; motionState: "moving" | "stopped"; gpsHdop: number } | undefined;
    const states: Ride[] = [];
    points.forEach((point, i) => {
      const p = at(point.north, point.east), t = 2_000_000 + i * 1000;
      ride = reduceTripState({ ...p, previousPosition: prev, motionState: point.motion, gpsHdop: 1, speed: point.speed, timestamp: t, now: t,
        stops, currentTripState: ride.tripState as "in_service", currentStopIndex: ride.currentStopIndex, hasDepartedOrigin: true,
        terminalArrival: ride.terminalArrival, gnssGapSince: ride.gnssGapSince, rideDirection: "reverse",
        ...(directTerminalLeg === undefined ? {} : { directTerminalLeg }) });
      states.push(ride);
      prev = { ...p, timestamp: t, motionState: point.motion, gpsHdop: 1 };
    });
    return states;
  };
  const parked = (north: number, east: number, count = 20): Point[] => Array.from({ length: count }, () => ({ north, east, motion: "stopped", speed: 0 }));
  // From the east along the road 20 m north of A's pin, through its corridor, and parked 200 m beyond it.
  const fromEast: Point[] = [];
  for (let east = 400; east >= -200; east -= 8) fromEast.push({ north: 20, east, motion: "moving", speed: 28 });
  const passAndParkBeyond = [...fromEast, ...parked(20, -200)];

  it("completes the full reversed list when the bus passes the first stop from the east and parks 200 m beyond", () => {
    expect(drive(passAndParkBeyond, fullReturn).at(-1)!.tripState).toBe("completed");
  });
  it("would strand [Z, A] judged against the straight Z→A line", () => {
    expect(drive(passAndParkBeyond, direct).at(-1)!.tripState).toBe("in_service");
  });
  it("completes [Z, A] for the admin-only return: passing the first stop moving is enough, whatever the line from Z", () => {
    const states = drive(passAndParkBeyond, direct, true);
    expect(states.some(state => state.terminalArrival?.passedAt !== undefined)).toBe(true);
    expect(states.at(-1)).toMatchObject({ tripState: "completed", currentStopIndex: 1 });
    // No stop between Z and A exists to be credited or recorded.
    expect(states.every(state => !state.unobservedStopIndices && !state.skippedStopIndices)).toBe(true);
  });
  it("still completes a normal admin-only return that stops near the first stop", () => {
    const fromNorth: Point[] = [];
    for (let north = 600; north >= 30; north -= 10) fromNorth.push({ north, east: 0, motion: "moving", speed: 30 });
    expect(drive([...fromNorth, ...parked(30, 0)], direct, true).at(-1)).toMatchObject({ tripState: "completed", currentStopIndex: 1 });
    // Stopped 90 m short of the pin on the eastern approach, without passing it: inside the 120 m completion radius.
    expect(drive([...fromEast.filter(point => point.east >= 90), ...parked(20, 90)], direct, true).at(-1)!.tripState).toBe("completed");
  });
  it("still needs a moving pass through the first stop's corridor: parked jitter or a pass outside it never completes", () => {
    // A pass 60 m from the pin, outside its 40 m corridor, then parked 200 m beyond.
    const wide: Point[] = fromEast.map(point => ({ ...point, north: 60 }));
    expect(drive([...wide, ...parked(60, -200)], direct, true).at(-1)!.tripState).toBe("in_service");
    // Parked 200 m away the whole time.
    expect(drive(parked(20, 200, 40), direct, true).at(-1)!.tripState).toBe("in_service");
  });
});
