import type { DocumentData } from "firebase-admin/firestore";
import { db } from "../lib/firebaseAdmin";

/** The parts of a Firestore `routes` query snapshot that subscribers read. */
export interface RouteCatalogDocument {
  id: string;
  data(): DocumentData | undefined;
}

export interface RouteCatalogSnapshot {
  docs: RouteCatalogDocument[];
  docChanges(): Array<{ type: "added" | "modified" | "removed"; doc: RouteCatalogDocument }>;
}

export interface RouteCatalogSubscriber {
  /**
   * One snapshot of the `routes` collection. `initial` is true for the first
   * snapshot after each attach, and for the replay a late subscriber receives:
   * it lists every current document as `added`, so a subscriber can drop
   * cached routes that are absent.
   */
  snapshot(snapshot: RouteCatalogSnapshot, initial: boolean): void;
  /** The listener failed. It reattaches after a backoff; the next snapshot is initial. */
  error(error: unknown): void;
}

export const ROUTE_CATALOG_RECONNECT_INITIAL_MS = 1_000;
export const ROUTE_CATALOG_RECONNECT_MAX_MS = 30_000;

const subscribers = new Set<RouteCatalogSubscriber>();
let unsubscribe: (() => void) | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectDelayMs = ROUTE_CATALOG_RECONNECT_INITIAL_MS;
// Callbacks from an older subscription carry an old generation and are ignored.
let generation = 0;
let latest: RouteCatalogSnapshot | null = null;

function deliver(subscriber: RouteCatalogSubscriber, call: () => void): void {
  if (!subscribers.has(subscriber)) return;
  try {
    call();
  } catch (error) {
    console.error("[Routes] A route catalog subscriber failed:", error);
  }
}

/** Every current document as an `added` change, for a subscriber that joins late. */
function replay(snapshot: RouteCatalogSnapshot): RouteCatalogSnapshot {
  const docs = snapshot.docs;
  return { docs, docChanges: () => docs.map(doc => ({ type: "added" as const, doc })) };
}

function attach(): void {
  if (subscribers.size === 0) return;
  const current = ++generation;
  latest = null;
  unsubscribe = db.collection("routes").onSnapshot(
    (snapshot) => {
      if (current !== generation) return;
      reconnectDelayMs = ROUTE_CATALOG_RECONNECT_INITIAL_MS;
      const initial = latest === null;
      latest = snapshot as unknown as RouteCatalogSnapshot;
      for (const subscriber of [...subscribers]) deliver(subscriber, () => subscriber.snapshot(latest!, initial));
    },
    (error) => {
      if (current !== generation) return;
      generation++;
      latest = null;
      unsubscribe = null;
      for (const subscriber of [...subscribers]) deliver(subscriber, () => subscriber.error(error));
      if (subscribers.size === 0 || reconnectTimer) return;
      const retryInMs = reconnectDelayMs;
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, ROUTE_CATALOG_RECONNECT_MAX_MS);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        attach();
      }, retryInMs);
      reconnectTimer.unref();
    },
  );
}

function detach(): void {
  generation++;
  latest = null;
  const stop = unsubscribe;
  unsubscribe = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  reconnectDelayMs = ROUTE_CATALOG_RECONNECT_INITIAL_MS;
  stop?.();
}

/**
 * Subscribes to the process's single Firestore listener on `routes` (issue
 * #596). The first subscriber attaches it and the last one to leave detaches
 * it, so the telemetry route catalog and the trip-state stop cache share one
 * listener and one set of snapshot reads. A subscriber that joins while the
 * listener is current receives the latest snapshot at once as an initial
 * replay. Returns an idempotent unsubscribe.
 */
export function subscribeRouteCatalog(subscriber: RouteCatalogSubscriber): () => void {
  subscribers.add(subscriber);
  if (!unsubscribe && !reconnectTimer) {
    try {
      attach();
    } catch (error) {
      subscribers.delete(subscriber);
      throw error;
    }
  } else if (latest) {
    const snapshot = replay(latest);
    deliver(subscriber, () => subscriber.snapshot(snapshot, true));
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    subscribers.delete(subscriber);
    if (subscribers.size === 0) detach();
  };
}
