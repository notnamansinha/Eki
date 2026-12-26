import { describe, expect, it } from "vitest";
import { QuickArrivalAlignment, quickStopArrivals, roadFactor, withQuickArrivals } from "./quickStopArrivals";
import { busStopArrivalTimestamps } from "./busEta";

/** Stops every 1,000 m going north. */
const stops = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, lat: 23 + (i * 1_000) / 111_195, lng: 72.5 }));

describe("quick stop arrivals", () => {
  it("gives every stop ahead an arrival from the first fix, and none behind the bus", () => {
    const arrivals = quickStopArrivals({ bus: { lat: stops[1].lat, lng: 72.5 }, route: { stops, distanceMeters: 4_000 }, nextStopIndex: 2, speedKmh: 30, now: 0 });
    // 1 km at 30 km/h is 2 min, plus 45 s at each stop on the way.
    expect(Object.keys(arrivals)).toEqual(["s2", "s3", "s4"]);
    expect(arrivals.s2 / 60_000).toBeCloseTo(2, 1);
    expect(arrivals.s3 / 60_000).toBeCloseTo(4.75, 1);
    expect(arrivals.s4 / 60_000).toBeCloseTo(7.5, 1);
  });

  it("uses the route's saved road distance, and a usual one when that cannot be right", () => {
    expect(roadFactor({ stops, distanceMeters: 6_000 })).toBeCloseTo(1.5, 2);
    for (const distanceMeters of [undefined, 0, 100, 40_000]) expect(roadFactor({ stops, distanceMeters })).toBe(1.3);
  });

  it("never prices the trip below the speed floor, and gives nothing for an unusable position", () => {
    const at = (speedKmh: number) => quickStopArrivals({ bus: stops[0], route: { stops, distanceMeters: 4_000 }, nextStopIndex: 1, speedKmh, now: 0 }).s1;
    expect(at(0)).toBe(at(25)); expect(at(Number.NaN)).toBe(at(25));
    expect(quickStopArrivals({ bus: { lat: Number.NaN, lng: 72 }, route: { stops }, nextStopIndex: 1, speedKmh: 25, now: 0 })).toEqual({});
  });

  it("agrees with the map's estimate along the road, so the minutes do not jump when that takes over", () => {
    const params = { speedKmh: 28, now: 1_000 };
    const quick = quickStopArrivals({ bus: { lat: 23.002, lng: 72.5 }, route: { stops, distanceMeters: 4_000 }, nextStopIndex: 1, ...params });
    const road = busStopArrivalTimestamps({ busPoint: { lat: 23.002, lng: 72.5 }, heading: 0, path: stops, remainingStops: stops.slice(1), ...params });
    for (const { id } of stops.slice(1)) expect(Math.abs(quick[id] - road[id])).toBeLessThan(5_000);
  });
});

describe("keeping the quick estimate in step with the road one", () => {
  it("moves it by the last known difference while the road one is missing, for that ride only", () => {
    const alignment = new QuickArrivalAlignment();
    expect(alignment.apply("ride", { s1: 130, s2: 260 }, { s1: 100, s2: 200, s3: 300 }, 0)).toEqual({ s1: 130, s2: 260, s3: 300 });
    expect(alignment.apply("ride", {}, { s1: 90, s2: 190, s3: 290 }, 10)).toEqual({ s1: 120, s2: 250, s3: 290 });
    expect(alignment.apply("next ride", {}, { s1: 90, s2: 190 }, 10)).toEqual({ s1: 90, s2: 190 });
  });
  it("never goes back in time, or before now", () => {
    const alignment = new QuickArrivalAlignment();
    alignment.apply("ride", { s1: 20, s2: 300 }, { s1: 100, s2: 200 }, 0);
    expect(alignment.apply("ride", {}, { s1: 60, s2: 160, s3: 170 }, 50)).toEqual({ s1: 50, s2: 260, s3: 260 });
  });
});

describe("filling the road estimate", () => {
  const quick = { s1: 100, s2: 200, s3: 300, s4: 400 };
  it("is the quick estimate when the road one has nothing", () => {
    expect(withQuickArrivals({}, quick, stops)).toEqual(quick);
  });
  it("fills a stop between two road estimates in order", () => {
    expect(withQuickArrivals({ s1: 150, s3: 330 }, quick, stops)).toEqual({ s1: 150, s2: 250, s3: 330, s4: 430 });
    expect(withQuickArrivals({ s1: 290, s3: 330 }, quick, stops)).toEqual({ s1: 290, s2: 330, s3: 330, s4: 430 });
  });
  it("leaves out stops neither knows, such as those behind the bus", () => {
    expect(withQuickArrivals({ s3: 330 }, { s3: 300, s4: 400 }, stops)).toEqual({ s3: 330, s4: 430 });
  });
});
