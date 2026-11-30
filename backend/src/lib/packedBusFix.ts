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
 * - Stamps are stored as integer offsets from `timestamp`.
 * - Coordinates keep 6 decimals (about 0.1 m); other fractions keep 3
 *   (`segmentFraction` 6).
 *
 * The frontend decoder (`frontend/src/lib/packedBusFix.ts`) mirrors this file.
 */
export const PACKED_FIX_VERSION = 2;
/** The rules cap the leaf here (`database.rules.json`). */
export const PACKED_FIX_MAX_LENGTH = 256;

type Kind = "coord" | "num" | "frac" | "int" | "delta" | "text";
type Slot = { key: string; kind: Kind; same?: string };

const TOP: readonly Slot[] = [
  { key: "lat", kind: "coord" }, { key: "lng", kind: "coord" }, { key: "speed", kind: "num" }, { key: "heading", kind: "num" },
  { key: "timestamp", kind: "int" }, { key: "seq", kind: "int" },
  { key: "deviceSentAt", kind: "delta" }, { key: "backendReceivedAt", kind: "delta" }, { key: "receivedAt", kind: "delta" },
  { key: "mapMatchSeq", kind: "int" }, { key: "mapMatchSampledAt", kind: "delta" }, { key: "mapMatchUpdatedAt", kind: "delta" },
  { key: "matchConfidence", kind: "num" }, { key: "distanceToActiveRoute", kind: "num" },
];
const RAW: readonly Slot[] = [
  { key: "gpsHdop", kind: "num" },
  { key: "lat", kind: "coord", same: "lat" }, { key: "lng", kind: "coord", same: "lng" },
  { key: "speed", kind: "num", same: "speed" }, { key: "heading", kind: "num", same: "heading" },
  { key: "motionState", kind: "text", same: "@motionState" },
  { key: "seq", kind: "int", same: "seq" }, { key: "sampledAt", kind: "delta", same: "timestamp" },
];
const MATCH: readonly Slot[] = [
  { key: "lat", kind: "coord" }, { key: "lng", kind: "coord" }, { key: "segmentIndex", kind: "int" },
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

const isRecord = (value: unknown): value is Fields => value !== null && typeof value === "object" && !Array.isArray(value);
const DECIMALS: Record<"coord" | "num" | "frac", number> = { coord: 6, num: 3, frac: 6 };

function formatNumber(value: number, decimals: number): string | null {
  if (!Number.isFinite(value)) return null;
  const text = String(Number(value.toFixed(decimals)));
  return /^-?\d+(\.\d+)?$/.test(text) ? (text === "-0" ? "0" : text) : null;
}

/** Encodes one slot value; `undefined` for absent, null when it cannot be packed. */
function encode(kind: Kind, value: unknown, origin: number | undefined): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (kind === "text") return typeof value === "string" && /^[A-Za-z_]{1,24}$/.test(value) ? value : null;
  if (typeof value !== "number") return null;
  if (kind === "int") return Number.isSafeInteger(value) ? String(value) : null;
  if (kind === "delta") return Number.isSafeInteger(value) && origin !== undefined ? String(value - origin) : null;
  return formatNumber(value, DECIMALS[kind]);
}

function packGroup(slots: readonly Slot[], source: Fields, top: Fields, origin: number | undefined, record: Fields): string[] | null {
  const values: string[] = [];
  for (const slot of slots) {
    const value = source[slot.key];
    let token = encode(slot.kind, value, origin);
    if (token === null) return null;
    if (slot.same) {
      const counterpart = slot.same.startsWith("@") ? record[slot.same.slice(1)] : top[slot.same];
      if (token === undefined) token = "-";
      else if (counterpart !== undefined && encode(slot.kind, counterpart, origin) === token) token = "";
    }
    values.push(token ?? "");
  }
  return values;
}

/**
 * Packs the fast fields of a public live-bus record into `f`. Returns null
 * when any value cannot be represented exactly or the string would exceed the
 * rules' cap; the caller then publishes the full record.
 */
export function packBusFix(record: Fields): string | null {
  const origin = typeof record.timestamp === "number" && Number.isSafeInteger(record.timestamp) ? record.timestamp : undefined;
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

function decodeValue(kind: Kind, token: string, origin: number | undefined): number | string | undefined | null {
  if (token === "") return undefined;
  if (kind === "text") return /^[A-Za-z_]{1,24}$/.test(token) ? token : null;
  if (!/^-?\d+(\.\d+)?$/.test(token)) return null;
  const value = Number(token);
  if (!Number.isFinite(value)) return null;
  if (kind === "int" || kind === "delta") {
    if (!Number.isSafeInteger(value)) return null;
    if (kind === "int") return value;
    return origin === undefined ? null : origin + value;
  }
  return value;
}

function decodeGroup(slots: readonly Slot[], tokens: string[], top: Fields, origin: number | undefined, base: PackedFixBase): Fields | null {
  const out: Fields = {};
  for (const [index, slot] of slots.entries()) {
    const token = tokens[index] ?? "";
    let value: number | string | undefined | null;
    if (slot.same && token === "-") value = undefined;
    else if (slot.same && token === "") {
      value = slot.same.startsWith("@") ? (base as Fields)[slot.same.slice(1)] as number | string | undefined : top[slot.same] as number | string | undefined;
      if (value === undefined) return null;
    } else value = decodeValue(slot.kind, token, origin);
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
  if (tokens.length > 1 + PACKED_FIX_VALUE_COUNT || !/^[0-3]$/.test(tokens[0] ?? "")) return null;
  const mask = Number(tokens[0]);
  const body = tokens.slice(1);
  const originToken = body[4] ?? "";
  const origin = originToken === "" ? undefined : decodeValue("int", originToken, undefined);
  if (origin === null || typeof origin === "string") return null;
  const top = decodeGroup(TOP, body.slice(0, TOP.length), {}, origin, base);
  if (!top) return null;
  const out: Fields = { ...top };
  let offset = TOP.length;
  if (mask & 1) {
    const raw = decodeGroup(RAW, body.slice(offset, offset + RAW.length), { ...top }, origin, base);
    if (!raw) return null;
    out.rawLocation = raw;
    offset += RAW.length;
  }
  if (mask & 2) {
    const matched = decodeGroup(MATCH, body.slice(offset), { ...top }, origin, base);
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

/** The record with `f` decoded in place (a record without `f` is returned as is); null when `f` is invalid. */
export function expandPublicBus(record: Fields): Fields | null {
  if (!Object.hasOwn(record, "f")) return record;
  const { f, ...slow } = record;
  const fast = unpackBusFix(f, slow);
  return fast ? { ...slow, ...fast } : null;
}
