// @vitest-environment jsdom
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Delivery = "listener" | "cache" | "expiry" | "invalidation";
type BusSnapshot = Record<string, Record<string, unknown>> | null;
type RouteChange = { type: "reset"; snapshot: BusSnapshot; source: Delivery } | { type: "upsert"; key: string; value: Record<string, unknown>; source: Delivery };
type RouteListener = { routeId: string; next: (change: RouteChange) => void; fail: (error: Error) => void; active: boolean };
const fixture = vi.hoisted(() => ({
  mark: vi.fn(), retryCatalog: vi.fn(), retryDetails: vi.fn(), generation: 1, connectionGeneration: 0, resumeGeneration: 0,
  revision: 0, observers: new Set<() => void>(), listeners: [] as RouteListener[],
  user: { uid: "passenger", role: "passenger" } as { uid: string; role: string } | null,
  route: { id: "A", name: "A route", waypoints: [], stops: [{ id: "a", name: "Alpha", lat: 23, lng: 72 }, { id: "b", name: "Beta", lat: 23.01, lng: 72.01 }] },
  catalogError: null as string | null, projectionReady: true, catalogReady: true,
  activeB: 1, availableB: 0, lastSeenB: undefined as number | undefined,
  carousel: null as null | { getDirectionState: (id: string) => unknown; getActiveBusesCount: (id: string) => number; getAvailableBusesCount: (id: string) => number; getLastSeenAt?: (id: string) => number | undefined },
  visibility: "visible" as "visible" | "hidden", online: true,
  // NEW-6: drive the real useRTDBResume through a mocked .info/connected, with a
  // catalog that is empty until the test delivers it for the current recovery key.
  realResume: false, connected: null as null | ((snapshot: { val: () => boolean }) => void),
  catalogKey: null as string | null, requestedCatalogKey: "", catalogEmpty: false,
  status: vi.fn<(sessionId: string, signal?: AbortSignal) => Promise<{ sessionId: string; busId: string; routeId: string; status: string; completionReason?: string }>>(),
}));
const observe = (next: () => void) => { fixture.observers.add(next); return () => { fixture.observers.delete(next); }; };
const revision = () => fixture.revision;
function useFixtureRevision() { useSyncExternalStore(observe, revision); }
function refresh() { fixture.revision++; fixture.observers.forEach(next => next()); }
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => { useFixtureRevision(); return { user: fixture.user, loading: false }; } }));
vi.mock("@/hooks/usePassengerRouteConfig", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes: [fixture.route, { ...fixture.route, id: "B", name: "B route" }], error: null, retry: vi.fn() }) }));
vi.mock("@/hooks/useSettings", () => ({ useSettings: () => ({ settings: {} }) }));
vi.mock("@/hooks/useRideChatUnread", () => ({ useRideChatUnread: () => 0 }));
vi.mock("@/lib/authState", () => ({ getAuthVerificationGeneration: () => fixture.generation, waitForAuth: () => Promise.resolve() }));
vi.mock("@/lib/joinedRideStatus", () => ({ getJoinedRideStatus: (sessionId: string, signal?: AbortSignal) => fixture.status(sessionId, signal) }));
vi.mock("@/hooks/useRTDBResume", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useRTDBResume")>();
  return { ...actual, useRTDBResume: () => {
    useFixtureRevision();
    if (fixture.realResume) return actual.useRTDBResume();
    return { isResuming: false, isConnected: true, connectionGeneration: fixture.connectionGeneration, resumeGeneration: fixture.resumeGeneration, markSnapshotReceived: fixture.mark };
  } };
});
vi.mock("firebase/database", async (importOriginal) => ({
  ...await importOriginal<typeof import("firebase/database")>(),
  ref: (_db: unknown, path?: string) => ({ path }), goOffline: vi.fn(), goOnline: vi.fn(),
  onValue: (target: { path?: string }, callback: NonNullable<typeof fixture.connected>) => {
    if (target.path === ".info/connected") fixture.connected = callback;
    return () => {};
  },
}));
vi.mock("@/lib/firebaseDatabase", () => ({ rtdb: {} }));
vi.mock("@/hooks/useLiveRouteCatalog", () => ({ useLiveRouteCatalog: (recoveryKey = "") => {
  useFixtureRevision();
  fixture.requestedCatalogKey = recoveryKey;
  const delivered = fixture.catalogKey === null || fixture.catalogKey === recoveryKey;
  return { catalog: !delivered || fixture.catalogEmpty ? {} : { A: { active: 1, available: 0, freshestAt: 0 }, B: { active: fixture.activeB, available: fixture.availableB, freshestAt: 0, lastSeenAt: fixture.lastSeenB } },
    error: delivered ? fixture.catalogError : null, projectionReady: delivered && fixture.projectionReady, catalogReady: delivered && fixture.catalogReady, retry: fixture.retryCatalog,
    source: "listener", revision: fixture.revision };
} }));
vi.mock("@/lib/liveBusStore", () => ({
  subscribeLiveBusChangesByRoute: (routeId: string, next: RouteListener["next"], fail: RouteListener["fail"]) => {
    const listener = { routeId, next, fail, active: true }; fixture.listeners.push(listener);
    return () => { listener.active = false; };
  },
  invalidateLiveBusCache: fixture.retryDetails,
  retryClientRouteData: fixture.retryDetails,
}));
vi.mock("next/dynamic", () => ({ default: (loader: () => unknown) => {
  const source = loader.toString();
  if (source.includes("RouteCarousel")) return function FixtureRouteCarousel(props: { routes: { id: string }[]; onClick: (id: string) => void; getDirectionState: (id: string) => unknown; getActiveBusesCount: (id: string) => number; getAvailableBusesCount: (id: string) => number }) {
    fixture.carousel = props;
    return <div data-testid="fixture-carousel" data-routes={props.routes.map(route => route.id).join(",")}><button onClick={() => props.onClick("A")}>Track A</button><button onClick={() => props.onClick("B")}>Track B</button></div>;
  };
  // Like the real bar, it cannot join while boarding is held.
  if (source.includes("PassengerBoardingView")) return function FixtureBoarding({ sessionId, boardingBlockedReason, passengerAccount = true, onJoined, onBoardingStopChange, onDestinationStopChange }: {
    sessionId?: string; boardingBlockedReason?: string; passengerAccount?: boolean; onJoined: () => void; onBoardingStopChange: (stopId: string) => void; onDestinationStopChange: (stopId: string) => void;
  }) {
    // "Choose stops" follows the ride without boarding it (#665).
    return <>
      {!passengerAccount ? <p>Not a passenger account: {sessionId}</p>
        : boardingBlockedReason ? <p>Held for {sessionId ?? "no session"}: {boardingBlockedReason}</p> : <button onClick={onJoined}>Join {sessionId}</button>}
      <button onClick={() => { onBoardingStopChange("a"); onDestinationStopChange("b"); }}>Choose stops</button>
    </>;
  };
  if (source.includes("FeedbackModal")) return function FixtureFeedback({ sessionId, lightPrompt }: { sessionId: string; lightPrompt?: boolean }) {
    return <div>{lightPrompt ? "Light feedback" : `Feedback ${sessionId}`}</div>;
  };
  return function FixturePanel() { return <div>Fixture map or panel</div>; };
} }));
import { FIRST_LOAD_GRACE_MS } from "@/hooks/useRTDBResume";
import PassengerWorkspace from "./PassengerWorkspace";
// Math.random is pinned to 0, so the first status check fires after 0 ms and later gaps are the
// schedule's 15 s minus 20% jitter. flush also lets that zero-delay timer run.
const flush = async () => {
  for (let step = 0; step < 6; step++) await Promise.resolve();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0); else await new Promise(resolve => setTimeout(resolve, 0));
  for (let step = 0; step < 6; step++) await Promise.resolve();
};
function bus(sessionId = "old", routeId = "A") { return { busId: "bus", routeId, sessionId, driverId: "driver", lat: 23, lng: 72,
  timestamp: Date.now(), backendReceivedAt: Date.now(), deviceState: "online", status: "active", tripState: "in_service", direction: "forward", directionState: "resolved", motionState: "moving" }; }
function emit(routeId: string, value: BusSnapshot, source: Delivery = "listener") {
  fixture.listeners.filter(listener => listener.active && listener.routeId === routeId).forEach(listener => listener.next({ type: "reset", snapshot: value, source }));
}
async function mountJoined() {
  render(<PassengerWorkspace />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Track A" }));
  act(() => emit("A", { bus_A: bus() }));
  await user.click(screen.getByRole("button", { name: "Join old" }));
  act(() => emit("A", { bus_A: bus() }));
  return user;
}
beforeEach(() => {
  localStorage.clear();
  fixture.mark.mockClear(); fixture.retryCatalog.mockClear(); fixture.retryDetails.mockClear(); fixture.status.mockReset();
  fixture.status.mockImplementation(async sessionId => ({ sessionId, busId: "bus", routeId: "A", status: "active" }));
  fixture.listeners = []; fixture.generation = 1; fixture.connectionGeneration = 0; fixture.resumeGeneration = 0;
  fixture.user = { uid: "passenger", role: "passenger" };
  fixture.catalogError = null; fixture.projectionReady = true; fixture.catalogReady = true; fixture.revision = 0;
  fixture.activeB = 1; fixture.availableB = 0; fixture.lastSeenB = undefined; fixture.carousel = null;
  fixture.visibility = "visible"; fixture.online = true;
  fixture.realResume = false; fixture.connected = null; fixture.catalogKey = null; fixture.requestedCatalogKey = ""; fixture.catalogEmpty = false;
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => fixture.visibility);
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => fixture.online);
});
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("scoped passenger acceptance", () => {
  const activeRoutes = () => fixture.listeners.filter(listener => listener.active).map(listener => listener.routeId);

  it("keeps the home card direction unknown for every route; the stream carries direction only on tracking", async () => {
    render(<PassengerWorkspace />);
    expect(fixture.carousel!.getDirectionState("A")).toBe("unknown");
    expect(fixture.carousel!.getDirectionState("B")).toBe("unknown");
  });

  it("attaches no route listener on home, Routes or Profile while no ride is joined", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    expect(fixture.listeners).toHaveLength(0);
    const nav = within(screen.getByRole("navigation", { name: "Passenger sections" }));
    for (const name of ["Routes", "Profile", "Live"]) {
      await user.click(nav.getByRole("button", { name }));
      expect(fixture.listeners).toHaveLength(0);
    }
  });

  it("attaches exactly one listener in tracking and detaches it in the same render on Back", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track B" }));
    expect(activeRoutes()).toEqual(["B"]);
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    expect(activeRoutes()).toEqual([]);
  });

  it("keeps a joined ride's stream on home, and still completes it with feedback from home", async () => {
    const user = await mountJoined();
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    expect(activeRoutes()).toEqual(["A"]);
    vi.useFakeTimers();
    await act(async () => {
      emit("A", { bus_A: { ...bus("next"), tripState: "pre_departure", direction: "reverse", lastCompletedSessionId: "old", lastCompletedAt: Date.now(), lastCompletedRouteId: "A" } });
      await flush();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  it("shows Connecting to live bus on entry until the route's first authoritative delivery, then clears it", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track B" }));
    expect(screen.getByText("Connecting to live bus")).toBeTruthy();
    expect(screen.queryByText("Live tracking paused")).toBeNull();
    act(() => emit("B", { bus_B: bus("other", "B") }));
    expect(screen.queryByText("Connecting to live bus")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await user.click(screen.getByRole("button", { name: "Track B" }));
    expect(screen.getByText("Connecting to live bus")).toBeTruthy();
  });

  it("does not keep home empty with an error raised in tracking after Back", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track B" }));
    act(() => fixture.listeners.find(listener => listener.active)!.fail(new Error("offline")));
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows detailed permission failures and offers an explicit Retry", async () => {
    render(<PassengerWorkspace />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track A" }));
    act(() => fixture.listeners.find(listener => listener.active)!.fail(new Error("PERMISSION_DENIED")));
    expect(screen.getByRole("alert")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(fixture.retryCatalog.mock.calls.length + fixture.retryDetails.mock.calls.length).toBeGreaterThan(0);
  });

  it("keeps an unresolved catalog denial visible after a successful detailed delivery", async () => {
    render(<PassengerWorkspace />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track A" }));
    fixture.mark.mockClear();
    act(() => { fixture.catalogError = "PERMISSION_DENIED"; refresh(); });
    act(() => emit("A", { bus_A: bus() }));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(fixture.mark).not.toHaveBeenCalled();
  });

  it("requires both selected B and joined A authoritative deliveries; cache replay cannot finish recovery", async () => {
    const user = await mountJoined();
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await user.click(screen.getByRole("button", { name: "Track B" }));
    expect(fixture.listeners.filter(listener => listener.active).map(listener => listener.routeId).sort()).toEqual(["A", "B"]);
    fixture.mark.mockClear();
    act(() => emit("B", { bus_B: bus("other", "B") }));
    expect(fixture.mark).not.toHaveBeenCalled();
    act(() => emit("A", { bus_A: bus() }, "cache"));
    expect(fixture.mark).not.toHaveBeenCalled();
    act(() => emit("A", { bus_A: bus() }));
    expect(fixture.mark).toHaveBeenCalledOnce();
  });

  it("gates boarding while direction is pending and never invents a session for device preview", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track A" }));
    act(() => emit("A", { bus_A: { ...bus(), direction: null, directionState: "pending" } }));
    expect(screen.queryByRole("button", { name: "Join old" })).toBeNull();
    expect(screen.getByText("Held for old: Boarding opens once this bus's direction is known.")).toBeTruthy();
    act(() => emit("A", { bus_A: { busId: "bus", routeId: "A", lat: 23, lng: 72, deviceState: "online", timestamp: Date.now() } }));
    expect(screen.queryByRole("button", { name: /Join / })).toBeNull();
    expect(screen.getByText("Held for no session: Boarding opens when this bus starts its ride.")).toBeTruthy();
    act(() => emit("A", { bus_A: bus("new") }));
    expect(screen.getByRole("button", { name: "Join new" })).toBeTruthy();
  });

  // Live ride, 14 Dec 2026: an administrator in the passenger workspace kept sending joins the
  // backend refuses. The bar learns from the verified role that this account never boards.
  it("tells the trip bar that an administrator or operator account cannot board, and a passenger or an account with no role can", async () => {
    // No role yet (a legacy account): the backend decides, so the bar may still try.
    for (const [role, canBoard] of [["admin", false], ["driver", false], ["passenger", true], [null, true]] as const) {
      fixture.user = { uid: "account", role } as unknown as typeof fixture.user;
      render(<PassengerWorkspace />);
      await userEvent.setup().click(screen.getByRole("button", { name: "Track A" }));
      act(() => emit("A", { bus_A: bus() }));
      expect([role, screen.queryByText("Not a passenger account: old") !== null]).toEqual([role, !canBoard]);
      expect([role, screen.queryByRole("button", { name: "Join old" }) !== null]).toEqual([role, canBoard]);
      cleanup();
    }
  });

  // Bus01, 1 Dec 2026: its automatic service was paused by "End ride early", and the live
  // feed carried that only as the state, so passengers read "service not started".
  // #664: passengers never see a paused bus, so there is no card, stop choice or chat for it.
  it("hides a bus whose automatic service is paused from passengers", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track A" }));
    // The route streams only while tracked (#585), so the paused bus arrives after the tap.
    act(() => emit("A", { bus_A: { busId: "bus", routeId: "A", lat: 23, lng: 72, deviceState: "online", status: "offline",
      timestamp: Date.now(), backendReceivedAt: Date.now(), motionState: "moving", directionState: "pending", automaticServiceState: "paused" } }));
    expect(screen.queryByText("Tracking paused")).toBeNull();
    expect(screen.queryByText("Service is paused for this bus. Its location is shown, but there is no live ride to board.")).toBeNull();
    expect(screen.queryByText("Bus online · service not started")).toBeNull();
    expect(screen.queryByText(/^Held for /)).toBeNull();
    expect(screen.queryByRole("button", { name: /Join / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open live chat" })).toBeNull();
  });

  it("completes the joined old session from its authoritative marker across automatic turnaround", async () => {
    await mountJoined(); vi.useFakeTimers();
    await act(async () => {
      emit("A", { bus_A: { ...bus("next"), tripState: "pre_departure", direction: "reverse", lastCompletedSessionId: "old", lastCompletedAt: Date.now(), lastCompletedRouteId: "A" } });
      await flush();
    });
    expect(screen.getByText("Route ended")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  it("recovers a missed completion from the joined-session oracle once, without render-driven polling", async () => {
    await mountJoined();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    fixture.status.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce();
    act(() => { refresh(); refresh(); emit("A", { bus_A: bus("next") }); });
    expect(fixture.status).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    await act(async () => { answer({ sessionId: "old", busId: "bus", routeId: "A", status: "completed" }); await flush(); });
    expect(screen.getByText("Route ended")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  // #665: a boarded passenger is asked for feedback when the ride ended early.
  it("offers ride feedback after the oracle reports the joined ride interrupted", async () => {
    await mountJoined();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    fixture.status.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    await act(async () => { answer({ sessionId: "old", busId: "bus", routeId: "A", status: "interrupted" }); await flush(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  it.each(["failed", "active"])("never converts oracle %s into completion or feedback", async status => {
    await mountJoined(); fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status });
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce();
    expect(screen.queryByText("Route ended")).toBeNull();
    vi.useFakeTimers(); await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.queryByText("Feedback old")).toBeNull();
  });

  it("surfaces joined-status denial and retries that bounded query only after Retry", async () => {
    const user = await mountJoined(); fixture.status.mockRejectedValue(new Error("PERMISSION_DENIED"));
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); }); await act(flush);
    expect(screen.getByRole("alert")).toBeTruthy(); expect(fixture.status).toHaveBeenCalledOnce();
    act(() => { refresh(); emit("A", { bus_A: bus("next") }); });
    expect(fixture.status).toHaveBeenCalledOnce();
    fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status: "active" });
    await user.click(screen.getByRole("button", { name: "Retry" })); await act(flush);
    expect(fixture.status).toHaveBeenCalledTimes(2);
  });

  it("fences a late completed oracle response from an older auth generation", async () => {
    await mountJoined();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    fixture.status.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); }); await act(flush);
    const staleAnswer = answer;
    act(() => { fixture.generation++; refresh(); });
    await act(async () => { staleAnswer({ sessionId: "old", busId: "bus", routeId: "A", status: "completed" }); await flush(); });
    expect(screen.queryByText("Route ended")).toBeNull();
    expect(screen.queryByText("Feedback old")).toBeNull();
  });

  it("rejects a completed oracle response for a different bus or route", async () => {
    await mountJoined(); fixture.status.mockResolvedValue({ sessionId: "old", busId: "different", routeId: "B", status: "completed" });
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); }); await act(flush);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Route ended")).toBeNull();
    expect(screen.queryByText("Feedback old")).toBeNull();
  });

  it("never treats a missing or inaccessible joined session as a completed ride", async () => {
    await mountJoined(); fixture.status.mockRejectedValue(new Error("Ride not found or inaccessible"));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText("Route ended")).toBeNull();
    expect(screen.queryByText("Feedback old")).toBeNull();
  });

  it.each(["active", "armed", "pending"])("rechecks an absent joined projection after oracle %s and observes later completion", async status => {
    await mountJoined(); vi.useFakeTimers();
    fixture.status.mockResolvedValueOnce({ sessionId: "old", busId: "bus", routeId: "A", status })
      .mockResolvedValueOnce({ sessionId: "old", busId: "bus", routeId: "A", status: "completed" });
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce(); expect(screen.queryByText("Route ended")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(11_999); });
    expect(fixture.status).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(2); await flush(); });
    expect(fixture.status).toHaveBeenCalledTimes(2); expect(screen.getByText("Route ended")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(45_001); });
    expect(fixture.status).toHaveBeenCalledTimes(2); expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  it("never overlaps requests while a joined-status response remains in flight", async () => {
    await mountJoined(); vi.useFakeTimers(); fixture.status.mockImplementation(() => new Promise(() => {}));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    act(() => { window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); refresh(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(fixture.status).toHaveBeenCalledOnce();
  });

  it.each(["hidden", "offline"] as const)("suspends the nonterminal timer while %s and resumes only one visible online request", async reason => {
    await mountJoined(); vi.useFakeTimers();
    fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status: "active" });
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    act(() => {
      if (reason === "hidden") { fixture.visibility = "hidden"; document.dispatchEvent(new Event("visibilitychange")); }
      else { fixture.online = false; window.dispatchEvent(new Event("offline")); }
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(fixture.status).toHaveBeenCalledOnce();
    await act(async () => {
      fixture.visibility = "visible"; fixture.online = true;
      if (reason === "hidden") document.dispatchEvent(new Event("visibilitychange")); else window.dispatchEvent(new Event("online"));
      await flush();
    });
    expect(fixture.status).toHaveBeenCalledTimes(2);
  });

  it.each(["auth", "presence", "unmount"] as const)("stops the nonterminal timer after %s", async stop => {
    await mountJoined(); vi.useFakeTimers();
    fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status: "active" });
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    act(() => {
      if (stop === "auth") { fixture.generation++; refresh(); }
      else if (stop === "presence") emit("A", { bus_A: bus() });
      else cleanup();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(fixture.status).toHaveBeenCalledOnce();
  });

  it("does not automatically retry a membership denial on the nonterminal timer or online event", async () => {
    await mountJoined(); vi.useFakeTimers(); fixture.status.mockRejectedValue(new Error("PERMISSION_DENIED"));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    act(() => { window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(fixture.status).toHaveBeenCalledOnce(); expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("does not infer a completed ride or issue a joined-status request before compatible readiness and a successful join", () => {
    fixture.projectionReady = false; fixture.catalogReady = false; fixture.catalogError = "Live data is not ready.";
    render(<PassengerWorkspace />);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(fixture.status).not.toHaveBeenCalled(); expect(screen.queryByText("Route ended")).toBeNull();
    expect(screen.queryByText("Feedback old")).toBeNull();
  });

  it.each(["projection", "catalog", "auth"] as const)("does not fetch joined recovery while %s readiness is closed", async gate => {
    await mountJoined();
    await act(async () => {
      if (gate === "projection") fixture.projectionReady = false;
      else if (gate === "catalog") fixture.catalogReady = false;
      else fixture.user = null;
      emit("A", null); refresh(); await flush();
    });
    expect(fixture.status).not.toHaveBeenCalled();
    expect(screen.queryByText("Route ended")).toBeNull(); expect(screen.queryByText("Feedback old")).toBeNull();
  });

  it("discards an in-flight completed response after projection compatibility is lost", async () => {
    await mountJoined();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    fixture.status.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce();
    act(() => { fixture.projectionReady = false; refresh(); });
    await act(async () => { answer({ sessionId: "old", busId: "bus", routeId: "A", status: "completed" }); await flush(); });
    expect(screen.queryByText("Route ended")).toBeNull(); expect(screen.queryByText("Feedback old")).toBeNull();
  });
  it("keeps the status backoff when the effect re-runs on reconnect or resume", async () => {
    await mountJoined(); vi.useFakeTimers();
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(fixture.status).toHaveBeenCalledTimes(2);
    // Re-runs inside 15 s of the last check must not check again or restart the 15 s level.
    for (let step = 0; step < 4; step++) await act(async () => { fixture.connectionGeneration++; fixture.resumeGeneration++; refresh(); await flush(); });
    expect(fixture.status).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(fixture.status).toHaveBeenCalledTimes(2); // the gap is now 24 s (30 s minus jitter), not 12 s
    await act(async () => { await vi.advanceTimersByTimeAsync(12_001); });
    expect(fixture.status).toHaveBeenCalledTimes(3);
  });

  it("keeps a slow status check in flight across the resume and reconnect re-runs instead of firing more", async () => {
    await mountJoined(); vi.useFakeTimers();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    const signals: AbortSignal[] = [];
    fixture.status.mockImplementation((_sessionId, signal) => { if (signal) signals.push(signal); return new Promise(resolve => { answer = resolve; }); });
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce();
    // useRTDBResume bumps resumeGeneration and then connectionGeneration about 1-1.5 s after a return.
    await act(async () => { fixture.resumeGeneration++; refresh(); await flush(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); fixture.connectionGeneration++; refresh(); await flush(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(fixture.status).toHaveBeenCalledOnce();
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    // The kept check still delivers its answer to the current render.
    await act(async () => { answer({ sessionId: "old", busId: "bus", routeId: "A", status: "interrupted" }); await flush(); });
    expect(screen.getByText("Your joined ride was interrupted.")).toBeTruthy();
  });

  it("retries transient failures quietly and shows a notice only after three", async () => {
    await mountJoined(); vi.useFakeTimers();
    fixture.status.mockRejectedValue(Object.assign(new Error("down"), { status: 503, code: "BACKEND_UNAVAILABLE" }));
    const { ApiError } = await import("@/lib/apiClient");
    fixture.status.mockRejectedValue(new ApiError("down", "BACKEND_UNAVAILABLE", 503));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(screen.queryByRole("alert")).toBeNull(); expect(screen.queryByText(/Having trouble/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(screen.queryByText(/Having trouble/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(24_000); });
    expect(fixture.status).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/Having trouble checking your ride status/)).toBeTruthy(); expect(screen.queryByRole("alert")).toBeNull();
    fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status: "active" });
    await act(async () => { await vi.advanceTimersByTimeAsync(48_000); });
    expect(screen.queryByText(/Having trouble/)).toBeNull();
  });

  it("still stops with the banner on a 403", async () => {
    await mountJoined(); vi.useFakeTimers();
    const { ApiError } = await import("@/lib/apiClient");
    fixture.status.mockRejectedValue(new ApiError("denied", "FORBIDDEN", 403));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(screen.getByRole("alert")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(fixture.status).toHaveBeenCalledOnce();
  });

  it("lifts the fatal status banner once the bus is back in the live data (#592 D4-B)", async () => {
    await mountJoined(); vi.useFakeTimers();
    const { ApiError } = await import("@/lib/apiClient");
    fixture.status.mockRejectedValue(new ApiError("denied", "FORBIDDEN", 403));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    expect(screen.getByRole("alert")).toBeTruthy();
    await act(async () => { emit("A", { bus_A: bus() }); await flush(); }); await act(flush);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops the quiet status line and the pointer once the oracle says the ride was interrupted", async () => {
    await mountJoined(); vi.useFakeTimers();
    const { ApiError } = await import("@/lib/apiClient");
    fixture.status.mockRejectedValue(new ApiError("down", "BACKEND_UNAVAILABLE", 503));
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    await act(async () => { await vi.advanceTimersByTimeAsync(36_000); });
    expect(screen.getByText(/Having trouble checking your ride status/)).toBeTruthy();
    fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status: "interrupted" });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText("Your joined ride was interrupted.")).toBeTruthy();
    expect(screen.queryByText(/Having trouble|Status checks paused/)).toBeNull();
    expect(localStorage.getItem("eki:joinedRide:passenger")).toBeNull();
  });

  // A ride the backend completed after it reached no stop for hours never got to its terminus.
  it("ends a joined ride completed for no progress as one that ended before the terminus", async () => {
    await mountJoined(); vi.useFakeTimers();
    fixture.status.mockResolvedValue({ sessionId: "old", busId: "bus", routeId: "A", status: "completed", completionReason: "no_progress_timeout" });
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByText("Your joined ride was closed before the terminus.")).toBeTruthy();
    expect(screen.getByText("The ride ended before the terminus.")).toBeTruthy();
    expect(screen.queryByText("The bus has reached the terminus.")).toBeNull();
    expect(localStorage.getItem("eki:joinedRide:passenger")).toBeNull();
  });

  it("pauses after 30 minutes with a quiet line and Check now resumes from 15 s", async () => {
    await mountJoined(); vi.useFakeTimers();
    await act(async () => { emit("A", null); await flush(); }); await act(flush);
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60_000); });
    const calls = fixture.status.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(8); expect(calls).toBeLessThanOrEqual(12);
    expect(screen.getByText(/Status checks paused/)).toBeTruthy(); expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
    expect(fixture.status).toHaveBeenCalledTimes(calls);
    await act(async () => { screen.getByRole("button", { name: "Check now" }).click(); await flush(); });
    expect(fixture.status).toHaveBeenCalledTimes(calls + 1);
    expect(screen.queryByText(/Status checks paused/)).toBeNull();
  });

  it("clears the joined-ride pointer once the live data completes the session", async () => {
    await mountJoined();
    expect(localStorage.getItem("eki:joinedRide:passenger")).toBeTruthy();
    await act(async () => {
      emit("A", { bus_A: { ...bus("next"), tripState: "pre_departure", direction: "reverse", lastCompletedSessionId: "old", lastCompletedAt: Date.now(), lastCompletedRouteId: "A" } });
      await flush();
    });
    expect(localStorage.getItem("eki:joinedRide:passenger")).toBeNull();
  });

  async function followRide() {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track A" }));
    act(() => emit("A", { bus_A: bus() }));
    await user.click(screen.getByRole("button", { name: "Choose stops" }));
    return user;
  }
  const completedRecord = (at = Date.now()) => ({ ...bus(), tripState: "completed", timestamp: at, backendReceivedAt: at,
    lastCompletedSessionId: "old", lastCompletedAt: at, lastCompletedRouteId: "A" });

  const silent = (ageMs = 45 * 60_000, change: Record<string, unknown> = {}) => ({ ...bus(), deviceState: "offline", signalState: "lost",
    timestamp: Date.now() - ageMs, backendReceivedAt: Date.now() - ageMs, ...change });

  // #716 review: a ride whose tracker went silent is not over, though an outage once read as "Service
  // ended" and opened the light feedback prompt. The bus stays at its last known position, held for
  // boarding, until 90 minutes after its last fix; then the page waits for live data.
  async function expectOutageIsNotAnEnd(outage: () => Record<string, unknown>, shown: string) {
    await followRide();
    vi.useFakeTimers();
    await act(async () => { emit("A", { bus_A: outage() }); await flush(); });
    expect(screen.getByText(shown)).toBeTruthy();
    if (shown === "Waiting for live bus data…") expect(screen.queryByText(/^Held for/)).toBeNull();
    else expect(screen.getByText("Held for old: Boarding resumes when live tracking returns.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join old" })).toBeNull();
    expect(screen.queryByText(/^Service ended/)).toBeNull();
    expect(screen.queryByText("Route ended")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.queryByText("Light feedback")).toBeNull();
    expect(screen.queryByText(/^Feedback /)).toBeNull();
    expect(screen.queryByText(/^Service ended/)).toBeNull();
  }
  it("does not end a followed ride or the service when the stale sweep marks its tracker offline", async () => {
    await expectOutageIsNotAnEnd(() => silent(6 * 60_000), "Tracker offline");
  });
  it("does not end a followed ride or the service when its last fix passes the 5-minute expiry", async () => {
    await expectOutageIsNotAnEnd(() => ({ ...bus(), timestamp: Date.now() - 301_000, backendReceivedAt: Date.now() - 301_000 }), "Live tracking lost");
  });
  it("does not end a followed ride or the service when its bus leaves the map 90 minutes after its last fix", async () => {
    await expectOutageIsNotAnEnd(() => silent(90 * 60_000), "Waiting for live bus data…");
  });

  it("shows the bus at its last known position when the page is opened mid-outage, and offers no boarding", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 18, 13, 16)); // 18:46 in India
    render(<PassengerWorkspace />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track A" }));
    act(() => emit("A", { bus_A: silent(44.5 * 60_000) }));
    expect(screen.getByText("Tracker offline")).toBeTruthy();
    expect(screen.getByText("Last seen 6:01 pm. The bus is shown where it was last seen; it is not live.")).toBeTruthy();
    expect(screen.getByText("Held for old: Boarding resumes when live tracking returns.")).toBeTruthy();
    // The tracker returns, at any point of the outage.
    act(() => emit("A", { bus_A: bus() }));
    expect(screen.queryByText("Tracker offline")).toBeNull();
    expect(screen.getByRole("button", { name: "Join old" })).toBeTruthy();
  });

  it.each([
    ["completes", () => ({ bus_A: silent(45 * 60_000, { tripState: "completed" }) })],
    ["is ended early", () => ({ bus_A: silent(45 * 60_000, { sessionId: undefined, tripState: undefined, status: "offline", automaticServicePaused: true }) })],
    ["is replaced by a return that waits to depart", () => ({ bus_A: silent(45 * 60_000, { sessionId: "next", tripState: "pre_departure" }) })],
    ["leaves the live data", () => null],
  ])("drops a silent bus at once when its ride %s", async (_case, after) => {
    await followRide();
    await act(async () => { emit("A", { bus_A: silent() }); await flush(); });
    expect(screen.getByText("Tracker offline")).toBeTruthy();
    await act(async () => { emit("A", after()); await flush(); });
    expect(screen.queryByText("Tracker offline")).toBeNull();
    expect(screen.queryByText(/^Held for/)).toBeNull();
  });

  // The backend may not have retired the bus yet, and a clock change, another bus's expiry or a new
  // subscription replays the live data. The ride the oracle ended must stay ended.
  it.each(["completed", "interrupted"])("keeps a ride the oracle ended (%s) off the map when its bus is delivered again, then shows the next ride", async status => {
    const user = await mountJoined();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    fixture.status.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await act(async () => { emit("A", { bus_A: silent() }); await flush(); }); await act(flush);
    expect(fixture.status).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    await act(async () => { answer({ sessionId: "old", busId: "bus", routeId: "A", status }); await flush(); });
    const again: RouteChange[] = [...(["cache", "expiry", "listener"] as const).map(source => ({ type: "reset" as const, snapshot: { bus_A: silent() }, source })),
      { type: "upsert", key: "bus_A", value: silent(), source: "listener" }];
    for (const change of again) {
      await act(async () => { fixture.listeners.filter(listener => listener.active && listener.routeId === "A").forEach(listener => listener.next(change)); await flush(); });
      expect(screen.queryByText("Tracker offline")).toBeNull();
      expect(screen.queryByText(/^Held for old/)).toBeNull();
    }
    // The replays do not lose how the ride ended.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
    vi.useRealTimers();
    await user.click(screen.getByRole("button", { name: "Track A" }));
    await act(async () => { emit("A", { bus_A: silent() }); await flush(); });
    expect(screen.queryByText("Tracker offline")).toBeNull();
    await act(async () => { emit("A", { bus_A: bus("next") }); await flush(); });
    expect(screen.getByRole("button", { name: "Join next" })).toBeTruthy();
  });

  it("opens the reporting bus when another on the route is silent, and keeps the silent one out of its way", async () => {
    render(<PassengerWorkspace />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track A" }));
    act(() => emit("A", { bus_A: silent(), bus2_A: { ...bus("live"), busId: "bus2" } }));
    expect(screen.getByRole("button", { name: "Join live" })).toBeTruthy();
    expect(screen.queryByText("Tracker offline")).toBeNull();
  });

  // The bus stays on the map now, so its presence no longer says the ride is still running.
  it.each([["completed", "The bus has reached the terminus."], ["interrupted", "The ride ended before the terminus."]])("asks the oracle about a joined ride while its bus is silent, and ends it when the answer is %s", async (status, message) => {
    await mountJoined();
    let answer!: (value: { sessionId: string; busId: string; routeId: string; status: string }) => void;
    fixture.status.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await act(async () => { emit("A", { bus_A: silent() }); await flush(); }); await act(flush);
    expect(screen.getByText("Tracker offline")).toBeTruthy();
    expect(fixture.status).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    await act(async () => { answer({ sessionId: "old", busId: "bus", routeId: "A", status }); await flush(); });
    expect(screen.getByText("Route ended")).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText("Tracker offline")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  it("stops asking the oracle once the joined ride's tracker reports again", async () => {
    await mountJoined();
    await act(async () => { emit("A", { bus_A: silent() }); await flush(); }); await act(flush);
    const asked = fixture.status.mock.calls.length;
    expect(asked).toBe(1);
    vi.useFakeTimers();
    await act(async () => { emit("A", { bus_A: bus() }); await flush(); });
    // Within the live window: the joined bus is present, so nothing is polled.
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fixture.status).toHaveBeenCalledTimes(asked);
  });

  it("keeps chat for a joined passenger through the outage, and closes it with the ride", async () => {
    await mountJoined();
    expect(screen.getByRole("button", { name: "Open live chat" })).toBeTruthy();
    await act(async () => { emit("A", { bus_A: silent() }); await flush(); });
    expect(screen.getByRole("button", { name: "Open live chat" })).toBeTruthy();
    await act(async () => { emit("A", { bus_A: silent(45 * 60_000, { sessionId: "next" }) }); await flush(); });
    expect(screen.queryByRole("button", { name: "Open live chat" })).toBeNull();
  });

  it("does not keep a replaced ride's bus when its record had already aged out in a throttled tab", async () => {
    render(<PassengerWorkspace />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track A" }));
    const upsert = (value: Record<string, unknown>) => act(() => fixture.listeners.filter(listener => listener.active).forEach(listener =>
      (listener.next as unknown as (change: Record<string, unknown>) => void)({ type: "upsert", key: "bus_A", value, source: "listener" })));
    upsert({ ...bus(), tripState: "pre_departure" });
    expect(screen.getByRole("button", { name: "Join old" })).toBeTruthy();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    upsert(bus("next"));
    expect(screen.getByRole("button", { name: "Join next" })).toBeTruthy();
    expect(screen.queryByText(/^Held for old/)).toBeNull();
  });

  it("lists on Home a route whose running bus is silent, with its last-seen time", () => {
    fixture.activeB = 0; fixture.lastSeenB = Date.now() - 45 * 60_000;
    render(<PassengerWorkspace />);
    expect(screen.getByTestId("fixture-carousel").dataset.routes).toBe("A,B");
    expect(fixture.carousel!.getLastSeenAt?.("B")).toBe(fixture.lastSeenB);
    expect(fixture.carousel!.getActiveBusesCount("B")).toBe(0);
    act(() => { fixture.lastSeenB = undefined; refresh(); });
    expect(screen.getByTestId("fixture-carousel").dataset.routes).toBe("A");
  });

  it("ends a followed ride the operator ended early, says service ended and asks lightly for feedback", async () => {
    await followRide();
    vi.useFakeTimers();
    const now = Date.now();
    // End ride early strips the ride from the record and pauses the bus.
    await act(async () => {
      emit("A", { bus_A: { busId: "bus", routeId: "A", lat: 23, lng: 72, timestamp: now, backendReceivedAt: now, deviceState: "online",
        status: "offline", motionState: "stopped", automaticServicePaused: true, automaticServiceState: "paused" } });
      await flush();
    });
    expect(screen.getByText("Route ended")).toBeTruthy();
    expect(screen.getByText("The ride ended before the terminus.")).toBeTruthy();
    expect(screen.getByText("Service ended")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Light feedback")).toBeTruthy();
  });

  // #716 review (CodeRabbit): choosing stops, then Back, stops streaming the route; that is not a ride end.
  it("does not end a followed ride or the service when the passenger goes Back without boarding", async () => {
    const user = await followRide();
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.queryByText("Light feedback")).toBeNull();
    expect(screen.queryByText(/Service ended/)).toBeNull();
  });

  // #716 review (CodeRabbit, left open): the bus completes the followed ride and arms its return in one
  // delivery (a phone back from the background gets only the latest record). Observing the return ride
  // replaced the followed one before its end was seen, so its light prompt was lost.
  it("asks lightly about a followed ride whose bus arms its return in the same delivery", async () => {
    await followRide();
    vi.useFakeTimers();
    await act(async () => {
      emit("A", { bus_A: { ...bus("next"), tripState: "pre_departure", direction: "reverse", lastCompletedSessionId: "old", lastCompletedAt: Date.now(), lastCompletedRouteId: "A" } });
      await flush();
    });
    expect(screen.getByText("Route ended")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Light feedback")).toBeTruthy();
  });

  // #716 review: "Service ended" showed after every outbound ride, though the automatic return arms on
  // the same route about 30 s later.
  it("waits for the next bus, not service ended, when a joined ride completes and the bus still reports", async () => {
    await mountJoined();
    vi.useFakeTimers();
    await act(async () => { emit("A", { bus_A: completedRecord() }); await flush(); });
    expect(screen.getByText("Route ended")).toBeTruthy();
    expect(screen.getByText("The bus has reached the terminus.")).toBeTruthy();
    expect(screen.getByText("Waiting for the next bus")).toBeTruthy();
    expect(screen.queryByText(/^Service ended/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(screen.getByText("Feedback old")).toBeTruthy();
  });

  it("says service ended only once the completed bus stops reporting, never while the return can arm", async () => {
    render(<PassengerWorkspace />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Track A" }));
    act(() => emit("A", { bus_A: bus() }));
    const completedAt = Date.now();
    await act(async () => { emit("A", { bus_A: completedRecord(completedAt) }); await flush(); });
    // The bus stays at the terminus, reporting; a presence tick re-judges the route.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(completedAt + 3_000);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await flush(); });
    await act(async () => { emit("A", { bus_A: completedRecord(completedAt + 3_000) }); await flush(); });
    expect(screen.getByText("Waiting for live bus data…")).toBeTruthy();
    expect(screen.queryByText(/^Service ended/)).toBeNull();
    // No further fix: 92 s later the cleanup retires the node, and nothing on the route can start the return.
    vi.setSystemTime(completedAt + 95_000);
    await act(async () => { emit("A", { bus_A: { ...completedRecord(completedAt), status: "offline", deviceState: "offline" } }); await flush(); });
    expect(screen.getByText("Service ended")).toBeTruthy();
    // The return arms after all: the route has a bus again.
    await act(async () => {
      emit("A", { bus_A: { ...bus("next"), tripState: "pre_departure", direction: "reverse", lastCompletedSessionId: "old",
        lastCompletedAt: completedAt, lastCompletedRouteId: "A" } });
      await flush();
    });
    expect(screen.queryByText(/^Service ended/)).toBeNull();
  });
});

// NEW-6, 14 Dec 2026 ride: a hidden tab closes its socket, and on return the
// passenger read "0 routes", "No buses running" and "Check your connection"
// while the browser was online and the socket reopened within seconds.
describe("passenger home through a reconnect (NEW-6)", () => {
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const connection = (value: boolean) => act(() => fixture.connected!({ val: () => value }));
  const deliverCatalog = () => act(() => { fixture.catalogKey = fixture.requestedCatalogKey; refresh(); });
  const shownRoutes = () => screen.queryByTestId("fixture-carousel")?.dataset.routes ?? "";
  async function liveHome() {
    fixture.realResume = true; fixture.catalogKey = "nothing delivered yet";
    vi.useFakeTimers();
    render(<PassengerWorkspace />);
    connection(true);
    deliverCatalog();
    expect(shownRoutes()).toBe("A,B");
  }
  function setVisible(value: boolean) {
    fixture.visibility = value ? "visible" : "hidden";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  }
  // The page drops its socket after 30 s hidden (#584) and reopens it on return.
  async function returnToHiddenTab() {
    setVisible(false);
    await advance(30_000);
    connection(false);
    setVisible(true);
  }
  function expectNoFalseOutage() {
    expect(screen.queryByText("0 routes")).toBeNull();
    expect(screen.queryByText("No buses running")).toBeNull();
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  }

  it("keeps the live routes under 'Reconnecting' when a hidden tab's socket reopens", async () => {
    await liveHome();
    await returnToHiddenTab();
    await advance(FIRST_LOAD_GRACE_MS - 1);
    expect(screen.getByText("Reconnecting to live bus data…")).toBeTruthy();
    expect(shownRoutes()).toBe("A,B");
    expect(fixture.carousel!.getActiveBusesCount("B")).toBe(1);
    expect(screen.getByText("2 routes")).toBeTruthy();
    expectNoFalseOutage();
    await advance(1);
    expect(screen.getByText("Unable to reach live data. Check your connection.")).toBeTruthy();
    expect(screen.getByText("0 routes")).toBeTruthy();
  });

  it("keeps a silent bus's last-seen time under 'Reconnecting' too", async () => {
    fixture.activeB = 0; fixture.lastSeenB = Date.now() - 45 * 60_000;
    await liveHome();
    await returnToHiddenTab();
    await advance(FIRST_LOAD_GRACE_MS - 1);
    expect(shownRoutes()).toBe("A,B");
    expect(fixture.carousel!.getLastSeenAt?.("B")).toBe(fixture.lastSeenB);
    expectNoFalseOutage();
  });

  it("drops a held route once its silent bus was last seen 90 minutes ago, and keeps the live one", async () => {
    fixture.activeB = 0; fixture.lastSeenB = Date.now() - 90 * 60_000 + 34_000;
    await liveHome();
    await returnToHiddenTab();
    expect(shownRoutes()).toBe("A,B");
    await advance(FIRST_LOAD_GRACE_MS - 1);
    expect(shownRoutes()).toBe("A");
    expect(screen.getByText("Reconnecting to live bus data…")).toBeTruthy();
  });

  it("holds the routes while the reopened socket waits for the catalog, then shows what it delivers", async () => {
    await liveHome();
    await returnToHiddenTab();
    await advance(2_000);
    connection(true);
    expect(shownRoutes()).toBe("A,B");
    expect(screen.getByText("Reconnecting to live bus data…")).toBeTruthy();
    expectNoFalseOutage();
    // The list really became empty while the tab was hidden: say so.
    fixture.catalogEmpty = true;
    deliverCatalog();
    expect(screen.getByText("No buses running")).toBeTruthy();
    expect(screen.getByText("0 routes")).toBeTruthy();
    expect(screen.queryByText("Reconnecting to live bus data…")).toBeNull();
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  });

  it("drops the held routes at once when the reconnected catalog read fails", async () => {
    await liveHome();
    await returnToHiddenTab();
    await advance(2_000);
    connection(true);
    fixture.catalogError = "Live data is not ready.";
    deliverCatalog();
    expect(shownRoutes()).toBe("");
    expect(screen.getByText("Live bus data is not available right now.")).toBeTruthy();
    expect(screen.queryByText("Reconnecting to live bus data…")).toBeNull();
  });

  it("says loading, not unavailable, when the reconnect has no routes to hold", async () => {
    fixture.realResume = true; fixture.catalogKey = "nothing delivered yet";
    vi.useFakeTimers();
    render(<PassengerWorkspace />);
    connection(true);
    connection(false);
    expect(screen.getByText("Loading live routes…")).toBeTruthy();
    expectNoFalseOutage();
    await advance(FIRST_LOAD_GRACE_MS);
    expect(screen.getByText("Unable to reach live data. Check your connection.")).toBeTruthy();
  });

  it("shows the offline copy at once when the browser goes offline", async () => {
    await liveHome();
    fixture.online = false;
    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(screen.getByText("Unable to reach live data. Check your connection.")).toBeTruthy();
    expect(screen.getByText("0 routes")).toBeTruthy();
  });

  it("does not hold the routes again when the socket flaps after its grace", async () => {
    await liveHome();
    await returnToHiddenTab();
    await advance(FIRST_LOAD_GRACE_MS - 3_000);
    connection(true);
    connection(false);
    await advance(3_000);
    expect(screen.getByText("Unable to reach live data. Check your connection.")).toBeTruthy();
    connection(true);
    connection(false);
    expect(screen.getByText("Unable to reach live data. Check your connection.")).toBeTruthy();
  });
});
