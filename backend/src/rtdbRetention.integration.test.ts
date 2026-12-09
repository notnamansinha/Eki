import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getDatabase, type Database } from "firebase-admin/database";
import { Firestore } from "firebase-admin/firestore";
const state = vi.hoisted(() => ({ firestore: null as Firestore | null, realtime: null as Database | null }));
vi.mock("./lib/firebaseAdmin", () => ({
  db: { collection: (name: string) => state.firestore!.collection(name), runTransaction: (work: any) => state.firestore!.runTransaction(work), batch: () => state.firestore!.batch() },
  rtdb: { ref: (path?: string) => state.realtime!.ref(path) },
}));
import { firebaseRtdbRetentionStore } from "./services/firebaseRtdbRetention";
import { retentionFingerprint, runRtdbRetentionSweep } from "./services/rtdbRetention";
const integration = process.env.FIREBASE_RULES_TEST === "1" ? describe : describe.skip;
const HOUR_MS = 60 * 60 * 1000;
integration("RTDB retention against the actual loopback emulators", () => {
  let app: App; let seederApp: App; let seeder: Database;
  beforeAll(() => {
    const host = process.env.FIRESTORE_EMULATOR_HOST; const rtdbHost = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
    for (const value of [host, rtdbHost]) if (!value || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(value)) throw Error("Loopback emulators required");
    state.firestore = new Firestore({ projectId: "demo-eki-retention-test", host, ssl: false });
    // Separate namespace avoids interference with the other emulator suites.
    const options = { projectId: "demo-eki-retention-test", databaseURL: `http://${rtdbHost}/?ns=demo-eki-retention-test-default-rtdb`,
      credential: { getAccessToken: async () => ({ access_token: "owner", expires_in: 3600 }) } };
    app = initializeApp(options, "rtdb-retention-integration");
    state.realtime = getDatabase(app);
    // Seeds through a second handle, so the sweep's handle starts with an empty
    // local cache, as the worker leader does in production.
    seederApp = initializeApp(options, "rtdb-retention-seeder");
    seeder = getDatabase(seederApp);
  });
  beforeEach(async () => {
    await seeder.ref().remove();
    const docs = await state.firestore!.collection("_rtdb_retention_inventory").get();
    const batch = state.firestore!.batch(); docs.docs.forEach(doc => batch.delete(doc.ref)); await batch.commit();
  });
  afterAll(async () => { await state.firestore?.terminate(); if (seederApp) await deleteApp(seederApp); if (app) await deleteApp(app); });

  it("deletes a superseded version 24 h after it was first seen unreferenced and keeps the current one", async () => {
    const t0 = Date.now();
    const version = (n: number) => ({ polyline: "_p~iF~ps|U_ulLnnqC", sessionId: "s1", direction: "forward", createdAt: t0 - n });
    await seeder.ref("activeRouteGeometry/bus_r").set({ 1001: version(2), 1002: version(1) });
    await seeder.ref("activeBuses/bus_r").set({ routeVersion: 1002, status: "active" });
    expect(await runRtdbRetentionSweep(firebaseRtdbRetentionStore(), { now: t0, dryRun: false }))
      .toMatchObject({ currentGeometry: 1, geometryGrace: 1, candidates: 0, deleted: 0 });
    expect(await runRtdbRetentionSweep(firebaseRtdbRetentionStore(), { now: t0 + 24 * HOUR_MS, dryRun: false }))
      .toMatchObject({ currentGeometry: 1, candidates: 1, deleted: 1, changedDuringDeletion: 0 });
    expect((await seeder.ref("activeRouteGeometry/bus_r/1001").once("value")).exists()).toBe(false);
    expect((await seeder.ref("activeRouteGeometry/bus_r/1002").once("value")).val()).toEqual(version(1));
  });

  it("deletes an unchanged record from a cold cache but keeps a replaced or missing one", async () => {
    const original = { polyline: "a" }, replacement = { polyline: "b" };
    await seeder.ref("activeRouteGeometry/bus_x").set({ 1733650000001: original, 1733650000002: replacement });
    const store = firebaseRtdbRetentionStore();
    expect(await store.removeIfUnchanged("activeRouteGeometry/bus_x/1733650000001", retentionFingerprint(original))).toBe(true);
    expect(await store.removeIfUnchanged("activeRouteGeometry/bus_x/1733650000002", retentionFingerprint(original))).toBe(false);
    expect(await store.removeIfUnchanged("activeRouteGeometry/bus_x/1733650000003", retentionFingerprint(original))).toBe(false);
    expect((await seeder.ref("activeRouteGeometry/bus_x/1733650000001").once("value")).exists()).toBe(false);
    expect((await seeder.ref("activeRouteGeometry/bus_x/1733650000002").once("value")).val()).toEqual(replacement);
  });
});
