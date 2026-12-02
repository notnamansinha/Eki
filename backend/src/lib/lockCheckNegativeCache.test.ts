import { beforeEach, describe, expect, it } from "vitest";
import {
  LOCK_CHECK_NEGATIVE_TTL_MS, clearFailedLockChecks, lockCheckRecentlyFailed,
  rememberFailedLockCheck, resetLockCheckNegativeCacheForTests,
} from "./lockCheckNegativeCache";

describe("failed lock check memory", () => {
  beforeEach(resetLockCheckNegativeCacheForTests);

  it("remembers a failed check for exactly 30 seconds", () => {
    rememberFailedLockCheck("bus_1", "s1", 1_000);
    expect(lockCheckRecentlyFailed("bus_1", "s1", 1_000 + LOCK_CHECK_NEGATIVE_TTL_MS - 1)).toBe(true);
    expect(lockCheckRecentlyFailed("bus_1", "s1", 1_000 + LOCK_CHECK_NEGATIVE_TTL_MS)).toBe(false);
    expect(LOCK_CHECK_NEGATIVE_TTL_MS).toBe(30_000);
  });

  it("does not leak to another session or bus", () => {
    rememberFailedLockCheck("bus_1", "s1", 1_000);
    expect(lockCheckRecentlyFailed("bus_1", "s2", 1_001)).toBe(false);
    expect(lockCheckRecentlyFailed("bus_2", "s1", 1_001)).toBe(false);
  });

  it("is cleared for the bus when a lock is created", () => {
    rememberFailedLockCheck("bus_1", "s1", 1_000);
    rememberFailedLockCheck("bus_2", "s1", 1_000);
    clearFailedLockChecks("bus_1");
    expect(lockCheckRecentlyFailed("bus_1", "s1", 1_001)).toBe(false);
    expect(lockCheckRecentlyFailed("bus_2", "s1", 1_001)).toBe(true);
  });

  it("stays bounded", () => {
    for (let index = 0; index < 5_000; index++) rememberFailedLockCheck(`bus_${index}`, "s", 1_000);
    expect(lockCheckRecentlyFailed("bus_4999", "s", 1_001)).toBe(true);
    expect(lockCheckRecentlyFailed("bus_0", "s", 1_001)).toBe(false);
  });
});
