import type { LatLng } from "./polyline";
import {
  positionAlongPolyline,
  preparePolylineDistanceIndex,
  type PolylineDistanceIndex,
} from "./polylineDistance";
import { snapToPolyline } from "./snapToPolyline";
import { ETA_SPEED_FLOOR_KMH } from "./etaConstants";
import { routeLegPaths } from "./routeLegPaths";

export interface EtaStopPoint {
  id: string;
  lat: number;
  lng: number;
}

interface StopProjectionEntry {
  path: readonly LatLng[];
  stopsKey: string;
  firstStopIndex: number;
  positions: ReadonlyMap<string, number | null>;
  legs: ReadonlyMap<number, LatLng[]>;
  offsets: ReadonlyMap<number, number>;
}

function stopProjectionKey(stop: EtaStopPoint): string {
  return JSON.stringify([stop.id, stop.lat, stop.lng]);
}

/** Nearest road position for `point` that is not before `from` metres, or null. */
function positionAtOrAfter(point: LatLng, index: PolylineDistanceIndex, from: number, maxDistanceM: number): number | null {
  const { path, cumulative } = index;
  let best: { position: number; distanceM: number } | undefined;
  for (let segment = 0; segment < path.length - 1; segment++) {
    if (cumulative[segment + 1] < from - 0.01) continue;
    const snap = snapToPolyline(point, [path[segment], path[segment + 1]], { maxDistanceM });
    if (!snap.snapped) continue;
    const position = cumulative[segment] + snap.segmentFraction * (cumulative[segment + 1] - cumulative[segment]);
    if (position < from - 0.01) continue;
    if (!best || snap.distanceM < best.distanceM) best = { position, distanceM: snap.distanceM };
  }
  return best?.position ?? null;
}

/** Owned by one map instance; route switches and unmount discard its entries. */
export class StopProjectionCache {
  private readonly entries = new Map<string, StopProjectionEntry>();
  private static readonly MAX_ENTRIES = 16;

  positions(routeKey: string, path: readonly LatLng[], stops: readonly EtaStopPoint[], firstStopIndex = 0): ReadonlyMap<string, number | null> {
    // Check coordinates as well as IDs: an edit may reuse a route version until
    // the authoritative version update arrives.
    const stopsKey = JSON.stringify(stops.map((stop) => [stop.id, stop.lat, stop.lng]));
    const existing = this.entries.get(routeKey);
    if (existing?.path === path && existing.stopsKey === stopsKey && existing.firstStopIndex === firstStopIndex) return existing.positions;
    const positions = new Map<string, number | null>();
    const offsets = new Map<number, number>();
    let legs: ReadonlyMap<number, LatLng[]> = new Map();
    // Independent nearest-point projections pick the first visit on a loop
    // or return road. Use the same ordered itinerary as the route renderer
    // whenever this is a complete configured path. Partial reroutes retain
    // their existing per-stop projections until their own itinerary is known.
    const itinerary = routeLegPaths(path, stops, firstStopIndex);
    if (stops.length > 1 && itinerary.size > 0 && itinerary.size === stops.length - Math.max(1, firstStopIndex)) {
      legs = itinerary;
      let distance = 0;
      if (firstStopIndex === 0) positions.set(stopProjectionKey(stops[0]), 0);
      for (let stopIndex = Math.max(1, firstStopIndex); stopIndex < stops.length; stopIndex++) {
        offsets.set(stopIndex, distance);
        const cumulative = preparePolylineDistanceIndex(legs.get(stopIndex)!).cumulative;
        distance += cumulative[cumulative.length - 1];
        positions.set(stopProjectionKey(stops[stopIndex]), distance);
      }
    } else {
      // The path cannot be cut into exact legs (a stop is off the road, or two
      // stops share a point). Still keep itinerary order: each required stop
      // is placed at or after the previous one, so a return road or loop never
      // prices a later stop on an earlier visit. Without this the list flipped
      // between this model and the ordered one on every reroute (#667).
      const index = preparePolylineDistanceIndex(path);
      let cursor = 0;
      stops.forEach((stop, stopIndex) => {
        if (stopIndex < firstStopIndex) {
          // Outside this path's itinerary: keep the independent projection.
          positions.set(stopProjectionKey(stop), positionAlongPolyline(stop, index));
          return;
        }
        // Leg cutting's 100 m stop tolerance, so a stop it accepts is placed here too.
        const position = positionAtOrAfter(stop, index, cursor, 100);
        positions.set(stopProjectionKey(stop), position);
        if (position !== null) cursor = position;
      });
    }
    this.entries.delete(routeKey);
    this.entries.set(routeKey, { path, stopsKey, firstStopIndex, positions, legs, offsets });
    if (this.entries.size > StopProjectionCache.MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    return positions;
  }

  /** Project on the authoritative active leg so repeated road visits differ. */
  busPosition(routeKey: string, point: LatLng, heading: number, nextStopIndex: number): number | null {
    const entry = this.entries.get(routeKey);
    if (!entry) return null;
    const legIndex = Math.max(1, nextStopIndex);
    const leg = entry.legs.get(legIndex);
    const position = positionAlongPolyline(point, preparePolylineDistanceIndex(leg ?? entry.path), { headingDegrees: heading });
    if (!leg) return position;
    if (position !== null) return position + entry.offsets.get(legIndex)!;
    // The bus ran past the next stop before currentStopIndex moved on (#667):
    // place it on the rest of the path, never before the active leg, instead
    // of dropping every ETA to "Calculating".
    return positionAtOrAfter(point, preparePolylineDistanceIndex(entry.path), entry.offsets.get(legIndex)!, 50);
  }

  clear(): void { this.entries.clear(); }
  get size(): number { return this.entries.size; }
}

/**
 * First stop a bus's ETA covers. A dynamic reroute can leave out stops the bus
 * had already passed before the backend credits them (#659): its line then
 * starts after the published next stop. Those stops are behind the bus and get
 * no ETA ("Calculating") rather than one projected onto the start of the line.
 */
export function etaItineraryStartIndex(nextStopIndex: number, dynamicFirstStopIndex?: number): number {
  return dynamicFirstStopIndex !== undefined && Number.isSafeInteger(dynamicFirstStopIndex) &&
    dynamicFirstStopIndex > nextStopIndex ? dynamicFirstStopIndex : nextStopIndex;
}

/**
 * Compute arrival timestamps for the stops ahead of a single bus, measured
 * along that BUS's own path. Each bus carries its own active path (a dynamic
 * reroute when it has one, else the shared configured path), so a reroute on
 * one bus never leaks into another bus's ETA.
 *
 * Math mirrors the legacy passenger-map loop: 45s dwell per intermediate stop
 * and a configurable speed floor.
 *
 * The estimate is responsive only: it follows the bus's position and speed and
 * never adds the admin's Live Ops delay. Admin-set times belong to the Routes
 * tab's published schedule.
 */
export function busStopArrivalTimestamps(params: {
  busPoint: { lat: number; lng: number };
  heading: number;
  speedKmh: number;
  path: readonly LatLng[];
  remainingStops: readonly EtaStopPoint[];
  now: number;
  stopPositions?: ReadonlyMap<string, number | null>;
  busPathPosition?: number | null;
}): Record<string, number> {
  const index = preparePolylineDistanceIndex(params.path);
  const busPathPosition = params.busPathPosition !== undefined
    ? params.busPathPosition
    : positionAlongPolyline(params.busPoint, index, { headingDegrees: params.heading });
  const speedKmh = Math.max(
    params.speedKmh || ETA_SPEED_FLOOR_KMH,
    ETA_SPEED_FLOOR_KMH,
  );
  const speedMs = speedKmh / 3.6;
  const arrivals: Record<string, number> = {};
  const DWELL_SECONDS = 45;
  // The bus has no usable position on its path (for example the projection is
  // still unknown). Mixing straight-line distances with path distances gave
  // non-monotonic lists, so publish nothing and let the UI show "Calculating".
  if (busPathPosition === null) return arrivals;
  let previousArrival = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < params.remainingStops.length; i += 1) {
    const stop = params.remainingStops[i];
    const projectionKey = stopProjectionKey(stop);
    const stopPathPosition = params.stopPositions?.has(projectionKey)
      ? params.stopPositions.get(projectionKey) ?? null
      : positionAlongPolyline(stop, index);
    if (stopPathPosition === null) continue;
    // Signed distance: a stop behind or beside the bus is zero metres away, not
    // |behind| metres, so it can never look closer than a stop that is ahead.
    const accumDistMeters = Math.max(0, stopPathPosition - busPathPosition);
    let totalSeconds = accumDistMeters / speedMs;
    if (i > 0) totalSeconds += i * DWELL_SECONDS;
    // Each stop arrives at least one dwell after the previous published stop.
    const arrival = Math.max(params.now + totalSeconds * 1000, previousArrival + DWELL_SECONDS * 1000);
    arrivals[stop.id] = arrival;
    previousArrival = arrival;
  }

  return arrivals;
}
