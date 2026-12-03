import type { LatLng } from "./polyline";
import { snapToPolyline } from "./snapToPolyline";

/** A stop pin further than this from the route line cannot trigger arrival (same as the arrival radius). */
// Keep equal to STOP_ARRIVAL_GEOFENCE_M in backend/src/services/tripStateReducer.ts.
export const OFF_ROAD_STOP_THRESHOLD_M = 40;

export interface StopRoadOffset {
  /** Distance from the stop pin to the route line, in metres; null when there is no line to compare. */
  distanceM: number | null;
  offRoad: boolean;
  /** Nearest point on the route line; null when there is no line. */
  snapPoint: LatLng | null;
}

/** Distance of each stop pin to the route line, flagging pins beyond the arrival radius. */
export function stopRoadOffsets(
  stops: readonly LatLng[],
  path: readonly LatLng[],
): StopRoadOffset[] {
  return stops.map((stop) => {
    const result = snapToPolyline(stop, path, { maxDistanceM: Number.POSITIVE_INFINITY });
    if (!Number.isFinite(result.distanceM)) {
      return { distanceM: null, offRoad: false, snapPoint: null };
    }
    return {
      distanceM: result.distanceM,
      offRoad: result.distanceM > OFF_ROAD_STOP_THRESHOLD_M,
      snapPoint: result.point,
    };
  });
}
