// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PassengerMap from "./PassengerMap";
import { routeInRideDirection } from "@/lib/rideDirection";
import { route } from "../../../../e2e/fixtures/state";

const links = vi.hoisted(() => ({ list: [] as { label: string; href: string }[] }));
vi.mock("@/config/university", () => ({ UNIVERSITY_LINKS: links.list, BUILD_VERSION: "", BUILD_DATE: "" }));
vi.mock("@vis.gl/react-google-maps", () => ({
  Map: ({ children }: { children: ReactNode }) => <div aria-label="Map">{children}</div>,
  AdvancedMarker: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useMap: () => ({ panTo: vi.fn(), setZoom: vi.fn(), fitBounds: vi.fn(), getDiv: () => undefined }),
}));
vi.mock("@/lib/liveBusStore", () => ({ subscribeLiveBusesByRoute: (_id: string, listener?: (value: Record<string, unknown>) => void) => { listener?.({}); return vi.fn(); } }));
vi.mock("@/components/maps/DirectionsRoute", () => ({ default: () => null }));
vi.mock("@/hooks/useDynamicRouteGeometries", () => ({ useDynamicRouteGeometries: () => new Map() }));
vi.mock("@/hooks/useSmoothPosition", () => ({ useSmoothPosition: (position: unknown) => position }));

beforeEach(() => {
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: { watchPosition: vi.fn(() => 1), clearWatch: vi.fn() } });
  Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: vi.fn(async () => ({ state: "prompt" })) } });
});
afterEach(() => {
  cleanup();
  links.list.length = 0;
  delete (navigator as unknown as { geolocation?: unknown }).geolocation;
  delete (navigator as unknown as { permissions?: unknown }).permissions;
});

describe("location notice privacy link", () => {
  const open = async () => {
    render(<PassengerMap route={routeInRideDirection(route, "forward")} targetStop={route.stops[1]} />);
    await act(async () => {});
  };

  it("opens the privacy notice in a new tab so the app and its map are not reloaded", async () => {
    links.list.push({ label: "Privacy notice", href: "https://university.example/privacy" });
    await open();
    const link = screen.getByRole("link", { name: /Privacy notice/ });
    expect(link.getAttribute("href")).toBe("https://university.example/privacy");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.textContent).toContain("opens in a new tab");
  });

  it("shows no link while the University has not supplied an address", async () => {
    links.list.push({ label: "Privacy notice", href: "" });
    await open();
    expect(screen.getByRole("button", { name: "Allow location" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Privacy notice/ })).toBeNull();
  });
});
