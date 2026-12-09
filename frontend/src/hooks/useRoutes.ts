import { useCollection } from "./useCollection";

interface RouteWaypoint {
  lat: number;
  lng: number;
}

export interface RouteStop {
  id: string;
  name: string;
  shortName: string;
  lat: number;
  lng: number;
}

export interface RouteData {
  id: string;
  name: string; // e.g. "1A"
  color: string;
  waypoints: RouteWaypoint[];
  stops: RouteStop[];
  /** Pre-computed encoded polyline from Google Maps (stored in Firestore during seed) */
  polyline?: string;
  /** Independently routed legal road geometry for A → Z travel. */
  forwardPolyline?: string;
  /** Independently routed legal road geometry for Z → A travel. */
  reversePolyline?: string;
  /** Cache version: live maps require the detailed Routes API geometry. */
  polylineQuality?: "HIGH_QUALITY";
  /** Pre-computed route distance in meters */
  distanceMeters?: number;
  forwardDistanceMeters?: number;
  reverseDistanceMeters?: number;
  /** Pre-computed route duration string e.g. "600s" */
  duration?: string;
  forwardDuration?: string;
  reverseDuration?: string;
  /** Optimistic-concurrency version for all admin edits. Legacy routes are v0. */
  configVersion?: number;
  /** Morning pickup route: its automatic return stays passenger-visible. Default (absent) is admin-only (#662). */
  returnTripPassengerVisible?: boolean;
  /** Increments only when route-shaping inputs produce new road geometry. */
  geometryVersion?: number;
  /** View-only travel order for an active ride; never persisted on route documents. */
  rideDirection?: "forward" | "reverse";
}

/**
 * All routes from the Firestore `routes` collection, with loading and error
 * state. Each route carries its ordered stops and pre-computed geometry.
 */
export function useRoutes() {
  const { data: routes, loading, error, retry } = useCollection<RouteData>("routes");
  return { routes, loading, error, retry };
}
