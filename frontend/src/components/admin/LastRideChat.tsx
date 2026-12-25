"use client";

import { MessageCircle, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import RideHistoryMessages from "@/components/admin/RideHistoryMessages";
import { useCollection } from "@/hooks/useCollection";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import type { TimestampValue } from "@/lib/rideHistory";
import { formatServiceDate, formatServiceTime } from "@/lib/serviceTime";

/**
 * The newest rides of the whole fleet, read until one belongs to this bus:
 * several days of rides and returns while one bus is in service.
 */
const RECENT_RIDES = 25;
const OLDER_RIDES_STEP = 75;

interface RecentRide {
  id: string;
  busId?: string;
  routeId?: string;
  status?: string;
  armedAt?: TimestampValue;
  startTime?: TimestampValue;
  passengers?: unknown;
  /** Automatic return to the first stop: nobody can board it, so its chat is always empty (#662). */
  adminOnlyReturn?: boolean;
}

/** A ride somebody could have written in: open, departed, or joined before it ended. */
function hadPassengerChat(ride: RecentRide): boolean {
  if (ride.adminOnlyReturn === true) return false;
  if (ride.status === "armed" || ride.status === "active") return true;
  if (ride.status !== "completed" && ride.status !== "interrupted") return false;
  return ride.startTime != null || Object.keys(ride.passengers ?? {}).length > 0;
}

interface Props {
  busId: string;
  busName: string;
  routes: readonly { id: string; name: string }[];
  /** A ride exists but its direction is not known yet: the server refuses chat until it is. */
  rideStarting?: boolean;
  /** The live map cannot tell whether a ride is running. */
  liveDataUnavailable?: boolean;
  /**
   * Names the ride that is still open although the live map shows none, so the
   * caller opens its live chat; `undefined` once it ended or this chat closed.
   */
  onOpenRide: (sessionId: string | undefined) => void;
  onClose: () => void;
}

/**
 * The chat of a bus with no passenger ride on the live map: it says why nobody
 * can write, and keeps the last ride's messages in view, read-only. If the
 * newest ride is in fact still open (its live record is missing or could not be
 * read), this shows nothing and hands over to that ride's live chat. The caller
 * renders the live chat, so it stays mounted, with any half-typed message, when
 * the live record arrives.
 */
export default function LastRideChat({ busId, busName, routes, rideStarting = false, liveDataUnavailable = false, onOpenRide, onClose }: Props) {
  const titleId = useId();
  const [rideLimit, setRideLimit] = useState(RECENT_RIDES);
  const { data, loading, error, retry } = useCollection<RecentRide>("ride_sessions",
    { maxResults: rideLimit, orderByField: "armedAt", orderByDirection: "desc" });
  const ride = data.find(session => session.busId === busId && hadPassengerChat(session));
  const openRideId = ride?.status === "armed" || ride?.status === "active" ? ride.id : undefined;
  const dialogRef = useDialogFocus<HTMLDivElement>(!openRideId, onClose);
  useEffect(() => {
    onOpenRide(openRideId);
    return () => onOpenRide(undefined);
  }, [onOpenRide, openRideId]);

  if (openRideId) return null;
  const startedAt = ride?.startTime ?? ride?.armedAt;
  return (
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
      className="flex h-full flex-col overflow-hidden rounded-t-2xl border border-ui-line bg-ui-paper">
      <div className="flex items-center justify-between gap-3 border-b border-ui-line p-4">
        <h3 id={titleId} className="flex min-w-0 items-center gap-2 text-[15px] font-semibold text-ui-ink">
          <MessageCircle className="size-4 shrink-0 text-ui-muted" aria-hidden="true" />
          <span className="truncate">Chat of {busName}</span>
        </h3>
        <button type="button" onClick={onClose} aria-label="Close chat"
          className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-ui-soft text-ui-muted">
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto overscroll-contain p-4 text-sm text-ui-ink">
        <p className="rounded-lg bg-ui-soft p-3 text-sm">{rideStarting
          ? "A ride is starting on this bus. This chat connects by itself once the bus's direction is known."
          // The saved rides may be a copy from before the outage, so an ended one proves nothing.
          : liveDataUnavailable
            ? "Live data is unavailable, so it is not known whether a ride is running on this bus. This chat connects by itself when live data returns."
          : "No ride is running on this bus. This chat connects by itself when its next ride starts."}</p>
        {loading ? <p className="mt-4 text-ui-muted" role="status">Loading the last ride…</p>
          : error ? (
            <div className="mt-4 flex flex-wrap items-center gap-3 text-ui-danger" role="alert">
              The last ride could not be loaded.
              <button type="button" onClick={retry} className="min-h-11 rounded-lg bg-ui-soft px-4 font-semibold text-ui-ink">Retry</button>
            </div>
          ) : ride ? (
            <>
              <p className="mt-4 font-semibold">Last ride: {routes.find(route => route.id === ride.routeId)?.name ?? ride.routeId}, {formatServiceDate(startedAt)}, {formatServiceTime(startedAt)}</p>
              <RideHistoryMessages key={ride.id} sessionId={ride.id} />
            </>
          ) : data.length >= rideLimit ? (
            <div className="mt-4 flex flex-wrap items-center gap-3 text-ui-muted">
              No ride of this bus among the {rideLimit} newest rides.
              <button type="button" onClick={() => setRideLimit(current => current + OLDER_RIDES_STEP)} className="min-h-11 rounded-lg bg-ui-soft px-4 font-semibold text-ui-ink">Look further back</button>
            </div>
          ) : <p className="mt-4 text-ui-muted">{liveDataUnavailable && data.length === 0
            ? "The last ride could not be loaded." : "No recent ride to show. Older chats are in History."}</p>}
      </div>
    </div>
  );
}
