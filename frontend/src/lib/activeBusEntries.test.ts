import { describe, expect, it } from "vitest";
import { BUS_EXPIRY_MS } from "./liveBusFreshness";
import {
  filterActiveBusEntries,
  countActiveServices,
  devicePresence,
  isActiveService,
  isActiveBusEntry,
  isFleetBusEntry,
  passengerRideSessionId,
  openRideSessionId,
  rideServiceState,
  withLastKnownLocations,
} from "./activeBusEntries";

describe("passengerRideSessionId", () => {
  const ride = { sessionId: "ride", status: "active", tripState: "in_service", direction: "forward", directionState: "resolved" } as const;
  it("names an open ride, however long its tracker has been silent", () => {
    expect(passengerRideSessionId(ride)).toBe("ride");
    expect(passengerRideSessionId({ ...ride, tripState: "pre_departure" })).toBe("ride");
  });
  // The server refuses messages until it knows which way the bus runs.
  it("names no ride while the direction is pending", () => {
    expect(passengerRideSessionId({ ...ride, tripState: "pre_departure", direction: null, directionState: "pending" })).toBeUndefined();
  });
  it("names no ride for an admin-only return, a completed ride or a missing bus", () => {
    expect(passengerRideSessionId({ ...ride, adminOnlyReturn: true })).toBeUndefined();
    expect(passengerRideSessionId({ ...ride, tripState: "completed" })).toBeUndefined();
    expect(passengerRideSessionId(undefined)).toBeUndefined();
    expect(passengerRideSessionId(null)).toBeUndefined();
  });
});

describe("openRideSessionId", () => {
  const ride = { status: "active", sessionId: "s1", direction: "forward", directionState: "resolved" } as const;
  it("names the session while the ride is open, whatever its tracker does", () => {
    expect(openRideSessionId({ ...ride, tripState: "in_service" })).toBe("s1");
    expect(openRideSessionId({ ...ride, tripState: "pre_departure" })).toBe("s1");
    expect(openRideSessionId({ ...ride, tripState: "pre_departure", direction: null, directionState: "pending" })).toBe("s1");
    const silent = { ...ride, tripState: "in_service", deviceState: "offline", timestamp: 1 } as const;
    expect(openRideSessionId(silent)).toBe("s1");
  });
  it("is undefined once the ride has ended or never started", () => {
    expect(openRideSessionId({ ...ride, tripState: "completed" })).toBeUndefined();
    expect(openRideSessionId({ ...ride, status: "offline", tripState: "in_service" })).toBeUndefined();
    expect(openRideSessionId({ ...ride, sessionId: "", tripState: "in_service" })).toBeUndefined();
    expect(openRideSessionId({ status: "active", tripState: "in_service", direction: "forward" })).toBeUndefined();
    expect(openRideSessionId(undefined)).toBeUndefined();
  });
});

describe("presence and passenger service state", () => {
  const now = 2_000_000_000_000;

  it("keeps device presence independent from ride state", () => {
    expect(devicePresence({ deviceState: "online", timestamp: now - 1_000 }, now)).toBe("online");
    expect(devicePresence({ deviceState: "offline", timestamp: now - 1_000 }, now)).toBe("offline");
    expect(devicePresence({ timestamp: now - 1_000 }, now)).toBe("unknown");
    expect(devicePresence({ deviceState: "online", timestamp: now - BUS_EXPIRY_MS }, now)).toBe("unknown");
  });

  it("distinguishes not armed, direction pending, pre-departure, service, and completed", () => {
    expect(rideServiceState({ tripState: "in_service" })).toBe("not_armed");
    expect(rideServiceState({ status: "active", sessionId: "s1", direction: null, directionState: "pending", tripState: "pre_departure" }))
      .toBe("direction_pending");
    expect(rideServiceState({ status: "active", sessionId: "s1", direction: "forward", tripState: "pre_departure" }))
      .toBe("pre_departure");
    expect(rideServiceState({ status: "active", sessionId: "s1", direction: "reverse", tripState: "in_service" }))
      .toBe("in_service");
    expect(rideServiceState({ status: "active", sessionId: "s1", direction: "forward", tripState: "completed" }))
      .toBe("completed");
  });

  it("does not let an in_service string or online device bypass service eligibility", () => {
    expect(isActiveService({ tripState: "in_service", direction: "forward" })).toBe(false);
    expect(isActiveService({ status: "active", tripState: "in_service", direction: "forward" })).toBe(false);
    expect(isActiveService({ status: "active", sessionId: "s1", tripState: "in_service", direction: null })).toBe(false);
    expect(isActiveService({ status: "active", sessionId: "s1", tripState: "in_service", direction: "forward" })).toBe(true);
  });

  it("counts unique eligible sessions, not online device-only nodes", () => {
    expect(countActiveServices([
      { busId: "device-only", deviceState: "online", timestamp: now - 1_000 },
      { busId: "pending", status: "active", sessionId: "pending", direction: null, directionState: "pending", tripState: "pre_departure" },
      { busId: "a", status: "active", sessionId: "service", direction: "forward", tripState: "in_service" },
      { busId: "a-duplicate", status: "active", sessionId: "service", direction: "forward", tripState: "in_service" },
    ])).toBe(1);
  });
});

describe("isActiveBusEntry", () => {
  const now = 2_000_000_000_000;

  it("ignores the retired commit alias while still validating canonical receipt time", () => {
    const live = { busId: "bus_1", timestamp: now - 1_000, receivedAt: now - 900, rtdbCommittedAt: "legacy-invalid" };
    expect(isActiveBusEntry(live, now)).toBe(true);
    expect(isActiveBusEntry({ ...live, receivedAt: "invalid" }, now)).toBe(false);
  });

  it("rejects non-objects and missing identities", () => {
    expect(isActiveBusEntry(null, now)).toBe(false);
    expect(isActiveBusEntry("bus_1", now)).toBe(false);
    expect(isActiveBusEntry(undefined, now)).toBe(false);
    expect(isActiveBusEntry({}, now)).toBe(false);
    expect(isActiveBusEntry({ busId: "" }, now)).toBe(false);
  });

  it("accepts fresh telemetry and active rides", () => {
    expect(isActiveBusEntry({ busId: "bus_1", timestamp: now - 1_000 }, now)).toBe(true);
    expect(
      isActiveBusEntry(
        { busId: "bus_1", timestamp: now - BUS_EXPIRY_MS, status: "active", sessionId: "s1", tripState: "pre_departure" },
        now,
      ),
    ).toBe(true);
  });

  it("accepts a powered online bus before a ride session is armed", () => {
    expect(
      isActiveBusEntry(
        {
          busId: "Bus01",
          routeId: "route_1",
          timestamp: now - 1_000,
          deviceState: "online",
          tripState: "pre_departure",
          motionState: "moving",
        },
        now,
      ),
    ).toBe(true);
  });

  it.each([undefined, null, "", "sideways", 123])(
    "keeps a fresh bus visible while direction %p remains pending",
    (direction) => {
      const entries = filterActiveBusEntries({
        pending: {
          busId: "Bus01",
          routeId: "route_1",
          timestamp: now - 1_000,
          direction,
        },
      }, now);
      expect(entries).toHaveLength(1);
      expect(entries[0].direction).toBe(direction);
    },
  );

  it("accepts independently observable raw and matched route positions", () => {
    expect(isActiveBusEntry({
      busId: "Bus01",
      timestamp: now - 1_000,
      lat: 23,
      lng: 72,
      routeVersion: 2,
      mapMatchSeq: 10,
      mapMatchSampledAt: now - 1_000,
      routeState: "ON_NEW_ROUTE",
      routeSource: "dynamic-reroute",
      rawLocation: {
        lat: 23.0001,
        lng: 72.0001,
        speed: 20,
        heading: 90,
        motionState: "moving",
        seq: 10,
        sampledAt: now - 1_000,
      },
      matchedLocation: {
        lat: 23,
        lng: 72,
        segmentIndex: 4,
        segmentFraction: 0.5,
        alongRouteDistanceM: 500,
        distanceToRouteM: 8,
        headingDifference: 3,
        matchConfidence: 0.9,
        seq: 10,
        sampledAt: now - 1_000,
        routeVersion: 2,
      },
    }, now)).toBe(true);
  });

  it("rejects stale telemetry outside a ride", () => {
    expect(isActiveBusEntry({ busId: "bus_1", timestamp: now - BUS_EXPIRY_MS }, now)).toBe(false);
  });

  it("rejects malformed optional fields before they reach renderers", () => {
    const malformed = [
      { busId: "bus_1", timestamp: now - 1_000, lat: "23.0" },
      { busId: "bus_1", timestamp: now - 1_000, lng: 181 },
      { busId: "bus_1", timestamp: now - 1_000, speed: Number.NaN },
      { busId: "bus_1", timestamp: now - 1_000, currentStopIndex: 1.5 },
      { busId: "bus_1", timestamp: now - 1_000, deviceState: "unknown" },
      { busId: "bus_1", timestamp: now - 1_000, motionState: "flying" },
      { busId: "bus_1", timestamp: now - 1_000, tripState: "paused" },
      { busId: "bus_1", timestamp: now - 1_000, status: "unknown" },
      { busId: "bus_1", timestamp: now - 1_000, routeId: 42 },
      { busId: "bus_1", timestamp: now - 1_000, routeState: "TELEPORTING" },
      { busId: "bus_1", timestamp: now - 1_000, matchConfidence: 2 },
      { busId: "bus_1", timestamp: now - 1_000, mapMatchSeq: 1.5 },
      { busId: "bus_1", timestamp: now - 1_000, mapMatchSampledAt: Number.NaN },
      { busId: "bus_1", timestamp: now - 1_000, matchedLocation: { lat: 23, lng: 72 } },
    ];

    for (const entry of malformed) {
      expect(isActiveBusEntry(entry, now)).toBe(false);
      expect(filterActiveBusEntries({ malformed: entry }, now)).toEqual([]);
    }
  });

  it("rejects NaN and Infinity in nested telemetry metrics", () => {
    const base = {
      busId: "bus_1",
      timestamp: now - 1_000,
      motionState: "moving",
    };
    const nonFinite = [
      { ...base, rawLocation: { lat: 23, lng: 72, speed: 5, heading: 90, gpsHdop: Number.NaN, motionState: "moving", seq: 1, sampledAt: now - 1_000 } },
      { ...base, rawLocation: { lat: 23, lng: 72, speed: Number.POSITIVE_INFINITY, heading: 90, gpsHdop: 4, motionState: "moving", seq: 1, sampledAt: now - 1_000 } },
      { ...base, matchedLocation: { lat: 23, lng: 72, segmentIndex: 0, segmentFraction: Number.NaN, alongRouteDistanceM: 100, distanceToRouteM: 5, matchConfidence: 0.9, seq: 1, sampledAt: now - 1_000, routeVersion: 2 } },
      { ...base, matchedLocation: { lat: 23, lng: 72, segmentIndex: 0, segmentFraction: 0.5, alongRouteDistanceM: Number.POSITIVE_INFINITY, distanceToRouteM: 5, matchConfidence: 0.9, seq: 1, sampledAt: now - 1_000, routeVersion: 2 } },
      { ...base, matchedLocation: { lat: 23, lng: 72, segmentIndex: 0, segmentFraction: 0.5, alongRouteDistanceM: 100, distanceToRouteM: Number.NEGATIVE_INFINITY, matchConfidence: 0.9, seq: 1, sampledAt: now - 1_000, routeVersion: 2 } },
    ];
    for (const entry of nonFinite) {
      expect(isActiveBusEntry(entry, now)).toBe(false);
      expect(filterActiveBusEntries({ malformed: entry }, now)).toEqual([]);
    }
  });
});

describe("filterActiveBusEntries", () => {
  const now = 2_000_000_000_000;

  it("returns an empty list for null or empty snapshots", () => {
    expect(filterActiveBusEntries(null, now)).toEqual([]);
    expect(filterActiveBusEntries(undefined, now)).toEqual([]);
    expect(filterActiveBusEntries({}, now)).toEqual([]);
  });

  it("keeps an entry with fresh telemetry", () => {
    const entries = filterActiveBusEntries(
      {
        bus_1_route_1: {
          busId: "bus_1",
          routeId: "route_1",
          timestamp: now - 5_000,
          motionState: "moving",
        },
      },
      now,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].busId).toBe("bus_1");
  });

  it("drops stale telemetry that is not part of an active ride", () => {
    const entries = filterActiveBusEntries(
      {
        bus_1_route_1: {
          busId: "bus_1",
          timestamp: now - BUS_EXPIRY_MS,
        },
      },
      now,
    );
    expect(entries).toEqual([]);
  });

  it("keeps a stale node when it is part of an active ride", () => {
    const entries = filterActiveBusEntries(
      {
        bus_1_route_1: {
          busId: "bus_1",
          timestamp: now - BUS_EXPIRY_MS,
          status: "active",
          sessionId: "session_1",
          tripState: "in_service",
        },
      },
      now,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].sessionId).toBe("session_1");
  });

  it("drops a completed node even while its final telemetry is fresh", () => {
    const completed = {
      busId: "bus_1",
      status: "active",
      sessionId: "session_1",
      tripState: "completed" as const,
    };
    expect(
      filterActiveBusEntries(
        { bus_1_route_1: { ...completed, timestamp: now - 1_000 } },
        now,
      ),
    ).toEqual([]);
    expect(
      filterActiveBusEntries({ bus_1_route_1: { ...completed, timestamp: now - BUS_EXPIRY_MS } }, now),
    ).toEqual([]);
  });

  it("drops entries without a valid busId", () => {
    const entries = filterActiveBusEntries(
      {
        malformed: { timestamp: now - 1_000 },
        emptyId: { busId: "", timestamp: now - 1_000 },
        ok: { busId: "bus_1", timestamp: now - 1_000 },
      },
      now,
    );
    expect(entries.map((entry) => entry.busId)).toEqual(["bus_1"]);
  });

  it("rejects far-future timestamps beyond the clock-skew allowance", () => {
    const entries = filterActiveBusEntries(
      {
        bus_1_route_1: { busId: "bus_1", timestamp: now + 20_000 },
      },
      now,
    );
    expect(entries).toEqual([]);
  });
});

describe("admin fleet last location", () => {
  const now = 2_000_000_000_000;
  const stale = now - BUS_EXPIRY_MS * 10;

  it("keeps an offline bus and an ended ride at their last reported location", () => {
    expect(isFleetBusEntry({ busId: "bus_1", deviceState: "offline", status: "offline", lat: 23, lng: 72, timestamp: stale }, now)).toBe(true);
    expect(isFleetBusEntry({ busId: "bus_1", deviceState: "offline", status: "offline", sessionId: "s1",
      tripState: "completed", lat: 23, lng: 72, timestamp: stale }, now)).toBe(true);
    expect(isActiveBusEntry({ busId: "bus_1", deviceState: "offline", lat: 23, lng: 72, timestamp: stale }, now)).toBe(false);
  });

  it("still rejects entries without an identity or a valid location", () => {
    expect(isFleetBusEntry({ busId: "", lat: 23, lng: 72, timestamp: stale }, now)).toBe(false);
    expect(isFleetBusEntry({ busId: "bus_1", timestamp: stale }, now)).toBe(false);
    expect(isFleetBusEntry({ busId: "bus_1", lat: 91, lng: 72, timestamp: stale }, now)).toBe(false);
    expect(isFleetBusEntry({ busId: "bus_1", lat: 23, lng: 72, timestamp: stale, deviceState: "lost" }, now)).toBe(false);
  });

  it("falls back to the durable last fix only for buses without a live entry", () => {
    const live = [{ busId: "bus_1", lat: 23, lng: 72, timestamp: now, deviceState: "online" as const }];
    const fix = { lat: 23.1, lng: 72.1, sampledAt: stale };
    const registered = new Set(["bus_1", "bus_2", "bus_3", "bus_4"]);
    // A stale fix of a registered bus is kept: there is no age cutoff.
    expect(withLastKnownLocations(live, [
      { id: "bus_1", routeId: "r1", lastKnownLocation: fix },
      { id: "bus_2", routeId: "r2", lastKnownLocation: fix },
      { id: "bus_3", lastKnownLocation: { lat: 91, lng: 72, sampledAt: stale } },
      { id: "bus_4", lastKnownLocation: null },
    ], registered)).toEqual([...live, { busId: "bus_2", routeId: "r2", lat: 23.1, lng: 72.1, timestamp: stale, status: "offline", deviceState: "offline" }]);
    expect(withLastKnownLocations(live, [], registered)).toBe(live);
  });

  // NEW-7, 14 Dec 2026 ride: a TEST_ETA bus, last seen 312 h earlier and in no
  // fleet registry, showed on Live Ops from its old bus_locations fix.
  it("draws no last fix for a bus that is not in the fleet registry", () => {
    const live = [{ busId: "bus_1", lat: 23, lng: 72, timestamp: now, deviceState: "online" as const }];
    const fix = { lat: 23.1, lng: 72.1, sampledAt: stale };
    const locations = [{ id: "bus_2", lastKnownLocation: fix }, { id: "TEST_X", lastKnownLocation: fix }];
    expect(withLastKnownLocations(live, locations, new Set(["bus_1", "bus_2"])).map(entry => entry.busId)).toEqual(["bus_1", "bus_2"]);
    expect(withLastKnownLocations(live, locations, new Set())).toBe(live);
    // A registry that cannot be read is not evidence that a bus is unregistered.
    expect(withLastKnownLocations(live, locations, null).map(entry => entry.busId)).toEqual(["bus_1", "bus_2", "TEST_X"]);
  });

  it("gives a live entry without a position the durable last fix, keeping its own freshness", () => {
    const live = [{ busId: "bus_1", status: "active" as const, sessionId: "s1", tripState: "pre_departure" as const,
      timestamp: now, deviceState: "online" as const }];
    expect(withLastKnownLocations(live, [{ id: "bus_1", routeId: "r1", lastKnownLocation: { lat: 23.1, lng: 72.1, sampledAt: stale } }]))
      .toEqual([{ ...live[0], lat: 23.1, lng: 72.1, lastKnownLocationAt: stale }]);
  });
});
