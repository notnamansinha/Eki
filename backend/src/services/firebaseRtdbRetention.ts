import { workerTransaction, workerRtdbTransaction, workerDelete } from "../lib/workerFence";
import { createHash } from "node:crypto";
import { FieldPath } from "firebase-admin/firestore";
import { db, rtdb } from "../lib/firebaseAdmin";
import { retentionFingerprint, type RtdbRetentionStore } from "./rtdbRetention";

const INVENTORY = "_rtdb_retention_inventory";
const PAGE_SIZE = 25;
const inventoryRef = (path: string) => db.collection(INVENTORY).doc(createHash("sha256").update(path).digest("hex"));

export function firebaseRtdbRetentionStore(): RtdbRetentionStore {
  // Paths this sweep listed, and the roots it listed to the end. A path in a
  // fully listed root that was not listed is gone, so no per-path re-read is needed.
  const listed = new Set<string>();
  const completeRoots = new Set<string>();
  return {
    async *entries(path) {
      let cursor: string | null = null;
      while (true) {
        let query = rtdb.ref(path).orderByKey();
        if (cursor !== null) query = query.startAfter(cursor);
        const snapshot = await query.limitToFirst(PAGE_SIZE).once("value");
        const entries: { key: string; value: unknown }[] = [];
        snapshot.forEach(child => { entries.push({ key: child.key!, value: child.val() }); });
        for (const entry of entries) {
          listed.add(`${path}/${entry.key}`);
          if (entry.value && typeof entry.value === "object") {
            for (const child of Object.keys(entry.value)) listed.add(`${path}/${entry.key}/${child}`);
          }
          yield entry;
        }
        if (entries.length < PAGE_SIZE) { completeRoots.add(path); break; }
        cursor = entries[entries.length - 1].key;
      }
    },
    async read(path) { return (await rtdb.ref(path).once("value")).val(); },
    async observe(path, fingerprint, now, dryRun) {
      const ref = inventoryRef(path);
      const observedAt = (data: FirebaseFirestore.DocumentData | undefined): number =>
        data?.fingerprint === fingerprint && Number.isSafeInteger(data.firstSeenAt)
          ? data.firstSeenAt : now;
      if (dryRun) return observedAt((await ref.get()).data());
      // Unchanged content needs no billed write: read once, write only on change.
      const current = (await ref.get()).data();
      if (current?.fingerprint === fingerprint && Number.isSafeInteger(current.firstSeenAt)) return current.firstSeenAt;
      return workerTransaction(db, async transaction => {
        const data = (await transaction.get(ref)).data();
        const firstSeenAt = observedAt(data);
        if (data?.fingerprint === fingerprint && data.path === path && data.firstSeenAt === firstSeenAt) return firstSeenAt;
        transaction.set(ref, { path, fingerprint, firstSeenAt });
        return firstSeenAt;
      });
    },
    async removeIfUnchanged(path, fingerprint) {
      let matched = false;
      const outcome = await workerRtdbTransaction(rtdb.ref(path), current => {
        matched = false;
        // The SDK first runs this on its local cache, which is empty here (no
        // listener). Undefined would abort before the server supplies the real
        // value; null is a compare-and-set that re-runs on that value.
        if (current === null) return null;
        if (retentionFingerprint(current) !== fingerprint) return;
        matched = true;
        return null;
      });
      // A record that was already gone commits null over null: not a deletion.
      return outcome.committed && matched;
    },
    async forget(path) { await workerDelete(db, inventoryRef(path)); },
    async cleanOrphans(dryRun) {
      let cursor: string | null = null;
      while (true) {
        let query = db.collection(INVENTORY).orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
        if (cursor !== null) query = query.startAfter(cursor);
        const snapshot = await query.get();
        for (const doc of snapshot.docs) {
          const path = doc.data().path;
          if (typeof path !== "string" || !/^(users|messages|activeRouteGeometry)\/[^/]+(\/[^/]+)?$/.test(path)) continue;
          if (dryRun) continue;
          const root = path.split("/")[0];
          // Existence comes from this sweep's own listing; only a root it did
          // not list to the end falls back to reading the single path.
          const gone = completeRoots.has(root) ? !listed.has(path) : !(await rtdb.ref(path).once("value")).exists();
          if (gone) await workerDelete(db, doc.ref);
        }
        if (snapshot.size < PAGE_SIZE) break;
        cursor = snapshot.docs[snapshot.docs.length - 1].id;
      }
    },
  };
}
