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
  // These tests measure the failure backoff alone; the 60 s reroute interval has its own tests (rerouteGuard).
  vi.stubEnv("REROUTE_MIN_INTERVAL_S", "0");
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

describe("reroute scheduling with persisted backoff", () => {
  it("retries a rejected result with the latest required stop after progress advances", async () => {
    const itinerary = [stops[0], { id: "middle", lat: 23.05, lng: 72.05 }, stops[1]];
    state.route.stops = itinerary;
    state.route.forwardPolyline = encodePolyline(itinerary);
    state.route.reversePolyline = encodePolyline([...itinerary].reverse());
    state.compute.mockImplementationOnce(async (origin, destination, intermediates) => {
      state.values.set(key(), { ...state.values.get(key()), currentStopIndex: 2 });
      return { encodedPolyline: encodePolyline([origin, ...intermediates, destination]), distanceMeters: 1000, duration: "100s" };
    });
    await tick();
    expect(state.values.get(key())).toMatchObject({ routeState: "OFF_ROUTE", rerouteRequestId: null, routeVersion: 1, currentStopIndex: 2 });
    expect(state.failure).not.toHaveBeenCalled();
    const retry = state.values.get(key())!.rerouteRetry as { nextAttemptAt: number };
    now += 1000; await tick();
    expect(state.compute).toHaveBeenCalledTimes(1);
    state.compute.mockImplementation(async (origin, destination, intermediates) => ({
      encodedPolyline: encodePolyline([origin, ...intermediates, destination]), distanceMeters: 1000, duration: "100s",
    }));
    now = retry.nextAttemptAt; await tick();
    expect(state.compute).toHaveBeenCalledTimes(2);
    expect(state.compute.mock.lastCall?.[2]).toEqual([]);
    expect(state.values.get(key())).toMatchObject({ routeState: "ON_NEW_ROUTE", rerouteRequestId: null, currentStopIndex: 2 });
    const version = state.values.get(key())!.routeVersion;
    expect(state.values.get(`activeRouteGeometry/bus_route/${version}`)).toMatchObject({ firstStopIndex: 2 });
  });

  it("does not clear a newer request when an old successful result is rejected", async () => {
    state.compute.mockImplementation(async () => {
      state.values.set(key(), { ...state.values.get(key()), rerouteRequestId: "new-request" });
      return { encodedPolyline: encodePolyline(stops), distanceMeters: 1000, duration: "100s" };
    });
    await tick();
    expect(state.values.get(key())).toMatchObject({ routeState: "REROUTING", rerouteRequestId: "new-request", routeVersion: 1 });
  });
  it("recovers a ride stranded in REROUTING by a process that died mid-request", async () => {
    // Claim committed, then the replica restarted before any failure/success write.
    state.values.set(key(), { ...state.values.get(key()), routeState: "REROUTING", offRouteSampleCount: 2,
      rerouteRequestId: "lost-request", lastRerouteAttemptAt: now - 5000 });
    await tick();
    expect(state.compute).not.toHaveBeenCalled();
    expect(state.values.get(key())).toMatchObject({ routeState: "REROUTING", rerouteRequestId: "lost-request" });
    state.compute.mockImplementation(fromBus);
    now += 120_000; await tick();
    expect(state.compute).toHaveBeenCalledTimes(1);
    expect(state.values.get(key())).toMatchObject({ routeState: "ON_NEW_ROUTE", rerouteRequestId: null });
  });

  it("does not publish an empty or single-point provider polyline as the new route", async () => {
    state.compute.mockResolvedValueOnce({ encodedPolyline: "", distanceMeters: 0, duration: "0s" });
    await tick();
    expect(state.values.get(key())).toMatchObject({ routeState: "OFF_ROUTE", routeVersion: 1, routeSource: "configured",
      rerouteRequestId: null, rerouteRetry: { failures: 1 } });
    state.compute.mockResolvedValueOnce({ encodedPolyline: encodePolyline([{ lat: 24, lng: 73 }]), distanceMeters: 0, duration: "0s" });
    now = (state.values.get(key())!.rerouteRetry as { nextAttemptAt: number }).nextAttemptAt; await tick();
    expect(state.compute).toHaveBeenCalledTimes(2);
    expect(state.values.get(key())).toMatchObject({ routeState: "OFF_ROUTE", routeVersion: 1, rerouteRetry: { failures: 2 } });
  });

  it("backs off when the provider route does not start at the bus instead of rerouting every fix", async () => {
    // A bus on an unmapped campus road is snapped to a public road ~330 m away;
    // publishing that geometry cleared backoff and re-dispatched on every fix.
    state.compute.mockImplementation(async (_origin, destination) => ({
      encodedPolyline: encodePolyline([{ lat: 24.003, lng: 73 }, destination]), distanceMeters: 1000, duration: "100s" }));
    for (let elapsed = 0; elapsed < 60_000; elapsed += 1000) { await tick(); now += 1000; }
    expect(state.compute).toHaveBeenCalledTimes(3);
    expect(state.values.get(key())).toMatchObject({ routeState: "OFF_ROUTE", routeVersion: 1, routeSource: "configured" });
  });

  it("reduces a minute of persistent failures from the legacy 12 attempts to 3", async () => {
    for (let elapsed = 0; elapsed < 60_000; elapsed += 1000) { await tick(); now += 1000; }
    expect(state.compute).toHaveBeenCalledTimes(3);
    expect(state.values.get(key())?.rerouteRetry).toMatchObject({ failures: 3, nextAttemptAt: 1_070_000 });
  });

  it("retains backoff through a process restart and resets on a new session", async () => {
    await tick(); expect(state.compute).toHaveBeenCalledTimes(1);
    vi.resetModules(); service = await import("./telemetryRouteService");
    now += 5000; await tick(); expect(state.compute).toHaveBeenCalledTimes(1);
    state.values.set(key(), { ...state.values.get(key()), sessionId: "s2" });
    now += 1000; await tick(); expect(state.compute).toHaveBeenCalledTimes(2);
    expect(state.values.get(key())?.rerouteRetry).toMatchObject({ failures: 1 });
  });

  it("clears retry state on route recovery and on relevant route edits", async () => {
    await tick(); expect(state.compute).toHaveBeenCalledTimes(1);
    now += 1000; await tick("bus", { lat: 23.05, lng: 72.05 });
    expect(state.values.get(key())?.rerouteRetry).toBeNull();
    // Existing continuity guards require two samples for this large jump.
    now += 1000; await tick();
    now += 1000; await tick(); expect(state.compute).toHaveBeenCalledTimes(2);
    state.route.geometryVersion = 2; service.invalidateTelemetryRoute("route");
    now += 1000; await tick(); expect(state.compute).toHaveBeenCalledTimes(3);
    expect(state.values.get(key())?.rerouteRetry).toMatchObject({ failures: 1 });
  });

  it("clears retry state on successful geometry publication", async () => {
    await tick();
    state.compute.mockImplementation(fromBus);
    now += 10_000; await tick();
    expect(state.values.get(key())).toMatchObject({ routeState: "ON_NEW_ROUTE", rerouteRetry: null, rerouteError: null });
  });

  it("resets a ride's backoff after its travel direction changes", async () => {
    await tick();
    state.values.set(key(), { ...state.values.get(key()), direction: "reverse" });
    now += 1000; await tick();
    expect(state.compute).toHaveBeenCalledTimes(2);
    expect(state.values.get(key())?.rerouteRetry).toMatchObject({ failures: 1 });
  });

  it("limits failing fleet calls and allows one timely recovery probe", async () => {
    for (let n = 0; n < 20; n++) { initial(`b${n}`); await tick(`b${n}`); }
    expect(state.compute).toHaveBeenCalledTimes(5);
    expect(service.getRouteProcessingStatus().rerouting.provider).toMatchObject({ failures: 5, retryAfterMs: 60_000 });
    now += 60_000;
    state.compute.mockImplementation(fromBus);
    await tick("b19");
    expect(state.compute).toHaveBeenCalledTimes(6);
    expect(service.getRouteProcessingStatus().rerouting.provider.failures).toBe(0);
  });

  it("does not apply an old provider failure to a replacement session", async () => {
    state.compute.mockImplementation(async () => {
      state.values.set(key(), { ...state.values.get(key()), sessionId: "replacement", routeState: "ON_ROUTE", rerouteRetry: null });
      throw new Error("late provider failure");
    });
    await tick();
    expect(state.values.get(key())).toMatchObject({ sessionId: "replacement", routeState: "ON_ROUTE", rerouteRetry: null });
  });

  it("does not publish old successful geometry onto a replacement session", async () => {
    state.compute.mockImplementation(async () => {
      state.values.set(key(), { ...state.values.get(key()), sessionId: "replacement", routeState: "ON_ROUTE", rerouteRetry: null });
      return { encodedPolyline: encodePolyline(stops), distanceMeters: 1000, duration: "100s" };
    });
    await tick();
    expect(state.values.get(key())).toMatchObject({ sessionId: "replacement", routeState: "ON_ROUTE", routeVersion: 1, rerouteRetry: null });
  });

  it("does not dispatch a queued reroute after its session changes before claim", async () => {
    let transactions = 0;
    state.beforeTransaction = () => {
      if (++transactions === 2) state.values.set(key(), { ...state.values.get(key()), sessionId: "replacement" });
    };
    await tick();
    expect(state.compute).not.toHaveBeenCalled();
  });
});
