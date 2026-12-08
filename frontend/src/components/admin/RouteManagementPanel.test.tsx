// @vitest-environment jsdom
import { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RouteManagementPanel from "./RouteManagementPanel";
import { ApiError } from "@/lib/apiClient";
import { hasUnsavedChanges } from "@/lib/unsavedChanges";
const mocks = vi.hoisted(() => ({ save: vi.fn(), newId: vi.fn(), route: {
  id: "qa-route", name: "QA route", color: "#3B82F6", waypoints: [], configVersion: 2,
  stops: [{ id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 }, { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 }],
} }));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes: [mocks.route], loading: false }) }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: { currentUser: { getIdToken: async () => "test-token" } } }));
vi.mock("@/lib/routeSaveClient", () => ({ saveRoute: mocks.save, newRouteSaveId: mocks.newId }));
vi.mock("@vis.gl/react-google-maps", () => ({ Map: ({ children }: { children: ReactNode }) => <div>{children}</div>, AdvancedMarker: () => null, useMap: () => null }));
vi.mock("@/components/maps/DirectionsRoute", () => ({ default: () => null }));
beforeEach(() => { mocks.save.mockReset(); mocks.newId.mockReset().mockReturnValue("qa-save-operation"); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
async function edit() { render(<RouteManagementPanel />); const user = userEvent.setup(); await user.click(screen.getByRole("button", { name: "Edit route QA route" })); return user; }
describe("route card distance", () => {
  const stopsRow = () => screen.getByRole("button", { name: /2 Stops/ }).parentElement!;
  it.each([[0, "2 Stops"], [undefined, "2 Stops"], [12_345, "2 Stops12.3 km"]])("shows distance %s without a stray zero", (distanceMeters, text) => {
    const route = mocks.route as typeof mocks.route & { distanceMeters?: number };
    route.distanceMeters = distanceMeters;
    try {
      render(<RouteManagementPanel />);
      expect(stopsRow().textContent).toBe(text);
    } finally { delete route.distanceMeters; }
  });
});

describe("route editing and operation recovery", () => {
  it("clears predictions immediately for a changed query and ignores a cancelled response", async () => {
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
    let resolveLater!: (response: Response) => void;
    const prediction = { name: "First result", lat: 23, lng: 72 };
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ results: [prediction] })))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveLater = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    await edit(); vi.useFakeTimers();
    const input = screen.getByRole("searchbox", { name: "Search for a stop" });
    fireEvent.change(input, { target: { value: "First" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByRole("button", { name: "First result" })).toBeTruthy();
    fireEvent.change(input, { target: { value: "Second" } });
    expect(screen.queryByRole("button", { name: "First result" })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.change(input, { target: { value: "x" } });
    await act(async () => resolveLater(new Response(JSON.stringify({ results: [{ ...prediction, name: "Late result" }] }))));
    expect(screen.queryByRole("button", { name: "Late result" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { draft: "", commit: "{Enter}" },
    { draft: "   ", commit: "{Enter}" },
    { draft: "", commit: "{Tab}" },
    { draft: "   ", commit: "{Tab}" },
  ])("keeps the previous stop name and explains a blank rename: %j", async ({ draft, commit }) => {
    mocks.save.mockResolvedValue({ saved: true });
    const user = await edit();
    await user.click(screen.getByRole("button", { name: /^Alpha/ }));
    const input = screen.getByRole("textbox", { name: "Rename stop Alpha" });
    await user.clear(input);
    if (draft) await user.type(input, draft);
    await user.keyboard(commit);
    expect(screen.getByRole("alert").textContent).toContain("Stop name cannot be blank");
    expect(screen.getByRole("button", { name: /^Alpha/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Update" }));
    expect(mocks.save.mock.calls[0][2].stops[0].name).toBe("Alpha");
  });

  it("cancels a stop rename with Escape, then allows a fresh rename to commit once", async () => {
    mocks.save.mockResolvedValue({ saved: true });
    const user = await edit();
    await user.click(screen.getByRole("button", { name: /^Alpha/ }));
    await user.clear(screen.getByRole("textbox", { name: "Rename stop Alpha" }));
    await user.type(screen.getByRole("textbox", { name: "Rename stop Alpha" }), "Discard this name");
    await user.keyboard("{Escape}{Tab}");
    expect(screen.queryByRole("textbox", { name: "Rename stop Alpha" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Alpha/ }));
    const input = screen.getByRole("textbox", { name: "Rename stop Alpha" });
    expect((input as HTMLInputElement).value).toBe("Alpha");
    await user.clear(input); await user.type(input, "Saved name{Enter}{Tab}");
    await user.click(screen.getByRole("button", { name: "Update" }));
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.save.mock.calls[0][2].stops[0].name).toBe("Saved name");
    expect(mocks.route.stops[0].name).toBe("Alpha");
  });
  it("provides labels and selection state for route fields and colour controls", async () => {
    const user = await edit();
    expect((screen.getByLabelText("Route ID") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Display Name") as HTMLInputElement).value).toBe("QA route");
    const green = screen.getByRole("button", { name: "Route colour #10B981" });
    await user.click(green); expect(green.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Route colour #3B82F6" }).getAttribute("aria-pressed")).toBe("false");
  });
  it("swaps endpoints and cancels the draft without changing the original route", async () => {
    const user = await edit(); await user.click(screen.getByRole("button", { name: "Swap A & B" }));
    expect(screen.getAllByRole("button", { name: /^(Alpha|Beta)/ }).map(button => button.textContent?.split(/\d/)[0].trim())).toEqual(["Beta", "Alpha"]);
    await user.click(screen.getByRole("button", { name: "Cancel route editing" }));
    await user.click(screen.getByRole("button", { name: "Edit route QA route" }));
    expect(screen.getAllByRole("button", { name: /^(Alpha|Beta)/ }).map(button => button.textContent?.split(/\d/)[0].trim())).toEqual(["Alpha", "Beta"]);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("disables save after removing a stop and never deploys an empty route", async () => {
    const user = await edit(); await user.click(screen.getByRole("button", { name: "Remove stop Beta" }));
    expect((screen.getByRole("button", { name: "Update" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Cancel route editing" }));
    await user.click(screen.getByRole("button", { name: "Add Route" }));
    expect((screen.getByRole("button", { name: "Deploy" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("reconciles a failed save using the same operation ID and expected version", async () => {
    mocks.save.mockRejectedValueOnce(new ApiError("response lost", "NETWORK_TIMEOUT", null, "network", true)).mockResolvedValueOnce({ saved: true });
    const user = await edit(); await user.click(screen.getByRole("button", { name: "Update" }));
    await screen.findByText(/response lost/); await user.click(screen.getByRole("button", { name: "OK" }));
    await user.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByText("Route updated!")).toBeTruthy();
    expect(mocks.newId).toHaveBeenCalledOnce();
    expect(mocks.save.mock.calls.map(call => call[1])).toEqual(["qa-save-operation", "qa-save-operation"]);
    expect(mocks.save.mock.calls[1][2]).toMatchObject({ expectedVersion: 2 });
  });
  it("keeps a newly opened draft open when a cancelled earlier save completes later", async () => {
    let finishSave!: (value: unknown) => void;
    mocks.save.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    const user = await edit();
    await user.click(screen.getByRole("button", { name: "Update" }));
    await user.click(screen.getByRole("button", { name: "Cancel route editing" }));
    await user.click(screen.getByRole("button", { name: "Add Route" }));
    await user.type(screen.getByLabelText("Display Name"), "Unsaved new route");
    await act(async () => { finishSave({ saved: true }); });
    expect((screen.getByLabelText("Display Name") as HTMLInputElement).value).toBe("Unsaved new route");
    expect(screen.getByRole("button", { name: "Deploy" })).toBeTruthy();
  });
  it("cancel never deletes a route", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock); render(<RouteManagementPanel />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete route QA route" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).not.toHaveBeenCalled(); vi.unstubAllGlobals();
  });
  it("closes the delete confirmation when deletion fails so only the error dialog remains", async () => {
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Route is in service" }), { status: 409 })));
    render(<RouteManagementPanel />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete route QA route" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete Route" }));
    const message = await screen.findByText("Failed to delete: Route is in service");
    expect(screen.getAllByRole("dialog")).toEqual([message.closest("[role=dialog]")]);
    expect(screen.queryByText("Delete Route?")).toBeNull();
  });
  it("reports an edited route draft as unsaved until it is cancelled", async () => {
    const user = await edit();
    expect(hasUnsavedChanges()).toBe(false);
    await user.type(screen.getByLabelText("Display Name"), " renamed");
    expect(hasUnsavedChanges()).toBe(true);
    await user.click(screen.getByRole("button", { name: "Cancel route editing" }));
    expect(hasUnsavedChanges()).toBe(false);
  }, 15_000);
});

function encodePolyline(points: { lat: number; lng: number }[]) {
  let prevLat = 0, prevLng = 0, out = "";
  const enc = (v: number) => { let n = v < 0 ? ~(v << 1) : v << 1; let r = ""; while (n >= 0x20) { r += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; } return r + String.fromCharCode(n + 63); };
  for (const p of points) { const lat = Math.round(p.lat * 1e5), lng = Math.round(p.lng * 1e5); out += enc(lat - prevLat) + enc(lng - prevLng); prevLat = lat; prevLng = lng; }
  return out;
}

describe("far stop confirmation", () => {
  const searchBox = () => screen.getByRole("searchbox", { name: "Search for a stop" });
  const addRoute = async () => { render(<RouteManagementPanel />); await userEvent.setup().click(screen.getByRole("button", { name: "Add Route" })); };
  const pick = async (result: { name: string; lat: number; lng: number }) => {
    vi.useFakeTimers();
    fireEvent.change(searchBox(), { target: { value: result.name } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    vi.useRealTimers();
    fireEvent.click(screen.getByRole("button", { name: result.name }));
  };
  const search = async (result: { name: string; lat: number; lng: number }, open: () => Promise<unknown> = edit) => {
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ results: [result] }))));
    await open();
    await pick(result);
  };
  const otherStateGota = { name: "Gota", lat: 21.450065, lng: 81.38943 };

  it("asks for confirmation, with the distance, before adding a place far from the route", async () => {
    await search({ name: "Gota", lat: 15.5, lng: 73.8 });
    expect(screen.getByText(/Gota" is \d+ km from the nearest stop/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Gota/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Add a distant stop/)).toBeNull();
    expect(screen.queryByText("Gota")).toBeNull();
    expect(document.activeElement).toBe(searchBox());
  });

  it("adds the far place after confirmation", async () => {
    await search({ name: "Gota", lat: 15.5, lng: 73.8 });
    fireEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(screen.getByRole("button", { name: /^Gota/ })).toBeTruthy();
  });

  it("rounds the distance up so it never reads as the limit itself", async () => {
    // 25.04 km due south of Alpha, the nearest stop.
    await search({ name: "South edge", lat: 22.7748, lng: 72 });
    expect(screen.getByText(/"South edge" is 26 km from the nearest stop on this route \(more than 25 km\)/)).toBeTruthy();
  });

  it("adds a nearby place without asking", async () => {
    await search({ name: "Nearby", lat: 23.02, lng: 72.02 });
    expect(screen.queryByText(/Add a distant stop/)).toBeNull();
    expect(screen.getByRole("button", { name: /^Nearby/ })).toBeTruthy();
  });

  it("checks the first stop of a new route against the service area", async () => {
    await search(otherStateGota, addRoute);
    expect(screen.getByText(/"Gota" is 925 km from central Ahmedabad, outside the service area \(more than 100 km\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Gota/ })).toBeNull();
    expect(document.activeElement).toBe(searchBox());

    await pick(otherStateGota);
    fireEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: /^Gota/ })).toBeTruthy();
  });

  it("adds a first stop inside the service area without asking", async () => {
    await search({ name: "Gota Circle", lat: 23.1, lng: 72.54 }, addRoute);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: /^Gota Circle/ })).toBeTruthy();
  });
});

describe("off-road stop pins", () => {
  const original = { stops: mocks.route.stops };
  beforeEach(() => {
    const route = mocks.route as typeof mocks.route & { polyline?: string };
    route.stops = [
      { id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 },
      { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.0003 },
    ];
    route.polyline = encodePolyline([{ lat: 23, lng: 72.0005 }, { lat: 23.01, lng: 72.0005 }]);
  });
  afterEach(() => { const route = mocks.route as typeof mocks.route & { polyline?: string }; route.stops = original.stops; delete route.polyline; });

  it("warns in text about pins beyond 40 m, keeps save enabled, and snaps with undo", async () => {
    const user = await edit();
    expect(screen.getByText(/Warning: 51 m off the road \(limit 40 m\)/)).toBeTruthy();
    expect(screen.getByText(/^\d+ m from road$/)).toBeTruthy();
    expect(screen.getByText(/1 stop is more than 40 m off the road/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Update" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Snap stop Alpha to road" }));
    expect(screen.queryByText(/off the road/)).toBeNull();
    expect(screen.getAllByText(/m from road/)).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Undo snap" }));
    expect(screen.getByText(/Warning: 51 m off the road/)).toBeTruthy();
  });

  it("announces the warning with text and an icon, and keeps the snap controls at 44 px", async () => {
    const user = await edit();
    const warning = screen.getAllByRole("status").find(region => /1 stop is more than 40 m off the road/.test(region.textContent ?? ""));
    expect(warning?.querySelector("svg[aria-hidden='true']")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Snap stop Alpha to road" }).className).toMatch(/\bmin-h-11\b/);
    expect(screen.getByRole("button", { name: "Snap all" }).className).toMatch(/\bmin-h-11\b/);
    await user.click(screen.getByRole("button", { name: "Snap all" }));
    expect(screen.getByRole("button", { name: "Undo snap" }).className).toMatch(/\bmin-h-11\b/);
  });

  it("snaps every flagged stop at once", async () => {
    const route = mocks.route as typeof mocks.route & { polyline?: string };
    route.stops[1] = { ...route.stops[1], lng: 72.001 };
    await edit();
    const user = userEvent.setup();
    expect(screen.getByText(/2 stops are more than 40 m off the road/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Snap all" }));
    expect(screen.queryByText(/off the road/)).toBeNull();
  });
});
