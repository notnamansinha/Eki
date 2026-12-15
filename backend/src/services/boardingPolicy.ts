import { randomBytes, timingSafeEqual } from "node:crypto";
import { haversineMeters } from "../lib/geo";
import { stopsInRideDirection, type RideDirection } from "../lib/rideDirection";

export const BOARDING_CODE_LENGTH = 8;
export const MAX_JOIN_FIX_AGE_MS = 60_000;
export const MAX_JOIN_FIX_FUTURE_MS = 10_000;
/**
 * The bus's own fix within this distance of the boarding stop counts as the
 * bus at that stop, while stop progress has not marked it yet. Only the bus's
 * position is measured; the passenger's location is never asked for or used.
 */
export const BOARDING_STOP_RADIUS_M = 150;

const BOARDING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BOARDING_CODE = new RegExp(`^[${BOARDING_ALPHABET}]{${BOARDING_CODE_LENGTH}}$`);

export interface RouteStop {
  id?: unknown;
}

export interface LiveBoardingProjection {
  sessionId?: unknown;
  busId?: unknown;
  routeId?: unknown;
  status?: unknown;
  deviceState?: unknown;
  motionState?: unknown;
  lat?: unknown;
  lng?: unknown;
  timestamp?: unknown;
  /** First stop of this ride the bus has not passed, in travel order (the worker's progress). */
  currentStopIndex?: unknown;
  /** The stop the bus is at, recorded for one session. */
  atStop?: unknown;
}

/** A boarding stop as the worker tracks it: an ID and valid coordinates. */
export interface RideStop {
  id: string;
  lat: number;
  lng: number;
}

/**
 * Where a ride's bus is, relative to a passenger's trip:
 * - `reached`: the bus is at the boarding stop or has passed it;
 * - `not_yet`: the bus has not reached the boarding stop;
 * - `trip_passed`: the bus has passed the destination too, so the trip is over;
 * - `unavailable`: there is no live record or fresh fix to judge by.
 */
export type BoardingStopArrival = "reached" | "not_yet" | "trip_passed" | "unavailable";

export function normalizeBoardingCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.toUpperCase().replace(/[\s-]/g, "");
  return BOARDING_CODE.test(normalized) ? normalized : null;
}

export function generateBoardingCode(bytes = randomBytes(BOARDING_CODE_LENGTH)): string {
  if (bytes.length < BOARDING_CODE_LENGTH) {
    throw new Error("Insufficient randomness for a boarding code.");
  }
  // The alphabet has exactly 32 symbols, so byte % 32 introduces no modulo bias.
  return Array.from(bytes.subarray(0, BOARDING_CODE_LENGTH), (byte) =>
    BOARDING_ALPHABET[byte % BOARDING_ALPHABET.length]
  ).join("");
}

export function boardingCodesMatch(expected: unknown, candidate: unknown): boolean {
  const left = normalizeBoardingCode(expected);
  const right = normalizeBoardingCode(candidate);
  if (!left || !right) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

export function validateStopSelection(
  stops: unknown,
  boardingStopId: unknown,
  alightingStopId: unknown,
  direction: "forward" | "reverse",
): { boardingStopId: string; alightingStopId: string } | null {
  if (!Array.isArray(stops) || stops.length < 2) return null;
  if (
    typeof boardingStopId !== "string" ||
    !SAFE_ID.test(boardingStopId)
  ) {
    return null;
  }
  if (typeof alightingStopId !== "string" || !SAFE_ID.test(alightingStopId)) {
    return null;
  }

  const stopIds = stops.map((stop: RouteStop) =>
    typeof stop?.id === "string" && SAFE_ID.test(stop.id) ? stop.id : null
  );
  if (direction === "reverse") stopIds.reverse();
  const boardingIndex = stopIds.indexOf(boardingStopId);
  const normalizedAlighting = alightingStopId;
  const alightingIndex = stopIds.indexOf(normalizedAlighting);
  if (
    boardingIndex < 0 ||
    alightingIndex <= boardingIndex
  ) {
    return null;
  }
  return { boardingStopId, alightingStopId: normalizedAlighting };
}

export function validateLiveBoardingProjection(
  live: LiveBoardingProjection | null,
  expected: { sessionId: string; busId: string; routeId: string },
  now = Date.now(),
): { lat: number; lng: number } | null {
  if (
    !live ||
    live.sessionId !== expected.sessionId ||
    live.busId !== expected.busId ||
    live.routeId !== expected.routeId ||
    live.status !== "active" ||
    live.deviceState === "offline" ||
    live.motionState === "uncertain"
  ) {
    return null;
  }
  // Reject malformed projections instead of coercing missing values to zero.
  if (typeof live.lat !== "number" || typeof live.lng !== "number") return null;
  const lat = live.lat;
  const lng = live.lng;
  const timestamp = Number(live.timestamp);
  if (
    !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    !Number.isFinite(lng) || lng < -180 || lng > 180 ||
    !Number.isFinite(timestamp) ||
    timestamp > now + MAX_JOIN_FIX_FUTURE_MS ||
    now - timestamp > MAX_JOIN_FIX_AGE_MS
  ) {
    return null;
  }
  return { lat, lng };
}

/**
 * A route's stops as the trip-state worker indexes them: only stops with
 * valid coordinates, in this ride's travel order. `currentStopIndex` and
 * `atStop.index` count along this list.
 */
export function rideStopsForBoarding(stops: unknown, direction: RideDirection): RideStop[] {
  if (!Array.isArray(stops)) return [];
  const tracked = stops.filter((stop): stop is { id?: unknown; lat: number; lng: number } =>
    Number.isFinite(stop?.lat) && stop.lat >= -90 && stop.lat <= 90 &&
    Number.isFinite(stop?.lng) && stop.lng >= -180 && stop.lng <= 180,
  ).map(stop => ({ id: typeof stop.id === "string" ? stop.id : "", lat: stop.lat, lng: stop.lng }));
  return stopsInRideDirection(tracked, direction);
}

function stopIndexOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Whether this ride's bus has reached the passenger's boarding stop, judged
 * from the bus alone. The stop has been reached when the worker's progress for
 * this session puts it behind the bus or has the bus at it, or when the bus's
 * own fresh fix is within BOARDING_STOP_RADIUS_M of the stop it is heading to
 * (an origin not yet marked before departure, or a stop pinned beside the
 * road). A later stop is never reached by the fix: closely spaced stops, a
 * loop or an out-and-back's opposite kerbs can put its pin beside a bus that
 * has stops to pass first.
 */
export function boardingStopArrival(
  live: LiveBoardingProjection | null,
  expected: { sessionId: string; busId: string; routeId: string },
  rideStops: readonly RideStop[],
  trip: { boardingStopId: string; alightingStopId: string },
  now = Date.now(),
): BoardingStopArrival {
  if (
    !live ||
    live.sessionId !== expected.sessionId ||
    live.busId !== expected.busId ||
    live.routeId !== expected.routeId ||
    live.status !== "active"
  ) {
    return "unavailable";
  }
  const boardingIndex = rideStops.findIndex(stop => stop.id === trip.boardingStopId);
  const alightingIndex = rideStops.findIndex(stop => stop.id === trip.alightingStopId);
  if (boardingIndex < 0 || alightingIndex <= boardingIndex) return "unavailable";

  const current = stopIndexOf(live.currentStopIndex);
  const atStop = live.atStop as { sessionId?: unknown; index?: unknown } | null | undefined;
  const atIndex = atStop && typeof atStop === "object" && atStop.sessionId === expected.sessionId
    ? stopIndexOf(atStop.index) : undefined;
  if (current !== undefined) {
    // At the destination a passenger may still be boarding; past it, the trip is over.
    if (alightingIndex < current && atIndex !== alightingIndex) return "trip_passed";
    if (boardingIndex < current || atIndex === boardingIndex) return "reached";
    if (boardingIndex > current) return "not_yet";
  } else if (atIndex === boardingIndex) {
    return "reached";
  }

  const bus = validateLiveBoardingProjection(live, expected, now);
  if (!bus) return "unavailable";
  const distanceM = haversineMeters(bus, rideStops[boardingIndex]);
  return Number.isFinite(distanceM) && distanceM <= BOARDING_STOP_RADIUS_M ? "reached" : "not_yet";
}
