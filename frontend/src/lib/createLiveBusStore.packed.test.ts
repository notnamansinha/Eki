import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Snapshot = { key: string | null; val: () => unknown };
type Listener = { path: string; next: (snapshot: Snapshot) => void; fail: (error: Error) => void; detach: ReturnType<typeof vi.fn> };
const fixture = vi.hoisted(() => ({ values: [] as Listener[], changes: [] as Listener[], disposals: [] as Array<() => void> }));
vi.mock("./authState", () => ({ waitForAuth: () => Promise.resolve(), getAuthVerificationGeneration: () => 1, onAuthVerificationStarted: () => () => {} }));
vi.mock("./firebaseDatabase", () => ({ rtdb: {} }));
vi.mock("./serverClockSync", () => ({ attachServerClock: () => () => {} }));
vi.mock("./telemetryTrace", () => ({
  recordRealtimePayload: vi.fn(), recordPackedBusDrop: vi.fn(), recordRealtimeWatch: vi.fn(), recordTelemetryListenerDelivery: vi.fn(),
  setTelemetryServerTimeOffset: vi.fn(), telemetryTraceEnabled: () => false,
}));
vi.mock("firebase/database", () => {
  const attach = (field: "values" | "changes") => (reference: { path: string }, next: Listener["next"], fail: Listener["fail"]) => {
    const detach = vi.fn(); fixture[field].push({ path: reference.path, next, fail, detach }); return detach;
  };
  return { ref: (_database: unknown, path: string) => ({ path }), onValue: attach("values"), onChildChanged: attach("changes"), onChildAdded: () => vi.fn(), onChildRemoved: () => vi.fn() };
});
const flush = async () => { for (let step = 0; step < 6; step++) await Promise.resolve(); };
const snapshot = (value: unknown, key: string | null = null): Snapshot => ({ key, val: () => value });

const NOW = 2_000_000, AT = 1_999_500;
/** The backend's string for a synthetic fix at AT (offsets from the sample time, so only the first stamp differs from the backend golden). */
const F = `2;3,60zb5,cd2pk,8.457,123.456,${AT.toString(36)},4021,150,902,948,-1,-1000,1203,0.912,3.211,1.234,,,,,,,,-124,124,12,0.4568,1234.568,3.211,7.5`;
const slow = { busId: "bus1", routeId: "A", status: "active", sessionId: "ride", tripState: "in_service", deviceState: "online", motionState: "moving", routeVersion: 7, routeState: "ON_ROUTE" };
const full = {
  ...slow, lat: 10.123457, lng: 20.765432, speed: 8.457, heading: 123.456, timestamp: AT, seq: 4021, deviceSentAt: AT + 150, backendReceivedAt: AT + 902, receivedAt: AT + 948,
  mapMatchSeq: 4020, mapMatchSampledAt: AT - 1000, mapMatchUpdatedAt: AT + 1203, matchConfidence: 0.912, distanceToActiveRoute: 3.211,
  rawLocation: { lat: 10.123457, lng: 20.765432, speed: 8.457, heading: 123.456, gpsHdop: 1.234, motionState: "moving", seq: 4021, sampledAt: AT },
  matchedLocation: { lat: 10.123333, lng: 20.765556, segmentIndex: 12, segmentFraction: 0.4568, alongRouteDistanceM: 1234.568, distanceToRouteM: 3.211,
    headingDifference: 7.5, matchConfidence: 0.912, seq: 4020, sampledAt: AT - 1000, routeVersion: 7 },
};

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(NOW); fixture.values = []; fixture.changes = []; fixture.disposals = []; });
afterEach(() => { fixture.disposals.forEach(dispose => dispose()); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

const formats = { full, dual: { ...full, f: F }, packed: { ...slow, f: F } } as const;

describe("live bus store decoding of the packed fix leaf", () => {
  it.each(Object.keys(formats) as Array<keyof typeof formats>)("delivers the same bus from a %s record in the initial snapshot", async name => {
    const { createLiveBusStore } = await import("./createLiveBusStore");
    const next = vi.fn();
    fixture.disposals.push(createLiveBusStore("publicRouteBuses/route:A/buses").subscribeSnapshot(next)); await flush();
    fixture.values[0].next(snapshot({ "node:bus1_A": formats[name] }));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full }, "listener");
  });
  it.each(Object.keys(formats) as Array<keyof typeof formats>)("delivers the same bus from a %s record in a later change", async name => {
    const { createLiveBusStore } = await import("./createLiveBusStore");
    const next = vi.fn();
    fixture.disposals.push(createLiveBusStore("publicRouteBuses/route:A/buses").subscribeSnapshot(next)); await flush();
    fixture.values[0].next(snapshot({}));
    fixture.changes[0].next(snapshot(formats[name], "node:bus1_A"));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full }, "listener");
  });
  it("decodes packed buses for the admin fleet store, which listens to the whole projection root", async () => {
    const { createLiveBusStore } = await import("./createLiveBusStore");
    const next = vi.fn();
    fixture.disposals.push(createLiveBusStore("publicRouteBuses", true).subscribeSnapshot(next)); await flush();
    fixture.values[0].next(snapshot({ "route:A": { buses: { "node:bus1_A": { ...slow, f: F } } } }));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full }, "listener");
    fixture.changes[0].next(snapshot({ buses: { "node:bus1_A": { ...slow, f: F.replace(",4021,", ",4022,") } } }, "route:A"));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": { ...full, seq: 4022, mapMatchSeq: 4021, rawLocation: { ...full.rawLocation, seq: 4022 }, matchedLocation: { ...full.matchedLocation, seq: 4021 } } }, "listener");
  });
  it("drops a bus whose f has an unknown version, in the snapshot and in a later change, and keeps the others", async () => {
    const { createLiveBusStore } = await import("./createLiveBusStore");
    const next = vi.fn();
    fixture.disposals.push(createLiveBusStore("publicRouteBuses/route:A/buses").subscribeSnapshot(next)); await flush();
    const other = { ...full, busId: "bus2" };
    fixture.values[0].next(snapshot({ "node:bus1_A": { ...slow, f: F.replace("2;", "9;") }, "node:bus2_A": other }));
    expect(next).toHaveBeenLastCalledWith({ "node:bus2_A": other }, "listener");
    fixture.changes[0].next(snapshot({ ...slow, busId: "bus2", f: F.replace("2;", "9;") }, "node:bus2_A"));
    expect(next).toHaveBeenLastCalledWith(null, "listener");
    // Each drop is reported to the telemetry trace with a running count, never silently.
    const trace = vi.mocked((await import("./telemetryTrace")).recordPackedBusDrop);
    expect(trace).toHaveBeenCalledTimes(2);
    expect(trace.mock.calls[1][0]).toBe(trace.mock.calls[0][0] + 1);
  });
});

// #662: the automatic return after a ride is published under `adminBuses`,
// which only an admin can read. The fleet store reads it beside `buses`.
describe("admin-only return in the admin fleet store (#662)", () => {
  const returning = { ...slow, busId: "bus2", sessionId: "return", direction: "reverse" };
  const expanded = { ...full, busId: "bus2", sessionId: "return", direction: "reverse" };
  it("reads adminBuses beside buses, marks those buses admin-only, and follows a bus moving between them", async () => {
    const { createLiveBusStore } = await import("./createLiveBusStore");
    const next = vi.fn();
    fixture.disposals.push(createLiveBusStore("publicRouteBuses", true).subscribeSnapshot(next)); await flush();
    fixture.values[0].next(snapshot({ "route:A": { buses: { "node:bus1_A": full }, adminBuses: { "node:bus2_A": { ...returning, f: F } } } }));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full, "node:bus2_A": { ...expanded, adminOnlyReturn: true } }, "listener");
    // The return completes and the next passenger service starts: the bus moves to buses.
    fixture.changes[0].next(snapshot({ buses: { "node:bus1_A": full, "node:bus2_A": { ...expanded, sessionId: "next", direction: "forward" } } }, "route:A"));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full, "node:bus2_A": { ...expanded, sessionId: "next", direction: "forward" } }, "listener");
    // The next return moves it back, and a bus that leaves adminBuses leaves the fleet.
    fixture.changes[0].next(snapshot({ buses: { "node:bus1_A": full }, adminBuses: { "node:bus2_A": returning } }, "route:A"));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full, "node:bus2_A": { ...returning, adminOnlyReturn: true } }, "listener");
    fixture.changes[0].next(snapshot({ buses: { "node:bus1_A": full } }, "route:A"));
    expect(next).toHaveBeenLastCalledWith({ "node:bus1_A": full }, "listener");
  });
  it("keeps passenger route stores on buses only, and the fleet store on the admin-read root", async () => {
    const { subscribeLiveBusesByRoute, subscribeLiveBuses } = await import("./liveBusStore");
    fixture.disposals.push(subscribeLiveBusesByRoute("A", vi.fn()), subscribeLiveBuses(vi.fn())); await flush();
    expect(fixture.values.map(listener => listener.path).sort()).toEqual(["publicRouteBuses", "publicRouteBuses/route:A/buses"]);
  });
});
