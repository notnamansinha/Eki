import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";

const fx = vi.hoisted(() => ({ data: undefined as undefined | Record<string, unknown>, sets: [] as unknown[], ids: [] as string[] }));
vi.mock("../lib/firebaseAdmin", () => ({ db: { collection: (c: string) => ({ doc: (d: string) => {
  fx.ids.push(`${c}/${d}`);
  return { get: async () => ({ data: () => fx.data }), set: async (...a: unknown[]) => { fx.sets.push(a); } };
} }) } }));
import { recordRetentionSweepSuccess, retentionSweepIsDue, RETENTION_SWEEP_INTERVAL_MS, RETENTION_SWEEP_TOLERANCE_MS } from "./retentionSweepMarker";

const NOW = 1_800_000_000_000;
beforeEach(() => { fx.data = undefined; fx.sets = []; fx.ids = []; });

describe("retention sweep marker", () => {
  it("is due without a marker, with a malformed or future marker, and after 24 h", async () => {
    expect(await retentionSweepIsDue(NOW)).toBe(true);
    fx.data = { completedAt: "x" }; expect(await retentionSweepIsDue(NOW)).toBe(true);
    fx.data = { completedAt: NOW + 5 }; expect(await retentionSweepIsDue(NOW)).toBe(true);
    fx.data = { completedAt: NOW - RETENTION_SWEEP_INTERVAL_MS }; expect(await retentionSweepIsDue(NOW)).toBe(true);
  });
  it("is not due inside 24 h, including Timestamp values", async () => {
    fx.data = { completedAt: NOW - RETENTION_SWEEP_INTERVAL_MS + 3_600_000 }; expect(await retentionSweepIsDue(NOW)).toBe(false);
    fx.data = { completedAt: Timestamp.fromMillis(NOW - 1000) }; expect(await retentionSweepIsDue(NOW)).toBe(false);
  });
  it("runs a trigger a few seconds short of 24 h, but not one more than the tolerance early", async () => {
    fx.data = { completedAt: NOW - RETENTION_SWEEP_INTERVAL_MS + 5_000 }; expect(await retentionSweepIsDue(NOW)).toBe(true);
    fx.data = { completedAt: NOW - RETENTION_SWEEP_INTERVAL_MS + RETENTION_SWEEP_TOLERANCE_MS }; expect(await retentionSweepIsDue(NOW)).toBe(true);
    fx.data = { completedAt: NOW - RETENTION_SWEEP_INTERVAL_MS + RETENTION_SWEEP_TOLERANCE_MS + 1 }; expect(await retentionSweepIsDue(NOW)).toBe(false);
  });
  it("writes the completion time to one durable document", async () => {
    await recordRetentionSweepSuccess(NOW);
    expect(fx.sets).toEqual([[{ completedAt: NOW }, { merge: true }]]);
    expect(fx.ids).toEqual(["_retention_state/daily_sweep"]);
  });
});
