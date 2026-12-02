import type { Database } from "firebase-admin/database";

/** Establish the SDK transport with a bounded sentinel read before inspecting it. */
export async function probeRtdbConnection(database: Pick<Database, "ref">) {
  // .info/connected is local metadata: reading it alone does not open an idle
  // SDK connection. Never read the database root or write health sentinel data.
  await database.ref("_health").get();
  return database.ref(".info/connected").once("value");
}

export type StoreStatus = "connected" | "disconnected";

export interface HealthSnapshot {
  ready: boolean;
  firestore: StoreStatus;
  rtdb: StoreStatus;
  checkedAt: string | null;
}

export interface HealthState {
  /** A null Firestore probe leaves the Firestore signal as it is (issue #596, D6). */
  probe: (firestoreProbe: (() => Promise<unknown>) | null, rtdbProbe: () => Promise<unknown>) => Promise<void>;
  /**
   * Records Firestore as reachable as of `at` (same clock as `now`) without a
   * query, e.g. from the worker's last successful lease renewal. Never moves
   * the signal backwards, so a stale renewal ages out after `freshnessMs`.
   */
  noteFirestoreFresh: (at: number) => void;
  snapshot: () => HealthSnapshot;
}

interface StoreProbe {
  ready: boolean;
  completedAt: number | null;
  // A response timeout cannot cancel a Firebase promise. Keep its slot until
  // it actually settles so a stalled dependency never accumulates probes.
  flight: Promise<unknown> | null;
}

/** Cached readiness; HTTP reads never dispatch dependency work. */
export function createHealthState(options: {
  timeoutMs?: number;
  freshnessMs?: number;
  now?: () => number;
} = {}): HealthState {
  const timeoutMs = options.timeoutMs ?? 5_000;
  // Above the slowest Firestore signal (a 60 s query plus its 5 s deadline).
  const freshnessMs = options.freshnessMs ?? 75_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(freshnessMs) || freshnessMs <= 0) {
    throw new Error("Health probe budgets must be positive finite milliseconds.");
  }
  const now = options.now ?? (() => performance.now());
  const firestore: StoreProbe = { ready: false, completedAt: null, flight: null };
  const rtdb: StoreProbe = { ready: false, completedAt: null, flight: null };
  let checkedAt: string | null = null;
  let cycle: Promise<void> | null = null;

  const check = async (state: StoreProbe, probe: () => Promise<unknown>, validate: (value: unknown) => boolean) => {
    if (state.flight) { state.ready = false; return; }
    const startedAt = now();
    const flight = Promise.resolve().then(probe);
    state.flight = flight;
    void flight.then(
      () => { if (state.flight === flight) state.flight = null; },
      () => { if (state.flight === flight) state.flight = null; },
    );
    let timer!: ReturnType<typeof setTimeout>;
    try {
      const value = await Promise.race([
        flight,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Health probe deadline exceeded.")), timeoutMs);
        }),
      ]);
      state.ready = now() - startedAt < timeoutMs && validate(value);
    } catch { state.ready = false; }
    finally {
      clearTimeout(timer);
      state.completedAt = now();
    }
  };
  const connected = (state: StoreProbe) => state.ready && state.completedAt !== null &&
    now() - state.completedAt >= 0 && now() - state.completedAt < freshnessMs;

  return {
    probe(firestoreProbe, rtdbProbe) {
      if (cycle) return cycle;
      cycle = Promise.all([
        firestoreProbe ? check(firestore, firestoreProbe, () => true) : Promise.resolve(),
        check(rtdb, rtdbProbe, value => {
          const snapshot = value as { val?: () => unknown } | null;
          return typeof snapshot?.val === "function" && snapshot.val() === true;
        }),
      ]).then(() => { checkedAt = new Date().toISOString(); }).finally(() => { cycle = null; });
      return cycle;
    },
    noteFirestoreFresh(at) {
      if (!Number.isFinite(at) || at > now() || (firestore.completedAt !== null && at <= firestore.completedAt)) return;
      firestore.ready = true; firestore.completedAt = at;
    },
    snapshot() {
      const firestoreReady = connected(firestore);
      const rtdbReady = connected(rtdb);
      return {
        ready: firestoreReady && rtdbReady,
        firestore: firestoreReady ? "connected" : "disconnected",
        rtdb: rtdbReady ? "connected" : "disconnected",
        checkedAt,
      };
    },
  };
}
