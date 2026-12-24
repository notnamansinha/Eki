import { describe, expect, it } from "vitest";
import { BUS_EXPIRY_MS, LIVE_DELAYED_MS, SIGNAL_LOST_MS } from "./liveBusFreshness";
import { describeLiveBusHealth, formatLastSeen, formatUpdateAge, liveBusHealth, nextLiveBusHealthChangeAt } from "./liveBusHealth";
import { isPassengerBusSelectable } from "./passengerAvailability";

const now = 1_800_000_000_000;
const bus = (ageMs: number, extra: Record<string, unknown> = {}) => ({
  deviceState: "online", motionState: "moving", timestamp: now - ageMs, backendReceivedAt: now - ageMs, ...extra,
});

describe("live bus health (field ride, 29 Oct 2026)", () => {
  it("degrades within seconds of silence instead of 90 s: a 1 Hz bus is delayed after ~12 s and lost by 30 s", () => {
    expect(LIVE_DELAYED_MS).toBeLessThanOrEqual(15_000);
    expect(SIGNAL_LOST_MS).toBeLessThanOrEqual(30_000);
    expect(liveBusHealth(bus(1_000), now).state).toBe("live");
    expect(liveBusHealth(bus(LIVE_DELAYED_MS), now).state).toBe("live");
    expect(liveBusHealth(bus(LIVE_DELAYED_MS + 1), now).state).toBe("delayed");
    expect(liveBusHealth(bus(SIGNAL_LOST_MS), now).state).toBe("delayed");
    expect(liveBusHealth(bus(SIGNAL_LOST_MS + 1), now).state).toBe("lost");
    expect(liveBusHealth(bus(BUS_EXPIRY_MS + 1), now).state).toBe("lost");
  });

  it("reports a GNSS-loss packet at once, even though it is a fresh packet, and keeps reporting it through the silence that follows", () => {
    expect(liveBusHealth(bus(500, { signalState: "gnss_lost", motionState: "uncertain" }), now))
      .toMatchObject({ state: "gnss_lost", ageMs: 500 });
    expect(liveBusHealth(bus(120_000, { signalState: "gnss_lost", motionState: "uncertain" }), now).state).toBe("gnss_lost");
    // A held implausible jump is also an untrustworthy position.
    expect(liveBusHealth(bus(500, { motionState: "uncertain" }), now).state).toBe("gnss_lost");
  });

  it("puts an offline device above everything else and treats missing or future time as lost", () => {
    expect(liveBusHealth(bus(0, { deviceState: "offline", signalState: "gnss_lost" }), now).state).toBe("offline");
    expect(liveBusHealth({ deviceState: "online" }, now).state).toBe("lost");
    expect(liveBusHealth(bus(-10_001), now).state).toBe("lost");
    expect(liveBusHealth(bus(-10_001), now).ageMs).toBeUndefined();
    expect(describeLiveBusHealth(liveBusHealth(bus(-10_001), now)).detail).not.toContain("just now");
  });

  it("keeps a valid stationary bus live: a stopped bus reporting every 3 s never becomes delayed (#588)", () => {
    expect(liveBusHealth(bus(900, { motionState: "stopped", signalState: "connected" }), now).state).toBe("live");
    // Firmware stopped cadence: three 1 s settle fixes, then one fix every 3 s.
    // Ten minutes of receipts with up to 1 s of uplink jitter, checked every 250 ms.
    const start = now - 600_000;
    const receipts = [start, start + 1_000, start + 2_000];
    for (let sent = start + 5_000, k = 0; sent <= now; sent += 3_000, k += 1) receipts.push(sent + (k % 5) * 250);
    let lastReceipt = receipts[0];
    let next = 1;
    for (let viewerNow = start; viewerNow <= now; viewerNow += 250) {
      while (next < receipts.length && receipts[next] <= viewerNow) lastReceipt = receipts[next++];
      const stopped = { deviceState: "online", motionState: "stopped", signalState: "connected",
        timestamp: lastReceipt - 200, backendReceivedAt: lastReceipt };
      expect(liveBusHealth(stopped, viewerNow).state).toBe("live");
    }
    // Even two missed stopped heartbeats in a row (9 s plus 1 s of slack) stay live.
    expect(liveBusHealth(bus(10_000, { motionState: "stopped" }), now).state).toBe("live");
  });

  it("schedules the next re-evaluation at the exact threshold crossing, so no snapshot is needed to degrade", () => {
    const last = now - 2_000;
    const live = { ...bus(2_000) };
    expect(nextLiveBusHealthChangeAt(live, now)).toBe(last + LIVE_DELAYED_MS + 1);
    expect(nextLiveBusHealthChangeAt(live, last + LIVE_DELAYED_MS + 1)).toBe(last + SIGNAL_LOST_MS + 1);
    expect(nextLiveBusHealthChangeAt(live, last + SIGNAL_LOST_MS + 1)).toBe(last + BUS_EXPIRY_MS);
    expect(nextLiveBusHealthChangeAt(live, last + BUS_EXPIRY_MS)).toBeUndefined();
    expect(nextLiveBusHealthChangeAt({ deviceState: "offline" }, now)).toBeUndefined();
  });

  it("formats the age a passenger can act on", () => {
    expect(formatUpdateAge(undefined)).toBe("unknown");
    expect(formatUpdateAge(3_000)).toBe("just now");
    expect(formatUpdateAge(14_400)).toBe("14 s ago");
    expect(formatUpdateAge(59_999)).toBe("59 s ago");
    expect(formatUpdateAge(61_000)).toBe("1 min ago");
    expect(formatUpdateAge(2 * 3_600_000)).toBe("over an hour ago");
  });

  it("describes each state without guessing which component failed", () => {
    expect(describeLiveBusHealth({ state: "live", ageMs: 1_000 })).toMatchObject({ tone: "live", title: "Live" });
    expect(describeLiveBusHealth({ state: "delayed", ageMs: 14_000 })).toMatchObject({ tone: "warning", title: "Updates delayed",
      detail: expect.stringContaining("14 s ago") });
    expect(describeLiveBusHealth({ state: "gnss_lost", ageMs: 5_000 })).toMatchObject({ tone: "warning", title: "GPS signal lost" });
    expect(describeLiveBusHealth({ state: "lost", ageMs: 45_000 })).toMatchObject({ tone: "danger", title: "Live tracking lost",
      detail: expect.stringContaining("45 s ago") });
    expect(describeLiveBusHealth({ state: "lost", ageMs: 45_000 }).detail).not.toMatch(/backend|server|receiver/i);
    expect(describeLiveBusHealth({ state: "offline" })).toMatchObject({ tone: "danger", title: "Tracker offline" });
    // The map notice sits under the ride card: one short line, never a repeat of its paragraph.
    for (const state of ["delayed", "gnss_lost", "lost", "offline"] as const) {
      const description = describeLiveBusHealth({ state, ageMs: 20_000 });
      expect(description.summary.length).toBeLessThan(description.detail.length);
      expect(description.summary).toMatch(/not live|late/);
    }
  });
});

describe("a tracker silent for longer than five minutes (18 Dec 2026 ride)", () => {
  // 18:01:30 in India; the clock text must not follow the viewer's own time zone.
  const lastFix = Date.UTC(2026, 11, 18, 12, 31, 30);
  const silent = (extra: Record<string, unknown> = {}) => ({ deviceState: "online", motionState: "moving", timestamp: lastFix, backendReceivedAt: lastFix, ...extra });
  const describeAt = (minutes: number, extra?: Record<string, unknown>) => describeLiveBusHealth(liveBusHealth(silent(extra), lastFix + minutes * 60_000));

  it("says when the bus was last seen, by the clock, in the service's time zone", () => {
    expect(formatLastSeen(lastFix)).toBe("6:01 pm");
    expect(formatLastSeen(Date.UTC(2026, 11, 18, 18, 35))).toBe("12:05 am");
    expect(describeAt(45, { deviceState: "offline" })).toEqual({ tone: "danger", title: "Tracker offline",
      detail: "Last seen 6:01 pm. The bus is shown where it was last seen; it is not live.", summary: "Last seen 6:01 pm · not live" });
    // The sweep has not marked it offline, or its last packet lost GPS.
    expect(describeAt(45)).toMatchObject({ title: "Live tracking lost", summary: "Last update at 6:01 pm · not live" });
    expect(describeAt(45, { motionState: "uncertain" }).detail).toContain("last known location (at 6:01 pm)");
    expect(describeAt(4).summary).toBe("Last update 4 min ago · not live");
  });

  it("knows the age of an old fix, but never invents a last-seen time", () => {
    expect(liveBusHealth(silent({ deviceState: "offline" }), lastFix + 45 * 60_000)).toEqual({ state: "offline", lastUpdateAt: lastFix, ageMs: 45 * 60_000 });
    for (const timestamp of [undefined, NaN, lastFix + 60_000]) {
      const health = liveBusHealth(silent({ deviceState: "offline", timestamp, backendReceivedAt: undefined }), lastFix);
      expect(health.ageMs).toBeUndefined();
      expect(describeLiveBusHealth(health)).toMatchObject({ detail: "This tracker is not reporting. The last known location is not live.", summary: "Not reporting · not live" });
    }
  });

  it("never asks to be re-evaluated in the past while it stays silent", () => {
    for (const minutes of [5, 5.001, 30, 89, 90, 200]) {
      for (const extra of [{}, { deviceState: "offline" }]) {
        const at = lastFix + minutes * 60_000, next = nextLiveBusHealthChangeAt(silent(extra), at);
        if (next !== undefined) expect(next).toBeGreaterThan(at);
      }
    }
  });
});

describe("passenger selectability agrees with backend boarding", () => {
  it("never offers boarding on a bus kept at its last known position", () => {
    for (const age of [60_000, BUS_EXPIRY_MS, 45 * 60_000]) {
      expect(isPassengerBusSelectable(bus(age), now)).toBe(false);
      expect(isPassengerBusSelectable(bus(age, { deviceState: "offline" }), now)).toBe(false);
    }
  });
  it("is not selectable while GNSS is lost or uncertain, matching validateLiveBoardingProjection", () => {
    expect(isPassengerBusSelectable(bus(500), now)).toBe(true);
    expect(isPassengerBusSelectable(bus(500, { motionState: "uncertain" }), now)).toBe(false);
    expect(isPassengerBusSelectable(bus(500, { signalState: "gnss_lost" }), now)).toBe(false);
    expect(isPassengerBusSelectable(bus(SIGNAL_LOST_MS + 1), now)).toBe(false);
  });
});
