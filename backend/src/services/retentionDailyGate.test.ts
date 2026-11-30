import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  marker: undefined as number | undefined,
  markerWrites: [] as number[],
  failFeedback: false,
  failRtdb: false,
  rtdbDryRuns: [] as boolean[],
  order: [] as string[],
}));
vi.mock("./firebaseRtdbRetention", () => ({ firebaseRtdbRetentionStore: () => ({}) }));
vi.mock("./rtdbRetention", () => ({
  runRtdbRetentionSweep: async (_store: unknown, options: { dryRun: boolean }) => {
    if (state.failRtdb) throw new Error("rtdb down");
    state.rtdbDryRuns.push(options.dryRun); state.order.push("rtdb"); return {};
  },
}));
vi.mock("./retentionSweepMarker", async () => {
  const actual = await vi.importActual<typeof import("./retentionSweepMarker")>("./retentionSweepMarker");
  return {
    ...actual,
    retentionSweepIsDue: async (now: number) => state.marker === undefined || now - state.marker >= actual.RETENTION_SWEEP_INTERVAL_MS,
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
import { runRetentionSweep } from "./retentionSweeper";

const NOW = Date.UTC(2026, 10, 30, 10);
const DAY = 24 * 60 * 60 * 1000;
beforeEach(() => { Object.assign(state, { marker: undefined, markerWrites: [], failFeedback: false, failRtdb: false, rtdbDryRuns: [], order: [] }); });
afterEach(() => vi.unstubAllEnvs());

describe("retention sweep daily gate", () => {
  it("runs when no marker exists and records the marker after the RTDB sweep", async () => {
    await runRetentionSweep(NOW);
    expect(state.rtdbDryRuns).toEqual([false]);
    expect(state.markerWrites).toEqual([NOW]);
    expect(state.order.at(-1)).toBe("marker");
    expect(state.order.indexOf("rtdb")).toBeLessThan(state.order.indexOf("marker"));
  });

  it("skips entirely inside 24 h and runs again after", async () => {
    state.marker = NOW - DAY + 1;
    await runRetentionSweep(NOW);
    expect(state.order).toEqual([]);
    expect(state.markerWrites).toEqual([]);
    await runRetentionSweep(NOW + 1);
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
    await runRetentionSweep(NOW);
    expect(state.rtdbDryRuns).toEqual([true]);
    expect(state.markerWrites).toEqual([]);
  });

  it("rejects an unrecognised dry-run value", async () => {
    vi.stubEnv("RTDB_RETENTION_DRY_RUN", "maybe");
    await expect(runRetentionSweep(NOW)).rejects.toThrow("RTDB_RETENTION_DRY_RUN");
  });
});
