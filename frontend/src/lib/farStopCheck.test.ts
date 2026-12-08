import { describe, expect, it } from "vitest";
import { SERVICE_AREA } from "@/config/maps";
import { FAR_STOP_CONFIRM_KM, farStopWarning } from "./farStopCheck";

const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }];

describe("farStopWarning", () => {
  it("uses 25 km from the route's stops and the 100 km service area", () => {
    expect(FAR_STOP_CONFIRM_KM).toBe(25);
    expect(SERVICE_AREA.radiusKm).toBe(100);
  });
  it("returns null for a nearby place", () => {
    expect(farStopWarning({ lat: 23.02, lng: 72.02 }, stops)).toBeNull();
  });
  it("measures from the nearest stop, not the centre or the first stop", () => {
    // About 1 km from the second stop, 33 km from the stops' centre and 67 km from the first stop.
    const longRoute = [{ lat: 23, lng: 72 }, { lat: 23.6, lng: 72 }];
    expect(farStopWarning({ lat: 23.6, lng: 72.01 }, longRoute)).toBeNull();
  });
  it("allows a place just under 25 km from the nearest stop", () => {
    // 24.96 km due north of the stop.
    expect(farStopWarning({ lat: 23.2245, lng: 72 }, [{ lat: 23, lng: 72 }])).toBeNull();
  });
  it("flags a place just over 25 km from the nearest stop", () => {
    // 25.04 km due north of the stop.
    const far = farStopWarning({ lat: 23.2252, lng: 72 }, [{ lat: 23, lng: 72 }]);
    expect(far?.from).toBe("stops");
    expect(far?.km).toBeCloseTo(25.04, 2);
  });
  it("returns the distance for a place far away", () => {
    const far = farStopWarning({ lat: 15.5, lng: 73.8 }, stops);
    expect(far?.from).toBe("stops");
    expect(far!.km).toBeGreaterThan(800);
  });

  describe("on a route with no located stops", () => {
    it("allows a place inside the Ahmedabad service area", () => {
      expect(farStopWarning({ lat: 23.1, lng: 72.54 }, [])).toBeNull();
      // 64 km from the centre: past the 25 km stop limit but inside the 100 km service area.
      expect(farStopWarning({ lat: 23.6, lng: 72.5714 }, [])).toBeNull();
      // The synthetic fixture world (23, 72), about 58 km west, stays inside.
      expect(farStopWarning({ lat: 23, lng: 72 }, [])).toBeNull();
    });
    it("flags a place just outside the service area", () => {
      // 99.94 km and 100.05 km due north of the centre.
      expect(farStopWarning({ lat: 23.9213, lng: 72.5714 }, [])).toBeNull();
      expect(farStopWarning({ lat: 23.9223, lng: 72.5714 }, [])?.from).toBe("service-area");
    });
    it("flags a same-name place in another state, measured from the service area", () => {
      const far = farStopWarning({ lat: 21.450065, lng: 81.38943 }, []);
      expect(far?.from).toBe("service-area");
      expect(far?.km).toBeCloseTo(924, 0);
    });
    it("treats stops without coordinates as no stops", () => {
      const unlocated = [{ lat: Number.NaN, lng: 72 }];
      expect(farStopWarning({ lat: 21.450065, lng: 81.38943 }, unlocated)?.from).toBe("service-area");
    });
  });
});
