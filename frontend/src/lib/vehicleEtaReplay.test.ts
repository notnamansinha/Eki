import { describe, expect, it } from "vitest";
import { busStopArrivalTimestamps } from "./busEta";
import { EtaCarryForward, VehicleSpeedSmoother } from "./vehicleEtaSpeed";

// For #666. APPROXIMATION: the raw 1 Dec 2026 eta_snapshots.csv and fixes
// are not in the repository. This drives a synthetic bus along a straight road
// at the 10-43 km/h range the issue reports for the 18:24-18:30 stretch (with a
// signal stop), through the same pipeline PassengerMap uses: a per-bus
// VehicleSpeedSmoother, then busStopArrivalTimestamps. It checks the two
// acceptance criteria on that approximation, not on the real traces.
const M_PER_DEG = 111_195;
const point = (north: number) => ({ lat: 23 + north / M_PER_DEG, lng: 72 });
const STOP_NORTH = 6_000;
const stop = { id: "thaltej", ...point(STOP_NORTH) };
const path = Array.from({ length: 61 }, (_, i) => point(i * 100));

/** Speed (km/h) at a given second: cruise 25-43 km/h, slow 10-15 km/h, one 20 s halt. */
function speedAt(second: number): number {
  if (second >= 200 && second < 220) return 0;
  const wave = Math.sin(second / 23);
  return second >= 300 && second < 420 ? 12 + 3 * wave : 34 + 9 * wave;
}

function ride(sampleEverySeconds: number, speed: (second: number) => number = speedAt, maxSeconds = 700) {
  const smoother = new VehicleSpeedSmoother();
  const carry = new EtaCarryForward();
  const rows: { second: number; etaS: number | null; rawS: number | null; metresLeft: number; speed: number; moving: boolean }[] = [];
  let north = 0;
  const heading = 0;
  for (let second = 0; second <= maxSeconds && north < STOP_NORTH - 50; second++) {
    const kmh = speed(second);
    north += kmh / 3.6;
    if (second % sampleEverySeconds !== 0) continue;
    const now = second * 1000;
    const smoothed = smoother.update(now, kmh, now);
    let etaS: number | null = null;
    let rawS: number | null = null;
    if (smoothed === null) carry.reset();
    else {
      const arrivals = busStopArrivalTimestamps({ busPoint: point(north), heading, speedKmh: smoothed, path,
        remainingStops: [stop], now });
      rawS = (arrivals.thaltej - now) / 1000;
      etaS = (carry.apply(arrivals, { now, fixAt: now, fixKmh: kmh, resetKey: "route-1" }).thaltej - now) / 1000;
    }
    rows.push({ second, etaS, rawS, metresLeft: STOP_NORTH - north, speed: kmh, moving: kmh >= 5 });
  }
  return rows;
}

describe("1 Dec 2026 ETA replay (approximated)", () => {
  const rows = ride(5);
  const shown = rows.filter(r => r.etaS !== null);

  it("shows no ETA until the speed is stable, then shows one", () => {
    expect(rows[0].etaS).toBeNull();
    expect(shown.length).toBeGreaterThan(20);
  });

  it("ETA to a fixed stop never rises by more than the speed swing allows, and trends down", () => {
    // Acceptance: monotonic decrease at normal speed. Count rises on the displayed (whole-minute) ETA.
    const minutes = shown.map(r => Math.ceil(r.etaS! / 60));
    const rises = minutes.filter((m, i) => i > 0 && m > minutes[i - 1]);
    expect(minutes.at(-1)!).toBeLessThan(minutes[0]);
    // Strict monotonic on the displayed minute is only expected while speed is steady (the slow stretch may legitimately lengthen it).
    expect(rises.length).toBeLessThanOrEqual(2);
  });

  it("is monotonic while the bus moves at normal speed (15 km/h or more)", () => {
    // Compare each displayed minute with the previous one, skipping any step where the bus is below 15 km/h.
    shown.forEach((r, i) => {
      if (i === 0 || r.speed < 15 || shown[i - 1].speed < 15) return;
      expect(Math.ceil(r.etaS! / 60), `at ${r.second}s`).toBeLessThanOrEqual(Math.ceil(shown[i - 1].etaS! / 60));
    });
  });

  it("never shows the same displayed ETA for 2+ minutes while the bus moves", () => {
    let runStart = shown[0];
    let runMinutes = Math.ceil(shown[0].etaS! / 60);
    for (const row of shown) {
      const m = Math.ceil(row.etaS! / 60);
      if (m !== runMinutes) { runStart = row; runMinutes = m; continue; }
      expect(row.second - runStart.second, `frozen at ${runMinutes} min from ${runStart.second}s`).toBeLessThan(120);
    }
  });
});

// Above 15 km/h but under the 25 km/h price speed, the bus falls behind every
// estimate. The label must still follow it, not count down at clock speed.
describe("a sustained 18 km/h stretch (synthetic)", () => {
  // 40 km/h for two minutes, then 18 km/h for the remaining 4.7 km (about 15 minutes).
  const rows = ride(1, second => second < 120 ? 40 : 18, 1_200);
  const shown = rows.filter(r => r.etaS !== null);

  it("reaches the stop at 18 km/h after more than ten minutes", () => {
    expect(rows.at(-1)!.metresLeft).toBeLessThan(60);
    expect(shown.filter(r => r.speed === 18).length).toBeGreaterThan(600);
  });

  it("never shows the stop more than a minute before the estimate, or 0 min while the bus is over 500 m away", () => {
    for (const r of shown) {
      expect(Math.round((r.rawS! - r.etaS!) * 1000), `at ${r.second}s`).toBeLessThanOrEqual(60_000);
      if (r.metresLeft > 500) expect(Math.ceil(r.etaS! / 60), `at ${r.second}s`).toBeGreaterThan(0);
    }
  });

  it("counts down without a rise once the speed has settled at 18 km/h", () => {
    const settled = shown.filter(r => r.second >= 120 + 150);
    settled.forEach((r, i) => {
      if (i > 0) expect(Math.ceil(r.etaS! / 60), `at ${r.second}s`).toBeLessThanOrEqual(Math.ceil(settled[i - 1].etaS! / 60));
    });
  });
});
