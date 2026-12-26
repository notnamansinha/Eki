# Firmware Headers

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-PKG-004 | 1.5 | Current | 2026-12-24 |

## 1. Purpose

This folder holds the firmware's configuration template and its header-only policies. PlatformIO puts this folder on the include path of every environment, and `src/CMakeLists.txt` adds it for the ESP-IDF builds (`esp32dev-journal` and `esp32dev-secure`), so both the board builds and the `native` test environment compile these headers. Policy headers include only the C++ standard library (and ArduinoJson for `json_payload.h`), so the host tests run the same code that the board runs. Behaviour is specified in the [hardware telemetry contract](../../docs/hardware/HARDWARE_TELEMETRY.md); tests are described in the [firmware tests](../test/README.md) guide.

## 2. Configuration

| File | Contents |
|---|---|
| `secrets.example.h` | Tracked template that defines `WIFI_SSID`, `WIFI_PASS`, `DEVICE_ID` and `DEVICE_SECRET` with placeholder values, and `BACKEND_URL` and `BACKEND_ROOT_CA` with the Cloud Run staging origin and its root CA, GTS Root R1. The `native` suite `test_telemetry_policy` includes it to prove that an unedited copy fails boot validation. |
| `secrets.h` | Ignored copy of the template with the device's real values. The firmware's only configuration source. |
| `firmware_config.h` | Boot validation of the six definitions, the length limits (`DEVICE_ID` 128, `DEVICE_SECRET` 20 to 128, `BACKEND_URL` 256, `BACKEND_ROOT_CA` 3,072 bytes) and the name of the first invalid definition |

The value rules and the procedure that fills `secrets.h` are in the [hardware guide](../README.md#43-compile-time-configuration-file). Never put real credentials in `secrets.example.h`.

## 3. Policy headers

| Header | Contents | Native suite |
|---|---|---|
| `telemetry_policy.h` | Timing constants, fix freshness and range checks, HDOP limit, RMC/GGA same-epoch HDOP pairing (`GnssEpochHdop`, `GNSS_GGA_PAIRING_TIMEOUT_MS`), receiver-epoch sample stamps (`receiverEpochTimestampMs`) and one capture per epoch (`CapturedEpoch`), GNSS-loss packet stamp (`gnssLossTimestampMs`), adaptive travel envelope, re-anchoring, motion hysteresis, capture decision, HTTP outcome classification, retry and `Retry-After` delays, retry freshness, in-transit expiry of a `400` sample (`sampleExpiredInTransit`), diagnostics retry | `test_telemetry_policy` |
| `telemetry_queue.h` | `NewestFirstTelemetryQueue`: the 100-sample RTC ring with newest-first delivery, acknowledgement compaction, stale-sample expiry and integrity check | `test_telemetry_policy`, `test_checkpoint_journal` |
| `clock_policy.h` | Calendar-safe UTC conversion, GNSS epoch corroboration, correction thresholds, monotonic projection, GNSS reference hysteresis (`shouldReplaceGnssReference`, `GNSS_REFERENCE_JITTER_MS`, `GNSS_REFERENCE_REFRESH_MS`) and the NTP cross-check projection gated on recent corroboration (`projectCorroboratedGnssEpochMs`) | `test_telemetry_policy` |
| `connectivity_policy.h` | Wi-Fi link check and retry backoff, SSID and passphrase validation, fault codes and LED pulse patterns | `test_telemetry_policy` |
| `firmware_update_policy.h` | OTA manifest and signed-version validation, update gates, check schedule and the 5 min rollback deadline | `test_firmware_update_policy` |
| `http_response.h` | Reuse guard for the persistent telemetry socket, accepted-body length check and bounded body drain | `test_http_response`, `test_http_reuse_guard` |
| `json_payload.h` | Serializes a JSON document only when it is complete and fits the buffer | `test_json_payload` |
| `checkpoint_journal.h` | Append-only ring of 128-byte authenticated checkpoint records | `test_checkpoint_journal` |
| `reset_stats.h` | Reset-reason counters kept in RTC memory | `test_reset_stats` |
| `dns_resolution_policy.h` | Single-slot DNS state with the 1 s caller budget and network epochs | `test_dns_resolution_policy` |
| `uplink_recovery_policy.h` | Detects Wi-Fi that is up without internet, decides when to rejoin Wi-Fi, reboot the hotspot or restart, and keeps the outage totals in RTC memory | `test_uplink_recovery_policy` |
| `hotspot_admin.h` | Login and reboot messages of the bus hotspot's admin page, a 1 KB cap on the answer, session validation, and the check that the password goes only to the configured hotspot | `test_hotspot_admin` |
| `boot_warmup_policy.h` | One unauthenticated `GET /live` per boot once the station link is up (#591 D4): the path, the 1 s connect and 6 s response limits, and the once-per-boot latch | `test_boot_warmup_policy` |

## 4. Platform adapters

These headers depend on Arduino, lwIP, ESP-IDF or mbedTLS. The host tests compile them against adapters.

| Header | Contents | Host coverage |
|---|---|---|
| `bounded_dns_resolver.h` | Runs DNS on the lwIP TCP/IP thread through `tcpip_try_callback` | `test_bounded_dns_resolver` with stubs in `test/test_bounded_dns_resolver/stubs/` |
| `encrypted_checkpoint.h` | Flash storage on the `gps_log` partition (or the `coredump` fallback), the AES-256-GCM record codec, and compile-time guards for the `esp32dev-journal` build | `scripts/test_host_protocols.py` with adapters in `test-support/crypto/` |
