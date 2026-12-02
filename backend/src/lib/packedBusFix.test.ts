import { describe, expect, it } from "vitest";
import { PACKED_FIX_MAX_LENGTH, PACKED_FIX_RECORD_KEYS, PACKED_FIX_VALUE_COUNT, expandPublicBus, packBusFix, packPublicBus, unpackBusFix } from "./packedBusFix";

const AT = 1_800_000_000_123;
/** Synthetic values only: no real coordinates. */
const record = () => ({
  busId: "bus1", routeId: "route1", status: "active", tripState: "in_service", motionState: "moving", routeVersion: 7, currentStopIndex: 2,
  lat: 10.1234567, lng: 20.7654321, speed: 8.4567, heading: 123.456, timestamp: AT, seq: 4021,
  deviceSentAt: AT + 150, backendReceivedAt: AT + 902, receivedAt: AT + 948,
  mapMatchSeq: 4020, mapMatchSampledAt: AT - 1000, mapMatchUpdatedAt: AT + 1203, matchConfidence: 0.91234, distanceToActiveRoute: 3.2109,
  rawLocation: { lat: 10.1234567, lng: 20.7654321, speed: 8.4567, heading: 123.456, gpsHdop: 1.234, motionState: "moving", seq: 4021, sampledAt: AT },
  matchedLocation: { lat: 10.1233333, lng: 20.7655555, segmentIndex: 12, segmentFraction: 0.4567891, alongRouteDistanceM: 1234.5678, distanceToRouteM: 3.2109,
    headingDifference: 7.5, matchConfidence: 0.91234, seq: 4020, sampledAt: AT - 1000, routeVersion: 7 },
});
const rounded = (value: number, decimals: number) => Number(value.toFixed(decimals));
const expected = () => {
  const source = record();
  return {
    lat: rounded(source.lat, 6), lng: rounded(source.lng, 6), speed: rounded(source.speed, 3), heading: rounded(source.heading, 3), timestamp: AT, seq: 4021,
    deviceSentAt: AT + 150, backendReceivedAt: AT + 902, receivedAt: AT + 948,
    mapMatchSeq: 4020, mapMatchSampledAt: AT - 1000, mapMatchUpdatedAt: AT + 1203, matchConfidence: 0.912, distanceToActiveRoute: 3.211,
    rawLocation: { lat: rounded(source.lat, 6), lng: rounded(source.lng, 6), speed: 8.457, heading: 123.456, gpsHdop: 1.234, motionState: "moving", seq: 4021, sampledAt: AT },
    matchedLocation: { lat: 10.123333, lng: 20.765556, segmentIndex: 12, segmentFraction: 0.4568, alongRouteDistanceM: 1234.568, distanceToRouteM: 3.211,
      headingDifference: 7.5, matchConfidence: 0.912, seq: 4020, sampledAt: AT - 1000, routeVersion: 7 },
  };
};

describe("packed bus fix leaf", () => {
  it("round-trips every fast field through f, with coordinates at 6 decimals", () => {
    const f = packBusFix(record())!;
    expect(unpackBusFix(f, { motionState: "moving", routeVersion: 7 })).toEqual(expected());
  });
  it("leads with the format version and stays within the rules cap of 256 characters", () => {
    const f = packBusFix(record())!;
    expect(f.startsWith("2;")).toBe(true);
    expect(f.length).toBeLessThanOrEqual(PACKED_FIX_MAX_LENGTH);
    expect(f.length).toBeLessThan(135);
  });
  it("matches the golden string the frontend decoder is tested against", () => {
    expect(packBusFix(record())).toBe("2;3,60zb5,cd2pk,8.457,123.456,mywpiwzf,4021,150,902,948,-1,-1000,1203,0.912,3.211,1.234,,,,,,,,-124,124,12,0.4568,1234.568,3.211,7.5");
  });
  it("leaves a value that repeats the fix or the match empty, and leaves out a trailing run of them", () => {
    const f = packBusFix(record())!;
    expect(f.endsWith(",7.5")).toBe(true);
    expect(f).not.toContain("=");
  });
  it("marks a repeating value that is absent with a dash", () => {
    const source = record();
    const rawWithoutSpeed: Record<string, unknown> = { ...source.rawLocation };
    delete rawWithoutSpeed.speed;
    source.rawLocation = rawWithoutSpeed as typeof source.rawLocation;
    const f = packBusFix(source)!;
    expect(f).toContain("1.234,,,-,");
    expect(unpackBusFix(f, { motionState: "moving", routeVersion: 7 })!.rawLocation).not.toHaveProperty("speed");
  });
  it("carries a raw position that differs from the fix and a match for a different sample", () => {
    const source = record();
    source.rawLocation = { ...source.rawLocation, lat: 10.5, speed: 1.5, seq: 4019, sampledAt: AT - 2000 };
    source.matchedLocation = { ...source.matchedLocation, seq: 4019, sampledAt: AT - 2000, routeVersion: 8 };
    const out = unpackBusFix(packBusFix(source)!, { motionState: "moving", routeVersion: 7 })!;
    expect(out.rawLocation).toMatchObject({ lat: 10.5, lng: 20.765432, speed: 1.5, seq: 4019, sampledAt: AT - 2000 });
    expect(out.matchedLocation).toMatchObject({ seq: 4019, sampledAt: AT - 2000, routeVersion: 8 });
  });
  it("round-trips negative coordinates, a match on the other side of the fix and a match sequence ahead of the fix", () => {
    const source = record();
    Object.assign(source, { lat: -10.000001, lng: -0.5, mapMatchSeq: 4022 });
    source.matchedLocation = { ...source.matchedLocation, lat: -10.000501, lng: -0.499, seq: 4022 };
    source.rawLocation = { ...source.rawLocation, lat: -10.000001, lng: -0.5 };
    const out = unpackBusFix(packBusFix(source)!, { motionState: "moving", routeVersion: 7 })!;
    expect(out).toMatchObject({ lat: -10.000001, lng: -0.5, mapMatchSeq: 4022 });
    expect(out.matchedLocation).toMatchObject({ lat: -10.000501, lng: -0.499, seq: 4022 });
    expect(out.rawLocation).toMatchObject({ lat: -10.000001, lng: -0.5 });
  });
  it("round-trips a record with no raw or matched location, and no match fields", () => {
    const bare: Record<string, unknown> = record();
    for (const key of ["rawLocation", "matchedLocation", "mapMatchSeq", "mapMatchSampledAt", "mapMatchUpdatedAt", "matchConfidence", "distanceToActiveRoute"]) delete bare[key];
    const out = unpackBusFix(packBusFix(bare)!)!;
    expect(out).toEqual({ lat: 10.123457, lng: 20.765432, speed: 8.457, heading: 123.456, timestamp: AT, seq: 4021, deviceSentAt: AT + 150, backendReceivedAt: AT + 902, receivedAt: AT + 948 });
  });
  it("counts 33 positional values in three groups", () => {
    expect(PACKED_FIX_VALUE_COUNT).toBe(33);
    expect(PACKED_FIX_RECORD_KEYS).toHaveLength(16);
  });
  it("refuses values it cannot hold exactly so the caller keeps the full record", () => {
    expect(packBusFix({ ...record(), timestamp: undefined })).toBeNull();
    expect(packBusFix({ ...record(), seq: 1.5 })).toBeNull();
    expect(packBusFix({ ...record(), lat: 1e21 })).toBeNull();
    expect(packBusFix({ ...record(), rawLocation: { ...record().rawLocation, motionState: "has space" } })).toBeNull();
    expect(packBusFix({ ...record(), matchedLocation: { ...record().matchedLocation, segmentIndex: "3" } })).toBeNull();
    expect(packBusFix({ ...record(), rawLocation: [] })).toBeNull();
  });
  it("rejects an unknown version, a bad value count and malformed values", () => {
    const f = packBusFix(record())!;
    expect(unpackBusFix(f.replace(/^2;/, "3;"), { motionState: "moving", routeVersion: 7 })).toBeNull();
    expect(unpackBusFix(f.replace(/^2;/, ""))).toBeNull();
    expect(unpackBusFix(`${f}${",1".repeat(10)}`, { motionState: "moving", routeVersion: 7 })).toBeNull();
    expect(unpackBusFix(`${f},x`, { motionState: "moving", routeVersion: 7 })).toBeNull();
    expect(unpackBusFix("2;3,abc")).toBeNull();
    expect(unpackBusFix("2;9,1")).toBeNull();
    expect(unpackBusFix("2;0,=")).toBeNull();
    expect(unpackBusFix("2;1,,,,,,,,,,,,,,,,,,,,,,")).toBeNull();
    expect(unpackBusFix("2;0,,,,,,,5")).toBeNull();
    expect(unpackBusFix("")).toBeNull();
    expect(unpackBusFix(42)).toBeNull();
    expect(unpackBusFix("2;0," + "1".repeat(300))).toBeNull();
  });
  it("rejects more values than the groups its mask names hold", () => {
    const top = [(10_100_000).toString(36), (20_200_000).toString(36), "1", "2", AT.toString(36), "5", "", "", "", "", "", "", "", ""];
    const raw = ["1.5", "", "", "", "", "", "", ""];
    const base = { motionState: "moving", routeVersion: 7 };
    // A full group set decodes; one more value than the mask's groups hold does not.
    expect(unpackBusFix(`2;0,${top.join(",")}`)).toMatchObject({ lat: 10.1, seq: 5 });
    expect(unpackBusFix(`2;0,${top.join(",")},1`)).toBeNull();
    expect(unpackBusFix(`2;1,${[...top, ...raw].join(",")}`, base)).toMatchObject({ rawLocation: { gpsHdop: 1.5, seq: 5 } });
    expect(unpackBusFix(`2;1,${[...top, ...raw].join(",")},1`, base)).toBeNull();
    // A matched group alone (mask 2) holds 11 values after the top-level 14.
    const matched = packBusFix({ ...record(), rawLocation: undefined })!;
    expect(matched.startsWith("2;2,")).toBe(true);
    const values = matched.slice(2).split(",");
    const full = [...values, ...Array(1 + 14 + 11 - values.length).fill("")].join(",");
    expect(unpackBusFix(`2;${full}`, base)).not.toBeNull();
    expect(unpackBusFix(`2;${full},1`, base)).toBeNull();
  });
  it("needs the record's motionState and routeVersion to resolve a repeated raw state or route version", () => {
    const f = packBusFix(record())!;
    expect(unpackBusFix(f, {})).toBeNull();
  });
  it("packs a public record into slow leaves plus f, and expands it back", () => {
    const packed = packPublicBus(record());
    expect(Object.keys(packed).sort()).toEqual(["busId", "currentStopIndex", "f", "motionState", "routeId", "routeVersion", "status", "tripState"]);
    expect(expandPublicBus(packed)).toEqual({ busId: "bus1", routeId: "route1", status: "active", tripState: "in_service", motionState: "moving", routeVersion: 7, currentStopIndex: 2, ...expected() });
  });
  it("leaves a record without f and a record that cannot be packed unchanged", () => {
    const plain = record();
    expect(expandPublicBus(plain)).toBe(plain);
    const unpackable = { ...record(), seq: 1.5 };
    expect(packPublicBus(unpackable)).toBe(unpackable);
  });
  it("expands a record with an invalid f to null", () => {
    expect(expandPublicBus({ busId: "bus1", routeId: "route1", f: "9;0" })).toBeNull();
    expect(expandPublicBus({ busId: "bus1", routeId: "route1", lat: 1, lng: 2, f: "9;0" })).toBeNull();
  });
  it("falls back to the full fields of a dual record whose f is invalid", () => {
    const dual = { busId: "bus1", routeId: "route1", lat: 1, lng: 2, timestamp: AT, seq: 4 };
    expect(expandPublicBus({ ...dual, f: "9;0" })).toEqual(dual);
    expect(expandPublicBus({ ...dual, motionState: "moving", routeVersion: 7, f: packBusFix(record())!.replace("1234.568", "12e4") })).toEqual({ ...dual, motionState: "moving", routeVersion: 7 });
  });
});
