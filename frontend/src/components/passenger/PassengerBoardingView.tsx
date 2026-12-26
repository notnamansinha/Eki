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
import StopPickerSheet, { type PickerField, type PickerStop } from "./StopPickerSheet";

/** A trip: where the passenger boards and where they get off. */
export interface TripStops {
  boardingStopId: string;
  alightingStopId: string;
}

/**
 * What a bar for one ride has already done, kept by its parent so a bar
 * mounted again for that ride (after another route, say) does not repeat it:
 * the last boarding attempt that finished, the trip whose bus reached the
 * boarding stop's point on the road, and whether the backend refused the
 * account as not a passenger account.
 */
export interface BoardingAttempts {
  settled?: string;
  reached?: string;
  refused?: boolean;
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
  /** Boarding needs live tracking; the card stays mounted while it returns. */
  boardingBlockedReason?: string;
  /**
   * False for an account the backend never boards (an administrator or an
   * operator, by its verified role): no join is sent and the bar says why.
   * The backend decides for any other account.
   */
  passengerAccount?: boolean;
  /** The demo ride boards without a join request. */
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
const BOARDING_API_TIMEOUT_MS = 10_000;
/** The full From → To bar stays up this long after both stops are set, then slides into the drawer. */
export const TRIP_DOCK_DELAY_MS = 900;
/** Shown in the drawer until the first join: how boarding works, and that location is not used. */
export const BOARDING_NOTICE = "You are marked on board when the bus reaches your stop. Your location is not used.";
export const DEMO_NOTICE = "Demo ride: you are marked on board when the bus reaches your stop. Your location is not used.";
const JOINING_NOTICE = "The bus has reached your stop. Marking you on board…";
const ARRIVING_NOTICE = "The bus is almost at your stop. Marking you on board…";
/** Boarding at a stop the bus has already left (a passenger who opens the app late). */
const LEFT_NOTICE = "The bus has left your stop. Marking you on board…";
/**
 * `code` on the join route's 409 while the bus has not reached the boarding
 * stop (backend API §3.6.1). The bar waits quietly and tries at the next stage.
 */
const BUS_NOT_AT_STOP = "BUS_NOT_AT_STOP";
const UPDATING_NOTICE = "Updating your stops…";
const DEMO_JOINING_NOTICE = "The demo bus has reached your stop. Marking you on board…";
const TRIP_PASSED_NOTICE = "This bus has passed your stops. Choose stops ahead of it.";
const ACCOUNT_NOTICE = "Boarding needs a passenger account. You can still track the bus.";
/**
 * The join route's 403 for a role other than passenger
 * (backend/src/routes/sessions.ts). It has no `code`, so the text names it.
 */
const PASSENGER_ACCOUNT_REQUIRED = "A passenger account is required to board.";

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

/**
 * "4 min" → "bus in 4 min"; other labels describe the bus at the stop. The
 * drawer (`capital`) asks to change a passed stop, unless `askToChange` is
 * false: boarding there is still under way.
 */
function busEta(label: string, capital = false, askToChange = capital): string {
  if (askToChange && (label === "Passed" || label.startsWith("Passed ·"))) return "The bus has passed your stop. Change stops?";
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
  boardingBlockedReason,
  passengerAccount = true,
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
  const [hasJoined, setHasJoined] = useState(false);
  const [renderedSessionId, setRenderedSessionId] = useState(sessionId);
  const [renderedDestination, setRenderedDestination] = useState(destinationStopId);
  const [renderedBoarding, setRenderedBoarding] = useState(initialBoardingStopId);
  // The trip whose bus has reached the boarding stop's point on the road.
  const [reachedTrip, setReachedTrip] = useState<string | null>(attempts?.reached ?? null);
  // The backend refused this account as not a passenger account: no stage,
  // stop change or Try again sends anything more for this ride.
  const [accountRefused, setAccountRefused] = useState(attempts?.refused === true);
  // The last attempt that finished, for render: a late attempt still to finish
  // is worded as boarding under way.
  const [settledAttempt, setSettledAttempt] = useState<string | null>(attempts?.settled ?? null);
  // The route timeline, opened from the bar as a stop picker.
  const [picker, setPicker] = useState<PickerField | null>(null);
  const [activeIndex, setActiveIndex] = useState<number | undefined>(undefined);
  // The active option is outlined only while the keyboard moves it.
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);
  // With both stops set the bar slides into a drawer on the right edge; ‹
  // pulls it back out, and a tap on the map or Escape tucks it away again.
  const [expanded, setExpanded] = useState(false);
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
  // finished; one cut short (the bar left mid-attempt) runs again.
  const submittedTrip = useRef<string | null>(attempts?.settled ?? null);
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
  const boardingMinutes = boarding && !stopEstimates?.unavailable && !stopEstimates?.provisional ? stopEstimates?.minutes[boarding.id] : undefined;
  // The map also says, from its estimate before any minute is carried (#666),
  // when the bus is a minute or less from the stop, or at the stop's point on
  // the road. Boarding uses either signal.
  const signalled = (stopIds?: readonly string[]) => Boolean(boarding && !stopEstimates?.unavailable && stopIds?.includes(boarding.id));
  const boardingReached = boardingMinutes === 0 || signalled(stopEstimates?.arrivingStopIds);
  const boardingWithinMinute = boardingReached || (typeof boardingMinutes === "number" && boardingMinutes <= 1)
    || signalled(stopEstimates?.withinMinuteStopIds);
  // The bus has reached the boarding stop: it is there, or it has been and
  // gone (a passenger who opens the app late is still marked on board). A real
  // bus under a minute away counts too, since the origin may not be marked
  // "at" before it departs; the demo bus always stops, so it waits for "at".
  // The passenger's own location plays no part: the backend checks the bus.
  const arrivalStage: ArrivalStage | undefined = boardingVisit === "at" ? "at"
    : isBehindBus(boardingVisit) && !tripPassed ? "left"
    : !demo && boardingVisit === "next" && boardingWithinMinute ? "arriving"
    : undefined;
  const trip = `${sessionId}|${boardingStopId}|${alightingStopId}`;
  // A minute out the bus is often still short of the stop for the backend's
  // check, so reaching the stop's point on the road (0 min) is a second try:
  // progress may never mark a stop pinned off the road "at". It stays reached
  // for this trip, so GPS jitter around that point is not a new try.
  if (arrivalStage === "arriving" && boardingReached && reachedTrip !== trip) setReachedTrip(trip);
  const stageKey = arrivalStage === "arriving" && reachedTrip === trip ? "arriving-here" : arrivalStage;
  // The demo ride names itself in its notices; the app tour reads like a real ride.
  const demoWording = demo && !realWording;
  // A passenger not yet on board gets one attempt per stage; one on board
  // has each change of stops sent once.
  const sendKey = hasJoined ? trip : `${trip}|${stageKey}`;
  // An administrator or operator is never boarded, whether the verified role
  // says so or the backend did: nothing is sent and nothing offers a retry.
  // The demo ride sends nothing, so it boards any account.
  const accountBlocked = !demo && (!passengerAccount || accountRefused);

  // There is no Board button: the passenger is marked on board when the bus
  // reaches their stop, and changed stops are sent once they are on board.
  // Nothing is sent twice for the same key; after a failure, Try again or the
  // bus's next stage (at the stop, then gone) tries again.
  const readyToSend = Boolean(sessionId) && stopsChosen && !boardingBlockedReason && !accountBlocked && joinState !== "joining" &&
    (hasJoined || arrivalStage !== undefined);
  // Boarding at a stop the bus has left, about to be sent or in flight: the
  // bar says the bus has left and does not ask to change stops unless it fails
  // (live ride, 14 Dec 2026). The demo ride never boards behind its bus.
  const lateAttempt = !demo && !hasJoined && !restorePending && arrivalStage === "left" &&
    (joinState === "joining" || (readyToSend && settledAttempt !== sendKey));

  // Above the drawer: what is happening now, else why boarding waits, else
  // how boarding works until the first join (FR-PAS-053), inline in the
  // drawer. An error, the account note and the wrong-way note also show above
  // the open bar or picker, since an attempt can finish while it is open.
  const note: { text: string; tone?: "danger"; role?: "alert" | "status"; inline?: true } | undefined =
    accountBlocked && stopsChosen && !onBoard ? { text: ACCOUNT_NOTICE, role: "status" }
    : tripPassed && joinState !== "joining" ? { text: TRIP_PASSED_NOTICE, role: "status" }
    // While boarding is held (GPS lost, live tracking lost) Try again is hidden,
    // so an earlier failed try gives way to why boarding waits.
    : joinState === "error" && boardingBlockedReason && stopsChosen && !hasJoined ? { text: boardingBlockedReason }
    : joinState === "error" && joinError ? { text: joinError, tone: "danger", role: "alert" }
    : joinState === "joining" || lateAttempt ? { text: demoWording ? DEMO_JOINING_NOTICE : hasJoined ? UPDATING_NOTICE
      : arrivalStage === "arriving" ? ARRIVING_NOTICE : arrivalStage === "left" ? LEFT_NOTICE : JOINING_NOTICE, role: "status" }
    : onBoard ? undefined
    : wrongWay ? { text: `This bus reaches ${alighting!.name} before ${boarding!.name}. Choose stops in its direction.`, role: "status" }
    : boardingBlockedReason && stopsChosen ? { text: boardingBlockedReason }
    : stopsChosen && !hasJoined ? { text: demoWording ? DEMO_NOTICE : BOARDING_NOTICE, ...(!demoWording && { inline: true as const }) }
    : undefined;

  const joinRide = async () => {
    // State updates are batched; a ref closes the same-render double-click gap.
    if (joinAbortRef.current || !sessionId) return;
    // Not even Try again boards a trip the bus has finished, or an account the backend refuses.
    if (tripPassed || accountBlocked) return;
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
    const settleAttempt = () => {
      setSettledAttempt(attempt);
      attemptsChange.current?.({ settled: attempt });
    };
    // Try again leaves while the attempt runs; once on board, focus returns to the trip.
    const retrying = document.activeElement === retryRef.current && retryRef.current !== null;
    setJoinState("joining");
    setJoinError("");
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
        // A first boarding needs the demo bus at the stop; one that has left
        // it went without them.
        if (!updatingExistingPassenger && boardingVisit !== "at") {
          throw new Error(`The ${demoWording ? "demo " : ""}bus has already left ${stops[boardingIndex].name}. Choose a stop ahead of it.`);
        }
        await boardDemoRide(controller.signal);
      } else {
        const token = await withTimeout(untilCancelled(currentUser!.getIdToken(), controller.signal), PREPARATION_TIMEOUT_MS, "Sign-in verification timed out. Please try again.");
        if (!isCurrent()) return;
        // Only the trip is sent: the backend boards the passenger once the bus has reached the stop.
        const result = await apiRequest<{ joined?: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/join`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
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
      // If the server no longer sees the prior manifest entry, the next
      // attempt is a first boarding again.
      if (updatingExistingPassenger) setHasJoined(false);
      // Not a passenger account (an administrator or operator): no later stage
      // or stop change can board it, so the bar says why and sends nothing more.
      if (error instanceof ApiError && error.status === 403 && error.message === PASSENGER_ACCOUNT_REQUIRED) {
        attemptsChange.current?.({ refused: true });
        setAccountRefused(true);
        setJoinState("idle");
        // Try again goes away; focus stays in the trip.
        if (retrying) (showTripRef.current ?? fromRef.current)?.focus({ preventScroll: true });
        return;
      }
      // The bus is not at the stop yet (the backend judged it short of the
      // stop): not an error. The notice already says boarding happens when it
      // gets there, and the next stage tries again.
      if (!updatingExistingPassenger && error instanceof ApiError && error.status === 409 && error.code === BUS_NOT_AT_STOP) {
        setJoinState("idle");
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
  };

  // Each key in `readyToSend` is sent once.
  const joinLatest = useRef(joinRide);
  useEffect(() => { joinLatest.current = joinRide; });
  useEffect(() => {
    if (!readyToSend || submittedTrip.current === sendKey) return;
    submittedTrip.current = sendKey;
    let current = true;
    // A confirmed trip restored meanwhile (a ride already joined) replaces this send.
    queueMicrotask(() => { if (current && submittedTrip.current === sendKey) void joinLatest.current(); });
    return () => { current = false; };
  }, [readyToSend, sendKey]);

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
    // Straight on to the destination, always (owner, 26 Dec 2026): with one
    // already chosen its list opens on it, and closing the list keeps it.
    const later = stops.findIndex((_, stopIndex) => stopIndex > index);
    const next = keepDestination ? alightingIndex
      : later >= 0 || rideOrderKnown ? later : stops.findIndex((_, stopIndex) => stopIndex !== index);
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

  // A failed attempt can be tried again; the demo ride boards in the browser and has nothing to retry.
  const canRetry = joinState === "error" && !demo && Boolean(sessionId) && stopsChosen && !boardingBlockedReason && !tripPassed && !accountBlocked;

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
      </div>
      {note && !docked && (joinState === "error" || wrongWay || accountBlocked) && (canRetry && picker === null ? (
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
            <p className="pp-trip-drawer-detail">{onBoard ? rideEta(alightingDetail, alighting.name) : busEta(boardingDetail, true, !lateAttempt)}</p>
            {note?.inline && (
              <div id={noteId} className="pp-trip-drawer-note">
                <p>{note.text}</p>
              </div>
            )}
          </div>
          {joinState === "joining" && (
            <Loader2 className="pp-trip-checking size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          )}
          {canRetry && (
            <button ref={retryRef} type="button" className="pp-trip-board" onClick={() => void joinRide()} aria-describedby={noteId}>
              Try again
            </button>
          )}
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
