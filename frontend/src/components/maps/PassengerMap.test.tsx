// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import PassengerMap from "./PassengerMap";
import { StopProjectionCache } from "@/lib/busEta";
import { VehicleSpeedHistory, VehicleSpeedSmoother } from "@/lib/vehicleEtaSpeed";
import { stopEstimateLabel } from "@/lib/passengerStopEstimates";
import { routeInRideDirection } from "@/lib/rideDirection";
import { LIVE_DELAYED_MS, SIGNAL_LOST_MS } from "@/lib/liveBusFreshness";
import { route, fixtureBus } from "../../../../e2e/fixtures/state";
const state = vi.hoisted(() => ({
  geometries: new Map(), snapshot: {} as Record<string, unknown>, listener: undefined as undefined | ((value: Record<string, unknown>) => void),
  onReadError: undefined as undefined | ((error: Error) => void),
  unsubscribe: vi.fn(), arrivals: vi.fn(), realSmoother: false, carryLeadMs: 0, panTo: vi.fn(), setZoom: vi.fn(), fitBounds: vi.fn(),
  markerRenders: new Map<string, number>(),
}));
const map = { panTo: state.panTo, setZoom: state.setZoom, fitBounds: state.fitBounds, getDiv: vi.fn<() => HTMLElement | undefined>(), getTilt: vi.fn<() => number>(() => 0), getHeading: vi.fn<() => number>(() => 0), getZoom: vi.fn<() => number | undefined>() };
vi.mock("@vis.gl/react-google-maps", () => ({
  Map: ({ children }: { children: ReactNode }) => <div aria-label="Map">{children}</div>,
  AdvancedMarker: ({ children, position, anchorLeft, anchorTop }: { children: ReactNode; position: unknown; anchorLeft?: string; anchorTop?: string }) => {
    const key = JSON.stringify(position);
    state.markerRenders.set(key, (state.markerRenders.get(key) ?? 0) + 1);
    return <div data-marker={key} data-anchor={JSON.stringify([anchorLeft, anchorTop])}>{children}</div>;
  },
  useMap: () => map,
}));
vi.mock("@/lib/liveBusStore", () => ({ subscribeLiveBusesByRoute: (_routeId: string, listener: typeof state.listener, onReadError?: typeof state.onReadError) => {
  state.listener = listener; state.onReadError = onReadError; listener?.(state.snapshot); return state.unsubscribe;
} }));
vi.mock("@/components/maps/DirectionsRoute", () => ({ default: ({ nextStopIndices, firstStopIndex, hideRemaining, highlightRange }: ComponentProps<typeof import("./DirectionsRoute").default>) => <div data-testid="road" data-next={JSON.stringify(nextStopIndices)} data-first={firstStopIndex} data-hide-remaining={String(Boolean(hideRemaining))} data-highlight={highlightRange && JSON.stringify(highlightRange)}>Configured road geometry</div> }));
vi.mock("@/hooks/useDynamicRouteGeometries", () => ({ useDynamicRouteGeometries: () => state.geometries }));
// Animation has its own real RAF suite; this test isolates map/session routing.
vi.mock("@/hooks/useSmoothPosition", () => ({ useSmoothPosition: (position: unknown) => position }));
// The speed-smoothing gate has its own unit suite and one integration test
// below; elsewhere it passes the bus speed through so ETA tests stay focused.
// The carry-forward is real; carryLeadMs moves its output earlier on demand.
vi.mock("@/lib/vehicleEtaSpeed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/vehicleEtaSpeed")>();
  return { ...actual, VehicleSpeedSmoother: class {
    private real = new actual.VehicleSpeedSmoother();
    private kmh = 0;
    update(at: number, kmh: number, now: number) { this.kmh = kmh; return state.realSmoother ? this.real.update(at, kmh, now) : kmh; }
    priceKmh(plannedKmh: number) { return state.realSmoother ? this.real.priceKmh(plannedKmh) : this.kmh; }
  }, EtaCarryForward: class extends actual.EtaCarryForward {
    apply(...args: Parameters<InstanceType<typeof actual.EtaCarryForward>["apply"]>) {
      return Object.fromEntries(Object.entries(super.apply(...args)).map(([id, at]) => [id, at - state.carryLeadMs]));
    }
  } };
});
vi.mock("@/lib/busEta", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/busEta")>()),
  busStopArrivalTimestamps: state.arrivals,
}));
beforeEach(() => {
  vi.clearAllMocks(); state.listener = undefined; state.onReadError = undefined; state.geometries.clear(); state.realSmoother = false; state.carryLeadMs = 0;
  map.getDiv.mockReturnValue(undefined); map.getTilt.mockReturnValue(0); map.getHeading.mockReturnValue(0); map.getZoom.mockReturnValue(undefined);
  state.markerRenders.clear();
  state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 0 } };
  state.arrivals.mockReturnValue({ b: Date.now() + 60_000 });
});

describe("published passenger stop progress", () => {
  it.each([true,false])("restores route overview after a manual drag with bus=%s", async hasBus => {
    state.snapshot = hasBus ? {bus:fixtureBus("forward")} : {};
    render(<PassengerMap route={routeInRideDirection(route,"forward")} targetStop={route.stops[1]} preview />);
    const before=state.fitBounds.mock.calls.length;
    fireEvent.pointerDown(screen.getByLabelText("Map"));
    await userEvent.setup().click(screen.getByRole("button",{name:"Show route overview"}));
    expect(state.fitBounds.mock.calls.length).toBeGreaterThan(before);
    expect(state.fitBounds).toHaveBeenLastCalledWith({north:23.01,south:23,east:72.01,west:72},expect.any(Object));
  });
  it("refits the open overview when the route path changes, but not for an identical rebuilt path", () => {
    state.snapshot = {};
    const view = render(<PassengerMap route={routeInRideDirection(route,"forward")} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenLastCalledWith({north:23.01,south:23,east:72.01,west:72},expect.any(Object));
    const fitted = state.fitBounds.mock.calls.length;
    view.rerender(<PassengerMap route={routeInRideDirection({ ...route, stops: route.stops.map(stop => ({ ...stop })) },"forward")} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenCalledTimes(fitted);
    const moved = { ...route, stops: [route.stops[0], { ...route.stops[1], lat: 23.02, lng: 72.03 }] };
    view.rerender(<PassengerMap route={routeInRideDirection(moved,"forward")} targetStop={moved.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenLastCalledWith({north:23.02,south:23,east:72.03,west:72},expect.any(Object));
  });
  it("keeps following the bus when a stop is inspected, unlike a manual drag", () => {
    const bus = fixtureBus("forward");
    state.snapshot = { bus };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Show stop Beta" }));
    fireEvent.touchStart(screen.getByRole("button", { name: "Show stop Beta" }));
    act(() => state.listener?.({ bus: { ...bus, lat: 23.004, seq: 2, timestamp: Date.now() } }));
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: 23.004, lng: bus.lng });
    fireEvent.pointerDown(screen.getByLabelText("Map").parentElement!);
    act(() => state.listener?.({ bus: { ...bus, lat: 23.006, seq: 3, timestamp: Date.now() } }));
    expect(state.panTo).not.toHaveBeenCalledWith({ lat: 23.006, lng: bus.lng });
  });
  it("pans once per meaningful bus move, not for a repeated or sub-2m fix while following (#674)", () => {
    const bus = fixtureBus("forward");
    state.snapshot = { bus };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    act(() => state.listener?.({ bus: { ...bus, lat: 23.004, seq: 2, timestamp: Date.now() } }));
    const pans = state.panTo.mock.calls.length;
    act(() => state.listener?.({ bus: { ...bus, lat: 23.004, seq: 3, timestamp: Date.now() } }));
    act(() => state.listener?.({ bus: { ...bus, lat: 23.004005, seq: 4, timestamp: Date.now() } }));
    expect(state.panTo).toHaveBeenCalledTimes(pans);
    act(() => state.listener?.({ bus: { ...bus, lat: 23.005, seq: 5, timestamp: Date.now() } }));
    expect(state.panTo).toHaveBeenCalledTimes(pans + 1);
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: 23.005, lng: bus.lng });
  });
  it("pans back to a stopped bus on Center on bus after the route overview (#674 follow-up)", async () => {
    const bus = fixtureBus("forward");
    state.snapshot = { bus };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: bus.lat, lng: bus.lng });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show route overview" }));
    expect(state.fitBounds).toHaveBeenCalled();
    // The bus stays put (a sub-2 m fix) while the overview is open.
    act(() => state.listener?.({ bus: { ...bus, lat: bus.lat + 0.000005, seq: 2, timestamp: Date.now() } }));
    const pans = state.panTo.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Center on bus" }));
    expect(state.panTo).toHaveBeenCalledTimes(pans + 1);
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: bus.lat + 0.000005, lng: bus.lng });
    expect(state.setZoom).toHaveBeenLastCalledWith(16);
    // The zoom lands on the bus: the pan comes before it, after the overview fit.
    expect(state.panTo.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(state.fitBounds.mock.invocationCallOrder.at(-1)!);
    expect(state.panTo.mock.invocationCallOrder.at(-1)!).toBeLessThan(state.setZoom.mock.invocationCallOrder.at(-1)!);
    // Following again keeps #674: a repeated fix does not re-pan.
    act(() => state.listener?.({ bus: { ...bus, lat: bus.lat + 0.000005, seq: 3, timestamp: Date.now() } }));
    expect(state.panTo).toHaveBeenCalledTimes(pans + 1);
  });
  it("ends a burst of overview / Center on bus taps on the bus at zoom 16, with no fit after it", () => {
    const bus = fixtureBus("forward");
    state.snapshot = { bus };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    for (let i = 0; i < 5; i++) {
      fireEvent.click(screen.getByRole("button", { name: "Show route overview" }));
      fireEvent.click(screen.getByRole("button", { name: "Center on bus" }));
    }
    const last = (spy: typeof state.panTo) => spy.mock.invocationCallOrder.at(-1) ?? -1;
    expect(state.fitBounds).toHaveBeenCalledTimes(5);
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: bus.lat, lng: bus.lng });
    expect(state.setZoom).toHaveBeenLastCalledWith(16);
    expect(last(state.fitBounds)).toBeLessThan(last(state.panTo));
    expect(last(state.panTo)).toBeLessThan(last(state.setZoom));
  });
  it("fits nothing until the route has a point, and pads a zero-size map with finite, non-negative insets", () => {
    state.snapshot = {};
    const shell=document.createElement("div"),frame=document.createElement("div"),viewport=document.createElement("div"),sheet=document.createElement("div"),dock=document.createElement("div");
    shell.setAttribute("data-passenger-tracking","");frame.setAttribute("data-passenger-map","");sheet.setAttribute("data-map-sheet","");dock.setAttribute("data-tracking-dock","");
    frame.append(viewport,sheet);shell.append(frame,dock);
    const zero = () => ({top:0,bottom:0,left:0,right:0,width:0,height:0,x:0,y:0,toJSON:()=>({})});
    viewport.getBoundingClientRect=zero; sheet.getBoundingClientRect=zero;
    dock.getBoundingClientRect=()=>({top:-40,bottom:120,left:0,right:0,width:0,height:160,x:0,y:-40,toJSON:()=>({})});
    map.getDiv.mockReturnValue(viewport);
    const empty = { ...route, stops: [] as typeof route.stops };
    const view = render(<PassengerMap route={routeInRideDirection(empty, "forward")} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).not.toHaveBeenCalled();
    view.rerender(<PassengerMap route={routeInRideDirection(route, "forward")} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenCalledOnce();
    const padding = state.fitBounds.mock.lastCall?.[1] as Record<string, number>;
    for (const inset of Object.values(padding)) { expect(Number.isFinite(inset)).toBe(true); expect(inset).toBeGreaterThanOrEqual(0); }
    expect(padding.bottom).toBe(0);
  });
  it.each([true, false])("fits above the measured bottom sheet rather than a fixed inset with bus=%s", hasBus => {
    if (!hasBus) state.snapshot = {};
    const frame=document.createElement("div"), viewport=document.createElement("div"),sheet=document.createElement("div");
    frame.setAttribute("data-passenger-map","");sheet.setAttribute("data-map-sheet","");frame.append(viewport,sheet);
    viewport.getBoundingClientRect=()=>({top:0,bottom:600,left:0,right:360,width:360,height:600,x:0,y:0,toJSON:()=>({})});
    sheet.getBoundingClientRect=()=>({top:400,bottom:700,left:0,right:360,width:360,height:300,x:0,y:400,toJSON:()=>({})});
    map.getDiv.mockReturnValue(viewport);
    render(<PassengerMap route={routeInRideDirection(route,"forward")} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenLastCalledWith(expect.any(Object),expect.objectContaining({bottom:224}));
  });
  it("follow mode centres the bus in the area not covered by the sheet and dock (#673)", () => {
    const frame=document.createElement("div"),viewport=document.createElement("div"),sheet=document.createElement("div");
    frame.setAttribute("data-passenger-map","");sheet.setAttribute("data-map-sheet","");frame.append(viewport,sheet);
    viewport.getBoundingClientRect=()=>({top:0,bottom:600,left:0,right:360,width:360,height:600,x:0,y:0,toJSON:()=>({})});
    sheet.getBoundingClientRect=()=>({top:400,bottom:700,left:0,right:360,width:360,height:300,x:0,y:400,toJSON:()=>({})});
    map.getDiv.mockReturnValue(viewport);
    const bus = fixtureBus("forward");
    state.snapshot = { bus };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    act(() => state.listener?.({ bus: { ...bus, seq: 9, timestamp: Date.now() } }));
    const centre = state.panTo.mock.lastCall?.[0];
    // Bottom inset 224 > top inset 32, so the camera centre sits south of the bus.
    expect(centre.lat).toBeLessThan(bus.lat);
    expect(centre.lng).toBeCloseTo(bus.lng, 9);
  });
  // A 360 x 600 map with the sheet from y 400: the chrome leaves x 24..336 (SIDE_INSET on both
  // sides, as this frame has no map buttons) and y 32..376 (top inset 32, bottom 600 - 400 + 24).
  const freeArea = { left: 24, right: 336, top: 32, bottom: 376 };
  /** The bus heads for stop B of the fixture route (1.4 km north-east), or for B moved to `nextStop`. */
  const measuredFollow = (nextStop?: { lat: number; lng: number }) => {
    const frame=document.createElement("div"),viewport=document.createElement("div"),sheet=document.createElement("div");
    frame.setAttribute("data-passenger-map","");sheet.setAttribute("data-map-sheet","");frame.append(viewport,sheet);
    viewport.getBoundingClientRect=()=>({top:0,bottom:600,left:0,right:360,width:360,height:600,x:0,y:0,toJSON:()=>({})});
    sheet.getBoundingClientRect=()=>({top:400,bottom:700,left:0,right:360,width:360,height:300,x:0,y:400,toJSON:()=>({})});
    map.getDiv.mockReturnValue(viewport);
    const stops = nextStop ? [directed.stops[0], { ...directed.stops[1], ...nextStop }] : directed.stops;
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    state.snapshot = { bus };
    render(<PassengerMap route={{ ...directed, stops }} targetStop={stops[1]} />);
    return { bus, next: stops[1] };
  };
  /** Screen pixel of a point under the last panTo centre at `zoom` (heading 0), by Google's Web Mercator maths. */
  const onScreen = (point: { lat: number; lng: number }, zoom: number) => {
    const world = (p: { lat: number; lng: number }) => {
      const scale = 256 * 2 ** zoom, sin = Math.sin((p.lat * Math.PI) / 180);
      return { x: ((p.lng + 180) / 360) * scale, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale };
    };
    const p = world(point), c = world(state.panTo.mock.lastCall?.[0]);
    return { x: 180 + p.x - c.x, y: 300 + p.y - c.y };
  };
  /** The 44 px bus glyph (or a stop dot) lies wholly in the area the chrome leaves free. */
  const expectClearOfChrome = (p: { x: number; y: number }) => {
    expect(p.x - 22).toBeGreaterThanOrEqual(freeArea.left); expect(p.x + 22).toBeLessThanOrEqual(freeArea.right);
    expect(p.y - 22).toBeGreaterThanOrEqual(freeArea.top); expect(p.y + 22).toBeLessThanOrEqual(freeArea.bottom);
  };
  const east = (m: number) => ({ lat: 23, lng: 72 + m / (111_320 * Math.cos((23 * Math.PI) / 180)) });
  it.each([
    ["600 m east", east(600), 15],
    ["1.4 km north-east (stop B)", undefined, 14.5],
  ])("follow mode frames the bus with a next stop %s, both clear of the chrome (#673)", (_name, nextStop, zoom) => {
    const { bus, next } = measuredFollow(nextStop);
    expect(state.setZoom).toHaveBeenLastCalledWith(zoom);
    expectClearOfChrome(onScreen(bus, zoom));
    expectClearOfChrome(onScreen(next, zoom));
  });
  it.each([
    ["2 km east", east(2000)],
    ["5 km north", { lat: 23 + 5000 / 110_574, lng: 72 }],
  ])("follow mode keeps the bus on screen at zoom 16 when the next stop is %s, too far to frame with it (#673)", (_name, nextStop) => {
    const { bus } = measuredFollow(nextStop);
    expect(state.setZoom).toHaveBeenLastCalledWith(16);
    const at = onScreen(bus, 16);
    expectClearOfChrome(at);
    // The bus alone, in the middle of the free area.
    expect(at.x).toBeCloseTo((freeArea.left + freeArea.right) / 2, 6);
    expect(at.y).toBeCloseTo((freeArea.top + freeArea.bottom) / 2, 6);
  });
  it("follow mode leaves a wheel zoom alone while the next stop is too far to frame (#673)", () => {
    const { bus } = measuredFollow(east(2000));
    expect(state.setZoom).toHaveBeenLastCalledWith(16);
    map.getZoom.mockReturnValue(15);
    const zooms = state.setZoom.mock.calls.length, pans = state.panTo.mock.calls.length;
    const moved = { ...bus, lng: bus.lng + 0.0002, seq: 2, timestamp: Date.now() };
    act(() => state.listener?.({ bus: moved }));
    expect(state.panTo).toHaveBeenCalledTimes(pans + 1);
    expect(state.setZoom).toHaveBeenCalledTimes(zooms);
    expectClearOfChrome(onScreen(moved, 15));
  });
  it("follow mode does not shift a tilted map (#673)", () => {
    map.getTilt.mockReturnValue(45);
    const { bus } = measuredFollow();
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: bus.lat, lng: bus.lng });
  });
  it("follow mode rotates the shift with the map heading (#673)", () => {
    map.getHeading.mockReturnValue(180);
    const { bus } = measuredFollow();
    // South is up the screen, so the covered bottom edge is north: the camera sits north of the bus.
    expect(state.panTo.mock.lastCall?.[0].lat).toBeGreaterThan(bus.lat);
  });
  it("pads the fit above the From/To dock when it rises higher than the sheet (#673)", () => {
    state.snapshot = {};
    const shell=document.createElement("div"),frame=document.createElement("div"),viewport=document.createElement("div"),sheet=document.createElement("div"),dock=document.createElement("div");
    shell.setAttribute("data-passenger-tracking","");frame.setAttribute("data-passenger-map","");sheet.setAttribute("data-map-sheet","");dock.setAttribute("data-tracking-dock","");
    frame.append(viewport,sheet);shell.append(frame,dock);
    viewport.getBoundingClientRect=()=>({top:0,bottom:600,left:0,right:360,width:360,height:600,x:0,y:0,toJSON:()=>({})});
    sheet.getBoundingClientRect=()=>({top:500,bottom:700,left:0,right:360,width:360,height:200,x:0,y:500,toJSON:()=>({})});
    dock.getBoundingClientRect=()=>({top:380,bottom:560,left:0,right:360,width:360,height:180,x:0,y:380,toJSON:()=>({})});
    map.getDiv.mockReturnValue(viewport);
    render(<PassengerMap route={routeInRideDirection(route,"forward")} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenLastCalledWith(expect.any(Object),expect.objectContaining({bottom:244}));
  });
  it.each([true, false])("does not move the camera when the header height changes (chat button toggling) with preview=%s", preview => {
    if (preview) state.snapshot = {};
    const observers: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} });
    try {
      const shell = document.createElement("div");
      shell.setAttribute("data-passenger-tracking", "");
      const header = document.createElement("div");
      header.setAttribute("data-tracking-controls", "");
      let headerBottom = 60;
      header.getBoundingClientRect = () => ({ top: 0, bottom: headerBottom, left: 0, right: 360, width: 360, height: headerBottom, x: 0, y: 0, toJSON: () => ({}) });
      const host = document.createElement("div");
      shell.append(header, host);
      document.body.append(shell);
      render(<PassengerMap route={routeInRideDirection(route, "forward")} targetStop={route.stops[1]} preview={preview} />, { container: host });
      const camera = () => [state.fitBounds, state.panTo, state.setZoom].map(spy => spy.mock.calls.length);
      const before = camera();
      expect(preview ? before[0] : before[1]).toBeGreaterThan(0);
      for (const bottom of [4, 60]) {
        headerBottom = bottom;
        act(() => observers.forEach(cb => cb()));
        expect(camera()).toEqual(before);
      }
      shell.remove();
    } finally { vi.unstubAllGlobals(); }
  });
  it("reveals an ordinary stop label on selection rather than crowding the overview", async () => {
    const dense={...route,stops:[route.stops[0],{id:"middle",name:"Middle district",shortName:"Middle district",lat:23.005,lng:72.005},route.stops[1]]};
    const view=render(<PassengerMap route={routeInRideDirection(dense,"forward")} targetStop={dense.stops[2]} />);
    const marker=view.container.querySelector('[data-marker=\'{"lat":23.005,"lng":72.005}\']') as HTMLElement;
    expect(within(marker).queryByText("Middle district")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button",{name:"Show stop Middle district"}));
    expect(within(marker).getByText("Middle district")).toBeTruthy();
  });
  it("includes both the configured route and an off-route bus in overview", () => {
    state.snapshot={bus:{...fixtureBus(null),lat:24,lng:73}};
    render(<PassengerMap route={routeInRideDirection(route,"forward")} targetStop={route.stops[1]} preview />);
    const bounds=state.fitBounds.mock.lastCall?.[0];
    expect(bounds).toEqual({ north: 24, south: 23, east: 73, west: 72 });
  });
  it("reprojects identical bus coordinates and heading onto the authoritative itinerary visit", () => {
    const a = { id: "a", name: "A", shortName: "A", lat: 23, lng: 72 };
    const b = { id: "b", name: "B", shortName: "B", lat: 23.001, lng: 72 };
    const d = { id: "d", name: "D", shortName: "D", lat: 23, lng: 72.001 };
    const again = { ...b, id: "again", name: "B again" };
    const end = { id: "end", name: "End", shortName: "End", lat: 23.002, lng: 72 };
    const loop = { ...route, stops: [a, b, d, again, end],
      polyline: "_ekkC_omvLgE??gEfE??fEgE?gE?", polylineQuality: "HIGH_QUALITY" as const };
    const bus = { ...fixtureBus("forward"), lat: 23.0005, lng: 72, heading: 0, currentStopIndex: 1 };
    state.snapshot = { bus };
    render(<PassengerMap route={{ ...routeInRideDirection(loop, "forward"), polylineQuality: "HIGH_QUALITY" }} targetStop={end} />);
    const first = state.arrivals.mock.lastCall?.[0].busPathPosition;
    expect(first).toBeGreaterThan(50);
    act(() => state.listener?.({ bus: { ...bus, currentStopIndex: 3 } }));
    const later = state.arrivals.mock.lastCall?.[0].busPathPosition;
    expect(later - first).toBeGreaterThan(400);
    // An authoritative correction can move the itinerary back; never keep
    // the later visit merely because its point and heading are unchanged.
    act(() => state.listener?.({ bus: { ...bus, currentStopIndex: 1 } }));
    expect(state.arrivals.mock.lastCall?.[0].busPathPosition).toBeCloseTo(first, 4);
  });
  it("keeps computable fleet arrivals when another bus's reroute geometry is unavailable", () => {
    state.snapshot = { first: { ...fixtureBus("forward"), currentStopIndex: 1 },
      second: { ...fixtureBus("forward", "second-session", "second-bus"), currentStopIndex: 1, routeSource: "dynamic-reroute", routeVersion: 2 } };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: { b: 1 }, unavailable: undefined }));
  });
  it("publishes ETA, authoritative passage and delayed state to the destination picker", async () => {
    vi.useFakeTimers();
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    state.snapshot = { bus };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: { b: 1 }, nextStopIndex: 1, unavailable: undefined }));
    expect(screen.getByRole("button", { name: "Show stop Alpha — passed" })).toBeTruthy();
    // The deadline clock flips at the threshold itself, not at the next 15 s tick.
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGNAL_LOST_MS + 50); });
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: {}, unavailable: "Live tracking lost" }));
    expect(screen.getByTitle("qa-bus — last known location")).toBeTruthy();
    act(() => state.listener?.({ bus: { ...bus, timestamp: Date.now(), backendReceivedAt: Date.now() } }));
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ unavailable: undefined }));
  });
  it("shows an ETA on opening, at the route's planned speed until the vehicle speed is stable (#666, 14 Dec ride)", async () => {
    vi.useFakeTimers();
    state.realSmoother = true;
    const { busStopArrivalTimestamps } = await vi.importActual<typeof import("@/lib/busEta")>("@/lib/busEta");
    state.arrivals.mockImplementation(busStopArrivalTimestamps);
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1, speed: 40 };
    const fix = (n: number) => ({ bus: { ...bus, seq: n, timestamp: Date.now(), backendReceivedAt: Date.now() } });
    state.snapshot = fix(0);
    const changed = vi.fn();
    // Planned at 30 km/h (30 km in an hour); the bus reports 40 km/h.
    render(<PassengerMap route={{ ...directed, distanceMeters: 30_000, duration: "3600s" }} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    // A fresh open has no speed history: the ETA shows at once, priced at the plan, not at one momentary fix.
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 30 }));
    for (const n of [1, 2]) { act(() => { vi.advanceTimersByTime(15_000); }); act(() => state.listener?.(fix(n))); }
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 30 }));
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    // 4 moving fixes over 45 s: the stable vehicle speed, faster than the plan, takes over at once.
    act(() => { vi.advanceTimersByTime(15_000); });
    act(() => state.listener?.(fix(3)));
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 40 }));
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    state.realSmoother = false;
  });
  it("prices at the plan, never the swinging mean, when an expiring sample moves the smoothed speed more than 20% (#738 review)", async () => {
    vi.useFakeTimers();
    state.realSmoother = true;
    const { busStopArrivalTimestamps } = await vi.importActual<typeof import("@/lib/busEta")>("@/lib/busEta");
    state.arrivals.mockImplementation(busStopArrivalTimestamps);
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    let seq = 0;
    const fix = (speed: number) => ({ bus: { ...bus, speed, seq: ++seq, timestamp: Date.now(), backendReceivedAt: Date.now() } });
    state.snapshot = fix(30);
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    const next = (ms: number, speed: number) => { act(() => { vi.advanceTimersByTime(ms); }); act(() => state.listener?.(fix(speed))); };
    for (let i = 0; i < 3; i++) next(15_000, 30); // 30 km/h at 0, 15, 30 and 45 s
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 30 }));
    // An uplink stall: no fix for 106 s after a moving one, so the bus counts as moving
    // throughout. At 151 s the 0 s sample expires: the mean is 37.5 km/h, 25% above 30.
    // That is not stable, so the trip is priced at the plan (this route has no distance:
    // the 25 km/h floor) until it is.
    next(106_000, 60);
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 25 }));
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    expect(changed.mock.lastCall?.[0].unavailable).toBeUndefined();
    state.realSmoother = false;
  });
  it("keeps the ETA while the bus waits at a light for longer than the speed window (14 Dec 2026 ride)", async () => {
    vi.useFakeTimers();
    state.realSmoother = true;
    const { busStopArrivalTimestamps } = await vi.importActual<typeof import("@/lib/busEta")>("@/lib/busEta");
    state.arrivals.mockImplementation(busStopArrivalTimestamps);
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    let seq = 0;
    const fix = (speed: number) => ({ bus: { ...bus, speed, seq: ++seq, timestamp: Date.now(), backendReceivedAt: Date.now() } });
    state.snapshot = fix(30);
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    const next = (ms: number, speed: number) => { act(() => { vi.advanceTimersByTime(ms); }); act(() => state.listener?.(fix(speed))); };
    for (let i = 0; i < 3; i++) next(15_000, 30);
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    next(15_000, 0);
    const shown = changed.mock.lastCall?.[0].minutes.b;
    expect(shown).toBeGreaterThan(0);
    // Four minutes in a queue, reporting all along: the ETA stays, and does not count down.
    for (let i = 1; i < 16; i++) {
      next(15_000, 0);
      expect(changed.mock.lastCall?.[0].minutes.b, `${(i + 1) * 15} s at the light`).toBe(shown);
    }
    state.realSmoother = false;
  });
  it("keeps a ride's speed history when the passenger opens the map again", async () => {
    vi.useFakeTimers();
    state.realSmoother = true;
    const { busStopArrivalTimestamps } = await vi.importActual<typeof import("@/lib/busEta")>("@/lib/busEta");
    state.arrivals.mockImplementation(busStopArrivalTimestamps);
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    let seq = 0;
    const fix = () => (state.snapshot = { bus: { ...bus, speed: 30, seq: ++seq, timestamp: Date.now(), backendReceivedAt: Date.now() } });
    const speedHistory = new VehicleSpeedHistory(() => new VehicleSpeedSmoother());
    fix();
    const first = vi.fn();
    const view = render(<PassengerMap route={directed} targetStop={route.stops[1]} speedHistory={speedHistory} onStopEstimatesChange={first} />);
    for (let i = 0; i < 3; i++) { act(() => { vi.advanceTimersByTime(15_000); }); act(() => state.listener?.(fix())); }
    expect(first.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    view.unmount();
    // The passenger looks at another tab for 20 s, then opens the map again.
    act(() => { vi.advanceTimersByTime(20_000); });
    fix();
    const reopened = vi.fn();
    const again = render(<PassengerMap route={directed} targetStop={route.stops[1]} speedHistory={speedHistory} onStopEstimatesChange={reopened} />);
    expect(reopened.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 30 }));
    again.unmount();
    // A map without the shared history starts again, at the plan (here the 25 km/h floor).
    const fresh = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={fresh} />);
    expect(fresh.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    expect(state.arrivals).toHaveBeenLastCalledWith(expect.objectContaining({ speedKmh: 25 }));
    state.realSmoother = false;
  });
  it("keeps the bus's smoothed speed, and so its ETA, when the route is edited mid-ride", async () => {
    vi.useFakeTimers();
    state.realSmoother = true;
    const { busStopArrivalTimestamps } = await vi.importActual<typeof import("@/lib/busEta")>("@/lib/busEta");
    state.arrivals.mockImplementation(busStopArrivalTimestamps);
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    let seq = 0;
    // The latest fix is also what a re-subscription delivers.
    const fix = () => (state.snapshot = { bus: { ...bus, speed: 30, seq: ++seq, timestamp: Date.now(), backendReceivedAt: Date.now() } });
    fix();
    const changed = vi.fn();
    const view = render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    for (let i = 0; i < 3; i++) { act(() => { vi.advanceTimersByTime(15_000); }); act(() => state.listener?.(fix())); }
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    // An admin saves the route (a new configVersion): the bus's speed history is unchanged.
    view.rerender(<PassengerMap route={{ ...directed, configVersion: 2 }} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(changed.mock.lastCall?.[0].minutes.b).toBeGreaterThan(0);
    state.realSmoother = false;
  });
  it("tells boarding which stops the bus is a minute or less from or at before its speed is stable (#666)", async () => {
    vi.useFakeTimers();
    state.realSmoother = true;
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1, speed: 40 };
    const away = (ms: number) => state.arrivals.mockImplementation(({ now }: { now: number }) => ({ b: now + ms }));
    const fix = (seq: number) => act(() => state.listener?.({ bus: { ...bus, seq, timestamp: Date.now(), backendReceivedAt: Date.now() } }));
    away(90_000);
    state.snapshot = { bus };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    // Two minutes out (rounded up), priced at the plan: nothing for boarding yet.
    expect(changed.mock.lastCall?.[0]).toMatchObject({ minutes: { b: 2 }, unavailable: undefined });
    expect(changed.mock.lastCall?.[0].withinMinuteStopIds).toBeUndefined();
    away(45_000); fix(2);
    expect(changed.mock.lastCall?.[0]).toMatchObject({ minutes: { b: 1 }, withinMinuteStopIds: ["b"] });
    expect(changed.mock.lastCall?.[0].arrivingStopIds).toBeUndefined();
    away(0); fix(3);
    expect(changed.mock.lastCall?.[0]).toMatchObject({ minutes: { b: 0 }, withinMinuteStopIds: ["b"], arrivingStopIds: ["b"] });
    // A bus whose tracking is lost tells boarding nothing.
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGNAL_LOST_MS + 50); });
    expect(changed.mock.lastCall?.[0]).toMatchObject({ unavailable: "Live tracking lost" });
    expect(changed.mock.lastCall?.[0].minutes).toEqual({});
    expect(changed.mock.lastCall?.[0].withinMinuteStopIds).toBeUndefined();
    expect(changed.mock.lastCall?.[0].arrivingStopIds).toBeUndefined();
    state.realSmoother = false;
  });
  it("tells boarding from the estimate itself, not from the carried label (#666)", () => {
    state.arrivals.mockImplementation(({ now }: { now: number }) => ({ b: now + 90_000 }));
    state.carryLeadMs = 60_000;
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 1, speed: 40 } };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    // The carried label says 1 min; the estimate is 90 s (2 min) away, so boarding hears nothing yet.
    expect(changed.mock.lastCall?.[0]).toMatchObject({ minutes: { b: 1 } });
    expect(changed.mock.lastCall?.[0].withinMinuteStopIds).toBeUndefined();
    expect(changed.mock.lastCall?.[0].arrivingStopIds).toBeUndefined();
  });
  it("drops a bus's carried ETAs over a tracking gap and while it is skipped (#666)", async () => {
    vi.useFakeTimers();
    let away = 8 * 60_000;
    state.arrivals.mockImplementation(({ now }: { now: number }) => ({ b: now + away }));
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1, speed: 40 };
    let seq = 1;
    const fix = (extra: object = {}) => act(() => state.listener?.({ bus: { ...bus, seq: ++seq, timestamp: Date.now(), backendReceivedAt: Date.now(), ...extra } }));
    const shown = () => changed.mock.lastCall?.[0].minutes.b;
    state.snapshot = { bus };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(shown()).toBe(8);
    // A one-minute wobble is carried: still 8, not 9.
    act(() => { vi.advanceTimersByTime(1_000); }); away = 8 * 60_000 + 30_000; fix();
    expect(shown()).toBe(8);
    // 100 s with no fixes (delayed, then lost), then back at 30 km/h, 8 min away: 8, not the old ceiling's 7.
    await act(async () => { await vi.advanceTimersByTimeAsync(100_000); });
    away = 8 * 60_000 - 10_000; fix({ speed: 30 });
    expect(shown()).toBe(8);
    // Skipped for one fix (no published stop index): the next fix starts afresh, so a 30 s rise shows.
    act(() => { vi.advanceTimersByTime(1_000); }); fix({ speed: 30, currentStopIndex: undefined });
    act(() => { vi.advanceTimersByTime(1_000); }); away = 8 * 60_000 + 30_000; fix({ speed: 30 });
    expect(shown()).toBe(9);
  });
  it("keeps the live ETA responsive: the admin's Live Ops delay does not shift it", async () => {
    vi.useFakeTimers();
    const { busStopArrivalTimestamps } = await vi.importActual<typeof import("@/lib/busEta")>("@/lib/busEta");
    state.arrivals.mockImplementation(busStopArrivalTimestamps);
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1, speed: 30 };
    state.snapshot = { bus };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    const responsive = changed.mock.lastCall?.[0].minutes;
    expect(responsive.b).toBeGreaterThan(0);
    act(() => state.listener?.({ bus: { ...bus, delayMinutes: 30, seq: 2 } }));
    expect(changed.mock.lastCall?.[0].minutes).toEqual(responsive);
  });
  it.each([{ automaticServicePaused: true }, { automaticServiceState: "paused" }])("withholds stop ETAs while automatic service is paused (%j) and restores them on resume", paused => {
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    state.snapshot = { bus: { ...bus, ...paused } };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: {}, unavailable: "Tracking paused" }));
    act(() => state.listener?.({ bus }));
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: { b: 1 }, unavailable: undefined }));
  });
  it("renders one accessible bus glyph with no duplicate status or passenger-location marker", () => {
    const view = render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    const marker = screen.getByTitle(/^qa-bus(?: —.*)?$/);
    expect(marker.getAttribute("role")).toBe("img");
    expect(marker.querySelectorAll(".lucide-bus-front")).toHaveLength(1);
    expect(view.container.querySelectorAll("[data-marker]")).toHaveLength(route.stops.length + 1);
    view.unmount();
  });
  // The user's request (15 Dec 2026): Eki no longer takes the passenger's location, so the
  // map neither offers a walking time nor asks about or watches the device location.
  it.each(["granted", "prompt", "denied"] as const)("never asks for location or shows a walking time (permission %s)", async (permission) => {
    const watchPosition = vi.fn(() => 1);
    const getCurrentPosition = vi.fn();
    const query = vi.fn(async () => ({ state: permission }));
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { watchPosition, getCurrentPosition, clearWatch: vi.fn() } });
    Object.defineProperty(navigator, "permissions", { configurable: true, value: { query } });
    try {
      const view = render(<PassengerMap route={directed} targetStop={route.stops[1]} selectedDestinationStopId={route.stops[1].id} />);
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Allow location" })).toBeNull();
      expect(screen.queryByText(/walking time|min walk|Your location/i)).toBeNull();
      expect(watchPosition).not.toHaveBeenCalled();
      expect(getCurrentPosition).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      delete (navigator as unknown as { geolocation?: unknown }).geolocation;
      delete (navigator as unknown as { permissions?: unknown }).permissions;
    }
  });
  it("marks stop markers by state for the theme instead of inline colours", () => {
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 1 } };
    const view = render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    const dots = [...view.container.querySelectorAll<HTMLElement>(".pp-stop-dot")];
    expect(dots).toHaveLength(route.stops.length);
    expect(dots[0].dataset.state).toBe("passed");
    expect(dots.slice(1).every(dot => dot.dataset.state !== "passed")).toBe(true);
    expect(dots.every(dot => !dot.style.background)).toBe(true);
  });
  it("distinguishes a camera fallback from an explicitly selected or cleared destination", async () => {
    const props = { route: directed, targetStop: route.stops[1], preview: true };
    const view = render(<PassengerMap {...props} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Configured route" }));
    expect(screen.queryByText("Selected stop")).toBeNull();
    expect(screen.getAllByText("Route endpoint")).toHaveLength(2);
    view.rerender(<PassengerMap {...props} selectedDestinationStopId="b" />);
    expect(screen.getByText("Selected stop").parentElement?.parentElement?.textContent).toContain("Beta");
    view.rerender(<PassengerMap {...props} selectedDestinationStopId="" />);
    expect(screen.queryByText("Selected stop")).toBeNull();
    expect(screen.getAllByText("Route endpoint")).toHaveLength(2);
  });
  const stops = ["Alpha", "Beta", "Gamma", "Delta"].map((name, index) => ({
    id: name.toLowerCase(), name, shortName: name[0], lat: 23 + index * 0.01, lng: 72 + index * 0.01,
  }));
  const tripRoute = { ...route, stops };
  const road = { polyline: "_ekkC_omvLo}@o}@o}@o}@o}@o}@", polylineQuality: "HIGH_QUALITY" as const };
  // The peek also names the next stop; rows are the timeline's own entries.
  const row = (name: string) => screen.getAllByText(name).find(node => node.closest(".pp-stop-row"))!.parentElement!.parentElement!;
  const next = () => screen.queryByText("Next stop")?.parentElement?.textContent;
  const openTimeline = () => userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));

  it.each(["forward", "reverse"] as const)("keeps timeline, labels, ETA and active leg on published progress in %s travel", async direction => {
    const directedRoute = { ...routeInRideDirection(tripRoute, direction), ...road };
    const downstream = directedRoute.stops[2];
    const bus = { ...fixtureBus(direction), lat: downstream.lat + 25 / 111_320, lng: downstream.lng, currentStopIndex: 1 };
    state.snapshot = { bus };
    const view = render(<PassengerMap route={directedRoute} targetStop={directedRoute.stops[3]} />);
    await openTimeline();
    const expected = directedRoute.stops[1];
    expect(next()).toContain(expected.name);
    expect(row(expected.name).getAttribute("data-passed")).toBe("false");
    const marker = view.container.querySelector(`[data-marker='${JSON.stringify({ lat: expected.lat, lng: expected.lng })}']`);
    expect((marker?.firstElementChild as HTMLElement).style.opacity).not.toBe("0.6");
    expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[1]");
    expect(state.arrivals.mock.lastCall?.[0].remainingStops.map((stop: { id: string }) => stop.id)).toEqual(directedRoute.stops.slice(1).map(stop => stop.id));
    // A repeated snapshot and more fixes inside/outside the old hysteresis
    // must not borrow downstream proximity as proof of ordered arrival.
    for (const offset of [25, 24, 50, 25]) {
      act(() => state.listener?.({ bus: { ...bus, lat: downstream.lat + offset / 111_320, seq: offset } }));
      expect(next()).toContain(expected.name);
      expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[1]");
    }
    act(() => state.listener?.({ bus: { ...bus, currentStopIndex: 2, seq: 100 } }));
    expect(next()).toContain(downstream.name);
    expect(row(expected.name).getAttribute("data-passed")).toBe("true");
    expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[2]");
    expect(state.arrivals.mock.lastCall?.[0].remainingStops.map((stop: { id: string }) => stop.id)).toEqual(directedRoute.stops.slice(2).map(stop => stop.id));
  });

  it("accepts a corrected index and clears it when progress disappears or a session changes", async () => {
    const directedRoute = { ...routeInRideDirection(tripRoute, "forward"), ...road };
    const bus = { ...fixtureBus("forward"), lat: stops[1].lat, lng: stops[1].lng, currentStopIndex: 2 };
    state.snapshot = { bus };
    render(<PassengerMap route={directedRoute} targetStop={stops[3]} />);
    await openTimeline();
    expect(next()).toContain("Gamma");
    act(() => state.listener?.({ bus: { ...bus, currentStopIndex: 1 } }));
    expect(next()).toContain("Beta");
    const etaCalls = state.arrivals.mock.calls.length;
    act(() => state.listener?.({ bus: { ...bus, currentStopIndex: undefined } }));
    expect(next()).toBeUndefined();
    expect(state.arrivals).toHaveBeenCalledTimes(etaCalls);
    expect(screen.getByText("Stop progress unavailable.")).toBeTruthy();
    expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[]");
    for (const stop of stops) expect(row(stop.name).getAttribute("data-passed")).toBe("false");
    state.arrivals.mockClear();
    act(() => state.listener?.({ bus: { ...bus, sessionId: "replacement-session", currentStopIndex: undefined } }));
    expect(next()).toBeUndefined();
    expect(state.arrivals).not.toHaveBeenCalled();
  });

  it("does not skip nearby stops or a colocated terminus before published departure", async () => {
    const loopStops = [stops[0], { ...stops[1], lat: stops[0].lat + 20 / 111_320, lng: stops[0].lng }, stops[2], { ...stops[3], lat: stops[0].lat, lng: stops[0].lng }];
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 0, tripState: "pre_departure" } };
    render(<PassengerMap route={{ ...routeInRideDirection({ ...tripRoute, stops: loopStops }, "forward"), ...road }} targetStop={loopStops[3]} />);
    await openTimeline();
    expect(next()).toContain("Alpha");
    for (const stop of stops) expect(row(stop.name).getAttribute("data-passed")).toBe("false");
    expect(state.arrivals.mock.lastCall?.[0].remainingStops.map((stop: { id: string }) => stop.id)).toEqual(loopStops.map(stop => stop.id));
    expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[0]");
  });

  it("uses only the replacement session's progress on reverse turnaround and removal", async () => {
    const bus = { ...fixtureBus("forward"), currentStopIndex: 3 };
    state.snapshot = { bus };
    const view = render(<PassengerMap route={{ ...routeInRideDirection(tripRoute, "forward"), ...road }} targetStop={stops[3]} selectedBusKey="session:qa-session" />);
    await openTimeline(); expect(next()).toContain("Delta");
    state.snapshot = { bus: { ...bus, sessionId: "reverse-session", direction: "reverse", currentStopIndex: 0, tripState: "pre_departure" } };
    view.rerender(<PassengerMap route={{ ...routeInRideDirection(tripRoute, "reverse"), ...road }} targetStop={stops[0]} selectedBusKey="session:reverse-session" />);
    await openTimeline(); expect(next()).toContain("Delta");
    for (const stop of stops) expect(row(stop.name).getAttribute("data-passed")).toBe("false");
    act(() => state.listener?.({}));
    expect(next()).toBeUndefined();
    expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[]");
  });

  it.each([undefined, "2", -1, 1.5, 4, Number.MAX_SAFE_INTEGER])("does not infer stop progress or ETA from an invalid published index %s", async currentStopIndex => {
    state.snapshot = { bus: { ...fixtureBus("forward"), ...stops[2], currentStopIndex } };
    render(<PassengerMap route={{ ...routeInRideDirection(tripRoute, "forward"), ...road }} targetStop={stops[3]} />);
    await openTimeline();
    expect(next()).toBeUndefined();
    for (const stop of stops) expect(row(stop.name).getAttribute("data-passed")).toBe("false");
    expect(state.arrivals).not.toHaveBeenCalled();
    expect(screen.getByTestId("road").getAttribute("data-next")).toBe("[]");
  });

  it("keeps each bus's ETA progress and dynamic leg separate from fleet timeline progress", async () => {
    state.snapshot = {
      first: { ...fixtureBus("forward"), currentStopIndex: 1 },
      second: { ...fixtureBus("forward", "second-session", "second-bus"), currentStopIndex: 2, routeSource: "dynamic-reroute", routeVersion: 2 },
    };
    state.geometries.set("second-bus", { ...road, firstStopIndex: 2 });
    const directedRoute = { ...routeInRideDirection(tripRoute, "forward"), ...road };
    const view = render(<PassengerMap route={directedRoute} targetStop={stops[3]} />);
    await openTimeline();
    expect(next()).toBeUndefined();
    for (const stop of stops) expect(row(stop.name).getAttribute("data-passed")).toBe("false");
    expect(screen.getAllByTestId("road").map(node => node.getAttribute("data-next"))).toEqual(["[1]", "[2]"]);
    expect(screen.getAllByTestId("road")[0].getAttribute("data-hide-remaining")).toBe("false");
    expect(state.arrivals.mock.calls.map(call => call[0].remainingStops[0].id)).toEqual(expect.arrayContaining([stops[1].id, stops[2].id]));
    view.rerender(<PassengerMap route={directedRoute} targetStop={stops[3]} selectedBusKey="session:second-session" />);
    await openTimeline();
    expect(next()).toContain("Gamma");
    expect(screen.getAllByTestId("road").map(node => node.getAttribute("data-next"))).toEqual(["[]", "[2]"]);
    expect(screen.getAllByTestId("road")[0].getAttribute("data-hide-remaining")).toBe("true");
  });

  it("gives no ETA for a stop a reroute left out because the bus had passed it (#659)", () => {
    // The reducer still waits at Beta (index 1); the bus's line starts at Gamma (index 2).
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 1, routeSource: "dynamic-reroute", routeVersion: 2 } };
    state.geometries.set("qa-bus", { ...road, firstStopIndex: 2 });
    render(<PassengerMap route={{ ...routeInRideDirection(tripRoute, "forward"), ...road }} targetStop={stops[3]} />);
    expect(state.arrivals).toHaveBeenCalled();
    for (const [call] of state.arrivals.mock.calls) {
      expect(call.remainingStops.map((stop: { id: string }) => stop.id)).toEqual(["gamma", "delta"]);
    }
  });

  it.each(["forward", "reverse"] as const)("highlights the road only for a From to To trip that runs onward in %s travel (#675)", direction => {
    state.snapshot = {};
    const directedRoute = { ...routeInRideDirection(tripRoute, direction), ...road };
    const ids = directedRoute.stops.map(stop => stop.id);
    const props = { route: directedRoute, targetStop: directedRoute.stops[3], preview: true };
    const highlight = () => screen.getAllByTestId("road")[0].getAttribute("data-highlight");
    const view = render(<PassengerMap {...props} />);
    expect(highlight()).toBeNull();
    view.rerender(<PassengerMap {...props} selectedBoardingStopId={ids[1]} />);
    expect(highlight()).toBeNull();
    view.rerender(<PassengerMap {...props} selectedDestinationStopId={ids[3]} />);
    expect(highlight()).toBeNull();
    // Indices are in travel order, so the same ids give different ranges per direction.
    view.rerender(<PassengerMap {...props} selectedBoardingStopId={ids[1]} selectedDestinationStopId={ids[3]} />);
    expect(JSON.parse(highlight()!)).toEqual({ from: 1, to: 3 });
    view.rerender(<PassengerMap {...props} selectedBoardingStopId={ids[0]} selectedDestinationStopId={ids[1]} />);
    expect(JSON.parse(highlight()!)).toEqual({ from: 0, to: 1 });
    // To before From, the same stop twice, or a stop not on this route: no highlight.
    view.rerender(<PassengerMap {...props} selectedBoardingStopId={ids[3]} selectedDestinationStopId={ids[1]} />);
    expect(highlight()).toBeNull();
    view.rerender(<PassengerMap {...props} selectedBoardingStopId={ids[2]} selectedDestinationStopId={ids[2]} />);
    expect(highlight()).toBeNull();
    view.rerender(<PassengerMap {...props} selectedBoardingStopId="elsewhere" selectedDestinationStopId={ids[3]} />);
    expect(highlight()).toBeNull();
  });

  it("keeps a configured preview separate from cached dynamic geometry and live progress", () => {
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 2, routeSource: "dynamic-reroute", routeVersion: 2 } };
    state.geometries.set("qa-bus", { ...road, firstStopIndex: 1 });
    render(<PassengerMap route={{ ...routeInRideDirection(tripRoute, "forward"), ...road }} targetStop={stops[3]} preview />);
    expect(screen.getAllByTestId("road")).toHaveLength(1);
    expect(screen.getByTestId("road").getAttribute("data-next")).toBeNull();
    expect(state.arrivals).not.toHaveBeenCalled();
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
const directed = { ...routeInRideDirection(route, "forward"), polyline: "_ekkC_omvLo}@o}@", polylineQuality: "HIGH_QUALITY" as const };
describe("passenger map device and ride contexts", () => {
  it("shows a live-data failure and clears it after a recovered snapshot", () => {
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    act(() => state.onReadError?.(new Error("permission denied")));
    expect(screen.getByRole("alert").textContent).toContain("Live bus updates are unavailable");
    act(() => state.listener?.(state.snapshot));
    expect(screen.queryByText(/Live bus updates are unavailable/)).toBeNull();
  });
  // NEW-6, 14 Dec 2026 ride: a returning tab read "reload to retry" while its socket reopened.
  it("leaves a reconnect inside its grace to the page banner, not 'reload to retry'", () => {
    const { rerender } = render(<PassengerMap route={directed} targetStop={route.stops[1]} liveUpdatesAvailable={false} liveUpdatesReconnecting />);
    expect(screen.queryByText(/Live bus updates are unavailable/)).toBeNull();
    rerender(<PassengerMap route={directed} targetStop={route.stops[1]} liveUpdatesAvailable={false} />);
    expect(screen.getByRole("alert").textContent).toContain("Check your connection and reload to retry.");
    rerender(<PassengerMap route={directed} targetStop={route.stops[1]} liveUpdatesAvailable={false} liveUpdatesReconnecting />);
    act(() => state.onReadError?.(new Error("permission denied")));
    expect(screen.getByRole("alert").textContent).toContain("Live bus updates are unavailable");
  });
  it("does not render an unchanged bus marker on another bus's tick", () => {
    const first = fixtureBus("forward");
    const second = { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), lat: 23.005, lng: 72.005 };
    state.snapshot = { first, second };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    expect(screen.getByTitle(/^qa-bus(?: —.*)?$/).closest("[data-marker]")?.getAttribute("data-anchor")).toBe('["-50%","-50%"]');
    const secondPosition = JSON.stringify({ lat: second.lat, lng: second.lng });
    const before = state.markerRenders.get(secondPosition) ?? 0;
    expect(before).toBeGreaterThan(0);
    act(() => state.listener?.({ first: { ...first, lat: 23.001, seq: (first.seq ?? 0) + 1 }, second }));
    expect(state.markerRenders.get(secondPosition)).toBe(before);
    expect(state.markerRenders.get(JSON.stringify({ lat: 23.001, lng: first.lng }))).toBeGreaterThan(0);
  });
  it("clears route projection state on route switch and unmount", () => {
    const clear = vi.spyOn(StopProjectionCache.prototype, "clear");
    const view = render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    view.rerender(<PassengerMap route={{ ...directed, id: "other-route" }} targetStop={route.stops[1]} />);
    expect(clear).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(clear).toHaveBeenCalledTimes(2);
    clear.mockRestore();
  });
  it("does not use the first bus's progress in a multi-bus view", async () => {
    state.snapshot = {
      bus: { ...fixtureBus("forward"), currentStopIndex: 1 },
      second: { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), currentStopIndex: 0 },
    };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
    expect(screen.queryByText("Next stop")).toBeNull();
    expect(screen.getByText(/Earliest arrival across buses/)).toBeTruthy();
    act(() => state.listener?.({ second: state.snapshot.second, bus: state.snapshot.bus }));
    expect(screen.queryByText("Next stop")).toBeNull();
  });
  const threeStops = { ...directed, stops: [route.stops[0], { id: "middle", name: "Middle district", shortName: "Middle district", lat: 23.005, lng: 72.005 }, route.stops[1]] };
  it("labels a stop behind every tracked bus Passed, never Calculating, with two buses (#751)", async () => {
    state.snapshot = {
      bus: { ...fixtureBus("forward"), currentStopIndex: 2 },
      second: { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), currentStopIndex: 1 },
    };
    const changed = vi.fn();
    render(<PassengerMap route={threeStops} targetStop={threeStops.stops[2]} onStopEstimatesChange={changed} />);
    const published = changed.mock.calls.at(-1)?.[0];
    expect(published.nextStopIndex).toBe(1);
    expect(stopEstimateLabel(published, threeStops.stops[0].id, 0)).toBe("Passed");
  });
  it("withholds fleet progress when one of the buses has no valid stop index (#751)", async () => {
    state.snapshot = {
      bus: { ...fixtureBus("forward"), currentStopIndex: 2 },
      second: { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), currentStopIndex: undefined },
    };
    const changed = vi.fn();
    render(<PassengerMap route={threeStops} targetStop={threeStops.stops[2]} onStopEstimatesChange={changed} />);
    expect(changed.mock.calls.at(-1)?.[0].nextStopIndex).toBeUndefined();
  });
  it("withholds road ETA for missing, corrupt, or untrusted geometry", async () => {
    const { rerender } = render(<PassengerMap route={{ ...directed, polyline: "" }} targetStop={route.stops[1]} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
    expect(screen.getByText(/Road geometry unavailable/)).toBeTruthy();
    expect(state.arrivals).not.toHaveBeenCalled();
    rerender(<PassengerMap route={{ ...directed, polyline: "~" }} targetStop={route.stops[1]} />);
    expect(state.arrivals).not.toHaveBeenCalled();
    rerender(<PassengerMap route={{ ...directed, polylineQuality: undefined }} targetStop={route.stops[1]} />);
    expect(state.arrivals).not.toHaveBeenCalled();
  });
  // Each reroute used to send every stop back to "Calculating" until its line had been downloaded.
  it.each([["a reroute whose line is still loading", { routeSource: "dynamic-reroute", routeVersion: 2 }, {}],
    ["a route without a usable road line", {}, { polyline: "" }]])(
    "gives the stops a quick ETA, but no road ETA and no boarding signal, for %s", (_, busFields, routeFields) => {
      state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 1, ...busFields } };
      const changed = vi.fn();
      render(<PassengerMap route={{ ...directed, ...routeFields }} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
      expect(state.arrivals).not.toHaveBeenCalled();
      const published = changed.mock.calls.at(-1)![0];
      expect(published.unavailable).toBeUndefined();
      expect(published.minutes.b).toEqual(expect.any(Number));
      expect(published).not.toHaveProperty("withinMinuteStopIds");
      expect(published).not.toHaveProperty("arrivingStopIds");
    });
  it("renders stopped device coordinates and configured stops without computing ride ETAs or progress", async () => {
    state.snapshot = { bus: { ...fixtureBus(), sessionId: undefined, status: "offline", tripState: undefined, speed: 0 } };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} preview selectedBusKey="bus:qa-route:qa-bus" />);
    expect(await screen.findByTitle(/qa-bus/)).toBeTruthy();
    expect(state.fitBounds).toHaveBeenLastCalledWith({ north: 23.01, south: 23, east: 72.01, west: 72 }, expect.any(Object));
    expect(state.panTo).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Configured route" }));
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("Next stop")).toBeNull();
    expect(screen.queryByText("Boarding Stop")).toBeNull();
    expect(state.arrivals).not.toHaveBeenCalled();
  });
  it("keeps route overview stable, then lets the passenger focus an off-route bus", async () => {
    const device = { ...fixtureBus(), sessionId: undefined, status: "offline", tripState: undefined, lat: 23.1, lng: 72.1 };
    state.snapshot = { bus: device };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} preview />);
    expect(await screen.findByTitle(/qa-bus/)).toBeTruthy();
    expect(state.fitBounds).toHaveBeenLastCalledWith({ north: 23.1, south: 23, east: 72.1, west: 72 }, expect.any(Object));
    const fitted = state.fitBounds.mock.calls.length;
    act(() => state.listener?.({ bus: { ...device, lat: 23.11, seq: 2 } }));
    expect(state.fitBounds).toHaveBeenCalledTimes(fitted);
    fireEvent.pointerDown(screen.getByLabelText("Map").parentElement!);
    act(() => state.listener?.({ bus: { ...device, lat: 23.12, seq: 3 } }));
    expect(state.fitBounds).toHaveBeenCalledTimes(fitted);
    expect(state.panTo).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Center on bus" }));
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: 23.12, lng: 72.1 });
    expect(state.setZoom).toHaveBeenLastCalledWith(16);
    expect(screen.getByRole("button", { name: "Center on bus" }).getAttribute("aria-pressed")).toBe("true");
    const beforeOverview = state.fitBounds.mock.calls.length;
    await userEvent.setup().click(screen.getByRole("button", {name:"Show route overview"}));
    expect(state.fitBounds.mock.calls.length).toBeGreaterThan(beforeOverview);
    // The overview centres the route, not the bus, so Center on bus is not pressed.
    expect(screen.getByRole("button", { name: "Center on bus" }).getAttribute("aria-pressed")).toBe("false");
    expect(state.fitBounds).toHaveBeenLastCalledWith({north:23.12,south:23,east:72.1,west:72},expect.any(Object));
  });
  it("includes the first off-route fix without losing configured route bounds", async () => {
    state.snapshot = {};
    render(<PassengerMap route={directed} targetStop={route.stops[1]} preview />);
    expect(state.fitBounds).toHaveBeenLastCalledWith({ north: 23.01, south: 23, east: 72.01, west: 72 }, expect.any(Object));
    act(() => state.listener?.({ bus: { ...fixtureBus(), sessionId: undefined, status: "offline", tripState: undefined, lat: 23.1, lng: 72.1 } }));
    expect(await screen.findByTitle(/qa-bus/)).toBeTruthy();
    expect(state.fitBounds).toHaveBeenLastCalledWith({ north: 23.1, south: 23, east: 72.1, west: 72 }, expect.any(Object));
  });
  it("keeps a direction-pending session visible as raw GPS without inferred progress", async () => {
    state.snapshot = { bus: fixtureBus() };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} preview selectedBusKey="session:qa-session" />);
    expect(await screen.findByTitle(/qa-bus/)).toBeTruthy();
    expect(state.arrivals).not.toHaveBeenCalled();
  });
  it("reports missing authoritative progress instead of leaving destination ETAs calculating forever", () => {
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: undefined } };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: {}, unavailable: "Stop progress unavailable" }));
    expect(state.arrivals).not.toHaveBeenCalled();
  });
  it("switches same-route buses and centers/estimates only the selected session", async () => {
    state.snapshot.second = { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), lat: 23.005, lng: 72.005 };
    const { rerender } = render(<PassengerMap route={directed} targetStop={route.stops[1]} selectedBusKey="session:qa-session" />);
    expect(await screen.findByTitle(/^qa-bus(?: —.*)?$/)).toBeTruthy();
    expect(screen.queryByTitle(/qa-bus-2/)).toBeNull();
    rerender(<PassengerMap route={directed} targetStop={route.stops[1]} selectedBusKey="session:qa-session-2" />);
    expect(await screen.findByTitle(/qa-bus-2/)).toBeTruthy();
    expect(screen.queryByTitle(/^qa-bus(?: —.*)?$/)).toBeNull();
    expect(state.panTo).toHaveBeenLastCalledWith({ lat: 23.005, lng: 72.005 });
    expect(state.unsubscribe).toHaveBeenCalled();
  });
  it("does not diagnose a receiver fault from a missing map location", () => {
    state.snapshot = { bus: { ...fixtureBus(), sessionId: undefined, tripState: undefined, status: "offline", lat: undefined, lng: undefined } };
    render(<PassengerMap route={directed} targetStop={route.stops[1]} preview />);
    expect(screen.getByRole("status").textContent).toContain("Waiting for live location");
    act(() => state.onReadError?.(new Error("permission denied")));
    expect(screen.queryByText(/Waiting for live location/)).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Live bus updates are unavailable");
    expect(state.arrivals).not.toHaveBeenCalled();
  });
  it("keeps a silent ride's bus where it was last seen, says when, and gives no ETA (18 Dec 2026 outage)", () => {
    const changed = vi.fn(), lastFix = Date.now() - 45 * 60_000;
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 1, deviceState: "offline", signalState: "lost", lat: 23.004, lng: 72.004, timestamp: lastFix, backendReceivedAt: lastFix } };
    render(<PassengerMap route={routeInRideDirection(route, "forward")} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(document.querySelector(`[data-marker='${JSON.stringify({ lat: 23.004, lng: 72.004 })}']`)).toBeTruthy();
    expect(screen.getByText("Tracker offline")).toBeTruthy();
    expect(screen.getByText(/^Last seen \d{1,2}:\d{2} [ap]m · not live$/)).toBeTruthy();
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: {}, unavailable: "Live tracking lost" }));
    act(() => state.listener?.({ bus: { ...fixtureBus("forward"), tripState: "completed" } }));
    expect(screen.queryByText("Tracker offline")).toBeNull();
    expect(document.querySelector(`[data-marker='${JSON.stringify({ lat: 23.004, lng: 72.004 })}']`)).toBeNull();
  });
  it("announces delayed then lost location without diagnosing GNSS loss when an armed bus goes silent", async () => {
    vi.useFakeTimers(); state.snapshot = { bus: fixtureBus("forward") };
    await act(async () => { render(<PassengerMap route={directed} targetStop={route.stops[1]} />); });
    expect(screen.queryByText(/Updates delayed|Live tracking lost/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_DELAYED_MS + 50); });
    expect(screen.getByText("Updates delayed")).toBeTruthy();
    // The marker must not keep claiming a live motion state while updates are delayed.
    expect(screen.getByTitle("qa-bus — updates delayed")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGNAL_LOST_MS - LIVE_DELAYED_MS); });
    expect(screen.getByText("Live tracking lost")).toBeTruthy();
    expect(screen.queryByText(/GPS signal lost|reconnecting|backend|server/)).toBeNull();
    await act(async () => { state.listener?.({ bus: fixtureBus("forward") }); });
    expect(screen.queryByText(/Updates delayed|Live tracking lost/)).toBeNull();
  });
  it("says GPS is lost on the loss packet itself, withholds ETAs and labels the frozen marker (field ride, 29 Oct 2026)", async () => {
    vi.useFakeTimers();
    const bus = { ...fixtureBus("forward"), currentStopIndex: 1 };
    state.snapshot = { bus };
    const changed = vi.fn();
    await act(async () => { render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />); });
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ unavailable: undefined }));
    await act(async () => { state.listener?.({ bus: { ...bus, motionState: "uncertain", signalState: "gnss_lost", timestamp: Date.now(), backendReceivedAt: Date.now() } }); });
    expect(screen.getByText("GPS signal lost")).toBeTruthy();
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: {}, unavailable: "GPS signal lost" }));
    expect(screen.getByTitle("qa-bus — GPS signal lost, last known location")).toBeTruthy();
    // The silence after the single loss packet keeps its known cause.
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGNAL_LOST_MS + 50); });
    expect(screen.getByText("GPS signal lost")).toBeTruthy();
  });
  it("never says the bus is at a stop while its position is not live", async () => {
    vi.useFakeTimers();
    const bus = { ...fixtureBus("forward"), currentStopIndex: 0, atStopIndex: 0 };
    state.snapshot = { bus };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(screen.queryByRole("button", { name: "Show stop Alpha — bus is here" })).toBeTruthy();
    await act(async () => { state.listener?.({ bus: { ...bus, motionState: "uncertain", signalState: "gnss_lost", timestamp: Date.now(), backendReceivedAt: Date.now() } }); });
    expect(screen.queryByRole("button", { name: "Show stop Alpha — bus is here" })).toBeNull();
    expect(changed.mock.lastCall?.[0]).not.toHaveProperty("atStopIndex");
    await act(async () => { state.listener?.({ bus: { ...bus, timestamp: Date.now(), backendReceivedAt: Date.now() } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGNAL_LOST_MS + 50); });
    expect(screen.queryByRole("button", { name: "Show stop Alpha — bus is here" })).toBeNull();
  });
  it("marks the stop the bus is at on arrival, before it departs", async () => {
    state.snapshot = { bus: { ...fixtureBus("forward"), currentStopIndex: 0, atStopIndex: 0 } };
    const changed = vi.fn();
    render(<PassengerMap route={directed} targetStop={route.stops[1]} onStopEstimatesChange={changed} />);
    expect(screen.queryByRole("button", { name: "Show stop Alpha — bus is here" })).toBeTruthy();
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ nextStopIndex: 0, atStopIndex: 0 }));
    act(() => state.listener?.({ bus: { ...fixtureBus("forward"), currentStopIndex: 1 } }));
    expect(screen.getByRole("button", { name: "Show stop Alpha — passed" })).toBeTruthy();
  });
  it("keeps fresh streamed fixes online between the 15-second clock ticks", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    state.snapshot = { bus: fixtureBus("forward") };
    await act(async () => { render(<PassengerMap route={directed} targetStop={route.stops[1]} />); });
    // New telemetry arrives before the independent silence timer next fires.
    vi.setSystemTime(start + 12_000);
    await act(async () => { state.listener?.({ bus: fixtureBus("forward") }); });
    expect(screen.queryByText(/Updates delayed|Live tracking lost/)).toBeNull();
  });
  it("clears old ETAs after the selected bus disappears", async () => {
    render(<PassengerMap route={directed} targetStop={route.stops[1]} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
    expect(screen.getByText("min")).toBeTruthy();
    act(() => state.listener?.({}));
    expect(screen.queryByText("min")).toBeNull();
  });
});
