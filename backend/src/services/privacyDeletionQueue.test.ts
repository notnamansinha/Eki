import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ docs: new Map<string, Record<string, any>>(), deleted: [] as string[], rtdbRemoved: [] as string[], gone: new Set<string>(), fails: new Set<string>(), tail: Promise.resolve() as Promise<any>, hold: null as Promise<void> | null, claims: {} as Record<string, unknown> }));
vi.mock("../lib/firebaseAdmin", () => {
  function write(path: string, data: Record<string, any>, merge = false) {
    const value = merge ? { ...state.docs.get(path) } : {} as Record<string, any>;
    for (const [key, update] of Object.entries(data)) {
      if (update?.constructor.name === "NumericIncrementTransform") value[key] = Number(value[key] ?? 0) + update.operand;
      else if (update?.constructor.name === "DeleteTransform") delete value[key];
      else value[key] = update;
    }
    state.docs.set(path, value);
  }
  function doc(path: string): any {
    return { path, id: path.split("/").at(-1), get: async () => ({ exists: state.docs.has(path), id: path.split("/").at(-1), ref: doc(path), data: () => state.docs.get(path) }),
      set: async (data: any, options?: any) => write(path, data, options?.merge), delete: async () => { state.docs.delete(path); } };
  }
  function query(name: string, filters: Array<[string, string, any]> = [], cursor = "", cap = Infinity): any {
    return { doc: (id: string) => doc(`${name}/${id}`), where: (field: string, op: string, value: any) => query(name, [...filters, [field, op, value]], cursor, cap),
      orderBy: () => query(name, filters, cursor, cap), startAfter: (value: string) => query(name, filters, value, cap), limit: (value: number) => query(name, filters, cursor, value),
      get: async () => {
        const paths = [...state.docs.entries()].filter(([path, data]) => path.startsWith(`${name}/`) && path.split("/").at(-1)! > cursor && filters.every(([field, op, value]) => op === "in" ? value.includes(data[field]) : data[field] === value)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(0, cap);
        const docs = await Promise.all(paths.map(([path]) => doc(path).get())); return { docs, size: docs.length, empty: !docs.length };
      } };
  }
  const writer = () => {
    const pending: Array<() => void> = [];
    return { delete: (ref: any) => pending.push(() => { state.docs.delete(ref.path); }), update: (ref: any, data: any) => pending.push(() => write(ref.path, data, true)), set: (ref: any, data: any, options?: any) => pending.push(() => write(ref.path, data, options?.merge)), create: (ref: any, data: any) => { if (state.docs.has(ref.path)) throw Error("exists"); pending.push(() => write(ref.path, data)); }, commit: async () => { pending.forEach(work => work()); } };
  };
  return { db: { collection: query, collectionGroup: query, batch: writer,
    runTransaction: (work: any) => { const running = state.tail.then(async () => { const batch = writer(); const result = await work({ ...batch, get: (ref: any) => ref.get() }); await batch.commit(); return result; }); state.tail = running.catch(() => {}); return running; } },
    // A key in fails (`auth:<uid>` or `rtdb:<path>`) fails that call once; a deleted Auth user stays deleted.
    // ref() refuses a key RTDB cannot store, synchronously, as firebase-admin does ("child failed: path argument was an invalid path").
    rtdb: { ref: (path: string) => { if (/[.#$[\]]/.test(path)) throw Error(`child failed: path argument was an invalid path = "${path}"`); return { remove: async () => { if (state.fails.delete(`rtdb:${path}`)) throw Error("temporary RTDB failure"); state.rtdbRemoved.push(path); } }; } },
    auth: { getUser: async (uid: string) => { if (state.gone.has(uid)) throw Object.assign(Error("No user"), { code: "auth/user-not-found" }); return { customClaims: state.claims, metadata: { creationTime: "2026-01-01T00:00:00Z" } }; },
      deleteUser: async (uid: string) => { state.deleted.push(uid); await state.hold; if (state.gone.has(uid)) throw Object.assign(Error("No user"), { code: "auth/user-not-found" });
        if (uid.startsWith("poison") || state.fails.delete(`auth:${uid}`)) throw Error("temporary Auth failure"); state.gone.add(uid); } } };
});
import { recoverPrivacyDeletion, requestPrivacyDeletion, privacyExecutions } from "./privacyDeletionRequests";
import { recoverFleetLock } from "./httpOperations";
import { WorkerFence } from "../lib/workerFence";
import { runPrivacyDeletionQueue, drainPrivacyDeletions, privacyQueueStatus, startPrivacyDeletionWorker } from "./privacyDeletionWorker";
let tick: () => void;
let tickMs = 0;
let stop: (() => void) | undefined;
beforeEach(() => {
  state.docs.clear(); state.deleted = []; state.rtdbRemoved = []; state.gone.clear(); state.fails.clear(); state.hold = null; state.claims = {}; state.tail = Promise.resolve();
  for (let index = 0; index < 20; index++) state.docs.set(`_privacy_deletion_requests/poison_${String(index).padStart(2, "0")}`, { status: "pending", attempts: 0 });
  state.docs.set("_privacy_deletion_requests/user_later", { status: "pending", attempts: 0 });
  vi.spyOn(global, "setInterval").mockImplementation(((work: () => void, ms?: number) => { tick = work; tickMs = Number(ms); return { unref() {} }; }) as any);
  vi.spyOn(global, "clearInterval").mockImplementation(() => {});
});
afterEach(async () => { stop?.(); stop = undefined; await drainPrivacyDeletions(false); vi.restoreAllMocks(); });
describe("privacy queue recovery", () => {
  it("scans every 15 minutes and immediately when a deletion request is created", async () => {
    state.docs.clear();
    stop = startPrivacyDeletionWorker();
    expect(tickMs).toBe(15 * 60_000);
    await drainPrivacyDeletions(false);
    await requestPrivacyDeletion("fresh_passenger");
    await vi.waitFor(() => expect(state.deleted).toContain("fresh_passenger"), { timeout: 1000 });
    stop(); stop = undefined;
    state.docs.clear(); state.deleted = [];
    await requestPrivacyDeletion("after_stop"); await drainPrivacyDeletions(false);
    expect(state.deleted).toEqual([]);
  });
  it("keeps a kicked scan inside the worker fence, so a kick after revocation does nothing", async () => {
    state.docs.clear();
    const fence = new WorkerFence("owner", 3, performance.now() + 40_000);
    // The worker is started under the fence; the kick comes from an HTTP handler without one.
    stop = fence.run(() => startPrivacyDeletionWorker());
    fence.revoke();
    await requestPrivacyDeletion("after_revocation");
    await drainPrivacyDeletions(false);
    expect(state.deleted).toEqual([]);
  });
  it("writes the scan checkpoint only when the cursor changes", async () => {
    state.docs.clear();
    const cursorPath = "_reconciliation_cursors/privacy-deletions";
    state.docs.set(cursorPath, { cursor: null, marker: "untouched" });
    await runPrivacyDeletionQueue();
    expect(state.docs.get(cursorPath)).toEqual({ cursor: null, marker: "untouched" });
    for (let index = 0; index < 20; index++) state.docs.set(`_privacy_deletion_requests/p_${String(index).padStart(2, "0")}`, { status: "pending", nextAttemptAt: Date.now() + 3_600_000 });
    await runPrivacyDeletionQueue();
    expect(state.docs.get(cursorPath)).toMatchObject({ cursor: "p_19" });
  });
  it("requeues a failed passenger request on resubmission while preserving attempt history", async () => {
    state.docs.clear();
    state.docs.set("_privacy_deletion_requests/passenger", { status: "failed", attempts: 5, failures: 5, generation: 8,
      targetCreatedAt: "2026-01-01T00:00:00Z", nextAttemptAt: Date.now() + 60_000 });
    await requestPrivacyDeletion("passenger");
    expect(state.docs.get("_privacy_deletion_requests/passenger")).toMatchObject({ status: "pending", attempts: 5,
      failures: 0, generation: 9 });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.deleted).toContain("passenger");
  });
  it("visits later passengers instead of repeating the first 20 poison requests", async () => {
    stop = startPrivacyDeletionWorker();
    await vi.waitFor(() => expect(state.deleted.length).toBeGreaterThanOrEqual(20));
    tick();
    await vi.waitFor(() => expect(state.deleted).toContain("user_later"), { timeout: 1000 });
  });
  it("backs off poison requests and caps failure attempts, preserving a deliberate recovery cycle", async () => {
    state.docs.clear(); state.docs.set("_privacy_deletion_requests/poison_00", { status: "pending", attempts: 0 });
    const clock = vi.spyOn(Date, "now"); let now = 2_000_000_000_000; clock.mockImplementation(() => now);
    for (let attempt = 1; attempt <= 5; attempt++) {
      await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
      expect(state.deleted).toHaveLength(attempt);
      const data = state.docs.get("_privacy_deletion_requests/poison_00")!;
      expect(data.failures).toBe(attempt); expect(data.nextAttemptAt).toBeGreaterThan(now);
      await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false); expect(state.deleted).toHaveLength(attempt);
      now = data.nextAttemptAt + 1;
    }
    const failed = state.docs.get("_privacy_deletion_requests/poison_00")!;
    expect(failed.status).toBe("failed");
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false); expect(state.deleted).toHaveLength(5);
    await recoverPrivacyDeletion("poison_00", { expectedExecutorId: failed.executorId, expectedGeneration: failed.generation, adminUid: "admin" });
    expect(state.docs.get("_privacy_deletion_requests/poison_00")).toMatchObject({ attempts: 5, failures: 0, status: "pending", lastErrorCode: "DEPENDENCY_FAILURE" });
  });
  it("retains a hung raw execution and its lock, bounds later admissions, and refuses active recovery", async () => {
    let release!: () => void; state.hold = new Promise<void>(done => { release = done; });
    await runPrivacyDeletionQueue();
    await vi.waitFor(() => expect(state.deleted).toHaveLength(1));
    for (let index = 0; index < 25; index++) await runPrivacyDeletionQueue();
    expect(privacyQueueStatus().execution).toMatchObject({ active: 1 });
    expect(privacyQueueStatus().execution.pending).toBeLessThanOrEqual(20);
    expect(privacyExecutions.size).toBeLessThanOrEqual(21);
    const data = state.docs.get("_privacy_deletion_requests/poison_00")!;
    await expect(recoverPrivacyDeletion("poison_00", { expectedExecutorId: data.executorId, expectedGeneration: data.generation, executorStopped: true, adminUid: "admin" })).rejects.toThrow("active");
    const lock = state.docs.get("_fleet_reconciliation_locks/singleton")!;
    await expect(recoverFleetLock({ expectedOwner: lock.owner, executorStopped: true, adminUid: "admin" })).rejects.toThrow("local work");
    release(); await drainPrivacyDeletions(false);
    expect(state.docs.has("_fleet_reconciliation_locks/singleton")).toBe(false);
  });
  it("cannot publish late cleanup over a replaced claim generation", async () => {
    state.docs.clear(); state.docs.set("_privacy_deletion_requests/normal", { status: "pending" });
    let release!: () => void; state.hold = new Promise<void>(done => { release = done; });
    await runPrivacyDeletionQueue(); await vi.waitFor(() => expect(state.deleted).toEqual(["normal"]));
    state.docs.set("_privacy_deletion_requests/normal", { status: "pending", generation: 88, executorId: "new" });
    release(); await drainPrivacyDeletions(false);
    expect(state.docs.get("_privacy_deletion_requests/normal")).toEqual({ status: "pending", generation: 88, executorId: "new" });
  });
  it("preserves feedback, indexed and legacy ride entries, and messages when deleting an account", async () => {
    state.docs.clear();
    const uid = "passenger";
    const retained = new Map<string, Record<string, any>>([
      ["feedbacks/own", { userId: uid, comment: "Keep my feedback", userName: "Passenger" }],
      ["feedbacks/other", { userId: "other", comment: "Other feedback" }],
      ["ride_sessions/indexed", { passengerIds: [uid, "other"], passengers: { [uid]: { userId: uid, name: "Passenger" }, other: { userId: "other" } } }],
      ["ride_sessions/legacy", { passengers: { [uid]: { userId: uid } } }],
      ["messages/own", { senderId: uid, text: "Keep my message" }],
      ["messages/other", { senderId: "other", text: "Other message" }],
    ]);
    retained.forEach((data, path) => state.docs.set(path, structuredClone(data)));
    for (const name of ["users", "feedbackCooldowns", "passenger_requests", "_userAuthorization"]) state.docs.set(`${name}/${uid}`, { role: "passenger" });
    state.docs.set("_userAuthorization/other", { role: "passenger" });
    state.docs.set(`messageRateLimits/${uid}`, { userId: uid });
    state.docs.set("messageRateLimits/other", { userId: "other" });
    await requestPrivacyDeletion(uid);
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    retained.forEach((data, path) => expect(state.docs.get(path)).toEqual(data));
    expect(state.deleted).toEqual([uid]);
    for (const name of ["users", "feedbackCooldowns", "passenger_requests", "_userAuthorization", "_privacy_deletion_requests", "messageRateLimits"]) expect(state.docs.has(`${name}/${uid}`)).toBe(false);
    expect(state.rtdbRemoved).toEqual([`_userAuthorization/${uid}`]);
    expect(state.docs.get("_userAuthorization/other")).toEqual({ role: "passenger" });
    expect(state.docs.get("messageRateLimits/other")).toEqual({ userId: "other" });
  });
  it("drains account rate limits in bounded chunks without deleting retained history or starving another passenger", async () => {
    state.docs.clear(); state.docs.set("_privacy_deletion_requests/big", { status: "pending" }); state.docs.set("_privacy_deletion_requests/later", { status: "pending" });
    for (let index = 0; index < 1001; index++) state.docs.set(`feedbacks/${index}`, { userId: "big" });
    for (let index = 0; index < 1001; index++) state.docs.set(`messageRateLimits/${index}`, { userId: "big" });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect([...state.docs].filter(([path]) => path.startsWith("feedbacks/"))).toHaveLength(1001);
    expect([...state.docs].filter(([path]) => path.startsWith("messageRateLimits/"))).toHaveLength(801);
    expect(state.deleted).toEqual(["later"]);
    for (let index = 0; index < 5; index++) { await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false); }
    expect(state.deleted).toContain("big"); expect(state.docs.has("_privacy_deletion_requests/big")).toBe(false);
    expect([...state.docs].filter(([path]) => path.startsWith("feedbacks/"))).toHaveLength(1001);
    expect([...state.docs].filter(([path]) => path.startsWith("messageRateLimits/"))).toHaveLength(0);
  });
  it("refuses current operators and changed Auth identities before cleanup", async () => {
    state.docs.clear(); state.claims = { role: "driver" };
    state.docs.set("_privacy_deletion_requests/operator", { status: "pending" }); state.docs.set("users/operator", { role: "driver" });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.docs.get("_privacy_deletion_requests/operator")?.status).toBe("failed"); expect(state.docs.has("users/operator")).toBe(true); expect(state.deleted).toHaveLength(0);
    state.claims = {}; state.docs.set("_privacy_deletion_requests/new", { status: "pending", targetCreatedAt: "different-account" });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.docs.get("_privacy_deletion_requests/new")?.status).toBe("failed"); expect(state.deleted).toHaveLength(0);
  });
  it("deletes a passenger who never had an authorization record and leaves another account's record alone", async () => {
    state.docs.clear();
    state.docs.set("users/plain", { role: "passenger" }); state.docs.set("_userAuthorization/other", { role: "passenger", version: "v-other" });
    await requestPrivacyDeletion("plain");
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.deleted).toEqual(["plain"]);
    for (const path of ["users/plain", "_userAuthorization/plain", "_privacy_deletion_requests/plain"]) expect(state.docs.has(path)).toBe(false);
    expect(state.rtdbRemoved).toEqual(["_userAuthorization/plain"]);
    expect(state.docs.get("_userAuthorization/other")).toEqual({ role: "passenger", version: "v-other" });
  });
  it("finishes a partially deleted account whose Auth user and profile are already gone", async () => {
    state.docs.clear(); state.gone.add("partial");
    // A request that stopped after Auth deletion, for example on a worker without the mirror step.
    state.docs.set("_privacy_deletion_requests/partial", { status: "pending", phase: "auth_deletion_dispatched", failures: 1, generation: 3,
      executorId: "previous", targetCreatedAt: "2026-01-01T00:00:00Z", nextAttemptAt: Date.now() - 1 });
    state.docs.set("_userAuthorization/partial", { role: "passenger", version: "v1" });
    state.docs.set("_userAuthorization/other", { role: "passenger", version: "v-other" });
    await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
    expect(state.docs.has("_privacy_deletion_requests/partial")).toBe(false);
    expect(state.docs.has("_userAuthorization/partial")).toBe(false);
    expect(state.rtdbRemoved).toEqual(["_userAuthorization/partial"]);
    expect(state.deleted).toEqual(["partial"]); // user-not-found counts as deleted
    expect(state.docs.get("_userAuthorization/other")).toEqual({ role: "passenger", version: "v-other" });
  });
  it("retries a failed mirror removal and a failed Auth deletion until both stores are gone", async () => {
    state.docs.clear();
    const clock = vi.spyOn(Date, "now"); let now = 2_000_000_000_000; clock.mockImplementation(() => now);
    for (const [uid, failure] of [["mirror_fails", "rtdb:_userAuthorization/mirror_fails"], ["auth_fails", "auth:auth_fails"]] as const) {
      state.docs.set(`users/${uid}`, { role: "passenger" }); state.docs.set(`_userAuthorization/${uid}`, { role: "passenger", version: "v1" });
      state.fails.add(failure);
      await requestPrivacyDeletion(uid);
      await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
      const request = state.docs.get(`_privacy_deletion_requests/${uid}`)!;
      expect(request).toMatchObject({ status: "pending", failures: 1, phase: "auth_deletion_dispatched", lastErrorCode: "DEPENDENCY_FAILURE" });
      // The Firestore record went with the profile; the mirror is removed only after Auth deletion succeeds.
      expect(state.docs.has(`_userAuthorization/${uid}`)).toBe(false);
      expect(state.rtdbRemoved).not.toContain(`_userAuthorization/${uid}`);
      expect(state.gone.has(uid)).toBe(failure.startsWith("rtdb:"));
      now = request.nextAttemptAt + 1;
      await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
      expect(state.docs.has(`_privacy_deletion_requests/${uid}`)).toBe(false);
      expect(state.rtdbRemoved).toContain(`_userAuthorization/${uid}`);
      expect(state.gone.has(uid)).toBe(true);
    }
    expect(state.deleted).toEqual(["mirror_fails", "mirror_fails", "auth_fails", "auth_fails"]);
  });
  it("completes the deletion of a UID that RTDB cannot use as a key, which can have no mirror", async () => {
    state.docs.clear();
    // Firestore and Auth accept custom UIDs with ".", "#", "$", "[" or "]"; an RTDB key cannot hold them.
    for (const uid of ["first.last", "tag#1"]) {
      state.docs.set(`users/${uid}`, { role: "passenger" });
      await requestPrivacyDeletion(uid);
      await runPrivacyDeletionQueue(); await drainPrivacyDeletions(false);
      expect(state.docs.get(`_privacy_deletion_requests/${uid}`)).toBeUndefined();
      expect(state.docs.has(`users/${uid}`)).toBe(false);
    }
    expect(state.deleted).toEqual(["first.last", "tag#1"]);
    expect(state.rtdbRemoved).toEqual([]);
  });
});
