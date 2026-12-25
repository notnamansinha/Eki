"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Map as GoogleMap, AdvancedMarker, useMap,
} from "@vis.gl/react-google-maps";
import { auth } from "@/lib/firebaseAuth";
import { useBuses } from "@/hooks/useBuses";
import { useDrivers } from "@/hooks/useDrivers";
import { useRoutes } from "@/hooks/useRoutes";
import { useRTDBResume } from "@/hooks/useRTDBResume";
import { useRideChatUnread } from "@/hooks/useRideChatUnread";
import { useActiveBuses, type ActiveBusEntry } from "@/hooks/useActiveBuses";
import { adminLiveReadFailureMessage, liveDataStatus } from "@/lib/liveDataErrors";
import { useLiveReadFailure } from "@/hooks/useLiveReadFailure";
import { useBusLocations } from "@/hooks/useBusLocations";
import { useAuth } from "@/hooks/useAuth";
import {
  hasValidBusCoordinates,
  isLiveBusSignalLost,
  liveBusFreshnessTimestamp,
} from "@/lib/liveBusFreshness";
import { MAP_OPTIONS, MAPS_MAP_ID, DEFAULT_CENTER } from "@/config/maps";
import { errorMessage } from "@/lib/errors";
import { serverNow } from "@/lib/serverClock";
import {
  Activity, Navigation2, Clock, AlertTriangle,
  TrendingUp, X, ChevronDown, ChevronUp,
  Eye, Wifi, WifiOff, MessageCircle,
} from "lucide-react";
import ConfirmModal from "@/components/ui/ConfirmModal";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { apiRequest, isApiRecord, acknowledgedField, type ApiRequestOptions } from "@/lib/apiClient";
import BoardedPassengers from "@/components/admin/BoardedPassengers";
import MessagingPanel from "@/components/shared/MessagingPanel";
import LastRideChat from "@/components/admin/LastRideChat";
import TrafficLayer from "@/components/maps/TrafficLayer";
import { normalizeHeading, unwrapHeading } from "@/lib/markerHeading";
import { useTelemetryRenderTrace } from "@/hooks/useTelemetryRenderTrace";
import { useLiveBusMarkerPosition } from "@/hooks/useLiveBusMarkerPosition";
import { useSmoothPosition } from "@/hooks/useSmoothPosition";
import { publishedStopIndex } from "@/lib/publishedStopIndex";
import {
  countActiveServices,
  devicePresence,
  isActiveService,
  passengerRideSessionId,
  rideServiceState,
  withLastKnownLocations,
} from "@/lib/activeBusEntries";
import {
  directionLabelState,
  isRideDirection,
  normalizeRideDirection,
  routeInRideDirectionState,
} from "@/lib/rideDirection";

/* â”€â”€ Config â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
const TRIP_STATE: Record<string, { label: string; color: string; bg: string; dot: string }> = {
  not_armed:     { label: "Service setup pending", color: "text-ui-quiet", bg: "bg-ui-soft", dot: "bg-ui-hover" },
  direction_pending: { label: "Direction Pending", color: "text-ui-warning", bg: "bg-ui-warning/10", dot: "bg-ui-warning" },
  pre_departure: { label: "Awaiting Stop 1", color: "text-ui-muted", bg: "bg-ui-soft", dot: "bg-ui-hover" },
  in_service:    { label: "In Service", color: "text-ui-success", bg: "bg-ui-success/10", dot: "bg-ui-success" },
  completed:     { label: "Completed",  color: "text-brand-accent",    bg: "bg-brand-accent/10",    dot: "bg-brand-accent" },
};
const MOTION_STATE: Record<string, { label: string; color: string }> = {
  moving:    { label: "Moving",  color: "text-ui-success" },
  stopped:   { label: "Stopped", color: "text-ui-warning" },
  uncertain: { label: "Motion uncertain",  color: "text-ui-warning" },
};
/**
 * A ride whose receiver is offline or silent past the signal-lost threshold keeps
 * its session for recovery, but it is paused, not in service, matching the stats,
 * which count live receivers only. Its marker still shows the last known
 * location, however old.
 */
function isServicePaused(entry: ActiveBusEntry): boolean {
  return Boolean(entry.sessionId) && entry.tripState !== "completed" &&
    (entry.deviceState !== "online" || isLiveBusSignalLost(liveBusFreshnessTimestamp(entry)));
}
/**
 * While live data reconnects, a bus is shown from the fleet held before the
 * connection dropped (useActiveBuses). Its last state is not live: say so, with
 * its age, instead of calling it offline (BX-02, 14 Dec 2026 ride).
 */
const RECONNECTING = { label: "Reconnecting", color: "text-ui-warning", bg: "bg-ui-warning/10", dot: "bg-ui-warning" };
/** One key per bus and route; IDs may contain any separator character. */
function fleetEntryKey(entry: Pick<ActiveBusEntry, "busId" | "routeId">): string {
  return JSON.stringify([entry.busId, entry.routeId ?? null]);
}
/** Delay changes act on a live ride only. */
function isLiveService(entry: ActiveBusEntry): boolean {
  return isActiveService(entry) && !isServicePaused(entry);
}
function servicePresentation(entry: ActiveBusEntry) {
  if (!entry.sessionId) {
    const label = entry.automaticServicePaused || entry.automaticServiceState === "paused" ? "Tracking paused"
      : entry.automaticServiceState === "assignment_required" ? "Assignment required"
      : entry.automaticServiceState === "awaiting_return" ? "Awaiting return service" : null;
    if (label) return {label,color:"text-ui-warning",bg:"bg-ui-warning/10",dot:"bg-ui-warning"};
    if (devicePresence(entry) !== "online") return {label:"Offline",color:"text-ui-quiet",bg:"bg-ui-soft",dot:"bg-ui-hover"};
  }
  if (isServicePaused(entry)) {
    return {label:"Service paused",color:"text-ui-warning",bg:"bg-ui-warning/10",dot:"bg-ui-warning"};
  }
  // #662 D7 (default applied): the admin-only return is named, and a parked bus
  // says so, instead of reading as a silent gap before the next service.
  if (entry.adminOnlyReturn === true && entry.sessionId && entry.tripState !== "completed") {
    return entry.motionState === "stopped"
      ? {label:"Parked · next service starts automatically",color:"text-ui-muted",bg:"bg-ui-soft",dot:"bg-ui-hover"}
      : {label:"RETURNING to first stop · admin only",color:"text-brand-accent",bg:"bg-brand-accent/10",dot:"bg-brand-accent"};
  }
  return TRIP_STATE[rideServiceState(entry)];
}
function timeSince(t?: string | number): string {
  if (!t) return "—";
  const ms = typeof t === "number" ? serverNow() - t : serverNow() - new Date(t).getTime();
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  return `${Math.floor(ms / 3_600_000)}h ago`;
}
function headingLabel(d?: number): string {
  if (d == null) return "—";
  const dirs = ["N","NE","E","SE","S","SW","W","NW","N"];
  return dirs[Math.round(d / 45) % 8] + ` ${Math.round(d)}°`;
}
/**
 * One bus, one name: the fleet display name (`short`), and for accessible names
 * and messages the name with its ID (`full`), because display names need not be
 * unique. Before the fleet list loads, both are the ID.
 */
interface BusLabel { short: string; full: string }
function busLabel(busId: string, buses: readonly { id: string; name?: string }[]): BusLabel {
  const short = buses.find(bus => bus.id === busId)?.name?.trim() || busId;
  return { short, full: short === busId ? busId : `${short} (${busId})` };
}
function minutesText(minutes: number): string {
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}



async function requestAdmin<T>(path: string, init: ApiRequestOptions): Promise<T> {
  const currentUser = auth.currentUser;
  if (!currentUser) throw new Error("Administrator session is unavailable.");
  const token = await currentUser.getIdToken();
  return apiRequest<T>(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
    fallbackError: "Ride operation failed.",
  });
}

/* â”€â”€ Map centering helper â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
function MapCenter({ center }: { center: { lat: number; lng: number } | null }) {
  const map = useMap();
  useEffect(() => {
    if (center && map) {
      map.panTo(center);
      if ((map.getZoom() ?? 0) < 15) map.setZoom(15);
    }
  }, [center, map]);
  return null;
}

/* Operator-facing wording for internal route-matching values. */
const ROUTE_STATE_LABELS: Record<NonNullable<ActiveBusEntry["routeState"]>, string> = {
  ON_ROUTE: "On route",
  POSSIBLE_OFF_ROUTE: "Checking route",
  OFF_ROUTE: "Off route",
  REROUTING: "Rerouting…",
  ON_NEW_ROUTE: "On new route",
};
function routeStateLabel(state: ActiveBusEntry["routeState"]): string {
  return state ? ROUTE_STATE_LABELS[state] ?? "Pending" : "Pending";
}
function routeContextLabel(source: ActiveBusEntry["routeSource"]): string {
  return source === "dynamic-reroute" ? "Rerouted path" : "Published route";
}

/* Live ride details */
function LiveDetailsDrawer({
  entry,
  label,
  routeName,
  routeStops,
  nextStopIndex,
  reconnecting,
  onClose,
  onOpenChat,
  onEndRide,
}: {
  entry: ActiveBusEntry;
  label: BusLabel;
  routeName: string;
  routeStops: readonly { id: string; name: string }[];
  nextStopIndex: number | undefined;
  reconnecting: boolean;
  onClose: () => void;
  onOpenChat: () => void;
  /** Present when this ride can be ended: the drawer is a recovery entry point too. */
  onEndRide?: () => void;
}) {
  const directionState = normalizeRideDirection(entry.direction);
  const directionPending = directionState === "pending";
  const [msg, setMsg] = useState("");
  const presence = devicePresence(entry);
  const locationDelayed = isLiveBusSignalLost(liveBusFreshnessTimestamp(entry));
  const messageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    };
  }, []);

  const clearMessageLater = () => {
    if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    messageTimerRef.current = setTimeout(() => setMsg(""), 2000);
  };

  const [showTechnical, setShowTechnical] = useState(false);
  const [showWipeConfirm, setShowWipeConfirm] = useState(false);
  const [isWiping, setIsWiping] = useState(false);
  const dialogRef = useDialogFocus<HTMLDivElement>(true, () => {
    if (!isWiping) onClose();
  });

  const confirmWipeMessages = async () => {
    setIsWiping(true);
    try {
      if (!entry.sessionId) throw new Error("This vehicle has no active message session.");
      await requestAdmin(
        `/api/shifts/${encodeURIComponent(entry.sessionId)}/messages`,
        { method: "DELETE", validateResponse: value => isApiRecord(value) && Number.isSafeInteger(value.deleted) && Number(value.deleted) >= 0 },
      );
      setMsg("Messages cleared ✓");
      clearMessageLater();
      setShowWipeConfirm(false);
    } catch (error: unknown) {
      // Close the confirmation so the reason, shown behind it, is visible.
      setShowWipeConfirm(false);
      setMsg("Error: " + errorMessage(error));
    } finally {
      setIsWiping(false);
    }
  };

  return (
    <div role="dialog" aria-modal="true" aria-label={`Live details for ${label.full}`} className="fixed inset-0 z-[200] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialogRef} tabIndex={-1} className="w-full max-w-md bg-ui-paper border border-ui-line rounded-t-3xl sm:rounded-2xl shadow-2xl overflow-hidden animate-slide-up">
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-ui-line">
          <div>
            <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Live Details</p>
            <p className="font-bold text-ui-ink">
              {label.short}
              {label.short !== entry.busId && <span className="ml-1.5 text-xs font-semibold text-ui-muted">· {entry.busId}</span>}
            </p>
            <p className="text-xs text-ui-muted">{routeName}</p>
          </div>
          <button onClick={onClose} aria-label="Close live details" className="w-11 h-11 rounded-full bg-ui-soft flex items-center justify-center hover:bg-ui-hover transition-colors">
            <X className="w-4 h-4 text-ui-muted" />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4 max-h-[70vh] overflow-y-auto">
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Trip state</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">{servicePresentation(entry).label}</p>
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Signal</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">
                {reconnecting
                  ? "Reconnecting"
                  : presence === "online"
                  ? locationDelayed ? "Live location updates delayed" : "Connected"
                  : presence === "offline"
                    ? "Offline"
                    : "Unknown / stale"}
              </p>
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Next stop</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">
                {nextStopIndex !== undefined
                  ? nextStopIndex + 1
                  : "—"}
              </p>
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Delay</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">{Math.max(0, Number(entry.delayMinutes ?? 0))} min</p>
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Route matching</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">
                {directionPending ? "Direction pending" : routeStateLabel(entry.routeState)}
              </p>
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Match confidence</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">
                {directionPending || entry.matchConfidence == null
                  ? "—"
                  : `${Math.round(entry.matchConfidence * 100)}%`}
              </p>
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Route context</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">
                {directionPending ? "Direction pending" : routeContextLabel(entry.routeSource)}
              </p>
              {showTechnical && !directionPending && (
                <p className="mt-1 font-mono text-xs text-ui-muted">
                  {`v${entry.routeVersion ?? "—"} · ${entry.routeSource ?? "configured"} · ${entry.routeState ?? "—"}`}
                </p>
              )}
            </div>
            <div className="rounded-xl border border-ui-line bg-ui-paper p-3">
              <p className="text-xs text-ui-quiet uppercase tracking-widest font-bold">Distance to route</p>
              <p className="mt-1 text-sm font-semibold text-ui-ink">
                {directionPending || entry.distanceToActiveRoute == null
                  ? "—"
                  : `${Math.round(entry.distanceToActiveRoute)} m`}
              </p>
            </div>
          </div>

          {entry.sessionId && <BoardedPassengers sessionId={entry.sessionId} routeStops={routeStops} />}

          <label className="flex min-h-11 cursor-pointer items-center gap-3 self-start text-xs font-semibold text-ui-muted">
            <input type="checkbox" checked={showTechnical} onChange={event => setShowTechnical(event.target.checked)} className="w-4 h-4 shrink-0 accent-brand-accent" />
            Show technical details
          </label>

          {showTechnical && <div className="rounded-xl border border-ui-line bg-ui-paper p-3 text-xs text-ui-muted">
            <p className="font-bold uppercase tracking-widest text-ui-quiet">Location diagnostics</p>
            <p className="mt-2 font-mono">
              Raw: {entry.rawLocation
                ? `${entry.rawLocation.lat.toFixed(6)}, ${entry.rawLocation.lng.toFixed(6)} · seq ${entry.rawLocation.seq} · HDOP ${entry.rawLocation.gpsHdop?.toFixed(1) ?? "legacy"}`
                : "—"}
            </p>
            <p className="mt-1 font-mono">
              Matched: {!directionPending && entry.matchedLocation
                ? `${entry.matchedLocation.lat.toFixed(6)}, ${entry.matchedLocation.lng.toFixed(6)} · segment ${entry.matchedLocation.segmentIndex}`
                : "raw fallback"}
            </p>
          </div>}

          {msg && <p className="text-xs text-ui-success font-semibold">{msg}</p>}

          <p className="text-xs leading-relaxed text-ui-quiet">
            Raw position comes from authenticated GNSS telemetry. A confident,
            current-version route match controls the displayed marker; uncertain
            or rerouting states fall back to the raw fix. Stop progress remains
            independent of route geometry changes.
          </p>
          <button type="button" onClick={() => { onClose(); onOpenChat(); }}
            className="h-11 shrink-0 flex items-center justify-center gap-1.5 rounded-xl bg-ui-soft text-xs font-bold text-ui-ink hover:bg-ui-hover transition-colors">
            <MessageCircle className="size-3.5" aria-hidden="true" /> Open chat
          </button>
          <div data-testid="live-details-destructive-actions" className="flex flex-col gap-4 border-t border-ui-line pt-4">
          <button disabled={!entry.sessionId} title={entry.sessionId ? undefined : "Messages are available after service starts"} onClick={() => setShowWipeConfirm(true)} className="h-11 shrink-0 flex items-center justify-center gap-1.5 rounded-xl border border-ui-warning/30 bg-ui-warning/10 text-ui-warning text-xs font-bold hover:bg-ui-warning/20 transition-colors">
            <MessageCircle className="w-3.5 h-3.5" /> Clear Messages
          </button>
          {onEndRide && (
            <button type="button" onClick={() => { onClose(); onEndRide(); }}
              className="h-11 shrink-0 flex items-center justify-center gap-1.5 rounded-xl border border-ui-danger/25 bg-ui-danger/10 text-xs font-bold text-ui-danger hover:bg-ui-danger/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-danger">
              <X className="size-4" aria-hidden="true" /> End ride early
            </button>
          )}
          </div>
        </div>
      </div>

      <ConfirmModal
        isOpen={showWipeConfirm}
        title="Clear Messages?"
        description={`Clear all shift messages for ${label.full}?`}
        confirmText="Clear Messages"
        cancelText="Cancel"
        variant="danger"
        loading={isWiping}
        onConfirm={confirmWipeMessages}
        onCancel={() => setShowWipeConfirm(false)}
      />
    </div>
  );
}

/* â”€â”€ Live bus map marker â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
function BusMarker({
  entry,
  label,
  reconnecting,
  onClick,
}: {
  entry: ActiveBusEntry;
  label: BusLabel;
  reconnecting: boolean;
  onClick: (position: { lat: number; lng: number }) => void;
}) {
  const ts = reconnecting ? RECONNECTING : servicePresentation(entry);
  const paused = isServicePaused(entry);
  const markerColor = reconnecting ? "#FB923C"
    : rideServiceState(entry) === "in_service" && !paused
      ? entry.motionState === "moving" ? "#34D399" : "#FBBF24"
      : paused || devicePresence(entry) !== "online" || entry.motionState === "uncertain" ? "#FB923C" : "#94949C";

  const markerSelection = useLiveBusMarkerPosition(entry);
  const markerPoint = useSmoothPosition(markerSelection.position);
  useTelemetryRenderTrace(entry, "admin", markerPoint !== null, { position: markerPoint, selection: markerSelection });

  const [displayHeading, setDisplayHeading] = useState(() =>
    normalizeHeading(entry.heading),
  );
  const displayHeadingRef = useRef(displayHeading);
  useEffect(() => {
    if (entry.motionState !== "moving" || (entry.speed ?? 0) < 3 || entry.deviceState !== "online") return;
    const nextHeading = unwrapHeading(entry.heading, displayHeadingRef.current);
    displayHeadingRef.current = nextHeading;
    setDisplayHeading(nextHeading);
  }, [entry.heading, entry.motionState, entry.speed, entry.deviceState]);

  if (!markerPoint) return null;
  return (
    <AdvancedMarker position={markerPoint} anchorLeft="-50%" anchorTop="-50%" onClick={() => onClick(markerPoint)}>
      <div
        style={{ position: "relative", width: 36, height: 36, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}
        title={`${label.full} — ${ts.label}${markerSelection.decision === "match_pending" ? " — updating route position" : markerSelection.uncertain ? " — approximate GNSS position" : ""}`}
      >
        <div style={{
          width: 36, height: 36, borderRadius: 18,
          background: markerColor,
          border: "3px solid var(--surface-1)",
          borderStyle: markerSelection.uncertain ? "dashed" : "solid",
          display: "flex", alignItems: "center", justifyContent: "center",
          boxShadow: `0 0 0 2px ${markerColor}40, 0 4px 12px rgba(0,0,0,0.5)`,
        }}>
          <Navigation2
            style={{
              width: 16,
              height: 16,
              color: "#09090b",
              transform: `rotate(${displayHeading}deg)`,
              transformOrigin: "center",
              transition: "transform 250ms ease-out",
              willChange: "transform",
            }}
          />
        </div>
        <div style={{
          position: "absolute", top: 40, left: "50%", transform: "translateX(-50%)", padding: "2px 6px", borderRadius: 5,
          background: "var(--surface-1)", border: "1px solid var(--border-subtle)",
          color: "var(--text-primary)", fontSize: 12, whiteSpace: "nowrap", fontWeight: 700,
          letterSpacing: "0.08em", maxWidth: "10rem", overflow: "hidden", textOverflow: "ellipsis",
        }}>{label.short}</div>
      </div>
    </AdvancedMarker>
  );
}

/* â”€â”€ Fleet card â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
function FleetCard({
  entry, buses, routes, drivers,
  onSelect, selected, onChangeDelay, delayPending,
  onOpenChat, chatUserId, chatShownSessionId, liveDataUnavailable,
  onEndRide, reconnecting,
}: {
  entry: ActiveBusEntry;
  buses: ReturnType<typeof useBuses>["buses"];
  routes: ReturnType<typeof useRoutes>["routes"];
  drivers: ReturnType<typeof useDrivers>["drivers"];
  onSelect: () => void;
  selected: boolean;
  onChangeDelay: (entry: ActiveBusEntry, delta: number) => void;
  delayPending: boolean;
  onOpenChat: (entry: ActiveBusEntry) => void;
  /** The signed-in administrator; empty until known. */
  chatUserId: string;
  /** The ride whose chat is on screen, if any. */
  chatShownSessionId: string | undefined;
  /** Live data is out, so a card without a ride may still have one. */
  liveDataUnavailable: boolean;
  onEndRide: (entry: ActiveBusEntry) => void;
  reconnecting: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const label = busLabel(entry.busId, buses);
  const route = routes.find(r => r.id === entry.routeId);
  const directionState = normalizeRideDirection(entry.direction);
  const directedRoute = routeInRideDirectionState(route, directionState);
  const driver = drivers.find(d => d.id === entry.driverId);
  const ts = reconnecting ? RECONNECTING : servicePresentation(entry);
  const ms = MOTION_STATE[entry.motionState ?? "uncertain"] ?? MOTION_STATE.uncertain;
  const stopCount = directedRoute?.stops?.length ?? 0;
  const nextStopIndex = isActiveService(entry)
    ? publishedStopIndex(entry.currentStopIndex, stopCount) : undefined;
  const nextStop = nextStopIndex !== undefined ? directedRoute?.stops[nextStopIndex] : undefined;
  const followingStop = nextStopIndex !== undefined ? directedRoute?.stops[nextStopIndex + 1] : undefined;
  const serviceState = rideServiceState(entry);
  const chatSessionId = passengerRideSessionId(entry);
  const chatUnread = useRideChatUnread(chatSessionId ?? "", chatUserId, Boolean(chatSessionId) && chatSessionId === chatShownSessionId, "admin");
  const chatUnreadLabel = chatUnread > 9 ? "9+" : String(chatUnread);
  const chatState = chatSessionId ? (chatUnread > 0 ? `${chatUnreadLabel} new message${chatUnread === 1 ? "" : "s"}` : "")
    : liveDataUnavailable ? "live data unavailable"
    : rideServiceState(entry) === "direction_pending" ? "ride starting" : "no ride running";
  const locationDelayed = reconnecting || entry.deviceState === "offline" || isLiveBusSignalLost(liveBusFreshnessTimestamp(entry));
  // An offline bus keeps its last reported location; its last motion is not live,
  // and neither is a held bus's while live data reconnects.
  const offline = reconnecting || devicePresence(entry) !== "online";
  // The ride's own session identity is authoritative for an admin stop; a
  // projection missing its driver must not hide the recovery action.
  const canEndRide = Boolean(
    entry.sessionId && entry.routeId &&
    (serviceState === "direction_pending" ||
      serviceState === "pre_departure" ||
      serviceState === "in_service"),
  );

  return (
    <>
      {detailsOpen && (
        <LiveDetailsDrawer
          entry={entry}
          label={label}
          routeName={route?.name ?? entry.routeId ?? "—"}
          routeStops={route?.stops ?? []}
          nextStopIndex={nextStopIndex}
          reconnecting={reconnecting}
          onClose={() => setDetailsOpen(false)}
          onOpenChat={() => onOpenChat(entry)}
          onEndRide={canEndRide ? () => onEndRide(entry) : undefined}
        />
      )}
      <div
        data-fleet-card
        className={`shrink-0 border rounded-xl overflow-hidden transition-all ${
          selected ? "border-brand-accent/40 bg-brand-accent/5" : "border-ui-line bg-ui-paper hover:border-ui-line"
        }`}
      >
        <div className="w-full p-3 flex items-center gap-1">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={`fleet-details-${entry.busId}-${entry.routeId ?? "route"}`}
            onClick={() => { setExpanded(o => !o); onSelect(); }}
            className="min-w-0 flex-1 flex items-center gap-3 text-left rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-brand-accent/50"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${ts.bg}`}>
              <span className={`w-2 h-2 rounded-full ${ts.dot} ${entry.motionState === "moving" && !offline ? "animate-pulse" : ""}`} />
            </div>
            <div className="flex-1 min-w-0">
              {/* The ID wraps to its own line before the name is cut short. */}
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                <p className="font-semibold text-ui-ink text-sm truncate">{label.short}</p>
                {label.short !== entry.busId && <span className="shrink-0 text-xs font-semibold text-ui-muted">· {entry.busId}</span>}
              </div>
              <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                <span className={`text-xs font-bold uppercase tracking-wider ${ts.color}`}>{ts.label}</span>
                {locationDelayed && <span className="text-xs font-semibold text-ui-warning">{reconnecting ? `Last update ${timeSince(liveBusFreshnessTimestamp(entry))}` : offline ? `Last seen ${timeSince(liveBusFreshnessTimestamp(entry))}` : "Live location updates delayed"}</span>}
                {!offline && <span className={`text-xs font-semibold ${ms.color}`}>{ms.label}</span>}
                {entry.speed != null && !offline && <span className="text-xs text-ui-quiet tabular-nums">{Math.round(entry.speed)} km/h</span>}
                {(entry.delayMinutes ?? 0) > 0 && (
                  <span className="text-xs text-ui-warning font-bold">+{entry.delayMinutes}m delay</span>
                )}
              </div>
            </div>
            {expanded ? <ChevronUp className="w-3.5 h-3.5 text-ui-quiet" /> : <ChevronDown className="w-3.5 h-3.5 text-ui-quiet" />}
          </button>
          <button
            type="button"
            onClick={() => setDetailsOpen(true)}
            className="size-11 shrink-0 rounded-lg bg-ui-soft flex items-center justify-center hover:bg-brand-accent/20 hover:text-brand-accent transition-colors"
            title="Live details"
            aria-label={`Open live details for ${label.full}`}
          >
            <Eye className="w-3.5 h-3.5 text-ui-muted" />
          </button>
          {/* On every bus, always: without a ride it says so instead of being missing. */}
          <button
            type="button"
            disabled={!chatUserId}
            onClick={() => onOpenChat(entry)}
            className={`flex h-11 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-bold transition-colors disabled:opacity-40 ${chatSessionId
              ? "bg-brand-accent text-ui-on-accent hover:bg-brand-accent/85"
              : "bg-ui-soft text-ui-ink hover:bg-brand-accent/20 hover:text-brand-accent"}`}
            title={chatState ? `Open live chat: ${chatState}` : "Open live chat"}
            aria-label={`Open live chat for ${label.full}${chatState && `, ${chatState}`}`}
          >
            <MessageCircle className="size-3.5" aria-hidden="true" />
            Chat
            {chatUnread > 0 && (
              <span className="min-w-5 rounded-full bg-ui-on-accent px-1.5 text-center leading-5 tabular-nums text-brand-accent">{chatUnreadLabel}</span>
            )}
          </button>
        </div>

        {expanded && (
          <div id={`fleet-details-${entry.busId}-${entry.routeId ?? "route"}`} className="border-t border-ui-line p-3 flex flex-col gap-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {[
                { label: "Speed", value: entry.speed != null ? `${Math.round(entry.speed)} km/h` : "—" },
                { label: "Heading", value: headingLabel(entry.heading) },
                { label: "Last Update", value: timeSince(liveBusFreshnessTimestamp(entry)) },
                { label: "Next stop", value: nextStopIndex !== undefined ? `${nextStopIndex + 1}/${stopCount}` : "—" },
              ].map(({ label, value }) => (
                <div key={label} className="bg-ui-paper border border-ui-line rounded-lg p-2 flex flex-col gap-0.5">
                  <span className="text-xs font-bold uppercase tracking-wider text-ui-quiet">{label}</span>
                  <span className="text-xs font-semibold text-ui-ink tabular-nums">{value}</span>
                </div>
              ))}
            </div>
            {nextStopIndex !== undefined && rideServiceState(entry) === "in_service" && (
              <div>
                <div className="flex justify-between mb-1">
                  <span className="text-xs font-bold uppercase tracking-wider text-ui-quiet">Route Progress</span>
                  <span className="text-xs text-ui-quiet tabular-nums">{nextStopIndex}/{stopCount} passed</span>
                </div>
                <div className="h-1 bg-ui-soft rounded-full">
                  <div className="h-full bg-ui-success rounded-full transition-all" style={{ width: `${Math.round((nextStopIndex / stopCount) * 100)}%` }} />
                </div>
                <div className="grid grid-cols-2 gap-2 mt-2">
                  {nextStop && (
                    <div>
                      <span className="text-xs text-ui-quiet uppercase font-bold">Next Stop</span>
                      <p className="text-xs font-semibold text-ui-ink truncate">{nextStop.name}</p>
                    </div>
                  )}
                  {followingStop && (
                    <div>
                      <span className="text-xs text-ui-quiet uppercase font-bold">Following Stop</span>
                      <p className="text-xs font-semibold text-ui-muted truncate">{followingStop.name}</p>
                    </div>
                  )}
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2 pt-1 border-t border-ui-line">
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-ui-quiet">Driver</span>
                <p className="text-xs font-semibold text-ui-ink truncate">{driver?.name ?? entry.driverId ?? "—"}</p>
              </div>
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-ui-quiet">Route</span>
                <p className="text-xs font-semibold text-ui-ink truncate">{route?.name ?? entry.routeId ?? "—"}</p>
                {route && isRideDirection(entry.direction) ? (
                  <p className="text-xs text-ui-quiet">
                    {directionLabelState(directionState, route.stops)}
                  </p>
                ) : route ? (
                  <p className="text-xs text-ui-warning">Direction pending</p>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-ui-line pt-3">
              <span className="mr-1 text-xs font-semibold text-ui-muted">
                Delay: {Math.max(0, Number(entry.delayMinutes ?? 0))} min
              </span>
              {[-2, -1, 1, 2].map((delta) => (
                <button
                  key={delta}
                  type="button"
                  disabled={
                    delayPending ||
                    !isLiveService(entry) ||
                    !entry.routeId ||
                    !entry.driverId
                  }
                  onClick={() => onChangeDelay(entry, delta)}
                  className="min-h-11 min-w-11 rounded-lg border border-ui-line bg-ui-soft px-2 text-xs font-bold text-ui-ink disabled:opacity-40"
                  aria-label={`${delta > 0 ? "Increase" : "Decrease"} delay by ${minutesText(Math.abs(delta))} for ${label.full}`}
                >
                  {delta > 0 ? `+${delta}` : delta}
                </button>
              ))}
            </div>
            {canEndRide && (
              <div className="flex flex-wrap gap-2 border-t border-ui-line pt-3">
                <button
                  type="button"
                  onClick={() => onEndRide(entry)}
                  className="flex min-h-11 shrink-0 items-center gap-2 rounded-xl border border-ui-danger/25 bg-ui-danger/10 px-3 text-xs font-bold text-ui-danger hover:bg-ui-danger/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-danger"
                >
                  <X className="size-4" aria-hidden="true" />
                  End ride early
                </button>
              </div>
            )}
            {isActiveService(entry) && isServicePaused(entry) && (
              <p className="text-xs text-ui-warning">Delay returns when the receiver reports again.</p>
            )}
            {hasValidBusCoordinates(entry.lat, entry.lng) && (
              <p className="text-xs text-ui-quiet tabular-nums">
                {entry.lat!.toFixed(5)}, {entry.lng!.toFixed(5)}
                {entry.lastKnownLocationAt !== undefined && ` · last known ${timeSince(entry.lastKnownLocationAt)}`}
              </p>
            )}
          </div>
        )}
      </div>
    </>
  );
}

/* â”€â”€ Main Dashboard â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
export default function DashboardPanel() {
  const { user } = useAuth();
  const { failure: liveReadFailure, onReadError: onLiveReadError, onReadRecovered: onLiveReadRecovered } = useLiveReadFailure();
  const liveReadFailed = liveReadFailure !== null;
  const {
    isConnected,
    isResuming,
    isLoading = false,
    isReconnecting = false,
    connectionGeneration,
    resumeGeneration,
    markSnapshotReceived,
  } = useRTDBResume();
  const liveFleet = useActiveBuses({
    connectionGeneration,
    resumeGeneration,
    markSnapshotReceived,
    onReadError: onLiveReadError,
    onReadRecovered: onLiveReadRecovered,
  });
  const { busLocations, error: busLocationsError, retry: retryBusLocations } = useBusLocations();
  const { buses, loading: busesLoading, error: busesError, retry: retryBuses } = useBuses();
  // Only registered buses fall back to their last fix (NEW-7). None do until
  // the registry loads; a registry that cannot be read hides none.
  const registeredBusIds = useMemo(
    () => busesError ? null : new Set(busesLoading ? [] : buses.map(bus => bus.id)),
    [buses, busesLoading, busesError],
  );
  const activeEntries = useMemo(
    () => withLastKnownLocations(liveFleet, busLocations, registeredBusIds),
    [liveFleet, busLocations, registeredBusIds],
  );
  // Until a snapshot arrives after a reconnect, the live entries are the fleet
  // held from before the drop; nothing about them is current.
  const heldKeys = useMemo(
    () => new Set(isResuming ? liveFleet.map(fleetEntryKey) : []),
    [isResuming, liveFleet],
  );
  const { drivers, error: driversError, retry: retryDrivers, loading: driversLoading } = useDrivers();
  const { routes, error: routesError, retry: retryRoutes } = useRoutes();
  // One bus can have a record per route, so a card is selected by bus and route.
  const [selectedEntry, setSelectedEntry] = useState<{ busId: string; routeId?: string } | null>(null);
  const [mapCenter, setMapCenter] = useState<{ lat: number; lng: number } | null>(null);
  const [, setFreshnessNow] = useState(() => serverNow());
  const [armStatus, setArmStatus] = useState("");
  const [resumePending, setResumePending] = useState(false);
  const resumeInFlight = useRef(false);
  const resumeKeys = useRef(new Map<string, string>());
  // Per ride: one bus finishing must not unlock another bus's in-flight change.
  const [delayPending, setDelayPending] = useState<ReadonlySet<string>>(() => new Set());
  const [chatEntry, setChatEntry] = useState<ActiveBusEntry | null>(null);
  /** Ride the open chat found in the saved rides while the live map names none. */
  const [chatOpenRideId, setChatOpenRideId] = useState<string | undefined>();
  const [endRideEntry, setEndRideEntry] = useState<ActiveBusEntry | null>(null);
  const [endRidePending, setEndRidePending] = useState(false);
  const endRideInFlightRef = useRef(false);

  useEffect(() => {
    const interval = window.setInterval(() => setFreshnessNow(serverNow()), 15_000);
    return () => window.clearInterval(interval);
  }, []);

  // â”€â”€ Traffic layer rendered imperatively â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const liveEntries = activeEntries.filter(entry => entry.deviceState === "online" && !isLiveBusSignalLost(liveBusFreshnessTimestamp(entry)));
  const inService = countActiveServices(liveEntries, "in_service");
  const awaitingStart = countActiveServices(liveEntries, "pre_departure");
  const directionPending = new Set(
    liveEntries
      .filter((entry) => rideServiceState(entry) === "direction_pending")
      .map((entry) => entry.sessionId)
      .filter((sessionId): sessionId is string => Boolean(sessionId)),
  ).size;
  const devicesOnline = activeEntries.filter(
    (entry) => devicePresence(entry) === "online",
  ).length;
  const unavailableDevices = activeEntries.filter(
    (entry) => devicePresence(entry) !== "online",
  ).length;
  const activeServices = countActiveServices(liveEntries);

  const handleSelectBus = useCallback((
    entry: ActiveBusEntry,
    displayedPosition?: { lat: number; lng: number },
  ) => {
    setSelectedEntry(prev => prev?.busId === entry.busId && prev.routeId === entry.routeId
      ? null : { busId: entry.busId, routeId: entry.routeId });
    const markerPoint = displayedPosition ?? (
      hasValidBusCoordinates(entry.lat, entry.lng)
        ? { lat: entry.lat as number, lng: entry.lng as number }
        : null
    );
    if (markerPoint) setMapCenter(markerPoint);
  }, []);

  const resumeAutomaticService = async (entry: ActiveBusEntry) => {
    if (resumeInFlight.current || !entry.routeId) return;
    if (driversLoading) { setArmStatus("Operators are still loading. Try again in a moment."); return; }
    if (driversError) { setArmStatus(driversError); return; }
    const operators = drivers.filter(driver => driver.assignedBusId === entry.busId);
    if (operators.length !== 1) { setArmStatus("Assign exactly one operator before resuming tracking."); return; }
    resumeInFlight.current = true;
    setResumePending(true);
    const identity = JSON.stringify([operators[0].id, entry.busId, entry.routeId]);
    const key = resumeKeys.current.get(identity) ?? crypto.randomUUID();
    resumeKeys.current.set(identity, key);
    try {
      await requestAdmin("/api/v2/ride-sessions", { method: "POST", headers: { "Idempotency-Key": key },
        body: JSON.stringify({ driverId: operators[0].id, busId: entry.busId, routeId: entry.routeId }),
        validateResponse: value => isApiRecord(value) && typeof value.sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value.sessionId),
      });
      resumeKeys.current.delete(identity);
      setArmStatus(`Automatic tracking resumed for ${busLabel(entry.busId, buses).full}.`);
    } catch (error) { setArmStatus(errorMessage(error)); }
    finally { resumeInFlight.current = false; setResumePending(false); }
  };

  const changeDelay = async (entry: ActiveBusEntry, delta: number) => {
    if (!entry.routeId || !entry.driverId) return;
    const operationId = `${entry.busId}_${entry.routeId}`;
    const delayMinutes = Math.max(0, Number(entry.delayMinutes ?? 0) + delta);
    setDelayPending(current => new Set(current).add(operationId));
    setArmStatus("");
    try {
      await requestAdmin<{ delayMinutes: number }>("/api/shifts/delay", {
        validateResponse: value => acknowledgedField(value, "saved") && isApiRecord(value) && value.delayMinutes === delayMinutes,
        method: "PATCH",
        body: JSON.stringify({
          busId: entry.busId,
          routeId: entry.routeId,
          driverId: entry.driverId,
          delayMinutes,
        }),
      });
      setArmStatus(`Delay updated to ${minutesText(delayMinutes)} for ${busLabel(entry.busId, buses).full}.`);
    } catch (error) {
      setArmStatus(errorMessage(error));
    } finally {
      setDelayPending(current => {
        const next = new Set(current);
        next.delete(operationId);
        return next;
      });
    }
  };

  const endRideEarly = async () => {
    const entry = endRideEntry;
    // State updates are batched; a ref closes the same-task double-click gap.
    if (endRideInFlightRef.current || !entry?.sessionId || !entry.routeId) return;
    endRideInFlightRef.current = true;
    setEndRidePending(true);
    setArmStatus("");
    try {
      const result = await requestAdmin<{ alreadyCompleted?: boolean }>("/api/shifts/stop", {
        validateResponse: value => acknowledgedField(value, "stopped"),
        method: "POST",
        body: JSON.stringify({
          busId: entry.busId,
          routeId: entry.routeId,
          ...(entry.driverId ? { driverId: entry.driverId } : {}),
          sessionId: entry.sessionId,
        }),
      });
      setArmStatus(result?.alreadyCompleted === true
        ? `Ride ${entry.sessionId} had already completed at its terminal; it was not interrupted.`
        : `Ride ${entry.sessionId} ended early and was saved to history.`);
      setEndRideEntry(null);
    } catch (error) {
      // Close the confirmation so the reason in the sidebar is visible.
      setEndRideEntry(null);
      setArmStatus(errorMessage(error));
    } finally {
      endRideInFlightRef.current = false;
      setEndRidePending(false);
    }
  };

  // The End ride confirm keeps the clicked ride's identity, but closes once that
  // exact ride is no longer endable (completed, or replaced by a new session),
  // so confirming can never act on, or report about, a ride that has gone.
  const endRideStillEndable = !endRideEntry || endRidePending || isResuming || liveReadFailed ||
    activeEntries.some(entry => entry.busId === endRideEntry.busId && entry.routeId === endRideEntry.routeId &&
      entry.sessionId === endRideEntry.sessionId && ["direction_pending", "pre_departure", "in_service"].includes(rideServiceState(entry)));
  if (endRideEntry && !endRideStillEndable) {
    setEndRideEntry(null);
    setArmStatus(`Ride ${endRideEntry.sessionId} already ended; nothing was interrupted.`);
  }

  // Follow the open chat's ride live; the clicked entry is only a snapshot.
  const chatBoundSessionId = passengerRideSessionId(chatEntry);
  const chatBusEntries = chatEntry ? activeEntries.filter(entry => entry.busId === chatEntry.busId) : [];
  const chatRouteEntry = chatBusEntries.find(entry => entry.routeId === chatEntry?.routeId);
  // A chat waiting for a ride takes the bus's next one, on whichever route it runs.
  const liveChatEntry = chatBoundSessionId ? chatRouteEntry
    : chatBusEntries.find(entry => passengerRideSessionId(entry)) ?? chatRouteEntry ?? chatBusEntries[0];
  // While live data is unavailable a missing receiver is unknown, not gone, so
  // the chat stays on its last snapshot instead of closing for good.
  const liveDataUnavailable = isResuming || liveReadFailed;
  // A denied read never delivers a snapshot, so isResuming alone would claim a
  // reconnect forever; say which problem it is.
  const liveStatus = liveDataStatus({ isConnected, isResuming, isLoading, isReconnecting, readFailure: liveReadFailure });
  const liveReconnecting = liveStatus === "connecting";
  const liveAccessDenied = liveStatus === "access_denied";
  // A first load, or a reconnect still inside its grace, is not an outage yet (#680, NEW-6).
  const liveLoading = liveStatus === "loading" || liveStatus === "reconnect_grace";
  // One label for the status pill and the empty fleet list while live data is out.
  const liveUnavailableLabel = liveAccessDenied ? "Live data access denied"
    : liveStatus === "loading" ? "Loading live data..."
    : liveStatus === "reconnect_grace" ? "Reconnecting to live data..."
    : isResuming ? "Live data unavailable" : null;
  // During an outage a bus is rebuilt from its saved location, which names no ride.
  const chatReceiver = liveDataUnavailable && chatBoundSessionId ? chatEntry ?? undefined
    : liveChatEntry ?? (liveDataUnavailable ? chatEntry ?? undefined : undefined);
  // The chat follows the open ride through a tracker outage. One whose ride ended
  // or was replaced ends instead of reopening later over whatever the admin is doing.
  const chatSessionId = passengerRideSessionId(chatReceiver);
  // The live map wins; without its record, the saved rides can still name an open ride.
  const liveChatSessionId = chatSessionId ?? chatOpenRideId;
  const chatOpen = Boolean(chatReceiver && (liveDataUnavailable || !chatBoundSessionId || chatSessionId === chatBoundSessionId));
  if (chatEntry && !chatOpen) setChatEntry(null);
  // A chat opened before a ride belongs to the first ride armed after it.
  else if (chatEntry && !chatBoundSessionId && chatSessionId && liveChatEntry) setChatEntry(liveChatEntry);

  return (
    <div className="admin-live-ops relative flex h-full min-h-0 w-full flex-col overflow-hidden lg:flex-row">
      {/* â”€â”€ Map â”€â”€ */}
      <div className="flex-1 relative min-h-[300px] lg:min-h-0">
        <GoogleMap
          mapId={MAPS_MAP_ID}
          reuseMaps
          defaultCenter={DEFAULT_CENTER}
          defaultZoom={12}
          style={{ width: "100%", height: "100%" }}
          {...MAP_OPTIONS}
        >
          <TrafficLayer />
          <MapCenter center={mapCenter} />
          {/* Live Ops shows buses only; route lines belong to the route editor. */}
          {activeEntries.map(entry => (
            <BusMarker
              key={`${entry.busId}_${entry.routeId}`}
              entry={entry}
              label={busLabel(entry.busId, buses)}
              reconnecting={heldKeys.has(fleetEntryKey(entry))}
              onClick={(position) => handleSelectBus(entry, position)}
            />
          ))}
        </GoogleMap>

        {/* Map overlay stats */}
        <div className="absolute top-3 left-3 right-3 flex flex-col items-start gap-2 pointer-events-none">
          {liveReadFailure && (
            <div className="pointer-events-auto w-full max-w-lg rounded-xl border border-ui-warning/20 bg-ui-paper px-3 py-2 text-xs text-ui-warning shadow-lg" role="alert">
              {adminLiveReadFailureMessage(liveReadFailure)}
            </div>
          )}
          {(busesError || routesError || driversError || busLocationsError) && (
            <div
              className="pointer-events-auto flex w-full max-w-lg items-start gap-2 rounded-xl border border-ui-danger/20 bg-ui-paper px-3 py-2 text-xs text-ui-danger shadow-lg"
              role="alert"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span className="flex-1">{busesError || routesError || driversError
                ? `Fleet metadata is unavailable. ${busesError || routesError || driversError}`
                : `Last known locations of offline buses are unavailable. ${busLocationsError}`}</span>
              <button
                type="button"
                onClick={() => {
                  if (busesError) retryBuses();
                  if (routesError) retryRoutes();
            if (driversError) retryDrivers();
                  if (busLocationsError) retryBusLocations();
                }}
                className="rounded-md bg-ui-hover px-2 py-1 font-semibold text-ui-ink"
              >
                Retry
              </button>
            </div>
          )}
          {liveReconnecting && (
            <div
              className="flex items-center gap-2 rounded-xl border border-ui-warning/20 bg-ui-paper px-3 py-2 text-xs font-semibold text-ui-warning shadow-lg"
              role="status"
              aria-live="polite"
            >
              <WifiOff className="size-4 shrink-0" aria-hidden="true" />
              <span>Offline / reconnecting to live data...</span>
            </div>
          )}
          <div className="flex items-center gap-2 bg-ui-paper backdrop-blur-sm border border-ui-line rounded-xl px-3 py-2">
            <span className={`w-2 h-2 rounded-full ${!isResuming && devicesOnline > 0 ? "bg-ui-success animate-pulse" : "bg-ui-hover"}`} />
            <span className="text-xs font-bold uppercase tracking-widest text-ui-muted">
              {liveUnavailableLabel ?? `${devicesOnline} device${devicesOnline === 1 ? "" : "s"} online · ${activeServices} service${activeServices === 1 ? "" : "s"}`}
            </span>
          </div>
        </div>
      </div>

      {/* â”€â”€ Sidebar â”€â”€ */}
      <div className="flex max-h-[55%] min-h-0 w-full shrink-0 flex-col overflow-y-auto overscroll-contain border-t border-ui-line lg:max-h-none lg:w-[360px] lg:overflow-hidden lg:border-l lg:border-t-0">
        <section className="shrink-0 border-b border-ui-line p-4">
          <h2 className="text-sm font-bold text-ui-ink">Automatic service</h2>
          <p className="mt-2 text-pretty text-xs text-ui-muted">Services start automatically when an assigned receiver sends a fresh, reliable GPS fix. Direction resolves at an endpoint or after a qualified departure.</p>
          <p className="mt-2 text-pretty text-xs text-ui-quiet">An offline session is retained for recovery. Movement, stop arrivals and return services follow GNSS evidence.</p>
          {activeEntries.filter(entry => (entry.automaticServicePaused || entry.automaticServiceState === "paused") && devicePresence(entry) === "online").map(entry => <button key={`${entry.busId}_${entry.routeId}`} type="button"
            aria-label={`Resume automatic tracking for ${busLabel(entry.busId, buses).full}`} disabled={resumePending}
            onClick={() => void resumeAutomaticService(entry)}
            className="mt-3 rounded-lg bg-brand-accent px-3 py-2 text-xs font-semibold text-ui-on-accent disabled:opacity-50">Resume tracking · {busLabel(entry.busId, buses).full}</button>)}
          {armStatus && <p className="mt-2 text-xs text-ui-muted" role="status">{armStatus}</p>}
        </section>
        {/* Stats row */}
        <div className="grid grid-cols-5 border-b border-ui-line shrink-0">
          {[
            { label: "In Service", value: inService,  color: "text-ui-success", Icon: Activity },
            { label: "Awaiting Start", value: awaitingStart, color: "text-ui-muted", Icon: Clock },
            { label: "Direction Pending", value: directionPending, color: "text-ui-warning", Icon: TrendingUp },
            { label: "Devices Online", value: devicesOnline, color: "text-brand-accent", Icon: Wifi },
            { label: "Offline / Unknown", value: unavailableDevices, color: "text-ui-warning", Icon: AlertTriangle },
          ].map(({ label, value, color, Icon }) => (
            <div key={label} className="flex min-w-0 flex-col items-center justify-center gap-0.5 px-1.5 py-3 border-r border-ui-line last:border-0">
              <Icon className={`w-3 h-3 shrink-0 ${color}`} />
              {/* Unknown, not zero, until live data is back. */}
              <span className={`text-lg font-bold tabular-nums ${color}`}>{isResuming ? "—" : value}</span>
              {/* Five cells share the 360 px sidebar (72 px each): uppercase "DIRECTION" alone is
                  wider than a padded cell, so these labels keep their written case. */}
              <span className="max-w-full break-words text-center text-xs font-bold leading-tight text-ui-quiet">{label}</span>
            </div>
          ))}
        </div>

        {/* Fleet list */}
        <div className="flex shrink-0 flex-col gap-2 p-3 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain">
          <p className="text-xs font-bold uppercase tracking-[0.25em] text-ui-quiet px-1">Live Fleet</p>
          {activeEntries.length === 0 ? (
            <div className={`flex flex-col items-center justify-center py-16 text-center gap-2 ${liveUnavailableLabel && !liveLoading ? "text-ui-warning" : "text-ui-quiet"}`}>
              {liveAccessDenied ? <AlertTriangle className="w-8 h-8" aria-hidden="true" /> : liveLoading ? <Wifi className="w-8 h-8" aria-hidden="true" /> : isResuming ? <WifiOff className="w-8 h-8" /> : <Wifi className="w-8 h-8" />}
              <p className="text-xs font-semibold uppercase tracking-widest">
                {liveUnavailableLabel ?? "No buses active"}
              </p>
            </div>
          ) : (
            activeEntries.map(entry => (
              <FleetCard
                key={`${entry.busId}_${entry.routeId}`}
                entry={entry}
                buses={buses}
                routes={routes}
                drivers={drivers}
                selected={selectedEntry?.busId === entry.busId && selectedEntry.routeId === entry.routeId}
                onSelect={() => handleSelectBus(entry)}
                onChangeDelay={(ride, delta) => void changeDelay(ride, delta)}
                delayPending={delayPending.has(`${entry.busId}_${entry.routeId}`)}
                onOpenChat={setChatEntry}
                chatUserId={user?.uid ?? ""}
                chatShownSessionId={chatOpen ? liveChatSessionId : undefined}
                liveDataUnavailable={liveDataUnavailable}
                onEndRide={setEndRideEntry}
                reconnecting={heldKeys.has(fleetEntryKey(entry))}
              />
            ))
          )}
        </div>
      </div>
      {chatReceiver && chatOpen && user?.uid && (
        <div className="fixed inset-0 z-[250] bg-black/70 pt-10 sm:p-10">
          <div className="mx-auto h-full max-w-2xl">
            {/* One place for the live chat, keyed by ride: a half-typed message stays when the
                ride's live record arrives after the saved rides already named it. */}
            {!chatSessionId && (
              <LastRideChat busId={chatReceiver.busId} busName={busLabel(chatReceiver.busId, buses).full} routes={routes}
                rideStarting={rideServiceState(chatReceiver) === "direction_pending"} liveDataUnavailable={liveDataUnavailable}
                onOpenRide={setChatOpenRideId} onClose={() => setChatEntry(null)} />
            )}
            {liveChatSessionId && (
              <MessagingPanel
                key={liveChatSessionId}
                sessionId={liveChatSessionId}
                busName={busLabel(chatReceiver.busId, buses).full}
                currentUserRole="admin"
                currentUserId={user.uid}
                isOverlay
                onClose={() => setChatEntry(null)}
              />
            )}
          </div>
        </div>
      )}
      <ConfirmModal
        isOpen={Boolean(endRideEntry)}
        title="End ride early?"
        description={endRideEntry
          ? `End the ride of ${busLabel(endRideEntry.busId, buses).full} on ${routes.find(route => route.id === endRideEntry.routeId)?.name ?? endRideEntry.routeId ?? "its route"} now? Passengers stop seeing this ride, the partial ride is saved in History, and automatic tracking for this bus stays paused until it is back at its first stop, its next scheduled route starts, 12 hours pass, or you press Resume tracking.`
          : ""}
        confirmText="End ride"
        cancelText="Keep running"
        variant="warning"
        loading={endRidePending}
        onConfirm={() => void endRideEarly()}
        onCancel={() => setEndRideEntry(null)}
      />
    </div>
  );
}
