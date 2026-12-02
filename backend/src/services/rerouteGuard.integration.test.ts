import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePolyline, type LatLng } from "../lib/polylineUtils";
import type { TelemetryPayload } from "./telemetryPayload";

const state = vi.hoisted(() => ({ values: new Map<string, Record<string, unknown>>(),
  route: {} as Record<string, unknown>, compute: vi.fn(), failure: vi.fn(), beforeTransaction: null as (() => void) | null }));
vi.mock("../lib/firebaseAdmin", () => ({
  db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => state.route }) }) }) },
  rtdb: { ref: (path: string) => ({
    once: async () => ({ val: () => state.values.get(path) ?? null }),
    set: async (value: Record<string, unknown>) => { state.values.set(path, value); },
    transaction: async (update: (value: unknown) => Record<string, unknown> | undefined) => {
      state.beforeTransaction?.();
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
const stops = [{ id: "A", lat: 23, lng: 72 }, { id: "B", lat: 23.1, lng: 72.1 }];
// Provider geometry starts where the bus is, like a real deviation reroute.
const fromBus = async (origin: LatLng, destination: LatLng, intermediates: LatLng[] = []) => ({
  encodedPolyline: encodePolyline([origin, ...intermediates, destination]), distanceMeters: 1000, duration: "100s" });
const key = (bus = "bus") => `activeBuses/${bus}_route`;
function initial(bus = "bus") {
  state.values.set(key(bus), { busId: bus, routeId: "route", sessionId: "s1", direction: "forward",
    routeDirection: "forward", routeSessionId: "s1", routeGeometryVersion: 1,
    routeVersion: 1, routeSource: "configured", status: "active", tripState: "in_service", currentStopIndex: 1 });
}
async function tick(bus = "bus", point = { lat: 24, lng: 73 }) {
  const sample: TelemetryPayload = { ...point, speed: 30, heading: 45, motionState: "moving", gpsHdop: 1,
    seq: ++sequence, timestamp: now, deviceSentAt: now };
  state.values.set(key(bus), { ...state.values.get(key(bus)), ...sample });
  service.scheduleTelemetryRouteProcessing({ busId: bus, routeId: "route" }, sample);
  await service.drainTelemetryRouteProcessing();
}
beforeEach(async () => {
  // These counters measure deviation retries. Departure traffic has its own
  // capped replay tests and is an independently configurable feature.
  vi.stubEnv("LIVE_DEPARTURE_ROUTES_ENABLED", "false");
  vi.resetModules(); now = 1_000_000; sequence = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.spyOn(console, "error").mockImplementation(() => {});
  state.values.clear(); state.beforeTransaction = null; state.compute.mockReset(); state.failure.mockClear();
  state.compute.mockRejectedValue(new Error("provider unavailable"));
  state.route = { stops, geometryVersion: 1, forwardPolyline: encodePolyline(stops), reversePolyline: encodePolyline([...stops].reverse()) };
  service = await import("./telemetryRouteService");
  initial();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });


const bus = () => state.values.get(key())!;
let wander: number;
/** A bus that keeps leaving whatever line it was just given (a real storm). */
async function stormTick() {
  wander += 1;
  await tick("bus", { lat: 24 + (wander % 2 ? 0.02 : -0.02) * wander, lng: 73 + (wander % 3) * 0.02 });
}
async function storm(seconds: number, stepS = 5) {
  for (let elapsed = 0; elapsed < seconds; elapsed += stepS) { await stormTick(); now += stepS * 1000; }
}
function successTimes() {
  const times: number[] = [];
  return { times, watch: () => state.compute.mockImplementation(async (origin: LatLng, destination: LatLng, intermediates: LatLng[] = []) => {
    times.push(now); return fromBus(origin, destination, intermediates);
  }) };
}

describe("reroute success rate guard", () => {
  beforeEach(() => { wander = 0; vi.spyOn(console, "info").mockImplementation(() => {}); });

  it("dispatches at most 10 provider calls for a 15 minute storm on one leg, 60 s apart", async () => {
    const calls = successTimes(); calls.watch();
    await storm(900);
    expect(state.compute.mock.calls.length).toBeGreaterThan(5);
    expect(state.compute.mock.calls.length).toBeLessThanOrEqual(10);
    for (let n = 1; n < calls.times.length; n++) expect(calls.times[n] - calls.times[n - 1]).toBeGreaterThanOrEqual(60_000);
    expect(bus().rerouteGuard).toMatchObject({ sessionId: "s1", legCount: state.compute.mock.calls.length });
  });

  it("holds a reroute inside the interval and keeps OFF_ROUTE, the last line and accepted telemetry", async () => {
    state.compute.mockImplementation(fromBus);
    for (let n = 0; n < 12 && !bus().rerouteGuard; n++) { await stormTick(); now += 5000; }
    for (let n = 0; n < 20 && bus().routeState !== "ON_NEW_ROUTE"; n++) { await stormTick(); now += 5000; }
    expect(bus().routeState).toBe("ON_NEW_ROUTE");
    const calls = state.compute.mock.calls.length;
    const version = bus().routeVersion;
    let held = false;
    for (let n = 0; n < 6 && !held; n++) {
      await stormTick(); now += 2000;
      held = bus().routeState === "OFF_ROUTE" && (bus().offRouteSampleCount as number) >= 2;
    }
    await stormTick();
    expect(state.compute).toHaveBeenCalledTimes(calls);
    expect(bus()).toMatchObject({ routeState: "OFF_ROUTE", routeVersion: version, mapMatchSeq: sequence });
    expect(service.getRouteProcessingStatus().rerouting.guard.held.interval).toBeGreaterThan(0);
  });

  it("stops calling after the per-leg cap and reports leg_cap once in the log", async () => {
    vi.stubEnv("REROUTE_MIN_INTERVAL_S", "0");
    vi.stubEnv("REROUTE_MAX_PER_LEG", "3");
    state.compute.mockImplementation(fromBus);
    await storm(300);
    expect(state.compute).toHaveBeenCalledTimes(3);
    expect(bus()).toMatchObject({ routeState: "OFF_ROUTE", rerouteGuard: { legCount: 3 } });
    expect(service.getRouteProcessingStatus().rerouting.guard.held.leg_cap).toBeGreaterThan(1);
    const lines = vi.mocked(console.info).mock.calls.filter(call => call[0] === "reroute_held");
    expect(lines).toHaveLength(1);
    expect(lines[0][1]).toEqual({ event: "reroute_held", reason: "leg_cap" });
  });

  it("gives a new direction a fresh leg count but still applies the session total", async () => {
    vi.stubEnv("REROUTE_MIN_INTERVAL_S", "0");
    vi.stubEnv("REROUTE_MAX_PER_LEG", "1");
    vi.stubEnv("REROUTE_MAX_PER_RIDE", "4");
    state.compute.mockImplementation(fromBus);
    const directions = ["forward", "reverse", "forward", "reverse", "forward"] as const;
    const callsAfterLeg: number[] = [];
    for (const direction of directions) {
      state.values.set(key(), { ...bus(), direction, routeDirection: direction, routeState: "ON_ROUTE", offRouteSampleCount: 0 });
      await storm(60);
      callsAfterLeg.push(state.compute.mock.calls.length);
    }
    expect(callsAfterLeg).toEqual([1, 2, 3, 4, 4]);
    expect(bus().rerouteGuard).toMatchObject({ sessionCount: 4 });
    expect(service.getRouteProcessingStatus().rerouting.guard.held.session_cap).toBeGreaterThan(0);
    expect(bus().rerouteCapReached).toMatchObject({ sessionId: "s1", limit: 4 });
    expect(service.getRouteProcessingStatus().rerouting.guard.ridesCapped).toBe(1);
  });

  it("starts the interval at the claim, so a failed reroute is also spaced", async () => {
    state.compute.mockRejectedValue(new Error("provider down"));
    await storm(30);
    expect(state.compute).toHaveBeenCalledTimes(1);
    expect((bus().rerouteGuard as { notBefore: number }).notBefore).toBeGreaterThan(now - 30_000);
  });

  it("keeps the guard through a process restart and starts fresh for a new session", async () => {
    vi.stubEnv("REROUTE_MAX_PER_LEG", "1");
    state.compute.mockImplementation(fromBus);
    await storm(30);
    expect(state.compute).toHaveBeenCalledTimes(1);
    vi.resetModules(); service = await import("./telemetryRouteService");
    state.values.set(key(), { ...bus(), routeState: "ON_ROUTE", offRouteSampleCount: 0 });
    await storm(300);
    expect(state.compute).toHaveBeenCalledTimes(1);
    state.values.set(key(), { ...bus(), sessionId: "s2", routeState: "ON_ROUTE", offRouteSampleCount: 0 });
    await storm(60);
    expect(state.compute).toHaveBeenCalledTimes(2);
    expect(bus().rerouteGuard).toMatchObject({ sessionId: "s2", legCount: 1, sessionCount: 1 });
  });

  it("does not count or delay departure routes", async () => {
    vi.stubEnv("LIVE_DEPARTURE_ROUTES_ENABLED", "true");
    vi.stubEnv("REROUTE_MAX_PER_LEG", "1");
    state.compute.mockImplementation(fromBus);
    state.values.set(key(), { ...bus(), tripState: "pre_departure", currentStopIndex: 0 });
    await tick("bus", { lat: 23, lng: 72 });
    expect(state.compute).toHaveBeenCalledTimes(1);
    expect(bus().departureRoute).toMatchObject({ state: "ready" });
    expect(bus().rerouteGuard).toBeUndefined();
    expect(service.getRouteProcessingStatus().rerouting.guard.routesCalls.departure.success).toBe(1);
  });

  it("does not reroute inside the terminus radius when only the final stop remains", async () => {
    state.compute.mockImplementation(fromBus);
    state.values.set(key(), { ...bus(), currentStopIndex: 1 });
    // About 150 m from the final stop (23.1, 72.1), but off the configured line.
    await tick("bus", { lat: 23.1, lng: 72.1015 }); await tick("bus", { lat: 23.1, lng: 72.1015 });
    await tick("bus", { lat: 23.1, lng: 72.1015 });
    expect(state.compute).not.toHaveBeenCalled();
    expect(bus()).toMatchObject({ routeState: "OFF_ROUTE" });
    expect(service.getRouteProcessingStatus().rerouting.guard.held.terminus).toBeGreaterThan(0);
  });

  it("still reroutes outside the terminus radius", async () => {
    state.compute.mockImplementation(fromBus);
    await tick("bus", { lat: 23.1, lng: 72.106 }); await tick("bus", { lat: 23.1, lng: 72.106 });
    await tick("bus", { lat: 23.1, lng: 72.106 });
    expect(state.compute).toHaveBeenCalledTimes(1);
  });

  it("counts one Routes call per provider request by trigger and outcome in the health status", async () => {
    state.compute.mockRejectedValueOnce(new Error("provider unavailable")).mockImplementation(fromBus);
    await tick();
    now += 60_000; await tick();
    const status = service.getRouteProcessingStatus().rerouting.guard;
    expect(status.routesCalls.reroute).toEqual({ success: 1, failure: 1 });
    const lines = vi.mocked(console.info).mock.calls.filter(call => call[0] === "routes_call");
    expect(lines.map(call => call[1])).toEqual([
      { event: "routes_call", trigger: "reroute", outcome: "failure" },
      { event: "routes_call", trigger: "reroute", outcome: "success" },
    ]);
  });

  it("restores unguarded behaviour when every setting is 0", async () => {
    vi.stubEnv("REROUTE_MIN_INTERVAL_S", "0"); vi.stubEnv("REROUTE_MAX_PER_LEG", "0"); vi.stubEnv("REROUTE_MAX_PER_RIDE", "0"); vi.stubEnv("REROUTE_TERMINUS_RADIUS_M", "0");
    state.compute.mockImplementation(fromBus);
    await storm(300);
    expect(state.compute.mock.calls.length).toBeGreaterThan(10);
  });
});
