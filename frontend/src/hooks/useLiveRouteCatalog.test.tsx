// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
type Snapshot = { val: () => unknown };
type Listener = { receive: (snapshot: Snapshot) => void; fail: (error?: Error) => void };
const state = vi.hoisted(() => ({ generation: 0, user: { uid: "passenger" } as { uid: string } | null,
  listeners: new Map<string, Listener>(), detach: vi.fn() }));
vi.mock("firebase/database", () => ({ ref: (_: unknown, path: string) => path,
  onValue: (path: string, receive: Listener["receive"], fail: Listener["fail"]) => { state.listeners.set(path, { receive, fail }); return state.detach; } }));
vi.mock("@/lib/firebaseDatabase", () => ({ rtdb: {} }));
vi.mock("@/lib/authState", () => ({ waitForAuth: async () => {}, getAuthVerificationGeneration: () => state.generation }));
vi.mock("./useAuth", () => ({ useAuth: () => ({ user: state.user, loading: false, roleError: null }) }));
import { useLiveRouteCatalog } from "./useLiveRouteCatalog";
import { CATALOG_RECEIPT_BUCKET_MS, SIGNAL_LOST_MS as LIVE_SIGNAL_LOST_MS, SILENT_RIDE_RETENTION_MS } from "@/lib/liveBusFreshness";
// Catalog receipts are 30 s leases: one bucket of allowance beyond live signal loss.
const SIGNAL_LOST_MS = LIVE_SIGNAL_LOST_MS + CATALOG_RECEIPT_BUCKET_MS;
import { setServerTimeOffset } from "@/lib/serverClock";
const markerPath = "clientProjectionStatus/public", catalogPath = "liveRouteCatalog/values";
const flush = async () => { for (let step = 0; step < 4; step++) await Promise.resolve(); };
const emit = (path: string, value: unknown) => state.listeners.get(path)!.receive({ val: () => value });
const ready = () => emit(markerPath, { schemaVersion: 1, ready: true });
beforeEach(() => { vi.useFakeTimers(); state.generation = 0; state.user = { uid: "passenger" }; state.listeners.clear(); state.detach.mockClear(); });
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); setServerTimeOffset(0); });
describe("route catalog freshness and access", () => {
  it("expires each preview at the configured deadline without another database event", async () => {
    const at = Date.now(); const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { ready(); emit(catalogPath, { "route:A": { active: 1, available: 2, freshestAt: at,
      activeReceipts: [at], availableReceipts: [at - SIGNAL_LOST_MS + 999, at] } }); });
    expect(result.current.catalog.A.available).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(result.current.catalog.A.available).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGNAL_LOST_MS); });
    expect(result.current.catalog.A).toMatchObject({ active: 0, available: 0 });
  });
  it("uses configured expiry and rejects stale or far future preview receipts", async () => {
    const now = Date.now(); const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { ready(); emit(catalogPath, { "route:A": { active: 0, available: 2, freshestAt: now,
      availableReceipts: [now - SIGNAL_LOST_MS - 1, now + 10_001] } }); });
    expect(result.current.catalog.A.available).toBe(0);
  });
  it.each([["2 min ahead", 120_000], ["15 s behind", -15_000]])("counts a fresh receipt on the server timeline when the device clock is %s", async (_label, skew) => {
    // Backend receipts are 30 s-floored server times.
    const serverTime = 1_800_000_000_000; const receipt = Math.floor(serverTime / 30_000) * 30_000;
    vi.setSystemTime(serverTime + skew);
    const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { emit(".info/serverTimeOffset", -skew); ready(); emit(catalogPath, { "route:A": { active: 1, available: 1, freshestAt: receipt,
      activeReceipts: [receipt], availableReceipts: [receipt] } }); });
    expect(result.current.catalog.A).toMatchObject({ active: 1, available: 1 });
  });
  it("hides cross-generation data immediately and reports permission denial with recovery", async () => {
    const { result, rerender } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    const old = state.listeners.get(catalogPath)!.receive;
    act(() => { ready(); old({ val: () => ({ "route:A": { active: 1, available: 0, freshestAt: 0, activeReceipts: [Date.now()] } }) }); });
    expect(result.current.catalog.A.active).toBe(1);
    state.generation++; state.user = null; rerender();
    expect(result.current.catalog).toEqual({});
    act(() => old({ val: () => ({ "route:A": { active: 9, available: 0, freshestAt: 0 } }) }));
    expect(result.current.catalog).toEqual({});
    state.user = { uid: "next" }; rerender(); await act(flush);
    act(() => state.listeners.get(catalogPath)!.fail());
    expect(result.current.error).toBeTruthy(); expect(result.current.catalogReady).toBe(false);
    act(() => result.current.retry()); await act(flush);
    act(() => { ready(); emit(catalogPath, null); });
    expect(result.current.error).toBeNull(); expect(result.current.catalogReady).toBe(true);
  });
  it("flags a permission denial separately from a connection failure", async () => {
    const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => state.listeners.get(catalogPath)!.fail(Object.assign(new Error("permission_denied at /liveRouteCatalog/values"), { code: "PERMISSION_DENIED" })));
    expect(result.current.accessDenied).toBe(true);
    expect(result.current.error).not.toMatch(/connection/);
    await act(async () => { await vi.runOnlyPendingTimersAsync(); }); await act(flush);
    // A retry's network error is not evidence that access returned.
    act(() => state.listeners.get(catalogPath)!.fail(new Error("disconnected")));
    expect(result.current.accessDenied).toBe(true);
    expect(result.current.error).not.toMatch(/connection/);
    await act(async () => { await vi.runOnlyPendingTimersAsync(); }); await act(flush);
    act(() => { ready(); emit(catalogPath, null); });
    expect(result.current.error).toBeNull(); expect(result.current.accessDenied).toBe(false);
  });
  it("gives connection advice for a failure that was never a denial", async () => {
    const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => state.listeners.get(catalogPath)!.fail(new Error("disconnected")));
    expect(result.current.accessDenied).toBe(false);
    expect(result.current.error).toMatch(/Check your connection/);
  });
  it("fails closed for legacy durable counts and malformed active leases", async () => {
    const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { ready(); emit(catalogPath, { "route:legacy": { active: 8 }, "route:bad": { active: 1, activeReceipts: [NaN] } }); });
    expect(result.current.catalog.legacy.active).toBe(0);
    expect(result.current.catalog.bad).toBeUndefined();
  });
  it("says when a ride whose tracker is silent was last seen, without counting it as live, for 90 minutes", async () => {
    const lastFix = Date.now() - 45 * 60_000; const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { ready(); emit(catalogPath, { "route:A": { active: 0, available: 0, freshestAt: 0, inServiceReceipts: [lastFix - 600_000, lastFix] } }); });
    expect(result.current.catalog.A).toMatchObject({ active: 0, available: 0, lastSeenAt: lastFix });
    await act(async () => { await vi.advanceTimersByTimeAsync(SILENT_RIDE_RETENTION_MS - 45 * 60_000 - 1_000); });
    expect(result.current.catalog.A.lastSeenAt).toBe(lastFix);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(result.current.catalog.A.lastSeenAt).toBeUndefined();
  });
  it("hands over from live to last seen when the tracker goes silent, with no further write", async () => {
    const at = Date.now(); const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { ready(); emit(catalogPath, { "route:A": { active: 1, available: 0, freshestAt: at, activeReceipts: [at], inServiceReceipts: [at] } }); });
    for (let second = 0; second <= 120; second++) {
      const { active, available, lastSeenAt } = result.current.catalog.A;
      expect([second, active + available > 0 || lastSeenAt === at]).toEqual([second, true]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    }
    expect(result.current.catalog.A).toMatchObject({ active: 0, lastSeenAt: at });
    // The ride ended: gone with that delivery.
    act(() => emit(catalogPath, { "route:A": { active: 0, available: 0, freshestAt: 0 } }));
    expect(result.current.catalog.A.lastSeenAt).toBeUndefined();
  });
  it("judges the last-seen time on the server timeline and ignores a far future one", async () => {
    const serverTime = 1_800_000_000_000; vi.setSystemTime(serverTime + 2 * 60 * 60_000);
    const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { emit(".info/serverTimeOffset", -2 * 60 * 60_000); ready(); emit(catalogPath, {
      "route:A": { active: 0, available: 0, freshestAt: 0, inServiceReceipts: [serverTime - 600_000] },
      "route:B": { active: 0, available: 0, freshestAt: 0, inServiceReceipts: [serverTime + 10_001] } }); });
    expect(result.current.catalog.A.lastSeenAt).toBe(serverTime - 600_000);
    expect(result.current.catalog.B.lastSeenAt).toBeUndefined();
  });
  it.each([undefined, null, "soon", [NaN], ["1"], { at: 1 }])("keeps a route whose in-service receipts are missing or malformed (%j), as from an older backend", async inServiceReceipts => {
    const at = Date.now(); const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    act(() => { ready(); emit(catalogPath, { "route:A": { active: 1, available: 0, freshestAt: at, activeReceipts: [at], inServiceReceipts } }); });
    expect(result.current.catalog.A).toMatchObject({ active: 1, available: 0 });
    expect(result.current.catalog.A.lastSeenAt).toBeUndefined();
  });
  it("accepts projection schemaVersion 1 and 2 and rejects any other version", async () => {
    const { result } = renderHook(() => useLiveRouteCatalog()); await act(flush);
    for (const [schemaVersion, accepted] of [[1, true], [2, true], [3, false], [0, false], [undefined, false]] as const) {
      act(() => { emit(markerPath, { schemaVersion, ready: true }); });
      expect([schemaVersion, result.current.projectionReady]).toEqual([schemaVersion, accepted]);
    }
    act(() => { emit(markerPath, { schemaVersion: 2, ready: false }); });
    expect(result.current.projectionReady).toBe(false);
  });
});

it("does not drop a bus that reports every second just because its 30 s lease bucket is about to roll over", async () => {
  const { isCatalogReceiptLost, SIGNAL_LOST_MS: live } = await import("@/lib/liveBusFreshness");
  const now = 1_800_000_029_999;
  const bucket = Math.floor(now / 30_000) * 30_000;
  expect(now - bucket).toBeGreaterThanOrEqual(live - 1);
  expect(isCatalogReceiptLost(bucket, now + 2_000)).toBe(false);
  expect(isCatalogReceiptLost(bucket - 30_000, now)).toBe(false);
  expect(isCatalogReceiptLost(now - live - CATALOG_RECEIPT_BUCKET_MS - 1, now)).toBe(true);
});
