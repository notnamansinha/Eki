// @vitest-environment jsdom
// With the real trip dock mounted, GPS loss is announced by one live region, not two (#523 F4).
import { lazy, Suspense, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, configure, render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PassengerWorkspace from "./PassengerWorkspace";
import { setScenario } from "../../../../e2e/fixtures/state";
import type { PassengerMapProps } from "@/components/maps/PassengerMap";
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
vi.mock("@/lib/joinedRideStatus", async () => import("../../../../e2e/fixtures/state"));
vi.mock("@/lib/authState", async () => import("../../../../e2e/fixtures/state"));
vi.mock("next/dynamic", () => ({ default: (loader: () => Promise<{ default: ComponentType<Record<string, unknown>> }>) => {
  const Loaded = lazy(loader);
  return function TestDynamic(props: Record<string, unknown>) { return <Suspense><Loaded {...props} /></Suspense>; };
} }));
vi.mock("@/components/maps/PassengerTrackingMap", () => ({ default: ({ targetStop, announceHealth }: PassengerMapProps) =>
  <div data-testid="tracking-map" data-target={targetStop.id} data-announce-health={String(announceHealth)}>QA map</div> }));
vi.mock("@/components/passenger/AccountTab", () => ({ default: () => <button>QA account control</button> }));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: () => <div>QA chat</div> }));
vi.mock("@/components/shared/FeedbackModal", () => ({ default: () => <div>QA feedback</div> }));

beforeEach(() => {
  setScenario("forward");
  localStorage.clear();
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.example.test");
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: {
    getCurrentPosition: (success: PositionCallback) => success({ coords: { latitude: 23, longitude: 72, accuracy: 10 } } as GeolocationPosition),
    watchPosition: () => 1, clearWatch: () => {},
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); localStorage.clear(); });

describe("GPS loss with the real trip dock (#523 F4)", () => {
  it("is announced by the dock's live line alone, and the map stays quiet", async () => {
    render(<PassengerWorkspace />); const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Track QA route" }));
    await user.click(await screen.findByRole("combobox", { name: "Boarding stop" }));
    await user.click(screen.getByRole("option", { name: "Alpha" }));
    await user.click(screen.getByRole("option", { name: "Beta" }));
    await screen.findByRole("group", { name: "Your trip" });
    act(() => setScenario("gnss-lost"));
    await screen.findByText(/Ride in service · GPS signal lost|Ride armed · awaiting stop 1 · GPS signal lost|Service not started · GPS signal lost/);
    expect(screen.getByTestId("tracking-map").dataset.announceHealth).toBe("false");
    const announcing = screen.getAllByRole("status").filter(region => /GPS signal lost/.test(region.textContent ?? ""));
    expect(announcing).toHaveLength(1);
  });
});
