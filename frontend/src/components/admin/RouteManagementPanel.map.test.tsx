// @vitest-environment jsdom
import { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RouteManagementPanel from "./RouteManagementPanel";

const sdk = vi.hoisted(() => ({
  save: vi.fn(), preview: vi.fn(), token: vi.fn(), stop: vi.fn(),
  point: { lat: 23, lng: 72 },
  route: {
    id: "qa-route", name: "QA route", color: "#3B82F6", waypoints: [], configVersion: 2,
    polyline: "stored-geometry",
    stops: [{ id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 }, { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 }],
  },
}));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes: [sdk.route], loading: false }) }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: { currentUser: { getIdToken: sdk.token } } }));
vi.mock("@/lib/routeSaveClient", () => ({ saveRoute: sdk.save, newRouteSaveId: () => "qa-map-save" }));
vi.mock("@vis.gl/react-google-maps", () => ({
  Map: ({ children, onClick }: { children: ReactNode; onClick: (event: unknown) => void }) => <div>
    <button onClick={() => onClick({ detail: { latLng: { ...sdk.point } }, stop: sdk.stop })}>Synthetic map point</button>
    {children}
  </div>,
  AdvancedMarker: ({ title, onDragEnd }: { title: string; onDragEnd: (event: unknown) => void }) =>
    <button onClick={() => onDragEnd({ latLng: { lat: () => sdk.point.lat, lng: () => sdk.point.lng } })}>{title}</button>,
  useMap: () => null,
}));
vi.mock("@/components/maps/DirectionsRoute", () => ({ default: (props: unknown) => { sdk.preview(props); return null; } }));

beforeEach(() => {
  vi.clearAllMocks(); sdk.point = { lat: 23, lng: 72 };
  sdk.save.mockResolvedValue({ saved: true }); sdk.token.mockResolvedValue("test-token");
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
async function create() {
  render(<RouteManagementPanel />); const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Add Route" }));
  await user.type(screen.getByLabelText("Display Name"), "Map QA route");
  return user;
}
async function pick(user: ReturnType<typeof userEvent.setup>, lat: number, lng: number) {
  sdk.point = { lat, lng };
  await user.click(screen.getByRole("button", { name: "Pick on Map" }));
  await user.click(screen.getByRole("button", { name: "Synthetic map point" }));
}

describe("route editor map and place interaction contracts", { timeout: 15_000 }, () => {
  it("requires armed map picking, resets the picker, and saves selected and dragged coordinates", async () => {
    const user = await create();
    await user.click(screen.getByRole("button", { name: "Synthetic map point" }));
    expect(screen.queryByRole("button", { name: /^Map stop A/ })).toBeNull();
    await pick(user, 23, 72); await pick(user, 23.01, 72.01);
    expect(screen.getByRole("button", { name: "Pick on Map" })).toBeTruthy();
    sdk.point = { lat: 23.02, lng: 72.02 };
    await user.click(screen.getByRole("button", { name: "Drag to move stop A" }));
    await user.click(screen.getByRole("button", { name: "Deploy" }));
    expect(await screen.findByText("Route deployed!")).toBeTruthy();
    expect(sdk.token).toHaveBeenCalledWith(true);
    expect(sdk.save).toHaveBeenCalledWith("route-map-qa-route", "qa-map-save", expect.objectContaining({
      mode: "create", expectedVersion: 0,
      stops: [expect.objectContaining({ name: "Map stop A", lat: 23.02, lng: 72.02 }), expect.objectContaining({ name: "Map stop B", lat: 23.01, lng: 72.01 })],
    }), "test-token");
    expect(sdk.stop).toHaveBeenCalledTimes(2);
  });

  it("preserves a manually chosen route ID while renaming and reordering map stops", async () => {
    const user = await create();
    await user.clear(screen.getByLabelText("Route ID")); await user.type(screen.getByLabelText("Route ID"), "qa-custom-route");
    await user.type(screen.getByLabelText("Display Name"), " renamed");
    await pick(user, 23, 72); await pick(user, 23.01, 72.01);
    await user.click(screen.getByRole("button", { name: /^Map stop A/ }));
    const rename = screen.getByLabelText("Rename stop Map stop A");
    await user.clear(rename); await user.type(rename, "  Renamed stop  "); await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Move stop Renamed stop down" }));
    await user.click(screen.getByRole("button", { name: "Deploy" }));
    await screen.findByText("Route deployed!");
    expect(sdk.save.mock.calls[0][0]).toBe("qa-custom-route");
    expect(sdk.save.mock.calls[0][2].stops.map((stop: { name: string }) => stop.name)).toEqual(["Map stop B", "Renamed stop"]);
  });

  it("invalidates stored geometry on a pin move and retains edit version and stable stop IDs", async () => {
    render(<RouteManagementPanel />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit route QA route" }));
    expect(sdk.preview.mock.lastCall?.[0]).toMatchObject({ polyline: "stored-geometry" });
    sdk.point = { lat: 23.03, lng: 72.03 };
    await user.click(screen.getByRole("button", { name: "Drag to move stop B" }));
    expect(sdk.preview.mock.lastCall?.[0]).toMatchObject({ polyline: undefined });
    await user.click(screen.getByRole("button", { name: "Update" })); await screen.findByText("Route updated!");
    expect(sdk.save.mock.calls[0][2]).toMatchObject({ mode: "edit", expectedVersion: 2, stops: [
      { id: "alpha", lat: 23, lng: 72 }, { id: "beta", lat: 23.03, lng: 72.03 },
    ] });
  });

  it("uses authenticated Places results with their coordinates, and keeps map picking available after denial", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: "Permission denied" }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ name: "Provider stop", address: "QA address", lat: 23.04, lng: 72.04 }] })));
    vi.stubGlobal("fetch", fetchMock);
    const user = await create(); const search = screen.getByRole("searchbox", { name: "Search for a stop" });
    await user.type(search, "deny");
    await screen.findByRole("alert"); expect(screen.getByRole("button", { name: "Pick on Map" })).toBeTruthy();
    await user.clear(search); await user.type(search, "allowed");
    await user.click(await screen.findByRole("button", { name: /Provider stop/ }));
    expect((search as HTMLInputElement).value).toBe("");
    await pick(user, 23.05, 72.05); await user.click(screen.getByRole("button", { name: "Deploy" }));
    await screen.findByText("Route deployed!");
    expect(fetchMock.mock.calls[1][0]).toContain("/api/places/search?q=allowed");
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get("Authorization")).toBe("Bearer test-token");
    expect(sdk.save.mock.calls[0][2].stops[0]).toMatchObject({ name: "Provider stop", lat: 23.04, lng: 72.04 });
  });

  it("biases place search to the stops' centre and does not search again for a move that keeps the sent centre", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ results: [{ name: "Gota", address: "Ahmedabad", lat: 23.1, lng: 72.5 }] })));
    vi.stubGlobal("fetch", fetchMock);
    const user = await create();
    await pick(user, 23.1, 72.1); await pick(user, 23.2, 72.2);
    await user.type(screen.getByRole("searchbox", { name: "Search for a stop" }), "Gota");
    await screen.findByRole("button", { name: /Gota/ });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/api/places/search?q=Gota&lat=23.15&lng=72.15");
    // A 0.001 degree drag moves the centre to 23.1505, still sent as 23.15.
    sdk.point = { lat: 23.101, lng: 72.1 };
    await user.click(screen.getByRole("button", { name: "Drag to move stop A" }));
    await new Promise(resolve => setTimeout(resolve, 450));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a null place search body as unavailable instead of a raw script error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("null", { status: 200 })));
    const user = await create();
    await user.type(screen.getByRole("searchbox", { name: "Search for a stop" }), "null body");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Place search is temporarily unavailable.");
    expect(screen.queryByText(/No matching places/)).toBeNull();
  });
});

function encodePolyline(points: { lat: number; lng: number }[]) {
  let prevLat = 0, prevLng = 0, out = "";
  const enc = (v: number) => { let n = v < 0 ? ~(v << 1) : v << 1; let r = ""; while (n >= 0x20) { r += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; } return r + String.fromCharCode(n + 63); };
  for (const p of points) { const lat = Math.round(p.lat * 1e5), lng = Math.round(p.lng * 1e5); out += enc(lat - prevLat) + enc(lng - prevLng); prevLat = lat; prevLng = lng; }
  return out;
}

describe("off-road check against the saved road line", { timeout: 15_000 }, () => {
  const original = { stops: sdk.route.stops, polyline: sdk.route.polyline };
  beforeEach(() => {
    // Alpha is 51 m off the saved line; Beta sits on it.
    sdk.route.stops = [
      { id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 },
      { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.0005 },
    ];
    sdk.route.polyline = encodePolyline([{ lat: 23, lng: 72.0005 }, { lat: 23.01, lng: 72.0005 }]);
  });
  afterEach(() => { sdk.route.stops = original.stops; sdk.route.polyline = original.polyline; });
  async function edit() {
    render(<RouteManagementPanel />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit route QA route" }));
    expect(screen.getByText(/1 stop is more than 40 m off the road/)).toBeTruthy();
    return user;
  }

  it("does not flag or snap a stop moved to another road since the line was computed", async () => {
    const user = await edit();
    sdk.point = { lat: 23.01, lng: 72.004 };
    await user.click(screen.getByRole("button", { name: "Drag to move stop B" }));
    expect(screen.getByText(/1 stop is more than 40 m off the road/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Snap stop Beta to road" })).toBeNull();
    expect(screen.getByText("Not checked against the road yet")).toBeTruthy();
    expect(screen.getByText(/1 new or moved stop is not checked against the road\. Save the route and edit it again to check it\./)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Snap all" }));
    await user.click(screen.getByRole("button", { name: "Update" })); await screen.findByText("Route updated!");
    const [alpha, beta] = sdk.save.mock.calls[0][2].stops;
    expect(alpha.lng).toBeCloseTo(72.0005, 6);
    expect(beta).toMatchObject({ id: "beta", lat: 23.01, lng: 72.004 });
  });

  it("does not flag or snap a stop added since the line was computed", async () => {
    const user = await edit();
    sdk.point = { lat: 23.005, lng: 72.003 };
    await user.click(screen.getByRole("button", { name: "Pick on Map" }));
    await user.click(screen.getByRole("button", { name: "Synthetic map point" }));
    expect(screen.getByRole("button", { name: /^Map stop C/ })).toBeTruthy();
    expect(screen.queryByText(/2 stops are more than 40 m off the road/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Snap stop Map stop C to road" })).toBeNull();
    expect(screen.getByText(/1 new or moved stop is not checked against the road/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Snap all" }));
    await user.click(screen.getByRole("button", { name: "Update" })); await screen.findByText("Route updated!");
    expect(sdk.save.mock.calls[0][2].stops[2]).toMatchObject({ name: "Map stop C", lat: 23.005, lng: 72.003 });
  });

  it("does not let Undo snap discard a pin dragged after the snap", async () => {
    const user = await edit();
    await user.click(screen.getByRole("button", { name: "Snap stop Alpha to road" }));
    sdk.point = { lat: 23.002, lng: 72.001 };
    await user.click(screen.getByRole("button", { name: "Drag to move stop A" }));
    await user.click(screen.getByRole("button", { name: /Undo snap/ }));
    await user.click(screen.getByRole("button", { name: "Update" })); await screen.findByText("Route updated!");
    expect(sdk.save.mock.calls[0][2].stops[0]).toMatchObject({ id: "alpha", lat: 23.002, lng: 72.001 });
  });

  it("Undo snap restores a snapped pin that was not moved again", async () => {
    const user = await edit();
    await user.click(screen.getByRole("button", { name: "Snap stop Alpha to road" }));
    await user.click(screen.getByRole("button", { name: /Undo snap/ }));
    expect(screen.getByText(/1 stop is more than 40 m off the road/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Update" })); await screen.findByText("Route updated!");
    expect(sdk.save.mock.calls[0][2].stops[0]).toMatchObject({ id: "alpha", lat: 23, lng: 72 });
  });
});
