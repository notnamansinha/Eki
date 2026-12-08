// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import PassengerBoardingView, { DEMO_NOTICE, LOCATION_NOTICE, TRIP_DOCK_DELAY_MS, formatBusDistance } from "./PassengerBoardingView";
import type { RouteData } from "@/hooks/useRoutes";
import { DEMO_BOARDING_MS } from "@/lib/demoRide";
import { RETRY_INTERVAL_MS } from "@/lib/boardingProximity";
const mocks = vi.hoisted(() => ({ auth: { currentUser: { uid: "qa-passenger", getIdToken: vi.fn(async () => "test-token") } } }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: mocks.auth }));
const route: RouteData = { id: "qa-route", name: "QA route", color: "#3B82F6", waypoints: [], stops: [
  { id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 },
  { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 },
  { id: "gamma", name: "Gamma", shortName: "C", lat: 23.02, lng: 72.02 },
] };
const DOCKED = { timeout: TRIP_DOCK_DELAY_MS + 1_500 };
let gps: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
  gps = vi.fn(success => success({ coords: { latitude: 23, longitude: 72, accuracy: 10 } }));
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: gps } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const disabled = (name: string) => screen.getByRole("option", { name }).getAttribute("aria-disabled") === "true";
const choosable = (listbox: string) => within(screen.getByRole("listbox", { name: listbox })).getAllByRole("option")
  .filter(option => option.getAttribute("aria-disabled") !== "true").map(option => option.getAttribute("aria-label"));
const hidden = (name: string) => (document.querySelector(`input[name="${name}"]`) as HTMLInputElement).value;
/** The join route's proximity refusal; only it carries this code. */
const tooFar = () => new Response('{"error":"You must be near the bus to board.","code":"TOO_FAR_FROM_BUS"}', { status: 403 });
/** The bus is under a minute from Alpha. */
const arriving = { context: "s", minutes: { alpha: 0, beta: 4 }, nextStopIndex: 0 };
/** The bus is on its way to Alpha, then waiting at it. */
const approaching = { context: "s", minutes: { alpha: 2, beta: 6 }, nextStopIndex: 0 };
const atAlpha = { context: "s", minutes: { beta: 3 }, nextStopIndex: 1, atStopIndex: 0 };
/** Choose both stops through the From → To bar and wait for the drawer. */
async function chooseStops(user: ReturnType<typeof userEvent.setup>, from = "Alpha", to = "Beta") {
  await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
  await user.click(screen.getByRole("option", { name: from }));
  await user.click(screen.getByRole("option", { name: to }));
  return screen.findByRole("group", { name: "Your trip" }, DOCKED);
}
type Props = Parameters<typeof PassengerBoardingView>[0];
/** Alpha → Beta chosen while the bus approaches; `arrive()` brings it to Alpha. */
async function prepare(props: Partial<Props> = {}) {
  const joined = vi.fn();
  const base: Props = { sessionId: "qa-session", route, tripState: "in_service", onJoined: joined, stopEstimates: approaching, ...props };
  const view = render(<PassengerBoardingView {...base} />);
  const user = userEvent.setup();
  await chooseStops(user);
  const arrive = (more: Partial<Props> = {}) => view.rerender(<PassengerBoardingView {...base} stopEstimates={atAlpha} {...more} />);
  return { user, joined, arrive };
}

describe("From → To bar and stop picker", () => {
  it("opens the route timeline as the picker, then asks for the destination among later stops", async () => {
    const user = userEvent.setup();
    const changed = vi.fn();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" onBoardingStopChange={changed} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    await user.click(from);
    expect(from.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Where are you boarding?")).toBeTruthy();
    expect(screen.getByRole("listbox", { name: "Boarding stop" })).toBeTruthy();
    // A trip needs a later stop, so the terminus is never a boarding stop.
    expect(disabled("Gamma")).toBe(true);
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    expect(changed).toHaveBeenLastCalledWith("alpha");
    expect(screen.getByText("Where are you going?")).toBeTruthy();
    expect(screen.getByText("Stops after Alpha")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Destination station" }).getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Destination station" })));
    expect(choosable("Destination station")).toEqual(["Beta", "Gamma"]);
    // The boarding stop stays in the list as context, not as a choice.
    expect(disabled("Alpha")).toBe(true);
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect([hidden("boarding-stop"), hidden("destination-station")]).toEqual(["alpha", "gamma"]);
  });

  it("shows live ETA beside every stop, folds passed stops away and replaces ETAs when telemetry is delayed", async () => {
    const estimates = { context: "session", minutes: { beta: 3, gamma: 7 }, nextStopIndex: 1 };
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const };
    const view = render(<PassengerBoardingView {...props} stopEstimates={estimates} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("3 min");
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("Next stop");
    expect(screen.queryByRole("option", { name: "Alpha" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "1 passed stop" }));
    expect(screen.getByRole("option", { name: "Alpha" }).textContent).toContain("Passed");
    view.rerender(<PassengerBoardingView {...props} stopEstimates={{ ...estimates, unavailable: "Signal delayed" }} />);
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("Signal delayed");
    expect(screen.queryByText("3")).toBeNull();
  });

  it("folds passed stops away again from the same toggle", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { beta: 3, gamma: 7 }, nextStopIndex: 1 }} />);
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    const fold = screen.getByRole("button", { name: "1 passed stop" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    await user.click(fold);
    expect(screen.getByRole("option", { name: "Alpha" })).toBeTruthy();
    // The same control stays, so focus is never dropped (field ride AB N33/N67).
    expect(fold.isConnected).toBe(true);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    await user.click(fold);
    expect(screen.queryByRole("option", { name: "Alpha" })).toBeNull();
    expect(fold.getAttribute("aria-expanded")).toBe("false");
  });

  it("offers to fold passed stops when the picker opens with them shown", async () => {
    const user = userEvent.setup();
    // The bus is past every boarding choice, so the picker opens unfolded.
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    await user.click(from);
    expect(screen.getByRole("option", { name: "Alpha" })).toBeTruthy();
    const fold = screen.getByRole("button", { name: "2 passed stops" });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    await user.click(fold);
    expect(screen.queryByRole("option", { name: "Alpha" })).toBeNull();
    // Nothing left to point at: the combobox names no hidden option.
    expect(from.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("starts at the first choice on ArrowDown after the passed stops are folded away", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    await user.click(from);
    await user.click(screen.getByRole("button", { name: "2 passed stops" }));
    expect(from.getAttribute("aria-activedescendant")).toBeNull();
    from.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.getElementById(from.getAttribute("aria-activedescendant") ?? "")?.getAttribute("aria-label")).toBe("Alpha");
  });

  it("keeps the fold collapsed when Enter is pressed with no active option", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    await user.click(from);
    const fold = screen.getByRole("button", { name: "2 passed stops" });
    await user.click(fold);
    from.focus();
    await user.keyboard("{Enter}");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(from.getAttribute("aria-expanded")).toBe("true");
    expect(hidden("boarding-stop")).toBe("");
  });

  it("moves the active option to a listed stop when passed stops are folded away", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { beta: 3, gamma: 7 }, nextStopIndex: 1 }} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    from.focus();
    await user.keyboard("{ArrowDown}{ArrowUp}");
    const active = () => document.getElementById(from.getAttribute("aria-activedescendant") ?? "");
    expect(active()?.getAttribute("aria-label")).toBe("Alpha");
    await user.click(screen.getByRole("button", { name: "1 passed stop" }));
    expect(screen.queryByRole("option", { name: "Alpha" })).toBeNull();
    expect(active()?.getAttribute("aria-label")).toBe("Beta");
  });

  it("is fully operable from the keyboard", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" />);
    screen.getByRole("combobox", { name: "Boarding stop" }).focus();
    await user.keyboard("{ArrowDown}");
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    expect(from.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(from.getAttribute("aria-activedescendant")!)?.getAttribute("aria-label")).toBe("Alpha");
    await user.keyboard("{ArrowDown}");
    expect(document.getElementById(from.getAttribute("aria-activedescendant")!)?.getAttribute("aria-label")).toBe("Beta");
    await user.keyboard("{ArrowUp}{Enter}");
    const to = screen.getByRole("combobox", { name: "Destination station" });
    await waitFor(() => expect(document.activeElement).toBe(to));
    await user.keyboard("{End}{Enter}");
    expect([hidden("boarding-stop"), hidden("destination-station")]).toEqual(["alpha", "gamma"]);
    // Docking moves focus into the drawer, never onto a removed control.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show trip" })), DOCKED);
  });
});

describe("drawer", () => {
  it("slides the trip into a drawer that keeps the boarding stop and the bus ETA, with no Board button", async () => {
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={approaching} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    await user.click(screen.getByRole("option", { name: "Beta" }));
    // The whole trip shows first, then docks.
    expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("From · bus in 2 min");
    expect(screen.getByRole("combobox", { name: "Destination station" }).textContent).toContain("To · 6 min");
    const drawer = await screen.findByRole("group", { name: "Your trip" }, DOCKED);
    expect(drawer.textContent).toContain("Alpha");
    expect(drawer.textContent).toContain("Bus in 2 min");
    // Inline in the drawer, not a floating note above it.
    expect(within(drawer).getByText(LOCATION_NOTICE)).toBeTruthy();
    expect(document.querySelector(".pp-trip-note")).toBeNull();
    expect(within(drawer).getAllByRole("button").map(button => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Show trip"]);
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("pulls the full bar back out with ‹ and tucks it away on Escape or a tap outside", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    const { user } = await prepare();
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Boarding stop" }));
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("group", { name: "Your trip" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show trip" }));
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    await user.click(outside);
    expect(await screen.findByRole("group", { name: "Your trip" })).toBeTruthy();
    outside.remove();
  });

  it("waits to board while live tracking is paused and says why", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const reason = "Boarding resumes when live tracking returns.";
    const { joined, arrive } = await prepare({ boardingBlockedReason: reason });
    arrive({ boardingBlockedReason: reason });
    expect(screen.getByText(reason)).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
    // Tracking returns while the bus is still at the stop: boarding goes ahead.
    arrive({ boardingBlockedReason: undefined });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
  });
});

describe("passenger boarding workflow", () => {
  it("starts as a From → To bar with no Board button and nothing chosen", () => {
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" />);
    expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("Your stop");
    expect(screen.getByRole("combobox", { name: "Destination station" }).textContent).toContain("Where to?");
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  // A destination that no longer follows the boarding stop is cleared.
  it("keeps boarding and destination stops distinct", async () => {
    const user = userEvent.setup();
    const destination = vi.fn();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" onDestinationStopChange={destination} />);
    await chooseStops(user, "Alpha", "Beta");
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    await user.click(screen.getByRole("combobox", { name: "Destination station" }));
    expect(choosable("Destination station")).toEqual(["Beta", "Gamma"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    expect(disabled("Gamma")).toBe(true);
    // Beta is no longer a destination after boarding at Beta: it clears and the list moves on.
    await user.click(screen.getByRole("option", { name: "Beta" }));
    expect(destination).toHaveBeenLastCalledWith("");
    expect(screen.getByText("Stops after Beta")).toBeTruthy();
    expect(choosable("Destination station")).toEqual(["Gamma"]);
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    expect(destination).toHaveBeenLastCalledWith("gamma");
    expect([hidden("boarding-stop"), hidden("destination-station")]).toEqual(["beta", "gamma"]);
  });

  // The app tour's Next chooses a trip for the passenger through this prop.
  it("applies a preset trip once, as a passenger's choice, and sends nothing before the bus arrives", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const boardingChange = vi.fn();
    const destinationChange = vi.fn();
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const, stopEstimates: approaching,
      onBoardingStopChange: boardingChange, onDestinationStopChange: destinationChange };
    const view = render(<PassengerBoardingView {...props} presetTrip={{ boardingStopId: "alpha", alightingStopId: "gamma" }} />);
    const drawer = await screen.findByRole("group", { name: "Your trip" }, DOCKED);
    expect(drawer.textContent).toContain("Alpha");
    expect(boardingChange).toHaveBeenLastCalledWith("alpha");
    expect(destinationChange).toHaveBeenLastCalledWith("gamma");
    expect([hidden("boarding-stop"), hidden("destination-station")]).toEqual(["alpha", "gamma"]);
    // A trip that does not run forward is ignored, leaving the chosen one.
    view.rerender(<PassengerBoardingView {...props} destinationStopId="gamma" presetTrip={{ boardingStopId: "gamma", alightingStopId: "alpha" }} />);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect([hidden("boarding-stop"), hidden("destination-station")]).toEqual(["alpha", "gamma"]);
    expect(boardingChange).toHaveBeenCalledTimes(1);
    // The bus is still approaching, so no join was sent.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows stop selection and boarding without displaying or submitting a code", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    expect(screen.queryByRole("textbox", { name: "Boarding code" })).toBeNull();
    expect(screen.queryByText(/8-character|8-CHAR|session code/)).toBeNull();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("boardingCode");
  });

  it("shows verified restored choices without replaying boarding or caching a code", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" restoredBoarding={{ boardingStopId: "alpha", alightingStopId: "beta" }} />);
    const drawer = await screen.findByRole("group", { name: "Your trip" });
    expect(drawer.textContent).toContain("On board");
    // The title text stays exactly "On board"; the check is the tick badge beside it, hidden from screen readers.
    expect(drawer.querySelector(".pp-trip-drawer-title[data-tone=\"live\"]")?.textContent).toBe("On board");
    expect(drawer.querySelector(".pp-trip-badge[data-kind=\"boarded\"] svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(drawer.textContent).toContain("Beta");
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
    expect(screen.queryByLabelText("Boarding code")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("From · on board");
    expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("Alpha");
    expect(screen.getByRole("combobox", { name: "Destination station" }).textContent).toContain("Beta");
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
    rerender(<PassengerBoardingView sessionId="other-session" route={route} tripState="in_service" />);
    expect(await screen.findByRole("group", { name: "Your trip" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).not.toContain("On board");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("submits chosen stops and GPS once and only announces a confirmed join", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    // Nothing is sent, and location is not asked for, until the bus reaches the stop.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    arrive(); arrive();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ boardingStopId: "alpha", alightingStopId: "beta", lat: 23, lng: 72, accuracy: 10 });
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get("ngrok-skip-browser-warning")).toBe("1");
    expect(gps).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    // On board: focus stays in the drawer and the change is announced.
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getAllByRole("status").some(region => region.textContent?.includes("On board"))).toBe(true);
  });

  it("does not call the API or confirm boarding when location permission is denied", async () => {
    gps.mockImplementation((_success, error) => error({ code: 1 }));
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { user, joined, arrive } = await prepare(); arrive();
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Location access is required to board this bus.");
    expect(fetchMock).not.toHaveBeenCalled(); expect(joined).not.toHaveBeenCalled();
    // It is not retried by itself; Try again checks once more.
    arrive();
    expect(gps).toHaveBeenCalledOnce();
    gps.mockImplementation(success => success({ coords: { latitude: 23, longitude: 72, accuracy: 10 } }));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows why boarding waits instead of an earlier failed check while boarding is held", async () => {
    gps.mockImplementation((_success, error) => error({ code: 1 }));
    vi.stubGlobal("fetch", vi.fn());
    const { arrive } = await prepare(); arrive();
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Location access is required to board this bus.");
    // GPS lost: Try again is not offered, so the note says what the passenger is waiting for.
    const held = "Boarding resumes when live tracking returns.";
    arrive({ boardingBlockedReason: held });
    expect(screen.getByText(held)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // Tracking back: the failed check and Try again return.
    arrive({ boardingBlockedReason: undefined });
    expect(screen.getByRole("alert").textContent).toBe("Location access is required to board this bus.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  // Review of #734 (break it): tracking is lost while the location check is still running.
  it("holds a check that fails after tracking was lost mid-check, with no alert or Try again until tracking returns", async () => {
    let refuse = () => {};
    gps.mockImplementation((_success, error) => { refuse = () => error({ code: 1 }); });
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const { arrive } = await prepare(); arrive();
    await waitFor(() => expect(gps).toHaveBeenCalledOnce());
    const held = "Boarding resumes when live tracking returns.";
    arrive({ boardingBlockedReason: held });
    act(() => refuse());
    await waitFor(() => expect(screen.getByText(held)).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    arrive({ boardingBlockedReason: undefined });
    expect(screen.getByRole("alert").textContent).toBe("Location access is required to board this bus.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    // Tracking coming back is not a new stage: nothing is retried by itself.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).toHaveBeenCalledOnce(); expect(fetchMock).not.toHaveBeenCalled();
  });

  it("tries while the bus is under a minute away, explains calmly that it is still too far, and boards when it is at the stop", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(tooFar())
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    // An origin is not always marked "at" before departure, so "Bus arriving" counts.
    arrive({ stopEstimates: { context: "s", minutes: { alpha: 0, beta: 4 }, nextStopIndex: 0 } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await screen.findByText(/not close enough to the bus yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(joined).not.toHaveBeenCalled();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still tries to board a bus at the stop while its ETA is withheld as not yet stable (#666)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    // No minutes at all (the smoother returns null), but the bus position says it is at Alpha.
    arrive({ stopEstimates: { context: "s", minutes: {}, arrivingStopIds: ["alpha"], nextStopIndex: 0 } });
    expect(screen.queryByText(/\d+ min/)).toBeNull();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalled();
  });

  it("makes the one-minute attempt while the ETA is withheld as not yet stable (#666)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    // No minutes are shown, but the bus position puts it a minute or less from Alpha.
    arrive({ stopEstimates: { context: "s", minutes: {}, withinMinuteStopIds: ["alpha"], nextStopIndex: 0 } });
    expect(screen.queryByText(/d+ min/)).toBeNull();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ boardingStopId: "alpha", alightingStopId: "beta", lat: 23 });
  });

  it("while the ETA is withheld, tries a minute out and once more at the stop's point, never twice for either (#666)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(tooFar()).mockResolvedValueOnce(tooFar())
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    const signal = (withinMinuteStopIds: string[], arrivingStopIds?: string[]) => arrive({ stopEstimates: {
      context: "s", minutes: {}, withinMinuteStopIds, ...(arrivingStopIds ? { arrivingStopIds } : {}), nextStopIndex: 0 } });
    signal(["alpha"]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    // Still too far a minute out; the bus reaching the stop's point is the second try.
    signal(["alpha"], ["alpha"]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    signal(["alpha"]); signal(["alpha"], ["alpha"]);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("ignores the position-only signals while estimates are unavailable", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    arrive({ stopEstimates: { context: "s", minutes: {}, withinMinuteStopIds: ["alpha"], arrivingStopIds: ["alpha"],
      nextStopIndex: 0, unavailable: "Live tracking lost" } });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled(); expect(gps).not.toHaveBeenCalled(); expect(joined).not.toHaveBeenCalled();
  });

  it("shows another 403 while the bus is arriving as an error, not as too far", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":"An active passenger profile is required."}', { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    arrive({ stopEstimates: arriving });
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "An active passenger profile is required.");
    expect(screen.queryByText(/not close enough to the bus yet/)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(joined).not.toHaveBeenCalled();
  });

  it("shows the too-far note above the trip bar the passenger has reopened", async () => {
    const fetchMock = vi.fn().mockResolvedValue(tooFar());
    vi.stubGlobal("fetch", fetchMock);
    const { user, arrive } = await prepare();
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getByRole("combobox", { name: "Boarding stop" })).toBeTruthy();
    arrive({ stopEstimates: arriving });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(await screen.findByText(/not close enough to the bus yet/)).toBeTruthy();
    // Still the open bar: the note did not wait for the drawer.
    expect(screen.queryByRole("group", { name: "Your trip" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    // The location notice stays in the drawer only.
    expect(screen.queryByText(LOCATION_NOTICE)).toBeNull();
  });

  it("drops the too-far note when the passenger follows another ride", async () => {
    const fetchMock = vi.fn().mockResolvedValue(tooFar());
    vi.stubGlobal("fetch", fetchMock);
    const { arrive } = await prepare();
    arrive({ stopEstimates: { context: "s", minutes: { alpha: 0, beta: 4 }, nextStopIndex: 0 } });
    expect(await screen.findByText(/not close enough to the bus yet/)).toBeTruthy();
    // A new ride has not been tried yet, so the note is about the old one.
    arrive({ sessionId: "qa-session-2", stopEstimates: approaching });
    await waitFor(() => expect(screen.queryByText(/not close enough to the bus yet/)).toBeNull());
    expect(screen.getByText(LOCATION_NOTICE)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // Field replay, 1 Dec 2026: published minutes round up, so a real bus never read 0 on
  // its way to a stop and "Bus arriving" never opened. "1 min" is at most 60 s away.
  it("boards while the bus is a minute away", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    arrive({ stopEstimates: { context: "s", minutes: { alpha: 1, beta: 4 }, nextStopIndex: 0 } });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ boardingStopId: "alpha", alightingStopId: "beta", lat: 23 });
  });

  it("tries again, quietly, once the bus is at the stop's point on the road, and never twice for either", async () => {
    // The proximity refusal (#719 code) while arriving is a status note, not an error.
    const fetchMock = vi.fn().mockResolvedValueOnce(tooFar()).mockResolvedValueOnce(tooFar())
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    const minutes = (alpha: number) => arrive({ stopEstimates: { context: "s", minutes: { alpha, beta: 4 }, nextStopIndex: 0 } });
    minutes(1);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    // Still too far a minute out; a stop progress never credits gets one more try at it.
    minutes(0);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // GPS jitter around the stop's point sends nothing more.
    minutes(1); minutes(0);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not try the demo ride before its bus is at the stop", async () => {
    const joined = vi.fn();
    render(<PassengerBoardingView sessionId="demo-1" route={route} tripState="in_service" demo onJoined={joined}
      stopEstimates={{ context: "demo", minutes: { alpha: 0, beta: 4 }, nextStopIndex: 0 }} />);
    await chooseStops(userEvent.setup());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByRole("alert")).toBeNull(); expect(joined).not.toHaveBeenCalled();
  });

  it("boards a passenger who names a stop the bus has already left, as they may be on it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" onJoined={joined}
      stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    await chooseStops(userEvent.setup(), "Beta", "Gamma");
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ boardingStopId: "beta", alightingStopId: "gamma", lat: 23 });
  });

  // A bus can pass both stops in one update (field ride, 1 Dec 2026: 5 → 8), or while
  // tracking is lost, or before the view mounts. The trip is over: no location check.
  it("does not check location or join once the bus has passed the destination too, and says so", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const passed = "This bus has passed your stops. Choose stops ahead of it.";
    const { arrive } = await prepare();
    arrive({ stopEstimates: { context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 } });
    expect(await screen.findByText(passed)).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    cleanup();
    // Mounted with the trip already behind the bus, the destination passed unobserved.
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" initialBoardingStopId="alpha" destinationStopId="beta"
      stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2, unobservedStopIndices: [1] }} />);
    expect(await screen.findByText(passed)).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers Try again in the reopened bar after a failed check, keeping focus in the bar once on board", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"You must be near the bus to board."}', { status: 403 }))
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { user, joined, arrive } = await prepare(); arrive();
    const reason = (await screen.findByRole("alert")).textContent;
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getByRole("alert").textContent).toBe(reason);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Boarding stop" }));
  });

  it("reports the confirmed trip, and keeps the passenger's later change when that trip is handed back", async () => {
    const fetchMock = vi.fn(async () => new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    const base: Props = { sessionId: "qa-session", route, tripState: "in_service", onJoined: joined, stopEstimates: atAlpha };
    const view = render(<PassengerBoardingView {...base} initialBoardingStopId="alpha" destinationStopId="beta" />);
    await waitFor(() => expect(joined).toHaveBeenCalledWith({ boardingStopId: "alpha", alightingStopId: "beta" }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Show trip" }));
    await user.click(screen.getByRole("combobox", { name: "Destination station" }));
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    await waitFor(() => expect(joined).toHaveBeenLastCalledWith({ boardingStopId: "alpha", alightingStopId: "gamma" }));
    // The workspace keeps the first confirmed trip for a view mounted later; this one keeps Gamma.
    view.rerender(<PassengerBoardingView {...base} initialBoardingStopId="alpha" destinationStopId="gamma"
      restoredBoarding={{ boardingStopId: "alpha", alightingStopId: "beta" }} />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(hidden("destination-station")).toBe("gamma");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Review of the field replay fixes: the workspace mounts the bar again when its route is
  // opened again, so what a bar already tried for this ride is handed to the next one.
  it("reports each finished attempt, and a bar mounted with it does not try that stage again", async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":"You must be near the bus to board."}', { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    const attemptsChange = vi.fn();
    const left = { context: "s", minutes: { beta: 3 }, nextStopIndex: 1 };
    const props: Props = { sessionId: "qa-session", route, tripState: "in_service", initialBoardingStopId: "alpha", destinationStopId: "beta",
      stopEstimates: left, onAttemptsChange: attemptsChange };
    render(<PassengerBoardingView {...props} />);
    await screen.findByRole("alert");
    expect(attemptsChange).toHaveBeenCalledOnce();
    const attempts = attemptsChange.mock.calls[0][0];
    cleanup();
    render(<PassengerBoardingView {...props} attempts={attempts} />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).toHaveBeenCalledOnce(); expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    // A check cut short by the bar leaving is not reported, so it runs again.
    gps.mockImplementation(() => {});
    attemptsChange.mockClear();
    render(<PassengerBoardingView {...props} stopEstimates={atAlpha} attempts={attempts} />);
    await waitFor(() => expect(gps).toHaveBeenCalledTimes(2));
    cleanup();
    expect(attemptsChange).not.toHaveBeenCalled();
  });

  it("does not say the bus has passed the stops to a passenger whose confirmed trip is being restored", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const passed = "This bus has passed your stops. Choose stops ahead of it.";
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" initialBoardingStopId="alpha" destinationStopId="beta"
      stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }}
      restoredBoarding={{ boardingStopId: "alpha", alightingStopId: "beta" }} />);
    expect(screen.queryByText(passed)).toBeNull();
    await waitFor(() => expect(screen.getAllByText("On board").length).toBeGreaterThan(0));
    expect(screen.queryByText(passed)).toBeNull();
  });

  it.each(["{}", "null", "{\"joined\":false}", "<html>warning</html>"])("does not announce a joined ride for %s", async body => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const { joined, arrive } = await prepare(); arrive();
    expect(await screen.findByRole("alert")).toBeTruthy(); expect(joined).not.toHaveBeenCalled();
  });

  it("says whether the location is live, not just that the ride is in service (field ride, 29 Oct 2026)", () => {
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const };
    const view = render(<PassengerBoardingView {...props} liveHealth={{ state: "live", ageMs: 1_000 }} />);
    expect(screen.getByRole("status").textContent).toContain("Ride in service · Live");
    view.rerender(<PassengerBoardingView {...props} liveHealth={{ state: "delayed", ageMs: 14_000 }} />);
    expect(screen.getByRole("status").textContent).toContain("Updates delayed · 14 s ago");
  });

  it("colours the ride status by live health, never green while tracking is degraded", () => {
    const props = { sessionId: "qa-session", route };
    const colour = () => (screen.getByRole("status").firstElementChild as HTMLElement).getAttribute("data-tone");
    const view = render(<PassengerBoardingView {...props} tripState="in_service" liveHealth={{ state: "live", ageMs: 1_000 }} />);
    expect(colour()).toBe("live");
    for (const [state, expected] of [["delayed", "warning"], ["gnss_lost", "warning"], ["lost", "danger"], ["offline", "danger"]] as const) {
      view.rerender(<PassengerBoardingView {...props} tripState="in_service" liveHealth={{ state, ageMs: 40_000 }} />);
      expect([state, colour()]).toEqual([state, expected]);
    }
    view.rerender(<PassengerBoardingView {...props} tripState="pre_departure" liveHealth={{ state: "live", ageMs: 1_000 }} />);
    expect(colour()).toBe("warning");
    view.rerender(<PassengerBoardingView {...props} tripState="pre_departure" liveHealth={{ state: "lost", ageMs: 40_000 }} />);
    expect(colour()).toBe("danger");
    // Without a health reading it neither claims Live nor shows green.
    view.rerender(<PassengerBoardingView {...props} tripState="in_service" />);
    expect(screen.getByRole("status").firstElementChild!.textContent).toBe("Ride in service");
    expect(colour()).toBe("warning");
  });

  it("shows where the bus is without opening the timeline, including at the origin", () => {
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const };
    const view = render(<PassengerBoardingView {...props} stopEstimates={{ context: "s", minutes: {}, nextStopIndex: 0, atStopIndex: 0 }} />);
    expect(screen.getByRole("status").textContent).toContain("At Alpha · Next: Beta");
    view.rerender(<PassengerBoardingView {...props} stopEstimates={{ context: "s", minutes: {}, nextStopIndex: 1 }} />);
    expect(screen.getByRole("status").textContent).toContain("Next: Beta");
    expect(screen.getByRole("status").textContent).not.toContain("At ");
  });

  it("aborts an in-flight join when the boarding view unmounts", async () => {
    const fetchMock = vi.fn((_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    vi.stubGlobal("fetch", fetchMock); const { joined, arrive } = await prepare();
    arrive(); await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    cleanup(); expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true); expect(joined).not.toHaveBeenCalled();
  });
});

describe("demo ride boarding", () => {
  const approachingBeta = { context: "demo", minutes: { beta: 3, gamma: 6 }, nextStopIndex: 1 };
  const atBeta = { context: "demo", minutes: { gamma: 3 }, nextStopIndex: 2, atStopIndex: 1 };

  it("marks a demo passenger on board when the demo bus reaches their stop, without location or the backend", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    const props = { sessionId: "demo-1", route, tripState: "in_service" as const, demo: true, onJoined: joined };
    const view = render(<PassengerBoardingView {...props} stopEstimates={approachingBeta} />);
    const drawer = await chooseStops(userEvent.setup(), "Beta", "Gamma");
    expect(screen.getByText(DEMO_NOTICE)).toBeTruthy();
    expect(drawer.textContent).toContain("Bus in 3 min");
    expect(screen.queryByRole("alert")).toBeNull();
    view.rerender(<PassengerBoardingView {...props} stopEstimates={atBeta} />);
    expect(await screen.findByText("The demo bus has reached your stop. Marking you on board…")).toBeTruthy();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce(), { timeout: DEMO_BOARDING_MS + 1_000 });
    expect(gps).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board");
  });

  it("says the bus has passed the boarding stop in the drawer instead of calculating", async () => {
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service"
      stopEstimates={{ context: "s", minutes: { gamma: 5 }, nextStopIndex: 2 }} />);
    const drawer = await chooseStops(userEvent.setup(), "Beta", "Gamma");
    expect(drawer.textContent).toContain("The bus has passed your stop. Change stops?");
    expect(drawer.textContent).not.toContain("alculating");
  });

  it("tells a passenger whose stop the demo bus has left to choose one ahead", async () => {
    render(<PassengerBoardingView sessionId="demo-1" route={route} tripState="in_service" demo
      stopEstimates={{ context: "demo", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    // Every boarding choice is behind the bus, so the passed stops are already open.
    await chooseStops(userEvent.setup(), "Beta", "Gamma");
    expect((await screen.findByRole("alert")).textContent).toBe("The demo bus has already left Beta. Choose a stop ahead of it.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

// Bus01 on route_02, 1 Dec 2026: a tracker online with no ride (or no direction yet)
// showed the old destination dropdown. The bar now takes the trip and boarding waits.
describe("before the ride starts", () => {
  const notStarted = { context: "", minutes: {}, unavailable: "Service not started" };
  const waiting = "Boarding opens when this bus starts its ride.";

  it("docks a trip with no ride session, says why boarding waits, and never checks location or joins", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    const base: Props = { route, tripState: "pre_departure", rideOrderKnown: false, stopEstimates: notStarted, boardingBlockedReason: waiting, onJoined: joined };
    const view = render(<PassengerBoardingView {...base} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    expect(screen.getByText("Stops in route order")).toBeTruthy();
    expect(screen.getByRole("option", { name: "Alpha" }).textContent).toContain("Service not started");
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    await user.click(screen.getByRole("option", { name: "Beta" }));
    const drawer = await screen.findByRole("group", { name: "Your trip" }, DOCKED);
    expect(drawer.textContent).toContain("Service not started");
    expect(screen.getByText(waiting)).toBeTruthy();
    expect(screen.queryByText(LOCATION_NOTICE)).toBeNull();
    expect(screen.getByText("Service not started", { selector: '[role="status"] p' })).toBeTruthy();
    // Even with the bus reported at the boarding stop, nothing is sent without a ride.
    view.rerender(<PassengerBoardingView {...base} stopEstimates={atAlpha} />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled(); expect(joined).not.toHaveBeenCalled();
    expect(within(drawer).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("takes a trip either way round while the direction is unknown", async () => {
    render(<PassengerBoardingView route={route} tripState="pre_departure" rideOrderKnown={false} stopEstimates={notStarted} boardingBlockedReason={waiting} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    // The terminus can be a boarding stop: the bus may start from it.
    expect(choosable("Boarding stop")).toEqual(["Alpha", "Beta", "Gamma"]);
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    expect(choosable("Destination station")).toEqual(["Alpha", "Beta"]);
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    expect([hidden("boarding-stop"), hidden("destination-station")]).toEqual(["gamma", "alpha"]);
    expect((await screen.findByRole("group", { name: "Your trip" }, DOCKED)).textContent).toContain("Gamma");
  });

  it("keeps a trip chosen before the ride and boards on it once the ride starts", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="pre_departure" initialBoardingStopId="alpha" destinationStopId="beta" stopEstimates={atAlpha} onJoined={joined} />);
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("Alpha");
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ boardingStopId: "alpha", alightingStopId: "beta" });
  });

  it("says so when the bus turns out to run the other way round the chosen trip", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="pre_departure" initialBoardingStopId="gamma" destinationStopId="alpha" stopEstimates={approaching} />);
    expect(screen.queryByRole("group", { name: "Your trip" })).toBeNull();
    expect(screen.getByText("This bus reaches Alpha before Gamma. Choose stops in its direction.")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("Gamma");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Review of #734: only the destination of a wrong-way trip is behind the bus; its
  // boarding stop is still ahead, so the bus has not passed both stops.
  it("keeps the wrong-way note when only the wrong-way trip's destination is behind the bus", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" initialBoardingStopId="gamma" destinationStopId="alpha"
      stopEstimates={{ context: "s", minutes: { beta: 2, gamma: 5 }, nextStopIndex: 1 }} />);
    expect(screen.getByText("This bus reaches Alpha before Gamma. Choose stops in its direction.")).toBeTruthy();
    expect(screen.queryByText("This bus has passed your stops. Choose stops ahead of it.")).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(gps).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("boarding by proximity when stop progress lags (#668)", () => {
  /** Beside the passenger at Alpha. */
  const besideAlpha = { lat: 23.0003, lng: 72 };
  const notCloseEnough = "You are not close enough to the bus yet. Eki will check again when it reaches your stop.";
  let moveTo: (latitude: number, longitude: number) => void = () => {};
  /** A device that reports its position to the watch; `moveTo` reports a new one. */
  function watchAt(latitude: number, longitude: number) {
    const watchPosition = vi.fn(success => {
      moveTo = (lat, lng) => success({ coords: { latitude: lat, longitude: lng, accuracy: 10 } });
      moveTo(latitude, longitude);
      return 1;
    });
    const clearWatch = vi.fn();
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: gps, watchPosition, clearWatch } });
    return { watchPosition, clearWatch };
  }

  it("boards a passenger beside the bus at their stop although progress still says approaching, sending one fix", async () => {
    watchAt(23, 72);
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined } = await prepare({ busPosition: besideAlpha });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(gps).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ boardingStopId: "alpha", lat: 23, lng: 72, accuracy: 10 });
  });

  it("tells a waiting passenger how far the bus is, rounded to 10 m, under the location notice in the drawer", async () => {
    watchAt(23, 72);
    await prepare({ busPosition: { lat: 23.0036, lng: 72 } });
    const line = await screen.findByText("Waiting for the bus \u2014 you\u2019re 400 m away.");
    const drawer = screen.getByRole("group", { name: "Your trip" });
    // The FR-PAS-053 notice stays; the distance is an extra line inside the drawer, not a floating card.
    expect(within(drawer).getByText(LOCATION_NOTICE)).toBeTruthy();
    expect(drawer.contains(line)).toBe(true);
    expect(document.querySelector(".pp-trip-note")).toBeNull();
  });

  it("shows a distance of 1 km or more in km", async () => {
    watchAt(23, 72);
    await prepare({ busPosition: { lat: 23.111, lng: 72 } });
    expect(await screen.findByText("Waiting for the bus \u2014 you\u2019re 12.3 km away.")).toBeTruthy();
    expect(formatBusDistance(850)).toBe("850 m");
    expect(formatBusDistance(1_000)).toBe("1 km");
    expect(formatBusDistance(12_340)).toBe("12.3 km");
  });

  // Review of #669: a distance in a live region was announced every 10 m.
  it("keeps the changing distance out of live regions and announces only that the passenger is waiting", async () => {
    watchAt(23, 72);
    await prepare({ busPosition: { lat: 23.0036, lng: 72 } });
    const line = await screen.findByText(/^Waiting for the bus \u2014/);
    expect(line.closest("[role='status'], [role='alert'], [aria-live]")).toBeNull();
    const status = screen.getAllByRole("status").find(region => region.getAttribute("aria-live") === "polite" && region.classList.contains("sr-only"))!;
    expect(status.textContent).toContain("Waiting for the bus");
    expect(status.textContent).not.toMatch(/\d+ m|km/);
    const announced = status.textContent;
    act(() => moveTo(23.0009, 72));
    expect(await screen.findByText("Waiting for the bus \u2014 you\u2019re 300 m away.")).toBeTruthy();
    expect(status.textContent).toBe(announced);
  });

  it("asks the passenger to turn on location when it is denied, keeping the location notice", async () => {
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: {
      getCurrentPosition: gps,
      watchPosition: vi.fn((_success, failure) => { failure({ code: 1 }); return 1; }),
      clearWatch: vi.fn(),
    } });
    await prepare({ busPosition: { lat: 23.0003, lng: 72 } });
    const off = await screen.findByText("Turn on location to board.");
    const drawer = screen.getByRole("group", { name: "Your trip" });
    expect(drawer.contains(off)).toBe(true);
    expect(off.getAttribute("role")).toBe("alert");
    expect(within(drawer).getByText(LOCATION_NOTICE)).toBeTruthy();
  });

  // Review of #669: the drawer already shows a green tick badge on board, and a CSS
  // check after the title was a second one that screen readers read aloud.
  it("adds no generated check mark after the on-board title", () => {
    const css = readFileSync(join(__dirname, "../../app/passenger/theme.css"), "utf8");
    expect(css).not.toMatch(/\.pp-trip-drawer-title[^{]*::after/);
  });

  // FR-PAS-053 and frontend/AGENTS.md: location use is shown in a notice before the browser prompt. The
  // watch (#733) started as soon as both stops were chosen, while the notice shows only once the bar docks.
  it("shows the location notice before it starts watching the device location", async () => {
    let noticeShownAtWatch: boolean | undefined;
    const watchPosition = vi.fn(() => { noticeShownAtWatch ??= screen.queryByText(LOCATION_NOTICE) !== null; return 1; });
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: gps, watchPosition, clearWatch: vi.fn() } });
    await prepare({ busPosition: { lat: 23.01, lng: 72.01 } });
    await waitFor(() => expect(watchPosition).toHaveBeenCalled());
    expect(noticeShownAtWatch).toBe(true);
  });

  // #668 acceptance: at most the agreed number of fixes leave the device (hook and view together).
  it("sends at most six proximity attempts while the passenger stays beside a bus that keeps refusing", async () => {
    vi.useFakeTimers();
    watchAt(23, 72);
    const fetchMock = vi.fn(async () => tooFar()); vi.stubGlobal("fetch", fetchMock);
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={approaching}
      initialBoardingStopId="alpha" destinationStopId="beta" busPosition={besideAlpha} />);
    // One act per step: React renders between the first attempt and each 12 s tick, as a browser does.
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    for (let interval = 0; interval < 10; interval++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS); });
    }
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(gps).toHaveBeenCalledTimes(6);
    expect(screen.getByText(notCloseEnough)).toBeTruthy();
  });

  it("sends one join for a double tap on the on-the-bus button", async () => {
    watchAt(23, 72);
    let release: (response: Response) => void = () => {};
    const fetchMock = vi.fn().mockResolvedValueOnce(tooFar())
      .mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const { user, joined } = await prepare({ busPosition: besideAlpha });
    await screen.findByText(notCloseEnough);
    await user.dblClick(screen.getByRole("button", { name: "I’m on the bus" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => { release(new Response('{"joined":true}')); });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not try while the bus is far from the passenger, and offers no on-the-bus button", async () => {
    watchAt(23, 72);
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    await prepare({ busPosition: { lat: 23.01, lng: 72.01 } });
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(gps).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "I’m on the bus" })).toBeNull();
  });

  it("offers the on-the-bus button after a calm too-far refusal, and joins when it is pressed", async () => {
    watchAt(23, 72);
    const fetchMock = vi.fn().mockResolvedValueOnce(tooFar()).mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { user, joined } = await prepare({ busPosition: besideAlpha });
    expect(await screen.findByText(notCloseEnough)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(joined).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "I’m on the bus" }));
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(gps).toHaveBeenCalledTimes(2);
  });

  // Review of #668: an attempt made once must not let a later change of stops
  // send the passenger's location after they have left the bus's side.
  it("sends nothing for a change of stops once the passenger has left the bus's side", async () => {
    watchAt(23, 72);
    const fetchMock = vi.fn(async () => tooFar()); vi.stubGlobal("fetch", fetchMock);
    const { user } = await prepare({ busPosition: besideAlpha });
    await screen.findByText(notCloseEnough);
    expect(fetchMock).toHaveBeenCalledOnce();
    act(() => moveTo(23.01, 72.01));
    await waitFor(() => expect(screen.queryByRole("button", { name: "I’m on the bus" })).toBeNull());
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    await user.click(screen.getByRole("combobox", { name: "Destination station" }));
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    await screen.findByRole("group", { name: "Your trip" }, DOCKED);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(gps).toHaveBeenCalledOnce();
  });

  it("does not repeat a stage or a proximity attempt in a bar mounted again for the ride", async () => {
    watchAt(23, 72);
    const fetchMock = vi.fn(async () => tooFar()); vi.stubGlobal("fetch", fetchMock);
    const attemptsChange = vi.fn();
    const left = { context: "s", minutes: { beta: 3 }, nextStopIndex: 1 };
    const props: Props = { sessionId: "qa-session", route, tripState: "in_service", initialBoardingStopId: "alpha", destinationStopId: "beta",
      stopEstimates: left, busPosition: besideAlpha, onAttemptsChange: attemptsChange };
    render(<PassengerBoardingView {...props} />);
    await screen.findByRole("alert");
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(fetchMock).toHaveBeenCalledOnce();
    const attempts = Object.assign({}, ...attemptsChange.mock.calls.map(call => call[0]));
    cleanup();
    render(<PassengerBoardingView {...props} attempts={attempts} />);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(gps).toHaveBeenCalledOnce();
  });

  it("offers no on-the-bus button, and stops watching, once the bus has passed both stops", async () => {
    const { clearWatch } = watchAt(23, 72);
    const fetchMock = vi.fn(async () => new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { arrive } = await prepare({ busPosition: { lat: 23.01, lng: 72.01 } });
    arrive({ stopEstimates: { context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }, busPosition: besideAlpha });
    expect(await screen.findByText("This bus has passed your stops. Choose stops ahead of it.")).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(screen.queryByRole("button", { name: "I’m on the bus" })).toBeNull();
    expect(clearWatch).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled(); expect(gps).not.toHaveBeenCalled();
  });

  it("does not watch location or try while the ride direction is pending", async () => {
    const { watchPosition } = watchAt(23, 72);
    const fetchMock = vi.fn(async () => new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const pending = "Boarding opens once this bus's direction is known.";
    await prepare({ busPosition: besideAlpha, rideOrderKnown: false, boardingBlockedReason: pending });
    expect(await screen.findByText(pending)).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(watchPosition).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "I’m on the bus" })).toBeNull();
  });

  // A refusal other than "not close enough" (here the server still has no ride
  // direction) is shown once with Try again; the attempts that follow every 12 s
  // while the passenger is beside the bus must not repeat it (FR-PAS-052).
  it("shows another refusal once, with Try again, and makes no more proximity attempts by itself", async () => {
    vi.useFakeTimers();
    watchAt(23, 72);
    const fetchMock = vi.fn(async () => new Response('{"error":"Ride direction is pending; wait for the bus to reach a route endpoint."}', { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={approaching}
      initialBoardingStopId="alpha" destinationStopId="beta" busPosition={besideAlpha} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(screen.getByRole("alert").textContent).toContain("Ride direction is pending");
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 3); });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
