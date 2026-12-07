// @vitest-environment jsdom
// A passenger's trip and "On board" belong to the ride, not to the screen: they
// survive Back, a look at another route and the way back (field replay sweep,
// 1 Dec 2026). The real From → To bar runs here; data sources are fixtures.
import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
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
vi.mock("@/lib/authState", async () => import("../../../../e2e/fixtures/state"));
// The server still lists the passenger on the ride, boarding Alpha → Beta.
vi.mock("@/lib/joinedRideStatus", () => ({ getJoinedRideStatus: async (sessionId: string) => ({
  sessionId, busId: "qa-bus", routeId: "qa-route", status: "active", boarding: { boardingStopId: "a", alightingStopId: "b" },
}) }));
vi.mock("next/dynamic", () => ({ default: (loader: () => Promise<{ default: ComponentType<Record<string, unknown>> }>) => {
  const Loaded = lazy(loader);
  return function TestDynamic(props: Record<string, unknown>) { return <Suspense><Loaded {...props} /></Suspense>; };
} }));
// The map reports the stops the workspace hands it; a test says when the bus waits at Alpha.
const map = vi.hoisted(() => ({ atAlpha: false, leftAlpha: false }));
vi.mock("@/components/maps/PassengerTrackingMap", () => ({ default: function QaMap(props: PassengerMapProps) {
  const { route, selectedBusKey, onStopEstimatesChange, selectedDestinationStopId, selectedBoardingStopId } = props;
  useEffect(() => {
    if (!route) return;
    onStopEstimatesChange?.(map.atAlpha
      ? { context: stopEstimateContext(route, selectedBusKey), minutes: { b: 3 }, nextStopIndex: 1, atStopIndex: 0 }
      : map.leftAlpha ? { context: stopEstimateContext(route, selectedBusKey), minutes: { b: 3 }, nextStopIndex: 1 }
      : { context: stopEstimateContext(route, selectedBusKey), minutes: { a: 4, b: 8 }, nextStopIndex: 0 });
  });
  return <div data-testid="tracking-map" data-board={selectedBoardingStopId ?? ""} data-dest={selectedDestinationStopId ?? ""}>QA map of {route?.name}</div>;
} }));
vi.mock("@/components/passenger/AccountTab", () => ({ default: () => <button>QA account control</button> }));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: () => <div>QA chat</div> }));
vi.mock("@/components/shared/FeedbackModal", () => ({ default: () => <div>QA feedback</div> }));

let fetchMock: ReturnType<typeof vi.fn>;
let gps: ReturnType<typeof vi.fn>;
beforeEach(() => {
  map.atAlpha = false;
  map.leftAlpha = false;
  setScenario("two-routes");
  localStorage.clear();
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.example.test");
  fetchMock = vi.fn(() => Promise.resolve(new Response('{"joined":true}')));
  vi.stubGlobal("fetch", fetchMock);
  gps = vi.fn((success: PositionCallback) => success({ coords: { latitude: 23, longitude: 72, accuracy: 10 } } as GeolocationPosition));
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: gps,
    watchPosition: () => 1, clearWatch: () => {},
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); localStorage.clear(); });

const dock = () => document.querySelector("[data-tracking-dock]")?.textContent ?? "";
const hidden = (name: string) => (document.querySelector(`input[name="${name}"]`) as HTMLInputElement | null)?.value;
const shownMap = () => screen.getByTestId("tracking-map").dataset;
const settle = () => new Promise(resolve => setTimeout(resolve, 100));
async function track(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: `Track ${name}` }));
  await screen.findByText(`QA map of ${name}`);
}
async function chooseAlphaToBeta(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("combobox", { name: "Boarding stop" }));
  await user.click(await screen.findByRole("option", { name: "Alpha" }));
  await user.click(await screen.findByRole("option", { name: "Beta" }));
}

describe("a passenger's trip across routes", () => {
  it("brings back the bar's stops and the map's when the same route is opened again", async () => {
    render(<PassengerWorkspace />); const user = userEvent.setup();
    await track(user, "QA route");
    await chooseAlphaToBeta(user);
    await screen.findByRole("group", { name: "Your trip" });
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await track(user, "QA route");
    await settle();
    expect({ from: hidden("boarding-stop"), to: hidden("destination-station"), ...shownMap() })
      .toMatchObject({ from: "a", to: "b", board: "a", dest: "b" });
    expect(fetchMock).not.toHaveBeenCalled();
  }, 20_000);

  it("keeps a joined passenger on board after they look at another route and come back", async () => {
    render(<PassengerWorkspace />); const user = userEvent.setup();
    await track(user, "QA route");
    await chooseAlphaToBeta(user);
    // The bus reaches Alpha, which boards the passenger.
    map.atAlpha = true;
    setScenario("two-routes");
    await waitFor(() => expect(dock()).toContain("On board"));
    expect(fetchMock).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await track(user, "QA route B");
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await track(user, "QA route");
    await settle();
    expect(dock()).toContain("On board");
    expect({ from: hidden("boarding-stop"), to: hidden("destination-station"), ...shownMap() })
      .toMatchObject({ from: "a", to: "b", board: "a", dest: "b" });
    // Nothing is sent again, so there is no second location check.
    expect(fetchMock).toHaveBeenCalledOnce();
  }, 20_000);

  // Review of the field replay fixes: the bar's memory of what it sent went
  // with the bar, so a restored trip was checked again at the same stage.
  it("does not check a refused passenger again at the same stage after they look at another route and come back", async () => {
    // The bus has left Alpha for Beta, and the passenger is too far away.
    map.leftAlpha = true;
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{"error":"You must be near the bus to board."}', { status: 403 })));
    render(<PassengerWorkspace />); const user = userEvent.setup();
    await track(user, "QA route");
    await chooseAlphaToBeta(user);
    await screen.findByRole("alert");
    expect(fetchMock).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await track(user, "QA route B");
    await user.click(screen.getByRole("button", { name: "Back to home" }));
    await track(user, "QA route");
    await settle();
    expect({ from: hidden("boarding-stop"), to: hidden("destination-station") }).toMatchObject({ from: "a", to: "b" });
    expect(gps).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  }, 20_000);
});
