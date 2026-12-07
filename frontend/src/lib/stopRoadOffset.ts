import type { LatLng } from "./polyline";
import { snapToPolyline } from "./snapToPolyline";

/** A stop pin further than this from the route line cannot trigger arrival (same as the arrival radius). */
// Keep equal to STOP_ARRIVAL_GEOFENCE_M in backend/src/services/tripStateReducer.ts.
export const OFF_ROAD_STOP_THRESHOLD_M = 40;

export interface StopRoadOffset {
  /** Distance from the stop pin to the route line, in metres; null when the pin is not measured. */
  distanceM: number | null;
  offRoad: boolean;
  /** Nearest point on the route line; null when the pin is not measured. */
  snapPoint: LatLng | null;
  /**
   * The pin was added or moved after the line was computed. The line was not
   * routed through it, so its distance says nothing and it is not measured.
   */
  changedSinceLine: boolean;
}

/** Pin positions, by stop id, that the route line is known to fit. */
export type LinePins = ReadonlyMap<string, readonly LatLng[]>;

const samePosition = (a: LatLng, b: LatLng) => a.lat === b.lat && a.lng === b.lng;

/**
 * Distance of each stop pin to the route line, flagging pins beyond the arrival radius.
 * With `linePins`, only a pin at one of its stop's listed positions is measured.
 */
export function stopRoadOffsets(
  stops: readonly (LatLng & { id?: string })[],
  path: readonly LatLng[],
  linePins?: LinePins,
): StopRoadOffset[] {
  return stops.map((stop) => {
    if (path.length < 2) {
      return { distanceM: null, offRoad: false, snapPoint: null, changedSinceLine: false };
    }
    const known = linePins === undefined ||
      (stop.id !== undefined && (linePins.get(stop.id) ?? []).some((pin) => samePosition(pin, stop)));
    if (!known) {
      return { distanceM: null, offRoad: false, snapPoint: null, changedSinceLine: true };
    }
    const result = snapToPolyline(stop, path, { maxDistanceM: Number.POSITIVE_INFINITY });
    if (!Number.isFinite(result.distanceM)) {
      return { distanceM: null, offRoad: false, snapPoint: null, changedSinceLine: false };
    }
    return {
      distanceM: result.distanceM,
      offRoad: result.distanceM > OFF_ROAD_STOP_THRESHOLD_M,
      snapPoint: result.point,
      changedSinceLine: false,
    };
  });
}
