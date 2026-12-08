import { describe, expect, it } from "vitest";
import { followCenter, followTarget, followZoom, framesBoth, FOLLOW_BUS_ROOM, FOLLOW_MARKER_ROOM, MAX_FOLLOW_ZOOM, MIN_FOLLOW_ZOOM, type LatLng, type MapInsets } from "./mapCamera";

const size = { width: 400, height: 800 };
const insets = { top: 60, bottom: 300, left: 24, right: 76 };
const bus = { lat: 23, lng: 72 };

// A 375 x 812 phone as MapCenterer measures it: header 60 px (top 84), the sheet and
// From/To dock 200 px over the map (bottom 224), the map-button column (right 76), SIDE_INSET 24.
const phone = { width: 375, height: 812 };
const chrome = { top: 84, bottom: 224, left: 24, right: 76 };
const free = { left: chrome.left, right: phone.width - chrome.right, top: chrome.top, bottom: phone.height - chrome.bottom };
const east = (m: number) => ({ lat: bus.lat, lng: bus.lng + m / (111_320 * Math.cos((bus.lat * Math.PI) / 180)) });
const north = (m: number) => ({ lat: bus.lat + m / 110_574, lng: bus.lng });
/** Screen pixel of a point under a camera centre and zoom (heading 0), by the Web Mercator maths Google Maps draws with. */
function onScreen(point: LatLng, centre: LatLng, zoom: number) {
  const world = (p: LatLng) => {
    const scale = 256 * 2 ** zoom, sin = Math.sin((p.lat * Math.PI) / 180);
    return { x: ((p.lng + 180) / 360) * scale, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale };
  };
  const p = world(point), c = world(centre);
  return { x: phone.width / 2 + p.x - c.x, y: phone.height / 2 + p.y - c.y };
}
/** Whether a marker with `room` px around its point lies wholly in the area the chrome leaves free. */
const clearOfChrome = (p: { x: number; y: number }, room: MapInsets = FOLLOW_BUS_ROOM) =>
  p.x - room.left >= free.left && p.x + room.right <= free.right && p.y - room.top >= free.top && p.y + room.bottom <= free.bottom;
/** The camera MapCenterer sets when following starts. */
function startFollowing(next: LatLng | undefined) {
  const target = followTarget(bus, next, phone, chrome);
  const zoom = followZoom(bus, target.next, phone, target.insets);
  return { ...target, zoom, centre: followCenter(bus, target.next, zoom, phone, target.insets) };
}

describe("follow camera on a 375 x 812 phone (#673)", () => {
  it.each([
    ["600 m east", east(600), 15],
    ["1.2 km east", east(1200), 14],
  ])("frames a next stop %s with the bus, both clear of the chrome", (_name, stop, zoom) => {
    const camera = startFollowing(stop);
    expect(camera.next).toEqual(stop);
    expect(camera.insets).toEqual({ top: 106, bottom: 260, left: 46, right: 176 });
    expect(camera.zoom).toBe(zoom);
    expect(clearOfChrome(onScreen(bus, camera.centre, camera.zoom))).toBe(true);
    expect(clearOfChrome(onScreen(stop, camera.centre, camera.zoom))).toBe(true);
  });
  it.each([
    ["2 km east", east(2000)],
    ["5 km north", north(5000)],
  ])("follows the bus alone, in the middle of the free area, when the next stop is %s", (_name, stop) => {
    const camera = startFollowing(stop);
    expect(camera.next).toBeUndefined();
    expect(camera.insets).toEqual({ top: 106, bottom: 246, left: 46, right: 98 });
    expect(camera.zoom).toBe(MAX_FOLLOW_ZOOM);
    const at = onScreen(bus, camera.centre, camera.zoom);
    expect(clearOfChrome(at)).toBe(true);
    expect(at.x).toBeCloseTo((free.left + free.right) / 2, 6);
    expect(at.y).toBeCloseTo((free.top + free.bottom) / 2, 6);
    // Exactly the camera for a bus with no next stop.
    expect(camera).toEqual(startFollowing(undefined));
  });
  it("adds the marker room only around a framed pair", () => {
    expect(followTarget(bus, east(600), phone, chrome).insets.right).toBe(chrome.right + FOLLOW_MARKER_ROOM.right);
    expect(followTarget(bus, undefined, phone, chrome).insets.right).toBe(chrome.right + FOLLOW_BUS_ROOM.right);
  });
});

describe("follow camera (#673)", () => {
  it("shows the bus alone at the follow zoom", () => {
    expect(followZoom(bus, undefined, size, insets)).toBe(MAX_FOLLOW_ZOOM);
  });
  it("zooms out in half steps until the bus and next stop fit the uncovered area", () => {
    const next = { lat: 23.012, lng: 72.012 };
    const zoom = followZoom(bus, next, size, insets);
    expect(zoom).toBeLessThan(MAX_FOLLOW_ZOOM);
    expect(zoom * 2).toBe(Math.floor(zoom * 2));
    expect(framesBoth(bus, next, zoom, size, insets)).toBe(true);
    expect(framesBoth(bus, next, zoom + 0.5, size, insets)).toBe(false);
  });
  it("does not frame a next stop that only fits below the minimum follow zoom", () => {
    const far = { lat: 23.2, lng: 72.2 };
    expect(followTarget(bus, far, size, insets).next).toBeUndefined();
    expect(followZoom(bus, far, size, insets)).toBe(MAX_FOLLOW_ZOOM);
    expect(MIN_FOLLOW_ZOOM).toBeLessThan(MAX_FOLLOW_ZOOM);
  });
  it("centres the camera south of the bus when the bottom is the more covered side", () => {
    const centre = followCenter(bus, undefined, 16, size, insets);
    expect(centre.lat).toBeLessThan(bus.lat);
    expect(centre.lng).toBeCloseTo(bus.lng + ((insets.right - insets.left) / 2) * (360 / (256 * 2 ** 16)), 9);
  });
  it("does not shift a camera that is already balanced", () => {
    const centre = followCenter(bus, undefined, 16, size, { top: 50, bottom: 50, left: 30, right: 30 });
    expect(centre.lat).toBeCloseTo(bus.lat, 9);
    expect(centre.lng).toBeCloseTo(bus.lng, 9);
  });
  it("centres on the midpoint of the bus and the next stop", () => {
    const next = { lat: 23.002, lng: 72.002 };
    const centre = followCenter(bus, next, 15, size, { top: 40, bottom: 40, left: 40, right: 40 });
    expect(centre.lat).toBeCloseTo(23.001, 5);
    expect(centre.lng).toBeCloseTo(72.001, 5);
  });
  it("turns the shift with the map's heading, so the bus stays above the sheet on a rotated map", () => {
    const north = followCenter(bus, undefined, 16, size, { top: 40, bottom: 240, left: 40, right: 40 }, 0);
    const south = followCenter(bus, undefined, 16, size, { top: 40, bottom: 240, left: 40, right: 40 }, 180);
    const east = followCenter(bus, undefined, 16, size, { top: 40, bottom: 240, left: 40, right: 40 }, 90);
    expect(north.lat).toBeLessThan(bus.lat);
    expect(south.lat).toBeGreaterThan(bus.lat);
    // Heading 90: east is up the screen, so the camera sits to the west of the bus.
    expect(east.lng).toBeLessThan(bus.lng);
    expect(east.lat).toBeCloseTo(bus.lat, 7);
  });
  it("falls back to the bus for degenerate input", () => {
    expect(followZoom(bus, { lat: 23.001, lng: 72 }, { width: 100, height: 100 }, { top: 60, bottom: 60, left: 10, right: 10 })).toBe(MAX_FOLLOW_ZOOM);
    // Too little uncovered map to frame a pair: the bus alone, so no reframe loop on every fix.
    expect(followTarget(bus, { lat: 23.0001, lng: 72 }, { width: 200, height: 160 }, { top: 40, bottom: 40, left: 10, right: 10 }).next).toBeUndefined();
    expect(followTarget(bus, { lat: Number.NaN, lng: 72 }, size, insets).next).toBeUndefined();
    expect(followCenter(bus, undefined, Number.NaN, size, insets)).toEqual(bus);
  });
});
