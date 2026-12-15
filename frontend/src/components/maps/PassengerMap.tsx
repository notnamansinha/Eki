"use client";

import { memo, useEffect, useRef, useState, useMemo, useCallback, type CSSProperties } from "react";
import { followCenter, followTarget, followZoom, framesBoth, MAX_FOLLOW_ZOOM } from "@/lib/mapCamera";
import { Map as GoogleMap, AdvancedMarker, useMap } from "@vis.gl/react-google-maps";
import RouteTimelineSheet from "@/components/passenger/RouteTimelineSheet";
import DirectionsRoute, { type RoutePalette } from "@/components/maps/DirectionsRoute";
import BusPositionGlyph from "@/components/maps/BusPositionGlyph";
import { RouteStop } from "@/hooks/useRoutes";
import { getDistanceMeters } from "@/lib/mapUtils";
import { serverNow } from "@/lib/serverClock";
import { isAutomaticServicePaused } from "@/lib/passengerAvailability";
import { subscribeRouteBuses } from "@/lib/passengerLiveSource";
import {
  normalizePassengerMapBus,
  passengerLiveBusSelectionKey,
  reusePassengerMapBus,
  type PassengerMapBus,
} from "@/lib/passengerLiveBus";
import { passengerRerouteNotice } from "@/lib/passengerRouteStatus";

import { WifiOff, Navigation, MapPin, Route as RouteOverviewIcon } from "lucide-react";
import { UNIVERSITY_LINKS } from "@/config/university";
import { MAP_OPTIONS, MAPS_MAP_ID } from "@/config/maps";
import {
  directionsMatch,
  type DirectedRouteData,
} from "@/lib/rideDirection";
import { normalizeHeading, unwrapHeading } from "@/lib/markerHeading";
import { busEtaPath } from "@/lib/busRouteGeometry";
import { selectLiveBusMarkerPosition, type LiveBusMarkerSelection } from "@/lib/liveBusMarkerPosition";
import { useLiveBusMarkerPosition } from "@/hooks/useLiveBusMarkerPosition";
import { useSmoothPosition } from "@/hooks/useSmoothPosition";
import {
  decodeRoutePathForDisplay,
} from "@/lib/mapRouteGeometry";
import { busStopArrivalTimestamps, etaItineraryStartIndex, StopProjectionCache } from "@/lib/busEta";
import { EtaCarryForward, VehicleSpeedSmoother } from "@/lib/vehicleEtaSpeed";
import { useDynamicRouteGeometries } from "@/hooks/useDynamicRouteGeometries";
import { useTelemetryRenderTrace } from "@/hooks/useTelemetryRenderTrace";
import { stopLabel } from "@/lib/stopLabel";
import { routeDisplayPath } from "@/lib/routeDisplayPath";
import { publishedStopIndex } from "@/lib/publishedStopIndex";
import type { LatLng } from "@/lib/polyline";
import { stopEstimateContext, type PassengerStopEstimates } from "@/lib/passengerStopEstimates";
import { describeLiveBusHealth, liveBusHealth, type LiveBusHealth } from "@/lib/liveBusHealth";
import { useLiveHealthClock } from "@/hooks/useLiveHealthClock";
import { isBehindBus, stopProgress, stopVisitLabel } from "@/lib/stopProgress";

export interface PassengerMapProps {
  targetStop: RouteStop;
  route: DirectedRouteData | null;
  resumeGeneration?: number;
  preview?: boolean;
  selectedBusKey?: string;
  /** Explicit destination selection; targetStop may only be a camera fallback. */
  selectedDestinationStopId?: string;
  /** The passenger's chosen boarding stop, labelled on the map. */
  selectedBoardingStopId?: string;
  /** Offer the walking-time location notice; the demo ride never uses location. */
  offerLocation?: boolean;
  onStopEstimatesChange?: (estimates: PassengerStopEstimates) => void;
  liveUpdatesAvailable?: boolean;
  /** Live data is reconnecting inside its grace: the page banner says so, so no "reload to retry" here. */
  liveUpdatesReconnecting?: boolean;
  /** Announce a bus's health notice. Off while another live region (the trip dock) already announces it. */
  announceHealth?: boolean;
}

type IncomingBusData = PassengerMapBus;

const WALKING_KMH = 5;
const NO_BOARDING_SIGNAL = "[[],[]]";
/** The boarding-only stop lists of a publication; an empty list is left out. */
function boardingSignals(key: string): Pick<PassengerStopEstimates, "arrivingStopIds" | "withinMinuteStopIds"> {
  const [arrivingStopIds, withinMinuteStopIds] = JSON.parse(key) as [string[], string[]];
  return {
    ...(arrivingStopIds.length > 0 ? { arrivingStopIds } : {}),
    ...(withinMinuteStopIds.length > 0 ? { withinMinuteStopIds } : {}),
  };
}
const HEALTH_SEVERITY: Record<LiveBusHealth["state"], number> = { live: 0, delayed: 1, gnss_lost: 2, lost: 3, offline: 4 };
const WALKING_M_PER_MIN = (WALKING_KMH * 1000) / 60;
const BUS_MOTION_COLORS: Record<string, string> = {
  moving:    "#801214",
  stopped:   "#8c5a0b",
  uncertain: "#8c5a0b",
};
/** AU Red line on a white casing; passed stretches in AU Grey (brand guidelines, Part 6). */
const ROUTE_PALETTE: RoutePalette = { casing: "#ffffff", casingOpacity: 0.95, line: "#801214", active: "#801214", passed: "#939598" };
const LOCATION_NOTICE_KEY = "eki:location-notice";
type LocationChoice = "unknown" | "ask" | "allowed" | "declined";

function locationDeclined() {
  try {
    return sessionStorage.getItem(LOCATION_NOTICE_KEY) === "declined";
  } catch {
    return false;
  }
}

const BusMarker = memo(function BusMarker({
  bus,
  signalLost,
  gnssLost = false,
  delayed = false,
}: {
  bus: IncomingBusData;
  signalLost: boolean;
  gnssLost?: boolean;
  delayed?: boolean;
}) {
  const markerSelection = useLiveBusMarkerPosition(bus);
  const markerPoint = useSmoothPosition(markerSelection.position);
  useTelemetryRenderTrace(bus, "passenger", markerPoint !== null, { position: markerPoint, selection: markerSelection });

  const [displayHeading, setDisplayHeading] = useState(() =>
    normalizeHeading(bus.heading),
  );
  const displayHeadingRef = useRef(displayHeading);
  useEffect(() => {
    if (bus.motionState !== "moving" || bus.speed < 3 || bus.deviceState !== "online") return;
    const nextDisplayHeading = unwrapHeading(bus.heading, displayHeadingRef.current);
    displayHeadingRef.current = nextDisplayHeading;
    setDisplayHeading(nextDisplayHeading);
  }, [bus.heading, bus.motionState, bus.speed, bus.deviceState]);

  const color = signalLost || delayed || markerSelection.uncertain ? "#8c5a0b"
    : BUS_MOTION_COLORS[bus.motionState] ?? BUS_MOTION_COLORS.uncertain;

  if (!markerPoint) return null;
  return (
    <AdvancedMarker position={markerPoint} anchorLeft="-50%" anchorTop="-50%" zIndex={40}>
      <BusPositionGlyph
        label={
          gnssLost ? `${bus.busId} — GPS signal lost, last known location`
          : signalLost ? `${bus.busId} — last known location`
          : delayed ? `${bus.busId} — updates delayed`
          : markerSelection.decision === "match_pending"
            ? `${bus.busId} — updating route position`
            : markerSelection.uncertain
              ? `${bus.busId} — approximate GNSS position`
              : `${bus.busId} — ${bus.motionState}`
        }
        heading={displayHeading}
        color={color}
        uncertain={signalLost || markerSelection.uncertain || bus.deviceState !== "online"}
      />
    </AdvancedMarker>
  );
});


// ── Traffic layer rendered imperatively ──────────────────────────────────────
// ── Pan/zoom controller ──────────────────────────────────────────────────────
// Padding that keeps the fitted route above the bottom sheet overlapping the map.
function measureBottomInset(map: google.maps.Map): number {
  const viewport = map.getDiv?.();
  if (!viewport) return 160;
  const bounds = viewport.getBoundingClientRect();
  // The sheet and the thumb-zone dock (From/To bar) both float over the map; the
  // dock lives outside [data-passenger-map], so look it up from the tracking shell (#673).
  const shell = viewport.closest<HTMLElement>("[data-passenger-tracking]");
  const overlays = [
    viewport.closest<HTMLElement>("[data-passenger-map]")?.querySelector<HTMLElement>("[data-map-sheet]"),
    shell?.querySelector<HTMLElement>("[data-tracking-dock]"),
  ];
  let coveredTop = Infinity;
  for (const overlay of overlays) {
    const rect = overlay?.getBoundingClientRect();
    if (rect && rect.height > 0) coveredTop = Math.min(coveredTop, rect.top);
  }
  const overlap = Number.isFinite(coveredTop) ? Math.max(0, bounds.bottom - Math.max(bounds.top, coveredTop)) : 0;
  return Math.round(Math.min(bounds.height * 0.65, overlap + 24));
}
const FOLLOW_PAN_EPSILON_DEG = 0.00002;
const SIDE_INSET = 24;
// The map buttons sit in a column on the right; keep markers and the fitted route out of it (#673).
function measureRightInset(map: google.maps.Map): number {
  const viewport = map.getDiv?.();
  const controls = viewport?.closest<HTMLElement>("[data-passenger-map]")?.querySelector<HTMLElement>("[data-map-camera-controls]");
  const rect = controls?.getBoundingClientRect();
  if (!viewport || !rect || rect.width <= 0) return SIDE_INSET;
  return Math.max(SIDE_INSET, Math.round(viewport.getBoundingClientRect().right - rect.left + 12));
}
function MapCenterer({ target, nextStop, isCentered, previewPoints, hasBus, controlsInset }: {
  target: { lat: number; lng: number } | null;
  nextStop?: { lat: number; lng: number };
  isCentered: boolean;
  previewPoints?: { lat: number; lng: number }[];
  hasBus: boolean;
  controlsInset: number;
}) {
  const map = useMap();
  const topInset = Math.max(32, controlsInset + 24);
  // Insets only pad a fit; a later change (the chat button toggling the header
  // height, the keyboard or sheet resizing the map) must not refit (#671). The
  // header inset is read through a ref, and the sheet overlap is measured at
  // fit time so the first fit is not padded with a stale default.
  const topInsetRef = useRef(topInset);
  useEffect(() => { topInsetRef.current = topInset; }, [topInset]);
  const fittedStage = useRef<string | null>(null);
  const lastPanned = useRef<{ lat: number; lng: number } | null>(null);
  const lastNextKey = useRef("");
  // Content identity, not array identity: a rebuilt but identical path must not
  // refit over a manual drag, while an edited route path must refit.
  const geometryKey = useMemo(() => {
    if (!previewPoints) return "";
    let hash = 0;
    for (const { lat, lng } of previewPoints) hash = (Math.imul(hash, 31) + Math.round(lat * 1e6) * 7 + Math.round(lng * 1e6)) | 0;
    return `${previewPoints.length}:${hash}`;
  }, [previewPoints]);
  useEffect(() => {
    if (!map) return;
    if (!isCentered) { fittedStage.current = null; lastPanned.current = null; lastNextKey.current = ""; return; }
    if (previewPoints) {
      // Fit once for the route, and once when its first GPS fix arrives.
      // Subsequent fixes must not repeatedly zoom or override a manual drag.
      const stage = `${geometryKey}:${hasBus ? "bus" : "route"}`;
      if (fittedStage.current === stage) return;
      const points = [...previewPoints, ...(hasBus && target ? [target] : [])]
        .filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lng));
      if (points.length === 0) return;
      const bounds = points.reduce((result, point) => ({
        north: Math.max(result.north, point.lat), south: Math.min(result.south, point.lat),
        east: Math.max(result.east, point.lng), west: Math.min(result.west, point.lng),
      }), { north: -Infinity, south: Infinity, east: -Infinity, west: Infinity });
      map.fitBounds(bounds, { top: topInsetRef.current, bottom: measureBottomInset(map), left: SIDE_INSET, right: measureRightInset(map) });
      fittedStage.current = stage;
      return;
    }
    if (isCentered && target && map) {
      // A raw fix followed by its map-matched twin (or a stationary bus) must
      // not re-pan the camera: skip moves under ~2 m (#674). Starting to follow
      // always pans, so the zoom lands on the bus: "Center on bus" after the
      // route overview never cleared lastPanned, as its button is outside the map.
      const startingFollow = fittedStage.current !== "follow";
      const nextKey = nextStop ? `${nextStop.lat},${nextStop.lng}` : "";
      const nextChanged = lastNextKey.current !== nextKey;
      const last = lastPanned.current;
      if (startingFollow || nextChanged || !last || Math.abs(last.lat - target.lat) > FOLLOW_PAN_EPSILON_DEG || Math.abs(last.lng - target.lng) > FOLLOW_PAN_EPSILON_DEG) {
        const frame = map.getDiv?.()?.getBoundingClientRect();
        const tilt = map.getTilt?.() ?? 0;
        // An unmeasured map has no chrome to avoid, and a tilted one has no linear
        // screen-to-ground shift: centre on the bus, as before.
        if (!frame || frame.height <= 0 || tilt !== 0) {
          map.panTo(target);
          if (startingFollow) map.setZoom(MAX_FOLLOW_ZOOM);
        } else {
          const size = { width: frame.width, height: frame.height };
          const chrome = { top: topInsetRef.current, bottom: measureBottomInset(map), left: SIDE_INSET, right: measureRightInset(map) };
          // A rotated map is not framed on the next stop: the shift would need the full view matrix.
          // Nor is a stop too far to show with the bus at MIN_FOLLOW_ZOOM: the bus is followed alone.
          const heading = map.getHeading?.() ?? 0;
          const { next, insets } = followTarget(target, heading === 0 ? nextStop : undefined, size, chrome);
          const current = map.getZoom?.();
          // Zoom is only set when following starts, the next stop changes, or a framed pair no longer fits.
          // A manual wheel zoom while following is otherwise left alone, as are small bus moves.
          const reframe = startingFollow || nextChanged || current === undefined || (next ? !framesBoth(target, next, current, size, insets) : false);
          const zoom = reframe ? followZoom(target, next, size, insets) : current;
          map.panTo(followCenter(target, next, zoom, size, insets, heading));
          if (zoom !== current) map.setZoom(zoom);
        }
        lastNextKey.current = nextKey;
        lastPanned.current = { lat: target.lat, lng: target.lng };
      }
      fittedStage.current = "follow";
    }
  }, [isCentered, target, nextStop, map, previewPoints, geometryKey, hasBus]);
  return null;
}

function PassengerMapInner({
  targetStop,
  route,
  resumeGeneration = 0,
  preview = false,
  selectedBusKey,
  selectedDestinationStopId,
  selectedBoardingStopId,
  offerLocation = true,
  onStopEstimatesChange,
  liveUpdatesAvailable = true,
  liveUpdatesReconnecting = false,
  announceHealth = true,
}: {
  targetStop: RouteStop;
  route: DirectedRouteData;
  resumeGeneration?: number;
  preview?: boolean;
  selectedBusKey?: string;
  selectedDestinationStopId?: string;
  selectedBoardingStopId?: string;
  offerLocation?: boolean;
  onStopEstimatesChange?: PassengerMapProps["onStopEstimatesChange"];
  liveUpdatesAvailable?: boolean;
  liveUpdatesReconnecting?: boolean;
  announceHealth?: boolean;
}) {
  const mapRootRef = useRef<HTMLDivElement>(null);
  const [controlsInset, setControlsInset] = useState(0);
  // Notices need the same overlay inset even before the Maps SDK is ready.
  useEffect(() => {
    const root = mapRootRef.current;
    const header = root?.closest("[data-passenger-tracking]")?.querySelector<HTMLElement>("[data-tracking-controls]");
    if (!root || !header) return;
    const measure = () => setControlsInset(Math.round(Math.max(0,
      header.getBoundingClientRect().bottom - root.getBoundingClientRect().top)));
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(root); observer?.observe(header);
    return () => observer?.disconnect();
  }, []);
  const [buses, setBuses] = useState<Map<string, IncomingBusData>>(new Map<string, IncomingBusData>());
  const previousBusesRef = useRef<Map<string, IncomingBusData>>(new Map());
  const [stopETAs, setStopETAs] = useState<Record<string, number>>({});
  // Stops the bus is at, and stops it is a minute or less from, judged
  // without the stability gate: [at, within a minute]. Only boarding reads
  // them; they are never shown as an ETA (#666).
  const [boardingSignalKey, setBoardingSignalKey] = useState(NO_BOARDING_SIGNAL);
  const [uiNow, setUiNow] = useState(() => serverNow());
  const routeRef = useRef(route);
  useEffect(() => {
    routeRef.current = route;
  }, [route]);
  useEffect(() => {
    previousBusesRef.current = new Map();
  }, [route.id, route.rideDirection, route.configVersion, route.stops, selectedBusKey]);

  const [passengerLocation, setPassengerLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [geolocationNotice, setGeolocationNotice] = useState<string | null>(null);
  const [liveReadFailed, setLiveReadFailed] = useState(false);
  const [isCentered, setIsCentered] = useState(true);
  const [focusBus, setFocusBus] = useState(!preview);
  // Route overview also centres the camera, but on the route, not the bus.
  const followingBus = isCentered && focusBus;
  const [inspectedStopId, setInspectedStopId] = useState<string | null>(null);
  const arrivalTimestampsRef = useRef<Record<string, number>>({});
  const routeStops = useMemo(() => {
    return route.stops?.map(s => ({ lat: s.lat, lng: s.lng })) ?? [];
  }, [route.stops]);
  // Dynamic reroute geometry is fetched once per route version from a
  // version-keyed sibling node (`activeRouteGeometry`), so the high-frequency
  // activeBuses child never carries the full polyline.
  const dynamicGeometries = useDynamicRouteGeometries(buses);
  // Each bus keeps its own geometry and next-stop progress.
  const etaMarkerSelections = useRef(new Map<string, LiveBusMarkerSelection>());
  const etaSelectionInputs = useRef(new Map<string, IncomingBusData>());
  const etaBusPositions = useRef(new Map<string, {
    path: readonly LatLng[]; point: LatLng; heading: number;
    routeVersion: number | undefined; direction: unknown; position: number | null;
    sessionId: string | undefined; nextStopIndex: number; stopPositions: ReadonlyMap<string, number | null>;
  }>());
  const stopProjectionCache = useRef(new StopProjectionCache());
  // Per-bus speed history is not route state: a route save mid-ride must not
  // restart every bus's stability gate (and blank every ETA for 45 s or more).
  const etaSpeeds = useRef(new Map<string, VehicleSpeedSmoother>());
  const etaCarry = useRef(new Map<string, EtaCarryForward>());
  useEffect(() => {
    const selections = etaMarkerSelections.current;
    const inputs = etaSelectionInputs.current;
    const positions = etaBusPositions.current;
    const projections = stopProjectionCache.current;
    // Carried ETA ceilings are per stop, so they are route state and go too.
    const carried = etaCarry.current;
    return () => {
      carried.clear();
      selections.clear();
      inputs.clear();
      positions.clear();
      projections.clear();
    };
  }, [route.id, route.rideDirection, route.configVersion, route.geometryVersion]);
  // Backend active geometry is already ordered in travel direction; direction-
  // specific reversePolyline stays in Z→A order. Only legacy forward-only
  // geometry is reversed for a reverse ride (handled in mapRouteGeometry).
  const routePath = useMemo(
    () => decodeRoutePathForDisplay(route, null),
    [route],
  );
  const [repairedRoadPath, setRepairedRoadPath] = useState<LatLng[]>([]);
  const roadPath = useMemo(
    () => repairedRoadPath.length >= 2 ? repairedRoadPath :
      routeDisplayPath(route.polylineQuality === "HIGH_QUALITY" ? route.polyline : undefined, [], true),
    [repairedRoadPath, route.polyline, route.polylineQuality],
  );
  // Once both From and To are chosen, only that segment stays emphasised (#675).
  const highlightRange = useMemo(() => {
    if (!selectedBoardingStopId || !selectedDestinationStopId) return undefined;
    const from = route.stops.findIndex(stop => stop.id === selectedBoardingStopId);
    const to = route.stops.findIndex(stop => stop.id === selectedDestinationStopId);
    return from >= 0 && to > from ? { from, to } : undefined;
  }, [route.stops, selectedBoardingStopId, selectedDestinationStopId]);
  const onConfiguredGeometryReady = useCallback((path: LatLng[]) => {
    setRepairedRoadPath(path);
  }, []);
  const geometryUnavailable = !preview && [...buses.values()].some(bus =>
    bus.routeSource === "dynamic-reroute"
      ? !dynamicGeometries.has(bus.busId)
      : roadPath.length < 2,
  );
  const anyGeometryAvailable = [...buses.values()].some(bus => bus.routeSource === "dynamic-reroute"
    ? dynamicGeometries.has(bus.busId) : roadPath.length >= 2);
  const aggregateArrivals = !selectedBusKey && buses.size > 1;
  // A fleet has no single progress index. A selected/sole bus always follows
  // its current publication, including corrections and session replacement.
  const progressBus = !preview && buses.size === 1 ? buses.values().next().value : undefined;
  // With several unselected buses a stop is only behind the fleet when it is
  // behind every one of them, so publish the least advanced bus's index (#751).
  // Any bus without a valid index, or on a rerouted itinerary whose indices are
  // not comparable, withholds it rather than guessing.
  const fleetStopIndex = (() => {
    if (preview || buses.size < 2) return undefined;
    let least: number | undefined;
    for (const bus of buses.values()) {
      const index = bus.routeSource === "dynamic-reroute" ? undefined : publishedStopIndex(bus.currentStopIndex, route.stops.length);
      if (index === undefined) return undefined;
      least = least === undefined ? index : Math.min(least, index);
    }
    return least;
  })();
  const activeBusStopIndex = progressBus
    ? publishedStopIndex(progressBus.currentStopIndex, route.stops.length) : fleetStopIndex;

  // ── Passenger geolocation (read-only — ESP32 is sole source for bus GPS) ──
  // DPDP notice before consent: explain location use before the browser asks.
  // Tracking keeps working without it; an earlier grant starts immediately.
  const [locationChoice, setLocationChoice] = useState<LocationChoice>("unknown");
  useEffect(() => {
    if (!navigator.geolocation || !offerLocation) return;
    let active = true;
    let status: PermissionStatus | undefined;
    const fallback = (): LocationChoice => locationDeclined() ? "declined" : "ask";
    // A blocked permission cannot reopen the browser prompt, so do not offer it.
    const apply = (state: PermissionState | undefined) =>
      setLocationChoice(state === "granted" ? "allowed" : state === "denied" ? "declined" : fallback());
    // Follow changes made in browser settings while the map stays open.
    const onChange = () => { if (active) apply(status?.state); };
    Promise.resolve(navigator.permissions?.query({ name: "geolocation" }))
      .then(result => {
        if (!active) return;
        status = result;
        apply(result?.state);
        result?.addEventListener?.("change", onChange);
      })
      .catch(() => { if (active) setLocationChoice(fallback()); });
    return () => {
      active = false;
      status?.removeEventListener?.("change", onChange);
    };
  }, [offerLocation]);
  const declineLocation = () => {
    try {
      sessionStorage.setItem(LOCATION_NOTICE_KEY, "declined");
    } catch {
      // The notice simply returns next time.
    }
    setLocationChoice("declined");
  };
  const privacyNotice = UNIVERSITY_LINKS.find(link => link.label === "Privacy notice" && link.href);

  useEffect(() => {
    if (locationChoice !== "allowed" || !navigator.geolocation) {
      return;
    }
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        setPassengerLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setGeolocationNotice(null);
      },
      (error) => {
        setGeolocationNotice(
          error.code === error.PERMISSION_DENIED
            ? "Allow location access to show your walking ETA."
            : "Your location is temporarily unavailable.",
        );
      },
      { enableHighAccuracy: false, maximumAge: 30_000, timeout: 10_000 }
    );
    return () => navigator.geolocation.clearWatch(watchId);
  }, [locationChoice]);

  const walkMinutesToTarget = useMemo(() => {
    if (!passengerLocation || selectedDestinationStopId !== targetStop.id) return undefined;
    const dist = getDistanceMeters(passengerLocation, targetStop);
    return Math.ceil(dist / WALKING_M_PER_MIN);
  }, [passengerLocation, selectedDestinationStopId, targetStop]);


  // ── RTDB subscription: filtered by routeId ───────────────────────────────
  useEffect(() => {
    const unsubscribe = subscribeRouteBuses(route.id, (snapshot) => {
        setLiveReadFailed(false);
        const allData = snapshot as Record<string, unknown> | null;
        const now = serverNow();
        const currentRoute = routeRef.current;

        if (!allData) {
          previousBusesRef.current = new Map();
          arrivalTimestampsRef.current = {};
          setStopETAs({}); setBoardingSignalKey(NO_BOARDING_SIGNAL);
          setBuses(new Map());
          return;
        }

        const activeBuses = new Map<string, IncomingBusData>();

        Object.entries(allData).forEach(([key, incoming]) => {
          const normalized = normalizePassengerMapBus(key, incoming, now);
          if (
            !normalized ||
            normalized.routeId !== currentRoute.id ||
            (selectedBusKey && passengerLiveBusSelectionKey(normalized) !== selectedBusKey) ||
            (!preview && !directionsMatch(normalized.direction, currentRoute.rideDirection))
          ) return;
          const nextBus: IncomingBusData = {
            ...normalized,
            ...(preview ? { direction: undefined, matchedLocation: undefined, mapMatchSeq: undefined, mapMatchSampledAt: undefined, routeSource: undefined } : {}),
            heading: normalizeHeading(normalized.heading),
          };

          const bus = reusePassengerMapBus(previousBusesRef.current.get(nextBus.busId), nextBus);
          activeBuses.set(bus.busId, bus);

        });
        previousBusesRef.current = activeBuses;
        if (activeBuses.size === 0) {
          arrivalTimestampsRef.current = {};
          setStopETAs({}); setBoardingSignalKey(NO_BOARDING_SIGNAL);
        }
        setBuses((previous) => previous.size === activeBuses.size &&
          [...activeBuses].every(([id, bus]) => previous.get(id) === bus)
          ? previous : activeBuses);
      }, (error) => {
        console.warn("[RTDB] activeBuses read failed:", error.message);
        setLiveReadFailed(true);
      });

    return () => {
      unsubscribe();
    };
  }, [route.id, route.rideDirection, route.configVersion, route.stops, resumeGeneration, preview, selectedBusKey]);

  // One clock publication; the calculation effect owns arrival labels.
  const updateUI = useCallback(() => {
    setUiNow(serverNow());
  }, []);

  // Re-estimate as soon as a bus stops (or starts) being trackable, not at the
  // next 15 s tick: a lost bus must never remain the earliest arrival.
  const trackableBusKey = [...buses.values()].filter(bus => {
    const state = liveBusHealth(bus).state;
    return state === "live" || state === "delayed";
  }).map(bus => bus.busId).join(",");
  useEffect(() => {
    if (preview || !route.stops || route.stops.length === 0 || buses.size === 0) {
      // No bus to compute arrivals for (route empty or bus gone): clear any
      // previous route's arrival timestamps so stale countdowns never outlive
      // the bus that produced them (#67).
      etaCarry.current.clear();
      if (Object.keys(arrivalTimestampsRef.current).length > 0) {
        arrivalTimestampsRef.current = {};
        let cancelled = false;
        queueMicrotask(() => { if (!cancelled) { setStopETAs({}); setBoardingSignalKey(NO_BOARDING_SIGNAL); } });
        return () => { cancelled = true; };
      }
      return;
    }

    const calculateETAs = () => {
      const now = serverNow();
      for (const id of etaMarkerSelections.current.keys()) {
        if (!buses.has(id)) {
          etaMarkerSelections.current.delete(id);
          etaSelectionInputs.current.delete(id);
          etaBusPositions.current.delete(id);
          etaSpeeds.current.delete(id);
        }
      }
      const newArrivals: Record<string, number> = {};
      const arriving = new Set<string>();
      const withinMinute = new Set<string>();
      // Buses whose carried ETAs continue; every other bus loses them (#666).
      const carriedBuses = new Set<string>();

      for (const bus of Array.from(buses.values())) {
        // Only a live (or briefly delayed) trustworthy fix earns a precise ETA.
        const health = liveBusHealth(bus, now).state;
        if (health !== "live" && health !== "delayed") continue;
        const publishedNextStopIndex = publishedStopIndex(bus.currentStopIndex, route.stops.length);
        if (publishedNextStopIndex === undefined) continue;
        // Vehicle-based only: no ETA until the smoothed speed is stable (#666).
        let smoother = etaSpeeds.current.get(bus.busId);
        if (!smoother) etaSpeeds.current.set(bus.busId, smoother = new VehicleSpeedSmoother());
        const vehicleSpeedKmh = smoother.update(bus.timestamp, bus.speed, now);
        // Each bus projects its position and stops along ITS OWN path so a
        // dynamic reroute on one bus never shifts another bus's ETA. Dynamic
        // geometry is fetched once per route version; until it resolves the
        // bus falls back to the shared configured path.
        if (bus.routeSource === "dynamic-reroute" && !dynamicGeometries.has(bus.busId)) continue;
        const dynamicFirstStopIndex = bus.routeSource === "dynamic-reroute"
          ? dynamicGeometries.get(bus.busId)?.firstStopIndex : undefined;
        // A reroute that left out stops the bus had passed starts its line, and
        // its ETAs and dwell count, at its own first stop (#659).
        const nextStopIndex = etaItineraryStartIndex(publishedNextStopIndex, dynamicFirstStopIndex);
        const remainingStops = route.stops.slice(nextStopIndex);
        if (remainingStops.length === 0) continue;
        const busPath = busEtaPath(bus.busId, dynamicGeometries, roadPath);
        if (busPath.length < 2) continue;
        const previousSelection = etaMarkerSelections.current.get(bus.busId);
        const selection = etaSelectionInputs.current.get(bus.busId) === bus &&
          previousSelection && (previousSelection.pendingUntil === undefined || now < previousSelection.pendingUntil)
          ? previousSelection
          : selectLiveBusMarkerPosition(bus, previousSelection, now);
        etaMarkerSelections.current.set(bus.busId, selection);
        etaSelectionInputs.current.set(bus.busId, bus);
        const busPoint = selection.position ?? { lat: bus.lat, lng: bus.lng };
        const geometryKey = bus.routeSource === "dynamic-reroute"
          ? ["dynamic", bus.busId, bus.routeVersion]
          : ["configured", route.id, route.geometryVersion];
        const projectionKey = JSON.stringify([...geometryKey, route.rideDirection, route.configVersion]);
        const stopPositions = stopProjectionCache.current.positions(
          projectionKey, busPath, route.stops,
          dynamicFirstStopIndex ?? 0,
        );
        const cachedPosition = etaBusPositions.current.get(bus.busId);
        // The same coordinate/heading can belong to another loop visit.
        // Reuse only the same session, authoritative leg and itinerary revision.
        const busPathPosition = cachedPosition?.path === busPath &&
          cachedPosition.point.lat === busPoint.lat && cachedPosition.point.lng === busPoint.lng &&
          cachedPosition.heading === bus.heading && cachedPosition.routeVersion === bus.routeVersion &&
          cachedPosition.direction === bus.routeDirection && cachedPosition.sessionId === bus.sessionId &&
          cachedPosition.nextStopIndex === nextStopIndex && cachedPosition.stopPositions === stopPositions
          ? cachedPosition.position
          : stopProjectionCache.current.busPosition(projectionKey, busPoint, bus.heading, nextStopIndex);
        etaBusPositions.current.set(bus.busId, {
          path: busPath, point: busPoint, heading: bus.heading,
          routeVersion: bus.routeVersion, direction: bus.routeDirection, position: busPathPosition,
          sessionId: bus.sessionId, nextStopIndex, stopPositions,
        });
        const rawArrivals = busStopArrivalTimestamps({
          busPoint,
          heading: bus.heading,
          speedKmh: vehicleSpeedKmh ?? bus.speed,
          path: busPath,
          remainingStops,
          now,
          stopPositions,
          busPathPosition,
        });
        // Boarding reads the estimate itself, rounded up as the published
        // minutes are: 0 is at the stop's point, 1 is at most 60 s away.
        for (const [stopId, arrivalTimestamp] of Object.entries(rawArrivals)) {
          const minutes = Math.ceil((arrivalTimestamp - now) / 60_000);
          if (minutes <= 0) arriving.add(stopId);
          if (minutes <= 1) withinMinute.add(stopId);
        }
        if (vehicleSpeedKmh === null) continue;
        // A one-minute wobble may not raise a displayed minute while a live bus
        // moves at normal speed (#666). A delayed fix shows the estimate as is.
        let arrivals = rawArrivals;
        if (health === "live") {
          let carry = etaCarry.current.get(bus.busId);
          if (!carry) etaCarry.current.set(bus.busId, carry = new EtaCarryForward());
          arrivals = carry.apply(rawArrivals, {
            now, fixAt: bus.timestamp, fixKmh: bus.speed,
            resetKey: JSON.stringify([geometryKey, bus.sessionId, bus.routeDirection]),
          });
          carriedBuses.add(bus.busId);
        }
        for (const [stopId, arrivalTimestamp] of Object.entries(arrivals)) {
          if (
            !newArrivals[stopId] ||
            arrivalTimestamp < newArrivals[stopId]
          ) {
            newArrivals[stopId] = arrivalTimestamp;
          }
        }
      }
      // A skipped, unstable, delayed or departed bus starts afresh next time.
      for (const id of [...etaCarry.current.keys()]) {
        if (!carriedBuses.has(id)) etaCarry.current.delete(id);
      }

      arrivalTimestampsRef.current = newArrivals;
      setBoardingSignalKey(JSON.stringify([[...arriving].sort(), [...withinMinute].sort()]));
      // Publish arrival labels without advancing the clock from this effect.
      // The independent timer advances uiNow; feeding it back here loops.
      setStopETAs(Object.fromEntries(Object.entries(newArrivals).map(([id, time]) =>
        [id, Math.max(0, Math.ceil((time - now) / 60_000))],
      )));
    };

    calculateETAs();
  }, [
    buses,
    uiNow,
    preview,
    route.id,
    route.rideDirection,
    route.configVersion,
    route.geometryVersion,
    route.stops,
    roadPath,
    dynamicGeometries,
    trackableBusKey,
  ]);

  // ── ETA Smooth Interpolation ───────────────────────────────────────────────
  useEffect(() => {
    const interval = setInterval(updateUI, 15_000);
    return () => clearInterval(interval);
  }, [updateUI]);

  // The health clock re-renders exactly when a silent bus crosses a threshold,
  // with no new snapshot and no running backend needed. Evaluate against the
  // actual clock on every render: a new fix can be newer than the last tick.
  const busList = useMemo(() => [...buses.values()], [buses]);
  useLiveHealthClock(busList);
  const busHealth = new Map(busList.map(bus => [bus.busId, liveBusHealth(bus)] as const));
  const isTrackable = (bus: IncomingBusData) => {
    const state = busHealth.get(bus.busId)?.state;
    return liveUpdatesAvailable !== false && (state === "live" || state === "delayed");
  };
  const signalLostBuses = busList.filter(bus => !isTrackable(bus));
  const worstHealth = busList.map(bus => busHealth.get(bus.busId)!)
    .reduce<LiveBusHealth | undefined>((worst, health) =>
      !worst || HEALTH_SEVERITY[health.state] > HEALTH_SEVERITY[worst.state] ? health : worst, undefined);
  const healthNotice = worstHealth && worstHealth.state !== "live" ? describeLiveBusHealth(worstHealth) : undefined;
  // "Bus is here" claims a current position: never from a silent or GPS-lost bus.
  const activeBusProgress = progressBus ? stopProgress(route.stops.length,
    isTrackable(progressBus) ? progressBus : { ...progressBus, atStopIndex: undefined }) : undefined;
  const rerouteNotice = useMemo(() => {
    return passengerRerouteNotice([...buses.values()].map((bus) => bus.routeState));
  }, [buses]);

  const mapCenter = useMemo(() => ({ lat: targetStop.lat, lng: targetStop.lng }), [targetStop.lat, targetStop.lng]);
  const firstBus = useMemo(() => Array.from(buses.values())[0], [buses]);
  const firstBusMarker = useLiveBusMarkerPosition(firstBus);
  const estimatesUnavailable = liveReadFailed || !liveUpdatesAvailable ? "Updates unavailable"
    : signalLostBuses.length === buses.size && buses.size > 0
      ? busList.every(bus => busHealth.get(bus.busId)?.state === "gnss_lost") ? "GPS signal lost" : "Live tracking lost"
    // Paused automatic service has fresh location but no live ride progress.
    : buses.size > 0 && [...buses.values()].every(isAutomaticServicePaused) ? "Tracking paused"
    : preview ? (firstBus?.sessionId ? "Direction pending" : "Service not started")
    : buses.size === 0 ? "Waiting for bus"
    : progressBus && activeBusStopIndex === undefined ? "Stop progress unavailable"
    : !anyGeometryAvailable ? "Route unavailable" : undefined;
  const estimateContext = stopEstimateContext(route, selectedBusKey, buses.size === 1 ? firstBus?.routeVersion : undefined);
  const atStopIndex = activeBusProgress?.atStopIndex;
  const unobservedKey = activeBusProgress?.states.flatMap((state, index) => state === "unobserved" ? [index] : []).join(",") ?? "";
  useEffect(() => {
    const unobservedStopIndices = unobservedKey ? unobservedKey.split(",").map(Number) : undefined;
    onStopEstimatesChange?.({ context: estimateContext, minutes: estimatesUnavailable ? {} : stopETAs,
      ...(!estimatesUnavailable ? boardingSignals(boardingSignalKey) : {}),
      nextStopIndex: activeBusStopIndex, unavailable: estimatesUnavailable,
      ...(atStopIndex !== undefined ? { atStopIndex } : {}),
      ...(unobservedStopIndices ? { unobservedStopIndices } : {}) });
  }, [onStopEstimatesChange, estimateContext, estimatesUnavailable, stopETAs, boardingSignalKey, activeBusStopIndex, atStopIndex, unobservedKey]);
  // Follow mode frames the bus together with the stop it is heading for (#673).
  const nextStopData = activeBusProgress?.nextStopIndex === undefined ? undefined : route.stops[activeBusProgress.nextStopIndex];
  const nextStopLat = nextStopData?.lat, nextStopLng = nextStopData?.lng;
  const followNextStop = useMemo(() => nextStopLat === undefined || nextStopLng === undefined ? undefined : { lat: nextStopLat, lng: nextStopLng }, [nextStopLat, nextStopLng]);
  const centerTarget = useMemo(() => {
    return firstBusMarker.position ?? mapCenter;
  }, [firstBusMarker.position, mapCenter]);

  return (
    <div ref={mapRootRef} data-passenger-map className="relative h-full w-full" style={{ "--tracking-controls-inset": `${controlsInset}px` } as CSSProperties}>
      <div data-map-notices className="pointer-events-none absolute left-4 right-20 z-40 flex flex-col gap-2" style={{ top: "calc(var(--tracking-controls-inset, 0px) + 16px)" }}>
      {(liveReadFailed || (!liveUpdatesAvailable && !liveUpdatesReconnecting)) && (
        <div className="pp-notice" data-tone="warning" role="alert">
          <WifiOff className="w-4 h-4" aria-hidden="true" />
          <span>Live bus updates are unavailable. Check your connection and reload to retry.</span>
        </div>
      )}
      {preview && buses.size === 0 && !liveReadFailed && (
        <div className="pp-notice" role="status">
          <MapPin className="w-4 h-4" aria-hidden="true" />
          <span>Waiting for live location. The configured route remains available.</span>
        </div>
      )}
      {/* Telemetry silence does not identify which component failed. */}
      {!liveReadFailed && liveUpdatesAvailable && healthNotice && (
        <div>
          <div className="pp-notice" data-tone={healthNotice.tone === "danger" ? "danger" : "warning"}>
            <WifiOff className="w-4 h-4" aria-hidden="true" />
            <span>
              {/* Only the title is live: the summary's age ticks every few seconds and must not be re-read (SR-04). */}
              <span className="pp-notice-title" {...(announceHealth ? { role: "status", "aria-live": "polite" as const } : {})}>{healthNotice.title}</span>
              <span className="pp-notice-detail">{healthNotice.summary}</span>
            </span>
          </div>
        </div>
      )}
      {!liveReadFailed && rerouteNotice && signalLostBuses.length === 0 && (
        <div role="status">
          <div className="pp-notice" data-tone="warning">
            <Navigation className="h-4 w-4" aria-hidden="true" />
            <span className="pp-notice-title">{rerouteNotice}</span>
          </div>
        </div>
      )}
      {!liveReadFailed && geolocationNotice && signalLostBuses.length === 0 && !rerouteNotice && (
        <div role="status">
          <div className="pp-notice">
            <Navigation className="w-4 h-4" aria-hidden="true" />
            <span>{geolocationNotice}</span>
          </div>
        </div>
      )}
      {!liveReadFailed && locationChoice === "ask" && (
        <section className="pp-notice" aria-label="Location">
          <MapPin className="w-4 h-4" aria-hidden="true" />
          <span>
            <span className="pp-notice-title">Show your walking time?</span>
            <span className="pp-notice-detail">
              Eki can use your location to estimate the walk to your stop. It stays on this device, and live tracking works without it.
              {privacyNotice && <> <a className="underline underline-offset-2" href={privacyNotice.href} target="_blank" rel="noopener noreferrer">Privacy notice<span className="sr-only"> (opens in a new tab)</span></a></>}
            </span>
            <span className="pp-notice-actions">
              <button type="button" className="pp-btn-primary" onClick={() => setLocationChoice("allowed")}>Allow location</button>
              <button type="button" className="pp-btn-secondary" onClick={declineLocation}>Not now</button>
            </span>
          </span>
        </section>
      )}

      </div>
      <div className="absolute inset-0 z-0" style={{ background: "var(--surface-0)" }} onPointerDown={() => setIsCentered(false)} onTouchStart={() => setIsCentered(false)}>
        {/* reuseMaps: a remount (context key change, leaving/reopening tracking) reattaches the cached google.maps.Map instead of a new billable map load. See config/maps.ts. */}
        <GoogleMap
          mapId={MAPS_MAP_ID}
          reuseMaps
          defaultCenter={centerTarget}
          defaultZoom={15}
          style={{ width: "100%", height: "100%" }}
          {...MAP_OPTIONS}
          backgroundColor="#f2efec"
        >
          <MapCenterer target={centerTarget} nextStop={followNextStop} isCentered={isCentered}
            controlsInset={controlsInset}
            previewPoints={!focusBus ? (routePath.length ? routePath : routeStops) : undefined}
            hasBus={Boolean(firstBusMarker.position)} />
          <DirectionsRoute
            key={`${route.id}:${route.rideDirection}:configured`}
            routeId={route.id}
            stops={routeStops}
            polyline={route.polyline}
            polylineQuality={route.polylineQuality}
            color={ROUTE_PALETTE.active}
            palette={ROUTE_PALETTE}
            hasBuses={buses.size > 0}
            direction={route.rideDirection}
            nextStopIndices={preview ? undefined : [...buses.values()].filter(bus => bus.routeSource !== "dynamic-reroute").flatMap(bus => {
              const index = publishedStopIndex(bus.currentStopIndex, route.stops.length);
              return index === undefined ? [] : [index];
            })}
            progressDistanceM={!preview && buses.size === 1 && firstBus && firstBus.routeSource !== "dynamic-reroute" &&
              firstBusMarker.decision === "matched" && !firstBusMarker.uncertain &&
              (firstBus.matchedLocation?.matchConfidence ?? 0) >= 0.7 && firstBus.routeGeometryVersion === route.geometryVersion &&
              isTrackable(firstBus)
              ? firstBus?.matchedLocation?.alongRouteDistanceM : undefined}
            completedStopIndex={progressBus?.routeSource === "dynamic-reroute" ? activeBusStopIndex : undefined}
            hideRemaining={progressBus?.routeSource === "dynamic-reroute"}
            progressContext={progressBus ? JSON.stringify([progressBus.sessionId, route.id, route.rideDirection, route.configVersion, route.geometryVersion]) : undefined}
            onGeometryReady={onConfiguredGeometryReady}
            highlightRange={highlightRange}
          />

          {[...dynamicGeometries.entries()].map(([busId, geometry]) => {
            const bus = buses.get(busId);
            if (!bus || preview) return null;
            const index = publishedStopIndex(bus.currentStopIndex, route.stops.length);
            return <DirectionsRoute
              key={`${busId}:${buses.get(busId)?.routeVersion}`}
              stops={routeStops}
              polyline={geometry.polyline}
              polylineQuality="HIGH_QUALITY"
              color={ROUTE_PALETTE.active}
              palette={ROUTE_PALETTE}
              hasBuses
              nextStopIndices={index === undefined ? [] : [index]}
              firstStopIndex={geometry.firstStopIndex ?? -1}
              progressDistanceM={buses.size === 1 && firstBusMarker.decision === "matched" && !firstBusMarker.uncertain &&
                (bus.matchedLocation?.matchConfidence ?? 0) >= 0.7 &&
                isTrackable(bus) ? bus.matchedLocation?.alongRouteDistanceM : undefined}
              direction={route.rideDirection}
            />;
          })}

          {/* Bus markers */}
          {Array.from(buses.values()).map(bus => (
            <BusMarker key={bus.busId} bus={bus} signalLost={!isTrackable(bus)} gnssLost={busHealth.get(bus.busId)?.state === "gnss_lost"}
              delayed={busHealth.get(bus.busId)?.state === "delayed"} />
          ))}

          {/* Ordinary stops stay compact; labels are reserved for the current selection. */}
          {route.stops?.map((stop, i) => {
            const isTarget = stop.id === selectedDestinationStopId;
            const isBoarding = stop.id === selectedBoardingStopId;
            const visit = activeBusProgress?.states[i];
            const isPast = isBehindBus(visit);
            const isAt = visit === "at";
            const visitLabel = stopVisitLabel(visit)?.toLowerCase();
            const showLabel = isTarget || isBoarding || isAt || i === activeBusProgress?.nextStopIndex || stop.id === inspectedStopId;
            return <AdvancedMarker key={`stop-${stop.id || i}`} position={{lat:stop.lat,lng:stop.lng}} anchorLeft="-50%" anchorTop="-50%" zIndex={isAt ? 30 : undefined}>
              <button type="button" aria-label={`Show stop ${stop.name}${visitLabel ? ` — ${visitLabel}` : ""}`} title={`${stop.name}${visitLabel ? ` — ${visitLabel}` : ""}`}
                onClick={() => setInspectedStopId(stop.id)} onFocus={() => setInspectedStopId(stop.id)}
                // Inspecting a stop is not a manual pan; keep following the bus.
                onPointerDown={event => event.stopPropagation()} onTouchStart={event => event.stopPropagation()}
                className="relative flex size-11 items-center justify-center">
                <span className="pp-stop-dot flex size-6 items-center justify-center rounded-full border-2 text-[12px] font-bold shadow-sm"
                  data-state={isAt ? "here" : isPast ? "passed" : "upcoming"}
                  style={{borderStyle: visit === "unobserved" ? "dashed" : "solid",
                    outline:isTarget || isBoarding ? "2px solid var(--text-primary)" : undefined, outlineOffset: 1}}>{stopLabel(i)}</span>
                {showLabel && <span className="pp-stop-label">{isAt ? `At ${stop.shortName || stop.name}` : isPast ? `${stop.shortName || stop.name} · Passed` : stop.shortName || stop.name}</span>}
              </button>
            </AdvancedMarker>;
          })}
        </GoogleMap>
      </div>



      <div data-map-camera-controls className="absolute right-4 z-40 flex flex-col gap-2" style={{ top: "calc(var(--tracking-controls-inset, 0px) + 16px)" }}>
        <button
          disabled={!firstBusMarker.position}
          onClick={() => { setFocusBus(true); setIsCentered(true); }}
          type="button"
          className="pp-map-button"
          data-active={followingBus}
          aria-label="Center on bus"
          aria-pressed={followingBus}
        >
          <Navigation className="w-5 h-5" aria-hidden="true" fill={followingBus ? "currentColor" : "none"} />
        </button>
        <button type="button" aria-label="Show route overview" onClick={() => {setFocusBus(false);setIsCentered(true);}}
          className="pp-map-button">
          <RouteOverviewIcon className="size-5" aria-hidden="true" />
        </button>
      </div>

      <RouteTimelineSheet
        route={route}
        preview={preview}
        targetStopId={selectedDestinationStopId ?? ""}
        boardingStopId={selectedBoardingStopId}
        activeBusId={null}
        stopETAs={estimatesUnavailable ? {} : stopETAs}
        walkMinutesToTarget={walkMinutesToTarget}
        currentStopIndex={activeBusStopIndex}
        atStopIndex={activeBusProgress?.atStopIndex}
        unobservedStopIndices={unobservedKey ? unobservedKey.split(",").map(Number) : undefined}
        aggregateArrivals={aggregateArrivals}
        geometryUnavailable={geometryUnavailable}
        live={Boolean(progressBus && liveUpdatesAvailable !== false && busHealth.get(progressBus.busId)?.state === "live")}
      />
    </div>
  );
}

export default function PassengerMap(props: PassengerMapProps) {
  if (!props.route) {
    return <div style={{ position: "relative", width: "100%", height: "100%", background: "var(--surface-0)" }} />;
  }
  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }}>
      <PassengerMapInner
        key={`${props.route.id}:${props.route.rideDirection}:${props.preview ? "preview" : "ride"}:${props.selectedBusKey ?? "all"}`}
        targetStop={props.targetStop}
        route={props.route}
        resumeGeneration={props.resumeGeneration}
        preview={props.preview}
        selectedBusKey={props.selectedBusKey}
        selectedDestinationStopId={props.selectedDestinationStopId}
        selectedBoardingStopId={props.selectedBoardingStopId}
        offerLocation={props.offerLocation}
        onStopEstimatesChange={props.onStopEstimatesChange}
        liveUpdatesAvailable={props.liveUpdatesAvailable}
        liveUpdatesReconnecting={props.liveUpdatesReconnecting}
        announceHealth={props.announceHealth}
      />
    </div>
  );
}
