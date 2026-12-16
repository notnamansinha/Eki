# Browser Reconnect and Access Recovery

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-021 | 2.5 | Current | 2026-12-16 |

## 1. Purpose

This document describes how the web app recovers its live RTDB data after a tab was hidden or the network dropped, how it spaces listener retries, and how it retries role verification after a transient outage. The rules limit forced reconnects without changing telemetry cadence, authorization or ride state.

## 2. Scope

The document covers the `useRTDBResume` hook, live-fleet listener retries in the shared live bus store, access verification retries in `AuthProvider` and the connection notices on the passenger workspace. The Firebase SDK keeps its own automatic connection recovery [1]; the manual handshake described here is an addition, not a replacement. How passengers see a silent bus is described in the [browser telemetry trace](BROWSER_TELEMETRY_TRACE.md).

## 3. Behaviour

### 3.1 When a manual reconnect is scheduled

| Event | Effect |
|---|---|
| Tab hidden for less than 30 s, connection healthy | Nothing. The fleet cache and subscriptions are kept. |
| Page hidden for 30 s | The hook calls `goOffline` so the hidden page stops streaming. It applies to the passenger and admin pages and to joined riders. Returning to visible before 30 s cancels the timer. |
| Tab hidden for 30 s or more (measured with `performance.now()`), or the hook went offline while hidden | A manual reconnect is scheduled when the tab becomes visible. The 5 s cooldown does not block it. If the hook unmounts while offline, it calls `goOnline`. |
| `.info/connected` changes from `true` to `false`, or the browser fires `offline` | Data readiness closes and the live bus cache is invalidated once. A reconnect is scheduled; after `offline`, it is scheduled when the browser fires `online`. |
| First `.info/connected` value is `false` | Treated as initial connection, not a failure. Nothing is forced, and other subscribers keep their cache. |
| Browser fires `online` while the connection is healthy | Nothing. |

A reconnect is only scheduled while the page is visible and the browser reports online. Hiding the tab or going offline cancels a queued reconnect.

### 3.2 Manual handshake

A scheduled reconnect waits 1,000 to 1,500 ms (500 ms plus a 500 to 1,000 ms jittered delay); each new event restarts that wait. If the SDK reconnects on its own first, a handshake queued after a disconnection is cancelled; one queued after a 30 s suspension still runs. The handshake clears the live bus cache, increments the resume generation and calls `goOffline` then `goOnline` once. A 5 s cooldown follows: events inside the cooldown leave recovery to the SDK and do not queue another handshake for later. SDK connection callbacks still advance readiness during the cooldown.

The recovering state clears only when the connection is confirmed and an authoritative fleet snapshot has arrived. On unmount the hook detaches its observer, cancels its timers and ignores late callbacks.

### 3.3 Listener retry delays

Live-fleet listener retries use equal jitter: a random delay between half and all of an exponential ceiling that starts at 1 s and is capped at 30 s. The first retry waits 500 to 1,000 ms; from the sixth retry on, 15,000 to 30,000 ms. Each client draws independently. An invalid attempt count is treated as the first attempt, and an invalid random value uses the midpoint or is clamped. A delay is never zero and never above 30 s. An authoritative snapshot resets the attempt count, and the last subscriber leaving cancels the retry.

Browser timer throttling can delay any of these timers. Every callback rechecks visibility, online state and whether recovery is still needed before acting.

### 3.4 Access verification retries

`AuthProvider` verifies the signed-in user's role with fresh token claims, with a 10 s deadline. When verification fails with `auth/network-request-failed`, Firestore `unavailable` or `deadline-exceeded`, or the deadline, the identity and data-readiness gates stay closed and the provider retries after 1, 2, 4, 8, 16 and 30 s: at most six automatic retries per burst. Retries pause while the browser is offline or the tab is hidden. The next `online` or `visibilitychange` event to a visible page starts a fresh burst. A verified session does not reverify on these events. The **Try again** button stays available. While a timer retry is scheduled, the error stays on screen as "We could not verify your access. Check your connection; retrying automatically." instead of switching back to a spinner; a retry the user can see coming (back online, tab shown, **Try again**) shows the loading state, and **Try again** pressed during a timer retry joins that attempt and shows it in progress.

Before verification can start, the browser must download the sign-in code. A failed download is retried one attempt at a time after 2, 5, 10, 20 and then every 30 s, and at once on an `online` event; a retry requested while a download is in flight runs as soon as that download fails. Slow restoration of a saved session is reported after 8 s as a notice with **Reload**, never as an access error ([frontend guide](../../frontend/README.md#8-authentication-flow)).

Manual and automatic retries share the current verification attempt and always force fresh trusted claims; a cached role, the Firestore profile or the bootstrap response alone never authorizes a driver or administrator. Permission denial, disabled or expired accounts and missing privileged claims are not retried. Account change, sign-out and unmount cancel queued work, and a late result from a timed-out attempt cannot restore an older role. The deadline cannot cancel the underlying Firebase promise; the finite retry burst bounds how many such calls are outstanding.

### 3.5 Passenger connection notices

`useRTDBResume` reports two states. `isConnected` becomes `true` when `.info/connected` reports `true`, and `false` when it reports `false`, when the browser fires `offline` and while a manual handshake runs. `isResuming` stays `true` until the connection is confirmed and an authoritative snapshot has arrived. The passenger workspace names the connection as the cause only while `isConnected` is `false`: the banner reads "Connecting to live bus data…" before the first connection and "Reconnecting to live bus data…" after a disconnection, and the empty state reads "Unable to reach live data. Check your connection." Before the first connection on a browser that reports itself online, the empty Live routes panel reads "Loading live routes…" instead, and it keeps that text until the first catalog snapshot, routes and settings arrive (#678); a drop after the first connection, or a browser that is offline, keeps the connection message.

A connected page that is still waiting for its snapshot, or whose live data failed, shows "Live bus data is not available right now." instead. The live route catalog waits for `clientProjectionStatus/public` to report `schemaVersion` 1 and `ready` `true`; while the status is missing or reports anything else, the page also shows the "Live bus data is unavailable." alert with **Retry**. The passenger projection that writes this status runs only in the [worker leader](WORKER_LEADERSHIP.md). Each new leader first writes `ready` `false` and writes `true` once its backfill and recovery pass finish, so the alert can appear briefly after a leadership change or a cold start. Bus selection, boarding and chat stay unavailable while `isResuming` is `true` or live data has failed.

## 4. Configuration

None of these values is configurable at run time.

| Item | Value | Source |
|---|---|---|
| Hidden time before going offline | 30 s | `frontend/src/hooks/useRTDBResume.ts:18` |
| Minimum hidden time for a forced reconnect | 30 s | `frontend/src/hooks/useRTDBResume.ts:14` |
| Reconnect debounce | 500 ms plus the first retry delay | `frontend/src/hooks/useRTDBResume.ts:19`, `frontend/src/hooks/useRTDBResume.ts:87` |
| Handshake cooldown | 5 s | `frontend/src/hooks/useRTDBResume.ts:20` |
| Retry ceiling start and cap | 1 s, 30 s | `frontend/src/lib/liveBusRetry.ts:1`, `frontend/src/lib/liveBusRetry.ts:2` |
| Equal jitter | 50 % to 100 % of the ceiling | `frontend/src/lib/liveBusRetry.ts:14` |
| Role verification deadline | 10 s | `frontend/src/hooks/useAuth.ts:27` |
| Access retry delays | 1, 2, 4, 8, 16, 30 s | `frontend/src/hooks/useAuth.ts:32` |
| Transient error codes | `auth/network-request-failed`, `unavailable`, `deadline-exceeded`, deadline | `frontend/src/hooks/useAuth.ts:35-40` |
| Sign-in code download retries | 2, 5, 10, 20, then every 30 s; at once on `online` | `frontend/src/hooks/useAuth.ts:33` |
| Slow restoration notice | 8 s | `frontend/src/hooks/useAuth.ts:30` |

## 5. Failure modes and recovery

| Symptom | Cause | Action |
|---|---|---|
| Live data stays in the recovering state | No authoritative snapshot after reconnect, for example RTDB unreachable or rules denying the read | Check the browser console and network. The SDK keeps retrying; reload the page if the network is healthy. |
| A connected passenger page shows "Live bus data is unavailable." and "Live bus data is not available right now." | `clientProjectionStatus/public` is missing or not ready, or a live data listener failed | Confirm that a worker leader holds the lease and check `telemetry.workQueues.publicProjection` in admin health, then select **Retry**. |
| "We could not verify your access. Check your connection; retrying automatically." | A transient failure; a timer retry is scheduled | Wait, or select **Try again**. |
| "We could not verify your access. Check your connection and try again." after an outage | Six automatic retries used up while the network was still down | Select **Try again**, or return to the tab once online. |
| "Sign-in could not load. Check your connection; retrying automatically." | The sign-in code did not download | Wait; the download is retried and runs again when the browser comes online. **Reload** also works. |
| "Your account is not permitted to verify this workspace" | Permission denied; not retried | Check the account's role and claims with an administrator. |

These are browser recovery bounds, not fleet capacity or latency targets.

## 6. Verification

| Behaviour | Tests |
|---|---|
| Suspension threshold, debounce, cooldown, network flaps, hidden and offline suppression, cleanup | `frontend/src/hooks/useRTDBResume.test.tsx`, `frontend/src/hooks/rtdbResumeState.test.ts` |
| Retry bounds and jitter, including 1,000 simulated clients | `frontend/src/lib/liveBusRetry.test.ts` |
| Store recovery and snapshot readiness | `frontend/src/lib/liveBusStoreRecovery.test.ts` |
| Access retries, fencing and fresh claims | `frontend/src/hooks/useAuth.test.tsx` |
| Connection notices only while disconnected, the not-available notice while connected and waiting | `frontend/src/components/passenger/PassengerWorkspace.test.tsx` |
| Long suspension with one debounced handshake, a ten-minute offline access failure recovered on `online` without protected reads or reload, offline and online flapping | `e2e/admin-access.spec.ts`, `e2e/admin-access/resilience.spec.ts` (`npm run test:e2e:admin`) |

The browser suites replace Firebase with a synthetic adapter. Real provider outages, deployed token revocation, phone suspension, installed-app behaviour and same-window connection and byte measurements need field evidence; the procedure is in [realtime transport measurements](REALTIME_TRANSPORT_MEASUREMENTS.md).

## 7. References

[1] Google, "Firebase JavaScript API reference: database, goOffline and goOnline," firebase.google.com/docs/reference/js/database. Accessed: 2026-10-30.
