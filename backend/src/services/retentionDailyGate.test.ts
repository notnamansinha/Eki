import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  marker: undefined as number | undefined,
  markerWrites: [] as number[],
  failFeedback: false,
  failRtdb: false,
  rtdbDryRuns: [] as boolean[],
  rtdbSweepTimes: [] as number[],
  rtdbRetentionMs: [] as (number | undefined)[],
  rtdbGate: undefined as Promise<void> | undefined,
  gateChecks: 0,
  order: [] as string[],
}));
vi.mock("./firebaseRtdbRetention", () => ({ firebaseRtdbRetentionStore: () => ({}) }));
vi.mock("./rtdbRetention", async () => ({
  ...await vi.importActual<typeof import("./rtdbRetention")>("./rtdbRetention"),
  runRtdbRetentionSweep: async (_store: unknown, options: { dryRun: boolean; now: number; geometryRetentionMs?: number }) => {
    if (state.failRtdb) throw new Error("rtdb down");
    state.rtdbDryRuns.push(options.dryRun); state.rtdbSweepTimes.push(options.now); state.order.push("rtdb");
    state.rtdbRetentionMs.push(options.geometryRetentionMs);
    if (state.rtdbGate) await state.rtdbGate;
    return {};
  },
}));
vi.mock("./retentionSweepMarker", async () => {
  const actual = await vi.importActual<typeof import("./retentionSweepMarker")>("./retentionSweepMarker");
  return {
    ...actual,
    retentionSweepIsDue: async (now: number) => {
      state.gateChecks += 1;
      return state.marker === undefined ||
        now - state.marker >= actual.RETENTION_SWEEP_INTERVAL_MS - actual.RETENTION_SWEEP_TOLERANCE_MS;
    },
    recordRetentionSweepSuccess: async (now: number) => { state.order.push("marker"); state.markerWrites.push(now); state.marker = now; },
  };
});
vi.mock("../lib/firebaseAdmin", () => ({ db: {
  collection: (name: string) => {
    const query = {
      where: () => query, orderBy: () => query, limit: () => query,
      get: async () => {
        if (state.failFeedback && name === "feedbacks") throw new Error("query unavailable");
        state.order.push(`query:${name}`);
        return { empty: true, docs: [], size: 0 };
      },
    };
    return query;
  },
} }));
import { assertRetentionConfiguration, runRetentionSweep, startRetentionSweeper, RETENTION_GATE_CHECK_INTERVAL_MS } from "./retentionSweeper";
import { RETENTION_SWEEP_TOLERANCE_MS } from "./retentionSweepMarker";

const NOW = Date.UTC(2026, 10, 30, 10);
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
beforeEach(() => {
  Object.assign(state, {
    marker: undefined, markerWrites: [], failFeedback: false, failRtdb: false,
    rtdbDryRuns: [], rtdbSweepTimes: [], rtdbRetentionMs: [], rtdbGate: undefined, gateChecks: 0, order: [],
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("retention sweep daily gate", () => {
  it("runs when no marker exists and records the marker after the RTDB sweep", async () => {
    await runRetentionSweep(NOW);
    expect(state.rtdbDryRuns).toEqual([false]);
    expect(state.markerWrites).toEqual([NOW]);
    expect(state.order.at(-1)).toBe("marker");
    expect(state.order.indexOf("rtdb")).toBeLessThan(state.order.indexOf("marker"));
  });

  it("skips entirely inside 24 h (less the tolerance) and runs again after", async () => {
    state.marker = NOW - DAY + RETENTION_SWEEP_TOLERANCE_MS + 1;
    await expect(runRetentionSweep(NOW)).resolves.toBe("skipped");
    expect(state.order).toEqual([]);
    expect(state.markerWrites).toEqual([]);
    await expect(runRetentionSweep(NOW + 1)).resolves.toBe("completed");
    expect(state.rtdbDryRuns).toEqual([false]);
    expect(state.markerWrites).toEqual([NOW + 1]);
  });

  it("does not move the marker when a category fails", async () => {
    state.marker = NOW - 2 * DAY; state.failFeedback = true;
    await expect(runRetentionSweep(NOW)).rejects.toThrow();
    expect(state.markerWrites).toEqual([]);
    expect(state.marker).toBe(NOW - 2 * DAY);
  });

  it("does not move the marker when the RTDB sweep fails", async () => {
    state.marker = NOW - 2 * DAY; state.failRtdb = true;
    await expect(runRetentionSweep(NOW)).rejects.toThrow("rtdb down");
    expect(state.markerWrites).toEqual([]);
  });

  it("deletes by default and dry-runs the RTDB sweep without using up the day when RTDB_RETENTION_DRY_RUN=true", async () => {
    vi.stubEnv("RTDB_RETENTION_DRY_RUN", "true");
    await expect(runRetentionSweep(NOW)).resolves.toBe("dry-run");
    expect(state.rtdbDryRuns).toEqual([true]);
    expect(state.markerWrites).toEqual([]);
  });

  it("rejects an unrecognised dry-run value", async () => {
    vi.stubEnv("RTDB_RETENTION_DRY_RUN", "maybe");
    await expect(runRetentionSweep(NOW)).rejects.toThrow("RTDB_RETENTION_DRY_RUN");
  });

  it("passes the unreferenced geometry period to the RTDB sweep, 24 h unless GEOMETRY_UNREFERENCED_RETENTION_HOURS is set", async () => {
    vi.stubEnv("GEOMETRY_UNREFERENCED_RETENTION_HOURS", "");
    await runRetentionSweep(NOW);
    vi.stubEnv("GEOMETRY_UNREFERENCED_RETENTION_HOURS", "4320");
    await runRetentionSweep(NOW + 2 * DAY);
    expect(state.rtdbRetentionMs).toEqual([DAY, 180 * DAY]);
  });

  it("refuses to start with an invalid unreferenced geometry period", () => {
    vi.stubEnv("GEOMETRY_UNREFERENCED_RETENTION_HOURS", "12");
    expect(() => assertRetentionConfiguration("true", "production")).toThrow("GEOMETRY_UNREFERENCED_RETENTION_HOURS");
    vi.stubEnv("GEOMETRY_UNREFERENCED_RETENTION_HOURS", "24");
    expect(() => assertRetentionConfiguration("true", "production")).not.toThrow();
  });
});

describe("retention sweep scheduler on a long-lived leader", () => {
  const start = () => {
    vi.useFakeTimers({ now: NOW });
    vi.stubEnv("RETENTION_SWEEPER_ENABLED", "true");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    return startRetentionSweeper();
  };

  it("re-checks the gate hourly, so a skipped first attempt is followed by a sweep within an hour of it falling due", async () => {
    state.marker = NOW - 20 * HOUR;
    const dueAt = state.marker + DAY - RETENTION_SWEEP_TOLERANCE_MS; // NOW + 3 h 45 min
    const stop = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.gateChecks).toBe(1);
    expect(state.rtdbSweepTimes).toEqual([]);

    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(state.rtdbSweepTimes).toEqual([]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.rtdbSweepTimes).toEqual([NOW + 4 * HOUR]);
    expect(state.rtdbSweepTimes[0] - dueAt).toBeLessThanOrEqual(RETENTION_GATE_CHECK_INTERVAL_MS);
    expect(state.markerWrites).toEqual([NOW + 4 * HOUR]);
    stop();
  });

  it("does not sweep twice in a day however many hourly checks run", async () => {
    const stop = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.rtdbSweepTimes).toEqual([NOW]);
    // 23 more hourly checks, all inside the day.
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(state.gateChecks).toBe(24);
    expect(state.rtdbSweepTimes).toEqual([NOW]);
    // The 24th check is due again; the next one after that is not.
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(state.rtdbSweepTimes).toEqual([NOW, NOW + DAY]);
    stop();
  });

  it("does not start a second sweep while one is still running", async () => {
    let release!: () => void;
    state.rtdbGate = new Promise<void>(resolve => { release = resolve; });
    const stop = start();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(state.rtdbSweepTimes).toEqual([NOW]);
    expect(state.gateChecks).toBe(1);
    release(); state.rtdbGate = undefined;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.gateChecks).toBe(2);
    expect(state.rtdbSweepTimes).toEqual([NOW]);
    stop();
  });

  it("does not repeat a dry run every hour, which leaves the marker alone", async () => {
    vi.stubEnv("RTDB_RETENTION_DRY_RUN", "true");
    const stop = start();
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(state.rtdbDryRuns).toEqual([true]);
    expect(state.markerWrites).toEqual([]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.rtdbDryRuns).toEqual([true, true]);
    stop();
  });

  it("retries at the next hourly check after a failed sweep, without moving the marker", async () => {
    state.failRtdb = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.markerWrites).toEqual([]);
    state.failRtdb = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.markerWrites).toEqual([NOW + HOUR]);
    stop();
  });
});
