// @vitest-environment jsdom
// A single untrusted packet (GNSS-loss or a backend-held implausible jump,
// both published as motionState "uncertain") makes the bus momentarily
// unselectable. The boarding card and chat must survive the blip (break-it
// review of the 29 Oct 2026 field-ride fixes).
import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, configure, render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PassengerWorkspace from "./PassengerWorkspace";
import { setScenario } from "../../../../e2e/fixtures/state";
import type { PassengerMapProps } from "@/components/maps/PassengerMap";
import { stopEstimateContext } from "@/lib/passengerStopEstimates";
configure({ asyncUtilTimeout: 5_000 });
const mocks = vi.hoisted(() => ({ auth: { currentUser: { uid: "qa-passenger", getIdToken: async () => "test-token" } } }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: mocks.auth }));
vi.mock("@/hooks/useAuth", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useLiveRouteCatalog", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/usePassengerRouteConfig", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useRoutes", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useSettings", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useRTDBResume", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/hooks/useRideChatUnread", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/lib/liveBusStore", async () => import("../../../../e2e/fixtures/state"));
// The ride goes on: the fixture's default answer, "completed", would end it whenever the 0-5 s status check fires.
vi.mock("@/lib/joinedRideStatus", () => ({ getJoinedRideStatus: async (sessionId: string) => ({ sessionId, busId: "qa-bus", routeId: "qa-route", status: "active" }) }));
vi.mock("@/lib/authState", async () => import("../../../../e2e/fixtures/state"));
vi.mock("next/dynamic", () => ({ default: (loader: () => Promise<{ default: ComponentType<Record<string, unknown>> }>) => {
  const Loaded = lazy(loader);
  return function TestDynamic(props: Record<string, unknown>) { return <Suspense><Loaded {...props} /></Suspense>; };
} }));
// The real map computes progress from the bus; here a test says when the bus
// is waiting at Alpha, the passenger's boarding stop.
const map = vi.hoisted(() => ({ atAlpha: false }));
vi.mock("@/components/maps/PassengerTrackingMap", () => ({ default: function QaMap({ targetStop, route, selectedBusKey, onStopEstimatesChange }: PassengerMapProps) {
  useEffect(() => {
    if (route && map.atAlpha) onStopEstimatesChange?.({ context: stopEstimateContext(route, selectedBusKey), minutes: { beta: 3 }, nextStopIndex: 1, atStopIndex: 0 });
  });
  return <div data-testid="tracking-map" data-target={targetStop.id}>QA map</div>;
} }));
vi.mock("@/components/passenger/AccountTab", () => ({ default: () => <button>QA account control</button> }));
const chat = vi.hoisted(() => ({ mounts: 0 }));
vi.mock("@/components/shared/MessagingPanel", async () => {
  const { useEffect } = await import("react");
  return { default: function QaChat() { useEffect(() => { chat.mounts++; }, []); return <div>QA chat</div>; } };
});
vi.mock("@/components/shared/FeedbackModal", () => ({ default: () => <div>QA feedback</div> }));

beforeEach(() => {
  map.atAlpha = false;
  setScenario("forward");
  localStorage.clear();
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.example.test");
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); localStorage.clear(); });

/** From → To through the picker; the bar then docks into the drawer. */
async function chooseStops(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
  await user.click(screen.getByRole("option", { name: "Alpha" }));
  await user.click(screen.getByRole("option", { name: "Beta" }));
  return screen.findByRole("group", { name: "Your trip" });
}

async function openBoarding() {
  render(<PassengerWorkspace />); const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Track QA route" }));
  await screen.findByRole("combobox", { name: "Boarding stop" });
  return user;
}

/** Chat is offered only on board (NEW-5): the bus reaches Alpha, then the chat opens. */
async function openChatOnBoard() {
  const mounted = chat.mounts;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"joined":true}')));
  const user = await openBoarding();
  await chooseStops(user);
  map.atAlpha = true;
  act(() => setScenario("forward"));
  await waitFor(() => expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board"));
  await user.click(await screen.findByRole("button", { name: "Open live chat" }));
  await screen.findByText("QA chat");
  // Its text shows before its mount effect has run, so a count read now could miss it.
  await waitFor(() => expect(chat.mounts).toBe(mounted + 1));
  return user;
}

describe("one untrusted packet must not reset the passenger's boarding card or chat", () => {
  // The map of this test never publishes an estimate, as while the real one is still loading.
  it("shows an ETA for the stops as soon as the list opens, before the map has one", async () => {
    setScenario("progress");
    const user = await openBoarding();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    const list = screen.getByRole("listbox", { name: "Boarding stop" });
    expect(list.textContent).toMatch(/\d+ min|<1 min/);
    expect(list.textContent).not.toContain("Calculating");
  });

  it("keeps a chosen boarding stop through a one-packet GNSS/held-jump blip", async () => {
    const user = await openBoarding();
    await user.click(screen.getByRole("combobox", { name: "Boarding stop" }));
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    expect(screen.getByRole("combobox", { name: "Boarding stop" }).textContent).toContain("Alpha");
    // One "uncertain" packet, then the next 1 Hz fix is good again.
    act(() => setScenario("gnss-lost"));
    await screen.findByText("GPS signal lost");
    act(() => setScenario("forward"));
    const boarding = await screen.findByRole("combobox", { name: "Boarding stop" });
    expect(boarding.textContent).toContain("Alpha");
  });

  it("keeps 'On board' for a joined passenger after a one-packet blip", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"joined":true}')));
    const user = await openBoarding();
    await chooseStops(user);
    // The bus reaches Alpha, which boards the passenger.
    map.atAlpha = true;
    act(() => setScenario("forward"));
    const onBoard = () => screen.queryByRole("group", { name: "Your trip" })?.textContent ?? "";
    // Precondition: the passenger is on board before the blip.
    await waitFor(() => expect(onBoard()).toContain("On board"));
    act(() => setScenario("gnss-lost"));
    await screen.findByText("GPS signal lost");
    act(() => setScenario("forward"));
    await waitFor(() => expect(onBoard()).toContain("On board"));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  }, 20_000);

  it("withholds boarding during the blip without discarding the card", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"joined":true}')); vi.stubGlobal("fetch", fetchMock);
    const user = await openBoarding();
    await chooseStops(user);
    // The bus reaches Alpha during the blip: boarding waits for tracking to return.
    map.atAlpha = true;
    act(() => setScenario("gnss-lost"));
    await screen.findByText("GPS signal lost");
    expect(screen.getByText("Boarding resumes when live tracking returns.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => setScenario("forward"));
    await waitFor(() => expect(screen.getByRole("group", { name: "Your trip" }).textContent).toContain("On board"));
    expect(fetchMock).toHaveBeenCalledOnce();
  }, 20_000);

  it("keeps an open live chat through a GNSS blip without remounting it", async () => {
    await openChatOnBoard();
    const mountsBefore = chat.mounts;
    act(() => setScenario("gnss-lost"));
    await screen.findByText("GPS signal lost");
    // Chat needs the connection, not a GPS fix.
    expect(screen.getByText("QA chat")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close live chat" })).toBeTruthy();
    act(() => setScenario("forward"));
    await screen.findByText("QA chat");
    expect(chat.mounts).toBe(mountsBefore);
  }, 20_000);

  it.each([["stale", "Live tracking lost"], ["offline", "Tracker offline"]])("keeps an open live chat while the tracker is silent (%s): the ride goes on without it", async (scenario, title) => {
    const user = await openChatOnBoard();
    const mountsBefore = chat.mounts;
    act(() => setScenario(scenario));
    await screen.findByText(title);
    expect(screen.getByText("QA chat")).toBeTruthy();
    expect(chat.mounts).toBe(mountsBefore);
    await user.click(screen.getByRole("button", { name: "Close live chat" }));
    expect(screen.queryByText("QA chat")).toBeNull();
    expect(await screen.findByRole("button", { name: "Open live chat" })).toBeTruthy();
  }, 20_000);

  it("hides chat when the bus leaves the live data and the Back button then really goes back", async () => {
    await openChatOnBoard();
    act(() => setScenario("empty"));
    await screen.findByText("Waiting for live bus data…");
    expect(screen.queryByText("QA chat")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close live chat" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back to home" })).toBeTruthy();
  }, 20_000);
});

// The workspace judges health on a sampled server clock (2 s presence timer).
// A hidden tab throttles that timer while RTDB keeps delivering (field ride,
// 1 Dec 2026, AB N09: "Live tracking lost" beside a "Live" peek).
describe("live health between presence ticks", () => {
  it("judges a fresh fix live even when the presence timer has fallen behind", async () => {
    await openChatOnBoard();
    const mountsBefore = chat.mounts;
    // A throttled or resumed tab: 20 s pass without the 2 s presence timer
    // firing, then the next 1 Hz fix arrives (field ride 1 Dec 2026, AB N09).
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 20_000);
      act(() => setScenario("forward"));
      expect(screen.queryByText("Live tracking lost")).toBeNull();
      expect(screen.queryByText("Boarding resumes when live tracking returns.")).toBeNull();
      expect(screen.getByText("QA chat")).toBeTruthy();
      expect(chat.mounts).toBe(mountsBefore);
    } finally { vi.useRealTimers(); }
  }, 20_000);

  it("re-judges live health as soon as a throttled tab is shown again", async () => {
    await openBoarding();
    expect(screen.queryByText("Live tracking lost")).toBeNull();
    // The tab was hidden for 40 s with no fix and no presence tick.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 40_000);
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(screen.getByText("Live tracking lost")).toBeTruthy();
    } finally { vi.useRealTimers(); }
  }, 20_000);
});
