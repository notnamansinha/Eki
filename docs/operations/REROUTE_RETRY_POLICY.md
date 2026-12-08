# Live Reroute Retry Policy

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-018 | 3.0 | Current | 2026-12-08 |

## 1. Purpose

When a bus is confirmed off its route, the backend asks Google Routes for new geometry from the bus to the remaining stops. This document describes how the backend limits those billable requests after failures, per ride and per process.

## 2. Scope

The document covers the per-ride backoff stored in RTDB, the process-wide provider circuit, recovery of lost claims, and the checks on returned geometry. The departure route (bus to the first stop), switched by `LIVE_DEPARTURE_ROUTES_ENABLED` (default `true`), uses the same queue and circuit and is attempted at most three times per ride context. How a bus becomes `OFF_ROUTE` is described in [tracking algorithms](../design/TRACKING_ALGORITHMS.md). Admin route computation uses a separate pool, described in [route geometry reads](ROUTE_GEOMETRY_READS.md).

## 3. Behaviour

### 3.1 Trigger

Only a fresh accepted fix can start a reroute. There are no retry timers, old positions are never replayed, and ingestion never waits for routing. At most two reroutes run at once per process (Section 4); for each ride only the newest pending fix is kept.

### 3.2 Per-ride backoff

Each active ride stores `rerouteRetry` in its live record: a context fingerprint, the consecutive attempt count `failures`, and `nextAttemptAt` in server milliseconds. The fingerprint covers the session, direction, live route version, route configuration version and geometry signature.

The claim transaction moves the ride from `OFF_ROUTE` to `REROUTING` and reserves the next delay before the provider call, so a lost failure write or a restart cannot shorten it. A failed request extends the delay from its completion time. The jitter value is chosen once, outside the transaction callback, because RTDB can rerun the callback.

The delay uses equal jitter: a random value between half and all of an exponential ceiling.

| Consecutive failures | Delay before the next attempt |
|---|---|
| 1 | 5 to 10 s |
| 2 | 10 to 20 s |
| 3 | 20 to 40 s |
| 4 | 40 to 80 s |
| 5 | 80 to 160 s |
| 6 or more | 150 to 300 s |

The count saturates at 32. Telemetry keeps updating during the backoff, and the backoff survives process restarts and is shared by all replicas because it lives in RTDB.

These events clear `rerouteRetry`: a published reroute, a confident return to the route, and a change of session, direction or route geometry. A queued request carries its expected session, so a replacement session cannot inherit it even when the route version matches. Request ID, session, version, active status and direction are rechecked before a failure or success is written.

### 3.3 Provider circuit

A process-wide circuit opens after five consecutive failed provider operations. The first pause is 30 to 60 s. While open, requests are rejected without a provider call. After the pause one probe may run; success closes the circuit and a failure doubles the pause, up to 150 to 300 s. A late response from an earlier circuit generation cannot close a newer one.

A rejected RTDB claim, an invalid itinerary and a geometry publication error do not count as provider failures. Calls already dispatched may finish after the circuit opens. The circuit is local to each replica and resets on restart: it is a failure budget, not a global billing quota. One operation can contain several provider calls for a long itinerary.

### 3.4 Lost claims

A `REROUTING` claim whose `lastRerouteAttemptAt` is missing or more than 60 s old is treated as lost, for example after a replica restarted between claim and release. The next accepted fix evaluates the ride as `OFF_ROUTE`, so a ride that is still off route can claim a new request, subject to the backoff and the circuit. A late result from the lost request fails its request-ID check.

### 3.5 Geometry checks

The backend publishes provider geometry only when it decodes to at least two points and, for a deviation reroute, the triggering fix matches it within the 45 m route match distance. Otherwise the request is released as failed under the ride backoff, although the provider call counts as a success for the circuit. Without this check, geometry that did not start at the bus would be published, the next fix would be off route again, and because publication clears the backoff, every fix would dispatch a new billable request. If stop progress changes while the request is in flight, the result is not published and the ride retries the current itinerary under the same backoff. The itinerary leaves out at most two leading stops the bus has clearly passed along its configured road, never the terminus (issue #659; rule in [tracking algorithms](../design/TRACKING_ALGORITHMS.md) Section 5.3); the in-flight check still compares `currentStopIndex` itself.

### 3.6 Success rate guard

The backoff above limits failed requests only. A ride that keeps leaving each new line used to be rerouted successfully on every confirmation (87 geometry versions on the 10-20 field day). The claim transaction now also checks `rerouteGuard` on the live record: `{sessionId, sessionCount, leg, legCount, notBefore}`, where `leg` is a hash of session and direction.

| Rule | Default | Setting |
|---|---|---|
| Minimum time between two reroutes of a ride, counted from the previous attempt, successful or failed | 60 s | `REROUTE_MIN_INTERVAL_S` |
| Reroutes per leg (session and direction) | 10 | `REROUTE_MAX_PER_LEG` |
| Reroutes per ride (session), across all its legs | 20 | `REROUTE_MAX_PER_RIDE` |
| No reroute when only the final stop remains and the bus is within this distance of it, or has been during the leg | 300 m | `REROUTE_TERMINUS_RADIUS_M` |

- Counting happens when the billable call is claimed, so a failed call still counts. The interval starts at the claim, so a failed attempt is spaced like a successful one (issue #660).
- A different session starts a fresh guard; a different leg restarts only the leg count. The guard is never cleared by a successful reroute, by returning on route or by a direction reset, and survives a restart.
- A reached cap is reported as `leg_cap` or `session_cap` even inside the interval, because it lasts the rest of the leg or session.
- The terminus guard also holds after the bus has been within the radius with only the final stop left and drove on without the ride completing. The matching transaction records the first reliable fix there in `rerouteGuard.terminusReachedAt`, for that leg only, whether the bus was on route or not. It records only a bus that is at the terminus along its configured road (at most the radius of road left, or past it), not one whose road merely passes within the radius earlier and comes back later; such a bus is still rerouted outside the radius.
- Departure routes (Section 5.5 of the tracking algorithms) are exempt: they neither count nor start the interval.
- A held reroute only declines the claim. The ride stays `OFF_ROUTE`, the last drawn line stays, and telemetry and the bus marker are never blocked. The terminus guard skips scheduling instead.
- Exception: when a cap (per leg or per ride) holds while the ride is off a dynamic line, the claim returns the ride to the configured line as a new route version with no Routes call. Without this the last dynamic line stayed drawn, and the ride `OFF_ROUTE` on its own road, for the rest of the leg. The interval hold keeps the last line.
- Logs and health: one `routes_call` line per Google Routes request (`trigger` of `reroute` or `departure`, `outcome` of `success` or `failure`) and one `reroute_held` line per leg and reason (`interval`, `leg_cap`, `session_cap`, `terminus`). An itinerary of more than 25 intermediate stops is sent as several requests, and each is counted and logged with its own outcome; a request that is never sent (invalid coordinates, no API key) is not. The log message carries the event name; lines hold no positions, polylines or keys. `/api/health` shows the counters under `telemetry.routeProcessing.rerouting.guard` (`routesCalls`, `held`, `passedStopsSkipped`, the passed stops left out of itineraries, and `ridesCapped`, the rides flagged at a cap; process-local, reset on restart). Admin route saves and previews (`backend/src/routes/polyline.ts`) and the seed script call Routes directly and log no `routes_call` line, so on a day with an admin save Monitoring's ComputeRoutes count is higher than the `routes_call` count.
- The per-leg cap is held as `leg_cap` and the per-ride cap as `session_cap`. The first hold of either cap in a session, whether or not it also returned the ride to the configured line, records the ride once, with that cap's limit, in three places: `rerouteCapReached` (`sessionId`, `limit`, `at`) on the private live node `activeBuses/{busId}_{routeId}`, one `reroute_cap_reached` warning log line (opaque leg hash only) and the `ridesCapped` counter. The public projection does not copy `rerouteCapReached`, and no admin API or screen reads it yet; to find capped rides, use the log or the counter. A ride session has one direction (a turnaround starts a new session), so with the defaults the per-leg cap of 10 is the one a ride reaches and the per-ride cap of 20 is not reached.
- The two caps are independent. `REROUTE_MAX_PER_LEG=0` disables only the per-leg cap; the per-ride cap still applies until `REROUTE_MAX_PER_RIDE` is also `0`. Before issue #660 the session cap was four times the per-leg value, so `0` disabled both.
- Setting all four values to `0` restores the unguarded behaviour.

## 4. Configuration

The guard values of Section 3.6 are environment settings ([configuration reference](../CONFIGURATION.md)); the values below are not configurable at run time.

| Item | Value | Source |
|---|---|---|
| Backoff base and maximum | 10 s ceiling after the first failure, 300 s maximum | `backend/src/services/rerouteRetry.ts:1`, `backend/src/services/rerouteRetry.ts:2` |
| Equal jitter | 50 % to 100 % of the ceiling | `backend/src/services/rerouteRetry.ts:12` |
| Failure count cap | 32 | `backend/src/services/rerouteRetry.ts:18` |
| Circuit threshold and pause | 5 failures; 60 s ceiling doubling to 300 s, 50 % to 100 % jitter | `backend/src/services/rerouteRetry.ts:47`, `backend/src/services/rerouteRetry.ts:49` |
| Lost claim age | 60 s | `backend/src/services/telemetryRouteService.ts:291` |
| Route match distance for publication | 45 m | `backend/src/services/routeMatching.ts:8` |
| Reroute queue | 2 active, 64 waiting rides, newest fix per ride | `backend/src/services/telemetryRouteService.ts:1605` |
| Provider timeout per live request | 3.5 s | `backend/src/lib/googleMaps.ts:24` |

## 5. Failure modes and recovery

| Symptom | Where to look | Action |
|---|---|---|
| Rides stay `OFF_ROUTE` without new geometry | `telemetry.routeProcessing.rerouting.provider` in admin health: `failures`, `rejected`, `probing`, `retryAfterMs` | Check the Google Routes key, quota and status. A restored provider is probed on the next eligible fix after both the ride backoff and the circuit pause. |
| Rerouting errors in background failures | `backgroundTasks.sources` entry `devices.rerouting` | Inspect the backend log for the request. |
| A ride stuck in `REROUTING` | `lastRerouteAttemptAt` on the live record | None: after 60 s the next fix treats the claim as lost. |

Changing a ride does not bypass an open circuit.

## 6. Verification

| Behaviour | Tests |
|---|---|
| Backoff values, jitter, caps and circuit states | `backend/src/services/rerouteRetry.test.ts` |
| A minute of provider failures dispatches three requests instead of twelve; restart persistence; clearing on success, recovery, edits and direction change; one recovery probe; session boundaries; lost claims; rejected geometry | `backend/src/services/rerouteBackoff.integration.test.ts` |
| Success rate guard: interval (also after a failed attempt), per-leg and per-ride caps and the `rerouteCapReached` flag, restart, new session and direction, departure exemption, terminus radius and the terminus reached for the leg, held reroute keeps `OFF_ROUTE`, configured line after a cap, counters and log lines per request | `backend/src/services/rerouteGuard.integration.test.ts`, `backend/src/lib/rerouteGuard.test.ts`, `backend/src/lib/googleMaps.test.ts` |
| Reroute context and claim checks; passed stops left out of the itinerary | `backend/src/services/telemetryRouteService.test.ts`, `backend/src/services/liveRouting.integration.test.ts`, `backend/src/lib/liveRouteContext.test.ts` |

Run them from `backend/`:

```powershell
npx vitest run src/services/rerouteRetry.test.ts src/services/rerouteBackoff.integration.test.ts src/services/rerouteGuard.integration.test.ts src/lib/rerouteGuard.test.ts src/lib/googleMaps.test.ts src/services/telemetryRouteService.test.ts src/services/liveRouting.integration.test.ts src/lib/liveRouteContext.test.ts
```

These tests run the real matcher and scheduler with mocked Firebase and provider dependencies. They make no provider calls and are not a production cost estimate.
