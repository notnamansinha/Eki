import { describe, expect, it } from "vitest";
import { evaluateOutageReacquisition, REANCHOR_FIXES } from "./telemetryMotion";

const anchor = { lat: 0, lng: 0, speed: 30, timestamp: 1_000_000, gpsHdop: 1 };
const candidate = (timestamp: number, lng: number) => ({
  lat: 0, lng, speed: 30, timestamp, gpsHdop: 1, motionState: "moving",
});
const raw = (fix: ReturnType<typeof candidate>) => ({
  lat: fix.lat, lng: fix.lng, speed: fix.speed,
  sampledAt: fix.timestamp, gpsHdop: fix.gpsHdop, motionState: fix.motionState,
});

describe("outage reacquisition evidence", () => {
  it("accepts only the third coherent fix after a qualifying outage", () => {
    const firstFix = candidate(anchor.timestamp + 90_000, 0.005);
    const secondFix = candidate(anchor.timestamp + 91_000, 0.00505);
    const thirdFix = candidate(anchor.timestamp + 92_000, 0.0051);

    const first = evaluateOutageReacquisition(anchor, firstFix, null, null);
    expect(first).toEqual({ accepted: false, pending: { count: 1, startedAt: firstFix.timestamp } });
    const second = evaluateOutageReacquisition(anchor, secondFix, raw(firstFix), first.pending);
    expect(second).toEqual({ accepted: false, pending: { count: 2, startedAt: firstFix.timestamp } });
    expect(evaluateOutageReacquisition(anchor, thirdFix, raw(secondFix), second.pending))
      .toEqual({ accepted: true });
  });

  it("rejects bad quality, inflated speed and implausible travel", () => {
    const valid = candidate(anchor.timestamp + 90_000, 0.005);
    expect(evaluateOutageReacquisition(anchor, { ...valid, gpsHdop: 5 }, null, null))
      .toEqual({ accepted: false });
    expect(evaluateOutageReacquisition(anchor, { ...valid, speed: 1000 }, null, null))
      .toEqual({ accepted: false });
    expect(evaluateOutageReacquisition(anchor, { ...valid, lng: 1 }, null, null))
      .toEqual({ accepted: false });
  });

  it("re-anchors a provisional anchor inside 60 s, but only within reach at 200 km/h", () => {
    const fromMeters = (metres: number) => metres / 6_371_000 * 180 / Math.PI;
    const parked = { lat: 0, lng: 0, speed: 0, timestamp: 1_000_000, gpsHdop: 2 };
    const at = (seconds: number, metres: number) => ({ lat: 0, lng: fromMeters(metres), speed: 0,
      timestamp: parked.timestamp + seconds * 1_000, gpsHdop: 1, motionState: "stopped" });
    const provisional = { provisional: true };

    // A confirmed anchor waits for a 60 s gap; a provisional one does not.
    expect(evaluateOutageReacquisition(parked, at(3, 100), null, null)).toEqual({ accepted: false });
    const first = evaluateOutageReacquisition(parked, at(3, 100), null, null, provisional);
    expect(first).toEqual({ accepted: false, pending: { count: 1, startedAt: at(3, 100).timestamp } });
    const second = evaluateOutageReacquisition(parked, at(4, 100), raw(at(3, 100)), first.pending, provisional);
    expect(second).toEqual({ accepted: false, pending: { count: 2, startedAt: at(3, 100).timestamp } });
    expect(evaluateOutageReacquisition(parked, at(5, 100), raw(at(4, 100)), second.pending, provisional))
      .toEqual({ accepted: true });

    // Reach is 50 m plus 200 km/h over the time since the anchor, as in the firmware.
    const reach = 50 + 200 / 3.6 * 3;
    expect(evaluateOutageReacquisition(parked, at(3, reach - 0.01), null, null, provisional).pending)
      .toEqual({ count: 1, startedAt: at(3, 0).timestamp });
    expect(evaluateOutageReacquisition(parked, at(3, reach + 0.01), null, null, provisional))
      .toEqual({ accepted: false });
    expect(evaluateOutageReacquisition(parked, { ...at(3, 100), gpsHdop: 4.1 }, null, null, provisional))
      .toEqual({ accepted: false });
  });

  it("counts the chain up to REANCHOR_FIXES and rejects evidence counts outside it", () => {
    const fixes = Array.from({ length: REANCHOR_FIXES }, (_, index) =>
      candidate(anchor.timestamp + 90_000 + index * 1_000, 0.005 + index * 0.00005));
    let pending: unknown = null;
    for (let index = 0; index < REANCHOR_FIXES; index++) {
      const result = evaluateOutageReacquisition(anchor, fixes[index], index ? raw(fixes[index - 1]) : null, pending);
      if (index === REANCHOR_FIXES - 1) expect(result).toEqual({ accepted: true });
      else expect(result).toEqual({ accepted: false, pending: { count: index + 1, startedAt: fixes[0].timestamp } });
      pending = result.pending;
    }
    // A forged count at or past the chain length, or a fraction, restarts the chain.
    const last = fixes[REANCHOR_FIXES - 1];
    for (const count of [REANCHOR_FIXES, 1.5, 0]) {
      expect(evaluateOutageReacquisition(anchor, last, raw(fixes[REANCHOR_FIXES - 2]),
        { count, startedAt: fixes[0].timestamp }))
        .toEqual({ accepted: false, pending: { count: 1, startedAt: last.timestamp } });
    }
  });

  it("resets corroboration after stale, malformed or spoofed evidence", () => {
    const firstFix = candidate(anchor.timestamp + 90_000, 0.005);
    const next = candidate(anchor.timestamp + 96_000, 0.0051);
    const pending = { count: 1 as const, startedAt: firstFix.timestamp };
    expect(evaluateOutageReacquisition(anchor, next, raw(firstFix), pending))
      .toEqual({ accepted: false, pending: { count: 1, startedAt: next.timestamp } });
    expect(evaluateOutageReacquisition(anchor, candidate(anchor.timestamp + 91_000, 0.0051),
      { ...raw(firstFix), sampledAt: "invalid" }, pending))
      .toEqual({ accepted: false, pending: { count: 1, startedAt: anchor.timestamp + 91_000 } });
    expect(evaluateOutageReacquisition(anchor, candidate(anchor.timestamp + 91_000, 0.02),
      raw(firstFix), pending))
      .toEqual({ accepted: false });
  });
});
