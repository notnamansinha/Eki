// @vitest-environment jsdom
import { lazy, Suspense, type ComponentType } from "react";
import type { LiveBusChange } from "@/lib/liveBusStore";
import PassengerWorkspace from "./PassengerWorkspace";
import { act, cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({
  attached: {} as Record<string, number>,
  mark: vi.fn(), retryCatalog: vi.fn(), invalidate: vi.fn(), generation: 0,
  listeners: new Map<string, { next: (change: LiveBusChange) => void; error: (error: Error) => void }>(),
  user: { uid: "passenger", role: "passenger" },
}));
const routes = ["A", "B"].map(id => ({ id, name: id, stops: [{ id: "origin", name: "Origin", lat: 23, lng: 72 }, { id: "end", name: "End", lat: 23.01, lng: 72.01 }] }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: fixture.user }) }));
vi.mock("@/hooks/usePassengerRouteConfig", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes, error: null, retry: vi.fn() }) }));
vi.mock("@/hooks/useSettings", () => ({ useSettings: () => ({ settings: {} }) }));
vi.mock("@/hooks/useRideChatUnread", () => ({ useRideChatUnread: () => 0 }));
vi.mock("@/hooks/useLiveRouteCatalog", () => ({ useLiveRouteCatalog: () => ({ catalog: { A: { active: 1, available: 0 }, B: { active: 1, available: 0 } }, projectionReady: true, catalogReady: true, error: null, retry: fixture.retryCatalog }) }));
vi.mock("@/lib/authState", () => ({ getAuthVerificationGeneration: () => fixture.generation }));
vi.mock("@/lib/joinedRideStatus", () => ({ getJoinedRideStatus: async (sessionId: string) => ({ sessionId, busId: "bus", routeId: "A", status: "active" }) }));
vi.mock("@/hooks/useRTDBResume", () => ({ useRTDBResume: () => ({ isResuming: false, isConnected: true, connectionGeneration: fixture.generation, resumeGeneration: 0, markSnapshotReceived: fixture.mark }) }));
vi.mock("@/lib/liveBusStore", () => ({ invalidateLiveBusCache: fixture.invalidate,
  subscribeLiveBusChangesByRoute: (route: string, next: (change: LiveBusChange) => void, error: (error: Error) => void) => {
    const listener = { next, error }; fixture.listeners.set(route, listener);
    fixture.attached[route] = (fixture.attached[route] ?? 0) + 1;
    return () => { if (fixture.listeners.get(route) === listener) fixture.listeners.delete(route); };
  } }));
vi.mock("next/dynamic", () => ({ default: (loader: () => Promise<{ default: ComponentType<Record<string, unknown>> }>) => {
  const Loaded = lazy(loader); return function TestDynamic(props: Record<string, unknown>) { return <Suspense><Loaded {...props} /></Suspense>; };
} }));
vi.mock("@/components/maps/PassengerTrackingMap", () => ({ default: () => <div>Map</div> }));
vi.mock("@/components/passenger/PassengerBoardingView", () => ({ default: ({ onJoined, sessionId }: { onJoined: () => void; sessionId: string }) => <button onClick={onJoined}>Join {sessionId}</button> }));
vi.mock("@/components/passenger/ui/RouteCarousel", () => ({ default: ({ onClick }: { onClick: (route: string) => void }) => <><button onClick={() => onClick("A")}>Track A</button><button onClick={() => onClick("B")}>Track B</button></> }));
vi.mock("@/components/passenger/AccountTab", () => ({ default: () => <div>Account</div> }));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: () => <div>Chat</div> }));
vi.mock("@/components/shared/FeedbackModal", () => ({ default: ({ sessionId }: { sessionId: string }) => <div>Feedback {sessionId}</div> }));
const bus = (route = "A", session = "joined") => ({ busId: "bus", routeId: route, sessionId: session, driverId: "driver", deviceState: "online", status: "active", tripState: "in_service", direction: "forward", lat: 23, lng: 72, timestamp: Date.now(), motionState: "moving" });
const deliver = (route: string, value = bus(route)) => fixture.listeners.get(route)!.next({ type: "reset", snapshot: { [`node:bus_${route}`]: value }, source: "listener" });
beforeEach(() => { localStorage.clear(); fixture.attached = {}; fixture.listeners.clear(); fixture.mark.mockClear(); fixture.invalidate.mockClear(); fixture.generation = 0; });
afterEach(() => { cleanup(); vi.useRealTimers(); });
async function join() {
  render(<PassengerWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "Track A" }));
  act(() => deliver("A"));
  fireEvent.click(await screen.findByRole("button", { name: "Join joined" }));
  await act(async () => { await Promise.resolve(); });
}
describe("passenger route recovery", () => {
  it("keeps tracking through a missing live snapshot and restores boarding on recovery", async () => {
    await join();
    act(() => fixture.listeners.get("A")!.next({ type: "reset", snapshot: null, source: "invalidation" }));
    expect(screen.getByRole("button", { name: "Back to home" })).toBeTruthy();
    expect(screen.getByText("Waiting for live bus data…")).toBeTruthy();
    act(() => deliver("A"));
    expect(await screen.findByRole("button", { name: "Join joined" })).toBeTruthy();
  });
  it("shows a fallback while the selected bus is absent without replacing the selection", async () => {
    const pair = (...sessions: string[]) => ({ type: "reset" as const, source: "listener" as const,
      snapshot: Object.fromEntries(sessions.map(session => [`node:${session}_A`, { ...bus("A", session), busId: session }])) });
    render(<PassengerWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: "Track A" }));
    act(() => fixture.listeners.get("A")!.next(pair("first", "second")));
    expect(await screen.findByRole("button", { name: "Join first" })).toBeTruthy();
    act(() => fixture.listeners.get("A")!.next(pair("second")));
    expect(await screen.findByRole("button", { name: "Join second" })).toBeTruthy();
    act(() => fixture.listeners.get("A")!.next(pair("first", "second")));
    expect(await screen.findByRole("button", { name: "Join first" })).toBeTruthy();
  });
  it("waits for authoritative snapshots from both selected and joined routes and fences detached callbacks", async () => {
    await join();
    fireEvent.click(screen.getByRole("button", { name: "Back to home" }));
    fireEvent.click(await screen.findByRole("button", { name: "Track B" }));
    fixture.mark.mockClear();
    const oldA = fixture.listeners.get("A")!.next;
    act(() => fixture.listeners.get("B")!.next({ type: "reset", snapshot: null, source: "cache" }));
    expect(fixture.mark).not.toHaveBeenCalled();
    act(() => deliver("B", bus("B", "other"))); expect(fixture.mark).not.toHaveBeenCalled();
    act(() => fixture.listeners.get("A")!.next({ type: "upsert", key: "node:bus_A", value: bus(), source: "listener" })); expect(fixture.mark).toHaveBeenCalledOnce();
    fixture.mark.mockClear();
    act(() => fixture.listeners.get("A")!.next({ type: "reset", snapshot: null, source: "invalidation" }));
    act(() => deliver("B", bus("B", "other"))); expect(fixture.mark).not.toHaveBeenCalled();
    cleanup(); act(() => oldA({ type: "reset", snapshot: { bus: bus() }, source: "listener" }));
    expect(fixture.mark).not.toHaveBeenCalled();
  });
  it("keeps a joined ride's listener attached across Back and re-entry", async () => {
    await join();
    const attached = fixture.attached.A;
    fireEvent.click(screen.getByRole("button", { name: "Back to home" }));
    fireEvent.click(await screen.findByRole("button", { name: "Track A" }));
    expect(fixture.attached.A).toBe(attached);
  });
  it("keeps readiness per route when a joined route delivers after the tracked route", async () => {
    await join();
    fireEvent.click(screen.getByRole("button", { name: "Back to home" }));
    fireEvent.click(await screen.findByRole("button", { name: "Track B" }));
    expect(screen.queryByText("Connecting to live bus")).not.toBeNull();
    act(() => fixture.listeners.get("B")!.next({ type: "reset", snapshot: null, source: "listener" }));
    expect(screen.queryByText("Connecting to live bus")).toBeNull();
    act(() => fixture.listeners.get("A")!.next({ type: "upsert", key: "node:bus_A", value: bus(), source: "listener" }));
    expect(screen.queryByText("Connecting to live bus")).toBeNull();
  });
  it("drops a detached route's error while keeping the joined route's", async () => {
    await join();
    fireEvent.click(screen.getByRole("button", { name: "Back to home" }));
    fireEvent.click(await screen.findByRole("button", { name: "Track B" }));
    act(() => fixture.listeners.get("B")!.error(new Error("network down")));
    expect(screen.getByRole("alert").textContent).toContain("Live bus data");
    fireEvent.click(screen.getByRole("button", { name: "Back to home" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("shows detail permission denial and retries without treating invalidation as an empty fleet", async () => {
    render(<PassengerWorkspace />); fireEvent.click(await screen.findByRole("button", { name: "Track A" }));
    await act(async () => { await Promise.resolve(); });
    act(() => fixture.listeners.get("A")!.error(new Error("permission denied")));
    expect(screen.getByRole("alert").textContent).toContain("Live bus data");
    fireEvent.click(screen.getByRole("button", { name: "Retry" })); await waitFor(() => expect(fixture.invalidate).toHaveBeenCalledOnce());
    act(() => deliver("A")); expect(screen.queryByRole("alert")).toBeNull();
  });
  it("finishes the joined predecessor and prompts feedback after a coalesced automatic return", async () => {
    await join(); vi.useFakeTimers();
    act(() => deliver("A", { ...bus("A", "return"), tripState: "pre_departure", automaticTurnaround: true, previousSessionId: "joined" } as ReturnType<typeof bus>));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Route ended")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback joined")).toBeTruthy();
    expect(screen.queryByText("Feedback return")).toBeNull();
    expect(screen.getByRole("button", { name: "Track A" })).toBeTruthy();
    expect(screen.queryByText("Route ended")).toBeNull();
  });
});
