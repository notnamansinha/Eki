import { describe, expect, it } from "vitest";
import { EtaCarryForward, VehicleSpeedSmoother } from "./vehicleEtaSpeed";

function feed(s: VehicleSpeedSmoother, speeds: number[], startAt = 0, stepMs = 15_000) {
  let out: number | null = null;
  speeds.forEach((kmh, i) => { const at = startAt + i * stepMs; out = s.update(at, kmh, at); });
  return out as number | null;
}

describe("VehicleSpeedSmoother", () => {
  it("shows no speed (so no ETA) until enough moving samples span enough time", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [40, 40, 40])).toBeNull(); // 3 samples, 30 s
    expect(s.update(45_000, 40, 45_000)).toBe(40); // 4 samples, 45 s, 3 stable updates
  });
  it("ignores stopped and walking-pace fixes", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [0, 3, 4, 0, 2])).toBeNull();
  });
  it("averages recent moving speed instead of one momentary value, with the 25 km/h floor", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [60, 50, 40, 50])).toBe(50);
    const slow = new VehicleSpeedSmoother();
    expect(feed(slow, [10, 12, 11, 10])).toBe(25);
  });
  it("withholds the value while smoothed speed still swings more than 20%", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [30, 30, 30, 90])).toBeNull(); // mean jumps 30 -> 45
    expect(s.update(60_000, 90, 60_000)).toBeNull();
    expect(s.update(75_000, 90, 75_000)).toBeNull();
    expect(s.update(90_000, 90, 90_000)).toBeGreaterThan(50);
  });
  it("drops samples older than 150 s and ignores repeated or older timestamps", () => {
    const s = new VehicleSpeedSmoother();
    feed(s, [40, 40, 40, 40]);
    expect(s.update(45_000, 99, 45_000)).toBe(40); // duplicate timestamp ignored
    expect(s.update(45_000, 40, 200_000)).toBeNull(); // all aged out
  });
});

describe("EtaCarryForward", () => {
  const MIN = 60_000;
  it("keeps the displayed minute from rising while the bus moves at normal speed", () => {
    const c = new EtaCarryForward();
    expect(c.apply({ a: 8 * MIN - 5_000 }, 0, 40, "r").a).toBe(8 * MIN - 5_000);
    // A dip in smoothed speed says 9 min away: still shown as 8 (ceiling at 8 min from t=0).
    const shown = c.apply({ a: 9 * MIN - 20_000 }, 5_000, 30, "r").a;
    expect(Math.ceil((shown - 5_000) / MIN)).toBe(8);
  });
  it("still counts down by itself, so it never freezes", () => {
    const c = new EtaCarryForward();
    c.apply({ a: 8 * MIN }, 0, 40, "r");
    // Estimate stays far away, yet the label drops to 7 after the minute passes.
    const shown = c.apply({ a: 20 * MIN }, 90_000, 40, "r").a;
    expect(Math.ceil((shown - 90_000) / MIN)).toBe(7);
  });
  it("allows a rise when the bus is stopped or slow (red light)", () => {
    const c = new EtaCarryForward();
    c.apply({ a: 3 * MIN }, 0, 40, "r");
    expect(c.apply({ a: 6 * MIN }, 10_000, 0, "r").a).toBe(6 * MIN);
    // The ceiling was dropped: still 6 min later when moving again, not capped to the old 3.
    expect(c.apply({ a: 6 * MIN }, 20_000, 40, "r").a).toBe(6 * MIN);
  });
  it("allows a rise after a reroute or session change, and after a gap with no estimate", () => {
    const c = new EtaCarryForward();
    c.apply({ a: 3 * MIN }, 0, 40, "r1");
    expect(c.apply({ a: 7 * MIN }, 5_000, 40, "r2").a).toBe(7 * MIN);
    c.reset();
    expect(c.apply({ a: 9 * MIN }, 10_000, 40, "r2").a).toBe(9 * MIN);
  });
});
