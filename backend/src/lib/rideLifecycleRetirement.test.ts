import { describe, expect, it } from "vitest";
import { retireRideLifecycle } from "./rideLifecycleRetirement";

const live = {
  busId: "bus_1", routeId: "route_1", status: "active", tripState: "in_service", sessionId: "s1", driverId: "d1",
  direction: "forward", currentStopIndex: 2, passengers: { p1: true }, lat: 23, lng: 72, timestamp: 1,
  adminOnlyReturn: true, outage: { sessionId: "s1", since: 0, until: 1 }, turnedBack: { sessionId: "s1", at: 1 },
  automaticServicePaused: false, automaticServiceState: null, serviceSetupPending: true,
};

describe("retireRideLifecycle", () => {
  it("removes the ride fields and keeps the position either way", () => {
    for (const pause of [true, false]) {
      const retired = retireRideLifecycle({ ...live }, { pause });
      for (const field of ["sessionId", "driverId", "direction", "tripState", "currentStopIndex", "passengers",
        "adminOnlyReturn", "outage", "turnedBack"]) {
        expect(retired, `${pause} ${field}`).not.toHaveProperty(field);
      }
      expect(retired).toMatchObject({ busId: "bus_1", lat: 23, lng: 72, status: "offline", serviceSetupPending: false });
      expect(retired.lifecycleUpdatedAt).toEqual({ ".sv": "timestamp" });
    }
  });

  it("pauses automatic service when an operator ended the ride", () => {
    expect(retireRideLifecycle({ ...live }, { pause: true }))
      .toMatchObject({
        automaticServicePaused: true, automaticServiceState: "paused",
        automaticPauseReason: "manual_end_early", automaticPauseDeparted: false,
      });
  });

  it("leaves the pause fields as they were for a cleanup retirement", () => {
    expect(retireRideLifecycle({ ...live }, { pause: false }))
      .toMatchObject({ automaticServicePaused: false, automaticServiceState: null });
    expect(retireRideLifecycle({ ...live, automaticServicePaused: true }, { pause: false }))
      .toMatchObject({ automaticServicePaused: true });
  });
});
