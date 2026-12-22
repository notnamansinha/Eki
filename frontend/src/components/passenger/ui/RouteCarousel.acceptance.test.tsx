// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RouteCarousel from "./RouteCarousel";
import type { RouteData } from "@/hooks/useRoutes";

const route: RouteData = {
  id: "B", name: "B route", color: "#3B82F6", duration: "600s", waypoints: [],
  stops: [{ id: "a", name: "Alpha", shortName: "A", lat: 23, lng: 72 }, { id: "b", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 }],
};
afterEach(cleanup);

describe("scoped route-card direction acceptance", () => {
  it.each([
    ["unknown", "Open for live status", "View status"],
    ["pending", "Direction pending", "View status"],
    ["forward", "Alpha → Beta", "Track route"],
    ["reverse", "Beta → Alpha", "Track route"],
  ] as const)("labels %s direction accurately and opens the selected route", async (direction, label, action) => {
    const select = vi.fn();
    render(<RouteCarousel routes={[route]} selectedRouteId="" onClick={select} getActiveBusesCount={() => 1} getAvailableBusesCount={() => 0} getDirectionState={() => direction} />);
    const card = screen.getByRole("button", { name: "Track B route" });
    expect(card.textContent?.replace(/\s+/g, " ")).toContain(label);
    expect(card.textContent).toContain(action);
    if (direction !== "pending") expect(screen.queryByText("Direction pending")).toBeNull();
    await userEvent.setup().click(card);
    expect(select).toHaveBeenCalledExactlyOnceWith("B");
  });

  it("updates an unfetched card to the authoritative reverse direction after selection", async () => {
    const select = vi.fn();
    const props = { routes: [route], selectedRouteId: "", onClick: select, getActiveBusesCount: () => 1, getAvailableBusesCount: () => 0 };
    const view = render(<RouteCarousel {...props} getDirectionState={() => "unknown"} />);
    expect(screen.getByText("Open for live status")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Track B route" }).hasAttribute("aria-describedby")).toBe(false);
    await userEvent.setup().click(screen.getByRole("button", { name: "Track B route" }));
    expect(select).toHaveBeenCalledExactlyOnceWith("B");
    view.rerender(<RouteCarousel {...props} selectedRouteId="B" getDirectionState={() => "reverse"} />);
    expect(screen.getByRole("button", { name: "Track B route" }).textContent?.replace(/\s+/g, " ")).toContain("Beta → Alpha");
    // The aria-label replaces the card text, so the Selected chip is the description.
    const describedBy = screen.getByRole("button", { name: "Track B route" }).getAttribute("aria-describedby");
    expect(document.getElementById(describedBy!)?.textContent).toBe("Selected");
    expect(screen.queryByText("Open for live status")).toBeNull();
    expect(screen.queryByText("Direction pending")).toBeNull();
  });

  it("lists a route whose only running bus has gone silent, saying when it was last seen, never as live", async () => {
    const select = vi.fn();
    // 18:01:30 in India.
    const props = { routes: [route], onClick: select, getActiveBusesCount: () => 0, getAvailableBusesCount: () => 0, getDirectionState: () => "unknown" as const,
      getLastSeenAt: () => Date.UTC(2026, 11, 18, 12, 31, 30) };
    const view = render(<RouteCarousel {...props} selectedRouteId="" />);
    const card = screen.getByRole("button", { name: "Track B route" });
    expect(screen.getByText("Tracker offline · last seen 6:01 pm")).toBeTruthy();
    expect(card.textContent).toContain("View status");
    expect(card.textContent).not.toMatch(/Track route|available|service not started|Open for live status/);
    // The card's name replaces its text for a screen reader, so the status is its description.
    const description = () => card.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)?.textContent).join(" ");
    expect(description()).toBe("Tracker offline · last seen 6:01 pm");
    view.rerender(<RouteCarousel {...props} selectedRouteId="B" />);
    expect(description()).toBe("Tracker offline · last seen 6:01 pm Selected");
    await userEvent.setup().click(card);
    expect(select).toHaveBeenCalledExactlyOnceWith("B");
  });

  it("shows the reporting bus when another on the route is silent, and no route without either", () => {
    const props = { routes: [route], selectedRouteId: "", onClick: vi.fn(), getAvailableBusesCount: () => 0, getDirectionState: () => "unknown" as const };
    const view = render(<RouteCarousel {...props} getActiveBusesCount={() => 1} getLastSeenAt={() => Date.now()} />);
    expect(screen.getByText("Open for live status")).toBeTruthy();
    expect(screen.queryByText(/Tracker offline/)).toBeNull();
    view.rerender(<RouteCarousel {...props} getActiveBusesCount={() => 0} getLastSeenAt={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Track B route" })).toBeNull();
    expect(screen.getByText("No live routes right now")).toBeTruthy();
  });

  it("keeps a catalog-only stationary preview visible and navigable without an armed service", async () => {
    const select = vi.fn();
    render(<RouteCarousel routes={[route]} selectedRouteId="" onClick={select} getActiveBusesCount={() => 0} getAvailableBusesCount={() => 1} getDirectionState={() => "unknown"} />);
    expect(screen.getByText("Vehicle available — service not started")).toBeTruthy();
    expect(screen.queryByText("Direction pending")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Track B route" }));
    expect(select).toHaveBeenCalledExactlyOnceWith("B");
  });
});
