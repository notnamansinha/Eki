import { describe, expect, it } from "vitest";
import { busStopArrivalTimestamps, etaItineraryStartIndex, StopProjectionCache } from "./busEta";

const A = { id: "a", lat: 23, lng: 72 };
const B = { id: "b", lat: 23.01, lng: 72 };
const Z = { id: "z", lat: 23.02, lng: 72 };
// A longer detour adds real path distance so a rerouted bus must yield a later
// ETA than a bus on the direct shared geometry.
const directPath = [A, B, Z];
const detourPath = [
  A,
  { lat: 23.005, lng: 72.015 },
  B,
  { lat: 23.015, lng: 72.015 },
  Z,
];

describe("busStopArrivalTimestamps", () => {
  it("projects a revisited stop after its preceding itinerary stop, rather than onto an earlier road crossing", () => {
    const origin = { id: "origin", lat: 23, lng: 72 };
    const revisit = { id: "return", lat: 23.001, lng: 72 };
    const turn = { id: "turn", lat: 23.002, lng: 72 };
    const destination = { id: "destination", lat: 23, lng: 71.999 };
    const path = [origin, revisit, turn, revisit, destination];
    const positions = new StopProjectionCache().positions("return-road", path, [origin, turn, revisit, destination]);
    const at = (stop: typeof origin) => positions.get(JSON.stringify([stop.id, stop.lat, stop.lng]))!;
    expect(at(revisit)).toBeGreaterThan(at(turn)!);
    const arrivals = busStopArrivalTimestamps({ busPoint: { lat: 23.0015, lng: 72 }, heading: 0,
      speedKmh: 18, path, remainingStops: [turn, revisit, destination], now: 0, stopPositions: positions });
    expect(arrivals.return - arrivals.turn).toBeGreaterThan(60_000);
  });

  it("keeps itinerary order when the path cannot be cut into legs, so ETAs do not flip between models (#667)", () => {
    const origin = { id: "origin", lat: 23, lng: 72 };
    const revisit = { id: "return", lat: 23.001, lng: 72 };
    const turn = { id: "turn", lat: 23.002, lng: 72 };
    const destination = { id: "destination", lat: 23, lng: 71.999 };
    const path = [origin, revisit, turn, revisit, destination];
    const key = (stop: typeof origin) => JSON.stringify([stop.id, stop.lat, stop.lng]);
    const ordered = new StopProjectionCache().positions("cut", path, [origin, turn, revisit, destination]);
    // A second stop on the same point gives a zero-length leg, so leg cutting
    // fails and the fallback model is used.
    const twin = { ...revisit, id: "return-twin" };
    const fallback = new StopProjectionCache().positions("uncut", path, [origin, turn, revisit, twin, destination]);
    expect(fallback.get(key(revisit))).toBeGreaterThan(fallback.get(key(turn))!);
    expect(fallback.get(key(twin))).toBeGreaterThanOrEqual(fallback.get(key(revisit))!);
    // Same positions as the ordered model, not the first road visit (about 111 m).
    for (const stop of [turn, revisit, destination]) {
      expect(fallback.get(key(stop))).toBeCloseTo(ordered.get(key(stop))!, 0);
    }
  });
  const base = {
    busPoint: { lat: 23, lng: 72 },
    heading: 90,
    speedKmh: 30,
    now: 0,
  };

  it("orders stops along the bus's own path (earlier stop arrives first)", () => {
    const arrivals = busStopArrivalTimestamps({
      ...base,
      path: directPath,
      remainingStops: [B, Z],
    });
    expect(arrivals.b).toBeLessThan(arrivals.z);
  });

  it("honors each bus's own geometry so a rerouted bus does not reuse another bus's ETA", () => {
    const onDirect = busStopArrivalTimestamps({
      ...base,
      path: directPath,
      remainingStops: [Z],
    });
    const onDetour = busStopArrivalTimestamps({
      ...base,
      path: detourPath,
      remainingStops: [Z],
    });
    // Same origin, speed, and destination stop, but the detour path is longer:
    // the rerouted bus must have a later arrival than the bus on the straight
    // path. This proves the ETA is keyed to the bus that owns the geometry.
    expect(onDetour.z).toBeGreaterThan(onDirect.z);
  });

  describe("stops behind, beside or off the bus path", () => {
    const stops = ["s0", "s1", "s2", "s3"].map((id, n) => ({ id, lat: 23 + n * 0.01, lng: 72 }));
    const path = stops.map(({ lat, lng }) => ({ lat, lng }));
    const key = (stop: { id: string; lat: number; lng: number }) => JSON.stringify([stop.id, stop.lat, stop.lng]);
    const metres = (lat: number) => (lat - 23) * 111_195;
    const stopPositions: ReadonlyMap<string, number | null> = new Map(stops.map((stop) => [key(stop), metres(stop.lat)] as const));
    const run = (busPathPosition: number | null, positions = stopPositions) => busStopArrivalTimestamps({
      busPoint: { lat: 23.015, lng: 72 }, heading: 0, speedKmh: 36, path, remainingStops: stops,
      now: 0, stopPositions: positions, busPathPosition,
    });

    it("never gives a stop behind the bus an ETA smaller than a stop ahead", () => {
      const arrivals = run(metres(23.015));
      const times = stops.map((stop) => arrivals[stop.id]);
      for (let i = 1; i < times.length; i += 1) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1] + 45_000);
      // s1 is behind the bus: it must not be priced as |behind| metres away.
      expect(arrivals.s1).toBeLessThan(arrivals.s2);
      expect(arrivals.s0).toBe(0);
    });

    it("keeps ETAs monotonic when positions are out of order", () => {
      const scrambled = new Map<string, number | null>(stopPositions);
      scrambled.set(key(stops[3]), metres(23.016));
      scrambled.set(key(stops[2]), metres(23.03));
      const arrivals = run(0, scrambled);
      expect(arrivals.s3).toBeGreaterThan(arrivals.s2);
      expect(arrivals.s2).toBeGreaterThan(arrivals.s1);
    });

    it("omits every stop when the bus has no projection instead of mixing straight-line distances", () => {
      expect(run(null)).toEqual({});
    });

    it("omits a stop that cannot be placed on the path", () => {
      const partial = new Map<string, number | null>(stopPositions);
      partial.set(key(stops[2]), null);
      const arrivals = run(0, partial);
      expect(arrivals).not.toHaveProperty("s2");
      expect(arrivals.s3).toBeGreaterThan(arrivals.s1);
    });
  });
});

describe("ETA itinerary start for a reroute that left out passed stops (#659)", () => {
  // Stops about 307 m apart on an east-bound road. The bus is 220 m north of it,
  // past S3 and heading east; its line starts at the bus and plans S4 then S5.
  const stops = Array.from({ length: 6 }, (_, i) => ({ id: `S${i}`, lat: 23, lng: 72 + i * 0.003 }));
  const bus = { lat: 23.002, lng: 72.0105 };
  const path = [bus, { lat: 23, lng: 72.0115 }, stops[4], stops[5]].map(({ lat, lng }) => ({ lat, lng }));

  it("starts at the line's first stop, so stops behind the bus get no ETA and no dwell", () => {
    const publishedNextStopIndex = 2; // the backend still waits at S2, behind the bus
    const start = etaItineraryStartIndex(publishedNextStopIndex, 4);
    expect(start).toBe(4);
    const cache = new StopProjectionCache();
    const stopPositions = cache.positions("k", path, stops, 4);
    const busPathPosition = cache.busPosition("k", bus, 90, start);
    const arrivals = busStopArrivalTimestamps({ busPoint: bus, heading: 90, speedKmh: 40, path,
      remainingStops: stops.slice(start), now: 0, stopPositions, busPathPosition });
    expect(Object.keys(arrivals)).toEqual(["S4", "S5"]);
    // S4 is the line's first stop: travel time only, no dwell for the two stops left out.
    const toS4 = (stopPositions.get(JSON.stringify(["S4", 23, 72.012]))! - busPathPosition!) / (40 / 3.6);
    expect(arrivals.S4 / 1000).toBeCloseTo(toS4, 0);
    expect(arrivals.S5 - arrivals.S4).toBeGreaterThan(45_000);
  });

  it("keeps the published next stop when the line starts at or before it, or carries no start", () => {
    expect(etaItineraryStartIndex(3, 2)).toBe(3);
    expect(etaItineraryStartIndex(3, 3)).toBe(3);
    expect(etaItineraryStartIndex(3, undefined)).toBe(3);
    expect(etaItineraryStartIndex(3, 4.5)).toBe(3);
  });
});
