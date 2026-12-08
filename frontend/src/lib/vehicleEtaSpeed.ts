import { ETA_SPEED_FLOOR_KMH } from "./etaConstants";

/** Recent moving speed is averaged over this window (#666). */
export const ETA_SPEED_WINDOW_MS = 150_000;
/** A fix slower than this is a stop or GPS drift, not vehicle travel. */
export const ETA_MOVING_MIN_KMH = 5;
/** Moving fixes needed, spread over at least ETA_MIN_SPAN_MS, before any ETA. */
export const ETA_MIN_MOVING_SAMPLES = 4;
export const ETA_MIN_SPAN_MS = 45_000;
/** The last ETA_STABLE_UPDATES smoothed speeds must stay within this ratio. */
export const ETA_STABLE_UPDATES = 3;
export const ETA_STABLE_RATIO = 1.2;

interface Sample { at: number; kmh: number }

/**
 * Smoothed vehicle speed for one bus. `update` returns the speed to price the
 * trip with, or null while there is no stable vehicle-based estimate; callers
 * must then show no ETA. A walking-pace or momentary value is never returned:
 * stopped fixes are ignored, the mean is floored at ETA_SPEED_FLOOR_KMH.
 */
export class VehicleSpeedSmoother {
  private samples: Sample[] = [];
  private recent: number[] = [];
  private lastAt = Number.NEGATIVE_INFINITY;

  update(sampleAt: number, speedKmh: number, now: number): number | null {
    if (Number.isFinite(sampleAt) && sampleAt > this.lastAt) {
      this.lastAt = sampleAt;
      if (Number.isFinite(speedKmh) && speedKmh >= ETA_MOVING_MIN_KMH) {
        this.samples.push({ at: sampleAt, kmh: speedKmh });
        const speed = this.effective();
        this.recent.push(speed);
        if (this.recent.length > ETA_STABLE_UPDATES) this.recent.shift();
      }
    }
    this.samples = this.samples.filter((s) => now - s.at <= ETA_SPEED_WINDOW_MS);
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

/** At or above this latest fix speed the bus is at normal travel speed (#666). */
export const ETA_CARRY_NORMAL_MIN_KMH = 15;

/**
 * Per-bus carry-forward for the displayed ETA of each stop (#666). While the
 * bus moves at normal speed a stop's displayed whole minute never rises: the
 * smoothed speed dips and recovers, and that must not make the countdown go
 * 8, 9, 8. Each stop keeps a ceiling (a whole number of minutes from the time
 * it was set) that only ever lowers, so the label still counts down by itself
 * and never freezes. A stopped or slow bus (latest fix under 15 km/h), no
 * estimate, or a new route version drops the ceilings, so a real delay shows.
 */
export class EtaCarryForward {
  private ceilings = new Map<string, number>();
  private resetKey: string | undefined;

  /** Returns arrival timestamps (ms) with no stop later than its ceiling. */
  apply(arrivals: Readonly<Record<string, number>>, now: number, latestKmh: number, resetKey: string): Record<string, number> {
    const normal = Number.isFinite(latestKmh) && latestKmh >= ETA_CARRY_NORMAL_MIN_KMH;
    if (!normal || resetKey !== this.resetKey) this.ceilings.clear();
    this.resetKey = resetKey;
    const next = new Map<string, number>();
    const out: Record<string, number> = {};
    for (const [stopId, arrival] of Object.entries(arrivals)) {
      const ceiling = this.ceilings.get(stopId);
      const shown = ceiling === undefined ? arrival : Math.min(arrival, ceiling);
      out[stopId] = shown;
      const wholeMinutes = Math.max(0, Math.ceil((shown - now) / 60_000));
      next.set(stopId, Math.min(ceiling ?? Infinity, now + wholeMinutes * 60_000));
    }
    this.ceilings = next;
    return out;
  }

  /** No estimate is shown (unstable speed): forget the ceilings. */
  reset(): void {
    this.ceilings.clear();
  }
}
