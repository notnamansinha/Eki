import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listenerState = vi.hoisted(() => ({
  generation: 0,
  authGate: null as Promise<void> | null,
  success: null as null | ((snapshot: { val: () => unknown }) => void),
  failure: null as null | ((error: Error) => void),
  childChanged: null as null | ((snapshot: { key: string | null; val: () => unknown }) => void),
  unsubscribe: vi.fn(),
  routes: new Map<string, { success?: (snapshot: { val: () => unknown }) => void; changed?: (snapshot: { key: string; val: () => unknown }) => void }>(),
}));

vi.mock("firebase/database", () => ({
  ref: vi.fn((_, path) => ({ path })),
  onValue: vi.fn((reference, success, failure) => {
    if (reference.path === "publicRouteBuses") {
      listenerState.success = success;
      listenerState.failure = failure;
    } else {
      listenerState.routes.set(reference.path, { ...listenerState.routes.get(reference.path), success });
    }
    return listenerState.unsubscribe;
  }),
  onChildAdded: vi.fn(() => listenerState.unsubscribe),
  onChildChanged: vi.fn((reference, success) => {
    if (reference.path === "publicRouteBuses") listenerState.childChanged = success;
    else listenerState.routes.set(reference.path, { ...listenerState.routes.get(reference.path), changed: success });
    return listenerState.unsubscribe;
  }),
  onChildRemoved: vi.fn(() => listenerState.unsubscribe),
}));

vi.mock("./authState", () => ({ waitForAuth: vi.fn(() => listenerState.authGate ?? Promise.resolve()), getAuthVerificationGeneration: () => listenerState.generation, onAuthVerificationStarted: () => () => {} }));
vi.mock("./firebaseDatabase", () => ({ rtdb: {} }));
// Bus-listener counts only; the server-clock listener has its own suite.
vi.mock("./serverClockSync", () => ({ attachServerClock: () => () => {} }));

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("live bus listener recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.spyOn(Math, "random").mockReturnValue(1);
    listenerState.generation = 0;
    listenerState.authGate = null;
    listenerState.success = null;
    listenerState.failure = null;
    listenerState.childChanged = null;
    listenerState.unsubscribe.mockReset();
    listenerState.routes.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("invalidates stale data and attaches exactly one retry", async () => {
    const { onValue } = await import("firebase/database");
    vi.mocked(onValue).mockClear();
    const { subscribeLiveBuses } = await import("./liveBusStore");
    const next = vi.fn();
    const error = vi.fn();
    const dispose = subscribeLiveBuses(next, error);
    await flushPromises();

    listenerState.failure?.(new Error("permission denied"));
    expect(listenerState.unsubscribe).toHaveBeenCalledTimes(4);
    expect(next).toHaveBeenLastCalledWith(null, "invalidation");
    expect(error).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(onValue).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("resets backoff after an authoritative snapshot", async () => {
    const { onValue } = await import("firebase/database");
    vi.mocked(onValue).mockClear();
    const { subscribeLiveBuses } = await import("./liveBusStore");
    const dispose = subscribeLiveBuses(vi.fn());
    await flushPromises();

    listenerState.failure?.(new Error("first failure"));
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    listenerState.success?.({ val: () => null });
    listenerState.failure?.(new Error("second failure"));

    await vi.advanceTimersByTimeAsync(999);
    expect(onValue).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(onValue).toHaveBeenCalledTimes(3);
    dispose();
  });

  it("cancels a pending retry when the final subscriber leaves", async () => {
    const { onValue } = await import("firebase/database");
    vi.mocked(onValue).mockClear();
    const { subscribeLiveBuses } = await import("./liveBusStore");
    const dispose = subscribeLiveBuses(vi.fn());
    await flushPromises();

    listenerState.failure?.(new Error("terminal failure"));
    dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onValue).toHaveBeenCalledOnce();
  });

  it("continues recovery when one subscriber callback throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { onValue } = await import("firebase/database");
    vi.mocked(onValue).mockClear();
    const { subscribeLiveBuses } = await import("./liveBusStore");
    const firstDispose = subscribeLiveBuses(() => {
      throw new Error("subscriber failed");
    });
    const next = vi.fn();
    const secondDispose = subscribeLiveBuses(next);
    await flushPromises();

    listenerState.failure?.(new Error("terminal failure"));
    expect(next).toHaveBeenCalledWith(null, "invalidation");
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(onValue).toHaveBeenCalledTimes(2);

    firstDispose();
    secondDispose();
    consoleError.mockRestore();
  });

  it("delivers one changed child without replacing unrelated cached buses", async () => {
    const { subscribeLiveBusChanges, subscribeLiveBusesByRoute } =
      await import("./liveBusStore");
    const changes = vi.fn();
    const routeOne = vi.fn();
    const routeTwo = vi.fn();
    const disposeChanges = subscribeLiveBusChanges(changes);
    const disposeOne = subscribeLiveBusesByRoute("route_1", routeOne);
    const disposeTwo = subscribeLiveBusesByRoute("route_2", routeTwo);
    await flushPromises();

    listenerState.success?.({ val: () => ({
      "route:route_1": { buses: { "node:bus_1": { busId: "bus_1", routeId: "route_1", timestamp: Date.now() } } },
      "route:route_2": { buses: { "node:bus_2": { busId: "bus_2", routeId: "route_2", timestamp: Date.now() } } },
    }) });
    listenerState.routes.get("publicRouteBuses/route:route_1/buses")?.success?.({ val: () => ({
      "node:bus_1": { busId: "bus_1", routeId: "route_1", timestamp: Date.now() },
    }) });
    listenerState.routes.get("publicRouteBuses/route:route_2/buses")?.success?.({ val: () => ({
      "node:bus_2": { busId: "bus_2", routeId: "route_2", timestamp: Date.now() },
    }) });
    changes.mockClear();
    routeOne.mockClear();
    routeTwo.mockClear();

    const updated = { busId: "bus_1", routeId: "route_1", timestamp: Date.now(), speed: 30 };
    listenerState.childChanged?.({ key: "route:route_1", val: () => ({ buses: { "node:bus_1": updated } }) });
    listenerState.routes.get("publicRouteBuses/route:route_1/buses")?.changed?.({ key: "node:bus_1", val: () => updated });

    expect(changes).toHaveBeenCalledOnce();
    expect(changes).toHaveBeenCalledWith({
      type: "upsert",
      key: "node:bus_1",
      value: updated,
      source: "listener",
    });
    expect(routeOne).toHaveBeenCalledOnce();
    expect(routeOne.mock.calls[0][0]).toEqual({ "node:bus_1": updated });
    expect(routeTwo).not.toHaveBeenCalled();

    disposeChanges();
    disposeOne();
    disposeTwo();
  });
  it("keeps an offline bus in the admin fleet; passengers keep a ride in service 90 minutes and an idle device 5", async () => {
    const { BUS_EXPIRY_MS, SILENT_RIDE_RETENTION_MS } = await import("./liveBusFreshness");
    const { subscribeLiveBusChanges, subscribeLiveBusesByRoute } = await import("./liveBusStore");
    const fleet = vi.fn();
    const passenger = vi.fn();
    const disposeFleet = subscribeLiveBusChanges(fleet);
    const disposePassenger = subscribeLiveBusesByRoute("route_1", passenger);
    await flushPromises();
    const ride = { busId: "bus_1", routeId: "route_1", status: "active", sessionId: "s1", tripState: "in_service", direction: "forward",
      deviceState: "online", lat: 23, lng: 72, timestamp: Date.now() };
    const idle = { busId: "bus_2", routeId: "route_1", deviceState: "online", lat: 23, lng: 72, timestamp: Date.now() };
    const buses = { "node:bus_1": ride, "node:bus_2": idle };
    listenerState.success?.({ val: () => ({ "route:route_1": { buses } }) });
    listenerState.routes.get("publicRouteBuses/route:route_1/buses")?.success?.({ val: () => buses });
    fleet.mockClear(); passenger.mockClear();

    await vi.advanceTimersByTimeAsync(BUS_EXPIRY_MS + 1);
    expect(passenger).toHaveBeenLastCalledWith({ "node:bus_1": ride }, "expiry");
    await vi.advanceTimersByTimeAsync(SILENT_RIDE_RETENTION_MS - BUS_EXPIRY_MS - 2);
    // One delivery for the idle device; the silent ride arms one long timer, not a loop.
    expect(passenger).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2);
    expect(passenger).toHaveBeenLastCalledWith(null, "expiry");
    expect(passenger).toHaveBeenCalledTimes(2);

    // The tracker returns at 91 minutes, goes silent, and returns again at 89: the second return renews the 90.
    const route = listenerState.routes.get("publicRouteBuses/route:route_1/buses")!;
    const report = () => { const value = { ...ride, timestamp: Date.now() }; route.changed?.({ key: "node:bus_1", val: () => value }); return value; };
    await vi.advanceTimersByTimeAsync(60_000);
    let latest = report();
    expect(passenger.mock.lastCall![0]).toEqual({ "node:bus_1": latest });
    await vi.advanceTimersByTimeAsync(SILENT_RIDE_RETENTION_MS - 60_000);
    latest = report();
    await vi.advanceTimersByTimeAsync(SILENT_RIDE_RETENTION_MS - 1);
    expect(passenger.mock.lastCall![0]).toEqual({ "node:bus_1": latest });
    expect(fleet).not.toHaveBeenCalled();
    disposeFleet();
    disposePassenger();
  });
  it("shares route listeners, never opens the fleet root, and ignores old auth and detached callbacks", async () => {
    const { onValue } = await import("firebase/database"); vi.mocked(onValue).mockClear();
    const { subscribeLiveBusesByRoute, invalidateLiveBusCache } = await import("./liveBusStore");
    const first = vi.fn(); const second = vi.fn();
    const disposeFirst = subscribeLiveBusesByRoute("A", first);
    const disposeSecond = subscribeLiveBusesByRoute("A", second);
    await flushPromises();
    expect(onValue).toHaveBeenCalledOnce();
    expect(vi.mocked(onValue).mock.calls[0][0]).toEqual({ path: "publicRouteBuses/route:A/buses" });
    const old = listenerState.routes.get("publicRouteBuses/route:A/buses")!.success!;
    listenerState.generation++;
    old({ val: () => ({ secret: { timestamp: Date.now() } }) });
    expect(first).not.toHaveBeenCalled();
    invalidateLiveBusCache(); await flushPromises(); first.mockClear(); second.mockClear();
    old({ val: () => ({ secret: { timestamp: Date.now() } }) });
    expect(first).not.toHaveBeenCalled();
    const current = listenerState.routes.get("publicRouteBuses/route:A/buses")!.success!;
    disposeFirst(); expect(listenerState.unsubscribe).toHaveBeenCalledTimes(4);
    disposeSecond(); expect(listenerState.unsubscribe).toHaveBeenCalledTimes(8);
    current({ val: () => ({ ghost: { timestamp: Date.now() } }) });
    expect(second).not.toHaveBeenCalled();
  });

  it("keeps a repeated stale dispose from evicting the route's newer shared store", async () => {
    const { onValue } = await import("firebase/database"); vi.mocked(onValue).mockClear();
    const { subscribeLiveBusesByRoute } = await import("./liveBusStore");
    const disposeFirst = subscribeLiveBusesByRoute("A", vi.fn()); await flushPromises();
    disposeFirst();
    const disposeSecond = subscribeLiveBusesByRoute("A", vi.fn()); await flushPromises();
    disposeFirst();
    const disposeThird = subscribeLiveBusesByRoute("A", vi.fn()); await flushPromises();
    expect(vi.mocked(onValue).mock.calls.filter(([reference]) =>
      (reference as unknown as { path: string }).path === "publicRouteBuses/route:A/buses")).toHaveLength(2);
    disposeSecond(); disposeThird();
  });

  it("does not replay another auth generation's route cache while verification is pending", async () => {
    const { subscribeLiveBusesByRoute } = await import("./liveBusStore");
    const first = vi.fn(); const dispose = subscribeLiveBusesByRoute("A", first); await flushPromises();
    listenerState.routes.get("publicRouteBuses/route:A/buses")!.success!({ val: () => ({ "node:bus": { timestamp: Date.now() } }) });
    expect(first).toHaveBeenLastCalledWith({ "node:bus": { timestamp: expect.any(Number) } }, "listener");
    listenerState.generation++;
    let release!: () => void;
    listenerState.authGate = new Promise<void>(resolve => { release = resolve; });
    const next = vi.fn(); const disposeNext = subscribeLiveBusesByRoute("A", next);
    expect(next.mock.calls.some(([snapshot]) => snapshot?.["node:bus"])).toBe(false);
    release(); await flushPromises(); disposeNext(); dispose();
  });
});
