import { describe, expect, it } from "vitest";
import { adaptiveGnssErrorMeters } from "../lib/telemetryMotion";
import { nextTelemetryValue } from "./deviceTelemetryService";
import { evaluateRouteAdherence, matchRoutePosition, plausibleProgressBound } from "./routeMatching";
import type { TelemetryPayload } from "./telemetryPayload";
import {
  departureRoutePlan,
  directionProjectionNeedsSync,
  invalidateTelemetryRoute,
  isReliableMovingSample,
  previousMatch,
  previousMatchSpeedKmh,
  nextMatchedTelemetryValue,
  remainingRerouteStops,
  rerouteContextIsCurrent,
  rerouteFirstStopIndex,
  routeMatchingElapsedMs,
  routeMatchPrior,
  telemetryRouteSnapshotIsCurrent,
  telemetryIsCurrent,
  telemetryRouteContextIsCurrent,
} from "./telemetryRouteService";

describe("route-matching sample timing", () => {
  it("uses the latest prior route sample instead of the current live timestamp", () => {
    expect(routeMatchingElapsedMs([
      { sampledAt: 1_000 },
      { sampledAt: 12_000 },
      { sampledAt: 8_000 },
      { sampledAt: 30_000 },
      { sampledAt: "invalid" },
    ], 15_000)).toBe(3_000);
    expect(routeMatchingElapsedMs([], 15_000)).toBe(0);
  });
});

describe("matcher route cache versions", () => {
  it("invalidates in-flight snapshots immediately", () => {
    const routeId = "route-invalidation-test";
    expect(telemetryRouteSnapshotIsCurrent(routeId, 0)).toBe(true);
    invalidateTelemetryRoute(routeId);
    expect(telemetryRouteSnapshotIsCurrent(routeId, 0)).toBe(false);
    expect(telemetryRouteSnapshotIsCurrent(routeId, 1)).toBe(true);
  });
});

describe("resolved direction projection", () => {
  it("syncs only an explicitly pending session-bound projection", () => {
    expect(directionProjectionNeedsSync({
      directionFirestoreSynced: false,
      sessionId: "session_1",
      driverId: "driver_1",
    })).toBe(true);
    expect(directionProjectionNeedsSync({
      directionFirestoreSynced: true,
      sessionId: "session_1",
      driverId: "driver_1",
    })).toBe(false);
  });

  it("does not create projection work for device-only or legacy resolved nodes", () => {
    expect(directionProjectionNeedsSync({ directionFirestoreSynced: false })).toBe(false);
    expect(directionProjectionNeedsSync({
      sessionId: "session_1",
      driverId: "driver_1",
    })).toBe(false);
  });
});

const stops = [
  { id: "A", lat: 23, lng: 72 },
  { id: "B", lat: 23.01, lng: 72.01 },
  { id: "C", lat: 23.02, lng: 72.02 },
  { id: "D", lat: 23.03, lng: 72.03 },
];

describe("remaining reroute itinerary", () => {
  it("preserves the next required stop and destination", () => {
    expect(remainingRerouteStops(stops, "forward", 2).map((stop) => stop.id))
      .toEqual(["C", "D"]);
  });

  it("uses ride-direction order and never resets trip progress", () => {
    expect(remainingRerouteStops(stops, "reverse", 1).map((stop) => stop.id))
      .toEqual(["C", "B", "A"]);
  });

  it("does not send a moving in-service bus back to its origin", () => {
    expect(remainingRerouteStops(stops, "forward", 0).map((stop) => stop.id))
      .toEqual(["B", "C", "D"]);
  });
});

describe("reroute itinerary start (#659)", () => {
  // Six stops about 307 m apart on a straight east-bound road; the last is the terminus.
  const road = Array.from({ length: 6 }, (_, i) => ({ id: `S${i}`, lat: 23, lng: 72 + i * 0.003 }));
  const path = road.map(({ lat, lng }) => ({ lat, lng }));
  const first = (lng: number, heading: number | undefined, index: number, offsetLat = 0.002, stops = road, line = path) =>
    rerouteFirstStopIndex(stops, "forward", line, { lat: 23 + offsetLat, lng }, heading, index);

  it("leaves out stops the bus has clearly passed along the road, at most two", () => {
    // 220 m off the road between S3 and S4, heading east: S1, S2 and S3 are 770, 460 and 150+ m behind.
    expect(first(72.0105, 90, 1)).toBe(3);
    // S1 is only 100 m behind: still planned.
    expect(first(72.004, 90, 1)).toBe(1);
    // On the road itself, past S2 by 200 m.
    expect(first(72.008, 90, 2, 0)).toBe(3);
  });

  it("never leaves out the terminus or goes below the reducer's next stop", () => {
    expect(first(72.0149, 90, 3)).toBe(5);
    expect(first(72.0149, 90, 4, 0)).toBe(5);
    expect(first(72.0149, 90, 0)).toBe(3);
    expect(rerouteFirstStopIndex(road, "forward", path, { lat: 23, lng: 72.0001 }, 90, 0)).toBe(1);
  });

  it("keeps every stop without a trustworthy place along the road", () => {
    expect(first(72.0105, undefined, 1)).toBe(1); // stopped or slow: no heading
    expect(first(72.0105, 270, 1)).toBe(1); // heading back along the road
    expect(first(72.0105, 0, 1)).toBe(1); // crossing the road
    expect(first(72.0105, 90, 1, 0.006)).toBe(1); // 670 m from the road
  });

  it("uses the reverse ride's own stop order and path", () => {
    const reversePath = [...path].reverse();
    // Reverse: S5 first. At index 1 (S4) the bus heads west abeam of S2: S4 and S3 are behind.
    expect(rerouteFirstStopIndex(road, "reverse", reversePath, { lat: 23.002, lng: 72.006 }, 270, 1)).toBe(3);
  });

  it("keeps a stop that is still ahead on the ground on an out-and-back road", () => {
    // Out on the road to the turnaround T and back on the same road.
    const outAndBack = [
      { id: "A", lat: 23, lng: 72 }, { id: "B", lat: 23, lng: 72.003 }, { id: "T", lat: 23, lng: 72.012 },
      { id: "B2", lat: 23, lng: 72.0031 }, { id: "A2", lat: 23, lng: 72.0001 },
    ];
    const line = [{ lat: 23, lng: 72 }, { lat: 23, lng: 72.012 }, { lat: 23, lng: 72.0001 }];
    // Heading back west at lng 72.009, B2 (lng 72.0031) is still ahead even though it also lies on the outbound leg.
    expect(rerouteFirstStopIndex(outAndBack, "forward", line, { lat: 23, lng: 72.009 }, 270, 3)).toBe(3);
  });

  it("keeps the next stops when the bus turned back before them on a divided out-and-back road", () => {
    // Out east on the south carriageway to T, back west on the north one 22 m away. The next stop is S1;
    // the bus turned back at lng 72.002 and heads west on the return carriageway. It matches the return
    // leg, past T, but it never reached S1 or S2: their road runs the other way.
    const back = 23.0002;
    const divided = [
      { id: "A", lat: 23, lng: 72 }, { id: "S1", lat: 23, lng: 72.003 }, { id: "S2", lat: 23, lng: 72.006 },
      { id: "T", lat: 23.0001, lng: 72.012 }, { id: "R2", lat: back, lng: 72.006 }, { id: "R1", lat: back, lng: 72.003 },
      { id: "A2", lat: back, lng: 72 },
    ];
    const line = [{ lat: 23, lng: 72 }, { lat: 23, lng: 72.012 }, { lat: back, lng: 72.012 }, { lat: back, lng: 72 }];
    expect(rerouteFirstStopIndex(divided, "forward", line, { lat: back, lng: 72.0015 }, 270, 1)).toBe(1);
  });

  it("keeps the next stops when the bus heads back along the return road of a U-shaped loop before reaching them", () => {
    // Out east, north 300 m at T, back west on a parallel road. The bus turned north before S1 and
    // heads west between the two roads: it matches the return road, yet S1 and S2 were never reached.
    const back = 23.0027;
    const loop = [
      { id: "A", lat: 23, lng: 72 }, { id: "S1", lat: 23, lng: 72.003 }, { id: "S2", lat: 23, lng: 72.006 },
      { id: "T", lat: 23.00135, lng: 72.012 }, { id: "R2", lat: back, lng: 72.006 }, { id: "A2", lat: back, lng: 72 },
    ];
    const line = [{ lat: 23, lng: 72 }, { lat: 23, lng: 72.012 }, { lat: back, lng: 72.012 }, { lat: back, lng: 72 }];
    expect(rerouteFirstStopIndex(loop, "forward", line, { lat: 23.0015, lng: 72.0015 }, 270, 1)).toBe(1);
  });

  it("keeps a stop up to 150 m behind along the road and leaves out one just beyond it", () => {
    const metresPerDegree = 6_371_000 * Math.PI / 180 * Math.cos(23 * Math.PI / 180);
    const past = (metres: number) => ({ lat: 23, lng: road[1].lng + metres / metresPerDegree });
    expect(rerouteFirstStopIndex(road, "forward", path, past(148), 90, 1)).toBe(1);
    expect(rerouteFirstStopIndex(road, "forward", path, past(152), 90, 1)).toBe(2);
  });

  it("never leaves out the closing stop of a loop whose first and last stops are together", () => {
    const loop = [
      { id: "A", lat: 23, lng: 72 }, { id: "B", lat: 23, lng: 72.01 }, { id: "C", lat: 23.009, lng: 72.01 },
      { id: "D", lat: 23.009, lng: 72 }, { id: "A2", lat: 23.0001, lng: 72 },
    ];
    const line = loop.map(({ lat, lng }) => ({ lat, lng }));
    // Heading south 200 m before A2 with D (missed) 800 m behind: D is left out, A2 never is.
    expect(rerouteFirstStopIndex(loop, "forward", line, { lat: 23.0019, lng: 72 }, 180, 3)).toBe(4);
    // Just after leaving A, 100 m off the road: B is still ahead.
    expect(rerouteFirstStopIndex(loop, "forward", line, { lat: 23.0009, lng: 72.002 }, 90, 0)).toBe(1);
  });
});

describe("reroute result guards", () => {
  const expected = {
    requestId: "request-5",
    routeVersion: 5,
    sessionId: "session-new",
    direction: "forward" as const,
  };
  const live = {
    status: "active",
    tripState: "in_service",
    routeState: "REROUTING",
    rerouteRequestId: expected.requestId,
    routeVersion: expected.routeVersion,
    sessionId: expected.sessionId,
    direction: expected.direction,
  };

  it("accepts only the request for the current route session and version", () => {
    expect(rerouteContextIsCurrent(live, expected)).toBe(true);
    expect(rerouteContextIsCurrent({ ...live, tripState: "completed" }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, routeState: "ON_ROUTE" }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, routeVersion: 6 }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, sessionId: "session-old" }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, rerouteRequestId: "request-4" }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, direction: "reverse" }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, direction: undefined }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, direction: null }, expected)).toBe(false);
    expect(rerouteContextIsCurrent({ ...live, direction: "sideways" }, expected)).toBe(false);
  });
});

describe("matched telemetry transaction guard", () => {
  const sample = {
    lat: 23,
    lng: 72,
    speed: 10,
    heading: 90,
    gpsHdop: 1,
    motionState: "moving" as const,
    seq: 5,
    deviceSentAt: 5_100,
    timestamp: 5_000,
  };

  it("allows a match only for the raw sample still stored by the transaction", () => {
    expect(telemetryIsCurrent({ timestamp: 5_000, seq: 5 }, sample)).toBe(true);
    expect(telemetryIsCurrent({ timestamp: 6_000, seq: 6 }, sample)).toBe(false);
    expect(telemetryIsCurrent({
      timestamp: 5_000,
      seq: 5,
      sessionId: "new-lifecycle-state",
    }, sample)).toBe(true);
  });

  it("preserves concurrent lifecycle fields and aborts after newer raw telemetry", () => {
    const current = {
      timestamp: 5_000,
      seq: 5,
      sessionId: "session_new",
      tripState: "in_service",
      currentStopIndex: 3,
    };
    expect(nextMatchedTelemetryValue(current, sample, {
      matchedLocation: { seq: 5, sampledAt: 5_000 },
      routeState: "ON_ROUTE",
    })).toMatchObject({
      sessionId: "session_new",
      tripState: "in_service",
      currentStopIndex: 3,
      matchedLocation: { seq: 5, sampledAt: 5_000 },
    });
    expect(nextMatchedTelemetryValue(
      { ...current, timestamp: 6_000, seq: 6 },
      sample,
      { matchedLocation: { seq: 5, sampledAt: 5_000 } },
    )).toBeUndefined();
  });

  it("aborts when direction or session becomes unresolved while matching", () => {
    const expected = { direction: "forward" as const, routeSessionId: "session_1" };
    const live = {
      timestamp: sample.timestamp,
      seq: sample.seq,
      sessionId: "session_1",
      direction: "forward",
    };
    expect(telemetryRouteContextIsCurrent(live, sample, expected)).toBe(true);
    for (const direction of [undefined, null, "", "sideways", 123]) {
      expect(telemetryRouteContextIsCurrent({ ...live, direction }, sample, expected))
        .toBe(false);
    }
    expect(telemetryRouteContextIsCurrent(
      { ...live, sessionId: "session_2" },
      sample,
      expected,
    )).toBe(false);
  });
});

describe("reliable moving sample HDOP gate", () => {
  const base = {
    lat: 23,
    lng: 72,
    speed: 18,
    heading: 90,
    motionState: "moving" as const,
    seq: 5,
    deviceSentAt: 1_500,
    timestamp: 1_000,
    gpsHdop: 4,
  };

  it("requires a non-null gpsHdop for a moving fast sample", () => {
    // Legacy compatibility samples carry gpsHdop null and must never be
    // treated as reliable enough to confirm an off-route deviation.
    expect(isReliableMovingSample({ ...base, gpsHdop: null })).toBe(false);
  });

  it("accepts a moving fast sample with a valid HDOP at or below the threshold", () => {
    expect(isReliableMovingSample({ ...base, gpsHdop: 4 })).toBe(true);
    expect(isReliableMovingSample({ ...base, gpsHdop: 3.2 })).toBe(true);
  });

  it("rejects non-finite and negative HDOP instead of treating it as quality data", () => {
    expect(isReliableMovingSample({ ...base, gpsHdop: Number.NaN })).toBe(false);
    expect(isReliableMovingSample({ ...base, gpsHdop: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isReliableMovingSample({ ...base, gpsHdop: -1 })).toBe(false);
  });

  it("rejects slow, stopped, negative-HDOP, or high-HDOP samples", () => {
    expect(isReliableMovingSample({ ...base, gpsHdop: 2, speed: 2 })).toBe(false);
    expect(
      isReliableMovingSample({ ...base, gpsHdop: 2, motionState: "stopped" }),
    ).toBe(false);
    expect(isReliableMovingSample({ ...base, gpsHdop: -0.1 })).toBe(false);
    expect(isReliableMovingSample({ ...base, gpsHdop: 99 })).toBe(false);
  });
});

describe("previous route-match continuity window", () => {
  const match = {
    segmentIndex: 2,
    alongRouteDistanceM: 1250,
    routeVersion: 5,
    sampledAt: 100_000,
  };

  it("accepts recent, same-time, and exact-boundary samples", () => {
    expect(previousMatch(match, 5, 100_001)).toEqual({
      segmentIndex: 2,
      alongRouteDistanceM: 1250,
    });
    expect(previousMatch(match, 5, 100_000)).toEqual({
      segmentIndex: 2,
      alongRouteDistanceM: 1250,
    });
    expect(previousMatch(match, 5, 100_000 + 5 * 60_000)).toEqual({
      segmentIndex: 2,
      alongRouteDistanceM: 1250,
    });
  });

  it("rejects stale and future samples instead of reusing continuity", () => {
    expect(previousMatch(match, 5, 100_000 + 5 * 60_000 + 1)).toBeNull();
    expect(previousMatch(match, 5, 99_999)).toBeNull();
  });

  it("does not reuse a future match after device clock regression", () => {
    expect(previousMatch({ ...match, sampledAt: 200_000 }, 5, 100_000)).toBeNull();
  });
});

describe("route matching after a provisional anchor is replaced (field replay, 2 Dec 2026)", () => {
  // A cold-start outlier 150 m along a straight route becomes the first anchor and
  // the route-match anchor. The bus leaves the depot at 20 km/h; ingestion
  // re-anchors on its third coherent fix. Matching must then follow the bus
  // instead of staying pinned at the outlier's projection and asking for a reroute.
  const T0 = 1_000_000 + 14 * 3_600_000;
  const north = (metres: number) => 23 + metres / 6_371_000 * 180 / Math.PI;
  const path = Array.from({ length: 41 }, (_, index) => ({ lat: north(index * 50), lng: 72 }));
  const fixAt = (seconds: number, metres: number, overrides: Partial<TelemetryPayload> = {}): TelemetryPayload => ({
    lat: north(metres), lng: 72, speed: 20, heading: 0, gpsHdop: 0.8, motionState: "moving",
    timestamp: T0 + seconds * 1_000, deviceSentAt: T0 + seconds * 1_000, seq: 2 + seconds, ...overrides });

  // The matching step of processTelemetryRoute for one committed fix.
  function matchCommitted(live: Record<string, unknown>, sample: TelemetryPayload) {
    const { progressAnchor, prior } = routeMatchPrior(live, sample, 1, false);
    const point = { lat: Number(live.lat), lng: Number(live.lng) };
    const speed = Number(live.speed);
    const motionState = live.motionState as TelemetryPayload["motionState"];
    const elapsedMs = routeMatchingElapsedMs(live.routeMatchHistory, sample.timestamp);
    const priorSampledAt = Number((progressAnchor as { sampledAt?: number } | undefined)?.sampledAt);
    const progressElapsedMs = prior && Number.isFinite(priorSampledAt) ? sample.timestamp - priorSampledAt : elapsedMs;
    const uncertainty = adaptiveGnssErrorMeters(sample.gpsHdop, speed, speed, elapsedMs);
    const speedKmh = Math.max(speed, previousMatchSpeedKmh(progressAnchor));
    const match = matchRoutePosition(point, path, speed >= 3 && motionState === "moving" ? 0 : undefined, prior,
      uncertainty,
      progressElapsedMs > 0 && progressElapsedMs <= 60_000
        ? (speedKmh + 15) / 3.6 * progressElapsedMs / 1000 + 2 * uncertainty : undefined,
      prior ? plausibleProgressBound(progressElapsedMs, speedKmh, uncertainty) : undefined);
    const adherence = evaluateRouteAdherence(undefined, 0, match,
      isReliableMovingSample({ ...sample, ...point, speed, motionState }));
    const located = match && !match.isAmbiguous && match.matchConfidence >= 0.45
      ? { lat: match.point.lat, lng: match.point.lng, segmentIndex: match.segmentIndex,
          alongRouteDistanceM: Math.round(match.alongRouteDistanceM), matchConfidence: match.matchConfidence,
          sampledAt: sample.timestamp, routeVersion: 1, speed,
          ...(motionState === "uncertain" ? { uncertain: true } : {}) }
      : null;
    const history = Array.isArray(live.routeMatchHistory) ? live.routeMatchHistory : [];
    return { match, adherence, live: { ...live,
      routeMatchHistory: [...history.slice(-3), { ...point, seq: sample.seq, sampledAt: sample.timestamp }],
      routeMatchAnchor: located && motionState !== "uncertain" ? located : live.routeMatchAnchor ?? null,
      matchedLocation: located } };
  }

  it("follows the bus from the re-anchoring fix and requests no reroute", () => {
    const outlier = fixAt(0, 150, { speed: 0, motionState: "stopped", gpsHdop: 2 });
    let live: Record<string, unknown> = { ...nextTelemetryValue(null, { busId: "bus", routeId: "route" }, outlier, T0)!,
      routeVersion: 1 };
    live = matchCommitted(live, outlier).live;
    expect(live.routeMatchAnchor).toMatchObject({ alongRouteDistanceM: 150 });
    for (let seconds = 3; seconds <= 12; seconds++) {
      const truth = (seconds - 3) * 20 / 3.6;
      const sample = fixAt(seconds, truth);
      live = nextTelemetryValue(live, { busId: "bus", routeId: "route" }, sample, sample.timestamp)!;
      const step = matchCommitted(live, sample);
      live = step.live;
      if (seconds < 5) {
        expect(live).toMatchObject({ signalState: "gnss_lost" });
        continue;
      }
      expect(live).toMatchObject({ lat: north(truth), signalState: "connected" });
      expect(step.match!.alongRouteDistanceM).toBeCloseTo(truth, -1);
      expect(step.adherence.shouldReroute).toBe(false);
      expect(step.adherence.routeState).toBe("ON_ROUTE");
    }
  });
});

describe("admin-only return makes no Routes calls (#662 D5 default)", () => {
  const route = { configVersion: 1, geometrySignature: "sig" } as never;
  const live = { status: "active", sessionId: "s1", direction: "reverse", tripState: "in_service" };
  it("plans a departure route for a normal ride but never for an admin-only return", () => {
    expect(departureRoutePlan(live, route, 1_000)).not.toBeNull();
    expect(departureRoutePlan({ ...live, adminOnlyReturn: true }, route, 1_000)).toBeNull();
    expect(departureRoutePlan({ ...live, adminOnlyReturn: true, tripState: "pre_departure" }, route, 1_000)).toBeNull();
  });
});
