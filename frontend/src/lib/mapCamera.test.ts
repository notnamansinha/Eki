import { describe, expect, it } from "vitest";
import { followCenter, followZoom, framesBoth, MAX_FOLLOW_ZOOM, MIN_FOLLOW_ZOOM } from "./mapCamera";

const size = { width: 400, height: 800 };
const insets = { top: 60, bottom: 300, left: 24, right: 76 };
const bus = { lat: 23, lng: 72 };

describe("follow camera (#673)", () => {
  it("shows the bus alone at the follow zoom", () => {
    expect(followZoom(bus, undefined, size, insets)).toBe(MAX_FOLLOW_ZOOM);
  });
  it("zooms out in half steps until the bus and next stop fit the uncovered area", () => {
    const next = { lat: 23.004, lng: 72.004 };
    const zoom = followZoom(bus, next, size, insets);
    expect(zoom).toBeLessThan(MAX_FOLLOW_ZOOM);
    expect(zoom * 2).toBe(Math.floor(zoom * 2));
    expect(framesBoth(bus, next, zoom, size, insets)).toBe(true);
    expect(framesBoth(bus, next, zoom + 0.5, size, insets)).toBe(false);
  });
  it("keeps the bus when the next stop is too far to show together", () => {
    expect(followZoom(bus, { lat: 23.2, lng: 72.2 }, size, insets)).toBe(MAX_FOLLOW_ZOOM);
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
    expect(followCenter(bus, undefined, Number.NaN, size, insets)).toEqual(bus);
  });
});
