// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DirectionsRoute from "./DirectionsRoute";
import { preparePolylineDistanceIndex } from "@/lib/polylineDistance";
interface ObservedLine { options: google.maps.PolylineOptions; map: google.maps.Map | null | undefined }
const state = vi.hoisted(() => ({ request: vi.fn(), map: null as unknown, lines: [] as ObservedLine[] }));
vi.mock("@vis.gl/react-google-maps", () => ({ useMap: () => state.map }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: { currentUser: { getIdToken: async () => "token" } } }));
vi.mock("@/lib/apiClient", () => ({ apiRequest: state.request }));
afterEach(cleanup);
beforeEach(() => { vi.clearAllMocks(); state.map = null; state.lines = []; });
it("shows all upcoming road blue, then keeps only confirmed grey road when a detour replaces it", () => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    constructor(options: google.maps.PolylineOptions) { Object.assign(this, { options, map: options.map }); state.lines.push(this as unknown as ObservedLine); }
    setMap(map: google.maps.Map | null) { Object.assign(this, { map }); }
  } } });
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }];
  const props = { stops, polyline: "_ekkC_omvLo}@o}@o}@o}@", direction: "forward" as const, progressContext: "session:one" };
  const view = render(<DirectionsRoute {...props} nextStopIndices={[1]} progressDistanceM={500} />);
  const visible = () => state.lines.filter(line => line.map);
  expect(visible().some(line => line.options.strokeColor === "#22c55e")).toBe(false);
  expect(visible().find(line => line.options.zIndex === 21)?.options.strokeColor).toBe("#3b82f6");
  const covered = visible().find(line => line.options.strokeColor === "#71717a")?.options.path;
  expect(covered).toHaveLength(2);
  // A confidence/quality gap must not erase a previously confirmed partial leg.
  for (const unavailable of [undefined, NaN, Infinity, -1, 1e9]) {
    view.rerender(<DirectionsRoute {...props} nextStopIndices={[1]} progressDistanceM={unavailable} />);
    expect(visible().find(line => line.options.strokeColor === "#71717a")?.options.path).toEqual(covered);
    view.rerender(<DirectionsRoute {...props} nextStopIndices={[]} completedStopIndex={1} hideRemaining />);
    expect(visible()).toHaveLength(1);
    expect(visible()[0].options.strokeColor).toBe("#71717a");
    expect(visible()[0].options.path).toEqual(covered);
  }
  // Authoritative next-stop changes still replace retained partial-leg paint.
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[2]} />);
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[]} completedStopIndex={2} hideRemaining />);
  expect(visible()[0].options.path).toEqual(stops.slice(0, 2));
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[1]} progressDistanceM={500} />);
  // Neither a new session nor changed geometry may inherit old partial progress.
  view.rerender(<DirectionsRoute {...props} progressContext="session:two" nextStopIndices={[]} completedStopIndex={1} hideRemaining />);
  expect(visible()).toHaveLength(0);
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[1]} progressDistanceM={500} />);
  expect(visible().filter(line => line.options.strokeColor === "#71717a")).toHaveLength(1);
  view.rerender(<DirectionsRoute {...props} polyline="_ekkC_omvLgEgEgEgE" nextStopIndices={[]} completedStopIndex={1} hideRemaining />);
  expect(visible()).toHaveLength(0);
  view.unmount(); vi.unstubAllGlobals();
});
it("dims the road and emphasises only the From to To legs (#675)", () => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    constructor(options: google.maps.PolylineOptions) { Object.assign(this, { options, map: options.map }); state.lines.push(this as unknown as ObservedLine); }
    setMap(map: google.maps.Map | null) { Object.assign(this, { map }); }
  } } });
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }, { lat: 23.03, lng: 72.03 }];
  const props = { stops, polyline: "_ekkC_omvLo}@o}@o}@o}@o}@o}@", direction: "forward" as const };
  const view = render(<DirectionsRoute {...props} />);
  const visible = () => state.lines.filter(line => line.map);
  expect(visible().find(line => line.options.zIndex === 21)?.options.strokeOpacity).toBe(0.8);
  expect(visible().some(line => line.options.zIndex === 24)).toBe(false);
  view.rerender(<DirectionsRoute {...props} highlightRange={{ from: 1, to: 2 }} />);
  expect(visible().find(line => line.options.zIndex === 21)?.options.strokeOpacity).toBe(0.3);
  const highlight = visible().find(line => line.options.zIndex === 24);
  expect(highlight?.options.path).toHaveLength(2);
  expect((highlight?.options.path as google.maps.LatLngLiteral[])[0]).toMatchObject({ lat: stops[1].lat });
  view.rerender(<DirectionsRoute {...props} highlightRange={{ from: 2, to: 1 }} />);
  expect(visible().some(line => line.options.zIndex === 24)).toBe(false);
  view.unmount(); vi.unstubAllGlobals();
});
it("keeps the road the bus has covered grey inside the From to To highlight (#675)", () => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    constructor(options: google.maps.PolylineOptions) { Object.assign(this, { options, map: options.map }); state.lines.push(this as unknown as ObservedLine); }
    setMap(map: google.maps.Map | null) { Object.assign(this, { map }); }
  } } });
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }, { lat: 23.03, lng: 72.03 }];
  const at = preparePolylineDistanceIndex(stops).cumulative;
  const props = { stops, polyline: "_ekkC_omvLo}@o}@o}@o}@o}@o}@", direction: "forward" as const, progressContext: "session:one", hasBuses: true };
  const visible = () => state.lines.filter(line => line.map);
  const highlight = () => visible().find(line => line.options.zIndex === 24);
  // Covered road drawn over the highlight, so it reads as passed rather than still to come.
  const coveredInTrip = () => visible().filter(line => line.options.strokeColor === "#71717a" &&
    (line.options.zIndex ?? 0) > (highlight()?.options.zIndex ?? Infinity));
  const ends = (line?: ObservedLine) => {
    const path = line?.options.path as google.maps.LatLngLiteral[];
    return [path[0], path.at(-1)!];
  };
  // On board between From (stop 1) and To (stop 3), halfway to stop 2.
  const view = render(<DirectionsRoute {...props} highlightRange={{ from: 1, to: 3 }} nextStopIndices={[2]} progressDistanceM={(at[1] + at[2]) / 2} />);
  expect(highlight()).toBeDefined();
  expect(coveredInTrip()).toHaveLength(1);
  const [covered] = coveredInTrip();
  expect(covered.options.strokeOpacity).toBe(1);
  expect(covered.options.strokeWeight).toBeGreaterThanOrEqual(highlight()!.options.strokeWeight!);
  const [start, end] = ends(covered);
  expect(start.lat).toBeCloseTo(stops[1].lat, 6); expect(start.lng).toBeCloseTo(stops[1].lng, 6);
  expect(end.lat).toBeCloseTo(23.015, 4); expect(end.lng).toBeCloseTo(72.015, 4);
  // Outside the trip the covered road keeps the dimmed look.
  const before = visible().find(line => line.options.strokeColor === "#71717a" && line.options.zIndex === 22);
  expect(before?.options.strokeOpacity).toBe(0.3);
  // Before From nothing in the trip is covered yet.
  view.rerender(<DirectionsRoute {...props} highlightRange={{ from: 1, to: 3 }} nextStopIndices={[1]} progressDistanceM={at[1] / 2} />);
  expect(coveredInTrip()).toHaveLength(0);
  // Past To the whole trip is covered, and no further.
  view.rerender(<DirectionsRoute {...props} highlightRange={{ from: 1, to: 2 }} nextStopIndices={[3]} progressDistanceM={(at[2] + at[3]) / 2} />);
  expect(coveredInTrip()).toHaveLength(1);
  const [tripStart, tripEnd] = ends(coveredInTrip()[0]);
  expect(tripStart.lat).toBeCloseTo(stops[1].lat, 6);
  expect(tripEnd.lat).toBeCloseTo(stops[2].lat, 6); expect(tripEnd.lng).toBeCloseTo(stops[2].lng, 6);
  view.unmount(); vi.unstubAllGlobals();
});
it("highlights the closing leg of a loop route, not the first visit of the shared terminus (#675)", () => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    constructor(options: google.maps.PolylineOptions) { Object.assign(this, { options, map: options.map }); state.lines.push(this as unknown as ObservedLine); }
    setMap(map: google.maps.Map | null) { Object.assign(this, { map }); }
  } } });
  // A -> B -> C -> back to A: the terminus shares the origin's point.
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23, lng: 72 }];
  const view = render(<DirectionsRoute stops={stops} direction="forward" highlightRange={{ from: 2, to: 3 }} />);
  const highlight = () => state.lines.filter(line => line.map).find(line => line.options.zIndex === 24);
  const path = highlight()?.options.path as google.maps.LatLngLiteral[];
  expect(path[0]).toMatchObject(stops[2]);
  expect(path.at(-1)).toMatchObject(stops[3]);
  expect(path.some(point => point.lat === stops[1].lat && point.lng === stops[1].lng)).toBe(false);
  // The whole loop is From 0 -> To 3; a range past the last stop draws nothing.
  view.rerender(<DirectionsRoute stops={stops} direction="forward" highlightRange={{ from: 0, to: 3 }} />);
  expect(highlight()?.options.path).toHaveLength(6);
  view.rerender(<DirectionsRoute stops={stops} direction="forward" highlightRange={{ from: 3, to: 9 }} />);
  expect(highlight()).toBeUndefined();
  view.unmount(); vi.unstubAllGlobals();
});
it("does not dim the covered road during a reroute, which has no highlight (#675)", () => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    constructor(options: google.maps.PolylineOptions) { Object.assign(this, { options, map: options.map }); state.lines.push(this as unknown as ObservedLine); }
    setMap(map: google.maps.Map | null) { Object.assign(this, { map }); }
  } } });
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }, { lat: 23.03, lng: 72.03 }];
  const props = { stops, polyline: "_ekkC_omvLo}@o}@o}@o}@o}@o}@", direction: "forward" as const, progressContext: "session:one", hasBuses: true, highlightRange: { from: 1, to: 3 } };
  render(<DirectionsRoute {...props} nextStopIndices={[]} completedStopIndex={2} hideRemaining />);
  const visible = state.lines.filter(line => line.map);
  expect(visible.some(line => line.options.zIndex === 24)).toBe(false);
  expect(visible).toHaveLength(1);
  expect(visible[0].options.strokeColor).toBe("#71717a");
  expect(visible[0].options.strokeOpacity).toBe(1);
  vi.unstubAllGlobals();
});
it("reports unavailable geometry, then publishes authenticated repaired road geometry", async () => {
  state.request.mockResolvedValue({ forwardPolyline: "_ekkC_omvLo}@o}@" });
  const ready = vi.fn();
  render(<DirectionsRoute routeId="repair" stops={[]} direction="forward" onGeometryReady={ready} />);
  expect(ready).toHaveBeenCalledWith([]);
  await waitFor(() => expect(ready).toHaveBeenLastCalledWith([
    { lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 },
  ]));
  expect(state.request).toHaveBeenCalledWith("/api/routes/repair/geometry", expect.objectContaining({
    headers: { Authorization: "Bearer token" },
  }));
});

it("keeps future road blue and paints only covered road grey", () => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    options: google.maps.PolylineOptions; map: google.maps.Map | null | undefined;
    constructor(options: google.maps.PolylineOptions) { this.options = options; this.map = options.map; state.lines.push(this); }
    setMap(map: google.maps.Map | null) { this.map = map; }
  } } });
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }];
  const props = { routeId: "stored", stops, color: "#ec4899", polyline: "_ekkC_omvLo}@o}@o}@o}@", polylineQuality: "HIGH_QUALITY" as const, direction: "forward" as const };
  const view = render(<DirectionsRoute {...props} nextStopIndices={[1]} />);
  const active = () => state.lines.filter(line => line.map && line.options.strokeColor === "#3b82f6" && line.options.zIndex === 23);
  const grey = () => state.lines.filter(line => line.map && line.options.strokeColor === "#71717a");
  expect(grey()).toHaveLength(0);
  expect(state.lines.filter(line => line.map && line.options.zIndex === 21)[0].options.path).toEqual(stops);
  expect(state.lines.find(line => line.map && line.options.zIndex === 21)?.options.strokeColor).toBe("#3b82f6");
  expect(active()[0].options.path).toEqual(stops.slice(0, 2));
  const count = state.lines.length;
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[1, 1]} />);
  expect(state.lines).toHaveLength(count); // ordinary telemetry ticks do no Maps work
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[2]} />);
  expect(grey()[0].options.path).toEqual(stops.slice(0, 2));
  expect(active()).toHaveLength(1);
  expect(active()[0].options.path).toEqual(stops.slice(1));
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[1, 2]} />);
  expect(active()).toHaveLength(2); // fleet view preserves both buses' own legs
  expect(grey()).toHaveLength(0); // there is no single fleet-wide completed distance
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[]} />);
  expect(active()).toHaveLength(0);
  expect(grey()).toHaveLength(0);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === props.color)).toHaveLength(0);
  view.rerender(<DirectionsRoute {...props} nextStopIndices={[]} completedStopIndex={2} />);
  expect(grey()[0].options.path).toEqual(stops.slice(0, 2));
  expect(active()).toHaveLength(0); // active road belongs to the separately rendered dynamic geometry
  view.rerender(<DirectionsRoute {...props} />);
  expect(grey()).toHaveLength(0);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === props.color)).toHaveLength(1);
  view.rerender(<DirectionsRoute {...props} color="#22c55e" />);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === "#22c55e")).toHaveLength(1);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === props.color)).toHaveLength(0);
  expect(state.request).not.toHaveBeenCalled();
  view.unmount();
  expect(state.lines.filter(line => line.map)).toHaveLength(0);
  vi.unstubAllGlobals();
});

it.each([[], [-1], [1.5], [3], [Number.MAX_SAFE_INTEGER]].map(indices => ({ indices })))("does not claim covered road or an active leg without valid progress for $indices", ({ indices: nextStopIndices }) => {
  state.map = {};
  vi.stubGlobal("google", { maps: { Polyline: class {
    constructor(options: google.maps.PolylineOptions) { Object.assign(this, { options, map: options.map }); state.lines.push(this as unknown as ObservedLine); }
    setMap(map: google.maps.Map | null) { Object.assign(this, { map }); }
  } } });
  render(<DirectionsRoute stops={[{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }]} polyline="_ekkC_omvLo}@o}@o}@o}@" direction="forward" color="#3b82f6" nextStopIndices={nextStopIndices} hasBuses />);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === "#71717a")).toHaveLength(0);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === "#22c55e")).toHaveLength(0);
  expect(state.lines.filter(line => line.map && line.options.strokeColor === "#3b82f6")).toHaveLength(1);
  expect(state.request).not.toHaveBeenCalled();
  cleanup(); vi.unstubAllGlobals();
});
it("keeps failed or corrupt repair unavailable", async () => {
  state.request.mockResolvedValue({ reversePolyline: "~" });
  const ready = vi.fn();
  render(<DirectionsRoute routeId="corrupt" stops={[{lat: 23, lng: 72}]} direction="reverse" onGeometryReady={ready} />);
  await waitFor(() => expect(state.request).toHaveBeenCalled());
  expect(ready).toHaveBeenLastCalledWith([]);
});
it("replaces a repaired fallback when the route later publishes trusted road geometry", async () => {
  state.request.mockResolvedValue({ forwardPolyline: "_ekkC_omvLo}@o}@" });
  const ready = vi.fn();
  const stops = [{ lat: 23, lng: 72 }, { lat: 23.02, lng: 72.02 }];
  const view = render(<DirectionsRoute routeId="edited" stops={stops} direction="forward" onGeometryReady={ready} />);
  await waitFor(() => expect(ready).toHaveBeenLastCalledWith([{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }]));
  view.rerender(<DirectionsRoute routeId="edited" stops={stops} direction="forward" onGeometryReady={ready}
    polyline="_ekkC_omvLo}@o}@o}@o}@" polylineQuality="HIGH_QUALITY" />);
  expect(ready).toHaveBeenLastCalledWith([{ lat: 23, lng: 72 }, { lat: 23.01, lng: 72.01 }, { lat: 23.02, lng: 72.02 }]);
});
