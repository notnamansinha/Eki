import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listeners: [] as Array<{ next: (snapshot: any) => void; error: (error: unknown) => void; unsubscribe: ReturnType<typeof vi.fn> }>,
  collections: [] as string[],
}));
vi.mock("../lib/firebaseAdmin", () => ({
  db: {
    collection: (name: string) => ({
      onSnapshot: (next: (snapshot: any) => void, error: (error: unknown) => void) => {
        state.collections.push(name);
        const unsubscribe = vi.fn();
        state.listeners.push({ next, error, unsubscribe });
        return unsubscribe;
      },
    }),
  },
  rtdb: {},
}));

import { subscribeRouteCatalog, type RouteCatalogSnapshot } from "./routeCatalogWatcher";

const doc = (id: string) => ({ id, data: () => ({ name: id }) });
function snapshot(ids: string[], changes: Array<["added" | "modified" | "removed", string]>): RouteCatalogSnapshot {
  return { docs: ids.map(doc), docChanges: () => changes.map(([type, id]) => ({ type, doc: doc(id) })) };
}
function recorder() {
  const seen: Array<{ initial: boolean; changes: string[] }> = [];
  const errors: unknown[] = [];
  return {
    seen, errors,
    subscriber: {
      snapshot: (value: RouteCatalogSnapshot, initial: boolean) => {
        seen.push({ initial, changes: value.docChanges().map(change => `${change.type}:${change.doc.id}`) });
      },
      error: (error: unknown) => { errors.push(error); },
    },
  };
}

let stops: Array<() => void> = [];
beforeEach(() => { state.listeners.length = 0; state.collections.length = 0; stops = []; });
afterEach(() => { for (const stop of stops) stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("shared route catalog listener", () => {
  it("attaches one routes listener for two subscribers and detaches it only when both leave", () => {
    const telemetry = recorder(), tripState = recorder();
    const stopTelemetry = subscribeRouteCatalog(telemetry.subscriber);
    const stopTripState = subscribeRouteCatalog(tripState.subscriber);
    expect(state.listeners).toHaveLength(1);
    expect(state.collections).toEqual(["routes"]);

    state.listeners[0].next(snapshot(["a", "b"], [["added", "a"], ["added", "b"]]));
    state.listeners[0].next(snapshot(["a"], [["removed", "b"]]));
    for (const { seen } of [telemetry, tripState]) {
      expect(seen).toEqual([{ initial: true, changes: ["added:a", "added:b"] }, { initial: false, changes: ["removed:b"] }]);
    }

    stopTelemetry(); stopTelemetry();
    expect(state.listeners[0].unsubscribe).not.toHaveBeenCalled();
    state.listeners[0].next(snapshot(["a", "c"], [["added", "c"]]));
    expect(telemetry.seen).toHaveLength(2);
    expect(tripState.seen).toHaveLength(3);

    stopTripState();
    expect(state.listeners[0].unsubscribe).toHaveBeenCalledOnce();
    expect(state.listeners).toHaveLength(1);
  });

  it("replays every current route to a subscriber that joins after the first snapshot", () => {
    const first = recorder(), late = recorder();
    stops.push(subscribeRouteCatalog(first.subscriber));
    state.listeners[0].next(snapshot(["a", "b"], [["added", "a"], ["added", "b"]]));
    state.listeners[0].next(snapshot(["a", "b"], [["modified", "b"]]));

    stops.push(subscribeRouteCatalog(late.subscriber));
    expect(state.listeners).toHaveLength(1);
    expect(late.seen).toEqual([{ initial: true, changes: ["added:a", "added:b"] }]);
  });

  it("does not replay before the first snapshot, so a late subscriber gets the initial snapshot once", () => {
    const first = recorder(), late = recorder();
    stops.push(subscribeRouteCatalog(first.subscriber), subscribeRouteCatalog(late.subscriber));
    expect(late.seen).toEqual([]);
    state.listeners[0].next(snapshot(["a"], [["added", "a"]]));
    expect(late.seen).toEqual([{ initial: true, changes: ["added:a"] }]);
  });

  it("reattaches once after an error with a 1 s doubling backoff and ignores the old listener", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const telemetry = recorder(), tripState = recorder();
    stops.push(subscribeRouteCatalog(telemetry.subscriber), subscribeRouteCatalog(tripState.subscriber));
    state.listeners[0].next(snapshot(["a"], [["added", "a"]]));

    state.listeners[0].error(new Error("disconnect"));
    state.listeners[0].error(new Error("late duplicate"));
    expect(telemetry.errors).toHaveLength(1);
    expect(tripState.errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.listeners).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.listeners).toHaveLength(2);

    state.listeners[1].error(new Error("still down"));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(state.listeners).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.listeners).toHaveLength(3);

    state.listeners[0].next(snapshot(["stale"], [["added", "stale"]]));
    state.listeners[2].next(snapshot(["a"], [["added", "a"]]));
    for (const { seen } of [telemetry, tripState]) {
      expect(seen).toEqual([{ initial: true, changes: ["added:a"] }, { initial: true, changes: ["added:a"] }]);
    }
  });

  it("cancels a pending reconnect when the last subscriber leaves", async () => {
    vi.useFakeTimers();
    const only = recorder();
    const stop = subscribeRouteCatalog(only.subscriber);
    state.listeners[0].error(new Error("disconnect"));
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.listeners).toHaveLength(1);

    stops.push(subscribeRouteCatalog(only.subscriber));
    expect(state.listeners).toHaveLength(2);
  });

  it("gives a subscriber that joins during the reconnect backoff the reattached listener's initial snapshot, without a second listener", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const telemetry = recorder(), tripState = recorder();
    stops.push(subscribeRouteCatalog(telemetry.subscriber));
    state.listeners[0].next(snapshot(["a"], [["added", "a"]]));
    state.listeners[0].error(new Error("disconnect"));
    // The trip engine starts (leadership) while the shared listener waits to reattach.
    stops.push(subscribeRouteCatalog(tripState.subscriber));
    expect(state.listeners).toHaveLength(1);
    expect(tripState.seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.listeners).toHaveLength(2);
    state.listeners[1].next(snapshot(["b"], [["added", "b"]]));
    expect(tripState.seen).toEqual([{ initial: true, changes: ["added:b"] }]);
    expect(telemetry.seen.at(-1)).toEqual({ initial: true, changes: ["added:b"] });
    // A delivered snapshot resets the backoff to 1 s.
    state.listeners[1].error(new Error("disconnect again"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.listeners).toHaveLength(3);
  });

  it("keeps delivering to the other subscriber when one throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const healthy = recorder();
    stops.push(subscribeRouteCatalog({ snapshot: () => { throw new Error("subscriber bug"); }, error: () => undefined }));
    stops.push(subscribeRouteCatalog(healthy.subscriber));
    state.listeners[0].next(snapshot(["a"], [["added", "a"]]));
    expect(healthy.seen).toEqual([{ initial: true, changes: ["added:a"] }]);
  });
});
