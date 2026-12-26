import { describe, expect, it } from "vitest";
import { nextBoardingBarRide } from "./boardingBarRide";

const bus = (sessionId?: string, busId = "Bus01") => ({ routeId: "route_02", busId, sessionId });

describe("the ride a boarding bar belongs to", () => {
  it("keeps the bar while the ride goes on, and when a waiting bus starts its first ride", () => {
    const waiting = nextBoardingBarRide(null, bus());
    expect(nextBoardingBarRide(waiting, bus())).toBe(waiting);
    const started = nextBoardingBarRide(waiting, bus("ride-1"));
    expect(started).toMatchObject({ key: waiting.key, sessionId: "ride-1" });
    expect(nextBoardingBarRide(started, bus("ride-1"))).toBe(started);
  });
  it("replaces it for the next ride, after a ride, and for another bus, so nothing joined carries over", () => {
    const started = nextBoardingBarRide(nextBoardingBarRide(null, bus()), bus("ride-1"));
    const keys = [started.key, nextBoardingBarRide(started, bus("ride-2")).key, nextBoardingBarRide(started, bus("ride-1", "Bus02")).key];
    expect(new Set(keys).size).toBe(3);
    // After ride 1 the bus waits again: that bar is not the one ride 1 was joined in.
    const between = nextBoardingBarRide(nextBoardingBarRide(null, bus("ride-1")), bus());
    expect(between.key).not.toBe(nextBoardingBarRide(null, bus("ride-1")).key);
  });
});
