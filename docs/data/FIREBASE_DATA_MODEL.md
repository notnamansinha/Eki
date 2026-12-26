# Firebase Data Model

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-DAT-001 | 7.7 | Current | 2026-12-26 |

## 1. Purpose

This reference lists every Realtime Database (RTDB) path and every Cloud Firestore collection that Eki uses, with fields, types, writers, readers, client access and retention. It is checked against `firestore.rules`, `database.rules.json`, `firestore.indexes.json` and the code in `backend/src` and `frontend/src`. The algorithms that compute the tracking fields are specified in [tracking algorithms](../design/TRACKING_ALGORITHMS.md); the split between the two databases is explained in [storage architecture](STORAGE_ARCHITECTURE.md).

## 2. Conventions

### 2.1 Roles of the two databases

RTDB holds the latest state of each bus and the public projections that browsers subscribe to. Firestore holds configuration, durable ride records, history and backend coordination records.

### 2.2 Writers and readers

- **Backend** means the Firebase Admin SDK in `backend/src`. Admin SDK access bypasses security rules.
- **Leader** means the backend replica that holds the worker lease `_worker_leases/trip-state-worker` (see [worker leadership](../operations/WORKER_LEADERSHIP.md)).
- **Browser** means the client SDK in `frontend/src`, governed by the rules cited in each table.
- A **current admin** is a signed-in user whose token has `role: admin`, `admin: true` and an `authorizationVersion` that matches `_userAuthorization/{uid}` (`firestore.rules:12`, `database.rules.json:18`). A **current driver** is defined the same way with `role: driver` and a matching driver record (`firestore.rules:26`).

### 2.3 Identifiers and time values

- External IDs match `[A-Za-z0-9_-]{1,128}`. Firestore rejects document IDs of the form `__...__`, and the backend treats such IDs as invalid.
- `{busId}_{routeId}` is a composite key. Read `busId` and `routeId` from the stored fields; never split the key, because IDs can contain underscores.
- Time values take five forms: device epoch milliseconds (`timestamp`), backend epoch milliseconds (`armedAt`, `endTime`), RTDB server time (`receivedAt`), Firestore `Timestamp` (`updatedAt`) and ISO 8601 strings (`completed_trips.completedAt`, `bus_locations.lastSeen`). Each table names the form.

### 2.4 Entity relationships

```mermaid
erDiagram
  ROUTES ||--o{ BUSES : "assignedRoutes"
  DRIVERS }o--o| BUSES : "assignedBusId"
  DEVICES }o--|| BUSES : "busId"
  DEVICES }o--|| ROUTES : "routeId"
  RIDE_SESSIONS }o--|| BUSES : "busId"
  RIDE_SESSIONS }o--|| ROUTES : "routeId"
  RIDE_SESSIONS }o--|| DRIVERS : "driverId"
  ACTIVE_RIDES |o--|| RIDE_SESSIONS : "sessionId"
  ACTIVE_BUS_LOCKS |o--|| RIDE_SESSIONS : "sessionId"
  COMPLETED_TRIPS |o--|| RIDE_SESSIONS : "sessionId"
  FEEDBACKS }o--o| RIDE_SESSIONS : "sessionId"
  LIVE_NODE |o--o| RIDE_SESSIONS : "sessionId"
```

Figure 1. Main entities. `LIVE_NODE` is the RTDB path `activeBuses/{busId}_{routeId}`.

### 2.5 Summary

| Store | Path or collection | Writer | Browser access |
|---|---|---|---|
| RTDB | `activeBuses/{busId}_{routeId}` | Backend | None |
| RTDB | `activeRouteGeometry/{busId}_{routeId}/{routeVersion}` | Backend | Read, signed in |
| RTDB | `publicRouteBuses/route:{routeId}/buses` | Leader | Read, signed in; root read by a current admin |
| RTDB | `publicRouteBuses/route:{routeId}/adminBuses` | Leader | Read by a current admin only (through the root) |
| RTDB | `liveRouteCatalog/values` | Leader | Read, signed in |
| RTDB | `clientProjectionStatus/public` | Leader | Read, signed in |
| RTDB | `_userAuthorization/{uid}` | Backend | None (read by rules) |
| RTDB | `driverRouteAssignments/{driverId}` | Backend | None |
| RTDB | `_deviceRateLimits/{deviceId}`, `_deviceCredentialVersions/{deviceId}` | Backend | None |
| RTDB | `_health`, legacy `users`, legacy `messages` | None | None |
| Firestore | `users`, `routes`, `buses`, `drivers`, `settings` | Backend | Read (Section 4) |
| Firestore | `ride_sessions` and subcollections | Backend | Session read by a current admin or the assigned driver; `messages` also read by members (Section 4.7) |
| Firestore | `bus_locations`, `completed_trips` | Leader | Read by a current admin |
| Firestore | `feedbacks`, `feedbackCooldowns` | Browser | Create and read under rules (Section 4.10) |
| Firestore | Every collection in Section 5 | Backend | None |

### 2.6 Database instances and rule deployment

Eki reads and writes one RTDB instance and the default Firestore database in each Firebase project. `firebase.json` declares `database.rules.json` under the deploy target `rtdb`, so the rules reach only the instance that `.firebaserc` maps to that target; for the project `bustrack-be165` the target is the instance `bustrack-be165-asia-rtdb` in `asia-southeast1` (`deploy/cloud-run/staging.service.yaml:61`). The project also holds its default instance `bustrack-be165-default-rtdb` in `us-central1`, which Eki does not use ([RTDB region decision](../design/RTDB_REGION_LATENCY_DECISION.md)). The deploy workflow (`.github/workflows/deploy.yml`) releases the RTDB rules through the deploy filter `database:rtdb`, and stops before any release when `.firebaserc` maps no instance to the target for the project (`scripts/verify-rtdb-deploy-target.mjs`). `firestore.rules` and `firestore.indexes.json` apply to the default Firestore database. The backend (`FIREBASE_DATABASE_URL`) and the web app (`NEXT_PUBLIC_FIREBASE_DATABASE_URL`) must name the same RTDB instance. `npm run verify:rtdb-instance` checks this and, when `RTDB_EXPECTED_REGION` is set, checks the instance region against it; the deploy jobs pass `--require-region`, which makes that variable mandatory (`scripts/rtdb-instance-config.mjs:35`). Store regions are listed in the [architecture description](../design/ARCHITECTURE.md#51-environments).

## 3. Realtime Database

The rules deny every path not granted in `database.rules.json` (`database.rules.json:3`) [1].

### 3.1 `activeBuses/{busId}_{routeId}`

The authoritative live node for one device assignment. Telemetry ingestion creates it as device presence; ride fields appear only when a ride starts.

| Item | Value |
|---|---|
| Writers | Telemetry ingestion (`backend/src/services/deviceTelemetryService.ts:989`), matching and rerouting (`backend/src/services/telemetryRouteService.ts`), ride start and stop (`backend/src/services/rideSessionStart.ts`, `backend/src/routes/shifts.ts`), and on the leader the trip-state engine and stale sweep (`backend/src/services/tripStateEngine.ts`, `backend/src/services/staleBusSweeper.ts`). Every write is a transaction on the node. |
| Readers | Backend only. Browsers read the projection in Section 3.3. |
| Client rule | Read and write denied (`database.rules.json:5`) |
| Indexes | `routeId`, `busId`, `timestamp` (`database.rules.json:8`) |
| Retention | The stale sweep removes a node silent for longer than `BUS_STALE_MS` (default 300 s) unless it carries an active ride, which it marks offline instead (`staleBusSweeper.ts:43`). |

**Telemetry fields**, written on every accepted fix:

| Field | Type | Meaning |
|---|---|---|
| `busId`, `routeId`, `deviceId` | string | Registry assignment of the authenticated device |
| `assignmentRevision` | integer | Device assignment revision. `retiredAssignmentRevision` marks a retired assignment so that late requests cannot revive it |
| `lat`, `lng` | number | Accepted position; the previous position when the fix was held as implausible |
| `speed` | number | km/h, 0 to 200; 0 for a held fix |
| `heading` | number | Degrees, 0 to less than 360 |
| `gpsHdop` | number or null | Receiver HDOP, 0 to 99; null for the previous sequenced schema |
| `motionState` | `moving`, `stopped`, `uncertain` | `uncertain` for a GNSS-loss packet or a held fix |
| `timestamp` | epoch ms | Fix capture time, clamped to server time |
| `deviceTimestamp` | epoch ms, optional | Raw capture time while `timestamp` is clamped; ordering only |
| `seq`, `deviceSentAt` | integer, epoch ms | Firmware sequence and send time |
| `backendReceivedAt` | epoch ms | Server receipt time; browsers measure freshness from it |
| `receivedAt` | RTDB server time | Commit time |
| `rawLocation` | object | `{lat, lng, speed, heading, gpsHdop, motionState, seq, sampledAt}` of the fix as received |
| `plausibilityAnchor` | object | `{lat, lng, speed, gpsHdop, timestamp, provisionalSince?}` of the last physically accepted fix. `provisionalSince` is the sample time at which an anchor was accepted unchecked (a new node, or after more than 5 min). It is kept until an ordinary plausible fix more than 60 s later confirms the anchor |
| `plausibilityReacquisition` | object, optional | `{count, startedAt}` while a reacquisition is being corroborated |
| `deviceState` | `online`, `offline` | `offline` after the stale sweep or when the device's assignment is retired; completing a ride leaves it to telemetry |
| `signalState` | `connected`, `gnss_lost`, `lost` | Only the stale sweep sets `lost` |

**Lifecycle fields**, written by ride start, the trip-state engine and the stop and delay endpoints:

| Field | Type | Meaning |
|---|---|---|
| `status` | `active`, `offline` | Ride ownership of the node, not hardware power; a new node starts `offline` |
| `sessionId`, `driverId` | string | Current ride and driver |
| `tripState` | `pre_departure`, `in_service`, `completed` | Live trip state |
| `direction` | `forward`, `reverse`, null | Ride direction; null while pending |
| `directionState` | `pending`, `resolved` | Direction resolution state |
| `directionEndpointVersion` | string | Endpoint snapshot used for the direction |
| `directionResolutionSource` | `endpoint_fix`, `departure_trajectory`, `route_travel` | How a pending direction was resolved; removed with the other ride fields when a completed node is returned to device presence |
| `directionResolvedAt` | RTDB server time | Resolution time |
| `directionFirestoreSynced` | boolean | `false` while a telemetry-resolved direction still has to be written to the session |
| `pendingDeparture` | object or null | `{context, samples[]}` departure evidence, at most 8 samples |
| `originStopId`, `destinationStopId` | string | Endpoints in travel order |
| `currentStopIndex` | integer | Next expected stop; the terminal once completed |
| `hasDepartedOrigin` | boolean | Origin left |
| `terminalArrival` | object or null | `{startedAt, lastSampledAt}` terminal arrival evidence |
| `gnssGap` | object or null | `{sessionId, since, until?, hiddenThrough?}` open GNSS gap; `until` is the sample time from which telemetry has been continuous again, and `hiddenThrough` the highest stop index the outage could have hidden |
| `atStop` | object or null | `{sessionId, index}` stop the bus is at now; published as `atStopIndex` |
| `outage` | object | `{sessionId, since, until}` the last pause of more than 60 s between this ride's fixes, written by ingest, so an engine that starts with the first fix after it knows when it began |
| `turnedBack` | object or null | `{sessionId, at}` route processing proved that the bus drives against this ride's direction; the trip engine completes the ride on it |
| `unobservedStops` | object or null | `{sessionId, indices}` stops credited `skipped_gnss_gap` or `passed_unobserved`; published as `unobservedStopIndices` |
| `delayMinutes`, `delayUpdatedAt` | integer, epoch ms | Driver delay of 0 to 1440 min and its monotonic revision |
| `completedAt`, `terminalArrivalConfirmedAt` | epoch ms | Completion time |
| `lastCompletedSessionId`, `lastCompletedAt`, `lastCompletedRouteId` | string, epoch ms, string | Last natural completion, kept through an automatic turnaround |
| `turnaroundEligibleAt`, `turnaroundSampledAt` | epoch ms | Earliest return arming time and the minimum fix time for it |
| `turnaroundClaimId`, `turnaroundClaimedAt` | string, epoch ms | Cross-replica turnaround claim; stale after 60 s |
| `automaticTurnaround`, `previousSessionId` | boolean, string | Set on an automatically armed return ride |
| `adminOnlyReturn` | boolean | The automatic return after a ride (#662): the reverse ride a turnaround arms after a forward ride, or that automatic service starts at the last stop or on the way back, unless the route sets `returnTripPassengerVisible: true`. Published to admins only (`adminBuses`, Section 3.3), never boardable. Kept while the completed return waits to turn around; the next forward ride is never admin-only |
| `serviceSetupPending` | boolean | Automatic start is still writing its projections |
| `automaticServicePaused` | boolean | Set by End ride early; released automatically when the bus reports from within 100 m of the first stop (`automaticPauseReason`, `automaticPauseDeparted`, `automaticPausedAt` track this) |
| `automaticServiceState` | `assignment_required`, `paused`, `awaiting_return`, `setup_pending`, null | Why automatic start is blocked |
| `lifecycleUpdatedAt` | epoch ms | Last lifecycle change. The trip-state engine writes the backend clock (completion cleanup, automatic return, return window passed); other writers use RTDB server time. A server-time placeholder in a node that telemetry transactions copy back can return as the SDK's earlier estimate |
| `_workerGeneration` | integer | Lease generation of the last leader write; a lower generation cannot overwrite it |

**Route context fields**, written by matching and rerouting and cleared together when the ride, direction or geometry changes (`backend/src/lib/liveRouteContext.ts:1`):

| Field | Type | Meaning |
|---|---|---|
| `activeRouteId` | string | `{routeId}:configured:{direction}` or `{routeId}:reroute:{routeVersion}` |
| `routeVersion` | integer | Matching context version |
| `routeSource` | `configured`, `dynamic-reroute` | Geometry source |
| `routeDirection`, `routeSessionId`, `routeGeometryVersion` | string, string, integer | Context the match belongs to; `routeSessionId` is `device-only` without a ride |
| `routeState` | `ON_ROUTE`, `POSSIBLE_OFF_ROUTE`, `OFF_ROUTE`, `REROUTING`, `ON_NEW_ROUTE` | Route adherence |
| `offRouteSampleCount` | integer | Deviation count, 0 to 2 |
| `matchedLocation` | object or null | `{lat, lng, segmentIndex, segmentFraction, alongRouteDistanceM, distanceToRouteM, headingDifference, matchConfidence, seq, sampledAt, routeVersion, speed, uncertain?}`. `speed` (km/h) is not public. `uncertain: true` marks a match made from a GNSS-loss fix: it is displayed but never becomes `routeMatchAnchor` (`backend/src/services/telemetryRouteService.ts:791-795`) |
| `routeMatchAnchor` | object or null | Same shape: the last confident match of a reliable fix, used as the progress anchor |
| `routeMatchHistory` | array | Up to 4 `{lat, lng, seq, sampledAt}` for the trajectory heading |
| `matchConfidence`, `distanceToActiveRoute` | number | Latest confidence (0 to 1) and distance to the path in metres |
| `mapMatchSeq`, `mapMatchSampledAt`, `mapMatchUpdatedAt` | integer, epoch ms, RTDB server time | Fix identity of the last matching pass |
| `rerouteRequestId`, `lastRerouteAttemptAt`, `rerouteError`, `rerouteCompletedAt`, `rerouteFailedAt` | string, epoch ms, string, epoch ms (backend clock), server time | Reroute request state |
| `rerouteRetry` | object or null | `{context, failures, nextAttemptAt}` backoff |
| `rerouteGuard` | object | `{sessionId, sessionCount, leg, legCount, notBefore, terminusReachedAt?}` success rate guard: reroutes claimed this session and leg, the earliest epoch ms of the next reroute, and the epoch ms at which the bus first reached the terminus with only the final stop left (kept for that session and leg only; while set, every reroute in the leg is held, issue #659). Not a route-context field, so a direction reset or an on-route fix does not clear it; a new session replaces it |
| `routeComputedAt`, `routeTrafficState` | epoch ms; `pending`, `current` or `fallback` | Provider route time and traffic data state |
| `departureRoute` | object or null | `{context, phase, state, requestId, attempts, nextAttemptAt, computedAt}` departure route request |

`rtdbCommittedAt` and `activeRoutePolyline` are retired fields; ingestion deletes them when present.

### 3.2 `activeRouteGeometry/{busId}_{routeId}/{routeVersion}`

Reroute polylines, written once per version so that the live node never carries a polyline.

| Field | Type | Meaning |
|---|---|---|
| `polyline` | string | Encoded polyline in travel order, at most 500,000 characters |
| `routeId`, `direction`, `sessionId` | string | Owning route, direction and ride |
| `source` | `dynamic-reroute` | Marker |
| `routeVersion` | integer | Version, equal to the key |
| `firstStopIndex` | integer | First stop the geometry covers, at least 1. It can be ahead of the node's `currentStopIndex` when the reroute left out stops the bus had already passed (issue #659); readers must not give those stops a position on this geometry |
| `computedAt`, `createdAt` | epoch ms, RTDB server time | Provider and write times |

| Item | Value |
|---|---|
| Writer | Backend reroute and departure-route activation (`telemetryRouteService.ts:1011`) |
| Readers | Backend matcher; passenger map when `routeSource` is `dynamic-reroute` (`frontend/src/hooks/useDynamicRouteGeometries.ts`, `frontend/src/lib/activeRouteGeometry.ts:73`). The admin Live Ops map draws no route lines and does not read this path |
| Client rule | Read, signed in (`database.rules.json:13`) |
| Retention | The leader's retention sweep always keeps the node's current `routeVersion` and deletes any other version once a sweep has seen it unreferenced for `GEOMETRY_UNREFERENCED_RETENTION_HOURS` (default 24 h), whatever its `createdAt` (`backend/src/services/rtdbRetention.ts:3-33`, `rtdbRetention.ts:121-127`, `rtdbRetention.ts:152`). A superseded version is normally gone 24 to 48 h after it stops being current; with lazy worker start, add the time to the next worker start. See [RTDB retention](../operations/RTDB_RETENTION.md). |

Configured geometry is never stored here; it comes from `routes/{routeId}`.

### 3.3 `publicRouteBuses/route:{routeId}`

The browser-readable projection of live nodes, materialized by the leader (`backend/src/services/liveBusProjection.ts:120`, writes in `backend/src/services/liveBusProjectionWriter.ts:68`). The leader claims a route once with a transaction on the whole node, then publishes each change to one bus as a multi-path update of only the changed fields, with `null` for a removed field or bus. The security rules accept that update only from the leader's rules-bound writer identity, with the stored `_workerGeneration` and the next `revision` ([live projection leaf writes](../testing/LIVE_PROJECTION_LEAF_WRITES_2026_11_21.md)).

| Field | Type | Meaning |
|---|---|---|
| `buses/node:{busId}_{routeId}` | object | Public view of one live node (below) |
| `adminBuses/node:{busId}_{routeId}` | object | The admin-only return after a ride (#662): the same view plus `adminOnlyReturn: true`, in the same format. Only a current admin can read it. A bus is listed under `buses` or `adminBuses`, never both: the publication that moves it removes it from the other child in the same update. `liveRouteCatalog` counts `buses` only |
| `revision` | integer | Increments on every publication that changes the route. A leaf update must carry the stored value plus 1 |
| `_workerGeneration` | integer | Generation of the leader that last claimed the route. A leaf update must carry the same value |

The public view (`liveBusProjection.ts:61`) contains only `busId`, `routeId`, `driverId`, `sessionId`, `lat`, `lng`, `speed`, `heading`, `timestamp`, `seq`, `deviceSentAt`, `backendReceivedAt`, `receivedAt`, `status`, `deviceState`, `signalState`, `motionState`, `tripState`, `currentStopIndex`, `delayMinutes`, `direction`, `directionState`, `originStopId`, `destinationStopId`, `automaticServicePaused`, `automaticServiceState`, `activeRouteId`, `routeVersion`, `routeSource`, `routeState`, `routeDirection`, `routeGeometryVersion`, `routeComputedAt`, `routeTrafficState`, `mapMatchSeq`, `mapMatchSampledAt`, `mapMatchUpdatedAt`, `matchConfidence` and `distanceToActiveRoute`, plus:

| Field | Condition |
|---|---|
| `rawLocation` | Subset `{lat, lng, speed, heading, gpsHdop, motionState, seq, sampledAt}` |
| `matchedLocation` | Subset without `speed` and `uncertain` |
| `lastCompletedSessionId`, `lastCompletedAt`, `lastCompletedRouteId` | All three valid |
| `automaticTurnaround`, `previousSessionId` | Automatic return ride |
| `atStopIndex` | `atStop.sessionId` equals `sessionId` |
| `unobservedStopIndices` | `unobservedStops.sessionId` equals `sessionId`; sorted, indices below 500 |

A node with `retiredAssignmentRevision`, or with an invalid `busId` or `routeId`, is not published. A node with `adminOnlyReturn: true` is published under `adminBuses` (`projectLiveBus`, `liveBusProjection.ts:46`), so passengers and `GET /api/buses` never see it.

| Item | Value |
|---|---|
| Readers | Passenger map (one route's `buses`), and admin Live Ops and fleet management (whole root, `buses` and `adminBuses`, the latter marked `adminOnlyReturn: true` by `frontend/src/lib/fleetRouteBuses.ts`) (`frontend/src/lib/liveBusStore.ts:17`, `frontend/src/lib/createLiveBusStore.ts:182`) |
| Client rule | `buses` read, signed in; root read, current admin (`database.rules.json:17`). `adminBuses` has no read grant of its own, so only the root's admin read reaches it. No client write. The backend's projection writer (`auth.uid` `eki:live-projection-writer`, set by an Admin SDK auth override) may update a route node under the generation and revision conditions above; every bus it writes, under `buses` or `adminBuses`, keeps string `busId` and `routeId` values that match its keys, `route:{routeId}` and `node:{busId}_{routeId}`; a route node may hold only `buses`, `adminBuses`, `revision` and `_workerGeneration` (numbers for the two counters), and any other child is refused; removing a bus or one of its other fields is allowed (`database.rules.json:20-40`) |
| Retention | Follows `activeBuses`: an entry is removed when its source node is removed. The node of a route deleted in Firestore is removed with its catalog entries (Section 3.4) |


**Packed fix leaf `f`.** With `LIVE_PROJECTION_PUBLIC_FORMAT=dual` or `packed` (default `full`), a bus also carries `f`, one string holding the fast-changing fields of the latest fix: `lat`, `lng`, `speed`, `heading`, `timestamp`, `seq`, the stamps `deviceSentAt`, `backendReceivedAt` and `receivedAt` (as offsets from `timestamp`), `mapMatchSeq`, `mapMatchSampledAt`, `mapMatchUpdatedAt`, `matchConfidence`, `distanceToActiveRoute`, `rawLocation` and `matchedLocation`. It starts with the format version (`2;`), keeps coordinates at 6 decimals and is at most 256 characters; `database.rules.json` rejects a longer or non-string `f`. In `packed` the fields it holds are not written as leaves: the bus keeps `busId` and `routeId` (which the rules check) and the slow fields (status, trip state, stop index, route context, `atStopIndex`, `unobservedStopIndices`, `lastCompleted*`) as ordinary leaves written only when they change. A fix that cannot be packed exactly is published in the full shape. The browser's shared live-bus store decodes `f` back into the full record for passengers and admin Live Ops (`frontend/src/lib/packedBusFix.ts`); the format is defined in `backend/src/lib/packedBusFix.ts`. With `LIVE_PROJECTION_GATE_MS` above 0 the leader holds a raw-telemetry publication for the route match of the same fix when the app would hold the marker anyway, so a fix publishes once; see [configuration](../CONFIGURATION.md).
### 3.4 `liveRouteCatalog`

| Field | Type | Meaning |
|---|---|---|
| `values/route:{routeId}` | object | `{active, available, freshestAt, activeReceipts[], availableReceipts[], inServiceReceipts[]}`. Receipts are floored to 30 s; an online bus counts while its receipt is at most 90 s old (`liveBusProjection.ts:117-152`, `routeAvailability`). A paused bus, carrying `automaticServicePaused` or `automaticServiceState: "paused"`, is not counted. `inServiceReceipts` holds the last fix of each unpaused ride in service, reporting or silent, for up to 90 min, so the app can say when a silent bus was last seen; it does not affect the counts. A fix received more than 10 s after its sample is dated by the sample, as on the app's map |
| `revisions/route:{routeId}`, `generations/route:{routeId}` | integer | Private publication lineage |
| `_workerGeneration` | integer | Publisher generation |

Writer: leader. Reader: the passenger route list (`frontend/src/hooks/useLiveRouteCatalog.ts:49`). Client rule: `values` read, signed in (`database.rules.json:24`).

Retention: the leader prunes routes deleted in Firestore, 5 minutes after it starts and then hourly (`backend/src/services/routeCatalogPrune.ts`). A `route:{routeId}` key in `values`, `revisions` or `generations` whose `routes/{routeId}` document no longer exists, with no `activeBuses` node naming the route and no bus in `publicRouteBuses/route:{routeId}/buses`, loses its three entries and its `publicRouteBuses` node. Both writes are fenced worker transactions, and each route is pruned in the same queue as its publications. A recovery pass never works on a route while that route is being pruned, and the leader remembers the routes it pruned: a pass that listed one before the prune skips it, rather than restoring its node and catalog entry, until a bus on that route registers it again. Recovery does not wait for publications, so a bus that keeps updating does not hold up readiness. A run costs one catalog read and one Firestore read per catalog route; a deleted route adds one indexed `activeBuses` query and two transactions.

### 3.5 `clientProjectionStatus/public`

`{schemaVersion: 1 or 2, ready: boolean}`. Version 1 is the full bus record; version 2 is published only when `LIVE_PROJECTION_PUBLIC_FORMAT=packed` and means every bus carries its fast fields in the packed leaf `f` (Section 3.3). The browser accepts both. The leader sets `ready` once the startup backfill of the public projection has settled. Browsers treat a missing, incompatible or not-ready status as "live updates unavailable", not as an empty fleet (`frontend/src/hooks/useLiveRouteCatalog.ts:41`). Client rule: `public` read, signed in (`database.rules.json:28`).

### 3.6 Backend-only paths

| Path | Fields | Writer and readers | Retention |
|---|---|---|---|
| `_userAuthorization/{uid}` | `version`, `role` (`passenger`, `driver`, `admin`, `blocked`), `driverId`, `assignedBusId` | Written by `publishUserAuthorization` together with the Firestore copy (`backend/src/services/userAuthorization.ts:44`). Read by the `publicRouteBuses` root rule and by `authorizationIsCurrent`. Role sync writes it for every profile, passengers included | Deleted with a passenger account (`privacyDeletionWorker.ts:73`); kept for operators and administrators |
| `driverRouteAssignments/{driverId}` | `{ {busId}: { {routeId}: true } }` | Written and removed by fleet management and role sync (`backend/src/routes/fleet.ts:127`, `backend/src/syncRoleClaims.ts:82`); read only by fleet reconciliation | Removed on unassignment |
| `_deviceRateLimits/{deviceId}` | `{startedAt, count}`, a fixed one-minute window | Distributed device rate limiter (`deviceTelemetryService.ts:697`) | Overwritten each window |
| `_deviceCredentialVersions/{deviceId}` | `{nonce, updatedAt}` | Written on device disable, reassignment or provisioning; every replica listens and evicts its credential cache (`deviceTelemetryService.ts:398`, `deviceTelemetryService.ts:1281`) | Kept |
| `_health` | None | Read on every 30 s health probe to open the connection (`backend/src/lib/healthState.ts:7`) | Not applicable |
| `users`, `messages` | Legacy trees | No writer or reader | Deleted by the retention sweep after 180 days without activity when `LEGACY_RTDB_RETIRED=true` (`rtdbRetention.ts:142`) |

Clients cannot read or write any of these paths, by explicit rule or through the root rule (`database.rules.json:33`).

## 4. Firestore collections readable by browsers

Every collection not matched by a rule falls through to the catch-all deny (`firestore.rules:303`).

### 4.1 `users/{uid}`

| Field | Type | Meaning |
|---|---|---|
| `uid` | string | Firebase Auth UID |
| `email` | string, at most 320 | Account email |
| `displayName` | string, at most 100 | Display name |
| `photoURL` | string, at most 2048 | Avatar URL |
| `role` | `passenger`, `driver`, `admin` | Role mirror; rules require it to match the token and `_userAuthorization` |
| `createdAt` | Timestamp | Creation time |

Writer: `POST /api/users/bootstrap` creates a missing profile as `passenger` (`backend/src/routes/users.ts:94`); fleet management and role sync change `role`. Readers: the owner and the rules (`hasCurrentRole`, feedback name check). Client rule: owner read, no writes (`firestore.rules:76`). Retention: removed by passenger account deletion.

### 4.2 `routes/{routeId}`

| Field | Type | Meaning |
|---|---|---|
| `id`, `name`, `color` | string | ID, display name (at most 100) and color |
| `stops[]` | `{id, name, shortName, lat, lng}` | 2 to 100 stops in forward order (`backend/src/routes/polyline.ts:106`) |
| `waypoints[]` | `{lat, lng}` | Control points used to compute geometry |
| `polyline`, `forwardPolyline`, `reversePolyline` | encoded string | `polyline` equals `forwardPolyline`; each direction is routed separately |
| `distanceMeters`, `forwardDistanceMeters`, `reverseDistanceMeters` | number | Provider distances |
| `duration`, `forwardDuration`, `reverseDuration` | string | Provider durations such as `1200s` |
| `configVersion` | integer | Increments on every save |
| `returnTripPassengerVisible` | boolean | Optional. `true` on a morning pickup route keeps the automatic return after a ride passenger-visible; absent or `false` makes it admin-only. Set in the route editor; a save that omits it keeps the stored value |
| `geometryVersion` | integer | Increments only when route-shaping inputs change |
| `geometrySignature` | SHA-256 hex | Signature of the ordered coordinates and routing contract |
| `updatedAt` | Timestamp | Save time |

Writer: the admin route save, in one transaction with `_route_save_operations` and an active-ride check (`backend/src/routes/polyline.ts:700`); `npm run seed`. Readers: every signed-in browser, the matcher route catalog, the trip-state engine and the plan endpoint. Client rule: read, signed in (`firestore.rules:87`). Retention: deleted only by an administrator; deletion is refused while a ride uses the route.

### 4.3 `buses/{busId}`

Fields: `id`, `name` (at most 100), `assignedRoutes` (string array, at most 50) and optional `routeSchedule` (at most 12 `{routeId, start, end}` windows in `SERVICE_TIME_ZONE`, `HH:mm`, sorted by start, non-overlapping, each on an assigned route; an empty list on save removes it, and a save without the field keeps it). A tracker reporting inside a window for another of the bus's routes is moved to that route before its fix is stored (`backend/src/services/scheduledRouteSwitch.ts`). A legacy `assignedRouteId` is read and removed on save. Optional `active` and `automaticServiceEnabled` flags are read by automatic start (`backend/src/services/automaticServiceAdmission.ts:103`) but no endpoint writes them. Writer: admin fleet endpoints (`fleet.ts:307`). Client rule: read, signed in (`firestore.rules:104`). Retention: admin deletion.

### 4.4 `drivers/{driverId}`

Fields: `id`, `name`, `authUid` and `assignedBusId` (string or null). The browser type also reads an optional `photoUrl` (`frontend/src/hooks/useDrivers.ts:15`) that the backend never writes. Optional `enabled` and `active` flags gate automatic start. Writer: admin fleet endpoints, which also update Auth claims, `_userAuthorization` and `driverRouteAssignments` (`fleet.ts:517`). Client rule: read by a current admin, or by a current driver for their own record (`firestore.rules:150`). Retention: admin deletion.

### 4.5 `settings/global`

Fields: `serviceStartTime` (at most 64), `noBusesMessage` (at most 200), `noBusesSubMessage` (at most 300), `announcementText` (at most 500), `announcementActive` (boolean), `updatedAt` (Timestamp) and `updatedBy` (UID) (`backend/src/routes/settings.ts:20`). Writer: `PATCH /api/v2/settings/global`, which the administrator **Settings** tab calls with only the changed fields, and the legacy `PUT /api/settings`. Both reject unknown keys and blank text other than `announcementText`, and merge the validated fields into the document (`settings.ts:42`). Client rule: read, signed in (`firestore.rules:293`). Browsers apply defaults for fields that are missing or of the wrong type (`frontend/src/hooks/useSettings.ts:27`). The Settings tab accepts a changed `serviceStartTime` only as a clock time such as `6:30 am` or `18:30` and shows the error as the administrator types (`validateServiceStartTime` in `frontend/src/lib/adminValidation.ts`). It applies this check only to a changed value, so a stored value that is not a clock time does not block saving other fields. Every save also checks the whole draft for blank and over-length values.

### 4.6 `settings/passengerRoutes`

The routes that an administrator publishes in the passenger **Routes** tab, with a time for each stop. The document holds only the approvals and the times; route names, stops and stop order always come from `routes/{routeId}`.

| Field | Type | Meaning |
|---|---|---|
| `routes[]` | `{routeId, stopTimes}`, at most 50 | Approved routes in passenger display order; each `routeId` is a `routes/{routeId}` document ID and appears once |
| `routes[].stopTimes` | map of stop ID to `"HH:mm"` | 24-hour time for each stop of the route (`^([01]\d\|2[0-3]):[0-5]\d$`). The backend writes the keys in the route's stop order; readers take the stop order from `routes/{routeId}`, not from the map |
| `updatedAt` | Timestamp | Last save |
| `updatedBy` | string | UID of the administrator who saved |

Writer: only `PUT /api/v2/settings/passenger-routes` ([API reference](../../backend/API.md)). The backend reads every referenced route in one `getAll`, requires each route to exist and each `stopTimes` to hold exactly the route's current stop IDs with valid times, rebuilds the record from the validated values and writes it as a full replacement, never a merge (`backend/src/routes/settings.ts:185`, `settings.ts:229`). An empty `routes` array unpublishes every route. The 16 KiB request limit allows roughly 450 stop times in total with generated stop IDs. The administrator **Settings** tab takes each stop time as typed text and converts entries such as `830`, `8.30` or `9:45 pm` to `HH:mm` before it saves; it does not save while any stop of a selected route has no valid time (`frontend/src/components/admin/PassengerRoutesSettings.tsx:49`, `PassengerRoutesSettings.tsx:215`).

Readers: every signed-in browser, through a listener (`frontend/src/hooks/usePassengerRouteConfig.ts:47`). The passenger **Routes** tab shows each stored time in 12-hour form, for example `07:05` as `7:05 am` (`frontend/src/lib/passengerRouteSchedule.ts:96`). Client rule: read, signed in; every client write denied (`firestore.rules:293`).

A later route edit or deletion does not update this document, so browsers treat it as untrusted input (`frontend/src/lib/passengerRouteSchedule.ts`). They drop malformed and duplicate entries, skip approved routes whose route document no longer exists, ignore times for deleted stops, and show "Time not set" for a stop without a valid time, for example a stop added after the last save. A route that is not in `routes[]` is never shown to passengers, and a missing document publishes nothing. The administrator settings tab removes stale entries on the next save. Retention: replaced by each save; the backend never deletes it.

### 4.7 `ride_sessions/{sessionId}`

The durable record of one ride.

| Field | Type | Meaning |
|---|---|---|
| `id`, `busId`, `routeId`, `driverId` | string | Identity and assignment |
| `status` | `pending`, `armed`, `active`, `completed`, `interrupted`, `failed` | Durable status ([tracking algorithms](../design/TRACKING_ALGORITHMS.md#61-states)) |
| `direction` | `forward`, `reverse`, null | Ride direction |
| `directionState`, `directionEndpointVersion`, `directionResolvedAt`, `directionResolutionSource` | string, string, Timestamp, string | Direction resolution. `directionResolutionSource` is copied from the live node only by the write that gives a session its first direction, so a session started with a direction never gets a source |
| `originStopId`, `destinationStopId` | string | Endpoints in travel order |
| `armedAt`, `startTime`, `endTime` | epoch ms | Creation, service start and terminal time |
| `activatedAt`, `updatedAt` | Timestamp | Activation and last update |
| `passengers.{uid}` | `{userId, userName, boardingStopId, alightingStopId, joinedAt}` | Passenger manifest entry; at most 1,000 entries |
| `passengerIds` | string array | UIDs in the manifest |
| `stopsReached.{index}` | `{stopIndex, stopId, stopName, timestamp, evidence?}` | Progress evidence. `evidence` is `gnss_progress`, `recovered_checkpoint`, `skipped_gnss_gap` or `passed_unobserved` (`backend/src/services/rideProgressHistory.ts:47`) |
| `firstKnownLocation`, `lastKnownLocation` | `{lat, lng, sampledAt, seq, receivedAt}` | First and last raw fixes of the ride |
| `firstTelemetryAt`, `lastSignalLostAt` | epoch ms | First fix time and last signal loss |
| `connectionEvents.lost_{sampledAt}_{seq}` | `{type: signal_lost, observedAt, location}` | Signal loss events, one per fix. A replay of a recorded fix (engine restart, node removal) keeps its `observedAt` and `lastSignalLostAt` |
| `terminalArrivalConfirmedAt` | epoch ms | Completion confirmation |
| `interruptionReason`, `interruptedBy`, `reconciledAt` | string, UID, Timestamp | `manual_end_early`, `abandoned_session_timeout` or `route_schedule_switch` (a ride still open, departed or not, when its bus's next route window began) |
| `completionReason`, `lastProgressAt`, `noProgressHours` | string, epoch ms, number | `completionReason` is `turned_back` for a ride that ended because its bus was driving back, without the two other fields; its last stop is not recorded as reached. Otherwise set only when the worker completed an `active` ride that reached no stop for `RIDE_NO_PROGRESS_HOURS`: `no_progress_timeout`, the time of its last stop record (also its `endTime`) and the threshold in hours. The bus did not reach its terminus; History says so (`backend/src/services/abandonedRideReconciler.ts`) |
| `failureReason` | string | `shift_conflict` |
| `automaticTurnaround`, `previousSessionId`, `directionFirestoreSynced` | boolean, string, boolean | Automatic return ride |
| `adminOnlyReturn` | boolean | The automatic return after a ride (#662, Section 3.1): never boardable; History labels it `Return trip (admin only)` |
| `boardingCode`, `boardingCodeIssuedAt` | 8-character string, Timestamp | Issued by the legacy boarding code endpoint, `POST /api/sessions/{sessionId}/boarding-code` or `POST /api/v2/ride-sessions/{sessionId}/boarding-code`, which the Eki web app does not call. Boarding does not check it (`backend/src/routes/sessions.ts:186`) |
| `path` | legacy | Declared in the admin history type only; no code writes or reads it |

| Item | Value |
|---|---|
| Writers | Ride start (`rideSessionStart.ts`), boarding (`sessions.ts:325`), trip-state engine progress and completion (`tripStateEngine.ts:989-998`, `tripStateEngine.ts:1418-1427`), stop endpoint (`shifts.ts:354`), abandoned-ride reconciler |
| Readers | Admin Ride History (`frontend/src/components/admin/RideHistoryPanel.tsx:206`, ordered by `armedAt` and by `startTime`) and feedback rules. The client rule also admits the assigned current driver, but no browser screen reads the document as a driver |
| Client rule | Read by a current admin or the assigned current driver; no writes (`firestore.rules:111`) |
| Retention | Terminal sessions are deleted recursively 180 days after `endTime` (`RIDE_SESSION_RETENTION_DAYS`) and on admin history deletion (Section 7) |

**Subcollections:**

| Path | Fields | Writer | Client rule |
|---|---|---|---|
| `messages/{id}` | `text` (1 to 500), `from` (`admin`, `driver`, `passenger`; `admin` only for a current admin), `senderName`, `senderId`, `requestHash`, `moderated`, `moderationVersion`, `timestamp`. The ID is a hash of the UID and the client `requestId`, so a retry finds the same message | `POST /api/sessions/{sessionId}/messages` (`sessions.ts:494`) | Read by a session operator, or a manifest member with a profile (`firestore.rules:124`) |
| `archivedMessages/{id}` | Copy of a cleared message | Admin message clear (`shifts.ts:435`) | Read by a session operator (`firestore.rules:135`) |
| `messageRateLimits/{uid}` | `userId`, `sentAt` (Timestamp array), `lastSentAt`. Limits: 60 per hour, 10 per minute, 3 s gap (`backend/src/services/chatRateLimit.ts:1`) | Message endpoint, in the same transaction as the message | Owner read, when also allowed to read the session (`firestore.rules:140`) |

Browsers use two queries on this collection (`frontend/src/lib/rideChatMessages.ts`, window sizes in `rideChatWindows.ts`): the chat panel reads the latest 200 messages while it is open, and the unread badge reads only the latest 10: for the whole ride a passenger has joined, and for each open ride while an administrator has Live Ops open (`frontend/src/hooks/useRideChatUnread.ts`). The two are separate listeners, so opening the chat reads up to 200 documents, and while it is open each new message is read by both.

### 4.8 `bus_locations/{busId}`

A per-bus lifecycle projection, written when lifecycle state changes rather than on every fix.

| Field | Type | Meaning |
|---|---|---|
| `sessionId`, `routeId`, `driverId` | string | Current or last ride |
| `status`, `deviceState`, `tripState`, `direction`, `motionState` | string | Lifecycle snapshot. After a ride ends `status` is `offline`; `deviceState` is `offline` too, except that a completed ride keeps the live node's device presence, so a tracker still reporting reads `online` |
| `lastSeen` | ISO string | Time of the projection write |
| `lastKnownLocation` | `{lat, lng, sampledAt, seq, receivedAt}` | Last raw fix; keeps an offline bus on the admin map |
| `automaticServicePaused` | boolean | Set by End ride early; cleared by a manual start |
| `automaticServiceEpoch` | integer | Automatic start generation; one automatic ride per epoch |
| `terminalJourney` | object | `{busId, routeId, driverId, sessionId, direction, directionEndpointVersion, completedAt, turnaroundEligibleAt, turnaroundSampledAt, consumedBy, currentStopIndex, hasDepartedOrigin, originStopId, destinationStopId, adminOnlyReturn}`, the completion checkpoint for the automatic return. A completed admin-only return rebuilt from it stays admin-only; a checkpoint without `adminOnlyReturn` is a passenger ride |

Writers: leader (`tripStateEngine.ts:636`, `tripStateEngine.ts:1443`), ride start and stop. Readers: admin Live Ops (`frontend/src/hooks/useBusLocations.ts:15`), the analytics endpoint and automatic start. Client rule: read by a current admin (`firestore.rules:94`). Retention: kept per bus.

### 4.9 `completed_trips/{sessionId}`

Fields: `busId`, `driverId`, `routeId`, `direction`, `originStopId`, `destinationStopId`, `completedAt` (ISO string), `automaticTurnaroundEligibleAt` (epoch ms), `stopCount`, `stopNames[]` (travel order) and `sessionId`. Writer: leader at completion (`tripStateEngine.ts:1398`). Readers: the analytics endpoint (forward and reverse counts) and history deletion. Client rule: read by a current admin (`firestore.rules:158`). Retention: 180 days after `completedAt` (`COMPLETED_TRIP_RETENTION_DAYS`), and with admin history deletion.

### 4.10 `feedbacks/{feedbackId}` and `feedbackCooldowns/{uid}`

Browsers write feedback directly to Firestore, creating both documents in one transaction (`frontend/src/lib/feedbackStore.ts:76`). The feedback ID is the SHA-256 hex of the UID and the client `requestId`.

| Collection | Fields | Client rule |
|---|---|---|
| `feedbacks` | `userId`, `userName` (`Passenger` or the profile `displayName`), `type` (`general`, `ride`), `sessionId`, `busId`, `driverId`, `rating` (1 to 5 or null), `comment` (at most 2000 characters and 200 words), `requestHash` (64 hex), `timestamp` (server time), `status` (`new`, `reviewed`, `resolved`), optional `reviewedAt` and `reviewedBy` | Create: signed in with a profile, exact field set, `status: new`; ride feedback only for a `completed` ride whose manifest contains the caller; cooldown ready. Get: the owner, a current admin, or any signed-in user for a missing ID. List and update: a current admin, changing only `status`, `reviewedAt` (request time) and `reviewedBy` (own UID). Delete: denied (`firestore.rules:202`) |
| `feedbackCooldowns` | `userId`, `feedbackId`, `lastSubmittedAt` | Owner read. Create or update only in the same commit as a new feedback document, at least 24 h after the previous one. Delete: denied (`firestore.rules:222`) |

Admins list the latest 200 feedback documents ordered by `timestamp` (`feedbackStore.ts:120`). The legacy feedback HTTP endpoints remain in the backend, but the browser does not call them. Retention: feedback is deleted 180 days after `timestamp` (`FEEDBACK_RETENTION_DAYS`); passenger account deletion removes the cooldown and keeps the feedback.

## 5. Firestore collections for the backend only

Clients cannot read or write any of these collections, by explicit rule or through the catch-all (`firestore.rules:303`).

| Collection | Fields | Writer and purpose | Retention |
|---|---|---|---|
| `devices/{deviceId}` | `deviceId`, `busId`, `routeId`, `enabled`, `assignmentRevision`, `secretHash` (salt and scrypt key in hex), `credentialRotatedAt`, `updatedAt`, optional `disabledAt`, `pendingAssignmentRetirement` and `scheduledRouteSwitchAt` (epoch ms of the last move to a scheduled route) | Provisioning script, admin device endpoints and the scheduled route switch on telemetry ingest (`backend/src/provisionDevice.ts:80`, `backend/src/routes/devices.ts:427`, `backend/src/services/scheduledRouteSwitch.ts`); one device per bus and route | Admin |
| `active_rides/{busId}_{routeId}` | `sessionId`, `busId`, `routeId`, `driverId`, `direction`, `originStopId`, `destinationStopId`, `status: active`, `tripState`, `currentStopIndex`, `hasDepartedOrigin`, `terminalArrival`, `gnssGapSince`, `hasTelemetry`, `lastRouteVersion`, `delayMinutes`, `delayUpdatedAt`, `updatedAt`; direction and turnaround fields (including `adminOnlyReturn`) on automatic rides | Ride start, the leader's progress checkpoint (`tripStateEngine.ts:1001`) and the delay endpoint. Recovery source after a restart; `currentStopIndex` never decreases. The leader skips the checkpoint when it replays an offline node whose fix differs from the server clock by more than 60 s, so `updatedAt` keeps the last real activity that the abandoned-ride reconciler reads (`tripStateEngine.ts:1259`) | Deleted at completion, early end or reconciliation |
| `_active_bus_locks/{busId}` | `busId`, `routeId`, `driverId`, `sessionId`, `direction`, optional `automaticTurnaround`, `adminOnlyReturn` and direction fields, `createdAt`, `updatedAt` | One non-terminal ride per bus; created in the ride-start transaction (`rideSessionStart.ts:420`) | Deleted with the ride's terminal state |
| `_ride_session_creation_keys/{hash}` | `driverId`, `busId`, `routeId`, `sessionId`, `createdAt` | Idempotency binding of a ride start; the ID is the SHA-256 of the principal scope and the `Idempotency-Key` (`rideSessionStart.ts:138`) | Kept; survives session deletion |
| `_userAuthorization/{uid}` | As RTDB Section 3.6 | `publishUserAuthorization`; read by rules (`firestore.rules:21`) | Deleted with a passenger account (`privacyDeletionWorker.ts:67`); kept for operators and administrators |
| `_worker_leases/trip-state-worker` | `ownerId`, `generation`, `renewedAt`, `expiresAt` | Worker coordinator. Release sets `ownerId: null` and an expired time and keeps `generation` (`backend/src/services/workerCoordinator.ts:109`) | Kept |
| `_reconciliation_cursors/{scan}` | `cursor`, `updatedAt`, for `abandoned-sessions`, `fleet-authorizations` and `privacy-deletions` | Paged scans; advanced in a lease-checked transaction | Kept |
| `_privacy_deletion_requests/{uid}` | `status`, `attempts`, `failures`, `nextAttemptAt`, `generation`, `executorId`, `deadlineAt`, `phase`, `requestedAt`, `updatedAt`, `targetCreatedAt`, error and recovery audit fields | Passenger deletion queue ([privacy deletion](../operations/PRIVACY_DELETION.md)) | Removed after a successful deletion |
| `_retention_deletion_jobs/{sessionId}` | `requestedAt` | Retry marker kept until a recursive ride deletion finishes (`backend/src/services/retentionSweeper.ts:37`) | Removed on completion |
| `_ride_history_deletion_jobs/{sessionId}` | `requestedAt` | Retry marker for admin history deletion | Removed on completion |
| `_route_save_operations/{saveId}` | `routeId`, `payloadHash`, `status` (`processing`, `succeeded`, `failed`), lease owner, attempts, result or error, timestamps | Idempotent route save, committed with the route | 90 days after `createdAt` |
| `_route_geometry_previews/{operationId}`, `_fleet_reconciliation_jobs/{operationId}` | Payload hash, admin UID, `status`, `executorId`, `generation`, `deadlineAt`, `phase`, redacted outcome, timestamps | Long-running admin operations keyed by `Idempotency-Key` (`backend/src/services/httpOperations.ts:124`; [operation resources](../api/OPERATION_RESOURCES.md)) | 90 days after `completedAt` |
| `_fleet_operations/{id}` | `method`, `path`, `adminUid`, `status`, `statusCode`, `createdAt`, `completedAt`, batch progress | Audit of fleet mutations (`fleet.ts:262`) | 90 days after `createdAt` |
| `_fleet_reconciliation_locks/singleton` | `owner`, `operationId`, `auditOperationId`, `privacyRequestId`, `executorId`, `createdAt` | Mutex for fleet and privacy Auth mutations (`backend/src/services/fleetMutationLock.ts:22`) | Deleted by its owner or by audited recovery |
| `_fleet_lock_recoveries/{id}` | Recovered owner, operation, executor, admin UID, `recoveredAt` | Audit of lock recovery | 90 days after `recoveredAt` |
| `_device_diagnostics/{deviceId}` | Device, bus and route IDs, `firmwareVersion`, uptime, `freeHeapBytes`, `rssiDbm`, counters, `fault`, security state, device time, `receivedAt` | Latest diagnostics report, replaced on each report; read through `GET /api/devices/{deviceId}/diagnostics` | Replaced |
| `_retention_state/daily_sweep` | `completedAt` (epoch ms) | Marker of the last fully successful retention sweep; the sweep skips while it is under 24 h old (`backend/src/services/retentionSweepMarker.ts`) | Overwritten by each successful sweep |
| `_rtdb_retention_inventory/{hash}` | `path`, `fingerprint`, `firstSeenAt` | First-seen record for undated legacy RTDB data and for each reroute geometry version, with a `referenced:` or `unreferenced:` fingerprint (`backend/src/services/firebaseRtdbRetention.ts:37`) | Removed with the RTDB entry or as an orphan |
| `_health` | None | Read with `limit(1)` every 30 s by the health probe (`backend/src/server.ts:233`) | Not applicable |
| `passenger_requests/{uid}` | `passengerId`, `busId`, `type`, `lat`, `lng`, `status`, `createdAt` | Legacy; nothing creates it. Admin `PATCH` and `DELETE /api/requests/{uid}` change or remove it (`backend/src/routes/requests.ts:33`), and passenger account deletion removes it (`privacyDeletionWorker.ts:67`) | Removed by those two paths |

## 6. Indexes

`firestore.indexes.json` defines one composite index and two collection-group field overrides. Single-field indexes are automatic [2].

| Collection | Scope | Fields | Used by |
|---|---|---|---|
| `ride_sessions` | Collection | `status` ascending, `endTime` ascending | Retention query `status in [completed, failed, interrupted]` and `endTime < cutoff`, ordered by `endTime` and document ID (`retentionSweeper.ts:106`) |

| Field override | Scope | Used by |
|---|---|---|
| `messageRateLimits.userId` ascending | Collection group | Passenger account deletion of rate-limit records (`backend/src/services/privacyDeletionWorker.ts:56`) |
| `messages.senderId` ascending | Collection group | No current query in `backend/src` or `frontend/src` |

The other queries (`feedbacks` by `timestamp`, `completed_trips` by `completedAt` or `sessionId`, operation collections by `createdAt`, `completedAt` or `recoveredAt`, `drivers` by `assignedBusId` or `authUid`, `devices` and `active_rides` by `busId`, `ride_sessions` by `armedAt` or `startTime`) use single-field indexes. Deployment is described in [Firestore index deployment](../operations/FIRESTORE_INDEX_DEPLOYMENT.md).

## 7. Retention and deletion

Retention periods, their settings and the deletions that people request are defined in [storage architecture](STORAGE_ARCHITECTURE.md#6-retention-and-deletion); each collection above states its own rule. The sweep is implemented in `backend/src/services/retentionSweeper.ts` (enablement at line 75, schedule at line 176, defaults at lines 98 to 101) and `rtdbRetention.ts:3`. A record is deleted when it is strictly older than the cutoff, and day values are capped at 36,500 (`retentionSweeper.ts:14`). Admin history deletion of an ongoing ride returns `409` (`backend/src/services/rideHistoryDeletion.ts`). Route and bus deletion is refused while an active ride or lock references it, checked in the same transaction as the mutation.

## 8. References

[1] Google, "Understand Firebase Realtime Database Security Rules," firebase.google.com/docs/database/security. Accessed: 2026-10-30.

[2] Google, "Index types in Cloud Firestore," firebase.google.com/docs/firestore/query-data/index-overview. Accessed: 2026-10-30.
