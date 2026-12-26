# Tracking Algorithms

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-ARC-004 | 5.14 | Current | 2026-12-26 |

## 1. Introduction

### 1.1 Purpose

This document specifies how Eki turns GNSS fixes from a bus into a matched map position, an off-route decision, ride progress, arrival times and a live or degraded status. It gives every threshold with the source line that defines it, so that a reviewer can check a behaviour against the code and a developer can change a value knowingly. It follows the design-description structure of IEEE 1016 [1]. Terms such as fix, HDOP, live record and arrival corridor are defined in the [glossary](../GLOSSARY.md).

### 1.2 Scope

The document covers the backend telemetry path (`backend/src/services`, `backend/src/lib`) and the browser logic that decides what a passenger or administrator sees (`frontend/src/lib`, `frontend/src/hooks`, `frontend/src/components`). Module structure, workers and leases are in the [low-level design](LOW_LEVEL_DESIGN.md). Field definitions are in the [Firebase data model](../data/FIREBASE_DATA_MODEL.md). Firmware capture and publishing rules are in [hardware telemetry](../hardware/HARDWARE_TELEMETRY.md).

### 1.3 Conventions

- Source references have the form `path:line`, relative to the repository root.
- A **fix** is one GNSS sample sent by the bus. The **live node** is the RTDB record `activeBuses/{busId}_{routeId}`. A **ride** is one `ride_sessions` document and its live projection. A **stop index** is zero-based and counts in the ride's travel direction.
- HDOP is the receiver's horizontal dilution of precision. A fix is **reliable** when `motionState` is not `uncertain` and HDOP, when present, is between 0 and 4 (`backend/src/services/tripStateReducer.ts:21`).
- Speeds are in km/h, distances in metres, times in milliseconds unless a unit is written.

## 2. Context

Figure 1 shows where each algorithm runs. Ingestion and matching run on every backend replica. The trip-state engine and the public projection run only on the replica that holds the worker lease (see [worker leadership](../operations/WORKER_LEADERSHIP.md)).

```mermaid
flowchart LR
  D[Bus firmware] -->|POST telemetry| V[Validate payload]
  V --> P[Order, deduplicate, plausibility<br/>RTDB transaction]
  P -->|accepted fix| M[Map matching and<br/>route adherence]
  P -->|no ride on node| A[Automatic service admission]
  M -->|OFF_ROUTE confirmed| R[Reroute through Google Routes]
  P -->|child_changed| E[Trip-state engine<br/>stop progression]
  M -->|child_changed| E
  E --> F[("Firestore: active_rides,<br/>ride_sessions, completed_trips")]
  E --> L[(RTDB live node)]
  L --> J[Public projection<br/>publicRouteBuses]
  J --> B["Browser: liveBusHealth,<br/>ETA, stop progress"]
```

Figure 1. Telemetry path from the bus to the browser.

## 3. Telemetry validation, ordering and plausibility

### 3.1 Payload validation

`parseTelemetryValue` (`backend/src/services/telemetryPayload.ts:63`) accepts exactly one of three closed key sets and rejects any extra or missing key.

| Schema | Keys | Source |
|---|---|---|
| Current | `deviceSentAt`, `gpsHdop`, `heading`, `lat`, `lng`, `motionState`, `seq`, `speed`, `timestamp` | `telemetryPayload.ts:1` |
| Previous sequenced | Current keys without `gpsHdop` (HDOP stored as `null`) | `telemetryPayload.ts:13` |
| Legacy | `heading`, `lat`, `lng`, `motionState`, `speed`, `timestamp` (`seq` set to 1) | `telemetryPayload.ts:27` |

| Field | Accepted range | Source |
|---|---|---|
| Body size | 1 to 512 bytes, checked on the encoded body | `telemetryPayload.ts:172`, `backend/src/routes/devices.ts:107` |
| `lat`, `lng` | -90 to 90, -180 to 180 | `telemetryPayload.ts:86` |
| `speed` | 0 to 200 km/h | `telemetryPayload.ts:92` |
| `heading` | 0 to less than 360 degrees | `telemetryPayload.ts:95` |
| `gpsHdop` | 0 to 99 | `telemetryPayload.ts:103` |
| `motionState` | `moving`, `stopped`, `uncertain` | `telemetryPayload.ts:61` |
| `seq` | Integer 1 to 4294967295 | `telemetryPayload.ts:115` |
| `timestamp` | Integer, from 60 s before to 10 s after server receipt | `telemetryPayload.ts:123` |
| `deviceSentAt` | Not earlier than `timestamp`, at most 10 s after receipt | `telemetryPayload.ts:131` |

A `timestamp` ahead of the server clock is clamped to the server time; the raw value is kept as `deviceTimestamp` only for ordering (`telemetryPayload.ts:140`). The device is authenticated after validation; credential and rate-limit rules are in the [low-level design](LOW_LEVEL_DESIGN.md#42-telemetry-ingestion).

### 3.2 Ordering and deduplication

All ordering happens inside one RTDB transaction on the live node (`backend/src/services/deviceTelemetryService.ts:1001`). `telemetrySampleIsNewer` (`deviceTelemetryService.ts:277`) decides whether a fix replaces the stored one:

1. A node without a valid stored `timestamp` accepts the fix.
2. A fix whose `seq` and raw capture time are both lower than the stored fix is a late delivery and is rejected. Requiring both lets a reboot (sequence restarts) or a clock correction (time goes back) through.
3. Otherwise a later `timestamp` wins; on an equal `timestamp` a higher `seq` wins.

A rejected fix aborts the transaction and the endpoint answers `200` with `duplicate: true`; a committed fix answers `202` (`backend/src/routes/devices.ts:153`). The firmware treats both as acknowledged.

### 3.3 Plausibility filter

The filter compares the fix with `plausibilityAnchor`, the last physically accepted fix, not with the newest stored fix (`deviceTelemetryService.ts:851`).

The horizontal error budget for one fix is (`backend/src/lib/telemetryMotion.ts:37`):

```text
quality   = 15 + 7 * HDOP            (50 when HDOP is missing or invalid)
multipath = 10 when both speeds <= 2.5 km/h, else 0
gap       = clamp((elapsed - 10 s) / 2 s, 0, 10)
error     = clamp(quality + multipath + gap, 15, 50) metres
```

| Rule | Value | Source |
|---|---|---|
| Error budget bounds | 15 to 50 m | `telemetryMotion.ts:8` |
| Stationary speed | 2.5 km/h | `telemetryMotion.ts:10` |
| Maximum HDOP for a usable fix | 4 | `telemetryMotion.ts:11` |
| Travel envelope | distance <= max(error budgets of both fixes) + max(speed of both fixes) * min(gap, 60 s) | `telemetryMotion.ts:83` |
| Gap after which any fix re-anchors | more than 5 min; the new anchor is provisional | `telemetryMotion.ts:13`, `telemetryMotion.ts:75` |
| Reacquisition after a 60 s to 5 min gap | three coherent fixes, HDOP <= 4, each 0.5 to 5 s after the previous, all inside the full-gap travel envelope | `telemetryMotion.ts:132` |
| Re-anchoring from a provisional anchor | the same three coherent fixes at any gap up to 5 min, each within 50 m + 200 km/h * gap of the anchor | `telemetryMotion.ts:17-20`, `telemetryMotion.ts:132`, `deviceTelemetryService.ts:873-881` |
| Confirmation of a provisional anchor | an ordinary plausible fix more than 60 s after the anchor was accepted unchecked | `telemetryMotion.ts:24`, `deviceTelemetryService.ts:911-915` |

The first fix of a new node, and the first fix after more than 5 min, become the anchor unchecked. The anchor stores the time of that acceptance as `provisionalSince`. Such a fix may be a cold-start outlier, and so may the next few fixes, which are often off by a similar amount. While the anchor is provisional, three coherent fixes reachable from it at 200 km/h replace it without waiting for a 60 s gap, as the firmware's re-anchoring does (`hardware/include/telemetry_policy.h`). Ordinary plausible fixes carry `provisionalSince` forward with the anchor; the first one more than 60 s after it confirms the anchor and drops the field. Inside that minute a short multipath cluster can capture the anchor, as it can in the firmware. A confirmed anchor keeps the reported-speed rules, so such a cluster is then held. A node created by a GNSS-loss packet also starts with a provisional anchor, because its stale coordinates are the least trustworthy anchor possible.

When a provisional anchor is replaced, the ingest transaction also removes `routeMatchAnchor`, `matchedLocation` and `routeMatchHistory` (`deviceTelemetryService.ts:929-934`). They were built on the replaced anchor, so map matching of the next fix starts without a prior, as it does after more than 5 min. Otherwise the outlier's along-route distance would pin the match for up to a minute and a moving bus would look off route.

An implausible fix is not dropped. The node keeps the previous accepted coordinates with `speed: 0` and `motionState: uncertain`, and stores the raw fix in `rawLocation` (`deviceTelemetryService.ts:883-895`). Reacquisition progress is kept in `plausibilityReacquisition` until the third fix is accepted.

When GNSS is lost, the firmware sends one packet at the last position with HDOP 99 and `motionState: uncertain` (`hardware/src/main.cpp:2325`). The backend accepts it so that browsers learn of the loss, but it never replaces an existing anchor (`deviceTelemetryService.ts:901`). Otherwise the first good fixes after GNSS returns would be held as jumps from a stationary, untrusted point.

### 3.4 Derived fields

| Field | Rule | Source |
|---|---|---|
| `signalState` | `gnss_lost` when the accepted fix is `uncertain`, else `connected`. The stale sweep sets `lost`. | `deviceTelemetryService.ts:980`, `backend/src/services/staleBusSweeper.ts:58` |
| `deviceState` | `online` on every accepted fix; `offline` from the stale sweep or when the device's assignment is retired. Completing a ride does not change it: a tracker that keeps reporting after the last stop stays `online` | `deviceTelemetryService.ts:979` |
| `backendReceivedAt` | Request receipt time on the server, used by browsers for freshness | `deviceTelemetryService.ts:984` |

## 4. Map matching

Every committed fix schedules `processTelemetryRoute` (`backend/src/services/telemetryRouteService.ts:1366`) on a latest-pending scheduler: one running and one newest waiting task per live node (`telemetryRouteService.ts:1619`). Matching runs only after the ride direction is resolved (Section 6.4).

### 4.1 Inputs

| Input | Rule | Source |
|---|---|---|
| Geometry | The stored `forwardPolyline` or `reversePolyline` for the direction, or the reroute polyline from `activeRouteGeometry` when `routeSource` is `dynamic-reroute` | `telemetryRouteService.ts:724` |
| Route context version | `routeVersion` increases when direction, session or `routeGeometryVersion` changes, and when reroute geometry is missing | `telemetryRouteService.ts:1408` |
| Point | The accepted coordinates on the live node, so a held implausible fix is matched at the held position | `telemetryRouteService.ts:1431` |
| Heading | Trajectory heading of the last four accepted points when they span at least 8 m, else the receiver heading. Used only when `speed >= 3` and `motionState` is `moving` | `telemetryRouteService.ts:1454`, `backend/src/services/routeMatching.ts:78` |
| Position uncertainty | The error budget of Section 3.3 for this fix | `telemetryRouteService.ts:1462` |
| Previous match (anchor) | `routeMatchAnchor`, else `matchedLocation` unless it is marked `uncertain`, if it has the same `routeVersion` and is at most 5 min old. Discarded on a context change or when the plausibility anchor is more than 5 min old | `telemetryRouteService.ts:1715`, `telemetryRouteService.ts:792`, `telemetryRouteService.ts:313` |

### 4.2 Candidates

Each polyline segment yields one candidate: the projection of the fix onto the segment, with its along-route distance. With a previous match, only segments inside a progress window are projected (`routeMatching.ts:202`):

```text
speed  = max(speed of the accepted fix, speed stored with the anchor)
window = (speed + 15) / 3.6 * elapsed_s + 2 * uncertainty      (only when 0 < elapsed <= 60 s)
keep candidates with |along - anchor.along| <= window
```

The window comes from `telemetryRouteService.ts:1480`. Without an anchor, or after a longer gap, every segment is a candidate.

### 4.3 Candidate score

The lowest score wins (`routeMatching.ts:270`):

```text
score = distance_to_segment
      + 0.28 * heading_difference_deg
      + 2 * max(0, anchor.along - along - 15)          backward travel beyond 15 m
      + 3 * max(0, |segment - anchor.segment| - 25)    segment jump beyond 25
      + unexplained_forward                            speed-plausibility penalty
```

The speed-plausibility penalty (`routeMatching.ts:266`) applies only when the anchor is fresh and the candidate is a shortcut:

```text
plausible = (speed + 15) / 3.6 * elapsed_s + uncertainty     (undefined when elapsed > 10 s)
progress  = along - anchor.along
unexplained_forward = max(0, min(progress - plausible,
                                 progress - straight_line(anchor point, candidate) - ambiguity_window))
```

| Constant | Value | Source |
|---|---|---|
| Maximum anchor age for the penalty | 10 s | `routeMatching.ts:15` |
| Speed slack | 15 km/h | `routeMatching.ts:16` |
| Ambiguity window | max(6, min(12, 0.25 * uncertainty)) m | `routeMatching.ts:218` |

On an ordinary road the along-route progress equals the straight-line displacement, so the second term of the `min` is zero or negative and the penalty never applies. On an out-and-back road both carriageways lie inside the progress window near the U-turn. A candidate on the far carriageway has much more along-route progress than straight-line displacement, and more than the bus speed explains, so it is penalised. A stale anchor bounds nothing, so after a gap longer than 10 s the penalty is off.

### 4.4 Ambiguity and confidence

A competing candidate is one that is not continuous with the best segment (adjacent, or joined only by zero-length segments) and whose along-route distance differs from the best by more than their straight-line distance plus the ambiguity window: a loop, crossing or out-and-back leg (`routeMatching.ts:301`). The match is ambiguous when such a candidate scores within the ambiguity window of the best.

```text
distance_conf   = clamp(1 - distance / 60)
heading_conf    = clamp(1 - heading_difference / 120)       0.65 without a heading
continuity_conf = clamp(1 - |segment jump| / 30), times 0.25 if moving backward > 15 m
                  0.65 without an anchor
confidence      = (0.55 * distance_conf + 0.25 * heading_conf + 0.2 * continuity_conf)
                  * (0.55 if ambiguous)
```

Source: `routeMatching.ts:314`.

### 4.5 Turnaround leg after a long gap

When the anchor is older than 10 s and its stored speed is higher than the current speed, the faster old speed only widens the window. The service then matches again with the current speed alone. If that second match lies on another leg (along-route difference greater than straight-line difference plus 10 m), the first match is marked ambiguous and its confidence multiplied by 0.55 (`telemetryRouteService.ts:1488`, `telemetryRouteService.ts:337`).

### 4.6 Outputs

The match is written in a transaction that aborts when the fix is no longer the newest, the session or direction changed, or a reroute changed `routeVersion` meanwhile (`telemetryRouteService.ts:1510`).

| Field | Written when | Source |
|---|---|---|
| `matchedLocation` | Match is not ambiguous and confidence >= 0.45; otherwise `null`. A match made from an `uncertain` fix carries `uncertain: true` and is displayed but never used as the progress anchor | `telemetryRouteService.ts:1556` |
| `routeMatchAnchor` | Same condition and the fix is not `uncertain`; otherwise the previous anchor is kept | `telemetryRouteService.ts:1545` |
| `matchConfidence`, `distanceToActiveRoute`, `mapMatchSeq`, `mapMatchSampledAt` | Every pass | `telemetryRouteService.ts:1551` |
| `routeState`, `offRouteSampleCount` | Every pass (Section 5) | `telemetryRouteService.ts:1540` |

The 0.45 threshold is `MATCHED_POSITION_CONFIDENCE` (`telemetryRouteService.ts:78`). Browsers draw the matched position while it belongs to the current fix, hold the previous match for up to 2 s while matching is pending, and otherwise draw the raw fix marked uncertain (`frontend/src/lib/liveBusMarkerPosition.ts:13`).

## 5. Route adherence and rerouting

### 5.1 States

`evaluateRouteAdherence` (`routeMatching.ts:349`) classifies each matched fix. A context change resets the previous state and the sample count.

```mermaid
stateDiagram-v2
  [*] --> ON_ROUTE: confident match
  ON_ROUTE --> POSSIBLE_OFF_ROUTE: weak, ambiguous or missing match
  POSSIBLE_OFF_ROUTE --> ON_ROUTE: confident match
  POSSIBLE_OFF_ROUTE --> ON_NEW_ROUTE: confident match on a reroute line
  POSSIBLE_OFF_ROUTE --> OFF_ROUTE: second reliable moving deviation
  ON_ROUTE --> OFF_ROUTE: reliable moving fix 120 m or more away
  OFF_ROUTE --> ON_ROUTE: confident match
  OFF_ROUTE --> REROUTING: reroute claim committed
  REROUTING --> ON_NEW_ROUTE: provider geometry activated
  REROUTING --> OFF_ROUTE: request failed, or claim older than 60 s
  REROUTING --> ON_ROUTE: confident match on the old geometry
  ON_NEW_ROUTE --> POSSIBLE_OFF_ROUTE: weak, ambiguous or missing match
  ON_NEW_ROUTE --> OFF_ROUTE: reliable moving fix 120 m or more away
```

Figure 2. Route adherence states of a live node.

### 5.2 Transition rules

| Condition, checked in order | Resulting state | Sample count | Source |
|---|---|---|---|
| Match not ambiguous, distance <= 45 m, confidence >= 0.45 | `ON_NEW_ROUTE` while the node is matched against a reroute line (`routeSource` `dynamic-reroute`), so a one-fix ambiguous blip at a junction does not relabel it; otherwise `ON_ROUTE`, or stays `ON_NEW_ROUTE` | 0 | `routeMatching.ts`, `evaluateRouteAdherence` |
| Match ambiguous | `POSSIBLE_OFF_ROUTE`, or stays `REROUTING` | unchanged | `routeMatching.ts:373` |
| Fix not reliably moving | `POSSIBLE_OFF_ROUTE`, or stays `REROUTING` | unchanged | `routeMatching.ts:382` |
| Reliably moving, match distance >= 120 m | `OFF_ROUTE` (or stays `REROUTING`) | 2 | `routeMatching.ts:393` |
| Reliably moving, any other deviation, including no match | `POSSIBLE_OFF_ROUTE` at count 1, `OFF_ROUTE` at count 2 | +1, capped at 2 | `routeMatching.ts:396` |

A fix is reliably moving when `motionState` is `moving`, `speed >= 3` and HDOP is a number from 0 to 4 (`telemetryRouteService.ts:1597`). A fix without HDOP (older schemas) can never confirm a deviation. A `REROUTING` state whose `lastRerouteAttemptAt` is more than 60 s old counts as `OFF_ROUTE` (`telemetryRouteService.ts:305`). Constants: `ROUTE_MATCH_DISTANCE_M` 45, `OFF_ROUTE_CONFIRMATION_SAMPLES` 2, `STRONG_OFF_ROUTE_DISTANCE_M` 120 (`routeMatching.ts:8`).

Passengers are told about a deviation only for `OFF_ROUTE` and `REROUTING`, never for `POSSIBLE_OFF_ROUTE` (`frontend/src/lib/passengerRouteStatus.ts:9`).

### 5.3 Reroute trigger and request

A reroute is scheduled each time the matching transaction commits a confirmed deviation (`shouldReroute`: sample count 2 and a previous state other than `REROUTING`) on a node with `status: active` and `tripState: in_service` (`telemetryRouteService.ts:1567`). While the node stays `OFF_ROUTE`, every further deviating fix schedules again; the terminus guard, the success rate guard and the persisted backoff of Section 5.4 decide whether a request is sent. The same matching transaction records, once per leg, the first reliable fix (not `uncertain`, HDOP from 0 to 4) at the terminus while only the final stop remains, on route or not (`rerouteGuard.terminusReachedAt`). At the terminus means within the terminus radius of the pin and also there along the road: the moving fix projects unambiguously onto the configured directional path, at most 45° from its direction, with at most the radius of road left to the terminus's own projection, or past it. A road that only passes near the pin before the final approach (a loop, ring road or flyover, or a two-stop loop whose origin is beside its terminus) does not record it. A separate latest-pending scheduler runs at most 2 reroutes at once with 64 waiting nodes (`telemetryRouteService.ts:1683`).

`requestReroute` (`telemetryRouteService.ts:1205`):

1. Acquires the process-wide provider circuit (Section 5.4). If it is open, the request is skipped.
2. Claims the node in an RTDB transaction. The claim requires `routeState: OFF_ROUTE`, the same `routeVersion`, session and direction, `in_service`, and no retry backoff in progress. It sets `routeState: REROUTING`, a new `rerouteRequestId`, `lastRerouteAttemptAt`, and reserves the next backoff in `rerouteRetry` before any billable call.
3. Builds the itinerary: the remaining stops from `currentStopIndex`, skipping the origin when the index is 0, at most 100 stops (`telemetryRouteService.ts:797`, `telemetryRouteService.ts:1317`). Leading stops the bus has clearly passed are left out, so the provider is never asked for a U-turn back to them (`rerouteFirstStopIndex`, `telemetryRouteService.ts:835`, issue #659). A stop is passed when the moving fix (heading known) projects unambiguously onto the configured directional path within 500 m of it and at most 45° from its direction, the stop itself projects unambiguously and in order, it lies more than 150 m behind the bus along the path, the stop's own stretch of the path does not run against the bus (it is at most 135° from the bus heading), and the stop lies behind the bus's heading on the ground and outside its arrival corridor (`STOP_ARRIVAL_GEOFENCE_M`). The heading check keeps the next stops when a bus turned back before reaching them on an out-and-back road with separate carriageways or a U-shaped loop: the bus then projects onto the return leg, and the stops on the outbound road it never reached would otherwise look passed. At most `REROUTE_MAX_PASSED_STOPS` (2) stops are left out per reroute, the terminus never is, and `currentStopIndex` is not changed. The departure route in service uses the same rule.
4. Calls Google Routes `computeRoutes` [2] from the bus fix to the last remaining stop through the others, with `routingPreference: TRAFFIC_AWARE`, a 3.5 s timeout and the fix heading when `speed >= 3` and moving (`telemetryRouteService.ts:1324`, `backend/src/lib/googleMaps.ts:24`). More than 25 intermediates are split into chained requests (`googleMaps.ts:51`).
5. Activates the result (`telemetryRouteService.ts:973`). The polyline must have at least 2 points and the triggering fix must match it within 45 m, or the attempt fails. The geometry is written once to `activeRouteGeometry/{busId}_{routeId}/{version}` with `version = max(previous + 1, now)` and `firstStopIndex`, the first stop of the itinerary, which can be ahead of `currentStopIndex`. A second transaction then publishes `routeSource: dynamic-reroute`, the new `routeVersion` and `routeState: ON_NEW_ROUTE`, but only if the request ID, version, session, direction and `currentStopIndex` are unchanged and the geometry is less than 24 h old.
6. On any failure, the node returns to `OFF_ROUTE` with `rerouteError` and `rerouteFailedAt`; the reserved backoff stays (`telemetryRouteService.ts:1285`).

### 5.4 Retry and provider circuit

| Rule | Value | Source |
|---|---|---|
| Per-ride backoff | min(300 s, 10 s * 2^(failures - 1)), times a random factor from 0.5 to 1 | `backend/src/services/rerouteRetry.ts:10` |
| Failure counter cap | 32 | `telemetryRouteService.ts:1269` |
| Backoff scope | One route context: session, direction, route version, route config version, geometry signature | `telemetryRouteService.ts:1219` |
| Circuit opens | After 5 consecutive provider failures, or a failed probe | `rerouteRetry.ts:47` |
| Circuit open time | min(300 s, 60 s * 2^(openings - 1)), times 0.5 to 1 | `rerouteRetry.ts:49` |
| Half-open | One probe request at a time | `rerouteRetry.ts:33` |
| Minimum time between reroutes | 60 s from the previous claimed attempt, successful or failed; a published reroute restarts it (`REROUTE_MIN_INTERVAL_S`) | `backend/src/lib/rerouteGuard.ts` |
| Reroutes per leg and per ride | 10 and 20 (`REROUTE_MAX_PER_LEG`, `REROUTE_MAX_PER_RIDE`; independent), counted at claim | `rerouteGuard.ts` |
| Terminus guard | No reroute with only the final stop left and the bus within 300 m of it, or once it has been within 300 m of it during the leg (`REROUTE_TERMINUS_RADIUS_M`) | `rerouteGuard.ts` |

A reached cap is reported before the interval. A held reroute leaves the ride `OFF_ROUTE` with its last line; departure routes are exempt. When the per-leg or per-ride cap holds and the line is a dynamic one the bus has left, the claim instead returns the ride to the configured line as a new route version (`routeSource: configured`, `routeState: POSSIBLE_OFF_ROUTE`, match fields cleared) with no Routes call, so the next fix is matched against the configured road. The full policy and its evidence are in the [reroute retry policy](../operations/REROUTE_RETRY_POLICY.md).

### 5.5 Departure route

Unless `LIVE_DEPARTURE_ROUTES_ENABLED` is `false`, `0`, `no` or `off` (trimmed, case-insensitive; any other value stops the backend at startup, `backend/src/lib/booleanEnv.ts:23`), an active ride with a resolved direction also gets a traffic-aware route through the same scheduler, circuit and activation path (`telemetryRouteService.ts:1100`). Before departure the route runs from the origin through every stop; at departure a preview computed within the last 5 min is reused, otherwise the route is computed from the bus position. Both use `TRAFFIC_AWARE_OPTIMAL`. Each context gets at most 3 attempts: a claimed attempt holds off the next for 60 s, and a failed attempt waits the retry backoff of Section 5.4 (`telemetryRouteService.ts:1119`, `telemetryRouteService.ts:1146`).

## 6. Ride lifecycle

### 6.1 States

A ride has a durable `status` in `ride_sessions` and a live `tripState` on the node.

```mermaid
stateDiagram-v2
  [*] --> pending: started, direction unknown
  [*] --> armed: direction known and automatic start, turnaround, or manual start after End ride early
  [*] --> active: manual start, direction known, node not paused
  pending --> active: direction resolved, then departure
  pending --> armed: direction resolved by telemetry, or start repeated after it, before departure
  armed --> active: departure from origin
  active --> completed: terminal arrival confirmed
  pending --> interrupted: End ride early or abandoned
  armed --> interrupted: End ride early or abandoned
  active --> interrupted: End ride early or abandoned
  [*] --> failed: lost the live claim to another session
  completed --> [*]
  interrupted --> [*]
  failed --> [*]
```

Figure 3. Durable ride status. `pending` and `armed` have `tripState: pre_departure`; `active` has `in_service`; `completed` has `completed`.

### 6.2 Manual start

`POST /api/shifts/start` and `POST /api/v2/ride-sessions` call `startAssignedService` (`backend/src/services/rideSessionStart.ts:129`) for the assigned driver or an administrator with current authority as defined in Section 6.6 (`backend/src/routes/shifts.ts:95`, [ride session contract](../api/RIDE_SESSION_CONTRACT.md)).

| Step | Rule | Source |
|---|---|---|
| Resume | An active node for the same driver returns its session and repairs the lock and projections | `rideSessionStart.ts:183` |
| Route check | At least 2 valid ordered stops | `rideSessionStart.ts:281` |
| Fresh fix | Node fix at most 60 s old and at most 10 s in the future | `rideSessionStart.ts:287` |
| Direction | Endpoint rule of Section 6.4; otherwise `pending` | `rideSessionStart.ts:302` |
| Lock | Firestore transaction creates the session and `_active_bus_locks/{busId}`, re-reading the route version and endpoints | `rideSessionStart.ts:322` |
| Live claim | RTDB transaction claims the node unless another active, non-completed session holds it; a lost race marks the new session `failed` and releases its lock in one commit | `rideSessionStart.ts:489`, `rideSessionStart.ts:553` |
| Initial trip state | `in_service` when the direction is known and the node is not paused by End ride early, else `pre_departure`. An `in_service` start records stop 0 in `stopsReached` | `rideSessionStart.ts:453`, `rideSessionStart.ts:589` |
| Pause release | Clears `automaticServicePaused` and increments `automaticServiceEpoch` on `bus_locations/{busId}` | `rideSessionStart.ts:430` |

### 6.3 Automatic start

A committed fix on a node that has no session and is not paused, or that has `serviceSetupPending`, first restores any durable ride and otherwise schedules `scheduleAutomaticServiceAdmission` (`backend/src/services/deviceTelemetryService.ts:1086`, `backend/src/services/automaticServiceAdmission.ts:174`).

| Gate | Rule | Source |
|---|---|---|
| Fix | At most 60 s old, at most 10 s in the future, HDOP 0 to 4, not `uncertain` | `automaticServiceAdmission.ts:176-177` |
| Driver | Exactly one driver has `assignedBusId` equal to the bus | `automaticServiceAdmission.ts:95` |
| Pause | `bus_locations.automaticServicePaused` is not `true` | `automaticServiceAdmission.ts:98-102` |
| Terminal journey | No `terminalJourney` checkpoint on `bus_locations` (a completed ride awaiting its automatic return blocks with `awaiting_return`). If the return session of this bus that consumed it ended `failed` or `interrupted`, on whichever route, without an operator pause, the epoch is incremented, the checkpoint deleted and admission retried, at most 2 times. An unconsumed checkpoint is released the same way (compare-and-swap on its session, epoch incremented) when its return can no longer arm: another operator, route or stop pins than at completion, or the return window of Section 6.5 has passed and the fix is more than 120 m (`TURNAROUND_ARRIVAL_RADIUS_M`) from the completed destination | `automaticServiceAdmission.ts:58`, `automaticServiceAdmission.ts:104-122` |
| Transaction checks | Device enabled with the same assignment revision; bus not inactive, assigned the route and without `automaticServiceEnabled: false`; driver not disabled; route endpoints and epoch unchanged | `automaticServiceAdmission.ts:127-141` |

The start uses idempotency key `automatic-service-v1` scoped to the device, assignment revision and epoch, so one epoch creates at most one ride. An automatic ride starts in `pre_departure` even when its direction is known. A blocked attempt publishes `automaticServiceState` (`assignment_required`, `paused`, `awaiting_return` or `setup_pending`) on the node and backs off 30 s (`automaticServiceAdmission.ts:27-38`, `automaticServiceAdmission.ts:187`). When the pause on `bus_locations` is an End ride early pause and the live node no longer carries it (the stale sweep removed the paused node, or the bus now reports under another route key), the `paused` publication also restores the pause fields on the node, so the release at the first stop still runs. The operating procedure is in [automatic GNSS service](../operations/AUTOMATIC_GNSS_SERVICE.md).

### 6.4 Direction selection

A route has forward and reverse directions; reverse visits the stops in the opposite order. Direction is chosen once per ride and never changes after departure (`telemetryRouteService.ts:381`).

**Endpoint fix** (`backend/src/lib/automaticRideDirection.ts:67`): the fix is `stopped`, HDOP 0 to 4, at most 60 s old and at most 10 s in the future, and lies within 10 m of exactly one endpoint. Within 10 m of the first stop gives `forward`; of the last stop, `reverse`.

**Departure trajectory** (`backend/src/services/departureDirection.ts:13`), used while the direction is pending:

| Rule | Value | Source |
|---|---|---|
| Sample admission | `moving`, HDOP 0 to 4, at most 60 s old, within 15 m of either direction's path, not ambiguous | `telemetryRouteService.ts:595` |
| Sample spacing and retention | At least 2 s apart; at most 8 kept (the first and the latest 7); any fix that fails admission clears the list | `departureDirection.ts:57`, `departureDirection.ts:65` |
| Minimum evidence | 3 samples spanning at least 2 s, consecutive samples at most 250 m apart | `departureDirection.ts:21` |
| Trajectory heading | Displacement of at least 30 m | `departureDirection.ts:27` |
| Per-direction match | Next stop within 20 m of that path; every sample within 15 m, confidence >= 0.7, heading difference <= 35 degrees, not beyond the next stop plus 10 m | `departureDirection.ts:33` |
| Progress | Never more than 2.5 m behind the furthest sample; net progress >= 30 m | `departureDirection.ts:7`, `departureDirection.ts:47` |
| Decision | Exactly one direction qualifies | `departureDirection.ts:49` |

**Route travel** (`advanceRouteTravel`, `backend/src/services/routeTravel.ts`) decides from net movement along the whole route, where the endpoints were not seen:

| Rule | Value |
|---|---|
| Fix admission | HDOP 0 to 4, not `uncertain`, within 400 m of the path, because drivers use parallel roads: 29% of the fixes of the ride of 2026-12-14 were over 60 m from the line. The place is the nearest point of each separate pass of the route within that distance, so a bus beside two parts of the route counts as at both |
| Evidence | Every fix of a window of at least 5 fixes and 20 s agrees; a pause of more than 60 s starts the window again |
| Decision | 600 m (`ROUTE_TRAVEL_M`) behind the furthest place reached, or beyond the least far one, on the forward or the reverse path. For a ride in service the last stop it reached counts as a place reached |
| Pending direction | Used when neither rule above decides; the stops before the first fix are then credited as unobserved |
| Ride in service | Opposite travel sets `turnedBack` on the live record, and the trip engine completes the ride (Section 6.6) |

Replayed on the recorded rides of 2026-12-14 and 2026-12-24, the service never appeared to move back more than 86 m, the drive back was recognised from every start point after a median 1.0 km (90th percentile 2.1 km), and the real turn back of 2026-12-24 was recognised at 18:56. A 60 m corridor had ended the healthy service of 2026-12-14 at 18:14, where a parallel road crosses an earlier part of the route.

The count starts afresh when the ride gets its direction and when it departs, so the approach to the first stop is never held against the service.

A resolved direction on a session-bound node is written to the session and lock before matching continues. If Firestore refuses it, the provisional live direction is cleared (`telemetryRouteService.ts:1398`).

### 6.5 Automatic turnaround

After completion (Section 7.7) the engine arms the opposite direction (the same direction on a loop route) when `automaticTurnaroundIsReady` holds (`backend/src/lib/automaticRideDirection.ts:147`, `backend/src/services/tripStateEngine.ts:231`):

| Rule | Value | Source |
|---|---|---|
| Dwell after completion | `AUTOMATIC_TURNAROUND_DWELL_MS`, default 30 s | `tripStateEngine.ts:119` |
| Fix | Taken after the dwell, at most 60 s old, `stopped`, HDOP 0 to 4 | `automaticRideDirection.ts:108` |
| Position | Within 120 m of the completed destination (never below `TERMINAL_COMPLETION_RADIUS_M`) | `automaticRideDirection.ts:14` |
| Cross-replica claim | `turnaroundClaimId` on the node; a claim older than 60 s is ignored | `tripStateEngine.ts:124` |
| Durable checks | No bus lock, completed predecessor with `terminalArrivalConfirmedAt`, unconsumed `terminalJourney` for the same endpoints, driver and bus still assigned | `tripStateEngine.ts:323` |
| Loop route | First and last stop within 30 m (`LOOP_ENDPOINT_M`): the next lap keeps the completed direction instead of driving the loop backwards | `automaticRideDirection.ts`, `automaticTurnaroundDirection` |
| Return window | `AUTOMATIC_RETURN_WINDOW_MS`, a code constant (not an environment setting) of 30 min after the dwell ends. Past it the return still arms while the bus is within 120 m (`TURNAROUND_ARRIVAL_RADIUS_M`) of the completed destination (for example after a night parked there); otherwise the completed node is returned to device presence (`lastCompleted*` kept; the ride fields go, including how its direction was resolved, `directionResolutionSource` and `directionResolvedAt`, so the next session cannot inherit them), the durable restore no longer recreates it, and the next qualified fix goes through automatic start (Section 6.3) | `durableRideRecoveryPolicy.ts`, `returnIntentHolds`; `tripStateEngine.ts`, `retireExpiredCompletion` |
| Return after a ride that turned back | The ride has `turnedBack`: any fresh reliable fix after the dwell arms the return, moving or not and wherever the bus is. Within 500 m of the first stop the next forward ride is armed instead. A forward ride armed after an admin-only return that turned back has no dwell |
| Return no longer possible | The node is retired the same way, inside the window or at the destination: at once when its `directionEndpointVersion` differs from the route's current stops, and when the durable checks above refuse for another driver, bus or route assignment or another endpoint version while no bus lock is held. A node without a session releases the intent through admission (Section 6.3) | `tripStateEngine.ts`, `maybeArmAutomaticTurnaround`, `retireExpiredCompletion` |
| Loop limit | A loop bus that completes a lap and drives on without the dwell keeps the completed node for the window, and again while it passes within 120 m of the depot inside it, so that lap is not tracked | `tripStateEngine.ts`, `retireExpiredCompletion` |

The new session is created `armed` with `automaticTurnaround: true` and `previousSessionId`, and the node is reset to `pre_departure` at stop 0.

### 6.6 Early end, abandonment and failure

| Cause | Trigger | Effect | Source |
|---|---|---|---|
| End ride early | `POST /api/shifts/stop` by the assigned driver, or by an administrator with current authority (`role: admin`, `admin: true`, and an `authorizationVersion` matching `_userAuthorization` in both Firestore and RTDB) even if the operator was reassigned | Session `interrupted`, `interruptionReason: manual_end_early`, `interruptedBy`; lock and `active_rides` removed; `automaticServicePaused: true`; node retired to `status: offline` without lifecycle fields | `backend/src/routes/shifts.ts:276`, `shifts.ts:290`, `shifts.ts:23`, `backend/src/middleware/adminAuthority.ts:13` |
| Abandoned ride | Hourly scan finds a `pending`, `armed` or `active` session with no activity for 12 h (`ABANDONED_RIDE_THRESHOLD_HOURS`); an unused automatic return gets 24 h (`AUTOMATIC_RETURN_RETENTION_MS`). A ride left over from an earlier service ends on the first fix after a silence, without a time limit (`isLeftoverRide`): (a) the bus has route times, the current window of its route began during the silence, and the silence lasted at least 3 h (`RIDE_NO_PROGRESS_HOURS`); ingest then adds `newService: true` to `rideSilence`. Two waiting rides stay: a return whose bus is within 500 m (`RETURN_END_RADIUS_M`) of the return's first stop, because that empty drive is still ahead, and the passenger ride that a finished return armed, because that is the coming service's own ride. (b) After more than 15 min, an admin-only return, or one that never departed, whose bus is within 500 m of its last stop: it was driven with the receiver off. A return woken on the way within the same service is kept, so a late empty drive back stays admin-only. A leftover that something other than the receiver used in the last 10 min (`LEFTOVER_ACTIVITY_GUARD_MS`) stays open. An engine restart that replays a swept-offline receiver's old fix does not count as activity, neither does the stale sweep marking the receiver offline, and neither does the first fix after a longer silence: ingest marks it `rideSilence`, and the leader decides on that session at once from the time the silence began. While the marker is set, ingest schedules no durable restore and no route processing, and direction resolution refuses the node, so no direction write refreshes the session first | Session `interrupted`, `interruptionReason: abandoned_session_timeout` | `backend/src/services/abandonedRideReconciliationLogic.ts:1`, `backend/src/services/abandonedRideReconciler.ts:26`, `backend/src/services/tripStateEngine.ts:574`, `backend/src/services/tripStateEngine.ts:1259` |
| Route window | A fix arrives inside the bus's route schedule window for another of its routes while this bus's ride on the device's route is still `pending`, `armed` or `active`, departed or not | Session `interrupted`, `interruptionReason: route_schedule_switch`, `endTime` at the fix's receipt, or at the bus's last fix for a ride that departed (`active`, a `startTime`, or `hasDepartedOrigin` or `in_service` in the durable record or live node); lock, `active_rides` and a `terminalJourney` that this session consumed, or that nothing consumed yet, removed in the transaction that moves the device to the scheduled route with a new `assignmentRevision`; node retired to `status: offline` without a pause, then tombstoned with `retiredAssignmentRevision` | `backend/src/services/scheduledRouteSwitch.ts`, `backend/src/services/deviceTelemetryService.ts` |
| No progress | The same hourly scan finds an `active` session with a record for at least one stop and no newer stop record or activation for 3 h (`RIDE_NO_PROGRESS_HOURS`), however recent its telemetry; checked before the abandoned-ride rule, and also for a `rideSilence` fix. Ingest marks a ride under way (`in_service`), or an automatic return that has not departed, after more than 15 min of silence (`RIDE_SILENCE_CHECK_MS`), so the waking fix cannot credit a stop first; the length of the silence is only the trigger, and a ride with a stop inside the 3 h drops the marker and is reduced from the same fix. A ride that has not departed is marked only after the abandoned-ride threshold | Session `completed`, `completionReason: no_progress_timeout`, `endTime` at the last stop; lock and `active_rides` removed; automatic-service epoch advanced; no `completed_trips` record or return intent; node retired to `status: offline` without a pause | `backend/src/services/abandonedRideReconciliationLogic.ts`, `backend/src/services/abandonedRideReconciler.ts`, `backend/src/services/deviceTelemetryService.ts` |
| Turned back | A passenger ride in service has moved 600 m back along its route, or an admin-only return 600 m forwards (Section 6.4, route travel) | Session `completed`, `completionReason: turned_back`; completion record, return intent and passenger notice as at a normal arrival, without a record for the last stop | `backend/src/services/telemetryRouteService.ts`, `backend/src/services/tripStateEngine.ts` |
| Start conflict | Another session won the live claim | Session `failed`, `failureReason: shift_conflict` | `rideSessionStart.ts:559` |

A completed session is never interrupted; the stop endpoint reports `alreadyCompleted`. Resuming automatic service after an early end needs a manual start (Section 6.2).

## 7. Stop progression

### 7.1 Processing order

The trip-state engine handles live-node events one at a time per node (`tripStateEngine.ts:1570`). Events that change no lifecycle field are skipped (`backend/src/services/lifecycleIntake.ts:2`). For a node with a resolved direction and a fix newer than the last one processed for the same session and direction, the engine calls the pure reducer `reduceTripState` (`backend/src/services/tripStateReducer.ts:397`) with the previous fix as segment start (`tripStateEngine.ts:1205`). It then:

1. unless the node is offline and its fix is more than 60 s from the server time, writes the result to `active_rides` and missing `stopsReached` entries to the session in one Firestore transaction, guarded by the bus lock (`tripStateEngine.ts:951`). The stop index never moves backward;
2. computes `atStopIndex` and the unobserved stop list (Sections 7.8 and 7.5);
3. writes `tripState`, `currentStopIndex`, `hasDepartedOrigin`, `terminalArrival`, `gnssGap`, `atStop` and `unobservedStops` to the node in a transaction guarded by session and direction (`tripStateEngine.ts:1289`).

`currentStopIndex` is the next stop expected while in service and the terminal stop once completed.

The stops come from the engine's route cache, filled by a watcher on `routes` or, before its first snapshot, a direct read. A failed read is not an empty route: the event fails before any write and is retried through lifecycle replay, unless the watcher delivered the route meanwhile. A route that is missing or has no valid stop only refreshes the fleet projection; the engine does not reduce, checkpoint or publish progress against it, so the index, GNSS gap, current stop and unobserved stops are kept.

### 7.2 Arrival corridor and offside gate

A stop is reached when the fix lies within 40 m of the stop, or when the straight segment from the previous reliable fix (at most 250 m long and at most 10 s earlier) passes within 40 m of it (`tripStateReducer.ts:120`, `tripStateReducer.ts:294`). The 40 m corridor covers a stop pin placed in a bay or lane beside the road plus receiver error (issue #656: the bus stopped or passed 26 to 45 m from correct pins); the offside gate and the route-direction evidence still reject the far carriageway. Two stops closer than 80 m (`SHARED_STOP_LOCATION_M`) count as one shared location, and a fix between them credits only the one it is at least as close to.

On a forward ride, a moving bus does not reach a stop that lies more than 6 m to its offside (`tripStateReducer.ts:602-607`). Traffic keeps left in India, so stops are pinned on the forward bus's left (`tripStateReducer.ts:150`). A reverse ride visits the same pins in the opposite order (Section 6.4), so on a divided road every pin is on its far kerb. The gate does not apply to a reverse ride; the engine passes the ride's direction to the reducer for this (`tripStateEngine.ts:1224`). The direction of travel comes from the last two fixes when they are at least 2 m apart, else from the receiver heading when speed is at least 5 km/h; with neither, the gate does not apply (`tripStateReducer.ts:257`). A stop the gate refuses is still not stranded: once the bus has driven on past it, it is credited as `passed_unobserved`, never as an arrival (Section 7.5).

| Constant | Value | Source |
|---|---|---|
| `STOP_ARRIVAL_GEOFENCE_M` | 40 m | `tripStateReducer.ts:120` |
| `MAX_TELEMETRY_SEGMENT_M` | 250 m | `tripStateReducer.ts:157` |
| `MAX_OFFSIDE_ARRIVAL_M` | 6 m | `tripStateReducer.ts:154` |
| `MIN_OFFSIDE_TRAVEL_M` | 2 m | `tripStateReducer.ts:155` |
| `MIN_HEADING_SPEED_KMH` | 5 km/h | `tripStateReducer.ts:156` |

### 7.3 Origin departure

The departure radius is `min(50 m, max(10 m, half the distance from stop 0 to stop 1))` (`tripStateReducer.ts:288`). A `pre_departure` ride departs when a `moving` fix is at least that far from the origin, or when it has crossed stop 1 and is farther from the origin than stop 1 is (`tripStateReducer.ts:527`). An `in_service` ride started at stop 0 sets `hasDepartedOrigin` once a fix is that far from the origin or has crossed stop 1. Leaving the origin moves the index to at least 1; stops crossed by the departure segment are consumed in the same update, but never the terminal.

### 7.4 Ordered consumption

Only the next expected stop can advance the ride (`tripStateReducer.ts:785`). The loop advances while:

- the next stop is reached (Section 7.2);
- the bus is at least as close to the next stop as to the stop just reached, so a dwell at one stop cannot credit a close neighbour;
- crossings along the segment occur in travel order;
- a U-turn pair is told apart. Two consecutive stops 2.5 to 80 m apart on a route that reverses between them (opposite kerbs) count for the later stop only after a moving pass of at least 3 m along its own leg, within 70 degrees, or, for a terminal, a fix within 8 m (`tripStateReducer.ts:773`).

### 7.5 Passed but not observed

With continuous telemetry a bus can still miss a corridor (a detour, or a pin off the travelled road). When no GNSS gap is open and the next stop is not reached, the reducer checks every later stop in order (no fixed window, so any number of consecutive missed stops can be recovered). The first one that is reached **and** travelled through in the route's direction credits every stop before it as `passed_unobserved` (`tripStateReducer.ts:737`).

"Travelled through" means: the previous fix is reliable and `moving`, this fix is `moving`, the bus moved at least 4 m, and the movement lies within 70 degrees of the leg arriving at or leaving that stop (`tripStateReducer.ts:611`, `tripStateReducer.ts:235`). A target within 80 m (twice the arrival corridor) of a stop already passed, or of a stop it would skip (an out-and-back copy), is never credited this way: a bus on the return copy that never passed the outbound copy at the same place may be driving the road the wrong way. A `passed_unobserved` stop is never an arrival.

When no later stop explains the miss, the next stop alone is credited as `passed_unobserved` once the bus has driven on past it (`progressedPastStop`, `tripStateReducer.ts:358`, applied at `tripStateReducer.ts:755-765`). This needs all of the following:

- a moving pass, from a reliable `moving` fix, within 70 degrees of the leg leaving the stop;
- at least 60 m along that leg from the stop (`MIN_PROGRESS_PAST_STOP_M`, 20 m beyond the corridor) and short of the following stop;
- within 100 m of that leg (`MAX_PROGRESS_LATERAL_M`).

It never applies to the origin or the terminal, to a stop where the route turns back, to a stop within 80 m of another stop (passed or not), while the bus is within 40 m of another stop, or when another stop was already credited on the same fix. While a GNSS gap is open it applies only once the outage has ended (`until` is set, so telemetry is continuous again, Section 7.6); a stop the outage could have hidden (at or below `hiddenThrough`, or any stop when the outage was not measured) is then credited as `skipped_gnss_gap`, any other as `passed_unobserved`. This also credits a forward ride's pass of pins on its far kerb, which the offside gate refuses as arrivals (Section 7.2).

A target pinned along a leg the ride has not driven yet is skipped, and the search goes on to later stops (`tripStateReducer.ts:627`). Such a pin lies within 80 m of the middle of a straight leg between two stops, and more than 80 m from both ends of that leg. The legs checked run from the leg ending at the next expected stop to the leg ending two stops before the target. Examples are a lollipop's return stop on the outbound road, or a return stop across a narrow road. The target is skipped while the bus travels within 70 degrees of that leg, or while it shows no direction (stopped, or no moving segment and no receiver heading): the bus is passing the pin on the way out, not arriving from the stop before it. The GNSS-gap search uses the same rule (Section 7.6).

### 7.6 GNSS gaps

A gap opens at the time of the previous fix when this fix or the previous fix is unreliable, the segment is longer than 250 m, or more than 10 s (`GNSS_GAP_MS`, ten missed 1 Hz heartbeats) passed between them (`tripStateReducer.ts:380`). A gap also opens when the engine has no earlier fix for an in-service ride, for example after a restart or leadership change (`tripStateEngine.ts:1218-1221`). A fix more than 60 s old or more than 10 s in the future changes nothing and opens no gap (`tripStateReducer.ts:422`). The open gap is stored as `gnssGap: {sessionId, since, until, hiddenThrough}` on the node and `gnssGapSince` in `active_rides`.

While a gap is open and the next stop is not reached, the reducer looks at later stops in order and credits the stops before the first one that is (`tripStateReducer.ts:711`):

1. **Feasible**: route distance to it, minus 40 m, is coverable at 25 m/s (90 km/h) within the gap (`tripStateReducer.ts:642`). The search stops at the first infeasible stop.
2. **Strongly observed**: reached and either travelled through or within 8 m (`tripStateReducer.ts:615`). The terminal also counts when the bus stands within the 120 m completion radius (Section 7.7), if no other stop and no leg still to be driven, other than the last one, lies within 240 m of it. Without this, a bus whose last bend does not follow the line between the last two stops stood at the terminal while its ride stayed open.
3. **Not a revisit too soon**: a stop sharing a passed stop's location (within 80 m) needs a gap at least as long as max(10 s, route distance from the last passed stop / 25 m/s) (`tripStateReducer.ts:688`).
4. **Shared locations resolved**: if a later copy of the stop lies within 80 m (out-and-back), the copy is chosen by gap length, by a fix within 8 m of exactly one pin, or by the direction of travel; a terminal copy defaults to the later one. If none decides, nothing is credited and the gap stays open (`tripStateReducer.ts:657`).

A later stop on a leg the ride has not driven yet is never the target (Section 7.5). Credited stops are recorded as `skipped_gnss_gap` when the outage could have hidden them, and as `passed_unobserved` otherwise (see below, `tripStateReducer.ts:677`). While a fix still sits at a passed location that a later stop shares, the gap start is moved to the current fix (at most every half revisit time), so a long dwell cannot age into a revisit (`tripStateReducer.ts:694`). The cost is linear in the number of stops (`tripStateReducer.ts:590`).

Observing any stop closes the gap. Once telemetry is continuous again, the reducer also bounds which stops the outage could have hidden (`tripStateReducer.ts:451`, `tripStateReducer.ts:464`):

1. **Outage end**: the first reliable fix after the outage counts once the next fix forms a continuous segment with it (both reliable, at most 10 s and 250 m apart). Its sample time is stored as `until`. Any later miss clears it, and so does a fix with no earlier fix on record (a restart).
2. **Outage reach**: when `until` is first set, `hiddenThrough` is the highest stop index, from the next expected stop on, that meets three conditions:
   - its route distance from the next expected stop is within `(until - since) x 25 m/s + 40 m`;
   - its straight-line distance from that first fix is within the same distance;
   - it lies no further along the route than that first fix, plus 40 m.

   A stop the outage hid was passed during it, so a stop still ahead of the first fix is never counted, however close it is. The fix's place along the route is its nearest point on a leg the bus could have reached. Where the route passes the same place again (out-and-back or loop), the latest leg about as near counts (within 80 m, and not short of its start), so an ambiguous fix never ends the gap early. `hiddenThrough` is stored with `until`.
3. **Nothing hidden**: if no stop qualifies, the gap closes at once (`tripStateReducer.ts:502`). Later misses are then credited by Section 7.5.
4. **Labels**: otherwise the gap stays open, however long that takes, until a stop is observed or the next expected stop has moved beyond `hiddenThrough` (by the drive-past credit below), which closes it on the next fix as in item 3. When the gap search credits stops, those at or below `hiddenThrough` are `skipped_gnss_gap` and those beyond it are `passed_unobserved`. A stop the outage hid keeps the `skipped_gnss_gap` label when the next stop is reached minutes later, and a single bad fix far from any stop no longer turns every later miss into a GNSS-gap skip.

Once the outage has ended (`until` is set, telemetry continuous again) and nothing else is credited on a fix, the drive-past rule of Section 7.5 also applies while the gap is open. A next stop the outage could have hidden (at or below `hiddenThrough`, or any stop when the outage was not measured) is credited as `skipped_gnss_gap`, any other as `passed_unobserved` (`tripStateReducer.ts:755-765`). Without it, a ride whose remaining pins, the terminal included, all lie more than 40 m from the road would never observe a stop after an outage or a restart, and would never complete.

A gap seeded at a restart, or re-anchored at a revisited location, starts at its own first fix, so its outage cannot be measured. It has no `hiddenThrough`: it stays open until a stop is observed, and every stop it credits, by the gap search or by the drive-past rule, is `skipped_gnss_gap`.

### 7.7 Terminal arrival and completion

The terminal stop requires `hasDepartedOrigin`, a `stopped` fix with HDOP 0 to 4, speed at most 2.5 km/h and a position within `TERMINAL_COMPLETION_RADIUS_M` (120 m) of the pin and at least as close to it as to the previous stop, or anywhere once the bus has passed within 40 m of the pin moving in the route's direction (the pass is stored as `passedAt`). The admin-only return after a ride (#662) tracks only its first and last stop, so the straight line between them says nothing about the road into the terminal: there the pass needs a moving segment of at least 4 m through the corridor but no heading test (`directTerminalLeg`). The first such stopped fix starts `terminalArrival: {startedAt, lastSampledAt}`. A later qualifying fix no more than 60 s after the previous one extends it, and completion is confirmed when the evidence spans `TERMINAL_ARRIVAL_CONFIRMATION_MS`, default 10 s, minimum 1 s (`tripStateReducer.ts`).

On completion one Firestore transaction (`tripStateEngine.ts:1348`):

- merges `completed_trips/{sessionId}`;
- sets the session `completed` with `terminalArrivalConfirmedAt`, `endTime` and missing `stopsReached`;
- deletes the matching `active_rides` document and bus lock;
- writes the `terminalJourney` checkpoint on `bus_locations/{busId}` for the automatic turnaround.

The node then gets `tripState: completed`, `completedAt`, `turnaroundEligibleAt` and `lastCompleted*`. After 30 s it is retired to `status: offline` (`tripStateEngine.ts:1555`).

### 7.8 Current stop (`atStopIndex`)

`visitedStopIndex` (`tripStateReducer.ts:876`) gives the stop the bus is at now, so passengers see "At B" on arrival rather than at the next stop. It needs a reliable fix at most 60 s from the server time (`tripStateEngine.ts:1253`).

| Ride position | `atStopIndex` |
|---|---|
| `completed` | Terminal index |
| Index 0, not departed, within 40 m of the origin | 0 |
| Index is the terminal, departed, within 40 m of it and at least as close to it as to the stop before it | Terminal index (completion being confirmed) |
| Otherwise, within 40 m of the stop just reached and that stop was not credited unobserved | Index minus 1 |
| Any other case | `null` |

The node stores `atStop: {sessionId, index}`; the public projection exposes `atStopIndex` only when `sessionId` matches (`backend/src/services/liveBusProjection.ts:81-85`).

The terminal row uses the same rule as completion (Section 7.7). A terminal whose 40 m corridor reaches back over the stop before it (a short last hop, or a U-turn pair across the road) is reported only once the bus is at least as close to the terminal as to that stop, so a bus dwelling at the stop before the terminal is shown at that stop, not at the terminal (`tripStateReducer.ts:890-894`).

### 7.9 Durable progress evidence

`missingStopHistory` (`backend/src/services/rideProgressHistory.ts:12`) adds a `stopsReached.{index}` entry for every passed stop that has none. Existing entries are never rewritten.

| `evidence` | Meaning | Passenger label |
|---|---|---|
| `gnss_progress` | Observed in the arrival corridor | `Passed` |
| (absent) | Legacy entry, or stop 0 recorded at an `in_service` start | `Passed` |
| `recovered_checkpoint` | Index restored from `active_rides` after a restart; the time is the repair time | `Passed` |
| `skipped_gnss_gap` | Credited while a GNSS gap was open (Section 7.6); not observed | `Passed · not confirmed` |
| `passed_unobserved` | Missed with telemetry running; credited by a later stop, or once the bus has driven past it | `Passed · not confirmed` |

The live node also carries `unobservedStops: {sessionId, indices}` with both unobserved kinds, published as `unobservedStopIndices` (at most 500 entries) (`tripStateEngine.ts:1270`, `liveBusProjection.ts:86-94`). Browsers derive the per-stop state `passed`, `unobserved`, `at`, `next` or `upcoming` from `currentStopIndex`, `atStopIndex` and `unobservedStopIndices` only, never from proximity (`frontend/src/lib/stopProgress.ts:25`).

### 7.10 Reducer outline

```text
reduce(fix, previous, ride):
  if fix unreliable or stale: keep state; carry or open gap; return
  segment_start = previous if previous is at most 10 s old
  if pre_departure:
    if not departed(fix): return pre_departure
    leaving_origin = true
  if in_service or leaving_origin:
    next = max(1, index) if departed else index
    if gap open and next stop not reached: credit later stop after gap   (7.6)
    elif gap open: resolve shared copy of next stop                      (7.6)
    if no gap and next stop not reached: credit passed_unobserved        (7.5)
    if (no gap or outage ended) and nothing credited and driven past next:
      credit next (skipped_gnss_gap if the outage could hide it)         (7.5, 7.6)
    while next stop reached in order:                                    (7.4)
      if next is terminal: confirm terminal arrival or return            (7.7)
      next += 1
    close gap if any stop was observed, or if the outage hid nothing     (7.6)
  return state
```

## 8. Arrival time estimates

The passenger map computes estimates in the browser (`frontend/src/components/maps/PassengerMap.tsx:571`, `frontend/src/lib/busEta.ts:145`). For each bus whose health is `live` or `delayed` (Section 9), and for each stop from `currentStopIndex` onward. For a bus on a dynamic reroute whose `firstStopIndex` is ahead of `currentStopIndex` (stops it had passed were left out, Section 5.3), the stops start at `firstStopIndex` instead: the stops before it are behind the bus and get no estimate, and the dwell counts from the first planned stop (`etaItineraryStartIndex`, issue #659).

```text
distance = max(0, stop position - bus position) along the bus's own path
speed    = the bus's price speed (below), never under 25 km/h
eta      = now + distance / speed + 45 s * (stops before it)
eta      = max(eta, previous published stop's eta + 45 s)
```

Stop positions come from the same ordered itinerary as the route line. When the path cannot be cut into one leg per stop (a stop more than 100 m off the road, or two stops on one point), each stop is still placed at or after the previous stop, so a loop or return road never prices a later stop on an earlier visit. A stop behind or beside the bus is 0 m away, never the size of the gap behind it, and the estimates never fall along the stop list. The bus is placed on the leg to its next stop; when it has run past that stop before `currentStopIndex` moves on, it is placed on the rest of the path, never before that leg. A stop the road estimate cannot place, or every stop while the bus cannot be placed on its path, takes the quick estimate below.

The **quick estimate** (`quickStopArrivals`, `frontend/src/lib/quickStopArrivals.ts`) needs only the bus's position, its next stop and the route: straight lines from the bus through each stop ahead, times the route's saved road distance over its straight-line length (1.3 when that ratio is outside 0.95 to 3), at the same price speed and dwell. It uses no road line, map or Google call, so every stop has an ETA with the first live fix, before the map has loaded, while a reroute's line is loading, and while the bus is off its line. Replayed on the ride of 2026-12-14 it missed the next stop's real arrival by a median 1.4 min, against 1.2 min for the road estimate, which was missing for 31% of the fixes. While it stands in for a missing road estimate it is moved by how far the two last were apart for that ride (`QuickArrivalAlignment`), so the minutes do not jump each time one takes over (#667). It never triggers boarding.

The speed is smoothed per bus (`frontend/src/lib/vehicleEtaSpeed.ts`). Fixes under 5 km/h are ignored, so no walking-pace or standstill value is ever used. The smoothed speed is the mean of the bus's moving speeds, at least 25 km/h. It is stable once the bus has at least 4 moving fixes spanning at least 45 s and the last 3 smoothed speeds are within a ratio of 1.2 of each other (#666); until then it is not used. The window is the last 150 s of moving time, not of clock time: the time after a moving fix counts in full, so a tracking gap while the bus moves ages the samples, but the time after a fix under 5 km/h does not, so a bus waiting at a light, in a queue or at a stop keeps the speed it last moved at. No fix older than 10 minutes is used (`ETA_SPEED_MAX_AGE_MS`). The mean is taken over the samples kept in the window, and a mean that changes only because an old sample expired is checked against the same ratio before it is used. On the ride of 2026-12-14 a clock-time window emptied during a 167 s queue, so the next stop showed "Calculating" for 113 s after the bus moved again, and samples expiring while the bus stood still counted a stop's estimate down by 5 minutes with the bus not moving.

Until the smoothed speed is stable, the estimate is priced at the route's planned speed: its saved road distance over its saved drive time in the ride's direction (`distanceMeters` and `duration`, or `reverseDistanceMeters` and `reverseDuration`), at least 25 km/h and at most 50 km/h (`plannedEtaSpeedKmh`, `vehicleEtaSpeed.ts:27`, `PassengerMap.tsx:349`). A route without a usable plan is priced at 25 km/h. So a live bus shows an estimate as soon as the map opens, never "Calculating" for want of a speed. Once the smoothed speed is stable, a faster one is used at once. A slower one is blended in by the share of the 150 s window its samples cover, so it is used in full only when the window is full, and a passenger who has just opened the map does not see every minute rise together (`VehicleSpeedSmoother.priceKmh`, `vehicleEtaSpeed.ts:74`). When the smoothed speed stops being stable the estimate is priced at the plan again, and the carried times below keep a displayed minute from rising. On the ride of 2026-12-14 waiting for a stable speed showed "Calculating" for 45 s or more after every opening of the map. Replayed, an opening at the start of each screen-recorded clip showed it for 62% and 97% of the clip, as the bus had just stood still after Guest house and in a 164 s queue.

The smoothed speed is kept per route, bus and session for as long as the passenger screen is open (`VehicleSpeedHistory`, `vehicleEtaSpeed.ts:126`, `frontend/src/components/passenger/PassengerWorkspace.tsx:281`), not per map view (`frontend/src/components/maps/PassengerMap.tsx:345`). Leaving the tracking view and opening it again keeps it, as does the map starting again when the first live snapshot chooses the bus, and a stable speed prices estimates at once. The history is fed only while the map is open: after more than about 150 s away from a moving bus its samples have left the window, and the estimates are priced at the plan until 4 new moving fixes over 45 s arrive, as on a first open. A new session starts a new history. A bus that leaves the map's bus list is forgotten, including when the passenger chooses another bus or direction, and at most 32 bus rides are kept. A route edit during a ride does not reset it.

While a live bus moves at normal speed (its latest fix at 15 km/h or more), a one-minute wobble in the estimate does not raise a stop's displayed minute (`EtaCarryForward`, `vehicleEtaSpeed.ts:179`). Each stop keeps a ceiling, the end of the whole minute it last showed, that only lowers, so a dip in the smoothed speed cannot turn 8 minutes into 9 and the label counts down on its own through the wobble. The shown time never sits more than one minute before the estimate, and neither does the stored ceiling. A bus slower than its price speed falls behind every estimate: its label follows the estimate one minute early rather than counting down at clock speed, and a rise of more than a minute shows, less that minute. In a stop's last minute (an estimate 60 s or less away) the estimate shows as is, so a stop shows 1 or 0 minutes only when its estimate does.

The carried times are dropped, and the estimate shows as is, when the latest fix is under 15 km/h (a red light, a jam); after a tracking gap, that is when the latest fix is more than 12 s old (`LIVE_DELAYED_MS`) or came more than 12 s after the previous one; while the bus's health is not `live`; whenever the map skips the bus; and when the route version, session or direction changes. Boarding signals use the estimate itself, never the carried time.

Boarding reads the same estimate before any time is carried, at the price speed above. The map tells the From → To bar, never the passenger, which stops are a minute or less away (`withinMinuteStopIds`) and which the bus has reached on the road (`arrivingStopIds`), both rounded up as the published minutes are. The bar's one-minute boarding attempt and its second try at the stop's point fire on these exactly as on a published 1 or 0 minutes. Neither is sent while estimates are unavailable.

The estimate is responsive only. The delay an administrator sets in Live Ops is not added to it. No admin-set stop time feeds it: individual stop times appear only in the Routes tab's published schedule, and a Live routes card may show only the timetable's span as the route's duration.

| Rule | Value | Source |
|---|---|---|
| Speed floor | 25 km/h | `frontend/src/lib/etaConstants.ts:1` |
| Speed smoothing | Last 150 s of moving time (a gap after a moving fix counts, standing still does not); no fix older than 10 min; moving means 5 km/h or more; stable after 4 fixes over 45 s with the last 3 speeds within 1.2x | `vehicleEtaSpeed.ts:5`, `vehicleEtaSpeed.ts:7`, `vehicleEtaSpeed.ts:50` |
| Price speed | Route's planned speed (25 to 50 km/h; 25 km/h with no plan) until the smoothed speed is stable; then a faster smoothed speed at once, a slower one blended in by its share of the 150 s window | `vehicleEtaSpeed.ts:27`, `vehicleEtaSpeed.ts:74`, `PassengerMap.tsx:349` |
| Speed history | Per route, bus and session while the passenger screen is open; at most 32 | `vehicleEtaSpeed.ts:126`, `PassengerWorkspace.tsx:281` |
| No rise from a one-minute wobble | Live bus, latest fix 15 km/h or more; ceiling per stop, never more than 60 s before the estimate; the estimate as is in its last minute | `vehicleEtaSpeed.ts:150`, `vehicleEtaSpeed.ts:197`, `PassengerMap.tsx:599` |
| Carried times dropped | Fix under 15 km/h; fix more than 12 s old or 12 s after the previous; health not `live`; bus skipped; new route version, session or direction | `vehicleEtaSpeed.ts:189`, `PassengerMap.tsx:616` |
| Boarding signals | From the estimate, never the carried time | `PassengerMap.tsx:588` |
| Dwell per intermediate stop | 45 s | `busEta.ts:165` |
| Several buses | Earliest estimate per stop | `PassengerMap.tsx:605` |
| Display | Whole minutes, rounded up | `PassengerMap.tsx:624` |
| Recalculation | On each new snapshot, every 15 s, and when a bus becomes or stops being trackable | `PassengerMap.tsx:630`, `PassengerMap.tsx:648`, `PassengerMap.tsx:479` |
| Rerouted bus | Quick estimate until its reroute geometry has loaded | `PassengerMap.tsx:530` |
| Before the map publishes | Quick estimate from the page itself, marked `provisional` | `PassengerWorkspace.tsx`, `quickEstimates` |

Estimates are heuristic. They use no live traffic data and no historical speeds; the planned speed comes from the drive time saved with the route.

## 9. Live bus health

### 9.1 States

`liveBusHealth` (`frontend/src/lib/liveBusHealth.ts:43`) gives one answer, shared by the header, map notice, marker, estimates and boarding, to the question of whether the shown location is live. Transport freshness and GNSS validity are separate inputs; ride lifecycle is not one.

```mermaid
stateDiagram-v2
  [*] --> live: packet received
  live --> delayed: no packet for more than 12 s
  delayed --> lost: no packet for more than 30 s
  live --> gnss_lost: loss packet or uncertain fix
  delayed --> gnss_lost: loss packet or uncertain fix
  gnss_lost --> live: reliable fix received
  delayed --> live: packet received
  lost --> live: packet received
  live --> offline: deviceState offline
  lost --> offline: deviceState offline
  offline --> live: packet received
```

Figure 4. Live health of one bus as seen by a browser.

| State, checked in order | Condition | Title shown | Source |
|---|---|---|---|
| `offline` | `deviceState` is `offline` | Tracker offline | `liveBusHealth.ts:50` |
| `gnss_lost` | `signalState` is `gnss_lost` or `motionState` is `uncertain` | GPS signal lost | `liveBusHealth.ts:39` |
| `lost` | No valid receipt time, or age more than `SIGNAL_LOST_MS` | Live tracking lost | `liveBusHealth.ts:53` |
| `delayed` | Age more than `LIVE_DELAYED_MS` | Updates delayed | `liveBusHealth.ts:56` |
| `live` | Otherwise | Live | `liveBusHealth.ts:56` |

`gnss_lost` holds through the silence after a loss packet, because the cause is known.

| Constant | Value | Source |
|---|---|---|
| `BUS_EXPIRY_MS` | `NEXT_PUBLIC_BUS_EXPIRY_MS`, default 300 s: retention of a last known point, except a ride in service | `frontend/src/lib/liveBusFreshness.ts:11` |
| `SILENT_RIDE_RETENTION_MS` | 90 min: how long passengers keep an unpaused ride in service after its last fix. The backend uses the same value for the catalog's `inServiceReceipts` | `liveBusFreshness.ts:21`, `frontend/src/lib/liveBusSnapshot.ts:31` |
| `SIGNAL_LOST_MS` | min(30 s, half of `BUS_EXPIRY_MS`) | `liveBusFreshness.ts:29` |
| `LIVE_DELAYED_MS` | min(12 s, `SIGNAL_LOST_MS`) | `liveBusFreshness.ts:30` |
| Accepted receipt skew | `backendReceivedAt` is used when it lies from 10 s before to 10 s after the fix time, else the fix time, so a fix that arrived late is aged from its sample (BX-12) | `liveBusFreshness.ts:35-51` |
| Future tolerance | A receipt more than 10 s ahead of the server clock is invalid | `liveBusFreshness.ts:57` |

Age is measured on the server timeline: `serverNow()` is the device clock corrected by the RTDB `.info/serverTimeOffset` estimate (`frontend/src/lib/serverClock.ts:16`).

### 9.2 Deadline clock

`useLiveHealthClock` (`frontend/src/hooks/useLiveHealthClock.ts:16`) sets one timer to the next instant at which any watched bus can change state without new data: receipt plus 12 s, plus 30 s, or plus `BUS_EXPIRY_MS` (`liveBusHealth.ts:63`). While a bus is degraded it also refreshes every 5 s so that the age text keeps counting; from 5 minutes on, the text gives the clock time of the last fix instead. It re-evaluates on tab focus, visibility and network return. The browser therefore degrades a silent bus on time even when the backend has stopped and no snapshot arrives.

### 9.3 What the passenger interface withholds

| Item | `live` | `delayed` | `gnss_lost` | `lost` or `offline` | Source |
|---|---|---|---|---|---|
| Arrival estimates | Shown | Shown, with "ETAs may be late" | Withheld | Withheld | `PassengerMap.tsx:517-518`, `liveBusHealth.ts:107` |
| "Bus is here" (`atStopIndex`) | Shown | Shown | Withheld | Withheld | `PassengerMap.tsx:668-669` |
| Marker | Live | Live | Marked GPS lost | Marked signal lost | `PassengerMap.tsx:805-808` |
| New boarding (bus selectable) | Allowed | Allowed | Withheld | Withheld | `frontend/src/lib/passengerAvailability.ts:10` |
| Ride chat | Available | Available | Available | Available: it follows the open ride the passenger joined | `frontend/src/components/passenger/PassengerWorkspace.tsx:740` |

Boarding and ride chat are also withheld while `automaticServicePaused` is `true`, while the browser's RTDB connection is down or no live snapshot has arrived since it opened or resumed (`frontend/src/hooks/useRTDBResume.ts:190`), and after a live read error (`PassengerWorkspace.tsx:714`). The map notice shows the worst state among the route's buses (`PassengerMap.tsx:663-666`). Stop progress from `currentStopIndex` stays visible in every state.

### 9.4 What the administrator interface withholds

The Live Ops dashboard uses the 30 s threshold only, re-evaluated every 15 s (`frontend/src/components/admin/DashboardPanel.tsx:772`). A ride whose node is `offline` or silent for more than 30 s shows **Service paused** instead of its trip state (`DashboardPanel.tsx:77-80,103-105`) and is left out of the in-service, awaiting-start and direction-pending counts (`DashboardPanel.tsx:777`). Its marker stays at the last known location, however old, in the offline colour (`DashboardPanel.tsx:414`), and the delay buttons are disabled until the receiver reports again. **End ride early** and live chat stay available for such a ride: chat follows the open session, not the tracker (`DashboardPanel.tsx:587`). The Live Ops map draws no route lines, only the traffic layer and the bus markers, so the map never shows a paused ride's route as active (`DashboardPanel.tsx:949`).

### 9.5 Backend staleness

The leader's stale sweep reads one page of 25 nodes ordered by `timestamp` each second until it has covered every node older than the cutoff, then waits `BUS_STALE_MS` or 60 s, whichever is shorter, before the next pass (`STALE_SWEEP_MAX_INTERVAL_MS`). A cycle fixes its cutoff when it starts, so a bus that falls silent just after a cutoff is marked offline within `BUS_STALE_MS` plus 60 s (`tripStateEngine.ts:1643`, `staleBusSweeper.ts:4`, `staleBusSweeper.ts:79`). A node silent for longer than `BUS_STALE_MS` (default 300 s, minimum 90 s, `tripStateEngine.ts:118`) is marked `deviceState: offline`, `signalState: lost` when it carries an active ride, and removed otherwise. The browser thresholds of Section 9.1 do not depend on this sweep.

When the stale sweep marks a ride's node offline, or a ride's node is removed, the engine writes the last raw fix to the session as `lastKnownLocation` and records the loss once per fix: `lastSignalLostAt` and a `connectionEvents.lost_<sampledAt>_<seq>` entry of type `signal_lost` (`<seq>` is 0 when the fix has none). An engine restart replays every live node; a replayed fix whose entry already exists keeps its original loss time, and so does the later removal of a node already marked offline (`tripStateEngine.ts:623`). The replay of an offline node whose fix is more than 60 s from the server clock also skips the durable lifecycle write to `active_rides` and the session, so the replay does not count as activity for the abandoned-ride timeout of Section 6.6 (`tripStateEngine.ts:1259`).

## 10. Design rationale

| Decision | Reason |
|---|---|
| 40 m arrival corridor | Stop pins sit in bays or lanes beside the road and receiver error is several metres (a 15 m corridor missed stops 26 to 45 m away on the 2026-12-01 ride). In the field ride of 2026-10-29 a 2.5 m corridor was never entered ([evidence](../testing/PASSENGER_FIELD_RIDE_REPAIRS_2026_10_29.md)). Ordered consumption prevents early credit, and the offside gate keeps a far-kerb pass from counting as an arrival. |
| Offside gate on forward rides only | A route has one set of pins, placed on the forward bus's near kerb. A reverse ride passes them from the other carriageway, so gating it would refuse every drive-past on a divided road and strand the ride. |
| A GNSS gap labels as skipped only the stops its outage could have hidden | One untrusted fix (HDOP 6) far from any stop opened a gap, and stops missed minutes later with continuous 1 Hz telemetry were labelled `skipped_gnss_gap` (synthetic case). In a variant of the rebuilt 2026-12-01 field ride with a 15 s implausible hold injected near Sidharth Icon, the gap stayed open for 15 min and labelled 9 stops `skipped_gnss_gap`; the field ride itself recorded no `skipped_gnss_gap`. A time limit on the gap would mislabel a stop that a real outage hid whenever the next stop is reached more than that time later, so the label follows the outage's reach instead. |
| Unobserved credits never count as arrivals | A passenger or report must be able to tell an observed arrival from an inference. |
| Speed-plausibility penalty limited to shortcut candidates and fresh anchors | A global penalty pulled a braking bus backward after a gap and caused a false reroute; on ordinary roads along-route and straight-line progress agree. |
| Arrival speed window counts moving time and outlives the map view | The ride of 2026-12-14 was replayed fix by fix through the passenger map's code. With a clock-time window a passenger who kept the map open saw "Calculating" for 7.7% of the ride (one 113 s spell after a queue), and every opening of the map showed it for 45 s or more (median 45 s, worst 256 s). Counting moving time cut the first to 2.5% with no spell after the departure, and the mean absolute error of the estimates from 174 s to 167 s; estimates 20 minutes or more ahead that the bus beat by more than 2 minutes rose from 15% to 19%, nearer ones did not. Keeping the history across openings shows estimates at once to a passenger who comes back within about 2 minutes. A mean that includes standing time would cut the early bias further (103 s to 66 s on average) but let the bus beat more estimates by over 2 minutes (12% to 18%), so it was not adopted. |
| Arrival estimates priced at the route's planned speed until the measured speed is stable | On the ride of 2026-12-14, replayed fix by fix with the map opened afresh every 30 s (138 openings), waiting for a stable speed showed the first estimate a median 45 s after opening (90th percentile 106 s, worst 210 s), and 99.3% of openings showed "Calculating" for more than 10 s while the bus was live. The code before the stable speed (#738) showed one at once from the latest fix, but raised displayed minutes 1,153 times at normal speed with the map kept open, against 5. Pricing at the planned speed (26.9 km/h on that route) shows the first estimate within 1 s of opening while the bus is live; the only longer waits were during signal loss. The mean absolute error stays about the same (162 s against 157 s over the first 10 minutes after opening, 170 s against 167 s with the map kept open), as does the share of estimates the bus beat by more than 2 minutes (13.7% against 14.8%, 13.8% against 14.0%), and displayed minutes rose at normal speed 5 times with the map kept open, as before. Pricing at the 25 km/h floor instead let the bus beat 22.8% of the first estimates a passenger saw by more than 2 minutes, against 11.3%. Switching straight to a slower measured speed raised displayed minutes by 2 or more at once 7 times; blending it in did not. |
| A quick estimate until the road one exists | On the ride of 2026-12-14 the bus was off its drawn line, so without a road estimate, for 31% of the fixes, and each reroute blanked the list until its line had loaded. The bus's position, its next stop and the route's saved road distance are on the page with the first live fix and miss the next stop by a median 1.4 min, against 1.2 min for the road estimate. |
| Turn back judged on a 400 m corridor, by the nearest point of each pass | Drivers use parallel roads. With 60 m the healthy ride of 2026-12-14 would have ended at 18:14, although 228 simulated days had shown nothing: a simulated bus follows the drawn line. Movement rules are therefore checked on the recorded rides too. |
| No rule on moving away from the final stop | It would be quicker, but on the healthy last leg of 2026-12-14 the driver's own road led 1.26 km away from it first. |
| Only `OFF_ROUTE` and `REROUTING` are announced | Ambiguous junction matches produced flapping notices. |
| Browser-side deadline clock for health | Silence carries no event. A server-side signal cannot reach the browser when the backend or network is the failed part. |
| Pure reducer with persisted evidence | `terminalArrival`, `gnssGapSince` and the stop index survive restarts and leadership changes because the caller persists them. |

## 11. Constraints and risks

- The corridor, offside gate and matcher penalty are validated on synthetic tracks only; a field ride on a divided road with a U-turn is still required ([evidence](../testing/PASSENGER_FIELD_RIDE_REPAIRS_2026_10_29.md)).
- The offside gate assumes left-hand traffic and pins on the forward bus's near kerb (`tripStateReducer.ts:135`). A reverse ride is not gated, so on an out-and-back itinerary with a pin for each kerb it can credit the other direction's pin; per-direction pins would remove this.
- The outage reach (Section 7.6) is an upper bound: a stop within it that was really missed after telemetry resumed is still labelled `skipped_gnss_gap`. A restart's gap, whose outage is not measured, labels everything it credits `skipped_gnss_gap`.
- On side-road spurs where both directions share one road and identical pins, a stop can still be credited early.
- Straight legs between stops stand in for road geometry in the direction tests of Sections 7.5 and 7.6, so a strongly curved road between two stops weakens them.
- Fixes without HDOP (older firmware schemas) never confirm a deviation and never complete a ride.
- Arrival estimates ignore live traffic and assume a 25 km/h floor. Until a bus's speed is stable they use the route's saved drive time, a car's time for the traffic when the route was saved, so they can run early on a slow bus or in heavy traffic until the measured speed has been blended in, over about 2.5 minutes of moving. Where the plan is well above the bus's speed, displayed minutes rise meanwhile: in a synthetic case a 50 km/h plan for a bus at 15 km/h took a stop from 10 to 15 minutes in 90 s, one minute at a time. On the route of the 2026-12-14 ride the plan is 26.9 km/h. A route saved without a distance or drive time is priced at 25 km/h.

## 12. References

[1] IEEE, "IEEE Standard for Information Technology: Systems Design, Software Design Descriptions," IEEE Std 1016-2009, 2009.

[2] Google, "Method: computeRoutes," Routes API reference, developers.google.com/maps/documentation/routes/reference/rest/v2/TopLevel/computeRoutes. Accessed: 2026-10-30.
