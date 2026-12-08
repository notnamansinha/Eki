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
    let changed = false;
    if (Number.isFinite(sampleAt) && sampleAt > this.lastAt) {
      this.lastAt = sampleAt;
      if (Number.isFinite(speedKmh) && speedKmh >= ETA_MOVING_MIN_KMH) {
        this.samples.push({ at: sampleAt, kmh: speedKmh });
        changed = true;
      }
    }
    const kept = this.samples.filter((s) => now - s.at <= ETA_SPEED_WINDOW_MS);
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
