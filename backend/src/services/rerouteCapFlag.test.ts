import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePolyline, type LatLng } from "../lib/polylineUtils";
import type { TelemetryPayload } from "./telemetryPayload";

// Issue #660 / PR #717: once a ride stops rerouting because a cap holds, it is
// flagged (rerouteCapReached on the live node, one reroute_cap_reached line and
// ridesCapped in /api/health). A ride session has one direction, so it is one
// leg: with the default settings the per-leg cap is the one that holds.
const state = vi.hoisted(() => ({ values: new Map<string, Record<string, unknown>>(),
  route: {} as Record<string, unknown>, compute: vi.fn(), failure: vi.fn() }));
vi.mock("../lib/firebaseAdmin", () => ({
  db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => state.route }) }) }) },
  rtdb: { ref: (path: string) => ({
    once: async () => ({ val: () => state.values.get(path) ?? null }),
    set: async (value: Record<string, unknown>) => { state.values.set(path, value); },
    transaction: async (update: (value: unknown) => Record<string, unknown> | undefined) => {
      const next = update(state.values.get(path) ?? null);
      if (next !== undefined) state.values.set(path, next);
      return { committed: next !== undefined, snapshot: { val: () => state.values.get(path) ?? null } };
    },
  }) },
}));
vi.mock("../lib/googleMaps", () => ({ computeRouteGeometry: state.compute, LIVE_REROUTE_TIMEOUT_MS: 3500 }));
vi.mock("../lib/backgroundFailureTracker", () => ({ recordBackgroundFailure: state.failure }));

let service: typeof import("./telemetryRouteService");
let now: number;
let sequence: number;
let wander: number;
const stops = [{ id: "A", lat: 23, lng: 72 }, { id: "B", lat: 23.1, lng: 72.1 }];
const key = "activeBuses/bus_route";
const bus = () => state.values.get(key)!;
const fromBus = async (origin: LatLng, destination: LatLng, intermediates: LatLng[] = [],
  options?: { onRequest?: (outcome: "success" | "failure") => void }) => {
  options?.onRequest?.("success");
  return { encodedPolyline: encodePolyline([origin, ...intermediates, destination]), distanceMeters: 1000, duration: "100s" };
};
/** A bus that keeps leaving whatever line it was just given, one fix every 5 s. */
async function storm(seconds: number) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
    wander += 1;
    const sample: TelemetryPayload = { lat: 24 + (wander % 2 ? 0.02 : -0.02) * wander, lng: 73 + (wander % 3) * 0.02,
      speed: 30, heading: 45, motionState: "moving", gpsHdop: 1, seq: ++sequence, timestamp: now, deviceSentAt: now };
    state.values.set(key, { ...bus(), ...sample });
    service.scheduleTelemetryRouteProcessing({ busId: "bus", routeId: "route" }, sample);
    await service.drainTelemetryRouteProcessing();
    now += 5_000;
  }
}

beforeEach(async () => {
  vi.stubEnv("LIVE_DEPARTURE_ROUTES_ENABLED", "false");
  for (const name of ["REROUTE_MIN_INTERVAL_S", "REROUTE_MAX_PER_LEG", "REROUTE_MAX_PER_RIDE", "REROUTE_TERMINUS_RADIUS_M"]) vi.stubEnv(name, "");
  vi.resetModules(); now = 1_000_000; sequence = 0; wander = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  state.values.clear(); state.compute.mockReset(); state.failure.mockClear();
  state.compute.mockImplementation(fromBus);
  state.route = { stops, geometryVersion: 1, forwardPolyline: encodePolyline(stops), reversePolyline: encodePolyline([...stops].reverse()) };
  service = await import("./telemetryRouteService");
  state.values.set(key, { busId: "bus", routeId: "route", sessionId: "s1", direction: "forward",
    routeDirection: "forward", routeSessionId: "s1", routeGeometryVersion: 1,
    routeVersion: 1, routeSource: "configured", status: "active", tripState: "in_service", currentStopIndex: 1 });
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("reroute cap flag with the default settings (#660)", () => {
  it("flags a one-direction ride once it has stopped rerouting at a cap", async () => {
    // 30 minutes of a bus that keeps leaving its line: far more than any cap allows at 60 s spacing.
    await storm(1_800);
    const calls = state.compute.mock.calls.length;
    const guard = service.getRouteProcessingStatus().rerouting.guard;
    // The ride stopped rerouting: a cap holds for the rest of the leg.
    expect(guard.held.leg_cap + guard.held.session_cap).toBeGreaterThan(0);
    // ...and that is reported once, as the issue's decision requires.
    expect({ calls, flag: bus().rerouteCapReached ?? null, ridesCapped: guard.ridesCapped })
      .toMatchObject({ calls: 10, flag: { sessionId: "s1", limit: 10 }, ridesCapped: 1 });
    const warnings = vi.mocked(console.warn).mock.calls.filter(call => call[0] === "reroute_cap_reached");
    expect(warnings).toHaveLength(1);
  }, 60_000);
});
