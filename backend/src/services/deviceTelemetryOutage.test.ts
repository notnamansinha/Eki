import { describe, expect, it, vi } from "vitest";
vi.mock("../lib/firebaseAdmin", () => ({ db: {}, rtdb: {} }));
import { nextTelemetryValue } from "./deviceTelemetryService";
import type { TelemetryPayload } from "./telemetryPayload";

const assignment = { busId: "bus_test", routeId: "route_test" };
function fix(timestamp: number, lng: number, seq: number, overrides: Partial<TelemetryPayload> = {}): TelemetryPayload {
  return { lat: 23, lng, speed: 30, heading: 90, gpsHdop: 1,
    motionState: "moving", timestamp, deviceSentAt: timestamp, seq, ...overrides };
}
function initial() {
  return nextTelemetryValue(null, assignment, fix(1_000_000, 72, 1), 1_000_000)!;
}
function ingest(current: Record<string, unknown>, sample: TelemetryPayload) {
  return nextTelemetryValue(current, assignment, sample, sample.timestamp)!;
}

describe("bounded outage reacquisition", () => {
  it.each([1, -1])("recovers plausible continuing travel after a two-minute outage, direction %s", sign => {
    let current = initial();
    current = ingest(current, fix(1_120_000, 72 + sign * .009, 2));
    expect(current.lat).toBe(23); expect(current.lng).toBe(72);
    current = ingest(current, fix(1_121_000, 72 + sign * .00908, 3));
    expect(current.lng).toBe(72);
    current = ingest(current, fix(1_122_000, 72 + sign * .00916, 4));
    expect(current.lng).toBeCloseTo(72 + sign * .00916, 7);
    expect(current.motionState).toBe("moving");
    expect(current).not.toHaveProperty("plausibilityReacquisition");
  });

  it.each([1, -1])("continues through 600 fixes after reacquisition, direction %s", sign => {
    let current = initial();
    for (let i = 0; i < 600; i++) {
      const lng = 72 + sign * (.009 + i * .00008);
      current = ingest(current, fix(1_120_000 + i * 1_000, lng, i + 2));
      if (i >= 2) expect(current.lng).toBeCloseTo(lng, 7);
    }
  });

  it("keeps city-scale teleports held even across coherent candidate fixes", () => {
    let current = initial();
    for (let i = 0; i < 5; i++) current = ingest(current, fix(1_120_000 + i * 1_000, 72.1 + i * .00008, i + 2));
    expect(current.lng).toBe(72);
    expect(current.motionState).toBe("uncertain");
    expect(current).not.toHaveProperty("plausibilityReacquisition");
  });

  it.each([{ gpsHdop: null }, { gpsHdop: 4.1 }, { motionState: "uncertain" as const }])(
    "does not use poor or unknown quality for early reacquisition: %j", overrides => {
      let current = initial();
      for (let i = 0; i < 4; i++) current = ingest(current, fix(1_120_000 + i * 1_000, 72.009 + i * .00008, i + 2, overrides));
      expect(current.lng).toBe(72);
      expect(current).not.toHaveProperty("plausibilityReacquisition");
    },
  );

  it.each([100, 5_001])("restarts evidence when consecutive samples are %s ms apart", delta => {
    let current = ingest(initial(), fix(1_120_000, 72.009, 2));
    current = ingest(current, fix(1_120_000 + delta, 72.00908, 3));
    expect(current.lng).toBe(72);
    expect(current.plausibilityReacquisition).toEqual({ count: 1, startedAt: 1_120_000 + delta });
  });

  it("does not count a repeated or out-of-order sample and keeps its accepted anchor", () => {
    const sample = fix(1_120_000, 72.009, 2);
    const current = ingest(initial(), sample);
    expect(nextTelemetryValue(current, assignment, sample, sample.timestamp)).toBeUndefined();
    expect(nextTelemetryValue(current, assignment, fix(1_119_999, 72.00908, 3), sample.timestamp)).toBeUndefined();
    expect(current.plausibilityReacquisition).toEqual({ count: 1, startedAt: sample.timestamp });
    expect(current.plausibilityAnchor).toMatchObject({ lng: 72, timestamp: 1_000_000 });
  });

  it("clears candidates when an ordinary plausible fix returns to the original anchor", () => {
    const pending = ingest(initial(), fix(1_120_000, 72.009, 2));
    const recovered = ingest(pending, fix(1_121_000, 72.00001, 3));
    expect(recovered.lng).toBe(72.00001);
    expect(recovered).not.toHaveProperty("plausibilityReacquisition");
  });

  it("restarts evidence after an inconsistent nearby candidate, without accepting the rejected point", () => {
    let current = ingest(initial(), fix(1_120_000, 72.009, 2));
    current = ingest(current, fix(1_121_000, 72.007, 3));
    expect(current.lng).toBe(72);
    expect(current.plausibilityReacquisition).toEqual({ count: 1, startedAt: 1_121_000 });
  });

  it.each([null, { count: 99, startedAt: 1_120_000 }, {count: 2, startedAt: 1_121_000},
    {count: 1, startedAt: "1120000"}, {count: 2, startedAt: 1_000_000}])(
    "ignores malformed or mismatched stored evidence: %j", evidence => {
      const current = ingest(initial(), fix(1_120_000, 72.009, 2));
      const next = ingest({ ...current, plausibilityReacquisition: evidence }, fix(1_121_000, 72.00908, 3));
      expect(next.lng).toBe(72);
      expect(next.plausibilityReacquisition).toEqual({ count: 1, startedAt: 1_121_000 });
    },
  );

  it("preserves lifecycle and route data while reacquiring, and clears evidence at the old prolonged-outage boundary", () => {
    let current = { ...initial(), sessionId: "session_test", currentStopIndex: 3, routeGeometryVersion: 8 };
    current = ingest(current, fix(1_120_000, 72.009, 2)) as typeof current;
    current = ingest(current, fix(1_300_001, 72.02, 3)) as typeof current;
    expect(current).toMatchObject({ sessionId: "session_test", currentStopIndex: 3, routeGeometryVersion: 8, lng: 72.02 });
    expect(current).not.toHaveProperty("plausibilityReacquisition");
  });
});

describe("provisional anchor after more than 5 min of silence (field replay, 2 Dec 2026)", () => {
  // The first fix of a new node, or the first after more than 5 min, is accepted
  // unchecked. When it is a cold-start outlier the firmware re-anchors after three
  // coherent fixes reachable at 200 km/h (ReacquisitionCandidate in
  // hardware/include/telemetry_policy.h) and streams the true position; the live
  // node must follow it instead of holding the outlier as "GPS lost" for 5 min.
  const MORNING = 1_000_000 + 14 * 3_600_000;
  const north = (metres: number) => 23 + metres / 6_371_000 * 180 / Math.PI;
  const parked = (timestamp: number, metres: number, seq: number, overrides: Partial<TelemetryPayload> = {}) =>
    fix(timestamp, 72, seq, { lat: north(metres), speed: 0, motionState: "stopped", gpsHdop: 0.8, ...overrides });

  it("replaces a stationary 100 m or 600 m outlier on the third coherent true fix", () => {
    for (const [metres, gpsHdop, firstTrueS] of [[100, 2, 3], [600, 2.5, 11]]) {
      let current = ingest(initial(), parked(MORNING, metres, 2, { gpsHdop }));
      expect(current).toMatchObject({ lat: north(metres), signalState: "connected" });
      expect(current.plausibilityAnchor).toMatchObject({ lat: north(metres), provisionalSince: MORNING });
      for (let i = 0; i < 3; i++) {
        current = ingest(current, parked(MORNING + (firstTrueS + i) * 1_000, 0, 3 + i));
        if (i < 2) expect(current).toMatchObject({ lat: north(metres), signalState: "gnss_lost", motionState: "uncertain" });
      }
      expect(current).toMatchObject({ lat: 23, lng: 72, signalState: "connected", motionState: "stopped" });
      // The new anchor stays provisional for the rest of the first minute.
      expect(current.plausibilityAnchor).toEqual({ lat: 23, lng: 72, speed: 0, gpsHdop: 0.8,
        timestamp: MORNING + (firstTrueS + 2) * 1_000, provisionalSince: MORNING });
      expect(current).not.toHaveProperty("plausibilityReacquisition");
    }
  });

  it("follows a bus that departs away from a 600 m outlier within seconds", () => {
    let current = ingest(initial(), parked(MORNING, 600, 2, { gpsHdop: 2.5 }));
    // The true stream starts at the depot 11 s later and heads south at 20 km/h.
    for (let s = 11; s <= 60; s++) {
      const truth = -(s - 11) * 20 / 3.6;
      current = ingest(current, parked(MORNING + s * 1_000, truth, s, { speed: 20, motionState: "moving" }));
      if (s >= 13) expect(current).toMatchObject({ lat: north(truth), signalState: "connected", motionState: "moving" });
    }
  });

  it("treats an outlier as the first fix of a new node the same way", () => {
    let current = nextTelemetryValue(null, assignment, parked(MORNING, 100, 2, { gpsHdop: 2 }), MORNING)!;
    expect(current.plausibilityAnchor).toMatchObject({ provisionalSince: MORNING });
    for (let i = 0; i < 3; i++) current = ingest(current, parked(MORNING + (3 + i) * 1_000, 0, 3 + i));
    expect(current).toMatchObject({ lat: 23, signalState: "connected", motionState: "stopped" });
  });

  it("treats a node created by a GNSS-loss packet as provisional, so the true fixes replace it", () => {
    // The loss packet repeats stale coordinates 300 m away with HDOP 99.
    let current = nextTelemetryValue(null, assignment,
      parked(MORNING, 300, 2, { gpsHdop: 99, motionState: "uncertain" }), MORNING)!;
    expect(current.plausibilityAnchor).toMatchObject({ lat: north(300), provisionalSince: MORNING });
    for (let i = 0; i < 3; i++) {
      current = ingest(current, parked(MORNING + (5 + i) * 1_000, 0, 3 + i));
      if (i < 2) expect(current).toMatchObject({ lat: north(300), signalState: "gnss_lost" });
    }
    expect(current).toMatchObject({ lat: 23, signalState: "connected", motionState: "stopped" });
  });

  it("replaces a cold-start outlier of two correlated fixes, as the firmware does", () => {
    let current = ingest(initial(), parked(MORNING, 100, 2, { gpsHdop: 2 }));
    // The second outlier fix is ordinarily plausible against the first.
    current = ingest(current, parked(MORNING + 1_000, 97, 3, { gpsHdop: 2 }));
    expect(current).toMatchObject({ lat: north(97), signalState: "connected" });
    expect(current.plausibilityAnchor).toMatchObject({ lat: north(97), provisionalSince: MORNING });
    for (let i = 0; i < 3; i++) {
      current = ingest(current, parked(MORNING + (4 + i) * 1_000, 0, 4 + i));
      if (i < 2) expect(current).toMatchObject({ lat: north(97), signalState: "gnss_lost" });
    }
    expect(current).toMatchObject({ lat: 23, lng: 72, signalState: "connected", motionState: "stopped" });
  });

  it("confirms the anchor once ordinary fixes have followed it for more than 60 s, so a 3-fix 100 m cluster is held again", () => {
    let current = ingest(initial(), parked(MORNING, 0, 2));
    for (let s = 1; s <= 60; s++) current = ingest(current, parked(MORNING + s * 1_000, 0, 2 + s));
    expect(current.plausibilityAnchor).toMatchObject({ provisionalSince: MORNING });
    current = ingest(current, parked(MORNING + 61_000, 0, 63));
    expect(current.plausibilityAnchor).not.toHaveProperty("provisionalSince");
    for (let i = 0; i < 4; i++) {
      current = ingest(current, parked(MORNING + (62 + i) * 1_000, 100, 64 + i, { gpsHdop: 2 }));
      expect(current).toMatchObject({ lat: 23, signalState: "gnss_lost", motionState: "uncertain" });
    }
    expect(current).not.toHaveProperty("plausibilityReacquisition");
  });

  it("keeps a fix out of reach at 200 km/h held, and the anchor provisional", () => {
    let current = ingest(initial(), parked(MORNING, 0, 2));
    for (let i = 0; i < 5; i++) {
      current = ingest(current, parked(MORNING + (5 + i) * 1_000, 2_000, 3 + i));
      expect(current).toMatchObject({ lat: 23, signalState: "gnss_lost", motionState: "uncertain" });
    }
    expect(current.plausibilityAnchor).toMatchObject({ lat: 23, timestamp: MORNING, provisionalSince: MORNING });
    expect(current).not.toHaveProperty("plausibilityReacquisition");
  });

  it("drops map-matching continuity built on a replaced provisional anchor", () => {
    const outlierMatch = { lat: north(150), lng: 72, segmentIndex: 3, alongRouteDistanceM: 150,
      sampledAt: MORNING, routeVersion: 1, speed: 0, matchConfidence: 0.843 };
    let current: Record<string, unknown> = { ...ingest(initial(), parked(MORNING, 150, 2, { gpsHdop: 2 })),
      routeVersion: 1, routeMatchAnchor: outlierMatch, matchedLocation: outlierMatch,
      routeMatchHistory: [{ lat: north(150), lng: 72, seq: 2, sampledAt: MORNING }] };
    for (let i = 0; i < 2; i++) current = ingest(current, parked(MORNING + (3 + i) * 1_000, 0, 3 + i));
    expect(current.routeMatchAnchor).toEqual(outlierMatch);
    current = ingest(current, parked(MORNING + 5_000, 0, 5));
    expect(current).toMatchObject({ lat: 23, signalState: "connected", routeVersion: 1 });
    expect(current).not.toHaveProperty("routeMatchAnchor");
    expect(current).not.toHaveProperty("matchedLocation");
    expect(current).not.toHaveProperty("routeMatchHistory");
    // An ordinary fix keeps the continuity it extends.
    current = { ...current, routeMatchAnchor: outlierMatch };
    current = ingest(current, parked(MORNING + 6_000, 0, 6));
    expect(current.routeMatchAnchor).toEqual(outlierMatch);
  });
});

describe("GNSS-loss packet and the plausibility anchor (break-it review, 29 Oct 2026)", () => {
  it("keeps the last good fix as the anchor, so GPS recovers while the bus slows into a stop", () => {
    // Moving at 30 km/h, then the firmware's single loss packet: same coordinates, speed 0, HDOP 99.
    let current = initial();
    current = ingest(current, fix(1_001_000, 72.00008, 2));
    current = ingest(current, fix(1_002_000, 72.00008, 3, { speed: 0, gpsHdop: 99, motionState: "uncertain" }));
    expect(current).toMatchObject({ motionState: "uncertain", signalState: "gnss_lost" });
    expect(current.plausibilityAnchor).toMatchObject({ speed: 30, timestamp: 1_001_000 });
    // GPS returns 40 s later, 330 m on, as the bus brakes to 4 km/h: plausible from the last good fix.
    current = ingest(current, fix(1_042_000, 72.00332, 4, { speed: 4 }));
    expect(current).toMatchObject({ motionState: "moving", signalState: "connected" });
    expect(current.lng).toBeCloseTo(72.00332, 7);
  });
});

describe("open ride waking after a silence beyond the abandoned-ride threshold", () => {
  const hour = 60 * 60 * 1000;
  const ride = (timestamp: number, extra: Record<string, unknown> = {}) => ({ ...initial(), timestamp, lat: 23, lng: 72,
    sessionId: "evening", tripState: "in_service", status: "active", deviceState: "offline", ...extra });
  const wake = (current: Record<string, unknown>, at: number) =>
    nextTelemetryValue(current, assignment, fix(at, 72, 99, { speed: 0, motionState: "stationary" }), at)!;

  it("marks the waking fix with the last fix before a silence longer than the threshold, and keeps the mark", () => {
    const last = 1_800_000_000_000;
    const woken = wake(ride(last), last + 13 * hour);
    expect(woken.rideSilence).toEqual({ sessionId: "evening", since: last });
    expect(woken.timestamp).toBe(last + 13 * hour);
    expect(wake(woken, last + 13 * hour + 1000).rideSilence).toEqual({ sessionId: "evening", since: last });
  });

  // The 14-15 Dec phantom woke after 10.6 h with its last stop hours old. A ride can
  // be as stalled after a short dropout, so the silence need not reach 3 h itself.
  it("marks a ride under way after a silence longer than 15 min", () => {
    const last = 1_800_000_000_000, check = 15 * 60_000;
    for (const silence of [check + 1, 20 * 60_000, 80 * 60_000, 3 * hour, 10 * hour]) {
      expect(wake(ride(last), last + silence).rideSilence).toEqual({ sessionId: "evening", since: last });
    }
    for (const silence of [1_000, 5 * 60_000, check - 1, check]) {
      expect(wake(ride(last), last + silence)).not.toHaveProperty("rideSilence");
    }
  });

  it("measures the silence to the server's receipt of the fix, not to a skewed device time", () => {
    const last = 1_800_000_000_000, received = last + 15 * 60_000 + 1;
    const late = nextTelemetryValue(ride(last), assignment, fix(received - 60_000, 72, 99, { speed: 0 }), received)!;
    expect(late).toMatchObject({ timestamp: received - 60_000, rideSilence: { sessionId: "evening", since: last } });
    // A server clock behind the stored fix is not a silence.
    expect(nextTelemetryValue(ride(last), assignment, fix(last + 1, 72, 99), last - 20 * 60_000)).not.toHaveProperty("rideSilence");
  });

  it("ignores a malformed mark and an unreadable last fix time", () => {
    const last = 1_800_000_000_000, minute = 60_000;
    for (const rideSilence of [null, "evening", 7, [], {}, { sessionId: "evening" }, { since: last }, { sessionId: "evening", since: "x" },
      { sessionId: "evening", since: NaN }, { sessionId: 1, since: last }]) {
      expect(wake(ride(last, { rideSilence }), last + 1_000)).not.toHaveProperty("rideSilence");
      expect(wake(ride(last, { rideSilence }), last + 20 * minute).rideSilence).toEqual({ sessionId: "evening", since: last });
    }
    for (const timestamp of [undefined, "x", NaN]) {
      expect(wake(ride(last, { timestamp }), last + 20 * minute)).not.toHaveProperty("rideSilence");
    }
  });

  it("dates each later silence of the same ride from its own last fix, and ignores a repeated waking fix", () => {
    const last = 1_800_000_000_000, minute = 60_000;
    const woken = wake(ride(last), last + 20 * minute);
    expect(nextTelemetryValue(woken, assignment, fix(last + 20 * minute, 72, 99, { speed: 0 }), last + 20 * minute + 500)).toBeUndefined();
    const settled = { ...woken }; delete settled.rideSilence;
    expect(wake(settled, last + 20 * minute + 1_000)).not.toHaveProperty("rideSilence");
    expect(wake(settled, last + 60 * minute).rideSilence).toEqual({ sessionId: "evening", since: last + 20 * minute });
  });

  it("does not mark an overnight gap under the threshold, a ride-less node or a completed ride", () => {
    const last = 1_800_000_000_000;
    // A ride that has not departed is only ever ended by the abandoned-ride rule.
    expect(wake(ride(last, { tripState: "pre_departure", status: "active" }), last + 10 * hour)).not.toHaveProperty("rideSilence");
    expect(wake(ride(last, { sessionId: undefined, tripState: undefined }), last + 13 * hour)).not.toHaveProperty("rideSilence");
    expect(wake(ride(last, { tripState: "completed" }), last + 13 * hour)).not.toHaveProperty("rideSilence");
  });

  it("drops a mark left by an earlier session", () => {
    const last = 1_800_000_000_000;
    const reused = ride(last + 13 * hour, { sessionId: "next", rideSilence: { sessionId: "evening", since: last } });
    expect(wake(reused, last + 13 * hour + 1000)).not.toHaveProperty("rideSilence");
  });
});
