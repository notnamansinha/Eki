# Automatic GNSS Service

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-009 | 5.6 | Current | 2026-12-26 |

## 1. Purpose

This document explains, for operators and administrators, how a ride session starts, progresses, survives outages, ends and resumes. The backend starts the service from the device's own GNSS fixes: no open admin tab and no start action are needed. The authenticated ride-session API remains for compatible clients and for `Resume tracking`.

The matching and stop algorithms are specified in [tracking algorithms](../design/TRACKING_ALGORITHMS.md); the session API in [ride-session contract](../api/RIDE_SESSION_CONTRACT.md).

## 2. Lifecycle

```mermaid
stateDiagram-v2
    [*] --> NoSession: device online
    NoSession --> Blocked: admission check fails
    Blocked --> NoSession: records repaired
    NoSession --> Pending: qualified fix
    Pending --> InService: bus leaves stop 1
    InService --> Completed: confirmed stop at the final stop, or found driving back
    Completed --> Pending: turnaround wait, then stopped fix at the final stop (return service)
    Completed --> NoSession: return window passed and the bus is away from the final stop, or return no longer possible
    Blocked --> NoSession: return window passed or return no longer possible
    InService --> Paused: End ride early
    Pending --> Paused: End ride early
    Paused --> Pending: Resume tracking, or the bus reports from the first stop
```

Figure 1. Service lifecycle. `NoSession` is `Service setup pending`, `Blocked` is `Assignment required` or `Awaiting return service`, and `Pending` covers `Direction Pending` and `Awaiting Stop 1`.

| Live Ops label | Meaning |
|---|---|
| `Service setup pending` | The device is online and no ride session exists yet (Fleet & People shows `Ride Not Armed`) |
| `Assignment required` | Device, bus, route or operator records do not satisfy Section 3 |
| `Direction Pending` | A session exists; the backend has not yet decided the direction of travel |
| `Awaiting Stop 1` | Direction known; the bus has not left stop 1 (trip state `pre_departure`) |
| `In Service` | The bus has left stop 1 (trip state `in_service`) |
| `Service paused` | A session exists but no location update arrived for 30 s, or the device is offline (Section 5) |
| `Completed` | The bus confirmed its stop at the final stop, or was found driving back along its route |
| `Awaiting return service` | The outbound ride completed; the return service has not started yet. Ends by itself when the return window passes (Section 4) |
| `Tracking paused` | An administrator ended the ride early; no new service starts until the bus next reports from within 100 m of the route's first stop (after it has left it), or `Resume tracking` |
| `Offline` | No session and no fresh location from the device |

## 3. Admission conditions

The backend starts a service when an accepted fix meets every condition below. It re-reads the records inside the session-creation transaction, so a change made while a start is in progress is honoured.

| Condition | Record |
|---|---|
| The device exists, is enabled, and is assigned to this bus and route at the current assignment revision | `devices/{deviceId}` |
| The bus exists, is not inactive, lists the route, and does not have `automaticServiceEnabled: false` | `buses/{busId}` |
| Exactly one operator record has `assignedBusId` equal to the bus, and it is neither disabled nor inactive | `drivers` |
| The route has a valid ordered stop list | `routes/{routeId}` |
| The bus is not paused and has no unfinished return journey | `bus_locations/{busId}` |
| The fix is at most 60 s old and at most 10 s in the future, has HDOP between 0 and 4, and is not marked `uncertain` | Telemetry |

Admission runs in a bounded per-bus queue outside the telemetry acknowledgement, so the device's request is answered without waiting for the session. A blocked bus is retried after 30 s; a failed attempt after 2 s. The backend uses the same session operation as the authenticated API, with a fixed idempotency key and the durable per-bus lock, so retries and several backend instances create one session. If a start is interrupted, the live record carries `serviceSetupPending` and the next accepted fix completes it. A device registry change clears the 30 s back-off at once.

### 3.1 Route schedule: one bus on different routes by time

A bus with two or more assigned routes can carry a route schedule (Fleet & People, "Route times"): windows in `SERVICE_TIME_ZONE` (default `Asia/Kolkata`) during which its tracker runs one of those routes. For example, Bus01 runs route_01 from 06:00 to 12:00 and route_02 from 17:00 to 21:00. Before a fix is stored, ingest compares the bus's schedule with the server time. When the window names another route than the device's, the device is moved to that route first, so the first fix of a window already runs on the scheduled route and admission starts the service there ([`scheduledRouteSwitch.ts`](../../backend/src/services/scheduledRouteSwitch.ts)).

| Situation at the start of a window | Result |
|---|---|
| No ride holds the bus | The device moves at once, with the checks of an administrator's device reassignment: new assignment revision, old live record tombstoned, cached credentials dropped. |
| A ride on the old route is still open, whether or not it left its first stop: a bus idling between services arms one, a bus parked for the night away from the first stop leaves its admin-only return open, and a driver who turns back before the last stop leaves the passenger ride open | The ride is ended as `interrupted` with `interruptionReason: "route_schedule_switch"`, with `endTime` at the bus's last fix if it had departed. Its lock, its ride record and the return journey it was armed for are released without a pause, and the device moves with the first fix of the window. Waiting for that ride to close would start the next service on the old route; keeping its return journey would hold admission on the new route. |
| A lock or ride record was left behind by a ride that is over (`completed`, `interrupted`, `failed`) or was deleted from History | The leftover records are deleted, the ended ride is not touched, and the device moves. |
| An administrator ended the last ride early and the bus is still paused | The pause is lifted with the move, and the first qualified fix starts the scheduled service. A pause set in any other way stays. |
| The bus lock names a ride that is not this bus's open ride on the old route, the target route already has an open ride for this bus, or a firmware update holds the bus | The device stays on its route. The fix is stored there, the reason is logged as `[RouteSchedule] Tracker stays on its route`, and the move is tried again 60 s later. |
| The registry, bus, schedule or target changed since the credential was read (for example another backend instance moved the device first), or another enabled device is on the scheduled route | Nothing is written. A disabled spare does not count. The credential is read again, so this fix is stored on the current registry, and the move is tried again 60 s later. |
| The move takes longer than 2 s (a contended transaction or a cold connection) | The fix is stored on the current route and answered as usual, never 503; the move finishes in the background, and the fixes after it run on the scheduled route. |
| Firestore has moved the device, but dropping the cached credentials or tombstoning the old live record fails | The move stands and the fix is stored on the scheduled route; each step is tried on its own and the failure is recorded. A pending retirement is completed by the next switch or device save. |

The clock alone decides, so a service still running when a window for the other route begins is ended there: put each boundary at a time when no service runs. Outside every window the device stays on the route it last ran, so start each window well before the bus leaves. For one bus, 04:00 to 12:00 for the morning route and 12:00 to 23:00 for the evening route leave no gap in which it could set off on the wrong one. The schedule is read with the device credential and cached with it; saving the bus with its route times drops that cache, so the next fix uses the new schedule. A save without route times (an admin tab loaded before they existed) keeps the saved ones. A schedule entry that is no longer valid (for example a route removed from the bus) makes the whole stored schedule read as none, so the device never switches on it.

## 4. Direction and stop progress

The table lists the rules an operator needs when placing stops and reading Live Ops. The full rules are in [tracking algorithms](../design/TRACKING_ALGORITHMS.md#64-direction-selection) (direction) and [stop progression](../design/TRACKING_ALGORITHMS.md#7-stop-progression).

| Rule | Value |
|---|---|
| Direction from an endpoint | A stopped fix within 10 m of exactly one route endpoint |
| Direction from departure | At least three fresh reliable moving fixes, 30 m of net travel along one unambiguous first leg |
| Direction from travel | A ride first heard between its endpoints gets its direction from the bus's own movement: 600 m of net travel one way along the route, agreed by at least five reliable fixes over 20 s. Until then it shows as direction pending |
| Leaving stop 1 | 50 m from stop 1; when stop 2 is closer than 100 m, half the distance to stop 2, but at least 10 m |
| Stop arrival | A reliable fix, or the segment between two consecutive reliable fixes, within 40 m of the stop, in route order |
| Wrong side of a divided road | On a forward ride, a stop more than 6 m to the right of a moving bus is not credited (traffic keeps left). A reverse ride passes the same pins from the other side and is not gated |
| Stop missed with telemetry running | Credited `passed_unobserved` (`Passed · not confirmed`) when the bus drives through any later stop in its direction of travel, or once it has driven on at least 60 m past the stop along the route; never an arrival |
| GNSS gap | More than 10 s without a fix, an untrusted fix, or a segment longer than 250 m |
| After a gap | A reliably observed later stop credits the stops in between, if the bus could have covered the distance at 25 m/s or less. Standing within 120 m of a final stop that has no other stop nearby counts too. Stops the outage could have hidden are `skipped_gnss_gap`; stops beyond its reach are `passed_unobserved`, however long the gap stays open and on loop and out-and-back routes too. If the outage could not have hidden any stop ahead, the gap closes as soon as fixes are continuous again. Once fixes are continuous again, a bus that drives on past the next stop also gets it credited, as `skipped_gnss_gap` if the outage could have hidden it, so a ride whose remaining stops are pinned off the road still completes. After a backend restart the outage is unknown, so every stop the gap credits is `skipped_gnss_gap` |
| Final stop | Stopped fixes (speed of 2.5 km/h or less, HDOP 0 to 4) within 120 m of the terminal pin (`TERMINAL_COMPLETION_RADIUS_M`) and at least as close to it as to the previous stop (a terminal that is a U-turn pair with the previous stop needs a fix within 8 m), or anywhere after the bus passed within 40 m of the pin moving in the route's direction, confirmed by fixes spanning 10 s (`TERMINAL_ARRIVAL_CONFIRMATION_MS`) |
| Last stop missed by the tracker | A passenger ride whose bus is driving 600 m back along its route, also on a parallel road within 400 m of it, is over: the bus has been to the last stop unheard, or turned back before it. The ride completes with `completionReason: "turned_back"`, its passengers get the normal end of the ride and the feedback question, the last stop is not recorded as reached, and the admin-only return starts 30 s later. In the same way an admin-only return whose bus drives 600 m forwards again ends at once, so it cannot hide the next service. A wrong turn or U-turn below 600 m changes nothing |
| Return service | After a 30 s wait (`AUTOMATIC_TURNAROUND_DWELL_MS`), a fresh stopped fix within 120 m of the final stop starts a new session in the opposite direction. The reverse ride that follows a forward ride is the **admin-only return** (`adminOnlyReturn: true`): passengers do not see it, it cannot be boarded, and so it never prompts for feedback. Admins see it in Live Ops (it is published to them only, under `adminBuses` in the [data model](../data/FIREBASE_DATA_MODEL.md#33-publicroutebusesrouterouteid)). It tracks only the final stop it leaves and the first stop, with no intermediate stops, and it reaches the first stop by stopping within 120 m of it, or by passing within 40 m of it moving, from any side, and then stopping. The choice follows the direction, not the order of rides: every forward ride is passenger-visible, including the one after an admin-only return and the one that follows a reverse ride started automatically at the final stop. A route with `returnTripPassengerVisible: true` (a morning pickup route) keeps a passenger-visible return. On a loop route (first and last stop within 30 m) the new session keeps the direction of the completed lap and is passenger-visible |
| Return window | The return may still start 30 min after the wait ends, or at any later time while the bus is back within 120 m of the final stop (for example after a night parked there). Once the window has passed and the bus is elsewhere, the return is dropped and normal automatic service resumes with the next qualified fix. The 30 min is a code constant (`AUTOMATIC_RETURN_WINDOW_MS`), not a setting. The return is also dropped when it can no longer start: at once when a stop pin of the route moved since the ride completed; for another operator or route assignment, at once for a bus showing `Awaiting return service`, and for a bus still showing `Completed` when its return is next attempted at the final stop or when the window passes |
| Loop route limit | A loop bus that drives straight on into its next lap without the 30 s wait at the depot keeps `Completed` for up to 30 min, and again whenever it stops at the depot inside that time, so most of that lap is not tracked. Stop for the wait at the depot |

While the bus is at a stop, the live record publishes `atStopIndex`, and passengers see `At <stop>`. A device that boots mid-route does not claim the stops before its first observation. These rules have been validated on simulated tracks only ([risk TRK-01](ARCHITECTURE_RISK_REGISTER.md#37-trk-01-stop-progress-is-validated-on-simulated-tracks-only)).

### 4.1 Admin-only return leg: defaults applied (#662)

These three rules are **defaults applied on the maintainer's instruction** while #662 D5 to D7 were unanswered. They are not recorded maintainer decisions and can be changed.

| Question | Default applied |
|---|---|
| D5: Google Routes calls on the return leg | None. An `adminOnlyReturn` node plans no departure route and requests no deviation reroute, so the leg costs no Routes calls. The bus is still matched against the stored (reversed) route geometry; an `OFF_ROUTE` flag there is cosmetic and nothing redraws it. Live Ops draws no route line for any ride, so the leg shows only the bus marker |
| D6: when the next outbound service starts | Automatically, with no Resume click. When the return completes at the first stop, the normal turnaround after the usual 30 s wait starts the next passenger-visible service (see the return window above if the bus never comes back near the first stop) |
| D7: overnight and parked state in admin | Live Ops names the leg: `RETURNING to first stop · admin only` while moving, and `Parked · next service starts automatically` when the bus is stopped. With no session the existing `Awaiting return service`, `Tracking paused` and `Offline` labels apply. History marks the session `Return trip (admin only)` |

A reverse ride is admin-only however it began: also when automatic service starts it because the tracker came back at the last stop or on the way back. A finished return holds the bus only while it stands within 120 m of the first stop, so a bus that leaves on its next service at once is not hidden for the 30 min window. A reverse ride that an operator starts at the last stop with **Start ride** stays visible to passengers.

Route setting: a morning pickup route sets **Morning pickup route: the return trip is visible to passengers** in the route editor (`returnTripPassengerVisible`). Saving a route keeps the stored value when the request omits it. A loop route (first and last stop within 30 m) is never admin-only, since its next lap keeps its direction and is a normal service.

The admin-only state survives a restart: the completion checkpoint (`bus_locations/{busId}.terminalJourney`) records `adminOnlyReturn`, so a completed return rebuilt from it during the 30 s wait stays off the passenger view.

## 5. Outages and liveness

The session survives GNSS, network and backend outages. The passenger and admin views time the silence on the viewer's own clock, so they change state even when the backend is stopped. Live Ops re-checks every 15 s, so its states can lag the passenger view by up to 15 s. The state rules are specified in [live bus health](../design/TRACKING_ALGORITHMS.md#9-live-bus-health).

| Condition | Passenger view | Live Ops |
|---|---|---|
| Firmware sends its GNSS-loss packet | `GPS signal lost` at once | `Motion uncertain`; the marker is yellow for a ride in service and orange otherwise |
| No location update for 12 s | `Updates delayed` | No change |
| No location update for 30 s | `Live tracking lost`; ETAs, boarding and `Bus is here` are held back | `Service paused` and `Live location updates delayed`; the marker turns orange, the delay buttons are disabled with `Delay returns when the receiver reports again.`, and `End ride early` stays available |
| No location update for 5 min | A ride in service stays on the map at its last known position, and in the route list as `Tracker offline · last seen <time>` (from 60 s of silence), until 90 min after its last fix; joined passengers keep chat. It leaves at once when the ride ends. A ride waiting to depart leaves the map and the route list. Either returns if the device reconnects while the session exists | `Last seen <time>`; the bus stays on the map at its last accepted position |
| Device reconnects | Same session and stop progress | Same session |
| No new stop for 3 h after at least one | Session completed by the reconciler with `completionReason: "no_progress_timeout"` (`RIDE_NO_PROGRESS_HOURS`), even while the device keeps reporting; the next qualified fix starts a new service. A device that reports again after more than 15 min of silence does not revive such a ride: the worker leader completes it before that fix can credit a stop. A ride that reached a stop within the 3 h keeps its stops and continues. A joined passenger is told the ride ended before the terminus | History shows `Completed` with `Completed automatically: the bus reached no further stop for 3 hours. It did not reach the final stop.` |
| No ride activity for 12 h (24 h for a return that has not left its first stop). A ride left over from an earlier service ends without that limit when its device comes back: after 3 h or more of silence in a new time window of its route, or for a return, when the bus is already at the return's last stop | Session closed by the abandoned-ride reconciler; the next qualified fix starts a new service. Neither a backend restart that replays the silent device's last fix nor the server marking that device offline counts as activity. A device that reports again after such a silence does not revive the ride either: even when its fix wakes a backend that scales to zero before any reconciler pass, the worker leader closes the old session from the time the silence began, before that fix can move it | Same |

The 5-minute browser limit is `NEXT_PUBLIC_BUS_EXPIRY_MS` (default `300000`); the 90-minute limit is the constant `SILENT_RIDE_RETENTION_MS`, in both the app and the backend; the backend's stale limit is `BUS_STALE_MS` (default `300000`, minimum `90000`), and the backend marks a silent bus offline within `BUS_STALE_MS` plus 60 s; the 12-hour limit is `ABANDONED_RIDE_THRESHOLD_HOURS`. Keep the browser and backend values equal when overriding them ([configuration](../CONFIGURATION.md)).

The History tab lists one `Signal lost` time per lost fix, the time at which the backend first recorded the loss; a backend restart or the later removal of the live record does not move it (`backend/src/services/tripStateEngine.ts:623`).

Stop progress, the stale sweep and the abandoned-ride reconciler run only in the worker leader ([worker leadership](WORKER_LEADERSHIP.md)). They therefore stop while a backend that scales to zero sleeps: with the tracker off, a ride left open is ended by the first of the next worker tick, the next administrator request or the device's next fix. Such a ride never delays the next service, because that fix ends it first. On a backend that scales to zero, such as the staging service, the first telemetry after an idle period starts an instance, and the device's first attempts can time out while it starts; the device retries them ([staging runtime configuration](STAGING_RUNTIME_CONFIG.md#8-verification)).

## 6. Ending, pausing and resuming a service

### 6.1 End a ride early

1. In Live Ops, open the bus card or its live-details drawer and select `End ride early`. Expected: a confirmation dialog `End ride early?` appears, naming the bus and its route and warning that automatic tracking stays paused until the bus is back at its first stop, its next scheduled route starts, 12 hours pass, or `Resume tracking` is pressed.
2. Select `End ride`. Expected: the ride appears in History as `Ended early`, the bus leaves the passenger views, and the card shows `Tracking paused`.

A current administrator can end the ride even if the operator was reassigned; otherwise the caller must match the ride's current operator assignment. It releases only the lock that this session holds, and it pauses automatic starts only if that session still owns the bus, so retrying an old stop cannot pause a newer ride. Further fixes show the device online but do not restart the ended ride. Only that ride is paused: the pause (`automaticPauseReason: manual_end_early`) is released automatically when the bus next reports a fresh, good fix within 100 m of the route's first stop after having been farther away (`MANUAL_PAUSE_RELEASE_RADIUS_M`). A bus that ended the ride at the first stop is released after 10 minutes there (`MANUAL_PAUSE_MAX_HOLD_MS`). The pause belongs to the ride that was ended: it keeps the bus hidden for the rest of its day and ends before its next service, so the next good fix releases it wherever the bus is once a new time window of its route has begun since the pause, or once it is 12 hours old (`MANUAL_PAUSE_MAX_AGE_MS`), and a scheduled route switch lifts it at once. If the live record was removed while paused (the tracker was off for longer than `BUS_STALE_MS`, so the stale sweep deleted it), the pause is restored on it from `bus_locations` at the next fix and released the same way. A pause that only the live record carries (`bus_locations` is not paused, for example when the ride had already been interrupted) is cleared by the same first-stop release. The next fix then starts a new service as usual. `Resume tracking` remains a manual override and is not needed in normal operation.

A ride that ends without this action (closed by the abandoned-ride reconciler, or a failed return) does not pause the bus: the next qualified fix starts a new service.

### 6.2 Resume tracking

1. Confirm that the bus has exactly one assigned operator and the device is online. Expected: Live Ops shows `Resume tracking · <bus-name> (<bus-id>)` (the ID alone when the bus has no other fleet name) under Automatic service; the button appears whenever the paused device is online.
2. Select it. Expected: `Automatic tracking resumed for <bus-name> (<bus-id>).`, and the card shows `Direction Pending` or `Awaiting Stop 1`.

Resume uses the protected ride-session API with a stable retry key. It starts in `pre_departure` and never credits an origin arrival that was not observed.

## 7. Troubleshooting

| Symptom | Check | Action |
|---|---|---|
| Device powered but never online | `[HTTPS]` lines in the serial log; `BACKEND_URL` and `BACKEND_ROOT_CA` in the build's `hardware/include/secrets.h` | Reflash with the current backend origin and its root CA ([hardware guide](../../hardware/README.md#43-compile-time-configuration-file)) |
| Device online, no service, no label | Fix age and HDOP in the serial log | Move to open sky; wait for HDOP of 4 or less |
| `Assignment required` | Device registry, bus route list, operators assigned to the bus | Correct the records in Fleet & People; the next fix after 30 s retries |
| `Tracking paused` but no Resume button | Device offline | Power the device and wait until Live Ops shows it online |
| Resume reports `Assign exactly one operator before resuming tracking.` | Operators assigned to the bus | Leave exactly one operator on the bus in Fleet & People, then resume |
| `Direction Pending` for a long time | Bus started away from an endpoint, or the endpoint pin is more than 10 m from where the bus parks | Stop within 10 m of an endpoint, or drive the first leg from stop 1; move the pin if needed |
| A stop never marks | Pin more than 40 m from the lane, or on the far side of a divided road for the forward direction | Move the pin to the forward bus's near kerb in the Routes tab |
| `Completed` or `Awaiting return service` after the bus left the final stop | Time since completion; distance from the final stop pin | Wait for the 30 min return window (Section 4); the next qualified fix then starts a normal service. A return needs a stopped fix within 120 m of the final stop pin, so move the pin if the bus parks further away |
| Fleet changes fail with a reconciliation lock error | The fleet-authorization lock is held | Follow the guarded recovery in [operation resources](../api/OPERATION_RESOURCES.md); do not delete the lock document |

## 8. Verification

The automated suites cover admission, lifecycle, stop progress and liveness: backend unit and emulator tests, passenger layout and progress Playwright suites, and the emulator-backed browser acceptance (see [CI, deployment and releases](CI_CD_AND_RELEASES.md#3-production-verification-ciyml)). The optional real Maps replay feeds simulated positions over cached route geometry; it is not physical movement acceptance. Its resource allowlist includes `mapsresources-pa.googleapis.com` [1].

Run destructive lifecycle scenarios only against the emulator or a disposable project. A stationary device can confirm freshness and connectivity. Stop accuracy, the divided-road behaviour and ETA accuracy need a moving device on the real route ([field capture](FIELD_CAPTURE.md)). The latest recorded field ride is in [passenger field ride repairs](../testing/PASSENGER_FIELD_RIDE_REPAIRS_2026_10_29.md).

## 9. References

[1] Google, "Google Maps Platform domains," developers.google.com/maps/domains. Accessed: 2026-10-30.
