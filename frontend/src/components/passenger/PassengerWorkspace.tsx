"use client";

import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, useId, useSyncExternalStore, type CSSProperties } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "@/hooks/useAuth";
import { useRoutes } from "@/hooks/useRoutes";
import { usePassengerRouteConfig } from "@/hooks/usePassengerRouteConfig";
import { MapPinned, UserRound, Loader2, MessageCircle, ArrowLeft, Flag, WifiOff, AlertCircle, Info, Megaphone, ChevronUp } from "lucide-react";
import { isSimulatedRouteId, subscribeRouteBusChanges } from "@/lib/passengerLiveSource";
import { DEMO_ROUTE_ID, demoRoute, isDemoRideEnabled, isDemoRouteId, restartDemoRide } from "@/lib/demoRide";
import { chooseTourRide, isTourRouteId, startTourRide, TOUR_ROUTE_ID, tourRouteCandidates, type TourRide } from "@/lib/tourRide";
import { markTourSeen, shouldAutoStartTour } from "@/lib/firstRunTour";
import type { TourStepId } from "@/components/passenger/AppTour";
import type { BoardingAttempts, TripStops } from "@/components/passenger/PassengerBoardingView";
import { useLiveRouteCatalog } from "@/hooks/useLiveRouteCatalog";
import { getJoinedRideStatus } from "@/lib/joinedRideStatus";
import { completedWithoutTerminus } from "@/lib/rideCompletionReason";
import { clearJoinedRidePointer, readJoinedRidePointer, saveJoinedRidePointer } from "@/lib/joinedRidePointer";
import { getAuthVerificationGeneration } from "@/lib/authState";
import { browserStatusPollerEnv, FatalStatusError, JoinedRideStatusPoller } from "@/lib/joinedRideStatusPoller";
import { PASSENGER_BUS_START_TIME } from "@/config/passenger";
import { useSettings } from "@/hooks/useSettings";
import { formatNoBusesSubMessage, resolveNoBusesMessage } from "@/lib/serviceMessages";
import { isAuthoritativeLiveBusDelivery } from "@/lib/liveBusDelivery";
import {
  passengerLiveBuses,
  passengerLiveBusSelectionKey,
  passengerTripStates,
  type PassengerLiveBus,
} from "@/lib/passengerLiveBus";
import { serverNow } from "@/lib/serverClock";
import { isLiveBusTimestamp, SILENT_RIDE_RETENTION_MS } from "@/lib/liveBusFreshness";
import { useRTDBResume } from "@/hooks/useRTDBResume";
import { useRideChatUnread } from "@/hooks/useRideChatUnread";
import { isAutomaticServicePaused, isPassengerBusSelectable } from "@/lib/passengerAvailability";
import { describeLiveBusHealth, liveBusHealth } from "@/lib/liveBusHealth";
import {
  passengerNavClassName,
  passengerNavClearance,
  passengerNavFrameClassName,
  passengerPanelClassName,
  passengerPanelStyle,
  passengerTopSpacerStyle,
} from "./passengerFrame";
import {
  decideRideTracking,
  observeRide,
  postRideFeedbackPrompt,
  recordSuccessfulJoin,
  type RideEndOutcome,
  type RideIdentity,
  type TrackedRide,
} from "@/lib/rideFeedbackEligibility";
import {
  directionLabelState,
  normalizeRideDirection,
  routeInRideDirectionState,
  routeInRideDirection,
} from "@/lib/rideDirection";
import InAppSelect from "@/components/ui/InAppSelect";
import PassengerDate from "@/components/passenger/ui/PassengerDate";
import { useSheetSwipe } from "@/components/passenger/ui/useSheetSwipe";
import { devicePresence, openRideSessionId } from "@/lib/activeBusEntries";
import { stopEstimateContext, type PassengerStopEstimates } from "@/lib/passengerStopEstimates";
import { plannedEtaSpeedKmh, VehicleSpeedHistory } from "@/lib/vehicleEtaSpeed";
import { quickStopArrivals } from "@/lib/quickStopArrivals";
import { nextBoardingBarRide, type BoardingBarRide } from "@/lib/boardingBarRide";
import { publishedStopIndex } from "@/lib/publishedStopIndex";
import { isPermissionDeniedError, PASSENGER_LIVE_ACCESS_DENIED_MESSAGE } from "@/lib/liveDataErrors";
import {
  passengerBusAvailabilities,
  reuseUnchangedAvailabilities,
  type PassengerBusAvailability,
} from "@/lib/passengerBusAvailability";
import { isServiceEndedNoticeActive, serviceEndedMessage, type ServiceEndedNotice } from "@/lib/serviceEndedNotice";
import { rideEndEvidence, routeServiceContinues } from "@/lib/rideEndEvidence";

/** A ride whose end the passenger sees, with how it ended when that is known. */
type EndedRide = TrackedRide & { outcome?: RideEndOutcome };

const PassengerTrackingMap = dynamic(() => import("@/components/maps/PassengerTrackingMap"), {
  ssr: false,
  loading: () => <div className="h-full bg-[var(--surface-0)]" role="status" aria-label="Loading map" />,
});
const RouteCarousel = dynamic(() => import("@/components/passenger/ui/RouteCarousel"), { ssr: false });
const AccountTab = dynamic(() => import("@/components/passenger/AccountTab"), { ssr: false });
const RoutesTab = dynamic(() => import("@/components/passenger/RoutesTab"), { ssr: false });
const MessagingPanel = dynamic(() => import("@/components/shared/MessagingPanel"), { ssr: false });
const FeedbackModal = dynamic(() => import("@/components/shared/FeedbackModal"), { ssr: false });
const PassengerBoardingView = dynamic(() => import("@/components/passenger/PassengerBoardingView"), { ssr: false });
const AppTour = dynamic(() => import("@/components/passenger/AppTour"), { ssr: false });

type ViewState = "home" | "tracking" | "routes" | "profile";
type PassengerSection = Exclude<ViewState, "tracking">;

const POST_RIDE_FEEDBACK_DELAY_MS = 10_000;

type ActiveBusData = PassengerLiveBus;

type VisibleBusData = ActiveBusData | PassengerBusAvailability;

type ActiveSessionBusData = ActiveBusData & { sessionId: string };

function hasSessionId(bus: VisibleBusData): bus is ActiveSessionBusData {
  return typeof bus.sessionId === "string" && bus.sessionId.length > 0;
}

// Touch screens show Live routes as a sheet that rests low; pointer devices
// keep the centred panel. Matches the phone rules in app/passenger/theme.css.
const TOUCH_LAYOUT_QUERY = "not all and (any-pointer: fine)";
function subscribeTouchLayout(onChange: () => void) {
  const query = window.matchMedia?.(TOUCH_LAYOUT_QUERY);
  query?.addEventListener?.("change", onChange);
  return () => query?.removeEventListener?.("change", onChange);
}
const readTouchLayout = () => window.matchMedia?.(TOUCH_LAYOUT_QUERY)?.matches ?? false;
const readServerTouchLayout = () => false;
// The browser's own network state: a device that is offline before the first
// connection is told to check its connection rather than shown "Loading" (#678).
function subscribeBrowserOnline(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => { window.removeEventListener("online", onChange); window.removeEventListener("offline", onChange); };
}
const readBrowserOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
const readServerBrowserOnline = () => true;
/** The sheet's rise (theme.css: 0.45s); route taps wait it out. */
const HOME_SHEET_RISE_MS = 450;
/** Below this much hidden panel, lowering the sheet would hide nothing useful. */
const HOME_SHEET_MIN_HIDDEN_PX = 56;

const STATUS_RECOVERY_ERROR = "Your joined ride status could not be recovered. Retry to check its authoritative status.";

export default function PassengerWorkspace() {
  const {
    isConnected,
    isResuming,
    isReconnecting = false,
    resumeGeneration,
    connectionGeneration,
    markSnapshotReceived,
  } = useRTDBResume();
  const { user } = useAuth();
  const { settings, loading: settingsLoading } = useSettings();
  const [currentView, setCurrentView] = useState<ViewState>("home");
  // Profile mounts on first visit and then stays mounted (inert while hidden),
  // so leaving it neither blanks the fading view nor discards its local state.
  const [profileMounted, setProfileMounted] = useState(false);
  // The route schedule follows the same mount-once rule as Profile.
  const [routesMounted, setRoutesMounted] = useState(false);
  const [isMessagingOpen, setIsMessagingOpen] = useState(false);
  // On phones the Live routes sheet rests as a peek so the painting shows, and
  // rises when tapped. A passenger's own choice wins; until then it opens by
  // itself whenever it has something to say (see homeSheetOpen below).
  // Choosing a route leaves it raised for the way back.
  const [homeSheetChoice, setHomeSheetChoice] = useState<boolean | null>(null);
  const touchLayout = useSyncExternalStore(subscribeTouchLayout, readTouchLayout, readServerTouchLayout);
  const browserOnline = useSyncExternalStore(subscribeBrowserOnline, readBrowserOnline, readServerBrowserOnline);
  const homeHeading = useRef<HTMLDivElement>(null);
  const homePanel = useRef<HTMLDivElement>(null);
  // Peek = panel top to the end of the heading; panel = the raised height.
  const [homeSheetGeometry, setHomeSheetGeometry] = useState({ peek: 0, panel: 0 });
  // Transitions start only after the first measurement has painted, so a cold
  // load lands at the peek instead of sliding from the CSS fallback.
  const [homePeekReady, setHomePeekReady] = useState(false);
  // A second tap on a rising sheet must not open the route sliding under it.
  const homeSheetRising = useRef<number | null>(null);
  useEffect(() => () => { if (homeSheetRising.current !== null) window.clearTimeout(homeSheetRising.current); }, []);
  const homeRoutesId = useId();
  const showSection = useCallback((section: PassengerSection) => {
    setIsMessagingOpen(false);
    if (section === "routes") setRoutesMounted(true);
    if (section === "profile") setProfileMounted(true);
    setCurrentView(section);
  }, []);

  useEffect(() => {
    // Download the tracking map's code while the passenger picks a route, without
    // mounting it: Google Maps loads only when its APIProvider mounts. A lost
    // connection at the moment of Track then cannot fail the import and unmount
    // the workspace. A failed download here is retried by Track itself.
    void import("@/components/maps/PassengerTrackingMap").catch(() => {});
    // The stop picker's code too, so the first tap on a stop field opens it at once.
    void import("@/components/passenger/PassengerBoardingView").catch(() => {});
  }, []);

  useLayoutEffect(() => {
    // Measured before the first paint, and again whenever text size or the
    // window changes, so the peek always ends exactly below the heading.
    const heading = homeHeading.current;
    const panel = homePanel.current;
    if (!heading || !panel) return;
    const update = () => setHomeSheetGeometry(previous => {
      const peek = heading.offsetTop + heading.offsetHeight;
      const height = panel.offsetHeight;
      return previous.peek === peek && previous.panel === height ? previous : { peek, panel: height };
    });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(heading);
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (homePeekReady || homeSheetGeometry.peek === 0) return;
    const frame = window.requestAnimationFrame(() => setHomePeekReady(true));
    return () => window.cancelAnimationFrame(frame);
  }, [homePeekReady, homeSheetGeometry.peek]);

  useEffect(() => {
    const syncSection = () => {
      const hash = window.location.hash;
      showSection(hash === "#routes" ? "routes" : hash === "#profile" ? "profile" : "home");
    };
    // Leave the default Map view alone so an in-progress ride can restore normally.
    const initial = window.location.hash ? window.requestAnimationFrame(syncSection) : 0;
    window.addEventListener("popstate", syncSection);
    return () => {
      window.cancelAnimationFrame(initial);
      window.removeEventListener("popstate", syncSection);
    };
  }, [showSection]);

  function navigateSection(section: PassengerSection) {
    // During the tour a tab tap replaces the history entry, as Next does, so
    // the tour adds nothing to Back. The tour waits on Routes for a route and
    // on Profile for Done.
    if (tour) { tourSection(section); return; }
    const hash = section === "home" ? "" : "#" + section;
    const { pathname, search } = window.location;
    if (window.location.hash !== hash) window.history.pushState(null, "", pathname + search + hash);
    showSection(section);
  }

  const { routes: configuredRoutes, loading: routesLoading, error: routesError, retry: retryRoutes } = useRoutes();
  // The routes published to passengers (the Routes tab's list); the tour only
  // rides one of these, never an unpublished route document.
  const { config: passengerRouteConfig, loading: publishedRoutesLoading, error: publishedRoutesError } = usePassengerRouteConfig();
  const publishedRouteIds = useMemo(() => passengerRouteConfig.routes.map(entry => entry.routeId), [passengerRouteConfig]);
  // The app tour: its steps and position, its ride, the trip Next chose, and
  // the account already checked for a first sign-in.
  const [tour, setTour] = useState<{ steps: TourStepId[]; index: number } | null>(null);
  // While the tour runs, a scripted bus drives a configured route (Vaishnodevi
  // to Campus) in this browser, listed and tracked like a live route.
  const [tourRide, setTourRide] = useState<TourRide | null>(null);
  const [tourTrip, setTourTrip] = useState<TripStops>();
  // Bumped by Next on the Routes step to open the tour route's timetable.
  const [tourOpenRoute, setTourOpenRoute] = useState(0);
  // The demo ride (only with NEXT_PUBLIC_DEMO_RIDE=true) is simulated in this
  // browser, listed after the live routes, never in the catalog or the count.
  const demoRideEnabled = isDemoRideEnabled();
  const routes = useMemo(() => [
    ...configuredRoutes,
    ...(demoRideEnabled ? [demoRoute] : []),
    ...(tourRide ? [tourRide.route] : []),
  ], [configuredRoutes, demoRideEnabled, tourRide]);
  const { catalog: routeCatalog, projectionReady, catalogReady, error: catalogError, accessDenied: catalogAccessDenied, retry: retryCatalog } = useLiveRouteCatalog(`${connectionGeneration}:${resumeGeneration}`);
  const [selectedRouteId, setSelectedRouteId] = useState("");
  const [selectedDestinationStopId, setSelectedDestinationStopId] = useState("");
  const [selectedBoardingStopId, setSelectedBoardingStopId] = useState("");
  // The From → To chosen on each real route, so opening a route again (after
  // Back, another route, Profile or the app tour) brings its trip back. The
  // tour's and the demo's simulated routes keep none.
  const tripByRoute = useRef(new Map<string, { boardingStopId: string; destinationStopId: string }>());
  useEffect(() => {
    if (!selectedRouteId || isSimulatedRouteId(selectedRouteId)) return;
    tripByRoute.current.set(selectedRouteId, { boardingStopId: selectedBoardingStopId, destinationStopId: selectedDestinationStopId });
  }, [selectedRouteId, selectedBoardingStopId, selectedDestinationStopId]);
  // What the From → To bar already tried on each ride, by session: the bar is
  // mounted again when its route is, and must not repeat a stage (FR-PAS-052).
  const [boardingAttempts, setBoardingAttempts] = useState<Readonly<Record<string, BoardingAttempts>>>({});
  const tourCheckedUid = useRef<string | null>(null);
  // The route selected before the tour opened its own route, handed back when
  // the tour ends (#679). Null once anything else selects a route, so leaving
  // the tour never overwrites a route or stops chosen or restored meanwhile.
  const tourBorrowedRouteId = useRef<string | null>(null);
  const [mapEstimates, setMapEstimates] = useState<PassengerStopEstimates>();
  // Each bus's ETA speed outlives the map, which unmounts whenever the passenger leaves tracking.
  const [etaSpeedHistory] = useState(() => new VehicleSpeedHistory());
  const updateStopEstimates = useCallback((next: PassengerStopEstimates) => {
    setMapEstimates(current => current?.context === next.context && current.nextStopIndex === next.nextStopIndex &&
      current.atStopIndex === next.atStopIndex &&
      (current.unobservedStopIndices ?? []).join(",") === (next.unobservedStopIndices ?? []).join(",") &&
      // Boarding reads these while the minutes are withheld (#666).
      JSON.stringify(current.arrivingStopIds ?? []) === JSON.stringify(next.arrivingStopIds ?? []) &&
      JSON.stringify(current.withinMinuteStopIds ?? []) === JSON.stringify(next.withinMinuteStopIds ?? []) &&
      current.unavailable === next.unavailable && Object.keys(current.minutes).length === Object.keys(next.minutes).length &&
      Object.entries(next.minutes).every(([id, minutes]) => current.minutes[id] === minutes) ? current : next);
  }, []);
  const [selectedLiveBusKey, setSelectedLiveBusKey] = useState("");
  const [selectedBusId, setSelectedBusId] = useState("");
  const [activeBuses, setActiveBuses] = useState<ActiveBusData[]>([]);
  const [availableBuses, setAvailableBuses] = useState<PassengerBusAvailability[]>([]);
  const [availabilityNow, setAvailabilityNow] = useState(() => serverNow());
  const [showFeedbackModal, setShowFeedbackModal] = useState(false);
  const [feedbackBusId, setFeedbackBusId] = useState("");
  const [feedbackDriverId, setFeedbackDriverId] = useState("");
  const [feedbackSessionId, setFeedbackSessionId] = useState("");
  // The lighter "How was this ride?" prompt for a passenger who followed but never boarded (#665).
  const [feedbackLight, setFeedbackLight] = useState(false);
  // Set only while no bus on the route can continue its service (#664).
  const [serviceEnded, setServiceEnded] = useState<ServiceEndedNotice | null>(null);
  // A followed ride (From/To chosen, no successful join), kept to ask for light feedback when it ends.
  const watchedRideRef = useRef<TrackedRide | null>(null);
  // Rides seen live on the tracked route, until there is evidence they ended, and the route's last ride end.
  const seenRidesRef = useRef<{ routeId: string; rides: Map<string, RideIdentity> }>({ routeId: "", rides: new Map() });
  const routeEndRef = useRef<ServiceEndedNotice | null>(null);
  const [completedRide, setCompletedRide] = useState<EndedRide | null>(null);
  const [trackedSessionId, setTrackedSessionId] = useState("");
  const [joinedRouteId, setJoinedRouteId] = useState("");
  // Stream errors by route so a detached route cannot keep an error alive.
  const [detailErrors, setDetailErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Routes whose stream has delivered authoritatively since they attached.
  const [liveReadyRoutes, setLiveReadyRoutes] = useState<ReadonlySet<string>>(() => new Set());
  // Routes whose detail read was denied and has not delivered since. Tracked per
  // route so another route's network failure cannot clear an unresolved denial.
  const [detailDeniedRoutes, setDetailDeniedRoutes] = useState<ReadonlySet<string>>(() => new Set());
  const [rideRecoveryError, setRideRecoveryError] = useState<string | null>(null);
  const [rideRecoveryNotice, setRideRecoveryNotice] = useState<string | null>(null);
  const [rideStatusRetry, setRideStatusRetry] = useState(0);
  const [rideStatusNoticeState, setRideStatusNotice] = useState<"paused" | "trouble" | null>(null);
  const statusPollerRef = useRef<{ sessionId: string; retry: number; poller: JoinedRideStatusPoller } | null>(null);
  const [restoredBoarding, setRestoredBoarding] = useState<{
    uid: string; sessionId: string; boardingStopId: string; alightingStopId: string | null;
  } | null>(null);
  // The quiet status notice belongs to a tracked ride: it never outlives the ride.
  const rideStatusNotice = trackedSessionId ? rideStatusNoticeState : null;
  const trackedRideRef = useRef<TrackedRide | null>(null);
  const pendingCompletionSessionIdRef = useRef<string | null>(null);
  const latestTripStatesRef = useRef<Map<string, ActiveBusData["tripState"]>>(new Map());
  const rawLiveBusesRef = useRef(new Map<string, unknown>());
  // Routes whose raw records came from an authoritative delivery of the current subscription: a
  // resubscribe clears the records, and an empty route is not evidence that its service ended.
  const rawRecordsReadyRef = useRef(new Set<string>());
  const activeLiveBusesRef = useRef(new Map<string, ActiveBusData>());
  // Rides the status check found ended. Their bus stays in the live data until the backend retires it,
  // and every cache replay or new subscription delivers it again.
  const endedSessionsRef = useRef(new Set<string>());
  const boardingRevisionRef = useRef(0);
  useEffect(() => {
    if (!user || user.role !== "passenger" || trackedRideRef.current?.hasJoined) return;
    const sessionId = readJoinedRidePointer(user.uid);
    if (!sessionId) return;
    const controller = new AbortController();
    const boardingRevision = boardingRevisionRef.current;
    const authGeneration = getAuthVerificationGeneration();
    const current = () => !controller.signal.aborted && boardingRevision === boardingRevisionRef.current && authGeneration === getAuthVerificationGeneration() &&
      readJoinedRidePointer(user.uid) === sessionId;
    void getJoinedRideStatus(sessionId, controller.signal).then(status => {
      if (!current()) return;
      if (!status.boarding || status.status === "completed" || status.status === "interrupted" || status.status === "failed") {
        clearJoinedRidePointer(user.uid);
        // A ride completed for lack of progress did not reach its terminus either.
        if (status.status === "interrupted" || status.status === "failed" || completedWithoutTerminus(status)) setRideRecoveryNotice("Your joined ride has ended.");
        return;
      }
      trackedRideRef.current = recordSuccessfulJoin(null, {
        sessionId, busId: status.busId, routeId: status.routeId, driverId: "",
      });
      setRestoredBoarding({ uid: user.uid, sessionId, ...status.boarding });
      setTrackedSessionId(sessionId);
      setJoinedRouteId(status.routeId);
      tourBorrowedRouteId.current = null;
      setSelectedRouteId(status.routeId);
      setSelectedBusId(status.busId);
      setSelectedDestinationStopId(status.boarding.alightingStopId ?? "");
      setRideRecoveryError(null);
      setCurrentView("tracking");
    }).catch(error => {
      if (!current()) return;
      if (error?.status === 403 || error?.status === 404) clearJoinedRidePointer(user.uid);
      setRideRecoveryError("Your boarding could not be restored. Retry to verify your joined ride.");
    });
    return () => controller.abort();
  }, [user, rideStatusRetry]);
  // A route stays listed while its running bus is silent, labelled with its last-seen time.
  const catalogRoutes = routes.filter(route => {
    const availability = routeCatalog[route.id];
    return availability && (availability.active > 0 || availability.available > 0 || availability.lastSeenAt !== undefined) &&
      ((route.stops?.length ?? 0) > 0 || (route.waypoints?.length ?? 0) > 0);
  });
  // Keep observing the chosen route through temporary catalog/data gaps.
  // Hiding choices after a detail error must not detach the listener needed
  // to recover them. Catalog scope and user-selectable availability differ.
  const effectiveRouteId = ((currentView === "tracking" && Boolean(selectedRouteId)) || catalogRoutes.some(route => route.id === selectedRouteId))
    ? selectedRouteId : catalogRoutes[0]?.id ?? "";
  // A permission denial is not a connection problem; never tell riders to check
  // theirs. Only denials on routes still subscribed count.
  // Stream the selected route only while its map is on screen; a joined ride stays observable.
  const streamRouteId = currentView === "tracking" ? effectiveRouteId : "";
  // The effect depends on the subscribed set, so a joined ride's listener survives Back and re-entry.
  const subscribedRouteKey = [...new Set([streamRouteId, joinedRouteId].filter(Boolean))].sort().join(",");
  const detailDataError = [...detailErrors].find(([routeId]) => routeId === streamRouteId || routeId === joinedRouteId)?.[1] ?? null;
  const liveDataError = catalogError || detailDataError || rideRecoveryError;
  const liveDataLoaded = isConnected && !liveDataError && projectionReady && catalogReady;
  // A returning tab reopens its socket and restarts the catalog (NEW-6, 14 Dec
  // 2026 ride). Inside the reconnect grace, keep the routes and bus counts of
  // the last live delivery, not "0 routes" and "Check your connection".
  const liveRouteCounts = liveDataLoaded ? JSON.stringify(catalogRoutes.map(route =>
    [route.id, routeCatalog[route.id].active, routeCatalog[route.id].available, routeCatalog[route.id].lastSeenAt])) : null;
  const [heldRouteCounts, setHeldRouteCounts] = useState("[]");
  if (liveRouteCounts !== null && liveRouteCounts !== heldRouteCounts) setHeldRouteCounts(liveRouteCounts);
  const reconnecting = isReconnecting && !liveDataError;
  const heldCatalog = reconnecting && !liveDataLoaded
    ? new Map((JSON.parse(heldRouteCounts) as [string, number, number, number | null][])
      .map(([id, active, available, lastSeenAt]) => [id, { active, available,
        lastSeenAt: isLiveBusTimestamp(lastSeenAt ?? undefined, availabilityNow, SILENT_RIDE_RETENTION_MS) ? lastSeenAt! : undefined }] as const)
      // A route held only for its silent bus leaves when that bus does.
      .filter(([, held]) => held.active + held.available > 0 || held.lastSeenAt !== undefined))
    : null;
  const routeCounts = (routeId: string) => heldCatalog?.get(routeId) ?? routeCatalog[routeId];
  const routeReports = (routeId: string) => {
    const counts = routeCounts(routeId);
    return isSimulatedRouteId(routeId) || Boolean(counts && counts.active + counts.available > 0);
  };
  const displayRoutes = heldCatalog ? routes.filter(route => heldCatalog.has(route.id))
    : isConnected && !liveDataError ? catalogRoutes : [];
  // While the tour runs, its ride is listed first as a live route, standing in
  // for the configured route's own card, and the demo ride is not listed.
  const homeRoutes = tourRide && liveDataLoaded
    ? [tourRide.route, ...displayRoutes.filter(route => route.id !== tourRide.baseRouteId)]
    : displayRoutes;
  // Shown with the live routes, once live data has loaded.
  const showDemoRide = demoRideEnabled && (liveDataLoaded || Boolean(heldCatalog)) && !tourRide;
  const detailAccessDenied = [...detailDeniedRoutes].some(routeId => routeId === streamRouteId || routeId === joinedRouteId);
  const liveAccessDenied = Boolean((catalogError && catalogAccessDenied) || (detailDataError && detailAccessDenied));
  // Until the first connection, catalog snapshot, routes and settings arrive,
  // the empty/error copy would be a false claim (#678): show a loading state.
  // A reported error, a reconnect after a first connection, or a browser that
  // is offline is not "loading": those keep their own copy.
  const homeLoading = homeRoutes.length === 0 && !routesError && !liveDataError && !liveAccessDenied &&
    (isConnected || browserOnline) &&
    (Boolean(settingsLoading) || Boolean(routesLoading) ||
      (isConnected ? !(projectionReady && catalogReady) : connectionGeneration === 0 || reconnecting));

  // Listen to Firebase Realtime Database for active buses using the existing
  // Firebase session established by the root auth provider.
  // Ride actions require a server-owned lifecycle. Online assigned devices
  // also expose a read-only route/location preview.
  useEffect(() => {
    if (!user || !projectionReady || !catalogReady) return;
    let alive = true;
    const authGeneration = getAuthVerificationGeneration();
    const current = () => alive && authGeneration === getAuthVerificationGeneration();
    const rawBuses = rawLiveBusesRef.current;
    const rawReady = rawRecordsReadyRef.current;
    // Keep an explicitly joined ride observable while browsing another route.
    const subscribedRoutes = subscribedRouteKey ? subscribedRouteKey.split(",") : [];
    const authoritative = new Set<string>();
    // A detached route leaves no stale buses, error or readiness behind.
    const keepSubscribed = <T extends { routeId: string }>(buses: T[]) => {
      const kept = buses.filter(bus => subscribedRoutes.includes(bus.routeId));
      return kept.length === buses.length ? buses : kept;
    };
    // Deferred out of the effect body (react-hooks/set-state-in-effect).
    queueMicrotask(() => {
      if (!current()) return;
      setActiveBuses(keepSubscribed);
      setAvailableBuses(keepSubscribed);
      setLiveReadyRoutes(ready => {
        const kept = new Set([...ready].filter(routeId => subscribedRoutes.includes(routeId)));
        return kept.size === ready.size ? ready : kept;
      });
      setDetailErrors(errors => {
        const kept = new Map([...errors].filter(([routeId]) => subscribedRoutes.includes(routeId)));
        return kept.size === errors.size ? errors : kept;
      });
    });
    const runningBuses = (records: Record<string, unknown>, now: number) =>
      passengerLiveBuses(records, now).filter(bus => !bus.sessionId || !endedSessionsRef.current.has(bus.sessionId));
    const markRouteDenied = (routeId: string, denied: boolean) => setDetailDeniedRoutes(previous => {
      if (previous.has(routeId) === denied) return previous;
      const next = new Set(previous);
      if (denied) next.add(routeId); else next.delete(routeId);
      return next;
    });
    const disposals = subscribedRoutes.map(routeId => subscribeRouteBusChanges(routeId, (change) => {
        if (!current()) return;
        // One server-timeline sample per delivery, shared with the health clock
        // below: a fix can be newer than the last presence tick.
        const now = serverNow();
        const trackedRideSessionId =
          trackedRideRef.current?.sessionId ?? pendingCompletionSessionIdRef.current;
        const previousTrackedState = trackedRideSessionId
          ? latestTripStatesRef.current.get(trackedRideSessionId)
          : undefined;
        if (change.type === "reset") {
          const rawSnapshot = change.snapshot as Record<string, unknown> | null;
          for (const [key, raw] of rawLiveBusesRef.current) {
            if (raw && typeof raw === "object" && (raw as Record<string, unknown>).routeId === routeId) rawLiveBusesRef.current.delete(key);
          }
          Object.entries(rawSnapshot ?? {}).forEach(([key, value]) => rawLiveBusesRef.current.set(key, value));
          const merged = Object.fromEntries(rawLiveBusesRef.current);
          activeLiveBusesRef.current = new Map(
            runningBuses(merged, now).map((bus) => [
              passengerLiveBusSelectionKey(bus),
              bus,
            ]),
          );
          latestTripStatesRef.current = passengerTripStates(merged);
        } else {
          const previous = rawLiveBusesRef.current.get(change.key);
          if (previous && typeof previous === "object") {
            const oldBus = previous as Record<string, unknown>;
            if (typeof oldBus.sessionId === "string") {
              latestTripStatesRef.current.delete(oldBus.sessionId);
              // By session, not by re-normalizing the old record: one that aged
              // out in a throttled tab would leave its ride behind as a ghost.
              activeLiveBusesRef.current.delete(`session:${oldBus.sessionId}`);
            }
          }
          if (change.type === "remove") {
            rawLiveBusesRef.current.delete(change.key);
          } else {
            rawLiveBusesRef.current.set(change.key, change.value);
            const nextBus = runningBuses({ [change.key]: change.value }, now)[0];
            if (nextBus) {
              activeLiveBusesRef.current.set(passengerLiveBusSelectionKey(nextBus), nextBus);
            }
            passengerTripStates({ [change.key]: change.value }).forEach((state, sessionId) => {
              latestTripStatesRef.current.set(sessionId, state);
            });
          }
        }

        if (trackedRideSessionId && !latestTripStatesRef.current.has(trackedRideSessionId)) {
          if (previousTrackedState) {
            latestTripStatesRef.current.set(trackedRideSessionId, previousTrackedState);
          }
        }
        setAvailabilityNow(now);
        setActiveBuses([...activeLiveBusesRef.current.values()]);
        setAvailableBuses(passengerBusAvailabilities(
          Object.fromEntries(rawLiveBusesRef.current),
          now,
        ));
        if (isAuthoritativeLiveBusDelivery(change.source)) {
          authoritative.add(routeId);
          rawReady.add(routeId);
          setLiveReadyRoutes(ready => ready.has(routeId) ? ready : new Set(ready).add(routeId));
          setDetailErrors(errors => {
            if (!errors.has(routeId)) return errors;
            const next = new Map(errors);
            next.delete(routeId);
            return next;
          });
          markRouteDenied(routeId, false);
          if (authoritative.size === subscribedRoutes.length && !catalogError) markSnapshotReceived();
        }
        if (change.source === "invalidation") { authoritative.delete(routeId); rawReady.delete(routeId); }
      }, (error) => {
        if (!current()) return;
        authoritative.delete(routeId);
        rawReady.delete(routeId);
        const denied = isPermissionDeniedError(error);
        // The store retries failed listeners; a later non-permission error is
        // not evidence that access returned. Only an authoritative delivery
        // from this route clears its denial.
        if (denied) markRouteDenied(routeId, true);
        const message = denied
          ? "Live bus data could not be loaded: access to live data was denied."
          : `Live bus data could not be loaded. ${error.message}. Retry after checking your connection.`;
        setDetailErrors(errors => new Map(errors).set(routeId, message));
      }));

    return () => {
      alive = false;
      disposals.forEach(dispose => dispose());
      rawBuses.clear();
      rawReady.clear();
      activeLiveBusesRef.current.clear();
    };
  }, [user, projectionReady, catalogReady, catalogError, subscribedRouteKey, trackedSessionId, connectionGeneration, markSnapshotReceived, resumeGeneration]);

  useEffect(() => {
    if (projectionReady && catalogReady && !catalogError && !detailDataError && !streamRouteId && !joinedRouteId) markSnapshotReceived();
  }, [projectionReady, catalogReady, catalogError, detailDataError, streamRouteId, joinedRouteId, markSnapshotReceived]);

  // A silent ride stays in activeBuses, so only a reporting tracker counts as
  // present: the ride may end during the outage, and only the status check knows.
  const joinedProjectionPresent = activeBuses.some(bus => bus.sessionId === trackedSessionId && devicePresence(bus, availabilityNow) === "online");
  useEffect(() => {
    // A poller for a ride that is no longer tracked (left, ended, replaced) is discarded with its in-flight check.
    if (statusPollerRef.current && statusPollerRef.current.sessionId !== trackedSessionId) {
      statusPollerRef.current.poller.dispose(); statusPollerRef.current = null;
    }
    const ride = trackedRideRef.current;
    if (!user || !projectionReady || !catalogReady || !ride?.hasJoined || !trackedSessionId || joinedProjectionPresent || latestTripStatesRef.current.get(trackedSessionId) === "completed") return;
    // The demo ride and the tour's ride have no server session to recover.
    if (isSimulatedRouteId(ride.routeId)) return;
    const authGeneration = getAuthVerificationGeneration();
    // One poller per joined session and Retry token; effect re-runs reuse it so the backoff survives.
    let held = statusPollerRef.current;
    if (!held || held.sessionId !== trackedSessionId || held.retry !== rideStatusRetry) {
      held?.poller.dispose();
      // Check now and Retry are a person's tap, so they check at once; a new ride keeps the 0-5 s spread.
      const tapped = held?.sessionId === trackedSessionId;
      held = { sessionId: trackedSessionId, retry: rideStatusRetry, poller: new JoinedRideStatusPoller(browserStatusPollerEnv, tapped ? 0 : undefined) };
      queueMicrotask(() => setRideStatusNotice(null)); // a new poller starts with no notice (deferred: no synchronous setState in an effect)
      statusPollerRef.current = held;
    }
    const poller = held.poller;
    const sameRide = () => authGeneration === getAuthVerificationGeneration() && trackedRideRef.current?.sessionId === trackedSessionId;
    // The ride is over even if its silent bus is still in the live data.
    const dropSilentBus = () => {
      endedSessionsRef.current.add(trackedSessionId);
      activeLiveBusesRef.current.delete(`session:${trackedSessionId}`);
      setActiveBuses(buses => buses.filter(bus => bus.sessionId !== trackedSessionId));
    };
    const current = sameRide;
    poller.start({
      run: async signal => {
        if (!sameRide()) return "done";
        const status = await getJoinedRideStatus(trackedSessionId, signal);
        // Detached: a readiness gate closed while the check was in flight; the poller drops the answer.
        if (!poller.attached) return "nonterminal";
        if (signal.aborted || !sameRide()) return "done";
        if (status.sessionId !== trackedSessionId || status.busId !== ride.busId || status.routeId !== ride.routeId) throw new FatalStatusError("Recovered ride identity did not match the joined session.");
        setRideRecoveryError(null);
        // A ride the backend completed after it stopped reaching stops never got
        // to its terminus, so it ends like an interrupted ride for the passenger.
        const closedBeforeTerminus = completedWithoutTerminus(status);
        if (status.status === "completed" && !closedBeforeTerminus) { latestTripStatesRef.current.set(status.sessionId, "completed"); dropSilentBus(); setRideStatusNotice(null); return "done"; }
        if (closedBeforeTerminus || status.status === "interrupted" || status.status === "failed") {
          setRideRecoveryNotice(closedBeforeTerminus ? "Your joined ride was closed before the terminus."
            : status.status === "interrupted" ? "Your joined ride was interrupted." : "Your joined ride ended without completion.");
          // A boarded passenger is asked for feedback when the ride ended early too (#665).
          if ((closedBeforeTerminus || status.status === "interrupted") && trackedRideRef.current?.sessionId === status.sessionId) {
            const interruptedRide: EndedRide = { ...trackedRideRef.current, outcome: "interrupted" };
            queueMicrotask(() => setCompletedRide(interruptedRide));
          }
          dropSilentBus();
          trackedRideRef.current = null; setTrackedSessionId(""); setJoinedRouteId(""); setRideStatusNotice(null); setRestoredBoarding(null);
          if (user) clearJoinedRidePointer(user.uid); // the ride is over, so the next cold open has nothing to restore
          return "done";
        }
        return "nonterminal";
      },
      onFatal: () => { if (current()) { setRideStatusNotice(null); setRideRecoveryError(STATUS_RECOVERY_ERROR); } },
      onPaused: paused => setRideStatusNotice(paused ? "paused" : prev => prev === "paused" ? null : prev),
      onTrouble: trouble => setRideStatusNotice(trouble ? "trouble" : prev => prev === "trouble" ? null : prev),
    });
    const onVisibility = () => poller.resume("return"), onOnline = () => poller.resume("online"), onOffline = () => poller.resume("return");
    document.addEventListener("visibilitychange", onVisibility); window.addEventListener("online", onOnline); window.addEventListener("offline", onOffline);
    // stop() keeps an in-flight check: a resume or reconnect re-run re-attaches to it instead of firing another.
    return () => { poller.stop(); document.removeEventListener("visibilitychange", onVisibility); window.removeEventListener("online", onOnline); window.removeEventListener("offline", onOffline); };
  }, [projectionReady, catalogReady, trackedSessionId, joinedProjectionPresent, user, connectionGeneration, resumeGeneration, rideStatusRetry]);

  // The bus is back in the live data: forget the backoff so the next outage starts at 15 s again.
  useEffect(() => {
    if (!joinedProjectionPresent) return;
    statusPollerRef.current?.poller.dispose(); statusPollerRef.current = null;
    // A fatal status error locked the screen only while the bus was missing; its return clears it (#592 D4-B).
    queueMicrotask(() => { setRideStatusNotice(null); setRideRecoveryError(prev => prev === STATUS_RECOVERY_ERROR ? null : prev); }); // deferred: no synchronous setState in an effect
  }, [joinedProjectionPresent]);

  // Unmount discards the poller and aborts its in-flight check.
  useEffect(() => () => { statusPollerRef.current?.poller.dispose(); statusPollerRef.current = null; }, []);

  // Presence expires without another RTDB event after power/network loss.
  // A hidden tab's timer is throttled, so catch up as soon as it is back.
  useEffect(() => {
    const tick = () => {
      const now = serverNow();
      setAvailabilityNow(now);
      const next = passengerBusAvailabilities(Object.fromEntries(rawLiveBusesRef.current), now);
      setAvailableBuses(previous => reuseUnchangedAvailabilities(previous, next));
    };
    const resume = () => { if (document.visibilityState !== "hidden") tick(); };
    const timer = window.setInterval(tick, 2_000);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, []);

  const activeRoute = routes.find(route => route.id === effectiveRouteId);
  // The tracked route is the browser-simulated demo ride: no chat, backend,
  // location prompt or joined-ride pointer.
  const trackingDemo = isDemoRouteId(effectiveRouteId);
  // The tour's ride is simulated the same way, but reads as a real ride.
  const trackingTour = isTourRouteId(effectiveRouteId);
  const trackingSimulated = trackingDemo || trackingTour;
  // Passengers never see a paused or non-service bus (#664).
  const busesOnRoute: VisibleBusData[] = [...activeBuses, ...availableBuses].filter(
    (bus) => bus.routeId === effectiveRouteId && !isAutomaticServicePaused(bus),
  );
  const selectedBusOnRoute =
    busesOnRoute.find((bus) => bus.sessionId === trackedSessionId) ??
    busesOnRoute.find((bus) => passengerLiveBusSelectionKey(bus) === selectedLiveBusKey) ??
    busesOnRoute.find((bus) => bus.busId === selectedBusId);
  const activeBusOnRoute =
    selectedBusOnRoute ??
    busesOnRoute.find((bus) => isPassengerBusSelectable(bus, availabilityNow)) ??
    busesOnRoute[0];
  // Pick a fresh bus for a new selection, then retain that identity through a
  // signal gap instead of silently moving an existing viewer to another bus.
  // A fallback shown while the selected entry is absent never replaces it.
  if (currentView === "tracking" && activeBusOnRoute && (selectedBusOnRoute || (!selectedLiveBusKey && !selectedBusId))) {
    const key = passengerLiveBusSelectionKey(activeBusOnRoute);
    if (key !== selectedLiveBusKey) { setSelectedLiveBusKey(key); setSelectedBusId(activeBusOnRoute.busId); }
  }
  const activeSessionId = activeBusOnRoute?.sessionId;
  const [barRide, setBarRide] = useState<BoardingBarRide | null>(null);
  const boardingBarRide = activeBusOnRoute ? nextBoardingBarRide(barRide, activeBusOnRoute) : barRide;
  if (boardingBarRide !== barRide) setBarRide(boardingBarRide);
  const busSelectable = isConnected && !isResuming && !liveDataError && isPassengerBusSelectable(activeBusOnRoute, availabilityNow);
  const selectableBusesOnRoute = busesOnRoute.filter(bus => isConnected && !isResuming && !liveDataError && isPassengerBusSelectable(bus, availabilityNow));
  // Lifecycle ("in service") is not location freshness: say which one failed.
  const activeBusHealth = activeBusOnRoute ? liveBusHealth(activeBusOnRoute, availabilityNow) : undefined;
  // Blame the connection only while the socket is down; a connected client
  // can still be waiting on the backend projection.
  // Until the route's first authoritative delivery, the stream is connecting; that is not "no bus" or "paused".
  const connectingToBus = currentView === "tracking" && Boolean(streamRouteId) && !isSimulatedRouteId(streamRouteId) &&
    !liveReadyRoutes.has(streamRouteId) && isConnected && !isResuming && !liveDataError;
  const pausedNotice = connectingToBus
    ? { title: "Connecting to live bus", detail: "Getting the latest bus location. This usually takes a moment." }
    : !isConnected || reconnecting
    ? { title: "Live tracking paused", detail: "This device is reconnecting to live bus data. The last known location is shown; live ETAs and boarding resume when the connection returns." }
    : liveAccessDenied
      ? { title: "Live tracking paused", detail: `${PASSENGER_LIVE_ACCESS_DENIED_MESSAGE} The last known location is shown.` }
    : isResuming || liveDataError
      ? { title: "Live tracking paused", detail: "Live bus data is not available right now. The last known location is shown; live ETAs and boarding resume when it returns." }
      // A bus whose automatic service is paused never reaches this view (#664): busesOnRoute drops it.
      : activeBusHealth && activeBusHealth.state !== "live" && activeBusHealth.state !== "delayed"
        ? { ...describeLiveBusHealth(activeBusHealth), fromBusHealth: true as const }
        : { title: "Live tracking paused", detail: "Location updates are unavailable. The last known location is shown; live ETAs and boarding resume when tracking returns." };
  // The map already announces a bus's health (GPS lost, tracking lost, offline) in its own status
  // region, so the card repeats that text without a live region: one announcement, not two (#523 F4).
  const pausedNoticeIsBusHealth = "fromBusHealth" in pausedNotice;
  // Chat is between passenger and driver; it needs the connection and an open
  // ride, not a GPS fix or a reporting tracker. An outage must not close or reset it.
  const chatAvailable = isConnected && !isResuming && !liveDataError && !trackingSimulated;
  // Only a passenger on board this bus's ride may read or send its chat (NEW-5,
  // 14 Dec 2026 ride). Unread chat follows the joined ride too: messages shown
  // in the open chat are read.
  const joinedChat = Boolean(trackedSessionId) && openRideSessionId(activeBusOnRoute) === trackedSessionId;
  const chatShown = (view: ViewState) => view === "tracking" && isMessagingOpen && chatAvailable && joinedChat;
  const directionPending = activeBusOnRoute?.directionState === "pending";
  const normalizedDirection = normalizeRideDirection(activeBusOnRoute?.direction);
  const rideDirectionState = directionPending ? "pending"
    : normalizedDirection === "forward" ? "forward"
    : normalizedDirection === "reverse" ? "reverse" : "pending";
  const directedRoute = useMemo(() => routeInRideDirectionState(activeRoute, rideDirectionState), [activeRoute, rideDirectionState]);
  // Forward order is only the configured preview, never a resolved direction.
  const preview = !directedRoute;
  const mapRoute = useMemo(() => directedRoute ?? (activeRoute ? routeInRideDirection(activeRoute, "forward") : undefined), [directedRoute, activeRoute]);
  const mapStopEstimates = mapRoute && mapEstimates?.context === stopEstimateContext(mapRoute,
    activeBusOnRoute ? passengerLiveBusSelectionKey(activeBusOnRoute) : undefined, activeBusOnRoute?.routeVersion) ? mapEstimates : undefined;
  // Every stop has an ETA from the first live fix: this quick one, until the map
  // has loaded and publishes its own for this bus and route version.
  const quickEstimates = ((): PassengerStopEstimates | undefined => {
    if (mapStopEstimates || preview || !mapRoute || !activeBusOnRoute ||
      typeof activeBusOnRoute.lat !== "number" || typeof activeBusOnRoute.lng !== "number") return undefined;
    const now = availabilityNow;
    const health = activeBusHealth?.state;
    const nextStopIndex = publishedStopIndex(activeBusOnRoute.currentStopIndex, mapRoute.stops.length);
    if ((health !== "live" && health !== "delayed") || nextStopIndex === undefined) return undefined;
    const arrivals = quickStopArrivals({
      bus: { lat: activeBusOnRoute.lat, lng: activeBusOnRoute.lng }, route: mapRoute, nextStopIndex, now,
      speedKmh: etaSpeedHistory.smoother(mapRoute.id, activeBusOnRoute.busId, activeBusOnRoute.sessionId).priceKmh(plannedEtaSpeedKmh(mapRoute)),
    });
    return { context: "", provisional: true, nextStopIndex,
      minutes: Object.fromEntries(Object.entries(arrivals).map(([id, at]) => [id, Math.max(0, Math.ceil((at - now) / 60_000))])) };
  })();
  const stopEstimates = mapStopEstimates ?? quickEstimates;
  const effectiveDestinationStopId =
    mapRoute?.stops?.some((stop) => stop.id === selectedDestinationStopId)
      ? selectedDestinationStopId
      : "";
  const targetStop = mapRoute?.stops?.find(
    (stop) => stop.id === effectiveDestinationStopId,
  ) ||
    (mapRoute?.stops && mapRoute.stops.length > 0
      ? mapRoute.stops[mapRoute.stops.length - 1]
      : (mapRoute?.waypoints && mapRoute.waypoints.length > 0 ? {
        id: "terminus",
        lat: mapRoute.waypoints[mapRoute.waypoints.length - 1].lat,
        lng: mapRoute.waypoints[mapRoute.waypoints.length - 1].lng,
        name: "Final Destination",
        shortName: "TERMINUS"
      } : null));
  const endedMessage = completedRide !== null;
  const demoEnded = completedRide !== null && isDemoRouteId(completedRide.routeId);
  const serviceEndedShown = isServiceEndedNoticeActive(serviceEnded, effectiveRouteId, availabilityNow);
  // Home has no route stream; it keeps what the tracked route last showed.
  const serviceEndedOnHome = serviceEnded !== null && isServiceEndedNoticeActive(serviceEnded, serviceEnded.routeId, availabilityNow);
  const serviceEndedText = serviceEndedMessage(settings.serviceStartTime);
  // Several buses (or a paused one with alternatives) need the bus choice first.
  const showBusSelector = Boolean(activeBusOnRoute) &&
    (selectableBusesOnRoute.length > 1 || (!busSelectable && selectableBusesOnRoute.length > 0)) &&
    !busesOnRoute.some(bus => bus.sessionId === trackedSessionId);
  // Boarding opens once the ride has a session and a resolved direction.
  const boardingAvailable = !preview && Boolean(directedRoute) && Boolean(activeBusOnRoute) && hasSessionId(activeBusOnRoute!);
  // Stops are chosen in the From → To bar before that too, for a reporting bus
  // that has not started its ride or whose direction is pending; the bar then
  // says why boarding waits, and the stops carry into the ride.
  const tripChoiceShown = Boolean(activeBusOnRoute) && (boardingAvailable || busSelectable);
  const tripBlockedReason = !activeBusOnRoute || !hasSessionId(activeBusOnRoute) ? "Boarding opens when this bus starts its ride."
    : preview ? "Boarding opens once this bus's direction is known."
    : busSelectable ? undefined : "Boarding resumes when live tracking returns.";
  const tripStopEstimates = stopEstimates ?? (boardingAvailable || !activeBusOnRoute ? undefined
    : { context: "", minutes: {}, unavailable: hasSessionId(activeBusOnRoute) ? "Direction pending" : "Service not started" });

  const visibleView: ViewState = currentView;
  const chatUnread = useRideChatUnread(trackedSessionId, user?.uid ?? "", chatShown(visibleView));
  const keyboardRouteId = useRef<string | null>(null);
  const trackingBackButton = useRef<HTMLButtonElement>(null);
  const liveRoutesHeading = useRef<HTMLHeadingElement>(null);
  const liveRouteScroller = useRef<HTMLDivElement>(null);
  const liveRouteContent = useRef<HTMLDivElement>(null);
  const [hasMoreRoutes, setHasMoreRoutes] = useState(false);

  useEffect(() => {
    const scroller = liveRouteScroller.current;
    const content = liveRouteContent.current;
    if (!scroller || !content || typeof ResizeObserver === "undefined") return;
    const update = () => {
      setHasMoreRoutes(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1);
    };
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    observer.observe(content);
    scroller.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", update);
    };
  }, []);

  useEffect(() => {
    const routeId = keyboardRouteId.current;
    if (!routeId) return;
    if (visibleView === "tracking") {
      trackingBackButton.current?.focus({ preventScroll: true });
    } else {
      // Only Back from tracking returns focus to the route; leaving for another
      // section forgets it, so a later tap on the first tab keeps focus there.
      keyboardRouteId.current = null;
      if (visibleView !== "home") return;
      // Find the card again: a live-data gap during tracking remounts it.
      const routeButton = Array.from(liveRouteContent.current?.querySelectorAll<HTMLButtonElement>("button[data-passenger-route]") ?? [])
        .find(button => button.dataset.passengerRoute === routeId);
      (routeButton ?? liveRoutesHeading.current)?.focus();
    }
  }, [visibleView]);

  useEffect(() => {
    if (completedRide) return;

    const activeRides = new Map<string, RideIdentity>();
    for (const bus of activeBuses) {
      if (!hasSessionId(bus)) continue;
      activeRides.set(bus.sessionId, {
        sessionId: bus.sessionId,
        busId: bus.busId,
        routeId: bus.routeId,
        driverId: bus.driverId || "",
      });
    }
    const action = decideRideTracking(
      trackedRideRef.current,
      activeRides,
      (sessionId) => latestTripStatesRef.current.get(sessionId),
    );

    switch (action.type) {
      case "complete": {
        // queueMicrotask defers the state update out of the effect body
        // (satisfying react-hooks/set-state-in-effect) while ensuring it
        // cannot be cancelled by effect cleanup the way a setTimeout can.
        const rideToComplete = action.ride;
        pendingCompletionSessionIdRef.current = rideToComplete.sessionId;
        trackedRideRef.current = null;
        // The next ride on this route starts with no stops.
        tripByRoute.current.delete(rideToComplete.routeId);
        queueMicrotask(() => {
          setTrackedSessionId("");
          setJoinedRouteId("");
          setRestoredBoarding(null);
          setCompletedRide({ ...rideToComplete, outcome: "completed" });
        });
        break;
      }
      case "observe":
        trackedRideRef.current = action.ride;
        break;
      case "freeze":
      case "none":
        // Freeze keeps the original ride identity: never re-bind to a
        // different session after the tracked ride vanished (#68).
        break;
    }
    return undefined;
  }, [activeBuses, completedRide]);

  // Ride ends on the tracked route (#664, #665). A ride that only dropped out of the live list is not
  // over: passengers stop seeing a bus 90 minutes after its last fix while its ride goes on.
  // So a ride ends only on evidence in the route's live records (rideEndEvidence), and the route reads
  // "Service ended" only while no bus on it can continue the service, such as a bus at the terminus
  // whose automatic return arms about 30 s after the ride completes (routeServiceContinues).
  useEffect(() => {
    // A route left (Back, another route) forgets its rides: there is no evidence for it until it streams again.
    if (seenRidesRef.current.routeId !== streamRouteId) seenRidesRef.current = { routeId: streamRouteId, rides: new Map() };
    const routeId = streamRouteId;
    if (!routeId || isSimulatedRouteId(routeId) || !liveReadyRoutes.has(routeId) || !rawRecordsReadyRef.current.has(routeId)) return;
    const seen = seenRidesRef.current.rides;
    const live = new Set<string>();
    for (const bus of activeBuses) {
      if (!hasSessionId(bus) || bus.routeId !== routeId) continue;
      live.add(bus.sessionId);
      seen.set(bus.sessionId, { sessionId: bus.sessionId, busId: bus.busId, routeId, driverId: bus.driverId || "" });
    }
    const records = Object.fromEntries(rawLiveBusesRef.current);
    for (const [sessionId, ride] of seen) {
      if (live.has(sessionId)) continue;
      const outcome = rideEndEvidence(records, ride);
      if (!outcome) continue;
      seen.delete(sessionId);
      routeEndRef.current = { routeId, endedAt: availabilityNow };
      // A boarded ride ends through decideRideTracking or the joined-ride status instead.
      const watched = watchedRideRef.current;
      if (watched?.sessionId === sessionId && trackedRideRef.current?.sessionId !== sessionId && pendingCompletionSessionIdRef.current !== sessionId && !completedRide) {
        watchedRideRef.current = null;
        queueMicrotask(() => setCompletedRide({ ...watched, outcome }));
      }
    }
    const end = routeEndRef.current;
    const ended = end?.routeId === routeId && !routeServiceContinues(records, routeId, availabilityNow) ? end : null;
    queueMicrotask(() => setServiceEnded(ended));
  }, [activeBuses, availableBuses, availabilityNow, streamRouteId, liveReadyRoutes, completedRide]);

  // Follow a ride the passenger chose From/To for without boarding, and note when service ends on this route (#664, #665).
  // Declared after the ride-end effect, which runs first in a commit: a bus that completes the followed ride and arms
  // its return in one delivery ends the followed ride before the return replaces it.
  const watchedSessionId = activeBusOnRoute?.sessionId;
  const watchedBusId = activeBusOnRoute?.busId;
  const watchedDriverId = activeBusOnRoute && "driverId" in activeBusOnRoute ? activeBusOnRoute.driverId : undefined;
  useEffect(() => {
    if (!watchedSessionId || !watchedBusId || !effectiveRouteId || trackingSimulated) return;
    if (!selectedBoardingStopId || !effectiveDestinationStopId || trackedRideRef.current?.sessionId === watchedSessionId) return;
    watchedRideRef.current = observeRide(
      watchedRideRef.current,
      { sessionId: watchedSessionId, busId: watchedBusId, routeId: effectiveRouteId, driverId: watchedDriverId || "" },
    );
  }, [watchedSessionId, watchedBusId, watchedDriverId, effectiveRouteId, selectedBoardingStopId, effectiveDestinationStopId, trackingSimulated]);

  useEffect(() => {
    if (!completedRide) return;

    const feedbackTimer = setTimeout(() => {
      const currentTripState = latestTripStatesRef.current.get(completedRide.sessionId);
      // Never assumed: a followed ride ends here only on evidence of how it ended.
      const outcome: RideEndOutcome | undefined = completedRide.outcome ?? (currentTripState === "completed" ? "completed" : undefined);
      const prompt = isSimulatedRouteId(completedRide.routeId) ? null : postRideFeedbackPrompt(completedRide, outcome);
      if (prompt) {
        const light = prompt === "light";
        // The light prompt is general feedback: a passenger who never boarded is not in the ride manifest.
        setFeedbackLight(light);
        setFeedbackSessionId(light ? "" : completedRide.sessionId);
        setFeedbackBusId(light ? "" : completedRide.busId);
        setFeedbackDriverId(light ? "" : completedRide.driverId);
        setShowFeedbackModal(true);
      }
      latestTripStatesRef.current.delete(completedRide.sessionId);
      pendingCompletionSessionIdRef.current = null;
      setCompletedRide(null);
      setCurrentView(view => view === "tracking" ? "home" : view);
      setIsMessagingOpen(false);
    }, POST_RIDE_FEEDBACK_DELAY_MS);

    return () => clearTimeout(feedbackTimer);
  }, [completedRide]);

  // A completed ride needs no restore on the next cold open, so drop the pointer now (issue #592 D6).
  useEffect(() => {
    if (completedRide && user && readJoinedRidePointer(user.uid) === completedRide.sessionId) clearJoinedRidePointer(user.uid);
  }, [completedRide, user]);

  const handleOpenMessaging = () => {
    setIsMessagingOpen(true);
  };

  const handleRouteSelect = (routeId: string) => {
    if (homeSheetRising.current !== null) return;
    const focused = document.activeElement;
    keyboardRouteId.current =
      focused instanceof HTMLButtonElement && focused.dataset.passengerRoute === routeId && focused.matches(":focus-visible")
        ? routeId : null;
    // A fresh demo ride, so the bus is approaching when the map opens.
    if (isDemoRouteId(routeId) && trackedRideRef.current?.routeId !== DEMO_ROUTE_ID) restartDemoRide();
    openRoute(routeId);
    if (isTourRouteId(routeId)) advanceTour("welcome");
  };

  function openRoute(routeId: string) {
    const trip = isSimulatedRouteId(routeId) ? undefined : tripByRoute.current.get(routeId);
    if (!isTourRouteId(routeId)) tourBorrowedRouteId.current = null;
    else if (!isTourRouteId(selectedRouteId)) tourBorrowedRouteId.current = selectedRouteId;
    setSelectedRouteId(routeId);
    setHomeSheetChoice(true);
    setSelectedDestinationStopId(trip?.destinationStopId ?? "");
    setSelectedBoardingStopId(trip?.boardingStopId ?? "");
    setSelectedLiveBusKey("");
    setSelectedBusId("");
    setIsMessagingOpen(false);
    setTourTrip(undefined);
    setCurrentView("tracking");
  }

  // ── App tour: after the first sign-in, and from Profile ────────────────────
  // Hands-on: on a try-it step the passenger does the real thing (opens the
  // tour's route, picks stops, taps Routes and Profile) and the tour
  // moves on as they do. Next does the step for them. Sections change with
  // replaceState so the tour adds nothing to Back.
  const tourSection = (section: PassengerSection) => {
    const hash = section === "home" ? "" : "#" + section;
    const { pathname, search } = window.location;
    if (window.location.hash !== hash) window.history.replaceState(window.history.state, "", pathname + search + hash);
    showSection(section);
  };
  const tourStep = tour ? tour.steps[tour.index] : null;
  // The route the Routes step points at: the tour ride's route, or the
  // published Vaishnodevi route (or the first published one) with no ride.
  const tourRoutesRowId = tour ? tourRide?.baseRouteId ?? tourRouteCandidates(configuredRoutes, publishedRouteIds)[0]?.id : undefined;
  /** Next on a try-it step: do what the passenger was asked to do. */
  const performTourStep = (step: TourStepId) => {
    if (step === "welcome") {
      openRoute(TOUR_ROUTE_ID);
    } else if (step === "stops") {
      // Board at the stop the bus is at or heading to, ride to the terminus.
      const stops = directedRoute?.stops ?? [];
      const reached = stopEstimates?.atStopIndex ?? stopEstimates?.nextStopIndex ?? tourRide?.script.firstNextStop ?? 0;
      const from = Math.min(Math.max(reached, 0), stops.length - 2);
      if (from >= 0 && trackingTour) {
        setTourTrip({ boardingStopId: stops[from].id, alightingStopId: stops[stops.length - 1].id });
      }
    } else if (step === "routes") {
      // Open Routes and the tour route's timetable, as two taps would.
      tourSection("routes");
      setTourOpenRoute(count => count + 1);
    } else if (step === "profile") {
      setIsMessagingOpen(false);
      tourSection(step);
    }
  };
  /** Move past `step` once it is done, by the passenger or by Next. */
  const advanceTour = (step: TourStepId) => {
    if (!tour || tour.steps[tour.index] !== step) return;
    // The last step opens Profile, where Replay app tour lives; stay there.
    if (tour.index >= tour.steps.length - 1) { endTour(step === "profile" ? "profile" : "home"); return; }
    setTour({ ...tour, index: tour.index + 1 });
  };
  // Routes and Profile change once the passenger is on that screen: Routes
  // asks for a route, and Profile shows the closing card beside Replay.
  const tourStepReached = (tourStep === "routes" || tourStep === "profile") && visibleView === tourStep;
  const nextTourStep = () => {
    if (!tourStep) return;
    // Profile: the first Next opens it; Done on the closing card ends the tour there.
    if (tourStep === "profile") {
      if (tourStepReached) endTour("profile"); else performTourStep("profile");
      return;
    }
    performTourStep(tourStep);
    advanceTour(tourStep);
  };
  /** Both stops chosen, in ride order, while the tour asks for them. */
  const tourTripChosen = (boardingStopId: string, destinationStopId: string) => {
    const stops = directedRoute?.stops ?? [];
    const from = stops.findIndex(stop => stop.id === boardingStopId);
    const to = stops.findIndex(stop => stop.id === destinationStopId);
    if (from >= 0 && to > from) advanceTour("stops");
  };
  const startTour = () => {
    // The ride steps need live data and a published route whose road can
    // carry the tour's ride; otherwise the tour still introduces Live routes,
    // Routes and Profile. A passenger joined to a real ride also gets the
    // short tour: boarding the tour's bus must never replace the ride they are
    // on. That includes a saved ride still being restored: only real rides
    // save the pointer, and the restore may finish mid-tour.
    const realRideJoined = (Boolean(trackedSessionId) && !isSimulatedRouteId(joinedRouteId)) ||
      Boolean(user && readJoinedRidePointer(user.uid));
    const ride = liveDataLoaded && !realRideJoined ? chooseTourRide(configuredRoutes, publishedRouteIds) : null;
    if (ride) startTourRide(ride.script);
    const steps: TourStepId[] = ride
      ? ["welcome", "stops", "drawer", "chat", "routes", "profile"]
      : ["welcome-no-ride", "routes", "profile"];
    setTourRide(ride);
    setTourTrip(undefined);
    setIsMessagingOpen(false);
    tourSection("home");
    setHomeSheetChoice(true);
    setTour({ steps, index: 0 });
  };
  // The tour's ride ends with the tour: it leaves the list and the map, and a
  // passenger marked on board during the tour is no longer on a ride.
  const leaveTourRide = useCallback(() => {
    setTourRide(null);
    setTourTrip(undefined);
    setTourOpenRoute(0);
    if (isTourRouteId(trackedRideRef.current?.routeId)) {
      const tourSessionId = trackedRideRef.current?.sessionId;
      trackedRideRef.current = null;
      setTrackedSessionId("");
      setJoinedRouteId("");
      setRestoredBoarding(previous => previous?.sessionId === tourSessionId ? null : previous);
    }
    // While the tour still holds the selection, hand back the passenger's
    // route with its own From → To; anything selected since stays as it is.
    const borrowed = tourBorrowedRouteId.current;
    tourBorrowedRouteId.current = null;
    if (borrowed === null) {
      setSelectedRouteId(routeId => isTourRouteId(routeId) ? "" : routeId);
      return;
    }
    const trip = isSimulatedRouteId(borrowed) ? undefined : tripByRoute.current.get(borrowed);
    setSelectedRouteId(borrowed);
    setSelectedBoardingStopId(trip?.boardingStopId ?? "");
    setSelectedDestinationStopId(trip?.destinationStopId ?? "");
  }, []);
  function endTour(section: PassengerSection = "home") {
    // A keyboard user lands on Live routes (the control that started the tour
    // may now be hidden); after a tap, no focus ring appears there.
    const active = document.activeElement;
    let keyboard = false;
    try { keyboard = Boolean(active?.closest(".pp-tour") && active.matches(":focus-visible")); } catch { /* No :focus-visible support. */ }
    if (user) markTourSeen(user.uid);
    setTour(null);
    leaveTourRide();
    setIsMessagingOpen(false);
    tourSection(section);
    if (keyboard && section === "home") window.requestAnimationFrame(() => liveRoutesHeading.current?.focus({ preventScroll: true }));
    else if (active instanceof HTMLElement) active.blur();
  }
  const startTourLatest = useRef(startTour);
  useEffect(() => { startTourLatest.current = startTour; });
  // Back moves to another section under the tour; treat it as Skip, but
  // leave the section Back chose.
  const tourOpen = tour !== null;
  useEffect(() => {
    if (!tourOpen || !user) return;
    const uid = user.uid;
    const closeOnBack = () => {
      markTourSeen(uid);
      setTour(null);
      leaveTourRide();
    };
    window.addEventListener("popstate", closeOnBack);
    return () => window.removeEventListener("popstate", closeOnBack);
  }, [tourOpen, user, leaveTourRide]);
  // A first sign-in starts the tour once Live routes, the configured routes and
  // the published list have loaded (or failed to), unless the passenger has opened another
  // section. A saved ride still being restored gets the short tour (startTour
  // checks), so its ride is never replaced by the tour's.
  const tourDataSettled = (projectionReady && catalogReady && !routesLoading && (!publishedRoutesLoading || Boolean(publishedRoutesError))) ||
    Boolean(liveDataError || routesError);
  useEffect(() => {
    if (!user || tour || !tourDataSettled || currentView !== "home" || tourCheckedUid.current === user.uid) return;
    let current = true;
    // Sign-in times live on the Firebase user, which useAuth has already loaded.
    import("@/lib/firebaseAuth").then(({ auth }) => {
      if (!current) return;
      tourCheckedUid.current = user.uid;
      const firebaseUser = auth.currentUser;
      if (firebaseUser?.uid !== user.uid) return;
      if (shouldAutoStartTour(user.uid, firebaseUser.metadata)) startTourLatest.current();
    }).catch(() => { /* Without the sign-in record, the tour waits for Profile. */ });
    return () => { current = false; };
  }, [user, tour, tourDataSettled, currentView]);

  const announcement = settings.announcementActive && settings.announcementText ? (
    <div className="pp-announcement" role="note">
      <Megaphone className="size-5" aria-hidden="true" />
      <p className="min-w-0">{settings.announcementText}</p>
    </div>
  ) : null;
  // Raised by default when the panel has something to say: an announcement, or
  // loaded data with no bus reporting (the reason for that is in the panel).
  const homeSheetOpen = homeSheetChoice ?? Boolean(announcement || (projectionReady && catalogReady && !homeRoutes.some(route => routeReports(route.id))));
  // A sheet only when the heading leaves room below it; with very large text on
  // a small phone the panel simply stays open, with no toggle over the routes.
  const homeSheetUsable = touchLayout && homeSheetGeometry.peek > 0 && homeSheetGeometry.peek <= homeSheetGeometry.panel - HOME_SHEET_MIN_HIDDEN_PX;
  const homeSheetLowered = homeSheetUsable && !homeSheetOpen;
  const toggleHomeSheet = () => {
    if (!homeSheetOpen) {
      if (homeSheetRising.current !== null) window.clearTimeout(homeSheetRising.current);
      homeSheetRising.current = window.setTimeout(() => { homeSheetRising.current = null; }, HOME_SHEET_RISE_MS);
    }
    setHomeSheetChoice(!homeSheetOpen);
  };
  // Swipe the peek up to raise the list and down to lower it; tapping still toggles.
  const homeSheetSwipe = useSheetSwipe({ isOpen: homeSheetOpen, onToggle: toggleHomeSheet });
  // A status card joins the top line only when there is something to say.
  const headerCardShown = !activeBusOnRoute || showBusSelector || !busSelectable || !boardingAvailable;
  // The tour's ride has no driver to text, but its map shows chat where a
  // live ride has it; the tour only points at it, so the button says it is
  // not available rather than offering a chat that does not open.
  const tourChatPreview = trackingTour;
  const chatButton = tourChatPreview || (chatAvailable && joinedChat && !chatShown(visibleView)) ? (
    <button
      type="button"
      data-tour="chat"
      onClick={tourChatPreview ? undefined : handleOpenMessaging}
      aria-disabled={tourChatPreview || undefined}
      className="pp-map-button relative ml-auto pointer-events-auto animate-scale-in"
      aria-label={tourChatPreview ? "Live chat, opens on a real bus" : activeSessionId ? "Open live chat" : "Open live chat status"}
      title={tourChatPreview ? "Live chat opens on a real bus" : activeSessionId ? "Open live chat" : "Device online; chat will unlock when the ride is armed"}
    >
      <MessageCircle className="w-5 h-5" aria-hidden="true" style={{ color: "var(--accent)" }} />
      {joinedChat && chatUnread > 0 && (
        <span className="pp-unread">
          {chatUnread > 9 ? "9+" : chatUnread}
        </span>
      )}
    </button>
  ) : null;
  // The demo ride and the tour's ride always have their one bus, travelling forward.
  const routeCarouselProps = {
    passengerRouteConfig,
    selectedRouteId,
    onClick: handleRouteSelect,
    getActiveBusesCount: (routeId: string) => isSimulatedRouteId(routeId) ? 1 : routeCounts(routeId)?.active ?? 0,
    getAvailableBusesCount: (routeId: string) => isSimulatedRouteId(routeId) ? 0 : routeCounts(routeId)?.available ?? 0,
    getLastSeenAt: (routeId: string) => isSimulatedRouteId(routeId) ? undefined : routeCounts(routeId)?.lastSeenAt,
    getDirectionState: (routeId: string) => {
      if (isSimulatedRouteId(routeId)) return "forward" as const;
      // Home never streams a route it is not tracking, so there is no direction to show.
      if (routeId !== streamRouteId && routeId !== joinedRouteId) return "unknown" as const;
      const bus = activeBuses.find((entry) => entry.routeId === routeId && isPassengerBusSelectable(entry, availabilityNow));
      if (!bus) return "unknown" as const;
      return bus?.directionState === "pending" ? "pending" as const : normalizeRideDirection(bus?.direction);
    },
  };
  // Only ride-recovery messages are written for riders; the others name internals.
  const plainDataError = !routesError && !catalogError && !detailDataError && rideRecoveryError
    ? rideRecoveryError
    : liveAccessDenied && !routesError
      ? PASSENGER_LIVE_ACCESS_DENIED_MESSAGE
      : "Check your connection, then try again.";

  return (
    <>
    {/* While the tour runs, only the part it spotlights can be used (see AppTour). */}
    <div data-passenger-workspace data-passenger-section={visibleView} data-tour-open={tour !== null || undefined} className="pp-workspace relative flex flex-col overflow-hidden" style={{ height: "100dvh" }}>
      {(!isConnected || reconnecting || rideRecoveryNotice || rideStatusNotice || routesError || liveDataError) && <div className="pp-alerts relative z-50 shrink-0 space-y-2 px-4 pb-2 pt-safe">
      {(!isConnected || reconnecting) && (
        <div className="pp-banner" data-tone="warning" role="status" aria-live="polite">
          <WifiOff className="size-4" aria-hidden="true" />
          <span className="text-pretty">{connectionGeneration === 0 ? "Connecting to live bus data…" : "Reconnecting to live bus data…"}</span>
        </div>
      )}
      {rideRecoveryNotice && (
        <div className="pp-banner" data-tone="warning" role="status">
          <Info className="size-4" aria-hidden="true" />
          <span>{rideRecoveryNotice}</span>
        </div>
      )}
      {rideStatusNotice && !liveDataError && (
        <div className="pp-banner" data-tone="warning" role="status">
          <Info className="size-4" aria-hidden="true" />
          {rideStatusNotice === "paused" ? (
            <span>Status checks paused. <button type="button" className="underline" onClick={() => { setRideStatusNotice(null); setRideStatusRetry(value => value + 1); }}>Check now</button></span>
          ) : <span>Having trouble checking your ride status. Still trying.</span>}
        </div>
      )}
      {(routesError || liveDataError) && (
        <div className="pp-banner" data-tone="danger" role="alert">
          <AlertCircle className="size-4" aria-hidden="true" />
          <div className="flex-1">
            <p className="pp-banner-title">{routesError ? "Routes could not be loaded." : "Live bus data is unavailable."}</p>
            <p className="pp-banner-detail">{plainDataError}</p>
          </div>
          <button
            type="button"
            onClick={() => { if (routesError) retryRoutes(); if (catalogError || detailDataError) { retryCatalog(); import("@/lib/liveBusStore").then(module => module.invalidateLiveBusCache()); } if (rideRecoveryError) setRideStatusRetry(value => value + 1); }}
            className="pp-btn-secondary shrink-0"
          >
            Retry
          </button>
        </div>
      )}
      </div>}
      <main className="relative min-h-0 flex-1 overflow-clip">

        {/* ── HOME VIEW ── */}
        <div inert={visibleView !== "home"} aria-hidden={visibleView !== "home"} data-home-sheet={homeSheetLowered ? "closed" : "open"} className={`passenger-home absolute inset-0 z-20 flex flex-col pt-safe transition-[opacity,transform] duration-200 ${visibleView === "home" ? "opacity-100 translate-y-0" : "opacity-0 translate-y-2 pointer-events-none"}`}>

          {/* Top spacer to frame the bus illustration near the top of the screen */}
          <div className="shrink-0" style={passengerTopSpacerStyle} aria-hidden="true" />

          {/* Unified Transit Panel that fills the rest of the height, with a gap above bottom nav */}
          <div ref={homePanel} className={`${passengerPanelClassName} flex-1`}
            style={homeSheetGeometry.peek > 0 ? { ...passengerPanelStyle, "--home-peek": `${homeSheetGeometry.peek}px` } as CSSProperties : passengerPanelStyle}
            data-sheet={homeSheetLowered ? "closed" : "open"}
            data-peek-ready={homePeekReady || undefined}
          >
            {/* Touch screens only: the whole peek raises or lowers the list. */}
            {homeSheetUsable && (
              <button
                type="button"
                className="pp-home-sheet-toggle"
                aria-expanded={homeSheetOpen}
                aria-controls={homeRoutesId}
                aria-label={homeSheetOpen ? "Hide live routes" : "Show live routes"}
                onClick={toggleHomeSheet}
                {...homeSheetSwipe}
              >
                <ChevronUp className="pp-home-sheet-chevron" aria-hidden="true" />
              </button>
            )}
            {/* Heading Section - Fixed */}
            <div ref={homeHeading} className="passenger-home-heading pp-home-heading pb-5 mb-3 mx-6 shrink-0">
              <PassengerDate />
              <div className="passenger-home-title">
                <h1 ref={liveRoutesHeading} tabIndex={-1} className="pp-title">
                  Live routes
                </h1>
                {!homeLoading && (
                  <span className="passenger-home-count">
                    {homeRoutes.length} {homeRoutes.length === 1 ? "route" : "routes"}
                  </span>
                )}
              </div>
              <p className="pp-subtitle">
                Select a route to view the live bus location.
              </p>
              <hr className="pp-rule" aria-hidden="true" />
            </div>

            {/* Status / Routes Section - Scrollable */}
            <div
              ref={liveRouteScroller}
              id={homeRoutesId}
              inert={homeSheetLowered}
              className="passenger-live-route-scroll flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 pb-32"
            >
              <div ref={liveRouteContent}>
                {homeRoutes.length > 0 ? (
                  <>
                    {announcement}
                    <RouteCarousel routes={showDemoRide ? [...homeRoutes, demoRoute] : homeRoutes} {...routeCarouselProps} />
                  </>
                ) : homeLoading ? (
                  <div className="pp-empty" role="status" aria-live="polite" data-testid="passenger-home-loading">
                    <p className="pp-empty-title">Loading live routes…</p>
                  </div>
                ) : (
                  <>
                    <div className="pp-empty">
                      {announcement}
                      <p className="pp-empty-title">
                        {resolveNoBusesMessage(settings.noBusesMessage)}
                      </p>
                      <p className="pp-empty-detail">
                        {!isConnected
                          ? "Unable to reach live data. Check your connection."
                          : liveAccessDenied
                          ? PASSENGER_LIVE_ACCESS_DENIED_MESSAGE
                          : isResuming || liveDataError
                            ? "Live bus data is not available right now."
                            : serviceEndedOnHome
                              ? serviceEndedText
                            : formatNoBusesSubMessage(settings.noBusesSubMessage || "Service starts at {time}", settings.serviceStartTime || PASSENGER_BUS_START_TIME)}
                      </p>
                    </div>
                    {showDemoRide && <RouteCarousel routes={[demoRoute]} {...routeCarouselProps} />}
                  </>
                )}
              </div>
            </div>
            {homeRoutes.length > 0 && (
              <p className="passenger-home-scroll-hint" aria-hidden="true" data-overflow={hasMoreRoutes}>
                Scroll for more routes
              </p>
            )}
          </div>
        </div>

        {/* ── TRACKING VIEW ── */}
        <div data-passenger-tracking inert={visibleView !== "tracking"} aria-hidden={visibleView !== "tracking"} className={`absolute inset-0 z-20 flex flex-col pointer-events-none transition-opacity duration-200 ${visibleView === "tracking" ? "opacity-100 bg-[var(--pp-page)]" : "opacity-0"}`}>
          {!endedMessage && mapRoute && targetStop ? (
            <>
              {/* Top line: Back, chat and, only when there is something to say, a status card. The
                  stop choice lives in the thumb zone below, so the top of the map stays clear. */}
              <div data-tracking-controls className="pp-tracking-scrim absolute inset-x-0 top-0 w-full z-40 pt-safe px-4 pb-4 pointer-events-none">
                <h1 className="sr-only">{mapRoute.name}</h1>
                <div className="flex items-start gap-4 max-w-lg mx-auto pt-4 pointer-events-none">
                  <button
                    ref={trackingBackButton}
                    type="button"
                    onClick={() => {
                      if (chatShown(visibleView)) {
                        setIsMessagingOpen(false);
                        return;
                      }
                      setIsMessagingOpen(false);
                      setCurrentView("home");
                    }}
                    className="pp-icon-button cursor-pointer pointer-events-auto"
                    aria-label={chatShown(visibleView) ? "Close live chat" : "Back to home"}
                  >
                    <ArrowLeft className="w-5 h-5" aria-hidden="true" />
                  </button>
                  {activeBusOnRoute ? (
                    headerCardShown && (
                    <div className="pp-float-card relative z-10 flex-1 min-w-0 flex flex-col gap-2 p-3 pointer-events-auto">
                      {showBusSelector && (
                        <InAppSelect
                          name="live-bus"
                          value={passengerLiveBusSelectionKey(activeBusOnRoute)}
                          onChange={(value) => {
                            setSelectedLiveBusKey(value);
                            setSelectedBusId(busesOnRoute.find(bus => passengerLiveBusSelectionKey(bus) === value)?.busId ?? "");
                            setIsMessagingOpen(false);
                          }}
                          ariaLabel="Live bus"
                          placeholder="Choose a live bus…"
                          options={selectableBusesOnRoute.map(bus => ({
                            value: passengerLiveBusSelectionKey(bus),
                            label: `Bus ${bus.busId} · ${hasSessionId(bus) ? directionLabelState(bus.directionState === "pending" ? "pending" : normalizeRideDirection(bus.direction), activeRoute?.stops ?? []) : "Service not started"}`,
                          }))}
                        />
                      )}
                      {!busSelectable && (
                        <div {...(pausedNoticeIsBusHealth ? {} : { role: "status", "aria-live": "polite" as const })}>
                          <p className="pp-status-title" data-tone={"tone" in pausedNotice && pausedNotice.tone === "danger" ? "danger" : "warning"}>{pausedNotice.title}</p>
                          <p className="pp-status-detail">
                            {pausedNotice.detail}
                          </p>
                        </div>
                      )}
                      {/* Status only: the stops are chosen in the From → To bar in the thumb zone. */}
                      {!boardingAvailable && busSelectable && (
                        <div>
                          <p className="pp-status-title">
                            {hasSessionId(activeBusOnRoute) ? "Direction pending" : "Bus online · service not started"}
                          </p>
                          <p className="pp-status-detail">
                            {hasSessionId(activeBusOnRoute)
                              ? "Live location and configured route shown. Travel order and ETAs appear once direction is resolved."
                              : "Live location and configured route shown. Boarding and ETAs appear when service starts."}
                          </p>
                        </div>
                      )}
                    </div>
                    )
                  ) : (
                    <div className="pp-float-card min-w-0 flex-1 flex flex-col justify-center gap-1 p-3 pointer-events-auto">
                      <p className="pp-status-title">
                        {serviceEndedShown ? serviceEndedText : connectingToBus ? "Connecting to live bus" : "Waiting for live bus data…"}
                      </p>
                      <p className="pp-tracking-route break-words text-pretty">
                        {mapRoute.name}
                      </p>
                    </div>
                  )}
                  {/* With no status card, chat ends the top line and the map buttons continue its column. */}
                  {!headerCardShown && chatButton}
                </div>
                {/* Beside a status card chat would narrow it, so it sits below, as the map buttons do. */}
                {headerCardShown && chatButton && (
                  <div className="mt-2 flex justify-end max-w-lg mx-auto pointer-events-none">{chatButton}</div>
                )}
              </div>

              {/* The thumb zone: the From → To bar above the timeline peek, sliding into a drawer on
                  the right edge once both stops are set. It stays mounted through a tracking blip so
                  a chosen stop, an in-flight join and "On board" survive it. Before the ride starts
                  (or its direction is known) it offers the same choice, and boarding waits. */}
              {tripChoiceShown && activeBusOnRoute && (
                <div data-tracking-dock className="pp-trip-layer">
                  <PassengerBoardingView
                    key={boardingBarRide?.key}
                    sessionId={hasSessionId(activeBusOnRoute) ? activeBusOnRoute.sessionId : undefined}
                    route={mapRoute}
                    stopEstimates={tripStopEstimates}
                    tripState={activeBusOnRoute.tripState === "in_service" ? "in_service" : "pre_departure"}
                    liveHealth={activeBusHealth}
                    boardingBlockedReason={tripBlockedReason}
                    // The backend boards only passengers (or an account with no role yet).
                    passengerAccount={user?.role !== "admin" && user?.role !== "driver"}
                    demo={trackingSimulated}
                    realWording={trackingTour}
                    presetTrip={trackingTour ? tourTrip : undefined}
                    destinationStopId={effectiveDestinationStopId}
                    initialBoardingStopId={mapRoute.stops?.some(stop => stop.id === selectedBoardingStopId) ? selectedBoardingStopId : undefined}
                    rideOrderKnown={!preview}
                    restoredBoarding={restoredBoarding && restoredBoarding.uid === user?.uid && restoredBoarding.sessionId === activeBusOnRoute.sessionId ? restoredBoarding : undefined}
                    attempts={hasSessionId(activeBusOnRoute) ? boardingAttempts[activeBusOnRoute.sessionId] : undefined}
                    onAttemptsChange={change => {
                      if (!hasSessionId(activeBusOnRoute)) return;
                      const sessionId = activeBusOnRoute.sessionId;
                      setBoardingAttempts(previous => ({ ...previous, [sessionId]: { ...previous[sessionId], ...change } }));
                    }}
                    onDestinationStopChange={stopId => {
                      setSelectedDestinationStopId(stopId);
                      if (tourStep === "stops") tourTripChosen(selectedBoardingStopId, stopId);
                    }}
                    onBoardingStopChange={stopId => {
                      setSelectedBoardingStopId(stopId);
                      if (tourStep === "stops") tourTripChosen(stopId, selectedDestinationStopId);
                    }}
                    onJoined={trip => {
                      // Only a ride with a session can be joined.
                      if (!hasSessionId(activeBusOnRoute)) return;
                      boardingRevisionRef.current++;
                      // "On board" belongs to the ride: a view mounted for it later (after
                      // another route, say) shows the confirmed trip, as after a reload.
                      if (user && typeof trip?.boardingStopId === "string") {
                        setRestoredBoarding({ uid: user.uid, sessionId: activeBusOnRoute.sessionId, boardingStopId: trip.boardingStopId, alightingStopId: trip.alightingStopId });
                      }
                      // A simulated ride has no server session to restore after a reload.
                      if (user?.role === "passenger" && !trackingSimulated) saveJoinedRidePointer(user.uid, activeBusOnRoute.sessionId);
                      trackedRideRef.current = recordSuccessfulJoin(
                        trackedRideRef.current,
                        {
                          sessionId: activeBusOnRoute.sessionId,
                          busId: activeBusOnRoute.busId,
                          routeId: activeBusOnRoute.routeId,
                          driverId: activeBusOnRoute.driverId || "",
                        },
                      );
                      setTrackedSessionId(activeBusOnRoute.sessionId);
                      setJoinedRouteId(activeBusOnRoute.routeId);
                      setRideRecoveryError(null); setRideRecoveryNotice(null);
                    }}
                  />
                </div>
              )}

              {/* Full-bleed map; camera padding and notices measure the overlay. */}
              <div className="absolute inset-0 z-0 pointer-events-auto">
                {visibleView === "tracking" && (
                  <PassengerTrackingMap
                    targetStop={targetStop}
                    selectedDestinationStopId={effectiveDestinationStopId}
                    selectedBoardingStopId={tripChoiceShown && mapRoute.stops?.some(stop => stop.id === selectedBoardingStopId) ? selectedBoardingStopId : undefined}
                    onStopEstimatesChange={updateStopEstimates}
                    speedHistory={etaSpeedHistory}
                    route={mapRoute}
                    resumeGeneration={resumeGeneration}
                    liveUpdatesAvailable={isConnected && !isResuming && !liveDataError}
                    liveUpdatesReconnecting={reconnecting}
                    // The trip dock's live line already announces bus health (#523 F4).
                    announceHealth={!tripChoiceShown}
                    preview={preview}
                    selectedBusKey={activeBusOnRoute ? passengerLiveBusSelectionKey(activeBusOnRoute) : undefined}
                  />
                )}
              </div>

              {/* Messaging Overlay */}
              {chatShown(visibleView) && activeSessionId && (
                <div data-chat-overlay className="absolute inset-x-0 top-16 z-50 animate-slide-up flex flex-col pointer-events-auto" style={{ bottom: passengerNavClearance }}>
                   <MessagingPanel
                    key={activeSessionId || "online-no-session"}
                     sessionId={activeSessionId || ""}
                    currentUserRole="passenger"
                    currentUserId={user?.uid || "anonymous"}
                    isOverlay={true}
                    onClose={() => setIsMessagingOpen(false)}
                    unavailableMessage={activeSessionId ? undefined : "The bus device is online. Chat will unlock when the administrator arms the ride."}
                  />
                </div>
              )}
            </>
          ) : endedMessage ? (
            <div className="pp-ended absolute inset-0 z-30 flex flex-col items-center justify-center px-10 text-center animate-fade-in pointer-events-auto">
              <div className="pp-ended-icon">
                <Flag className="w-8 h-8" aria-hidden="true" />
              </div>
              <h1 className="pp-ended-title">
                {demoEnded ? "Demo ride complete" : "Route ended"}
              </h1>
              <p className="pp-subtitle max-w-xs">
                {demoEnded ? "The demo bus has reached the terminus. A real ride works the same way."
                  : completedRide?.outcome === "interrupted" ? "The ride ended before the terminus." : "The bus has reached the terminus."}
              </p>
              {!demoEnded && (
                <p className="pp-ended-wait" role="status">
                  <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  {serviceEndedShown ? serviceEndedText : "Waiting for the next bus"}
                </p>
              )}
              <button
                type="button"
                onClick={() => {
                  setCurrentView("home");
                }}
                className="pp-btn-secondary mt-6"
              >
                Return to live routes
              </button>
            </div>
          ) : null}
        </div>

        {/* ── ROUTES (SCHEDULE) VIEW ── */}
        <div inert={visibleView !== "routes"} aria-hidden={visibleView !== "routes"} className={`absolute inset-0 z-30 flex flex-col transition-[opacity,transform] duration-200 ${visibleView === "routes" ? "opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 translate-y-2 pointer-events-none"}`}>
          {routesMounted && (
            <RoutesTab
              onRouteOpen={tourStep === "routes" && visibleView === "routes" ? () => advanceTour("routes") : undefined}
              tourRouteId={tourRoutesRowId}
              openTourRoute={tourOpenRoute > 0 ? tourOpenRoute : undefined}
            />
          )}
        </div>

        {/* ── PROFILE VIEW ── */}
        <div inert={visibleView !== "profile"} aria-hidden={visibleView !== "profile"} className={`absolute inset-0 z-30 flex flex-col transition-[opacity,transform] duration-200 ${visibleView === "profile" ? "opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 translate-y-2 pointer-events-none"}`}>
          {profileMounted && <AccountTab onReplayTour={startTour} />}
        </div>
      </main>

      {showFeedbackModal && (
        <FeedbackModal
          userId={user?.uid || "anonymous"}
          busId={feedbackBusId}
          driverId={feedbackDriverId}
          sessionId={feedbackSessionId}
          lightPrompt={feedbackLight}
          onClose={() => setShowFeedbackModal(false)}
        />
      )}

      <div className={passengerNavFrameClassName + " z-[100]"}>
        <nav aria-label="Passenger sections" className={passengerNavClassName}>
          <button type="button" className="passenger-section-button"
            aria-current={visibleView === "home" || visibleView === "tracking" ? "page" : undefined}
            onClick={() => navigateSection("home")}>
            <MapPinned size={24} strokeWidth={2} aria-hidden="true" />
            <span>Live</span>
          </button>

          <button type="button" className="passenger-section-button"
            aria-current={visibleView === "routes" ? "page" : undefined}
            data-tour="routes-tab"
            onClick={() => navigateSection("routes")}>
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path d="M6 12h12" />
              <circle cx="4" cy="12" r="2" fill="currentColor" />
              <circle cx="12" cy="12" r="2" fill="currentColor" />
              <circle cx="20" cy="12" r="2" fill="currentColor" />
            </svg>
            <span>Routes</span>
          </button>

          <button type="button" className="passenger-section-button"
            aria-current={visibleView === "profile" ? "page" : undefined}
            data-tour="profile-tab"
            onClick={() => navigateSection("profile")}>
            <UserRound size={24} strokeWidth={2} aria-hidden="true" />
            <span>Profile</span>
          </button>
        </nav>
      </div>
    </div>
    {tour && (
      <AppTour
        steps={tour.steps}
        index={tour.index}
        reached={tourStepReached}
        onNext={nextTourStep}
        // Escape on the closing card leaves the passenger on Profile.
        onSkip={() => endTour(tourStep === "profile" && tourStepReached ? "profile" : "home")}
      />
    )}
    </>
  );
}
