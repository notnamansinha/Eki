import { describe, expect, it } from "vitest";
import { GEOMETRY_PUBLICATION_GRACE_MS, geometryPublicationIsFresh, newestRecordTimestamp, readGeometryUnreferencedRetentionMs, retentionFingerprint, RTDB_RETENTION_MS, runRtdbRetentionSweep, type RtdbRetentionStore } from "./rtdbRetention";

const NOW = Date.UTC(2026, 9, 3);
const OLD = NOW - RTDB_RETENTION_MS - 1;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
function fixture(initial: Record<string, unknown>) {
  const records = new Map(Object.entries(initial));
  const inventory = new Map<string, { fingerprint: string; firstSeen: number }>();
  const writes: string[] = [];
  let failOnce = false;
  let changeBeforeDelete = false;
  const store: RtdbRetentionStore = {
    async *entries(root) {
      const groups = new Map<string, unknown>();
      for (const [path, value] of records) {
        if (!path.startsWith(`${root}/`)) continue;
        const suffix = path.slice(root.length + 1);
        const [key, ...rest] = suffix.split("/");
        if (!rest.length) groups.set(key, value);
        else groups.set(key, { ...(groups.get(key) as object ?? {}), [rest.join("/")]: value });
      }
      for (const [key, value] of groups) yield { key, value };
    },
    async read(path) { return records.get(path) ?? null; },
    async observe(path, fingerprint, now, dryRun) {
      const previous = inventory.get(path);
      const firstSeen = previous?.fingerprint === fingerprint ? previous.firstSeen : now;
      if (!dryRun) { inventory.set(path, { fingerprint, firstSeen }); writes.push(`observe:${path}`); }
      return firstSeen;
    },
    async removeIfUnchanged(path, fingerprint) {
      if (failOnce) { failOnce = false; throw new Error("interrupted transport"); }
      if (changeBeforeDelete) { records.set(path, { updatedAt: NOW }); changeBeforeDelete = false; }
      if (!records.has(path) || retentionFingerprint(records.get(path)) !== fingerprint) return false;
      records.delete(path); writes.push(`delete:${path}`); return true;
    },
    async forget(path) { inventory.delete(path); },
    async cleanOrphans(dryRun) { if (!dryRun) for (const path of inventory.keys()) if (!records.has(path)) inventory.delete(path); },
  };
  return { store, records, inventory, writes, fail() { failOnce = true; }, race() { changeBeforeDelete = true; } };
}
describe("180-day RTDB retirement", () => {
  it("dry-run scans without writing data or inventory", async () => {
    const f = fixture({ "messages/old": { timestamp: OLD, text: "synthetic" } });
    const result = await runRtdbRetentionSweep(f.store, { now: NOW, legacyRetired: true });
    expect(result).toMatchObject({ candidates: 1, deleted: 0, dryRun: true });
    expect(f.writes).toEqual([]); expect(f.inventory.size).toBe(0); expect(f.records.size).toBe(1);
  });
  it("protects legacy roots until consumers are explicitly retired", async () => {
    const f = fixture({ "users/old": { createdAt: OLD }, "messages/old": { timestamp: OLD } });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false })).scanned).toBe(0);
    expect(f.writes).toEqual([]); expect(f.records.size).toBe(2);
  });
  it("enforces strict cutoff and normalizes seconds and ISO timestamps", async () => {
    const f = fixture({ "messages/seconds": { timestamp: Math.floor(OLD / 1000) }, "messages/iso": { sentAt: new Date(OLD).toISOString() }, "messages/boundary": { timestamp: NOW - RTDB_RETENTION_MS }, "messages/future": { updatedAt: NOW + RTDB_RETENTION_MS } });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true })).deleted).toBe(2);
    expect([...f.records.keys()]).toEqual(["messages/boundary", "messages/future"]);
  });
  it("quarantines undated records for a full observation window", async () => {
    const f = fixture({ "users/undated": { name: "synthetic" } });
    await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + RTDB_RETENTION_MS, dryRun: false, legacyRetired: true })).deleted).toBe(0);
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + RTDB_RETENTION_MS + 1, dryRun: false, legacyRetired: true })).deleted).toBe(1);
  });
  it("restarts quarantine when an undated record changes", async () => {
    const f = fixture({ "users/undated": { name: "old" } });
    await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true });
    f.records.set("users/undated", { name: "changed" });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + RTDB_RETENTION_MS + 1, dryRun: false, legacyRetired: true })).deleted).toBe(0);
  });
  it("never deletes the current pointer, even when its geometry is older than retention", async () => {
    const f = fixture({ "activeBuses/bus_route": { routeVersion: OLD }, [`activeRouteGeometry/bus_route/${OLD}`]: { polyline: "current", createdAt: OLD }, [`activeRouteGeometry/bus_route/${OLD - 1}`]: { polyline: "history", createdAt: OLD - 1 } });
    const result = await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false });
    expect(result).toMatchObject({ currentGeometry: 1, deleted: 0, geometryGrace: 1 });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + GEOMETRY_PUBLICATION_GRACE_MS, dryRun: false })).deleted).toBe(1);
    expect(f.records.has(`activeRouteGeometry/bus_route/${OLD}`)).toBe(true);
  });
  it("collects aborted publication and deleted-fleet geometry 24 h after first seeing it unreferenced, whatever its age", async () => {
    const recent = `activeRouteGeometry/aborted_bus/${NOW - 60_000}`;
    const f = fixture({ [`activeRouteGeometry/deleted_bus/${OLD}`]: { polyline: "old" }, [recent]: { polyline: "recent", createdAt: NOW - 60_000 } });
    expect(await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false })).toMatchObject({ deleted: 0, geometryGrace: 2, quarantined: 0 });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + GEOMETRY_PUBLICATION_GRACE_MS - 1, dryRun: false })).deleted).toBe(0);
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + GEOMETRY_PUBLICATION_GRACE_MS, dryRun: false })).deleted).toBe(2);
    expect(f.records.size).toBe(0); expect(f.inventory.size).toBe(0);
  });
  it("guards against replacement between inventory and deletion", async () => {
    const f = fixture({ "messages/old": { timestamp: OLD } }); f.race();
    const result = await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true });
    expect(result).toMatchObject({ deleted: 0, changedDuringDeletion: 1 }); expect(f.records.size).toBe(1);
  });
  it("starts a new reader grace window after an aged current pointer is replaced", async () => {
    const path = `activeRouteGeometry/bus_route/${OLD}`;
    const f = fixture({ "activeBuses/bus_route": { routeVersion: OLD }, [path]: { createdAt: OLD } });
    await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false });
    f.records.set("activeBuses/bus_route", { routeVersion: NOW });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + 1, dryRun: false })).deleted).toBe(0);
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + GEOMETRY_PUBLICATION_GRACE_MS + 1, dryRun: false })).deleted).toBe(1);
  });
  it("resumes safely after a partial transport failure and on a second replica", async () => {
    const f = fixture({ "messages/old": { timestamp: OLD } }); f.fail();
    await expect(runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true })).rejects.toThrow("interrupted transport");
    expect((await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true })).deleted).toBe(1);
    expect((await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true })).deleted).toBe(0);
    expect(f.inventory.size).toBe(0);
  });
  it("uses latest nested activity and fails closed for excessive nesting", () => {
    expect(newestRecordTimestamp({ first: { timestamp: OLD }, last: { sentAt: NOW } })).toBe(NOW);
    let value: object = {}; for (let i = 0; i < 35; i++) value = { child: value };
    expect(() => newestRecordTimestamp(value)).toThrow("inventory bounds");
  });
  it("retains a malformed record without blocking other eligible records", async () => {
    let value: object = {}; for (let i = 0; i < 35; i++) value = { child: value };
    const f = fixture({ "users/malformed": value, "users/aged": { createdAt: OLD } });
    expect(await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false, legacyRetired: true })).toMatchObject({ skippedMalformed: 1, deleted: 1 });
    expect(f.records.has("users/malformed")).toBe(true);
  });
  it("expires stalled publishers before an aged version can become a new pointer", () => {
    expect(geometryPublicationIsFresh(NOW, NOW + 60_000)).toBe(true);
    expect(geometryPublicationIsFresh(OLD, NOW)).toBe(false);
    expect(geometryPublicationIsFresh(NOW, NOW - 1)).toBe(false);
  });
  it("fingerprints ignore object field order", () => {
    expect(retentionFingerprint({ a: 1, b: { y: 2, x: 3 } })).toBe(retentionFingerprint({ b: { x: 3, y: 2 }, a: 1 }));
  });
});

describe("unreferenced geometry retention", () => {
  const bus = "activeBuses/bus_route";
  const version = (time: number) => `activeRouteGeometry/bus_route/${time}`;
  it("keeps a version written but not yet pointed to for the whole grace, then deletes it once the publisher can no longer point to it", async () => {
    // The publisher writes the version before its pointer transaction; a sweep can run in between.
    const f = fixture({ [bus]: { routeVersion: NOW - DAY }, [version(NOW - DAY)]: { polyline: "current" }, [version(NOW)]: { polyline: "pending", createdAt: NOW } });
    expect(await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false })).toMatchObject({ currentGeometry: 1, geometryGrace: 1, candidates: 0, deleted: 0 });
    expect(await runRtdbRetentionSweep(f.store, { now: NOW + DAY - 1, dryRun: false })).toMatchObject({ geometryGrace: 1, deleted: 0 });
    expect(f.records.has(version(NOW))).toBe(true);
    // Never pointed to: at 24 h the publisher refuses it, so the sweep may delete it.
    expect(geometryPublicationIsFresh(NOW, NOW + DAY)).toBe(false);
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + DAY, dryRun: false })).deleted).toBe(1);
    expect(f.records.has(version(NOW))).toBe(false);
  });
  it("does not delete a version that was current for more than 24 h as soon as it becomes unreferenced", async () => {
    const f = fixture({ [bus]: { routeVersion: NOW }, [version(NOW)]: { polyline: "long-lived", createdAt: NOW } });
    for (let day = 0; day <= 3; day += 1) {
      expect(await runRtdbRetentionSweep(f.store, { now: NOW + day * DAY, dryRun: false })).toMatchObject({ currentGeometry: 1, deleted: 0 });
    }
    // Superseded after three days as the current version.
    const replaced = NOW + 3 * DAY + HOUR;
    f.records.set(bus, { routeVersion: replaced }); f.records.set(version(replaced), { polyline: "new", createdAt: replaced });
    expect(await runRtdbRetentionSweep(f.store, { now: replaced + HOUR, dryRun: false })).toMatchObject({ currentGeometry: 1, geometryGrace: 1, deleted: 0 });
    expect((await runRtdbRetentionSweep(f.store, { now: replaced + HOUR + DAY - 1, dryRun: false })).deleted).toBe(0);
    expect(f.records.has(version(NOW))).toBe(true);
    expect((await runRtdbRetentionSweep(f.store, { now: replaced + HOUR + DAY, dryRun: false })).deleted).toBe(1);
    expect(f.records.has(version(NOW))).toBe(false);
    expect(f.records.has(version(replaced))).toBe(true);
  });
  it("measures the period from the recorded first-seen time when that sweep's clock ran ahead", async () => {
    const f = fixture({ [version(NOW)]: { polyline: "superseded" } });
    // A sweep on a clock 2 h fast records a first-seen time 2 h in the future.
    await runRtdbRetentionSweep(f.store, { now: NOW + 2 * HOUR, dryRun: false });
    expect(await runRtdbRetentionSweep(f.store, { now: NOW + HOUR, dryRun: false })).toMatchObject({ geometryGrace: 1, deleted: 0 });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + DAY + 2 * HOUR - 1, dryRun: false })).deleted).toBe(0);
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + DAY + 2 * HOUR, dryRun: false })).deleted).toBe(1);
  });
  it("always keeps the current version, however long it has been current", async () => {
    const f = fixture({ [bus]: { routeVersion: OLD }, [version(OLD)]: { polyline: "current", createdAt: OLD } });
    for (const now of [NOW, NOW + DAY, NOW + 200 * DAY]) {
      expect(await runRtdbRetentionSweep(f.store, { now, dryRun: false, geometryRetentionMs: DAY })).toMatchObject({ currentGeometry: 1, candidates: 0, deleted: 0 });
    }
    expect(f.records.has(version(OLD))).toBe(true);
  });
  it("dry run counts candidates but deletes nothing and writes no inventory", async () => {
    const f = fixture({ [bus]: { routeVersion: NOW }, [version(NOW)]: { polyline: "current" }, [version(NOW - 1)]: { polyline: "superseded" } });
    await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false });
    const inventory = new Map(f.inventory);
    f.writes.length = 0;
    expect(await runRtdbRetentionSweep(f.store, { now: NOW + 2 * DAY, dryRun: true })).toMatchObject({ dryRun: true, candidates: 1, deleted: 0, currentGeometry: 1 });
    expect(f.writes).toEqual([]); expect(f.records.size).toBe(3); expect(f.inventory).toEqual(inventory);
  });
  it("uses the configured period and keeps it within 24 h to 180 days", async () => {
    const f = fixture({ [version(NOW)]: { polyline: "superseded" } });
    await runRtdbRetentionSweep(f.store, { now: NOW, dryRun: false });
    const hours48 = readGeometryUnreferencedRetentionMs("48");
    expect(await runRtdbRetentionSweep(f.store, { now: NOW + 2 * DAY - 1, dryRun: false, geometryRetentionMs: hours48 })).toMatchObject({ deleted: 0, geometryRetentionHours: 48 });
    expect((await runRtdbRetentionSweep(f.store, { now: NOW + 2 * DAY, dryRun: false, geometryRetentionMs: hours48 })).deleted).toBe(1);
    expect(readGeometryUnreferencedRetentionMs(undefined)).toBe(DAY);
    expect(readGeometryUnreferencedRetentionMs(" ")).toBe(DAY);
    expect(readGeometryUnreferencedRetentionMs("4320")).toBe(RTDB_RETENTION_MS);
    for (const bad of ["23", "4321", "24.5", "1e2", "-24", "24h", "abc"]) {
      expect(() => readGeometryUnreferencedRetentionMs(bad)).toThrow("GEOMETRY_UNREFERENCED_RETENTION_HOURS");
    }
    await expect(runRtdbRetentionSweep(f.store, { now: NOW, geometryRetentionMs: DAY - 1 })).rejects.toThrow("freshness limit");
  });
});
