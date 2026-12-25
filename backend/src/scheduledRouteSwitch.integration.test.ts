import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeApp, deleteApp, type App } from "firebase-admin/app";
import { Firestore } from "firebase-admin/firestore";
import { getDatabase, type Database } from "firebase-admin/database";
// The switch takes its stores as arguments; the module-level handles are never used here.
vi.mock("./lib/firebaseAdmin", () => ({ db: {}, rtdb: {} }));
import { switchToScheduledRoute } from "./services/scheduledRouteSwitch";

const integration = process.env.FIREBASE_RULES_TEST === "1" ? describe : describe.skip;
const PROJECT = "demo-eki-route-schedule-test";
const schedule = [{ routeId: "route_01", start: "06:00", end: "12:00" }, { routeId: "route_02", start: "17:00", end: "21:00" }];
/** 2026-12-15 at HH:mm India time, as epoch ms. */
const ist = (hhmm: string) => Date.UTC(2026, 11, 15, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3))) - 330 * 60_000;

integration("scheduled route switch against actual Firebase emulators", () => {
  let app: App; let seederApp: App; let firestore: Firestore; let realtime: Database; let seeder: Database;
  beforeAll(() => {
    for (const host of [process.env.FIRESTORE_EMULATOR_HOST, process.env.FIREBASE_DATABASE_EMULATOR_HOST]) {
      if (!host || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(host)) throw Error("Both loopback emulators required");
    }
    const options = { projectId: PROJECT, databaseURL: `http://127.0.0.1:9005/?ns=${PROJECT}-default-rtdb`,
      credential: { getAccessToken: async () => ({ access_token: "owner", expires_in: 3600 }) } };
    app = initializeApp(options, "route-schedule-integration");
    // Seeds through a second handle, so the switch's RTDB transactions start on a cold cache.
    seederApp = initializeApp(options, "route-schedule-integration-seeder");
    firestore = new Firestore({ projectId: PROJECT, host: process.env.FIRESTORE_EMULATOR_HOST, ssl: false });
    realtime = getDatabase(app); seeder = getDatabase(seederApp);
  });
  beforeEach(async () => {
    for (const name of ["devices", "buses", "routes", "ride_sessions", "active_rides", "_active_bus_locks", "bus_locations"]) {
      const docs = await firestore.collection(name).get();
      const batch = firestore.batch(); docs.docs.forEach(doc => batch.delete(doc.ref)); await batch.commit();
    }
    await seeder.ref().set(null);
    await firestore.collection("devices").doc("device_01").set({ deviceId: "device_01", busId: "Bus01", routeId: "route_02", enabled: true, assignmentRevision: 3 });
    await firestore.collection("buses").doc("Bus01").set({ name: "AU", assignedRoutes: ["route_01", "route_02"], routeSchedule: schedule });
    await firestore.collection("routes").doc("route_01").set({ name: "Vaishnodevi Circle" });
    await firestore.collection("routes").doc("route_02").set({ name: "Campus to Vaishnodevi" });
  });
  afterAll(async () => { await firestore?.terminate(); if (seederApp) await deleteApp(seederApp); if (app) await deleteApp(app); });

  const run = () => switchToScheduledRoute(
    { deviceId: "device_01", busId: "Bus01", routeId: "route_02", assignmentRevision: 3, targetRouteId: "route_01", now: ist("06:05") },
    { firestore, realtimeDatabase: realtime, timeZone: "Asia/Kolkata", publishInvalidation: async () => {} });

  it("ends the bus's undeparted evening ride and moves its tracker to the morning route", async () => {
    await firestore.collection("ride_sessions").doc("s_idle").set({ busId: "Bus01", routeId: "route_02", driverId: "driver", status: "armed", startTime: null });
    await firestore.collection("active_rides").doc("Bus01_route_02").set({ sessionId: "s_idle", tripState: "pre_departure", hasDepartedOrigin: false });
    await firestore.collection("_active_bus_locks").doc("Bus01").set({ sessionId: "s_idle" });
    await seeder.ref("activeBuses/Bus01_route_02").set({ busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3,
      status: "active", sessionId: "s_idle", tripState: "pre_departure", hasDepartedOrigin: false, deviceState: "online", timestamp: ist("06:04") });

    expect(await run()).toEqual({ result: "switched", revision: 4, endedSessionId: "s_idle" });
    expect((await firestore.collection("ride_sessions").doc("s_idle").get()).data())
      .toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", endTime: ist("06:05") });
    expect((await firestore.collection("_active_bus_locks").doc("Bus01").get()).exists).toBe(false);
    expect((await firestore.collection("active_rides").doc("Bus01_route_02").get()).exists).toBe(false);
    const device = (await firestore.collection("devices").doc("device_01").get()).data();
    expect(device).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
    expect(device).not.toHaveProperty("pendingAssignmentRetirement");
    const old = (await seeder.ref("activeBuses/Bus01_route_02").get()).val();
    expect(old).toMatchObject({ status: "offline", deviceState: "offline", retiredAssignmentRevision: 4 });
    expect(old).not.toHaveProperty("sessionId");
    expect(old).not.toHaveProperty("automaticServicePaused");
  });

  it("moves the tracker once when two fixes at the window boundary race, on one or two backend instances", async () => {
    await firestore.collection("ride_sessions").doc("s_idle").set({ busId: "Bus01", routeId: "route_02", driverId: "driver", status: "armed", startTime: null });
    await firestore.collection("_active_bus_locks").doc("Bus01").set({ sessionId: "s_idle" });
    await seeder.ref("activeBuses/Bus01_route_02").set({ busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3,
      status: "active", sessionId: "s_idle", tripState: "pre_departure", deviceState: "online", timestamp: ist("06:04") });
    const invalidations: string[] = [];
    const race = () => switchToScheduledRoute(
      { deviceId: "device_01", busId: "Bus01", routeId: "route_02", assignmentRevision: 3, targetRouteId: "route_01", now: ist("06:05") },
      { firestore, realtimeDatabase: realtime, timeZone: "Asia/Kolkata", publishInvalidation: async id => { invalidations.push(id); } });

    const outcomes = await Promise.all([race(), race()]);
    expect(outcomes.map(outcome => outcome.result).sort()).toEqual(["stale", "switched"]);
    expect(invalidations).toEqual(["device_01"]);
    const device = (await firestore.collection("devices").doc("device_01").get()).data();
    expect(device).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
    expect(device).not.toHaveProperty("pendingAssignmentRetirement");
    expect((await firestore.collection("ride_sessions").doc("s_idle").get()).data()).toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch" });
    expect((await seeder.ref("activeBuses/Bus01_route_02").get()).val()).toMatchObject({ retiredAssignmentRevision: 4, deviceState: "offline" });
  }, 60_000);

  it("ends last evening's admin-only return, left open when the bus parked, and moves its tracker to the morning route", async () => {
    await firestore.collection("ride_sessions").doc("s_back").set({ busId: "Bus01", routeId: "route_02", driverId: "driver", status: "active",
      startTime: ist("00:10"), adminOnlyReturn: true });
    await firestore.collection("active_rides").doc("Bus01_route_02").set({ sessionId: "s_back", tripState: "in_service", hasDepartedOrigin: true });
    await firestore.collection("_active_bus_locks").doc("Bus01").set({ sessionId: "s_back" });
    await seeder.ref("activeBuses/Bus01_route_02").set({ busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3,
      status: "active", sessionId: "s_back", tripState: "in_service", hasDepartedOrigin: true, adminOnlyReturn: true, timestamp: ist("00:25") });

    expect(await run()).toEqual({ result: "switched", revision: 4, endedSessionId: "s_back" });
    expect((await firestore.collection("ride_sessions").doc("s_back").get()).data())
      .toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", endTime: ist("00:25") });
    expect((await firestore.collection("_active_bus_locks").doc("Bus01").get()).exists).toBe(false);
    expect((await firestore.collection("active_rides").doc("Bus01_route_02").get()).exists).toBe(false);
    expect((await firestore.collection("devices").doc("device_01").get()).data()).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
    const old = (await seeder.ref("activeBuses/Bus01_route_02").get()).val();
    expect(old).toMatchObject({ status: "offline", retiredAssignmentRevision: 4 });
    expect(old).not.toHaveProperty("sessionId");
    expect(old).not.toHaveProperty("adminOnlyReturn");
  });

  it("ends an evening ride left open before its last stop, and moves its tracker to the morning route", async () => {
    await firestore.collection("ride_sessions").doc("s_late").set({ busId: "Bus01", routeId: "route_02", driverId: "driver", status: "active", startTime: ist("05:30") });
    await firestore.collection("active_rides").doc("Bus01_route_02").set({ sessionId: "s_late", tripState: "in_service", hasDepartedOrigin: true });
    await firestore.collection("_active_bus_locks").doc("Bus01").set({ sessionId: "s_late" });
    await seeder.ref("activeBuses/Bus01_route_02").set({ busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3,
      status: "active", sessionId: "s_late", tripState: "in_service", hasDepartedOrigin: true, timestamp: ist("05:50") });

    expect(await run()).toEqual({ result: "switched", revision: 4, endedSessionId: "s_late" });
    expect((await firestore.collection("ride_sessions").doc("s_late").get()).data())
      .toMatchObject({ status: "interrupted", interruptionReason: "route_schedule_switch", startTime: ist("05:30"), endTime: ist("05:50") });
    expect((await firestore.collection("_active_bus_locks").doc("Bus01").get()).exists).toBe(false);
    expect((await firestore.collection("active_rides").doc("Bus01_route_02").get()).exists).toBe(false);
    expect((await firestore.collection("devices").doc("device_01").get()).data()).toMatchObject({ routeId: "route_01", assignmentRevision: 4 });
    const old = (await seeder.ref("activeBuses/Bus01_route_02").get()).val();
    expect(old).toMatchObject({ status: "offline", retiredAssignmentRevision: 4 });
    expect(old).not.toHaveProperty("sessionId");
    expect(old).not.toHaveProperty("automaticServicePaused");
  });

  // The switch reads the lock and the ride together and the completion writes both, so the emulator
  // settles a real race by waiting for its lock timeout: one such round, and each order on its own.
  it("never ends a ride twice when it completes at the changeover: exactly one outcome is stored", async () => {
    for (const order of ["completion first", "switch first", "at the same time"] as const) {
      await firestore.collection("devices").doc("device_01").set({ deviceId: "device_01", busId: "Bus01", routeId: "route_02", enabled: true, assignmentRevision: 3 });
      const session = firestore.collection("ride_sessions").doc(`s_race_${order.replaceAll(" ", "_")}`);
      const lock = firestore.collection("_active_bus_locks").doc("Bus01");
      const ride = firestore.collection("active_rides").doc("Bus01_route_02");
      await session.set({ busId: "Bus01", routeId: "route_02", driverId: "driver", status: "active", startTime: ist("05:30") });
      await ride.set({ sessionId: session.id, tripState: "in_service", hasDepartedOrigin: true });
      await lock.set({ sessionId: session.id });
      await seeder.ref("activeBuses/Bus01_route_02").set({ busId: "Bus01", routeId: "route_02", deviceId: "device_01", assignmentRevision: 3,
        status: "active", sessionId: session.id, tripState: "in_service", timestamp: ist("06:04") });
      // The worker's completion, reduced to the documents both transactions touch and guarded by the same lock.
      const complete = () => firestore.runTransaction(async transaction => {
        const [held, stored] = await Promise.all([transaction.get(lock), transaction.get(session)]);
        if (held.data()?.sessionId !== session.id || stored.data()?.status !== "active") return false;
        transaction.set(session, { status: "completed", endTime: ist("06:05") }, { merge: true });
        transaction.delete(lock); transaction.delete(ride);
        return true;
      });
      let outcome: Awaited<ReturnType<typeof run>>; let completed: boolean;
      if (order === "completion first") { completed = await complete(); outcome = await run(); }
      else if (order === "switch first") { outcome = await run(); completed = await complete(); }
      else [outcome, completed] = await Promise.all([run(), complete()]);
      if (order !== "at the same time") expect(completed).toBe(order === "completion first");
      expect(outcome).toEqual({ result: "switched", revision: 4, endedSessionId: completed ? null : session.id });
      const stored = (await session.get()).data();
      expect(stored?.status).toBe(completed ? "completed" : "interrupted");
      expect(stored?.interruptionReason).toBe(completed ? undefined : "route_schedule_switch");
      expect((await lock.get()).exists).toBe(false);
      expect((await ride.get()).exists).toBe(false);
    }
  }, 60_000);

  it("clears the records of a ride deleted from history, and moves the tracker", async () => {
    await firestore.collection("active_rides").doc("Bus01_route_02").set({ sessionId: "s_deleted", tripState: "in_service", hasDepartedOrigin: true });
    await firestore.collection("_active_bus_locks").doc("Bus01").set({ sessionId: "s_deleted" });
    expect(await run()).toEqual({ result: "switched", revision: 4, endedSessionId: null });
    expect((await firestore.collection("_active_bus_locks").doc("Bus01").get()).exists).toBe(false);
    expect((await firestore.collection("active_rides").doc("Bus01_route_02").get()).exists).toBe(false);
    expect((await firestore.collection("ride_sessions").doc("s_deleted").get()).exists).toBe(false);
  });

  it("lifts an End ride early pause when it moves the tracker", async () => {
    await firestore.collection("bus_locations").doc("Bus01").set({ automaticServicePaused: true, automaticPauseReason: "manual_end_early",
      automaticPausedAt: ist("05:50"), automaticServiceEpoch: 4 });
    expect(await run()).toEqual({ result: "switched", revision: 4, endedSessionId: null });
    expect((await firestore.collection("bus_locations").doc("Bus01").get()).data()).toEqual({ automaticServicePaused: false, automaticServiceEpoch: 5 });
  });
});
