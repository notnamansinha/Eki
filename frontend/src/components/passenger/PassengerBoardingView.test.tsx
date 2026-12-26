// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import PassengerBoardingView, { BOARDING_NOTICE, DEMO_NOTICE, TRIP_DOCK_DELAY_MS } from "./PassengerBoardingView";
import type { RouteData } from "@/hooks/useRoutes";
import { DEMO_BOARDING_MS } from "@/lib/demoRide";
const mocks = vi.hoisted(() => ({ auth: { currentUser: { uid: "qa-passenger", getIdToken: vi.fn(async () => "test-token") } } }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: mocks.auth }));
const route: RouteData = { id: "qa-route", name: "QA route", color: "#3B82F6", waypoints: [], stops: [
  { id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 },
  { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 },
  { id: "gamma", name: "Gamma", shortName: "C", lat: 23.02, lng: 72.02 },
] };
const DOCKED = { timeout: TRIP_DOCK_DELAY_MS + 1_500 };
// The passenger's location is never asked for: every test fails if the bar
// touches the geolocation API or asks about its permission.
let gps: ReturnType<typeof vi.fn>;
let watch: ReturnType<typeof vi.fn>;
let permission: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
  gps = vi.fn(); watch = vi.fn(); permission = vi.fn(async () => ({ state: "prompt" }));
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: gps, watchPosition: watch, clearWatch: vi.fn() } });
  Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: permission } });
});
afterEach(() => {
  const located = gps.mock.calls.length + watch.mock.calls.length + permission.mock.calls.length;
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  expect(located).toBe(0);
});
const disabled = (name: string) => screen.getByRole("option", { name }).getAttribute("aria-disabled") === "true";
const choosable = (listbox: string) => within(screen.getByRole("listbox", { name: listbox })).getAllByRole("option")
  .filter(option => option.getAttribute("aria-disabled") !== "true").map(option => option.getAttribute("aria-label"));
const hidden = (name: string) => (document.querySelector(`input[name="${name}"]`) as HTMLInputElement).value;
/** The join route's reply while the backend judges the bus short of the boarding stop. */
const notYet = () => new Response('{"error":"The bus has not reached your stop yet. You are marked on board when it does.","code":"BUS_NOT_AT_STOP"}', { status: 409 });
/** Another refusal, shown as an error with Try again. */
const unavailable = () => new Response('{"error":"The live bus position is unavailable; wait for a fresh hardware fix."}', { status: 409 });
/** Only the trip is sent, never a position. */
const TRIP_BODY = { boardingStopId: "alpha", alightingStopId: "beta" };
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

  it("goes on to the destination when the boarding stop is changed too, on the one already chosen", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" />);
    await chooseStops(user);
    const chosen = hidden("destination-station");
    const showTrip = await screen.findByRole("button", { name: "Show trip" }, { timeout: 3_000 });
    await user.click(showTrip);
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    const list = screen.getByRole("listbox", { name: "Destination station" });
    expect(within(list).getAllByRole("option").find(option => option.getAttribute("aria-selected") === "true")).toBeTruthy();
    // Closing the list keeps the trip as it was.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(hidden("destination-station")).toBe(chosen);
  });

  it("shows the page's quick ETA like any other, but never boards on it", async () => {
    const fetched = vi.fn(); vi.stubGlobal("fetch", fetched);
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service"
      stopEstimates={{ context: "", provisional: true, minutes: { alpha: 0, beta: 4, gamma: 9 }, nextStopIndex: 0 }} />);
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("4 min");
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    expect(await screen.findByText("You are marked on board when the bus reaches your stop. Your location is not used.")).toBeTruthy();
    expect(fetched).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("shows live ETA beside every stop, lists passed stops greyed in place and replaces ETAs when telemetry is delayed", async () => {
    const estimates = { context: "session", minutes: { beta: 3, gamma: 7 }, nextStopIndex: 1 };
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const };
    const view = render(<PassengerBoardingView {...props} stopEstimates={estimates} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("3 min");
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("Next stop");
    // Owner, 15 Dec 2026: no "N passed stops" fold. The passed stop is listed,
    // greyed (data-state "passed") and labelled, in route order.
    const alpha = screen.getByRole("option", { name: "Alpha" });
    expect(alpha.textContent).toContain("Passed");
    expect(alpha.getAttribute("data-state")).toBe("passed");
    expect(screen.queryByRole("button", { name: /passed stops?$/ })).toBeNull();
    expect(within(screen.getByRole("listbox", { name: "Boarding stop" })).getAllByRole("option").map(option => option.getAttribute("aria-label")))
      .toEqual(["Alpha", "Beta", "Gamma"]);
    view.rerender(<PassengerBoardingView {...props} stopEstimates={{ ...estimates, unavailable: "Signal delayed" }} />);
    expect(screen.getByRole("option", { name: "Beta" }).textContent).toContain("Signal delayed");
    expect(screen.queryByText("3")).toBeNull();
  });

  it("lists every stop with no fold control when the bus is past every boarding choice", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    expect(screen.getByRole("option", { name: "Alpha" }).getAttribute("data-state")).toBe("passed");
    expect(screen.getByRole("option", { name: "Beta" }).getAttribute("data-state")).toBe("passed");
    expect(screen.queryByRole("button", { name: /passed stops?$/ })).toBeNull();
  });

  it("scrolls the list only when the active stop moves, not on every live update", async () => {
    const scrolled: string[] = [];
    // jsdom has no scrollIntoView; record which option the view asks to bring into sight.
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true,
      value(this: Element) { scrolled.push(this.getAttribute("aria-label") ?? ""); } });
    onTestFinished(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; });
    const user = userEvent.setup();
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const };
    const view = render(<PassengerBoardingView {...props} stopEstimates={{ context: "s", minutes: { beta: 3, gamma: 7 }, nextStopIndex: 1 }} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    from.focus();
    await user.keyboard("{ArrowDown}{ArrowUp}");
    expect(scrolled.at(-1)).toBe("Alpha");
    const count = scrolled.length;
    // A passenger reading the list is not pulled back by the next fix's ETAs.
    view.rerender(<PassengerBoardingView {...props} stopEstimates={{ context: "s", minutes: { beta: 2, gamma: 6 }, nextStopIndex: 1 }} />);
    view.rerender(<PassengerBoardingView {...props} stopEstimates={{ context: "s", minutes: { beta: 1, gamma: 5 }, nextStopIndex: 1 }} />);
    expect(scrolled.length).toBe(count);
    await user.keyboard("{ArrowDown}");
    expect(scrolled.at(-1)).toBe("Beta");
  });

  it("opens on the first upcoming stop with the passed stops above it, and the keyboard reaches them", async () => {
    const user = userEvent.setup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={{ context: "s", minutes: { beta: 3, gamma: 7 }, nextStopIndex: 1 }} />);
    const from = screen.getByRole("combobox", { name: "Boarding stop" });
    from.focus();
    await user.keyboard("{ArrowDown}");
    const active = () => document.getElementById(from.getAttribute("aria-activedescendant") ?? "");
    expect(active()?.getAttribute("aria-label")).toBe("Beta");
    await user.keyboard("{ArrowUp}");
    expect(active()?.getAttribute("aria-label")).toBe("Alpha");
    expect(active()?.getAttribute("data-state")).toBe("passed");
    await user.keyboard("{Enter}");
    expect(hidden("boarding-stop")).toBe("alpha");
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
    expect(within(drawer).getByText(BOARDING_NOTICE)).toBeTruthy();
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
    expect(fetchMock).not.toHaveBeenCalled();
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
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<PassengerBoardingView sessionId="other-session" route={route} tripState="in_service" />);
    expect(await screen.findByRole("group", { name: "Your trip" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).not.toContain("On board");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("submits the chosen stops once, with no location, and only announces a confirmed join", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    // Nothing is sent until the bus reaches the stop.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    arrive(); arrive();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(TRIP_BODY);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get("ngrok-skip-browser-warning")).toBe("1");
    expect(fetchMock).toHaveBeenCalledOnce();
    // On board: focus stays in the drawer and the change is announced.
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getAllByRole("status").some(region => region.textContent?.includes("On board"))).toBe(true);
  });

  it("shows a failed attempt with Try again and does not retry it by itself", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { user, joined, arrive } = await prepare(); arrive();
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The live bus position is unavailable; wait for a fresh hardware fix.");
    expect(joined).not.toHaveBeenCalled();
    // It is not retried by itself; Try again sends once more.
    arrive();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows why boarding waits instead of an earlier failed attempt while boarding is held", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(unavailable()));
    const { arrive } = await prepare(); arrive();
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The live bus position is unavailable; wait for a fresh hardware fix.");
    // GPS lost: Try again is not offered, so the note says what the passenger is waiting for.
    const held = "Boarding resumes when live tracking returns.";
    arrive({ boardingBlockedReason: held });
    expect(screen.getByText(held)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // Tracking back: the failed attempt and Try again return.
    arrive({ boardingBlockedReason: undefined });
    expect(screen.getByRole("alert").textContent).toBe("The live bus position is unavailable; wait for a fresh hardware fix.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  // Review of #734 (break it): tracking is lost while the join is still in flight.
  it("holds an attempt that fails after tracking was lost mid-attempt, with no alert or Try again until tracking returns", async () => {
    let refuse = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { refuse = () => resolve(unavailable()); }));
    vi.stubGlobal("fetch", fetchMock);
    const { arrive } = await prepare(); arrive();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const held = "Boarding resumes when live tracking returns.";
    arrive({ boardingBlockedReason: held });
    await act(async () => refuse());
    await waitFor(() => expect(screen.getByText(held)).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    arrive({ boardingBlockedReason: undefined });
    expect(screen.getByRole("alert").textContent).toBe("The live bus position is unavailable; wait for a fresh hardware fix.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    // Tracking coming back is not a new stage: nothing is retried by itself.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("tries while the bus is under a minute away, waits quietly while it is not at the stop yet, and boards when it is", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(notYet())
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    // An origin is not always marked "at" before departure, so "Bus arriving" counts.
    arrive({ stopEstimates: { context: "s", minutes: { alpha: 0, beta: 4 }, nextStopIndex: 0 } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 50));
    // Not an error: the drawer still says boarding happens when the bus gets there.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(screen.getByRole("group", { name: "Your trip" })).getByText(BOARDING_NOTICE)).toBeTruthy();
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
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(TRIP_BODY);
  });

  it("while the ETA is withheld, tries a minute out and once more at the stop's point, never twice for either (#666)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(notYet()).mockResolvedValueOnce(notYet())
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    const signal = (withinMinuteStopIds: string[], arrivingStopIds?: string[]) => arrive({ stopEstimates: {
      context: "s", minutes: {}, withinMinuteStopIds, ...(arrivingStopIds ? { arrivingStopIds } : {}), nextStopIndex: 0 } });
    signal(["alpha"]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    // Short of the stop a minute out; the bus reaching the stop's point is the second try.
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
    expect(fetchMock).not.toHaveBeenCalled(); expect(joined).not.toHaveBeenCalled();
  });

  it("shows a 403 while the bus is arriving as an error, not as a wait", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":"An active passenger profile is required."}', { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    arrive({ stopEstimates: arriving });
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "An active passenger profile is required.");
    expect(screen.queryByText(BOARDING_NOTICE)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(joined).not.toHaveBeenCalled();
  });

  it("waits quietly in the trip bar the passenger has reopened while the bus is not at the stop yet", async () => {
    const fetchMock = vi.fn().mockResolvedValue(notYet());
    vi.stubGlobal("fetch", fetchMock);
    const { user, arrive } = await prepare();
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getByRole("combobox", { name: "Boarding stop" })).toBeTruthy();
    arrive({ stopEstimates: arriving });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 50));
    // Still the open bar, with no error and no note above it; the notice stays in the drawer only.
    expect(screen.queryByRole("group", { name: "Your trip" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector(".pp-trip-note")).toBeNull();
    expect(screen.queryByText(BOARDING_NOTICE)).toBeNull();
  });

  it("gives the next ride its own attempts after the bus was not at the stop on another", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(notYet()).mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    arrive({ stopEstimates: arriving });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    // A new ride has not been tried yet: nothing is sent until its bus arrives.
    arrive({ sessionId: "qa-session-2", stopEstimates: approaching });
    expect(await screen.findByText(BOARDING_NOTICE, undefined, DOCKED)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledOnce();
    arrive({ sessionId: "qa-session-2", stopEstimates: arriving });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(String(fetchMock.mock.calls[1][0])).toContain("/api/sessions/qa-session-2/join");
  });

  // Field replay, 1 Dec 2026: published minutes round up, so a real bus never read 0 on
  // its way to a stop and "Bus arriving" never opened. "1 min" is at most 60 s away.
  it("boards while the bus is a minute away", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    arrive({ stopEstimates: { context: "s", minutes: { alpha: 1, beta: 4 }, nextStopIndex: 0 } });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(TRIP_BODY);
  });

  it("tries again, quietly, once the bus is at the stop's point on the road, and never twice for either", async () => {
    // The not-at-the-stop reply while arriving is waited out quietly, not shown as an error.
    const fetchMock = vi.fn().mockResolvedValueOnce(notYet()).mockResolvedValueOnce(notYet())
      .mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    const minutes = (alpha: number) => arrive({ stopEstimates: { context: "s", minutes: { alpha, beta: 4 }, nextStopIndex: 0 } });
    minutes(1);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    // Short of the stop a minute out; a stop progress never credits gets one more try at it.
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

  it("boards a passenger who names a stop the bus has already left, as the bus reached it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" onJoined={joined}
      stopEstimates={{ context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 }} />);
    await chooseStops(userEvent.setup(), "Beta", "Gamma");
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ boardingStopId: "beta", alightingStopId: "gamma" });
  });

  // Live ride, 14 Dec 2026: boarding at a stop the bus had left, the note said "The bus has
  // reached your stop. Marking you on board…" while the drawer said "The bus has passed your
  // stop. Change stops?".
  describe("at a stop the bus has left", () => {
    const passedAlpha = { context: "s", minutes: { beta: 2, gamma: 6 }, nextStopIndex: 1 };
    const LEFT_NOTICE = "The bus has left your stop. Marking you on board…";

    it("says the bus has left while it marks the passenger on board, and asks to change stops only once that fails", async () => {
      let settle: (response: Response) => void = () => {};
      const fetchMock = vi.fn(() => new Promise<Response>(resolve => { settle = resolve; }));
      vi.stubGlobal("fetch", fetchMock);
      render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={passedAlpha} />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
      await user.click(screen.getByRole("option", { name: "Alpha" }));
      await user.click(screen.getByRole("option", { name: "Beta" }));
      // The whole trip before it docks: the kicker agrees.
      expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("From · bus has passed");
      const drawer = await screen.findByRole("group", { name: "Your trip" }, DOCKED);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(screen.getByText(LEFT_NOTICE)).toBeTruthy();
      expect(drawer.textContent).toContain("Bus has passed");
      expect(drawer.textContent).not.toContain("Change stops?");
      expect(document.body.textContent).not.toContain("has reached your stop");
      await act(async () => settle(unavailable()));
      expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The live bus position is unavailable; wait for a fresh hardware fix.");
      expect(drawer.textContent).toContain("The bus has passed your stop. Change stops?");
      expect(screen.queryByText(LEFT_NOTICE)).toBeNull();
    });

    it("says it again for Try again, and the bar's kicker shows no question either way", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(unavailable())
        .mockImplementation(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchMock);
      render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={passedAlpha} />);
      const user = userEvent.setup();
      const drawer = await chooseStops(user);
      await screen.findByRole("alert");
      await user.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText(LEFT_NOTICE)).toBeTruthy();
      expect(drawer.textContent).not.toContain("Change stops?");
      await user.click(screen.getByRole("button", { name: "Show trip" }));
      expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("From · bus has passed");
      expect(document.body.textContent).not.toContain("Change stops?");
    });

    it("asks to change stops once the backend says the bus has not reached the stop", async () => {
      const fetchMock = vi.fn().mockResolvedValue(notYet()); vi.stubGlobal("fetch", fetchMock);
      render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" stopEstimates={passedAlpha} />);
      const drawer = await chooseStops(userEvent.setup());
      await waitFor(() => expect(drawer.textContent).toContain("The bus has passed your stop. Change stops?"));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(screen.queryByText(LEFT_NOTICE)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("does not say it is marking a passenger whose confirmed trip is being restored, or one whose boarding is held", async () => {
      const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
      const props: Props = { sessionId: "qa-session", route, tripState: "in_service", initialBoardingStopId: "alpha", destinationStopId: "beta", stopEstimates: passedAlpha };
      render(<PassengerBoardingView {...props} restoredBoarding={{ boardingStopId: "alpha", alightingStopId: "beta" }} />);
      expect(screen.queryByText(LEFT_NOTICE)).toBeNull();
      await waitFor(() => expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board"));
      expect(screen.queryByText(LEFT_NOTICE)).toBeNull();
      cleanup();
      const held = "Boarding resumes when live tracking returns.";
      render(<PassengerBoardingView {...props} boardingBlockedReason={held} />);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(screen.getByText(held)).toBeTruthy();
      expect(screen.queryByText(LEFT_NOTICE)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps the late wording for a bar mounted again mid-ride, and not once that attempt has finished", async () => {
      const fetchMock = vi.fn(() => new Promise<Response>(() => {})); vi.stubGlobal("fetch", fetchMock);
      const props: Props = { sessionId: "qa-session", route, tripState: "in_service", initialBoardingStopId: "alpha", destinationStopId: "beta", stopEstimates: passedAlpha };
      render(<PassengerBoardingView {...props} />);
      expect(await screen.findByText(LEFT_NOTICE)).toBeTruthy();
      expect(screen.getByRole("group", { name: "Your trip" }).textContent).not.toContain("Change stops?");
      cleanup();
      // The parent kept that attempt as finished (a quiet "not yet"): the stop is passed, so ask.
      render(<PassengerBoardingView {...props} attempts={{ settled: "qa-session|alpha|beta|left" }} />);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("The bus has passed your stop. Change stops?");
    });
  });

  // A bus can pass both stops in one update (field ride, 1 Dec 2026: 5 → 8), or while
  // tracking is lost, or before the view mounts. The trip is over: nothing is sent.
  it("does not join once the bus has passed the destination too, and says so", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const passed = "This bus has passed your stops. Choose stops ahead of it.";
    const { arrive } = await prepare();
    arrive({ stopEstimates: { context: "s", minutes: { gamma: 2 }, nextStopIndex: 2 } });
    expect(await screen.findByText(passed)).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled();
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

  it("offers Try again in the reopened bar after a failed attempt, keeping focus in the bar once on board", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(unavailable())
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
    const fetchMock = vi.fn(async () => unavailable());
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
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    // An attempt cut short by the bar leaving is not reported, so it runs again.
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    attemptsChange.mockClear();
    render(<PassengerBoardingView {...props} stopEstimates={atAlpha} attempts={attempts} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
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

// Live ride, 14 Dec 2026: signed in as an administrator, the bar sent a join at each stage of
// the bus and showed the backend's 403 with Try again, so the error and the next attempt
// alternated. An account that is not a passenger account can never board.
describe("an account that is not a passenger account", () => {
  const ACCOUNT_NOTICE = "Boarding needs a passenger account. You can still track the bus.";
  /** The join route's reply to an administrator or operator (backend/src/routes/sessions.ts). */
  const notPassenger = () => new Response('{"error":"A passenger account is required to board."}', { status: 403 });
  const leftAlpha = { context: "s", minutes: { beta: 2 }, nextStopIndex: 1 };

  it("sends no join for an administrator or operator and says why, at every stage of the bus", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const { user, joined, arrive } = await prepare({ passengerAccount: false });
    const drawer = screen.getByRole("group", { name: "Your trip" });
    expect(screen.getByText(ACCOUNT_NOTICE)).toBeTruthy();
    // It does not promise boarding.
    expect(screen.queryByText(BOARDING_NOTICE)).toBeNull();
    expect(drawer.textContent).toContain("Bus in 2 min");
    for (const stopEstimates of [arriving, atAlpha, leftAlpha]) {
      arrive({ stopEstimates });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(screen.queryByText(/Marking you on board/)).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(joined).not.toHaveBeenCalled();
    expect(screen.getByText(ACCOUNT_NOTICE)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The reopened bar says it too, with nothing to retry.
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.getByText(ACCOUNT_NOTICE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("takes the backend's refusal of a non-passenger account as final: no Try again and no try at a later stage", async () => {
    const fetchMock = vi.fn(async () => notPassenger()); vi.stubGlobal("fetch", fetchMock);
    const attemptsChange = vi.fn();
    const { user, joined, arrive } = await prepare({ onAttemptsChange: attemptsChange });
    arrive({ stopEstimates: arriving });
    expect(await screen.findByText(ACCOUNT_NOTICE)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText(BOARDING_NOTICE)).toBeNull();
    // The bus at the stop, then gone: neither is another attempt.
    arrive();
    await new Promise(resolve => setTimeout(resolve, 50));
    arrive({ stopEstimates: leftAlpha });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.getByText(ACCOUNT_NOTICE)).toBeTruthy();
    // Nor is another destination.
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(screen.getByRole("combobox", { name: "Destination station" }));
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    await screen.findByRole("group", { name: "Your trip" }, DOCKED);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(joined).not.toHaveBeenCalled();
    // Nor is a bar mounted again for this ride (after another route, say).
    const attempts = Object.assign({}, ...attemptsChange.mock.calls.map(([change]) => change));
    cleanup();
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service" initialBoardingStopId="alpha" destinationStopId="beta"
      stopEstimates={atAlpha} attempts={attempts} />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.getByText(ACCOUNT_NOTICE)).toBeTruthy();
  });

  it("still offers Try again for a 403 that is not about the account's role", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"error":"An active passenger profile is required."}', { status: 403 })));
    const { arrive } = await prepare(); arrive();
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "An active passenger profile is required.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(ACCOUNT_NOTICE)).toBeNull();
  });

  it("takes the refusal as final for a passenger on board who changes stops, and sends nothing more", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('{"joined":true}')).mockResolvedValue(notPassenger());
    vi.stubGlobal("fetch", fetchMock);
    const { user, joined, arrive } = await prepare(); arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    // Made an operator mid-ride: the next change of stops is refused.
    await user.click(screen.getByRole("button", { name: "Show trip" }));
    await user.click(screen.getByRole("combobox", { name: "Destination station" }));
    await user.click(screen.getByRole("option", { name: "Gamma" }));
    expect(await screen.findByText(ACCOUNT_NOTICE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    arrive({ stopEstimates: leftAlpha });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("boards at the current stage once a verified role says passenger", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare({ passengerAccount: false });
    arrive({ passengerAccount: false });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled();
    arrive({ passengerAccount: true });
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(screen.queryByText(ACCOUNT_NOTICE)).toBeNull();
  });

  it("boards any account on the demo ride, which sends nothing", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const joined = vi.fn();
    const props = { sessionId: "demo-1", route, tripState: "in_service" as const, demo: true, passengerAccount: false, onJoined: joined };
    const view = render(<PassengerBoardingView {...props} stopEstimates={{ context: "demo", minutes: { beta: 3, gamma: 6 }, nextStopIndex: 1 }} />);
    await chooseStops(userEvent.setup(), "Beta", "Gamma");
    expect(screen.getByText(DEMO_NOTICE)).toBeTruthy();
    expect(screen.queryByText(ACCOUNT_NOTICE)).toBeNull();
    view.rerender(<PassengerBoardingView {...props} stopEstimates={{ context: "demo", minutes: { gamma: 3 }, nextStopIndex: 2, atStopIndex: 1 }} />);
    await waitFor(() => expect(joined).toHaveBeenCalledOnce(), { timeout: DEMO_BOARDING_MS + 1_000 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a refusal that arrives after the account signed out", async () => {
    let refuse = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { refuse = () => resolve(notPassenger()); }));
    vi.stubGlobal("fetch", fetchMock);
    const attemptsChange = vi.fn();
    const { arrive } = await prepare({ onAttemptsChange: attemptsChange }); arrive();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const signedIn = mocks.auth.currentUser;
    mocks.auth.currentUser = null as unknown as typeof signedIn;
    onTestFinished(() => { mocks.auth.currentUser = signedIn; });
    await act(async () => refuse());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByText(ACCOUNT_NOTICE)).toBeNull();
    expect(attemptsChange.mock.calls.some(([change]) => "refused" in change)).toBe(false);
  });

  // The client knows the refusal by its text: the backend sends no code with it.
  it("matches the backend's refusal text", () => {
    const source = readFileSync(join(__dirname, "../../../../backend/src/routes/sessions.ts"), "utf8");
    expect(source).toContain('res.status(403).json({ error: "A passenger account is required to board." });');
  });
});

describe("demo ride boarding", () => {
  const approachingBeta = { context: "demo", minutes: { beta: 3, gamma: 6 }, nextStopIndex: 1 };
  const atBeta = { context: "demo", minutes: { gamma: 3 }, nextStopIndex: 2, atStopIndex: 1 };

  it("marks a demo passenger on board when the demo bus reaches their stop, without the backend", async () => {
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
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board");
  });

  it("says the bus has passed the boarding stop in the drawer instead of calculating", async () => {
    // Choosing a passed stop sends a late attempt; the drawer asks to change
    // stops once it finishes without boarding (here the backend judges the bus
    // short of Beta). Unmocked, the attempt raced a real request.
    const fetchMock = vi.fn().mockResolvedValue(notYet()); vi.stubGlobal("fetch", fetchMock);
    render(<PassengerBoardingView sessionId="qa-session" route={route} tripState="in_service"
      stopEstimates={{ context: "s", minutes: { gamma: 5 }, nextStopIndex: 2 }} />);
    const drawer = await chooseStops(userEvent.setup(), "Beta", "Gamma");
    await waitFor(() => expect(drawer.textContent).toContain("The bus has passed your stop. Change stops?"));
    expect(fetchMock).toHaveBeenCalledOnce();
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

  it("docks a trip with no ride session, says why boarding waits, and never joins", async () => {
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
    expect(screen.queryByText(BOARDING_NOTICE)).toBeNull();
    expect(screen.getByText("Service not started", { selector: '[role="status"] p' })).toBeTruthy();
    // Even with the bus reported at the boarding stop, nothing is sent without a ride.
    view.rerender(<PassengerBoardingView {...base} stopEstimates={atAlpha} />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled(); expect(joined).not.toHaveBeenCalled();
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
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("boarding without the passenger's location", () => {
  // Review of #669: the drawer already shows a green tick badge on board, and a CSS
  // check after the title was a second one that screen readers read aloud.
  it("adds no generated check mark after the on-board title", () => {
    const css = readFileSync(join(__dirname, "../../app/passenger/theme.css"), "utf8");
    expect(css).not.toMatch(/\.pp-trip-drawer-title[^{]*::after/);
  });

  // The user's request (15 Dec 2026): Eki no longer takes the passenger's location. The bar waits
  // for the bus to reach the stop; the backend judges that from the bus. The global afterEach
  // fails any test that touches geolocation or its permission.
  it("waits at the stop with no location prompt, distance line or on-the-bus button", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(notYet()).mockResolvedValue(new Response('{"joined":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const { joined, arrive } = await prepare();
    const drawer = screen.getByRole("group", { name: "Your trip" });
    expect(within(drawer).getByText(BOARDING_NOTICE)).toBeTruthy();
    expect(screen.queryByText(/Waiting for the bus|Turn on location|m away/)).toBeNull();
    expect(screen.queryByRole("button", { name: /on the bus/i })).toBeNull();
    arrive({ stopEstimates: arriving });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: /on the bus/i })).toBeNull();
    arrive();
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    for (const call of fetchMock.mock.calls) expect(JSON.parse(call[1].body)).toEqual(TRIP_BODY);
  });

  it("sends one join for a double tap on Try again", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(unavailable())
      .mockImplementation(() => new Promise<Response>(resolve => setTimeout(() => resolve(new Response('{"joined":true}')), 20)));
    vi.stubGlobal("fetch", fetchMock);
    const { user, joined, arrive } = await prepare(); arrive();
    await screen.findByRole("alert");
    await user.dblClick(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(joined).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
