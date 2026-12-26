import type { DirectedRouteData } from "./rideDirection";

export interface PassengerStopEstimates {
  context: string;
  minutes: Record<string, number>;
  /** Stops the bus is at now, from the map's estimate before any minute is carried. Not an ETA: boarding uses it besides `minutes` (#666). */
  arrivingStopIds?: string[];
  /**
   * Stops the bus is a minute or less from (rounded up as `minutes` is), from
   * the map's estimate before any minute is carried; includes `arrivingStopIds`.
   * Not an ETA: boarding's one-minute attempt uses it besides `minutes` (#666).
   */
  withinMinuteStopIds?: string[];
  /** First stop the bus has not passed (backend currentStopIndex). */
  nextStopIndex?: number;
  /** Stop the bus is at now, acknowledged on arrival. */
  atStopIndex?: number;
  /** Passed stops the bus was never observed at. */
  unobservedStopIndices?: number[];
  unavailable?: string;
  /** The page's quick estimate, until the map's own is there. Shown like any other, but never a reason to board. */
  provisional?: true;
}

/** A map publication may only be used by controls for that exact itinerary and bus. */
export function stopEstimateContext(route: DirectedRouteData, busKey?: string, busRouteVersion?: number): string {
  return JSON.stringify([route.id, route.configVersion, route.geometryVersion, route.rideDirection,
    route.stops.map(stop => [stop.id, stop.lat, stop.lng]), busKey, busRouteVersion]);
}

export function stopEstimateLabel(estimates: PassengerStopEstimates | undefined, stopId: string, index: number): string {
  if (estimates?.atStopIndex === index && !estimates.unavailable) return "Bus is here";
  if (estimates?.nextStopIndex !== undefined && index < estimates.nextStopIndex) {
    return estimates.unobservedStopIndices?.includes(index) ? "Passed · not confirmed" : "Passed";
  }
  if (estimates?.unavailable) return estimates.unavailable;
  const minutes = estimates?.minutes[stopId];
  return typeof minutes === "number" && Number.isFinite(minutes)
    ? minutes === 0 ? "<1 min" : `${minutes} min`
    : "Calculating";
}
