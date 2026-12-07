"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useMap } from "@vis.gl/react-google-maps";
import type { LatLng } from "@/lib/polyline";
import { auth } from "@/lib/firebaseAuth";
import { apiRequest } from "@/lib/apiClient";
import { routeDisplayPath } from "@/lib/routeDisplayPath";
import { routeLegPaths } from "@/lib/routeLegPaths";
import { publishedStopIndex } from "@/lib/publishedStopIndex";
import { routeProgressPaths, routeTripRange, sliceRoadPath } from "@/lib/routeProgressPaths";

const geometryRequests = new Map<string, Promise<string>>();

function requestRoadGeometry(
  routeId: string,
  direction: "forward" | "reverse",
): Promise<string> {
  const requestKey = `${routeId}:${direction}`;
  const existing = geometryRequests.get(requestKey);
  if (existing) return existing;
  const request = (async () => {
    const currentUser = auth.currentUser;
    if (!currentUser) throw new Error("Route geometry requires authentication.");
    const token = await currentUser.getIdToken();
    const payload = await apiRequest<{
      polyline?: unknown;
      forwardPolyline?: unknown;
      reversePolyline?: unknown;
    }>(
      `/api/routes/${encodeURIComponent(routeId)}/geometry`,
      {
        headers: { Authorization: `Bearer ${token}` },
        fallbackError: "Unable to load road geometry.",
      },
    );
    const directionalPolyline = direction === "reverse"
      ? payload.reversePolyline
      : payload.forwardPolyline ?? payload.polyline;
    if (
      typeof directionalPolyline !== "string" ||
      routeDisplayPath(directionalPolyline, [], true).length < 2
    ) {
      throw new Error("Route geometry service returned an invalid polyline.");
    }
    return directionalPolyline;
  })().finally(() => {
    if (geometryRequests.get(requestKey) === request) {
      geometryRequests.delete(requestKey);
    }
  });
  geometryRequests.set(requestKey, request);
  return request;
}

/** Line colours; admin maps keep the defaults, the passenger map passes the AU palette. */
export interface RoutePalette {
  casing: string;
  casingOpacity?: number;
  line: string;
  active: string;
  passed: string;
}

const DEFAULT_PALETTE: RoutePalette = { casing: "#09090b", line: "#3b82f6", active: "#3b82f6", passed: "#71717a" };
/** Stroke of the From → To trip; covered road inside it is drawn just as wide (#675). */
const TRIP_WEIGHT = 6;

interface DirectionsRouteProps {
  routeId?: string;
  stops: LatLng[];
  /** Encoded road geometry saved when an administrator creates or edits a route. */
  polyline?: string;
  polylineQuality?: "HIGH_QUALITY";
  color?: string;
  hasBuses?: boolean;
  /** Backend indices in travel order. Omit for a colored preview; [] is a live road with no known active leg. */
  nextStopIndices?: readonly number[];
  /** Current accepted, confident match on this exact path; never an animated marker projection. */
  progressDistanceM?: number;
  /** Keep the confirmed configured prefix when this bus follows a separate reroute. */
  completedStopIndex?: number;
  /** A separate live geometry replaces this road's remaining itinerary. */
  hideRemaining?: boolean;
  /** Prevent retained configured progress crossing sessions or itinerary revisions. */
  progressContext?: string;
  /** First required stop in a dynamic path that starts at the bus. */
  firstStopIndex?: number;
  direction: "forward" | "reverse";
  onGeometryReady?: (path: LatLng[]) => void;
  palette?: RoutePalette;
  /** Stop indices (from < to) of the passenger's From/To trip; only this segment stays emphasised (#675). */
  highlightRange?: { from: number; to: number };
}

/**
 * Renders the road-snapped geometry stored with the route. This deliberately
 * does not call the browser Directions service: rendering a map must not add
 * routing cost, quota pressure, or delay to the live GNSS stream.
 */
export default function DirectionsRoute({ routeId, stops, polyline, polylineQuality, color, hasBuses = false, nextStopIndices, progressDistanceM, completedStopIndex, hideRemaining = false, progressContext, firstStopIndex = 0, direction, onGeometryReady, palette = DEFAULT_PALETTE, highlightRange }: DirectionsRouteProps) {
  const map = useMap();
  const stopsKey = JSON.stringify(stops);
  const stableStops = useMemo(() => JSON.parse(stopsKey) as LatLng[], [stopsKey]);
  const [repairedGeometry, setRepairedGeometry] = useState<{
    routeId: string;
    direction: "forward" | "reverse";
    polyline: string;
  } | null>(null);
  const trustedStoredPolyline =
    !routeId || polylineQuality === "HIGH_QUALITY" ? polyline : undefined;
  const storedPath = useMemo(
    () => routeDisplayPath(trustedStoredPolyline, stableStops, Boolean(routeId)),
    [routeId, stableStops, trustedStoredPolyline],
  );
  const repairedPolyline =
    repairedGeometry &&
    repairedGeometry.routeId === routeId &&
    repairedGeometry.direction === direction
      ? repairedGeometry.polyline
      : undefined;
  // Repair is only a fallback: a later trusted route edit must replace it.
  const path = useMemo(() => {
    return repairedPolyline && storedPath.length < 2
      ? routeDisplayPath(repairedPolyline, stableStops, Boolean(routeId))
      : storedPath;
  }, [repairedPolyline, routeId, stableStops, storedPath]);
  const legs = useMemo(() => routeLegPaths(path, stableStops, firstStopIndex), [path, stableStops, firstStopIndex]);
  const highlightFrom = highlightRange?.from, highlightTo = highlightRange?.to;
  const highlightPath = useMemo(() => {
    if (highlightFrom === undefined || highlightTo === undefined || highlightTo <= highlightFrom) return [];
    const segment: LatLng[] = [];
    // legs[i] is the road from stop i-1 to stop i, so From->To is legs From+1..To.
    for (let index = highlightFrom + 1; index <= highlightTo; index++) segment.push(...(legs.get(index) ?? []));
    return segment;
  }, [legs, highlightFrom, highlightTo]);
  const tripRange = useMemo(() => highlightFrom === undefined || highlightTo === undefined
    ? undefined : routeTripRange(legs, highlightFrom, highlightTo), [legs, highlightFrom, highlightTo]);
  // A reroute hides this road's remaining itinerary, so there is no highlight and no dimming.
  const highlighted = !hideRemaining && highlightPath.length >= 2;
  // Location ticks do not recreate road overlays or reproject the itinerary.
  const activeIndices = JSON.stringify([...new Set(nextStopIndices?.flatMap(value => {
    const index = publishedStopIndex(value, stableStops.length);
    return index === undefined ? [] : [index === 0 ? 1 : index];
  }) ?? [])].sort((a, b) => a - b));
  const baseColor = nextStopIndices !== undefined ? palette.line : (color ?? palette.line);
  const { casing, casingOpacity, active: activeColor, passed: passedColor } = palette;
  const singleProgress = (JSON.parse(activeIndices) as number[]).length === 1;
  const completedIndex = publishedStopIndex(completedStopIndex, stableStops.length);
  const confirmedPrefix = useRef<{ path: LatLng[]; context: string; nextStopIndex: number;
    sections: ReturnType<typeof routeProgressPaths> } | null>(null);

  useEffect(() => {
    onGeometryReady?.(path);
  }, [onGeometryReady, path]);

  useEffect(() => {
    if (!routeId || storedPath.length >= 2) return;
    let active = true;
    void requestRoadGeometry(routeId, direction)
      .then((nextPolyline) => {
        if (active) setRepairedGeometry({ routeId, direction, polyline: nextPolyline });
      })
      .catch((error: unknown) => {
        console.warn(
          `[Routes] Road geometry unavailable for ${routeId}:`,
          error instanceof Error ? error.message : error,
        );
      });
    return () => {
      active = false;
    };
  }, [direction, routeId, storedPath]);

  useEffect(() => {
    if (!map || path.length < 2 || hideRemaining) return;

    const outline = new google.maps.Polyline({
      path,
      strokeColor: casing,
      strokeWeight: hasBuses ? 9 : 7,
      strokeOpacity: casingOpacity ?? (hasBuses ? 0.72 : 0.5),
      zIndex: 20,
      map,
    });
    const line = new google.maps.Polyline({
      path,
      strokeColor: baseColor,
      strokeWeight: hasBuses ? 5 : 3,
      strokeOpacity: highlighted ? 0.3 : hasBuses ? 1 : 0.8,
      zIndex: 21,
      map,
    });
    const highlight = highlighted ? new google.maps.Polyline({
      path: highlightPath,
      strokeColor: activeColor,
      strokeWeight: TRIP_WEIGHT,
      strokeOpacity: 1,
      zIndex: 24,
      map,
    }) : null;
    return () => {
      outline.setMap(null);
      line.setMap(null);
      highlight?.setMap(null);
    };
  }, [map, path, hasBuses, baseColor, hideRemaining, casing, casingOpacity, highlighted, highlightPath, activeColor]);

  useEffect(() => {
    if (!map || path.length < 2) return;
    if (confirmedPrefix.current?.path !== path || confirmedPrefix.current?.context !== progressContext) {
      confirmedPrefix.current = null;
    }
    const overlays: google.maps.Polyline[] = [];
    const add = (section: LatLng[], strokeColor: string, zIndex: number) => {
      if (section.length >= 2) overlays.push(new google.maps.Polyline({ path: section, strokeColor,
        strokeWeight: hasBuses ? 5 : 3, strokeOpacity: highlighted ? 0.3 : 1, zIndex, map }));
    };
    const addCompleted = (sections: ReturnType<typeof routeProgressPaths>) => {
      add(sections.completed, passedColor, 22);
      // Inside the From → To trip, covered road is drawn over the highlight so the
      // passenger still sees how far the bus has come (#675).
      if (!highlighted || !tripRange || sections.completedDistanceM === undefined) return;
      const covered = sliceRoadPath(path, tripRange.start, Math.min(tripRange.end, sections.completedDistanceM));
      if (covered.length >= 2) overlays.push(new google.maps.Polyline({ path: covered, strokeColor: passedColor,
        strokeWeight: TRIP_WEIGHT, strokeOpacity: 1, zIndex: 25, map }));
    };
    if (completedIndex !== undefined && completedIndex > 0) {
      addCompleted(confirmedPrefix.current?.sections ?? routeProgressPaths(path, legs, completedIndex));
    }
    for (const index of JSON.parse(activeIndices) as number[]) {
      if (singleProgress) {
        const measured = routeProgressPaths(path, legs, index, progressDistanceM);
        const sections = measured.matchedDistanceM === undefined && confirmedPrefix.current?.nextStopIndex === index
          ? confirmedPrefix.current.sections : measured;
        if (progressContext && !hideRemaining && (measured.matchedDistanceM !== undefined ||
            !confirmedPrefix.current || confirmedPrefix.current.nextStopIndex !== index)) {
          confirmedPrefix.current = { path, context: progressContext, nextStopIndex: index, sections };
        }
        addCompleted(sections);
        if (!hideRemaining) add(sections.active, activeColor, 23);
      } else {
        // A fleet has no shared completed distance. Preserve each active leg.
        if (!hideRemaining) add(legs.get(index) ?? [], activeColor, 23);
      }
    }
    return () => overlays.forEach(line => line.setMap(null));
  }, [map, path, hasBuses, legs, activeIndices, singleProgress, progressDistanceM, completedIndex, hideRemaining, progressContext, activeColor, passedColor, highlighted, tripRange]);

  return null;
}
