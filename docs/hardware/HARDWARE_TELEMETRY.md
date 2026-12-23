# Hardware Telemetry Contract

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-HW-001 | 4.0 | Current | 2026-12-23 |

## 1. Introduction

### 1.1 Purpose

This document is the authoritative device-side contract for tracker telemetry. It states what the firmware captures, what it sends and when, how it authenticates, and how it reacts to each failure. The backend's acceptance rules for the same requests are in the [backend API reference](../../backend/API.md). Hardware, wiring, build environments and flashing are in the [hardware guide](../../hardware/README.md).

### 1.2 Scope

The contract covers the telemetry sample, the GNSS-loss packet and remote diagnostics. The device-side firmware update policy is in the [hardware guide](../../hardware/README.md#9-firmware-updates). The flash checkpoint used after complete power loss is in [cold power recovery](COLD_POWER_RECOVERY.md).

### 1.3 Source files

| Topic | Source |
|---|---|
| Tasks, payloads, requests and response handling | [`hardware/src/main.cpp`](../../hardware/src/main.cpp) |
| Fix quality, motion, capture, retry and status policies | [`hardware/include/telemetry_policy.h`](../../hardware/include/telemetry_policy.h) |
| Queue ordering, acknowledgement and expiry | [`hardware/include/telemetry_queue.h`](../../hardware/include/telemetry_queue.h) |
| UTC conversion and clock discipline | [`hardware/include/clock_policy.h`](../../hardware/include/clock_policy.h) |
| Wi-Fi retry and LED patterns | [`hardware/include/connectivity_policy.h`](../../hardware/include/connectivity_policy.h) |
| Uplink outage detection and repair | [`hardware/include/uplink_recovery_policy.h`](../../hardware/include/uplink_recovery_policy.h) |
| Boot warm-up | [`hardware/include/boot_warmup_policy.h`](../../hardware/include/boot_warmup_policy.h) |
| TLS cipher suites and prepared keys | [`hardware/src/tls_profile.cpp`](../../hardware/src/tls_profile.cpp) |

## 2. Conventions

### 2.1 Transport and authentication

The firmware builds each endpoint from `BACKEND_URL` (trailing `/` removed) and `DEVICE_ID`:

| Request | Method and path |
|---|---|
| Telemetry sample | `POST /api/devices/<DEVICE_ID>/telemetry` |
| Remote diagnostics | `POST /api/devices/<DEVICE_ID>/diagnostics` |
| Firmware release check (fleet builds) | `GET /api/devices/<DEVICE_ID>/firmware?sequence=<n>` |
| Firmware installation reservation (fleet builds) | `POST /api/devices/<DEVICE_ID>/firmware/installation` |
| Boot warm-up (Section 3.4) | `GET /live` |

Every request to the backend except the boot warm-up carries `Authorization: Device <DEVICE_SECRET>`, and every POST carries `Content-Type: application/json`. Telemetry, diagnostics, the release check and the boot warm-up also send `Cache-Control: no-store`. The download of a firmware image from the artifact host carries no credential.

Messages are not signed. The firmware adds no per-message signature or MAC. Authenticity rests on two mechanisms:

1. TLS server authentication. The firmware validates the certificate chain against `BACKEND_ROOT_CA` and the hostname from `BACKEND_URL`, and does not follow redirects on telemetry requests.
2. The shared device secret. The backend compares it with a salted scrypt verifier in the device registry and takes the bus and route from the registry, never from the request body.

The TLS profile in `tls_profile.cpp` offers only `TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256` and `TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384` with curve P-256, for every TLS client in the firmware. The backend and the firmware artifact host must therefore present an RSA certificate that chains to `BACKEND_ROOT_CA`. The Cloud Run staging origin and the GTS Root R1 certificate in the firmware template meet this requirement ([hardware guide](../../hardware/README.md#43-compile-time-configuration-file)). Telemetry and diagnostics prepare a fresh, single-use P-256 key after DNS resolution and before they connect. The TLS handshake timeout is 10 s.

Development builds also accept an `http://` backend. The device secret then crosses the network unencrypted, so use `http://` only on a trusted bench network. Fleet builds reject `http://` at compile time and at boot.

### 2.2 Time and units

| Quantity | Unit |
|---|---|
| `timestamp`, `deviceSentAt`, diagnostics `timestamp` | Milliseconds since the Unix epoch, UTC, from the disciplined device clock (Section 4.5) |
| Coordinates | Decimal degrees, as reported by the receiver |
| Speed | km/h |
| Heading | Degrees, course over ground |
| HDOP | Dimensionless |
| Durations in diagnostics | Milliseconds |

### 2.3 Schema versions

The firmware sends the nine-field schema in Section 3.1. For staged rollouts the backend also accepts an eight-field schema without `gpsHdop` and a six-field legacy schema without `gpsHdop`, `seq` and `deviceSentAt`. Deploy a backend that accepts the nine-field schema before you flash this firmware.

### 2.4 Response handling

The firmware classifies each telemetry response as follows. A delay is the minimum wait before the next telemetry attempt.

| Response | Action on the sample | Delay before the next attempt |
|---|---|---|
| `200` or `202` | Accept: remove the sample and every older queued sample; reset the retry counts; confirm a pending OTA image | None |
| Transport error (negative HTTPClient code), or `408` | Retry | First failure: 250 to 750 ms. Later failures: 1 to 2 s. |
| `404` with `Ngrok-Error-Code: ERR_NGROK_3200`, or `502` with `ERR_NGROK_8012` | Treated as `408` (offline tunnel) | As for `408` |
| `425` or `5xx` | Retry | 1 s doubled per consecutive failure that was not a transport error, plus 0 to 1 s jitter, capped at 30 s. On `503`, at least the `Retry-After` value, at most 5 s. |
| `429` | Retry | The `Retry-After` value in seconds (at most 300 s), or 60 s without the header |
| `403` | Retry; Wi-Fi stays on | 60 s |
| `401` | Latch a credential fault: stop publishing, disconnect, switch the Wi-Fi radio off, show three LED pulses. The sample stays queued. | No further attempts until the board restarts |
| `404` | Drop | 60 s |
| `400` for a sample that was 55 s old or more when the response arrived | Drop: the sample expired in transit (Section 4.4) | None |
| Any other status, for example `400`, `413` or `422` | Drop | 30 s |
| The firmware cannot serialize a complete payload | Drop | 30 s |

A retried sample stays queued only if it will still be fresh after the delay (Section 4.4); otherwise the firmware drops it and the next attempt sends the newest fresh sample. Each attempt always sends the newest fresh sample in the queue, which may be a capture made during the delay. The firmware keeps two consecutive-failure counts, each capped at 6 and both reset by an accepted response: all failures, which set the transport-error delay, and the failures that were not transport errors, which set the doubling backoff. Transport errors do not raise the backoff, because a status proves that the link works again: the first `503` after an outage waits 1 to 2 s, not 30 s, while repeated statuses still reach 30 s. The firmware reads `Retry-After` on `429` and `503`. On `503` it is a floor under the backoff, at most 5 s; the backend sends `Retry-After: 1`.

## 3. Operations

### 3.1 Telemetry sample

`POST <BACKEND_URL>/api/devices/<DEVICE_ID>/telemetry` with a closed JSON object of nine fields. The firmware refuses to send an object that is incomplete or that does not fit its 512-byte buffer; the backend limit is also 512 bytes.

| Field | Type | Unit | Values sent by the firmware | Meaning |
|---|---|---|---|---|
| `lat` | number | degrees | -90 to 90 | Latitude |
| `lng` | number | degrees | -180 to 180 | Longitude |
| `speed` | number | km/h | 0 to 200; 0 in the GNSS-loss packet | Speed over ground |
| `heading` | number | degrees | 0 or more, below 360; 0 when the receiver reports no course | Course over ground |
| `gpsHdop` | number | none | 0 to 4; 99 when no GGA sentence of the same receiver epoch arrives (Section 4.2) and in the GNSS-loss packet | Horizontal dilution of precision of the fix's own receiver epoch |
| `motionState` | string | none | `moving`, `stopped` or `uncertain` | Confirmed motion state (Section 4.3) or GNSS loss |
| `seq` | integer | none | 1 to 4,294,967,295 | Queue sequence number, assigned at capture |
| `timestamp` | integer | ms | Epoch time | Time of the fix's receiver epoch: the disciplined device clock at the arrival of the fix's RMC sentence (Section 4.3) |
| `deviceSentAt` | integer | ms | Epoch time, not earlier than `timestamp` | Device time read just before the request is serialized |

Example with synthetic values:

```json
{"deviceSentAt":1793333400850,"lat":12.345678,"lng":76.543210,"speed":18.4,"heading":92.5,"gpsHdop":0.9,"motionState":"moving","seq":4182,"timestamp":1793333400610}
```

`seq` increases by one per capture. It survives warm resets with the RTC queue, is restored from the flash checkpoint after complete power loss, and restarts at 1 when neither survives. The backend orders samples by capture time and uses `seq` to break ties and to reject a late-delivered older sample. The backend accepts `timestamp` from 60 s before to 10 s after its own clock, and `deviceSentAt` up to 10 s after its clock.

A successful response carries `X-Eki-Server-Received-At` and `X-Eki-Server-Responded-At` (epoch milliseconds). Development builds print them in the `device_http` trace for clock-offset estimates (Section 7.1).

### 3.2 GNSS-loss packet

When the evaluated fix becomes invalid (Section 4.2), the firmware queues one GNSS-loss packet if both conditions hold:

- at least one fix was captured since boot, and
- the clock is trusted (Section 4.5).

| Field | Value |
|---|---|
| `lat`, `lng` | Last captured position |
| `speed` | 0 |
| `heading` | Last captured heading |
| `gpsHdop` | 99 |
| `motionState` | `uncertain` |
| `timestamp` | Time of the evaluation that found the fix invalid, or, when a newer RMC sentence is still waiting for its GGA at that evaluation, 1 ms before that RMC's arrival (see below) |

The packet goes out at the first evaluation that finds the fix invalid. When the HDOP check fails, the receiver can still send status-`A` RMC sentences, and each waits about 80 ms for its GGA (Section 4.2). An evaluation can land in that wait, and the evaluation timer moves only 0 to 5 ms per tick against the receiver, so it could keep landing there for tens of seconds. The firmware therefore does not wait for the pending epoch. It stamps the packet 1 ms before the pending RMC arrived: later than every captured sample, and earlier than the pending epoch's own sample, which carries its RMC arrival time (Section 4.3). If that epoch has a good fix, its sample follows the packet in time and the backend accepts it.

The firmware sends one packet per loss episode and then no telemetry until a valid fix returns; the next loss starts a new episode. The packet follows the normal queue and expiry rules, so after 55 s without delivery it is discarded. The firmware never estimates or extrapolates a position.

The backend stores the packet with `signalState` `gnss_lost` so that clients can show the loss, and does not use it as the plausibility anchor for later fixes. Because a stopped bus also stops sending heartbeats during a loss, any backend operation that needs a stopped fix less than 60 s old waits until the fix returns.

### 3.3 Remote diagnostics

`POST <BACKEND_URL>/api/devices/<DEVICE_ID>/diagnostics` with a closed JSON object of 26 fields that fits the firmware's 1,024-byte buffer. The first report is due 30 s after boot. After that a report is due 30 min after the last accepted one while the tracker is healthy, and 5 min after it while a fault is active (issue #589 D4), so a fault that starts more than 5 min after the last report is reported at once. A fault is any of: the last telemetry attempt was not accepted (any status other than `200` or `202`, or a transport failure; no attempt yet is not a fault), a credential fault is latched, `queueOverflowDrops` or `queueStaleDrops` changed since the last accepted report, no valid fix for more than 60 s, or, in fleet builds, the latest release check or signed-image install failed (a release whose install is deferred until the bus is idle is not a fault). The fault test is `diagnosticFaultActive` in `telemetry_policy.h`. The publisher sends a report only when Wi-Fi is up, the clock is trusted, no credential fault is latched, no earlier report is in flight and no fresh telemetry sample is waiting. A separate `diagnostic-http` task opens a new TLS connection for each report and closes it afterwards, so a diagnostics failure never delays or removes a telemetry sample.

| Field | Meaning |
|---|---|
| `firmwareVersion` | `development`, or the signed version (`PROJECT_VER`, for example `s1-gnss-v1`) in fleet builds |
| `uptimeMs` | Milliseconds since boot |
| `freeHeapBytes` | Free heap |
| `rssiDbm` | Wi-Fi signal strength |
| `queueDepth`, `queueHighWater` | Current and maximum queue occupancy |
| `queueOverflowDrops`, `queueStaleDrops` | Samples overwritten when the queue was full, and samples discarded as older than 55 s |
| `acceptedFixes`, `rejectedFixes` | Telemetry samples accepted, and samples dropped or refused, since boot |
| `nmeaChecksumFailures` | NMEA sentences with a bad checksum since boot |
| `uartBufferOverflows`, `uartFifoOverflows` | UART receive overflows since boot |
| `resetTotal` | Resets recorded in RTC memory since the last power loss or configuration change |
| `fault` | `none` or `credential-rejected` |
| `flashEncryption`, `secureBoot` | Whether each hardware protection is active |
| `timestamp` | Device time of the report |
| `gnssFixAvailable` | Whether the latest evaluated fix is valid |
| `gnssNoFixMs` | Milliseconds without a valid fix (since boot if no fix yet); 0 while a fix is available |
| `lastTelemetryResponseCode` | Status of the last telemetry attempt, a negative transport code, or 0 before the first attempt |
| `resetReason` | Why the board last started, for example `power-on`, `brownout` or `software` |
| `wifiDownMs` | Milliseconds without a Wi-Fi link since the last power loss |
| `noInternetMs` | Milliseconds since the last power loss with Wi-Fi up while telemetry requests got no HTTP status |
| `wifiRejoins`, `uplinkRestarts` | Repairs made by the uplink supervisor since the last power loss (Section 4.6) |

Connect and read timeouts are 1.5 s each. A `2xx` response counts as success and confirms a pending OTA image. `401` latches the credential fault. `403` schedules the next report in 60 s. `400` makes the firmware leave out the last five fields until the next boot, so it still reports to a backend that predates them. Any other result, `400` included, retries after 5 s, doubled per consecutive failure, plus 0 to 5 s jitter, capped at 60 s. The backend keeps only the latest report, and logs the outage fields of each one as `[Devices] Tracker health`; an administrator reads it with `GET /api/devices/<DEVICE_ID>/diagnostics`.

### 3.4 Boot warm-up

`GET <BACKEND_URL>/live`, sent once per boot as soon as the Wi-Fi link is first up (issue #591 D4). It carries no credential and no body. `/live` answers `200` and starts no backend workers, but the request starts a Cloud Run instance that has scaled to zero. When the link comes up about 5 s or more before the first fix, as after a cold GNSS start, the first telemetry POST then finds the instance running instead of waiting through a 4 to 6 s cold start. The `diagnostic-http` task sends it on its own connection with a 1 s connect limit and a 6 s response limit, then closes the connection, so it never holds the publisher, the telemetry connection or the queue. The firmware logs `[Warmup] GET /live -> <status> in <ms> ms` and never retries the request; a failed warm-up changes nothing else.

## 4. Capture and delivery

### 4.1 Runtime tasks

| Task | Core | Stack | Watchdog | Owns |
|---|---|---|---|---|
| Arduino loop task | 1 (Arduino default) | Arduino default | Yes | UART, NMEA parser, fix evaluation, capture, flash checkpoint writes, status LED |
| `telemetry-publisher` | 0 | 20,480 bytes | Yes | Wi-Fi, NTP, telemetry HTTPS, diagnostics scheduling, OTA validation deadline |
| `diagnostic-http` | 0 | 12,288 bytes | No | Diagnostics HTTPS, boot warm-up |
| `firmware-maintenance` (fleet builds only) | 0 | 12,288 bytes | Yes | Release checks, installation reservation, image download |

All four tasks run at priority 1. The loop task and the publisher share only short critical sections around the queue and the health counters. A blocked TLS connection therefore never delays NMEA parsing, and the 8,192-byte UART buffer absorbs scheduling jitter.

```mermaid
flowchart LR
  subgraph CAPTURE["Arduino loop task, core 1"]
    UART["Drain UART, parse NMEA"] --> UTC{"Fresh valid RMC UTC?"}
    UTC -->|yes| CLOCK["Discipline clock"]
    UTC -->|no| EVAL{"1 s evaluation due?"}
    CLOCK --> EVAL
    EVAL -->|yes| VALID{"Fix valid?"}
    VALID -->|no| LOSS["Queue one GNSS-loss packet per episode"]
    VALID -->|yes| TRUST{"Clock trusted?"}
    TRUST -->|yes| PLAUS{"Plausible or re-anchored?"}
    PLAUS -->|yes| PUSH["Push to RTC queue; notify publisher"]
  end
  subgraph DELIVERY["telemetry-publisher task, core 0"]
    WIFI["Supervise Wi-Fi; schedule NTP"] --> STALE["Drop samples older than 55 s"]
    STALE --> NEWEST["Take newest sample"]
    NEWEST --> SEND{"Fresh at send time?"}
    SEND -->|no| DROP["Drop without HTTP"]
    SEND -->|yes| POST["HTTPS POST"]
    POST --> OUTCOME["Accept, retry, drop or latch (Section 2.4)"]
  end
  PUSH -. "task notification" .-> NEWEST
```

Figure 1. Capture on the loop task and delivery on the publisher task.

### 4.2 Fix acceptance

Each RMC sentence with a valid checksum and status `A` produces a candidate fix with its position, speed and course. Only the GGA sentence carries HDOP, and the receiver sends each epoch's RMC before its GGA, so the candidate waits for the GGA with the same receiver UTC time and takes that GGA's HDOP. The pairing also works when GGA comes first. If no matching GGA arrives within 500 ms, or the next RMC arrives first, the candidate is completed with HDOP unknown and sent with `gpsHdop` 99. An RMC with status `V` invalidates the fix at once. The candidate is valid only if all of these hold at evaluation:

| Check | Rule |
|---|---|
| Receiver silence | The latest RMC sentence is at most 2 s old. A stale fix stays invalid even after a `millis()` rollover. |
| Field age | Location at most 5 s old; speed and course, when present, at most 5 s old |
| HDOP | From the same epoch's GGA: finite and from 0 to 4. A GGA without a fix reports 99.99 and fails this check. |
| Coordinates | Latitude -90 to 90, longitude -180 to 180 |
| Speed | Finite and from 0 to 200 km/h |

A valid fix is captured only if it is plausible against the last captured fix. The firmware uses these rules, with the constants of `backend/src/lib/telemetryMotion.ts` (`backend/src/lib/telemetryParity.test.ts` keeps them equal):

- Travel envelope: the distance must not exceed an error budget plus travel at the faster of the two reported speeds (capped at 200 km/h) over the whole gap. The gap is the difference between the two samples' `timestamp` values, the same gap the backend uses. The firmware computes the error budget with each fix's HDOP and uses the larger value. Each budget is 15 m plus 7 m per HDOP unit (50 m when HDOP is unknown), plus 10 m when both speeds are at most 2.5 km/h, plus 1 m per 2 s of gap beyond 10 s (at most 10 m), bounded to 15 to 50 m.
- Reacquisition: after 5 min without a capture, any valid fix is accepted.
- Re-anchoring: three consecutive rejected fixes re-anchor the reference (about 3 s). Each must have HDOP from 0 to 4, follow the previous one by 0.5 to 5 s, be plausible against it, and be reachable from the old reference at 200 km/h. A single outlier, or one sentence evaluated twice, never re-anchors.

The backend re-anchors the same way only while its anchor is provisional: the first fix of a node, or the first after more than 5 min, until an ordinary plausible fix more than 60 s later confirms it. A confirmed backend anchor is re-anchored by three coherent fixes only after a gap of more than 60 s, within the reported speeds ([tracking algorithms](../design/TRACKING_ALGORITHMS.md)). So after the first minute a short multipath cluster that re-anchors the firmware is still held by the backend. A cold-start outlier, including one made of several correlated fixes, is replaced on both sides within seconds when the true fixes start inside that minute. If the outlier persists for longer, the backend holds the true fixes until the 5 min rule.

A rejected fix produces no sample and the serial line `[GNSS] Ignoring implausible position jump (<distance>m from last fix).`

### 4.3 Capture cadence and motion state

The loop task evaluates the latest fix every 1 s. It captures the fix when the fix is valid, the clock is trusted, the fix is plausible, its receiver epoch has not been captured yet, and at least 1 s has passed since the last capture. A change of at least 5 m, 15° or 5 km/h, or of motion state, also triggers a capture. The moving heartbeat is 1 s, so a moving bus produces a sample at every evaluation with a valid fix. The stopped heartbeat is 3 s, a fixed firmware constant (`STOPPED_HEARTBEAT_MS`), which still keeps a parked bus far inside the backend's 60 s freshness requirement for endpoint arrival and automatic turnaround. Two rules keep departure and arrival as fast as at 1 Hz: the first 3 s of every stop (`STOPPED_SETTLE_MS`) keep the 1 s cadence, and a raw speed reading of at least 2.5 km/h is captured at once when the last captured state was stopped, without waiting for the three readings that confirm the motion state. The 2.5 / 1.5 km/h thresholds and the three-reading confirmation are unchanged.

The evaluation timer runs independently of the 1 Hz receiver and re-arms 1,000 to 1,005 ms after the previous evaluation, so its phase drifts against the receiver. Each sample is therefore stamped with the time of its receiver epoch, not of the evaluation, and each epoch is captured at most once. When the phase wraps, every few minutes, the loop skips one epoch; the next sample then carries 2 s of travel under a 2 s `timestamp` delta, so neither the firmware nor the backend rejects it. An RMC sentence lost to a checksum error produces no sample instead of a repeat of the previous epoch. The heartbeats are still measured between evaluations.

The motion state changes to `moving` after three consecutive evaluations at 2.5 km/h or more, and to `stopped` after three consecutive evaluations at 1.5 km/h or less. A reading between the two thresholds resets a pending change, so isolated noisy readings cannot complete one.

### 4.4 Queue, ordering and expiry

| Property | Value |
|---|---|
| Capacity | 100 samples, about 5.5 KiB. `main.cpp` asserts that the queue and the reset statistics fit in 6 KiB of the 8 KiB RTC slow memory. |
| Storage | RTC no-init memory. It survives software, panic, watchdog and brownout resets, and is lost on power loss. |
| Recovery check | Layout identifier, a configuration tag derived from `DEVICE_ID` and `BACKEND_URL`, and a checksum. Any mismatch resets the queue. |
| Overflow | The oldest sample is overwritten and counted in `queueOverflowDrops`. |
| Expiry | Before each send the publisher discards samples older than 55 s (`queueStaleDrops`). It also drops a sample whose age at the exact send time is negative or 55 s or more, without sending HTTP. |
| Order | The publisher always sends the newest sample, so live state recovers first after an outage. |
| Acknowledgement | `200` or `202` removes the sample and every older sample, and keeps samples captured during the request. |

The 55 s margin keeps a delivered sample inside the backend's 60 s acceptance window when the request reuses the open connection or a new connection takes less than 5 s. A new connection can spend up to 12 s on DNS, TCP and the TLS handshake before the backend receives the request, so a sample sent at 48 to 55 s old can arrive too late. The backend then answers `400`. When the sample is 55 s old or more at the response, the firmware drops it with the line `[HTTPS] Sample expired in transit` and schedules no retry delay, so the next fresh sample goes out at once. A `400` for a younger sample is a payload fault and keeps the 30 s pause. At one capture per second the queue holds about 100 s of samples, of which only the newest 55 s are deliverable. After complete power loss the firmware can restore one sample from the flash checkpoint ([cold power recovery](COLD_POWER_RECOVERY.md)).

### 4.5 Clock discipline

The firmware sends telemetry only while its clock is trusted: no unresolved disagreement between sources, and a time at or after 2023-11-14 (epoch 1,700,000,000,000 ms).

1. GNSS time is the primary source. An RMC date and time at most 2 s old, with a valid calendar date from 2023 to 2099, is converted without time-zone functions. The firmware uses GNSS time only while the last three distinct RMC epochs advance with the monotonic clock: 0.5 to 3 s apart, each within 250 ms of the expected advance.
2. After the first application, the firmware corrects the system clock from GNSS at most once per minute and only when the difference is 1.5 s or more.
3. NTP (`pool.ntp.org`, `time.google.com`) starts when Wi-Fi connects and repeats every 6 h. The firmware vets each NTP result before it changes the time. After an accepted NTP result it logs the NTP/GNSS divergence when a corroborated RMC arrived in the last 4 s, projecting the held GNSS reference of item 5; otherwise it logs that it awaits a GNSS cross-check.
4. A correction of more than 10 s against an already trusted clock needs a fresh agreeing peer: an NTP result at most 10 min old, or a GNSS reference. If GNSS and NTP disagree by more than 1.5 s, the firmware pauses new TLS connections and telemetry instead of changing the certificate time, and retries NTP every 60 s.
5. Sample times come from the GNSS reference projected with the monotonic clock while that reference is less than 24 h old, and otherwise from the system clock. Each RMC carries 0 to about 30 ms of output and parsing latency, so the firmware replaces the reference only when a corroborated RMC differs from the projection by more than 50 ms, or the reference is 1 h old. Sample times therefore do not step back on every sentence.

These checks establish consistency between sources, not cryptographic authenticity of GNSS or NTP time.

### 4.6 Uplink supervision

A hotspot can keep its Wi-Fi up while it has no mobile data. The Wi-Fi retry then sees a healthy link and does nothing, as on 18 and 21 December 2026 when the tracker stayed on Wi-Fi without internet for more than an hour. The publisher therefore also watches whether requests are answered (`uplink_recovery_policy.h`):

- An outage starts when the Wi-Fi link drops or a telemetry request gets no HTTP status. Any HTTP status, also one for a health report, ends it, because even a `503` proves that the path works.
- With the link up and a failed request in the last 60 s, the firmware rejoins Wi-Fi after 2 min and then every 3 min. This renews the DHCP lease and closes every socket.
- After 12 min without backend contact it restarts the board, but not within 2 min of the link coming back. The delay doubles with each restart, up to 60 min, until a request is answered. The queue and the totals survive in RTC memory. A fleet image that still awaits validation is not restarted, because that would roll it back.
- Without a GNSS fix nothing is sent, so an old failure alone never causes an action. A failure after such a gap starts a new outage.

A relay on a USB dongle's supply, named by `DONGLE_POWER_PIN`, lets the firmware also restart the dongle. This covers a tracker that cannot join the dongle at all, which was reported on 23 December 2026 while a phone could still use it.

- The supply is cut for 10 s after 3 min without backend contact. A link that is down must also have been down for 60 s, and a link that is up follows the 2 min rule above.
- The next cut waits 6, 12, 24 and then 30 min after the power returns, until a request is answered. These counts survive a board restart in RTC memory; the wait itself starts again.
- The idle level keeps the dongle powered. A tracker that is off, booting or reset leaves it on.
- Power cuts are printed on the serial log. The health report does not carry them.

Without the relay the firmware cannot restart the hotspot. A missing data pack or missing coverage is not repaired by either.

## 5. Timing and limits

| Parameter | Value |
|---|---|
| Fix evaluation | Every 1 s |
| Moving and stopped heartbeat | 1 s and 3 s (first 3 s of a stop at 1 s) |
| Motion thresholds | Moving at 2.5 km/h or more, stopped at 1.5 km/h or less, 3 consecutive evaluations |
| Material change | 5 m, 15°, 5 km/h |
| Receiver silence limit | 2 s |
| Fix field age limit | 5 s |
| HDOP limit | 4 |
| Wait for the epoch's GGA (HDOP) | 500 ms |
| GNSS clock reference | Replaced when more than 50 ms off the receiver, or 1 h old |
| Re-anchoring | 3 fixes, 0.5 to 5 s apart |
| Reacquisition after gap | 5 min |
| Queue | 100 samples |
| Delivery freshness margin | 55 s |
| DNS caller wait (telemetry and diagnostics) | 1 s ([DNS cold connect](DNS_COLD_CONNECT.md)) |
| Telemetry TCP connect | 1 s |
| Telemetry request and read | 1.5 s after an accepted request; 6 s for the first request after boot or after any failure |
| Accepted-body drain | 1 s ([HTTPS response reuse](HTTPS_RESPONSE_REUSE.md)) |
| TLS handshake | 10 s |
| Diagnostics connect and read | 1.5 s each |
| Boot warm-up | Once per boot; connect 1 s, response 6 s (Section 3.4) |
| Telemetry retry | Section 2.4 |
| Wi-Fi retry | First attempt at once, then 5, 10, 20, 40 and 60 s, repeating at 60 s |
| Task watchdog | 25 s, panic and restart |
| Diagnostics | First at 30 s, then every 30 min while healthy and every 5 min while a fault is active (Section 3.3) |
| NTP cross-check | At Wi-Fi connection, then every 6 h; every 60 s while sources disagree |
| GNSS clock correction | 1.5 s or more, at most once per minute |
| Flash checkpoint | First captured fix after boot, then at most every 10 s |

`main.cpp` asserts at compile time that the DNS, connect, TLS handshake, request and drain limits together (14.5 s) stay below the 25 s watchdog. These are separate phase limits, not an end-to-end deadline.

Wi-Fi runs in station mode only, with persistence off, automatic reconnection on, fast scan, strongest access point first and modem sleep off. The firmware treats the link as up only when the Arduino status reports a connection and the ESP32 driver still reports an associated access point, and each retry issues a new connect request. The firmware never starts an access point or an HTTP server.

## 6. Failure handling

| Failure | Detection | Firmware behaviour | Remaining action |
|---|---|---|---|
| Vehicle power or cabling | Resets, missing telemetry | Reset reason counted in RTC memory and reported as `resetTotal`; one checkpointed sample can survive power loss | Automotive wiring, spares |
| Receiver, antenna or UART | `[GNSS] Not connected`, `gnssFixAvailable` `false`, checksum or UART overflow counters | One GNSS-loss packet, then silence until a valid fix | Physical inspection, antenna placement |
| Wi-Fi or hotspot | `[WiFi]` lines, RSSI, transport errors | Indefinite bounded retry; samples queue and expire after 55 s | Coverage and hotspot redundancy |
| Clock | `[Clock]` rejection lines | No telemetry or TLS while untrusted | Check receiver time and NTP reachability |
| Backend or Firebase | `5xx`, transport errors | Exponential retry with jitter after `5xx`, and 250 ms to 2 s after transport errors (Section 2.4); newest sample first on recovery | Backend availability |
| Device credential | `401`, three LED pulses | Publishing stops and the radio switches off until restart | Repair the registry, reprovision or reflash, then restart |
| Device assignment | `403` | Wi-Fi stays on; retry every 60 s | Repair the bus and route assignment. Cloud Run also answers `403` when `allUsers` lacks the invoker role ([hardware guide](../../hardware/README.md#10-troubleshooting)). |
| Root CA rotation | TLS failure | Fails closed | Reflash with the new root CA before the old issuer expires |
| Hardware security (fleet) | Four LED pulses, diagnostics booleans | Halts after the `secrets.h` checks and before it starts networking | [Hardware security provisioning](../security/HARDWARE_SECURITY_PROVISIONING.md) |
| Task stall | Watchdog reset, `[Boot] Recovered from ... reset` | Restart; the RTC queue survives | Capture the serial log |
| Backend cold start (Cloud Run with no running instance) | Read timeouts on the first requests after an idle period | At boot, the warm-up (Section 3.4) usually starts the instance before the first sample. The first request after boot or after a failure waits 6 s for a response; after a read timeout the firmware retries after 250 ms to 2 s, and samples stay queued under the 55 s expiry | None, or a minimum instance ([staging runtime configuration](../operations/STAGING_RUNTIME_CONFIG.md#8-verification)) |

## 7. Diagnosis and evidence

### 7.1 Serial traces

Development builds print traces by default; fleet builds print them only when built with `EKI_ENABLE_FLEET_TRACES=1`. Health lines print in every build.

| Line | Content |
|---|---|
| `[TelemetryTrace]` `device_capture` (version 2) | Sequence, sample time, receiver UTC, RMC first-byte and checksum times, evaluation and enqueue monotonic times |
| `[TelemetryTrace]` `device_http` (version 1) | Sample, send and receive device times, server receive and respond times, HTTP duration, status, attempt |
| `[TelemetryTrace]` `device_http_complete` (version 2) | Send, header and body-drain monotonic times, whether the response completed |
| `[NetworkTiming]`, `[TlsResources]`, `[AllocationTiming]`, `[GnssTrace]` | DNS and TLS timing, heap and stack headroom, JSON preparation time, per-RMC receiver state and receiver UTC, and for each epoch whether its HDOP came from the paired GGA (`epoch=paired`) and how long after the RMC |
| `[Telemetry] Evidence` (every diagnostics cycle) | Captures, attempts, retries, capture age, accepted age, queue depth, remaining retry delay |
| `[PowerCheckpoint]`, `[FirmwareResources]`, `[HTTPS]`, `[WiFi]`, `[GNSS]`, `[Clock]` | Health and failure lines |

`configuredHandshakeTimeoutMs` in `[NetworkTiming]` is the configured limit, not a measured handshake. The [telemetry latency baseline](../operations/TELEMETRY_LATENCY_BASELINE.md) and [field capture](../operations/FIELD_CAPTURE.md) procedures consume these lines.

### 7.2 Gap classification

Treat a gap in live updates as intentional only when the `[Telemetry] Evidence` line shows `captureSeen=1`, a `captureAgeMs` within the heartbeat (1 s moving or settling, 3 s stopped), and no queue or retry delay. A `captureAgeMs` above the heartbeat points to GNSS capture or fix quality. A current capture with a growing `acceptedAgeMs`, a non-zero queue, a retry delay, stale drops, transport errors or rejections points to delivery.

### 7.3 Backend latency metrics

The admin-only `GET /api/health` response contains `telemetry` latency summaries over a rolling window of 512 samples per process; a backend restart resets them.

| Field | Measures |
|---|---|
| `deviceQueueLatencyMs` | `deviceSentAt` minus `timestamp`: time a sample spent on the device |
| `networkLatencyMs` | Server receipt minus `deviceSentAt` |
| `deviceToServerLatencyMs` | Server receipt minus `timestamp` |
| `processingLatencyMs`, `rtdbWriteLatencyMs` | Backend processing and Realtime Database transaction time |

The cross-clock values are valid only while the device clock is correct.

### 7.4 Recorded evidence

A capture on 20 October 2026 contained one payload whose `deviceSentAt` preceded its `timestamp` by 30 ms. Replaying that payload produces the backend rejection `invalid_device_sent_at`. The capture establishes the invalid ordering, not the physical cause of the clock adjustment. The send-time check in Section 4.4 drops such a sample before it is sent; the native test `test_send_boundary_rechecks_original_sample_after_clock_rewind` covers the check.

A later analysis of the firmware (2 December 2026) found a mechanism that can produce this ordering. The firmware replaced its GNSS clock reference on every corroborated RMC, so a sentence processed up to about 30 ms later than the previous one stepped the sample clock back by that amount. When such a step fell between the capture and the publisher's read of `deviceSentAt` on the other core, the sample was dropped. The firmware now holds the reference through that jitter (Section 4.5; native test `test_gnss_reference_ignores_sub_jitter_latency_steps`). Whether this caused the 20 October capture is not established.

## 8. Physical acceptance

A successful build and native tests do not establish physical behaviour. Before fleet use, test on the target hardware:

- cold and warm GNSS acquisition, stationary drift, urban multipath and covered-road loss;
- Wi-Fi loss and recovery, backend outage and recovery, and power cycling during an active ride;
- credential rejection (`401` switches the radio off and shows three pulses) and assignment rejection (`403` keeps the radio on);
- that no access point or port 80 listener appears during outages, and that a reflash with a different `secrets.h` never reuses old Wi-Fi credentials;
- every route stop in order and the ride's completion;
- the receiver timing behind Sections 4.2, 4.3 and 4.5: `[GnssTrace] epoch=paired` for nearly every epoch with `rmcToCompleteMs` under 200, one sample per receiver epoch and no device rejections at 65 km/h or more, and no `[HTTPS] Dropping sample outside send-time clock/freshness bounds.` line in 1 h on `esp32dev-quiet`.

Record p50, p95 and p99 display latency, serial reset and failure logs, the source commit, the firmware image hash, route and weather.
