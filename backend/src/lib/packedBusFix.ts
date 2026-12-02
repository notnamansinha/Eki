/**
 * Packed fix leaf (`f`) of the public live-bus record.
 *
 * The fast-changing fields of one fix travel as one short string, so a
 * listener downloads one leaf instead of repeating every field's path. Layout:
 *
 *   `2;` mask , 14 top-level values , 8 raw-location values , 11 matched values
 *
 * - The version leads the string; a reader drops a bus with an unknown version.
 * - `mask` bit 1: `rawLocation` present; bit 2: `matchedLocation` present.
 * - In the top-level group an empty value is absent. A trailing run of empty
 *   values is left out.
 * - In the raw and matched groups a value that normally repeats the fix is
 *   empty: the raw position, speed, heading, sequence and sample time repeat the
 *   top-level values, the matched confidence, sequence and sample time repeat
 *   the top-level match fields, the matched `routeVersion` repeats the record's
 *   `routeVersion` leaf and the raw `motionState` repeats the record's
 *   `motionState` leaf. Such a value that is absent is `-`. Other values in
 *   these groups are absent when empty.
 * - Stamps are stored as integer offsets from `timestamp`, and `mapMatchSeq` as
 *   an offset from `seq`.
 * - `timestamp` is base 36. The fix position is base 36 micro-degrees (6
 *   decimals, about 0.1 m); a raw or matched position is the integer
 *   micro-degree offset from the fix position, empty when it is the same.
 * - Other numbers keep 3 decimals (`segmentFraction` 4).
 *
 * The frontend decoder (`frontend/src/lib/packedBusFix.ts`) mirrors this file.
 */
export const PACKED_FIX_VERSION = 2;
/** The rules cap the leaf here (`database.rules.json`). */
export const PACKED_FIX_MAX_LENGTH = 256;

type Kind = "geo36" | "geo" | "num" | "frac" | "int" | "int36" | "delta" | "seqd" | "text";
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
  { key: "segmentFraction", kind: "frac" }, { key: "alongRouteDistanceM", kind: "num" }, { key: "distanceToRouteM", kind: "num" },
  { key: "headingDifference", kind: "num" }, { key: "matchConfidence", kind: "num", same: "matchConfidence" },
  { key: "seq", kind: "int", same: "mapMatchSeq" }, { key: "sampledAt", kind: "delta", same: "mapMatchSampledAt" },
  { key: "routeVersion", kind: "int", same: "@routeVersion" },
];
/** Record fields that live in `f` and so leave the record's own leaves. */
export const PACKED_FIX_RECORD_KEYS: readonly string[] = [...TOP.map(slot => slot.key), "rawLocation", "matchedLocation"];
export const PACKED_FIX_VALUE_COUNT = TOP.length + RAW.length + MATCH.length;

type Fields = Record<string, unknown>;
/** Record leaves a packed value may repeat. */
export type PackedFixBase = { motionState?: unknown; routeVersion?: unknown };
/** What offsets are taken from: the sample time, the fix sequence and the fix position in micro-degrees. */
type Origin = { time?: number; seq?: number; lat?: number; lng?: number };

const isRecord = (value: unknown): value is Fields => value !== null && typeof value === "object" && !Array.isArray(value);
const DECIMALS: Record<"num" | "frac", number> = { num: 3, frac: 4 };
const micro = (value: number) => Math.round(value * 1e6);
const repeats = (slot: Slot) => slot.same !== undefined || slot.kind === "geo";

function formatNumber(value: number, decimals: number): string | null {
  if (!Number.isFinite(value)) return null;
  const text = String(Number(value.toFixed(decimals)));
  return /^-?\d+(\.\d+)?$/.test(text) ? (text === "-0" ? "0" : text) : null;
}

/** Encodes one slot value; `undefined` for absent, null when it cannot be packed. */
function encode(slot: Slot, value: unknown, origin: Origin): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  const { kind } = slot;
  if (kind === "text") return typeof value === "string" && /^[A-Za-z_]{1,24}$/.test(value) ? value : null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (kind === "int") return Number.isSafeInteger(value) ? String(value) : null;
  if (kind === "int36") return Number.isSafeInteger(value) ? value.toString(36) : null;
  if (kind === "geo36") return Number.isSafeInteger(micro(value)) ? micro(value).toString(36) : null;
  if (kind === "geo") {
    const ref = origin[slot.axis!];
    return ref !== undefined && Number.isSafeInteger(micro(value)) ? String(micro(value) - ref) : null;
  }
  if (kind === "delta") return Number.isSafeInteger(value) && origin.time !== undefined ? String(value - origin.time) : null;
  if (kind === "seqd") return Number.isSafeInteger(value) && origin.seq !== undefined ? String(value - origin.seq) : null;
  return formatNumber(value, DECIMALS[kind]);
}

function packGroup(slots: readonly Slot[], source: Fields, top: Fields, origin: Origin, record: Fields): string[] | null {
  const values: string[] = [];
  for (const slot of slots) {
    let token = encode(slot, source[slot.key], origin);
    if (token === null) return null;
    if (repeats(slot)) {
      if (token === undefined) token = "-";
      else if (slot.kind === "geo") { if (token === "0") token = ""; }
      else {
        const counterpart = slot.same!.startsWith("@") ? record[slot.same!.slice(1)] : top[slot.same!];
        if (counterpart !== undefined && encode(slot, counterpart, origin) === token) token = "";
      }
    }
    values.push(token ?? "");
  }
  return values;
}

const originOf = (record: Fields): Origin => ({
  time: typeof record.timestamp === "number" && Number.isSafeInteger(record.timestamp) ? record.timestamp : undefined,
  seq: typeof record.seq === "number" && Number.isSafeInteger(record.seq) ? record.seq : undefined,
  lat: typeof record.lat === "number" && Number.isFinite(record.lat) ? micro(record.lat) : undefined,
  lng: typeof record.lng === "number" && Number.isFinite(record.lng) ? micro(record.lng) : undefined,
});

/**
 * Packs the fast fields of a public live-bus record into `f`. Returns null
 * when any value cannot be represented exactly or the string would exceed the
 * rules' cap; the caller then publishes the full record.
 */
export function packBusFix(record: Fields): string | null {
  const origin = originOf(record);
  const top = packGroup(TOP, record, record, origin, record);
  if (!top) return null;
  let mask = 0;
  let raw: string[] = [], matched: string[] = [];
  if (record.rawLocation !== undefined) {
    if (!isRecord(record.rawLocation)) return null;
    const group = packGroup(RAW, record.rawLocation, record, origin, record);
    if (!group) return null;
    mask |= 1; raw = group;
  }
  if (record.matchedLocation !== undefined) {
    if (!isRecord(record.matchedLocation)) return null;
    const group = packGroup(MATCH, record.matchedLocation, record, origin, record);
    if (!group) return null;
    mask |= 2; matched = group;
  }
  const values = [String(mask), ...top, ...(mask & 1 ? raw : []), ...(mask & 2 ? matched : [])];
  while (values.length > 1 && values[values.length - 1] === "") values.pop();
  const text = `${PACKED_FIX_VERSION};${values.join(",")}`;
  return text.length <= PACKED_FIX_MAX_LENGTH ? text : null;
}

type Value = number | string | undefined | null;
function parseBase36(token: string): number | null {
  if (!/^-?[0-9a-z]+$/.test(token)) return null;
  const value = parseInt(token, 36);
  return Number.isSafeInteger(value) && value.toString(36) === token.replace(/^(-?)0+(?=.)/, "$1") ? value : null;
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
    case "num": case "frac": return parseDecimal(token);
    case "int": return parseInteger(token);
    case "int36": return parseBase36(token);
    case "geo36": { const n = parseBase36(token); return n === null ? null : n / 1e6; }
    case "geo": { const n = parseInteger(token), ref = origin[slot.axis!]; return n === null || ref === undefined ? null : (ref + n) / 1e6; }
    case "delta": { const n = parseInteger(token); return n === null || origin.time === undefined ? null : origin.time + n; }
    case "seqd": { const n = parseInteger(token); return n === null || origin.seq === undefined ? null : origin.seq + n; }
  }
}

function decodeGroup(slots: readonly Slot[], tokens: string[], top: Fields, origin: Origin, base: PackedFixBase): Fields | null {
  const out: Fields = {};
  for (const [index, slot] of slots.entries()) {
    const token = tokens[index] ?? "";
    let value: Value;
    if (repeats(slot) && token === "-") value = undefined;
    else if (repeats(slot) && token === "") {
      value = slot.kind === "geo" ? top[slot.axis!] as Value
        : (slot.same!.startsWith("@") ? (base as Fields)[slot.same!.slice(1)] : top[slot.same!]) as Value;
      if (value === undefined) return null;
    } else value = decodeValue(slot, token, origin);
    if (value === null) return null;
    if (value !== undefined) out[slot.key] = value;
  }
  return out;
}

/**
 * Decodes `f` back into the record fields it replaced. Returns null for an
 * unknown version, a wrong value count or any malformed value.
 */
export function unpackBusFix(f: unknown, base: PackedFixBase = {}): Fields | null {
  if (typeof f !== "string" || f.length === 0 || f.length > PACKED_FIX_MAX_LENGTH) return null;
  const separator = f.indexOf(";");
  if (separator < 0 || f.slice(0, separator) !== String(PACKED_FIX_VERSION)) return null;
  const tokens = f.slice(separator + 1).split(",");
  if (!/^[0-3]$/.test(tokens[0] ?? "")) return null;
  const mask = Number(tokens[0]);
  // Trailing empty values may be left out, but never more values than the mask's groups hold.
  if (tokens.length > 1 + TOP.length + (mask & 1 ? RAW.length : 0) + (mask & 2 ? MATCH.length : 0)) return null;
  const body = tokens.slice(1);
  // Offsets are taken from the fix's own time, sequence and position, which decode first.
  const origin: Origin = {};
  const timeToken = body[4] ?? "";
  if (timeToken !== "") { const time = parseBase36(timeToken); if (time === null) return null; origin.time = time; }
  const seqToken = body[5] ?? "";
  if (seqToken !== "") { const seq = parseInteger(seqToken); if (seq === null) return null; origin.seq = seq; }
  const latToken = body[0] ?? "", lngToken = body[1] ?? "";
  if (latToken !== "") { const lat = parseBase36(latToken); if (lat === null) return null; origin.lat = lat; }
  if (lngToken !== "") { const lng = parseBase36(lngToken); if (lng === null) return null; origin.lng = lng; }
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

/** Moves the fast fields of a public record into `f`; the slow fields stay as leaves. */
export function packPublicBus(record: Fields): Fields {
  const f = packBusFix(record);
  if (f === null) return record;
  const slow = Object.fromEntries(Object.entries(record).filter(([key]) => !PACKED_FIX_RECORD_KEYS.includes(key)));
  return { ...slow, f };
}

/**
 * The record with `f` decoded in place (a record without `f` is returned as
 * is). When `f` is invalid, a `dual` record falls back to the full fields it
 * still carries (a fix position and sample time); otherwise null.
 */
export function expandPublicBus(record: Fields): Fields | null {
  if (!Object.hasOwn(record, "f")) return record;
  const { f, ...slow } = record;
  const fast = unpackBusFix(f, slow);
  if (fast) return { ...slow, ...fast };
  return typeof slow.lat === "number" && typeof slow.lng === "number" && typeof slow.timestamp === "number" ? slow : null;
}
