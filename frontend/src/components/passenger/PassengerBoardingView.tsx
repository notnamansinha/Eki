"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRight, Check, ChevronLeft, Loader2, MapPin } from "lucide-react";
import { RouteData } from "@/hooks/useRoutes";
import { errorMessage } from "@/lib/errors";
import { auth } from "@/lib/firebaseAuth";
import { ApiError, apiRequest } from "@/lib/apiClient";
import { withTimeout } from "@/lib/promiseTimeout";
import { getAuthVerificationGeneration } from "@/lib/authState";
import { stopEstimateLabel, type PassengerStopEstimates } from "@/lib/passengerStopEstimates";
import { describeLiveBusHealth, formatUpdateAge, type LiveBusHealth } from "@/lib/liveBusHealth";
import { isBehindBus, stopProgress } from "@/lib/stopProgress";
import { stopLabel } from "@/lib/stopLabel";
import { boardDemoRide } from "@/lib/demoRide";
import { useBoardingProximity } from "@/lib/boardingProximity";
import StopPickerSheet, { type PickerField, type PickerStop } from "./StopPickerSheet";

/** A trip: where the passenger boards and where they get off. */
export interface TripStops {
  boardingStopId: string;
  alightingStopId: string;
}

/**
 * What a bar for one ride has already done, kept by its parent so a bar
 * mounted again for that ride (after another route, say) does not repeat it:
 * the last boarding attempt that finished, the trip whose bus reached
 * the boarding stop's point on the road, and how many proximity attempts
 * (#668) a boarding stop has had.
 */
export interface BoardingAttempts {
  settled?: string;
  reached?: string;
  near?: { key: string; attempt: number };
}

interface Props {
  /** Absent until the bus starts its ride; stops can be chosen, and boarding waits with `boardingBlockedReason`. */
  sessionId?: string;
  route: RouteData;
  tripState: "pre_departure" | "in_service";
  destinationStopId?: string;
  /**
   * A boarding stop chosen earlier (before the ride started, or before the
   * route was left), kept when this view is mounted for the ride; a new value
   * (the route opened again) replaces the bar's, as `destinationStopId` does.
   */
  initialBoardingStopId?: string;
  /**
   * False while the ride's direction is unknown: `route` is then in configured
   * order, so a trip may be chosen either way round and fits the bus once its
   * direction is known.
   */
  rideOrderKnown?: boolean;
  stopEstimates?: PassengerStopEstimates;
  restoredBoarding?: { boardingStopId: string; alightingStopId: string | null };
  /** Location freshness of this bus; lifecycle alone never means "live". */
  liveHealth?: LiveBusHealth;
  /** Last known bus position; with the passenger's own, it lets boarding start when stop progress lags. */
  busPosition?: { lat: number; lng: number };
  /** Boarding needs live tracking; the card stays mounted while it returns. */
  boardingBlockedReason?: string;
  /** The demo ride boards without a location check or a join request. */
  demo?: boolean;
  /** With `demo`, word notices as a real ride (the app tour). The demo ride says it is a demo. */
  realWording?: boolean;
  /** The app tour chooses both stops, as a passenger would; each new object is applied once. */
  presetTrip?: TripStops;
  onDestinationStopChange?: (stopId: string) => void;
  /** Lets the map label the chosen boarding stop. */
  onBoardingStopChange?: (stopId: string) => void;
  /** Read on mount: what an earlier bar for this ride already tried (FR-PAS-052: one attempt per stage). */
  attempts?: BoardingAttempts;
  /** Each change, to merge into what the parent keeps for this ride. */
  onAttemptsChange?: (change: BoardingAttempts) => void;
  /** The trip the server just confirmed, so a view mounted later for this ride can show it. */
  onJoined?: (trip: { boardingStopId: string; alightingStopId: string | null }) => void;
}

type JoinState = "idle" | "joining" | "joined" | "error";
/** How far the bus has come to the boarding stop; each stage is a chance to board. */
type ArrivalStage = "arriving" | "at" | "left";

const PREPARATION_TIMEOUT_MS = 10_000;
/** While the browser's location prompt is open, the passenger may still be answering it. */
const PERMISSION_PROMPT_TIMEOUT_MS = 60_000;
const BOARDING_API_TIMEOUT_MS = 10_000;
/** The full From → To bar stays up this long after both stops are set, then slides into the drawer. */
export const TRIP_DOCK_DELAY_MS = 900;
/** Shown in the drawer until the first join, so it comes before the browser's location prompt. */
export const LOCATION_NOTICE = "While you wait at your stop, Eki compares your location with the bus on your device. Your location is sent only when Eki tries to mark you on board.";
export const DEMO_NOTICE = "Demo ride: you are marked on board when the bus reaches your stop. Your location is not used.";
const JOINING_NOTICE = "The bus has reached your stop. Checking your location to mark you on board…";
const ARRIVING_NOTICE = "The bus is almost at your stop. Checking your location to mark you on board…";
const TOO_FAR_NOTICE = "You are not close enough to the bus yet. Eki will check again when it reaches your stop.";
/** `code` on the join route's 403 when the passenger is beyond the boarding radius (backend API §3.6.1). */
const TOO_FAR_FROM_BUS = "TOO_FAR_FROM_BUS";
const LOCATION_OFF_NOTICE = "Turn on location to board.";
/** "850 m", or from 1 km "1.2 km": "12340 m" is hard to read at a glance. */
export function formatBusDistance(metres: number): string {
  return metres < 1_000 ? `${metres} m` : `${Number((metres / 1_000).toFixed(1))} km`;
}
const WAITING_STATUS = "Waiting for the bus";
const waitingNotice = (metres: number) => `${WAITING_STATUS} \u2014 you\u2019re ${formatBusDistance(metres)} away.`;
const UPDATING_NOTICE = "Updating your stops…";
const DEMO_JOINING_NOTICE = "The demo bus has reached your stop. Marking you on board…";
const TRIP_PASSED_NOTICE = "This bus has passed your stops. Choose stops ahead of it.";

function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(value => {
      signal.removeEventListener("abort", abort); resolve(value);
    }, error => {
      signal.removeEventListener("abort", abort); reject(error);
    });
  });
}

function getCurrentPosition(): Promise<{ lat: number; lng: number; accuracy: number }> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("Location services are unavailable."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy: position.coords.accuracy,
      }),
      error => reject(new Error(error.code === 1
        ? "Location access is required to board this bus."
        : error.code === 3
          ? "Location acquisition timed out. Please try again."
          : "Location is unavailable. Check your device location settings and try again.")),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: PREPARATION_TIMEOUT_MS },
    );
  });
}

/** True while the browser's location prompt waits for an answer; false when that cannot be told. */
async function locationPromptOpen(): Promise<boolean> {
  try {
    const status = await withTimeout(Promise.resolve(navigator.permissions?.query({ name: "geolocation" })), 1_000, "");
    return status?.state === "prompt";
  } catch {
    return false;
  }
}

/**
 * The passenger's location for a first boarding. The API's own 10 s timeout
 * starts only once location is allowed, so the prompt, which first appears
 * as the bus reaches the stop, gets a minute to be answered; a callback that
 * never comes is still bounded, so Try again always returns.
 */
async function locatePassenger(signal: AbortSignal) {
  const position = untilCancelled(getCurrentPosition(), signal);
  // The bound below observes the outcome; this only stops an early failure being reported unhandled.
  position.catch(() => {});
  const prompting = await locationPromptOpen();
  return withTimeout(position, prompting ? PERMISSION_PROMPT_TIMEOUT_MS : PREPARATION_TIMEOUT_MS,
    "Location acquisition timed out. Please try again.");
}

/** "4 min" → "bus in 4 min"; other labels describe the bus at the stop. */
function busEta(label: string, capital = false): string {
  if (capital && (label === "Passed" || label.startsWith("Passed ·"))) return "The bus has passed your stop. Change stops?";
  const text = /^(\d+) min$/.test(label) ? `bus in ${label}`
    : label === "<1 min" ? "bus arriving"
    : label === "Bus is here" ? "bus is here"
    : label === "Passed" || label.startsWith("Passed ·") ? "bus has passed"
    : label === "Calculating" ? "calculating ETA" : label;
  return capital ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** Destination ETA for a passenger on board. */
function rideEta(label: string, stopName: string): string {
  if (/^(\d+) min$/.test(label)) return `${label} to ${stopName}`;
  if (label === "<1 min") return `Arriving at ${stopName}`;
  if (label === "Bus is here") return `At ${stopName}`;
  if (label === "Calculating") return `Riding to ${stopName}`;
  if (label.startsWith("Passed")) return `Passed ${stopName}`;
  return label;
}

export default function PassengerBoardingView({
  sessionId,
  route,
  tripState,
  destinationStopId,
  initialBoardingStopId,
  rideOrderKnown = true,
  stopEstimates,
  restoredBoarding,
  liveHealth,
  busPosition,
  boardingBlockedReason,
  demo = false,
  realWording = false,
  presetTrip,
  onDestinationStopChange,
  onBoardingStopChange,
  attempts,
  onAttemptsChange,
  onJoined,
}: Props) {
  const [boardingStopId, setBoardingStopId] = useState(initialBoardingStopId ?? "");
  const [alightingStopId, setAlightingStopId] = useState(destinationStopId ?? "");
  const [joinState, setJoinState] = useState<JoinState>("idle");
  const [joinError, setJoinError] = useState("");
  const [tooFarFromBus, setTooFarFromBus] = useState(false);
  const [hasJoined, setHasJoined] = useState(false);
  const [renderedSessionId, setRenderedSessionId] = useState(sessionId);
  const [renderedDestination, setRenderedDestination] = useState(destinationStopId);
  const [renderedBoarding, setRenderedBoarding] = useState(initialBoardingStopId);
  // The trip whose bus has reached the boarding stop's point on the road.
  const [reachedTrip, setReachedTrip] = useState<string | null>(attempts?.reached ?? null);
  // The route timeline, opened from the bar as a stop picker.
  const [picker, setPicker] = useState<PickerField | null>(null);
  const [activeIndex, setActiveIndex] = useState<number | undefined>(undefined);
  // The active option is outlined only while the keyboard moves it.
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);
  // With both stops set the bar slides into a drawer on the right edge; ‹
  // pulls it back out, and a tap on the map or Escape tucks it away again.
  const [expanded, setExpanded] = useState(false);
  // The trip has docked, where the location notice shows; the device is watched only after that.
  const [noticeShown, setNoticeShown] = useState(false);
  const joinAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const sessionRef = useRef(sessionId);
  const rootRef = useRef<HTMLDivElement>(null);
  const fromRef = useRef<HTMLButtonElement>(null);
  const toRef = useRef<HTMLButtonElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const showTripRef = useRef<HTMLButtonElement>(null);
  const dockTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusOnDock = useRef(false);
  const focusOnOpen = useRef(false);
  const focusAfterJoin = useRef(false);
  // The trip (session and stops) last sent to boarding, so each is sent once.
  // A bar mounted again for this ride starts from the last attempt that
  // finished; one cut short (the bar left mid-check) runs again.
  const submittedTrip = useRef<string | null>(attempts?.settled ?? null);
  // The proximity attempt (#668) last made, as `${session}|${boarding stop}|${attempt}`.
  const nearSent = useRef<string | null>(attempts?.near ? `${attempts.near.key}|${attempts.near.attempt}` : null);
  const attemptsChange = useRef(onAttemptsChange);
  useEffect(() => { attemptsChange.current = onAttemptsChange; });
  // The session whose confirmed trip this view already shows, joined here or
  // restored once. A later copy of that trip must not undo stops changed since.
  const confirmedSession = useRef<string | undefined>(undefined);
  // The same, for render: until a restored trip is applied the passenger is
  // on board, though `hasJoined` is not yet set.
  const [shownConfirmed, setShownConfirmed] = useState<string | undefined>(undefined);
  // The parent's callback may change identity each render; keep effects stable.
  const boardingChange = useRef(onBoardingStopChange);
  useEffect(() => { boardingChange.current = onBoardingStopChange; });
  const id = useId();
  const listId = `${id}-stops`;
  const optionId = (index: number) => `${id}-stop-${index}`;
  const noteId = `${id}-note`;
  // Adjust only the session result when props change. Keep the passenger's
  // draft choices, and never commit a frame showing the previous join.
  if (renderedSessionId !== sessionId) {
    setRenderedSessionId(sessionId);
    setHasJoined(false);
    setJoinState("idle");
    setJoinError("");
    setTooFarFromBus(false);
    setExpanded(false);
  }
  if (renderedDestination !== destinationStopId) {
    setRenderedDestination(destinationStopId);
    if (destinationStopId !== undefined) setAlightingStopId(destinationStopId);
  }
  if (renderedBoarding !== initialBoardingStopId) {
    setRenderedBoarding(initialBoardingStopId);
    if (initialBoardingStopId !== undefined) setBoardingStopId(initialBoardingStopId);
  }

  useLayoutEffect(() => {
    sessionRef.current = sessionId;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      joinAbortRef.current?.abort();
      joinAbortRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => () => { if (dockTimer.current) clearTimeout(dockTimer.current); }, []);

  useEffect(() => {
    if (reachedTrip !== null) attemptsChange.current?.({ reached: reachedTrip });
  }, [reachedTrip]);

  useEffect(() => {
    if (!restoredBoarding || confirmedSession.current === sessionId) return;
    let current = true;
    queueMicrotask(() => {
      if (!current || !mountedRef.current || sessionRef.current !== sessionId || confirmedSession.current === sessionId) return;
      confirmedSession.current = sessionId;
      setShownConfirmed(sessionId);
      submittedTrip.current = `${sessionId}|${restoredBoarding.boardingStopId}|${restoredBoarding.alightingStopId ?? ""}`;
      setBoardingStopId(restoredBoarding.boardingStopId);
      boardingChange.current?.(restoredBoarding.boardingStopId);
      setAlightingStopId(restoredBoarding.alightingStopId ?? "");
      setHasJoined(true);
      setJoinState("joined");
      setJoinError("");
    });
    return () => { current = false; };
  }, [restoredBoarding, sessionId]);

  const stops = route.stops ?? [];
  const progress = stopProgress(stops.length, {
    currentStopIndex: stopEstimates?.nextStopIndex,
    atStopIndex: stopEstimates?.atStopIndex,
    unobservedStopIndices: stopEstimates?.unobservedStopIndices,
  });
  const boardingIndex = stops.findIndex(stop => stop.id === boardingStopId);
  const alightingIndex = stops.findIndex(stop => stop.id === alightingStopId);
  const boarding = boardingIndex >= 0 ? stops[boardingIndex] : undefined;
  const alighting = alightingIndex >= 0 ? stops[alightingIndex] : undefined;
  // Stops are in ride order, so a trip runs from the boarding stop to a later
  // one. Before the direction is known any two stops make a trip.
  const fitsRide = (from: number, to: number) => from >= 0 && to >= 0 && (rideOrderKnown ? to > from : to !== from);
  const stopsChosen = fitsRide(boardingIndex, alightingIndex);
  // Chosen before the direction was known, and the bus turned out to run the other way.
  const wrongWay = rideOrderKnown && boardingIndex >= 0 && alightingIndex >= 0 && alightingIndex < boardingIndex;
  const docked = stopsChosen && !expanded && picker === null;
  if (docked && !noticeShown) setNoticeShown(true);
  // Still on board while changed stops are being sent.
  const onBoard = hasJoined && joinState !== "error";
  const detailFor = (index: number) => stopEstimateLabel(stopEstimates, stops[index].id, index);
  const boardingDetail = boarding ? detailFor(boardingIndex) : "";
  const alightingDetail = alighting ? detailFor(alightingIndex) : "";
  const pickerStops = (field: PickerField): PickerStop[] => stops.map((stop, index) => ({
    stop,
    index,
    letter: stopLabel(index),
    visit: progress?.states[index],
    detail: detailFor(index),
    // A trip needs a later stop, so the terminus is never a boarding stop;
    // passed stops stay choosable for boarding so a late or restored
    // passenger can name theirs. A destination comes after the boarding stop
    // and ahead of the bus. Before the direction is known, any stop but the
    // boarding stop is a destination.
    selectable: !rideOrderKnown ? field === "boarding" || index !== boardingIndex
      : field === "boarding"
      ? index < stops.length - 1
      : index > boardingIndex && !isBehindBus(progress?.states[index]),
  }));
  const selectableIndices = (field: PickerField) => pickerStops(field).filter(entry => entry.selectable).map(entry => entry.index);

  const atStop = progress?.atStopIndex !== undefined ? stops[progress.atStopIndex] : undefined;
  const nextStop = progress?.nextStopIndex !== undefined ? stops[progress.nextStopIndex] : undefined;
  const progressSummary = [atStop ? `At ${atStop.name}` : undefined, nextStop ? `Next: ${nextStop.name}` : undefined]
    .filter(Boolean).join(" · ");
  const delayed = liveHealth?.state === "delayed";
  const healthDescription = liveHealth ? describeLiveBusHealth(liveHealth) : undefined;
  const boardingVisit = boardingIndex >= 0 ? progress?.states[boardingIndex] : undefined;
  // Gone past the destination too: the trip is over before boarding, so
  // nothing is checked or sent. At the destination it may still be boarding.
  // A confirmed trip still being restored is a passenger on board. Only a trip
  // in ride order has both stops behind a destination that is: a wrong-way
  // trip's boarding stop can still be ahead, and keeps its own note.
  const restorePending = Boolean(restoredBoarding) && shownConfirmed !== sessionId;
  const tripPassed = rideOrderKnown && !hasJoined && !restorePending && stopsChosen && isBehindBus(progress?.states[alightingIndex]);
  // Published minutes round up, so 1 means at most 60 s away.
  const boardingMinutes = boarding && !stopEstimates?.unavailable ? stopEstimates?.minutes[boarding.id] : undefined;
  // While the ETA is withheld until the bus's speed is stable (#666), the map
  // still says from the bus position alone when it is a minute or less from the
  // stop, or at the stop's point on the road. Boarding uses either signal.
  const signalled = (stopIds?: readonly string[]) => Boolean(boarding && !stopEstimates?.unavailable && stopIds?.includes(boarding.id));
  const boardingReached = boardingMinutes === 0 || signalled(stopEstimates?.arrivingStopIds);
  const boardingWithinMinute = boardingReached || (typeof boardingMinutes === "number" && boardingMinutes <= 1)
    || signalled(stopEstimates?.withinMinuteStopIds);
  // The bus has reached the boarding stop: it is there, or it has been and
  // gone (a passenger already on it is still within the 150 m check). A real
  // bus under a minute away counts too, since the origin may not be marked
  // "at" before it departs; the demo bus always stops, so it waits for "at".
  const arrivalStage: ArrivalStage | undefined = boardingVisit === "at" ? "at"
    : isBehindBus(boardingVisit) && !tripPassed ? "left"
    : !demo && boardingVisit === "next" && boardingWithinMinute ? "arriving"
    : undefined;
  const trip = `${sessionId}|${boardingStopId}|${alightingStopId}`;
  // A minute out the bus is often still too far for the 150 m check, so
  // reaching the stop's point on the road (0 min) is a second try: progress
  // may never mark a stop pinned off the road "at". It stays reached for this
  // trip, so GPS jitter around that point is not a new try.
  if (arrivalStage === "arriving" && boardingReached && reachedTrip !== trip) setReachedTrip(trip);
  const stageKey = arrivalStage === "arriving" && reachedTrip === trip ? "arriving-here" : arrivalStage;
  // The demo ride names itself in its notices; the app tour reads like a real ride.
  const demoWording = demo && !realWording;
  // A passenger not yet on board gets one attempt per stage; one on board
  // has each change of stops sent once.
  const sendKey = hasJoined ? trip : `${trip}|${stageKey}`;
  // Beside the bus at their stop, a passenger also boards when stop progress
  // lags (#668). Those attempts are counted per ride and boarding stop, apart
  // from the stage key, and only while boarding could go ahead: not while it
  // waits (no ride, direction pending, tracking lost) or once the bus has
  // passed both stops. The watch waits for the docked drawer's location notice,
  // so the notice comes before the browser's location prompt (FR-PAS-053).
  const nearFor = `${sessionId}|${boardingStopId}`;
  const proximity = useBoardingProximity(
    !demo && noticeShown && Boolean(sessionId) && stopsChosen && !hasJoined && !boardingBlockedReason && !tripPassed,
    busPosition, boarding, nearFor, attempts?.near?.key === nearFor ? attempts.near.attempt : 0);
  // A check made beside the bus, for whatever reason, is that moment's proximity attempt.
  const nearAttempt = proximity.inRange ? Math.max(proximity.attempt, 1) : 0;
  const nearKey = nearAttempt > 0 ? `${nearFor}|${nearAttempt}` : undefined;

  // Above the drawer: what is happening now, else why boarding waits, else
  // the location notice until the first join (FR-PAS-053), inline in the drawer. An error, the
  // wrong-way note and an `inBar` note (too far) also show above the open bar
  // or picker, since a check can finish while it is open.
  const note: { text: string; tone?: "danger"; role?: "alert" | "status"; inBar?: true; inline?: true } | undefined =
    tripPassed && joinState !== "joining" ? { text: TRIP_PASSED_NOTICE, role: "status" }
    // While boarding is held (GPS lost, live tracking lost) Try again is hidden,
    // so an earlier failed try gives way to why boarding waits.
    : joinState === "error" && boardingBlockedReason && stopsChosen && !hasJoined ? { text: boardingBlockedReason }
    : joinState === "error" && joinError ? { text: joinError, tone: "danger", role: "alert" }
    : joinState === "joining" ? { text: demoWording ? DEMO_JOINING_NOTICE : hasJoined ? UPDATING_NOTICE : arrivalStage === "arriving" ? ARRIVING_NOTICE : JOINING_NOTICE, role: "status" }
    : onBoard ? undefined
    : wrongWay ? { text: `This bus reaches ${alighting!.name} before ${boarding!.name}. Choose stops in its direction.`, role: "status" }
    : boardingBlockedReason && stopsChosen ? { text: boardingBlockedReason }
    : tooFarFromBus && !hasJoined ? { text: TOO_FAR_NOTICE, role: "status", inBar: true }
    : stopsChosen && !hasJoined ? { text: demoWording ? DEMO_NOTICE : LOCATION_NOTICE, ...(!demoWording && { inline: true as const }) }
    : undefined;
  // Under that notice, which stays (FR-PAS-053), a line once the watch knows
  // where the passenger is, or that location is off (#669). The distance
  // changes as they move, so it is not in a live region; the visually hidden
  // status announces only that they are waiting.
  const locationLine: { text: string; tone?: "danger"; role?: "alert" } | undefined = !note?.inline || proximity.inRange ? undefined
    : proximity.denied ? { text: LOCATION_OFF_NOTICE, tone: "danger", role: "alert" }
    : proximity.distanceM !== undefined ? { text: waitingNotice(proximity.distanceM) }
    : undefined;
  const waitingForBus = locationLine !== undefined && !proximity.denied;

  /** `near`: a proximity attempt, sent because the bus is beside the passenger (#668). */
  const joinRide = async (automatic = false, near = false) => {
    // State updates are batched; a ref closes the same-render double-click gap.
    if (joinAbortRef.current || !sessionId) return;
    // Not even Try again checks location for a trip the bus has finished.
    if (tripPassed) return;
    const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL?.replace(/\/$/, "");
    const currentUser = auth.currentUser;
    if (!demo && !backendUrl) {
      setJoinState("error");
      setJoinError("Ride service is not configured.");
      return;
    }
    if (!demo && !currentUser) {
      setJoinState("error");
      setJoinError("Sign in is required to board.");
      return;
    }
    if (!stopsChosen) {
      setJoinState("error");
      setJoinError("Choose distinct boarding and destination stations.");
      return;
    }

    submittedTrip.current = sendKey;
    const attempt = sendKey;
    const nearMade = !hasJoined && nearKey ? { key: nearFor, attempt: nearAttempt } : undefined;
    if (nearMade) nearSent.current = nearKey!;
    const settleAttempt = () => attemptsChange.current?.(nearMade ? { settled: attempt, near: nearMade } : { settled: attempt });
    const stage = arrivalStage;
    // Try again leaves while the check runs; once on board, focus returns to the trip.
    const retrying = document.activeElement === retryRef.current && retryRef.current !== null;
    setJoinState("joining");
    setJoinError("");
    setTooFarFromBus(false);
    const updatingExistingPassenger = hasJoined;
    const controller = new AbortController();
    joinAbortRef.current = controller;
    const authGeneration = getAuthVerificationGeneration();
    const isCurrent = () => mountedRef.current &&
      joinAbortRef.current === controller && !controller.signal.aborted &&
      sessionRef.current === sessionId && (demo || auth.currentUser === currentUser) &&
      getAuthVerificationGeneration() === authGeneration;
    try {
      if (demo) {
        // There is no passenger to locate, so a first boarding needs the demo
        // bus at the stop; one that has left it went without them.
        if (!updatingExistingPassenger && boardingVisit !== "at") {
          throw new Error(`The ${demoWording ? "demo " : ""}bus has already left ${stops[boardingIndex].name}. Choose a stop ahead of it.`);
        }
        await boardDemoRide(controller.signal);
      } else {
        const [token, position] = await Promise.all([
          withTimeout(untilCancelled(currentUser!.getIdToken(), controller.signal), PREPARATION_TIMEOUT_MS, "Sign-in verification timed out. Please try again."),
          updatingExistingPassenger ? Promise.resolve(null) : locatePassenger(controller.signal),
        ]);
        if (!isCurrent()) return;
        const result = await apiRequest<{ joined?: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/join`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...(position ?? {}),
            boardingStopId,
            alightingStopId: alightingStopId || null,
          }),
          signal: controller.signal,
          timeoutMs: BOARDING_API_TIMEOUT_MS,
          fallbackError: "Unable to board.",
        });
        if (!result || result.joined !== true) {
          throw new Error("Unable to board.");
        }
      }
      if (!isCurrent()) return;
      settleAttempt();
      focusAfterJoin.current = retrying;
      submittedTrip.current = trip;
      confirmedSession.current = sessionId;
      setShownConfirmed(sessionId);
      setHasJoined(true);
      setJoinState("joined");
      onJoined?.({ boardingStopId, alightingStopId: alightingStopId || null });
    } catch (error) {
      if (!isCurrent()) return;
      settleAttempt();
      // If the server no longer sees the prior manifest entry, the next attempt
      // must perform the first-boarding proximity check again.
      if (updatingExistingPassenger) setHasJoined(false);
      // Still too far while the bus was arriving, or for a proximity attempt:
      // explain with a calm notice (not an error), and board when it is at
      // the stop or on the next proximity attempt. Only the proximity refusal
      // says so; another 403 (no passenger profile) is an error.
      if (automatic && !updatingExistingPassenger && (stage === "arriving" || near) && error instanceof ApiError && error.status === 403 && error.code === TOO_FAR_FROM_BUS) {
        setJoinState("idle");
        setTooFarFromBus(true);
        return;
      }
      setJoinState("error");
      setJoinError(
        error instanceof ApiError && error.code === "NETWORK_TIMEOUT"
          ? "The boarding request timed out. Please try again."
          : errorMessage(error),
      );
    } finally {
      // Cancel any other preparation still pending after a failed stage.
      controller.abort();
      if (joinAbortRef.current === controller) joinAbortRef.current = null;
    }
  };

  const selectionChanged = () => {
    if (joinState === "joined" || joinState === "error") setJoinState("idle");
    setJoinError("");
    // The "not close enough" note was about the old trip.
    setTooFarFromBus(false);
  };

  // There is no Board button: the passenger is marked on board when the bus
  // reaches their stop, and changed stops are sent once they are on board.
  // Nothing is sent twice for the same key; after a failure, Try again or the
  // bus's next stage (at the stop, then gone) tries again.
  const readyToSend = Boolean(sessionId) && stopsChosen && !boardingBlockedReason && joinState !== "joining" &&
    (hasJoined || arrivalStage !== undefined);
  const joinLatest = useRef(joinRide);
  useEffect(() => { joinLatest.current = joinRide; });
  useEffect(() => {
    if (!readyToSend || submittedTrip.current === sendKey) return;
    submittedTrip.current = sendKey;
    let current = true;
    // A confirmed trip restored meanwhile (a ride already joined) replaces this send.
    queueMicrotask(() => { if (current && submittedTrip.current === sendKey) void joinLatest.current(true); });
    return () => { current = false; };
  }, [readyToSend, sendKey]);
  // Beside the bus now (not merely once before), each proximity attempt is
  // sent once. Only a calm "not close enough" lets the next one follow; any
  // other failure shows its reason with Try again and is not retried by itself.
  const nearReady = nearKey !== undefined && proximity.attempt > 0 && joinState === "idle";
  useEffect(() => {
    if (!nearReady || nearKey === undefined || nearSent.current === nearKey) return;
    nearSent.current = nearKey;
    let current = true;
    queueMicrotask(() => { if (current && nearSent.current === nearKey) void joinLatest.current(true, true); });
    return () => { current = false; };
  }, [nearReady, nearKey]);

  const cancelDock = () => {
    if (dockTimer.current) clearTimeout(dockTimer.current);
    dockTimer.current = null;
  };
  /** Show the whole trip for a moment, then slide it into the drawer. */
  const settle = () => {
    cancelDock();
    setExpanded(true);
    dockTimer.current = setTimeout(() => {
      dockTimer.current = null;
      if (!mountedRef.current) return;
      focusOnDock.current = rootRef.current?.contains(document.activeElement) ?? false;
      setExpanded(false);
    }, TRIP_DOCK_DELAY_MS);
  };

  const openPicker = (field: PickerField, index?: number, fromKeyboard = false) => {
    setKeyboardNavigation(fromKeyboard);
    cancelDock();
    const choices = selectableIndices(field);
    const value = field === "boarding" ? boardingIndex : alightingIndex;
    const upcoming = choices.find(choice => !isBehindBus(progress?.states[choice]));
    const start = index ?? (choices.includes(value) ? value : upcoming ?? choices[0]);
    setActiveIndex(start);
    setPicker(field);
    setExpanded(true);
  };
  const closePicker = () => {
    setPicker(null);
    setActiveIndex(undefined);
    if (stopsChosen) settle();
  };

  const chooseBoarding = (value: string) => {
    const index = stops.findIndex(stop => stop.id === value);
    setBoardingStopId(value);
    boardingChange.current?.(value);
    // A destination at or before the new boarding stop no longer makes a trip.
    const keepDestination = fitsRide(index, alightingIndex);
    if (alightingStopId && !keepDestination) {
      setAlightingStopId("");
      onDestinationStopChange?.("");
    }
    selectionChanged();
    if (keepDestination) {
      setPicker(null);
      settle();
      return;
    }
    // Straight on to the destination, as the concept's single list does.
    const later = stops.findIndex((_, stopIndex) => stopIndex > index);
    const next = later >= 0 || rideOrderKnown ? later : stops.findIndex((_, stopIndex) => stopIndex !== index);
    setPicker(next >= 0 ? "destination" : null);
    setActiveIndex(next >= 0 ? next : undefined);
    if (next >= 0 && rootRef.current?.contains(document.activeElement)) {
      queueMicrotask(() => toRef.current?.focus({ preventScroll: true }));
    }
  };
  const chooseDestination = (value: string) => {
    const index = stops.findIndex(stop => stop.id === value);
    setAlightingStopId(value);
    onDestinationStopChange?.(value);
    selectionChanged();
    setPicker(null);
    if (fitsRide(boardingIndex, index)) {
      settle();
    } else {
      // Destination first: now ask where they board.
      const firstUpcoming = stops.findIndex((_, stopIndex) => stopIndex < index && !isBehindBus(progress?.states[stopIndex]));
      setPicker("boarding");
      setActiveIndex(firstUpcoming >= 0 ? firstUpcoming : 0);
      if (rootRef.current?.contains(document.activeElement)) queueMicrotask(() => fromRef.current?.focus({ preventScroll: true }));
    }
  };
  const choose = (field: PickerField, value: string) => (field === "boarding" ? chooseBoarding : chooseDestination)(value);

  // The app tour picks a trip the way a passenger would: both stops set, the
  // whole trip shown for a moment, then the bar slides into the drawer.
  const presetLatest = useRef<(trip: NonNullable<Props["presetTrip"]>) => void>(() => {});
  useEffect(() => {
    presetLatest.current = trip => {
      const from = stops.findIndex(stop => stop.id === trip.boardingStopId);
      const to = stops.findIndex(stop => stop.id === trip.alightingStopId);
      if (from < 0 || to <= from) return;
      setBoardingStopId(trip.boardingStopId);
      boardingChange.current?.(trip.boardingStopId);
      setAlightingStopId(trip.alightingStopId);
      onDestinationStopChange?.(trip.alightingStopId);
      selectionChanged();
      setPicker(null);
      setActiveIndex(undefined);
      settle();
    };
  });
  useEffect(() => {
    if (!presetTrip) return;
    let current = true;
    queueMicrotask(() => { if (current && mountedRef.current) presetLatest.current(presetTrip); });
    return () => { current = false; };
  }, [presetTrip]);

  const reopen = () => {
    cancelDock();
    focusOnOpen.current = true;
    setExpanded(true);
  };

  // Focus follows the bar: onto the drawer when it docks, into the bar when
  // the drawer reopens it, so a keyboard user never lands on a removed control.
  useLayoutEffect(() => {
    if (docked) {
      if (!focusOnDock.current) return;
      focusOnDock.current = false;
      (retryRef.current ?? showTripRef.current)?.focus({ preventScroll: true });
      return;
    }
    if (!focusOnOpen.current) return;
    focusOnOpen.current = false;
    fromRef.current?.focus({ preventScroll: true });
  }, [docked]);

  useLayoutEffect(() => {
    if (!onBoard || !focusAfterJoin.current) return;
    focusAfterJoin.current = false;
    // Try again from the reopened bar: "Show trip" is not there, so the bar keeps focus.
    (docked ? showTripRef.current : fromRef.current)?.focus({ preventScroll: true });
  }, [onBoard, docked]);

  // A reopened bar tucks back into the drawer on a tap outside it, or Escape.
  const tuckable = stopsChosen && expanded && picker === null;
  useEffect(() => {
    if (!tuckable) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        cancelDock();
        setExpanded(false);
      }
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      cancelDock();
      focusOnDock.current = rootRef.current?.contains(document.activeElement) ?? false;
      setExpanded(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [tuckable]);

  // Escape closes the picker from anywhere, as the timeline sheet does.
  useEffect(() => {
    if (picker === null) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closePicker();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  });

  // A list that has just opened shows its active stop at the top, with the
  // stops ahead below it and half a row of the greyed passed stops above as a
  // hint that they are there. After that it scrolls only when the active stop
  // moves, never on a live ETA update, so a passenger reading the passed stops
  // is not pulled back down.
  const scrolledPicker = useRef<{ field: PickerField; index: number } | null>(null);
  useEffect(() => {
    if (picker === null) { scrolledPicker.current = null; return; }
    if (activeIndex === undefined) return;
    const option = document.getElementById(optionId(activeIndex));
    if (!option) return;
    const last = scrolledPicker.current;
    if (last?.field === picker && last.index === activeIndex) return;
    const opened = last?.field !== picker;
    scrolledPicker.current = { field: picker, index: activeIndex };
    const scroller = option.closest<HTMLElement>(".pp-picker-scroll");
    if (opened && scroller) {
      const hint = option.previousElementSibling ? option.getBoundingClientRect().height / 2 : 0;
      scroller.scrollTop += option.getBoundingClientRect().top - scroller.getBoundingClientRect().top - hint;
      return;
    }
    option.scrollIntoView?.({ block: "nearest" });
  });

  const handleKeyDown = (field: PickerField) => (event: KeyboardEvent<HTMLButtonElement>) => {
    const open = picker === field;
    const choices = selectableIndices(field);
    if (choices.length === 0) return;
    if (event.key === "Escape") {
      if (picker !== null) { event.preventDefault(); event.stopPropagation(); closePicker(); }
      return;
    }
    if (event.key === "Tab") {
      if (picker !== null) closePicker();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openPicker(field, undefined, true);
      // There may be no active option yet (a picker opened by pointer).
      else if (activeIndex !== undefined && choices.includes(activeIndex)) choose(field, stops[activeIndex].id);
      return;
    }
    const offsets: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: 5, PageUp: -5 };
    if (event.key in offsets || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setKeyboardNavigation(true);
      if (!open) { openPicker(field, undefined, true); return; }
      // No active option counts as before the first choice.
      const position = activeIndex === undefined ? -1 : Math.max(0, choices.indexOf(activeIndex));
      const target = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
        : Math.max(0, Math.min(choices.length - 1, position + offsets[event.key]));
      const next = choices[target];
      setActiveIndex(next);
      return;
    }
    if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const key = event.key.toLocaleLowerCase();
      const from = open && activeIndex !== undefined ? choices.indexOf(activeIndex) : -1;
      const match = [...choices.slice(from + 1), ...choices.slice(0, from + 1)]
        .find(choice => stops[choice].name.toLocaleLowerCase().startsWith(key));
      if (match === undefined) return;
      event.preventDefault();
      setKeyboardNavigation(true);
      if (open) setActiveIndex(match); else openPicker(field, match, true);
    }
  };

  const comboboxProps = (field: PickerField) => ({
    type: "button" as const,
    role: "combobox",
    "aria-haspopup": "listbox" as const,
    "aria-expanded": picker === field,
    "aria-controls": picker === field ? listId : undefined,
    "aria-activedescendant": picker === field && activeIndex !== undefined ? optionId(activeIndex) : undefined,
    disabled: stops.length < 2,
  });
  // Tapping the field that is already open keeps its list open.
  const openOnClick = (field: PickerField) => { if (picker !== field) openPicker(field); };

  // A failed check can be tried again; the demo has no location to retry with.
  const canRetry = joinState === "error" && !demo && Boolean(sessionId) && stopsChosen && !boardingBlockedReason && !tripPassed;

  const fromKicker = !boarding ? "From" : onBoard ? "From · on board" : `From · ${busEta(boardingDetail)}`;
  const toKicker = alighting && !/^Passed/.test(alightingDetail) ? `To · ${alightingDetail === "Bus is here" ? "bus is here" : alightingDetail}` : "To";
  const badge = (index: number, kind: "origin" | "destination") => onBoard && kind === "origin"
    ? <span className="pp-trip-badge" data-kind="boarded"><Check className="size-3.5" strokeWidth={3} aria-hidden="true" /></span>
    : <span className="pp-trip-badge" data-kind={kind}>{stopLabel(index)}</span>;
  const statusTone = healthDescription?.tone === "danger" ? "danger"
    : tripState === "in_service" && healthDescription?.tone === "live" ? "live" : "warning";

  return (
    <div ref={rootRef} className="pp-trip" data-docked={docked || undefined}>
      <input type="hidden" name="boarding-stop" value={boardingStopId} />
      <input type="hidden" name="destination-station" value={alightingStopId} />
      {/* The visible status is the timeline's peek; this keeps changes announced. */}
      <div role="status" aria-live="polite" className="sr-only">
        <p data-tone={statusTone}>
          {!sessionId ? "Service not started" : tripState === "in_service" ? "Ride in service" : "Ride armed · awaiting stop 1"}
          {healthDescription && ` · ${healthDescription.title}`}
          {delayed && ` · ${formatUpdateAge(liveHealth?.ageMs)}`}
        </p>
        {progressSummary && <p>{progressSummary}</p>}
        {onBoard && <p>On board</p>}
        {waitingForBus && <p>{WAITING_STATUS}</p>}
      </div>
      {note && !docked && (joinState === "error" || wrongWay || note.inBar) && (canRetry && picker === null ? (
        // The reopened bar offers Try again too (FR-PAS-052); only one copy is ever mounted.
        <div className="pp-trip-retry">
          <p id={noteId} className="pp-trip-note" data-tone={note.tone} role={note.role}>{note.text}</p>
          <button ref={retryRef} type="button" className="pp-trip-board" onClick={() => void joinRide()} aria-describedby={noteId}>
            Try again
          </button>
        </div>
      ) : (
        <p id={noteId} className="pp-trip-note" data-tone={note.tone} role={note.role}>{note.text}</p>
      ))}
      {docked && boarding && alighting ? (
        <div className="pp-trip-stack">
        {note && !note.inline && <p id={noteId} className="pp-trip-note" data-tone={note.tone} role={note.role}>{note.text}</p>}
        <div className="pp-trip-drawer" role="group" aria-label="Your trip">
          <button ref={showTripRef} type="button" className="pp-trip-drawer-open" aria-label="Show trip" aria-expanded={false} onClick={reopen}>
            <ChevronLeft className="size-5" aria-hidden="true" />
          </button>
          {badge(boardingIndex, "origin")}
          <div className="pp-trip-drawer-text">
            <p className="pp-trip-drawer-title" data-tone={onBoard ? "live" : undefined}>{onBoard ? "On board" : boarding.name}</p>
            <p className="pp-trip-drawer-detail">{onBoard ? rideEta(alightingDetail, alighting.name) : busEta(boardingDetail, true)}</p>
            {note?.inline && (
              <div id={noteId} className="pp-trip-drawer-note">
                <p>{note.text}</p>
                {locationLine && <p data-tone={locationLine.tone} role={locationLine.role}>{locationLine.text}</p>}
              </div>
            )}
          </div>
          {joinState === "joining" && (
            <Loader2 className="pp-trip-checking size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          )}
          {/* Beside the bus the passenger may ask for the check at once; the hook is off once
              the bus has passed both stops, so the button is never there to do nothing. */}
          {canRetry || (proximity.inRange && joinState !== "joining") ? (
            <button ref={retryRef} type="button" className="pp-trip-board" onClick={() => void joinRide()} aria-describedby={noteId}>
              {canRetry ? "Try again" : "I\u2019m on the bus"}
            </button>
          ) : null}
        </div>
        </div>
      ) : (
        <div className="pp-trip-bar" data-picking={picker ?? undefined}>
          <button ref={fromRef} {...comboboxProps("boarding")} onClick={() => openOnClick("boarding")} onKeyDown={event => handleKeyDown("boarding")(event)} aria-label="Boarding stop" className="pp-trip-field" data-empty={!boarding || undefined}>
            {boarding ? badge(boardingIndex, "origin") : <span className="pp-trip-ring" aria-hidden="true" />}
            <span className="pp-trip-field-text">
              <span className="pp-trip-kicker" data-tone={onBoard ? "live" : undefined}>{fromKicker}</span>
              <span className="pp-trip-value">{boarding?.name ?? "Your stop"}</span>
            </span>
          </button>
          <span className="pp-trip-arrow" aria-hidden="true"><ArrowRight className="size-3.5" /></span>
          <button ref={toRef} {...comboboxProps("destination")} onClick={() => openOnClick("destination")} onKeyDown={event => handleKeyDown("destination")(event)} aria-label="Destination station" className="pp-trip-field" data-empty={!alighting || undefined}>
            {alighting ? badge(alightingIndex, "destination") : <MapPin className="pp-trip-pin size-5" aria-hidden="true" />}
            <span className="pp-trip-field-text">
              <span className="pp-trip-kicker">{toKicker}</span>
              <span className="pp-trip-value">{alighting?.name ?? "Where to?"}</span>
            </span>
          </button>
        </div>
      )}
      {picker && (
        <StopPickerSheet
          field={picker}
          listId={listId}
          optionId={optionId}
          stops={pickerStops(picker)}
          activeIndex={activeIndex}
          showActive={keyboardNavigation}
          value={picker === "boarding" ? boardingStopId : alightingStopId}
          boardingStop={boarding}
          boardingIndex={boardingIndex}
          rideOrderKnown={rideOrderKnown}
          onChoose={value => choose(picker, value)}
          onClose={closePicker}
        />
      )}
    </div>
  );
}
