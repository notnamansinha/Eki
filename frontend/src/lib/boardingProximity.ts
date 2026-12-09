"use client";

import { useEffect, useMemo, useState } from "react";
import { getDistanceMeters } from "@/lib/mapUtils";

type Point = { lat: number; lng: number };
export type DeviceFix = Point & { accuracy: number };

/** The bus must be this close to the passenger (the server's own boarding radius). */
export const BUS_RADIUS_M = 150;
/** The passenger must be this close to their chosen boarding stop (a stop plus a street of slack). */
export const STOP_RADIUS_M = 300;
/** Reported fix error that may be forgiven when measuring a distance. */
export const MAX_ACCURACY_ALLOWANCE_M = 50;
/** Attempts while in range, one every RETRY_INTERVAL_MS (FR-PAS-053 follow-up, issue #668). */
export const MAX_PROXIMITY_ATTEMPTS = 6;
export const RETRY_INTERVAL_MS = 12_000;

/** Distance with the fix's own error forgiven, up to the allowance. Never negative. */
export function distanceWithAllowance(a: Point, b: Point, accuracy: number): number {
  const allowance = Math.min(Math.max(accuracy, 0), MAX_ACCURACY_ALLOWANCE_M);
  return Math.max(0, getDistanceMeters(a, b) - allowance);
}

/**
 * Whether to try boarding without waiting for stop progress: the passenger is
 * at their boarding stop and the bus is beside them. Judged on the device from
 * a position that is never sent; the join request carries its own single fix.
 */
export function isBoardingInRange(fix: DeviceFix | undefined, bus: Point | undefined, boardingStop: Point | undefined): boolean {
  if (!fix || !bus || !boardingStop) return false;
  return distanceWithAllowance(fix, boardingStop, fix.accuracy) <= STOP_RADIUS_M &&
    distanceWithAllowance(fix, bus, fix.accuracy) <= BUS_RADIUS_M;
}

/** Straight-line distance from the passenger to the bus, rounded to 10 m like the server's own 403 (issue #669). */
export function roundedBusDistanceM(fix: Point | undefined, bus: Point | undefined): number | undefined {
  if (!fix || !bus) return undefined;
  return Math.round(getDistanceMeters(fix, bus) / 10) * 10;
}

/**
 * Watches the device position while `enabled` and counts boarding attempts
 * while the passenger is in range: one at once, then one per interval, up to
 * the cap. `attempt` is 0 until in range; each change is a new chance to board.
 * Positions stay on the device.
 *
 * `key` names what is being counted (the ride and boarding stop): a new key
 * counts again from 0, so another stop or ride gets its own attempts.
 * `resumeFrom` is the count an earlier mount reached for the first key, so
 * a bar mounted again neither repeats an attempt nor gets a fresh cap.
 */
export function useBoardingProximity(
  enabled: boolean, bus: Point | undefined, boardingStop: Point | undefined, key = "", resumeFrom = 0,
) {
  const [fix, setFix] = useState<DeviceFix>();
  const [count, setCount] = useState({ key, attempt: Math.min(Math.max(resumeFrom, 0), MAX_PROXIMITY_ATTEMPTS) });
  const [denied, setDenied] = useState(false);
  const [watchGeneration, setWatchGeneration] = useState(0);
  if (count.key !== key) setCount({ key, attempt: 0 });

  useEffect(() => {
    if (!enabled || typeof navigator === "undefined" || typeof navigator.geolocation?.watchPosition !== "function") return;
    const watch = navigator.geolocation.watchPosition(
      position => {
        setDenied(false);
        setFix({ lat: position.coords.latitude, lng: position.coords.longitude, accuracy: position.coords.accuracy });
      },
      error => { setDenied(error.code === 1); setFix(undefined); },
      { enableHighAccuracy: true, maximumAge: 10_000 },
    );
    return () => navigator.geolocation.clearWatch(watch);
  }, [enabled, watchGeneration]);

  // The browser removes a watch it refused; once location is allowed again, watch again.
  useEffect(() => {
    if (!enabled || !denied || typeof navigator === "undefined" || typeof navigator.permissions?.query !== "function") return;
    let current = true;
    let status: PermissionStatus | undefined;
    const changed = () => { if (status && status.state !== "denied") setWatchGeneration(generation => generation + 1); };
    // Through a promise, so a browser that cannot query this permission only skips the re-watch.
    Promise.resolve().then(() => navigator.permissions.query({ name: "geolocation" })).then(result => {
      if (!current) return;
      status = result;
      result.addEventListener("change", changed);
    }, () => {});
    return () => { current = false; status?.removeEventListener("change", changed); };
  }, [enabled, denied]);

  const busLat = bus?.lat;
  const busLng = bus?.lng;
  const stopLat = boardingStop?.lat;
  const stopLng = boardingStop?.lng;
  const inRange = useMemo(
    () => enabled && isBoardingInRange(
      fix,
      busLat === undefined || busLng === undefined ? undefined : { lat: busLat, lng: busLng },
      stopLat === undefined || stopLng === undefined ? undefined : { lat: stopLat, lng: stopLng },
    ),
    [enabled, fix, busLat, busLng, stopLat, stopLng],
  );

  useEffect(() => {
    if (!inRange) return;
    // Deferred so the first attempt is not a synchronous state change in the effect.
    const first = setTimeout(() => setCount(current => (current.attempt === 0 ? { ...current, attempt: 1 } : current)), 0);
    const timer = setInterval(
      () => setCount(current => ({ ...current, attempt: Math.min(current.attempt + 1, MAX_PROXIMITY_ATTEMPTS) })),
      RETRY_INTERVAL_MS,
    );
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [inRange, key]);

  const attempt = count.key === key ? count.attempt : 0;
  // `distanceM` is undefined until a fix arrives; `denied` means location is off for this site.
  const distanceM = enabled ? roundedBusDistanceM(fix, bus) : undefined;
  return { inRange, attempt: enabled ? attempt : 0, distanceM, denied: enabled && denied };
}
