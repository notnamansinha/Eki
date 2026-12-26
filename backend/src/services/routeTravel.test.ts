import { describe, expect, it } from "vitest";
import { advanceRouteTravel, newRouteTravel, pathReach, ROUTE_TRAVEL_M } from "./routeTravel";

/** Metres north and east of a fixed point. */
const at = (y: number, x = 0) => ({ lat: 23 + y / 111_320, lng: 72.5 + x / (111_320 * Math.cos(23 * Math.PI / 180)) });
const line = (from: number, to: number, x = 0) => Array.from({ length: 101 }, (_, i) => at(from + (to - from) * i / 100, x));
const straight = { forward: line(0, 10_000), reverse: line(10_000, 0, 12) };

/** Drives through the given northings, one fix every 5 s; returns where the first verdict came, and the verdict. */
function drive(travel: ReturnType<typeof newRouteTravel>, points: Array<{ lat: number; lng: number }>, options: {
  start?: number; paths?: typeof straight; served?: { lat: number; lng: number } } = {}) {
  let clock = options.start ?? 0;
  for (const [index, point] of points.entries()) {
    const verdict = advanceRouteTravel(travel, { ...point, timestamp: clock += 5_000 }, options.paths ?? straight, options.served);
    if (verdict) return { verdict, index };
  }
  return null;
}
const steps = (from: number, to: number, step = 50) => Array.from({ length: Math.floor(Math.abs(to - from) / step) + 1 }, (_, i) => at(from + Math.sign(to - from) * i * step));

describe("travel along a route", () => {
  it("proves a direction only after 600 m of it", () => {
    const back = drive(newRouteTravel(), steps(8_000, 4_000))!;
    expect(back.verdict).toBe("reverse");
    expect(back.index * 50).toBeGreaterThanOrEqual(ROUTE_TRAVEL_M);
    expect(back.index * 50).toBeLessThanOrEqual(ROUTE_TRAVEL_M + 450);
    expect(drive(newRouteTravel(), steps(4_000, 8_000))!.verdict).toBe("forward");
    expect(drive(newRouteTravel(), steps(8_000, 7_500))).toBeNull();
  });

  it("notices the turn back after a long drive forward, and again after the next one", () => {
    const travel = newRouteTravel(), verdicts: string[] = [];
    let clock = 0;
    for (const point of [...steps(1_000, 7_000), ...steps(7_000, 5_000), ...steps(5_000, 8_000)]) {
      const verdict = advanceRouteTravel(travel, { ...point, timestamp: clock += 5_000 }, straight);
      if (verdict && verdict !== verdicts.at(-1)) verdicts.push(verdict);
    }
    expect(verdicts).toEqual(["forward", "reverse", "forward"]);
  });

  it("does not take a parked bus, GPS drift or one outlier for travel", () => {
    expect(drive(newRouteTravel(), Array.from({ length: 200 }, (_, i) => at(5_000 + (i * 37) % 60 - 30, (i * 13) % 20)))).toBeNull();
    const outlier = [...steps(5_000, 5_200), at(9_000), ...steps(5_250, 5_500), at(1_000), at(1_000), at(1_000), at(1_000), ...steps(5_500, 5_550)];
    expect(drive(newRouteTravel(), outlier)).toBeNull();
  });

  it("notices a bus that came back past a stop it served while the tracker was off", () => {
    const travel = newRouteTravel();
    drive(travel, steps(5_000, 5_300));
    // An hour later it stands 2 km before that stop; five fixes over 20 s are needed.
    const parked = (y: number) => Array.from({ length: 5 }, () => at(y));
    expect(drive(travel, parked(3_000), { start: 3_600_000 })).toEqual({ verdict: "reverse", index: 4 });
    // The same after a server restart, from the stop alone.
    expect(drive(newRouteTravel(), parked(3_000), { served: at(5_000) })).toEqual({ verdict: "reverse", index: 4 });
    expect(drive(newRouteTravel(), parked(4_500), { served: at(5_000) })).toBeNull();
  });

  // 14 Dec 2026, 18:14: the driver took a parallel road, which crosses the route's earlier part on its way.
  it("does not take a parallel road that crosses an earlier part of the route for a turn back", () => {
    // North 3 km, 2 km east, then south again 300 m beside the first leg's end, and on to the east.
    const bend = [...line(0, 3_000), at(3_000, 300), ...Array.from({ length: 41 }, (_, i) => at(3_000 - i * 50, 300)), ...Array.from({ length: 61 }, (_, i) => at(1_000, 300 + i * 50))];
    const paths = { forward: bend, reverse: [...bend].reverse() };
    const travel = newRouteTravel();
    drive(travel, steps(2_000, 3_000), { paths });
    // Instead of the short link the bus drives down between the two legs, nearer the one it has finished.
    const parallel = Array.from({ length: 41 }, (_, i) => at(3_000 - i * 50, 40));
    expect(drive(travel, parallel, { paths, start: 200_000 })?.verdict).not.toBe("reverse");
  });

  it("says nothing off the route, and carries on where the bus rejoins it", () => {
    const travel = newRouteTravel();
    drive(travel, steps(7_000, 7_500));
    expect(drive(travel, Array.from({ length: 40 }, (_, i) => at(7_500 - i * 50, 1_500)), { start: 200_000 })).toBeNull();
    expect(drive(travel, steps(5_500, 5_300), { start: 500_000 })!.verdict).toBe("reverse");
  });

  it("never guesses which pass of a road the route uses twice the bus is on", () => {
    // Out 2 km to a stop, back on the same road, then on to the east.
    const spur = [...line(0, 2_000), ...line(2_000, 0).slice(1), ...Array.from({ length: 41 }, (_, i) => at(0, i * 100)).slice(1)];
    const paths = { forward: spur, reverse: [...spur].reverse() };
    expect(pathReach(at(500), spur)!.max - pathReach(at(500), spur)!.min).toBeGreaterThan(2_900);
    const wholeSpur = [...steps(0, 2_000), ...steps(2_000, 0).slice(1)];
    expect(drive(newRouteTravel(), wholeSpur, { paths })?.verdict).not.toBe("reverse");
  });

  it("follows a return that uses another road, by the reverse line", () => {
    const paths = { forward: line(0, 10_000), reverse: line(10_000, 0, 1_200) };
    expect(drive(newRouteTravel(), steps(9_000, 7_000).map(point => ({ ...point, lng: at(0, 1_200).lng })), { paths })!.verdict).toBe("reverse");
  });
});
