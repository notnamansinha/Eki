import { describe, expect, it } from "vitest";
import { routeScheduleError, routeScheduleSummary, sameRouteSchedule, savedRouteSchedule } from "./busRouteSchedule";

const names: Record<string, string> = { route_01: "Vaishnodevi Circle", route_02: "Campus to Vaishnodevi" };
const name = (id: string) => names[id] ?? id;
const morning = { routeId: "route_01", start: "06:00", end: "12:00" };
const evening = { routeId: "route_02", start: "17:00", end: "21:00" };

describe("vehicle route schedule in Fleet & People", () => {
  it("accepts non-overlapping windows on assigned routes, back to back included", () => {
    expect(routeScheduleError([evening, morning], ["route_01", "route_02"], name)).toBeNull();
    expect(routeScheduleError([morning, { routeId: "route_02", start: "12:00", end: "13:00" }], ["route_01", "route_02"], name)).toBeNull();
    expect(routeScheduleError([], [], name)).toBeNull();
  });

  it("explains each refusal the backend would give", () => {
    expect(routeScheduleError([morning], ["route_02"], name)).toBe("The Vaishnodevi Circle time window names a route this vehicle is not assigned to. Assign the route or remove the window.");
    expect(routeScheduleError([{ ...morning, start: "" }], ["route_01"], name)).toBe("Enter a start and an end time for every time window.");
    expect(routeScheduleError([{ ...morning, start: "12:00", end: "06:00" }], ["route_01"], name)).toBe("The Vaishnodevi Circle window must end after it starts, on the same day.");
    expect(routeScheduleError([morning, { ...evening, start: "11:30" }], ["route_01", "route_02"], name)).toBe("The 06:00–12:00 and 11:30–21:00 windows overlap.");
    expect(routeScheduleError(Array.from({ length: 13 }, () => morning), ["route_01"], name)).toMatch(/at most 12/);
  });

  it("reads a saved schedule sorted by start, dropping malformed windows", () => {
    expect(savedRouteSchedule([evening, morning, { routeId: "route_01", start: "6:00", end: "7:00" }, null])).toEqual([morning, evening]);
    expect(savedRouteSchedule(undefined)).toEqual([]);
  });

  it("compares schedules as sets of windows and summarises them for the vehicle list", () => {
    expect(sameRouteSchedule([evening, morning], [morning, evening])).toBe(true);
    expect(sameRouteSchedule([morning], [morning, evening])).toBe(false);
    expect(sameRouteSchedule([morning], [{ ...morning, end: "11:00" }])).toBe(false);
    expect(routeScheduleSummary([evening, morning], name)).toBe("06:00–12:00 Vaishnodevi Circle · 17:00–21:00 Campus to Vaishnodevi");
  });
});
