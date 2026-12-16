/**
 * A vehicle's route schedule as Fleet & People edits it: time windows in the
 * service time zone during which its trackers run one of its assigned routes.
 * The backend (`backend/src/lib/busRouteSchedule.ts`) applies the same rules
 * and is authoritative; these checks only explain a refusal before saving.
 */
export interface RouteWindow {
  routeId: string;
  /** `HH:mm`, inclusive. */
  start: string;
  /** `HH:mm`, exclusive, after `start` on the same day. */
  end: string;
}

export const MAX_ROUTE_WINDOWS = 12;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function minutesOfDay(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

/** Windows sorted by start time, as the backend stores them. */
export function sortedRouteSchedule(windows: readonly RouteWindow[]): RouteWindow[] {
  return [...windows].sort((left, right) => minutesOfDay(left.start) - minutesOfDay(right.start));
}

/** The saved schedule of a vehicle record, keeping only well-formed windows. */
export function savedRouteSchedule(value: unknown): RouteWindow[] {
  if (!Array.isArray(value)) return [];
  return sortedRouteSchedule(value.filter((entry): entry is RouteWindow =>
    !!entry && typeof entry === "object" &&
    typeof (entry as RouteWindow).routeId === "string" &&
    typeof (entry as RouteWindow).start === "string" && TIME.test((entry as RouteWindow).start) &&
    typeof (entry as RouteWindow).end === "string" && TIME.test((entry as RouteWindow).end)));
}

export function sameRouteSchedule(left: readonly RouteWindow[], right: readonly RouteWindow[]): boolean {
  const a = sortedRouteSchedule(left), b = sortedRouteSchedule(right);
  return a.length === b.length && a.every((window, index) =>
    window.routeId === b[index].routeId && window.start === b[index].start && window.end === b[index].end);
}

/** Null when the schedule can be saved, else the reason in words an administrator can act on. */
export function routeScheduleError(
  windows: readonly RouteWindow[],
  assignedRoutes: readonly string[],
  routeName: (routeId: string) => string = routeId => routeId,
): string | null {
  if (windows.length > MAX_ROUTE_WINDOWS) return `A vehicle can have at most ${MAX_ROUTE_WINDOWS} route time windows.`;
  for (const window of windows) {
    if (!assignedRoutes.includes(window.routeId)) {
      return `The ${routeName(window.routeId)} time window names a route this vehicle is not assigned to. Assign the route or remove the window.`;
    }
    if (!TIME.test(window.start) || !TIME.test(window.end)) return "Enter a start and an end time for every time window.";
    if (minutesOfDay(window.start) >= minutesOfDay(window.end)) {
      return `The ${routeName(window.routeId)} window must end after it starts, on the same day.`;
    }
  }
  const sorted = sortedRouteSchedule(windows);
  for (let index = 1; index < sorted.length; index++) {
    if (minutesOfDay(sorted[index].start) < minutesOfDay(sorted[index - 1].end)) {
      return `The ${sorted[index - 1].start}–${sorted[index - 1].end} and ${sorted[index].start}–${sorted[index].end} windows overlap.`;
    }
  }
  return null;
}

/** "06:00–12:00 Vaishnodevi Circle · 17:00–21:00 Campus to Vaishnodevi" for the vehicle list. */
export function routeScheduleSummary(windows: readonly RouteWindow[], routeName: (routeId: string) => string): string {
  return sortedRouteSchedule(windows).map(window => `${window.start}–${window.end} ${routeName(window.routeId)}`).join(" · ");
}
