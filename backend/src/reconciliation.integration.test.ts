import express from "express";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeApp, deleteApp, type App } from "firebase-admin/app";
import { Firestore, Timestamp } from "firebase-admin/firestore";
import { getDatabase, type Database } from "firebase-admin/database";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc } from "firebase/firestore";
const state = vi.hoisted(() => ({ firestore: null as Firestore | null, realtime: null as Database | null,
  claims: new Map<string, Record<string, unknown>>(), authGate: null as Promise<void> | null, active: 0, maximum: 0 }));
vi.mock("./lib/firebaseAdmin", () => ({
  db: { collection: (name: string) => state.firestore!.collection(name), runTransaction: (work: any) => state.firestore!.runTransaction(work) },
  rtdb: { ref: (path: string) => state.realtime!.ref(path) },
  // Never make live Auth calls. Firestore and RTDB below are actual loopback SDKs.
  auth: { getUser: async (uid: string) => {
    state.active++; state.maximum = Math.max(state.maximum, state.active);
    try { if (state.authGate) await state.authGate; await new Promise(done => setTimeout(done, 1)); return { customClaims: state.claims.get(uid) ?? {} }; }
    finally { state.active--; }
  }, setCustomUserClaims: async (uid: string, value: Record<string, unknown>) => { state.claims.set(uid, value); }, revokeRefreshTokens: async () => {} },
}));
import { syncRoleClaimsChunk } from "./syncRoleClaims";
import { runAbandonedRideReconciliation, runStaleLiveNodeRetirement, startAbandonedRideReconciler } from "./services/abandonedRideReconciler";
import { pruneDeletedRouteCatalog } from "./services/routeCatalogPrune";
import { WorkerFence } from "./lib/workerFence";
vi.mock("./middleware/requireAdmin", () => ({ requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next() }));
import fleetRouter, { reconcileFleetAuthorization, drainFleetMutations, setFleetMutationLockSleepForTests } from "./routes/fleet";
const integration = process.env.FIREBASE_RULES_TEST === "1" ? describe : describe.skip;
integration("bounded reconciliation against actual Firebase emulators", () => {
  let app: App; let seederApp: App; let seeder: Database; let server: Server; let base: string;
  beforeAll(async () => {
    for (const host of [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_DATABASE_EMULATOR_HOST]) {
      if (!host || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(host)) throw Error("Both loopback emulators required");
    }
    // Separate namespace avoids interference with rules/fencing/crash suites.
    app = initializeApp({ projectId: "demo-eki-reconciliation-test", databaseURL: "http://127.0.0.1:9005/?ns=demo-eki-reconciliation-test-default-rtdb",
      credential: { getAccessToken: async () => ({ access_token: "owner", expires_in: 3600 }) } }, "reconciliation-integration");
    state.firestore = new Firestore({ projectId: "demo-eki-reconciliation-test", host: process.env.FIRESTORE_EMULATOR_HOST, ssl: false });
    state.realtime = getDatabase(app);
    // Seeds through a second handle, so the code under test starts with an
    // empty local cache, as a worker that never wrote the node does.
    seederApp = initializeApp(app.options, "reconciliation-integration-seeder");
    seeder = getDatabase(seederApp);
    const http = express(); http.use(express.json()); http.use("/api/fleet", fleetRouter);
    server = await new Promise<Server>(done => { const listener = http.listen(0, "127.0.0.1", () => done(listener)); });
    const address = server.address(); if (!address || typeof address === "string") throw Error("No address");
    base = `http://127.0.0.1:${address.port}`;
  });
  beforeEach(async () => {
    await drainFleetMutations(false);
    for (const name of ["ride_sessions", "active_rides", "_active_bus_locks", "drivers", "buses", "_fleet_reconciliation_locks", "devices", "routes", "_fleet_operations", "bus_locations", "_userAuthorization", "users"]) {
      const docs = await state.firestore!.collection(name).get();
      for (let index = 0; index < docs.size; index += 400) {
        const batch = state.firestore!.batch(); docs.docs.slice(index, index + 400).forEach(doc => batch.delete(doc.ref)); await batch.commit();
      }
    }
    await state.realtime!.ref().set(null); state.claims.clear(); state.maximum = 0; state.authGate = null;
  });
  afterAll(async () => { await drainFleetMutations(false); await new Promise<void>(done => server.close(() => done())); await state.firestore?.terminate(); if (seederApp) await deleteApp(seederApp); if (app) await deleteApp(app); });
  it("expires an unused automatic return after 16 hours while protecting overnight readiness and a replacement lock", async () => {
    const now = Date.now();
    for (const [id, hours] of [["overnight", 13], ["expired", 17], ["replaced", 48]] as const) {
      const old = now - hours * 60 * 60_000;
      await state.firestore!.collection("ride_sessions").doc(id).set({ busId: id, routeId: "route", driverId: "driver", status: "armed", automaticTurnaround: true, armedAt: old });
      await state.firestore!.collection("active_rides").doc(`${id}_route`).set({ sessionId: id, tripState: "pre_departure", hasDepartedOrigin: false, updatedAt: old });
      await state.firestore!.collection("_active_bus_locks").doc(id).set({ sessionId: id === "replaced" ? "new-session" : id });
      await state.realtime!.ref(`activeBuses/${id}_route`).set({ sessionId: id, tripState: "pre_departure", timestamp: old });
    }
    const summary = await runAbandonedRideReconciliation({ now });
    expect(summary.protectedIds).toEqual(["overnight"]);
    expect(summary.interruptedIds).toEqual(["expired", "replaced"]);
    expect((await state.firestore!.collection("_active_bus_locks").doc("expired").get()).exists).toBe(false);
    expect((await state.firestore!.collection("_active_bus_locks").doc("overnight").get()).data()?.sessionId).toBe("overnight");
    expect((await state.firestore!.collection("_active_bus_locks").doc("replaced").get()).data()?.sessionId).toBe("new-session");
    expect((await state.realtime!.ref("activeBuses/expired_route").get()).exists()).toBe(false);
    expect((await state.firestore!.collection("ride_sessions").doc("expired").get()).data()?.status).toBe("interrupted");
  });
  it("completes an active ride that reached no stop for three hours while its tracker keeps reporting", async () => {
    const now = Date.now(), hour = 60 * 60_000, lastStop = now - 4 * hour;
    await state.firestore!.collection("ride_sessions").doc("stalled").set({ busId: "Bus01", routeId: "route_02", driverId: "driver",
      status: "active", startTime: now - 6 * hour, activatedAt: now - 6 * hour, updatedAt: lastStop,
      stopsReached: { gate: { stopId: "gate", timestamp: now - 6 * hour }, guest: { stopId: "guest", timestamp: lastStop } } });
    await state.firestore!.collection("ride_sessions").doc("moving").set({ busId: "Bus02", routeId: "route_02", driverId: "driver",
      status: "active", startTime: now - 6 * hour, stopsReached: { gate: { stopId: "gate", timestamp: now - hour } } });
    for (const [busId, sessionId] of [["Bus01", "stalled"], ["Bus02", "moving"]]) {
      await state.firestore!.collection("active_rides").doc(`${busId}_route_02`).set({ sessionId, tripState: "in_service", updatedAt: now - 60_000 });
      await state.firestore!.collection("_active_bus_locks").doc(busId).set({ sessionId });
      await state.firestore!.collection("bus_locations").doc(busId).set({ automaticServiceEpoch: 2 });
      await seeder.ref(`activeBuses/${busId}_route_02`).set({ sessionId, busId, routeId: "route_02", status: "active",
        tripState: "in_service", lat: 23.03, lng: 72.5, timestamp: now - 1000, receivedAt: now - 1000 });
    }
    const summary = await runAbandonedRideReconciliation({ now });
    expect(summary.completedIds).toEqual(["stalled"]);
    expect(summary.protectedIds).toEqual(["moving"]);
    const session = (await state.firestore!.collection("ride_sessions").doc("stalled").get()).data();
    expect(session).toMatchObject({ status: "completed", completionReason: "no_progress_timeout", endTime: lastStop, noProgressHours: 3 });
    expect((await state.firestore!.collection("_active_bus_locks").doc("Bus01").get()).exists).toBe(false);
    expect((await state.firestore!.collection("active_rides").doc("Bus01_route_02").get()).exists).toBe(false);
    expect((await state.firestore!.collection("bus_locations").doc("Bus01").get()).data()?.automaticServiceEpoch).toBe(3);
    expect((await state.firestore!.collection("completed_trips").doc("stalled").get()).exists).toBe(false);
    const retired = (await state.realtime!.ref("activeBuses/Bus01_route_02").get()).val();
    expect(retired).toMatchObject({ status: "offline", busId: "Bus01" });
    expect(retired).not.toHaveProperty("sessionId");
    expect(retired).not.toHaveProperty("automaticServicePaused");
    expect((await state.firestore!.collection("_active_bus_locks").doc("Bus02").get()).data()?.sessionId).toBe("moving");
    expect((await state.realtime!.ref("activeBuses/Bus02_route_02/sessionId").get()).val()).toBe("moving");
  });
  it("interrupts 201 stale sessions through mutating cursors and preserves newer/unknown lifecycles", async () => {
    const now = Date.now(), old = now - 14 * 60 * 60 * 1000;
    const batch = state.firestore!.batch(); const live: Record<string, unknown> = {};
    for (let index = 0; index < 203; index++) {
      const id = `session_${String(index).padStart(4, "0")}`, busId = `bus_${index}`, key = `${busId}_route`;
      batch.set(state.firestore!.collection("ride_sessions").doc(id), { busId, routeId: "route", status: "active", updatedAt: old });
      if (index < 201) {
        batch.set(state.firestore!.collection("active_rides").doc(key), { busId, sessionId: id, updatedAt: old });
        live[key] = { busId, sessionId: id, timestamp: old };
      } else if (index === 201) {
        batch.set(state.firestore!.collection("active_rides").doc(key), { busId, sessionId: id, updatedAt: now });
        live[key] = { busId, sessionId: "newer-session", timestamp: now };
      } else live[key] = { busId, sessionId: id }; // Unknown activity is protected.
    }
    await batch.commit(); await state.realtime!.ref("activeBuses").set(live);
    let cursor: string | undefined; let total = 0; let interrupted = 0;
    do {
      const page = await runAbandonedRideReconciliation({ firestore: state.firestore!, realtimeDatabase: state.realtime!, now, cursor });
      expect(page.scanned).toBeLessThanOrEqual(100); total += page.scanned; interrupted += page.interruptedIds.length; cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(total).toBe(203); expect(interrupted).toBe(201);
    expect((await state.firestore!.collection("active_rides").get()).size).toBe(1);
    expect((await state.firestore!.collection("ride_sessions").doc("session_0200").get()).data()?.status).toBe("interrupted");
    expect((await state.realtime!.ref("activeBuses").get()).val()).toEqual({ bus_201_route: live.bus_201_route, bus_202_route: live.bus_202_route });
    // The checkpoint remains valid after earlier candidates disappear from the query.
    expect((await runAbandonedRideReconciliation({ firestore: state.firestore!, realtimeDatabase: state.realtime!, now, cursor: "session_0199" })).scanned).toBe(2);
  }, 60000);
  it("serializes CLI publication and fleet demotion with the real durable mutex", async () => {
    const userRef = state.firestore!.collection("users").doc("auth_uid");
    await userRef.set({ role: "admin" });
    await state.firestore!.collection("drivers").doc("driver").set({ authUid: "auth_uid", assignedBusId: null });
    let release!: () => void;
    state.authGate = new Promise<void>(done => { release = done; });
    const publication = syncRoleClaimsChunk(["auth_uid"]);
    // The admin route waits up to 5 s for a held lock; skip the waits so the held lock is still refused within this test.
    setFleetMutationLockSleepForTests(async () => {});
    try {
      await vi.waitFor(() => expect(state.active).toBe(1));
      expect((await fetch(`${base}/api/fleet/drivers/driver`, { method: "DELETE" })).status).toBe(409);
      await expect(syncRoleClaimsChunk(["auth_uid"])).rejects.toThrow("Fleet authorization");
    } finally { release(); await publication; state.authGate = null; setFleetMutationLockSleepForTests(null); }
    expect((await fetch(`${base}/api/fleet/drivers/driver`, { method: "DELETE" })).status).toBe(200);
    // HTTP responses may precede the fleet wrapper's lock/audit cleanup.
    await drainFleetMutations(false);
    expect(await syncRoleClaimsChunk(["auth_uid"])).toEqual([true]);
    expect(state.claims.get("auth_uid")?.role).toBe("passenger");
    expect(state.claims.get("auth_uid")?.admin).toBeUndefined();
    const authorization = (await state.firestore!.collection("_userAuthorization").doc("auth_uid").get()).data();
    expect(authorization?.role).toBe("passenger");
    expect((await state.realtime!.ref("_userAuthorization/auth_uid").get()).val()).toMatchObject({
      role: "passenger", version: authorization?.version,
    });
    expect((await state.firestore!.collection("_fleet_reconciliation_locks").doc("singleton").get()).exists).toBe(false);
  });
  it("visits 1001 drivers with bounded real queries and targeted RTDB repair; Auth is synthetic", async () => {
    await state.firestore!.collection("buses").doc("bus").set({ assignedRoutes: ["route"] });
    for (let start = 0; start < 1001; start += 400) {
      const batch = state.firestore!.batch();
      for (let index = start; index < Math.min(start + 400, 1001); index++) batch.set(state.firestore!.collection("drivers").doc(`driver_${String(index).padStart(4, "0")}`), { authUid: `auth_${index}`, assignedBusId: "bus" });
      await batch.commit();
    }
    let cursor: string | undefined; const visited = new Set<string>();
    do {
      const page = await reconcileFleetAuthorization(Date.now() + 30000, null, undefined, cursor);
      expect(page.records.length).toBeLessThanOrEqual(100); expect(page.failed).toBe(0);
      page.records.forEach(record => visited.add(record.driverId)); cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(visited.size).toBe(1001); expect(state.maximum).toBeLessThanOrEqual(10);
    expect(Object.keys((await state.realtime!.ref("driverRouteAssignments").get()).val())).toHaveLength(1001);
    expect((await state.firestore!.collection("_fleet_reconciliation_locks").doc("singleton").get()).exists).toBe(false);
  }, 60000);
  it("rejects a conflicting 301st device and deletes all 201 inactive RTDB nodes through real SDK transactions", async () => {
    const bus = state.firestore!.collection("buses").doc("bus");
    await bus.set({ assignedRoutes: ["route", "other"] }); await state.firestore!.collection("routes").doc("route").set({ name: "Route" });
    const batch = state.firestore!.batch();
    for (let index = 0; index < 301; index++) batch.set(state.firestore!.collection("devices").doc(`device_${String(index).padStart(4, "0")}`), { busId: "bus", routeId: index === 300 ? "other" : "route" });
    await batch.commit();
    const response = await fetch(`${base}/api/fleet/buses/bus`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Bus", assignedRoutes: ["route"] }) });
    expect(response.status).toBe(409); await response.json(); await drainFleetMutations(false);
    expect((await bus.get()).data()?.assignedRoutes).toEqual(["route", "other"]);
    const cleanup = state.firestore!.batch(); (await state.firestore!.collection("devices").get()).docs.forEach(doc => cleanup.delete(doc.ref)); await cleanup.commit();
    const nodes = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`old_${String(index).padStart(4, "0")}`, { busId: "bus", timestamp: index }]));
    await state.realtime!.ref("activeBuses").set({ ...nodes, keep: { busId: "another" } });
    const deleted = await fetch(`${base}/api/fleet/buses/bus`, { method: "DELETE" });
    expect(deleted.status).toBe(200); await deleted.json(); await drainFleetMutations(false);
    expect((await state.realtime!.ref("activeBuses").get()).val()).toEqual({ keep: { busId: "another" } });
    expect((await bus.get()).exists).toBe(false);
  }, 60000);

  it("preserves timestamp and nested bus metadata through real merge transforms, including first creation", async () => {
    const bus = state.firestore!.collection("buses").doc("bus");
    const createdAt = Timestamp.fromMillis(123000);
    const metadata = { inspections: { lastAt: Timestamp.fromMillis(456000), passed: true }, tags: ["accessible"] };
    await bus.set({ name: "Before", assignedRouteId: "legacy", createdAt, metadata });
    await state.firestore!.collection("routes").doc("route").set({ name: "Route" });
    const save = (id: string, body: unknown) => fetch(`${base}/api/fleet/buses/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const edited = await save("bus", { name: "After", assignedRoutes: ["route"], metadata: { injected: true }, createdAt: 999 });
    expect(edited.status).toBe(200); expect(await edited.json()).toEqual({ saved: true });
    expect((await bus.get()).data()).toEqual({ id: "bus", name: "After", assignedRoutes: ["route"], createdAt, metadata });
    const created = await save("new_bus", { name: "New", assignedRoutes: [], createdAt: 999 });
    expect(created.status).toBe(200); await created.json();
    expect((await state.firestore!.collection("buses").doc("new_bus").get()).data()).toEqual({ id: "new_bus", name: "New", assignedRoutes: [] });
  });

  it("denies a saved token through actual rules after production fleet reassignment and deletion", async () => {
    const [host, port] = process.env.FIRESTORE_EMULATOR_HOST!.split(":");
    const environment = await initializeTestEnvironment({ projectId: "demo-eki-reconciliation-test", firestore: {
      host, port: Number(port), rules: readFileSync(process.env.FIRESTORE_RULES_PATH ?? resolve(__dirname, "../../firestore.rules"), "utf8"),
    } });
    try {
      await state.firestore!.collection("buses").doc("security_bus").set({ assignedRoutes: ["route"] });
      const assign = (uid: string, assignedBusId: string | null = "security_bus") => fetch(`${base}/api/fleet/drivers/security_driver`, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Synthetic operator", authUid: uid, assignedBusId }) });
      const original = await assign("former_uid"); expect(original.status).toBe(200); await original.json(); await drainFleetMutations(false);
      const oldClaims = { ...state.claims.get("former_uid")! };
      const old = environment.authenticatedContext("former_uid", oldClaims);
      const session = (client: ReturnType<typeof environment.authenticatedContext>) => doc(client.firestore(), "ride_sessions", "security_session");
      await state.firestore!.collection("ride_sessions").doc("security_session").set({ driverId: "security_driver", busId: "security_bus", passengers: {}, boardingCode: "SYNTHETIC" });
      await assertSucceeds(getDoc(session(old)));
      const replacement = await assign("replacement_uid"); expect(replacement.status).toBe(200); await replacement.json(); await drainFleetMutations(false);
      await assertFails(getDoc(session(old)));
      const fresh = environment.authenticatedContext("replacement_uid", state.claims.get("replacement_uid")!);
      await assertSucceeds(getDoc(session(fresh)));
      const removed = await fetch(`${base}/api/fleet/drivers/security_driver`, { method: "DELETE" });
      expect(removed.status).toBe(200); await removed.json(); await drainFleetMutations(false);
      await assertFails(getDoc(session(fresh)));
      // Reusing the original principal and assignment cannot restore old access.
      const restored = await assign("former_uid"); expect(restored.status).toBe(200); await restored.json(); await drainFleetMutations(false);
      await assertFails(getDoc(session(old)));
      const restoredClient = environment.authenticatedContext("former_uid", state.claims.get("former_uid")!);
      await assertSucceeds(getDoc(session(restoredClient)));
      const unassigned = await assign("former_uid", null); expect(unassigned.status).toBe(200); await unassigned.json(); await drainFleetMutations(false);
      await assertFails(getDoc(session(restoredClient)));
      const unassignedClient = environment.authenticatedContext("former_uid", state.claims.get("former_uid")!);
      await assertSucceeds(getDoc(doc(unassignedClient.firestore(), "drivers", "security_driver")));
      await assertFails(getDoc(session(unassignedClient)));
      // RTDB omits null fields; this must not cause recurring revocation.
      const reconciliation = await reconcileFleetAuthorization();
      expect(reconciliation).toMatchObject({ checked: 1, repaired: 0, failed: 0 });
    } finally { await environment.cleanup(); }
  }, 60000);

  // Issue #577: the 2026-10-28 stuck ride. End ride early saved the session as
  // interrupted and deleted the lock and active_rides, but the RTDB step
  // returned undefined on a cold cache, so activeBuses kept the in_service ride.
  it("retires the 2026-10-28 stuck ride node after the 10 min grace and never touches running sessions", async () => {
    const endedAt = Date.parse("2026-10-28T09:16:43Z"), now = Date.now();
    const sessions = state.firestore!.collection("ride_sessions");
    await sessions.doc("ride_1028").set({ busId: "Bus01", routeId: "route_01", driverId: "driver_1", status: "interrupted",
      interruptionReason: "manual_end_early", endTime: Timestamp.fromMillis(endedAt), updatedAt: Timestamp.fromMillis(endedAt) });
    const stuck = { busId: "Bus01", routeId: "route_01", sessionId: "ride_1028", driverId: "driver_1", status: "active", tripState: "in_service",
      deviceState: "offline", currentStopIndex: 2, hasDepartedOrigin: true, timestamp: endedAt - 60_000, _workerGeneration: 3 };
    const nodes: Record<string, Record<string, unknown>> = { Bus01_route_01: stuck };
    for (const status of ["pending", "armed", "active"]) {
      const id = `ride_${status}`, busId = `Bus_${status}`;
      // Running sessions with long-past timestamps: only their status protects them.
      await sessions.doc(id).set({ busId, routeId: "route_01", status, updatedAt: Timestamp.fromMillis(endedAt) });
      nodes[`${busId}_route_01`] = { busId, routeId: "route_01", sessionId: id, status: "active", tripState: status === "active" ? "in_service" : "pre_departure", timestamp: endedAt };
    }
    // The bus's earlier ride ended, and a replacement ride now owns the key.
    await sessions.doc("ride_old").set({ busId: "Bus05", routeId: "route_01", status: "interrupted", endTime: Timestamp.fromMillis(endedAt) });
    await sessions.doc("ride_new").set({ busId: "Bus05", routeId: "route_01", status: "active", updatedAt: Timestamp.fromMillis(now) });
    nodes.Bus05_route_01 = { busId: "Bus05", routeId: "route_01", sessionId: "ride_new", previousSessionId: "ride_old", status: "active", tripState: "in_service", timestamp: now };
    // An ended session whose node a successor generation already stamped.
    await sessions.doc("ride_successor").set({ busId: "Bus06", routeId: "route_01", status: "interrupted", endTime: Timestamp.fromMillis(endedAt) });
    nodes.Bus06_route_01 = { busId: "Bus06", routeId: "route_01", sessionId: "ride_successor", status: "active", tripState: "in_service", timestamp: endedAt, _workerGeneration: 9 };
    await seeder.ref("activeBuses").set(nodes);
    const live = async () => (await state.realtime!.ref("activeBuses").get()).val();
    const pass = (at: number) => new WorkerFence("reconciler", 5, performance.now() + 60_000)
      .run(() => runStaleLiveNodeRetirement({ firestore: state.firestore!, realtimeDatabase: state.realtime!, now: at }));

    const inside = await pass(endedAt + 10 * 60_000 - 1);
    expect(inside).toMatchObject({ nodesRead: 6, sessionsChecked: 6, liveNodeKeysRetired: [] });
    expect(await live()).toEqual(nodes);

    const after = await pass(endedAt + 10 * 60_000);
    expect(after.liveNodeKeysRetired).toEqual(["Bus01_route_01"]);
    const retired = (await live()).Bus01_route_01;
    expect(retired).toMatchObject({ busId: "Bus01", routeId: "route_01", status: "offline", deviceState: "offline", timestamp: stuck.timestamp,
      automaticServicePaused: true, automaticServiceState: "paused", serviceSetupPending: false, _workerGeneration: 5 });
    expect(typeof retired.lifecycleUpdatedAt).toBe("number");
    for (const field of ["sessionId", "driverId", "tripState", "currentStopIndex", "hasDepartedOrigin"]) expect(retired).not.toHaveProperty(field);
    const untouched = await live(); delete untouched.Bus01_route_01;
    expect(untouched).toEqual(Object.fromEntries(Object.entries(nodes).filter(([key]) => key !== "Bus01_route_01")));
    // The pass writes only RTDB: no lock, active ride or session change.
    expect((await state.firestore!.collection("_active_bus_locks").doc("Bus01").get()).exists).toBe(false);
    expect((await state.firestore!.collection("active_rides").doc("Bus01_route_01").get()).exists).toBe(false);
    expect((await sessions.doc("ride_1028").get()).data()?.status).toBe("interrupted");
    // Repeating the pass changes nothing: the retired node carries no session.
    expect((await pass(endedAt + 20 * 60_000)).liveNodeKeysRetired).toEqual([]);

    // The scheduled reconciler (startup pass, then hourly) finds the same state
    // and logs the key. It runs here without a fence, and its abandoned-session
    // pass would interrupt the long-idle running sessions above, so only the
    // stuck ride and the replacement ride are left for it.
    for (const id of ["ride_pending", "ride_armed", "ride_active", "ride_successor"]) await sessions.doc(id).delete();
    await seeder.ref("activeBuses").set({ Bus01_route_01: stuck, Bus05_route_01: nodes.Bus05_route_01 });
    const log = vi.spyOn(console, "log");
    const stopReconciler = startAbandonedRideReconciler();
    try {
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("[RideReconciliation] Stale live nodes",
        expect.objectContaining({ liveNodeKeysRetired: ["Bus01_route_01"] })), { timeout: 20_000 });
    } finally { stopReconciler(); log.mockRestore(); }
    const latest = await live();
    expect(latest.Bus01_route_01).toMatchObject({ status: "offline", automaticServicePaused: true });
    expect(latest.Bus01_route_01).not.toHaveProperty("sessionId");
    expect(latest.Bus05_route_01).toEqual(nodes.Bus05_route_01);
  }, 60000);

  // Issue #577, D6: the live catalog keeps entries of routes deleted in Firestore.
  it("prunes the catalog entries and public node of deleted routes, keeping routes that exist or still have a bus", async () => {
    for (const id of ["route_01", "Route-1"]) await state.firestore!.collection("routes").doc(id).set({ name: id });
    const empty = { active: 0, available: 0, freshestAt: 0 };
    const routes = ["route_01", "Route-1", "qa-balcony-20261008", "qa-stationary-20261009", "qa-running", "qa-published"];
    const keyed = (value: (id: string) => unknown) => Object.fromEntries(routes.map(id => [`route:${id}`, value(id)]));
    const catalog = { values: keyed(() => empty), revisions: keyed(() => 4), generations: keyed(() => 3), _workerGeneration: 3 };
    const publicBus = { busId: "Bus07", routeId: "qa-published", status: "offline" };
    const publicNodes = keyed(id => ({ revision: 4, _workerGeneration: 3, ...(id === "qa-published" ? { buses: { "node:Bus07_qa-published": publicBus } } : {}) }));
    await seeder.ref().update({ liveRouteCatalog: catalog, publicRouteBuses: publicNodes,
      "activeBuses/Bus08_qa-running": { busId: "Bus08", routeId: "qa-running", status: "offline" } });
    const prune = () => new WorkerFence("projection", 5, performance.now() + 60_000)
      .run(() => pruneDeletedRouteCatalog({ firestore: state.firestore!, realtimeDatabase: state.realtime! }));

    expect(await prune()).toEqual({ routesChecked: 6, missingRouteIds: ["qa-balcony-20261008", "qa-published", "qa-running", "qa-stationary-20261009"],
      prunedRouteIds: ["qa-balcony-20261008", "qa-stationary-20261009"], keptRouteIds: ["qa-published", "qa-running"] });
    const kept = ["route_01", "Route-1", "qa-running", "qa-published"].map(id => `route:${id}`).sort();
    const stored = (await state.realtime!.ref("liveRouteCatalog").get()).val();
    for (const map of ["values", "revisions", "generations"] as const) expect(Object.keys(stored[map]).sort()).toEqual(kept);
    // Every remaining route keeps its own lineage under the new stamp.
    expect(stored.generations).toEqual(Object.fromEntries(kept.map(key => [key, 3])));
    expect(stored.revisions["route:route_01"]).toBe(4);
    expect(stored._workerGeneration).toBe(5);
    expect(Object.keys((await state.realtime!.ref("publicRouteBuses").get()).val()).sort()).toEqual(kept);
    expect((await state.realtime!.ref("publicRouteBuses/route:qa-published/buses").get()).val()).toEqual({ "node:Bus07_qa-published": publicBus });
    // A second run finds nothing more to prune.
    expect((await prune()).prunedRouteIds).toEqual([]);
  }, 60000);
});
