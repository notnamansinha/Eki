import { describe, expect, it } from "vitest";
import { BUS_EXPIRY_MS, SILENT_RIDE_RETENTION_MS } from "./liveBusFreshness";
import {
  normalizePassengerLiveBus,
  normalizePassengerMapBus,
  passengerLiveBuses,
  passengerLiveBusSelectionKey,
  passengerTripStates,
  reusePassengerMapBus,
} from "./passengerLiveBus";

const now = 2_000_000_000_000;

function telemetry(overrides: Record<string, unknown> = {}) {
  return {
    busId: "Bus01",
    routeId: "route_1",
    lat: 23.03,
    lng: 72.47,
    heading: 70,
    speed: 22,
    timestamp: now - 1_000,
    deviceState: "online",
    tripState: "pre_departure",
    motionState: "moving",
    status: "offline",
    ...overrides,
  };
}

describe("passenger live-bus normalization", () => {
  it("reuses unchanged bus identity while changing only the updated bus", () => {
    const raw = { lat: 23.03, lng: 72.47, speed: 20, heading: 70, motionState: "moving", seq: 1, sampledAt: now - 1000 };
    const service = { status: "active", sessionId: "session_1", direction: "forward" };
    const first = normalizePassengerMapBus("Bus01_route_1", telemetry({ ...service, rawLocation: raw }), now)!;
    const unchanged = normalizePassengerMapBus("Bus01_route_1", telemetry({ ...service, rawLocation: { ...raw } }), now)!;
    expect(reusePassengerMapBus(first, unchanged)).toBe(first);
    const moved = normalizePassengerMapBus("Bus01_route_1", telemetry({ ...service, rawLocation: { ...raw, lat: 23.04 }, lat: 23.04 }), now)!;
    expect(reusePassengerMapBus(first, moved)).toBe(moved);
    const rerouted = normalizePassengerMapBus("Bus01_route_1", telemetry({ ...service, rawLocation: raw, routeVersion: 2 }), now)!;
    expect(reusePassengerMapBus(first, rerouted)).toBe(rerouted);
  });
  it("reuses a bus whose unobserved stop list arrives as an equal new array, and replaces it when the list changes", () => {
    const raw = { lat: 23.03, lng: 72.47, speed: 20, heading: 70, motionState: "moving", seq: 1, sampledAt: now - 1000 };
    const base = normalizePassengerMapBus("Bus01_route_1", telemetry({ status: "active", sessionId: "session_1", direction: "forward", rawLocation: raw }), now)!;
    const first = { ...base, unobservedStopIndices: [1, 3] };
    expect(reusePassengerMapBus(first, { ...base, unobservedStopIndices: [1, 3] })).toBe(first);
    for (const changed of [[1], [1, 3, 4], [1, 4], [3, 1], []]) {
      const next = { ...base, unobservedStopIndices: changed };
      expect(reusePassengerMapBus(first, next)).toBe(next);
    }
    const withoutList = { ...base };
    expect(reusePassengerMapBus(first, withoutList)).toBe(withoutList);
    // Equal elements in an array never match an object with the same keys.
    const objectLike = { ...base, unobservedStopIndices: { 0: 1, 1: 3 } as unknown as number[] };
    expect(reusePassengerMapBus(first, objectLike)).toBe(objectLike);
  });
  it.each([-1, 201])("rejects out-of-range speed %s at both passenger boundaries", speed => {
    const service = telemetry({ status: "active", sessionId: "session_1", direction: "forward", speed });
    expect(normalizePassengerLiveBus("Bus01_route_1", service, now)).toBeNull();
    expect(normalizePassengerMapBus("Bus01_route_1", telemetry({speed}), now)).toBeNull();
  });
  it.each([0, 200])("accepts speed endpoint %s and recovers after an invalid snapshot", speed => {
    const service = telemetry({ status: "active", sessionId: "session_1", direction: "forward", speed });
    expect(normalizePassengerLiveBus("Bus01_route_1", {...service,speed:201}, now)).toBeNull();
    expect(normalizePassengerLiveBus("Bus01_route_1", service, now)?.speed).toBe(speed);
    expect(normalizePassengerMapBus("Bus01_route_1", telemetry({speed}), now)?.speed).toBe(speed);
  });
  it.each([{speed:-1}, {speed:201}, {heading:-1}, {heading:360}])("rejects invalid raw motion ranges %j", invalid => {
    const rawLocation = {lat:23.03,lng:72.47,speed:22,heading:70,gpsHdop:1,motionState:"moving",seq:1,sampledAt:now-1000,...invalid};
    expect(normalizePassengerLiveBus("Bus01_route_1",telemetry({status:"active",sessionId:"session_1",direction:"forward",rawLocation}),now)).toBeNull();
    expect(normalizePassengerMapBus("Bus01_route_1",telemetry({rawLocation}),now)).toBeNull();
  });
  it.each([-1,360])("rejects top-level heading %s", heading => {
    expect(normalizePassengerMapBus("Bus01_route_1",telemetry({heading}),now)).toBeNull();
  });
  it("does not advertise a fresh powered device as passenger service", () => {
    const bus = normalizePassengerLiveBus("Bus01_route_1", telemetry(), now);
    expect(bus).toBeNull();
  });

  it.each([undefined, null, "sideways"])(
    "keeps an active ride visible while direction %p remains pending",
    (direction) => {
      const pending = telemetry({
        status: "active",
        sessionId: "session_pending",
        direction,
        directionState: "pending",
      });

      expect(normalizePassengerLiveBus("Bus01_route_1", pending, now))
        .toMatchObject({
          sessionId: "session_pending",
          direction,
          directionState: "pending",
        });
      expect(passengerLiveBuses({ Bus01_route_1: pending }, now))
        .toHaveLength(1);
    },
  );

  it("keeps a ride in service at its last known position, marked offline, until 90 minutes after its last fix", () => {
    const ride = telemetry({ status: "active", sessionId: "session_1", tripState: "in_service", direction: "forward" });
    const silent = (ageMs: number, extra: Record<string, unknown> = {}) => ({ ...ride, deviceState: "offline", signalState: "lost", timestamp: now - ageMs, ...extra });
    for (const bus of [silent(60_000), silent(45 * 60_000), silent(89 * 60_000), { ...silent(6 * 60_000), deviceState: "online" }]) {
      expect(normalizePassengerLiveBus("Bus01_route_1", bus, now))
        .toMatchObject({ sessionId: "session_1", tripState: "in_service", lat: ride.lat, lng: ride.lng, timestamp: bus.timestamp, deviceState: bus.deviceState });
      expect(normalizePassengerMapBus("Bus01_route_1", bus, now)?.sessionId).toBe("session_1");
    }
    for (const age of [SILENT_RIDE_RETENTION_MS, 91 * 60_000, -10_001]) expect(normalizePassengerLiveBus("Bus01_route_1", silent(age), now)).toBeNull();
    expect(normalizePassengerLiveBus("Bus01_route_1", { ...silent(0), timestamp: undefined }, now)).toBeNull();
    // Over, or nowhere to show it.
    for (const change of [{ tripState: "completed" }, { status: "offline" }, { sessionId: undefined }, { lat: undefined }, { automaticServicePaused: true }]) {
      expect(normalizePassengerLiveBus("Bus01_route_1", silent(60_000, change), now)).toBeNull();
    }
  });

  it("shows a fresh ride awaiting departure and hides it like an offline device once its receiver is offline", () => {
    const fresh = telemetry({
      status: "active",
      sessionId: "session_1",
      tripState: "pre_departure",
      direction: "forward",
    });
    const stale = { ...fresh, timestamp: now - BUS_EXPIRY_MS };

    expect(normalizePassengerLiveBus("Bus01_route_1", fresh, now)?.sessionId)
      .toBe("session_1");
    expect(normalizePassengerLiveBus("Bus01_route_1", stale, now)).toBeNull();
    expect(normalizePassengerLiveBus("Bus01_route_1", { ...fresh, deviceState: "offline" }, now)).toBeNull();
  });

  it("hides stale sessionless and completed buses", () => {
    expect(
      normalizePassengerLiveBus(
        "Bus01_route_1",
        telemetry({ timestamp: now - BUS_EXPIRY_MS }),
        now,
      ),
    ).toBeNull();
    expect(
      normalizePassengerLiveBus(
        "Bus01_route_1",
        telemetry({
          status: "active",
          sessionId: "session_1",
          tripState: "completed",
          direction: "forward",
        }),
        now,
      ),
    ).toBeNull();
  });

  it("rejects invalid routes, coordinates, timestamps, and enum values", () => {
    const malformed = [
      telemetry({ routeId: "" }),
      telemetry({ lat: 91 }),
      telemetry({ lng: Number.NaN }),
      telemetry({ timestamp: now + 10_001 }),
      telemetry({ status: "unknown" }),
      telemetry({ deviceState: "unknown" }),
      telemetry({ motionState: "flying" }),
      telemetry({ tripState: "paused" }),
    ];
    for (const value of malformed) {
      expect(normalizePassengerLiveBus("Bus01_route_1", value, now)).toBeNull();
    }
  });

  it("recovers an underscored bus id from a legacy node key", () => {
    const legacy = telemetry({
      busId: undefined,
      routeId: "route_01",
      status: "active",
      sessionId: "session_legacy",
      direction: "forward",
    });
    expect(
      normalizePassengerLiveBus("bus_01_route_01", legacy, now)?.busId,
    ).toBe("bus_01");
    expect(normalizePassengerLiveBus("node:bus_01_route_01", legacy, now)?.busId)
      .toBe("bus_01");
    expect(normalizePassengerLiveBus("unrelated", legacy, now)).toBeNull();
  });

  it("hides a stale active legacy ride", () => {
    const bus = normalizePassengerLiveBus(
      "Bus01_route_1",
      {
        busId: "Bus01",
        routeId: "route_1",
        lat: 23.03,
        lng: 72.47,
        status: "active",
        sessionId: "session_1",
        tripState: "pre_departure",
        direction: "reverse",
      },
      now,
    );
    expect(bus).toBeNull();
  });

  it("keeps only complete services and retains stable selection keys", () => {
    const buses = passengerLiveBuses(
      {
        Bus01_route_1: telemetry(),
        Bus02_route_1: telemetry({
          busId: "Bus02",
          sessionId: "session_2",
          status: "active",
          direction: "forward",
        }),
        stale: telemetry({ busId: "Bus03", timestamp: now - BUS_EXPIRY_MS }),
      },
      now,
    );
    expect(buses.map((bus) => bus.busId)).toEqual(["Bus02"]);
    expect(passengerLiveBusSelectionKey(buses[0])).toBe("session:session_2");
    expect(passengerLiveBusSelectionKey({
      ...telemetry(),
      busId: "Bus01",
      routeId: "route_1",
    } as never)).toBe("bus:route_1:Bus01");
  });

  it("observes a completed session even though that bus is no longer visible", () => {
    const completed = telemetry({
      status: "active",
      sessionId: "session_done",
      tripState: "completed",
      direction: "forward",
    });
    const snapshot = { Bus01_route_1: completed };

    expect(passengerLiveBuses(snapshot, now)).toEqual([]);
    expect(passengerTripStates(snapshot)).toEqual(
      new Map([["session_done", "completed"]]),
    );
  });

  it("ignores malformed session lifecycle observations", () => {
    expect(
      passengerTripStates({
        missingSession: { tripState: "completed" },
        emptySession: { sessionId: "", tripState: "completed" },
        invalidState: { sessionId: "session_1", tripState: "paused" },
        valid: { sessionId: "session_2", tripState: "in_service" },
      }),
    ).toEqual(new Map([["session_2", "in_service"]]));
  });
});

describe("passenger location preview", () => {
  it.each(["stopped", "moving"])("shows an online %s bus without a ride or matched geometry", motionState => {
    const bus = normalizePassengerMapBus("Bus01_route_1", telemetry({
      speed: motionState === "stopped" ? 0 : 20, motionState,
      sessionId: "leftover-session", direction: "reverse", currentStopIndex: 4,
    }), now);
    expect(bus).toMatchObject({ busId: "Bus01", lat: 23.03, lng: 72.47, deviceState: "online" });
    expect(bus?.sessionId).toBeUndefined(); expect(bus?.tripState).toBeUndefined();
    expect(bus?.direction).toBeUndefined(); expect(bus?.currentStopIndex).toBeUndefined();
  });
  it.each([{ timestamp: now - BUS_EXPIRY_MS }, { deviceState: "offline" }, { lat: undefined }, { lat: 91 }, { tripState: "completed" }])("rejects unavailable GPS preview: %o", overrides => {
    expect(normalizePassengerMapBus("Bus01_route_1", telemetry(overrides), now)).toBeNull();
  });
});

describe("automatic return completion observation", () => {
  it("retains the predecessor completion even when no terminal snapshot was delivered", () => {
    expect(passengerTripStates({ bus: { sessionId: "return", tripState: "pre_departure", automaticTurnaround: true, previousSessionId: "joined" } }))
      .toEqual(new Map([["joined", "completed"], ["return", "pre_departure"]]));
    for (const bus of [{ previousSessionId: "joined" }, { automaticTurnaround: true, previousSessionId: "bad/path" }, { automaticTurnaround: true, previousSessionId: "return" }]) {
      expect(passengerTripStates({ bus: { sessionId: "return", tripState: "pre_departure", ...bus } }).has("joined")).toBe(false);
    }
  });
});
