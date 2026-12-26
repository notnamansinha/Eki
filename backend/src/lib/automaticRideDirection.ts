import { haversineMeters } from "./geo";
import type { RideDirection } from "./rideDirection";

interface Coordinate {
  lat: number;
  lng: number;
}

/** Authoritative radius for selecting a new ride direction at an endpoint. */
export const ENDPOINT_GEOFENCE_M = 10;
/** @deprecated Use ENDPOINT_GEOFENCE_M for new direction inference. */
export const DIRECTION_INFERENCE_RADIUS_M = ENDPOINT_GEOFENCE_M;
/** Parked return readiness after confirmed completion; never marks a stop arrived. */
/**
 * A bus stopped within this distance of the terminus pin has arrived: it may
 * have parked in a bay or beyond the pin (issue #661, 102 m).
 */
export const TERMINAL_COMPLETION_RADIUS_M = 120;
/** Never below the terminal completion radius, or a ride completed that far out could not turn around. */
export const TURNAROUND_ARRIVAL_RADIUS_M = Math.max(75, TERMINAL_COMPLETION_RADIUS_M);
export const TURNAROUND_TELEMETRY_MAX_AGE_MS = 60_000;
/**
 * First and last stops this close are one place: the route is a loop. It is
 * tighter than the reducer's 80 m shared-stop distance (twice the 40 m arrival
 * corridor; it was 30 m with the old 15 m geofence), so a route whose ends are
 * 30 to 80 m apart turns around as a linear route.
 */
export const LOOP_ENDPOINT_M = 30;
export const DIRECTION_INFERENCE_MAX_HDOP = 4;
export const DIRECTION_INFERENCE_MAX_FUTURE_MS = 10_000;

export interface DirectionInferenceTelemetry {
  now: number;
  timestamp: number;
  motionState: unknown;
  gpsHdop: unknown;
  position: Coordinate;
}

function validCoordinate(value: Coordinate | null | undefined): value is Coordinate {
  return Boolean(
    value &&
    Number.isFinite(value.lat) &&
    Number.isFinite(value.lng),
  );
}

/**
 * Infers a fresh ride only when the bus is unambiguously near one endpoint.
 * Mid-route, stale and overlapping-endpoint cases deliberately return null so
 * the backend never invents a direction from a noisy heading sample.
 */
export function inferRideDirectionAtEndpoint(
  stops: readonly Coordinate[],
  position: Coordinate,
  radiusMeters = ENDPOINT_GEOFENCE_M,
): RideDirection | null {
  if (
    stops.length < 2 ||
    !validCoordinate(position) ||
    !validCoordinate(stops[0]) ||
    !validCoordinate(stops.at(-1)) ||
    !Number.isFinite(radiusMeters) ||
    radiusMeters <= 0
  ) {
    return null;
  }
  const nearForwardOrigin = haversineMeters(position, stops[0]) <= radiusMeters;
  const nearReverseOrigin =
    haversineMeters(position, stops.at(-1)!) <= radiusMeters;
  if (nearForwardOrigin === nearReverseOrigin) return null;
  return nearReverseOrigin ? "reverse" : "forward";
}

/**
 * Resolves a direction only from a fresh, reliable, stopped hardware fix at
 * exactly one endpoint. Callers deliberately receive null for every ambiguous
 * case so they can retain an explicit pending state instead of guessing.
 */
export function inferRideDirectionFromTelemetry(
  stops: readonly Coordinate[],
  telemetry: DirectionInferenceTelemetry,
  radiusMeters = ENDPOINT_GEOFENCE_M,
): RideDirection | null {
  if (
    !Number.isFinite(telemetry.now) ||
    !Number.isFinite(telemetry.timestamp) ||
    telemetry.timestamp > telemetry.now + DIRECTION_INFERENCE_MAX_FUTURE_MS ||
    telemetry.now - telemetry.timestamp > TURNAROUND_TELEMETRY_MAX_AGE_MS ||
    telemetry.motionState !== "stopped" ||
    typeof telemetry.gpsHdop !== "number" ||
    !Number.isFinite(telemetry.gpsHdop) ||
    telemetry.gpsHdop < 0 ||
    telemetry.gpsHdop > DIRECTION_INFERENCE_MAX_HDOP
  ) {
    return null;
  }
  return inferRideDirectionAtEndpoint(stops, telemetry.position, radiusMeters);
}

export function oppositeRideDirection(direction: RideDirection): RideDirection {
  return direction === "forward" ? "reverse" : "forward";
}

/**
 * Direction of the ride the automatic turnaround arms after a completion. A
 * linear route turns around; a loop ends where it starts, so its next lap
 * keeps the direction it was driven in instead of running the loop backwards.
 */
export function automaticTurnaroundDirection(stops: readonly Coordinate[], completed: RideDirection): RideDirection {
  const first = stops[0];
  const last = stops.at(-1);
  const loop = stops.length >= 2 && validCoordinate(first) && validCoordinate(last) &&
    haversineMeters(first, last) <= LOOP_ENDPOINT_M;
  return loop ? completed : oppositeRideDirection(completed);
}

/**
 * Whether a ride in this direction is only the bus's drive back to the first
 * stop, which passengers neither see nor board (#662): any reverse ride of a
 * linear route that does not set `returnTripPassengerVisible: true` (a morning
 * pickup route). It holds however the ride began: armed after a completed
 * forward ride, or started because the tracker came back at the last stop or
 * on the way back.
 */
export function isAdminOnlyDirection(
  direction: RideDirection,
  route: { stops?: unknown; returnTripPassengerVisible?: unknown } | undefined,
): boolean {
  if (direction !== "reverse" || route?.returnTripPassengerVisible === true) return false;
  const stops = Array.isArray(route?.stops) ? route.stops as Coordinate[] : [];
  return automaticTurnaroundDirection(stops, "forward") === "reverse";
}

interface TurnaroundReadinessInput {
  now: number;
  telemetryTimestamp: number;
  eligibleAt: number;
  minimumSampleTimestamp?: number;
  motionState: unknown;
  gpsHdop?: unknown;
  position: Coordinate;
  destination: Coordinate;
}

/** Requires a fresh stopped fix at the completed destination after the dwell. */
export function automaticTurnaroundIsReady(
  input: TurnaroundReadinessInput,
  radiusMeters = TURNAROUND_ARRIVAL_RADIUS_M,
): boolean {
  return (
    Number.isFinite(input.now) &&
    Number.isFinite(input.telemetryTimestamp) &&
    Number.isFinite(input.eligibleAt) &&
    input.eligibleAt > 0 &&
    input.now >= input.eligibleAt &&
    input.telemetryTimestamp >= (Number.isFinite(input.minimumSampleTimestamp) ? input.minimumSampleTimestamp! : input.eligibleAt) &&
    input.telemetryTimestamp <= input.now + 10_000 &&
    input.now - input.telemetryTimestamp <= TURNAROUND_TELEMETRY_MAX_AGE_MS &&
    input.motionState === "stopped" &&
    typeof input.gpsHdop === "number" && Number.isFinite(input.gpsHdop) &&
    input.gpsHdop >= 0 && input.gpsHdop <= DIRECTION_INFERENCE_MAX_HDOP &&
    validCoordinate(input.position) &&
    validCoordinate(input.destination) &&
    Number.isFinite(radiusMeters) &&
    radiusMeters > 0 &&
    haversineMeters(input.position, input.destination) <= radiusMeters
  );
}
