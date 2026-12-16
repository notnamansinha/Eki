"use client";

import { useCallback, useEffect, useReducer } from "react";
import { goOffline, goOnline, onValue, ref } from "firebase/database";
import { rtdb } from "@/lib/firebaseDatabase";
import { recordRealtimeConnection } from "@/lib/telemetryTrace";
import { invalidateLiveBusCache } from "@/lib/liveBusStore";
import { liveBusRetryDelayMs } from "@/lib/liveBusRetry";
import {
  initialRTDBResumeLifecycle,
  reduceRTDBResumeLifecycle,
} from "./rtdbResumeState";

const MIN_SUSPENSION_MS = 30_000;
// A page hidden this long drops its RTDB socket (cost control, issue #584).
// Equal to MIN_SUSPENSION_MS so every offline page already owes a forced
// reconnect on return and the return path is unchanged.
const HIDDEN_OFFLINE_MS = MIN_SUSPENSION_MS;
const RECONNECT_DEBOUNCE_MS = 500;
const RECONNECT_COOLDOWN_MS = 5_000;
// How long a first load may show "loading" before it counts as an outage.
// The 1 Dec field load took about 4 s to its first snapshot (#680). A reconnect
// gets the same grace (NEW-6); hidden-tab returns took 1.2 to 3.2 s on 14 Dec.
export const FIRST_LOAD_GRACE_MS = 10_000;

export interface RTDBResumeState {
  isConnected: boolean;
  isResuming: boolean;
  /** Waiting for the first snapshot with no disconnect seen: not an error. */
  isLoading: boolean;
  /**
   * Live data dropped after the first connection, the browser is online and the
   * reconnect is still inside its grace: keep the last data and say
   * "reconnecting", not "unavailable". Runs once per outage.
   */
  isReconnecting: boolean;
  resumeGeneration: number;
  connectionGeneration: number;
  markSnapshotReceived: () => void;
}

export function useRTDBResume(): RTDBResumeState {
  const [lifecycle, dispatch] = useReducer(
    reduceRTDBResumeLifecycle,
    initialRTDBResumeLifecycle,
  );
  useEffect(() => {
    let active = true;
    let connected = false;
    let disconnected = false;
    let hiddenSince = document.visibilityState === "hidden" ? performance.now() : null;
    let suspensionRefresh = false;
    let reconnectTimer: number | undefined;
    let cooldownTimer: number | undefined;
    let hiddenTimer: number | undefined;
    let offlineWhileHidden = false;
    let lastReconnectAt = Number.NEGATIVE_INFINITY;
    const available = () => document.visibilityState !== "hidden" && navigator.onLine;
    const cancelReconnect = () => {
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    };
    const markDisconnected = () => {
      connected = false;
      if (!disconnected) invalidateLiveBusCache();
      disconnected = true;
      dispatch({ type: "connection", connected: false, outage: true,
        visible: document.visibilityState !== "hidden", browserOnline: navigator.onLine });
    };
    const scheduleReconnect = (afterSuspension = false) => {
      suspensionRefresh ||= afterSuspension;
      if (!available() || (!suspensionRefresh && !disconnected)) return;
      // The cooldown suppresses duplicate handshakes, but a socket we closed
      // ourselves while hidden must always be reopened on return.
      if (!offlineWhileHidden && performance.now() - lastReconnectAt < RECONNECT_COOLDOWN_MS) return;
      // Wait for a stable visible/online window. SDK reconnection may win this
      // race; a confirmed connection cancels a redundant manual handshake.
      cancelReconnect();
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        if (!active || !available() || (!suspensionRefresh && !disconnected)) return;
        suspensionRefresh = false;
        offlineWhileHidden = false;
        lastReconnectAt = performance.now();
        connected = false;
        disconnected = true;
        dispatch({ type: "reconnect-requested" });
        invalidateLiveBusCache();
        goOffline(rtdb);
        goOnline(rtdb);
        if (cooldownTimer !== undefined) window.clearTimeout(cooldownTimer);
        cooldownTimer = window.setTimeout(() => {
          dispatch({ type: "reconnect-cooldown-ended" });
        }, RECONNECT_COOLDOWN_MS);
      }, RECONNECT_DEBOUNCE_MS + liveBusRetryDelayMs(0));
    };
    // A page opened offline has no connection to wait for: that is an outage.
    if (!navigator.onLine) dispatch({ type: "connection", connected: false, outage: true });
    const firstLoadTimer = window.setTimeout(() => {
      if (active) dispatch({ type: "first-load-timed-out" });
    }, FIRST_LOAD_GRACE_MS);
    const connectedRef = ref(rtdb, ".info/connected");
    const unsubscribe = onValue(connectedRef, (snapshot) => {
      if (!active) return;
      const current = snapshot.val() === true;
      recordRealtimeConnection(current);
      if (current) {
        connected = true;
        disconnected = false;
        if (!suspensionRefresh) cancelReconnect();
        dispatch({ type: "connection", connected: true });
      } else if (connected) {
        markDisconnected();
        scheduleReconnect();
      } else {
        // Initial .info=false is connection restoration, not evidence that a
        // previously healthy socket needs to be forcibly restarted.
        dispatch({ type: "connection", connected: false });
      }
    });

    const cancelHiddenTimer = () => {
      if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
      hiddenTimer = undefined;
    };
    const goOfflineWhileHidden = () => {
      hiddenTimer = undefined;
      if (!active || document.visibilityState !== "hidden") return;
      offlineWhileHidden = true;
      goOffline(rtdb);
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenSince ??= performance.now();
        cancelReconnect();
        if (hiddenTimer === undefined && !offlineWhileHidden) {
          hiddenTimer = window.setTimeout(goOfflineWhileHidden, HIDDEN_OFFLINE_MS);
        }
        return;
      }
      cancelHiddenTimer();
      dispatch({ type: "page-visible" });
      const elapsed = hiddenSince === null ? 0 : performance.now() - hiddenSince;
      hiddenSince = null;
      scheduleReconnect(offlineWhileHidden || elapsed >= MIN_SUSPENSION_MS);
    };
    const handleOffline = () => {
      cancelReconnect();
      markDisconnected();
    };
    const handleOnline = () => scheduleReconnect();

    if (document.visibilityState === "hidden") {
      hiddenTimer = window.setTimeout(goOfflineWhileHidden, HIDDEN_OFFLINE_MS);
    }
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      active = false;
      unsubscribe();
      cancelReconnect();
      cancelHiddenTimer();
      window.clearTimeout(firstLoadTimer);
      if (offlineWhileHidden) goOnline(rtdb);
      if (cooldownTimer !== undefined) window.clearTimeout(cooldownTimer);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  // The grace of the current outage ends after FIRST_LOAD_GRACE_MS of running.
  const graceRunning = lifecycle.reconnectGrace === "running";
  const graceEpisode = lifecycle.graceEpisode;
  useEffect(() => {
    if (!graceRunning) return;
    const timer = window.setTimeout(() => {
      dispatch({ type: "reconnect-grace-ended", episode: graceEpisode });
    }, FIRST_LOAD_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [graceRunning, graceEpisode]);

  const markSnapshotReceived = useCallback(() => {
    dispatch({ type: "snapshot-received" });
  }, []);

  return {
    isConnected: lifecycle.connected,
    isResuming: !lifecycle.connected || lifecycle.awaitingSnapshot,
    resumeGeneration: lifecycle.resumeGeneration,
    isLoading: lifecycle.awaitingSnapshot && !lifecycle.outage,
    isReconnecting: lifecycle.reconnectGrace === "pending" || lifecycle.reconnectGrace === "running",
    connectionGeneration: lifecycle.connectionGeneration,
    markSnapshotReceived,
  };
}
