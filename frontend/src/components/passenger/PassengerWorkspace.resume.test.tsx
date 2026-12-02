// @vitest-environment jsdom
import { lazy, Suspense, useCallback, useReducer, useSyncExternalStore, type ComponentType } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialRTDBResumeLifecycle, reduceRTDBResumeLifecycle, type RTDBResumeAction } from "@/hooks/rtdbResumeState";
import PassengerWorkspace from "./PassengerWorkspace";

// Issue #585 §5 step 6(e): with no route streamed on home, nothing but the
// catalog's recovery can acknowledge a resume, so the resume state must still
// clear there. useRTDBResume runs the real lifecycle reducer; the catalog is
// modelled like useLiveRouteCatalog, which reports nothing ready for a new
// recovery key until it has delivered again under that key.
const fixture = vi.hoisted(() => ({
  attached: 0, user: { uid: "passenger", role: "passenger" },
  dispatch: null as null | ((action: RTDBResumeAction) => void),
  isResuming: true, deliveredKey: "", revision: 0, observers: new Set<() => void>(),
}));
const observe = (next: () => void) => { fixture.observers.add(next); return () => { fixture.observers.delete(next); }; };
const revision = () => fixture.revision;
const routes = ["A", "B"].map(id => ({ id, name: id, stops: [{ id: "origin", name: "Origin", lat: 23, lng: 72 }, { id: "end", name: "End", lat: 23.01, lng: 72.01 }] }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: fixture.user, loading: false }) }));
vi.mock("@/hooks/usePassengerRouteConfig", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes, error: null, retry: vi.fn() }) }));
vi.mock("@/hooks/useSettings", () => ({ useSettings: () => ({ settings: {} }) }));
vi.mock("@/hooks/useRideChatUnread", () => ({ useRideChatUnread: () => 0 }));
vi.mock("@/lib/authState", () => ({ getAuthVerificationGeneration: () => 0, waitForAuth: () => Promise.resolve() }));
vi.mock("@/lib/joinedRideStatus", () => ({ getJoinedRideStatus: vi.fn() }));
vi.mock("@/hooks/useRTDBResume", () => ({ useRTDBResume: () => {
  const [lifecycle, dispatch] = useReducer(reduceRTDBResumeLifecycle, initialRTDBResumeLifecycle);
  // Stable like the real hook's useCallback, so effects that depend on it do not re-run every render.
  const markSnapshotReceived = useCallback(() => dispatch({ type: "snapshot-received" }), []);
  fixture.dispatch = dispatch;
  fixture.isResuming = !lifecycle.connected || lifecycle.awaitingSnapshot;
  return { isConnected: lifecycle.connected, isResuming: fixture.isResuming, resumeGeneration: lifecycle.resumeGeneration,
    connectionGeneration: lifecycle.connectionGeneration, markSnapshotReceived };
} }));
const catalogReady = { catalog: { A: { active: 1, available: 0 }, B: { active: 1, available: 0 } }, projectionReady: true, catalogReady: true, error: null, accessDenied: false, retry: () => {} };
const catalogPending = { ...catalogReady, catalog: {}, projectionReady: false, catalogReady: false };
vi.mock("@/hooks/useLiveRouteCatalog", () => ({ useLiveRouteCatalog: (recoveryKey: string) => {
  useSyncExternalStore(observe, revision);
  return fixture.deliveredKey === recoveryKey ? catalogReady : catalogPending;
} }));
vi.mock("@/lib/liveBusStore", () => ({ invalidateLiveBusCache: vi.fn(), retryClientRouteData: vi.fn(),
  subscribeLiveBusChangesByRoute: () => { fixture.attached += 1; return () => { fixture.attached -= 1; }; } }));
vi.mock("next/dynamic", () => ({ default: (loader: () => Promise<{ default: ComponentType<Record<string, unknown>> }>) => {
  const Loaded = lazy(loader); return function TestDynamic(props: Record<string, unknown>) { return <Suspense><Loaded {...props} /></Suspense>; };
} }));
vi.mock("@/components/maps/PassengerTrackingMap", () => ({ default: () => <div>Map</div> }));
vi.mock("@/components/passenger/PassengerBoardingView", () => ({ default: () => <div>Boarding</div> }));
vi.mock("@/components/passenger/ui/RouteCarousel", () => ({ default: ({ onClick }: { onClick: (route: string) => void }) => <button onClick={() => onClick("A")}>Track A</button> }));
vi.mock("@/components/passenger/AccountTab", () => ({ default: () => <div>Account</div> }));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: () => <div>Chat</div> }));
vi.mock("@/components/shared/FeedbackModal", () => ({ default: () => <div>Feedback</div> }));

const flush = async () => { for (let step = 0; step < 5; step++) await Promise.resolve(); };
/** The catalog delivers again under the recovery key the workspace now passes. */
async function deliverCatalog(key: string) {
  await act(async () => { fixture.deliveredKey = key; fixture.revision++; fixture.observers.forEach(next => next()); await flush(); });
}
async function dispatch(action: RTDBResumeAction) { await act(async () => { fixture.dispatch!(action); await flush(); }); }

beforeEach(() => {
  localStorage.clear(); fixture.attached = 0; fixture.deliveredKey = ""; fixture.revision = 0; fixture.isResuming = true; fixture.dispatch = null;
});
afterEach(() => { cleanup(); });

describe("passenger resume on home", () => {
  it("clears the resume state after a resume on home with no joined ride (#585 6e)", async () => {
    render(<PassengerWorkspace />);
    await dispatch({ type: "connection", connected: true }); // connectionGeneration 1
    await deliverCatalog("1:0");
    expect(fixture.isResuming).toBe(false);
    expect(await screen.findByRole("button", { name: "Track A" })).toBeTruthy();

    // A forced reconnect after a long hide: resume, then the socket reconnects.
    await dispatch({ type: "reconnect-requested" }); // resumeGeneration 1, disconnected
    await deliverCatalog("1:1");
    expect(fixture.isResuming).toBe(true);
    await dispatch({ type: "connection", connected: true }); // connectionGeneration 2
    expect(fixture.isResuming).toBe(true); // nothing has delivered under the new key yet
    await deliverCatalog("2:1");

    expect(fixture.isResuming).toBe(false);
    expect(fixture.attached).toBe(0); // home still streams no route
    expect(screen.queryByText("Live bus data is not available right now.")).toBeNull();
  });
});
