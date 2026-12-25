import { haversineMeters, type LatLng } from "./geo";

/** `automaticPauseReason` written when an admin ends a ride early. */
export const MANUAL_END_EARLY_PAUSE_REASON = "manual_end_early";
/** The bus is "at the first stop" when a fresh fix is within this distance of it. */
export const MANUAL_PAUSE_RELEASE_RADIUS_M = 100;
/**
 * A bus that was already at the first stop when the ride was ended never
 * "returns" to it. After this long still within the radius, the pause is released anyway.
 */
export const MANUAL_PAUSE_MAX_HOLD_MS = 10 * 60_000;
/**
 * An End ride early pause belongs to the ride that was ended. After this long
 * it is released wherever the bus is, so a bus that never returns to within the
 * radius still gets its next service. It lasts out the bus's day, so a bus the
 * admin ended does not show up again on its way home. A bus with route times
 * loses it earlier: when its route's next window begins, or at once when the
 * tracker changes route (`scheduledRouteSwitch.ts`).
 */
export const MANUAL_PAUSE_MAX_AGE_MS = 12 * 60 * 60_000;
/** Per-bus minimum spacing between release checks (each check reads the route). */
export const MANUAL_PAUSE_CHECK_INTERVAL_MS = 15_000;

export interface ManualPauseState {
  departed: boolean;
  pausedAt: number | null;
}

/** The pause state of a live node, or null when it is not paused by "End ride early". */
export function manualPauseState(node: Record<string, unknown> | null | undefined): ManualPauseState | null {
  if (!node || node.automaticServicePaused !== true || node.automaticPauseReason !== MANUAL_END_EARLY_PAUSE_REASON) return null;
  const pausedAt = Number(node.automaticPausedAt);
  return { departed: node.automaticPauseDeparted === true, pausedAt: Number.isFinite(pausedAt) && pausedAt > 0 ? pausedAt : null };
}

export type ManualPauseDecision = "release" | "mark_departed" | "hold";

/**
 * Releases the pause when the bus is back at the first stop of its route after
 * the ended ride (or has sat there for MANUAL_PAUSE_MAX_HOLD_MS), or wherever
 * the bus is once the route's current service window (`windowStart`) began
 * after the pause or the pause is MANUAL_PAUSE_MAX_AGE_MS old.
 */
export function decideManualPauseRelease(
  state: ManualPauseState,
  position: LatLng,
  firstStop: LatLng,
  now: number,
  windowStart: number | null = null,
): ManualPauseDecision {
  const distance = haversineMeters(position, firstStop);
  if (!Number.isFinite(distance)) return "hold";
  if (state.pausedAt !== null &&
      (now - state.pausedAt >= MANUAL_PAUSE_MAX_AGE_MS || (windowStart !== null && state.pausedAt < windowStart))) return "release";
  if (distance > MANUAL_PAUSE_RELEASE_RADIUS_M) return state.departed ? "hold" : "mark_departed";
  if (state.departed) return "release";
  return state.pausedAt !== null && now - state.pausedAt >= MANUAL_PAUSE_MAX_HOLD_MS ? "release" : "hold";
}
