import { describe, expect, it } from "vitest";
import {
  BOARDING_STOP_RADIUS_M,
  boardingCodesMatch,
  boardingStopArrival,
  generateBoardingCode,
  normalizeBoardingCode,
  rideStopsForBoarding,
  validateLiveBoardingProjection,
  validateStopSelection,
} from "./boardingPolicy";

describe("boarding policy", () => {
  it("enforces inclusive trusted-fix clock boundaries and exact bus route session binding", () => {
    const now = 1_800_000_000_000;
    const expected = { sessionId: "synthetic_session", busId: "synthetic_bus", routeId: "synthetic_route" };
    const live = { ...expected, status: "active", deviceState: "online", motionState: "stopped", lat: 0, lng: 0, timestamp: now };
    for (const offset of [-60_000, -59_999, 0, 9_999, 10_000]) {
      expect(validateLiveBoardingProjection({ ...live, timestamp: now + offset }, expected, now)).toEqual({ lat: 0, lng: 0 });
    }
    for (const offset of [-60_001, 10_001]) {
      expect(validateLiveBoardingProjection({ ...live, timestamp: now + offset }, expected, now)).toBeNull();
    }
    for (const key of ["sessionId", "busId", "routeId"] as const) {
      expect(validateLiveBoardingProjection({ ...live, [key]: "unrelated" }, expected, now)).toBeNull();
    }
    expect(validateLiveBoardingProjection({ ...live, deviceState: "offline" }, expected, now)).toBeNull();
    expect(validateLiveBoardingProjection({ ...live, status: "completed" }, expected, now)).toBeNull();
  });

  it("accepts only eight valid alphabet characters after display normalization", () => {
    expect(normalizeBoardingCode("ab-z2 349h")).toBe("ABZ2349H");
    for (const input of ["", "ABCDEFG", "ABCDEFGHJ", "ABCDEFGI", "ABCDEFG0", "ABCDEFG1", "ABC.DEF2", null, 123]) {
      expect(normalizeBoardingCode(input)).toBeNull();
    }
  });

  it("generates an unbiased, human-readable 40-bit code", () => {
    expect(generateBoardingCode(Buffer.from([0, 1, 23, 24, 25, 30, 31, 7]))).toBe("ABZ2389H");
    expect(() => generateBoardingCode(Buffer.alloc(7))).toThrow("Insufficient randomness");
  });

  it("normalizes display separators and compares only valid codes", () => {
    expect(normalizeBoardingCode("abz2-349h")).toBe("ABZ2349H");
    expect(boardingCodesMatch("ABZ2349H", "abz2 349h")).toBe(true);
    expect(boardingCodesMatch("ABZ2349H", "ABZ2349I")).toBe(false);
    expect(boardingCodesMatch("short", "short")).toBe(false);
  });

  it("requires route-owned stops in forward order", () => {
    const stops = [{ id: "s1" }, { id: "s2" }, { id: "s3" }];
    expect(validateStopSelection(stops, "s1", "s3", "forward")).toEqual({
      boardingStopId: "s1",
      alightingStopId: "s3",
    });
    expect(validateStopSelection(stops, "s2", null, "forward")).toBeNull();
    expect(validateStopSelection(stops, "s2", undefined, "forward")).toBeNull();
    expect(validateStopSelection(stops, "missing", null, "forward")).toBeNull();
    expect(validateStopSelection(stops, "s2", "s2", "forward")).toBeNull();
    expect(validateStopSelection(stops, "s3", "s1", "forward")).toBeNull();
  });

  it("requires route-owned stops in reverse travel order", () => {
    const stops = [{ id: "a" }, { id: "middle" }, { id: "z" }];
    expect(validateStopSelection(stops, "z", "a", "reverse")).toEqual({
      boardingStopId: "z",
      alightingStopId: "a",
    });
    expect(validateStopSelection(stops, "middle", "a", "reverse")).toEqual({
      boardingStopId: "middle",
      alightingStopId: "a",
    });
    expect(validateStopSelection(stops, "a", "z", "reverse")).toBeNull();
  });

  it("binds a fresh trusted projection to the exact live session", () => {
    const now = 1_800_000_000_000;
    const expected = { sessionId: "session_1", busId: "bus_1", routeId: "route_1" };
    const live = {
      ...expected,
      status: "active",
      deviceState: "online",
      motionState: "stopped",
      lat: 23,
      lng: 72.5,
      timestamp: now - 30_000,
    };
    expect(validateLiveBoardingProjection(live, expected, now)).toEqual({ lat: 23, lng: 72.5 });
    expect(validateLiveBoardingProjection({ ...live, sessionId: "other" }, expected, now)).toBeNull();
    expect(validateLiveBoardingProjection({ ...live, timestamp: now - 60_001 }, expected, now)).toBeNull();
    expect(validateLiveBoardingProjection({ ...live, timestamp: now + 10_001 }, expected, now)).toBeNull();
    expect(validateLiveBoardingProjection({ ...live, motionState: "uncertain" }, expected, now)).toBeNull();
  });

  it("indexes stops as the trip-state worker does: located stops only, in travel order", () => {
    const stops = [
      { id: "a", lat: 23, lng: 72.5 },
      { id: "unlocated" },
      { id: "b", lat: 23.01, lng: 72.5 },
      { id: "far", lat: 91, lng: 72.5 },
      { id: "c", lat: 23.02, lng: 72.5 },
    ];
    expect(rideStopsForBoarding(stops, "forward").map(stop => stop.id)).toEqual(["a", "b", "c"]);
    expect(rideStopsForBoarding(stops, "reverse").map(stop => stop.id)).toEqual(["c", "b", "a"]);
    expect(rideStopsForBoarding(undefined, "forward")).toEqual([]);
  });

  describe("bus arrival at the boarding stop", () => {
    const now = 1_800_000_000_000;
    const metresPerDegree = 6_371_000 * Math.PI / 180;
    const expected = { sessionId: "session_1", busId: "bus_1", routeId: "route_1" };
    const stops = rideStopsForBoarding([
      { id: "s1", lat: 23, lng: 72.5 },
      { id: "s2", lat: 23.02, lng: 72.5 },
      { id: "s3", lat: 23.04, lng: 72.5 },
    ], "forward");
    const live = {
      ...expected, status: "active", deviceState: "online", motionState: "moving",
      lat: 23.01, lng: 72.5, timestamp: now - 1_000, currentStopIndex: 1,
    };
    const trip = (boardingStopId: string, alightingStopId: string) => ({ boardingStopId, alightingStopId });

    it("is reached once progress puts the stop behind the bus", () => {
      expect(boardingStopArrival(live, expected, stops, trip("s1", "s3"), now)).toBe("reached");
      // Progress alone is enough: an old fix from an offline tracker still counts.
      expect(boardingStopArrival({ ...live, timestamp: now - 3_600_000, deviceState: "offline" }, expected, stops, trip("s1", "s3"), now)).toBe("reached");
    });

    it("is reached while the bus is at the stop for this session only", () => {
      const atS2 = { ...live, lat: 23.02, currentStopIndex: 2, atStop: { sessionId: "session_1", index: 1 } };
      expect(boardingStopArrival(atS2, expected, stops, trip("s2", "s3"), now)).toBe("reached");
      const origin = { ...live, lat: 22.9, timestamp: now - 3_600_000, currentStopIndex: 0, atStop: { sessionId: "session_1", index: 0 } };
      expect(boardingStopArrival(origin, expected, stops, trip("s1", "s2"), now)).toBe("reached");
      const otherSession = { ...origin, atStop: { sessionId: "old_session", index: 0 } };
      expect(boardingStopArrival(otherSession, expected, stops, trip("s1", "s2"), now)).toBe("unavailable");
    });

    it("is reached when the bus's own fresh fix is within the radius of the stop, and not beyond", () => {
      const near = (metres: number) => ({ ...live, lat: 23.02 - metres / metresPerDegree });
      expect(BOARDING_STOP_RADIUS_M).toBe(150);
      expect(boardingStopArrival(near(149.9), expected, stops, trip("s2", "s3"), now)).toBe("reached");
      expect(boardingStopArrival(near(150.5), expected, stops, trip("s2", "s3"), now)).toBe("not_yet");
      expect(boardingStopArrival(live, expected, stops, trip("s2", "s3"), now)).toBe("not_yet");
    });

    it("needs a fresh trusted fix when progress has not reached the stop", () => {
      const near = { ...live, lat: 23.02 };
      expect(boardingStopArrival({ ...near, timestamp: now - 60_001 }, expected, stops, trip("s2", "s3"), now)).toBe("unavailable");
      expect(boardingStopArrival({ ...near, motionState: "uncertain" }, expected, stops, trip("s2", "s3"), now)).toBe("unavailable");
      expect(boardingStopArrival({ ...near, deviceState: "offline" }, expected, stops, trip("s2", "s3"), now)).toBe("unavailable");
    });

    it("reports a trip the bus has passed both stops of, unless it is at the destination", () => {
      const pastS2 = { ...live, lat: 23.03, currentStopIndex: 2 };
      expect(boardingStopArrival(pastS2, expected, stops, trip("s1", "s2"), now)).toBe("trip_passed");
      expect(boardingStopArrival({ ...pastS2, atStop: { sessionId: "session_1", index: 1 } }, expected, stops, trip("s1", "s2"), now)).toBe("reached");
    });

    it("is unavailable without this session's active live record or a tracked trip", () => {
      expect(boardingStopArrival(null, expected, stops, trip("s1", "s3"), now)).toBe("unavailable");
      for (const key of ["sessionId", "busId", "routeId"] as const) {
        expect(boardingStopArrival({ ...live, [key]: "other" }, expected, stops, trip("s1", "s3"), now)).toBe("unavailable");
      }
      expect(boardingStopArrival({ ...live, status: "completed" }, expected, stops, trip("s1", "s3"), now)).toBe("unavailable");
      expect(boardingStopArrival(live, expected, stops, trip("missing", "s3"), now)).toBe("unavailable");
      expect(boardingStopArrival(live, expected, stops, trip("s3", "s1"), now)).toBe("unavailable");
    });

    it("ignores malformed progress and falls back to the bus's fix", () => {
      for (const currentStopIndex of [-1, 1.5, "1", null, Number.NaN]) {
        const atS2 = { ...live, lat: 23.02, currentStopIndex };
        expect(boardingStopArrival(atS2, expected, stops, trip("s2", "s3"), now)).toBe("reached");
        expect(boardingStopArrival({ ...live, currentStopIndex }, expected, stops, trip("s1", "s3"), now)).toBe("not_yet");
      }
    });

    // Closely spaced stops, and pins the route passes twice (a loop, or an
    // out-and-back's opposite kerbs), put a later stop within the radius of a
    // bus still short of the stops before it. Only the stop it is heading to
    // may be reached by its fix.
    it("uses the bus's fix only for the stop it is heading to", () => {
      const metres = (value: number) => value / metresPerDegree;
      const close = rideStopsForBoarding([
        { id: "o", lat: 23, lng: 72.5 },
        { id: "near", lat: 23 + metres(100), lng: 72.5 },
        { id: "far", lat: 23.02, lng: 72.5 },
        // The way back passes the origin again.
        { id: "back", lat: 23 + metres(30), lng: 72.5 + metres(20) },
        { id: "end", lat: 22.98, lng: 72.5 },
      ], "forward");
      // Waiting at the origin before departure: the next stop, 100 m away, is not reached.
      const waiting = { ...live, lat: 23, lng: 72.5, motionState: "stopped", currentStopIndex: 0,
        atStop: { sessionId: "session_1", index: 0 } };
      expect(boardingStopArrival(waiting, expected, close, trip("o", "far"), now)).toBe("reached");
      expect(boardingStopArrival(waiting, expected, close, trip("near", "far"), now)).toBe("not_yet");
      expect(boardingStopArrival(waiting, expected, close, trip("back", "end"), now)).toBe("not_yet");
      // Heading to "near" from the origin, inside the radius: reached.
      const leaving = { ...waiting, lat: 23 + metres(10), motionState: "moving", currentStopIndex: 1, atStop: null };
      expect(boardingStopArrival(leaving, expected, close, trip("near", "far"), now)).toBe("reached");
      // Still short of "far": the return stop beside the origin is not reached.
      expect(boardingStopArrival(leaving, expected, close, trip("back", "end"), now)).toBe("not_yet");
      // Short of the stop it heads to, a later stop is not reached, even with no fresh fix to measure.
      expect(boardingStopArrival({ ...leaving, timestamp: now - 600_000 }, expected, close, trip("back", "end"), now)).toBe("not_yet");
    });
  });

  describe("live bus coordinates", () => {
    const now = 1_800_000_000_000;
    const expected = { sessionId: "session_1", busId: "bus_1", routeId: "route_1" };
    const live = {
      ...expected,
      status: "active",
      deviceState: "online",
      motionState: "stopped",
      lat: 23,
      lng: 72.5,
      timestamp: now - 1_000,
    };

    describe.each(["lat", "lng"] as const)("%s", (axis) => {
      it.each([
        null, undefined, "", " ", false, true, "23", [], [23], {},
        Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
      ])("rejects malformed coordinate %p", (value) => {
        expect(validateLiveBoardingProjection({ ...live, [axis]: value }, expected, now)).toBeNull();
      });

      it.each([-1, 1])("rejects a coordinate beyond the range in direction %s", (sign) => {
        const limit = axis === "lat" ? 90 : 180;
        expect(validateLiveBoardingProjection({ ...live, [axis]: sign * (limit + 0.001) }, expected, now)).toBeNull();
      });
    });

    it.each([
      { lat: 0, lng: 0 },
      { lat: 0, lng: 72.5 },
      { lat: 23, lng: 0 },
      { lat: -90, lng: -180 },
      { lat: 90, lng: 180 },
    ])("accepts valid numeric coordinates %p", (position) => {
      expect(validateLiveBoardingProjection({ ...live, ...position }, expected, now)).toEqual(position);
    });
  });
});
