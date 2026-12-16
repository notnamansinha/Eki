import { ETA_SPEED_FLOOR_KMH } from "./etaConstants";
import { LIVE_DELAYED_MS } from "./liveBusFreshness";

/** Recent moving speed is averaged over this much of the bus's moving time (#666). */
export const ETA_SPEED_WINDOW_MS = 150_000;
/** A moving fix older than this is dropped, however long the bus has stood still. */
export const ETA_SPEED_MAX_AGE_MS = 600_000;
/** A fix slower than this is a stop or GPS drift, not vehicle travel. */
export const ETA_MOVING_MIN_KMH = 5;
/** Moving fixes needed, spread over at least ETA_MIN_SPAN_MS, before the measured speed is used. */
export const ETA_MIN_MOVING_SAMPLES = 4;
export const ETA_MIN_SPAN_MS = 45_000;
/** The last ETA_STABLE_UPDATES smoothed speeds must stay within this ratio. */
export const ETA_STABLE_UPDATES = 3;
export const ETA_STABLE_RATIO = 1.2;

/** A planned route speed above this is no bus's average: a car's estimate on an open road, or a bad duration. */
export const ETA_PLANNED_MAX_KMH = 50;

/**
 * Speed (km/h) to price a bus's ETA at before its own speed is stable: the
 * route's planned average speed in the ride's direction (its road distance
 * over its planned duration, both saved with the route geometry), between the
 * 25 km/h floor and ETA_PLANNED_MAX_KMH. A route without a usable plan gives
 * the floor.
 */
export function plannedEtaSpeedKmh(route: { distanceMeters?: number; duration?: string }): number {
  const seconds = Number.parseFloat(route.duration ?? "");
  const metres = route.distanceMeters ?? Number.NaN;
  if (!(seconds > 0) || !(metres > 0)) return ETA_SPEED_FLOOR_KMH;
  return Math.min(Math.max((metres * 3.6) / seconds, ETA_SPEED_FLOOR_KMH), ETA_PLANNED_MAX_KMH);
}

/** `movedMs`: the bus's moving time when the fix was taken. */
interface Sample { at: number; kmh: number; movedMs: number }

/**
 * Smoothed vehicle speed for one bus. `update` returns the measured speed, or
 * null while there is no stable vehicle-based one; `priceKmh` then gives the
 * speed to price the trip with. A walking-pace or momentary value is never
 * used: stopped fixes are ignored, the mean is floored at ETA_SPEED_FLOOR_KMH.
 *
 * The window is the bus's last 150 s of moving time, not of clock time. Time
 * counts as moving only after a moving fix, so a red light or a queue neither
 * expires the speed nor changes it: with a clock window the 14 Dec 2026 ride's
 * ETAs counted down while the bus stood still, as slower fixes expired, then
 * blanked for two minutes in a 167 s queue. A gap after a moving fix (an
 * uplink stall) counts in full, since the bus kept going.
 */
export class VehicleSpeedSmoother {
  private samples: Sample[] = [];
  private recent: number[] = [];
  private lastAt = Number.NEGATIVE_INFINITY;
  private lastMoving = false;
  private movedMs = 0;
  private stable: number | null = null;

  update(sampleAt: number, speedKmh: number, now: number): number | null {
    this.stable = this.measure(sampleAt, speedKmh, now);
    return this.stable;
  }

  /**
   * The speed to price the ETA at after `update`, given the route's planned
   * speed (`plannedEtaSpeedKmh`). Until the measured speed is stable (a first
   * open, or the bus seen moving again after the samples aged out) it is the
   * plan, so an ETA shows at once instead of "Calculating": on the 14 Dec 2026
   * ride every opening of the map waited 45 s or more after the bus was next
   * seen moving. A measured speed faster than the plan is used at once, so the
   * estimates only come down. A slower one is blended in by the share of the
   * 150 s window its samples cover, so the estimates rise gradually and the
   * carry-forward keeps a displayed minute from jumping up.
   */
  priceKmh(plannedKmh: number): number {
    const planned = Number.isFinite(plannedKmh) ? Math.max(plannedKmh, ETA_SPEED_FLOOR_KMH) : ETA_SPEED_FLOOR_KMH;
    if (this.stable === null) return planned;
    if (this.stable >= planned) return this.stable;
    const covered = Math.min(1, (this.movedMs - this.samples[0].movedMs) / ETA_SPEED_WINDOW_MS);
    return planned + (this.stable - planned) * covered;
  }

  private measure(sampleAt: number, speedKmh: number, now: number): number | null {
    let changed = false;
    if (Number.isFinite(sampleAt) && sampleAt > this.lastAt) {
      if (this.lastMoving) this.movedMs += sampleAt - this.lastAt;
      this.lastAt = sampleAt;
      this.lastMoving = Number.isFinite(speedKmh) && speedKmh >= ETA_MOVING_MIN_KMH;
      if (this.lastMoving) {
        this.samples.push({ at: sampleAt, kmh: speedKmh, movedMs: this.movedMs });
        changed = true;
      }
    }
    const kept = this.samples.filter((s) =>
      this.movedMs - s.movedMs <= ETA_SPEED_WINDOW_MS && now - s.at <= ETA_SPEED_MAX_AGE_MS);
    // Expiry changes the mean as much as a new fix does: record (and so gate)
    // the mean of the samples actually kept, never one that includes expired ones.
    if (kept.length !== this.samples.length) changed = true;
    this.samples = kept;
    if (changed && kept.length > 0) {
      this.recent.push(this.effective());
      if (this.recent.length > ETA_STABLE_UPDATES) this.recent.shift();
    }
    if (this.samples.length < ETA_MIN_MOVING_SAMPLES) return null;
    const span = this.samples[this.samples.length - 1].at - this.samples[0].at;
    if (span < ETA_MIN_SPAN_MS) return null;
    if (this.recent.length < ETA_STABLE_UPDATES) return null;
    if (Math.max(...this.recent) / Math.min(...this.recent) > ETA_STABLE_RATIO) return null;
    return this.effective();
  }

  private effective(): number {
    const mean = this.samples.reduce((sum, s) => sum + s.kmh, 0) / this.samples.length;
    return Math.max(mean, ETA_SPEED_FLOOR_KMH);
  }
}

/** Rides whose speed history is kept at once; the least recently used goes first. */
const MAX_SPEED_HISTORIES = 32;

/**
 * Speed smoothers that outlive one map view. The passenger workspace keeps
 * one, so opening the map again, or its remount once the followed bus is
 * known, keeps each bus's measured speed instead of pricing at the plan for
 * 45 s or more again. One smoother per bus and ride (route and session).
 */
export class VehicleSpeedHistory {
  private readonly rides = new Map<string, VehicleSpeedSmoother>();

  constructor(private readonly create: () => VehicleSpeedSmoother = () => new VehicleSpeedSmoother()) {}

  smoother(routeId: string, busId: string, sessionId: string | undefined): VehicleSpeedSmoother {
    const key = JSON.stringify([routeId, busId, sessionId ?? null]);
    const smoother = this.rides.get(key) ?? this.create();
    this.rides.delete(key);
    this.rides.set(key, smoother);
    if (this.rides.size > MAX_SPEED_HISTORIES) this.rides.delete(this.rides.keys().next().value!);
    return smoother;
  }

  /** Forgets the route's buses that are no longer on it; other routes keep theirs. */
  retain(routeId: string, busIds: { has(busId: string): boolean }): void {
    for (const key of [...this.rides.keys()]) {
      const [route, bus] = JSON.parse(key) as [string, string];
      if (route === routeId && !busIds.has(bus)) this.rides.delete(key);
    }
  }
}

/** At or above this latest fix speed the bus is at normal travel speed (#666). */
export const ETA_CARRY_NORMAL_MIN_KMH = 15;
/** The shown arrival never sits further than this before the estimate. */
export const ETA_CARRY_MAX_LEAD_MS = 60_000;
/** A fix older than this, or this long after the previous one, is a tracking gap. */
export const ETA_CARRY_MAX_FIX_GAP_MS = LIVE_DELAYED_MS;

export interface EtaCarryContext {
  now: number;
  /** Sample time and speed of the bus's latest fix. */
  fixAt: number;
  fixKmh: number;
  /** Route geometry, session and direction: a change drops the ceilings. */
  resetKey: string;
}

/**
 * Per-bus carry-forward for the displayed ETA of each stop (#666). While the
 * bus moves at normal speed a dip and recovery in the smoothed speed must not
 * make the countdown go 8, 9, 8. Each stop keeps a ceiling (the end of the
 * whole minute it showed) that only lowers, so the label counts down by itself
 * through such a wobble. The shown time never sits more than a minute before
 * the estimate: a bus slower than the price speed cannot drift the label away
 * from it, and a larger rise in the estimate shows, less that one minute. In
 * the last minute the estimate shows as is, so the label says 1 or 0 only when
 * the estimate does (boarding reads those). A slow fix (under 15 km/h), a
 * tracking gap (a fix more than LIVE_DELAYED_MS old, or that long after the
 * previous one) or a new route version, session or direction drops the
 * ceilings, so a real delay shows.
 */
export class EtaCarryForward {
  private ceilings = new Map<string, number>();
  private resetKey: string | undefined;
  private lastFixAt = Number.NEGATIVE_INFINITY;

  /** Returns arrival timestamps (ms): at most a minute before the estimate. */
  apply(arrivals: Readonly<Record<string, number>>, { now, fixAt, fixKmh, resetKey }: EtaCarryContext): Record<string, number> {
    const normal = Number.isFinite(fixKmh) && fixKmh >= ETA_CARRY_NORMAL_MIN_KMH;
    const continuous = Number.isFinite(fixAt) && now - fixAt <= ETA_CARRY_MAX_FIX_GAP_MS &&
      fixAt - this.lastFixAt <= ETA_CARRY_MAX_FIX_GAP_MS;
    if (!normal || !continuous || resetKey !== this.resetKey) this.ceilings.clear();
    this.resetKey = resetKey;
    if (Number.isFinite(fixAt)) this.lastFixAt = Math.max(this.lastFixAt, fixAt);
    const next = new Map<string, number>();
    const out: Record<string, number> = {};
    for (const [stopId, arrival] of Object.entries(arrivals)) {
      // Lowest allowed: a minute before the estimate, and never into the last
      // minute (60 s or less) before the estimate gets there.
      const lowest = Math.max(arrival - ETA_CARRY_MAX_LEAD_MS, Math.min(arrival, now + 60_001));
      const ceiling = this.ceilings.get(stopId);
      const shown = ceiling === undefined ? arrival : Math.max(Math.min(arrival, ceiling), lowest);
      out[stopId] = shown;
      const endOfMinute = now + Math.max(0, Math.ceil((shown - now) / 60_000)) * 60_000;
      next.set(stopId, Math.max(Math.min(ceiling ?? Infinity, endOfMinute), lowest));
    }
    this.ceilings = next;
    return out;
  }

  /** No estimate is shown (unstable speed): forget the ceilings. */
  reset(): void {
    this.ceilings.clear();
  }
}
