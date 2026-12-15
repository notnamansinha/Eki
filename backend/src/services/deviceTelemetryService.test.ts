import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  collections: new Map<string, Map<string, Record<string, unknown>>>(),
  reads: [] as string[],
  beforeReturn: undefined as ((collection: string, id: string) => Promise<void>) | undefined,
  invalidationError: undefined as ((error: Error) => void) | undefined,
  connected: true,
  connectedListener: undefined as ((snapshot: { val(): unknown }) => void) | undefined,
  liveNode: null as Record<string, unknown> | null,
  releaseChecks: [] as unknown[][],
  // The credential version listener's callbacks by event, and how its
  // `once("value")` read settles (immediately with no override).
  versionListeners: new Map<string, (snapshot: { key: string | null }) => void>(),
  versionsOnce: undefined as (() => Promise<unknown>) | undefined,
  versionOnceCalls: 0,
}));

vi.mock("./automaticServiceAdmission", () => ({
  scheduleAutomaticServiceAdmission: vi.fn(),
  invalidateAutomaticServiceAdmission: vi.fn(),
  isAutomaticServiceAdmissionDeferred: () => false,
  scheduleManualPauseRelease: (...args: unknown[]) => { harness.releaseChecks.push(args); },
}));
vi.mock("./durableRideRecovery", () => ({ restoreDurableRide: vi.fn(async () => undefined) }));
vi.mock("./inlinePublish", () => ({ tryInlinePublish: () => null }));

vi.mock("../lib/firebaseAdmin", () => ({
  db: {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          // Firestore rejects reserved __*__ resource IDs with INVALID_ARGUMENT.
          if (/^__.*__$/.test(id)) throw Object.assign(new Error(`Resource id "${id}" is invalid because it is reserved.`), { code: 3 });
          const value = harness.collections.get(name)?.get(id);
          harness.reads.push(`${name}/${id}`);
          await harness.beforeReturn?.(name, id);
          return { exists: value !== undefined, data: () => value };
        },
      }),
    }),
  },
  rtdb: {
    ref: (path: string) => ({
      on: (event: string, callback: (snapshot: { val(): unknown; key: string | null }) => void, error: (error: Error) => void) => {
        if (path !== ".info/connected") {
          harness.invalidationError = error;
          harness.versionListeners.set(event, callback);
          return;
        }
        harness.connectedListener = callback;
        callback({ val: () => harness.connected, key: null });
      },
      once: () => {
        harness.versionOnceCalls += 1;
        return harness.versionsOnce ? harness.versionsOnce() : Promise.resolve({ val: () => null });
      },
      off: () => undefined,
      set: async () => undefined,
      transaction: async (update: (current: unknown) => unknown) => {
        // Only the live bus node is stored; other paths (rate limiting) start empty.
        if (!path.startsWith("activeBuses/")) {
          const other = update(null);
          return { committed: other !== undefined, snapshot: { val: () => other ?? null } };
        }
        const next = update(harness.liveNode);
        if (next !== undefined) harness.liveNode = JSON.parse(JSON.stringify(next)) as Record<string, unknown>;
        return { committed: next !== undefined, snapshot: { val: () => harness.liveNode } };
      },
    }),
  },
}));
import {
  authenticateDeviceCredentials,
  checkDeviceCredentials,
  DeviceCredentialVerificationInvalidatedError,
  durableLifecycle,
  evaluateDeviceRateLimit,
  freshestDelayMinutes,
  hashDeviceSecret,
  ingestDeviceTelemetry,
  initialDevicePresenceState,
  invalidateDeviceCredentialCache,
  nextTelemetryValue,
  parseDeviceAuthorization,
  previousTelemetryGpsHdop,
  shouldApplyRestoreTelemetry,
  summarizeLatencySamples,
  telemetrySampleIsNewer,
  telemetryUpdateGapMs,
  verifyDeviceSecretHash,
} from "./deviceTelemetryService";
import { parseTelemetryValue, type TelemetryPayload } from "./telemetryPayload";

describe("durable ride restoration direction", () => {
  const activeRide = {
    status: "active",
    sessionId: "session_1",
    driverId: "driver_1",
    tripState: "in_service",
  };

  it.each([undefined, null, "", "sideways", 123])(
    "does not restore unresolved direction %p as forward",
    (direction) => {
      expect(durableLifecycle({ ...activeRide, direction })).toBeNull();
    },
  );

  it("restores only explicit directions", () => {
    expect(durableLifecycle({ ...activeRide, direction: "forward" }))
      .toMatchObject({ direction: "forward" });
    expect(durableLifecycle({ ...activeRide, direction: "reverse" }))
      .toMatchObject({ direction: "reverse" });
  });

  it("restores an open GNSS gap for the same session only", () => {
    expect(durableLifecycle({ ...activeRide, direction: "forward", gnssGapSince: 30_000 }))
      .toMatchObject({ gnssGap: { sessionId: "session_1", since: 30_000 } });
    expect(durableLifecycle({ ...activeRide, direction: "forward", gnssGapSince: null }))
      .toMatchObject({ gnssGap: null });
  });
});

describe("initial device presence", () => {
  it("does not fabricate an armed ride lifecycle", () => {
    expect(initialDevicePresenceState()).toEqual({ status: "offline" });
    expect(initialDevicePresenceState()).not.toHaveProperty("tripState");
    expect(initialDevicePresenceState()).not.toHaveProperty("currentStopIndex");
  });
});

/** Reports an RTDB `.info/connected` change to the credential invalidation listener. */
function setInvalidationListenerConnected(connected: boolean) {
  harness.connected = connected;
  harness.connectedListener?.({ val: () => connected });
}

beforeEach(() => {
  harness.collections.clear();
  harness.reads.length = 0;
  harness.beforeReturn = undefined;
  setInvalidationListenerConnected(true);
  invalidateDeviceCredentialCache("device_1");
});

describe("HTTPS device rate-limit timing", () => {
  it("reports the remaining fixed-window delay and resets exactly at one minute", () => {
    const startedAt = 1_000_000;
    const rejected = evaluateDeviceRateLimit(
      { startedAt, count: 30 },
      startedAt + 10_000,
      30,
    );
    expect(rejected).toEqual({
      allowed: false,
      next: { startedAt, count: 31 },
      retryAfterMs: 50_000,
    });

    expect(evaluateDeviceRateLimit(rejected.next, startedAt + 60_000, 30)).toEqual({
      allowed: true,
      next: { startedAt: startedAt + 60_000, count: 1 },
      retryAfterMs: 0,
    });
  });
});

describe("HTTPS device credentials", () => {
  async function configure() {
    const secret = "valid-device-secret-with-enough-entropy";
    harness.collections.set("devices", new Map([["device_1", {
      busId: "bus_1", routeId: "route_1", enabled: true, secretHash: await hashDeviceSecret(secret),
    }]]));
    harness.collections.set("buses", new Map([["bus_1", { assignedRoutes: ["route_1"] }], ["bus_2", { assignedRoutes: ["route_2"] }]]));
    harness.collections.set("routes", new Map([["route_1", {}], ["route_2", {}]]));
    return secret;
  }
  it("performs one DB/KDF fill for concurrent identical misses", async () => {
    const secret = await configure();
    const results = await Promise.all(Array.from({ length: 20 }, () => authenticateDeviceCredentials("device_1", secret, 1_000)));
    expect(results).toEqual(Array.from({ length: 20 }, () => ({ busId: "bus_1", routeId: "route_1" })));
    expect(harness.reads).toEqual(["devices/device_1", "buses/bus_1", "routes/route_1"]);
    await authenticateDeviceCredentials("device_1", secret, 1_001);
    expect(harness.reads).toHaveLength(3);
  });
  it("distinguishes valid unassigned credentials from invalid credentials", async () => {
    const secret = await configure();
    delete harness.collections.get("devices")!.get("device_1")!.routeId;
    expect(await checkDeviceCredentials("device_1", secret, 1_000)).toEqual({ status: "unassigned" });
    expect(await checkDeviceCredentials("device_1", secret, 1_001)).toEqual({ status: "unassigned" });
    expect(await authenticateDeviceCredentials("device_1", secret, 1_001)).toBeNull();
    expect(await checkDeviceCredentials("device_1", "wrong-secret", 1_001)).toEqual({ status: "invalid" });
    harness.collections.get("devices")!.get("device_1")!.enabled = false;
    invalidateDeviceCredentialCache("device_1");
    expect(await checkDeviceCredentials("device_1", secret, 1_002)).toEqual({ status: "invalid" });
  });
  it.each([ ["rotation", "devices"], ["reassignment", "devices"], ["rotation", "buses"], ["reassignment", "buses"] ])("fences %s during %s fill", async (change, blockedCollection) => {
    const secret = await configure();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(done => { entered = done; });
    const gate = new Promise<void>(done => { release = done; });
    harness.beforeReturn = async collection => { if (collection === blockedCollection) { entered(); await gate; } };
    const pending = authenticateDeviceCredentials("device_1", secret, 1_000);
    await blocked;
    const device = harness.collections.get("devices")!.get("device_1")!;
    const nextSecret = change === "rotation" ? "rotated-device-secret-with-enough-entropy" : secret;
    harness.collections.get("devices")!.set("device_1", {
      ...device,
      ...(change === "rotation" ? { secretHash: await hashDeviceSecret(nextSecret) } : { busId: "bus_2", routeId: "route_2" }),
    });
    invalidateDeviceCredentialCache("device_1");
    release();
    await expect(pending).rejects.toBeInstanceOf(DeviceCredentialVerificationInvalidatedError);
    harness.beforeReturn = undefined;
    if (change === "rotation") await expect(authenticateDeviceCredentials("device_1", secret, 1_001)).resolves.toBeNull();
    await expect(authenticateDeviceCredentials("device_1", nextSecret, 1_002)).resolves.toEqual({
      busId: change === "rotation" ? "bus_1" : "bus_2", routeId: change === "rotation" ? "route_1" : "route_2",
    });
  });
  it("retries verification after an initial version notification without rejecting valid credentials", async () => {
    const secret = await configure();
    harness.beforeReturn = async collection => {
      if (collection === "devices") invalidateDeviceCredentialCache("device_1");
    };
    await expect(authenticateDeviceCredentials("device_1", secret, 1_000))
      .rejects.toBeInstanceOf(DeviceCredentialVerificationInvalidatedError);
    harness.beforeReturn = undefined;
    await expect(authenticateDeviceCredentials("device_1", secret, 1_001))
      .resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
  });
  it("clears a failed database fill and refreshes after the positive TTL", async () => {
    const secret = await configure();
    harness.beforeReturn = async () => { throw new Error("DB unavailable"); };
    await expect(authenticateDeviceCredentials("device_1", secret, 1_000)).rejects.toThrow("DB unavailable");
    harness.beforeReturn = undefined;
    await authenticateDeviceCredentials("device_1", secret, 1_001);
    harness.collections.get("devices")!.get("device_1")!.enabled = false;
    // Positive TTL is 15 minutes while the invalidation listener is connected (issue #576 D7).
    await expect(authenticateDeviceCredentials("device_1", secret, 61_001)).resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
    await expect(authenticateDeviceCredentials("device_1", secret, 901_001)).resolves.toBeNull();
  });
  it("uses 60 s for verified pairs and 5 s for unknown device IDs while the invalidation listener is disconnected", async () => {
    const secret = await configure();
    setInvalidationListenerConnected(false);
    await authenticateDeviceCredentials("device_1", secret, 1_000);
    const device = harness.collections.get("devices")!.get("device_1")!;
    device.enabled = false;
    await expect(authenticateDeviceCredentials("device_1", secret, 60_999)).resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
    await expect(authenticateDeviceCredentials("device_1", secret, 61_000)).resolves.toBeNull();

    invalidateDeviceCredentialCache("device_1");
    harness.collections.get("devices")!.delete("device_1");
    await expect(authenticateDeviceCredentials("device_1", secret, 100_000)).resolves.toBeNull();
    // Provisioned again with no invalidation event (it could be missed while
    // disconnected): the unknown-ID entry lasts 5 s, not 60 s.
    device.enabled = true;
    harness.collections.get("devices")!.set("device_1", device);
    await expect(authenticateDeviceCredentials("device_1", secret, 104_999)).resolves.toBeNull();
    await expect(authenticateDeviceCredentials("device_1", secret, 105_000)).resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
  });
  it("cuts entries cached while connected once the invalidation listener disconnects", async () => {
    const secret = await configure();
    invalidateDeviceCredentialCache("device_late");
    const realNow = performance.now.bind(performance);
    let offsetMs = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + offsetMs);
    try {
      await authenticateDeviceCredentials("device_1", secret, 1_000);
      harness.collections.get("devices")!.get("device_1")!.enabled = false;
      await expect(authenticateDeviceCredentials("device_late", secret, 1_000)).resolves.toBeNull();
      harness.collections.get("devices")!.set("device_late", {
        ...harness.collections.get("devices")!.get("device_1")!, busId: "bus_2", routeId: "route_2", enabled: true,
      });
      // Connected, both would last: the verified pair 15 min, the unknown ID 60 s.
      await expect(authenticateDeviceCredentials("device_late", secret, 6_000)).resolves.toBeNull();

      setInvalidationListenerConnected(false);
      // The unknown-ID entry is dropped at once, so the provisioned device is read again.
      await expect(authenticateDeviceCredentials("device_late", secret, 11_000)).resolves.toEqual({ busId: "bus_2", routeId: "route_2" });
      // The verified pair now expires 60 s after the disconnect instead of 15 min after its fill.
      offsetMs = 59_000;
      await expect(authenticateDeviceCredentials("device_1", secret, 60_000)).resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
      offsetMs = 60_001;
      await expect(authenticateDeviceCredentials("device_1", secret, 61_002)).resolves.toBeNull();
    } finally {
      clock.mockRestore();
      setInvalidationListenerConnected(true);
    }
  });
  it("coalesces and expires negative fills without extending their TTL on access", async () => {
    const secret = await configure();
    const device = harness.collections.get("devices")!.get("device_1")!;
    harness.collections.get("devices")!.delete("device_1");
    await expect(Promise.all(Array.from({ length: 10 }, () => authenticateDeviceCredentials("device_1", secret, 1_000)))).resolves.toEqual(Array(10).fill(null));
    expect(harness.reads).toEqual(["devices/device_1"]);
    harness.collections.get("devices")!.set("device_1", device);
    await expect(authenticateDeviceCredentials("device_1", secret, 5_999)).resolves.toBeNull();
    // The 5 s negative entry has expired, but an unknown device ID stays "not found"
    // for 60 s (issue #576 D6) unless provisioning publishes an invalidation.
    await expect(authenticateDeviceCredentials("device_1", secret, 6_000)).resolves.toBeNull();
    await expect(authenticateDeviceCredentials("device_1", secret, 61_000)).resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
  });
  it("clears authorization when the invalidation listener fails", async () => {
    const secret = await configure();
    await authenticateDeviceCredentials("device_1", secret, 1_000);
    harness.collections.get("devices")!.get("device_1")!.enabled = false;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try { harness.invalidationError!(new Error("Listener unavailable")); }
    finally { log.mockRestore(); }
    await expect(authenticateDeviceCredentials("device_1", secret, 1_001)).resolves.toBeNull();
  });
  it("does not let a wrong secret poison the legitimate device cache entry", async () => {
    const validSecret = "valid-device-secret-with-enough-entropy";
    const secretHash = await hashDeviceSecret(validSecret);
    harness.collections.set("devices", new Map([["device_1", {
      busId: "bus_1",
      routeId: "route_1",
      enabled: true,
      secretHash,
    }]]));
    harness.collections.set("buses", new Map([["bus_1", {
      assignedRoutes: ["route_1"],
    }]]));
    harness.collections.set("routes", new Map([["route_1", { id: "route_1" }]]));

    await expect(authenticateDeviceCredentials(
      "device_1",
      "wrong-device-secret-with-enough-entropy",
      1_000,
    )).resolves.toBeNull();
    await expect(authenticateDeviceCredentials(
      "device_1",
      validSecret,
      1_001,
    )).resolves.toEqual({ busId: "bus_1", routeId: "route_1" });
  });

  it("rejects reserved Firestore device IDs as invalid credentials without a registry read", async () => {
    const secret = await configure();
    for (const deviceId of ["__device__", "__proto__", "____"]) {
      await expect(checkDeviceCredentials(deviceId, secret, 1_000)).resolves.toEqual({ status: "invalid" });
    }
    expect(harness.reads).toEqual([]);
  });

  it.each([["busId", "__bus__"], ["routeId", "__route__"]])("treats a registry %s of %s as unassigned instead of failing the read", async (field, value) => {
    const secret = await configure();
    harness.collections.get("devices")!.get("device_1")![field] = value;
    await expect(checkDeviceCredentials("device_1", secret, 1_000)).resolves.toEqual({ status: "unassigned" });
  });

  it("accepts only a bounded Device authorization secret", () => {
    expect(parseDeviceAuthorization(undefined)).toBeNull();
    expect(parseDeviceAuthorization("Bearer something")).toBeNull();
    expect(parseDeviceAuthorization("Device too-short")).toBeNull();
    expect(
      parseDeviceAuthorization(`Device ${"a".repeat(20)}`),
    ).toBe("a".repeat(20));
    expect(
      parseDeviceAuthorization(`Device ${"a".repeat(513)}`),
    ).toBeNull();
  });

  it("creates a salted scrypt verifier without retaining the plain secret", async () => {
    const plainSecret = "demo-secret-with-enough-entropy";
    const first = await hashDeviceSecret(plainSecret);
    const second = await hashDeviceSecret(plainSecret);

    expect(first).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    expect(second).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain(plainSecret);
    await expect(verifyDeviceSecretHash(plainSecret, first)).resolves.toBe(true);
    await expect(
      verifyDeviceSecretHash("different-secret-with-enough-entropy", first),
    ).resolves.toBe(false);
    await expect(
      verifyDeviceSecretHash(plainSecret, "malformed"),
    ).resolves.toBe(false);
  });
});

/**
 * The credential version listener attaches on the first credential check. RTDB
 * then raises one child_added per device already listed, and the location's
 * value event after them; a fill must not overlap those initial events.
 */
describe("credential version listener on a fresh process", () => {
  type Service = typeof import("./deviceTelemetryService");
  const secret = "valid-device-secret-with-enough-entropy";
  // The bus has no route schedule (#793), so the result carries an empty one.
  const assigned = { status: "assigned", assignment: { busId: "bus_1", routeId: "route_1" }, routeSchedule: [] };
  let fresh: Service;

  /** The listener's initial server snapshot, listing `keys`, delivered when the test says. */
  function versionSnapshot(keys: string[]) {
    let loaded!: (snapshot: unknown) => void;
    const value = new Promise<unknown>(resolve => { loaded = resolve; });
    return {
      value,
      deliver() {
        for (const key of keys) harness.versionListeners.get("child_added")?.({ key });
        loaded({ val: () => Object.fromEntries(keys.map(key => [key, { nonce: "n" }])) });
      },
    };
  }

  beforeEach(async () => {
    vi.resetModules();
    harness.versionListeners.clear();
    harness.versionsOnce = undefined;
    harness.versionOnceCalls = 0;
    fresh = await import("./deviceTelemetryService");
    harness.collections.set("devices", new Map([["device_1", {
      busId: "bus_1", routeId: "route_1", enabled: true, secretHash: await hashDeviceSecret(secret),
    }]]));
    harness.collections.set("buses", new Map([["bus_1", { assignedRoutes: ["route_1"] }]]));
    harness.collections.set("routes", new Map([["route_1", {}]]));
  });
  afterEach(() => {
    harness.versionsOnce = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("answers the first credential check on a fresh process without a retryable invalidation when the versions snapshot lists the device", async () => {
    const snapshot = versionSnapshot(["device_1"]);
    harness.versionsOnce = () => snapshot.value;
    // The registry read is slower than the RTDB snapshot, as on a cold start.
    harness.beforeReturn = async collection => {
      if (collection === "devices") await new Promise(done => setTimeout(done, 20));
    };
    const pending = fresh.checkDeviceCredentials("device_1", secret, 1_000);
    setTimeout(() => snapshot.deliver(), 0);
    await expect(pending).resolves.toEqual(assigned);
  });

  it("still fails a fill with a retryable invalidation when a version changes after the initial snapshot", async () => {
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    let entered!: () => void;
    const reading = new Promise<void>(done => { entered = done; });
    harness.beforeReturn = async collection => { if (collection === "devices") { entered(); await gate; } };
    const pending = fresh.checkDeviceCredentials("device_1", secret, 1_000);
    await reading;
    harness.versionListeners.get("child_changed")?.({ key: "device_1" });
    release();
    await expect(pending).rejects.toBeInstanceOf(fresh.DeviceCredentialVerificationInvalidatedError);
    harness.beforeReturn = undefined;
    await expect(fresh.checkDeviceCredentials("device_1", secret, 1_001)).resolves.toEqual(assigned);
  });

  it("shares one snapshot wait between concurrent first checks and never waits again", async () => {
    const snapshot = versionSnapshot(["device_1", "device_2"]);
    harness.versionsOnce = () => snapshot.value;
    let settled = 0;
    const pending = Array.from({ length: 3 }, () =>
      fresh.checkDeviceCredentials("device_1", secret, 1_000).finally(() => { settled += 1; }));
    pending.push(fresh.checkDeviceCredentials("device_2", secret, 1_000).finally(() => { settled += 1; }));
    await new Promise(done => setTimeout(done, 10));
    expect(settled).toBe(0);
    expect(harness.reads).toEqual([]);
    snapshot.deliver();
    await expect(Promise.all(pending)).resolves.toEqual([assigned, assigned, assigned, { status: "invalid" }]);
    expect(harness.versionOnceCalls).toBe(1);
    // Once loaded, a later miss reads the registry without another snapshot wait.
    harness.versionsOnce = () => new Promise(() => undefined);
    fresh.invalidateDeviceCredentialCache("device_1");
    await expect(fresh.checkDeviceCredentials("device_1", secret, 1_002)).resolves.toEqual(assigned);
    expect(harness.versionOnceCalls).toBe(1);
  });

  it("verifies without the snapshot once 2 s have passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    harness.versionsOnce = () => new Promise(() => undefined);
    let settled = false;
    const pending = fresh.checkDeviceCredentials("device_1", secret, 1_000).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    expect(harness.reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await expect(pending).resolves.toEqual(assigned);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("2000 ms"));
  });

  it("verifies at once when the snapshot read fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    harness.versionsOnce = () => Promise.reject(new Error("permission_denied"));
    await expect(fresh.checkDeviceCredentials("device_1", secret, 1_000)).resolves.toEqual(assigned);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Credential version snapshot"), expect.any(Error));
  });

  it("releases waiting checks when the listener fails before its snapshot loads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    harness.versionsOnce = () => new Promise(() => undefined);
    const pending = fresh.checkDeviceCredentials("device_1", secret, 1_000);
    await vi.advanceTimersByTimeAsync(10);
    harness.invalidationError!(new Error("Listener unavailable"));
    // No timer is advanced past the cap: the failure itself lets the check go on.
    vi.useRealTimers();
    await expect(pending).resolves.toEqual(assigned);
  });

  it("waits for the new initial snapshot after the listener fails and attaches again", async () => {
    await expect(fresh.checkDeviceCredentials("device_1", secret, 1_000)).resolves.toEqual(assigned);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    harness.invalidationError!(new Error("Listener unavailable"));
    const snapshot = versionSnapshot(["device_1"]);
    harness.versionsOnce = () => snapshot.value;
    harness.beforeReturn = async collection => {
      if (collection === "devices") await new Promise(done => setTimeout(done, 20));
    };
    const pending = fresh.checkDeviceCredentials("device_1", secret, 1_001);
    setTimeout(() => snapshot.deliver(), 0);
    await expect(pending).resolves.toEqual(assigned);
    expect(harness.versionOnceCalls).toBe(2);
  });
});

describe("telemetry latency summaries", () => {
  it("reports empty windows without invented zero-latency measurements", () => {
    expect(summarizeLatencySamples([])).toEqual({
      samples: 0, average: null, p50: null, p95: null, p99: null,
    });
  });

  it("calculates bounded-window averages and nearest-rank percentiles", () => {
    expect(summarizeLatencySamples([100, 10, 30, 20, 40])).toEqual({
      samples: 5, average: 40, p50: 30, p95: 100, p99: 100,
    });
  });

  it("measures update gaps only on one monotonic server clock", () => {
    expect(telemetryUpdateGapMs(1_000, 2_250)).toBe(1_250);
    expect(telemetryUpdateGapMs(undefined, 2_250)).toBeNull();
    expect(telemetryUpdateGapMs(3_000, 2_250)).toBeNull();
  });
});

describe("freshestDelayMinutes", () => {
  it("prefers the live value when the durable copy is stale", () => {
    const result = freshestDelayMinutes(
      { delayMinutes: 15, delayUpdatedAt: 2000 },
      { delayMinutes: 10, delayUpdatedAt: 1000 },
    );
    expect(result.delayMinutes).toBe(15);
    expect(result.delayUpdatedAt).toBe(2000);
  });

  it("prefers the durable value when it is newer (reverse partial failure)", () => {
    const result = freshestDelayMinutes(
      { delayMinutes: 10, delayUpdatedAt: 1000 },
      { delayMinutes: 15, delayUpdatedAt: 2000 },
    );
    expect(result.delayMinutes).toBe(15);
    expect(result.delayUpdatedAt).toBe(2000);
  });

  it("keeps the live value on a timestamp tie", () => {
    const result = freshestDelayMinutes(
      { delayMinutes: 12, delayUpdatedAt: 1500 },
      { delayMinutes: 9, delayUpdatedAt: 1500 },
    );
    expect(result.delayMinutes).toBe(12);
  });

  it("fills a missing live value from the durable copy", () => {
    const result = freshestDelayMinutes(
      { delayMinutes: undefined as unknown as number },
      { delayMinutes: 20, delayUpdatedAt: 3000 },
    );
    expect(result.delayMinutes).toBe(20);
  });

  it("keeps the live value when the durable copy is absent", () => {
    const result = freshestDelayMinutes(
      { delayMinutes: 7, delayUpdatedAt: 900 },
      null,
    );
    expect(result.delayMinutes).toBe(7);
  });

  it("falls back to zero when neither store has a delay", () => {
    expect(freshestDelayMinutes(null, null).delayMinutes).toBe(0);
    expect(freshestDelayMinutes({}, {}).delayMinutes).toBe(0);
  });

  it("never lets a legacy untimestamped durable value override a live one", () => {
    // Legacy durable rows have delayUpdatedAt 0; the live value wins.
    const result = freshestDelayMinutes(
      { delayMinutes: 11, delayUpdatedAt: 0 },
      { delayMinutes: 13, delayUpdatedAt: 0 },
    );
    expect(result.delayMinutes).toBe(11);
  });

  it("rejects malformed or out-of-range delay data from either store", () => {
    expect(freshestDelayMinutes(
      { delayMinutes: Number.NaN, delayUpdatedAt: -1 },
      { delayMinutes: 1441, delayUpdatedAt: Number.POSITIVE_INFINITY },
    )).toEqual({ delayMinutes: 0, delayUpdatedAt: 0 });
    expect(freshestDelayMinutes(
      { delayMinutes: 1.5, delayUpdatedAt: 20 },
      { delayMinutes: 12, delayUpdatedAt: 10 },
    )).toEqual({ delayMinutes: 12, delayUpdatedAt: 10 });
  });
});

describe("durable ride telemetry restore ordering", () => {
  it("does not overwrite a filtered RTDB sample on an equal timestamp", () => {
    expect(shouldApplyRestoreTelemetry(4_000, 4_000)).toBe(false);
  });

  it("only fills missing or genuinely older live telemetry", () => {
    expect(shouldApplyRestoreTelemetry(undefined, 4_000)).toBe(true);
    expect(shouldApplyRestoreTelemetry(3_999, 4_000)).toBe(true);
    expect(shouldApplyRestoreTelemetry(4_001, 4_000)).toBe(false);
  });

  it("allows exactly 90 one-second updates and rejects the 91st", () => {
    const startedAt = 1_000_000;
    const ninetieth = evaluateDeviceRateLimit(
      { startedAt, count: 89 },
      startedAt + 59_000,
      90,
    );
    expect(ninetieth.allowed).toBe(true);
    expect(ninetieth.next.count).toBe(90);

    const ninetyFirst = evaluateDeviceRateLimit(
      ninetieth.next,
      startedAt + 59_001,
      90,
    );
    expect(ninetyFirst.allowed).toBe(false);
    expect(ninetyFirst.retryAfterMs).toBe(999);
  });
});

describe("live telemetry ordering", () => {
  it("uses capture time first and sequence only for equal timestamps", () => {
    expect(telemetrySampleIsNewer(undefined, undefined, { timestamp: 4_000, seq: 1 })).toBe(true);
    expect(telemetrySampleIsNewer(4_000, 8, { timestamp: 4_001, seq: 1 })).toBe(true);
    expect(telemetrySampleIsNewer(4_000, 8, { timestamp: 3_999, seq: 99 })).toBe(false);
    expect(telemetrySampleIsNewer(4_000, 8, { timestamp: 4_000, seq: 9 })).toBe(true);
    expect(telemetrySampleIsNewer(4_000, 8, { timestamp: 4_000, seq: 8 })).toBe(false);
  });

  it("does not let an equal-time candidate overwrite a legacy sample without a sequence", () => {
    expect(telemetrySampleIsNewer(4_000, undefined, { timestamp: 4_000, seq: 1 })).toBe(false);
  });

  describe("with a device clock ahead of the server", () => {
    const assignment = { busId: "bus_1", routeId: "route_1", deviceId: "device_1" };
    const serverNow = 1_800_000_000_000;
    const fix = (capturedAt: number, seq: number, lat: number, receivedAt: number) => {
      const parsed = parseTelemetryValue({ deviceSentAt: capturedAt, gpsHdop: 1, heading: 0, lat, lng: 72,
        motionState: "moving", seq, speed: 5, timestamp: capturedAt }, receivedAt);
      if (!parsed.ok) throw new Error(parsed.reason);
      return parsed.value;
    };
    const store = (sample: TelemetryPayload, receivedAt: number, current: Record<string, unknown> | null = null) =>
      JSON.parse(JSON.stringify(nextTelemetryValue(current, assignment, sample, receivedAt))) as Record<string, unknown>;

    it("rejects a late-delivered older sample whose clamped time looks newer", () => {
      const newer = store(fix(serverNow + 9_000, 2, 23.00002, serverNow + 1_500), serverNow + 1_500);
      expect(newer).toMatchObject({ seq: 2, timestamp: serverNow + 1_500, deviceTimestamp: serverNow + 9_000 });
      const older = fix(serverNow + 8_000, 1, 23, serverNow + 3_000);
      expect(older.timestamp).toBe(serverNow + 3_000);
      expect(nextTelemetryValue(newer, assignment, older, serverNow + 3_000)).toBeUndefined();
    });

    it("accepts a rebooted device whose sequence restarts while capture time advances", () => {
      const beforeReboot = store(fix(serverNow + 9_000, 500, 23, serverNow + 1_500), serverNow + 1_500);
      const afterReboot = nextTelemetryValue(beforeReboot, assignment, fix(serverNow + 9_500, 1, 23.00001, serverNow + 3_000), serverNow + 3_000);
      expect(afterReboot).toMatchObject({ seq: 1, timestamp: serverNow + 3_000, deviceTimestamp: serverNow + 9_500 });
    });

    it("accepts a corrected clock whose capture time goes back while the sequence still rises", () => {
      const fast = store(fix(serverNow + 9_000, 2, 23, serverNow + 1_500), serverNow + 1_500);
      const corrected = nextTelemetryValue(fast, assignment, fix(serverNow + 3_000, 3, 23.00001, serverNow + 3_000), serverNow + 3_000);
      expect(corrected).toMatchObject({ seq: 3, timestamp: serverNow + 3_000 });
      // An unclamped sample retires the previous raw capture time.
      expect(corrected).not.toHaveProperty("deviceTimestamp");
    });
  });

  it("preserves lifecycle and matched state while atomically advancing raw telemetry", () => {
    const live = {
      busId: "bus_1",
      routeId: "route_1",
      sessionId: "session_1",
      driverId: "driver_1",
      status: "active",
      tripState: "in_service",
      currentStopIndex: 2,
      lat: 23,
      lng: 72,
      speed: 10,
      heading: 90,
      timestamp: 4_000,
      seq: 4,
      rtdbCommittedAt: 4_100,
      activeRoutePolyline: "retired-geometry".repeat(10_000),
      routeVersion: 7,
      mapMatchSeq: 4,
      mapMatchSampledAt: 4_000,
      extensionFromNewerReplica: { preserve: true },
      matchedLocation: { seq: 4, sampledAt: 4_000, lat: 23, lng: 72 },
    };
    const next = nextTelemetryValue(live, {
      busId: "bus_1",
      routeId: "route_1",
    }, {
      lat: 23,
      lng: 72,
      speed: 11,
      heading: 91,
      gpsHdop: 1.2,
      motionState: "moving",
      seq: 5,
      deviceSentAt: 5_100,
      timestamp: 5_000,
    }, 5_200);

    expect(next).toMatchObject({
      sessionId: "session_1",
      driverId: "driver_1",
      status: "active",
      tripState: "in_service",
      currentStopIndex: 2,
      timestamp: 5_000,
      seq: 5,
      matchedLocation: live.matchedLocation,
      rawLocation: { seq: 5, sampledAt: 5_000 },
      backendReceivedAt: 5_200,
      receivedAt: { ".sv": "timestamp" },
      routeVersion: 7,
      mapMatchSeq: 4,
      mapMatchSampledAt: 4_000,
      extensionFromNewerReplica: { preserve: true },
    });
    expect(next).not.toHaveProperty("rtdbCommittedAt");
    expect(next).not.toHaveProperty("activeRoutePolyline");
    expect(live.rtdbCommittedAt).toBe(4_100);
    expect(live.activeRoutePolyline).toHaveLength(160_000);
    expect(JSON.stringify(next).length).toBeLessThan(JSON.stringify(live).length - 150_000);
  });

  it("aborts a stale raw write before it can overwrite lifecycle state", () => {
    expect(nextTelemetryValue({
      sessionId: "session_new",
      status: "active",
      timestamp: 5_000,
      seq: 5,
    }, {
      busId: "bus_1",
      routeId: "route_1",
    }, {
      lat: 23,
      lng: 72,
      speed: 10,
      heading: 90,
      gpsHdop: 1,
      motionState: "moving",
      seq: 99,
      deviceSentAt: 4_100,
      timestamp: 4_000,
    }, 4_200)).toBeUndefined();
  });
});

describe("previous telemetry HDOP", () => {
  it("preserves unknown HDOP when no valid fallback exists", () => {
    expect(previousTelemetryGpsHdop({ gpsHdop: null }, { gpsHdop: null })).toBeNull();
    expect(previousTelemetryGpsHdop({ gpsHdop: undefined }, {})).toBeNull();
  });

  it("uses a valid live fallback for null, missing, or invalid anchor HDOP", () => {
    expect(previousTelemetryGpsHdop({ gpsHdop: null }, { gpsHdop: 2.5 })).toBe(2.5);
    expect(previousTelemetryGpsHdop({}, { gpsHdop: 3 })).toBe(3);
    expect(previousTelemetryGpsHdop({ gpsHdop: Number.NaN }, { gpsHdop: 4 })).toBe(4);
    expect(previousTelemetryGpsHdop({ gpsHdop: Number.POSITIVE_INFINITY }, { gpsHdop: 4 })).toBe(4);
  });

  it("prefers finite anchor HDOP, including a legitimate zero", () => {
    expect(previousTelemetryGpsHdop({ gpsHdop: 1.2 }, { gpsHdop: 4 })).toBe(1.2);
    expect(previousTelemetryGpsHdop({ gpsHdop: 0 }, { gpsHdop: 4 })).toBe(0);
  });
});

describe("telemetry after End ride early", () => {
  const now = 1_800_000_000_000;
  const pausedNode = (extra: Record<string, unknown> = {}) => ({
    busId: "bus_1", routeId: "route_1", status: "offline", automaticServicePaused: true,
    automaticServiceState: "paused", automaticPauseReason: "manual_end_early",
    automaticPauseDeparted: true, automaticPausedAt: now - 60_000, timestamp: now - 30_000, seq: 1, ...extra,
  });
  async function ingest(seq = 2) {
    const secret = "valid-device-secret-with-enough-entropy";
    harness.collections.set("devices", new Map([["device_1", {
      busId: "bus_1", routeId: "route_1", enabled: true, secretHash: await hashDeviceSecret(secret),
    }]]));
    harness.collections.set("buses", new Map([["bus_1", { assignedRoutes: ["route_1"] }]]));
    harness.collections.set("routes", new Map([["route_1", {}]]));
    const parsed = parseTelemetryValue({ deviceSentAt: now - 100, gpsHdop: 1, heading: 0, lat: 23, lng: 72,
      motionState: "stopped", seq, speed: 0, timestamp: now - 200 }, now);
    if (!parsed.ok) throw new Error(parsed.reason);
    return ingestDeviceTelemetry("device_1", secret, parsed.value, now);
  }
  beforeEach(() => { harness.liveNode = null; harness.releaseChecks = []; invalidateDeviceCredentialCache("device_1"); });

  it("hands the committed manual pause state and fix to the release check", async () => {
    harness.liveNode = pausedNode();
    await expect(ingest()).resolves.toEqual({ ok: true, duplicate: false });
    expect(harness.releaseChecks).toHaveLength(1);
    const [assignment, sample, state] = harness.releaseChecks[0] as [Record<string, unknown>, Record<string, unknown>, unknown];
    expect(assignment).toMatchObject({ busId: "bus_1", routeId: "route_1", deviceId: "device_1" });
    expect(sample).toMatchObject({ lat: 23, lng: 72, seq: 2 });
    expect(state).toEqual({ departed: true, pausedAt: now - 60_000 });
    // The pause itself is left in place for the release check to decide.
    expect(harness.liveNode).toMatchObject({ automaticServicePaused: true, automaticPauseReason: "manual_end_early" });
  });

  it("does not check for release when the pause is not from End ride early, a ride is live, or the fix is a duplicate", async () => {
    harness.liveNode = pausedNode({ automaticPauseReason: undefined });
    await ingest();
    harness.liveNode = pausedNode({ sessionId: "session_1", status: "active", tripState: "in_service" });
    await ingest(3);
    harness.liveNode = pausedNode({ timestamp: now, seq: 50 });
    await expect(ingest(4)).resolves.toEqual({ ok: true, duplicate: true });
    expect(harness.releaseChecks).toEqual([]);
  });
});
