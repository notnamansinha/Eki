import { describe, expect, it } from "vitest";
import { busStopArrivalTimestamps } from "./busEta";
import { LIVE_DELAYED_MS, SIGNAL_LOST_MS } from "./liveBusFreshness";
import { EtaCarryForward, plannedEtaSpeedKmh, VehicleSpeedSmoother } from "./vehicleEtaSpeed";
import { FIELD_PROFILE_ARRIVALS_S, FIELD_PROFILE_FIXES } from "./vehicleEtaFieldProfile.fixture";

// Regression replay of the 14 Dec 2026 field ride (11 stops, about 70 min, four
// uplink stalls of 18-63 s, traffic stops of up to 167 s). The fixture keeps
// only each fix's timing and reported speed; the bus runs along a synthetic
// straight road, its position the integral of that speed, and each stop sits
// where the bus was when the passenger first saw "At <stop>". Fixes and a
// 15 s tick drive the pipeline PassengerMap runs for one bus: health (live,
// delayed, lost), VehicleSpeedSmoother priced against the route's planned
// speed, busStopArrivalTimestamps, then EtaCarryForward while live. Road
// geometry, reroutes and stop pins are out of scope here; the offline replay
// of the real records covers them.
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const M_PER_DEG = 111_195;
const point = (metres: number) => ({ lat: 23 + metres / M_PER_DEG, lng: 72 });

interface Fix { at: number; kmh: number; metres: number }
function decodeFixes(): Fix[] {
  const fixes: Fix[] = [];
  let at = 0;
  for (let i = 0; i < FIELD_PROFILE_FIXES.length; i += 2) {
    const dt = B64.indexOf(FIELD_PROFILE_FIXES[i]);
    const kmh = B64.indexOf(FIELD_PROFILE_FIXES[i + 1]);
    at += dt * 1000;
    const previous = fixes.at(-1);
    const metres = previous ? previous.metres + ((previous.kmh + kmh) / 2 / 3.6) * dt : 0;
    fixes.push({ at, kmh, metres });
  }
  return fixes;
}

const FIXES = decodeFixes();
const ARRIVALS = FIELD_PROFILE_ARRIVALS_S.map(s => s * 1000);
/** Where the bus was at a time, between fixes. */
function metresAt(at: number): number {
  const next = FIXES.findIndex(fix => fix.at >= at);
  if (next <= 0) return next === 0 ? 0 : FIXES.at(-1)!.metres;
  const a = FIXES[next - 1], b = FIXES[next];
  return a.metres + (b.metres - a.metres) * (at - a.at) / (b.at - a.at);
}
const STOPS = ARRIVALS.map((at, i) => ({ id: `s${i + 1}`, ...point(metresAt(at)) }));
const END = FIXES.at(-1)!.metres;
const PATH = Array.from({ length: Math.ceil(END / 100) + 3 }, (_, i) => point(i * 100 - 100));
/** The ride's route as saved: 25,606 m planned at 3,423 s (26.9 km/h). */
const PLANNED_KMH = plannedEtaSpeedKmh({ distanceMeters: 25_606, duration: "3423s" });

interface Row {
  now: number;
  /** Index into STOPS of the next stop. */
  next: number;
  health: "live" | "delayed" | "lost";
  /** Shown arrival per stop; null while the stop shows "Calculating". */
  shown: (number | null)[];
  /** The estimate before the carry-forward. */
  raw: (number | null)[];
  kmh: number;
  /** Speed the estimate was priced at, and whether the measured speed was stable. */
  price: number;
  stable: boolean;
}

/**
 * The map opened at `openAt` (ms into the ride) with no speed history and kept
 * open until `until`. On opening it sees the latest fix at or before `openAt`.
 */
function replay(openAt = 0, until = Infinity): Row[] {
  const smoother = new VehicleSpeedSmoother();
  const carry = new EtaCarryForward();
  const rows: Row[] = [];
  const current = FIXES.findLast(fix => fix.at <= openAt);
  const events: { now: number; fix?: Fix }[] = current ? [{ now: openAt, fix: current }] : [];
  for (const fix of FIXES) if (fix.at > openAt && fix.at <= until) events.push({ now: fix.at, fix });
  for (let now = openAt + 15_000; now < Math.min(FIXES.at(-1)!.at, until); now += 15_000) events.push({ now });
  events.sort((a, b) => a.now - b.now || (a.fix ? -1 : 1));
  let latest: Fix | undefined;
  for (const { now, fix } of events) {
    if (fix) latest = fix;
    if (!latest) continue;
    const next = ARRIVALS.findIndex(at => at > now);
    if (next < 0) break;
    const age = now - latest.at;
    const health = age > SIGNAL_LOST_MS ? "lost" : age > LIVE_DELAYED_MS ? "delayed" : "live";
    const none = STOPS.map(() => null);
    if (health === "lost") {
      carry.reset();
      rows.push({ now, next, health, shown: none, raw: none, kmh: latest.kmh, price: Number.NaN, stable: false });
      continue;
    }
    const stable = smoother.update(latest.at, latest.kmh, now) !== null;
    const price = smoother.priceKmh(PLANNED_KMH);
    const remaining = STOPS.slice(next);
    const raw = busStopArrivalTimestamps({ busPoint: point(latest.metres), heading: 0, speedKmh: price,
      path: PATH, remainingStops: remaining, now });
    const shown = health === "live"
      ? carry.apply(raw, { now, fixAt: latest.at, fixKmh: latest.kmh, resetKey: "ride" })
      : raw;
    rows.push({ now, next, health, kmh: latest.kmh, price, stable,
      shown: STOPS.map(stop => shown[stop.id] ?? null), raw: STOPS.map(stop => raw[stop.id] ?? null) });
  }
  return rows;
}

const ROWS = replay();

/** Signed error (shown - actual arrival, seconds) for every shown stop ahead, weighted per event. */
function errors(rows = ROWS) {
  return rows.flatMap(row => row.shown.flatMap((at, k) => at === null || k < row.next ? [] :
    [{ e: (at - ARRIVALS[k]) / 1000, horizon: (ARRIVALS[k] - row.now) / 60_000 }]));
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

describe("14 Dec 2026 field ride replay (anonymised profile)", () => {
  it("is the ride the fixture describes", () => {
    expect(FIXES.length).toBeGreaterThan(4_000);
    expect(STOPS).toHaveLength(10);
    expect(END).toBeGreaterThan(20_000);
  });

  it("prices at the route's planned speed, not a momentary fix, until the vehicle speed is stable (#666)", () => {
    const firstMoving = FIXES.find(fix => fix.kmh >= 5)!.at;
    const firstStable = ROWS.find(row => row.stable)!.now;
    expect(firstStable - firstMoving).toBeGreaterThanOrEqual(45_000);
    for (const row of ROWS.filter(r => r.now < firstStable && r.health !== "lost")) {
      expect(row.price, `at ${row.now / 1000}s`).toBeCloseTo(26.93, 2);
      expect(row.shown[row.next], `at ${row.now / 1000}s`).not.toBeNull();
    }
  });

  it("keeps the next stop's ETA through traffic stops while the bus keeps reporting", () => {
    const start = ROWS.findIndex(row => row.shown[row.next] !== null);
    let longest = 0, since: number | undefined;
    for (const row of ROWS.slice(start)) {
      const blank = row.health === "live" && row.shown[row.next] === null;
      if (blank) since ??= row.now;
      else if (since !== undefined) { longest = Math.max(longest, row.now - since); since = undefined; }
    }
    // The 150 s clock window blanked every ETA for 56 s here (two minutes on the real road) in a 167 s queue.
    expect(longest).toBeLessThanOrEqual(10_000);
  });

  it("does not count down while the bus stands still", () => {
    // Each stop of a minute or more: the estimate for the next stop must not come closer.
    let checked = 0;
    for (let i = 0; i < FIXES.length; i++) {
      if (FIXES[i].kmh >= 5 || (i > 0 && FIXES[i - 1].kmh < 5)) continue;
      let j = i;
      while (j + 1 < FIXES.length && FIXES[j + 1].kmh < 5) j++;
      if (FIXES[j].at - FIXES[i].at < 60_000) continue;
      const during = ROWS.filter(row => row.now >= FIXES[i].at + 10_000 && row.now <= FIXES[j].at && row.health === "live" &&
        row.raw[row.next] !== null && row.next === ROWS.find(r => r.now >= FIXES[i].at)!.next);
      if (during.length < 2) continue;
      const left = during.map(row => row.raw[row.next]! - row.now);
      checked++;
      expect(Math.min(...left), `stop at ${FIXES[i].at / 1000}s`).toBeGreaterThanOrEqual(left[0] - 5_000);
    }
    expect(checked).toBeGreaterThanOrEqual(3);
  });

  it("shows an ETA through the whole live ride, no less accurate than the clock window", () => {
    const shownShare = ROWS.filter(row => row.health === "live" && row.shown[row.next] !== null).length /
      ROWS.filter(row => row.health === "live").length;
    // The clock window showed one 95.8% of the time, the moving window alone 98.7%.
    expect(shownShare).toBe(1);
    // Early on average (the clock window: -121 s, mean error 187 s): priced at the
    // moving speed, while the bus also stops at lights and in queues. Once that
    // speed is stable the plan blended into it makes estimates a little earlier
    // (from -108 s and 184 s).
    const measured = errors(ROWS.filter(row => row.stable));
    expect(mean(measured.map(x => x.e))).toBeGreaterThan(-115);
    expect(mean(measured.map(x => Math.abs(x.e)))).toBeLessThan(190);
    // Before it is stable, at the start of the ride, the plan errs early rather than late.
    const planned = errors(ROWS.filter(row => !row.stable && row.health !== "lost"));
    expect(planned.length).toBeGreaterThan(300);
    expect(planned.filter(x => x.e > 120).length / planned.length).toBeLessThan(0.02);
    // Within ten minutes of the stop, rarely more than a minute late (1.8% before):
    // a late ETA can make a passenger miss the bus.
    const near = errors().filter(x => x.horizon <= 10);
    expect(near.filter(x => x.e > 60).length / near.length).toBeLessThan(0.03);
  });

  it("never shows a negative ETA or an out-of-order stop list", () => {
    for (const row of ROWS) {
      const shown = row.shown.slice(row.next).filter((at): at is number => at !== null);
      shown.forEach((at, i) => {
        expect(at).toBeGreaterThanOrEqual(row.now);
        if (i > 0) expect(at).toBeGreaterThanOrEqual(shown[i - 1]);
      });
    }
  });
});

// A passenger who opens the app mid-ride has no speed history. On the 14 Dec
// ride every such opening showed "Calculating" for 45 s or more after the bus
// was next seen moving (the 4 fixes over 45 s gate); two screen recordings
// show it for a whole 70 s and 30 s clip, opened about 326 s and 746 s in.
describe("14 Dec 2026 field ride replay: opening the map mid-ride", () => {
  const firstMoving = FIXES.find(fix => fix.kmh >= 5)!.at;
  const OPENS: number[] = [];
  for (let open = firstMoving; open < ARRIVALS.at(-1)! - 60_000; open += 30_000) OPENS.push(open);
  const FRESH = OPENS.map(open => ({ open, rows: replay(open, open + 600_000) }));
  /** Time the next stop showed "Calculating" while the bus was live, from opening to its first ETA. */
  const waited = (rows: Row[]) => {
    let ms = 0;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].shown[rows[i].next] !== null) return ms;
      if (rows[i].health === "live") ms += (rows[i + 1]?.now ?? rows[i].now) - rows[i].now;
    }
    return ms;
  };

  it("shows an ETA as soon as the map opens while the bus is live, at every 30 s of the ride", () => {
    expect(FRESH.length).toBeGreaterThan(130);
    const slow = FRESH.filter(({ rows }) => waited(rows) > 0).map(({ open, rows }) => `${open / 1000}s: ${waited(rows) / 1000}s`);
    expect(slow).toEqual([]);
  });

  it("is beaten by the bus at first sight no more often than the first ETA the stability gate showed, 45 s or more later", () => {
    // What the passenger reads first, for every stop ahead: the gate's first ETAs were
    // beaten by the bus by more than 2 minutes 10.1% of the time (mean error 199 s);
    // priced at the 25 km/h floor instead of the plan, 16.5%.
    const first = FRESH.flatMap(({ rows }) => {
      const row = rows.find(r => r.shown[r.next] !== null);
      return row ? errors([row]) : [];
    });
    expect(first.length).toBeGreaterThan(700);
    expect(first.filter(x => x.e > 120).length / first.length).toBeLessThan(0.11);
    expect(mean(first.map(x => Math.abs(x.e)))).toBeLessThan(215);
  });

  it("blends a slower measured speed in, so its arrival does not push displayed minutes up", () => {
    // Rises of a displayed minute while the bus moves at 15 km/h or more, over every
    // opening's first 10 minutes. The stability gate alone: 90 (on fewer ETAs); switching
    // straight from the plan to the measured speed: 226.
    let rises = 0;
    for (const { rows } of FRESH) {
      for (let k = 0; k < STOPS.length; k++) {
        let previous: number | undefined;
        for (const row of rows) {
          const at = row.shown[k];
          if (at === null || k < row.next || row.health !== "live") { previous = undefined; continue; }
          const minutes = Math.ceil((at - row.now) / 60_000);
          if (previous !== undefined && minutes > previous && row.kmh >= 15) rises++;
          previous = minutes;
        }
      }
    }
    expect(rises).toBeLessThanOrEqual(105);
  });

  it("does not count down while a bus that was standing when the map opened stays put", () => {
    // Opened 30 s into the longest stop: no moving fix yet, so the plan prices it.
    let longest = { from: 0, to: 0 };
    for (let i = 0, j = 0; i < FIXES.length; i = j + 1) {
      j = i;
      if (FIXES[i].kmh >= 5) continue;
      while (j + 1 < FIXES.length && FIXES[j + 1].kmh < 5) j++;
      if (FIXES[j].at - FIXES[i].at > longest.to - longest.from) longest = { from: FIXES[i].at, to: FIXES[j].at };
    }
    expect(longest.to - longest.from).toBeGreaterThan(150_000);
    const rows = replay(longest.from + 30_000, longest.to).filter(row => row.health === "live");
    expect(rows.length).toBeGreaterThan(20);
    const left = rows.map(row => row.raw[row.next]! - row.now);
    for (const [i, ms] of left.entries()) expect(ms, `at ${rows[i].now / 1000}s`).toBeGreaterThanOrEqual(left[0] - 1_000);
    expect(rows.every(row => !row.stable && row.shown[row.next] !== null)).toBe(true);
  });

  it("shows an ETA through both screen-recorded clips", () => {
    for (const [open, length] of [[326_000, 70_000], [746_000, 30_000]]) {
      const rows = replay(open, open + length);
      expect(rows.length, `opened at ${open / 1000}s`).toBeGreaterThan(10);
      const blank = rows.filter(row => row.health === "live" && row.shown[row.next] === null).map(row => row.now / 1000);
      expect(blank, `opened at ${open / 1000}s`).toEqual([]);
    }
  });
});
