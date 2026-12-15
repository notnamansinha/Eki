"use client";

import { useBuses } from "@/hooks/useBuses";
import { useCollection } from "@/hooks/useCollection";
import { useDrivers } from "@/hooks/useDrivers";
import { useRoutes } from "@/hooks/useRoutes";
import {
  ARRIVAL_STOP_UNAVAILABLE,
  RIDE_HISTORY_DELETE_WARNING,
  canDeleteRideHistory,
  dedupeStopRecords,
  destinationReachedAt,
  isObservedArrival,
  isRecordObject,
  mergeRideHistorySessions,
  resolveArrivalStopName,
  rideHistoryDeletionTransition,
  timestampDate,
  timestampMillis,
  type RideStopRecord,
  type TimestampValue,
  type RideHistoryDeletionAction,
  type RideHistoryDeletionState,
} from "@/lib/rideHistory";
import { auth } from "@/lib/firebaseAuth";
import { apiRequest, acknowledgedField } from "@/lib/apiClient";
import { errorMessage } from "@/lib/errors";
import ConfirmModal from "@/components/ui/ConfirmModal";
import { Bus, Loader2, MapPin, Trash2, User, Users, AlertCircle } from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState, type RefObject } from "react";
import type { RouteData } from "@/hooks/useRoutes";
import {
  normalizeRideDirection,
  persistedDirectionLabelState,
} from "@/lib/rideDirection";

interface PassengerRecord {
  userId: string;
  userName: string;
  boardingStopId: string;
  alightingStopId: string | null;
  joinedAt: TimestampValue;
}

interface RideSession {
  id: string;
  busId: string;
  driverId: string;
  routeId: string;
  armedAt?: TimestampValue;
  startTime?: TimestampValue;
  endTime?: TimestampValue;
  status: "pending" | "armed" | "active" | "completed" | "failed" | "interrupted";
  interruptionReason?: string;
  /** "no_progress_timeout": the worker completed a ride that reached no stop for `noProgressHours`. */
  completionReason?: string;
  noProgressHours?: number;
  passengers?: PassengerRecord[] | Record<string, PassengerRecord>;
  path?: { lat: number; lng: number; timestamp: TimestampValue }[];
  stopsReached?: RideStopRecord[] | Record<string, RideStopRecord>;
  direction?: "forward" | "reverse" | null;
  /** Automatic return to the first stop: admin-only, never boarded (#662). */
  adminOnlyReturn?: boolean;
  originStopId?: string | null;
  destinationStopId?: string | null;
  lastKnownLocation?: { lat: number; lng: number; sampledAt: TimestampValue };
  lastSignalLostAt?: TimestampValue;
  firstTelemetryAt?: TimestampValue;
  firstKnownLocation?: { lat: number; lng: number; sampledAt: TimestampValue };
  connectionEvents?: Record<string, ConnectionEvent>;
}

interface RecordedLocation { lat: number; lng: number }
interface ConnectionEvent { type: string; observedAt: TimestampValue; location?: RecordedLocation }

const SERVICE_TIME_ZONE =
  process.env.NEXT_PUBLIC_SERVICE_TIME_ZONE || "Asia/Kolkata";

// Rides fetched per page. Mounting a page is the panel's dominant render cost,
// so tests pass a smaller `pageSize` to exercise paging without a hundred rows.
const RIDE_HISTORY_PAGE_SIZE = 100;

// Shared fallback so rides on an unknown route keep stable memoized props.
const NO_ROUTE_STOPS: RouteData["stops"] = [];

const STATUS_CONFIG: Record<
  RideSession["status"],
  { label: string; className: string }
> = {
  pending: { label: "Not started", className: "bg-ui-hover text-ui-muted" },
  armed: { label: "Ready", className: "bg-sky-500/20 text-sky-300" },
  active: { label: "In progress", className: "bg-green-500/20 text-green-400" },
  completed: { label: "Completed", className: "bg-ui-hover text-ui-muted" },
  failed: { label: "Failed", className: "bg-ui-danger/20 text-ui-danger" },
  interrupted: { label: "Ended early", className: "bg-ui-warning/15 text-ui-warning" },
};

function interruptionMessage(reason: RideSession["interruptionReason"]): string {
  if (reason === "manual_end_early") return "Manually ended before the final stop.";
  if (reason === "abandoned_session_timeout") return "Closed after the ride's inactivity limit was reached.";
  if (reason === "route_schedule_switch") return "Closed before departure when the vehicle's next route time window began.";
  return reason
    ? "The interruption reason is unavailable."
    : "The interruption reason was not recorded.";
}

/** Set only when the worker completed a ride that stopped reaching stops; such a ride did not reach its terminus. */
function noProgressCompletionMessage(session: Pick<RideSession, "status" | "completionReason" | "noProgressHours">): string | null {
  if (session.status !== "completed" || session.completionReason !== "no_progress_timeout") return null;
  const hours = session.noProgressHours;
  const span = typeof hours === "number" && Number.isFinite(hours) && hours > 0
    ? `${hours} hour${hours === 1 ? "" : "s"}`
    : "the no-progress limit";
  return `Completed automatically: the bus reached no further stop for ${span}. It did not reach the final stop.`;
}

// Firestore history is read without schema validation, so legacy or
// hand-edited documents may hold nulls or non-objects; skip those entries.
function recordValues<T extends object>(records: T[] | Record<string, T> | null | undefined): T[] {
  if (!isRecordObject<object>(records) && !Array.isArray(records)) return [];
  return (Array.isArray(records) ? records : Object.values(records)).filter(isRecordObject<T>);
}

function passengerRecords(passengers: RideSession["passengers"]): PassengerRecord[] {
  return recordValues(passengers);
}

function stopRecords(stops: RideSession["stopsReached"]): RideStopRecord[] {
  return dedupeStopRecords(recordValues(stops));
}

function formatCoordinates(location: Partial<RecordedLocation> | null | undefined): string {
  const lat = location?.lat, lng = location?.lng;
  return typeof lat === "number" && Number.isFinite(lat) && typeof lng === "number" && Number.isFinite(lng)
    ? `${lat.toFixed(6)}, ${lng.toFixed(6)}`
    : "Not recorded";
}

/**
 * Armed-period GNSS fixes and signal-loss events can survive on the session
 * document after the journey starts. A value dated before the journey start is
 * stale for the ride and is hidden instead of read as current.
 */
function isAtOrAfterJourneyStart(at: TimestampValue, startTime: TimestampValue | undefined): boolean {
  const start = timestampMillis(startTime as TimestampValue);
  if (start === null) return true;
  const observed = timestampMillis(at);
  return observed === null || observed >= start;
}

function displayText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/** Route Log time: only GNSS-observed arrivals are shown as plain arrival times. */
function stopLogTime(stop: RideStopRecord): string {
  if (stop.evidence === "skipped_gnss_gap") return "Skipped (GNSS gap)";
  if (stop.evidence === "passed_unobserved") return "Passed (not observed at stop)";
  if (stop.evidence === "recovered_checkpoint") return `Recovered ${formatServiceTime(stop.timestamp)}`;
  return isObservedArrival(stop)
    ? formatServiceTime(stop.timestamp)
    : `Not observed ${formatServiceTime(stop.timestamp)}`;
}

// Built once on first use: constructing a formatter per row cell dominated
// re-rendering a hundred-ride page.
let serviceDateFormat: Intl.DateTimeFormat | undefined;
let serviceTimeFormat: Intl.DateTimeFormat | undefined;

function formatServiceDate(value: TimestampValue): string {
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

function formatServiceTime(value: TimestampValue): string {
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

/**
 * An end on another service day than the start carries its date, so an
 * overnight ride cannot read as ending before it started.
 */
function formatServiceEndTime(startDateLabel: string, end: TimestampValue): string {
  if (!timestampDate(end)) return formatServiceTime(end);
  const endDateLabel = formatServiceDate(end);
  return endDateLabel === startDateLabel
    ? formatServiceTime(end)
    : `${endDateLabel}, ${formatServiceTime(end)}`;
}

async function deleteRideHistoryRequest(sessionId: string): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error("Ride history service is unavailable.");
  }
  const token = await currentUser.getIdToken();
  await apiRequest(
    `/api/shifts/${encodeURIComponent(sessionId)}/history`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      fallbackError: "Unable to delete ride history.",
      validateResponse: value => acknowledgedField(value, "deleted"),
    },
  );
}

/** Subscribe only while this ride is expanded; older messages remain accessible. */
function RideHistoryMessages({ sessionId }: { sessionId: string }) {
  const [messageLimit, setMessageLimit] = useState(100);
  type HistoricalMessage = {
    id: string; text: string; senderName?: string; from?: string; timestamp: TimestampValue;
  };
  const options = { maxResults: messageLimit, orderByField: "timestamp", orderByDirection: "desc" as const };
  const live = useCollection<HistoricalMessage>(`ride_sessions/${sessionId}/messages`, options);
  const archive = useCollection<HistoricalMessage>(`ride_sessions/${sessionId}/archivedMessages`, options);
  const data = [...new Map([...archive.data, ...live.data].map(message => [message.id, message])).values()]
    .sort((a, b) => (timestampDate(a.timestamp)?.getTime() ?? 0) - (timestampDate(b.timestamp)?.getTime() ?? 0));
  const loading = live.loading || archive.loading, error = live.error ?? archive.error;
  const retry = () => { live.retry(); archive.retry(); };
  return <section className="mt-4 border-t border-ui-line pt-4" aria-label="Ride chat history">
    <h4 className="mb-3 text-xs font-semibold uppercase text-ui-muted">Chat history</h4>
    {loading ? <p role="status">Loading messages…</p> : error ? <div role="alert">Messages unavailable. <button type="button" onClick={retry}>Retry messages</button></div> : <>
      {!data.length && <p className="text-xs text-ui-muted">No messages recorded.</p>}
      <ol className="space-y-2">{data.map(message => <li key={message.id} className="rounded border border-ui-line p-3 text-sm text-ui-ink">
        <p className="text-xs text-ui-muted">{message.senderName || message.from || "Unknown sender"} · {formatServiceTime(message.timestamp)}</p>
        <p className="whitespace-pre-wrap break-words">{message.text}</p>
      </li>)}</ol>
      {(live.data.length === messageLimit || archive.data.length === messageLimit) && <button type="button" className="mt-3 min-h-11 text-sm text-sky-300" onClick={() => setMessageLimit(limit => limit + 100)}>Load older messages</button>}
    </>}
  </section>;
}

export default function RideHistoryPanel({ pageSize = RIDE_HISTORY_PAGE_SIZE }: { pageSize?: number }) {
  const [historyLimit, setHistoryLimit] = useState(pageSize);
  const {
    data: armedSessions,
    loading: armedSessionsLoading,
    error: armedSessionsError,
    retry: retryArmedSessions,
  } = useCollection<RideSession>(
    "ride_sessions",
    {
      maxResults: historyLimit,
      orderByDirection: "desc",
      orderByField: "armedAt",
    },
  );
  const {
    data: startedSessions,
    loading: startedSessionsLoading,
    error: startedSessionsError,
    retry: retryStartedSessions,
  } = useCollection<RideSession>(
    "ride_sessions",
    {
      maxResults: historyLimit,
      orderByDirection: "desc",
      orderByField: "startTime",
    },
  );
  const sessions = useMemo(
    () => mergeRideHistorySessions(armedSessions, startedSessions, historyLimit),
    [armedSessions, startedSessions, historyLimit],
  );
  const sessionsLoading = armedSessionsLoading || startedSessionsLoading;
  // Rides already shown stay on screen while a larger page subscribes.
  const [ridesBeforeOlderPage, setRidesBeforeOlderPage] = useState<RideSession[] | null>(null);
  // Drop the snapshot once the larger page settles, so a later reload can't resurface it.
  if (ridesBeforeOlderPage !== null && !sessionsLoading) setRidesBeforeOlderPage(null);
  const loadingOlderRides = sessionsLoading && ridesBeforeOlderPage !== null;
  const shownSessions = loadingOlderRides ? ridesBeforeOlderPage : sessions;
  const sessionsError = armedSessionsError ?? startedSessionsError;
  const retrySessions = () => {
    setRidesBeforeOlderPage(null);
    retryArmedSessions();
    retryStartedSessions();
  };
  const { buses, loading: busesLoading, error: busesError, retry: retryBuses } = useBuses();
  const { routes, loading: routesLoading, error: routesError, retry: retryRoutes } = useRoutes();
  const { drivers, loading: driversLoading, error: driversError, retry: retryDrivers } = useDrivers();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [deleteStates, setDeleteStates] = useState<Record<string, RideHistoryDeletionState>>({});
  const [deleteErrors, setDeleteErrors] = useState<Record<string, string>>({});
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);
  const deletionInFlight = useRef(new Set<string>());
  const historyHeadingRef = useRef<HTMLHeadingElement>(null);

  const busNames = useMemo(
    () => new Map(buses.map((bus) => [bus.id, bus.name])),
    [buses],
  );
  const routeNames = useMemo(
    () => new Map(routes.map((route) => [route.id, route.name])),
    [routes],
  );
  const routeStops = useMemo(
    () => new Map(routes.map((route) => [route.id, route.stops])),
    [routes],
  );
  const driverNames = useMemo(
    () => new Map(drivers.map((driver) => [driver.id, driver.name])),
    [drivers],
  );

  const updateDeleteState = useCallback((sessionId: string, action: RideHistoryDeletionAction) => {
    setDeleteStates((current) => ({
      ...current,
      [sessionId]: rideHistoryDeletionTransition(current[sessionId] ?? "idle", action),
    }));
  }, []);

  const toggleExpanded = useCallback((sessionId: string) => {
    setExpandedId((current) => (current === sessionId ? null : sessionId));
  }, []);

  const openDeleteConfirmation = useCallback((sessionId: string) => {
    setDeleteNotice(null);
    updateDeleteState(sessionId, "open");
    setDeleteErrors((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, [updateDeleteState]);

  const cancelDeleteConfirmation = useCallback((sessionId: string) => {
    updateDeleteState(sessionId, "cancel");
    setDeleteErrors((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, [updateDeleteState]);

  const handleDeleteHistory = useCallback(async (sessionId: string) => {
    if (deletionInFlight.current.has(sessionId)) return;
    deletionInFlight.current.add(sessionId);
    updateDeleteState(sessionId, "confirm");
    setDeleteErrors((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    try {
      await deleteRideHistoryRequest(sessionId);
      updateDeleteState(sessionId, "success");
      setDeleteNotice("Ride history deleted.");
      setExpandedId(null);
    } catch (error) {
      updateDeleteState(sessionId, "failure");
      setDeleteErrors((current) => ({
        ...current,
        [sessionId]: errorMessage(error),
      }));
    } finally {
      deletionInFlight.current.delete(sessionId);
    }
  }, [updateDeleteState]);

  if ((sessionsLoading && !loadingOlderRides) || busesLoading || routesLoading || driversLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="size-8 animate-spin text-brand-accent" />
      </div>
    );
  }

  if (sessionsError || busesError || routesError || driversError) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center">
        <div className="space-y-2 text-sm text-ui-danger">
          <AlertCircle className="mx-auto size-8 opacity-70" />
          <p>{sessionsError ?? busesError ?? routesError ?? driversError ?? "Could not load ride history."}</p>
          <p className="text-xs text-ui-quiet">Ride history could not be loaded.</p>
          <button
            type="button"
            onClick={() => {
              if (sessionsError) retrySessions();
              if (busesError) retryBuses();
              if (routesError) retryRoutes();
            if (driversError) retryDrivers();
            }}
            className="rounded-lg bg-ui-hover px-4 py-2 text-xs font-semibold text-ui-ink"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4 animate-slide-up sm:p-6">
      <h2 ref={historyHeadingRef} tabIndex={-1} className="mb-4 text-balance text-xl font-bold text-ui-ink">Ride History</h2>
      {deleteNotice && <p role="status" className="text-sm text-ui-success">{deleteNotice}</p>}
      {shownSessions.length === 0 ? (
        <div className="py-10 text-center text-sm text-ui-muted">
          No rides recorded yet.
        </div>
      ) : (
        shownSessions.map((session) => (
          <RideHistoryRow
            key={session.id}
            session={session}
            routeName={routeNames.get(session.routeId)}
            busName={busNames.get(session.busId)}
            driverName={driverNames.get(session.driverId)}
            routeStops={routeStops.get(session.routeId) ?? NO_ROUTE_STOPS}
            expanded={expandedId === session.id}
            deleteState={deleteStates[session.id] ?? "idle"}
            deleteError={deleteErrors[session.id]}
            returnFocusRef={historyHeadingRef}
            onToggle={toggleExpanded}
            onOpenDelete={openDeleteConfirmation}
            onCancelDelete={cancelDeleteConfirmation}
            onConfirmDelete={handleDeleteHistory}
          />
        ))
      )}
      {loadingOlderRides ? <p role="status" className="min-h-11 text-sm text-ui-muted">Loading older rides…</p>
        : (armedSessions.length === historyLimit || startedSessions.length === historyLimit) && <button
        type="button" className="min-h-11 text-sm text-sky-300" onClick={() => {
          setRidesBeforeOlderPage(sessions);
          setHistoryLimit(limit => limit + pageSize);
        }}>
        Load older rides
      </button>}
    </div>
  );
}

interface RideHistoryRowProps {
  session: RideSession;
  routeName: string | undefined;
  busName: string | undefined;
  driverName: string | undefined;
  routeStops: RouteData["stops"];
  expanded: boolean;
  deleteState: RideHistoryDeletionState;
  deleteError: string | undefined;
  returnFocusRef: RefObject<HTMLHeadingElement | null>;
  onToggle: (sessionId: string) => void;
  onOpenDelete: (sessionId: string) => void;
  onCancelDelete: (sessionId: string) => void;
  onConfirmDelete: (sessionId: string) => void;
}

/** Memoized so loading or settling another history page does not re-render every unchanged ride. */
const RideHistoryRow = memo(function RideHistoryRow({
  session,
  routeName,
  busName,
  driverName,
  routeStops,
  expanded,
  deleteState,
  deleteError,
  returnFocusRef,
  onToggle,
  onOpenDelete,
  onCancelDelete,
  onConfirmDelete,
}: RideHistoryRowProps) {
  const passengers = passengerRecords(session.passengers);
  const stopsReached = stopRecords(session.stopsReached);
  // Endpoint names come from every recorded stop: deduplication keeps the
  // best arrival evidence, which may be a duplicate without a name.
  const recordedStopNames = recordValues(session.stopsReached);
  const status = STATUS_CONFIG[session.status] ?? STATUS_CONFIG.failed;
  const completionNote = noProgressCompletionMessage(session);
  const startValue = session.startTime ?? session.armedAt;
  const startDateLabel = formatServiceDate(startValue);

  return (
    <div
      key={session.id}
      className="overflow-hidden rounded-xl border border-ui-line bg-brand-surface transition-all"
    >
      <button
        type="button"
        className="flex w-full cursor-pointer flex-col justify-between gap-4 p-4 text-left hover:bg-ui-soft sm:flex-row sm:items-center"
        onClick={() => onToggle(session.id)}
        aria-expanded={expanded}
        aria-controls={`ride-history-details-${session.id}`}
      >
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded px-2 py-0.5 text-xs font-bold uppercase ${status.className}`}>
              {status.label}
            </span>
            <span className="text-sm font-semibold text-ui-ink tabular-nums">
              {startDateLabel}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ui-muted tabular-nums">
            <span><span className="text-ui-quiet">Started</span> {formatServiceTime(startValue)}</span>
            {session.status !== "active" && session.status !== "armed" && session.status !== "pending" && (
              <span>
                <span className="text-ui-quiet">
                  {session.status === "interrupted" ? "Last recorded" : "Ended"}
                </span>{" "}
                {formatServiceEndTime(startDateLabel, session.endTime)}
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ui-muted">
            <span className="flex items-center gap-1">
              <MapPin className="size-3" />
              Route: {routeName || "Unavailable route"}
            </span>
            <span className="flex items-center gap-1">
              <MapPin className="size-3" />
              {session.adminOnlyReturn === true && <span className="font-semibold text-ui-ink">Return trip (admin only) · </span>}
              Direction: {persistedDirectionLabelState(
                normalizeRideDirection(session.direction),
                routeStops,
                session.originStopId,
                session.destinationStopId,
                recordedStopNames,
              )}
            </span>
            <span className="flex items-center gap-1">
              <Bus className="size-3" />
              Bus: {busName || "Unavailable bus"}
            </span>
            <span className="flex items-center gap-1">
              <User className="size-3" />
              Driver: {driverName || "Unavailable driver"}
            </span>
          </div>
          {session.status === "interrupted" && (
            <div className="space-y-1 text-pretty text-xs text-ui-warning">
              <p>The ride ended before the final stop was recorded.</p>
              <p>{interruptionMessage(session.interruptionReason)}</p>
            </div>
          )}
          {completionNote && (
            <p className="text-pretty text-xs text-ui-muted">{completionNote}</p>
          )}
        </div>

        <div className="flex items-center gap-4">
          <div className="flex items-center gap-1.5 rounded-lg border border-ui-line bg-brand-dark/50 px-3 py-1.5">
            <Users className="size-4 text-brand-accent" />
            <span className="text-sm font-bold text-ui-ink tabular-nums">{passengers.length}</span>
          </div>
        </div>
      </button>

      {expanded && (
        <div id={`ride-history-details-${session.id}`} className="border-t border-ui-line bg-ui-soft px-4 pt-4 pb-4">
          <div className="mb-4 space-y-1 text-xs text-ui-muted">
            <p>Service armed: {formatServiceTime(session.armedAt)}</p>
            <p>Journey started: {formatServiceTime(session.startTime)}</p>
            {isRecordObject<{ sampledAt?: TimestampValue }>(session.firstKnownLocation) && <p>First received GNSS: {formatCoordinates(session.firstKnownLocation)} · {formatServiceTime(session.firstKnownLocation.sampledAt)}</p>}
            {isRecordObject<{ sampledAt?: TimestampValue }>(session.lastKnownLocation) && isAtOrAfterJourneyStart(session.lastKnownLocation.sampledAt, session.startTime) && <p>Last received GNSS: {formatCoordinates(session.lastKnownLocation)} · {formatServiceTime(session.lastKnownLocation.sampledAt)}</p>}
            {Object.entries(isRecordObject<Record<string, unknown>>(session.connectionEvents) ? session.connectionEvents : {})
              .filter((entry): entry is [string, ConnectionEvent] => isRecordObject<ConnectionEvent>(entry[1]) && isAtOrAfterJourneyStart(entry[1].observedAt, session.startTime))
              .map(([id, event]) => <p key={id}>
              Signal lost: {formatServiceTime(event.observedAt)}{event.location ? ` · ${formatCoordinates(event.location)}` : ""}
            </p>)}
          </div>
          <h4 className="mb-3 text-xs font-semibold uppercase text-ui-muted">
            Passenger Manifest
          </h4>
          {passengers.length === 0 ? (
            <p className="text-pretty text-xs italic text-ui-quiet">No passengers boarded.</p>
          ) : (
            <div className="space-y-2">
              {passengers.map((passenger, index) => {
                const boardingStopName = resolveArrivalStopName(
                  passenger.boardingStopId,
                  stopsReached,
                  routeStops,
                );
                const arrivalStopName = resolveArrivalStopName(
                  passenger.alightingStopId,
                  stopsReached,
                  routeStops,
                );
                const reachedAt = destinationReachedAt(
                  passenger.alightingStopId,
                  passenger.joinedAt,
                  stopsReached,
                );
                return (
                  <div
                    key={`${passenger.userId}-${index}`}
                    className="flex flex-col gap-2 rounded border border-ui-line bg-ui-soft px-3 py-2 text-sm sm:flex-row sm:items-center sm:justify-between"
                  >
                    <span className="truncate font-medium text-ui-ink">
                      {displayText(passenger.userName, "Unknown passenger")}
                    </span>
                    <div className="flex flex-col text-xs text-ui-muted tabular-nums sm:items-end">
                      <span>
                        <span className="text-ui-quiet">Boarding stop:</span>{" "}
                        {boardingStopName === ARRIVAL_STOP_UNAVAILABLE ? "Unavailable" : boardingStopName}
                      </span>
                      {arrivalStopName === ARRIVAL_STOP_UNAVAILABLE ? (
                        <span>{ARRIVAL_STOP_UNAVAILABLE}</span>
                      ) : (
                        <span>
                          <span className="text-ui-quiet">Arrival stop:</span>{" "}
                          {arrivalStopName}
                        </span>
                      )}
                      <span><span className="text-ui-quiet">Recorded</span> {formatServiceTime(passenger.joinedAt)}</span>
                      {reachedAt === null ? (
                        <span>Destination time not recorded</span>
                      ) : (
                        <span>
                          <span className="text-ui-quiet">Destination reached</span>{" "}
                          {formatServiceTime(reachedAt)}
                        </span>
                      )}
                    </div>
                  </div>
                );
})}
            </div>
          )}

          {stopsReached.length > 0 && (
            <div className="mt-4 border-t border-ui-line pt-4">
              <h4 className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase text-ui-muted">
                <MapPin className="size-3" />
                Route Log
              </h4>
              <div className="relative space-y-3 before:absolute before:inset-0 before:ml-[39px] before:h-full before:w-0.5 before:-translate-x-px before:bg-ui-hover md:before:mx-auto md:before:translate-x-0">
                {stopsReached.map((stop) => (
                  <div
                    key={`${stop.stopIndex}-${stop.stopId}`}
                    className="group relative flex items-center justify-between md:justify-normal md:odd:flex-row-reverse"
                  >
                    <div className="z-10 ml-7 flex size-6 shrink-0 items-center justify-center rounded-full border border-ui-control bg-brand-dark text-brand-accent shadow md:order-1 md:ml-0 md:group-odd:-translate-x-1/2 md:group-even:translate-x-1/2">
                      <div className={`size-2 rounded-full ${isObservedArrival(stop) ? "bg-brand-accent" : "bg-ui-hover"}`} />
                    </div>
                    <div className="w-[calc(100%-4rem)] rounded border border-ui-line bg-ui-soft p-3 md:w-[calc(50%-2.5rem)]">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-bold text-ui-ink">
                          {displayText(stop.stopName, "Unnamed stop")}
                        </span>
                        <span className={`shrink-0 text-xs tabular-nums ${isObservedArrival(stop) ? "text-brand-accent" : "text-ui-muted"}`}>
                          {stopLogTime(stop)}
                        </span>
                      </div>
                      <p className="text-xs text-ui-muted tabular-nums">Stop {stop.stopIndex + 1}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          <RideHistoryMessages key={session.id} sessionId={session.id} />
          {canDeleteRideHistory(session.status) && (
            <div className="mt-4 border-t border-ui-danger/20 pt-4">
                <button
                  type="button"
                  disabled={deleteState !== "idle"}
                  onClick={() => onOpenDelete(session.id)}
                  className="flex min-h-11 items-center justify-center gap-2 rounded-lg border border-ui-danger/30 bg-ui-danger/10 px-3 py-2 text-xs font-semibold text-ui-danger hover:bg-ui-danger/20"
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                  Delete ride history
                </button>
              {deleteState !== "idle" && (
                <ConfirmModal
                  isOpen
                  title="Permanently delete ride history?"
                  description={[RIDE_HISTORY_DELETE_WARNING, deleteError].filter(Boolean).join(" ")}
                  confirmText="Permanently delete"
                  variant="danger"
                  loading={deleteState === "deleting"}
                  returnFocusRef={returnFocusRef}
                  onCancel={() => onCancelDelete(session.id)}
                  onConfirm={() => onConfirmDelete(session.id)}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
