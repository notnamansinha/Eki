import { describe, expect, it, vi } from "vitest";

vi.mock("./telemetryTrace", () => ({ recordPackedBusDrop: vi.fn() }));
import { recordPackedBusDrop } from "./telemetryTrace";
import { expandPackedBus, packedBusDropCount, unpackBusFix } from "./packedBusFix";

const AT = 1_800_000_000_123;
/** The string the backend encoder produces for a synthetic fix (backend/src/lib/packedBusFix.test.ts holds the same golden). */
const GOLDEN = "2;3,60zb5,cd2pk,8.457,123.456,mywpiwzf,4021,150,902,948,-1,-1000,1203,0.912,3.211,1.234,,,,,,,,-124,124,12,0.4568,1234.568,3.211,7.5";
const BASE = { motionState: "moving", routeVersion: 7 };
const EXPECTED = {
  lat: 10.123457, lng: 20.765432, speed: 8.457, heading: 123.456, timestamp: AT, seq: 4021,
  deviceSentAt: AT + 150, backendReceivedAt: AT + 902, receivedAt: AT + 948,
  mapMatchSeq: 4020, mapMatchSampledAt: AT - 1000, mapMatchUpdatedAt: AT + 1203, matchConfidence: 0.912, distanceToActiveRoute: 3.211,
  rawLocation: { lat: 10.123457, lng: 20.765432, speed: 8.457, heading: 123.456, gpsHdop: 1.234, motionState: "moving", seq: 4021, sampledAt: AT },
  matchedLocation: { lat: 10.123333, lng: 20.765556, segmentIndex: 12, segmentFraction: 0.4568, alongRouteDistanceM: 1234.568, distanceToRouteM: 3.211,
    headingDifference: 7.5, matchConfidence: 0.912, seq: 4020, sampledAt: AT - 1000, routeVersion: 7 },
};

describe("packed bus fix reader", () => {
  it("decodes the backend's string into the fields the app validates", () => {
    expect(unpackBusFix(GOLDEN, BASE)).toEqual(EXPECTED);
  });
  it("decodes a raw position and a match that differ from the fix", () => {
    const b36 = (n: number) => n.toString(36);
    // Fix at 10.1, 20.2; raw 0.4 degrees north; match 12 micro-degrees south and 7 east; match for sequence 4 sampled 2 s earlier, route version 8.
    const f = `2;3,${b36(10_100_000)},${b36(20_200_000)},1,2,${b36(AT)},5,0,0,0,-1,-2000,0,0.9,1,1.5,400000,,1.5,,,4,-2000,-12,7,1,0.5,100,2,,0.8,4,-2000,8`;
    const out = unpackBusFix(f, BASE)!;
    expect(out.rawLocation).toMatchObject({ lat: 10.5, lng: 20.2, speed: 1.5, seq: 4, sampledAt: AT - 2000, gpsHdop: 1.5, motionState: "moving" });
    expect(out.matchedLocation).toMatchObject({ lat: 10.099988, lng: 20.200007, seq: 4, sampledAt: AT - 2000, routeVersion: 8, matchConfidence: 0.8 });
    expect(out.matchedLocation).not.toHaveProperty("headingDifference");
    expect(out.mapMatchSeq).toBe(4);
  });
  it("leaves out a field marked absent with a dash", () => {
    const f = GOLDEN.replace("1.234,,,,,", "1.234,,,-,,");
    expect(unpackBusFix(f, BASE)!.rawLocation).not.toHaveProperty("speed");
  });
  it("decodes a fix with no raw or matched location", () => {
    expect(unpackBusFix(`2;0,${(10_100_000).toString(36)},${(20_200_000).toString(36)},1,2,${AT.toString(36)},5`)).toEqual({ lat: 10.1, lng: 20.2, speed: 1, heading: 2, timestamp: AT, seq: 5 });
  });
  it("rejects an unknown version, a wrong value count and malformed values", () => {
    for (const bad of [GOLDEN.replace("2;", "3;"), GOLDEN.replace("2;", ""), `${GOLDEN}${",1".repeat(10)}`, `${GOLDEN},1`.replace("7.5,1", "7.5,x"), "2;3,abc", "2;9,1", "2;0,=", "", "2;0," + "1".repeat(300),
      GOLDEN.replace("1234.568", "12e4")]) expect(unpackBusFix(bad, BASE)).toBeNull();
    expect(unpackBusFix(42)).toBeNull();
    expect(unpackBusFix(GOLDEN, {})).toBeNull();
  });
  it("rejects more values than the groups its mask names hold", () => {
    const top = [(10_100_000).toString(36), (20_200_000).toString(36), "1", "2", AT.toString(36), "5", "", "", "", "", "", "", "", ""];
    const raw = ["1.5", "", "", "", "", "", "", ""];
    expect(unpackBusFix(`2;0,${top.join(",")}`)).toMatchObject({ lat: 10.1, seq: 5 });
    expect(unpackBusFix(`2;0,${top.join(",")},1`)).toBeNull();
    expect(unpackBusFix(`2;1,${[...top, ...raw].join(",")}`, BASE)).toMatchObject({ rawLocation: { gpsHdop: 1.5, seq: 5 } });
    expect(unpackBusFix(`2;1,${[...top, ...raw].join(",")},1`, BASE)).toBeNull();
    // The golden carries both groups; as a matched-only fix (mask 2) its raw group's 8 values are too many.
    expect(unpackBusFix(GOLDEN.replace("2;3,", "2;2,"), BASE)).toBeNull();
  });
  it("passes a record without f through unchanged", () => {
    const record = { busId: "bus1", routeId: "route1", lat: 1, lng: 2, timestamp: AT };
    expect(expandPackedBus(record)).toBe(record);
  });
  it("replaces f with today's fields beside the slow leaves, in packed and dual records", () => {
    const slow = { busId: "bus1", routeId: "route1", status: "active", tripState: "in_service", ...BASE };
    expect(expandPackedBus({ ...slow, f: GOLDEN })).toEqual({ ...slow, ...EXPECTED });
    expect(expandPackedBus({ ...slow, lat: 1, lng: 2, f: GOLDEN })).toEqual({ ...slow, ...EXPECTED });
  });
  it("drops a record whose f cannot be read, counts it, traces it and warns at most once a minute", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers(); vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const before = packedBusDropCount();
    expect(expandPackedBus({ busId: "bus1", routeId: "route1", f: "9;0" })).toBeNull();
    expect(packedBusDropCount()).toBe(before + 1);
    expect(recordPackedBusDrop).toHaveBeenLastCalledWith(before + 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(expandPackedBus({ busId: "bus1", routeId: "route1", f: "9;0" })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2030-01-01T00:01:01Z"));
    expect(expandPackedBus({ busId: "bus1", routeId: "route1", f: "9;0" })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    vi.useRealTimers(); warn.mockRestore();
  });
  it("shows a dual record from its full fields when f cannot be read, without counting a drop", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers(); vi.setSystemTime(new Date("2031-01-01T00:00:00Z"));
    vi.mocked(recordPackedBusDrop).mockClear();
    const before = packedBusDropCount();
    const dual = { busId: "bus1", routeId: "route1", status: "active", ...BASE, lat: 10.1, lng: 20.2, timestamp: AT, seq: 5 };
    expect(expandPackedBus({ ...dual, f: "9;0" })).toEqual(dual);
    expect(expandPackedBus({ ...dual, f: GOLDEN.replace("1234.568", "12e4") })).toEqual(dual);
    expect(packedBusDropCount()).toBe(before);
    expect(recordPackedBusDrop).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    // Without a full fix beside f the bus is still dropped.
    const noTime: Record<string, unknown> = { ...dual };
    delete noTime.timestamp;
    expect(expandPackedBus({ ...noTime, f: "9;0" })).toBeNull();
    expect(packedBusDropCount()).toBe(before + 1);
    vi.useRealTimers(); warn.mockRestore();
  });
});
