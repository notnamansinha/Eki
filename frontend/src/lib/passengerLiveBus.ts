import { serverNow } from "./serverClock";
import {
  isActiveBusEntry,
  rideServiceState,
  type ActiveBusEntry,
} from "./activeBusEntries";
import { hasValidBusCoordinates, isLiveBusTimestamp, liveBusFreshnessTimestamp } from "./liveBusFreshness";
import { outlivesTrackerOutage, passengerRetentionMs } from "./liveBusSnapshot";
import { normalizePassengerBusAvailability } from "./passengerBusAvailability";

export interface PassengerLiveBus extends ActiveBusEntry {
  busId: string;
  routeId: string;
  lat: number;
  lng: number;
  heading: number;
  speed: number;
  timestamp: number;
  deviceState: "online" | "offline";
  tripState: "pre_departure" | "in_service" | "completed";
  motionState: "moving" | "stopped" | "uncertain";
  status?: "active" | "offline";
}

function busIdFromNodeKey(key: string, routeId: string): string | null {
  const suffix = `_${routeId}`;
  if (!key.endsWith(suffix)) return null;
  const rawBusId = key.slice(0, -suffix.length).trim();
  const busId = rawBusId.startsWith("node:") ? rawBusId.slice(5) : rawBusId;
  return busId.length > 0 ? busId : null;
}

/**
 * Convert one untrusted RTDB value into the single shape shared by the
 * passenger route list and map. A complete server-owned service lifecycle is
 * required. Direction-pending rides remain visible so passengers can see the
 * pending status, but direction-derived route features stay gated downstream.
 */
export function normalizePassengerLiveBus(
  key: string,
  value: unknown,
  now = serverNow(),
): PassengerLiveBus | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const routeId = typeof raw.routeId === "string" ? raw.routeId.trim() : "";
  if (!routeId) return null;

  const storedBusId = typeof raw.busId === "string" ? raw.busId.trim() : "";
  const busId = storedBusId || busIdFromNodeKey(key, routeId);
  if (!busId) return null;

  const candidate: Record<string, unknown> = { ...raw, busId, routeId };
  if (
    !isActiveBusEntry(candidate, now) ||
    !hasValidBusCoordinates(candidate.lat, candidate.lng)
  ) {
    return null;
  }
  const serviceState = rideServiceState(candidate);
  if (serviceState === "not_armed" || serviceState === "completed") return null;
  // A ride in service stays at its last known position while its tracker is
  // silent; liveBusHealth labels it as not live. Any other offline ride is
  // hidden exactly like an offline device.
  if (
    (candidate.deviceState === "offline" && !outlivesTrackerOutage(candidate)) ||
    !isLiveBusTimestamp(liveBusFreshnessTimestamp(candidate), now, passengerRetentionMs(candidate))
  ) return null;

  return {
    ...candidate,
    busId,
    routeId,
    lat: candidate.lat as number,
    lng: candidate.lng as number,
    heading: typeof candidate.heading === "number" ? candidate.heading : 0,
    speed: typeof candidate.speed === "number" ? candidate.speed : 0,
    timestamp: typeof candidate.timestamp === "number" ? candidate.timestamp : 0,
    deviceState:
      candidate.deviceState === "online" ? "online" : "offline",
    tripState:
      candidate.tripState === "in_service"
        ? "in_service"
        : candidate.tripState === "completed"
          ? "completed"
          : "pre_departure",
    motionState:
      candidate.motionState === "moving" || candidate.motionState === "stopped"
        ? candidate.motionState
        : "uncertain",
    status:
      candidate.status === "active" || candidate.status === "offline"
        ? candidate.status
        : undefined,
  };
}

export function passengerLiveBuses(
  snapshot: Record<string, unknown> | null | undefined,
  now = serverNow(),
): PassengerLiveBus[] {
  if (!snapshot) return [];
  return Object.entries(snapshot).flatMap(([key, value]) => {
    const bus = normalizePassengerLiveBus(key, value, now);
    return bus ? [bus] : [];
  });
}

export type PassengerTripState =
  | "pre_departure"
  | "in_service"
  | "completed";

/** Completed rides are no longer visible, but their terminal state still has
 * to reach joined-passenger feedback and ride-finalization logic. */
export function passengerTripStates(
  snapshot: Record<string, unknown> | null | undefined,
): Map<string, PassengerTripState> {
  const states = new Map<string, PassengerTripState>();
  if (!snapshot) return states;
  for (const value of Object.values(snapshot)) {
    if (typeof value !== "object" || value === null) continue;
    const bus = value as Record<string, unknown>;
    if (bus.automaticTurnaround === true && typeof bus.previousSessionId === "string" &&
        /^[A-Za-z0-9_-]{1,128}$/.test(bus.previousSessionId) && bus.previousSessionId !== bus.sessionId) {
      states.set(bus.previousSessionId, "completed");
    }
    if (typeof bus.lastCompletedSessionId === "string" && bus.lastCompletedSessionId && typeof bus.lastCompletedAt === "number" && Number.isFinite(bus.lastCompletedAt)) states.set(bus.lastCompletedSessionId, "completed");
    if (typeof bus.sessionId !== "string" || bus.sessionId.length === 0) continue;
    if (
      bus.tripState !== "pre_departure" &&
      bus.tripState !== "in_service" &&
      bus.tripState !== "completed"
    ) {
      continue;
    }
    states.set(bus.sessionId, bus.tripState);
  }
  return states;
}

export type PassengerMapBus = Omit<PassengerLiveBus, "tripState"> & {
  tripState?: PassengerLiveBus["tripState"];
};

function sameField(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  // Small primitive lists (unobserved stop indices) arrive as new arrays on every snapshot.
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) || Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

/** Preserve identity for unchanged normalized RTDB entries, including fresh reset snapshots. */
export function reusePassengerMapBus(previous: PassengerMapBus | undefined, next: PassengerMapBus): PassengerMapBus {
  if (!previous) return next;
  const a = previous as unknown as Record<string, unknown>;
  const b = next as unknown as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameField(a[key], b[key]))
    ? previous : next;
}

/** Viewing an online device does not create or authorize a passenger ride. */
export function normalizePassengerMapBus(
  key: string, value: unknown, now = serverNow(),
): PassengerMapBus | null {
  const service = normalizePassengerLiveBus(key, value, now);
  if (service) return service;
  const device = normalizePassengerBusAvailability(key, value, now);
  if (!device || !hasValidBusCoordinates(device.lat, device.lng)) return null;
  return {
    ...device,
    lat: device.lat as number, lng: device.lng as number,
    heading: device.heading ?? 0, speed: device.speed ?? 0,
    timestamp: device.timestamp ?? 0, deviceState: "online",
    motionState: device.motionState ?? "uncertain",
  };
}

export function passengerLiveBusSelectionKey(bus: Pick<ActiveBusEntry, "busId" | "routeId" | "sessionId">): string {
  return typeof bus.sessionId === "string" && bus.sessionId.length > 0
    ? `session:${bus.sessionId}`
    : `bus:${bus.routeId}:${bus.busId}`;
}
