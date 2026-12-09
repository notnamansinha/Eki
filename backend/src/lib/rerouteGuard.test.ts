import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertRerouteGuardEnvConfiguration,
  decideRerouteClaim,
  getRerouteGuardStatus,
  guardAfterSuccessfulReroute,
  guardAfterTerminusReached,
  readRerouteGuard,
  readRerouteGuardConfig,
  recordPassedStopsSkipped,
  recordRerouteHeld,
  recordRoutesCall,
  rerouteHoldLastsLeg,
  rerouteLegKey,
  resetRerouteGuardStatsForTests,
  terminusHoldsReroute,
  withinTerminusRadius,
} from "./rerouteGuard";

const config = readRerouteGuardConfig({});
const leg = rerouteLegKey("s1", "forward");

describe("reroute guard settings", () => {
  it("defaults to 60 s, 10 per leg, 20 per ride and 300 m", () => {
    expect(config).toEqual({ minIntervalMs: 60_000, maxPerLeg: 10, maxPerSession: 20, terminusRadiusM: 300 });
  });

  it("reads trimmed whole numbers, treats blank as the default and 0 as disabled", () => {
    expect(readRerouteGuardConfig({ REROUTE_MIN_INTERVAL_S: " 30 ", REROUTE_MAX_PER_LEG: "20", REROUTE_MAX_PER_RIDE: "7", REROUTE_TERMINUS_RADIUS_M: "0" }))
      .toEqual({ minIntervalMs: 30_000, maxPerLeg: 20, maxPerSession: 7, terminusRadiusM: 0 });
    expect(readRerouteGuardConfig({ REROUTE_MIN_INTERVAL_S: "  " }).minIntervalMs).toBe(60_000);
  });

  it("keeps the per-ride cap when only the per-leg cap is disabled", () => {
    const noLegCap = readRerouteGuardConfig({ REROUTE_MAX_PER_LEG: "0" });
    expect(noLegCap).toMatchObject({ maxPerLeg: 0, maxPerSession: 20 });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 20, leg, legCount: 20, notBefore: 0 }, "s1", leg, 1, noLegCap))
      .toEqual({ held: "session_cap" });
  });

  it("refuses startup on a malformed value without echoing it", () => {
    for (const bad of ["abc", "-1", "1.5", "1e3", "9999999"]) {
      expect(() => assertRerouteGuardEnvConfiguration({ REROUTE_MAX_PER_LEG: bad })).toThrow(/REROUTE_MAX_PER_LEG must be a whole number/);
      expect(() => assertRerouteGuardEnvConfiguration({ REROUTE_MAX_PER_LEG: bad })).not.toThrow(new RegExp(`${bad}$`));
    }
    expect(() => assertRerouteGuardEnvConfiguration({ REROUTE_MIN_INTERVAL_S: "x" })).toThrow(/REROUTE_MIN_INTERVAL_S/);
    expect(() => assertRerouteGuardEnvConfiguration({ REROUTE_TERMINUS_RADIUS_M: "x" })).toThrow(/REROUTE_TERMINUS_RADIUS_M/);
  });
});

describe("reroute guard decision", () => {
  it("counts a claim and holds inside the interval after a successful reroute", () => {
    const first = decideRerouteClaim(undefined, "s1", leg, 1_000, config);
    expect(first).toMatchObject({ held: null, guard: { legCount: 1, sessionCount: 1, notBefore: 61_000 } });
    // A failed attempt is spaced too: the interval starts at the claim.
    expect(decideRerouteClaim((first as { guard: unknown }).guard, "s1", leg, 60_999, config)).toEqual({ held: "interval" });
    const stored = guardAfterSuccessfulReroute((first as { guard: unknown }).guard, "s1", leg, 5_000, config);
    expect(stored).toMatchObject({ notBefore: 65_000, legCount: 1 });
    expect(decideRerouteClaim(stored, "s1", leg, 64_999, config)).toEqual({ held: "interval" });
    expect(decideRerouteClaim(stored, "s1", leg, 65_000, config)).toMatchObject({ held: null, guard: { legCount: 2 } });
  });

  it("holds at the per-leg cap and the per-session cap", () => {
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 10, leg, legCount: 10, notBefore: 0 }, "s1", leg, 1, config))
      .toEqual({ held: "leg_cap" });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 20, leg: "other", legCount: 3, notBefore: 0 }, "s1", leg, 1, config))
      .toEqual({ held: "session_cap" });
  });

  it("claims exactly the cap: the last claim below it is allowed and the next one held", () => {
    const legs = readRerouteGuardConfig({ REROUTE_MAX_PER_LEG: "0" });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 19, leg, legCount: 19, notBefore: 0 }, "s1", leg, 1, legs))
      .toMatchObject({ held: null, guard: { sessionCount: 20 } });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 20, leg, legCount: 20, notBefore: 0 }, "s1", leg, 1, legs))
      .toEqual({ held: "session_cap" });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 9, leg, legCount: 9, notBefore: 0 }, "s1", leg, 1, config))
      .toMatchObject({ held: null, guard: { legCount: 10 } });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 10, leg, legCount: 10, notBefore: 0 }, "s1", leg, 1, config))
      .toEqual({ held: "leg_cap" });
    // The interval ends exactly at notBefore.
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 1, leg, legCount: 1, notBefore: 61_000 }, "s1", leg, 61_000, config))
      .toMatchObject({ held: null });
  });

  it("reports a reached cap rather than the interval, since the cap lasts the leg", () => {
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 10, leg, legCount: 10, notBefore: 9e12 }, "s1", leg, 1, config))
      .toEqual({ held: "leg_cap" });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 20, leg, legCount: 1, notBefore: 9e12 }, "s1", leg, 1, config))
      .toEqual({ held: "session_cap" });
  });

  it("restarts the leg count on another leg and everything on another session", () => {
    const stored = { sessionId: "s1", sessionCount: 12, leg: "old", legCount: 10, notBefore: 50 };
    expect(readRerouteGuard(stored, "s1", leg)).toEqual({ sessionId: "s1", sessionCount: 12, leg, legCount: 0, notBefore: 50 });
    expect(readRerouteGuard(stored, "s2", leg)).toEqual({ sessionId: "s2", sessionCount: 0, leg, legCount: 0, notBefore: 0 });
  });

  it("ignores malformed stored state instead of throwing", () => {
    expect(readRerouteGuard("junk", "s1", leg)).toMatchObject({ legCount: 0, sessionCount: 0 });
    expect(readRerouteGuard({ sessionId: "s1", sessionCount: -4, legCount: "x", leg, notBefore: NaN }, "s1", leg))
      .toMatchObject({ sessionCount: 0, legCount: 0, notBefore: 0 });
  });

  it("holds nothing when every setting is 0", () => {
    const off = readRerouteGuardConfig({ REROUTE_MIN_INTERVAL_S: "0", REROUTE_MAX_PER_LEG: "0", REROUTE_MAX_PER_RIDE: "0", REROUTE_TERMINUS_RADIUS_M: "0" });
    expect(decideRerouteClaim({ sessionId: "s1", sessionCount: 999, leg, legCount: 999, notBefore: 9e12 }, "s1", leg, 1, off))
      .toMatchObject({ held: null });
    expect(guardAfterSuccessfulReroute(undefined, "s1", leg, 1, off).notBefore).toBe(0);
  });

  it("keeps a 5 s storm to at most 10 claims over 15 minutes, 60 s apart", () => {
    let stored: unknown; const claims: number[] = [];
    for (let now = 0; now < 900_000; now += 5_000) {
      const decision = decideRerouteClaim(stored, "s1", leg, now, config);
      if (decision.held) continue;
      claims.push(now); stored = guardAfterSuccessfulReroute(decision.guard, "s1", leg, now, config);
    }
    expect(claims).toHaveLength(10);
    expect(Math.min(...claims.slice(1).map((time, index) => time - claims[index]))).toBeGreaterThanOrEqual(60_000);
  });
});

describe("terminus guard", () => {
  const final = { lat: 23.1, lng: 72.1 };
  it("applies only to the final stop within the radius", () => {
    expect(withinTerminusRadius([final], { lat: 23.1, lng: 72.1015 }, config)).toBe(true);
    expect(withinTerminusRadius([final], { lat: 23.1, lng: 72.104 }, config)).toBe(false);
    // Two stops remain: the bus is near the next stop, not the terminus, so it is not guarded.
    expect(withinTerminusRadius([final, { lat: 23.2, lng: 72.2 }], { lat: 23.1, lng: 72.1015 }, config)).toBe(false);
    expect(withinTerminusRadius([final], { lat: 23.1, lng: 72.1015 }, { ...config, terminusRadiusM: 0 })).toBe(false);
  });
});

describe("terminus reached latch (#659)", () => {
  const final = { lat: 23.1, lng: 72.1 };
  const away = { lat: 23.12, lng: 72.1 };

  it("is recorded once per leg and kept by later claims and successful reroutes", () => {
    const latched = guardAfterTerminusReached({ sessionId: "s1", sessionCount: 3, leg, legCount: 2, notBefore: 9 }, "s1", leg, 5_000);
    expect(latched).toEqual({ sessionId: "s1", sessionCount: 3, leg, legCount: 2, notBefore: 9, terminusReachedAt: 5_000 });
    expect(guardAfterTerminusReached(latched, "s1", leg, 9_000)).toBeNull();
    const claimed = decideRerouteClaim(latched, "s1", leg, 10, config);
    expect(claimed).toMatchObject({ held: null, guard: { terminusReachedAt: 5_000 } });
    expect(guardAfterSuccessfulReroute(latched, "s1", leg, 10, config).terminusReachedAt).toBe(5_000);
  });

  it("is dropped for another session or another leg", () => {
    const latched = guardAfterTerminusReached(undefined, "s1", leg, 5_000);
    expect(readRerouteGuard(latched, "s2", leg).terminusReachedAt).toBeUndefined();
    expect(readRerouteGuard(latched, "s1", rerouteLegKey("s1", "reverse")).terminusReachedAt).toBeUndefined();
    expect(readRerouteGuard({ ...latched, terminusReachedAt: "x" }, "s1", leg).terminusReachedAt).toBeUndefined();
  });

  it("holds a reroute away from the terminus only after the bus has been there, with only it left", () => {
    const latched = guardAfterTerminusReached(undefined, "s1", leg, 5_000);
    expect(terminusHoldsReroute([final], away, config, undefined, "s1", leg)).toBe(false);
    expect(terminusHoldsReroute([final], away, config, latched, "s1", leg)).toBe(true);
    expect(terminusHoldsReroute([final], { lat: 23.1, lng: 72.1015 }, config, undefined, "s1", leg)).toBe(true);
    expect(terminusHoldsReroute([{ lat: 23, lng: 72 }, final], away, config, latched, "s1", leg)).toBe(false);
    expect(terminusHoldsReroute([final], away, config, latched, "s2", leg)).toBe(false);
    expect(terminusHoldsReroute([final], away, { ...config, terminusRadiusM: 0 }, latched, "s1", leg)).toBe(false);
  });
});

describe("holds that last the leg", () => {
  it("are the caps, not the interval or the terminus", () => {
    expect(rerouteHoldLastsLeg("leg_cap")).toBe(true);
    expect(rerouteHoldLastsLeg("session_cap")).toBe(true);
    expect(rerouteHoldLastsLeg("interval")).toBe(false);
    expect(rerouteHoldLastsLeg("terminus")).toBe(false);
    expect(rerouteHoldLastsLeg(null)).toBe(false);
  });
});

describe("guard counters and log lines", () => {
  beforeEach(() => { resetRerouteGuardStatsForTests(); vi.spyOn(console, "info").mockImplementation(() => {}); });

  it("logs held reroutes once per leg and reason but counts every one", () => {
    for (let n = 0; n < 5; n++) recordRerouteHeld("interval", leg);
    recordRerouteHeld("leg_cap", leg); recordRerouteHeld("interval", "other-leg");
    expect(getRerouteGuardStatus().held).toEqual({ interval: 6, leg_cap: 1, session_cap: 0, terminus: 0 });
    expect(vi.mocked(console.info).mock.calls).toEqual([
      ["reroute_held", { event: "reroute_held", reason: "interval" }],
      ["reroute_held", { event: "reroute_held", reason: "leg_cap" }],
      ["reroute_held", { event: "reroute_held", reason: "interval" }],
    ]);
  });

  it("counts passed stops left out of reroute itineraries", () => {
    recordPassedStopsSkipped(2); recordPassedStopsSkipped(0); recordPassedStopsSkipped(-1); recordPassedStopsSkipped(1);
    expect(getRerouteGuardStatus().passedStopsSkipped).toBe(3);
  });

  it("counts Routes calls by trigger and outcome with no location data in the line", () => {
    recordRoutesCall("reroute", "success"); recordRoutesCall("departure", "failure");
    expect(getRerouteGuardStatus().routesCalls).toEqual({
      reroute: { success: 1, failure: 0 }, departure: { success: 0, failure: 1 } });
    expect(vi.mocked(console.info).mock.calls[1]).toEqual(["routes_call", { event: "routes_call", trigger: "departure", outcome: "failure" }]);
  });
});
