import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SERVICE_TIME_ZONE,
  scheduledRouteAt,
  scheduledWindowStart,
  serviceMinuteOfDay,
  serviceTimeZone,
  storedRouteSchedule,
  validateRouteSchedule,
} from "./busRouteSchedule";

const routes = ["route_01", "route_02"];
const day = [{ routeId: "route_01", start: "06:00", end: "12:00" }, { routeId: "route_02", start: "17:00", end: "21:00" }];
/** 2026-12-15 at HH:mm India time (UTC+05:30), as epoch ms. */
const ist = (hhmm: string) => Date.UTC(2026, 11, 15, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)) ) - 330 * 60_000;

describe("bus route schedule", () => {
  it("accepts non-overlapping windows on assigned routes and sorts them by start", () => {
    expect(validateRouteSchedule([...day].reverse(), routes)).toEqual({ ok: true, windows: day });
    expect(validateRouteSchedule(undefined, routes)).toEqual({ ok: true, windows: [] });
    // Back-to-back windows touch but do not overlap.
    expect(validateRouteSchedule([{ routeId: "route_01", start: "06:00", end: "12:00" }, { routeId: "route_02", start: "12:00", end: "13:00" }], routes).ok).toBe(true);
  });

  it("refuses a window on an unassigned route, a backwards or malformed time, an overlap or extra fields", () => {
    for (const schedule of [
      [{ routeId: "route_03", start: "06:00", end: "12:00" }],
      [{ routeId: "route_01", start: "12:00", end: "12:00" }],
      [{ routeId: "route_01", start: "21:00", end: "06:00" }],
      [{ routeId: "route_01", start: "24:00", end: "23:00" }],
      [{ routeId: "route_01", start: "06:00", end: "12:00" }, { routeId: "route_02", start: "11:59", end: "13:00" }],
      [{ routeId: "route_01", start: "06:00", end: "12:00", note: "x" }],
      [{ routeId: "route_01", start: "06:00" }],
      "06:00-12:00",
    ]) {
      expect(validateRouteSchedule(schedule, routes).ok).toBe(false);
    }
  });

  it("reads an invalid stored schedule as none, so a tracker never switches on it", () => {
    expect(storedRouteSchedule([{ routeId: "route_03", start: "06:00", end: "12:00" }], routes)).toEqual([]);
    expect(storedRouteSchedule(day, routes)).toEqual(day);
  });

  it("names the route whose window contains the instant, start inclusive and end exclusive, in India time", () => {
    const zone = DEFAULT_SERVICE_TIME_ZONE;
    expect(serviceMinuteOfDay(ist("06:00"), zone)).toBe(360);
    expect(scheduledRouteAt(day, ist("05:59"), zone)).toBeNull();
    expect(scheduledRouteAt(day, ist("06:00"), zone)).toBe("route_01");
    expect(scheduledRouteAt(day, ist("11:59"), zone)).toBe("route_01");
    expect(scheduledRouteAt(day, ist("12:00"), zone)).toBeNull();
    expect(scheduledRouteAt(day, ist("18:00"), zone)).toBe("route_02");
    expect(scheduledRouteAt(day, ist("21:00"), zone)).toBeNull();
    expect(scheduledRouteAt([], ist("18:00"), zone)).toBeNull();
    // The same instant is 12:30 UTC, outside both windows read in UTC.
    expect(scheduledRouteAt(day, ist("18:00"), "UTC")).toBeNull();
  });

  it("tells when the route's current window began, to the minute, and null outside its windows", () => {
    const zone = DEFAULT_SERVICE_TIME_ZONE;
    expect(scheduledWindowStart(day, "route_02", ist("18:00") + 34_567, zone)).toBe(scheduledWindowStart(day, "route_02", ist("20:59"), zone));
    const start = scheduledWindowStart(day, "route_02", ist("18:00") + 34_567, zone)!;
    expect(scheduledRouteAt(day, start, zone)).toBe("route_02");
    expect(scheduledRouteAt(day, start - 1, zone)).not.toBe("route_02");
    expect(scheduledWindowStart(day, "route_01", ist("06:00"), zone)).toBe(ist("06:00"));
    // Another route's window, no window and no schedule are no service of this route.
    expect(scheduledWindowStart(day, "route_01", ist("18:00"), zone)).toBeNull();
    expect(scheduledWindowStart(day, "route_01", ist("12:00"), zone)).toBeNull();
    expect(scheduledWindowStart([], "route_01", ist("06:00"), zone)).toBeNull();
    expect(scheduledWindowStart(undefined, "route_01", ist("06:00"), zone)).toBeNull();
  });

  it("reads SERVICE_TIME_ZONE, falling back to Asia/Kolkata when it is empty or not a time zone", () => {
    expect(serviceTimeZone("Europe/London")).toBe("Europe/London");
    expect(serviceTimeZone(undefined)).toBe("Asia/Kolkata");
    expect(serviceTimeZone(" ")).toBe("Asia/Kolkata");
    expect(serviceTimeZone("Not/AZone")).toBe("Asia/Kolkata");
  });

  it("checks a time zone once, not on every fix (a formatter costs about 0.5 ms to build)", () => {
    const built = vi.spyOn(Intl, "DateTimeFormat");
    try {
      for (let fix = 0; fix < 5; fix++) {
        expect(serviceTimeZone("Asia/Kathmandu")).toBe("Asia/Kathmandu");
        expect(scheduledRouteAt(day, ist("18:00"), "Asia/Kathmandu")).toBe("route_02");
      }
      expect(built.mock.calls.length).toBeLessThanOrEqual(2);
    } finally { built.mockRestore(); }
  });
});
