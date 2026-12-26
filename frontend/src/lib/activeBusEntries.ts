import { serverNow } from "./serverClock";
import { isActiveRideSnapshot } from "./liveBusSnapshot";
import { hasValidBusCoordinates, isLiveBusTimestamp, liveBusFreshnessTimestamp } from "./liveBusFreshness";

/**
 * One shared shape for every fleet view. Superset of the fields the admin
 * dashboard and fleet panel render; all fields optional except the identity.
 */
export interface ActiveBusEntry {
  busId: string;
  driverId?: string;
  routeId?: string;
  lat?: number;
  lng?: number;
  speed?: number;
  heading?: number;
  timestamp?: number;
  seq?: number;
  deviceSentAt?: number;
  backendReceivedAt?: number;
  receivedAt?: number;
  /** Historical commit-time alias; canonical live telemetry uses receivedAt. */
  rtdbCommittedAt?: unknown;
  status?: "active" | "offline";
  deviceState?: "online" | "offline";
  motionState?: "moving" | "stopped" | "uncertain";
  /** GNSS validity of the latest packet; independent of transport freshness. */
  signalState?: "connected" | "gnss_lost" | "lost";
  tripState?: "pre_departure" | "in_service" | "completed";
  currentStopIndex?: number;
  /** Stop the bus is at right now: acknowledged on arrival, before departure. */
  atStopIndex?: number;
  /** Stops this ride passed without being observed (GNSS gap or off its corridor). */
  unobservedStopIndices?: number[];
  delayMinutes?: number;
  sessionId?: string;
  /** Automatic return to the first stop after a ride: admin-only, not boardable (#662). */
  adminOnlyReturn?: boolean;
  automaticServicePaused?: boolean;
  automaticServiceState?: "assignment_required" | "paused" | "awaiting_return" | "setup_pending";
  /** Untrusted RTDB value; resolve through normalizeRideDirection before use. */
  direction?: unknown;
  directionState?: "pending" | "resolved";
  originStopId?: string;
  destinationStopId?: string;
  rawLocation?: RawLiveLocation;
  matchedLocation?: MatchedLiveLocation;
  mapMatchSeq?: number;
  mapMatchSampledAt?: number;
  matchConfidence?: number;
  distanceToActiveRoute?: number;
  activeRouteId?: string;
  routeVersion?: number;
  routeSource?: "configured" | "dynamic-reroute";
  routeState?: LiveRouteState;
  /** Untrusted route-match value; unresolved values must not select geometry. */
  routeDirection?: unknown;
  routeGeometryVersion?: number;
  routeComputedAt?: number;
  routeTrafficState?: "pending" | "current" | "fallback";
  /** Sample time of a durable last fix standing in for a missing live position. */
  lastKnownLocationAt?: number;
}

export interface RawLiveLocation {
  lat: number;
  lng: number;
  speed: number;
  heading: number;
  gpsHdop?: number | null;
  motionState: "moving" | "stopped" | "uncertain";
  seq: number;
  sampledAt: number;
}

export interface MatchedLiveLocation {
  lat: number;
  lng: number;
  segmentIndex: number;
  segmentFraction: number;
  alongRouteDistanceM: number;
  distanceToRouteM: number;
  headingDifference?: number | null;
  matchConfidence: number;
  seq: number;
  sampledAt: number;
  routeVersion: number;
}

export type LiveRouteState =
  | "ON_ROUTE"
  | "POSSIBLE_OFF_ROUTE"
  | "OFF_ROUTE"
  | "REROUTING"
  | "ON_NEW_ROUTE";

export type DevicePresence = "online" | "offline" | "unknown";
export type RideServiceState =
  | "not_armed"
  | "direction_pending"
  | "pre_departure"
  | "in_service"
  | "completed";

export function devicePresence(
  entry: Pick<ActiveBusEntry, "deviceState" | "timestamp" | "backendReceivedAt"> | null | undefined,
  now = serverNow(),
): DevicePresence {
  if (entry?.deviceState === "offline") return "offline";
  if (
    entry?.deviceState === "online" &&
    isLiveBusTimestamp(liveBusFreshnessTimestamp(entry), now)
  ) return "online";
  return "unknown";
}

/** Derive passenger service only from a complete, server-owned lifecycle tuple. */
export function rideServiceState(
  entry: Pick<
    ActiveBusEntry,
    "status" | "sessionId" | "direction" | "directionState" | "tripState"
  > | null | undefined,
): RideServiceState {
  if (entry?.tripState === "completed") return "completed";
  const hasSession = typeof entry?.sessionId === "string" && entry.sessionId.length > 0;
  if (entry?.status !== "active" || !hasSession) return "not_armed";
  if (
    entry.directionState === "pending" ||
    (entry.direction !== "forward" && entry.direction !== "reverse")
  ) return "direction_pending";
  if (entry.tripState === "pre_departure") return "pre_departure";
  if (entry.tripState === "in_service") return "in_service";
  return "not_armed";
}

export function isActiveService(
  entry: Parameters<typeof rideServiceState>[0],
): boolean {
  const state = rideServiceState(entry);
  return state === "pre_departure" || state === "in_service";
}

export function countActiveServices(
  entries: readonly ActiveBusEntry[],
  onlyState?: "pre_departure" | "in_service",
): number {
  const sessions = new Set<string>();
  for (const entry of entries) {
    const state = rideServiceState(entry);
    if (
      (state === "pre_departure" || state === "in_service") &&
      (!onlyState || state === onlyState) &&
      entry.sessionId
    ) sessions.add(entry.sessionId);
  }
  return sessions.size;
}

export const RIDE_SERVICE_LABELS: Record<RideServiceState, string> = {
  not_armed: "Ride not armed",
  direction_pending: "Direction pending",
  pre_departure: "Awaiting departure",
  in_service: "In service",
  completed: "Completed",
};

/**
 * The session of a ride that is armed, waiting for its direction or in service.
 * It says nothing about the tracker: the ride, and its chat, outlive an outage.
 */
export function openRideSessionId(
  entry: Parameters<typeof rideServiceState>[0],
): string | undefined {
  const state = rideServiceState(entry);
  return state === "direction_pending" || state === "pre_departure" || state === "in_service"
    ? entry?.sessionId : undefined;
}

/**
 * The open ride whose chat works, if any. While the direction is pending the
 * server refuses messages and boarding. The automatic return to the first stop
 * is a ride of its own that nobody can board (#662), so its chat is always empty
 * and must not stand in for the passengers' ride.
 */
export function passengerRideSessionId(
  entry: (Parameters<typeof rideServiceState>[0] & Pick<ActiveBusEntry, "adminOnlyReturn">) | null | undefined,
): string | undefined {
  return entry?.adminOnlyReturn === true || rideServiceState(entry) === "direction_pending" ? undefined : openRideSessionId(entry);
}

const OPTIONAL_STRING_FIELDS = [
  "driverId",
  "routeId",
  "sessionId",
  "originStopId",
  "destinationStopId",
  "activeRouteId",
] as const;
const OPTIONAL_NUMBER_FIELDS = [
  "lat",
  "lng",
  "speed",
  "heading",
  "timestamp",
  "seq",
  "deviceSentAt",
  "backendReceivedAt",
  "receivedAt",
  "currentStopIndex",
  "delayMinutes",
  "matchConfidence",
  "mapMatchSeq",
  "mapMatchSampledAt",
  "distanceToActiveRoute",
  "routeVersion",
  "routeGeometryVersion",
] as const;

function validLatLngRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const location = value as Record<string, unknown>;
  return (
    typeof location.lat === "number" &&
    Number.isFinite(location.lat) &&
    location.lat >= -90 &&
    location.lat <= 90 &&
    typeof location.lng === "number" &&
    Number.isFinite(location.lng) &&
    location.lng >= -180 &&
    location.lng <= 180
  );
}

function validRawLocation(value: unknown): boolean {
  if (value === undefined) return true;
  if (!validLatLngRecord(value)) return false;
  return (
    typeof value.speed === "number" && Number.isFinite(value.speed) && value.speed >= 0 && value.speed <= 200 &&
    typeof value.heading === "number" && Number.isFinite(value.heading) && value.heading >= 0 && value.heading < 360 &&
    (value.gpsHdop === undefined || value.gpsHdop === null ||
      (typeof value.gpsHdop === "number" && Number.isFinite(value.gpsHdop) &&
        value.gpsHdop >= 0 && value.gpsHdop <= 99)) &&
    (value.motionState === "moving" ||
      value.motionState === "stopped" ||
      value.motionState === "uncertain") &&
    Number.isSafeInteger(value.seq) &&
    typeof value.sampledAt === "number" && Number.isFinite(value.sampledAt)
  );
}

function validMatchedLocation(value: unknown): boolean {
  if (value === undefined) return true;
  if (!validLatLngRecord(value)) return false;
  return (
    Number.isInteger(value.segmentIndex) && Number(value.segmentIndex) >= 0 &&
    typeof value.segmentFraction === "number" && Number.isFinite(value.segmentFraction) && value.segmentFraction >= 0 && value.segmentFraction <= 1 &&
    typeof value.alongRouteDistanceM === "number" && Number.isFinite(value.alongRouteDistanceM) && value.alongRouteDistanceM >= 0 &&
    typeof value.distanceToRouteM === "number" && Number.isFinite(value.distanceToRouteM) && value.distanceToRouteM >= 0 &&
    (value.headingDifference === undefined || value.headingDifference === null ||
      (typeof value.headingDifference === "number" && Number.isFinite(value.headingDifference) && value.headingDifference >= 0 && value.headingDifference <= 180)) &&
    typeof value.matchConfidence === "number" && Number.isFinite(value.matchConfidence) && value.matchConfidence >= 0 && value.matchConfidence <= 1 &&
    Number.isSafeInteger(value.seq) &&
    typeof value.sampledAt === "number" && Number.isFinite(value.sampledAt) &&
    Number.isSafeInteger(value.routeVersion) && Number(value.routeVersion) > 0
  );
}

function hasValidOptionalFields(bus: Record<string, unknown>): boolean {
  if (!validRawLocation(bus.rawLocation) || !validMatchedLocation(bus.matchedLocation)) {
    return false;
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    if (bus[field] !== undefined && typeof bus[field] !== "string") return false;
  }
  for (const field of OPTIONAL_NUMBER_FIELDS) {
    if (
      bus[field] !== undefined &&
      (typeof bus[field] !== "number" || !Number.isFinite(bus[field]))
    ) {
      return false;
    }
  }
  if (typeof bus.lat === "number" && (bus.lat < -90 || bus.lat > 90)) return false;
  if (typeof bus.lng === "number" && (bus.lng < -180 || bus.lng > 180)) return false;
  if (typeof bus.speed === "number" && (bus.speed < 0 || bus.speed > 200)) return false;
  if (typeof bus.heading === "number" && (bus.heading < 0 || bus.heading >= 360)) return false;
  if (
    bus.directionState !== undefined &&
    bus.directionState !== "pending" &&
    bus.directionState !== "resolved"
  ) return false;
  if (
    bus.routeSource !== undefined &&
    bus.routeSource !== "configured" &&
    bus.routeSource !== "dynamic-reroute"
  ) {
    return false;
  }
  if (
    bus.routeState !== undefined &&
    bus.routeState !== "ON_ROUTE" &&
    bus.routeState !== "POSSIBLE_OFF_ROUTE" &&
    bus.routeState !== "OFF_ROUTE" &&
    bus.routeState !== "REROUTING" &&
    bus.routeState !== "ON_NEW_ROUTE"
  ) {
    return false;
  }
  if (
    typeof bus.matchConfidence === "number" &&
    (bus.matchConfidence < 0 || bus.matchConfidence > 1)
  ) {
    return false;
  }
  if (
    typeof bus.routeVersion === "number" &&
    (!Number.isSafeInteger(bus.routeVersion) || bus.routeVersion <= 0)
  ) {
    return false;
  }
  if (
    typeof bus.mapMatchSeq === "number" &&
    !Number.isSafeInteger(bus.mapMatchSeq)
  ) {
    return false;
  }
  if (
    typeof bus.routeGeometryVersion === "number" &&
    (!Number.isSafeInteger(bus.routeGeometryVersion) || bus.routeGeometryVersion < 0)
  ) {
    return false;
  }
  if (
    typeof bus.currentStopIndex === "number" &&
    (!Number.isInteger(bus.currentStopIndex) || bus.currentStopIndex < 0)
  ) {
    return false;
  }
  if (
    bus.status !== undefined &&
    bus.status !== "active" &&
    bus.status !== "offline"
  ) {
    return false;
  }
  if (
    bus.deviceState !== undefined &&
    bus.deviceState !== "online" &&
    bus.deviceState !== "offline"
  ) {
    return false;
  }
  if (
    bus.motionState !== undefined &&
    bus.motionState !== "moving" &&
    bus.motionState !== "stopped" &&
    bus.motionState !== "uncertain"
  ) {
    return false;
  }
  if (
    bus.tripState !== undefined &&
    bus.tripState !== "pre_departure" &&
    bus.tripState !== "in_service" &&
    bus.tripState !== "completed"
  ) {
    return false;
  }
  return true;
}

/**
 * Sound type guard for raw RTDB snapshot values. Every ActiveBusEntry field
 * is optional except `busId`, so a valid string busId (plus fresh telemetry
 * or an active ride) fully characterizes an entry.
 */
export function isActiveBusEntry(
  value: unknown,
  now = serverNow(),
): value is ActiveBusEntry {
  if (typeof value !== "object" || value === null) return false;
  const bus = value as Record<string, unknown>;
  if (typeof bus.busId !== "string" || bus.busId.trim().length === 0) return false;
  if (!hasValidOptionalFields(bus)) return false;
  // A terminal ride is no longer live even if its final telemetry sample is
  // still inside the freshness window. Completion must take precedence over
  // generic telemetry freshness so fleet views do not show ended service.
  if (bus.tripState === "completed") return false;
  const fresh = isLiveBusTimestamp(
    liveBusFreshnessTimestamp(bus),
    now,
  );
  return fresh || isActiveRideSnapshot(bus);
}

/**
 * The single filter semantics shared by every fleet view: an entry is shown
 * when it is non-terminal, has a valid bus identity, AND has either fresh
 * telemetry or a live ride.
 *
 * Before this function existed, the admin dashboard and the fleet panel each
 * implemented their own filtering (Dashboard: valid busId + fresh/active-ride;
 * Fleet: every raw RTDB entry), so the two panels could disagree about the
 * fleet state. `now` is injectable for deterministic tests.
 */
export function filterActiveBusEntries(
  data: Record<string, unknown> | null | undefined,
  now = serverNow(),
): ActiveBusEntry[] {
  if (!data) return [];
  return Object.values(data).filter(
    (value): value is ActiveBusEntry => isActiveBusEntry(value, now),
  );
}

/**
 * Admin fleet view: every live entry, plus any bus the server still holds a
 * presence record for with a valid last location. Offline buses and ended
 * rides therefore stay on the map at their last reported position; presence
 * and service labels still come from devicePresence and rideServiceState.
 */
export function isFleetBusEntry(
  value: unknown,
  now = serverNow(),
): value is ActiveBusEntry {
  if (isActiveBusEntry(value, now)) return true;
  if (typeof value !== "object" || value === null) return false;
  const bus = value as Record<string, unknown>;
  return typeof bus.busId === "string" && bus.busId.trim().length > 0 &&
    hasValidOptionalFields(bus) && hasValidBusCoordinates(bus.lat as number, bus.lng as number);
}

/**
 * Once the server removes a bus's live presence record (stale sweep or an
 * abandoned-ride timeout), its last accepted GNSS fix in `bus_locations`
 * keeps it on the admin map as an offline bus. A live record created before
 * its first fix (a driver-started shift) borrows the same fix for its
 * position; `lastKnownLocationAt` keeps that position's age apart from the
 * record's own freshness. Only a bus in `registeredBusIds` (the fleet
 * registry) falls back to its fix; `null` means the registry is unknown.
 */
export function withLastKnownLocations(
  live: ActiveBusEntry[],
  busLocations: readonly { id: string; routeId?: unknown; lastKnownLocation?: unknown }[],
  registeredBusIds: ReadonlySet<string> | null = null,
): ActiveBusEntry[] {
  const fixes = new Map<string, { routeId?: string; lat: number; lng: number; sampledAt: number }>();
  for (const location of busLocations) {
    const fix = location.lastKnownLocation as Record<string, unknown> | null | undefined;
    if (
      !fix || typeof fix.sampledAt !== "number" || !Number.isFinite(fix.sampledAt) ||
      !hasValidBusCoordinates(fix.lat as number, fix.lng as number)
    ) continue;
    fixes.set(location.id, {
      ...(typeof location.routeId === "string" ? { routeId: location.routeId } : {}),
      lat: fix.lat as number,
      lng: fix.lng as number,
      sampledAt: fix.sampledAt,
    });
  }
  let placed = false;
  const positioned = live.map((entry) => {
    const fix = fixes.get(entry.busId);
    if (!fix || hasValidBusCoordinates(entry.lat, entry.lng)) return entry;
    placed = true;
    return { ...entry, lat: fix.lat, lng: fix.lng, lastKnownLocationAt: fix.sampledAt };
  });
  const liveBusIds = new Set(live.map((entry) => entry.busId));
  // A bus missing from the registry (deleted, or a test device) is not part of
  // the fleet, however recent its fix (NEW-7, 14 Dec 2026 ride).
  const offline = [...fixes].flatMap(([busId, { sampledAt, ...fix }]): ActiveBusEntry[] =>
    liveBusIds.has(busId) || (registeredBusIds !== null && !registeredBusIds.has(busId)) ? [] : [{
      busId,
      ...fix,
      timestamp: sampledAt,
      status: "offline",
      deviceState: "offline",
    }]);
  return placed || offline.length > 0 ? [...positioned, ...offline] : live;
}
