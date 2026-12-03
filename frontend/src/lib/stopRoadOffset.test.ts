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
    expect(far.snapPoint!.lng).toBeCloseTo(72, 6);
    expect(far.snapPoint!.lat).toBeCloseTo(23.005, 5);
  });

  it("reports no offset when there is no road line", () => {
    expect(stopRoadOffsets([{ lat: 23, lng: 72 }], [])).toEqual([
      { distanceM: null, offRoad: false, snapPoint: null },
    ]);
  });
});
