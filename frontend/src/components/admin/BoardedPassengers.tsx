"use client";

import { useCollection } from "@/hooks/useCollection";
import {
  ARRIVAL_STOP_UNAVAILABLE,
  isRecordObject,
  resolveArrivalStopName,
  timestampDate,
  type TimestampValue,
} from "@/lib/rideHistory";

interface BoardedPassenger {
  userId?: string;
  userName?: string;
  boardingStopId?: string | null;
  alightingStopId?: string | null;
  joinedAt?: TimestampValue;
}

interface SessionWithPassengers {
  id: string;
  passengers?: BoardedPassenger[] | Record<string, BoardedPassenger> | null;
}

type StopName = { id: string; name: string };

const SERVICE_TIME_ZONE = process.env.NEXT_PUBLIC_SERVICE_TIME_ZONE || "Asia/Kolkata";
let timeFormat: Intl.DateTimeFormat | undefined;

function boardedTime(value: TimestampValue | undefined): string {
  const date = value === undefined ? null : timestampDate(value);
  if (!date) return "Not recorded";
  timeFormat ??= new Intl.DateTimeFormat(undefined, {
    hour: "2-digit", minute: "2-digit", timeZone: SERVICE_TIME_ZONE,
  });
  return timeFormat.format(date);
}

function stopLabel(id: string | null | undefined, stops: readonly StopName[]): string {
  const name = resolveArrivalStopName(id, [], stops);
  return name === ARRIVAL_STOP_UNAVAILABLE ? "Unavailable" : name;
}

/**
 * Passengers who have boarded the active ride, read from the same admin-only
 * `ride_sessions.passengers` record that History's Passenger Manifest shows
 * (written by POST /api/sessions/:id/join). Exposes no field the manifest
 * does not already show.
 */
export default function BoardedPassengers({ sessionId, routeStops }: {
  sessionId: string;
  routeStops: readonly StopName[];
}) {
  const { data, loading, error, retry } = useCollection<SessionWithPassengers>("ride_sessions", {
    maxResults: 1,
    whereConstraints: [{ fieldPath: "__name__", op: "==", value: sessionId }],
  });
  const raw = data[0]?.passengers;
  const passengers = (Array.isArray(raw) ? raw : isRecordObject<BoardedPassenger>(raw) ? Object.values(raw) : [])
    .filter(isRecordObject<BoardedPassenger>)
    .sort((a, b) => (timestampDate(a.joinedAt as TimestampValue)?.getTime() ?? 0) - (timestampDate(b.joinedAt as TimestampValue)?.getTime() ?? 0));

  return <section aria-label="Boarded passengers" className="rounded-xl border border-ui-line bg-ui-paper p-3">
    <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">
      Boarded passengers{!loading && !error ? ` (${passengers.length})` : ""}
    </p>
    {error ? <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ui-warning">
      <span>Boarded passengers unavailable.</span>
      <button type="button" onClick={retry}
        className="min-h-11 rounded-lg bg-brand-accent px-4 text-xs font-semibold text-ui-on-accent hover:bg-ui-accent-hover">Retry boarded passengers</button>
    </div> : loading ? <p role="status" className="mt-2 text-xs text-ui-muted">Loading boarded passengers…</p>
      : passengers.length === 0 ? <p className="mt-2 text-xs italic text-ui-quiet">No passengers boarded yet.</p>
      : <ul className="mt-2 space-y-2">{passengers.map((passenger, index) => <li key={`${passenger.userId ?? "passenger"}-${index}`} className="rounded border border-ui-line bg-ui-soft px-3 py-2 text-xs text-ui-muted">
        <p className="truncate text-sm font-medium text-ui-ink">{typeof passenger.userName === "string" && passenger.userName ? passenger.userName : "Unknown passenger"}</p>
        <p><span className="text-ui-quiet">From:</span> {stopLabel(passenger.boardingStopId, routeStops)}</p>
        <p><span className="text-ui-quiet">To:</span> {stopLabel(passenger.alightingStopId, routeStops)}</p>
        <p><span className="text-ui-quiet">Boarded</span> {boardedTime(passenger.joinedAt)}</p>
      </li>)}</ul>}
  </section>;
}
