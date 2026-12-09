import { describe, expect, it } from "vitest";
import { OFF_ROAD_STOP_THRESHOLD_M, stopRoadOffsets } from "./stopRoadOffset";

const road = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72 }];
const metresEast = (m: number) => m / (111_320 * Math.cos((23.005 * Math.PI) / 180));

describe("stopRoadOffsets", () => {
  it("uses the arrival radius as the threshold", () => {
    expect(OFF_ROAD_STOP_THRESHOLD_M).toBe(40);
  });

  it("measures distance and flags only pins beyond the threshold", () => {
    const [near, far] = stopRoadOffsets([
      { lat: 23.005, lng: 72 + metresEast(20) },
      { lat: 23.005, lng: 72 + metresEast(54) },
    ], road);
    expect(near.distanceM).toBeCloseTo(20, 0);
    expect(near.offRoad).toBe(false);
    expect(far.distanceM).toBeCloseTo(54, 0);
    expect(far.offRoad).toBe(true);
    expect(far.changedSinceLine).toBe(false);
    expect(far.snapPoint!.lng).toBeCloseTo(72, 6);
    expect(far.snapPoint!.lat).toBeCloseTo(23.005, 5);
  });

  it("handles a far-off pin, two stops on the same point and a line with a repeated vertex", () => {
    // A pin 5 km out (e.g. in the sea) is measured and snaps onto the line itself.
    const [far] = stopRoadOffsets([{ lat: 23.005, lng: 72 + metresEast(5_000) }], road);
    expect(far.offRoad).toBe(true);
    // Within 0.5%: this helper uses 111,320 m per degree, the snapper a 6,371 km sphere.
    expect(Math.abs(far.distanceM! - 5_000)).toBeLessThan(25);
    expect(far.snapPoint).toMatchObject({ lng: 72 });
    // Duplicate vertices give a zero-length segment; no NaN may leak out.
    const repeated = [road[0], road[0], { lat: 23.005, lng: 72 }, { lat: 23.005, lng: 72 }, road[1]];
    const [first, second, bad] = stopRoadOffsets([
      { lat: 23.005, lng: 72 + metresEast(54) },
      { lat: 23.005, lng: 72 + metresEast(54) },
      { lat: Number.NaN, lng: 72 },
    ], repeated);
    expect(first).toEqual(second);
    expect(first.distanceM).toBeCloseTo(54, 0);
    expect(Number.isFinite(first.snapPoint!.lat) && Number.isFinite(first.snapPoint!.lng)).toBe(true);
    expect(bad).toEqual({ distanceM: null, offRoad: false, snapPoint: null, changedSinceLine: false });
    // A line of one repeated point is not a road line.
    expect(stopRoadOffsets([{ lat: 23, lng: 72.001 }], [road[0]])[0].distanceM).toBeNull();
  });

  it("reports no offset when there is no road line", () => {
    expect(stopRoadOffsets([{ lat: 23, lng: 72 }], [])).toEqual([
      { distanceM: null, offRoad: false, snapPoint: null, changedSinceLine: false },
    ]);
  });

  it("measures only pins at a position the line was computed for, and leaves added or moved pins unflagged", () => {
    const saved = { id: "saved", lat: 23.005, lng: 72 + metresEast(54) };
    const snapped = { id: "snapped", lat: 23.006, lng: 72 };
    const linePins = new Map([
      ["saved", [{ lat: saved.lat, lng: saved.lng }]],
      ["moved", [{ lat: 23.002, lng: 72 }]],
      ["snapped", [{ lat: 23.006, lng: 72 + metresEast(60) }, { lat: 23.006, lng: 72 }]],
    ]);
    const [kept, moved, added, snappedPin] = stopRoadOffsets([
      saved,
      { id: "moved", lat: 23.002, lng: 72 + metresEast(300) },
      { id: "added", lat: 23.004, lng: 72 + metresEast(300) },
      snapped,
    ], road, linePins);
    expect(kept).toMatchObject({ offRoad: true, changedSinceLine: false });
    expect(kept.distanceM).toBeCloseTo(54, 0);
    for (const changed of [moved, added]) {
      expect(changed).toEqual({ distanceM: null, offRoad: false, snapPoint: null, changedSinceLine: true });
    }
    expect(snappedPin).toMatchObject({ offRoad: false, changedSinceLine: false });
    expect(snappedPin.distanceM).toBeCloseTo(0, 3);
  });
});
