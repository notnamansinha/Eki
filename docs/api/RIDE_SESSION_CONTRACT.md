# Ride Session Contract

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-API-003 | 4.6 | Current | 2026-12-26 |

## 1. Purpose

This document defines the states of a ride session, the events that change them, and what each HTTP operation may do in each state. Request and response formats are in the [API reference](../../backend/API.md#35-ride-sessions). How telemetry detects direction, stop arrival and completion is described in the [tracking algorithms](../design/TRACKING_ALGORITHMS.md), and automatic start in the [automatic GNSS service](../operations/AUTOMATIC_GNSS_SERVICE.md) runbook.

## 2. Records

A ride session is the Firestore document `ride_sessions/{sessionId}`. While a session holds a bus, the backend keeps three more records consistent with it:

| Record | Store | Role |
|---|---|---|
| `_active_bus_locks/{busId}` | Firestore | Active bus lock: at most one session (or one firmware installation) per bus |
| `active_rides/{busId}_{routeId}` | Firestore | Durable copy of the ride's progress, written once the direction is known |
| `activeBuses/{busId}_{routeId}` | RTDB | Live record with `sessionId`, `status` and `tripState` |

Field definitions are in the [Firebase data model](../data/FIREBASE_DATA_MODEL.md).

## 3. States

| Status | Meaning | `tripState` of the live record |
|---|---|---|
| `pending` | The session holds the bus; its direction is not yet known | `pre_departure` |
| `armed` | Direction known; the bus has not left the origin | `pre_departure` |
| `active` | In service; stop progress is recorded | `in_service` |
| `completed` | Telemetry confirmed arrival at the final stop | `completed` |
| `interrupted` | Ended before completion | Record set offline, or removed |
| `failed` | The start lost the race for the live record | Not linked |

`completed`, `interrupted` and `failed` are terminal: a terminal session never becomes live again.

```mermaid
stateDiagram-v2
    [*] --> pending: start, direction unknown
    [*] --> armed: direction known, not yet in service
    [*] --> active: manual start at a route endpoint
    pending --> active: direction resolved and bus departed
    pending --> armed: direction resolved before departure, or resumed
    armed --> active: bus departed the origin
    active --> completed: final stop confirmed
    pending --> interrupted: End ride or inactivity
    armed --> interrupted: End ride or inactivity
    active --> interrupted: End ride or inactivity
    pending --> failed: lost live record race
    completed --> [*]
    interrupted --> [*]
    failed --> [*]
```

Figure 1. Ride session states and the events that change them.

The events in Figure 1:

| Event | Source | Result |
|---|---|---|
| Automatic start | A qualified fix from an enabled, assigned device | New session, `pending` or `armed` |
| Manual start | `POST /api/shifts/start` or `POST /api/v2/ride-sessions` | New session, or the operator's live session resumed. A fresh fix at a route endpoint gives the direction; the session then starts `active` at stop 0, or `armed` if automatic service was paused for the bus. Without a direction it starts `pending`. An `armed` session that has no `active_rides` record yet (telemetry armed it before the worker wrote one) resumes as a `pending` one does. |
| Direction resolved | Telemetry at an endpoint, departure evidence on the first leg, or 600 m of travel along the route | Direction written to the session and active bus lock; never chosen by a client. A `pending` session becomes `armed`, so passengers at the origin can board and the operator can chat before departure; only Departure makes it `active` |
| Departure | Telemetry leaves the origin | `active`, `startTime` set |
| Completion | Telemetry confirms the stopped arrival at the final stop | `completed` |
| Turned back | Telemetry shows the bus driving 600 m back along its route, so it has been to the final stop unheard or turned back before it | `completed`, `completionReason: "turned_back"`; the status endpoints report a normal completion |
| Turnaround | A fresh stopped fix at the destination at least `AUTOMATIC_TURNAROUND_DWELL_MS` (default 30 s) after completion; up to 30 min later, or later still while the bus is back within 120 m of the destination (`TURNAROUND_ARRIVAL_RADIUS_M`) | New `armed` session in the opposite direction (the same direction on a loop route, whose first and last stops are within 30 m) with `automaticTurnaround: true` and `previousSessionId` |
| Return window passed | No turnaround 30 min after the dwell and the bus is away from the destination; at once when the route's stop pins changed since completion; or another operator or route assignment, found by automatic admission or by the next turnaround attempt | The completed session is unchanged; its unconsumed return intent is dropped and the next qualified fix starts a new automatic service |
| Route window | The bus's route schedule names another of its routes when a fix arrives, and this ride on the old route is still `pending`, `armed` or `active`, whether or not it left its first stop ([automatic GNSS service](../operations/AUTOMATIC_GNSS_SERVICE.md#31-route-schedule-one-bus-on-different-routes-by-time)) | `interrupted`, `interruptionReason: "route_schedule_switch"`; the active bus lock, the progress record and a return intent this session consumed are released and the device moves to the scheduled route. The `endTime` of a departed ride is its bus's last fix. |
| No progress | Hourly abandoned-ride reconciler: an `active` session with a record for at least one stop has no newer stop record or activation for `RIDE_NO_PROGRESS_HOURS` (default 3 h), whatever its telemetry, so it is closed 3 to 4 h after its last stop. The same check runs at once in the worker leader when the receiver of a ride under way reports again after more than 15 min of silence, before that fix can credit a stop; a ride with a stop inside the threshold continues from that fix | `completed`, `completionReason: "no_progress_timeout"`, `endTime` and `lastProgressAt` at the last stop, `noProgressHours`. The matching active bus lock and `active_rides` record are released and the bus's automatic-service epoch advances, so the next qualified fix starts a new automatic service. The bus did not reach its terminus, so no `completed_trips` record or return intent is written; a return intent this session consumed is released. The live record is retired without a pause |
| End ride early | `POST /api/shifts/stop` (Section 5) | `interrupted`, `interruptionReason: "manual_end_early"` |
| Inactivity | Hourly abandoned-ride reconciler: no activity for `ABANDONED_RIDE_THRESHOLD_HOURS` (default 12 h); 24 h for a turnaround session that never departed. A ride left over from an earlier service has no such limit: it ends as soon as its receiver reports again ([tracking algorithms](../design/TRACKING_ALGORITHMS.md), abandoned ride). The same decision runs at once in the worker leader when the receiver reports again after such a silence | `interrupted`, `interruptionReason: "abandoned_session_timeout"`; the matching active bus lock and progress records are released |
| Lost race | Two starts for the same bus; the loser created its session but could not claim the live record | `failed`, `failureReason: "shift_conflict"`; its active bus lock is released |

A session's direction never changes once resolved, and a session restored after a backend or device outage keeps its stored direction.

The abandoned-ride reconciler takes the latest timestamp on the session, its `active_rides` record and its live record as the ride's last activity. When the trip state engine starts or takes over leadership, it reads every live record again. For an offline receiver whose last fix differs from the server clock by more than 60 s in either direction, the engine skips the progress checkpoint, so the replay does not count as activity and a silent ride still reaches the inactivity timeout ([`tripStateEngine.ts`](../../backend/src/services/tripStateEngine.ts)). A receiver that reports again after a silence longer than the threshold (more than 15 min for a ride under way) does not refresh the ride either. Ingest marks its first fix with `rideSilence` (the session ID and the last fix time before the silence), and the reconciler dates the live record by that time instead of the new fix. While the marker is set, ingest schedules no durable restore, map matching, direction resolution or reroute for the fix, so nothing refreshes the session's activity first. Before the engine applies a marked fix, the worker leader runs the reconciler's decision for that one session: an abandoned ride is interrupted and its live record removed, a ride past the no-progress threshold is completed and its live record retired, so the next fix goes to automatic admission; any other ride drops the marker and continues ([`deviceTelemetryService.ts`](../../backend/src/services/deviceTelemetryService.ts), [`abandonedRideReconciler.ts`](../../backend/src/services/abandonedRideReconciler.ts)).

After its abandoned-session pages, the same hourly reconciler run reads `activeBuses` once and retires every live record that still carries a `sessionId` whose session is `interrupted`, `completed`, `failed` or missing, once that session has been over for 10 minutes (the grace keeps the pass from racing the End ride early request itself; a missing session is timed from the record's last activity). A failed abandoned-session page does not skip this pass. A `pending`, `armed` or `active` session is never touched, and a retired record is skipped on the next pass. The retirement marks automatic service paused (`automaticServicePaused: true`) only when the session ended with `interruptionReason: "manual_end_early"`, as End ride early itself does; any other retirement leaves the pause fields as they were, so cleanup alone never holds the bus paused. One pass reads at most 200 sessions, in key order starting after the last key the previous pass checked, so N candidate records are all checked within N / 200 passes, rounded up; a new worker leader starts again from the first key. Each pass logs `[RideReconciliation] Stale live nodes` with the retired keys in `liveNodeKeysRetired`, or `[RideReconciliation] Stale live node pass failed` on an error. To confirm a retirement after a deploy, look for the key in the `Stale live nodes` entry: the `liveNodeKeysRetired` of `[RideReconciliation] Page complete` lists only live records removed with an abandoned session.

The trip state engine remembers a failed bus-lock check for 30 s per bus and session instead of repeating it on every fix. A ride start or turnaround clears the memory in the process that creates the lock, but another backend instance can still skip the lock-dependent writes for that bus and session for up to 30 s. `POST /api/shifts/stop` answers 500 "Ride ended, but the live record was not cleared; retry End ride early." when the RTDB transaction that clears the live record fails after the session is saved as interrupted; the retry clears it.

## 4. HTTP operations by state

| Operation | Allowed when | Effect on state |
|---|---|---|
| Start (legacy or v2) | The bus has no live session, or the live session belongs to the same operator | Creates or resumes; see Section 6 for keys |
| Read (`GET /api/v2/ride-sessions/:sessionId`, `GET /api/sessions/:sessionId/status`) | Any state | None |
| Report a delay | Live record `active` in `pre_departure` or `in_service`; v2 also needs the session `pending`, `armed` or `active` | None; updates `delayMinutes` |
| Board | `armed` or `active` with a resolved direction | None; adds the passenger to the manifest |
| Chat | `armed` or `active`; a repeated request ID is answered in any state | None |
| Legacy boarding code | `armed` or `active` | None |
| End ride early | `pending`, `armed` or `active` | `interrupted`. A `completed` session returns success without change; an `interrupted` one repeats cleanup; a `failed` one returns 409. |
| Clear chat | Session exists | None |
| Delete history | `completed`, `interrupted`, `failed` or already deleted | Deletes the session; 409 for a live session |

No HTTP operation completes a ride. Telemetry completes it at the final stop, or when it shows the bus on its way back (Section 3), which records `completionReason: "turned_back"` and is reported to passengers as a normal completion. The only other completion is the worker's no-progress completion (Section 3), which records `completionReason: "no_progress_timeout"` because the bus did not reach its terminus. `GET /api/sessions/{sessionId}/status` returns that reason, so the passenger app says the ride ended before the terminus. There is no resource-style End ride early operation.

## 5. Ending a ride early

`POST /api/shifts/stop` accepts two kinds of caller:

- An administrator (`role: "admin"`, `admin: true` and a current `authorizationVersion`) ends the session by its own identity. The session's `busId` and `routeId` must match the request, and its `driverId` too when the request names one. The operator's current assignment is not checked, so a ride whose operator was reassigned, or whose live record lacks a driver, can still be ended.
- Every other caller, including a token with administrator claims but without current authority, is treated as an operator and must pass the operator assignment check for its own driver identity.

In one Firestore transaction the backend marks the session `interrupted` with `endTime`, `interruptedBy` and the latest known location, deletes the session's `active_rides` record and active bus lock, and pauses automatic service for the bus if this session still owned it. It then sets the live record offline and removes its ride fields, but only if the record still carries this session. Telemetry from the device keeps the bus visible as online but cannot recreate the ended ride. Automatic service restarts when the bus next reports from within 100 m of the route's first stop after leaving it, or after 10 minutes there if the ride ended at the first stop ([automatic GNSS service](../operations/AUTOMATIC_GNSS_SERVICE.md#6-ending-pausing-and-resuming-a-service)). An administrator can restart tracking sooner with Resume tracking in Live Ops, which calls `POST /api/v2/ride-sessions` with a stable key. The new session starts before departure (`armed`, or `pending` until the direction is known) and does not claim an arrival at the origin.

A retry of End ride early for a session that a newer session has replaced changes nothing on the bus: the active bus lock, progress record and live record are touched only while they still carry the old session.

## 6. Idempotent creation

`POST /api/v2/ride-sessions` requires an `Idempotency-Key` header of 16 to 128 characters from `A-Z`, `a-z`, `0-9`, `_` and `-`.

1. The key is scoped to the caller's account and bound to the bus, route and operator of the first request. The binding is written in the same transaction that claims the active bus lock and is stored in `_ride_session_creation_keys`.
2. The first request returns 201 or 200 with `Location: /api/v2/ride-sessions/{sessionId}`. A retry with the same key returns 200 with the bound session, even after that session completed or was interrupted. It never starts the next ride; use a new key for a new ride.
3. The same key with a different bus, route or operator returns 409. If the bound session was deleted, the key returns 410.
4. Bindings are not deleted with ride history and no retention job removes them.

Automatic start runs the same start logic (`startAssignedService`) without HTTP, with a fixed key scoped to the device, its assignment revision and the bus's automatic-service epoch, so retries and several backend replicas create one session.

`POST /api/shifts/start` takes no key. A repeated request resumes the operator's live session or, when the bus is free again, starts a new one.
