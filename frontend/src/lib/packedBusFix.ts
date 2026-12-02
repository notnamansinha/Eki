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
import { recordPackedBusDrop } from "./telemetryTrace";
export const PACKED_FIX_VERSION = 2;
const MAX_LENGTH = 256;

type Kind = "geo36" | "geo" | "num" | "int" | "int36" | "delta" | "seqd" | "text";
type Slot = { key: string; kind: Kind; same?: string; axis?: "lat" | "lng" };
const TOP: readonly Slot[] = [
  { key: "lat", kind: "geo36" }, { key: "lng", kind: "geo36" }, { key: "speed", kind: "num" }, { key: "heading", kind: "num" },
  { key: "timestamp", kind: "int36" }, { key: "seq", kind: "int" },
  { key: "deviceSentAt", kind: "delta" }, { key: "backendReceivedAt", kind: "delta" }, { key: "receivedAt", kind: "delta" },
  { key: "mapMatchSeq", kind: "seqd" }, { key: "mapMatchSampledAt", kind: "delta" }, { key: "mapMatchUpdatedAt", kind: "delta" },
  { key: "matchConfidence", kind: "num" }, { key: "distanceToActiveRoute", kind: "num" },
];
const RAW: readonly Slot[] = [
  { key: "gpsHdop", kind: "num" },
  { key: "lat", kind: "geo", axis: "lat" }, { key: "lng", kind: "geo", axis: "lng" },
  { key: "speed", kind: "num", same: "speed" }, { key: "heading", kind: "num", same: "heading" },
  { key: "motionState", kind: "text", same: "@motionState" },
  { key: "seq", kind: "int", same: "seq" }, { key: "sampledAt", kind: "delta", same: "timestamp" },
];
const MATCH: readonly Slot[] = [
  { key: "lat", kind: "geo", axis: "lat" }, { key: "lng", kind: "geo", axis: "lng" }, { key: "segmentIndex", kind: "int" },
  { key: "segmentFraction", kind: "num" }, { key: "alongRouteDistanceM", kind: "num" }, { key: "distanceToRouteM", kind: "num" },
  { key: "headingDifference", kind: "num" }, { key: "matchConfidence", kind: "num", same: "matchConfidence" },
  { key: "seq", kind: "int", same: "mapMatchSeq" }, { key: "sampledAt", kind: "delta", same: "mapMatchSampledAt" },
  { key: "routeVersion", kind: "int", same: "@routeVersion" },
];
const VALUE_COUNT = TOP.length + RAW.length + MATCH.length;

type Fields = Record<string, unknown>;
type Value = number | string | undefined | null;

let dropped = 0;
let lastWarnAt = Number.NEGATIVE_INFINITY;
const WARN_INTERVAL_MS = 60_000;
/** Counts a drop, adds a telemetryTrace record and warns at most once a minute, so a drifted `f` is not silent. */
function reportDrop(): void {
  dropped++;
  recordPackedBusDrop(dropped);
  const now = Date.now();
  if (now - lastWarnAt >= WARN_INTERVAL_MS) {
    lastWarnAt = now;
    console.warn(`[LiveBus] Dropped a bus whose packed fix could not be read (${dropped} since page load); reload the page if this persists.`);
  }
}
/** Buses dropped since page load because their `f` could not be read (unknown version, wrong value count, malformed value). */
export function packedBusDropCount(): number { return dropped; }

/** What offsets are taken from: the sample time, the fix sequence and the fix position in micro-degrees. */
type Origin = { time?: number; seq?: number; lat?: number; lng?: number };
const repeats = (slot: Slot) => slot.same !== undefined || slot.kind === "geo";

function parseBase36(token: string): number | null {
  if (!/^-?[0-9a-z]+$/.test(token)) return null;
  const value = parseInt(token, 36);
  return Number.isSafeInteger(value) ? value : null;
}
function parseDecimal(token: string): number | null {
  if (!/^-?\d+(\.\d+)?$/.test(token)) return null;
  const value = Number(token);
  return Number.isFinite(value) ? value : null;
}
function parseInteger(token: string): number | null {
  const value = /^-?\d+$/.test(token) ? Number(token) : null;
  return value !== null && Number.isSafeInteger(value) ? value : null;
}

function decodeValue(slot: Slot, token: string, origin: Origin): Value {
  if (token === "") return undefined;
  switch (slot.kind) {
    case "text": return /^[A-Za-z_]{1,24}$/.test(token) ? token : null;
    case "num": return parseDecimal(token);
    case "int": return parseInteger(token);
    case "int36": return parseBase36(token);
    case "geo36": { const n = parseBase36(token); return n === null ? null : n / 1e6; }
    case "geo": { const n = parseInteger(token), ref = origin[slot.axis!]; return n === null || ref === undefined ? null : (ref + n) / 1e6; }
    case "delta": { const n = parseInteger(token); return n === null || origin.time === undefined ? null : origin.time + n; }
    case "seqd": { const n = parseInteger(token); return n === null || origin.seq === undefined ? null : origin.seq + n; }
  }
}

function decodeGroup(slots: readonly Slot[], tokens: string[], top: Fields, origin: Origin, base: Fields): Fields | null {
  const out: Fields = {};
  for (const [index, slot] of slots.entries()) {
    const token = tokens[index] ?? "";
    let value: Value;
    if (repeats(slot) && token === "-") value = undefined;
    else if (repeats(slot) && token === "") {
      value = (slot.kind === "geo" ? top[slot.axis!]
        : slot.same!.startsWith("@") ? base[slot.same!.slice(1)] : top[slot.same!]) as Value;
      if (value === undefined) return null;
    } else value = decodeValue(slot, token, origin);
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
  // Offsets are taken from the fix's own time, sequence and position, which decode first.
  const origin: Origin = {};
  if ((body[4] ?? "") !== "") { const time = parseBase36(body[4]); if (time === null) return null; origin.time = time; }
  if ((body[5] ?? "") !== "") { const seq = parseInteger(body[5]); if (seq === null) return null; origin.seq = seq; }
  if ((body[0] ?? "") !== "") { const lat = parseBase36(body[0]); if (lat === null) return null; origin.lat = lat; }
  if ((body[1] ?? "") !== "") { const lng = parseBase36(body[1]); if (lng === null) return null; origin.lng = lng; }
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
 * dropped (null), counted, traced and warned about (at most once a minute). Passenger and admin live-bus stores both use it.
 */
export function expandPackedBus(record: Fields): Fields | null {
  if (!Object.hasOwn(record, "f")) return record;
  const { f, ...slow } = record;
  const fast = unpackBusFix(f, slow);
  if (!fast) { reportDrop(); return null; }
  return { ...slow, ...fast };
}
