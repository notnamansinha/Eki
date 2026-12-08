// Camera maths for the passenger map (#673): where to point the camera so the bus
// and the next stop sit in the part of the map that app chrome does not cover.
// Web Mercator, as Google Maps draws it; no SDK calls, so it is unit-testable.

export type LatLng = { lat: number; lng: number };
export type MapSize = { width: number; height: number };
/** Pixels of the map covered by app chrome on each side. */
export type MapInsets = { top: number; bottom: number; left: number; right: number };

export const MAX_FOLLOW_ZOOM = 16;
/** Zooming out further than this to show a far next stop would lose the bus; frame the bus alone instead. */
export const MIN_FOLLOW_ZOOM = 14;
const TILE = 256;
const MAX_LAT = 85.0511;

function world(point: LatLng, zoom: number) {
  const scale = TILE * 2 ** zoom;
  const sin = Math.sin((Math.max(-MAX_LAT, Math.min(MAX_LAT, point.lat)) * Math.PI) / 180);
  return { x: ((point.lng + 180) / 360) * scale, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale };
}
function unworld(x: number, y: number, zoom: number): LatLng {
  const scale = TILE * 2 ** zoom;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  return { lat: (180 / Math.PI) * Math.atan(Math.sinh(n)), lng: (x / scale) * 360 - 180 };
}
const finite = (point?: LatLng | null): point is LatLng => Boolean(point) && Number.isFinite(point!.lat) && Number.isFinite(point!.lng);
const areaOf = (size: MapSize, insets: MapInsets) => ({ width: size.width - insets.left - insets.right, height: size.height - insets.top - insets.bottom });
const usable = (area: { width: number; height: number }) => area.width >= 40 && area.height >= 40;

/** Highest zoom, in half steps, at which both points fit in the uncovered area; the bus alone gets MAX_FOLLOW_ZOOM. */
export function followZoom(bus: LatLng, next: LatLng | undefined, size: MapSize, insets: MapInsets): number {
  const area = areaOf(size, insets);
  if (!finite(next) || !usable(area)) return MAX_FOLLOW_ZOOM;
  const a = world(bus, 0), b = world(next, 0);
  const spanX = Math.abs(a.x - b.x), spanY = Math.abs(a.y - b.y);
  const fit = Math.min(spanX > 0 ? Math.log2(area.width / spanX) : Infinity, spanY > 0 ? Math.log2(area.height / spanY) : Infinity);
  const zoom = Math.floor(Math.min(MAX_FOLLOW_ZOOM, fit) * 2) / 2;
  return zoom < MIN_FOLLOW_ZOOM ? MAX_FOLLOW_ZOOM : zoom;
}

/** Whether the bus and the next stop both lie inside the uncovered area at this zoom. */
export function framesBoth(bus: LatLng, next: LatLng, zoom: number, size: MapSize, insets: MapInsets): boolean {
  const area = areaOf(size, insets);
  const a = world(bus, zoom), b = world(next, zoom);
  return usable(area) && Math.abs(a.x - b.x) <= area.width && Math.abs(a.y - b.y) <= area.height;
}

/**
 * Camera centre that puts the bus (and the next stop, when it is being framed)
 * in the middle of the uncovered area rather than the middle of the whole map.
 * `heading` is the map's rotation in degrees clockwise (Google's getHeading):
 * the shift is a screen-space offset, so it is rotated into world space.
 */
export function followCenter(bus: LatLng, next: LatLng | undefined, zoom: number, size: MapSize, insets: MapInsets, heading = 0): LatLng {
  const a = world(bus, zoom);
  const b = finite(next) ? world(next, zoom) : a;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  // Screen centre minus the centre of the uncovered area: the camera sits south of the content when the bottom is covered.
  const sx = (insets.right - insets.left) / 2, sy = (insets.bottom - insets.top) / 2;
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(zoom)) return bus;
  const h = (heading * Math.PI) / 180;
  const dx = sx * Math.cos(h) - sy * Math.sin(h), dy = sx * Math.sin(h) + sy * Math.cos(h);
  return unworld(mid.x + dx, mid.y + dy, zoom);
}
