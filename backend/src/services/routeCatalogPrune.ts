import type { Firestore } from "firebase-admin/firestore";
import type { Database } from "firebase-admin/database";
import { db, rtdb } from "../lib/firebaseAdmin";
import { assertWorkerLeadership, workerRtdbTransaction } from "../lib/workerFence";
import { projectionRouteKey } from "./liveBusProjectionWriter";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ROUTE_PREFIX = "route:";

/** `liveRouteCatalog` as stored: per-route availability, revision lineage and publisher generation. */
export type RouteCatalog = {
  values?: Record<string, unknown>;
  revisions?: Record<string, unknown>;
  generations?: Record<string, number>;
  _workerGeneration?: number;
};

/**
 * Revisions belong to one publisher generation. Every route listed in
 * `values` keeps its recorded generation; a route without one takes the
 * catalog's own, so the lineage survives a successor's first write.
 */
export function catalogGenerations(current: RouteCatalog | null): Record<string, number> {
  return Object.fromEntries(Object.keys(current?.values ?? {}).map(key =>
    [key, current?.generations?.[key] ?? Number(current?._workerGeneration ?? 0)]));
}

function without(map: Record<string, unknown> | undefined, key: string): Record<string, unknown> {
  const rest = { ...map };
  delete rest[key];
  return rest;
}

const hasEntries = (value: unknown) => !!value && typeof value === "object" && Object.keys(value).length > 0;

export interface RouteCatalogPruneSummary {
  /** Route keys found in the catalog (values, revisions or generations). */
  routesChecked: number;
  /** Catalog routes with no Firestore route document. */
  missingRouteIds: string[];
  /** Missing routes removed from the catalog and `publicRouteBuses`. */
  prunedRouteIds: string[];
  /** Missing routes left alone: a bus still runs or is published on them, or a newer generation owns the node. */
  keptRouteIds: string[];
}

export interface RouteCatalogPruneOptions {
  firestore?: Firestore;
  realtimeDatabase?: Database;
  /** Serializes the work for one route with that route's publications and recovery (the projection's per-route queues). */
  inRoute?: <T>(routeId: string, work: () => Promise<T>) => Promise<T>;
  isStopped?: () => boolean;
  /**
   * Called inside that serialized work once a route is pruned, so the publisher
   * forgets what it remembered about the route before anything queued behind
   * the prune runs.
   */
  onPruned?: (routeId: string) => void;
}

/**
 * Removes the live catalog entries of routes that were deleted in Firestore
 * (issue #577, D6). For each `route:{id}` key in `liveRouteCatalog` whose
 * `routes/{id}` document no longer exists and that has no bus, it deletes
 * `publicRouteBuses/route:{id}` and the route's `values`, `revisions` and
 * `generations` entries.
 *
 * "No bus" means no `activeBuses` node names the route and its public node
 * lists no bus; the second check is made inside the transaction that deletes
 * that node. Both writes are fenced worker transactions, so a former leader
 * cannot prune under its successor. Cost per run: one catalog read and one
 * Firestore read per catalog route; a missing route adds one indexed
 * `activeBuses` query and two transactions.
 */
export async function pruneDeletedRouteCatalog(options: RouteCatalogPruneOptions = {}): Promise<RouteCatalogPruneSummary> {
  assertWorkerLeadership();
  const firestore = options.firestore ?? db;
  const realtimeDatabase = options.realtimeDatabase ?? rtdb;
  const inRoute = options.inRoute ?? (<T>(_routeId: string, work: () => Promise<T>) => work());
  const isStopped = options.isStopped ?? (() => false);
  const summary: RouteCatalogPruneSummary = { routesChecked: 0, missingRouteIds: [], prunedRouteIds: [], keptRouteIds: [] };

  const catalog = (await realtimeDatabase.ref("liveRouteCatalog").once("value")).val() as RouteCatalog | null;
  const keys = new Set([catalog?.values, catalog?.revisions, catalog?.generations]
    .flatMap(map => map && typeof map === "object" ? Object.keys(map) : []));
  const routeIds = [...keys]
    .filter(key => key.startsWith(ROUTE_PREFIX) && SAFE_ID.test(key.slice(ROUTE_PREFIX.length)))
    .map(key => key.slice(ROUTE_PREFIX.length))
    .sort();
  summary.routesChecked = routeIds.length;
  if (routeIds.length === 0 || isStopped()) return summary;

  assertWorkerLeadership();
  const documents = await firestore.getAll(...routeIds.map(routeId => firestore.collection("routes").doc(routeId)));
  summary.missingRouteIds = documents.filter(document => !document.exists).map(document => document.id).sort();

  for (const routeId of summary.missingRouteIds) {
    if (isStopped()) break;
    const pruned = await inRoute(routeId, async () => {
      const removed = await pruneRoute(realtimeDatabase, routeId, isStopped);
      if (removed) options.onPruned?.(routeId);
      return removed;
    });
    if (pruned) summary.prunedRouteIds.push(routeId);
    else summary.keptRouteIds.push(routeId);
  }
  return summary;
}

async function pruneRoute(realtimeDatabase: Database, routeId: string, isStopped: () => boolean): Promise<boolean> {
  if (isStopped()) return false;
  assertWorkerLeadership();
  const routeKey = projectionRouteKey(routeId);
  const running = await realtimeDatabase.ref("activeBuses").orderByChild("routeId").equalTo(routeId).limitToFirst(1).once("value");
  if (running.exists()) return false;

  let published = false;
  const node = await workerRtdbTransaction(realtimeDatabase.ref(`publicRouteBuses/${routeKey}`), current => {
    published = false;
    if (isStopped()) return;
    // A cold SDK cache supplies null first; null sends the compare-and-set.
    if (current === null) return null;
    if (hasEntries(current?.buses)) { published = true; return; }
    return null;
  });
  if (published || !node.committed || isStopped()) return false;

  let removed = false;
  const result = await workerRtdbTransaction(realtimeDatabase.ref("liveRouteCatalog"), (current: RouteCatalog | null) => {
    removed = false;
    if (isStopped()) return;
    if (current === null) return null;
    if (![current.values, current.revisions, current.generations].some(map => !!map && Object.hasOwn(map, routeKey))) return;
    removed = true;
    return {
      ...current,
      values: without(current.values, routeKey),
      revisions: without(current.revisions, routeKey),
      generations: without(catalogGenerations(current), routeKey),
    };
  });
  return result.committed && removed;
}
