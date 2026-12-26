import type { LatLng } from "../lib/polylineUtils";
import type { RideDirection } from "../lib/rideDirection";

/**
 * Which way a bus drives along its route, from its own movement alone. It
 * decides two things the endpoints cannot when the tracker was off there: that
 * a forward ride is over because the bus is on its way back, and the direction
 * of a ride whose first fix came between the endpoints.
 */

/** Net travel along the route that proves a direction: more than a wrong turn, a U-turn or GPS drift adds up to. */
export const ROUTE_TRAVEL_M = 600;
/** How long a ride first heard between its endpoints may have run already, so the stops before it can be credited as unobserved. */
export const UNHEARD_START_MS = 3 * 60 * 60_000;
/**
 * A fix this near a path may be anywhere on it within reach. It is wide on
 * purpose: drivers use parallel roads. On the ride of 14 Dec 2026 29% of the
 * fixes were over 60 m from the line, and with a 60 m corridor the bus crossing
 * an earlier part of the line at 18:14 looked like a turn back. The wider reach
 * covers the later part too, so nothing is claimed.
 */
const ON_PATH_M = 400;
/** Every fix of a window this long, and at least this many, must agree, so an outlier proves nothing. */
const WINDOW_MS = 20_000;
const WINDOW_FIXES = 5;
/** A longer pause between fixes starts the window again: the first fixes after an outage may be off. */
const WINDOW_GAP_MS = 60_000;

interface Reach { min: number; max: number }
interface Fix { at: number; forward: Reach | null; reverse: Reach | null }
export interface RouteTravel {
  fixes: Fix[];
  /** Furthest and least far the bus certainly was along each path so far, in metres. */
  forward: { most: number; least: number };
  reverse: { most: number; least: number };
}

export function newRouteTravel(): RouteTravel {
  return { fixes: [], forward: { most: -Infinity, least: Infinity }, reverse: { most: -Infinity, least: Infinity } };
}

const cosines = new WeakMap<readonly LatLng[], { x: Float64Array; y: Float64Array; along: Float64Array; cos: number }>();
function planar(path: readonly LatLng[]) {
  let entry = cosines.get(path);
  if (!entry) {
    const cos = Math.cos(path[0].lat * Math.PI / 180);
    const x = Float64Array.from(path, point => point.lng * 111_320 * cos), y = Float64Array.from(path, point => point.lat * 111_320);
    const along = new Float64Array(path.length);
    for (let i = 1; i < path.length; i += 1) along[i] = along[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
    cosines.set(path, entry = { x, y, along, cos });
  }
  return entry;
}

/**
 * Every place on `path` the point can be at, as the first and last one along
 * it: the nearest point of each separate pass within the corridor. A bus beside
 * two parts of the route gives both, so neither pass is guessed.
 */
export function pathReach(point: LatLng, path: readonly LatLng[]): Reach | null {
  if (path.length < 2 || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return null;
  const { x, y, along, cos } = planar(path);
  const px = point.lng * 111_320 * cos, py = point.lat * 111_320;
  let min = Infinity, max = -Infinity;
  // A pass is nearest where the distance stops falling and starts rising.
  let distance = Infinity, position = 0, falling = true;
  const passed = () => { if (falling && distance <= ON_PATH_M) { min = Math.min(min, position); max = Math.max(max, position); } };
  for (let i = 1; i < path.length; i += 1) {
    const dx = x[i] - x[i - 1], dy = y[i] - y[i - 1], length = dx * dx + dy * dy;
    const t = length > 0 ? Math.min(1, Math.max(0, ((px - x[i - 1]) * dx + (py - y[i - 1]) * dy) / length)) : 0;
    const here = Math.hypot(px - x[i - 1] - t * dx, py - y[i - 1] - t * dy);
    if (here > distance) { passed(); falling = false; } else if (here < distance) falling = true;
    distance = here;
    position = along[i - 1] + t * (along[i] - along[i - 1]);
  }
  passed();
  return max >= min ? { min, max } : null;
}

/**
 * Adds one reliable fix and says which direction the bus has proved, or null.
 * `reachedStop` is a stop the ride has already served: a forward ride cannot be
 * before it, also when the server that saw it get there has restarted.
 */
export function advanceRouteTravel(
  travel: RouteTravel,
  fix: LatLng & { timestamp: number },
  paths: { forward: readonly LatLng[]; reverse: readonly LatLng[] },
  reachedStop?: LatLng,
): RideDirection | null {
  const last = travel.fixes.at(-1);
  if (last && fix.timestamp <= last.at) return null;
  if (last && fix.timestamp - last.at > WINDOW_GAP_MS) travel.fixes = [];
  travel.fixes.push({ at: fix.timestamp, forward: pathReach(fix, paths.forward), reverse: pathReach(fix, paths.reverse) });
  // Keep the shortest tail that is long enough on both counts.
  while (travel.fixes.length > WINDOW_FIXES && fix.timestamp - travel.fixes[1].at >= WINDOW_MS) travel.fixes.shift();
  if (travel.fixes.length < WINDOW_FIXES || fix.timestamp - travel.fixes[0].at < WINDOW_MS) return null;

  const window = (side: "forward" | "reverse"): Reach | null => {
    const reaches = travel.fixes.map(entry => entry[side]);
    return reaches.some(reach => reach === null) ? null
      : { min: Math.min(...reaches.map(reach => reach!.min)), max: Math.max(...reaches.map(reach => reach!.max)) };
  };
  const forward = window("forward"), reverse = window("reverse");
  const served = reachedStop ? pathReach(reachedStop, paths.forward) : null;
  if (served) travel.forward.most = Math.max(travel.forward.most, served.min);
  const back = Boolean(forward && forward.max <= travel.forward.most - ROUTE_TRAVEL_M) ||
    Boolean(reverse && reverse.min >= travel.reverse.least + ROUTE_TRAVEL_M);
  const on = Boolean(forward && forward.min >= travel.forward.least + ROUTE_TRAVEL_M) ||
    Boolean(reverse && reverse.max <= travel.reverse.most - ROUTE_TRAVEL_M);
  // A proven direction starts the other count afresh, or a long drive one way
  // would hide the turn back at its end.
  if (on && !back) {
    if (forward) travel.forward.least = forward.max;
    if (reverse) travel.reverse.most = reverse.min;
  } else if (back && !on) {
    if (forward) travel.forward.most = forward.min;
    if (reverse) travel.reverse.least = reverse.max;
  }
  for (const [reach, bounds] of [[forward, travel.forward], [reverse, travel.reverse]] as const) {
    if (!reach) continue;
    bounds.most = Math.max(bounds.most, reach.min);
    bounds.least = Math.min(bounds.least, reach.max);
  }
  if (back === on) return null;
  return back ? "reverse" : "forward";
}
