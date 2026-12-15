import { describe, expect, it } from "vitest";
import { busStopArrivalTimestamps } from "./busEta";
import { LIVE_DELAYED_MS, SIGNAL_LOST_MS } from "./liveBusFreshness";
import { EtaCarryForward, VehicleSpeedSmoother } from "./vehicleEtaSpeed";
import { FIELD_PROFILE_ARRIVALS_S, FIELD_PROFILE_FIXES } from "./vehicleEtaFieldProfile.fixture";

// Regression replay of the 14 Dec 2026 field ride (11 stops, about 70 min, four
// uplink stalls of 18-63 s, traffic stops of up to 167 s). The fixture keeps
// only each fix's timing and reported speed; the bus runs along a synthetic
// straight road, its position the integral of that speed, and each stop sits
// where the bus was when the passenger first saw "At <stop>". Fixes and a
// 15 s tick drive the pipeline PassengerMap runs for one bus: health (live,
// delayed, lost), VehicleSpeedSmoother, busStopArrivalTimestamps, then
// EtaCarryForward while live. Road geometry, reroutes and stop pins are out
// of scope here; the offline replay of the real records covers them.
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
}

function replay(): Row[] {
  const smoother = new VehicleSpeedSmoother();
  const carry = new EtaCarryForward();
  const rows: Row[] = [];
  const events: { now: number; fix?: Fix }[] = FIXES.map(fix => ({ now: fix.at, fix }));
  for (let now = 15_000; now < FIXES.at(-1)!.at; now += 15_000) events.push({ now });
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
    if (health === "lost") { carry.reset(); rows.push({ now, next, health, shown: none, raw: none, kmh: latest.kmh }); continue; }
    const speed = smoother.update(latest.at, latest.kmh, now);
    const remaining = STOPS.slice(next);
    const raw = busStopArrivalTimestamps({ busPoint: point(latest.metres), heading: 0, speedKmh: speed ?? latest.kmh,
      path: PATH, remainingStops: remaining, now });
    let shown: Record<string, number> = {};
    if (speed === null) carry.reset();
    else shown = health === "live"
      ? carry.apply(raw, { now, fixAt: latest.at, fixKmh: latest.kmh, resetKey: "ride" })
      : raw;
    rows.push({ now, next, health, kmh: latest.kmh,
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

  it("still waits for a stable vehicle speed after the bus first moves (#666)", () => {
    const firstMoving = FIXES.find(fix => fix.kmh >= 5)!.at;
    const firstShown = ROWS.find(row => row.shown[row.next] !== null)!.now;
    expect(firstShown - firstMoving).toBeGreaterThanOrEqual(45_000);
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

  it("shows an ETA through 98% of the live ride, and is no less accurate than the clock window", () => {
    const all = errors();
    const shownShare = ROWS.filter(row => row.health === "live" && row.shown[row.next] !== null).length /
      ROWS.filter(row => row.health === "live").length;
    // The clock window showed one 95.8% of the time.
    expect(shownShare).toBeGreaterThan(0.98);
    // Early on average (the clock window: -121 s, mean error 187 s): priced at the
    // moving speed, while the bus also stops at lights and in queues.
    expect(mean(all.map(x => x.e))).toBeGreaterThan(-115);
    expect(mean(all.map(x => Math.abs(x.e)))).toBeLessThan(186);
    // Within ten minutes of the stop, rarely more than a minute late (1.8% before):
    // a late ETA can make a passenger miss the bus.
    const near = all.filter(x => x.horizon <= 10);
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
