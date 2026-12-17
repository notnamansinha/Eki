// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIRST_LOAD_GRACE_MS, useRTDBResume } from "./useRTDBResume";

const sdk = vi.hoisted(() => ({
  connected: null as null | ((snapshot: { val: () => boolean }) => void),
  offline: vi.fn(), online: vi.fn(), invalidate: vi.fn(), unsubscribe: vi.fn(),
}));
vi.mock("firebase/database", () => ({
  ref: vi.fn(), goOffline: sdk.offline, goOnline: sdk.online,
  onValue: (_ref: unknown, callback: typeof sdk.connected) => { sdk.connected = callback; return sdk.unsubscribe; },
}));
vi.mock("@/lib/firebaseDatabase", () => ({ rtdb: {} }));
vi.mock("@/lib/liveBusStore", () => ({ invalidateLiveBusCache: sdk.invalidate }));
vi.mock("@/lib/telemetryTrace", () => ({ recordRealtimeConnection: vi.fn() }));
let visible = true;
let online = true;
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); visible = true; online = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
function visibility(value: boolean) {
  visible = value; act(() => document.dispatchEvent(new Event("visibilitychange")));
}
function connection(value: boolean) { act(() => sdk.connected!({ val: () => value })); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
function ready() {
  const hook = renderHook(() => useRTDBResume());
  connection(true); act(() => hook.result.current.markSnapshotReceived());
  return hook;
}

describe("RTDB first load (#680)", () => {
  it("reports loading, not an outage, until the first snapshot on a healthy connection", async () => {
    const hook = renderHook(() => useRTDBResume());
    expect(hook.result.current.isLoading).toBe(true);
    connection(false); expect(hook.result.current.isLoading).toBe(true);
    connection(true); await advance(FIRST_LOAD_GRACE_MS - 1);
    expect(hook.result.current.isLoading).toBe(true); expect(hook.result.current.isResuming).toBe(true);
    act(() => hook.result.current.markSnapshotReceived());
    expect(hook.result.current.isLoading).toBe(false); expect(hook.result.current.isResuming).toBe(false);
    await advance(FIRST_LOAD_GRACE_MS);
    connection(false);
    expect(hook.result.current.isLoading).toBe(false); expect(hook.result.current.isResuming).toBe(true);
  });
  it("stops calling a first connection that never arrives loading after the grace period", async () => {
    const hook = renderHook(() => useRTDBResume()); connection(false);
    await advance(FIRST_LOAD_GRACE_MS - 1); expect(hook.result.current.isLoading).toBe(true);
    await advance(1);
    expect(hook.result.current.isLoading).toBe(false); expect(hook.result.current.isResuming).toBe(true);
  });
  it("treats a page opened offline as an outage at once", () => {
    online = false;
    const hook = renderHook(() => useRTDBResume());
    expect(hook.result.current.isLoading).toBe(false); expect(hook.result.current.isResuming).toBe(true);
  });
});

// NEW-6, 14 Dec 2026 ride: a hidden tab's reopened socket showed "no buses" and
// "check your connection" while the browser was online.
describe("RTDB reconnect grace", () => {
  it("calls a drop after live data a reconnect for the grace period, then an outage", async () => {
    const hook = ready();
    expect(hook.result.current.isReconnecting).toBe(false);
    connection(false);
    expect(hook.result.current.isResuming).toBe(true);
    expect(hook.result.current.isReconnecting).toBe(true);
    await advance(FIRST_LOAD_GRACE_MS - 1); expect(hook.result.current.isReconnecting).toBe(true);
    await advance(1); expect(hook.result.current.isReconnecting).toBe(false);
    expect(hook.result.current.isResuming).toBe(true); expect(hook.result.current.isLoading).toBe(false);
  });
  it("counts the grace from the return of a hidden tab whose socket was closed", async () => {
    const hook = ready(); visibility(false); await advance(30_000); connection(false);
    await advance(5 * 60_000);
    expect(hook.result.current.isReconnecting).toBe(true);
    visibility(true); await advance(FIRST_LOAD_GRACE_MS - 1);
    expect(hook.result.current.isReconnecting).toBe(true);
    connection(true); act(() => hook.result.current.markSnapshotReceived());
    expect(hook.result.current.isReconnecting).toBe(false); expect(hook.result.current.isResuming).toBe(false);
  });
  it("does not restart the grace while the socket flaps", async () => {
    const hook = ready(); connection(false); await advance(4_000);
    connection(true); await advance(1_000); connection(false); await advance(4_000);
    connection(true); await advance(500); connection(false);
    expect(hook.result.current.isReconnecting).toBe(true);
    await advance(FIRST_LOAD_GRACE_MS - 9_500);
    expect(hook.result.current.isReconnecting).toBe(false);
    connection(true); connection(false); await advance(100);
    expect(hook.result.current.isReconnecting).toBe(false);
  });
  it("starts a new grace for the next drop once live data returned", async () => {
    const hook = ready(); connection(false); await advance(FIRST_LOAD_GRACE_MS);
    expect(hook.result.current.isReconnecting).toBe(false);
    connection(true); act(() => hook.result.current.markSnapshotReceived());
    connection(false); expect(hook.result.current.isReconnecting).toBe(true);
  });
  it("shows the outage at once when the browser goes offline", async () => {
    const hook = ready(); connection(false); expect(hook.result.current.isReconnecting).toBe(true);
    online = false; act(() => window.dispatchEvent(new Event("offline")));
    expect(hook.result.current.isReconnecting).toBe(false);
    const fresh = ready(); online = false; act(() => window.dispatchEvent(new Event("offline")));
    expect(fresh.result.current.isReconnecting).toBe(false); expect(fresh.result.current.isResuming).toBe(true);
  });
  it("leaves the first load as loading, not reconnecting", async () => {
    const hook = renderHook(() => useRTDBResume()); connection(false);
    expect(hook.result.current.isReconnecting).toBe(false); expect(hook.result.current.isLoading).toBe(true);
    await advance(FIRST_LOAD_GRACE_MS);
    expect(hook.result.current.isReconnecting).toBe(false); expect(hook.result.current.isLoading).toBe(false);
  });
});

describe("RTDB resume gate", () => {
  it("preserves a healthy fleet and connection across a short tab switch", async () => {
    const hook = ready(); const before = hook.result.current;
    visibility(false); await advance(1_000); visibility(true); await advance(10_000);
    expect(sdk.offline).not.toHaveBeenCalled(); expect(sdk.online).not.toHaveBeenCalled();
    expect(sdk.invalidate).not.toHaveBeenCalled();
    expect(hook.result.current.resumeGeneration).toBe(before.resumeGeneration);
    expect(hook.result.current.isResuming).toBe(false);
  });
  it("ignores duplicate browser-online notifications on a healthy connection", async () => {
    ready(); act(() => { window.dispatchEvent(new Event("online")); window.dispatchEvent(new Event("online")); });
    await advance(10_000); expect(sdk.offline).not.toHaveBeenCalled(); expect(sdk.invalidate).not.toHaveBeenCalled();
  });
  it("debounces a long suspension before performing one refresh", async () => {
    const hook = ready(); visibility(false); await advance(30_000); visibility(true);
    expect(sdk.offline).toHaveBeenCalledOnce(); expect(sdk.online).not.toHaveBeenCalled(); await advance(2_000);
    expect(sdk.offline).toHaveBeenCalledTimes(2); expect(sdk.online).toHaveBeenCalledOnce();
    expect(hook.result.current.isResuming).toBe(true);
  });
  it("lets natural SDK recovery cancel an unnecessary forced handshake", async () => {
    ready(); connection(false); await advance(500); connection(true); await advance(5_000);
    expect(sdk.invalidate).toHaveBeenCalledOnce(); expect(sdk.offline).not.toHaveBeenCalled();
  });
  it("debounces offline/online flaps, waits for visibility and suppresses cooldown duplicates", async () => {
    const hook = ready();
    online = false; act(() => window.dispatchEvent(new Event("offline")));
    await advance(10_000); expect(sdk.offline).not.toHaveBeenCalled();
    visibility(false); online = true; act(() => window.dispatchEvent(new Event("online")));
    await advance(2_000); expect(sdk.offline).not.toHaveBeenCalled();
    visibility(true); await advance(500);
    act(() => window.dispatchEvent(new Event("online"))); await advance(800);
    expect(sdk.offline).not.toHaveBeenCalled(); await advance(500);
    expect(sdk.offline).toHaveBeenCalledOnce();
    act(() => window.dispatchEvent(new Event("online"))); await advance(1_000);
    expect(sdk.offline).toHaveBeenCalledOnce();
    connection(true); expect(hook.result.current.isResuming).toBe(true);
    act(() => hook.result.current.markSnapshotReceived()); expect(hook.result.current.isResuming).toBe(false);
  });
  it("ignores initial disconnected metadata and cancels pending work on unmount", async () => {
    const hook = renderHook(() => useRTDBResume()); connection(false);
    act(() => window.dispatchEvent(new Event("online"))); await advance(5_000);
    expect(sdk.offline).not.toHaveBeenCalled(); expect(sdk.invalidate).not.toHaveBeenCalled();
    connection(true); connection(false); hook.unmount(); await advance(10_000);
    expect(sdk.offline).not.toHaveBeenCalled(); expect(sdk.unsubscribe).toHaveBeenCalledOnce();
    const invalidations = sdk.invalidate.mock.calls.length;
    connection(true); connection(false); expect(sdk.invalidate).toHaveBeenCalledTimes(invalidations);
  });
  it("keeps the socket when the page is hidden for less than 30 seconds", async () => {
    ready(); visibility(false); await advance(29_999); visibility(true); await advance(10_000);
    expect(sdk.offline).not.toHaveBeenCalled(); expect(sdk.online).not.toHaveBeenCalled();
  });
  it("goes offline once the page has been hidden for 30 seconds and reconnects on return", async () => {
    const hook = ready(); visibility(false); await advance(30_000);
    expect(sdk.offline).toHaveBeenCalledOnce(); expect(sdk.online).not.toHaveBeenCalled();
    connection(false); await advance(60_000);
    expect(sdk.offline).toHaveBeenCalledOnce(); expect(sdk.online).not.toHaveBeenCalled();
    visibility(true); await advance(2_000);
    expect(sdk.offline).toHaveBeenCalledTimes(2); expect(sdk.online).toHaveBeenCalledOnce();
    expect(hook.result.current.isResuming).toBe(true);
    connection(true); act(() => hook.result.current.markSnapshotReceived());
    expect(hook.result.current.isResuming).toBe(false);
  });
  it("does not stay offline when returning inside the reconnect cooldown", async () => {
    ready(); visibility(false); await advance(30_000); connection(false);
    visibility(true); await advance(2_000); expect(sdk.online).toHaveBeenCalledOnce();
    visibility(false); await advance(30_000); connection(false);
    visibility(true); await advance(2_000); expect(sdk.online).toHaveBeenCalledTimes(2);
  });
  it("reopens a hidden-offline socket even when return lands in the cooldown window", async () => {
    ready(); visibility(false); await advance(30_000); connection(false);
    visibility(true); await advance(2_000); expect(sdk.online).toHaveBeenCalledOnce();
    connection(true); visibility(false); await advance(30_000); connection(false);
    visibility(true); await advance(100);
    window.dispatchEvent(new Event("online")); await advance(2_000);
    expect(sdk.online).toHaveBeenCalledTimes(2);
  });
  it("still reconnects when the page flickers hidden and visible again while offline", async () => {
    ready(); visibility(false); await advance(30_000); connection(false);
    visibility(true); await advance(300); visibility(false); await advance(100);
    visibility(true); await advance(2_000);
    expect(sdk.online).toHaveBeenCalledOnce();
  });
  it("starts the hidden timer when mounted on an already hidden page and cleans up on unmount", async () => {
    visible = false; const hook = renderHook(() => useRTDBResume()); await advance(30_000);
    expect(sdk.offline).toHaveBeenCalledOnce(); hook.unmount();
    expect(sdk.online).toHaveBeenCalledOnce();
  });
  it("cancels the hidden timer when the page returns before it fires", async () => {
    ready(); visibility(false); await advance(20_000); visibility(true); await advance(20_000);
    visibility(false); await advance(20_000); expect(sdk.offline).not.toHaveBeenCalled();
  });
  it("a second short hide does not inherit the first hide's timer", async () => {
    // Without the cancel on return, the first hide's 30 s timer would fire
    // 10 s into the second hide (20 + 5 + 5 s) while the page is hidden again.
    ready(); visibility(false); await advance(20_000); visibility(true); await advance(5_000);
    visibility(false); await advance(10_000); expect(sdk.offline).not.toHaveBeenCalled();
  });
  // Review c2: flapping around the 30 s threshold. Each return owes exactly one
  // forced handshake and one resume generation; a re-hide before it fires
  // neither starts a second hidden timer nor loses the reconnect.
  it("flaps around the 30 s threshold with one offline, one handshake and one resume generation per return", async () => {
    const hook = ready(); const start = hook.result.current;
    visibility(false); await advance(29_999); visibility(true); await advance(1);
    visibility(false); await advance(29_999); visibility(true); await advance(10_000);
    expect(sdk.offline).not.toHaveBeenCalled(); expect(hook.result.current.resumeGeneration).toBe(start.resumeGeneration);
    visibility(false); await advance(30_000); connection(false); expect(sdk.offline).toHaveBeenCalledOnce();
    visibility(true); await advance(300); visibility(false); await advance(60_000);
    expect(sdk.offline).toHaveBeenCalledOnce(); expect(sdk.online).not.toHaveBeenCalled();
    visibility(true); await advance(2_000);
    expect(sdk.offline).toHaveBeenCalledTimes(2); expect(sdk.online).toHaveBeenCalledOnce();
    expect(hook.result.current.resumeGeneration).toBe(start.resumeGeneration + 1);
    connection(true);
    expect(hook.result.current.connectionGeneration).toBe(start.connectionGeneration + 1);
    await advance(10_000); expect(sdk.online).toHaveBeenCalledOnce();
  });
  it("reopens the shared socket once when unmounted between the return and its handshake", async () => {
    const hook = ready(); visibility(false); await advance(30_000); connection(false);
    visibility(true); await advance(300); hook.unmount();
    expect(sdk.online).toHaveBeenCalledOnce(); await advance(5_000);
    expect(sdk.offline).toHaveBeenCalledOnce(); expect(sdk.online).toHaveBeenCalledOnce();
  });
  it("returns while the browser is offline, then reopens the socket on online", async () => {
    ready(); visibility(false); await advance(30_000);
    expect(sdk.offline).toHaveBeenCalledOnce(); connection(false);
    online = false; act(() => window.dispatchEvent(new Event("offline")));
    visibility(true); await advance(5_000);
    expect(sdk.online).not.toHaveBeenCalled();
    online = true; act(() => window.dispatchEvent(new Event("online"))); await advance(2_000);
    expect(sdk.offline).toHaveBeenCalledTimes(2); expect(sdk.online).toHaveBeenCalledOnce();
  });
});
