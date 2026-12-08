import { describe, expect, it } from "vitest";
import { FAR_STOP_CONFIRM_KM, farStopDistanceKm } from "./farStopCheck";

const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }];

describe("farStopDistanceKm", () => {
  it("uses 25 km", () => expect(FAR_STOP_CONFIRM_KM).toBe(25));
  it("returns null when the route has no stops", () => {
    expect(farStopDistanceKm({ lat: 10, lng: 10 }, [])).toBeNull();
  });
  it("returns null for a nearby place", () => {
    expect(farStopDistanceKm({ lat: 23.02, lng: 72.02 }, stops)).toBeNull();
  });
  it("measures from the nearest stop, not the centre", () => {
    const longRoute = [{ lat: 23, lng: 72 }, { lat: 23.2, lng: 72 }];
    expect(farStopDistanceKm({ lat: 23.2, lng: 72.01 }, longRoute)).toBeNull();
  });
  it("returns the distance for a place far away", () => {
    const km = farStopDistanceKm({ lat: 15.5, lng: 73.8 }, stops);
    expect(km).not.toBeNull();
    expect(km!).toBeGreaterThan(800);
  });
});
