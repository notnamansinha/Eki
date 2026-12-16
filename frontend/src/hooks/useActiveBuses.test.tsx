// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveBusChange } from "@/lib/liveBusStore";
import { useActiveBuses, type UseActiveBusesOptions } from "./useActiveBuses";

// The fleet store, reduced to what the hook sees: change deliveries and listener errors.
const store = vi.hoisted(() => ({
  subscribers: [] as { next: (change: LiveBusChange) => void; error?: (error: Error) => void; active: boolean }[],
}));
vi.mock("@/lib/liveBusStore", () => ({
  subscribeLiveBusChanges: (next: (change: LiveBusChange) => void, error?: (error: Error) => void) => {
    const subscriber = { next, error, active: true };
    store.subscribers.push(subscriber);
    return () => { subscriber.active = false; };
  },
}));
beforeEach(() => { store.subscribers = []; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function deliver(change: LiveBusChange) {
  act(() => store.subscribers.filter(subscriber => subscriber.active).forEach(subscriber => subscriber.next(change)));
}
function fail(error: Error) {
  act(() => store.subscribers.filter(subscriber => subscriber.active).forEach(subscriber => subscriber.error?.(error)));
}
// Synthetic fixes: P1 is where the bus was when the connection dropped.
const P1 = { lat: 23.05, lng: 72.55 };
function bus(position = P1) {
  return { busId: "qa-bus", routeId: "qa-route", sessionId: "qa-session", lat: position.lat, lng: position.lng,
    timestamp: Date.now(), backendReceivedAt: Date.now(), deviceState: "online", status: "active", tripState: "in_service" };
}

describe("useActiveBuses", () => {
  it("keeps the last live fleet through a store invalidation until the next listener snapshot", () => {
    const hook = renderHook(() => useActiveBuses());
    deliver({ type: "reset", snapshot: { "node:qa-bus_qa-route": bus() }, source: "listener" });
    expect(hook.result.current).toEqual([expect.objectContaining({ busId: "qa-bus", ...P1 })]);
    deliver({ type: "reset", snapshot: null, source: "invalidation" });
    expect(hook.result.current).toEqual([expect.objectContaining({ busId: "qa-bus", ...P1 })]);
    deliver({ type: "reset", snapshot: {}, source: "listener" });
    expect(hook.result.current).toEqual([]);
  });

  it("keeps the held fleet when a reconnect re-subscribes, until the new listener delivers", () => {
    const hook = renderHook((options: UseActiveBusesOptions) => useActiveBuses(options), {
      initialProps: { connectionGeneration: 1, resumeGeneration: 0 },
    });
    deliver({ type: "reset", snapshot: { "node:qa-bus_qa-route": bus() }, source: "listener" });
    deliver({ type: "reset", snapshot: null, source: "invalidation" });
    // useRTDBResume bumps both generations on a reconnect; each re-subscribes.
    hook.rerender({ connectionGeneration: 1, resumeGeneration: 1 });
    deliver({ type: "reset", snapshot: null, source: "invalidation" });
    hook.rerender({ connectionGeneration: 2, resumeGeneration: 1 });
    expect(hook.result.current).toEqual([expect.objectContaining({ busId: "qa-bus", ...P1 })]);
    const moved = { lat: 23.06, lng: 72.56 };
    deliver({ type: "reset", snapshot: { "node:qa-bus_qa-route": bus(moved) }, source: "listener" });
    expect(hook.result.current).toEqual([expect.objectContaining({ busId: "qa-bus", ...moved })]);
  });

  it("does not count an invalidation as a delivered snapshot", () => {
    const markSnapshotReceived = vi.fn();
    renderHook(() => useActiveBuses({ markSnapshotReceived }));
    deliver({ type: "reset", snapshot: null, source: "invalidation" });
    expect(markSnapshotReceived).not.toHaveBeenCalled();
    deliver({ type: "reset", snapshot: null, source: "listener" });
    expect(markSnapshotReceived).toHaveBeenCalledOnce();
  });

  it("drops the held fleet when the listener fails, since no reconnect will refill it", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onReadError = vi.fn();
    const hook = renderHook(() => useActiveBuses({ onReadError }));
    deliver({ type: "reset", snapshot: { "node:qa-bus_qa-route": bus() }, source: "listener" });
    // createLiveBusStore's listenerFailed: an invalidation reset, then the error.
    deliver({ type: "reset", snapshot: null, source: "invalidation" });
    fail(Object.assign(new Error("permission_denied at /publicRouteBuses"), { code: "PERMISSION_DENIED" }));
    expect(hook.result.current).toEqual([]);
    expect(onReadError).toHaveBeenCalledOnce();
  });

  it("applies upserts and removals after the held fleet is replaced", () => {
    const hook = renderHook(() => useActiveBuses());
    deliver({ type: "reset", snapshot: { "node:qa-bus_qa-route": bus() }, source: "listener" });
    deliver({ type: "reset", snapshot: null, source: "invalidation" });
    deliver({ type: "reset", snapshot: { "node:qa-bus_qa-route": bus() }, source: "listener" });
    deliver({ type: "upsert", key: "node:qa-bus-2_qa-route", value: { ...bus(), busId: "qa-bus-2" }, source: "listener" });
    expect(hook.result.current.map(entry => entry.busId)).toEqual(["qa-bus", "qa-bus-2"]);
    deliver({ type: "remove", key: "node:qa-bus_qa-route", source: "listener" });
    expect(hook.result.current.map(entry => entry.busId)).toEqual(["qa-bus-2"]);
  });
});
