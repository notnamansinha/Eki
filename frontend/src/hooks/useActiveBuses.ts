"use client";

import { useEffect, useRef, useState } from "react";
import { subscribeLiveBusChanges } from "@/lib/liveBusStore";
import {
  isFleetBusEntry,
  type ActiveBusEntry,
} from "@/lib/activeBusEntries";
import { isAuthoritativeLiveBusDelivery } from "@/lib/liveBusDelivery";

export type { ActiveBusEntry } from "@/lib/activeBusEntries";

export interface UseActiveBusesOptions {
  /**
   * RTDB reconnection lifecycle (from useRTDBResume). Optional so the fleet
   * panel can call useActiveBuses() with no wiring; when present, the
   * subscription re-attaches after a reconnect so the resume UX works.
   */
  connectionGeneration?: number;
  resumeGeneration?: number;
  markSnapshotReceived?: () => void;
  /** Receives the listener error so callers can tell a permission denial from a network failure. */
  onReadError?: (error: Error) => void;
  onReadRecovered?: () => void;
}

/**
 * Shared live-fleet subscription. One hook, one filter, one ActiveBusEntry
 * type — the admin dashboard and fleet panel can no longer disagree about
 * which buses are active. Offline buses stay at their last reported location.
 */
export function useActiveBuses(options: UseActiveBusesOptions = {}): ActiveBusEntry[] {
  const { connectionGeneration, resumeGeneration, markSnapshotReceived,
    onReadError, onReadRecovered } = options;
  const [active, setActive] = useState<ActiveBusEntry[]>([]);
  const activeByKeyRef = useRef(new Map<string, ActiveBusEntry>());

  useEffect(() => {
    const unsubscribe = subscribeLiveBusChanges(
      (change) => {
        if (isAuthoritativeLiveBusDelivery(change.source)) {
          markSnapshotReceived?.();
          onReadRecovered?.();
        }
        // An invalidation (a dropped socket, a forced reconnect or an auth
        // re-check) says nothing about the buses: keep showing the last live
        // fleet until the next snapshot replaces it (BX-02, 14 Dec 2026 ride).
        if (change.type === "reset" && change.source === "invalidation") return;
        if (change.type === "reset") {
          activeByKeyRef.current = new Map(
            Object.entries(change.snapshot ?? {}).flatMap(([key, value]) =>
              isFleetBusEntry(value) ? [[key, value] as const] : []
            ),
          );
        } else if (change.type === "remove") {
          activeByKeyRef.current.delete(change.key);
        } else if (isFleetBusEntry(change.value)) {
          activeByKeyRef.current.set(change.key, change.value);
        } else {
          activeByKeyRef.current.delete(change.key);
        }
        setActive([...activeByKeyRef.current.values()]);
      },
      (error) => {
        console.warn("[RTDB] activeBuses read failed:", error.message);
        // A failed read is not a reconnect, so no snapshot will replace a held fleet.
        activeByKeyRef.current = new Map();
        setActive((current) => (current.length === 0 ? current : []));
        onReadError?.(error);
      },
    );
    return () => {
      unsubscribe();
      activeByKeyRef.current.clear();
    };
  }, [connectionGeneration, resumeGeneration, markSnapshotReceived, onReadError, onReadRecovered]);

  return active;
}
