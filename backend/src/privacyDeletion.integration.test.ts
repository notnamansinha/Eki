import { fork } from "node:child_process";
import { resolve } from "node:path";
import { initializeApp, deleteApp, type App } from "firebase-admin/app";
import { getDatabase, type Database } from "firebase-admin/database";
import { Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ firestore: null as Firestore | null, realtime: null as Database | null, deleted: [] as string[], fails: new Set<string>(),
  gone: new Set<string>(), claims: new Map<string, Record<string, unknown>>(), rtdbFails: new Set<string>() }));
vi.mock("./lib/firebaseAdmin", () => ({ db: { collection: (name: string) => state.firestore!.collection(name), collectionGroup: (name: string) => state.firestore!.collectionGroup(name), runTransaction: (work: any) => state.firestore!.runTransaction(work), batch: () => state.firestore!.batch() },
  // A real loopback RTDB; a path in rtdbFails fails its next removal once.
  rtdb: { ref: (path: string) => state.rtdbFails.delete(path) ? { remove: async () => { throw Error("Synthetic RTDB outage"); } } : state.realtime!.ref(path) },
  // Auth is synthetic; the test cannot touch live accounts. A deleted UID stays deleted.
  auth: { getUser: async (uid: string) => { if (state.gone.has(uid)) throw Object.assign(Error("No user"), { code: "auth/user-not-found" }); return { customClaims: state.claims.get(uid) ?? {}, metadata: { creationTime: "2026-01-01" } }; },
    deleteUser: async (uid: string) => { state.deleted.push(uid); if (state.gone.has(uid)) throw Object.assign(Error("No user"), { code: "auth/user-not-found" }); if (state.fails.has(uid)) throw Error("Synthetic Auth outage"); state.gone.add(uid); },
    setCustomUserClaims: async (uid: string, value: Record<string, unknown>) => { state.claims.set(uid, value); }, revokeRefreshTokens: async () => {} } }));
import { runPrivacyDeletionQueue, drainPrivacyDeletions } from "./services/privacyDeletionWorker";
import { requestPrivacyDeletion, recoverPrivacyDeletion, listPrivacyDeletions } from "./services/privacyDeletionRequests";
import { readFleetLock, recoverFleetLock } from "./services/httpOperations";
import { syncRoleClaimsChunk } from "./syncRoleClaims";
const integration = process.env.FIREBASE_RULES_TEST === "1" ? describe : describe.skip;
integration("privacy recovery against actual loopback Firestore", () => {
  let app: App;
  beforeAll(() => {
    const host = process.env.FIRESTORE_EMULATOR_HOST; const rtdbHost = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
    for (const value of [host, rtdbHost]) if (!value || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(value)) throw Error("Loopback emulators required");
    state.firestore = new Firestore({ projectId: "demo-eki-privacy-test", host, ssl: false });
    // Separate namespace avoids interference with the other emulator suites.
    app = initializeApp({ projectId: "demo-eki-privacy-test", databaseURL: `http://${rtdbHost}/?ns=demo-eki-privacy-test-default-rtdb`,
      credential: { getAccessToken: async () => ({ access_token: "owner", expires_in: 3600 }) } }, "privacy-deletion-integration");
    state.realtime = getDatabase(app);
  });
  beforeEach(async () => {
    await drainPrivacyDeletions(false); state.deleted = []; state.fails.clear(); state.gone.clear(); state.claims.clear(); state.rtdbFails.clear();
    await state.realtime!.ref().remove();
    for (const name of ["_privacy_deletion_requests", "_reconciliation_cursors", "_fleet_reconciliation_locks", "_fleet_lock_recoveries", "ride_sessions", "feedbacks", "users", "drivers", "feedbackCooldowns", "passenger_requests", "_userAuthorization"]) {
      const docs = await state.firestore!.collection(name).get();
      for (let index = 0; index < docs.size; index += 400) { const batch = state.firestore!.batch(); docs.docs.slice(index, index + 400).forEach(doc => batch.delete(doc.ref)); await batch.commit(); }
    }
    for (const name of ["messages", "messageRateLimits"]) { const batch = state.firestore!.batch(); (await state.firestore!.collectionGroup(name).get()).docs.forEach(doc => batch.delete(doc.ref)); await batch.commit(); }
  });
  afterAll(async () => { await drainPrivacyDeletions(false); await state.firestore?.terminate(); if (app) await deleteApp(app); });
  // `npm run sync-role-claims` publishes an authorization record for every profile, passengers included.
  async function syncedPassenger(uid: string) {
    await state.firestore!.collection("users").doc(uid).set({ role: "passenger" });
    expect(await syncRoleClaimsChunk([uid])).toEqual([true]);
    const version = state.claims.get(uid)?.authorizationVersion;
    expect(state.claims.get(uid)).toMatchObject({ role: "passenger", authorizationVersion: expect.any(String) });
    const record = { version, role: "passenger", driverId: null, assignedBusId: null };
    expect((await state.firestore!.collection("_userAuthorization").doc(uid).get()).data()).toEqual(record);
    expect((await state.realtime!.ref(`_userAuthorization/${uid}`).get()).val()).toEqual({ version, role: "passenger" }); // RTDB omits nulls.
  }
  const authorizationExists = async (uid: string) => ({ firestore: (await state.firestore!.collection("_userAuthorization").doc(uid).get()).exists,
    rtdb: (await state.realtime!.ref(`_userAuthorization/${uid}`).get()).exists() });
  it("deletes the authorization record and mirror of a role-synced passenger", async () => {
    const uid = "synced"; await syncedPassenger(uid);
    await state.realtime!.ref("_userAuthorization/keep").set({ version: "other", role: "passenger" });
    await requestPrivacyDeletion(uid);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.deleted).toEqual([uid]);
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: false });
    expect((await state.firestore!.collection("users").doc(uid).get()).exists).toBe(false);
    expect((await state.firestore!.collection("_privacy_deletion_requests").doc(uid).get()).exists).toBe(false);
    expect((await state.realtime!.ref("_userAuthorization/keep").get()).val()).toEqual({ version: "other", role: "passenger" });
  }, 30000);
  it("retries a failed mirror removal after Auth deletion until the mirror is gone", async () => {
    const uid = "synced_retry"; await syncedPassenger(uid);
    state.rtdbFails.add(`_userAuthorization/${uid}`);
    await requestPrivacyDeletion(uid);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    const ref = state.firestore!.collection("_privacy_deletion_requests").doc(uid);
    expect((await ref.get()).data()).toMatchObject({ status: "pending", failures: 1, phase: "auth_deletion_dispatched", lastErrorCode: "DEPENDENCY_FAILURE" });
    expect(state.gone.has(uid)).toBe(true);
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: true });
    // Accelerate only the backoff; the retry finds the Auth user already gone.
    await ref.update({ nextAttemptAt: Date.now() - 1 });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await ref.get()).exists).toBe(false);
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: false });
    expect(state.deleted).toEqual([uid, uid]);
  }, 30000);
  it("deletes a passenger who never had an authorization record without creating one or touching another", async () => {
    const uid = "never_synced";
    await state.firestore!.collection("users").doc(uid).set({ role: "passenger" });
    await state.realtime!.ref("_userAuthorization/keep").set({ version: "other", role: "passenger" });
    await requestPrivacyDeletion(uid);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.deleted).toEqual([uid]);
    expect((await state.firestore!.collection("_privacy_deletion_requests").doc(uid).get()).exists).toBe(false);
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: false });
    expect((await state.realtime!.ref("_userAuthorization/keep").get()).val()).toEqual({ version: "other", role: "passenger" });
  }, 30000);
  it("finishes a partially deleted passenger whose Auth user and profile are already gone", async () => {
    const uid = "partial"; await syncedPassenger(uid);
    // The state after an earlier attempt deleted the Firestore records and the Auth user but not the mirror.
    await state.firestore!.collection("users").doc(uid).delete();
    await state.firestore!.collection("_userAuthorization").doc(uid).delete();
    state.gone.add(uid);
    await state.firestore!.collection("_privacy_deletion_requests").doc(uid).set({ status: "pending", phase: "auth_deletion_dispatched", attempts: 1,
      failures: 1, generation: 2, executorId: "previous", targetCreatedAt: "2026-01-01", nextAttemptAt: Date.now() - 1 });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await state.firestore!.collection("_privacy_deletion_requests").doc(uid).get()).exists).toBe(false);
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: false });
    expect(state.deleted).toEqual([uid]);
  }, 30000);
  it("retries a failed Auth deletion and then removes the mirror", async () => {
    const uid = "auth_retry"; await syncedPassenger(uid);
    state.fails.add(uid);
    await requestPrivacyDeletion(uid);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    const ref = state.firestore!.collection("_privacy_deletion_requests").doc(uid);
    expect((await ref.get()).data()).toMatchObject({ status: "pending", failures: 1, phase: "auth_deletion_dispatched", lastErrorCode: "DEPENDENCY_FAILURE" });
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: true });
    state.fails.delete(uid); await ref.update({ nextAttemptAt: Date.now() - 1 });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await ref.get()).exists).toBe(false);
    expect(await authorizationExists(uid)).toEqual({ firestore: false, rtdb: false });
    expect(state.deleted).toEqual([uid, uid]);
  }, 30000);
  it("completes the deletion of a UID that RTDB cannot use as a key", async () => {
    const uid = "first.last";
    await state.firestore!.collection("users").doc(uid).set({ role: "passenger" });
    await requestPrivacyDeletion(uid);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await state.firestore!.collection("_privacy_deletion_requests").doc(uid).get()).exists).toBe(false);
    expect((await state.firestore!.collection("users").doc(uid).get()).exists).toBe(false);
    expect(state.deleted).toEqual([uid]);
  }, 30000);
  it("advances past 20 poison passengers, preserves resubmission history and monitors bounded pages", async () => {
    const batch = state.firestore!.batch();
    for (let index = 0; index < 20; index++) { const uid = `poison_${String(index).padStart(2, "0")}`; state.fails.add(uid); batch.set(state.firestore!.collection("_privacy_deletion_requests").doc(uid), { status: "pending", attempts: 0, nextAttemptAt: Date.now() + 60000 }); }
    batch.set(state.firestore!.collection("_privacy_deletion_requests").doc("z_healthy"), { status: "pending" }); await batch.commit();
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.deleted).toHaveLength(0);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false); expect(state.deleted).toEqual(["z_healthy"]);
    const ref = state.firestore!.collection("_privacy_deletion_requests").doc("poison_00");
    await ref.set({ status: "failed", attempts: 5, failures: 5, generation: 5, lastErrorCode: "DEPENDENCY_FAILURE", lastErrorAt: new Date("2026-01-01"), nextAttemptAt: Date.now() + 60000 }, { merge: true });
    await requestPrivacyDeletion("poison_00"); expect((await ref.get()).data()).toMatchObject({ status: "pending", attempts: 5, failures: 0, generation: 6, lastErrorCode: "DEPENDENCY_FAILURE" });
    const page = await listPrivacyDeletions() as any; expect(page.requests).toHaveLength(20); expect(page.nextCursor).toBe("poison_19"); expect(page.requests[0]).toMatchObject({ recoveryRequired: false, lastErrorAt: "2026-01-01T00:00:00.000Z" });
  }, 30000);
  it("preserves feedback, ride manifests and messages while retiring the account and its rate limits", async () => {
    const uid = "big"; const batch = state.firestore!.batch();
    batch.set(state.firestore!.collection("users").doc(uid), { role: "passenger" });
    batch.set(state.firestore!.collection("feedbackCooldowns").doc(uid), { userId: uid });
    batch.set(state.firestore!.collection("passenger_requests").doc(uid), { userId: uid });
    batch.set(state.firestore!.collection("ride_sessions").doc("indexed"), { passengerIds: [uid, "keep"], passengers: { [uid]: { userId: uid }, keep: { userId: "keep" } } });
    batch.set(state.firestore!.collection("ride_sessions").doc("legacy"), { passengers: { [uid]: { userId: uid } } });
    batch.set(state.firestore!.collection("chats").doc("thread").collection("messages").doc("personal"), { senderId: uid });
    batch.set(state.firestore!.collection("chats").doc("thread").collection("messageRateLimits").doc("personal"), { userId: uid });
    batch.set(state.firestore!.collection("chats").doc("thread").collection("messageRateLimits").doc("other"), { userId: "keep" });
    await batch.commit();
    for (let start = 0; start < 1001; start += 400) { const part = state.firestore!.batch(); for (let index = start; index < Math.min(start + 400, 1001); index++) part.set(state.firestore!.collection("feedbacks").doc(`f_${String(index).padStart(4, "0")}`), { userId: uid }); await part.commit(); }
    await requestPrivacyDeletion(uid); await requestPrivacyDeletion("later");
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await state.firestore!.collection("feedbacks").get()).size).toBe(1001); expect(state.deleted).toEqual([uid, "later"]);
    expect(state.deleted).toContain(uid); expect((await state.firestore!.collection("_privacy_deletion_requests").doc(uid).get()).exists).toBe(false);
    expect((await state.firestore!.collection("ride_sessions").doc("indexed").get()).data()).toEqual({ passengerIds: [uid, "keep"], passengers: { [uid]: { userId: uid }, keep: { userId: "keep" } } });
    expect((await state.firestore!.collection("ride_sessions").doc("legacy").get()).data()).toEqual({ passengers: { [uid]: { userId: uid } } });
    expect((await state.firestore!.collection("chats").doc("thread").collection("messages").doc("personal").get()).data()).toEqual({ senderId: uid });
    expect((await state.firestore!.collectionGroup("messageRateLimits").get()).docs.map(document => document.data())).toEqual([{ userId: "keep" }]);
    for (const collection of ["users", "feedbackCooldowns", "passenger_requests"]) {
      expect((await state.firestore!.collection(collection).doc(uid).get()).exists).toBe(false);
    }
  }, 60000);
  it("drains 1001 account rate limits through bounded fair turns while retaining history", async () => {
    const uid = "large_rate_limits";
    await state.firestore!.collection("feedbacks").doc("retained").set({ userId: uid, comment: "Retain history" });
    const limits = state.firestore!.collection("chats").doc("large").collection("messageRateLimits");
    for (let start = 0; start < 1001; start += 400) {
      const batch = state.firestore!.batch();
      for (let index = start; index < Math.min(start + 400, 1001); index++) batch.set(limits.doc(`limit_${index}`), { userId: uid });
      await batch.commit();
    }
    await requestPrivacyDeletion(uid); await requestPrivacyDeletion("later_rate_limits");
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await limits.get()).size).toBe(801);
    expect(state.deleted).toEqual(["later_rate_limits"]);
    for (let turn = 0; turn < 5; turn++) { await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false); }
    expect((await limits.get()).empty).toBe(true);
    expect(state.deleted).toContain(uid);
    expect((await state.firestore!.collection("feedbacks").doc("retained").get()).data()).toEqual({ userId: uid, comment: "Retain history" });
  }, 60000);
  it("recovers a killed raw executor in claim-before-lock order without deleting a recreated identity", async () => {
    await requestPrivacyDeletion("crashed");
    const child = fork(resolve(__dirname, "../test-support/privacy-crash.cjs"), [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = new Promise<void>(done => child.once("exit", () => done()));
    try { await new Promise<void>((done, fail) => { child.once("message", () => done()); child.once("error", fail); child.once("exit", code => fail(Error(`Child exited before Auth dispatch: ${code}`))); }); }
    finally { child.kill("SIGKILL"); await exited; }
    const ref = state.firestore!.collection("_privacy_deletion_requests").doc("crashed"); const claimed = (await ref.get()).data()!;
    expect(claimed).toMatchObject({ status: "processing", attempts: 1, phase: "auth_deletion_dispatched" });
    const lock = (await readFleetLock())!; expect(lock.privacyRequestId).toBe("crashed");
    await expect(recoverFleetLock({ expectedOwner: lock.owner, executorStopped: true, adminUid: "admin" })).rejects.toThrow("linked privacy");
    await expect(recoverPrivacyDeletion("crashed", { expectedExecutorId: claimed.executorId, expectedGeneration: claimed.generation, adminUid: "admin" })).rejects.toThrow("not eligible");
    // Accelerate only the elapsed claim deadline after the real process has exited.
    await ref.update({ deadlineAt: Date.now() - 1 });
    await recoverPrivacyDeletion("crashed", { expectedExecutorId: claimed.executorId, expectedGeneration: claimed.generation, executorStopped: true, adminUid: "admin" });
    await recoverFleetLock({ expectedOwner: lock.owner, executorStopped: true, adminUid: "admin" });
    expect((await ref.get()).data()).toMatchObject({ status: "pending", attempts: 1, generation: 2, recoveredBy: "admin" });
    await ref.update({ targetCreatedAt: "original-account-that-was-recreated" });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect((await ref.get()).data()).toMatchObject({ status: "failed", lastErrorCode: "ACCOUNT_INELIGIBLE" }); expect(state.deleted).toHaveLength(0);
  }, 30000);
});
