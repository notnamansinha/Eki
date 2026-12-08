import { describe, expect, it } from "vitest";
import { VehicleSpeedSmoother } from "./vehicleEtaSpeed";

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
  it("checks the mean after expired samples are dropped, not before (#738 review)", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [30, 30, 30, 30])).toBe(30);
    // 0 s sample expires at 151 s: the mean is 37.5 (25% above 30), not 36.
    expect(s.update(151_000, 60, 151_000)).toBeNull();
  });
  it("re-checks stability when expiry alone changes the mean (#738 review)", () => {
    const s = new VehicleSpeedSmoother();
    for (const [sec, kmh] of [[0, 90], [100, 30], [115, 30], [130, 30]]) s.update(sec * 1000, kmh, sec * 1000);
    expect(s.update(145_000, 30, 145_000)).toBe(42);
    // A stopped fix adds no sample, but the 90 km/h one expires: 42 -> 30 is a 40% swing.
    expect(s.update(160_000, 0, 160_000)).toBeNull();
  });
  it("drops samples older than 150 s and ignores repeated or older timestamps", () => {
    const s = new VehicleSpeedSmoother();
    feed(s, [40, 40, 40, 40]);
    expect(s.update(45_000, 99, 45_000)).toBe(40); // duplicate timestamp ignored
    expect(s.update(45_000, 40, 200_000)).toBeNull(); // all aged out
  });
});
