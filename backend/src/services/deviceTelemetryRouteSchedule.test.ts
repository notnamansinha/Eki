import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A bus that runs route_01 in the morning and route_02 in the evening has one
// tracker. Ingest moves the tracker to the scheduled route before it stores a
// fix, so the first fix of a window already lands on the scheduled route.
const store = vi.hoisted(() => ({ documents: new Map<string, Record<string, unknown>>(), nodes: new Map<string, Record<string, unknown>>() }));
const switching = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>>, outcome: "switched" as "switched" | "ride_in_progress" | "stale" | "throw" | "slow",
  release: null as null | (() => void) }));
vi.mock("../lib/firebaseAdmin", () => ({
  db: { collection: (name: string) => ({ doc: (id: string) => ({ get: async () => {
    const data = store.documents.get(`${name}/${id}`);
    return { exists: data !== undefined, data: () => data };
  } }) }) },
  rtdb: { ref: (path: string) => ({ on() {}, off() {}, transaction: async (update: (value: unknown) => unknown) => {
    const value = update(store.nodes.get(path) ?? null);
    if (value !== undefined) store.nodes.set(path, value as Record<string, unknown>);
    return { committed: value !== undefined, snapshot: { val: () => store.nodes.get(path) ?? null } };
  } }) },
}));
vi.mock("./durableRideRecovery", () => ({ restoreDurableRide: vi.fn(async () => false) }));
vi.mock("./automaticServiceAdmission", () => ({
  scheduleAutomaticServiceAdmission: vi.fn(), invalidateAutomaticServiceAdmission: vi.fn(),
  isAutomaticServiceAdmissionDeferred: vi.fn(() => false), scheduleManualPauseRelease: vi.fn(),
}));
vi.mock("./telemetryRouteService", () => ({ scheduleTelemetryRouteProcessing: vi.fn() }));
// The switch itself is tested in scheduledRouteSwitch.test.ts; here it moves the registry as it would.
vi.mock("./scheduledRouteSwitch", () => ({
  switchToScheduledRoute: vi.fn(async (request: Record<string, unknown>) => {
    switching.calls.push(request);
    if (switching.outcome === "throw") throw new Error("Firestore unavailable");
    // A transaction stuck behind contention or a cold connection: it settles only when the test releases it.
    const slow = switching.outcome === "slow";
    if (slow) await new Promise<void>(resolve => { switching.release = resolve; });
    else if (switching.outcome !== "switched") return { result: switching.outcome };
    const device = store.documents.get("devices/device_01")!;
    store.documents.set("devices/device_01", { ...device, routeId: request.targetRouteId, assignmentRevision: Number(device.assignmentRevision) + 1 });
    // The real switch publishes a credential invalidation, which every instance applies.
    if (slow) (await import("./deviceTelemetryService")).invalidateDeviceCredentialCache("device_01");
    return { result: "switched", revision: Number(device.assignmentRevision) + 1, endedSessionId: null };
  }),
}));
import { hashDeviceSecret, ingestDeviceTelemetry, invalidateDeviceCredentialCache, resetScheduledSwitchRetriesForTests, SCHEDULED_SWITCH_RETRY_MS } from "./deviceTelemetryService";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { scheduleManualPauseRelease } from "./automaticServiceAdmission";
vi.mock("../lib/backgroundFailureTracker", () => ({ recordBackgroundFailure: vi.fn() }));

const secret = "route-schedule-secret-with-sufficient-entropy";
/** 2026-12-15 at HH:mm:ss India time, as epoch ms. */
const ist = (hhmmss: string) => {
  const [hours, minutes, seconds = "0"] = hhmmss.split(":");
  return Date.UTC(2026, 11, 15, Number(hours), Number(minutes), Number(seconds)) - 330 * 60_000;
};
const schedule = [{ routeId: "route_01", start: "06:00", end: "12:00" }, { routeId: "route_02", start: "17:00", end: "21:00" }];

let seq = 0;
async function post(at: number) {
  vi.setSystemTime(at);
  const result = await ingestDeviceTelemetry("device_01", secret, { lat: 23.03, lng: 72.5, speed: 0, heading: 0, motionState: "stopped",
    gpsHdop: 1, timestamp: at, deviceSentAt: at, seq: ++seq }, at);
  for (let i = 0; i < 40; i++) await Promise.resolve();
  return result;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  switching.calls = []; switching.outcome = "switched"; switching.release = null;
  resetScheduledSwitchRetriesForTests(); invalidateDeviceCredentialCache("device_01");
  store.nodes.clear();
  store.documents.set("devices/device_01", { deviceId: "device_01", busId: "Bus01", routeId: "route_02", assignmentRevision: 3,
    secretHash: await hashDeviceSecret(secret) });
  store.documents.set("buses/Bus01", { assignedRoutes: ["route_01", "route_02"], routeSchedule: schedule });
  store.documents.set("routes/route_01", {}); store.documents.set("routes/route_02", {});
});
afterEach(() => { vi.useRealTimers(); });

describe("a tracker on a bus with a route schedule", () => {
  it("stores the first fix of a route window on the scheduled route", async () => {
    expect(await post(ist("06:00:05"))).toMatchObject({ ok: true });
    expect(switching.calls).toEqual([expect.objectContaining({ deviceId: "device_01", busId: "Bus01", routeId: "route_02",
      assignmentRevision: 3, targetRouteId: "route_01" })]);
    expect(store.nodes.get("activeBuses/Bus01_route_01")).toMatchObject({ busId: "Bus01", routeId: "route_01", assignmentRevision: 4, lat: 23.03 });
    expect(store.nodes.has("activeBuses/Bus01_route_02")).toBe(false);
    // Later fixes in the window run on route_01 with no further switch.
    await post(ist("06:00:06"));
    expect(switching.calls).toHaveLength(1);
  });

  it("does not switch without a schedule, inside its own route's window or between windows", async () => {
    await post(ist("18:00"));
    await post(ist("14:00"));
    store.documents.set("buses/Bus01", { assignedRoutes: ["route_01", "route_02"] });
    invalidateDeviceCredentialCache("device_01");
    await post(ist("07:00"));
    expect(switching.calls).toEqual([]);
    expect(store.nodes.get("activeBuses/Bus01_route_02")).toMatchObject({ routeId: "route_02" });
  });

  it("marks a ride left over from an earlier window of the same route, when no fix came in between to switch the route", async () => {
    const ride = { busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3, sessionId: "yesterday",
      tripState: "pre_departure", automaticTurnaround: true, adminOnlyReturn: true, status: "active", lat: 23.03, lng: 72.5, seq: 0 };
    const last = ist("19:00") - 24 * 60 * 60_000;
    store.nodes.set("activeBuses/Bus01_route_02", { ...ride, timestamp: last });
    await post(ist("17:20"));
    expect(switching.calls).toEqual([]);
    expect(store.nodes.get("activeBuses/Bus01_route_02")).toMatchObject({ sessionId: "yesterday", rideSilence: { sessionId: "yesterday", since: last, newService: true } });
    // The same silence with no new window, and a new window after a short dropout, leave the mark plain.
    for (const [since, at] of [[ist("17:05"), ist("20:50")], [ist("16:40"), ist("17:20")]]) {
      store.nodes.set("activeBuses/Bus01_route_02", { ...ride, timestamp: since });
      await post(at);
      expect(store.nodes.get("activeBuses/Bus01_route_02")!.rideSilence).toEqual({ sessionId: "yesterday", since });
    }
  });

  it("tells the pause check when the window began", async () => {
    store.nodes.set("activeBuses/Bus01_route_02", { busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3, status: "offline",
      automaticServicePaused: true, automaticPauseReason: "manual_end_early", automaticPausedAt: ist("10:00"), lat: 23.03, lng: 72.5, timestamp: ist("10:00"), seq: 0 });
    await post(ist("17:20"));
    expect(scheduleManualPauseRelease).toHaveBeenLastCalledWith(expect.objectContaining({ busId: "Bus01", routeId: "route_02" }),
      expect.anything(), { departed: false, pausedAt: ist("10:00") }, ist("17:00"));
  });

  it("keeps fixes on the current route while the switch reports the bus held, and asks again only after a minute", async () => {
    switching.outcome = "ride_in_progress";
    await post(ist("06:00:05"));
    await post(ist("06:00:30"));
    expect(switching.calls).toHaveLength(1);
    expect(store.nodes.get("activeBuses/Bus01_route_02")).toMatchObject({ routeId: "route_02" });
    await post(ist("06:00:05") + SCHEDULED_SWITCH_RETRY_MS + 1_000);
    expect(switching.calls).toHaveLength(2);
  });

  it("stores the fix on the current route when the switch fails, and retries after a minute", async () => {
    switching.outcome = "throw";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await post(ist("06:00:05"))).toMatchObject({ ok: true });
    } finally { errors.mockRestore(); }
    expect(store.nodes.get("activeBuses/Bus01_route_02")).toMatchObject({ routeId: "route_02" });
    switching.outcome = "switched";
    await post(ist("06:00:20"));
    expect(switching.calls).toHaveLength(1);
    await post(ist("06:00:05") + SCHEDULED_SWITCH_RETRY_MS + 1_000);
    expect(switching.calls).toHaveLength(2);
    expect(store.nodes.get("activeBuses/Bus01_route_01")).toMatchObject({ routeId: "route_01" });
  });

  it("re-reads a credential the switch found stale, so the fix runs on the registry another instance already moved", async () => {
    // This instance cached route_02 at revision 3; another instance moved the tracker, and its invalidation has not arrived.
    await post(ist("05:59:59"));
    store.documents.set("devices/device_01", { ...store.documents.get("devices/device_01")!, routeId: "route_01", assignmentRevision: 4 });
    switching.outcome = "stale";
    await post(ist("06:00:05"));
    expect(switching.calls).toHaveLength(1);
    expect(store.nodes.get("activeBuses/Bus01_route_01")).toMatchObject({ routeId: "route_01", assignmentRevision: 4, timestamp: ist("06:00:05") });
    // Within the retry minute, later fixes stay on the current registry too.
    await post(ist("06:00:06"));
    expect(store.nodes.get("activeBuses/Bus01_route_01")).toMatchObject({ timestamp: ist("06:00:06") });
    expect(store.nodes.get("activeBuses/Bus01_route_02")).toMatchObject({ timestamp: ist("05:59:59") });
  });

  it("stores the fix on the current route, without failing it, when the switch is slower than the request can wait", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(ist("06:00:05"));
    switching.outcome = "slow";
    const pending = ingestDeviceTelemetry("device_01", secret, { lat: 23.03, lng: 72.5, speed: 0, heading: 0, motionState: "stopped",
      gpsHdop: 1, timestamp: ist("06:00:05"), deviceSentAt: ist("06:00:05"), seq: ++seq }, ist("06:00:05"));
    const settled = pending.then(value => ({ value }), error => ({ error }));
    // Credential verification runs scrypt on the thread pool; wait for the switch to begin.
    await vi.waitFor(() => expect(switching.release).not.toBeNull(), { timeout: 10_000, interval: 5 });
    // Past the 5 s dependency budget a request is answered 503 and the tracker backs off for 30 s.
    await vi.advanceTimersByTimeAsync(5_500);
    expect(await settled).toEqual({ value: { ok: true, duplicate: false } });
    expect(store.nodes.get("activeBuses/Bus01_route_02")).toMatchObject({ routeId: "route_02", assignmentRevision: 3 });
    expect(recordBackgroundFailure).toHaveBeenCalledWith("devices.routeSchedule", "Scheduled route switch", expect.stringContaining("route_01"), expect.anything());
    // The move finishes in the background; the next fix after it runs on the scheduled route.
    switching.release!();
    await vi.advanceTimersByTimeAsync(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    await post(ist("06:00:06"));
    expect(store.nodes.get("activeBuses/Bus01_route_01")).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
  });
});
