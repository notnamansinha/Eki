import { serverNow } from "./serverClock";

const DEFAULT_BUS_EXPIRY_MS = 300_000;

function readPositiveMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export const BUS_EXPIRY_MS =
  readPositiveMs(process.env.NEXT_PUBLIC_BUS_EXPIRY_MS) ??
  DEFAULT_BUS_EXPIRY_MS;

/**
 * How long passengers keep a ride in service at its last known position after
 * its last fix. Tracker outages on the live bus last 5 to 80 minutes (18 Dec
 * 2026). `SILENT_RIDE_RETENTION_MS` in the backend's liveBusProjection.ts is the
 * same rule for the route catalog.
 */
export const SILENT_RIDE_RETENTION_MS = 90 * 60_000;

// Buses publish at 1 Hz while moving and every 3 s once stopped. In the 29 Oct 2026 field ride a
// 90 s budget kept a silent bus "in service" for a minute and a half after its
// GNSS and then the backend were stopped. Updates count as delayed after about
// ten missed heartbeats plus uplink slack, and live tracking as lost after 30 s.
// Retention (BUS_EXPIRY_MS) is separate: a last known point is still shown, but
// never presented as live.
export const SIGNAL_LOST_MS = Math.min(30_000, Math.floor(BUS_EXPIRY_MS / 2));
export const LIVE_DELAYED_MS = Math.min(12_000, SIGNAL_LOST_MS);
// The public route catalog floors receipts to 30 s leases to bound writes, so
// a bus reporting every second can show a receipt up to one lease old.
export const CATALOG_RECEIPT_BUCKET_MS = 30_000;

// A receipt stands for the fix's age only within uplink slack of its sample. A
// fix held back by an uplink stall is as old as its sample: in the 14 Dec 2026
// ride one arrived 19.3 s late and read "Live · updated just now" (BX-12).
export const RECEIPT_LATENESS_MS = 10_000;

/** Transport freshness uses server receipt; sample time still orders GPS fixes. */
export function liveBusFreshnessTimestamp(bus: {
  timestamp?: unknown;
  backendReceivedAt?: unknown;
}): number | undefined {
  const sample = typeof bus.timestamp === "number" ? bus.timestamp : undefined;
  const received = bus.backendReceivedAt;
  // Only use a receipt paired with a sample inside the accepted skew and uplink slack.
  if (typeof received === "number" && Number.isFinite(received) && sample !== undefined &&
      received - sample >= -10_000 && received - sample <= RECEIPT_LATENESS_MS) return received;
  return sample;
}

/**
 * `now` defaults to the server timeline (`serverNow()`), because freshness
 * timestamps are server receipts; a skewed viewer clock must not hide buses.
 */
export function isLiveBusTimestamp(
  timestamp?: number,
  now = serverNow(),
  maxAgeMs = BUS_EXPIRY_MS,
): boolean {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return false;
  const age = now - timestamp;
  // Reject future timestamps beyond 10 s (server-offset estimate error and
  // legacy entries that only carry a device sample time), and reject stale
  // timestamps older than maxAgeMs.
  return age >= -10_000 && age < maxAgeMs;
}

export function isLiveBusSignalLost(
  timestamp?: number,
  now = serverNow(),
): boolean {
  if (typeof timestamp !== "number" || !isLiveBusTimestamp(timestamp, now)) {
    return true;
  }
  return now - timestamp > SIGNAL_LOST_MS;
}

export function hasValidBusCoordinates(lat?: number, lng?: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lat! >= -90 && lat! <= 90 && lng! >= -180 && lng! <= 180;
}

/** Catalog lease receipts are bucketed; allow one bucket before calling them lost. */
export function isCatalogReceiptLost(receipt?: number, now = serverNow()): boolean {
  if (typeof receipt !== "number" || !isLiveBusTimestamp(receipt, now)) return true;
  return now - receipt > SIGNAL_LOST_MS + CATALOG_RECEIPT_BUCKET_MS;
}
