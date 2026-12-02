# RTDB Retention

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-022 | 1.2 | Current | 2026-12-02 |

## 1. Purpose

This document describes how the backend deletes old Realtime Database records: superseded reroute geometry under `activeRouteGeometry`, and, once retired, the legacy `users` and `messages` trees. It also gives the procedure for inventorying and applying the sweep by hand.

## 2. Scope

The RTDB sweep runs at the end of the daily retention sweep, after the Firestore categories. Firestore retention periods (ride sessions, feedback, completed trips and operation records) are defined in the [Firebase data model](../data/FIREBASE_DATA_MODEL.md). The sweep never deletes live bus state, assignments, credential versions, rate-limit windows, current Firestore profiles or ride ownership.

## 3. Behaviour

### 3.1 Schedule

When `RETENTION_SWEEPER_ENABLED` is `true`, the [worker leader](WORKER_LEADERSHIP.md) checks the daily gate when it acquires leadership and every hour while it holds it. A check is one Firestore read of the durable marker `_retention_state/daily_sweep` (`completedAt`); the sweep runs only when the marker is missing or at least 24 h old, less a 15 min tolerance for triggers that arrive slightly early. A sweep therefore starts within about an hour of falling due on a long-lived leader, and at most once per 24 h across restarts and replicas. A leader never starts a second sweep while its own is still running. The marker is written only after every Firestore category and the RTDB sweep succeeded, so a failed run or one that lost leadership does not move it and the next check or start retries. In production (`NODE_ENV=production`) the backend refuses to start unless `RETENTION_SWEEPER_ENABLED` is `true`; in development and tests the sweep is off by default. The sweep settles every Firestore category before the RTDB sweep starts, so one failing category neither skips RTDB cleanup nor stops the others. Failures are rethrown afterwards (several as an `AggregateError`) and logged. Setting `RTDB_RETENTION_DRY_RUN=true` makes the RTDB part a dry run (counts logged, nothing deleted in RTDB) and leaves the marker alone; Firestore categories still delete. The leader that ran a dry run does not repeat it for 24 h, but a new leader dry-runs again at its start. Check the `[Retention] RTDB sweep complete` log line (`dryRun`, `candidates`, `deleted`) after a deploy.

To dry-run the first sweep after a deploy, add `RTDB_RETENTION_DRY_RUN` with value `"true"` to the `env` list of [`deploy/cloud-run/staging.service.yaml`](../../deploy/cloud-run/staging.service.yaml) in a pull request that merges before the deploy, and remove it in a later pull request once the logged counts are checked. Setting the variable in the Cloud Run console does not work: the deploy workflow applies the whole manifest with `gcloud run services replace`, so a console-only variable is dropped on the next deploy, and the new revision runs its first sweep as soon as it takes the lease, before anyone could set it. PR 2 of #590 adds the variable to the manifest for its first deploy.

### 3.2 Age and the observation window

A record is eligible when its newest known activity is more than 180 days old. Known times come from the fields `timestamp`, `createdAt`, `updatedAt`, `sentAt`, `endTime` and `completedAt`, in epoch milliseconds, epoch seconds or ISO 8601 strings; values before the year 2000 are ignored. A record exactly at the cutoff, or dated in the future, is kept.

A record without a usable time is not treated as old. The sweep records when it first saw the record's content and waits a full 180 days from then. Any change to the content restarts that window. A legacy record nested deeper than 32 levels, or with more than 100,000 nodes, is skipped as malformed.

The first-seen times are kept in the server-only Firestore collection `_rtdb_retention_inventory`. Each document is keyed by the SHA-256 hash of the RTDB path and stores the path, a SHA-256 fingerprint of the content and `firstSeenAt`; it stores no copy of the content. Firestore transactions keep one window across replicas. Deletion is an RTDB transaction that removes the record only while its fingerprint is unchanged. A failure leaves the record and its inventory for the next sweep, and inventory for records that no longer exist is removed on later runs. An inventory document is written only when the content fingerprint is new or changed, and whether a recorded path still exists is taken from the sweep's own listing (a root the sweep did not list, such as `users` while the legacy trees are not retired, is checked by reading that one path). The sweep reads RTDB in key pages of 25, outside telemetry requests.

### 3.3 Geometry

Each reroute publishes a new immutable geometry version under `activeRouteGeometry/{busId}_{routeId}/{version}` with a server `createdAt`. A version key that is an epoch time serves as a fallback age; a version with neither gets the 180-day observation window.

- The version referenced by the live record's `routeVersion` is always kept, even for an offline or completed ride.
- Any other version is deleted only when it is older than 180 days and has also been seen unreferenced for at least one day. The inventory distinguishes referenced and unreferenced observations, so a version that was current until shortly before a sweep starts a new one-day grace.
- The only publisher allocates a new version for every publication and refuses, inside its pointer transaction, to publish a version created more than one day earlier. An aged deletion candidate therefore cannot become a current pointer again. Client writes to this tree are denied by the database rules. A new writer, including an Admin SDK script, must follow the same contract.

### 3.4 Legacy trees

The current clients keep profiles and messages in Firestore. RTDB `users` and `messages` have no application readers and the client rules deny access. With `LEGACY_RTDB_RETIRED=true`, each top-level child of these trees is deleted only when the newest activity anywhere inside it is older than 180 days, so older entries in a recently active group are kept.

## 4. Configuration

| Item | Value | Source |
|---|---|---|
| Retention period | 180 days | `backend/src/services/rtdbRetention.ts:3` |
| Unreferenced geometry grace and publisher stall limit | 1 day | `backend/src/services/rtdbRetention.ts:5`, `backend/src/services/telemetryRouteService.ts:807` |
| Time fields | `timestamp`, `createdAt`, `updatedAt`, `sentAt`, `endTime`, `completedAt` | `backend/src/services/rtdbRetention.ts:7` |
| Nesting and size bound | 32 levels, 100,000 nodes | `backend/src/services/rtdbRetention.ts:44` |
| RTDB page size | 25 keys | `backend/src/services/firebaseRtdbRetention.ts:8` |
| Sweep interval | At most one sweep per 24 h (a trigger up to 15 min early still runs), gated by a durable marker | `backend/src/services/retentionSweepMarker.ts` |
| Gate check interval | At leadership start, then every hour | `backend/src/services/retentionSweeper.ts:203` |
| `RTDB_RETENTION_DRY_RUN` | `false` by default; `true` dry-runs the RTDB sweep; a value that is not a boolean spelling refuses startup | `backend/src/services/retentionSweeper.ts` |
| `RETENTION_SWEEPER_ENABLED` | Must be `true` (trimmed, case-insensitive) in production; off by default elsewhere | `backend/src/services/retentionSweeper.ts:87` |
| `LEGACY_RTDB_RETIRED` | `false` by default; only the exact value `true` enables legacy deletion | `backend/src/rtdbRetentionCli.ts:12`, `backend/src/services/retentionSweeper.ts:187` |

## 5. Procedures

### 5.1 Inventory with a dry run

Run from `backend/` with credentials for the target project. The command loads `backend/.env` without overriding variables already set in the environment. It reads `FIREBASE_DATABASE_URL` and `FIREBASE_SERVICE_ACCOUNT`, and uses Application Default Credentials when `FIREBASE_SERVICE_ACCOUNT` is not set ([`backend/src/lib/firebaseAdmin.ts`](../../backend/src/lib/firebaseAdmin.ts)). Set `FIREBASE_DATABASE_URL` to the instance the deployment uses: for staging, the `asia-southeast1` instance listed in the [staging runtime configuration](STAGING_RUNTIME_CONFIG.md#2-project-facts), not the project's default instance.

```powershell
npm run retention:rtdb -- --dry-run
```

The command without arguments is also a dry run. It prints counts only (`scanned`, `candidates`, `currentGeometry`, `geometryGrace`, `quarantined`, `skippedMalformed`), never paths, messages, coordinates or account identities. A dry run reads the inventory but does not write it and deletes nothing.

Expected result: a JSON summary with `"dryRun": true` and `"deleted": 0`.

To include the legacy trees without enabling them for the deployment, set the variable for this process only:

```powershell
$env:LEGACY_RTDB_RETIRED = "true"; npm run retention:rtdb -- --dry-run; Remove-Item Env:LEGACY_RTDB_RETIRED
```

### 5.2 Retire the legacy trees

1. Confirm that no independently deployed older client or integration still reads RTDB `users` or `messages`.
2. Review a dry run that includes the legacy trees.
3. Set `LEGACY_RTDB_RETIRED=true` in the backend configuration. The setting declares the whole legacy trees retired; it does not expire individual messages of unknown schemas.

### 5.3 Apply once by hand

After reviewing the dry run, run `npm run retention:rtdb -- --apply` from `backend/`.

Expected result: a summary with `"dryRun": false`. `changedDuringDeletion` counts records that changed between the read and the delete and were therefore kept. A failure prints a message without database contents; check credentials and connectivity, then run again.

## 6. Verification

| Behaviour | Tests |
|---|---|
| Dry-run immutability, opt-in legacy deletion, cutoff, seconds, ISO and future times, undated quarantine, changed records, current pointers, geometry grace, conditional delete races, nesting bound, stalled publishers | `backend/src/services/rtdbRetention.test.ts` |
| Firebase adapter: fingerprint recheck on transaction retry, dry-run inventory reads without writes, window restart for changed content | `backend/src/services/firebaseRtdbRetention.test.ts` |
| Command-line arguments | `backend/src/rtdbRetentionCli.test.ts` |
| Category isolation and RTDB sweep ordering | `backend/src/services/retentionSweepExecution.test.ts` |
| Daily gate, marker only after success, RTDB dry-run switch; hourly gate checks on a long-lived leader (a skipped first check is followed by a sweep within an hour of falling due, no second sweep in a day, no overlapping sweeps, no hourly dry-run repeats) | `backend/src/services/retentionDailyGate.test.ts`, `retentionSweepMarker.test.ts` |
| Write-only-on-change inventory and listing-based orphan cleanup | `backend/src/services/firebaseRtdbRetention.test.ts` |
| Adapter key paging: 30 bus nodes and 31 inventory documents through paged fakes; versions on the second listing page keep their inventory, a root counts as fully listed only after a short page, and an abandoned listing falls back to single-path reads | `backend/src/services/firebaseRtdbRetention.test.ts` |

The paging tests use in-memory fakes of the RTDB and Firestore page queries, not the emulators.

Dated evidence: a read-only inventory run on 2026-10-03 against the `us-central1` default instance found eight legacy records, none eligible and none undated, and no geometry records. It changed no data.
