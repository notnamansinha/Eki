# Worker Leadership and Fencing

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-026 | 2.8 | Current | 2026-12-26 |

## 1. Purpose

Several backend replicas can run at once, but singleton background work must run in one process only. This document describes the Firestore lease that elects that process, how its authority ends, and how each destination store rejects writes from a leader that has lost it.

## 2. Scope

The process that holds the lease is the worker leader. It runs the trip state engine (lifecycle listeners, stale presence sweep and lifecycle recovery), the passenger projection (`publicRouteBuses`), the retention sweeper, the privacy deletion worker, abandoned-ride cleanup and the periodic fleet authorization reconciler. HTTP, admin and device requests do not need leadership; they keep their own assignment, ordering and durable operation contracts.

## 3. Behaviour

### 3.1 Lease

The lease is the document `_worker_leases/trip-state-worker` with `ownerId`, `generation`, `renewedAt` and `expiresAt`. Each process sets its owner ID to `WORKER_INSTANCE_ID` (default `worker`) followed by a random UUID, so two processes with the same label never share ownership.

```mermaid
sequenceDiagram
    participant P as Backend process
    participant L as _worker_leases/trip-state-worker
    loop Every 15 s (one renewal at a time)
        P->>L: Transaction: read lease
        alt Free, expired more than 2 s ago, or owned by P
            P->>L: Write ownerId, generation, expiresAt = now + 45 s
            P->>P: Local deadline = min(41 s after the attempt began, expiresAt - 2 s)
        else Held by another process
            P->>P: Stop leader work
        end
    end
```
Figure 1. Lease acquisition and renewal.

A new acquisition increments `generation`; a renewal by the same live owner keeps it. Orderly shutdown sets `ownerId` to `null` and `expiresAt` to the epoch but keeps `generation`, so generations only increase. Do not delete the lease document or reset its generation while any worker or its requests may still exist.

### 3.2 Local authority

Each acquisition creates a fence that asynchronous work carries in its context and that RTDB listeners are bound to explicitly. Local authority ends at the earlier of two times: 41 s after the renewal attempt started (the 45 s lease minus twice the 2 s clock allowance), and 2 s before the recorded wall-clock expiry. A timer that does not depend on the renewal promise revokes the fence at that moment. Admission also compares `performance.now()` with the deadline, so an event loop that was suspended cannot admit work before the overdue timer runs. A slow or late lease response cannot activate or revive a revoked fence.

A process has at most one renewal in flight and runs at most one fleet reconciliation. On revocation the coordinator stops listeners and timers before waiting for cleanup. Shutdown does not wait for an unsettled renewal; a dispatched lease write may still commit, but its response cannot start workers, and the lease then expires on its own.

A queue shared by fenced and unfenced callers, for example durable ride restores used by both device ingestion and the trip engine, starts each item in its requester's context and deduplicates in-flight work only within one generation. A revoked leader's queued restore is rejected without writing, and device ingestion never inherits a leader's fence.

### 3.3 Destination checks

| Destination | Check |
|---|---|
| Firestore lifecycle transactions and deletion batches | The transaction reads the lease and requires the same owner and generation and a wall-clock expiry more than 2 s away. The local deadline is checked before and after the callback. A takeover changes the read set, so Firestore serializes the earlier commit first or retries or aborts it. Each worker write transaction costs one extra lease read. |
| RTDB lifecycle and retention transactions | Local authority is checked on dispatch and on every SDK callback retry. Written objects carry `_workerGeneration`; a lower generation cannot overwrite a newer projection. Session, timestamp and unchanged-value checks still apply. |
| Public projection leaf updates | The leader claims each `publicRouteBuses/route:{routeId}` node with the transaction above, then writes only changed fields through a rules-bound Admin app. `database.rules.json` accepts such an update only when it carries the stored `_workerGeneration` and the stored `revision` plus 1, so a successor's claim rejects every later update from the former leader at the destination. These rules must be deployed to the instance the backend uses; otherwise the leader falls back to whole-route transactions and `GET /api/health` reports `workQueues.publicProjection.writeMode` as `transaction-fallback` ([live projection leaf writes](../testing/LIVE_PROJECTION_LEAF_WRITES_2026_11_21.md#6-rollout)). |
| Firebase Auth and recursive deletes | No destination fence exists. Local authority is checked immediately before each call; a dispatched call can finish after revocation with an unknown outcome. Fleet Auth reconciliation keeps its durable lock until every dispatched call settles, and lease expiry never authorizes a lock takeover or a blind replay. Durable deletion jobs survive an interrupted cleanup and are removed only under a valid lease. |

Firestore and RTDB cannot share one lease atomically. An RTDB generation check applies only after a newer generation has written to that node, and deleting a node also deletes its generation. Requests already dispatched cannot be recalled.

### 3.4 Single-instance deployments

The staging Cloud Run service (`deploy/cloud-run/staging.service.yaml`) runs at most one instance per revision (`maxScale` 1) with `WORKER_ENABLED=true`, so outside a deploy the workers run on that instance once they start. Under request-based billing (`run.googleapis.com/cpu-throttling: "true"`) Cloud Run gives the instance CPU only while it is serving a request or running a probe, and throttles it between requests. The workers' timers (lease renewal every 15 s, retention, privacy deletion, ride and fleet reconciliation) therefore advance only during request traffic: tracker telemetry and administrator requests while a bus runs, and the daily tick, which holds its own request open for 45 s when it started the workers so their first passes get CPU. On an idle instance the lease can lapse between the 30 s liveness probes, stopping leader work until a renewal with CPU reacquires it, and the instance closes about 15 minutes after its last request. With `lazy` start an authenticated trigger starts them (tracker telemetry, an administrator request, a deletion request or the daily tick), so a request alone does not make the instance the leader. With `WORKER_START_MODE=eager` (the code default) each process starts the coordinator when its HTTP listener starts; with `lazy` (set in the manifest) it starts once per process on the first authenticated trigger (see below), through `ensureWorkersStarted` in `services/workerStartup.ts`. Its first renewal runs at once and takes the lease when it is free or expired more than 2 s ago. Orderly shutdown on `SIGTERM` releases the lease when the process holds it and no renewal is in flight, so another instance takes it at its next renewal. After a crash, the lease stays held until 45 s after the last renewal, and another instance takes it at its first renewal more than 2 s after that.

During a backend deploy, `deploy-backend-staging` gates a candidate revision on its `/health` before moving traffic to it (`.github/workflows/deploy.yml`), so the candidate's instance can run beside the serving one. The instance that holds the lease keeps it; the other runs no leader work until the lease is released or expires.

Lazy start triggers: an authenticated tracker request (telemetry accepted, diagnostics accepted, firmware check with an accepted credential), an authenticated admin request, the passenger privacy-deletion request once queued, and the daily `POST /internal/worker-tick`. A wake by a bot, a 401, a 404 or any other passenger call starts nothing and logs no `Leadership acquired`. The tick is verified with a Google-signed OIDC token (`WORKER_TICK_AUDIENCE`, `WORKER_TICK_SERVICE_ACCOUNT`), starts the workers, waits up to 45 s for the lease and for the sweep that ends rides left open, and answers 204, keeping the request open for the full 45 s when it started the workers, whatever the answer; it answers 503 with `Retry-After` when the workers are not running after the start attempt (a starter failed or shutdown began) or that sweep failed, so Cloud Scheduler retries when its job allows retries; without a valid token it answers 401 before any database call. Cloud Scheduler job `eki-worker-tick` (`30 23 * * *`, Asia/Kolkata) calls it, so retention and privacy deletion run on days without tracker traffic. Setup steps are in the [staging runtime configuration](STAGING_RUNTIME_CONFIG.md#9-daily-worker-tick).

While no instance runs, no leader work runs. When an instance takes the lease, the trip state engine rereads current state ([work admission](WORK_ADMISSION.md#32-lifecycle-recovery-after-overload)) and, with `RETENTION_SWEEPER_ENABLED=true`, the retention sweep runs at once unless a sweep succeeded in the last 24 h ([RTDB retention](RTDB_RETENTION.md#31-schedule)). The staging service minimum is pinned to 0 and it runs wake-on-traffic; this is described in the [staging runtime configuration](STAGING_RUNTIME_CONFIG.md#2-project-facts). Before starting a local backend against shared staging, set `WORKER_ENABLED=false` in `backend/.env`. The example sets `true`, which allows the local process to acquire the shared lease and run stop progress, retention and other leader work against staging.

### 3.5 Inline publication of a committed fix

With `LIVE_PROJECTION_INLINE_PUBLISH=true` the tracker request uses the leader's authority once, for the publication of its own fix. The coordinator publishes the fence of its confirmed leadership (`currentWorkerFence()` in `backend/src/lib/workerFence.ts`); it is null unless this instance holds the lease and the local deadline has not passed, and it is withdrawn when leadership stops. After the raw commit the request does this, in order:

1. No fence, or the projection is not running under that fence's generation: skip, and queue the route match in the background as with the flag off (`inlineSkippedNoLease`). Nothing is written without the fence.
2. The request is already `LIVE_PROJECTION_INLINE_SKIP_AFTER_MS` old (default 900): skip (`inlineSkippedLate`).
3. Otherwise wait, up to `LIVE_PROJECTION_INLINE_CAP_MS` (default 400), for the route match of the fix through the same per-node queue the background path uses, then for one publication through the projection's per-route queue under `fence.run`. The match and the publication are two writes: the match writes `activeBuses` as the Admin SDK, while the publication goes through the rules-bound writer, so they cannot share one RTDB write. Reroute calls, trip state and arrival stay in the background.
4. Reply 202. A publication that is slow (`inlineTimeouts`), refused because a successor owns the route (`inlineDenied`) or failed (`inlineFailed`) does not change the reply: the match is queued and the listener publishes as it does with the flag off, so nothing is lost. A lease that lapses mid-request counts as `inlineSkippedNoLease`.

Because the inline publication runs in the same per-route queue as the listener's, `revision` rises by one per publication and the listener's later pass finds no changed leaves. The 202 still means the ordered live-node transaction committed.

The inline wait runs inside the telemetry ingestion executor (`backend/src/services/deviceTelemetryService.ts:53`, 8 running and 32 waiting requests, 2 s queue age), so with the flag on each fix holds one of the 8 slots for its commit plus up to the cap. Measure the 202 p99 again before the fleet exceeds about 10 trackers per instance.

Owner checklist before the flag stays on, and before the 3 s stopped heartbeat firmware ([#588](https://github.com/notnamansinha/Eki/issues/588)) goes out:

1. Confirm #616 is merged and deployed first: the manifest must pin request billing (`cpu-throttling: "true"`), because with the earlier instance-billed manifest the deploy puts staging back on instance billing and the ride would measure the wrong billing mode. Then merge the packed-leaf change (#586); deploy the backend to staging from the Actions "Deploy" dispatch with the flag set to `true` in `deploy/cloud-run/staging.service.yaml`, never a console edit.
2. Run one measured 1 Hz ride on staging (at least 1,000 samples) and one 3 s stopped-heartbeat bench run, with the method of the earlier delay measurement (a streaming listener on `publicRouteBuses/route:route_01/buses`).
3. Pass criteria: fix-to-listener delay p95 at most 0.8 s, maximum at most 2.0 s, none over 3 s, share over 1 s at most 2%; stopped-fix delay p95 at most 3.0 s, maximum at most 3.5 s; tracker 202 latency p95 at most 400 ms and p99 at most 600 ms; billable seconds per accepted ping at most 0.25; `inlineTimeouts + inlineDenied` at most 1% of `inlineAttempts`; `inlineSkippedNoLease` only after a cold start or during a deploy; passenger listener events stay at one per fix.
4. If the inline step costs more than 0.10 s per ping but the delay passes: set the flag back to `false`, or ask for a follow-up that publishes inline for stopped fixes only (the flag is boolean today, so there is no stopped-only code path). The match and the publication cannot be folded into one write. If the 202 p99 is over 600 ms or the timeouts exceed 1%: set `LIVE_PROJECTION_INLINE_CAP_MS` to 250. If the over-1 s share is not below 2%: set the flag back to `false` and do not ship #588 unless the maintainer chooses the other design.
   The cost assumption is two writes in a row, not one: the issue (#587 sections 3.2 and 8) prices the match then the publication at about 0.25 to 0.29 billable s per ping, about Rs119 to Rs123 a month more at 5 h a day until #588, against the 0.25 threshold in step 3. Decision D5-B's condition of one combined write is therefore not met, so the 0.25 threshold may fail on cost alone even if the delay passes.
5. Rollback: set `LIVE_PROJECTION_INLINE_PUBLISH` to `false` in the manifest and redeploy. No data, rules or firmware change is involved.

## 4. Configuration

| Item | Value | Source |
|---|---|---|
| Lease document | `_worker_leases/trip-state-worker` | `backend/src/lib/workerFence.ts:5` |
| Lease duration | 45 s | `backend/src/services/workerCoordinator.ts:15` |
| Renewal interval | 15 s | `backend/src/services/workerCoordinator.ts:16` |
| Clock allowance | 2 s | `backend/src/lib/workerFence.ts:6` |
| Local deadline | `min(45 s - 2 x 2 s - elapsed, expiresAt - now - 2 s)` | `backend/src/services/workerCoordinator.ts:117` |
| Fleet reconciliation interval | 60 min, plus one run after each administrator fleet change (`requestFleetReconcile`) | `backend/src/services/workerCoordinator.ts` (`FLEET_RECONCILE_INTERVAL_MS`) |
| Privacy deletion scan interval | 15 min, plus one scan when a deletion request is created | `backend/src/services/privacyDeletionWorker.ts` (`PRIVACY_SCAN_INTERVAL_MS`) |
| Firestore readiness signal | On the leader, the last successful lease renewal (`lastLeaseRenewalAt`), valid 45 s; on other instances a `_health` query every 60 s. `/health` therefore reports Firestore as reachable on the leader only while lease renewals succeed | `backend/src/server.ts`, `backend/src/lib/healthState.ts` |
| `WORKER_ENABLED` | Default `true`; `false`, `0`, `no` or `off` (trimmed, case-insensitive) keeps the process out of the election; an unrecognized value stops the backend at startup | `backend/src/services/workerCoordinator.ts:20`, `backend/src/lib/booleanEnv.ts:23` |
| `WORKER_START_MODE` | Default `eager` starts the workers when the HTTP listener starts; `lazy` starts them once per process on the first authenticated trigger; an unrecognized value stops the backend at startup | `backend/src/services/workerStartup.ts`, `backend/src/server.ts` |
| `LIVE_PROJECTION_INLINE_PUBLISH` | Default `false`; see [section 3.5](#35-inline-publication-of-a-committed-fix); an unrecognized value stops the backend at startup | `backend/src/services/inlinePublish.ts`, `backend/src/lib/booleanEnv.ts` |
| `WORKER_INSTANCE_ID` | Default `worker`; diagnostic label only | `backend/src/services/workerCoordinator.ts:27` |

## 5. Failure modes and recovery

Every runtime clock must stay within 2 s of the reference clock. Monitor time synchronization and take an unsynchronized replica out of worker service by setting `WORKER_ENABLED=false`. A larger clock error is an infrastructure failure that the lease cannot correct; a backward wall-clock change cannot extend the local monotonic deadline.

| Symptom | Meaning | Action |
|---|---|---|
| Log `[Worker] Lease renewal failed` followed by `Leadership lost` | Firestore was unreachable or slow; leader work stopped. | None if Firestore recovers: the next renewal reacquires the lease. |
| No process logs `[Worker] Leadership acquired` | Every replica has `WORKER_ENABLED=false`, or the lease cannot be written. | Enable the worker on at least one replica and check Firestore access. |
| Leadership moves often between replicas | Renewals take longer than the local deadline allows, or clocks differ. | Check Firestore latency and clock synchronization. |

## 6. Verification

| Behaviour | Tests |
|---|---|
| Cutoff, late replies, timely renewal, backward clock changes, clock allowance, unique ownership, preserved generations, a hung renewal | `backend/src/services/workerCoordinator.test.ts` |
| The leader's fence for request code, the inline publication's cap, skips, fallbacks and counters | `backend/src/services/inlinePublish.test.ts`, `backend/src/services/liveBusProjection.test.ts`, `backend/src/services/deviceTelemetryDeadline.test.ts` |
| Context propagation and RTDB callback retries | `backend/src/lib/workerFence.test.ts`, `backend/src/services/durableRideRecovery.workerFence.test.ts` |
| Valid and superseded Firestore writes, expiry after a destination read, RTDB generation rejection, against the Firebase emulators | `backend/src/workerFence.integration.test.ts` |

`npm run test:rules` runs the emulator suite; it needs the Firestore, Database and Auth emulators and never contacts a real Firebase project. CI runs it on Linux. Failover across real replicas, clock monitoring and ride recovery after a failover need staging evidence.
