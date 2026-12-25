/**
 * A bus's route schedule: time windows, in the service time zone, during
 * which its tracker runs one of the bus's assigned routes. For example
 * route_01 from 06:00 to 12:00 and route_02 from 17:00 to 21:00. A tracker
 * whose fix arrives inside a window for another route is moved to that route
 * at once, and a ride still open on the old route is ended
 * (`services/scheduledRouteSwitch.ts`).
 * Outside every window the tracker stays on the route it last ran.
 */
export interface RouteWindow {
  routeId: string;
  /** `HH:mm`, 24-hour, inclusive. */
  start: string;
  /** `HH:mm`, 24-hour, exclusive; later than `start` on the same day. */
  end: string;
}

export const MAX_ROUTE_WINDOWS = 12;
export const DEFAULT_SERVICE_TIME_ZONE = "Asia/Kolkata";
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const WINDOW_KEYS = ["end", "routeId", "start"];

export function minutesOfDay(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

export type RouteScheduleValidation =
  | { ok: true; windows: RouteWindow[] }
  | { ok: false; error: string };

/**
 * Checks a schedule an administrator submits. Windows must name an assigned
 * route, run forward within one day (`start` before `end`) and not overlap.
 * They are returned sorted by start. An absent value is an empty schedule.
 */
export function validateRouteSchedule(value: unknown, assignedRoutes: readonly string[]): RouteScheduleValidation {
  if (value === undefined || value === null) return { ok: true, windows: [] };
  if (!Array.isArray(value)) return { ok: false, error: "The route schedule must be a list of time windows." };
  if (value.length > MAX_ROUTE_WINDOWS) return { ok: false, error: `A vehicle can have at most ${MAX_ROUTE_WINDOWS} route time windows.` };
  const windows: RouteWindow[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        Object.keys(entry).sort().join(",") !== WINDOW_KEYS.join(",")) {
      return { ok: false, error: "Each time window needs exactly a route, a start and an end." };
    }
    const { routeId, start, end } = entry as Record<string, unknown>;
    if (typeof routeId !== "string" || !SAFE_ID.test(routeId) || !assignedRoutes.includes(routeId)) {
      return { ok: false, error: "Each time window must name one of the vehicle's assigned routes." };
    }
    if (typeof start !== "string" || typeof end !== "string" || !TIME.test(start) || !TIME.test(end)) {
      return { ok: false, error: "Time window start and end must be 24-hour HH:mm times." };
    }
    if (minutesOfDay(start) >= minutesOfDay(end)) {
      return { ok: false, error: `The ${start}–${end} window must end after it starts, on the same day.` };
    }
    windows.push({ routeId, start, end });
  }
  windows.sort((left, right) => minutesOfDay(left.start) - minutesOfDay(right.start));
  for (let index = 1; index < windows.length; index++) {
    const previous = windows[index - 1], current = windows[index];
    if (minutesOfDay(current.start) < minutesOfDay(previous.end)) {
      return { ok: false, error: `The ${previous.start}–${previous.end} and ${current.start}–${current.end} windows overlap.` };
    }
  }
  return { ok: true, windows };
}

/** The stored schedule as the tracker path reads it: anything invalid means no schedule, so no switching. */
export function storedRouteSchedule(value: unknown, assignedRoutes: readonly string[]): RouteWindow[] {
  const result = validateRouteSchedule(value, assignedRoutes);
  return result.ok ? result.windows : [];
}

// Ingest asks on every fix; building a formatter to check a zone costs about 0.5 ms.
const checkedZones = new Map<string, string>();

/** SERVICE_TIME_ZONE when it is a valid IANA zone, else Asia/Kolkata. */
export function serviceTimeZone(value = process.env.SERVICE_TIME_ZONE): string {
  const zone = value?.trim();
  if (!zone) return DEFAULT_SERVICE_TIME_ZONE;
  let checked = checkedZones.get(zone);
  if (checked === undefined) {
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: zone });
      checked = zone;
    } catch {
      checked = DEFAULT_SERVICE_TIME_ZONE;
    }
    if (checkedZones.size >= 16) checkedZones.clear();
    checkedZones.set(zone, checked);
  }
  return checked;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Minutes since local midnight in `timeZone` at the instant `at` (epoch ms). */
export function serviceMinuteOfDay(at: number, timeZone: string): number {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(new Date(at));
  const hour = Number(parts.find(part => part.type === "hour")?.value);
  const minute = Number(parts.find(part => part.type === "minute")?.value);
  return hour * 60 + minute;
}

/**
 * When the window of `routeId` that contains `at` began (epoch ms), or null
 * outside the route's windows. A ride or pause from before it belongs to an
 * earlier service.
 */
export function scheduledWindowStart(windows: readonly RouteWindow[] | undefined, routeId: string, at: number, timeZone: string): number | null {
  if (!windows?.length || !Number.isFinite(at)) return null;
  const minute = serviceMinuteOfDay(at, timeZone);
  const window = windows.find(entry => entry.routeId === routeId &&
    minutesOfDay(entry.start) <= minute && minute < minutesOfDay(entry.end));
  return window ? (Math.floor(at / 60_000) - (minute - minutesOfDay(window.start))) * 60_000 : null;
}

/** The route whose window contains `at`, or null outside every window. */
export function scheduledRouteAt(windows: readonly RouteWindow[] | undefined, at: number, timeZone: string): string | null {
  if (!windows?.length || !Number.isFinite(at)) return null;
  const minute = serviceMinuteOfDay(at, timeZone);
  return windows.find(window => minutesOfDay(window.start) <= minute && minute < minutesOfDay(window.end))?.routeId ?? null;
}
