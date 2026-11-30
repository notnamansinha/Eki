/**
 * Reader of the packed fix leaf `f` of the public live-bus record. The backend
 * (`backend/src/lib/packedBusFix.ts`) writes it; this file decodes it back into
 * the record shape the app already validates, so nothing downstream sees `f`.
 *
 *   `2;` mask , 14 top-level values , 8 raw-location values , 11 matched values
 *
 * Mask bit 1: `rawLocation` present; bit 2: `matchedLocation` present. In the
 * top-level group an empty value is absent and a trailing run of empty values
 * is left out. In the raw and matched groups an empty value repeats its
 * counterpart (the top-level value, or the record's `routeVersion` or
 * `motionState` leaf) and `-` is absent. Stamps are offsets from `timestamp`.
 * A record without `f` (the `full` format) passes through unchanged.
 */
export const PACKED_FIX_VERSION = 2;
const MAX_LENGTH = 256;

type Kind = "num" | "int" | "delta" | "text";
type Slot = { key: string; kind: Kind; same?: string };
const TOP: readonly Slot[] = [
  { key: "lat", kind: "num" }, { key: "lng", kind: "num" }, { key: "speed", kind: "num" }, { key: "heading", kind: "num" },
  { key: "timestamp", kind: "int" }, { key: "seq", kind: "int" },
  { key: "deviceSentAt", kind: "delta" }, { key: "backendReceivedAt", kind: "delta" }, { key: "receivedAt", kind: "delta" },
  { key: "mapMatchSeq", kind: "int" }, { key: "mapMatchSampledAt", kind: "delta" }, { key: "mapMatchUpdatedAt", kind: "delta" },
  { key: "matchConfidence", kind: "num" }, { key: "distanceToActiveRoute", kind: "num" },
];
const RAW: readonly Slot[] = [
  { key: "gpsHdop", kind: "num" },
  { key: "lat", kind: "num", same: "lat" }, { key: "lng", kind: "num", same: "lng" },
  { key: "speed", kind: "num", same: "speed" }, { key: "heading", kind: "num", same: "heading" },
  { key: "motionState", kind: "text", same: "@motionState" },
  { key: "seq", kind: "int", same: "seq" }, { key: "sampledAt", kind: "delta", same: "timestamp" },
];
const MATCH: readonly Slot[] = [
  { key: "lat", kind: "num" }, { key: "lng", kind: "num" }, { key: "segmentIndex", kind: "int" },
  { key: "segmentFraction", kind: "num" }, { key: "alongRouteDistanceM", kind: "num" }, { key: "distanceToRouteM", kind: "num" },
  { key: "headingDifference", kind: "num" }, { key: "matchConfidence", kind: "num", same: "matchConfidence" },
  { key: "seq", kind: "int", same: "mapMatchSeq" }, { key: "sampledAt", kind: "delta", same: "mapMatchSampledAt" },
  { key: "routeVersion", kind: "int", same: "@routeVersion" },
];
const VALUE_COUNT = TOP.length + RAW.length + MATCH.length;

type Fields = Record<string, unknown>;
type Value = number | string | undefined | null;

let dropped = 0;
/** Buses dropped since page load because their `f` could not be read (unknown version, wrong value count, malformed value). */
export function packedBusDropCount(): number { return dropped; }

function decodeValue(kind: Kind, token: string, origin: number | undefined): Value {
  if (token === "") return undefined;
  if (kind === "text") return /^[A-Za-z_]{1,24}$/.test(token) ? token : null;
  if (!/^-?\d+(\.\d+)?$/.test(token)) return null;
  const value = Number(token);
  if (!Number.isFinite(value)) return null;
  if (kind === "num") return value;
  if (!Number.isSafeInteger(value)) return null;
  if (kind === "int") return value;
  return origin === undefined ? null : origin + value;
}

function decodeGroup(slots: readonly Slot[], tokens: string[], top: Fields, origin: number | undefined, base: Fields): Fields | null {
  const out: Fields = {};
  for (const [index, slot] of slots.entries()) {
    const token = tokens[index] ?? "";
    let value: Value;
    if (slot.same && token === "-") value = undefined;
    else if (slot.same && token === "") {
      value = (slot.same.startsWith("@") ? base[slot.same.slice(1)] : top[slot.same]) as Value;
      if (value === undefined) return null;
    } else value = decodeValue(slot.kind, token, origin);
    if (value === null) return null;
    if (value !== undefined) out[slot.key] = value;
  }
  return out;
}

/** The fields `f` replaced, or null for an unknown version, a wrong value count or a malformed value. */
export function unpackBusFix(f: unknown, base: Fields = {}): Fields | null {
  if (typeof f !== "string" || f.length === 0 || f.length > MAX_LENGTH) return null;
  const separator = f.indexOf(";");
  if (separator < 0 || f.slice(0, separator) !== String(PACKED_FIX_VERSION)) return null;
  const tokens = f.slice(separator + 1).split(",");
  if (tokens.length > 1 + VALUE_COUNT || !/^[0-3]$/.test(tokens[0] ?? "")) return null;
  const mask = Number(tokens[0]);
  const body = tokens.slice(1);
  const origin = decodeValue("int", body[4] ?? "", undefined);
  if (origin === null || typeof origin === "string") return null;
  const top = decodeGroup(TOP, body.slice(0, TOP.length), {}, origin, base);
  if (!top) return null;
  const out: Fields = { ...top };
  let offset = TOP.length;
  if (mask & 1) {
    const raw = decodeGroup(RAW, body.slice(offset, offset + RAW.length), top, origin, base);
    if (!raw) return null;
    out.rawLocation = raw;
    offset += RAW.length;
  }
  if (mask & 2) {
    const matched = decodeGroup(MATCH, body.slice(offset), top, origin, base);
    if (!matched) return null;
    out.matchedLocation = matched;
  }
  return out;
}

/**
 * The record with `f` decoded in place, in the shape the app validates. A
 * record without `f` is returned as is; a record whose `f` cannot be read is
 * dropped (null) and counted. Passenger and admin live-bus stores both use it.
 */
export function expandPackedBus(record: Fields): Fields | null {
  if (!Object.hasOwn(record, "f")) return record;
  const { f, ...slow } = record;
  const fast = unpackBusFix(f, slow);
  if (!fast) { dropped++; return null; }
  return { ...slow, ...fast };
}
