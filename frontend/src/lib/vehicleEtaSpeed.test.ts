import { describe, expect, it } from "vitest";
import {
  ETA_CARRY_MAX_FIX_GAP_MS, ETA_PLANNED_MAX_KMH, ETA_SPEED_MAX_AGE_MS, EtaCarryForward, plannedEtaSpeedKmh, VehicleSpeedHistory,
  VehicleSpeedSmoother,
} from "./vehicleEtaSpeed";
import { routeInRideDirection } from "./rideDirection";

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
  it("ignores repeated or older timestamps", () => {
    const s = new VehicleSpeedSmoother();
    feed(s, [40, 40, 40, 40]);
    expect(s.update(45_000, 99, 45_000)).toBe(40); // duplicate timestamp ignored
    expect(s.update(30_000, 99, 46_000)).toBe(40); // older timestamp ignored
  });
  it("drops samples after 150 s of moving time, counting a gap after a moving fix in full", () => {
    const s = new VehicleSpeedSmoother();
    feed(s, [40, 40, 40, 40]);
    // No fix for 155 s after a moving one (an uplink stall): the bus kept moving, so all aged out.
    expect(s.update(200_000, 40, 200_000)).toBeNull();
  });
  it("keeps the speed while the bus waits at a light for longer than the window (14 Dec ride)", () => {
    const s = new VehicleSpeedSmoother();
    for (let t = 0; t <= 60_000; t += 1_000) s.update(t, 30, t);
    // A 167 s queue at 1 Hz: no moving time passes, so nothing expires and the ETA stays.
    for (let t = 61_000; t <= 228_000; t += 1_000) expect(s.update(t, 0, t), `at ${t / 1000}s`).toBe(30);
  });
  it("does not change the speed while the bus stands still (no countdown at a stop)", () => {
    const s = new VehicleSpeedSmoother();
    for (let t = 0; t <= 60_000; t += 1_000) s.update(t, 20, t);
    for (let t = 61_000; t <= 120_000; t += 1_000) s.update(t, 40, t);
    const before = s.update(121_000, 0, 121_000);
    expect(before).toBeGreaterThan(25);
    // With a wall-clock window the 20 km/h fixes expired during the stop and the speed rose to 40.
    for (let t = 122_000; t <= 300_000; t += 3_000) expect(s.update(t, 0, t), `at ${t / 1000}s`).toBe(before);
  });
  it("replaces the speed from before a stop once the bus has moved for another 150 s", () => {
    const s = new VehicleSpeedSmoother();
    for (let t = 0; t <= 150_000; t += 1_000) s.update(t, 30, t);
    for (let t = 151_000; t <= 400_000; t += 3_000) s.update(t, 0, t);
    let speed: number | null = null;
    for (let t = 401_000; t <= 560_000; t += 1_000) speed = s.update(t, 50, t);
    expect(speed).toBe(50);
  });
  it("drops moving fixes older than ten minutes however long the bus stands still", () => {
    const s = new VehicleSpeedSmoother();
    for (let t = 0; t <= 60_000; t += 1_000) s.update(t, 30, t);
    let speed: number | null = null;
    for (let t = 61_000; t <= ETA_SPEED_MAX_AGE_MS; t += 1_000) speed = s.update(t, 0, t);
    expect(speed).toBe(30); // the first fix is exactly ten minutes old
    expect(s.update(61_000 + ETA_SPEED_MAX_AGE_MS, 0, 61_000 + ETA_SPEED_MAX_AGE_MS)).toBeNull();
  });
});

describe("plannedEtaSpeedKmh", () => {
  it("is the route's road distance over its planned duration", () => {
    // Route 2 on the 14 Dec 2026 ride: 25,606 m planned at 3,423 s.
    expect(plannedEtaSpeedKmh({ distanceMeters: 25_606, duration: "3423s" })).toBeCloseTo(26.93, 2);
  });
  it("never goes below the 25 km/h floor or above a bus's top average", () => {
    expect(plannedEtaSpeedKmh({ distanceMeters: 10_000, duration: "3600s" })).toBe(25);
    expect(plannedEtaSpeedKmh({ distanceMeters: 25_606, duration: "60s" })).toBe(ETA_PLANNED_MAX_KMH);
  });
  it("uses the plan of the ride's direction", () => {
    const route = { id: "r", name: "R", color: "#000", waypoints: [], stops: [],
      distanceMeters: 25_000, duration: "3600s", reverseDistanceMeters: 30_000, reverseDuration: "2700s" };
    expect(plannedEtaSpeedKmh(routeInRideDirection(route, "forward"))).toBe(25);
    expect(plannedEtaSpeedKmh(routeInRideDirection(route, "reverse"))).toBe(40);
  });
  it("is the floor when the route has no usable plan", () => {
    for (const plan of [{}, { distanceMeters: 1_000 }, { duration: "600s" }, { distanceMeters: 1_000, duration: "0s" },
      { distanceMeters: 1_000, duration: "soon" }, { distanceMeters: -1_000, duration: "600s" }, { distanceMeters: 1_000, duration: "-600s" }]) {
      expect(plannedEtaSpeedKmh(plan), JSON.stringify(plan)).toBe(25);
    }
  });
});

describe("VehicleSpeedSmoother.priceKmh", () => {
  it("prices at the planned speed until the measured speed is stable, so a fresh open shows an ETA (14 Dec ride)", () => {
    const s = new VehicleSpeedSmoother();
    expect(s.priceKmh(27)).toBe(27); // no fix yet
    s.update(0, 35, 0);
    expect(s.priceKmh(27)).toBe(27); // one moving fix
    s.update(2_000, 0, 2_000);
    expect(s.priceKmh(27)).toBe(27); // standing at a light when the map opened
  });
  it("takes a faster measured speed at once, so the estimates only come down", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [40, 40, 40, 40])).toBe(40);
    expect(s.priceKmh(27)).toBe(40);
  });
  it("blends a slower measured speed in over the 150 s window, so a displayed minute does not jump up", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [10, 12, 11, 10])).toBe(25);
    // 45 s of moving time covered: 30% measured, 70% planned.
    expect(s.priceKmh(40)).toBeCloseTo(35.5, 6);
    let last = s.priceKmh(40);
    for (let t = 60_000; t <= 150_000; t += 15_000) {
      s.update(t, 10, t);
      expect(s.priceKmh(40), `at ${t / 1000}s`).toBeLessThan(last);
      last = s.priceKmh(40);
    }
    expect(last).toBe(25); // the whole window covered
  });
  it("prices at the planned speed again while the measured speed swings", () => {
    const s = new VehicleSpeedSmoother();
    expect(feed(s, [30, 30, 30, 90])).toBeNull();
    expect(s.priceKmh(27)).toBe(27);
  });
  it("is never under the floor, whatever plan it is given", () => {
    const s = new VehicleSpeedSmoother();
    expect(s.priceKmh(Number.NaN)).toBe(25);
    expect(s.priceKmh(5)).toBe(25);
  });
});

describe("VehicleSpeedHistory", () => {
  it("keeps one smoother per bus and ride, so a reopened map keeps the bus's speed", () => {
    const history = new VehicleSpeedHistory();
    const first = history.smoother("route_1", "bus_1", "session_a");
    expect(history.smoother("route_1", "bus_1", "session_a")).toBe(first);
    // A new ride (session) of the same bus starts again.
    expect(history.smoother("route_1", "bus_1", "session_b")).not.toBe(first);
    expect(history.smoother("route_1", "bus_2", "session_c")).not.toBe(first);
  });
  it("forgets a route's buses that left it, and keeps other routes' buses", () => {
    const history = new VehicleSpeedHistory();
    const kept = history.smoother("route_1", "bus_1", "s1");
    const gone = history.smoother("route_1", "bus_2", "s2");
    const other = history.smoother("route_2", "bus_3", "s3");
    history.retain("route_1", new Set(["bus_1"]));
    expect(history.smoother("route_1", "bus_1", "s1")).toBe(kept);
    expect(history.smoother("route_1", "bus_2", "s2")).not.toBe(gone);
    expect(history.smoother("route_2", "bus_3", "s3")).toBe(other);
  });
  it("creates smoothers with the given factory and stays bounded", () => {
    let created = 0;
    const history = new VehicleSpeedHistory(() => { created++; return new VehicleSpeedSmoother(); });
    const oldest = history.smoother("route_1", "bus_0", "s");
    for (let i = 1; i <= 40; i++) history.smoother("route_1", `bus_${i}`, "s");
    expect(created).toBe(41);
    expect(history.smoother("route_1", "bus_0", "s")).not.toBe(oldest);
  });
});

describe("EtaCarryForward", () => {
  const MIN = 60_000;
  /** A fresh fix taken at `now`. */
  const at = (now: number, fixKmh = 40, resetKey = "r") => ({ now, fixAt: now, fixKmh, resetKey });
  const minutes = (shown: number, now: number) => Math.ceil((shown - now) / MIN);
  it("keeps the displayed minute from rising while the bus moves at normal speed", () => {
    const c = new EtaCarryForward();
    expect(c.apply({ a: 8 * MIN - 5_000 }, at(0)).a).toBe(8 * MIN - 5_000);
    // A dip in smoothed speed says 9 min away: still shown as 8 (ceiling at 8 min from t=0).
    expect(minutes(c.apply({ a: 9 * MIN - 20_000 }, at(5_000, 30)).a, 5_000)).toBe(8);
  });
  it("counts down through a wobble, but never shows more than a minute before the estimate", () => {
    const c = new EtaCarryForward();
    const shownMinutes = (t: number, away: number) => minutes(c.apply({ a: t + away }, at(t)).a, t);
    // A fix every 10 s, and the estimate stays 7:50 away: the bus falls behind the label's countdown.
    expect(shownMinutes(0, 470_000)).toBe(8);
    for (let t = 10_000; t < 150_000; t += 10_000) shownMinutes(t, 470_000);
    // 150 s on: one minute less than the estimate (7), not the 8:00 ceiling's 5:30 (6).
    expect(shownMinutes(150_000, 470_000)).toBe(7);
    // An estimate that rises by far more shows, less that one minute.
    expect(shownMinutes(160_000, 20 * MIN)).toBe(19);
    // The ceiling followed it up, so it never sits more than a minute below the estimate:
    // when the estimate comes back down, it shows as is.
    expect(c.apply({ a: 170_000 + 470_000 }, at(170_000)).a).toBe(170_000 + 470_000);
  });
  it("shows 1 or 0 minutes only when the estimate does, since boarding reads them", () => {
    const c = new EtaCarryForward();
    // A fix every 10 s; the estimate counts down at half speed from 2:00, so the 2:00 ceiling runs ahead of it.
    for (let t = 0; t <= 240_000; t += 10_000) {
      const away = 120_000 - t / 2;
      const shown = minutes(c.apply({ a: t + away }, at(t)).a, t);
      const estimate = minutes(t + away, t);
      expect(shown <= 1, `at ${t / 1000}s`).toBe(estimate <= 1);
      expect(shown <= 0, `at ${t / 1000}s`).toBe(estimate <= 0);
      // At 70 s the ceiling alone would say 1 min (50 s left); at 130 s, 0.
      if (t === 70_000) expect(shown).toBe(2);
      if (t === 130_000) expect(shown).toBe(1);
    }
  });
  it("allows a rise when the bus is stopped or slow (red light)", () => {
    const c = new EtaCarryForward();
    c.apply({ a: 3 * MIN }, at(0));
    expect(c.apply({ a: 6 * MIN }, at(10_000, 0)).a).toBe(6 * MIN);
    // The ceiling was dropped: still 6 min later when moving again, not capped to the old 3.
    expect(c.apply({ a: 6 * MIN }, at(20_000)).a).toBe(6 * MIN);
  });
  it("allows a rise after a reroute or session change, and after a gap with no estimate", () => {
    const c = new EtaCarryForward();
    c.apply({ a: 3 * MIN }, at(0, 40, "r1"));
    expect(c.apply({ a: 7 * MIN }, at(5_000, 40, "r2")).a).toBe(7 * MIN);
    c.reset();
    expect(c.apply({ a: 9 * MIN }, at(10_000, 40, "r2")).a).toBe(9 * MIN);
  });
  it("drops the ceilings after a tracking gap or on a stale fix", () => {
    const g = ETA_CARRY_MAX_FIX_GAP_MS; // LIVE_DELAYED_MS
    const gap = new EtaCarryForward();
    gap.apply({ a: 8 * MIN }, at(0));
    // Fixes g apart are continuous: the ceiling (8:00 from t=0) still holds.
    expect(gap.apply({ a: g + 8 * MIN }, at(g)).a).toBe(8 * MIN);
    // Fixes resume 100 s after the last one: the estimate shows, not the old ceiling.
    expect(gap.apply({ a: g + 100_000 + 8 * MIN }, at(g + 100_000, 30)).a).toBe(g + 100_000 + 8 * MIN);
    const stale = new EtaCarryForward();
    stale.apply({ a: 8 * MIN }, at(0));
    // The same fix, recalculated once it is older than g: the estimate shows.
    expect(stale.apply({ a: g + 1 + 8 * MIN }, { now: g + 1, fixAt: 0, fixKmh: 40, resetKey: "r" }).a)
      .toBe(g + 1 + 8 * MIN);
  });
});
