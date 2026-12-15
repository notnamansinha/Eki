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
// It reports its one Google request, as computeRouteGeometry does.
const fromBus = async (origin: LatLng, destination: LatLng, intermediates: LatLng[] = [],
  options?: { onRequest?: (outcome: "success" | "failure") => void }) => {
  options?.onRequest?.("success");
  return { encodedPolyline: encodePolyline([origin, ...intermediates, destination]), distanceMeters: 1000, duration: "100s" };
};
const key = (bus = "bus") => `activeBuses/${bus}_route`;
function initial(bus = "bus") {
  state.values.set(key(bus), { busId: bus, routeId: "route", sessionId: "s1", direction: "forward",
    routeDirection: "forward", routeSessionId: "s1", routeGeometryVersion: 1,
    routeVersion: 1, routeSource: "configured", status: "active", tripState: "in_service", currentStopIndex: 1 });
}
async function tick(bus = "bus", point = { lat: 24, lng: 73 }, heading = 45) {
  const sample: TelemetryPayload = { ...point, speed: 30, heading, motionState: "moving", gpsHdop: 1,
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
    // Flagged once, at the first cap that held (the per-leg cap of 1 on the first leg).
    expect(bus().rerouteCapReached).toMatchObject({ sessionId: "s1", limit: 1 });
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
    state.compute.mockImplementationOnce(async (_o: LatLng, _d: LatLng, _i: LatLng[], options?: { onRequest?: (outcome: string) => void }) => {
      options?.onRequest?.("failure"); throw new Error("provider unavailable");
    }).mockImplementation(fromBus);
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

  it("counts each Google request of a split itinerary, with its own outcome", async () => {
    // A long itinerary goes out as several requests (googleMaps.ts); each one is billed.
    state.compute.mockImplementationOnce(async (_origin: LatLng, _destination: LatLng, _intermediates: LatLng[],
      options?: { onRequest?: (outcome: "success" | "failure") => void }) => {
      options?.onRequest?.("success"); options?.onRequest?.("failure"); throw new Error("second chunk failed");
    }).mockImplementation(async (origin: LatLng, destination: LatLng, intermediates: LatLng[] = [],
      options?: { onRequest?: (outcome: "success" | "failure") => void }) => {
      options?.onRequest?.("success");
      return fromBus(origin, destination, intermediates, options);
    });
    await tick();
    now += 60_000; await tick();
    expect(state.compute).toHaveBeenCalledTimes(2);
    expect(service.getRouteProcessingStatus().rerouting.guard.routesCalls.reroute).toEqual({ success: 3, failure: 1 });
    expect(vi.mocked(console.info).mock.calls.filter(call => call[0] === "routes_call")).toHaveLength(4);
  });

  it("holds every reroute once the bus has been at the terminus with only it left, and drives on", async () => {
    // #659 / TERM-10: the ride is not completed at the terminus (no stopped fix within 15 m), the bus
    // passes 100 m beyond the pin, then drives away for 30 minutes. Each reroute would plan back to it.
    state.compute.mockImplementation(fromBus);
    for (let n = 0; n < 2; n++) { await tick("bus", { lat: 23.1009, lng: 72.1 }); now += 10_000; }
    expect(service.getRouteProcessingStatus().rerouting.guard.held.terminus).toBeGreaterThan(0);
    for (let n = 1; n <= 180; n++) { await tick("bus", { lat: 23.1009 + n * 0.001, lng: 72.1 }); now += 10_000; }
    expect(state.compute).not.toHaveBeenCalled();
    expect(bus().rerouteGuard).toMatchObject({ sessionId: "s1", terminusReachedAt: expect.any(Number) });
  });

  it("remembers a drive-through at the terminus that stayed on route", async () => {
    state.compute.mockImplementation(fromBus);
    // On the configured line into the final stop, then on past it and away.
    for (let k = 6; k >= 0; k--) { await tick("bus", { lat: 23.1 - k * 0.0005, lng: 72.1 - k * 0.0005 }); now += 5_000; }
    expect(bus().routeState).toBe("ON_ROUTE");
    for (let n = 1; n <= 60; n++) { await tick("bus", { lat: 23.1 + n * 0.001, lng: 72.1 }); now += 10_000; }
    expect(state.compute).not.toHaveBeenCalled();
  });

  it("does not carry the terminus latch into a new session", async () => {
    state.compute.mockImplementation(fromBus);
    for (let n = 0; n < 2; n++) { await tick("bus", { lat: 23.1009, lng: 72.1 }); now += 10_000; }
    state.values.set(key(), { ...bus(), sessionId: "s2", routeSessionId: "s2", routeState: "ON_ROUTE", offRouteSampleCount: 0 });
    for (let n = 5; n <= 8; n++) { await tick("bus", { lat: 23.1009 + n * 0.001, lng: 72.1 }); now += 10_000; }
    expect(state.compute).toHaveBeenCalledTimes(1);
  });

  it("falls back to the configured line once the leg cap holds, without a Routes call", async () => {
    vi.stubEnv("REROUTE_MAX_PER_LEG", "1");
    state.compute.mockImplementation(fromBus);
    // On the configured line A-B (heading 45), the bus takes a road about 220 m to the east of it.
    const onLine = (t: number) => ({ lat: 23 + t * 0.1, lng: 72 + t * 0.1 });
    const east = (t: number) => ({ ...onLine(t), lng: onLine(t).lng + 0.003 });
    await tick("bus", east(0.3)); now += 5_000;
    expect(state.compute).toHaveBeenCalledTimes(1);
    expect(bus()).toMatchObject({ routeSource: "dynamic-reroute", routeState: "ON_NEW_ROUTE" });
    const dynamicVersion = Number(bus().routeVersion);
    // Within the interval the driver is back on the configured road and drives it.
    const states: string[] = [];
    for (let n = 1; n <= 20; n++) { await tick("bus", onLine(0.3 + n * 0.0005)); states.push(String(bus().routeState)); now += 5_000; }
    expect(state.compute).toHaveBeenCalledTimes(1);
    expect(bus()).toMatchObject({ routeSource: "configured", activeRouteId: "route:configured:forward", routeState: "ON_ROUTE" });
    expect(Number(bus().routeVersion)).toBeGreaterThan(dynamicVersion);
    expect(states.filter(routeState => routeState === "OFF_ROUTE")).toHaveLength(0);
    expect(states.slice(1).every(routeState => routeState === "ON_ROUTE")).toBe(true);
    expect(service.getRouteProcessingStatus().rerouting.guard.held.leg_cap).toBeGreaterThan(0);
  });

  it("keeps the last line while only the interval holds", async () => {
    state.compute.mockImplementation(fromBus);
    const onLine = (t: number) => ({ lat: 23 + t * 0.1, lng: 72 + t * 0.1 });
    await tick("bus", { ...onLine(0.3), lng: onLine(0.3).lng + 0.003 }); now += 5_000;
    for (let n = 1; n <= 3; n++) { await tick("bus", onLine(0.3 + n * 0.0005)); now += 5_000; }
    expect(bus()).toMatchObject({ routeSource: "dynamic-reroute", routeState: "OFF_ROUTE" });
    expect(service.getRouteProcessingStatus().rerouting.guard.held.interval).toBeGreaterThan(0);
  });

  it("does not record the terminus for a road that only passes near it before the final approach", async () => {
    // S0 -> S1 -> T. The road passes 245 m south of T, runs 1.5 km east and only later loops back into T.
    const T = { lat: 23.02, lng: 72.0 };
    const path = [{ lat: 23.0, lng: 72.0 }, { lat: 23.01, lng: 72.0 }, { lat: 23.0178, lng: 72.0 },
      { lat: 23.0178, lng: 72.015 }, { lat: 23.03, lng: 72.015 }, { lat: 23.03, lng: 72.0 }, T];
    state.route = { stops: [{ id: "S0", ...path[0] }, { id: "S1", ...path[1] }, { id: "T", ...T }], geometryVersion: 1,
      forwardPolyline: encodePolyline(path), reversePolyline: encodePolyline([...path].reverse()) };
    state.values.set(key(), { ...bus(), currentStopIndex: 2 });
    state.compute.mockImplementation(fromBus);
    for (let lat = 23.012; lat <= 23.0178; lat += 0.0004) { await tick("bus", { lat, lng: 72.0 }, 0); now += 5_000; }
    for (let lng = 72.001; lng <= 72.008; lng += 0.0004) { await tick("bus", { lat: 23.0178, lng }, 90); now += 5_000; }
    expect(bus().routeState).toBe("ON_ROUTE");
    expect((bus().rerouteGuard as Record<string, unknown> | undefined)?.terminusReachedAt).toBeUndefined();
    // A real detour 400 m north of the road, about 1 km from T, is still rerouted.
    for (let n = 0; n < 6; n++) { await tick("bus", { lat: 23.0215 + n * 0.0003, lng: 72.009 }, 0); now += 5_000; }
    expect(state.compute).toHaveBeenCalled();
  });

  it("does not record the terminus of a two-stop loop at departure from an origin beside it", async () => {
    // The origin gate and the terminus gate are 100 m apart; the loop between them is about 17 km.
    const gateA = { lat: 23, lng: 72 }; const gateB = { lat: 23.0009, lng: 72 };
    const path = [gateA, { lat: 23, lng: 72.04 }, { lat: 23.04, lng: 72.04 }, { lat: 23.04, lng: 72.0 }, gateB];
    state.route = { stops: [{ id: "gateA", ...gateA }, { id: "gateB", ...gateB }], geometryVersion: 1,
      forwardPolyline: encodePolyline(path), reversePolyline: encodePolyline([...path].reverse()) };
    state.compute.mockImplementation(fromBus);
    for (let n = 0; n < 3; n++) { await tick("bus", { lat: 23, lng: 72.0002 + n * 0.0004 }, 90); now += 5_000; }
    expect((bus().rerouteGuard as Record<string, unknown> | undefined)?.terminusReachedAt).toBeUndefined();
    // Off the loop, kilometres from the terminus: rerouted, not held as "terminus".
    for (let n = 0; n < 3; n++) { await tick("bus", { lat: 23.02 + n * 0.0004, lng: 72.06 }, 0); now += 5_000; }
    expect(state.compute).toHaveBeenCalled();
  });

  it("restores unguarded behaviour when every setting is 0", async () => {
    vi.stubEnv("REROUTE_MIN_INTERVAL_S", "0"); vi.stubEnv("REROUTE_MAX_PER_LEG", "0"); vi.stubEnv("REROUTE_MAX_PER_RIDE", "0"); vi.stubEnv("REROUTE_TERMINUS_RADIUS_M", "0");
    state.compute.mockImplementation(fromBus);
    await storm(300);
    expect(state.compute.mock.calls.length).toBeGreaterThan(10);
  });
});

describe("reroute completion time", () => {
  beforeEach(() => { wander = 0; vi.spyOn(console, "info").mockImplementation(() => {}); });

  it("stamps a completed reroute with the backend clock instead of a server-time placeholder", async () => {
    // Field test, 14 Dec 2026 (NEW-8): a placeholder came back from every
    // telemetry transaction as the SDK's estimate, 81-602 ms earlier than the server's value.
    state.compute.mockImplementation(fromBus);
    for (let n = 0; n < 40; n++) {
      await stormTick();
      if (bus().routeState === "ON_NEW_ROUTE") break;
      now += 5000;
    }
    expect(bus()).toMatchObject({ routeState: "ON_NEW_ROUTE", routeSource: "dynamic-reroute" });
    expect(bus().rerouteCompletedAt).toBe(now);
  });
});

describe("adherence on a reroute line", () => {
  beforeEach(() => { wander = 0; vi.spyOn(console, "info").mockImplementation(() => {}); });

  it("labels a bus back on its reroute line ON_NEW_ROUTE after a one-fix blip", async () => {
    // Field test, 14 Dec 2026 (RR-7): after a junction blip the reroute line read "On route".
    state.compute.mockImplementation(fromBus);
    for (let n = 0; n < 40 && bus().routeState !== "ON_NEW_ROUTE"; n++) { await stormTick(); now += 5000; }
    expect(bus()).toMatchObject({ routeState: "ON_NEW_ROUTE", routeSource: "dynamic-reroute" });
    const [origin, destination] = state.compute.mock.calls.at(-1)! as [LatLng, LatLng];
    // 40 m along the new line, heading along it.
    const kmPerDegLat = 111.32;
    const dy = (destination.lat - origin.lat) * kmPerDegLat;
    const dx = (destination.lng - origin.lng) * kmPerDegLat * Math.cos(origin.lat * Math.PI / 180);
    const fraction = 0.04 / Math.hypot(dx, dy);
    const heading = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
    state.values.set(key(), { ...bus(), routeState: "POSSIBLE_OFF_ROUTE" });
    await tick("bus", { lat: origin.lat + (destination.lat - origin.lat) * fraction,
      lng: origin.lng + (destination.lng - origin.lng) * fraction }, heading);
    expect(bus()).toMatchObject({ routeSource: "dynamic-reroute", routeState: "ON_NEW_ROUTE", offRouteSampleCount: 0 });
  });
});
