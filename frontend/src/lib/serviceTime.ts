import { timestampDate, type TimestampValue } from "@/lib/rideHistory";

const SERVICE_TIME_ZONE = process.env.NEXT_PUBLIC_SERVICE_TIME_ZONE || "Asia/Kolkata";

// Built once on first use: constructing a formatter per row cell dominated
// re-rendering a hundred-ride page.
let serviceDateFormat: Intl.DateTimeFormat | undefined;
let serviceTimeFormat: Intl.DateTimeFormat | undefined;

export function formatServiceDate(value: TimestampValue): string {
  const date = timestampDate(value);
  if (!date) return "Date not recorded";
  serviceDateFormat ??= new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: SERVICE_TIME_ZONE,
  });
  return serviceDateFormat.format(date);
}

export function formatServiceTime(value: TimestampValue): string {
  const date = timestampDate(value);
  if (!date) return "Not recorded";
  serviceTimeFormat ??= new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: SERVICE_TIME_ZONE,
  });
  return serviceTimeFormat.format(date);
}
