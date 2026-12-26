import { ETA_SPEED_FLOOR_KMH } from "./etaConstants";

/** Dwell at each stop on the way, as in the map's own estimate (`busStopArrivalTimestamps`). */
const DWELL_MS = 45_000;
/** Road distance over straight-line distance when the route has no saved one. */
const DEFAULT_ROAD_FACTOR = 1.3;

interface Point { lat: number; lng: number }

function metresBetween(a: Point, b: Point): number {
  const y = (b.lat - a.lat) * 111_195;
  const x = (b.lng - a.lng) * 111_195 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  return Math.hypot(x, y);
}

/** How much longer the route's road is than the straight lines between its stops, from its saved road distance. */
export function roadFactor(route: { stops: readonly Point[]; distanceMeters?: number }): number {
  let straight = 0;
  for (let index = 1; index < route.stops.length; index += 1) straight += metresBetween(route.stops[index - 1], route.stops[index]);
  const factor = straight > 0 ? Number(route.distanceMeters) / straight : Number.NaN;
  // Outside this range the saved distance is not this stop list's.
  return factor >= 0.95 && factor <= 3 ? Math.max(1, factor) : DEFAULT_ROAD_FACTOR;
}

/**
 * Arrival time at every stop ahead of a bus, from what the page has with the
 * first live fix: its position, its next stop, and the route's stops and saved
 * road distance. It needs no road line, no map and no Google call, so an ETA
 * can show at once. The map's estimate along the road replaces it.
 */
export function quickStopArrivals(params: {
  bus: Point;
  route: { stops: readonly (Point & { id: string })[]; distanceMeters?: number };
  nextStopIndex: number;
  speedKmh: number;
  now: number;
}): Record<string, number> {
  const { bus, route, nextStopIndex, now } = params;
  const arrivals: Record<string, number> = {};
  if (!Number.isFinite(bus.lat) || !Number.isFinite(bus.lng)) return arrivals;
  const factor = roadFactor(route);
  const metresPerMs = Math.max(Number.isFinite(params.speedKmh) ? params.speedKmh : 0, ETA_SPEED_FLOOR_KMH) / 3_600;
  let at = now, from: Point = bus;
  for (let index = nextStopIndex; index < route.stops.length; index += 1) {
    const stop = route.stops[index];
    at += metresBetween(from, stop) * factor / metresPerMs + (index > nextStopIndex ? DWELL_MS : 0);
    arrivals[stop.id] = at;
    from = stop;
  }
  return arrivals;
}

/**
 * Keeps one bus's quick estimate in step with its road estimate: while the road
 * one is missing (the bus is off the line, or a reroute's line is loading) the
 * quick one is moved by how far the two last were apart, so the minutes do not
 * jump each time one takes over from the other.
 */
export class QuickArrivalAlignment {
  private ride: string | undefined;
  private offsets: Record<string, number> = {};

  apply(ride: string, road: Readonly<Record<string, number>>, quick: Readonly<Record<string, number>>, now: number): Record<string, number> {
    if (ride !== this.ride) { this.ride = ride; this.offsets = {}; }
    for (const [id, at] of Object.entries(road)) if (quick[id] !== undefined) this.offsets[id] = at - quick[id];
    const aligned: Record<string, number> = {};
    let previous = now;
    for (const [id, at] of Object.entries(quick)) aligned[id] = previous = Math.max(previous, at + (this.offsets[id] ?? 0));
    return aligned;
  }
}

/**
 * Fills stops the road estimate could not place (a pin off the road line, or no
 * usable line at all) from the quick one, continuing from the last stop that
 * has a road estimate, so the list never goes back in time.
 */
export function withQuickArrivals(
  road: Readonly<Record<string, number>>,
  quick: Readonly<Record<string, number>>,
  stops: readonly { id: string }[],
): Record<string, number> {
  const filled: Record<string, number> = {};
  let shift = 0, previous = Number.NEGATIVE_INFINITY;
  for (const { id } of stops) {
    const known = road[id];
    if (known !== undefined) {
      if (quick[id] !== undefined) shift = known - quick[id];
      filled[id] = known;
    } else if (quick[id] !== undefined) filled[id] = Math.max(quick[id] + shift, previous);
    else continue;
    previous = Math.max(previous, filled[id]);
  }
  // A filled stop may not come after the next stop the road estimate placed.
  let next = Number.POSITIVE_INFINITY;
  for (const { id } of [...stops].reverse()) {
    if (filled[id] === undefined) continue;
    if (road[id] === undefined) filled[id] = Math.min(filled[id], next);
    next = Math.min(next, filled[id]);
  }
  return filled;
}
