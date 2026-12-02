/**
 * Remembers, per bus and session, that the active-bus lock check failed, so
 * the trip engine does not repeat the same failing Firestore transaction on
 * every GPS fix of a node whose lock is gone (a stuck ride cost about 6 reads
 * per fix). The entry expires after 30 s. Creating a lock clears it only in
 * this process: a lock created by another backend instance (for example an
 * HTTP ride start on a different replica from the worker) is not seen here,
 * so the lock-dependent writes for that bus and session may be skipped for up
 * to 30 s.
 */
export const LOCK_CHECK_NEGATIVE_TTL_MS = 30_000;
const MAX_ENTRIES = 2_000;

const failedUntil = new Map<string, number>();
const entryKey = (busId: string, sessionId: string) => `${busId}\u0000${sessionId}`;

/** True while a failed lock check for this bus and session is still remembered. */
export function lockCheckRecentlyFailed(busId: string, sessionId: string, now = Date.now()): boolean {
  const key = entryKey(busId, sessionId);
  const until = failedUntil.get(key);
  if (until === undefined) return false;
  if (now >= until) { failedUntil.delete(key); return false; }
  return true;
}

export function rememberFailedLockCheck(busId: string, sessionId: string, now = Date.now()): void {
  if (failedUntil.size >= MAX_ENTRIES) {
    for (const [key, until] of failedUntil) if (until <= now) failedUntil.delete(key);
    if (failedUntil.size >= MAX_ENTRIES) failedUntil.delete(failedUntil.keys().next().value as string);
  }
  failedUntil.set(entryKey(busId, sessionId), now + LOCK_CHECK_NEGATIVE_TTL_MS);
}

/** Call whenever a lock is created for the bus (ride start, turnaround). */
export function clearFailedLockChecks(busId: string): void {
  const prefix = `${busId}\u0000`;
  for (const key of [...failedUntil.keys()]) if (key.startsWith(prefix)) failedUntil.delete(key);
}

export function resetLockCheckNegativeCacheForTests(): void { failedUntil.clear(); }
