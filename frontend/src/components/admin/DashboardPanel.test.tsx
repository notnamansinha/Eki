// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import DashboardPanel from "./DashboardPanel";
import type { ActiveBusEntry } from "@/lib/activeBusEntries";
import type { RouteData } from "@/hooks/useRoutes";
import type { BusLocationData } from "@/hooks/useBusLocations";
import type { UseActiveBusesOptions } from "@/hooks/useActiveBuses";
import type { LiveBusChange } from "@/lib/liveBusStore";
import { fixtureBus, route } from "../../../../e2e/fixtures/state";
const QA_BUSES = [{ id: "qa-bus", name: "QA bus", assignedRoutes: ["qa-route"] }];
const state = vi.hoisted(() => ({ sessionDocs: [] as unknown[], sessionQueries: [] as unknown[], sessionError: null as string | null, retrySessions: vi.fn(), entries: [] as ActiveBusEntry[], buses: [] as { id: string; name: string; assignedRoutes: string[] }[], busesLoading: false, busesError: null as string | null, routes: [] as RouteData[], resuming: false, driversLoading: false, busLocations: [] as BusLocationData[], busLocationsError: null as string | null, retryBusLocations: vi.fn(), realFleet: false, fleetListeners: [] as ((change: LiveBusChange) => void)[], map: null as null | { panTo: ReturnType<typeof vi.fn>; setZoom: ReturnType<typeof vi.fn>; getZoom: () => number } }));
vi.mock("@vis.gl/react-google-maps", () => ({ Map: ({children}: {children: ReactNode}) => <div>{children}</div>, AdvancedMarker: ({ children, position, anchorLeft, anchorTop, onClick }: { children: ReactNode; position: unknown; anchorLeft?: string; anchorTop?: string; onClick?: () => void }) => <div data-marker={JSON.stringify(position)} data-anchor={JSON.stringify([anchorLeft, anchorTop])} onClick={onClick}>{children}</div>, useMap: () => state.map }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ role: "admin", user: {uid: "qa-admin"} }) }));
vi.mock("@/hooks/useCollection", () => ({ useCollection: (path: string, options: unknown) => { state.sessionQueries.push([path, options]); return { data: state.sessionDocs, loading: false, error: state.sessionError, retry: state.retrySessions }; } }));
// `realFleet` runs the real hook on a synthetic fleet store, for the reconnect hold (BX-02).
vi.mock("@/hooks/useActiveBuses", async (importOriginal) => { const actual = await importOriginal<typeof import("@/hooks/useActiveBuses")>(); return { useActiveBuses: (options?: UseActiveBusesOptions) => state.realFleet ? actual.useActiveBuses(options) : state.entries }; });
vi.mock("@/lib/liveBusStore", () => ({ subscribeLiveBusChanges: (next: (change: LiveBusChange) => void) => { state.fleetListeners.push(next); return () => { state.fleetListeners = state.fleetListeners.filter(listener => listener !== next); }; } }));
vi.mock("@/hooks/useBusLocations", () => ({ useBusLocations: () => ({ busLocations: state.busLocations, error: state.busLocationsError, retry: state.retryBusLocations }) }));
vi.mock("@/hooks/useRTDBResume", () => ({ useRTDBResume: () => ({ isResuming: state.resuming }) }));
vi.mock("@/hooks/useBuses", () => ({ useBuses: () => ({ buses: state.buses, loading: state.busesLoading, error: state.busesError, retry: vi.fn() }) }));
vi.mock("@/hooks/useDrivers", () => ({ useDrivers: () => ({ drivers: state.driversLoading ? [] : [{id: "qa-driver", name: "QA driver", assignedBusId: "qa-bus"}], loading: state.driversLoading }) }));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes: state.routes }) }));
// Live Ops must not draw route lines; this mock makes a regression visible.
vi.mock("@/components/maps/DirectionsRoute", () => ({ default: () => <div data-testid="road" /> }));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: ({ sessionId, busName }: { sessionId: string; busName?: string }) => <><p>Chat session {sessionId}</p><p>Chat with {busName}</p><input aria-label="Draft" /></> }));
vi.mock("@/components/admin/LastRideChat", () => ({ default: ({ busId, busName, rideStarting, liveDataUnavailable, onOpenRide, onClose }: { busId: string; busName: string; rideStarting?: boolean; liveDataUnavailable?: boolean; onOpenRide: (sessionId: string | undefined) => void; onClose: () => void }) =>
  <div><p>Last ride chat of {busId}, {busName}</p>{rideStarting && <p>Ride starting</p>}{liveDataUnavailable && <p>Live data out</p>}<button onClick={() => onOpenRide("qa-session")}>Ride still open</button><button onClick={() => onOpenRide(undefined)}>Ride ended</button><button onClick={onClose}>Close chat</button></div> }));
const chatUnread = vi.hoisted(() => ({ counts: {} as Record<string, number>, calls: [] as unknown[][] }));
vi.mock("@/hooks/useRideChatUnread", () => ({ useRideChatUnread: (sessionId: string, userId: string, open: boolean, reader?: string) => {
  chatUnread.calls.push([sessionId, userId, open, reader]);
  return open ? 0 : chatUnread.counts[sessionId] ?? 0;
} }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: {currentUser: {getIdToken: async () => "synthetic-token"}} }));
vi.mock("@/components/ui/CustomSelect", () => ({default: ({ariaLabel, value, options, onChange, disabled}: {ariaLabel: string; value: string; options: {value: string; label: string}[]; onChange: (value: string) => void; disabled?: boolean}) => <select aria-label={ariaLabel} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>}));
beforeEach(() => { chatUnread.counts = {}; chatUnread.calls = []; state.sessionDocs = []; state.sessionQueries = []; state.sessionError = null; state.retrySessions.mockReset(); state.map = null; state.entries = []; state.buses = QA_BUSES.map(bus => ({ ...bus })); state.busesLoading = false; state.busesError = null; state.busLocations = []; state.busLocationsError = null; state.retryBusLocations.mockReset(); state.realFleet = false; state.fleetListeners = []; state.resuming = false; state.driversLoading = false; state.routes = [{ ...route, stops: [] }]; vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://api.example.test"); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const cssColour = (hex: string) => { const probe = document.createElement("div"); probe.style.background = hex; return probe.style.background; };
const markerColour = (label: string) => (screen.getByTitle(title => title.startsWith(`${label} —`)).firstElementChild as HTMLElement).style.background;
/** The bus's chat button works without a ride: it explains itself instead of being missing or dead. */
function expectNoRideChat() {
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Open live chat for QA bus (qa-bus), no ride running" });
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(screen.getByText("Last ride chat of qa-bus, QA bus (qa-bus)")).toBeTruthy();
  expect(screen.queryByText(/Chat session/)).toBeNull();
}
describe("admin service creation", () => {
  it("offers recovery for a terminal automatic intent without reviving the old ride",()=>{
    state.entries=[{...fixtureBus(),sessionId:undefined,status:"offline",automaticServiceState:"paused"} as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByRole("button",{name:"Resume automatic tracking for QA bus (qa-bus)"})).toBeTruthy();
  });
  it("offers one resume per paused route of the same bus", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    state.entries=[{...fixtureBus(),sessionId:undefined,status:"offline",automaticServiceState:"paused"} as ActiveBusEntry,
      {...fixtureBus(),routeId:"qa-route-2",sessionId:undefined,status:"offline",automaticServiceState:"paused"} as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getAllByRole("button",{name:"Resume automatic tracking for QA bus (qa-bus)"})).toHaveLength(2);
    expect(errors.mock.calls.some(call => String(call[0]).includes("same key"))).toBe(false);
    errors.mockRestore();
  });
  it("waits for the operator list instead of reporting a missing operator", async () => {
    state.driversLoading = true;
    state.entries=[{...fixtureBus(),status:"offline",sessionId:undefined,automaticServicePaused:true} as ActiveBusEntry];
    const send = vi.fn(); vi.stubGlobal("fetch", send);
    render(<DashboardPanel />);
    await userEvent.setup().click(screen.getByRole("button",{name:"Resume automatic tracking for QA bus (qa-bus)"}));
    expect(screen.getByText(/Operators are still loading/)).toBeTruthy();
    expect(screen.queryByText(/Assign exactly one operator/)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it("explains a blocked automatic setup using the authoritative assignment state",()=>{
    state.entries=[{...fixtureBus(),sessionId:undefined,status:"offline",automaticServiceState:"assignment_required"} as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByText("Assignment required")).toBeTruthy();
  });
  it.each([200,503])("retries an uncertain resume response %s with the same operation key",async status=>{
    state.entries=[{...fixtureBus(),status:"offline",sessionId:undefined,automaticServicePaused:true} as ActiveBusEntry];
    const send=vi.fn().mockResolvedValueOnce(new Response('{}',{status})).mockResolvedValueOnce(new Response('{"sessionId":"resumed-session"}'));
    vi.stubGlobal("fetch",send);render(<DashboardPanel />);const user=userEvent.setup();
    await user.click(screen.getByRole("button",{name:"Resume automatic tracking for QA bus (qa-bus)"}));
    await screen.findByText(status===200?/did not confirm/:/HTTP 503/);
    await user.click(screen.getByRole("button",{name:"Resume automatic tracking for QA bus (qa-bus)"}));
    await screen.findByText(/Automatic tracking resumed/);
    const first=new Headers(send.mock.calls[0][1].headers).get("Idempotency-Key");
    expect(first).toBeTruthy();expect(new Headers(send.mock.calls[1][1].headers).get("Idempotency-Key")).toBe(first);
  });
  it("retains an offline session as paused without counting it as a live service", () => {
    state.entries=[{...fixtureBus("forward"),deviceState:"offline"} as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByText("Service paused")).toBeTruthy();
    expect(screen.getByText("0 devices online · 0 services")).toBeTruthy();
  });
  it("keeps a bus at its last known location after its live record is removed", () => {
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.5, lng: 72.5, sampledAt: Date.now() - 3 * 3_600_000 } }];
    const { container } = render(<DashboardPanel />);
    expect(screen.getByText("Offline")).toBeTruthy();
    expect(screen.getByText("Last seen 3h ago")).toBeTruthy();
    expect(container.querySelector('[data-marker*="23.5"]')).toBeTruthy();
    expect(screen.getByText("0 devices online · 0 services")).toBeTruthy();
  });
  it("does not draw the last fix of a bus that is not registered", () => {
    state.busLocations = [
      { id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.5, lng: 72.5, sampledAt: Date.now() - 3 * 3_600_000 } },
      { id: "TEST_X", routeId: "qa-route", lastKnownLocation: { lat: 23.6, lng: 72.6, sampledAt: Date.now() - 312 * 3_600_000 } },
    ];
    const { container } = render(<DashboardPanel />);
    expect(container.querySelector('[data-marker*="23.5"]')).toBeTruthy();
    expect(container.querySelector('[data-marker*="23.6"]')).toBeNull();
    expect(screen.queryByText(/TEST_X/)).toBeNull();
    expect(screen.queryByText("Last seen 312h ago")).toBeNull();
  });
  it("draws last fixes only once the fleet registry has loaded, and all of them if it cannot be read", () => {
    state.busLocations = [{ id: "TEST_X", routeId: "qa-route", lastKnownLocation: { lat: 23.6, lng: 72.6, sampledAt: Date.now() - 3_600_000 } }];
    state.busesLoading = true; state.buses = [];
    const { container, rerender } = render(<DashboardPanel />);
    expect(container.querySelector('[data-marker*="23.6"]')).toBeNull();
    state.busesLoading = false; state.busesError = "Missing or insufficient permissions.";
    rerender(<DashboardPanel />);
    expect(container.querySelector('[data-marker*="23.6"]')).toBeTruthy();
  });
  it("reports unavailable last known locations instead of an empty fleet and retries them", async () => {
    state.busLocationsError = "Missing or insufficient permissions.";
    render(<DashboardPanel />);
    expect(screen.getByRole("alert").textContent).toContain("Last known locations of offline buses are unavailable.");
    await userEvent.setup().click(within(screen.getByRole("alert")).getByRole("button", { name: "Retry" }));
    expect(state.retryBusLocations).toHaveBeenCalledOnce();
  });
  it("places a live ride with no fix yet at the bus's last known location", async () => {
    state.entries = [{ ...fixtureBus("forward"), lat: undefined, lng: undefined } as ActiveBusEntry];
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.5, lng: 72.5, sampledAt: Date.now() - 2 * 3_600_000 } }];
    const { container } = render(<DashboardPanel />);
    expect(container.querySelector('[data-marker*="23.5"]')).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Open live details for QA bus (qa-bus)" })).toHaveLength(1);
    await userEvent.setup().click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    expect(screen.getByText(/last known 2h ago/)).toBeTruthy();
  });
  it("prefers the live record over the durable last fix", () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.5, lng: 72.5, sampledAt: 1 } }];
    render(<DashboardPanel />);
    expect(screen.getAllByRole("button", { name: "Open live details for QA bus (qa-bus)" })).toHaveLength(1);
    expect(screen.queryByText("Offline")).toBeNull();
  });
  it("labels an ended ride on an offline bus as completed, not paused", () => {
    state.entries = [{ ...fixtureBus("forward"), tripState: "completed", status: "offline", deviceState: "offline" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.queryByText("Service paused")).toBeNull();
  });
  it("names the admin-only return and a parked return instead of a silent gap (#662)", () => {
    state.entries = [{ ...fixtureBus("reverse"), adminOnlyReturn: true, tripState: "in_service", motionState: "moving" } as ActiveBusEntry];
    const { unmount } = render(<DashboardPanel />);
    expect(screen.getAllByText(/RETURNING to first stop/).length).toBeGreaterThan(0);
    unmount();
    state.entries = [{ ...fixtureBus("reverse"), adminOnlyReturn: true, tripState: "in_service", motionState: "stopped" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getAllByText(/Parked · next service starts automatically/).length).toBeGreaterThan(0);
  });
  it("names the admin-only return read from the projection's adminBuses, as the fleet store parses it (#662)", async () => {
    const { fleetRouteBuses } = await import("@/lib/fleetRouteBuses");
    // As published: the passenger record under adminBuses, which only admins can read.
    const parsed = fleetRouteBuses({ adminBuses: { "node:qa-bus_qa-route": { ...fixtureBus("reverse"), motionState: "moving", speed: 30 } } });
    state.entries = Object.values(parsed) as unknown as ActiveBusEntry[];
    render(<DashboardPanel />);
    expect(screen.getAllByText(/RETURNING to first stop · admin only/).length).toBeGreaterThan(0);
  });
  it("does not offer resume while the paused receiver is offline", () => {
    state.entries = [{ ...fixtureBus(), status: "offline", sessionId: undefined, automaticServicePaused: true, deviceState: "offline" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByText("Tracking paused")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume automatic tracking for QA bus (qa-bus)" })).toBeNull();
  });
  it("offers an explicit resume only for an intentionally paused receiver", async () => {
    state.entries=[{...fixtureBus(),status:"offline",sessionId:undefined,automaticServicePaused:true} as ActiveBusEntry];
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response('{"sessionId":"resumed-session","direction":null}')));
    render(<DashboardPanel />);
    await userEvent.setup().click(screen.getByRole("button",{name:"Resume automatic tracking for QA bus (qa-bus)"}));
    expect(await screen.findByText(/Automatic tracking resumed/)).toBeTruthy();
  });
  it("explains automatic service admission without a manual start control", () => {
    render(<DashboardPanel />);
    expect(screen.queryByRole("button", {name:"Start service"})).toBeNull();
    expect(screen.getByText(/Services start automatically/)).toBeTruthy();
  });
  it("marks retained telemetry delayed using the passenger threshold and recovers on a fresh receipt", async () => {
    const { SIGNAL_LOST_MS } = await import("@/lib/liveBusFreshness");
    const now = Date.now();
    state.entries = [{ ...fixtureBus("forward"), timestamp: now - SIGNAL_LOST_MS - 1000, backendReceivedAt: now - SIGNAL_LOST_MS - 1000 } as ActiveBusEntry];
    const user = userEvent.setup(); const view = render(<DashboardPanel />);
    expect(screen.getByText("Live location updates delayed")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    expect(within(screen.getByRole("dialog")).getByText("Live location updates delayed")).toBeTruthy();
    expect(within(screen.getByRole("dialog")).queryByText("Connected")).toBeNull();
    state.entries = [{ ...state.entries[0], timestamp: Date.now(), backendReceivedAt: Date.now() }];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText("Live location updates delayed")).toBeNull();
    expect(within(screen.getByRole("dialog")).getByText("Connected")).toBeTruthy();
  });
  it("tells the operator within 30 s of silence, not 90 s (field ride, 29 Oct 2026)", () => {
    // A frozen clock keeps a slow render from ageing the 29 s sample past 30 s.
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const aged = (ageMs: number) => [{ ...fixtureBus("forward"), timestamp: now - ageMs, backendReceivedAt: now - ageMs } as ActiveBusEntry];
    state.entries = aged(29_000);
    const view = render(<DashboardPanel />);
    expect(screen.queryByText("Live location updates delayed")).toBeNull();
    expect(screen.queryByText("Service paused")).toBeNull();
    expect(markerColour("QA bus (qa-bus)")).toBe(cssColour("#FBBF24"));
    state.entries = aged(31_000);
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Live location updates delayed")).toBeTruthy();
    expect(screen.getByText("Service paused")).toBeTruthy();
    expect(markerColour("QA bus (qa-bus)")).toBe(cssColour("#FB923C"));
  });
  it("does not infer receiver failure from uncertain motion", () => {
    state.entries = [{ ...fixtureBus("forward"), motionState: "uncertain" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByText("Motion uncertain")).toBeTruthy();
    expect(screen.queryByText("No GPS")).toBeNull();
  });
  it.each(["forward", "reverse"] as const)("shows only published passed stops and the ordered next stop in %s travel", async direction => {
    state.routes = [{ ...route, stops: [...route.stops, { id: "c", name: "Gamma", shortName: "C", lat: 23.02, lng: 72.02 }] }];
    state.entries = [{ ...fixtureBus(direction), currentStopIndex: 2 } as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    expect(screen.getByText("2/3 passed")).toBeTruthy();
    expect(screen.queryByText("3/3 stops")).toBeNull();
    expect(screen.getByText("Next Stop").nextElementSibling?.textContent).toBe(direction === "forward" ? "Gamma" : "Alpha");
  });
  it.each([undefined, -1, 0.5, 3])("does not invent admin progress for published index %s", async currentStopIndex => {
    state.routes = [{ ...route, stops: [...route.stops, { id: "c", name: "Gamma", shortName: "C", lat: 23.02, lng: 72.02 }] }];
    state.entries = [{ ...fixtureBus("forward"), currentStopIndex } as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    expect(screen.queryByText("Next Stop")).toBeNull();
    expect(screen.queryByText("Following Stop")).toBeNull();
    expect(screen.queryByText("Route Progress")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    const drawer = within(screen.getByRole("dialog", { name: "Live details for QA bus (qa-bus)" }));
    expect(drawer.getByText("Next stop").parentElement?.textContent).toBe("Next stop—");
  });
  it("lists boarded passengers with From, To and boarded time in Live details", async () => {
    state.routes = [{ ...route, stops: [{ id: "s1", name: "Campus" }, { id: "s2", name: "Vaishnodevi" }] } as unknown as RouteData];
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    const sessionId = (state.entries[0] as ActiveBusEntry).sessionId;
    state.sessionDocs = [{ id: sessionId, passengers: { u1: { userId: "u1", userName: "Asha", boardingStopId: "s1", alightingStopId: "s2", joinedAt: Date.UTC(2026, 11, 1, 12, 40) }, u2: { userId: "u2", userName: "Ravi", boardingStopId: "s1", alightingStopId: null, joinedAt: Date.UTC(2026, 11, 1, 12, 50) } } }];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    const list = within(screen.getByRole("region", { name: "Boarded passengers" }));
    expect(list.getByText("Boarded passengers (2)")).toBeTruthy();
    const items = list.getAllByRole("listitem");
    expect(items[0].textContent).toContain("Asha");
    expect(items[0].textContent).toContain("From: Campus");
    expect(items[0].textContent).toContain("To: Vaishnodevi");
    expect(items[1].textContent).toContain("To: Unavailable");
    expect(state.sessionQueries).toContainEqual(["ride_sessions", { maxResults: 1, whereConstraints: [{ fieldPath: "__name__", op: "==", value: sessionId }] }]);
  });
  it("offers a full-size Retry when boarded passengers cannot be read", async () => {
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    state.sessionError = "Missing or insufficient permissions.";
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    const alert = within(screen.getByRole("region", { name: "Boarded passengers" })).getByRole("alert");
    expect(alert.textContent).toContain("Boarded passengers unavailable.");
    const retry = within(alert).getByRole("button", { name: "Retry boarded passengers" });
    expect(retry.className).toContain("min-h-11");
    expect(retry.className).toContain("bg-brand-accent");
    expect(retry.classList.contains("underline")).toBe(false);
    await user.click(retry);
    expect(state.retrySessions).toHaveBeenCalledOnce();
  });
  it("says so when nobody has boarded the active ride", async () => {
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    expect(screen.getByText("No passengers boarded yet.")).toBeTruthy();
  });
  it("keeps Live details destructive actions at full height in a separated group", async () => {
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    const drawer = within(screen.getByRole("dialog", { name: "Live details for QA bus (qa-bus)" }));
    const group = drawer.getByTestId("live-details-destructive-actions");
    for (const name of ["Clear Messages", "End ride early"]) {
      const button = drawer.getByRole("button", { name });
      expect(group.contains(button)).toBe(true);
      expect(button.classList.contains("h-11")).toBe(true);
      expect(button.classList.contains("shrink-0")).toBe(true);
    }
    expect(group.classList.contains("flex-col")).toBe(true);
  });
  it("shows readable route matching in Live details and keeps raw values behind the technical toggle", async () => {
    state.entries = [{ ...fixtureBus("forward"), routeState: "POSSIBLE_OFF_ROUTE", matchConfidence: 0.5, routeVersion: 1796131289493, routeSource: "dynamic-reroute",
      rawLocation: { lat: 23.03, lng: 72.55, speed: 5, heading: 90, gpsHdop: 0.9, motionState: "moving", seq: 4242, sampledAt: Date.now() } } as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    const drawer = within(screen.getByRole("dialog", { name: "Live details for QA bus (qa-bus)" }));
    expect(drawer.getByText("Route matching").nextElementSibling?.textContent).toBe("Checking route");
    expect(drawer.getByText("Route context").nextElementSibling?.textContent).toBe("Rerouted path");
    expect(screen.queryByText(/POSSIBLE_OFF_ROUTE|1796131289493|dynamic-reroute|seq 4242/)).toBeNull();
    expect(drawer.queryByText("Location diagnostics")).toBeNull();
    await user.click(drawer.getByRole("checkbox", { name: "Show technical details" }));
    expect(screen.getByText("v1796131289493 · dynamic-reroute · POSSIBLE_OFF_ROUTE")).toBeTruthy();
    expect(drawer.getByText("Location diagnostics").parentElement?.textContent).toContain("seq 4242");
  });
  it("draws no route line on the Live Ops map for in-service, rerouted or long-offline rides", () => {
    state.routes = [{ ...route, polyline: "_ekkC_omvLg^_Xg^od@", forwardPolyline: "_ekkC_omvLg^_Xg^od@", reversePolyline: "_ekkC_omvLf^~Wf^nd@" }];
    state.entries = [
      fixtureBus("forward") as ActiveBusEntry,
      { ...fixtureBus("reverse", "qa-session-2", "qa-bus-2"), routeSource: "dynamic-reroute" } as ActiveBusEntry,
      { ...fixtureBus("forward", "qa-session-3", "qa-bus-3"), deviceState: "offline", timestamp: Date.now() - 15 * 3_600_000, backendReceivedAt: Date.now() - 15 * 3_600_000 } as ActiveBusEntry,
    ];
    render(<DashboardPanel />);
    expect(screen.getAllByTitle(/^(QA bus \(qa-bus\)|qa-bus-\d) —/)).toHaveLength(3);
    expect(screen.getByText("Service paused")).toBeTruthy();
    expect(screen.queryByTestId("road")).toBeNull();
  });
  it("keeps a long-offline ride at its last location without treating it as in service", async () => {
    const stale = Date.now() - 15 * 3_600_000;
    state.entries = [
      fixtureBus("forward") as ActiveBusEntry,
      { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), lat: 23.004, lng: 72.004, deviceState: "offline", motionState: "moving", timestamp: stale, backendReceivedAt: stale } as ActiveBusEntry,
    ];
    const user = userEvent.setup(); render(<DashboardPanel />);
    // The marker stays at the last known location, however old, in the offline colour.
    expect(screen.getByTitle(/^qa-bus-2 —/).closest("[data-marker]")?.getAttribute("data-marker")).toBe('{"lat":23.004,"lng":72.004}');
    expect(screen.getByTitle(/^qa-bus-2 —/).title).toMatch(/^qa-bus-2 — Service paused/);
    expect(markerColour("qa-bus-2")).toBe(cssColour("#FB923C"));
    expect(markerColour("QA bus (qa-bus)")).toBe(cssColour("#FBBF24"));
    expect(screen.getByText("1 device online · 1 service")).toBeTruthy();
    for (const card of screen.getAllByRole("button", { expanded: false })) await user.click(card);
    const card = (name: string) => within(screen.getByText(name, { selector: "p" }).closest("[data-fleet-card]") as HTMLElement);
    const live = card("QA bus"), paused = card("qa-bus-2");
    expect((live.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }) as HTMLButtonElement).disabled).toBe(false);
    expect(live.queryByText("Delay returns when the receiver reports again.")).toBeNull();
    expect((paused.getByRole("button", { name: "Increase delay by 1 minute for qa-bus-2" }) as HTMLButtonElement).disabled).toBe(true);
    expect(paused.getByText("Delay returns when the receiver reports again.")).toBeTruthy();
    // Ending the stale ride stays available as the recovery action.
    expect(paused.getByRole("button", { name: "End ride early" })).toBeTruthy();
  });
  it("pauses live controls after 30 s of silence and restores them on the next fix", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const at = (ageMs: number) => [{ ...fixtureBus("forward"), timestamp: now - ageMs, backendReceivedAt: now - ageMs } as ActiveBusEntry];
    state.entries = at(31_000);
    const user = userEvent.setup(); const view = render(<DashboardPanel />);
    await user.click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    const delay = () => screen.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }) as HTMLButtonElement;
    expect(delay().disabled).toBe(true);
    expect(screen.getByText("Delay returns when the receiver reports again.")).toBeTruthy();
    state.entries = at(0);
    view.rerender(<DashboardPanel />);
    expect(delay().disabled).toBe(false);
    expect(screen.queryByText("Delay returns when the receiver reports again.")).toBeNull();
    expect(markerColour("QA bus (qa-bus)")).toBe(cssColour("#FBBF24"));
  });
  it("offers no boarding code on a live ride now that passengers board without one (25 Oct 2026)", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    const card = within(screen.getByText("QA bus", { selector: "p" }).closest("[data-fleet-card]") as HTMLElement);
    expect((card.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }) as HTMLButtonElement).disabled).toBe(false);
    expect(card.getByRole("button", { name: "End ride early" })).toBeTruthy();
    expect(card.queryByRole("button", { name: /boarding code/i })).toBeNull();
    expect(card.queryByText(/boarding code/i)).toBeNull();
  });
  it("does not count a ride without confirmed receiver presence as live service", async () => {
    state.entries = [{ ...fixtureBus("forward"), deviceState: undefined } as unknown as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    expect(screen.getByText("0 devices online · 0 services")).toBeTruthy();
    expect(screen.getByText("Service paused")).toBeTruthy();
    expect(markerColour("QA bus (qa-bus)")).toBe(cssColour("#FB923C"));
    await user.click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    expect((screen.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("centers the bus glyph on its coordinate while its label stays outside the anchor box", () => {
    state.entries = [{ busId: "qa-bus", routeId: "qa-route", lat: 23, lng: 72, timestamp: Date.now(), deviceState: "online", motionState: "stopped", speed: 0 }];
    render(<DashboardPanel />);
    const glyph = screen.getByTitle(/^QA bus \(qa-bus\) —/);
    expect(glyph.closest("[data-marker]")?.getAttribute("data-anchor")).toBe('["-50%","-50%"]');
    expect(glyph.style.width).toBe("36px"); expect(glyph.style.height).toBe("36px");
    expect((glyph.lastElementChild as HTMLElement).style.position).toBe("absolute");
    expect(glyph.closest("[data-marker]")?.getAttribute("data-marker")).toBe('{"lat":23,"lng":72}');
  });
  it("keeps the online counter current when telemetry arrives between clock ticks", () => {
    vi.useFakeTimers(); const start = Date.now();
    state.entries = [{ busId: "qa-bus", routeId: "qa-route", deviceState: "online", timestamp: start }];
    const view = render(<DashboardPanel />);
    expect(screen.getByText("1 device online · 0 services")).toBeTruthy();
    vi.setSystemTime(start + 12_000);
    state.entries = [{ ...state.entries[0], timestamp: Date.now() }];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("1 device online · 0 services")).toBeTruthy();
  });
  it("keeps one bus's delay change locked while another bus's delay change completes", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry, { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), routeId: route.id } as ActiveBusEntry];
    const pending: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { pending.push(resolve); })));
    const user = userEvent.setup(); render(<DashboardPanel />);
    for (const card of screen.getAllByRole("button", { expanded: false })) await user.click(card);
    await user.click(screen.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }));
    await user.click(screen.getByRole("button", { name: "Increase delay by 1 minute for qa-bus-2" }));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1](new Response('{"saved":true,"delayMinutes":1}'));
    await screen.findByText("Delay updated to 1 minute for qa-bus-2.");
    expect((screen.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }) as HTMLButtonElement).disabled).toBe(true);
    pending[0](new Response('{"saved":true,"delayMinutes":1}'));
    await screen.findByText("Delay updated to 1 minute for QA bus (qa-bus).");
    expect((screen.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }) as HTMLButtonElement).disabled).toBe(false);
  });
  it("shows why ending a ride early failed instead of leaving the reason behind the dialog", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"error":"Ride session changed."}', { status: 409 })));
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    await user.click(screen.getByRole("button", { name: "End ride early" }));
    await user.click(within(screen.getByRole("dialog", { name: "End ride early?" })).getByRole("button", { name: "End ride" }));
    expect(await screen.findByText("Ride session changed.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "End ride early?" })).toBeNull();
  });
  it("offers End ride from the live details drawer as well as the expanded card (desktop retest, 29 Oct 2026)", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"stopped":true,"interrupted":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    await user.click(within(screen.getByRole("dialog", { name: "Live details for QA bus (qa-bus)" })).getByRole("button", { name: "End ride early" }));
    expect(screen.queryByRole("dialog", { name: "Live details for QA bus (qa-bus)" })).toBeNull();
    await user.click(within(screen.getByRole("dialog", { name: "End ride early?" })).getByRole("button", { name: "End ride" }));
    expect(await screen.findByText(/ended early and was saved to history/)).toBeTruthy();
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).toMatchObject({ busId: "qa-bus", sessionId: "qa-session", driverId: "qa-driver" });
  });
  it("still offers End ride when the live projection lacks the driver, and lets the server use the ride's own identity", async () => {
    state.entries = [{ ...fixtureBus("forward"), driverId: undefined } as ActiveBusEntry];
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"stopped":true,"interrupted":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    await user.click(screen.getByRole("button", { name: "End ride early" }));
    await user.click(within(screen.getByRole("dialog", { name: "End ride early?" })).getByRole("button", { name: "End ride" }));
    await screen.findByText(/ended early and was saved to history/);
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).not.toHaveProperty("driverId");
  });
  it("does not report a ride that had already completed as ended early", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"stopped":true,"alreadyCompleted":true}')));
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    await user.click(screen.getByRole("button", { name: "End ride early" }));
    await user.click(within(screen.getByRole("dialog", { name: "End ride early?" })).getByRole("button", { name: "End ride" }));
    expect(await screen.findByText(/had already completed at its terminal; it was not interrupted/)).toBeTruthy();
    expect(screen.queryByText(/ended early and was saved/)).toBeNull();
  });
  it.each([
    ["completes", { tripState: "completed" }],
    ["is replaced by a new session", { sessionId: "qa-session-NEW" }],
  ])("closes the open End ride confirm when its ride %s, without sending a stop", async (_name, change) => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup(); const view = render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    await user.click(screen.getByRole("button", { name: "End ride early" }));
    expect(screen.getByRole("dialog", { name: "End ride early?" })).toBeTruthy();
    state.entries = [{ ...fixtureBus("forward"), ...change } as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "End ride early?" })).toBeNull());
    expect(screen.getByText("Ride qa-session already ended; nothing was interrupted.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("pans to a selected bus without zooming out a closer admin view (#685)", () => {
    let zoom = 17;
    vi.stubGlobal("google", { maps: { TrafficLayer: class { setMap() {} } } });
    state.map = { panTo: vi.fn(), setZoom: vi.fn(), getZoom: () => zoom };
    const bus = fixtureBus("forward");
    state.entries = [{ ...bus } as ActiveBusEntry];
    const { container } = render(<DashboardPanel />);
    const select = container.querySelector<HTMLButtonElement>("[data-fleet-card] button[aria-expanded]")!;
    fireEvent.click(select);
    expect(state.map.panTo).toHaveBeenLastCalledWith({ lat: bus.lat, lng: bus.lng });
    expect(state.map.setZoom).not.toHaveBeenCalled();
    zoom = 12;
    fireEvent.click(select);
    expect(state.map.panTo).toHaveBeenCalledTimes(2);
    expect(state.map.setZoom).toHaveBeenCalledWith(15);
  });
  it("never lets the desktop fleet list squash a card and clip its End ride row", () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry, { ...fixtureBus("reverse", "qa-session-2", "qa-bus-2") } as ActiveBusEntry];
    const { container } = render(<DashboardPanel />);
    const cards = container.querySelectorAll("[data-fleet-card]");
    expect(cards).toHaveLength(2);
    cards.forEach(card => expect(card.className.split(/\s+/)).toContain("shrink-0"));
  });
  it("shows why clearing ride messages failed instead of leaving the reason behind the dialog", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"error":"Messages are locked."}', { status: 409 })));
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    await user.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    await user.click(screen.getByRole("button", { name: "Clear Messages" }));
    await user.click(within(screen.getByRole("dialog", { name: "Clear Messages?" })).getByRole("button", { name: "Clear Messages" }));
    expect(await screen.findByText("Error: Messages are locked.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Clear Messages?" })).toBeNull();
  });
  it("keeps an open admin chat tied to the open ride rather than the bus state at the moment it was opened", () => {
    vi.useFakeTimers(); const start = Date.now();
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    vi.setSystemTime(start + 6 * 60_000);
    state.entries = [{ ...state.entries[0], timestamp: Date.now(), backendReceivedAt: Date.now() }];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    // An outage is when the admin needs it most: a silent tracker does not end the ride.
    vi.setSystemTime(start + 46 * 60_000);
    state.entries = [{ ...state.entries[0], deviceState: "offline", signalState: "lost" }];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    state.entries = [{ ...state.entries[0], tripState: "completed" }];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText("Chat session qa-session")).toBeNull();
  });
  it("keeps an open admin chat through a live data gap and closes it only once the ride is known gone", () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    state.resuming = true; state.entries = [];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    state.resuming = false; state.entries = [{ ...fixtureBus("forward"), timestamp: Date.now(), backendReceivedAt: Date.now() } as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    state.entries = [];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText(/Chat session/)).toBeNull();
  });
  it("does not reopen a closed admin chat when its ride's record returns or a new ride replaces it", () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    const open = state.entries;
    state.entries = [{ ...open[0], sessionId: undefined, status: "offline", deviceState: "offline" }];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText(/Chat session/)).toBeNull();
    state.entries = [{ ...open[0], timestamp: Date.now(), backendReceivedAt: Date.now() }];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText(/Chat session/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    state.entries = [{ ...state.entries[0], sessionId: "qa-next-session" }];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText(/Chat session/)).toBeNull();
  });
  // Field report, 21 Dec 2026: the Chat button left Live Ops with the tracker, on every ride.
  it.each([
    ["in service", { direction: "forward", directionState: "resolved", tripState: "in_service" }],
    ["armed, before departure", { direction: "forward", directionState: "resolved", tripState: "pre_departure" }],
  ])("offers chat on an open ride (%s) whose tracker has been offline for 45 minutes", (_name, ride) => {
    state.realFleet = true;
    const at = Date.now() - 45 * 60_000;
    render(<DashboardPanel />);
    // The published record, through the same normalisation Live Ops uses.
    act(() => state.fleetListeners.forEach(listener => listener({ type: "reset", source: "listener", snapshot: {
      "node:qa-bus_qa-route": { ...fixtureBus("forward"), ...ride, deviceState: "offline", signalState: "lost", timestamp: at, backendReceivedAt: at },
    } })));
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Open live chat for QA bus (qa-bus)" });
    expect(button.disabled).toBe(false);
    expect(button.title).toBe("Open live chat");
    fireEvent.click(button);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
  });
  // The owner's report of 26 Dec 2026: with no ride running, the bus had no chat at all.
  it("offers chat on a bus whose device is online with no ride, and says that no ride is running", () => {
    state.entries = [{ ...fixtureBus("forward"), sessionId: undefined, status: "offline", tripState: undefined } as ActiveBusEntry];
    render(<DashboardPanel />);
    expectNoRideChat();
  });
  it("offers chat on a bus whose tracker is off and has no ride", () => {
    state.entries = [{ ...fixtureBus("forward"), sessionId: undefined, status: "offline", tripState: undefined, deviceState: "offline" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expectNoRideChat();
  });
  it("offers chat on a bus known only by its last location", () => {
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.1, lng: 72.1, sampledAt: Date.now() - 26 * 3_600_000 } } as unknown as BusLocationData];
    render(<DashboardPanel />);
    expectNoRideChat();
  });
  it("treats a completed ride as no ride, never as an open chat", () => {
    // A completed ride still names its session, but its chat is closed on the backend.
    state.entries = [{ ...fixtureBus("forward"), tripState: "completed" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expectNoRideChat();
  });
  it("shows the last passenger ride's chat, not the empty chat of the bus's return trip", () => {
    state.entries = [{ ...fixtureBus("reverse"), sessionId: "qa-return", adminOnlyReturn: true } as ActiveBusEntry];
    render(<DashboardPanel />);
    expectNoRideChat();
    expect(chatUnread.calls.every(call => call[0] === "")).toBe(true);
  });
  // A failed live read rebuilds the bus from its saved location, which names no ride.
  it("keeps an open ride's chat through a live data outage when the bus has a saved location", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.1, lng: 72.1, sampledAt: Date.now() - 60_000 } } as unknown as BusLocationData];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    state.resuming = true; state.entries = [];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    expect(screen.queryByText(/Last ride chat/)).toBeNull();
    state.resuming = false; state.entries = [fixtureBus("forward") as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
  });
  it("does not claim that no ride is running while live data is unavailable", () => {
    state.resuming = true;
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.1, lng: 72.1, sampledAt: Date.now() - 60_000 } } as unknown as BusLocationData];
    render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), live data unavailable" }));
    expect(screen.getByText("Last ride chat of qa-bus, QA bus (qa-bus)")).toBeTruthy();
    expect(screen.getByText("Live data out")).toBeTruthy();
  });
  it("keeps a half-typed message when live data arrives after the chat found the ride in the saved rides", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    state.resuming = true;
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.1, lng: 72.1, sampledAt: Date.now() - 60_000 } } as unknown as BusLocationData];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), live data unavailable" }));
    fireEvent.click(screen.getByRole("button", { name: "Ride still open" }));
    const draft = screen.getByRole("textbox", { name: "Draft" }) as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "The bus is 10 minutes" } });
    state.resuming = false;
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
    expect(draft.value).toBe("The bus is 10 minutes");
    expect(screen.queryByText(/Last ride chat of/)).toBeNull();
  });
  it("goes back to the last ride's messages when that ride ends", () => {
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { lat: 23.1, lng: 72.1, sampledAt: Date.now() - 60_000 } } as unknown as BusLocationData];
    render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), no ride running" }));
    fireEvent.click(screen.getByRole("button", { name: "Ride still open" }));
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ride ended" }));
    expect(screen.queryByText(/Chat session/)).toBeNull();
    expect(screen.getByText("Last ride chat of qa-bus, QA bus (qa-bus)")).toBeTruthy();
  });
  // The server refuses messages until the direction is known, so an open chat would only fail.
  it("does not open a live chat while the ride's direction is pending, and connects it once the direction is known", () => {
    const pending = { ...fixtureBus("forward"), direction: null, directionState: "pending", tripState: "pre_departure" } as unknown as ActiveBusEntry;
    state.entries = [pending];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), ride starting" }));
    expect(screen.getByText("Ride starting")).toBeTruthy();
    expect(screen.queryByText(/Chat session/)).toBeNull();
    state.entries = [{ ...fixtureBus("forward"), tripState: "pre_departure" } as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
  });
  it("opens the same chat from the bus's details", () => {
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" }));
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(screen.queryByRole("dialog", { name: "Live details for QA bus (qa-bus)" })).toBeNull();
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
  });
  it("names the bus in its live chat", () => {
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    expect(screen.getByText("Chat with QA bus (qa-bus)")).toBeTruthy();
  });
  it("keeps a waiting chat open while the tracker goes off and on, until the admin closes it", () => {
    const idle = { ...fixtureBus("forward"), sessionId: undefined, status: "offline", tripState: undefined } as ActiveBusEntry;
    state.entries = [idle];
    const view = render(<DashboardPanel />);
    expectNoRideChat();
    state.entries = [{ ...idle, deviceState: "offline" }];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText(/Last ride chat of qa-bus/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
    expect(screen.queryByText(/Last ride chat of qa-bus/)).toBeNull();
  });
  it("binds a waiting chat to the bus's next ride even when that ride runs on its other route", () => {
    const idle = { ...fixtureBus("forward"), sessionId: undefined, status: "offline", tripState: undefined } as ActiveBusEntry;
    state.entries = [idle, { ...fixtureBus("forward"), busId: "qa-bus-2", sessionId: "qa-other-bus" } as ActiveBusEntry];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), no ride running" }));
    state.entries = [idle, state.entries[1], { ...fixtureBus("forward"), routeId: "qa-route-2", sessionId: "qa-morning" } as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-morning")).toBeTruthy();
    // Bound now: the end of that ride closes it, whatever the other record says.
    state.entries = [idle, state.entries[1]];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText(/Chat session/)).toBeNull();
  });
  it("shows how many passenger messages wait on each bus's ride, and none while its chat is open", () => {
    chatUnread.counts = { "qa-session": 2, "qa-session-2": 10 };
    state.entries = [fixtureBus("forward") as ActiveBusEntry, { ...fixtureBus("forward"), busId: "qa-bus-2", sessionId: "qa-session-2" } as ActiveBusEntry];
    render(<DashboardPanel />);
    const first = screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), 2 new messages" });
    expect(first.textContent).toBe("Chat2");
    expect(screen.getByRole("button", { name: "Open live chat for qa-bus-2, 9+ new messages" }).textContent).toBe("Chat9+");
    fireEvent.click(first);
    expect(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }).textContent).toBe("Chat");
    // The administrator's own count, and nothing watched without a ride.
    expect(chatUnread.calls).toContainEqual(["qa-session", "qa-admin", true, "admin"]);
  });
  it("says one new message in the singular", () => {
    chatUnread.counts = { "qa-session": 1 };
    state.entries = [fixtureBus("forward") as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), 1 new message" })).toBeTruthy();
  });
  it("watches no messages for a bus without an open ride", () => {
    state.entries = [{ ...fixtureBus("forward"), tripState: "completed" } as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(chatUnread.calls.every(call => call[0] === "")).toBe(true);
  });
  it("binds a chat opened before a ride to the first ride armed, and closes it when another replaces that ride", () => {
    const idle = { ...fixtureBus("forward"), sessionId: undefined, status: "offline", tripState: undefined } as ActiveBusEntry;
    state.entries = [idle];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), no ride running" }));
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session")).toBeTruthy();
    state.entries = [{ ...fixtureBus("forward"), sessionId: "qa-next-session" } as ActiveBusEntry];
    view.rerender(<DashboardPanel />);
    expect(screen.queryByText(/Chat session/)).toBeNull();
  });
});

// Field ride 14 Dec 2026: on every resume of a hidden Live Ops tab the bus jumped back
// to its pre-ride bus_locations fix, labelled OFFLINE (BX-02). Synthetic positions.
describe("Live Ops through an RTDB reconnect", () => {
  const P1 = { lat: 23.061, lng: 72.561 };
  const P0 = { lat: 23.011, lng: 72.511 };
  // A moved marker settles on the next animation frame (useSmoothPosition).
  const deliver = async (change: LiveBusChange) => {
    act(() => state.fleetListeners.forEach(listener => listener(change)));
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  };
  const stat = (label: string) => screen.getByText(label, { selector: "span.leading-tight" }).previousElementSibling?.textContent;
  // Reduced motion: a moved marker jumps to its new position instead of animating.
  beforeEach(() => { vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })); });

  it("does not redraw a live bus at its older bus_locations fix while resuming", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    state.realFleet = true;
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { ...P0, sampledAt: now - 42 * 60_000 } }];
    const view = render(<DashboardPanel />);
    await deliver({ type: "reset", source: "listener", snapshot: {
      "node:qa-bus_qa-route": { ...fixtureBus("forward"), ...P1, timestamp: now - 1_000, backendReceivedAt: now - 1_000 },
    } });
    expect(view.container.querySelector(`[data-marker*="${P1.lat}"]`)).toBeTruthy();
    expect(stat("In Service")).toBe("1");
    expect(screen.getByText("Stopped")).toBeTruthy();
    // The hidden tab closed its socket: the store is invalidated and the resume begins.
    state.resuming = true;
    await deliver({ type: "reset", snapshot: null, source: "invalidation" });
    view.rerender(<DashboardPanel />);
    expect(view.container.querySelector(`[data-marker*="${P1.lat}"]`)).toBeTruthy();
    expect(view.container.querySelector(`[data-marker*="${P0.lat}"]`)).toBeNull();
    expect(screen.queryByText("Offline")).toBeNull();
    expect(screen.queryByText(/Last seen/)).toBeNull();
    const card = screen.getByText("QA bus", { selector: "p" }).closest("[data-fleet-card]") as HTMLElement;
    expect(within(card).getByText("Reconnecting")).toBeTruthy();
    expect(within(card).getByText("Last update 1s ago")).toBeTruthy();
    expect(within(card).queryByText("Stopped")).toBeNull();
    // Counts are unknown until the next snapshot, not zero.
    for (const label of ["In Service", "Awaiting Start", "Direction Pending", "Devices Online", "Offline / Unknown"]) expect(stat(label)).toBe("—");
    // The next listener snapshot replaces the held fleet.
    state.resuming = false;
    await deliver({ type: "reset", source: "listener", snapshot: {
      "node:qa-bus_qa-route": { ...fixtureBus("forward"), lat: 23.071, lng: 72.571, timestamp: Date.now(), backendReceivedAt: Date.now() },
    } });
    view.rerender(<DashboardPanel />);
    expect(view.container.querySelector('[data-marker*="23.071"]')).toBeTruthy();
    expect(within(card).queryByText("Reconnecting")).toBeNull();
    expect(stat("In Service")).toBe("1");
  });

  it("falls back to the last known fix once a snapshot says the bus has left live data", async () => {
    state.realFleet = true;
    state.busLocations = [{ id: "qa-bus", routeId: "qa-route", lastKnownLocation: { ...P0, sampledAt: Date.now() - 5_000 } }];
    const view = render(<DashboardPanel />);
    await deliver({ type: "reset", source: "listener", snapshot: { "node:qa-bus_qa-route": { ...fixtureBus("forward"), ...P1 } } });
    state.resuming = true;
    await deliver({ type: "reset", snapshot: null, source: "invalidation" });
    view.rerender(<DashboardPanel />);
    state.resuming = false;
    await deliver({ type: "reset", snapshot: null, source: "listener" });
    view.rerender(<DashboardPanel />);
    expect(view.container.querySelector(`[data-marker*="${P0.lat}"]`)).toBeTruthy();
    expect(screen.getByText("Offline")).toBeTruthy();
    expect(screen.queryByText("Reconnecting")).toBeNull();
  });
});

// Field ride 1 Dec 2026 (Bus01, shown as "AU") and the A/B sweep of the admin Live Ops panel.
describe("Live Ops field fixes", () => {
  const cardOf = (element: HTMLElement) => element.closest("[data-fleet-card]") as HTMLElement;
  const selectedCards = (container: HTMLElement) => [...container.querySelectorAll("[data-fleet-card]")]
    .map((card, index) => card.className.includes("border-brand-accent/40") ? index : -1).filter(index => index >= 0);

  it("names one bus by its fleet name everywhere, keeping its ID where names could clash", async () => {
    state.buses = [{ id: "Bus01", name: "AU", assignedRoutes: ["qa-route"] }];
    state.entries = [{ ...fixtureBus("forward", "qa-session", "Bus01") } as ActiveBusEntry];
    const user = userEvent.setup(); const { container } = render(<DashboardPanel />);
    const marker = container.querySelector("[data-marker]")!.firstElementChild as HTMLElement;
    expect(marker.title).toMatch(/^AU \(Bus01\) — In Service/);
    expect(marker.lastElementChild!.textContent).toBe("AU");
    expect(screen.getByRole("button", { name: "Open live chat for AU (Bus01)" })).toBeTruthy();
    await user.click(screen.getByText("AU", { selector: "p" }).closest("button")!);
    expect(screen.getByRole("button", { name: "Increase delay by 2 minutes for AU (Bus01)" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open live details for AU (Bus01)" }));
    const drawer = within(screen.getByRole("dialog", { name: "Live details for AU (Bus01)" }));
    expect(drawer.getByText("AU").textContent).toContain("Bus01");
    await user.click(drawer.getByRole("button", { name: "Clear Messages" }));
    expect(screen.getByText("Clear all shift messages for AU (Bus01)?")).toBeTruthy();
  });

  it("names a paused bus by its fleet name in Resume tracking and its result", async () => {
    state.buses = [{ id: "qa-bus", name: "AU", assignedRoutes: ["qa-route"] }];
    state.entries = [{ ...fixtureBus(), sessionId: undefined, status: "offline", automaticServicePaused: true } as ActiveBusEntry];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"sessionId":"resumed-session"}')));
    render(<DashboardPanel />);
    const resume = screen.getByRole("button", { name: "Resume automatic tracking for AU (qa-bus)" });
    expect(resume.textContent).toBe("Resume tracking · AU (qa-bus)");
    await userEvent.setup().click(resume);
    expect(await screen.findByText("Automatic tracking resumed for AU (qa-bus).")).toBeTruthy();
  });

  it("keeps two buses that share a fleet name apart in every accessible name", () => {
    state.buses = [{ id: "Bus01", name: "AU", assignedRoutes: ["qa-route"] }, { id: "Bus02", name: "AU", assignedRoutes: ["qa-route"] }];
    state.entries = [fixtureBus("forward", "s1", "Bus01") as ActiveBusEntry, fixtureBus("forward", "s2", "Bus02") as ActiveBusEntry];
    render(<DashboardPanel />);
    expect(screen.getByRole("button", { name: "Open live details for AU (Bus01)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open live details for AU (Bus02)" })).toBeTruthy();
    expect(screen.getAllByTitle(/^AU \(Bus0[12]\) —/)).toHaveLength(2);
    // The card header that expands each card names its bus too, not only "AU".
    const headers = screen.getAllByRole("button", { expanded: false }).map(button => button.textContent ?? "");
    expect(headers.filter(name => name.startsWith("AU"))).toHaveLength(2);
    expect(headers.some(name => name.includes("Bus01"))).toBe(true);
    expect(headers.some(name => name.includes("Bus02"))).toBe(true);
  });

  it("says 1 minute, not 1 minutes, in the delay controls and their result", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"saved":true,"delayMinutes":1}')));
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    expect(screen.queryAllByRole("button", { name: /by 1 minutes/ })).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Decrease delay by 2 minutes for QA bus (qa-bus)" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Increase delay by 1 minute for QA bus (qa-bus)" }));
    expect(await screen.findByText("Delay updated to 1 minute for QA bus (qa-bus).")).toBeTruthy();
  });

  it.each(["card", "drawer"])("names the bus and route in the End ride early confirmation opened from the %s, and warns about the pause", async from => {
    state.buses = [...QA_BUSES, { id: "qa-bus-2", name: "Second bus", assignedRoutes: ["qa-route"] }];
    state.entries = [fixtureBus("forward") as ActiveBusEntry, fixtureBus("forward", "qa-session-2", "qa-bus-2") as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    if (from === "card") {
      await user.click(screen.getByText("Second bus", { selector: "p" }).closest("button")!);
      await user.click(within(cardOf(screen.getByText("Second bus", { selector: "p" }))).getByRole("button", { name: "End ride early" }));
    } else {
      await user.click(screen.getByRole("button", { name: "Open live details for Second bus (qa-bus-2)" }));
      await user.click(within(screen.getByRole("dialog", { name: "Live details for Second bus (qa-bus-2)" })).getByRole("button", { name: "End ride early" }));
    }
    const text = screen.getByRole("dialog", { name: "End ride early?" }).textContent;
    expect(text).toContain("Second bus (qa-bus-2) on QA route");
    expect(text).toMatch(/automatic tracking for this bus stays paused until it is back at its first stop, its next scheduled route starts, 12 hours pass, or you press Resume tracking\./);
    expect(text).not.toContain("QA bus (qa-bus)");
  });

  it("keeps the fleet card's details, chat and delay controls at the 44 px touch target", async () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const user = userEvent.setup(); render(<DashboardPanel />);
    await user.click(screen.getByText("QA bus", { selector: "p" }).closest("button")!);
    const tall = (element: HTMLElement) => /\b(size|h|min-h)-11\b/.test(element.className);
    const wide = (element: HTMLElement) => /\b(size|w|min-w)-11\b/.test(element.className);
    const details = screen.getByRole("button", { name: "Open live details for QA bus (qa-bus)" });
    expect(tall(details) && wide(details), details.className).toBe(true);
    const chat = screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" });
    expect(tall(chat), chat.className).toBe(true);
    for (const delay of screen.getAllByRole("button", { name: /delay by/ })) expect(tall(delay) && wide(delay), delay.className).toBe(true);
  });

  it("selects one fleet card of a bus that has a record on two routes", async () => {
    state.routes = [{ ...route, stops: [] }, { ...route, id: "qa-route-2", name: "QA route 2", stops: [] }];
    state.entries = [
      { ...fixtureBus(), sessionId: undefined, status: "offline", automaticServicePaused: true } as ActiveBusEntry,
      { ...fixtureBus("forward"), routeId: "qa-route-2", lat: 23.1, lng: 72.1 } as ActiveBusEntry,
    ];
    const user = userEvent.setup(); const { container } = render(<DashboardPanel />);
    const toggles = [...container.querySelectorAll("[data-fleet-card]")].map(card => within(card as HTMLElement).getAllByRole("button")[0]);
    await user.click(toggles[0]);
    expect(selectedCards(container)).toEqual([0]);
    await user.click(toggles[1]);
    expect(selectedCards(container)).toEqual([1]);
    await user.click(toggles[1]);
    expect(selectedCards(container)).toEqual([]);
    await user.click(container.querySelector('[data-marker*="23.1"]') as HTMLElement);
    expect(selectedCards(container)).toEqual([1]);
  });

  // Review of #734: IDs may contain "_", so a joined "bus_route" key would match both of these.
  it("keeps the selection on one card when bus and route IDs contain the separator", async () => {
    state.buses = [{ id: "bus_a", name: "", assignedRoutes: ["r"] }, { id: "bus", name: "", assignedRoutes: ["a_r"] }];
    state.routes = [{ ...route, id: "r", name: "R", stops: [] }, { ...route, id: "a_r", name: "A R", stops: [] }];
    state.entries = [
      { ...fixtureBus("forward", "s1", "bus_a"), routeId: "r" } as ActiveBusEntry,
      { ...fixtureBus("forward", "s2", "bus"), routeId: "a_r", lat: 23.1, lng: 72.1 } as ActiveBusEntry,
    ];
    const user = userEvent.setup(); const { container } = render(<DashboardPanel />);
    await user.click(screen.getByRole("button", { name: "Open live chat for bus" }).closest("[data-fleet-card]")!.querySelector("button[aria-expanded]")!);
    expect(selectedCards(container)).toEqual([1]);
    await user.click(container.querySelector('[data-marker*="23.1"]') as HTMLElement);
    expect(selectedCards(container)).toEqual([]);
  });
});
