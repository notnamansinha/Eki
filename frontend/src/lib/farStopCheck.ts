import { SERVICE_AREA } from "@/config/maps";
import { getDistanceMeters } from "./mapUtils";

/**
 * A place chosen from search that is further than this from every stop already on the route
 * needs the admin's confirmation. 25 km is well beyond the stop spacing of a campus or city
 * route yet catches a same-name place in another city (for example "Gota" 900 km away).
 */
export const FAR_STOP_CONFIRM_KM = 25;

/** How far a searched place is, and whether that is from the route's stops or the service area. */
export interface FarStopWarning {
  km: number;
  from: "stops" | "service-area";
}

/**
 * Returns a warning when `place` is more than FAR_STOP_CONFIRM_KM from the nearest located stop,
 * or, on a route with no located stops yet, outside the service area (more than its radius from
 * the centre). Otherwise null.
 */
export function farStopWarning(
  place: { lat: number; lng: number },
  stops: readonly { lat: number; lng: number }[],
): FarStopWarning | null {
  const located = stops.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  if (located.length === 0) {
    const km = getDistanceMeters(place, SERVICE_AREA.center) / 1000;
    return km > SERVICE_AREA.radiusKm ? { km, from: "service-area" } : null;
  }
  const km = Math.min(...located.map((s) => getDistanceMeters(place, s))) / 1000;
  return km > FAR_STOP_CONFIRM_KM ? { km, from: "stops" } : null;
}
