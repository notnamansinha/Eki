// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RouteCarousel from "./RouteCarousel";
import type { RouteData } from "@/hooks/useRoutes";

const route: RouteData = {
  id: "qa-route", name: "QA route", color: "#3B82F6", duration: "600s", waypoints: [],
  stops: [{ id: "a", name: "Alpha", shortName: "A", lat: 23, lng: 72 }, { id: "b", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 }],
};
afterEach(cleanup);
describe("passenger route-card controls", () => {
  it.each(["forward", "reverse", "pending"] as const)("opens an armed route with %s direction", async (direction) => {
    const select = vi.fn();
    render(<RouteCarousel routes={[route]} selectedRouteId="" onClick={select} getActiveBusesCount={() => 1} getAvailableBusesCount={() => 0} getDirectionState={() => direction} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track QA route" }));
    expect(select).toHaveBeenCalledWith("qa-route");
    if (direction === "pending") expect(screen.getByText("Direction pending")).toBeTruthy();
  });

  it("opens the location preview for a stationary online device before service starts", async () => {
    const select = vi.fn();
    render(<RouteCarousel routes={[route]} selectedRouteId="" onClick={select} getActiveBusesCount={() => 0} getAvailableBusesCount={() => 1} getDirectionState={() => "pending"} />);
    const card = screen.getByRole("button", { name: "Track QA route" });
    expect((card as HTMLButtonElement).disabled).toBe(false);
    await userEvent.setup().click(card);
    expect(select).toHaveBeenCalledWith("qa-route");
    expect(screen.queryByText(/Scheduled:/)).toBeNull();
    expect(screen.getByText("2 stops")).toBeTruthy();
    expect(screen.getByText("10 min route")).toBeTruthy();
  });

  it.each(["600s", "invalid", "0s"])("labels configured duration without inventing a scheduled arrival: %s", duration => {
    render(<RouteCarousel routes={[{ ...route, duration }]} selectedRouteId="" onClick={vi.fn()} getActiveBusesCount={() => 1} getAvailableBusesCount={() => 0} getDirectionState={() => "forward"} />);
    expect(screen.queryByText(/Scheduled:/)).toBeNull();
    expect(screen.getByText(duration === "600s" ? "10 min route" : "Duration pending")).toBeTruthy();
  });

  it("shows the published timetable span instead of the road estimate, and falls back without one", () => {
    const config = { routes: [{ routeId: "qa-route", stopTimes: { a: "18:00", b: "19:07" } }] };
    const props = { routes: [{ ...route, duration: "5760s" }], selectedRouteId: "", onClick: vi.fn(), getActiveBusesCount: () => 1, getAvailableBusesCount: () => 0, getDirectionState: () => "forward" as const };
    const { rerender } = render(<RouteCarousel {...props} passengerRouteConfig={config} />);
    expect(screen.getByText("67 min scheduled")).toBeTruthy();
    expect(screen.queryByText("96 min route")).toBeNull();
    rerender(<RouteCarousel {...props} passengerRouteConfig={{ routes: [{ routeId: "qa-route", stopTimes: {} }] }} />);
    expect(screen.getByText("96 min route")).toBeTruthy();
  });

  it("does not show the forward timetable span for a bus running in reverse", () => {
    // The timetable is published in the route's stored (forward) order only.
    const config = { routes: [{ routeId: "qa-route", stopTimes: { a: "18:00", b: "19:07" } }] };
    const reversible = { ...route, duration: "5760s", reverseDuration: "3000s" };
    const { container } = render(<RouteCarousel routes={[reversible]} selectedRouteId="" onClick={vi.fn()} getActiveBusesCount={() => 1} getAvailableBusesCount={() => 0} getDirectionState={() => "reverse"} passengerRouteConfig={config} />);
    expect(container.querySelector(".pp-route-endpoints")?.textContent).toBe("Beta → Alpha");
    expect(screen.queryByText("67 min scheduled")).toBeNull();
    expect(screen.getByText("50 min route")).toBeTruthy();
  });

  it("hides routes with neither an armed service nor fresh hardware", () => {
    render(<RouteCarousel routes={[route]} selectedRouteId="" onClick={vi.fn()} getActiveBusesCount={() => 0} getAvailableBusesCount={() => 0} getDirectionState={() => "pending"} />);
    expect(screen.getByText("No live routes right now")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
