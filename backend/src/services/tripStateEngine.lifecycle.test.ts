import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const rtdbHandlers = new Map<string, (snapshot: any) => void>();
  const routeListeners: Array<{
    next: (snapshot: any) => void;
    error: (error: unknown) => void;
    unsubscribe: ReturnType<typeof vi.fn>;
  }> = [];
  const documentSet = vi.fn(async () => undefined);
  const routeDocumentGet = vi.fn(async () => ({ exists: false, data: () => undefined }));
  const batchSet = vi.fn();
  const batchDelete = vi.fn();
  const batchCommit = vi.fn(async () => undefined);
  const transactionDelete = vi.fn();
  const transactionSet = vi.fn();
  const transactionCreate = vi.fn();
  const transactionGet = vi.fn(async () => ({ exists: false, data: () => undefined }));
  const reduceTripState = vi.fn();
  const replayNodes = new Map<string, any>();
  const replayRead = vi.fn(async () => ({ forEach: vi.fn() }));
  const replayQuery: any = { once: replayRead };
  replayQuery.startAfter = vi.fn(() => replayQuery);
  replayQuery.limitToFirst = vi.fn(() => replayQuery);
  const fleetRead = vi.fn(async () => ({ docs: [], size: 0 }));
  const fleetQuery: any = { get: fleetRead };
  fleetQuery.startAfter = vi.fn(() => fleetQuery);
  fleetQuery.limit = vi.fn(() => fleetQuery);

  const sweepRead = vi.fn(async () => ({ forEach: vi.fn() }));
  const sweepQuery: any = { once: sweepRead };
  for (const method of ["startAt", "startAfter", "endAt", "limitToFirst"]) sweepQuery[method] = vi.fn(() => sweepQuery);
  const busesRef = {
    orderByChild: vi.fn(() => sweepQuery),
    orderByKey: vi.fn(() => replayQuery),
    on: vi.fn((event: string, handler: (snapshot: any) => void) => {
      rtdbHandlers.set(event, handler);
    }),
    off: vi.fn((event: string) => {
      rtdbHandlers.delete(event);
    }),
    once: vi.fn(async () => ({ forEach: vi.fn() })),
  };
  const db = {
    collection: vi.fn((name: string) => ({
      orderBy: vi.fn(() => fleetQuery),
      onSnapshot: name === "routes"
        ? vi.fn((next: (snapshot: any) => void, error: (error: unknown) => void) => {
            const unsubscribe = vi.fn();
            routeListeners.push({ next, error, unsubscribe });
            return unsubscribe;
          })
        : undefined,
      doc: (id?: string) => ({
        collectionName: name,
        id: id ?? "generated-session",
        get: name === "routes" ? routeDocumentGet : undefined,
        set: (data: unknown, options: unknown) => documentSet(name, id, data, options),
      }),
    })),
    batch: vi.fn(() => ({
      set: batchSet,
      delete: batchDelete,
      commit: batchCommit,
    })),
    runTransaction: vi.fn(async (operation: (transaction: any) => unknown) =>
      operation({
        delete: transactionDelete,
        create: transactionCreate,
        get: transactionGet,
        set: transactionSet,
      }),
    ),
  };

  return {
    batchCommit,
    batchDelete,
    batchSet,
    busesRef,
    sweepRead,
    sweepQuery,
    db,
    documentSet,
    reduceTripState,
    replayNodes,
    replayRead,
    replayQuery,
    fleetRead,
    routeDocumentGet,
    routeListeners,
    rtdbHandlers,
    transactionDelete,
    transactionCreate,
    transactionGet,
    transactionSet,
  };
});

vi.mock("../lib/firebaseAdmin", () => ({
  db: mocks.db,
  rtdb: { ref: vi.fn((path: string) => {
    const key = path?.startsWith("activeBuses/") ? path.slice("activeBuses/".length) : null;
    return key && mocks.replayNodes.has(key)
      ? { once: async () => mocks.replayNodes.get(key) }
      : mocks.busesRef;
  }) },
}));

vi.mock("./tripStateReducer", () => ({
  reduceTripState: mocks.reduceTripState,
  visitedStopIndex: vi.fn(() => null),
  STOP_GEOFENCE_M: 20,
}));
vi.mock("./durableRideRecovery", () => ({ restoreDurableRide: vi.fn(async () => false) }));
vi.mock("./abandonedRideReconciler", () => ({ reconcileSilentRide: vi.fn(async () => "protected") }));

import { adminOnlyReturnTrip, getTripStateQueueStatus, lifecycleDirection, readIntervalMs, startTripStateEngine } from "./tripStateEngine";
import { restoreDurableRide } from "./durableRideRecovery";
import { subscribeRouteCatalog } from "./routeCatalogWatcher";
import { reconcileSilentRide } from "./abandonedRideReconciler";
import { WorkerFence } from "../lib/workerFence";
import { LOCK_CHECK_NEGATIVE_TTL_MS, resetLockCheckNegativeCacheForTests } from "../lib/lockCheckNegativeCache";
import { endpointSnapshotVersion } from "../lib/endpointSnapshotVersion";

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function allowCompletion(sessionId: string): void {
  mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string }) => {
    if (ref.collectionName === "_active_bus_locks") {
      return { exists: true, data: () => ({ sessionId }) };
    }
    if (ref.collectionName === "ride_sessions") {
      return { exists: true, data: () => ({ status: "active" }) };
    }
    return { exists: false, data: () => undefined };
  });
}

describe("trip-state engine lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(restoreDurableRide).mockResolvedValue(false);
    mocks.transactionSet.mockReset();
    mocks.transactionDelete.mockReset();
    mocks.routeListeners.length = 0;
    mocks.rtdbHandlers.clear();
    mocks.replayNodes.clear();
    mocks.routeDocumentGet.mockResolvedValue({ exists: false, data: () => undefined });
    mocks.transactionGet.mockResolvedValue({ exists: false, data: () => undefined });
    mocks.reduceTripState.mockReturnValue({
      tripState: "completed",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
    });
    mocks.replayRead.mockResolvedValue({ forEach: vi.fn() });
    mocks.fleetRead.mockResolvedValue({ docs: [], size: 0 });
    mocks.sweepRead.mockResolvedValue({ forEach: vi.fn() });
    mocks.busesRef.once.mockResolvedValue({ forEach: vi.fn() });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts bounded cold replay without needing a rejected event", async () => {
    const child = (i: number) => {
      const snapshot = { key: `cold_${i}`, exists: () => true, val: () => ({ busId: `cold_${i}`, routeId: "cold_route", status: "active" }) };
      mocks.replayNodes.set(snapshot.key, snapshot);
      return snapshot;
    };
    mocks.replayRead.mockResolvedValueOnce({ forEach: vi.fn(fn => { for (let i=0;i<25;i++) fn(child(i)); }) });
    mocks.replayRead.mockResolvedValueOnce({ forEach: vi.fn(fn => fn(child(25))) });
    const stop = startTripStateEngine();
    const before = getTripStateQueueStatus().recovery.scanned;
    expect(mocks.replayRead).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000); await flushMicrotasks(80);
    expect(mocks.replayRead).toHaveBeenCalledTimes(1);
    expect(getTripStateQueueStatus().recovery.scanned - before).toBe(25);
    await vi.advanceTimersByTimeAsync(1000); await flushMicrotasks(80);
    expect(mocks.replayQuery.startAfter).toHaveBeenCalledWith("cold_24");
    expect(getTripStateQueueStatus().recovery.scanned - before).toBe(26);
    expect(mocks.replayQuery.limitToFirst).toHaveBeenCalledWith(25);
    await stop();
  });

  it.each(["new-session", "new-lifecycle", "deleted"])("re-reads queued cold replay authority: %s", async mode => {
    const old = { busId: "replay_bus", routeId: "replay_route", sessionId: "old", driverId: "driver",
      lat: 23, lng: 72, direction: null, status: "active", tripState: "in_service", motionState: "moving" };
    const current = { ...old, sessionId: mode === "new-session" ? "new" : "old", motionState: "stationary" };
    const key = "replay_bus_replay_route";
    mocks.replayRead.mockResolvedValueOnce({ forEach: vi.fn(fn => fn({ key, val: () => old })) });
    mocks.replayNodes.set(key, { key, exists: () => mode !== "deleted", val: () => current });
    mocks.transactionGet.mockResolvedValue({ exists: true, data: () => ({ sessionId: current.sessionId }) });
    const stop = startTripStateEngine();
    await vi.advanceTimersByTimeAsync(1000); await flushMicrotasks(80);
    const writes = mocks.transactionSet.mock.calls.filter(([ref]) => ref.collectionName === "bus_locations");
    if (mode === "deleted") expect(writes).toHaveLength(0);
    else { expect(writes).toHaveLength(1); expect(writes[0][1]).toMatchObject({ sessionId: current.sessionId, motionState: "stationary" }); }
    await stop();
    });

  it("filters matcher-only changes before they occupy lifecycle queue capacity", async () => {
    let release!: (value: any) => void;
    mocks.routeDocumentGet.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const stop = startTripStateEngine();
    const before = getTripStateQueueStatus().filteredLifecycleEvents;
    const input = { busId: "r14_bus", routeId: "r14_route", status: "active", sessionId: "s1", timestamp: 1 };
    const emit = (value: unknown) => mocks.rtdbHandlers.get("child_changed")!({ key: "r14_bus_r14_route", val: () => value });
    emit(input); await flushMicrotasks();
    for (let i = 0; i < 10; i++) emit({ ...input, mapMatchSeq: i, routeMatchHistory: [i], _workerGeneration: i });
    expect(getTripStateQueueStatus().intake).toMatchObject({ active: 1, pending: 0 });
    expect(getTripStateQueueStatus().filteredLifecycleEvents - before).toBe(10);
    release({ exists: false, data: () => undefined }); await flushMicrotasks(); await stop();
  });

  it("bounds live intake during a route-read stall and recovers rejected current state from RTDB", async () => {
    let release!: (value: any) => void;
    mocks.routeDocumentGet.mockReturnValue(new Promise(done => { release = done; }));
    const sample = (i: number) => { const snapshot = { key: `bounded_${i}_route`, exists: () => true, val: () => ({
      busId: `bounded_${i}`, routeId: `route_bound_${i}`, sessionId: `session_bound_${i}`,
      driverId: "driver", direction: null, lat: 23, lng: 72, status: "active", tripState: "pre_departure",
    }) }; mocks.replayNodes.set(snapshot.key, snapshot); return snapshot; };
    mocks.transactionGet.mockImplementation(async (ref: any) => ({ exists: true, data: () => ({
      sessionId: `session_bound_${String(ref.id).replace("bounded_", "")}`,
    }) }));
    const stop = startTripStateEngine();
    const handler = mocks.rtdbHandlers.get("child_changed")!;
    for (let i = 0; i < 300; i++) handler(sample(i));
    await flushMicrotasks();
    expect(getTripStateQueueStatus().intake).toMatchObject({ active: 8, pending: 256, keys: 264 });
    expect(mocks.routeDocumentGet).toHaveBeenCalledTimes(8);
    expect(getTripStateQueueStatus().recovery.requested).toBe(true);
    release({ exists: false, data: () => undefined });
    await flushMicrotasks(600);
    expect(getTripStateQueueStatus().intake).toMatchObject({ active: 0, pending: 0 });
    mocks.replayRead.mockResolvedValue({ forEach: vi.fn(callback => callback(sample(299))) });
    await vi.advanceTimersByTimeAsync(1_000); await flushMicrotasks(60);
    expect(mocks.replayQuery.limitToFirst).toHaveBeenCalledWith(25);
    expect(mocks.transactionSet.mock.calls.some(([ref]) => ref.collectionName === "bus_locations" && ref.id === "bounded_299")).toBe(true);
    await stop();
  });

  it.each(["missing", "new-owner", "returned"])("recovers removed presence safely: %s", async mode => {
    const stop = startTripStateEngine();
    mocks.transactionGet.mockRejectedValueOnce(Error("trigger recovery"));
    mocks.rtdbHandlers.get("child_removed")!({ key: "replay_trigger_route", val: () => ({
      busId: "replay_trigger", routeId: "route", sessionId: "trigger", status: "active",
    }) });
    await flushMicrotasks();
    const data = { sessionId: "old-session", routeId: "replay_route", driverId: "old-driver", status: "active" };
    mocks.fleetRead.mockResolvedValue({ docs: [{ id: `replay_${mode}`, data: () => data }] as any, size: 1 });
    mocks.busesRef.once.mockResolvedValue({ exists: () => mode === "returned", forEach: vi.fn() } as any);
    mocks.transactionGet.mockImplementation(async (ref: any) => ({ exists: true, data: () =>
      ref.collectionName === "_active_bus_locks"
        ? { sessionId: "old-session", routeId: mode === "new-owner" ? "new-route" : "replay_route", driverId: "old-driver" }
        : data }));
    mocks.transactionSet.mockClear();
    await vi.advanceTimersByTimeAsync(2_000); await flushMicrotasks(60);
    const writes = mocks.transactionSet.mock.calls.filter(([ref]) => ref.id === `replay_${mode}`);
    if (mode === "missing") expect(writes).toHaveLength(1);
    else expect(writes).toHaveLength(0);
    if (mode === "missing") expect(writes[0][1]).toMatchObject({ status: "offline", sessionId: "old-session" });
    await stop();
  });

  it("does not admit a removed-node event through a revoked leader listener", async () => {
    const leader = new WorkerFence("leader", 1, performance.now() + 40_000);
    const stop = leader.run(() => startTripStateEngine());
    leader.revoke();
    // Deliberately emit outside the AsyncLocalStorage registration context.
    mocks.rtdbHandlers.get("child_removed")!({ key: "bus_1_route_2", val: () => ({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1",
      direction: "forward", status: "active", tripState: "in_service",
    }) });
    await flushMicrotasks();
    expect(mocks.db.runTransaction).not.toHaveBeenCalled();
    await stop();
  });

  it("rejects queued fleet persistence after the Firestore lease generation changes", async () => {
    mocks.transactionGet.mockResolvedValue({ exists: true, data: () => ({
      ownerId: "replacement", generation: 2, expiresAt: { toMillis: () => Date.now() + 45_000 },
    }) });
    const leader = new WorkerFence("leader", 1, performance.now() + 40_000);
    const stop = leader.run(() => startTripStateEngine());
    mocks.rtdbHandlers.get("child_removed")!({ key: "bus_1_route_2", val: () => ({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1",
      direction: "forward", status: "active", tripState: "in_service",
    }) });
    await flushMicrotasks();
    expect(mocks.db.runTransaction).toHaveBeenCalledOnce();
    expect(mocks.transactionSet).not.toHaveBeenCalled();
    await stop();
  });

  it("reattaches a terminal route listener error and cancels retries on stop", async () => {
    const stop = startTripStateEngine();
    expect(mocks.routeListeners).toHaveLength(1);

    mocks.routeListeners[0].error(new Error("terminal watch failure"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.routeListeners).toHaveLength(2);

    await stop();
    expect(mocks.routeListeners[1].unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("joins the process's routes listener instead of opening a second one", async () => {
    const telemetrySeen: string[] = [];
    const stopTelemetry = subscribeRouteCatalog({
      snapshot: snapshot => { for (const change of snapshot.docChanges()) telemetrySeen.push(change.doc.id); },
      error: () => undefined,
    });
    mocks.routeListeners[0].next({ docs: [], docChanges: () => [] });
    const stop = startTripStateEngine();
    expect(mocks.routeListeners).toHaveLength(1);

    mocks.routeListeners[0].next({ docs: [], docChanges: () => [{ type: "added", doc: { id: "route_2", data: () => ({ stops: [] }) } }] });
    expect(telemetrySeen).toEqual(["route_2"]);

    await stop();
    expect(mocks.routeListeners[0].unsubscribe).not.toHaveBeenCalled();
    stopTelemetry();
    expect(mocks.routeListeners[0].unsubscribe).toHaveBeenCalledOnce();
  });

  it("runs pending completion retirement immediately during shutdown", async () => {
    allowCompletion("session-1");
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({
      docChanges: () => [{
        type: "added",
        doc: {
          id: "route_2",
          data: () => ({
            stops: [
              { id: "origin", name: "Origin", lat: 23, lng: 72 },
              { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 },
            ],
          }),
        },
      }],
    });

    const transaction = vi.fn(async (update: (value: unknown) => unknown) => {
      const value = { tripState: "completed", sessionId: "session-1" };
      const result = update(value);
      return {
        committed: result !== undefined,
        snapshot: { val: () => result ?? value },
      };
    });
    const snapshot = {
      key: "bus_1_route_2",
      val: () => ({
        busId: " bus_1 ",
        routeId: " route_2 ",
        driverId: "driver-1",
        sessionId: "session-1",
        direction: "forward",
        status: "active",
        deviceState: "online",
        tripState: "in_service",
        currentStopIndex: 0,
        lat: 23.1,
        lng: 72.1,
        timestamp: 1,
      }),
      ref: {
        update: vi.fn(async () => undefined),
        transaction,
      },
    };

    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks();
    expect(mocks.db.runTransaction).toHaveBeenCalledTimes(2);
    expect(transaction).toHaveBeenCalledOnce();

    await stop();

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(mocks.transactionSet).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "bus_locations", id: "bus_1" }),
      expect.objectContaining({
        routeId: "route_2",
        status: "offline",
        tripState: "completed",
        // The tracker still reports; presence is the node's (ST-05).
        deviceState: "online",
      }),
      { merge: true },
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not overwrite a concurrent manual interruption with stale completion", async () => {
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string }) => {
      if (ref.collectionName === "_active_bus_locks") {
        return { exists: true, data: () => ({ sessionId: "session-1" }) };
      }
      if (ref.collectionName === "ride_sessions") {
        return { exists: true, data: () => ({ status: "interrupted" }) };
      }
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({
      docChanges: () => [{
        type: "added",
        doc: {
          id: "route_2",
          data: () => ({
            stops: [
              { id: "origin", name: "Origin", lat: 23, lng: 72 },
              { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 },
            ],
          }),
        },
      }],
    });
    const liveTransaction = vi.fn();

    mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_1_route_2",
      val: () => ({
        busId: "bus_1",
        routeId: "route_2",
        driverId: "driver-1",
        sessionId: "session-1",
        direction: "forward",
        status: "active",
        tripState: "in_service",
        currentStopIndex: 0,
        lat: 23.1,
        lng: 72.1,
        timestamp: 1,
      }),
      ref: { update: vi.fn(), transaction: liveTransaction },
    });
    await flushMicrotasks();

    expect(liveTransaction).not.toHaveBeenCalled();
    expect(mocks.transactionSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "completed_trips" }),
      expect.anything(),
      expect.anything(),
    );
    await stop();
  });

  it.each([undefined, null, "", "bad/id"])("completes without writing an invalid terminal driver checkpoint: %s", async driverId => {
    allowCompletion("session-1");
    const stop = startTripStateEngine(); armRoute();
    const store = makeNodeRef({ tripState: "in_service", sessionId: "session-1" });
    const snapshot = queuedSnapshot(store, "bus_1_route_2");
    mocks.rtdbHandlers.get("child_changed")!({ ...snapshot, val: () => ({ ...snapshot.val(), driverId }) });
    await flushMicrotasks(100);
    expect(mocks.transactionSet).toHaveBeenCalledWith(expect.objectContaining({ collectionName: "ride_sessions" }),
      expect.objectContaining({ status: "completed" }), { merge: true });
    expect(mocks.transactionSet.mock.calls.some(([ref, data]) => ref.collectionName === "bus_locations" && data.terminalJourney)).toBe(false);
    await stop();
  });
  it("completes a legacy node without a session ID without writing a recovery checkpoint", async () => {
    const stop = startTripStateEngine(); armRoute();
    const store = makeNodeRef({ tripState: "in_service" });
    const snapshot = queuedSnapshot(store, "bus_1_route_2");
    mocks.rtdbHandlers.get("child_changed")!({ ...snapshot, val: () => ({ ...snapshot.val(), sessionId: undefined }) });
    await flushMicrotasks(100);
    expect(mocks.transactionSet).toHaveBeenCalledWith(expect.objectContaining({ collectionName: "completed_trips" }),
      expect.objectContaining({ sessionId: null }), { merge: true });
    expect(mocks.transactionSet.mock.calls.some(([ref, data]) => ref.collectionName === "bus_locations" && data.terminalJourney)).toBe(false);
    await stop();
  });
  it("completion cleanup leaves device presence to telemetry", async () => {
    // Field test, 14 Dec 2026 (NEW-8): the cleanup marked a reporting tracker
    // offline, and the next fix marked it online 81 ms later with an older
    // lifecycleUpdatedAt copied back from the SDK's estimate of server time.
    allowCompletion("session-1");
    vi.setSystemTime(5_000_000);
    const stop = startTripStateEngine(); armRoute();
    const store = makeNodeRef({ tripState: "in_service", sessionId: "session-1", deviceState: "online" });
    mocks.rtdbHandlers.get("child_changed")!(queuedSnapshot(store, "bus_1_route_2"));
    await flushMicrotasks(100);
    expect(store.nodeValue()).toMatchObject({ tripState: "completed", deviceState: "online" });
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks(100);
    const node = store.nodeValue() as Record<string, unknown>;
    expect(node).toMatchObject({ status: "offline", tripState: "completed", sessionId: "session-1", deviceState: "online" });
    expect(node.lifecycleUpdatedAt).toBe(5_030_000);
    await stop();
  });
  it("negative-caches a missing route across telemetry updates", async () => {
    mocks.reduceTripState.mockReturnValue({
      tripState: "in_service",
      currentStopIndex: 0,
      hasDepartedOrigin: true,
    });
    const stop = startTripStateEngine();
    const snapshot = {
      key: "bus_1_missing_route",
      val: () => ({
        busId: "bus_1",
        routeId: "missing_route",
        status: "active",
        tripState: "in_service",
        currentStopIndex: 0,
        hasDepartedOrigin: true,
        lat: 23,
        lng: 72,
        timestamp: 1,
      }),
      ref: {
        update: vi.fn(async () => undefined),
        transaction: vi.fn(async () => undefined),
      },
    };

    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks();
    mocks.rtdbHandlers.get("child_changed")!({
      ...snapshot,
      val: () => ({ ...snapshot.val(), timestamp: 2 }),
    });
    await flushMicrotasks();

    expect(mocks.routeDocumentGet).toHaveBeenCalledOnce();
    await stop();
  });

  it("preserves a newer durable delay when an older live projection arrives late", async () => {
    mocks.reduceTripState.mockReturnValue({
      tripState: "in_service",
      currentStopIndex: 0,
      hasDepartedOrigin: true,
    });
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string }) => {
      if (ref.collectionName === "_active_bus_locks") {
        return { exists: true, data: () => ({ sessionId: "session-1" }) };
      }
      if (ref.collectionName === "active_rides") {
        return {
          exists: true,
          data: () => ({
            sessionId: "session-1",
            delayMinutes: 15,
            delayUpdatedAt: 200,
          }),
        };
      }
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({
      docChanges: () => [{
        type: "added",
        doc: {
          id: "route_2",
          data: () => ({
            stops: [
              { id: "origin", name: "Origin", lat: 23, lng: 72 },
              { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 },
            ],
          }),
        },
      }],
    });
    mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_1_route_2",
      val: () => ({
        busId: "bus_1",
        routeId: "route_2",
        driverId: "driver-1",
        sessionId: "session-1",
        direction: "forward",
        status: "active",
        tripState: "in_service",
        currentStopIndex: 0,
        hasDepartedOrigin: true,
        delayMinutes: 5,
        delayUpdatedAt: 100,
        lat: 23.05,
        lng: 72.05,
        timestamp: 1,
      }),
      ref: {
        update: vi.fn(async () => undefined),
        transaction: vi.fn(async () => undefined),
      },
    });
    await flushMicrotasks();

    expect(mocks.transactionSet).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "active_rides", id: "bus_1_route_2" }),
      expect.objectContaining({ delayMinutes: 15, delayUpdatedAt: 200 }),
      { merge: true },
    );
    await stop();
  });

  it("does not retire a replacement session when completion cleanup already started", async () => {
    allowCompletion("session-1");
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({
      docChanges: () => [{
        type: "added",
        doc: {
          id: "route_2",
          data: () => ({
            stops: [
              { id: "origin", name: "Origin", lat: 23, lng: 72 },
              { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 },
            ],
          }),
        },
      }],
    });
    let liveValue: Record<string, unknown> = {
      tripState: "in_service",
      sessionId: "session-1",
    };
    const transaction = vi.fn(async (update: (value: unknown) => unknown) => {
      const result = update(liveValue);
      if (transaction.mock.calls.length === 1) {
        liveValue = {
          ...(result as Record<string, unknown>),
          tripState: "completed",
        };
        return { committed: true, snapshot: { val: () => liveValue } };
      }
      liveValue = {
        ...liveValue,
        tripState: "pre_departure",
        sessionId: "session-2",
      };
      const retryResult = update(liveValue);
      return {
        committed: retryResult !== undefined,
        snapshot: { val: () => liveValue },
      };
    });
    const snapshot = {
      key: "bus_1_route_2",
      val: () => ({
        busId: "bus_1",
        routeId: "route_2",
        driverId: "driver-1",
        sessionId: "session-1",
        direction: "forward",
        status: "active",
        tripState: "in_service",
        currentStopIndex: 0,
        lat: 23.1,
        lng: 72.1,
        timestamp: 1,
      }),
      ref: { update: vi.fn(async () => undefined), transaction },
    };

    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks();
    mocks.transactionSet.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(liveValue.sessionId).toBe("session-2");
    expect(liveValue.tripState).toBe("pre_departure");
    expect(mocks.transactionSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "bus_locations" }),
      expect.objectContaining({ status: "offline" }),
      expect.anything(),
    );
    await stop();
  });

  it("keeps a completed route cleanup when another route starts", async () => {
    allowCompletion("session-old");
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({
      docChanges: () => ["route_old", "route_new"].map((id) => ({
        type: "added",
        doc: {
          id,
          data: () => ({
            stops: [
              { id: "origin", name: "Origin", lat: 23, lng: 72 },
              { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 },
            ],
          }),
        },
      })),
    });
    const oldTransaction = vi.fn(async (update: (value: unknown) => unknown) => {
      const value = { tripState: "completed", sessionId: "session-old" };
      const result = update(value);
      return { committed: result !== undefined, snapshot: { val: () => result ?? value } };
    });
    const snapshot = (routeId: string, sessionId: string, transaction: unknown) => ({
      key: `bus_1_${routeId}`,
      val: () => ({
        busId: "bus_1",
        routeId,
        driverId: "driver-1",
        sessionId,
        direction: "forward",
        status: "active",
        tripState: routeId === "route_old" ? "in_service" : "pre_departure",
        currentStopIndex: 0,
        lat: 23.1,
        lng: 72.1,
        timestamp: routeId === "route_old" ? 1 : 2,
      }),
      ref: { update: vi.fn(async () => undefined), transaction },
    });

    mocks.reduceTripState.mockReturnValueOnce({
      tripState: "completed",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
    }).mockReturnValueOnce({
      tripState: "pre_departure",
      currentStopIndex: 0,
      hasDepartedOrigin: false,
    });
    mocks.rtdbHandlers.get("child_changed")!(
      snapshot("route_old", "session-old", oldTransaction),
    );
    await flushMicrotasks();
    mocks.rtdbHandlers.get("child_changed")!(
      snapshot("route_new", "session-new", vi.fn()),
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();

    expect(oldTransaction).toHaveBeenCalledTimes(2);
    await stop();
  });

  it("does not project an old removed route offline over a newer bus lock", async () => {
    const stop = startTripStateEngine();
    mocks.transactionGet.mockResolvedValueOnce({
      exists: true,
      data: () => ({ sessionId: "session-new" }),
    });
    mocks.rtdbHandlers.get("child_removed")!({
      key: "bus_1_route_old",
      val: () => ({
        busId: "bus_1",
        routeId: "route_old",
        driverId: "driver-old",
        sessionId: "session-old",
        status: "offline",
        tripState: "completed",
        currentStopIndex: 1,
        lat: 23.1,
        lng: 72.1,
        timestamp: 1,
      }),
    });
    await flushMicrotasks();

    expect(mocks.transactionSet).not.toHaveBeenCalled();
    await stop();
  });

  /** RTDB-boundary mock: update() merges, transaction() aborts on undefined. */
  const makeNodeRef = (initialValue: unknown) => {
    let nodeValue: unknown = initialValue && typeof initialValue === "object"
      ? { gpsHdop: 1, ...initialValue } : initialValue;
    const refUpdate = vi.fn(async (patch: Record<string, unknown>) => {
      nodeValue =
        nodeValue && typeof nodeValue === "object"
          ? { ...(nodeValue as Record<string, unknown>), ...patch }
          : { ...patch };
    });
    const refTransaction = vi.fn(
      async (update: (current: unknown) => unknown) => {
        const result = update(nodeValue);
        if (result !== undefined) nodeValue = result;
        return {
          committed: result !== undefined,
          snapshot: { val: () => result ?? nodeValue },
        };
      },
    );
    return {
      nodeValue: () => nodeValue,
      ref: { update: refUpdate, transaction: refTransaction },
    };
  };

  const armRoute = () => {
    mocks.routeListeners[0].next({
      docChanges: () => [{
        type: "added",
        doc: {
          id: "route_2",
          data: () => ({
            stops: [
              { id: "origin", name: "Origin", lat: 23, lng: 72 },
              { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 },
            ],
          }),
        },
      }],
    });
  };

  it.each(["forward", "reverse"] as const)("arms the return from %s on a fresh stopped terminal sample", async (previousDirection) => {
    const direction = previousDirection === "forward" ? "reverse" : "forward";
    const originId = previousDirection === "forward" ? "destination" : "origin";
    const destinationId = previousDirection === "forward" ? "origin" : "destination";
    vi.setSystemTime(200_000);
    mocks.transactionGet.mockImplementation(async (ref: {
      collectionName?: string;
      id?: string;
    }) => {
      if (ref.collectionName === "_active_bus_locks") {
        return { exists: false, data: () => undefined };
      }
      if (ref.collectionName === "ride_sessions" && ref.id === "session-1") {
        return {
          exists: true,
          data: () => ({
            status: "completed",
            terminalArrivalConfirmedAt: 190_000,
            direction: previousDirection,
            busId: "bus_1",
            routeId: "route_2",
            driverId: "driver-1",
          }),
        };
      }
      if (ref.collectionName === "drivers" && ref.id === "driver-1") {
        return {
          exists: true,
          data: () => ({ assignedBusId: "bus_1" }),
        };
      }
      if (ref.collectionName === "buses" && ref.id === "bus_1") {
        return {
          exists: true,
          data: () => ({ assignedRoutes: ["route_2"] }),
        };
      }
      if (ref.collectionName === "bus_locations") return { exists: true, data: () => ({ terminalJourney: {
        sessionId: "session-1", consumedBy: null, direction: previousDirection,
        directionEndpointVersion: endpointSnapshotVersion([
          { id: "origin", lat: 23, lng: 72 }, { id: "destination", lat: 23.1, lng: 72.1 },
        ]),
      } }) };
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1",
      routeId: "route_2",
      driverId: "driver-1",
      sessionId: "session-1",
      status: "offline",
      deviceState: "online",
      tripState: "completed",
      direction: previousDirection,
      originStopId: "origin",
      destinationStopId: "destination",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
      motionState: "stopped",
      lat: previousDirection === "forward" ? 23.1 : 23,
      lng: previousDirection === "forward" ? 72.1 : 72,
      timestamp: 200_000,
      turnaroundEligibleAt: 200_000,
      activeRouteId: "route_2:reroute:3",
      activeRoutePolyline: "old-polyline",
      routeVersion: 3,
      routeSource: "dynamic-reroute",
      routeDirection: "forward",
      routeSessionId: "session-1",
      routeState: "ON_NEW_ROUTE",
      matchedLocation: { lat: 23.09, lng: 72.09 },
      rerouteRequestId: "old-request",
    });

    mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_1_route_2",
      val: store.nodeValue,
      ref: store.ref,
    });
    await flushMicrotasks(40);

    expect(mocks.transactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "ride_sessions", id: "generated-session" }),
      expect.objectContaining({
        direction,
        originStopId: originId,
        destinationStopId: destinationId,
        automaticTurnaround: true,
        // Only the reverse ride after a forward one is the admin-only return; a chain that
        // began in reverse (automatic start at the last stop) turns into a passenger-visible forward ride.
        adminOnlyReturn: previousDirection === "forward",
        previousSessionId: "session-1",
      }),
    );
    expect(mocks.transactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "_active_bus_locks", id: "bus_1" }),
      expect.objectContaining({ sessionId: "generated-session", direction }),
    );
    expect(mocks.transactionSet).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "active_rides", id: "bus_1_route_2" }),
      expect.objectContaining({ sessionId: "generated-session", direction }),
    );
    expect(store.nodeValue()).toMatchObject({
      sessionId: "generated-session",
      status: "active",
      tripState: "pre_departure",
      direction,
      originStopId: originId,
      destinationStopId: destinationId,
      automaticTurnaround: true,
      adminOnlyReturn: previousDirection === "forward",
      // A literal backend time, never a server-value placeholder (NEW-8).
      lifecycleUpdatedAt: 200_000,
    });
    expect(store.nodeValue()).not.toHaveProperty("activeRouteId");
    expect(store.nodeValue()).not.toHaveProperty("activeRoutePolyline");
    expect(store.nodeValue()).not.toHaveProperty("routeVersion");
    expect(store.nodeValue()).not.toHaveProperty("routeSource");
    expect(store.nodeValue()).not.toHaveProperty("routeDirection");
    expect(store.nodeValue()).not.toHaveProperty("routeSessionId");
    expect(store.nodeValue()).not.toHaveProperty("routeState");
    expect(store.nodeValue()).not.toHaveProperty("matchedLocation");
    expect(store.nodeValue()).not.toHaveProperty("rerouteRequestId");
    await stop();
  });

  it("starts the next lap of a loop route in the same direction", async () => {
    vi.setSystemTime(200_000);
    const loopStops = [{ id: "depot", name: "Depot", lat: 23, lng: 72 }, { id: "s1", name: "S1", lat: 23.005, lng: 72.005 },
      { id: "s2", name: "S2", lat: 23.005, lng: 71.995 }, { id: "depot_end", name: "Depot", lat: 23.0001, lng: 72 }];
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string; id?: string }) => {
      if (ref.collectionName === "ride_sessions") return { exists: true, data: () => ({ status: "completed",
        terminalArrivalConfirmedAt: 190_000, direction: "forward", busId: "bus_1", routeId: "route_loop", driverId: "driver-1" }) };
      if (ref.collectionName === "drivers") return { exists: true, data: () => ({ assignedBusId: "bus_1" }) };
      if (ref.collectionName === "buses") return { exists: true, data: () => ({ assignedRoutes: ["route_loop"] }) };
      if (ref.collectionName === "bus_locations") return { exists: true, data: () => ({ terminalJourney: {
        sessionId: "session-1", consumedBy: null, direction: "forward", directionEndpointVersion: endpointSnapshotVersion(loopStops) } }) };
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({ docChanges: () => [{ type: "added", doc: { id: "route_loop", data: () => ({ stops: loopStops }) } }] });
    const store = makeNodeRef({ busId: "bus_1", routeId: "route_loop", driverId: "driver-1", sessionId: "session-1", status: "offline",
      deviceState: "online", tripState: "completed", direction: "forward", currentStopIndex: 3, hasDepartedOrigin: true,
      motionState: "stopped", lat: 23.0001, lng: 72, timestamp: 200_000, turnaroundEligibleAt: 200_000 });
    mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_loop", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(40);
    expect(mocks.transactionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "ride_sessions" }),
      expect.objectContaining({ direction: "forward", originStopId: "depot", destinationStopId: "depot_end", automaticTurnaround: true, adminOnlyReturn: false }),
    );
    expect(store.nodeValue()).toMatchObject({ direction: "forward", tripState: "pre_departure", originStopId: "depot", adminOnlyReturn: false });
    await stop();
  });

  it("hands a completed bus back to automatic service once its return window has passed", async () => {
    const completedAt = 1_000_000;
    vi.setSystemTime(completedAt + 30_000 + 31 * 60_000);
    // Every durable check would still allow a turnaround: the bus is away and the window has passed.
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string; id?: string }) => {
      if (ref.collectionName === "ride_sessions") return { exists: true, data: () => ({ status: "completed",
        terminalArrivalConfirmedAt: completedAt, direction: "forward", busId: "bus_1", routeId: "route_2", driverId: "driver-1" }) };
      if (ref.collectionName === "drivers") return { exists: true, data: () => ({ assignedBusId: "bus_1" }) };
      if (ref.collectionName === "buses") return { exists: true, data: () => ({ assignedRoutes: ["route_2"] }) };
      if (ref.collectionName === "bus_locations") return { exists: true, data: () => ({ terminalJourney: {
        sessionId: "session-1", consumedBy: null, direction: "forward", turnaroundEligibleAt: completedAt + 30_000,
        directionEndpointVersion: endpointSnapshotVersion([{ id: "origin", lat: 23, lng: 72 }, { id: "destination", lat: 23.1, lng: 72.1 }]),
      } }) };
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1", status: "offline", deviceState: "online",
      tripState: "completed", direction: "forward", directionState: "resolved", originStopId: "origin", destinationStopId: "destination",
      // Stopped back at the origin, far from the completed destination.
      currentStopIndex: 1, hasDepartedOrigin: true, motionState: "stopped", lat: 23, lng: 72, timestamp: Date.now() - 1_000,
      completedAt, terminalArrivalConfirmedAt: completedAt, turnaroundEligibleAt: completedAt + 30_000, turnaroundSampledAt: completedAt + 30_000,
      lastCompletedSessionId: "session-1", lastCompletedAt: completedAt, lastCompletedRouteId: "route_2", routeState: "OFF_ROUTE",
      // How the finished ride got its direction; the next session must not inherit it (ST-04, 14 Dec 2026).
      directionResolutionSource: "endpoint_fix", directionResolvedAt: completedAt - 3_600_000,
    });
    mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_2_expired", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(40);

    expect(mocks.transactionCreate).not.toHaveBeenCalled();
    const node = store.nodeValue() as Record<string, unknown>;
    for (const field of ["sessionId", "driverId", "tripState", "direction", "currentStopIndex", "completedAt",
      "turnaroundEligibleAt", "turnaroundSampledAt", "routeState", "directionResolutionSource", "directionResolvedAt"]) {
      expect(node).not.toHaveProperty(field);
    }
    expect(node).toMatchObject({ status: "offline", deviceState: "online", lat: 23, lng: 72,
      lastCompletedSessionId: "session-1", lastCompletedAt: completedAt, lastCompletedRouteId: "route_2",
      lifecycleUpdatedAt: completedAt + 30_000 + 31 * 60_000 });
    await stop();
  });

  it("keeps a completed bus waiting while it is away from the terminal inside the return window", async () => {
    const completedAt = 1_000_000;
    vi.setSystemTime(completedAt + 30_000 + 29 * 60_000);
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1", status: "offline", deviceState: "online",
      tripState: "completed", direction: "forward", currentStopIndex: 1, hasDepartedOrigin: true, motionState: "stopped",
      lat: 23, lng: 72, timestamp: Date.now() - 1_000, completedAt, turnaroundEligibleAt: completedAt + 30_000,
    });
    mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_2_inside_window", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(40);
    expect(store.nodeValue()).toMatchObject({ sessionId: "session-1", tripState: "completed" });
    await stop();
  });

  it("mirrors the device presence of a completed ride's node into bus_locations", async () => {
    // Field test, 14 Dec 2026 (ST-05): bus_locations said offline after
    // completion while the tracker still posted every second.
    const completedAt = 1_000_000;
    vi.setSystemTime(completedAt + 30_000 + 29 * 60_000);
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1", status: "offline", deviceState: "online",
      tripState: "completed", direction: "forward", currentStopIndex: 1, hasDepartedOrigin: true, motionState: "stopped",
      lat: 23, lng: 72, timestamp: Date.now() - 1_000, completedAt, turnaroundEligibleAt: completedAt + 30_000,
    });
    const fleetWrites = () => mocks.transactionSet.mock.calls
      .filter(([ref, data]) => ref.collectionName === "bus_locations" && "deviceState" in data).map(([, data]) => data);
    mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_2", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(60);
    expect(fleetWrites().at(-1)).toMatchObject({ sessionId: "session-1", status: "offline", tripState: "completed", deviceState: "online" });

    // A node the stale sweep marked offline, or one without presence, is projected offline.
    for (const deviceState of ["offline", undefined]) {
      const node = { ...(store.nodeValue() as Record<string, unknown>), deviceState };
      mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_2", val: () => node, ref: store.ref });
      await flushMicrotasks(60);
      expect(fleetWrites().at(-1)).toMatchObject({ status: "offline", tripState: "completed", deviceState: "offline" });
    }
    await stop();
  });

  it("hands a completed bus back at once when the route's stops changed inside the return window", async () => {
    const completedAt = 1_000_000;
    vi.setSystemTime(completedAt + 30_000 + 5 * 60_000);
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1", status: "offline", deviceState: "online",
      tripState: "completed", direction: "forward", currentStopIndex: 1, hasDepartedOrigin: true, motionState: "stopped",
      // Still parked at the completed destination, but its pin has since moved.
      lat: 23.1, lng: 72.1, timestamp: Date.now() - 1_000, completedAt, turnaroundEligibleAt: completedAt + 30_000,
      directionEndpointVersion: endpointSnapshotVersion([{ id: "origin", lat: 23, lng: 72 }, { id: "destination", lat: 23.1002, lng: 72.1 }]),
    });
    mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_2_pin_moved", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(40);
    expect(mocks.transactionCreate).not.toHaveBeenCalled();
    expect(store.nodeValue()).not.toHaveProperty("sessionId");
    expect(store.nodeValue()).toMatchObject({ status: "offline", lat: 23.1, lng: 72.1 });
    await stop();
  });

  it("hands a completed bus back when its turnaround is refused because the operator was reassigned", async () => {
    const completedAt = 1_000_000;
    vi.setSystemTime(completedAt + 30_000 + 45 * 60_000);
    const version = endpointSnapshotVersion([{ id: "origin", lat: 23, lng: 72 }, { id: "destination", lat: 23.1, lng: 72.1 }]);
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string; id?: string }) => {
      if (ref.collectionName === "ride_sessions") return { exists: true, data: () => ({ status: "completed",
        terminalArrivalConfirmedAt: completedAt, direction: "forward", busId: "bus_1", routeId: "route_2", driverId: "driver-1" }) };
      if (ref.collectionName === "drivers") return { exists: true, data: () => ({ assignedBusId: "another_bus" }) };
      if (ref.collectionName === "buses") return { exists: true, data: () => ({ assignedRoutes: ["route_2"] }) };
      if (ref.collectionName === "bus_locations") return { exists: true, data: () => ({ terminalJourney: {
        sessionId: "session-1", consumedBy: null, direction: "forward", directionEndpointVersion: version } }) };
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    armRoute();
    // Parked overnight at the completed destination, past the window: the intent still holds there.
    const store = makeNodeRef({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1", status: "offline", deviceState: "online",
      tripState: "completed", direction: "forward", currentStopIndex: 1, hasDepartedOrigin: true, motionState: "stopped",
      lat: 23.1, lng: 72.1, timestamp: Date.now() - 1_000, completedAt, turnaroundEligibleAt: completedAt + 30_000,
      turnaroundSampledAt: completedAt + 30_000, directionEndpointVersion: version,
    });
    mocks.rtdbHandlers.get("child_changed")!({ key: "bus_1_route_2_reassigned", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(40);
    expect(mocks.transactionCreate).not.toHaveBeenCalled();
    expect(store.nodeValue()).not.toHaveProperty("sessionId");
    expect(store.nodeValue()).not.toHaveProperty("turnaroundClaimId");
    await stop();
  });

  it("recovers an already durable return on the initial completed-node snapshot before attempting another claim", async () => {
    vi.mocked(restoreDurableRide).mockResolvedValue(true);
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1",
      status: "active", tripState: "completed", direction: "forward", timestamp: 200_000,
      lat: 23.1, lng: 72.1, motionState: "stopped", turnaroundClaimId: "return-session",
    });
    mocks.rtdbHandlers.get("child_added")!({ key: "bus_1_route_2", val: store.nodeValue, ref: store.ref });
    await flushMicrotasks(40);
    expect(restoreDurableRide).toHaveBeenCalledWith({ busId: "bus_1", routeId: "route_2" }, undefined, "return-session", false);
    expect(mocks.transactionCreate).not.toHaveBeenCalled();
    await stop();
  });

  it("does not duplicate a turnaround already claimed by another replica", async () => {
    vi.setSystemTime(200_000);
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1",
      routeId: "route_2",
      driverId: "driver-1",
      sessionId: "session-1",
      status: "offline",
      tripState: "completed",
      direction: "forward",
      motionState: "stopped",
      lat: 23.1,
      lng: 72.1,
      timestamp: 199_000,
      turnaroundEligibleAt: 180_000,
      turnaroundClaimId: "another-replica-session",
      turnaroundClaimedAt: 199_500,
    });

    mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_1_route_2_claimed",
      val: store.nodeValue,
      ref: store.ref,
    });
    await flushMicrotasks(40);

    expect(mocks.transactionCreate).not.toHaveBeenCalled();
    expect(store.nodeValue()).toMatchObject({
      sessionId: "session-1",
      turnaroundClaimId: "another-replica-session",
    });
    await stop();
  });

  it("clears its RTDB claim when durable turnaround creation loses the bus lock", async () => {
    vi.setSystemTime(200_000);
    mocks.transactionGet.mockImplementation(async (ref: {
      collectionName?: string;
      id?: string;
    }) => {
      if (ref.collectionName === "_active_bus_locks") {
        return {
          exists: true,
          data: () => ({ sessionId: "another-session" }),
        };
      }
      if (ref.collectionName === "ride_sessions") {
        return {
          exists: true,
          data: () => ({
            status: "completed",
            busId: "bus_1",
            routeId: "route_2",
            driverId: "driver-1",
          }),
        };
      }
      if (ref.collectionName === "drivers") {
        return { exists: true, data: () => ({ assignedBusId: "bus_1" }) };
      }
      if (ref.collectionName === "buses") {
        return { exists: true, data: () => ({ assignedRoutes: ["route_2"] }) };
      }
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1",
      routeId: "route_2",
      driverId: "driver-1",
      sessionId: "session-1",
      status: "offline",
      tripState: "completed",
      direction: "forward",
      motionState: "stopped",
      lat: 23.1,
      lng: 72.1,
      timestamp: 199_000,
      turnaroundEligibleAt: 180_000,
    });

    mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_1_route_2_lock_conflict",
      val: store.nodeValue,
      ref: store.ref,
    });
    await flushMicrotasks(40);

    expect(mocks.transactionCreate).not.toHaveBeenCalled();
    expect(store.nodeValue()).toMatchObject({
      sessionId: "session-1",
      turnaroundClaimId: null,
      turnaroundClaimedAt: null,
    });
    await stop();
  });

  it("persists motionState so analytics can count signal loss", async () => {
    mocks.reduceTripState.mockReturnValue({
      tripState: "in_service",
      currentStopIndex: 0,
      hasDepartedOrigin: true,
    });
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string }) => {
      if (ref.collectionName === "_active_bus_locks") {
        return { exists: true, data: () => ({ sessionId: "session-1" }) };
      }
      if (ref.collectionName === "active_rides") {
        return { exists: true, data: () => ({ sessionId: "session-1" }) };
      }
      return { exists: false, data: () => undefined };
    });
    const stop = startTripStateEngine();
    armRoute();
    const snapshot = {
      key: "bus_48d_route_2",
      val: () => ({
        busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1",
        status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 0,
        hasDepartedOrigin: true, motionState: "uncertain", lat: 23.1, lng: 72.1, timestamp: 1,
      }),
      ref: { update: vi.fn(async () => undefined), transaction: vi.fn(async () => undefined) },
    };
    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks();
    expect(mocks.transactionSet).toHaveBeenCalledWith(
      expect.objectContaining({ collectionName: "bus_locations", id: "bus_1" }),
      expect.objectContaining({ motionState: "uncertain" }),
      { merge: true },
    );
    await stop();
  });

  it("writes bus_locations on a moving/stopped flip only when the signal is lost or regained", async () => {
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 0, hasDepartedOrigin: true });
    mocks.transactionGet.mockImplementation(async (ref: { collectionName?: string }) => (
      ref.collectionName === "_active_bus_locks" || ref.collectionName === "active_rides"
        ? { exists: true, data: () => ({ sessionId: "session-1" }) } : { exists: false, data: () => undefined }));
    const stop = startTripStateEngine();
    armRoute();
    const emit = async (motionState: string) => {
      mocks.rtdbHandlers.get("child_changed")!({
        key: "bus_48d_route_2",
        val: () => ({ busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId: "session-1",
          status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 0,
          hasDepartedOrigin: true, motionState, lat: 23.1, lng: 72.1, timestamp: 1 }),
        ref: { update: vi.fn(async () => undefined), transaction: vi.fn(async () => undefined) },
      });
      await flushMicrotasks();
    };
    const locationWrites = () => mocks.transactionSet.mock.calls
      .filter(([ref]) => ref.collectionName === "bus_locations").map(([, data]) => data.motionState);
    await emit("moving");
    expect(locationWrites()).toEqual(["moving"]);
    await emit("stopped"); await emit("moving"); await emit("stopped");
    expect(locationWrites()).toEqual(["moving"]);
    await emit("uncertain");
    expect(locationWrites()).toEqual(["moving", "uncertain"]);
    await emit("moving");
    expect(locationWrites()).toEqual(["moving", "uncertain", "moving"]);
    await stop();
  });

  const queuedSnapshot = (store: ReturnType<typeof makeNodeRef>, nodeKey: string) => ({
    key: nodeKey,
    val: () => ({
      busId: "bus_1",
      routeId: "route_2",
      driverId: "driver-1",
      sessionId: "session-1",
      direction: "forward",
      status: "active",
      tripState: "pre_departure",
      currentStopIndex: 0,
      lat: 23.1,
      lng: 72.1,
      timestamp: 1,
    }),
    ref: store.ref,
  });

  it("commits all crossed-stop history before publishing the advanced live index", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 3, hasDepartedOrigin: true });
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({ docChanges: () => [{ type: "added", doc: {
      id: "route_2", data: () => ({ stops: Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, name: `Stop ${i}`, lat: 23 + i * 0.0005, lng: 72 })) }),
    } }] });
    const store = makeNodeRef({ sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 1 });
    let historyCommittedBeforePublication = false;
    const beforePublish = store.ref.transaction.mockImplementation(async update => {
      historyCommittedBeforePublication = mocks.transactionSet.mock.calls.some(([ref, data]) =>
        ref.collectionName === "ride_sessions" && data.stopsReached?.[1]?.stopId === "s1" && data.stopsReached?.[2]?.stopId === "s2");
      const value = update(store.nodeValue());
      return { committed: value !== undefined, snapshot: { val: () => value } };
    });
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_multi_route_2"), val: () => ({ ...queuedSnapshot(store).val(), tripState: "in_service", currentStopIndex: 1 }) });
    await flushMicrotasks(50);
    expect(beforePublish).toHaveBeenCalledOnce();
    expect(historyCommittedBeforePublication).toBe(true);
    await stop();
  });

  const gapRoute = () => mocks.routeListeners[0].next({ docChanges: () => [{ type: "added", doc: {
    id: "route_2", data: () => ({ stops: Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, name: `Stop ${i}`, lat: 23 + i * 0.0005, lng: 72 })) }),
  } }] });

  it("carries the session's GNSS gap into the reducer and records the stops skipped during it", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 3, hasDepartedOrigin: true, skippedStopIndices: [1] });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true, gnssGap: { sessionId: "session-1", since: 5 } };
    const store = makeNodeRef(live);
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_gap_route_2"), val: () => ({ ...queuedSnapshot(store, "bus_gap_route_2").val(), ...live }) });
    await flushMicrotasks(50);
    expect(mocks.reduceTripState).toHaveBeenCalledWith(expect.objectContaining({ gnssGapSince: 5 }));
    const history = mocks.transactionSet.mock.calls.find(([ref, data]) => ref.collectionName === "ride_sessions" && data.stopsReached)?.[1].stopsReached;
    expect(history[1]).toMatchObject({ stopId: "s1", evidence: "skipped_gnss_gap" });
    expect(history[2]).toMatchObject({ stopId: "s2", evidence: "gnss_progress" });
    expect(store.nodeValue()).toMatchObject({ currentStopIndex: 3, gnssGap: null });
    await stop();
  });

  it("ignores another session's GNSS gap and persists one the reducer opens", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true, gnssGapSince: 7 });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true, gnssGap: { sessionId: "old-session", since: 5 } };
    const store = makeNodeRef(live);
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_gap_route_2"), val: () => ({ ...queuedSnapshot(store, "bus_gap_route_2").val(), ...live }) });
    await flushMicrotasks(50);
    // The old session's gap (5) is ignored; with no earlier fix on record the fix itself opens one.
    expect(mocks.reduceTripState).toHaveBeenCalledWith(expect.objectContaining({ gnssGapSince: 1 }));
    expect(store.nodeValue()).toMatchObject({ gnssGap: { sessionId: "session-1", since: 7 } });
    expect(mocks.transactionSet).toHaveBeenCalledWith(expect.objectContaining({ collectionName: "active_rides" }),
      expect.objectContaining({ gnssGapSince: 7 }), { merge: true });
    await stop();
  });

  it("carries when telemetry resumed after this session's GNSS gap and persists it with the gap", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true,
      gnssGapSince: 5, gnssGapUntil: 9 });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true, gnssGap: { sessionId: "session-1", since: 5, until: 6 } };
    const store = makeNodeRef(live);
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_gap_route_2"), val: () => ({ ...queuedSnapshot(store, "bus_gap_route_2").val(), ...live }) });
    await flushMicrotasks(50);
    expect(mocks.reduceTripState).toHaveBeenCalledWith(expect.objectContaining({ gnssGapSince: 5, gnssGapUntil: 6 }));
    expect(store.nodeValue()).toMatchObject({ gnssGap: { sessionId: "session-1", since: 5, until: 9 } });
    await stop();
  });

  it("ignores a resume time from before the gap opened and writes none the reducer did not return", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 2, hasDepartedOrigin: true, gnssGapSince: 5 });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true, gnssGap: { sessionId: "session-1", since: 5, until: 4 } };
    const store = makeNodeRef(live);
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_gap_route_2"), val: () => ({ ...queuedSnapshot(store, "bus_gap_route_2").val(), ...live }) });
    await flushMicrotasks(50);
    // A resume time before the gap opened is not this gap's.
    expect(mocks.reduceTripState).toHaveBeenCalledWith(expect.objectContaining({ gnssGapSince: 5, gnssGapUntil: null }));
    expect(store.nodeValue().gnssGap).toEqual({ sessionId: "session-1", since: 5 });
    await stop();
  });

  it.each(["forward", "reverse"] as const)("tells the reducer the ride runs %s, so the offside gate protects forward rides only", async direction => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction, status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true };
    const store = makeNodeRef(live);
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_dir_route_2"), val: () => ({ ...queuedSnapshot(store, "bus_dir_route_2").val(), ...live }) });
    await flushMicrotasks(50);
    expect(mocks.reduceTripState).toHaveBeenCalledWith(expect.objectContaining({ rideDirection: direction }));
    await stop();
  });

  it.each([true, false])("drives an admin-only return straight to the first stop with no straight-line heading test: adminOnlyReturn=%s (#662)", async adminOnlyReturn => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction: "reverse", status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true, adminOnlyReturn };
    const store = makeNodeRef(live);
    try {
      mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_ret_route_2"), val: () => ({ ...queuedSnapshot(store, "bus_ret_route_2").val(), ...live }) });
      await flushMicrotasks(50);
      const input = mocks.reduceTripState.mock.calls.at(-1)![0];
      // Reverse order of s0..s4: the return tracks only s4 (where it starts) and s0.
      expect(input.stops.map((stop: { id: string }) => stop.id)).toEqual(adminOnlyReturn ? ["s4", "s0"] : ["s4", "s3", "s2", "s1", "s0"]);
      expect(input.directTerminalLeg === true).toBe(adminOnlyReturn);
    } finally { await stop(); }
  });

  it.each([true, false])("records whether a completed ride was the admin-only return in its terminal checkpoint: %s (#662)", async adminOnlyReturn => {
    allowCompletion("session-1");
    const stop = startTripStateEngine(); armRoute();
    const store = makeNodeRef({ tripState: "in_service", sessionId: "session-1" });
    const snapshot = queuedSnapshot(store, "bus_1_route_2");
    try {
      mocks.rtdbHandlers.get("child_changed")!({ ...snapshot, val: () => ({ ...snapshot.val(), direction: "reverse", adminOnlyReturn }) });
      await flushMicrotasks(100);
      const checkpoint = mocks.transactionSet.mock.calls.find(([ref, data]) => ref.collectionName === "bus_locations" && data.terminalJourney)?.[1].terminalJourney;
      expect(checkpoint).toMatchObject({ sessionId: "session-1", direction: "reverse", adminOnlyReturn });
    } finally { await stop(); }
  });

  it("treats an in-service ride as gapped only until the engine has seen an earlier fix", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true });
    const stop = startTripStateEngine(); gapRoute();
    const live = { sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service",
      currentStopIndex: 1, hasDepartedOrigin: true };
    const store = makeNodeRef(live);
    const fix = (timestamp: number) => ({ ...queuedSnapshot(store, "bus_seen_route_2"),
      val: () => ({ ...queuedSnapshot(store, "bus_seen_route_2").val(), ...live, timestamp }) });
    mocks.rtdbHandlers.get("child_changed")!(fix(10)); await flushMicrotasks(50);
    mocks.rtdbHandlers.get("child_changed")!(fix(11)); await flushMicrotasks(50);
    expect(mocks.reduceTripState.mock.calls.map(([input]) => input.gnssGapSince)).toEqual([10, null]);
    await stop();
  });

  it("repairs an older live index from the same session's durable checkpoint", async () => {
    allowCompletion("session-1");
    const get = mocks.transactionGet.getMockImplementation()!;
    mocks.transactionGet.mockImplementation(async ref => ref.collectionName === "active_rides"
      ? { exists: true, data: () => ({ sessionId: "session-1", tripState: "in_service", currentStopIndex: 3, hasDepartedOrigin: true }) }
      : get(ref));
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true });
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({ docChanges: () => [{ type: "added", doc: {
      id: "route_2", data: () => ({ stops: Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, name: `Stop ${i}`, lat: 23 + i * 0.0005, lng: 72 })) }),
    } }] });
    const store = makeNodeRef({ sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 1 });
    mocks.rtdbHandlers.get("child_changed")!({ ...queuedSnapshot(store, "bus_checkpoint_route_2"), val: () => ({ ...queuedSnapshot(store).val(), tripState: "in_service", currentStopIndex: 1 }) });
    await flushMicrotasks(50);
    expect(store.nodeValue().currentStopIndex).toBe(3);
    expect(mocks.transactionSet).toHaveBeenCalledWith(expect.objectContaining({ collectionName: "active_rides" }), expect.objectContaining({ currentStopIndex: 3 }), { merge: true });
    await stop();
  });

  describe("an unreadable or missing route never rewinds stop progress", () => {
    const fiveStops = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, name: `Stop ${i}`, lat: 23 + i * 0.0005, lng: 72 }));
    const deliverRoute = (routeId: string) => mocks.routeListeners[0].next({ docChanges: () => [{ type: "added", doc: {
      id: routeId, data: () => ({ stops: fiveStops }) } }] });
    const ride = (routeId: string) => ({ busId: `bus_${routeId}`, routeId, driverId: "driver-1", sessionId: "session-1",
      direction: "forward", status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 3,
      hasDepartedOrigin: true, lat: 23.0012, lng: 72, motionState: "moving", gpsHdop: 1 });
    const checkpointIndices = (routeId: string) => mocks.transactionSet.mock.calls
      .filter(([ref]) => ref.collectionName === "active_rides" && ref.id === `bus_${routeId}_${routeId}`)
      .map(([, data]) => data.currentStopIndex);
    const emitter = (store: ReturnType<typeof makeNodeRef>, routeId: string) => (timestamp: number) =>
      mocks.rtdbHandlers.get("child_changed")!({ key: `bus_${routeId}_${routeId}`,
        val: () => ({ ...(store.nodeValue() as Record<string, unknown>), timestamp }), ref: store.ref });

    beforeEach(async () => {
      // The real reducer: with no stops it reports index 0, which is the rewind this guards against.
      const actual = await vi.importActual<typeof import("./tripStateReducer")>("./tripStateReducer");
      mocks.reduceTripState.mockImplementation(actual.reduceTripState);
      allowCompletion("session-1");
      const get = mocks.transactionGet.getMockImplementation()!;
      mocks.transactionGet.mockImplementation(async ref => ref.collectionName === "active_rides"
        ? { exists: true, data: () => ({ sessionId: "session-1", tripState: "in_service", currentStopIndex: 3, hasDepartedOrigin: true }) }
        : get(ref));
      vi.setSystemTime(1_000_000);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    it("a rejected route read neither persists nor publishes a lower stop index and requests a replay", async () => {
      mocks.routeDocumentGet.mockRejectedValueOnce(Object.assign(new Error("14 UNAVAILABLE"), { code: 14 }));
      const stop = startTripStateEngine();
      const store = makeNodeRef(ride("route_read"));
      const emit = emitter(store, "route_read");
      emit(999_000);
      await flushMicrotasks(80);
      expect(checkpointIndices("route_read").every(index => index >= 3)).toBe(true);
      expect(store.nodeValue()).toMatchObject({ currentStopIndex: 3 });
      expect(getTripStateQueueStatus().recovery.requested).toBe(true);
      deliverRoute("route_read");
      emit(1_000_000);
      await flushMicrotasks(80);
      expect(checkpointIndices("route_read")).toEqual([3]);
      expect(store.nodeValue()).toMatchObject({ currentStopIndex: 3 });
      await stop();
    });

    it("uses the route the watcher delivered while a failing read was still in flight", async () => {
      let fail!: (error: unknown) => void;
      mocks.routeDocumentGet.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const stop = startTripStateEngine();
      const store = makeNodeRef(ride("route_race"));
      emitter(store, "route_race")(999_000);
      await flushMicrotasks();
      deliverRoute("route_race");
      fail(Object.assign(new Error("4 DEADLINE_EXCEEDED"), { code: 4 }));
      await flushMicrotasks(80);
      expect(checkpointIndices("route_race")).toEqual([3]);
      expect(store.nodeValue()).toMatchObject({ currentStopIndex: 3 });
      await stop();
    });

    it("a missing route keeps the same-session durable index and live progress", async () => {
      const stop = startTripStateEngine();
      const store = makeNodeRef({ ...ride("route_missing"), gnssGap: { sessionId: "session-1", since: 990_000 },
        atStop: { sessionId: "session-1", index: 2 } });
      emitter(store, "route_missing")(999_000);
      await flushMicrotasks(80);
      expect(checkpointIndices("route_missing")).toEqual([]);
      expect(store.nodeValue()).toMatchObject({ currentStopIndex: 3, gnssGap: { sessionId: "session-1", since: 990_000 },
        atStop: { sessionId: "session-1", index: 2 } });
      await stop();
    });
  });

  describe("a ride whose tracker returns after a silence beyond the abandoned-ride threshold", () => {
    const silent = { busId: "bus_silent", routeId: "route_2", driverId: "driver-1", sessionId: "session-1",
      direction: "forward", status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 1,
      hasDepartedOrigin: true, lat: 23.0005, lng: 72, motionState: "stationary", timestamp: 999_000,
      rideSilence: { sessionId: "session-1", since: 999_000 - 13 * 3_600_000 } };
    const emit = (store: ReturnType<typeof makeNodeRef>) => mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_silent_route_2", val: () => store.nodeValue(), ref: store.ref });
    const checkpoints = () => mocks.transactionSet.mock.calls.filter(([ref]) => ref.collectionName === "active_rides");

    beforeEach(() => {
      allowCompletion("session-1");
      mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 2, hasDepartedOrigin: true });
      vi.setSystemTime(1_000_000);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
    });

    it("closes an abandoned ride before the waking fix can move or checkpoint it", async () => {
      vi.mocked(reconcileSilentRide).mockResolvedValueOnce("interrupted");
      const stop = startTripStateEngine();
      armRoute();
      const store = makeNodeRef(silent);
      emit(store);
      await flushMicrotasks(80);
      expect(reconcileSilentRide).toHaveBeenCalledWith("session-1");
      expect(mocks.reduceTripState).not.toHaveBeenCalled();
      expect(checkpoints()).toHaveLength(0);
      expect(store.ref.transaction).not.toHaveBeenCalled();
      await stop();
    });

    it("keeps the ride unmoved and asks for a replay when settling it fails, then settles it on retry", async () => {
      vi.mocked(reconcileSilentRide).mockRejectedValueOnce(new Error("firestore unavailable"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const stop = startTripStateEngine();
      armRoute();
      const store = makeNodeRef(silent);
      emit(store);
      await flushMicrotasks(80);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Failed to settle silent ride"), expect.any(Error));
      expect(mocks.reduceTripState).not.toHaveBeenCalled();
      expect(store.nodeValue()).toHaveProperty("rideSilence");
      emit(store);
      await flushMicrotasks(80);
      expect(reconcileSilentRide).toHaveBeenCalledTimes(2);
      expect(store.nodeValue()).not.toHaveProperty("rideSilence");
      await stop();
    });

    it("lets a ride the reconciler keeps carry on from the fix after its mark is dropped", async () => {
      vi.mocked(reconcileSilentRide).mockResolvedValueOnce("protected");
      const stop = startTripStateEngine();
      armRoute();
      const store = makeNodeRef(silent);
      emit(store);
      await flushMicrotasks(80);
      expect(mocks.reduceTripState).not.toHaveBeenCalled();
      expect(store.nodeValue()).not.toHaveProperty("rideSilence");
      expect(store.nodeValue()).toMatchObject({ sessionId: "session-1", currentStopIndex: 1, tripState: "in_service" });
      emit(store);
      await flushMicrotasks(80);
      expect(reconcileSilentRide).toHaveBeenCalledTimes(1);
      expect(mocks.reduceTripState).toHaveBeenCalledTimes(1);
      expect(store.nodeValue()).toMatchObject({ currentStopIndex: 2 });
      await stop();
    });
  });

  it("retries the same telemetry sample when its durable checkpoint fails", async () => {
    allowCompletion("session-1");
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: 1, hasDepartedOrigin: true });
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({ sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "pre_departure", currentStopIndex: 0 });
    const snapshot = queuedSnapshot(store, "bus_retry_route_2");
    mocks.db.runTransaction.mockRejectedValueOnce(new Error("checkpoint unavailable"));
    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks(50);
    expect(store.nodeValue().tripState).toBe("pre_departure");
    expect(store.ref.transaction).not.toHaveBeenCalled();
    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks(50);
    expect(mocks.reduceTripState).toHaveBeenCalledTimes(2);
    expect(store.nodeValue().tripState).toBe("in_service");
    await stop();
  });

  it.each([false, true])("recovers committed completion after RTDB failure; replacement lock=%s", async replacement => {
    let session: Record<string, unknown> = { status: "active" };
    let completed: Record<string, unknown> | undefined;
    let ownsLock = true;
    mocks.transactionGet.mockImplementation(async ref => {
      if (ref.collectionName === "ride_sessions") return { exists: true, data: () => session };
      if (ref.collectionName === "completed_trips") return { exists: Boolean(completed), data: () => completed };
      if (ref.collectionName === "_active_bus_locks") return { exists: ownsLock || replacement, data: () => ({ sessionId: ownsLock ? "session-1" : "replacement" }) };
      return { exists: false, data: () => undefined };
    });
    mocks.transactionSet.mockImplementation((ref, data) => {
      if (ref.collectionName === "ride_sessions") session = { ...session, ...data };
      if (ref.collectionName === "completed_trips") completed = { ...data };
    });
    mocks.transactionDelete.mockImplementation(ref => { if (ref.collectionName === "_active_bus_locks") ownsLock = false; });
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({ sessionId: "session-1", direction: "forward", status: "active", deviceState: "online", tripState: "in_service", currentStopIndex: 1 });
    store.ref.transaction.mockRejectedValueOnce(new Error("lost RTDB commit"));
    const snapshot = { ...queuedSnapshot(store, `bus_completion_${replacement}_route_2`), val: () => ({ ...queuedSnapshot(store).val(), tripState: "in_service", currentStopIndex: 1 }) };
    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks(50);
    expect(session.status).toBe("completed");
    expect(store.nodeValue().tripState).toBe("in_service");
    const originalCompletedAt = completed!.completedAt;
    const originalEndTime = session.endTime;
    mocks.transactionSet.mockClear();
    mocks.transactionDelete.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    mocks.rtdbHandlers.get("child_changed")!(snapshot);
    await flushMicrotasks(50);
    expect(store.nodeValue().tripState).toBe(replacement ? "in_service" : "completed");
    expect(completed!.completedAt).toBe(originalCompletedAt);
    expect(session.endTime).toBe(originalEndTime);
    if (!replacement) expect(store.nodeValue().completedAt).toBe(Date.parse(String(originalCompletedAt)));
    expect(mocks.transactionSet).not.toHaveBeenCalledWith(expect.objectContaining({ collectionName: "completed_trips" }), expect.anything(), expect.anything());
    expect(mocks.transactionDelete).not.toHaveBeenCalled();
    await stop();
  });

  it("does not resurrect a node removed by the stale sweep", async () => {
    mocks.reduceTripState.mockReturnValue({
      tripState: "in_service",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
    });
    const stop = startTripStateEngine();
    armRoute();
    // The stale sweep already removed the node before the queued snapshot ran.
    // Unique key so the module-level processedTelemetry map stays order-independent.
    const store = makeNodeRef(null);

    mocks.rtdbHandlers.get("child_changed")!(queuedSnapshot(store, "bus_66a_route_2"));
    await flushMicrotasks();

    expect(store.nodeValue()).toBeNull();
    await stop();
  });

  it("does not clobber a newer session that reused the node key", async () => {
    mocks.reduceTripState.mockReturnValue({
      tripState: "in_service",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
    });
    const stop = startTripStateEngine();
    armRoute();
    // The node now belongs to a newer session; the queued snapshot is stale.
    const store = makeNodeRef({
      busId: "bus_1",
      routeId: "route_2",
      sessionId: "session-2",
      status: "active",
      deviceState: "online",
      tripState: "pre_departure",
      currentStopIndex: 0,
      hasDepartedOrigin: false,
      timestamp: 200,
    });

    mocks.rtdbHandlers.get("child_changed")!(queuedSnapshot(store, "bus_66b_route_2"));
    await flushMicrotasks();

    expect(store.nodeValue().tripState).toBe("pre_departure");
    expect(store.nodeValue().sessionId).toBe("session-2");
    await stop();
  });

  it("still updates live state when the node exists with the same session", async () => {
    mocks.reduceTripState.mockReturnValue({
      tripState: "in_service",
      currentStopIndex: 1,
      hasDepartedOrigin: true,
    });
    const stop = startTripStateEngine();
    armRoute();
    const store = makeNodeRef({
      busId: "bus_1",
      routeId: "route_2",
      sessionId: "session-1",
      direction: "forward",
      status: "active",
      deviceState: "online",
      tripState: "pre_departure",
      currentStopIndex: 0,
      hasDepartedOrigin: false,
      timestamp: 1,
    });

    mocks.rtdbHandlers.get("child_changed")!(queuedSnapshot(store, "bus_66c_route_2"));
    await flushMicrotasks();

    expect(store.nodeValue().tripState).toBe("in_service");
    expect(store.nodeValue().currentStopIndex).toBe(1);
    await stop();
  });
});

describe("trip-state failed lock check cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(restoreDurableRide).mockResolvedValue(false);
    mocks.transactionSet.mockReset();
    mocks.transactionDelete.mockReset();
    mocks.routeListeners.length = 0;
    mocks.rtdbHandlers.clear();
    mocks.replayNodes.clear();
    mocks.routeDocumentGet.mockResolvedValue({ exists: false, data: () => undefined });
    mocks.transactionGet.mockResolvedValue({ exists: false, data: () => undefined });
    mocks.replayRead.mockResolvedValue({ forEach: vi.fn() });
    mocks.fleetRead.mockResolvedValue({ docs: [], size: 0 });
    mocks.sweepRead.mockResolvedValue({ forEach: vi.fn() });
    mocks.busesRef.once.mockResolvedValue({ forEach: vi.fn() });
  });
  afterEach(() => { vi.useRealTimers(); });
  const lockReads = () => mocks.transactionGet.mock.calls.filter(([ref]: any) => ref.collectionName === "_active_bus_locks").length;
  async function fix(index: number, sessionId = "stuck-session") {
    mocks.reduceTripState.mockReturnValue({ tripState: "in_service", currentStopIndex: index, hasDepartedOrigin: true });
    mocks.rtdbHandlers.get("child_changed")!({
      key: "bus_1_route_2",
      val: () => ({ busId: "bus_1", routeId: "route_2", driverId: "driver-1", sessionId, direction: "forward",
        status: "active", tripState: "in_service", currentStopIndex: index, lat: 23.05 + index / 1000, lng: 72.05, timestamp: 1_000 + index }),
      ref: { update: vi.fn(), transaction: vi.fn() },
    });
    await vi.advanceTimersByTimeAsync(10); await flushMicrotasks(80);
  }
  async function engineWithRoute() {
    resetLockCheckNegativeCacheForTests();
    const stop = startTripStateEngine();
    mocks.routeListeners[0].next({ docChanges: () => [{ type: "added", doc: { id: "route_2", data: () => ({ stops: [
      { id: "origin", name: "Origin", lat: 23, lng: 72 }, { id: "destination", name: "Destination", lat: 23.1, lng: 72.1 }] }) } }] });
    return stop;
  }

  it("does not repeat a failed lock check on every fix for 30 seconds", async () => {
    const stop = await engineWithRoute();
    await fix(0);
    const afterFirst = lockReads();
    expect(afterFirst).toBeGreaterThan(0);
    for (let index = 1; index <= 5; index++) await fix(index);
    expect(lockReads()).toBe(afterFirst);
    await stop();
  });

  it("checks the lock again once the 30 second memory expires", async () => {
    const stop = await engineWithRoute();
    await fix(0);
    const afterFirst = lockReads();
    await vi.advanceTimersByTimeAsync(LOCK_CHECK_NEGATIVE_TTL_MS + 1);
    await fix(1);
    expect(lockReads()).toBeGreaterThan(afterFirst);
    await stop();
  });

  it("still checks the lock for a different session on the same bus", async () => {
    const stop = await engineWithRoute();
    await fix(0);
    const afterFirst = lockReads();
    await fix(1, "new-session");
    expect(lockReads()).toBeGreaterThan(afterFirst);
    await stop();
  });
});

describe("trip-state direction boundary", () => {
  it.each([undefined, null, "", "sideways", 123])(
    "keeps unresolved direction %p pending",
    (direction) => {
      expect(lifecycleDirection({ sessionId: "legacy-session", direction }))
        .toBeNull();
    },
  );

  it("accepts only explicit travel directions", () => {
    expect(lifecycleDirection({ direction: "forward" })).toBe("forward");
    expect(lifecycleDirection({ direction: "reverse" })).toBe("reverse");
  });
  it("uses the default interval for an unset or blank environment value", () => {
    // AUTOMATIC_TURNAROUND_DWELL_MS= must not silently disable the dwell.
    for (const blank of [undefined, "", "  "]) expect(readIntervalMs(blank, 30_000, 0)).toBe(30_000);
    expect(readIntervalMs("0", 30_000, 0)).toBe(0);
    expect(readIntervalMs("4500.9", 30_000, 0)).toBe(4_500);
    expect(readIntervalMs("-1", 30_000, 0)).toBe(30_000);
  });
});

describe("adminOnlyReturnTrip", () => {
  it("makes the reverse ride after a forward one admin-only unless the route opts in", () => {
    expect(adminOnlyReturnTrip("forward", "reverse", {})).toBe(true);
    expect(adminOnlyReturnTrip("forward", "reverse", undefined)).toBe(true);
    expect(adminOnlyReturnTrip("forward", "reverse", { returnTripPassengerVisible: false })).toBe(true);
    expect(adminOnlyReturnTrip("forward", "reverse", { returnTripPassengerVisible: true })).toBe(false);
  });
  it("keeps every forward ride passenger-visible, after an admin-only return or a chain that began in reverse", () => {
    expect(adminOnlyReturnTrip("reverse", "forward", {})).toBe(false);
    expect(adminOnlyReturnTrip("reverse", "forward", { returnTripPassengerVisible: true })).toBe(false);
  });
  it("never makes the next lap of a loop route admin-only", () => {
    expect(adminOnlyReturnTrip("forward", "forward", {})).toBe(false);
    expect(adminOnlyReturnTrip("reverse", "reverse", {})).toBe(false);
  });
});
