import { beforeEach, describe, expect, it, vi } from "vitest";

// A fix that wakes an open ride after a silence beyond the abandoned-ride
// threshold carries `rideSilence`. The leader decides that ride from the time
// the silence began; ingest must neither route-process it (a direction write
// refreshes the session's activity) nor restore it on every marked fix.
const store = vi.hoisted(() => ({ documents: new Map<string, Record<string, unknown>>(), nodes: new Map<string, Record<string, unknown>>() }));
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
  isAutomaticServiceAdmissionDeferred: vi.fn(() => false),
}));
vi.mock("./telemetryRouteService", () => ({ scheduleTelemetryRouteProcessing: vi.fn() }));
import { authenticateDeviceCredentials, hashDeviceSecret, ingestDeviceTelemetry } from "./deviceTelemetryService";
import { scheduleTelemetryRouteProcessing } from "./telemetryRouteService";
import { restoreDurableRide } from "./durableRideRecovery";

const secret = "silence-test-secret-with-sufficient-entropy";
const deviceId = "silence_device";
const node = "activeBuses/silence_bus_route";
const hour = 3_600_000;

beforeEach(async () => {
  vi.clearAllMocks();
  store.nodes.clear();
  store.documents.set(`devices/${deviceId}`, { busId: "silence_bus", routeId: "route", secretHash: await hashDeviceSecret(secret) });
  store.documents.set("buses/silence_bus", { assignedRoutes: ["route"] });
  store.documents.set("routes/route", {});
  await authenticateDeviceCredentials(deviceId, secret, Date.now());
});

async function flush() { for (let i = 0; i < 40; i++) await Promise.resolve(); }

function ride(timestamp: number, extra: Record<string, unknown> = {}) {
  return { busId: "silence_bus", routeId: "route", status: "active", sessionId: "old", tripState: "in_service",
    direction: "forward", deviceState: "online", lat: 23, lng: 72, speed: 0, gpsHdop: 1, timestamp, seq: 1, ...extra };
}

async function post(timestamp: number, seq: number) {
  await ingestDeviceTelemetry(deviceId, secret, { lat: 23, lng: 72, speed: 0, heading: 0, motionState: "stopped", gpsHdop: 1,
    timestamp, deviceSentAt: timestamp, seq });
  await flush();
}

describe("a fix waking an open ride after a long silence", () => {
  it("route-processes an ordinary fix on an open ride (control)", async () => {
    const now = Date.now();
    store.nodes.set(node, ride(now - 1000));
    await post(now, 2);
    expect(store.nodes.get(node)).not.toHaveProperty("rideSilence");
    expect(scheduleTelemetryRouteProcessing).toHaveBeenCalledOnce();
    expect(restoreDurableRide).not.toHaveBeenCalled();
  });

  it("does not route-process a marked pending-direction ride, so no direction write refreshes it", async () => {
    const now = Date.now();
    store.nodes.set(node, ride(now - 13 * hour, { tripState: "pre_departure", direction: null, directionState: "pending", deviceState: "offline" }));
    await post(now, 2);
    expect(store.nodes.get(node)!.rideSilence).toEqual({ sessionId: "old", since: now - 13 * hour });
    expect(scheduleTelemetryRouteProcessing).not.toHaveBeenCalled();
  });

  it("leaves the marked ride to the leader instead of restoring it on every fix", async () => {
    const now = Date.now();
    store.nodes.set(node, ride(now - 13 * hour));
    for (let i = 0; i < 3; i++) await post(now + i * 1000, 2 + i);
    expect(store.nodes.get(node)!.rideSilence).toEqual({ sessionId: "old", since: now - 13 * hour });
    expect(restoreDurableRide).not.toHaveBeenCalled();
    expect(scheduleTelemetryRouteProcessing).not.toHaveBeenCalled();
  });
});
