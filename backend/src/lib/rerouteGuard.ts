import { createHash } from "node:crypto";
import { haversineMeters } from "./geo";
import { LruCache } from "./lruCache";

/**
 * Success-rate guard for live deviation reroutes (issue #594).
 *
 * The retry policy (rerouteRetry.ts) only slows FAILED provider calls. This
 * guard limits SUCCESSFUL ones: a minimum interval between two reroutes of a
 * ride, a cap per leg (one session and direction) and a cap per session. The
 * state lives on the live node (`rerouteGuard`) so a restart cannot reset it.
 * A held reroute never blocks telemetry: the claim simply declines and the ride
 * stays OFF_ROUTE with its last drawn line. A cap holds for the rest of the leg,
 * so a ride that has left its last dynamic line then goes back to the configured
 * line (no Routes call) instead of staying off route on a stale one.
 */
export const DEFAULT_REROUTE_MIN_INTERVAL_S = 60;
export const DEFAULT_REROUTE_MAX_PER_LEG = 10;
/** Per-ride (session) cap across all legs; once reached the ride is flagged for admins (issue #660). */
export const DEFAULT_REROUTE_MAX_PER_RIDE = 20;
export const DEFAULT_REROUTE_TERMINUS_RADIUS_M = 300;

const MAX_ENV_VALUE = 1_000_000;

export interface RerouteGuardConfig {
  minIntervalMs: number;
  maxPerLeg: number;
  maxPerSession: number;
  terminusRadiusM: number;
}

export interface RerouteGuardState {
  sessionId: string;
  sessionCount: number;
  leg: string;
  legCount: number;
  notBefore: number;
  /**
   * Set once per leg when the bus has been within the terminus radius with only
   * the final stop left. A later reroute would plan back to a stop it has been at.
   */
  terminusReachedAt?: number;
}

export type RerouteHeldReason = "interval" | "leg_cap" | "session_cap" | "terminus";
export type RoutesCallTrigger = "reroute" | "departure";
export type RoutesCallOutcome = "success" | "failure";

const SETTINGS = [
  { name: "REROUTE_MIN_INTERVAL_S", defaultValue: DEFAULT_REROUTE_MIN_INTERVAL_S },
  { name: "REROUTE_MAX_PER_LEG", defaultValue: DEFAULT_REROUTE_MAX_PER_LEG },
  { name: "REROUTE_MAX_PER_RIDE", defaultValue: DEFAULT_REROUTE_MAX_PER_RIDE },
  { name: "REROUTE_TERMINUS_RADIUS_M", defaultValue: DEFAULT_REROUTE_TERMINUS_RADIUS_M },
] as const;

/** Unset or blank uses the default; otherwise a whole number, 0 disables. Never echoes the value. */
function readWholeNumberEnv(name: string, defaultValue: number, env: NodeJS.ProcessEnv): number {
  const raw = env[name]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value > MAX_ENV_VALUE) {
    throw new RangeError(`${name} must be a whole number from 0 to ${MAX_ENV_VALUE} (0 disables it).`);
  }
  return value;
}

export function readRerouteGuardConfig(env: NodeJS.ProcessEnv = process.env): RerouteGuardConfig {
  const [interval, perLeg, perRide, radius] = SETTINGS.map(setting => readWholeNumberEnv(setting.name, setting.defaultValue, env));
  return {
    minIntervalMs: interval * 1000,
    maxPerLeg: perLeg,
    maxPerSession: perRide,
    terminusRadiusM: radius,
  };
}

/** Throws at startup when any guard setting is not a whole number. */
export function assertRerouteGuardEnvConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  readRerouteGuardConfig(env);
}

/** One leg is one session in one direction. */
export function rerouteLegKey(sessionId: string, direction: string): string {
  return createHash("sha256").update(JSON.stringify([sessionId, direction])).digest("hex").slice(0, 16);
}

function count(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
}

/**
 * Normalizes the stored guard for this session and leg: another session starts
 * fresh, another leg restarts only the leg count (the session total and the
 * interval still apply).
 */
export function readRerouteGuard(value: unknown, sessionId: string, leg: string): RerouteGuardState {
  const stored = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (!stored || stored.sessionId !== sessionId) {
    return { sessionId, sessionCount: 0, leg, legCount: 0, notBefore: 0 };
  }
  const terminusReachedAt = stored.leg === leg ? count(stored.terminusReachedAt) : 0;
  return {
    sessionId,
    sessionCount: count(stored.sessionCount),
    leg,
    legCount: stored.leg === leg ? count(stored.legCount) : 0,
    notBefore: count(stored.notBefore),
    ...(terminusReachedAt > 0 ? { terminusReachedAt } : {}),
  };
}

export type RerouteClaimDecision = { held: RerouteHeldReason } | { held: null; guard: RerouteGuardState };

/**
 * Evaluated inside the claim transaction; counting happens when the billable
 * call is claimed. The interval also starts at the claim, so a reroute is
 * spaced from the previous attempt whether it succeeded or failed (issue #660).
 */
export function decideRerouteClaim(
  stored: unknown, sessionId: string, leg: string, now: number, config: RerouteGuardConfig,
): RerouteClaimDecision {
  const guard = readRerouteGuard(stored, sessionId, leg);
  // A cap outlasts the interval, so it is the reason a capped leg is held.
  if (config.maxPerLeg > 0 && guard.legCount >= config.maxPerLeg) return { held: "leg_cap" };
  if (config.maxPerSession > 0 && guard.sessionCount >= config.maxPerSession) return { held: "session_cap" };
  if (config.minIntervalMs > 0 && now < guard.notBefore) return { held: "interval" };
  return { held: null, guard: { ...guard, legCount: guard.legCount + 1, sessionCount: guard.sessionCount + 1,
    notBefore: config.minIntervalMs > 0 ? now + config.minIntervalMs : 0 } };
}

/** A cap holds for the rest of the leg (or session); the interval only delays. */
export function rerouteHoldLastsLeg(reason: RerouteHeldReason | null): boolean {
  return reason === "leg_cap" || reason === "session_cap";
}

/** Starts the interval after a successful deviation reroute; counts are untouched. */
export function guardAfterSuccessfulReroute(
  stored: unknown, sessionId: string, leg: string, now: number, config: RerouteGuardConfig,
): RerouteGuardState {
  return { ...readRerouteGuard(stored, sessionId, leg), notBefore: config.minIntervalMs > 0 ? now + config.minIntervalMs : 0 };
}

/**
 * Terminus guard: only the final stop remains and the fix is within the radius
 * of it, so a reroute would only redraw the last few metres.
 */
export function withinTerminusRadius(
  remainingStops: readonly { lat: number; lng: number }[], fix: { lat: number; lng: number }, config: RerouteGuardConfig,
): boolean {
  return config.terminusRadiusM > 0 && remainingStops.length === 1 &&
    haversineMeters(fix, remainingStops[0]) <= config.terminusRadiusM;
}

/**
 * The first time this leg's bus is at its terminus (see withinTerminusRadius),
 * the guard records it; null when it is already recorded.
 */
export function guardAfterTerminusReached(
  stored: unknown, sessionId: string, leg: string, now: number,
): RerouteGuardState | null {
  const guard = readRerouteGuard(stored, sessionId, leg);
  return guard.terminusReachedAt ? null : { ...guard, terminusReachedAt: Math.max(1, Math.trunc(now)) };
}

/**
 * Hold a reroute when only the final stop remains and the bus is at it now, or
 * has been during this leg and drove on (it was not completed there). Either
 * way a reroute would only plan back to the terminus.
 */
export function terminusHoldsReroute(
  remainingStops: readonly { lat: number; lng: number }[], fix: { lat: number; lng: number }, config: RerouteGuardConfig,
  stored: unknown, sessionId: string, leg: string,
): boolean {
  return withinTerminusRadius(remainingStops, fix, config) || (config.terminusRadiusM > 0 &&
    remainingStops.length === 1 && readRerouteGuard(stored, sessionId, leg).terminusReachedAt !== undefined);
}

const stats = {
  routesCalls: { reroute: { success: 0, failure: 0 }, departure: { success: 0, failure: 0 } },
  held: { interval: 0, leg_cap: 0, session_cap: 0, terminus: 0 } as Record<RerouteHeldReason, number>,
  ridesCapped: 0,
  passedStopsSkipped: 0,
};
// Bounded so a long-lived process cannot grow one entry per leg forever.
const loggedHolds = new LruCache<string, true>(1_000);

/**
 * One structured line per Routes call; no positions, polylines or keys. The
 * console bridge (logger.ts) sets the log `message` to the event name.
 */
export function recordRoutesCall(trigger: RoutesCallTrigger, outcome: RoutesCallOutcome): void {
  stats.routesCalls[trigger][outcome]++;
  console.info("routes_call", { event: "routes_call", trigger, outcome });
}

/** Counts stops a reroute itinerary left out because the bus had already passed them (#659). */
export function recordPassedStopsSkipped(stops: number): void {
  if (Number.isSafeInteger(stops) && stops > 0) stats.passedStopsSkipped += stops;
}

/** Counts every held reroute; logs at most one line per leg and reason. */
export function recordRerouteHeld(reason: RerouteHeldReason, leg: string): void {
  stats.held[reason]++;
  const key = `${leg}:${reason}`;
  if (loggedHolds.get(key)) return;
  loggedHolds.set(key, true);
  console.info("reroute_held", { event: "reroute_held", reason });
}

/**
 * A ride reached its reroute cap: one warning per ride, counted for /api/health.
 * No positions or identifiers beyond the opaque leg hash.
 */
export function recordRerouteCapReached(leg: string): void {
  stats.ridesCapped++;
  console.warn("reroute_cap_reached", { event: "reroute_cap_reached", leg });
}

export function getRerouteGuardStatus() {
  return {
    routesCalls: {
      reroute: { ...stats.routesCalls.reroute }, departure: { ...stats.routesCalls.departure },
    },
    held: { ...stats.held },
    ridesCapped: stats.ridesCapped,
    passedStopsSkipped: stats.passedStopsSkipped,
    resetsOnRestart: true,
  };
}

/** Test seam: clears counters and the once-per-leg log memory. */
export function resetRerouteGuardStatsForTests(): void {
  for (const trigger of ["reroute", "departure"] as const) stats.routesCalls[trigger] = { success: 0, failure: 0 };
  for (const reason of Object.keys(stats.held) as RerouteHeldReason[]) stats.held[reason] = 0;
  stats.ridesCapped = 0;
  stats.passedStopsSkipped = 0;
  loggedHolds.clear();
}
