# HTTPS Response Reuse

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-HW-004 | 1.7 | Current | 2026-12-02 |

## 1. Introduction

The telemetry publisher keeps one verified HTTPS connection open between samples, so a sample sent every second while the bus moves, or every 3 s once it has stopped, normally skips DNS, TCP and TLS setup. This document describes when the firmware reuses that connection and when it closes it. Reuse does not make the first certificate verification faster, and the firmware does not use TLS session tickets yet (Section 4.1). New connections follow the [DNS cold connect](DNS_COLD_CONNECT.md) design. Diagnostics, release checks and firmware downloads open a new connection each time and are outside this design.

## 2. Context

`hardware/platformio.ini` pins `espressif32@7.0.1`, which selects Arduino-ESP32 2.0.17. The design depends on these behaviours of that release [1], [2], [3]:

- A request-local `HTTPClient` closes an externally owned client in its destructor. `end()` keeps the socket only while reuse remains valid.
- On an already connected client, the request path discards buffered bytes before `sendHeader()` performs the first write.
- `Client::available`, `write` and `stop` are virtual, so a wrapper can intercept them.
- `HTTPClient::getSize()` returns `-1` when no length is known, and `getStreamPtr()` can be null after a disconnect.
- `WiFiClientSecure::flush()` does nothing, reads must follow reported availability, and `setHandshakeTimeout()` takes seconds.

## 3. Design

### 3.1 Connection ownership

One publisher-owned, static `HTTPClient` lives for the whole process, so its destructor never closes the socket between samples. It is configured once: 1 s connect timeout, 1.5 s request timeout, reuse on, redirects off, and six collected response headers (`Retry-After`, `X-Eki-Server-Received-At`, `X-Eki-Server-Responded-At`, `Ngrok-Error-Code`, `Content-Length`, `Transfer-Encoding`). Root CA, hostname and clock validation stay on. The server that terminates the device's TLS connection decides how long an idle socket stays open: Google's front end for the Cloud Run backend, the ngrok edge for a tunnelled workstation, or the TLS reverse proxy in front of a VPS backend ([VPS guide](../../deploy/vps/README.md)). The repository sets none of these idle limits. The Node.js server's own limits, a 65 s keep-alive timeout and at most 100 requests per socket (`backend/src/server.ts`), apply only to a device that connects to the backend process directly over `http://` on a bench network. Between accepted samples the telemetry socket is idle for about 1 s while the bus moves and about 3 s once it has stopped.

### 3.2 Request boundary guard

`ReuseGuardedClient` in [`http_response.h`](../../hardware/include/http_response.h) wraps the telemetry client. The publisher arms the guard before each request. From then until the first byte of the request is written, the wrapper closes the transport if it sees buffered data, either from the library's reuse check or from a final availability check before that write. Data that arrives after the first request write stays visible to response parsing; the library's reuse path cannot silently consume it.

### 3.3 Accepted response drain

The connection stays open only after a response that meets every condition:

1. The status is `200` or `202`.
2. There is exactly one exposed decimal `Content-Length` from 0 to 1,024, it agrees with `HTTPClient::getSize()`, and there is no `Transfer-Encoding`.
3. The firmware reads the whole body through a 128-byte stack buffer within one 1,000 ms deadline, and no bytes follow it.

Any other outcome closes the socket: an unknown, malformed, chunked or oversized length, truncation, a slow drip past the deadline, a stream error, or trailing data. The pinned parser keeps only one value for a repeated header, so this check does not replace a full wire parser. A complete acknowledgement still counts as accepted when the cleanup closes the socket; the firmware never replays a POST that the backend accepted.

## 4. Constraints and risks

- The four device-credential routes answer without CSP, HSTS, CORS, `RateLimit-*`, `ETag` and `X-Powered-By` to keep each response small, and keep `Content-Length`, `Retry-After`, `X-Eki-*`, `X-Content-Type-Options` and `Cache-Control: no-store` ([browser API security](../security/BROWSER_API_SECURITY.md), issue #589). The drain in Section 3.3 relies only on the kept headers.
- Request duration includes backend processing; it is not a measure of certificate work.
- Physical acceptance still needs cold and warm telemetry, idle expiry, peer close, Wi-Fi loss and recovery, certificate rejection, sustained heap, watchdog and GNSS checks, and connection counts before and after a change.

### 4.1 TLS session resumption spike (issue #589 D5)

Status: planned, not built. The maintainer chose D5 A on 2026-12-01: a one-day spike first, then a go or no-go decision. `HTTP_REQUEST_TIMEOUT_MS` stays at 1.5 s. Until the spike passes, every new connection (after a closed telemetry socket, and for every diagnostics report and release check) performs a full handshake.

Why: a measured reconnect after a drop took about 1.4 s of DNS and 3.3 s of TLS, and a full handshake reads about 7.2 KB (7,224 B). Resumption is the only #589 change that shortens that stall on a weak link. The estimate is 0.5 to 2 s per reconnect (DNS is not removed) and at most 1.5 KB per resumed handshake.

Spike, on a development build branch against staging:

1. Confirm that the precompiled mbedTLS in the pinned core (Arduino-ESP32 2.0.17, TLS 1.2 only) has client session tickets or a session cache enabled, and that the Cloud Run front end issues tickets for the cipher suites in `tls_profile.cpp`. If either is missing, stop: the answer is no-go.
2. Extend the existing `--wrap` hooks (`hardware/src/tls_profile.cpp`, `build_flags` in `hardware/platformio.ini`) with a wrap of `mbedtls_ssl_handshake`. It keeps one saved session per task (publisher, diagnostics, maintenance), keyed by task handle like the prepared ECDHE keys. Before a handshake it offers the task's saved session with `mbedtls_ssl_set_session`; after a successful handshake it stores the new session with `mbedtls_ssl_get_session`. Sessions never cross tasks.
3. Fall back cleanly: any handshake or certificate failure, a changed host or a ticket the server refuses discards the saved session, and the next attempt is a full handshake with the normal certificate checks. A resumed handshake skips ECDHE, so the prepared P-256 key goes unused; it must still be released.
4. Measure on a bench capture: at least 20 forced reconnects each with and without a saved session. Record the bytes read during the handshake, reconnect-to-accepted time, the free heap and the largest free block before and after.

Go only if the spike passes (resumed handshakes read at most 1.5 KB, the fallback works and heap stays flat) and either at least 2% of requests fail on the chosen SIM over a week or the #583 re-measure sees any stall over 3 s. Post the measurements and the decision on #589. If built, it ships in the same USB reflash as #588 and is accepted by #589 check 8 (resumed handshakes at most 1.5 KB, reconnect-to-accepted p95 at most 2 s). Resumption does not apply if #581 D3 picks a cellular module whose AT stack terminates TLS.

## 5. Verification

The native suites `test_http_response` and `test_http_reuse_guard` cover:

- every accepted body length from 0 to 1,024 bytes;
- rejected statuses, missing, malformed or mismatched lengths, transfer encoding and oversized lengths;
- fragmented reads, peer close after a complete body and trailing bytes;
- truncation, slow-drip data, the final-read deadline boundary and clock rollover;
- read, availability, disconnect and missing-stream failures;
- buffered bytes during the library reuse check, bytes arriving before the first request write, availability failures, clean guard release and unguarded response visibility.

Run the repository gates before a release:

```powershell
platformio test --project-dir hardware -e native
platformio run --project-dir hardware -e esp32dev
platformio run --project-dir hardware -e esp32dev-secure
```

## 6. References

[1] Espressif Systems, "HTTPClient.cpp," arduino-esp32 release 2.0.17, github.com/espressif/arduino-esp32/blob/2.0.17/libraries/HTTPClient/src/HTTPClient.cpp. Accessed: 2026-10-30.

[2] Espressif Systems, "Client.h," arduino-esp32 release 2.0.17, github.com/espressif/arduino-esp32/blob/2.0.17/cores/esp32/Client.h. Accessed: 2026-10-30.

[3] Espressif Systems, "WiFiClientSecure," arduino-esp32 release 2.0.17, github.com/espressif/arduino-esp32/tree/2.0.17/libraries/WiFiClientSecure/src. Accessed: 2026-10-30.
