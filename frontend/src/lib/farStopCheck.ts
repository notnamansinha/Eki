import { getDistanceMeters } from "./mapUtils";

/**
 * A place chosen from search that is further than this from every stop already on the route
 * needs the admin's confirmation. 25 km is well beyond the stop spacing of a campus or city
 * route yet catches a same-name place in another city (for example "Gota" 900 km away).
 */
export const FAR_STOP_CONFIRM_KM = 25;

/**
 * Distance in km from `place` to the nearest existing stop, when it exceeds
 * FAR_STOP_CONFIRM_KM; otherwise null. A route without located stops has nothing to compare, so null.
 */
export function farStopDistanceKm(
  place: { lat: number; lng: number },
  stops: readonly { lat: number; lng: number }[],
): number | null {
  const located = stops.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  if (located.length === 0) return null;
  const nearestM = Math.min(...located.map((s) => getDistanceMeters(place, s)));
  const km = nearestM / 1000;
  return km > FAR_STOP_CONFIRM_KM ? km : null;
}
