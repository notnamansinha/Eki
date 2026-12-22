import type { LegacyTripState, MotionState, TripState } from "../types";
import { haversineMeters } from "../lib/geo";
import { TERMINAL_COMPLETION_RADIUS_M } from "../lib/automaticRideDirection";
import type { RideDirection } from "../lib/rideDirection";
import { GNSS_HDOP_MAX, GNSS_STATIONARY_SPEED_KMH } from "../lib/telemetryMotion";

export interface TerminalArrivalEvidence {
  startedAt: number;
  lastSampledAt: number;
  /**
   * When the bus passed within the arrival radius of the terminal, moving in
   * the route's direction. Until a qualifying stopped fix follows, startedAt
   * and lastSampledAt equal this time and no stopped streak is running.
   */
  passedAt?: number;
}

interface TripRouteStop {
  lat: number;
  lng: number;
}
interface TripPosition extends TripRouteStop {
  motionState?: MotionState;
  gpsHdop?: number | null;
  timestamp?: number;
}

/** Legacy fixes omit HDOP; an explicitly bad quality measurement is never arrival evidence. */
function unreliableTripFix(position: { motionState?: MotionState; gpsHdop?: number | null }): boolean {
  return position.motionState === "uncertain" || (typeof position.gpsHdop === "number" &&
    (!Number.isFinite(position.gpsHdop) || position.gpsHdop < 0 || position.gpsHdop > GNSS_HDOP_MAX));
}

export interface TripStateInput {
  lat: number;
  lng: number;
  previousPosition?: TripPosition;
  motionState: MotionState;
  currentTripState: LegacyTripState;
  currentStopIndex: number;
  stops: TripRouteStop[];
  hasDepartedOrigin: boolean;
  timestamp?: number;
  now?: number;
  gpsHdop?: number | null;
  speed?: number;
  /** Receiver course over ground in degrees; only trusted while moving. */
  heading?: number;
  terminalArrival?: TerminalArrivalEvidence | null;
  /** Sample time before an open GNSS gap; persisted by the caller like terminalArrival. */
  gnssGapSince?: number | null;
  /**
   * Sample time of the first reliable fix after the open gap's outage, once
   * the next fix showed telemetry is continuous again. Persisted with
   * gnssGapSince; omit it when the caller has no earlier fix on record.
   */
  gnssGapUntil?: number | null;
  /**
   * The highest stop index the open gap's outage could have hidden, returned
   * with gnssGapUntil and persisted with it.
   */
  gnssGapHiddenThrough?: number | null;
  /**
   * The ride's direction. Stops are pinned on the forward bus's near kerb, so
   * the offside gate applies to forward rides (and when this is omitted) only.
   */
  rideDirection?: RideDirection;
  /**
   * The ride drives straight to its terminal with no stops tracked in between:
   * the admin-only return after a ride (#662), whose `stops` are just its
   * origin and terminal. The straight line between those two says nothing
   * about the road the bus takes to the terminal, so passing the terminal
   * needs a moving pass through its arrival corridor but no heading test
   * against that line. Stopping within the completion radius is unchanged.
   */
  directTerminalLeg?: boolean;
}

export interface TripStateResult {
  tripState: TripState;
  currentStopIndex: number;
  hasDepartedOrigin: boolean;
  terminalArrival?: TerminalArrivalEvidence;
  /** Present while a GNSS gap may hide passed stops and no stop has been observed since. */
  gnssGapSince?: number;
  /** Present while that gap is open and telemetry has been continuous since this sample time. */
  gnssGapUntil?: number;
  /** With gnssGapUntil: the highest stop index the outage could have hidden (below the next stop when none). */
  gnssGapHiddenThrough?: number;
  /** Stops credited as passed during a GNSS gap without being observed. */
  skippedStopIndices?: number[];
  /**
   * Stops the bus passed with continuous reliable telemetry but never came
   * within the arrival corridor of (detour, mis-placed stop), or passed on
   * the far kerb of a forward ride. Credited when a later stop is reached
   * travelling the route's way, or once the bus has driven on along the leg
   * past the next stop; never an arrival.
   */
  unobservedStopIndices?: number[];
}

// Stop arrival and endpoint direction inference are intentionally distinct
// policies. Keep this alias while callers migrate from the historical name.
// Endpoint direction inference retains its separate radius and quality rules.
// Use raw accepted fixes, never the map's snapped/interpolated marker position.
//
// The arrival corridor was 2.5 m. The 29 Oct 2026 field ride showed that is
// not attainable: stops are configured on map pins a few metres off the lane
// the bus drives, and the NEO-M8N's urban error is several metres on its own,
// so B was never observed and only the next stop may advance the ride. 15 m
// covers a kerb/lane placement offset plus receiver error while staying
// inside the median of a divided road; the far carriageway and parallel roads
// remain outside it. Ordered consumption still prevents early credit.
//
// The 1 Dec 2026 route_02 ride (issue #656) then showed 15 m rejecting real
// stops: the bus stopped or passed 26 to 45 m from correct pins (a bus bay or
// service lane beside the pin). 40 m covers that while the offside rule and
// the route-direction evidence still reject the far carriageway. Two stops
// closer than twice this (80 m) are treated as one shared location.
export const STOP_ARRIVAL_GEOFENCE_M = 40;
export const STOP_GEOFENCE_M = STOP_ARRIVAL_GEOFENCE_M;
// Two configured stops this close are one physical place: a bus dwelling
// anywhere inside one corridor can already be inside the other's.
const SHARED_STOP_LOCATION_M = 2 * STOP_ARRIVAL_GEOFENCE_M;
// Pins this close are the same stop (an out-and-back reusing one shelter);
// farther apart they are distinct pins sharing a place, e.g. both kerbs.
const SAME_PIN_M = 2.5;
// Leaving the origin is marked once the bus is clearly away from it, not up
// to 150 m later; parked jitter stays far inside this distance.
export const ORIGIN_DEPARTURE_M = 50;
const MIN_ORIGIN_DEPARTURE_M = 10;
// A stop missed with continuous telemetry is credited as unobserved only when
// any later stop is reached in the route's direction of travel.
const MIN_DIRECTION_EVIDENCE_M = 3;
const MAX_RECOVERY_HEADING_DIFFERENCE_DEG = 70;
// Crediting a stop the bus was not expected at next needs real movement, not
// parked jitter, and a parked bus must be practically on the stop.
const MIN_RECOVERY_TRAVEL_M = 4;
// Without a direction of travel, telling the two passes through a shared
// location apart needs a fix well clear of it and a clear preference for one
// leg: an out-and-back's outbound and return legs are the same road.
const SHARED_PASS_CLEARANCE_M = STOP_ARRIVAL_GEOFENCE_M;
const SHARED_PASS_SIDE_MARGIN_M = 5;
const STRICT_ARRIVAL_M = 8;
// Eki runs in India: traffic keeps left, so a stop is pinned on the forward
// bus's left. A stop well to the right of a moving forward bus is across the
// median on a divided road (the opposite direction's kerb), not this one. A
// reverse ride runs the same pins in the opposite order, so on a divided road
// every pin is on its far kerb and there is no opposite copy to refuse.
const NEAR_KERB_SIDE: "left" | "right" = "left";
// The far kerb of a divided road lies 11 m or more to the offside of a bus in
// its own lane; even with a few metres of receiver error a stop on the bus's
// own kerb never appears this far to its offside.
const MAX_OFFSIDE_ARRIVAL_M = 6;
const MIN_OFFSIDE_TRAVEL_M = 2;
const MIN_HEADING_SPEED_KMH = 5;
const MAX_TELEMETRY_SEGMENT_M = 250;
// A bus running beside the route outside a stop's arrival radius (stop pinned
// off the travelled road) has passed it once it has moved this far along the
// leg leaving it, still within this lateral distance of that leg.
const MIN_PROGRESS_PAST_STOP_M = STOP_ARRIVAL_GEOFENCE_M + 20;
const MAX_PROGRESS_LATERAL_M = 100;
// Hardware publishes at 1 Hz while moving and every 3 s once stopped. Ten missing
// 1 Hz fixes (or a few missed stopped heartbeats), an untrusted fix or a
// segment too long to check can hide a passed stop: that opens a GNSS gap.
export const GNSS_GAP_MS = 10_000;
// No bus covers the route faster than this (90 km/h). A shorter gap cannot
// hide a drive round to a stop location the ride has already passed.
const MAX_REVISIT_SPEED_MPS = 25;
// Two one-second hardware heartbeats must span this interval. This is arrival
// confirmation, independent of the post-completion turnaround wait.
const configuredConfirmationMs = Number(process.env.TERMINAL_ARRIVAL_CONFIRMATION_MS);
export const DEFAULT_TERMINAL_ARRIVAL_CONFIRMATION_MS = 10_000;
export const TERMINAL_ARRIVAL_CONFIRMATION_MS = Number.isFinite(configuredConfirmationMs) && configuredConfirmationMs >= 1_000
  ? Math.floor(configuredConfirmationMs) : DEFAULT_TERMINAL_ARRIVAL_CONFIRMATION_MS;
export { TERMINAL_COMPLETION_RADIUS_M };

const hasStoppedStreak = (evidence: TerminalArrivalEvidence) =>
  !(evidence.passedAt !== undefined && evidence.startedAt === evidence.passedAt && evidence.lastSampledAt === evidence.passedAt);

function distanceToSegmentMeters(
  point: TripRouteStop,
  start: TripRouteStop,
  end: TripRouteStop,
): number {
  return segmentProjection(point, start, end).meters;
}

/** Distance from a point to a segment, and how far along the segment (0 to 1) its nearest point lies. */
function segmentProjection(
  point: TripRouteStop,
  start: TripRouteStop,
  end: TripRouteStop,
): { meters: number; fraction: number } {
  const metersPerLatitudeDegree = 111_320;
  const metersPerLongitudeDegree =
    metersPerLatitudeDegree * Math.cos((point.lat * Math.PI) / 180);
  const startX = (start.lng - point.lng) * metersPerLongitudeDegree;
  const startY = (start.lat - point.lat) * metersPerLatitudeDegree;
  const endX = (end.lng - point.lng) * metersPerLongitudeDegree;
  const endY = (end.lat - point.lat) * metersPerLatitudeDegree;
  const deltaX = endX - startX;
  const deltaY = endY - startY;
  const lengthSquared = deltaX * deltaX + deltaY * deltaY;

  if (lengthSquared === 0) return { meters: Math.hypot(startX, startY), fraction: 0 };

  const projection = Math.min(
    1,
    Math.max(0, -(startX * deltaX + startY * deltaY) / lengthSquared),
  );
  return {
    meters: Math.hypot(
      startX + projection * deltaX,
      startY + projection * deltaY,
    ),
    fraction: projection,
  };
}

function localVector(from: TripRouteStop, to: TripRouteStop) {
  const metersPerLatitudeDegree = 111_320;
  return {
    x: (to.lng - from.lng) * metersPerLatitudeDegree * Math.cos((from.lat * Math.PI) / 180),
    y: (to.lat - from.lat) * metersPerLatitudeDegree,
  };
}

/**
 * Whether travel from one fix to the next runs along the route's way through
 * stops[index]: within the recovery tolerance of the leg arriving at it or the
 * leg leaving it. Straight legs between stops stand in for road geometry, so
 * the tolerance is wide; it still separates the two directions of travel.
 */
function travelsRouteWayThrough(stops: TripRouteStop[], index: number, from: TripRouteStop, to: TripRouteStop): boolean {
  const travel = localVector(from, to);
  const travelled = Math.hypot(travel.x, travel.y);
  if (travelled < MIN_DIRECTION_EVIDENCE_M) return false;
  const legs = [
    index > 0 ? localVector(stops[index - 1], stops[index]) : undefined,
    index < stops.length - 1 ? localVector(stops[index], stops[index + 1]) : undefined,
  ];
  return legs.some(leg => {
    const length = leg ? Math.hypot(leg.x, leg.y) : 0;
    if (!leg || length === 0) return false;
    const cosine = (travel.x * leg.x + travel.y * leg.y) / (travelled * length);
    return cosine >= Math.cos((MAX_RECOVERY_HEADING_DIFFERENCE_DEG * Math.PI) / 180);
  });
}

/**
 * Metres a stop lies to the far (offside) side of a moving bus's direction of
 * travel; negative when it is on the near kerb. The direction comes from the
 * last two fixes, or from the receiver's course when the bus crept too little
 * between them. Undefined without either.
 */
function offsideMeters(stop: TripRouteStop, position: TripRouteStop, from: TripRouteStop | undefined,
  headingDegrees: number | undefined): number | undefined {
  let travel = from ? localVector(from, position) : undefined;
  if (!travel || Math.hypot(travel.x, travel.y) < MIN_OFFSIDE_TRAVEL_M) {
    if (headingDegrees === undefined || !Number.isFinite(headingDegrees)) return undefined;
    const radians = (headingDegrees * Math.PI) / 180;
    travel = { x: Math.sin(radians), y: Math.cos(radians) };
  }
  const length = Math.hypot(travel.x, travel.y);
  const toStop = localVector(position, stop);
  // Positive cross product: the stop is to the left of travel.
  const leftM = (travel.x * toStop.y - travel.y * toStop.x) / length;
  return NEAR_KERB_SIDE === "left" ? -leftM : leftM;
}

/**
 * Whether the route turns back between stops[index - 1] and stops[index]: the
 * leg leaving the later stop opposes the leg arriving at the earlier one, or
 * (for a terminal) the hop between them runs across rather than along the
 * road. That is a U-turn pair on opposite kerbs, not two stops in a row.
 */
function reversesBetween(stops: TripRouteStop[], index: number): boolean {
  if (index < 2) return false;
  const arriving = localVector(stops[index - 2], stops[index - 1]);
  const next = index < stops.length - 1 ? localVector(stops[index], stops[index + 1]) : localVector(stops[index - 1], stops[index]);
  const lengths = Math.hypot(arriving.x, arriving.y) * Math.hypot(next.x, next.y);
  if (lengths === 0) return false;
  const cosine = (arriving.x * next.x + arriving.y * next.y) / lengths;
  return index < stops.length - 1 ? cosine < -0.5 : Math.abs(cosine) < 0.5 || cosine < -0.5;
}

function originDepartureRadius(stops: TripRouteStop[]): number {
  return stops.length > 1
    ? Math.min(ORIGIN_DEPARTURE_M, Math.max(MIN_ORIGIN_DEPARTURE_M, haversineMeters(stops[0], stops[1]) / 2))
    : ORIGIN_DEPARTURE_M;
}

function wasStopReached(
  stop: TripRouteStop,
  position: TripRouteStop,
  previousPosition: TripPosition | undefined,
): boolean {
  if (haversineMeters(position, stop) <= STOP_GEOFENCE_M) return true;
  if (
    !previousPosition || unreliableTripFix(previousPosition) ||
    haversineMeters(previousPosition, position) > MAX_TELEMETRY_SEGMENT_M
  ) {
    return false;
  }
  return (
    distanceToSegmentMeters(stop, previousPosition, position) <=
    STOP_GEOFENCE_M
  );
}

/**
 * Which pass through a location shared by stops[earlier] and stops[later] the
 * bus is on, from the side it arrived from (the previous fix) or leaves toward
 * (this fix). Only a fix clear of the shared location shows a direction, so
 * this is undefined while the bus sits on it.
 */
function sharedStopPass(
  stops: TripRouteStop[],
  earlier: number,
  later: number,
  position: TripRouteStop,
  segmentStart: TripPosition | undefined,
): "earlier" | "later" | undefined {
  // The direction of travel decides when it fits only one copy's legs.
  if (segmentStart && !unreliableTripFix(segmentStart)) {
    const fitsEarlier = travelsRouteWayThrough(stops, earlier, segmentStart, position);
    const fitsLater = travelsRouteWayThrough(stops, later, segmentStart, position);
    if (fitsEarlier !== fitsLater) return fitsEarlier ? "earlier" : "later";
  }
  const shared = stops[earlier];
  const sideOf = (point: TripRouteStop, arriving: boolean) => {
    const leg = (index: number) => arriving
      ? distanceToSegmentMeters(point, stops[index - 1], stops[index])
      : index < stops.length - 1 ? distanceToSegmentMeters(point, stops[index], stops[index + 1]) : Infinity;
    const [toEarlier, toLater] = [leg(earlier), leg(later)];
    if (toEarlier + SHARED_PASS_SIDE_MARGIN_M < toLater) return "earlier";
    return toLater + SHARED_PASS_SIDE_MARGIN_M < toEarlier ? "later" : undefined;
  };
  const evidence = [
    ...(segmentStart && !unreliableTripFix(segmentStart) ? [{ point: segmentStart, arriving: true }] : []),
    { point: position, arriving: false },
  ].filter(({ point }) => haversineMeters(point, shared) > SHARED_PASS_CLEARANCE_M)
    .sort((a, b) => haversineMeters(b.point, shared) - haversineMeters(a.point, shared));
  for (const { point, arriving } of evidence) {
    const pass = sideOf(point, arriving);
    if (pass) return pass;
  }
  return undefined;
}

/**
 * Whether the bus has driven past stops[index] without entering its arrival
 * radius: it moves along the leg leaving the stop, beyond MIN_PROGRESS_PAST_STOP_M
 * from it and short of the next stop, and stays near that leg. Needs a moving
 * pass in the leg's direction, so parked jitter or the wrong way never counts.
 */
function progressedPastStop(stops: TripRouteStop[], index: number, from: TripRouteStop | undefined,
  position: TripRouteStop): boolean {
  if (!from || index < 1 || index >= stops.length - 1) return false;
  const leg = localVector(stops[index], stops[index + 1]);
  const legM = Math.hypot(leg.x, leg.y);
  const travel = localVector(from, position);
  if (legM === 0 || Math.hypot(travel.x, travel.y) < MIN_RECOVERY_TRAVEL_M) return false;
  // A bus at another stop is explained by that stop, and a stop where the route
  // turns back has a leg the return trip drives too: neither shows progress.
  if (stops.some((other, at) => at !== index && haversineMeters(other, position) <= STOP_GEOFENCE_M)) return false;
  const arriving = localVector(stops[index - 1], stops[index]);
  const arrivingM = Math.hypot(arriving.x, arriving.y);
  if (arrivingM > 0 && (arriving.x * leg.x + arriving.y * leg.y) / (arrivingM * legM) < -0.5) return false;
  const here = localVector(stops[index], position);
  const alongM = (here.x * leg.x + here.y * leg.y) / legM;
  const cosine = (travel.x * leg.x + travel.y * leg.y) / (Math.hypot(travel.x, travel.y) * legM);
  return cosine >= Math.cos((MAX_RECOVERY_HEADING_DIFFERENCE_DEG * Math.PI) / 180) &&
    alongM >= MIN_PROGRESS_PAST_STOP_M && alongM < legM &&
    distanceToSegmentMeters(position, stops[index], stops[index + 1]) <= MAX_PROGRESS_LATERAL_M;
}

/** Sample time before the gap this update opens, or undefined when nothing was missed. */
function detectedGnssGap(input: TripStateInput): number | undefined {
  const previous = input.previousPosition;
  const missed = unreliableTripFix(input) || (previous !== undefined && (
    unreliableTripFix(previous) ||
    haversineMeters(previous, input) > MAX_TELEMETRY_SEGMENT_M ||
    (Number.isFinite(previous.timestamp) && Number.isFinite(input.timestamp) &&
      input.timestamp! - previous.timestamp! > GNSS_GAP_MS)));
  if (!missed) return undefined;
  const since = previous?.timestamp ?? input.timestamp;
  return Number.isFinite(since) ? since! : 0;
}

/**
 * Pure trip lifecycle decision. Departure evidence is supplied by and returned
 * to the caller so it can be persisted with the active trip, rather than lost
 * on a backend restart or when more than one backend instance is running.
 */
export function reduceTripState(input: TripStateInput): TripStateResult {
  const {
    lat,
    lng,
    motionState,
    currentTripState,
    currentStopIndex,
    stops,
  } = input;

  if (stops.length === 0) {
    return {
      tripState:
        currentTripState === "maintenance"
          ? "in_service"
          : currentTripState,
      currentStopIndex: 0,
      hasDepartedOrigin: input.hasDepartedOrigin,
    };
  }

  const priorGap = typeof input.gnssGapSince === "number" && Number.isFinite(input.gnssGapSince)
    ? input.gnssGapSince : undefined;
  const priorGapUntil = priorGap !== undefined && typeof input.gnssGapUntil === "number" &&
    Number.isFinite(input.gnssGapUntil) && input.gnssGapUntil >= priorGap ? input.gnssGapUntil : undefined;
  const staleFix = typeof input.now === "number" &&
    (!Number.isFinite(input.timestamp) || input.now - input.timestamp! > 60_000 || input.timestamp! > input.now + 10_000);
  // A stale replay is not a GNSS gap; an untrusted fix is.
  const gnssGap = priorGap ?? (staleFix ? undefined : detectedGnssGap(input));
  if (unreliableTripFix(input) || staleFix) {
    // An untrusted fix extends the outage; a stale replay tells nothing new.
    const until = unreliableTripFix(input) ? undefined : priorGapUntil;
    const hiddenThrough = until !== undefined && Number.isSafeInteger(input.gnssGapHiddenThrough)
      ? { gnssGapHiddenThrough: input.gnssGapHiddenThrough! } : {};
    return {
      tripState:
        currentTripState === "maintenance"
          ? "in_service"
          : currentTripState,
      currentStopIndex,
      hasDepartedOrigin: input.hasDepartedOrigin,
      ...(gnssGap !== undefined ? { gnssGapSince: gnssGap, ...(until !== undefined ? { gnssGapUntil: until, ...hiddenThrough } : {}) } : {}),
    };
  }

  const position = { lat, lng };
  // The segment from the previous fix shows which stops were passed only when
  // the two fixes are close in time. Across a longer gap the bus may have taken
  // any path, so a straight chord that happens to touch a stop is no evidence.
  const previous = input.previousPosition;
  // The outage behind an open gap ends at the first reliable fix after it,
  // once the next fix shows telemetry is continuous again; any later miss, or
  // no earlier fix on record (a restart), starts the wait again.
  const continuous = previous !== undefined && detectedGnssGap(input) === undefined;
  const gapUntil = gnssGap === undefined || !continuous ? undefined
    : priorGapUntil ?? (Number.isFinite(previous!.timestamp) && previous!.timestamp! >= gnssGap ? previous!.timestamp : undefined);
  const expectedIndex = Math.min(Math.max(Math.trunc(currentStopIndex), 0), stops.length - 1);
  // The highest stop the outage could have hidden, decided once, when it ends.
  // A stop it hid was passed during it: within the distance the bus could
  // drive in it, both along the route from the next stop and in a straight
  // line from the first fix after it, and no further along the route than
  // that fix (give or take one arrival corridor). A stop still ahead of the
  // first fix had not been reached, however close it is. Stops credited from the gap up to this index
  // are GNSS gap skips; later ones were missed with telemetry running.
  // Undefined while the outage lasts, or when it was not measured (a restart's
  // gap starts at its own first fix): every stop the gap credits then counts
  // as hidden.
  const gapHiddenThrough = ((): number | undefined => {
    if (gnssGap === undefined || gapUntil === undefined) return undefined;
    if (priorGapUntil !== undefined) {
      return Number.isSafeInteger(input.gnssGapHiddenThrough) ? input.gnssGapHiddenThrough! : undefined;
    }
    if (gapUntil <= gnssGap) return undefined;
    const reachM = (gapUntil - gnssGap) / 1000 * MAX_REVISIT_SPEED_MPS + STOP_GEOFENCE_M;
    // Route distance from the start of the leg the bus was on when the outage began.
    const firstLeg = Math.max(0, expectedIndex - 1);
    const alongM: number[] = [];
    alongM[firstLeg] = 0;
    for (let index = firstLeg + 1; index < stops.length; index += 1) {
      alongM[index] = alongM[index - 1] + haversineMeters(stops[index - 1], stops[index]);
    }
    // Where the first fix after the outage lies along the route: its nearest
    // point on a leg the bus could have reached. Where the route passes the
    // same place again (out-and-back, loop), it may be on either pass, so the
    // latest leg about as near counts, if the fix is not short of its start;
    // an ambiguous fix never ends the gap.
    const reachable: { leg: number; meters: number; fraction: number }[] = [];
    for (let leg = firstLeg; leg < stops.length - 1 && alongM[leg] <= alongM[expectedIndex] + reachM; leg += 1) {
      reachable.push({ leg, ...segmentProjection(previous!, stops[leg], stops[leg + 1]) });
    }
    const nearestM = Math.min(...reachable.map(({ meters }) => meters));
    let resumedAlongM = Infinity;
    for (const { leg, meters, fraction } of reachable) {
      if (meters === nearestM || (fraction > 0 && meters <= nearestM + SHARED_STOP_LOCATION_M)) {
        resumedAlongM = alongM[leg] + fraction * (alongM[leg + 1] - alongM[leg]);
      }
    }
    let through = expectedIndex - 1;
    for (let index = expectedIndex; index < stops.length; index += 1) {
      if (alongM[index] - alongM[expectedIndex] > reachM || alongM[index] > resumedAlongM + STOP_GEOFENCE_M) break;
      if (haversineMeters(previous!, stops[index]) <= reachM) through = index;
    }
    return through;
  })();
  // An outage that could have hidden no stop still ahead ends the gap at once.
  const gapEnded = gapHiddenThrough !== undefined && gapHiddenThrough < expectedIndex;
  /** The open gap to return, or nothing once it has ended. */
  const openGapFields = (since: number | undefined, keepOpen = false) =>
    since === undefined || (gapEnded && !keepOpen) ? {}
      : { gnssGapSince: since, ...(gapUntil !== undefined && gapUntil >= since ? {
        gnssGapUntil: gapUntil, ...(gapHiddenThrough !== undefined ? { gnssGapHiddenThrough: gapHiddenThrough } : {}),
      } : {}) };
  const segmentStart = previous && !(Number.isFinite(previous.timestamp) && Number.isFinite(input.timestamp) &&
    input.timestamp! - previous.timestamp! > GNSS_GAP_MS) ? previous : undefined;
  const firstStop = stops[0];
  const departureRadius = originDepartureRadius(stops);
  // A first stop inside the minimum departure radius can be passed before the
  // radius is cleared. Moving through it is departure evidence, or the later
  // departure segment would no longer touch it and strand the ride at stop 1.
  // The bus must be beyond it: its arrival corridor can contain the origin.
  const crossedFirstStop = motionState === "moving" && stops.length > 1 &&
    wasStopReached(stops[1], position, segmentStart) &&
    haversineMeters(position, firstStop) > haversineMeters(stops[1], firstStop);
  const hasDepartedOrigin =
    input.hasDepartedOrigin ||
    (currentTripState === "in_service" &&
      (haversineMeters(position, firstStop) >= departureRadius || crossedFirstStop));

  let leavingOrigin = false;
  if (currentTripState === "pre_departure") {
    const departed = motionState === "moving" &&
      (haversineMeters(position, firstStop) >= departureRadius || crossedFirstStop);
    if (!departed || stops.length < 2) {
      return {
        tripState: departed ? "in_service" : "pre_departure",
        currentStopIndex,
        hasDepartedOrigin: hasDepartedOrigin || departed,
        ...openGapFields(gnssGap),
      };
    }
    leavingOrigin = true;
  }

  if (currentTripState === "in_service" || leavingOrigin) {
    const lastIndex = stops.length - 1;
    let safeCurrentIndex = Math.min(
      Math.max(Math.trunc(currentStopIndex), 0),
      lastIndex,
    );

    // Stop zero represents the origin. It is left only after there is strong
    // departure evidence, never merely because the client supplied an index.
    if (safeCurrentIndex === 0 && hasDepartedOrigin && lastIndex > 0) leavingOrigin = true;
    if (leavingOrigin) {
      // The departure segment may already have crossed a closely spaced first
      // stop. Consume intermediate crossings now, or the ride can never pass
      // stop 1; terminal arrival still needs a later, separately confirmed fix.
      safeCurrentIndex = Math.max(1, safeCurrentIndex);
    }

    const standingReliably = hasDepartedOrigin && motionState === "stopped" &&
      typeof input.gpsHdop === "number" && Number.isFinite(input.gpsHdop) &&
      input.gpsHdop >= 0 && input.gpsHdop <= GNSS_HDOP_MAX &&
      typeof input.speed === "number" && input.speed >= 0 && input.speed <= GNSS_STATIONARY_SPEED_KMH &&
      Number.isSafeInteger(input.timestamp);

    // Only the next expected stop may advance the trip. The bounded segment
    // check still catches a fast crossing between two fixes, but it never
    // permits a downstream stop to skip one or more configured stops, except
    // after a GNSS gap: a reliably observed later stop then credits the
    // unobserved stops before it as skipped instead of stranding the ride.
    // A later stop sharing the location of a stop already passed (out-and-back
    // or loop routes) is ambiguous: the bus may still be at the passed copy.
    // It is credited only when the gap has lasted long enough to drive the
    // route from the last passed stop round to it. A fix still within the
    // minimum departure distance before then means the bus has not left, so
    // the gap is re-anchored there (at most every half revisit time, to bound
    // writes) and a long dwell can never age into a revisit.
    // Conversely a reached stop may share its location with a later one, the
    // far side of an out-and-back. Once the gap is long enough to have hidden
    // the drive between them, the direction the bus passes through decides
    // which copy it is at; until a fix shows one, neither is credited and the
    // gap stays open. A terminal copy has no far side, so time decides there.
    let nextIndex = safeCurrentIndex;
    let skippedStopIndices: number[] | undefined;
    let reanchoredGap: number | undefined;
    let awaitingDirection = false;
    const passedStops = stops.slice(0, nextIndex);
    const atPassedStopLocation = (point: TripRouteStop) =>
      passedStops.some(stop => haversineMeters(point, stop) <= SHARED_STOP_LOCATION_M);
    const gapElapsedMs = gnssGap !== undefined && Number.isFinite(input.timestamp) ? input.timestamp! - gnssGap : 0;
    const lastSkippable = leavingOrigin ? lastIndex - 1 : lastIndex;
    // Route distance between stops in O(1), so long itineraries stay cheap.
    const routeMeters: number[] = [0];
    for (let index = 1; index < stops.length; index += 1) {
      routeMeters.push(routeMeters[index - 1] + haversineMeters(stops[index - 1], stops[index]));
    }
    const pathMeters = (from: number, to: number) => routeMeters[to] - routeMeters[from];
    const reliableSegmentStart = segmentStart && !unreliableTripFix(segmentStart) ? segmentStart : undefined;
    // A stop is reached inside its corridor, but on a forward ride never from
    // across a divided road: a moving bus with the stop well to its offside is
    // passing the opposite direction's kerb. A reverse ride passes the same
    // pins from the other carriageway, so the gate does not apply to it.
    const movingHeading = motionState === "moving" && typeof input.speed === "number" &&
      input.speed >= MIN_HEADING_SPEED_KMH ? input.heading : undefined;
    const reachedStop = (index: number) => {
      if (!wasStopReached(stops[index], position, segmentStart)) return false;
      if (motionState !== "moving" || input.rideDirection === "reverse") return true;
      const offside = offsideMeters(stops[index], position, reliableSegmentStart, movingHeading);
      return offside === undefined || offside <= MAX_OFFSIDE_ARRIVAL_M;
    };
    // Evidence strong enough to credit a stop other than the next expected
    // one: a real pass in the route's direction through it, or a fix
    // practically on it. Parked jitter or a fix across the road is not.
    const travelledThrough = (index: number) => Boolean(reliableSegmentStart && motionState === "moving" &&
      reliableSegmentStart.motionState === "moving" &&
      haversineMeters(reliableSegmentStart, position) >= MIN_RECOVERY_TRAVEL_M &&
      travelsRouteWayThrough(stops, index, reliableSegmentStart, position));
    const observedLaterStop = (index: number) => reachedStop(index) &&
      (travelledThrough(index) || haversineMeters(position, stops[index]) <= STRICT_ARRIVAL_M);
    // A later stop pinned along a leg the ride has not driven yet (a
    // lollipop's return stop on the outbound road, a return stop across a
    // narrow road) is passed once on the way out. Being at it proves nothing
    // unless the direction of travel rules that leg out. Pins near the leg's
    // ends are the shared-location cases handled separately.
    const travelDirection = reliableSegmentStart && motionState === "moving" &&
      haversineMeters(reliableSegmentStart, position) >= MIN_DIRECTION_EVIDENCE_M
      ? localVector(reliableSegmentStart, position)
      : movingHeading !== undefined && Number.isFinite(movingHeading)
        ? { x: Math.sin(movingHeading * Math.PI / 180), y: Math.cos(movingHeading * Math.PI / 180) } : undefined;
    const onUndrivenLeg = (index: number) => {
      for (let leg = Math.max(0, nextIndex - 1); leg <= index - 2; leg += 1) {
        const [from, to] = [stops[leg], stops[leg + 1]];
        if (haversineMeters(stops[index], from) <= SHARED_STOP_LOCATION_M ||
          haversineMeters(stops[index], to) <= SHARED_STOP_LOCATION_M ||
          distanceToSegmentMeters(stops[index], from, to) > SHARED_STOP_LOCATION_M) continue;
        if (!travelDirection) return true;
        const along = localVector(from, to);
        const lengths = Math.hypot(travelDirection.x, travelDirection.y) * Math.hypot(along.x, along.y);
        if (lengths === 0 || (travelDirection.x * along.x + travelDirection.y * along.y) / lengths >=
          Math.cos((MAX_RECOVERY_HEADING_DIFFERENCE_DEG * Math.PI) / 180)) return true;
      }
      return false;
    };
    // A gap can only have hidden as much route as a bus could drive in it.
    const reachableInGap = (index: number) =>
      Math.max(0, pathMeters(nextIndex, index) - STOP_GEOFENCE_M) <= gapElapsedMs / 1000 * MAX_REVISIT_SPEED_MPS;
    // A bus standing at the terminal after an outage has finished the route even
    // when the road's last bend does not follow the line between the last two
    // stops and it parks off the pin. The usual completion radius then applies,
    // unless another stop or a leg not driven yet is near enough that the bus
    // could be standing there instead.
    const parkedAtTerminal = () => {
      const terminal = stops[lastIndex];
      if (!standingReliably || haversineMeters(position, terminal) > TERMINAL_COMPLETION_RADIUS_M) return false;
      return stops.every((stop, index) => index === lastIndex ||
        (haversineMeters(stop, terminal) > 2 * TERMINAL_COMPLETION_RADIUS_M &&
          (index < nextIndex - 1 || index >= lastIndex - 1 ||
            distanceToSegmentMeters(terminal, stop, stops[index + 1]) > 2 * TERMINAL_COMPLETION_RADIUS_M)));
    };
    const resolveSharedStop = (index: number): number | undefined => {
      for (let copy = index + 2; copy <= lastSkippable; copy += 1) {
        const apartM = haversineMeters(stops[copy], stops[index]);
        if (apartM > SHARED_STOP_LOCATION_M) continue;
        if (gapElapsedMs < Math.max(GNSS_GAP_MS, pathMeters(index, copy) / MAX_REVISIT_SPEED_MPS * 1000)) return index;
        // Distinct pins (opposite kerbs): a fix practically on one and clear
        // of the other says which one the bus is at, without a direction.
        if (apartM > STRICT_ARRIVAL_M) {
          const toIndex = haversineMeters(position, stops[index]), toCopy = haversineMeters(position, stops[copy]);
          if (toIndex <= STRICT_ARRIVAL_M && toCopy > STRICT_ARRIVAL_M) return index;
          if (toCopy <= STRICT_ARRIVAL_M && toIndex > STRICT_ARRIVAL_M) return copy;
        }
        const pass = sharedStopPass(stops, index, copy, position, segmentStart) ?? (copy === lastIndex ? "later" : undefined);
        return pass === undefined ? undefined : pass === "later" ? copy : index;
      }
      return index;
    };
    // Stops credited from the gap that its outage could not have hidden were
    // missed with telemetry running, so they are labelled passed but unobserved.
    let unobservedStopIndices: number[] | undefined;
    const creditThrough = (index: number | undefined) => {
      if (index === undefined) awaitingDirection = true;
      else if (index !== nextIndex) {
        const credited = Array.from({ length: index - nextIndex }, (_, offset) => nextIndex + offset);
        const hidden = credited.filter(stop => gapHiddenThrough === undefined || stop <= gapHiddenThrough);
        const missed = credited.filter(stop => !hidden.includes(stop));
        if (hidden.length > 0) skippedStopIndices = hidden;
        if (missed.length > 0) unobservedStopIndices = missed;
        nextIndex = index;
      }
    };
    const revisitMinimumMs = (index: number) =>
      Math.max(GNSS_GAP_MS, pathMeters(nextIndex - 1, index) / MAX_REVISIT_SPEED_MPS * 1000);
    // Re-anchor on every fix that still sits at a passed stop the route
    // revisits, whichever branch follows: a dwell whose jitter reaches into a
    // closely spaced next stop's corridor must not age into a revisit either.
    // Only stops near the bus can qualify, so filter by distance first.
    if (gnssGap !== undefined && nextIndex > 0) {
      // The bus is still at a revisited location when it is inside the later
      // stop's corridor (and that stop shares a passed location), or inside a
      // passed stop's corridor that the later stop shares.
      const passedHere = passedStops.filter(stop => haversineMeters(position, stop) <= STOP_GEOFENCE_M);
      for (let index = nextIndex + 1; index <= lastSkippable; index += 1) {
        const stillThere = haversineMeters(position, stops[index]) <= STOP_GEOFENCE_M
          ? atPassedStopLocation(stops[index])
          : passedHere.some(stop => haversineMeters(stop, stops[index]) <= SHARED_STOP_LOCATION_M);
        if (!stillThere) continue;
        const minimumMs = revisitMinimumMs(index);
        if (gapElapsedMs >= minimumMs / 2 && gapElapsedMs < minimumMs) {
          reanchoredGap = input.timestamp;
          break;
        }
      }
    }
    if (gnssGap !== undefined && nextIndex > 0 && !reachedStop(nextIndex)) {
      for (let index = nextIndex + 1; index <= lastSkippable; index += 1) {
        if (!reachableInGap(index)) break;
        if (!observedLaterStop(index) && !(index === lastIndex && parkedAtTerminal())) continue;
        if (atPassedStopLocation(stops[index]) && gapElapsedMs < revisitMinimumMs(index)) continue;
        if (onUndrivenLeg(index)) continue;
        creditThrough(resolveSharedStop(index));
        break;
      }
    } else if (gnssGap !== undefined && nextIndex > 0) {
      creditThrough(resolveSharedStop(nextIndex));
    }
    if (awaitingDirection) {
      return { tripState: "in_service", currentStopIndex: safeCurrentIndex,
        hasDepartedOrigin: hasDepartedOrigin || leavingOrigin, ...openGapFields(reanchoredGap ?? gnssGap!, true) };
    }
    // With continuous reliable telemetry a stop can still be missed (a detour,
    // or a stop pinned off the travelled road). Driving through one of the
    // later stops in the route's direction then credits the stops before
    // it as passed but unobserved, instead of stranding every later stop. A
    // target sharing a passed stop's location (out-and-back copy, loop
    // terminal) is ambiguous with the passed copy and is never credited here.
    // The scan has no fixed window, so the same holds for a target sharing
    // the location of a stop it would skip: a bus on an out-and-back's return
    // copy that never passed the outbound copy at the same place may just be
    // driving the road the wrong way, and must not drop the outbound leg.
    if (gnssGap === undefined && nextIndex > 0 && !reachedStop(nextIndex)) {
      const lastTarget = leavingOrigin ? lastIndex - 1 : lastIndex;
      for (let index = nextIndex + 1; index <= lastTarget; index += 1) {
        if (!reachedStop(index) || !travelledThrough(index)) continue;
        if (atPassedStopLocation(stops[index]) || stops.slice(nextIndex, index)
          .some(skipped => haversineMeters(skipped, stops[index]) <= SHARED_STOP_LOCATION_M)) break;
        if (onUndrivenLeg(index)) continue;
        unobservedStopIndices = Array.from({ length: index - nextIndex }, (_, offset) => nextIndex + offset);
        nextIndex = index;
        break;
      }
    }
    // No stop was reached, yet the bus has driven on past the next one along
    // the route (its pin is off the travelled road): credit it as unobserved.
    // Shared locations are ambiguous with another copy and are never credited.
    // Once an open gap's outage has ended (telemetry continuous again) the
    // same evidence holds, or a gap that hid a stop before off-road pins would
    // strand the ride; a stop the outage could have hidden is then a GNSS gap skip.
    if ((gnssGap === undefined || gapUntil !== undefined) && nextIndex > 0 && nextIndex < lastIndex &&
      !skippedStopIndices && !unobservedStopIndices &&
      !reachedStop(nextIndex) && motionState === "moving" && reliableSegmentStart?.motionState === "moving" &&
      !atPassedStopLocation(stops[nextIndex]) &&
      !stops.some((other, at) => at !== nextIndex && haversineMeters(other, stops[nextIndex]) <= SHARED_STOP_LOCATION_M) &&
      progressedPastStop(stops, nextIndex, reliableSegmentStart, position)) {
      if (gnssGap !== undefined && (gapHiddenThrough === undefined || nextIndex <= gapHiddenThrough)) {
        skippedStopIndices = [nextIndex];
      } else unobservedStopIndices = [nextIndex];
      nextIndex += 1;
    }
    const skipped = { ...(skippedStopIndices ? { skippedStopIndices } : {}),
      ...(unobservedStopIndices ? { unobservedStopIndices } : {}) };
    // Consecutive distinct pins sharing a place (the last outbound stop and
    // the first return stop on the opposite kerb, a U-turn apart) cannot be
    // told apart by proximity while the bus dwells between them. The later
    // one needs a moving pass along its own leg, or for a terminal a stop
    // practically on its pin.
    const distinguishable = (index: number) => {
      const apartM = haversineMeters(stops[index], stops[index - 1]);
      if (apartM <= SAME_PIN_M || apartM > SHARED_STOP_LOCATION_M || !reversesBetween(stops, index)) return true;
      if (index === lastIndex) return haversineMeters(position, stops[index]) <= STRICT_ARRIVAL_M;
      return Boolean(reliableSegmentStart && motionState === "moving" && reliableSegmentStart.motionState === "moving" &&
        haversineMeters(reliableSegmentStart, position) >= MIN_DIRECTION_EVIDENCE_M &&
        travelsRouteWayThrough([stops[index], stops[index + 1]], 0, reliableSegmentStart, position));
    };
    let lastCrossing = -Infinity;
    let observedStop = false;
    // Closely spaced stops can share corridor: a bus dwelling at the stop it
    // just reached is not yet at the next until it is at least as close to it.
    while (nextIndex > 0 && !(leavingOrigin && nextIndex === lastIndex) &&
      reachedStop(nextIndex) && distinguishable(nextIndex) &&
      haversineMeters(position, stops[nextIndex]) <= haversineMeters(position, stops[nextIndex - 1])) {
      observedStop = true;
      // Multiple closely spaced stops may be crossed in one accepted segment.
      // Consume them only in travel order, never by nearest-stop lookup.
      const dx = segmentStart ? position.lng - segmentStart.lng : 0;
      const dy = segmentStart ? position.lat - segmentStart.lat : 0;
      const lengthSquared = dx * dx + dy * dy;
      const crossing = segmentStart && lengthSquared > 0
        ? ((stops[nextIndex].lng - segmentStart.lng) * dx + (stops[nextIndex].lat - segmentStart.lat) * dy) / lengthSquared
        : 1;
      if (crossing < lastCrossing) break;
      lastCrossing = crossing;
      if (nextIndex === lastIndex) break;
      nextIndex += 1;
    }
    if (nextIndex === lastIndex && nextIndex > 0 && !leavingOrigin) {
      const terminal = stops[lastIndex];
      const prior = input.terminalArrival;
      const priorPassedAt = prior && Number.isSafeInteger(prior.passedAt) && Number.isSafeInteger(prior.startedAt) &&
        Number.isSafeInteger(prior.lastSampledAt) && prior.passedAt! <= (input.timestamp ?? Infinity) ? prior.passedAt : undefined;
      const closerThanPrevious = haversineMeters(position, terminal) <= haversineMeters(position, stops[lastIndex - 1]);
      // Passing through the arrival radius moving the route's way, then
      // stopping anywhere, is arrival too (the bus parked beyond the pin).
      // The corridor can reach back to a stop just before the terminal: a bus
      // rolling up to that stop is not passing the terminal until it is at
      // least as close to the terminal as to that stop.
      // A direct leg's only "leg" is the straight line from its origin, so it
      // takes a real moving pass without the heading test against that line.
      const movedThrough = Boolean(reliableSegmentStart && motionState === "moving" &&
        reliableSegmentStart.motionState === "moving" && haversineMeters(reliableSegmentStart, position) >= MIN_RECOVERY_TRAVEL_M);
      const passedNow = hasDepartedOrigin && distinguishable(lastIndex) && closerThanPrevious &&
        reachedStop(lastIndex) && (input.directTerminalLeg === true ? movedThrough : travelledThrough(lastIndex));
      const passedAt = priorPassedAt ?? (passedNow && Number.isSafeInteger(input.timestamp) ? input.timestamp : undefined);
      const withinCompletionRadius = distinguishable(lastIndex) && closerThanPrevious &&
        haversineMeters(position, terminal) <= TERMINAL_COMPLETION_RADIUS_M;
      const carried = passedAt !== undefined ? { startedAt: passedAt, lastSampledAt: passedAt, passedAt } : undefined;
      if (!standingReliably || !(withinCompletionRadius || (passedAt !== undefined && passedAt < input.timestamp!))) {
        return { tripState: "in_service", currentStopIndex: nextIndex, hasDepartedOrigin,
          ...(carried ? { terminalArrival: carried } : {}), ...skipped };
      }
      const timestamp = input.timestamp!;
      const usablePrior = prior && hasStoppedStreak(prior) && Number.isSafeInteger(prior.startedAt) && Number.isSafeInteger(prior.lastSampledAt) &&
        prior.startedAt <= prior.lastSampledAt && prior.lastSampledAt <= timestamp && timestamp - prior.lastSampledAt <= 60_000;
      const evidence: TerminalArrivalEvidence = {
        ...(usablePrior ? { startedAt: prior.startedAt, lastSampledAt: timestamp } : { startedAt: timestamp, lastSampledAt: timestamp }),
        ...(passedAt !== undefined ? { passedAt } : {}),
      };
      const confirmed = usablePrior && timestamp > prior.lastSampledAt && timestamp - prior.startedAt >= TERMINAL_ARRIVAL_CONFIRMATION_MS;
      return { tripState: confirmed ? "completed" : "in_service", currentStopIndex: nextIndex, hasDepartedOrigin,
        ...(!confirmed ? { terminalArrival: evidence } : {}), ...skipped };
    }
    // Observing any stop closes the gap; until then it stays open, unless its
    // outage hid nothing (above). A bus still at a revisited location keeps it open.
    const reanchored = !skippedStopIndices && !unobservedStopIndices && reanchoredGap !== undefined;
    const openGap = reanchored ? reanchoredGap : gnssGap;
    return { tripState: "in_service", currentStopIndex: nextIndex, hasDepartedOrigin: hasDepartedOrigin || leavingOrigin,
      ...(!observedStop ? openGapFields(openGap, reanchored) : {}), ...skipped };
  }

  const openGap = openGapFields(gnssGap);
  if (currentTripState === "maintenance") {
    return {
      tripState: "in_service",
      currentStopIndex,
      hasDepartedOrigin,
      ...openGap,
    };
  }

  return { tripState: currentTripState, currentStopIndex, hasDepartedOrigin, ...openGap };
}

export interface StopVisitInput extends TripRouteStop {
  motionState?: MotionState;
  gpsHdop?: number | null;
  stops: TripRouteStop[];
  tripState: string;
  currentStopIndex: number;
  hasDepartedOrigin: boolean;
  unobservedStopIndices?: readonly number[];
}

/**
 * The stop the bus is at now, for an "At B" acknowledgement that appears on
 * arrival rather than waiting for the next stop. The origin counts while the
 * bus is inside its corridor and has not departed; the terminal counts while
 * its completion is still being confirmed. Only a reliable fix inside a reached stop's corridor qualifies,
 * and a stop credited without being observed is never reported as visited.
 */
export function visitedStopIndex(input: StopVisitInput): number | null {
  const { stops } = input;
  if (stops.length === 0 || !Number.isSafeInteger(input.currentStopIndex)) return null;
  const lastIndex = stops.length - 1;
  if (input.tripState === "completed") return lastIndex;
  if (input.tripState !== "pre_departure" && input.tripState !== "in_service") return null;
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng) || unreliableTripFix(input)) return null;
  const position = { lat: input.lat, lng: input.lng };
  const index = Math.min(Math.max(input.currentStopIndex, 0), lastIndex);
  const observedAt = (stopIndex: number) => !input.unobservedStopIndices?.includes(stopIndex) &&
    haversineMeters(position, stops[stopIndex]) <= STOP_GEOFENCE_M;
  if (index === 0) {
    return !input.hasDepartedOrigin && haversineMeters(position, stops[0]) <= STOP_GEOFENCE_M ? 0 : null;
  }
  // As for completion: a terminal whose corridor covers the stop before it (a
  // short last hop, a U-turn pair) is where the bus is only once it is at
  // least as close to the terminal as to that stop.
  if (index === lastIndex && input.hasDepartedOrigin && observedAt(lastIndex) &&
    haversineMeters(position, stops[lastIndex]) <= haversineMeters(position, stops[lastIndex - 1])) return lastIndex;
  return observedAt(index - 1) ? index - 1 : null;
}
