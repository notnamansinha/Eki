#include <unity.h>

#include "clock_policy.h"
#include "connectivity_policy.h"
#include "firmware_config.h"
#include "secrets.example.h"
#include "telemetry_policy.h"
#include "telemetry_queue.h"

using namespace eki::telemetry;

void setUp() {}
void tearDown() {}

struct QueuedSample {
  int64_t timestamp;
  uint32_t sequence;
  int value;
};

void test_haversine_and_heading_wrap() {
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.0f, static_cast<float>(haversineMeters(23.0, 72.0, 23.0, 72.0)));
  TEST_ASSERT_FLOAT_WITHIN(1.0f, 111.2f, static_cast<float>(haversineMeters(0.0, 0.0, 0.001, 0.0)));
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 2.0f, static_cast<float>(headingDelta(1.0, 359.0)));
}

void test_gnss_fix_requires_fresh_coherent_fields() {
  const uint32_t fresh = GNSS_FIX_MAX_AGE_MS;
  const uint32_t stale = GNSS_FIX_MAX_AGE_MS + 1;
  TEST_ASSERT_TRUE(gnssFixFieldsAreFresh(true, fresh, true, fresh, false, 0, false, 0));
  TEST_ASSERT_TRUE(gnssFixFieldsAreFresh(true, 0, true, 0, true, fresh, true, fresh));
  TEST_ASSERT_FALSE(gnssFixFieldsAreFresh(false, 0, true, 0, false, 0, false, 0));
  TEST_ASSERT_FALSE(gnssFixFieldsAreFresh(true, stale, true, 0, false, 0, false, 0));
  TEST_ASSERT_TRUE(gnssFixFieldsAreFresh(true, 0, false, 0, false, 0, false, 0));
  TEST_ASSERT_FALSE(gnssFixFieldsAreFresh(true, 0, true, stale, false, 0, false, 0));
  TEST_ASSERT_FALSE(gnssFixFieldsAreFresh(true, 0, true, 0, true, stale, false, 0));
  TEST_ASSERT_FALSE(gnssFixFieldsAreFresh(true, 0, true, 0, false, 0, true, stale));
}

void test_out_of_range_coordinates_are_not_a_fix() {
  // TinyGPS++ accepts any checksummed DDMM digits, so 9500.0000,N becomes 95.
  // The backend rejects such samples with 400, which costs a 30 s retry pause.
  TEST_ASSERT_TRUE(coordinatesAreValid(23.0, 72.0));
  TEST_ASSERT_TRUE(coordinatesAreValid(-90.0, -180.0));
  TEST_ASSERT_TRUE(coordinatesAreValid(90.0, 180.0));
  TEST_ASSERT_FALSE(coordinatesAreValid(95.0, 72.0));
  TEST_ASSERT_FALSE(coordinatesAreValid(-90.5, 72.0));
  TEST_ASSERT_FALSE(coordinatesAreValid(23.0, 185.0));
  TEST_ASSERT_FALSE(coordinatesAreValid(23.0, -180.5));
  TEST_ASSERT_FALSE(coordinatesAreValid(NAN, 72.0));
  TEST_ASSERT_FALSE(coordinatesAreValid(23.0, INFINITY));
}

void test_implausible_speed_is_rejected_instead_of_clamped() {
  TEST_ASSERT_TRUE(speedIsPlausible(0.0));
  TEST_ASSERT_TRUE(speedIsPlausible(200.0));
  TEST_ASSERT_FALSE(speedIsPlausible(-0.1));
  TEST_ASSERT_FALSE(speedIsPlausible(200.1));
  TEST_ASSERT_FALSE(speedIsPlausible(NAN));
  TEST_ASSERT_FALSE(speedIsPlausible(INFINITY));
  TEST_ASSERT_FALSE(speedIsPlausible(-INFINITY));
}

void test_receiver_hdop_must_fit_the_telemetry_contract() {
  // TinyGPS++ stores HDOP as a signed decimal, so a checksummed "-1.5" is
  // committed as valid. The backend rejects gpsHdop < 0 with 400.
  TEST_ASSERT_TRUE(gnssHdopIsAcceptable(0.0));
  TEST_ASSERT_TRUE(gnssHdopIsAcceptable(GNSS_HDOP_MAX));
  TEST_ASSERT_FALSE(gnssHdopIsAcceptable(GNSS_HDOP_MAX + 0.01));
  TEST_ASSERT_FALSE(gnssHdopIsAcceptable(-0.01));
  TEST_ASSERT_FALSE(gnssHdopIsAcceptable(-1.5));
  TEST_ASSERT_FALSE(gnssHdopIsAcceptable(NAN));
  TEST_ASSERT_FALSE(gnssHdopIsAcceptable(INFINITY));
}

void test_stale_receiver_fix_latches_invalid_before_millis_rollover() {
  bool valid = true;
  const uint32_t observedAt = 1000;
  TEST_ASSERT_TRUE(latchFreshness(valid, observedAt, observedAt + 2000, 2000));
  TEST_ASSERT_FALSE(latchFreshness(valid, observedAt, observedAt + 2001, 2000));
  // One 32-bit millis() cycle later the subtraction looks fresh again. The
  // latched result must not resurrect a fix the receiver never refreshed.
  const uint32_t wrapped = observedAt + 500;
  TEST_ASSERT_TRUE(static_cast<uint32_t>(wrapped - observedAt) <= 2000);
  TEST_ASSERT_FALSE(latchFreshness(valid, observedAt, wrapped, 2000));
  TEST_ASSERT_FALSE(valid);

  bool rolledFresh = true;
  TEST_ASSERT_TRUE(latchFreshness(rolledFresh, UINT32_MAX - 500, 1000, 2000));
  TEST_ASSERT_TRUE(rolledFresh);
}

void test_motion_hysteresis_filters_single_noisy_readings() {
  MotionTracker tracker;
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(3.0));
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(3.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(3.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(2.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(1.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(1.0));
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(1.0));
}

void test_motion_hysteresis_requires_consecutive_qualifying_readings() {
  MotionTracker tracker;
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(3.0));
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(3.0));
  // A neutral-band sample preserves the confirmed state but breaks this
  // pending transition. Three new high readings are required.
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(2.0));
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(3.0));
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(3.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(3.0));

  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(1.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(1.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(2.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(1.0));
  TEST_ASSERT_EQUAL_STRING("moving", tracker.update(1.0));
  TEST_ASSERT_EQUAL_STRING("stopped", tracker.update(1.0));
}

void test_telemetry_timing_policy_is_explicit_and_safe() {
  TEST_ASSERT_EQUAL_UINT32(1000, TELEMETRY_EVALUATION_INTERVAL_MS);
  TEST_ASSERT_EQUAL_UINT32(1000, MOVING_HEARTBEAT_MS);
  TEST_ASSERT_EQUAL_UINT32(3000, STOPPED_HEARTBEAT_MS);
  TEST_ASSERT_EQUAL_UINT32(3000, STOPPED_SETTLE_MS);
  TEST_ASSERT_EQUAL_UINT8(3, MOTION_CONFIRMATION_READINGS);
  TEST_ASSERT_EQUAL_UINT32(1500, HTTP_REQUEST_TIMEOUT_MS);
  TEST_ASSERT_EQUAL_UINT32(1000, HTTP_CONNECT_TIMEOUT_MS);
  TEST_ASSERT_EQUAL_UINT32(10, TLS_HANDSHAKE_TIMEOUT_SECONDS);
  TEST_ASSERT_EQUAL_UINT32(1500, MAINTENANCE_HTTP_TIMEOUT_MS);
  TEST_ASSERT_TRUE(HTTP_REQUEST_TIMEOUT_MS < 25000);
}

void test_retry_backoff_is_jittered_and_bounded() {
  TEST_ASSERT_EQUAL_UINT32(250, deliveryRetryDelayMs(0, 0, true));
  TEST_ASSERT_EQUAL_UINT32(749, deliveryRetryDelayMs(0, 999, true));
  TEST_ASSERT_EQUAL_UINT32(1000, deliveryRetryDelayMs(1, 0, true));
  TEST_ASSERT_EQUAL_UINT32(1999, deliveryRetryDelayMs(6, 999, true));
  TEST_ASSERT_EQUAL_UINT32(30000, deliveryRetryDelayMs(6, 999, false));

  TEST_ASSERT_EQUAL_UINT32(1000, retryDelayMs(0, 0));
  TEST_ASSERT_EQUAL_UINT32(1999, retryDelayMs(0, 999));
  TEST_ASSERT_EQUAL_UINT32(16042, retryDelayMs(4, 42));
  TEST_ASSERT_EQUAL_UINT32(30000, retryDelayMs(5, 999));
  TEST_ASSERT_EQUAL_UINT32(30000, retryDelayMs(99, 999));
}

void test_diagnostic_retry_backoff_is_bounded() {
  TEST_ASSERT_EQUAL_UINT32(0, diagnosticRetryDelayMs(0));
  TEST_ASSERT_EQUAL_UINT32(5000, diagnosticRetryDelayMs(1));
  TEST_ASSERT_EQUAL_UINT32(9999, diagnosticRetryDelayMs(1, 4999));
  TEST_ASSERT_EQUAL_UINT32(10000, diagnosticRetryDelayMs(2));
  TEST_ASSERT_EQUAL_UINT32(20000, diagnosticRetryDelayMs(3));
  TEST_ASSERT_EQUAL_UINT32(40000, diagnosticRetryDelayMs(4));
  TEST_ASSERT_EQUAL_UINT32(60000, diagnosticRetryDelayMs(5));
  TEST_ASSERT_EQUAL_UINT32(60000, diagnosticRetryDelayMs(100));
}

void test_http_response_actions_cover_transport_and_status_families() {
  TEST_ASSERT_EQUAL_INT(408, eki::telemetry::classifyIngressResponse(404, "ERR_NGROK_3200"));
  TEST_ASSERT_EQUAL_INT(404, eki::telemetry::classifyIngressResponse(404, ""));
  TEST_ASSERT_EQUAL_INT(404, eki::telemetry::classifyIngressResponse(404, nullptr));
  TEST_ASSERT_EQUAL_INT(404, eki::telemetry::classifyIngressResponse(404, "ERR_NGROK_3208"));
  TEST_ASSERT_EQUAL_INT(401, eki::telemetry::classifyIngressResponse(401, "ERR_NGROK_3200"));
  TEST_ASSERT_EQUAL_INT(408, eki::telemetry::classifyIngressResponse(502, "ERR_NGROK_8012"));
  TEST_ASSERT_EQUAL_INT(502, eki::telemetry::classifyIngressResponse(502, ""));
  TEST_ASSERT_EQUAL_UINT32(0, eki::telemetry::minimumHttpRetryDelayMs(
    eki::telemetry::classifyIngressResponse(404, "ERR_NGROK_3200")));
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(HttpResponseAction::Accept),
    static_cast<int>(httpResponseAction(200))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(HttpResponseAction::Accept),
    static_cast<int>(httpResponseAction(202))
  );
  for (const int code : {-11, 403, 408, 425, 429, 500, 503, 599}) {
    TEST_ASSERT_EQUAL_INT(
      static_cast<int>(HttpResponseAction::RetrySample),
      static_cast<int>(httpResponseAction(code))
    );
  }
  for (const int code : {201, 301, 400, 404, 409, 413, 422}) {
    TEST_ASSERT_EQUAL_INT(
      static_cast<int>(HttpResponseAction::DropSample),
      static_cast<int>(httpResponseAction(code))
    );
  }
  for (const int code : {401}) {
    TEST_ASSERT_EQUAL_INT(
      static_cast<int>(HttpResponseAction::HaltCredentials),
      static_cast<int>(httpResponseAction(code))
    );
  }
}

void test_retry_after_is_strict_bounded_and_status_aware() {
  TEST_ASSERT_EQUAL_UINT32(0, retryAfterDelayMs(nullptr));
  TEST_ASSERT_EQUAL_UINT32(0, retryAfterDelayMs(""));
  TEST_ASSERT_EQUAL_UINT32(0, retryAfterDelayMs("12junk"));
  TEST_ASSERT_EQUAL_UINT32(12000, retryAfterDelayMs(" 12 "));
  TEST_ASSERT_EQUAL_UINT32(HTTPS_RETRY_AFTER_MAX_MS, retryAfterDelayMs("999999"));
  TEST_ASSERT_EQUAL_UINT32(60000, minimumHttpRetryDelayMs(429));
  TEST_ASSERT_EQUAL_UINT32(120000, minimumHttpRetryDelayMs(429, 120000));
  TEST_ASSERT_EQUAL_UINT32(HTTPS_RETRY_AFTER_MAX_MS, minimumHttpRetryDelayMs(429, 999999));
  TEST_ASSERT_EQUAL_UINT32(0, minimumHttpRetryDelayMs(401));
  TEST_ASSERT_EQUAL_UINT32(HTTPS_CONFIGURATION_RETRY_MS, minimumHttpRetryDelayMs(403));
  TEST_ASSERT_EQUAL_UINT32(30000, minimumHttpRetryDelayMs(400));
  TEST_ASSERT_EQUAL_UINT32(0, minimumHttpRetryDelayMs(503));
}

void test_retry_retains_only_samples_that_can_stay_fresh() {
  constexpr int64_t now = 1000000;
  constexpr int64_t margin = TELEMETRY_FRESHNESS_MARGIN_MS;
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(now, now, 30000, margin));
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(now - 20000, now, 30000, margin));
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(now, now, 60000, margin));
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(now - 30000, now, 30000, margin));
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(now - margin, now, 0, margin));
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(now - 25000, now, 30000, margin));
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(now + 1, now, 1000, margin));
}

void test_send_boundary_rechecks_original_sample_after_clock_rewind() {
  constexpr int64_t sampledAt = 1704067201000LL;
  constexpr int64_t margin = TELEMETRY_FRESHNESS_MARGIN_MS;
  NewestFirstTelemetryQueue<QueuedSample, 3> queue;
  queue.reset(7);
  const uint32_t sequence = queue.push({sampledAt, 0, 1});
  QueuedSample fix{};
  TEST_ASSERT_TRUE(queue.newest(fix));
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(fix.timestamp, sampledAt, 0, margin));
  // Matches the captured invalid ordering, with synthetic time/position data:
  // dequeue succeeds, then the disciplined clock is 30 ms behind the sample.
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(fix.timestamp, sampledAt - 30, 0, margin));
  TEST_ASSERT_TRUE(fix.timestamp == sampledAt);
  TEST_ASSERT_EQUAL_UINT32(sequence, fix.sequence);
  TEST_ASSERT_TRUE(queue.remove(fix.sequence));
  TEST_ASSERT_EQUAL_UINT32(0, queue.size());
  const uint32_t nextSequence = queue.push({sampledAt + 1000, 0, 2});
  TEST_ASSERT_TRUE(queue.newest(fix));
  TEST_ASSERT_EQUAL_UINT32(sequence + 1, nextSequence);
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(fix.timestamp, sampledAt + 1000, 0, margin));
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(fix.timestamp, fix.timestamp + margin - 1, 0, margin));
  TEST_ASSERT_FALSE(retryKeepsSampleFresh(fix.timestamp, fix.timestamp + margin, 0, margin));
}

void test_firmware_configuration_validation_identifies_the_failing_field() {
  using namespace eki::config;
  constexpr char CERTIFICATE[] =
    "-----BEGIN CERTIFICATE-----\nvalid\n-----END CERTIFICATE-----";
  const auto check = [](
    const char *ssid,
    const char *wifiPassword,
    const char *deviceId,
    const char *deviceSecret,
    const char *backendUrl,
    const char *certificate
  ) {
    return validate(
      ssid, std::strlen(ssid),
      wifiPassword, std::strlen(wifiPassword),
      deviceId, std::strlen(deviceId),
      deviceSecret, std::strlen(deviceSecret),
      backendUrl, std::strlen(backendUrl),
      certificate, std::strlen(certificate)
    );
  };

  constexpr char VALID_SECRET[] = "abcdefghijklmnopqrstuv";
  constexpr char SHORT_SECRET[] = "abcdefghijklmnopqrs";
  char oversizedDeviceId[DEVICE_ID_MAX_LENGTH + 2]{};
  std::memset(oversizedDeviceId, 'a', DEVICE_ID_MAX_LENGTH + 1);
  char oversizedBackendUrl[BACKEND_URL_MAX_LENGTH + 2]{};
  std::memcpy(oversizedBackendUrl, "https://", sizeof("https://") - 1);
  std::memset(
    oversizedBackendUrl + sizeof("https://") - 1,
    'a',
    BACKEND_URL_MAX_LENGTH + 1 - (sizeof("https://") - 1)
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::None),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", VALID_SECRET,
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::WifiSsid),
    static_cast<int>(check(
      "", "wifi-password", "device_01", VALID_SECRET,
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::WifiPassword),
    static_cast<int>(check(
      "campus-wifi", "short", "device_01", VALID_SECRET,
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::DeviceId),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "bad/device", VALID_SECRET,
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::DeviceSecret),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", "has spaces but long enough",
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::DeviceSecret),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", SHORT_SECRET,
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::DeviceId),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", oversizedDeviceId, VALID_SECRET,
      "https://api.eki.example.edu", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::BackendUrl),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", VALID_SECRET,
      oversizedBackendUrl, CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::BackendUrl),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", VALID_SECRET,
      "https://api.eki.example.edu/path", CERTIFICATE
    ))
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::BackendRootCa),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", VALID_SECRET,
      "https://api.eki.example.edu", "not-a-certificate"
    ))
  );
  TEST_ASSERT_FALSE(backendRootCaIsValid(
    "-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----",
    sizeof("-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----") - 1
  ));
  char unterminatedCertificate[sizeof(CERTIFICATE)]{};
  std::memcpy(unterminatedCertificate, CERTIFICATE, sizeof(CERTIFICATE));
  unterminatedCertificate[sizeof(CERTIFICATE) - 1] = 'x';
  TEST_ASSERT_FALSE(backendRootCaIsValid(
    unterminatedCertificate,
    sizeof(unterminatedCertificate) - 1
  ));
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(ValidationError::None),
    static_cast<int>(check(
      "campus-wifi", "wifi-password", "device_01", VALID_SECRET,
      "http://127.0.0.1:3000", ""
    ))
  );
}

void test_example_configuration_compiles_but_cannot_boot_unchanged() {
  const eki::config::ValidationError error = eki::config::validate(
    WIFI_SSID, std::strlen(WIFI_SSID),
    WIFI_PASS, std::strlen(WIFI_PASS),
    DEVICE_ID, std::strlen(DEVICE_ID),
    DEVICE_SECRET, std::strlen(DEVICE_SECRET),
    BACKEND_URL, std::strlen(BACKEND_URL),
    BACKEND_ROOT_CA, std::strlen(BACKEND_ROOT_CA)
  );
  TEST_ASSERT_EQUAL_INT(
    static_cast<int>(eki::config::ValidationError::DeviceSecret),
    static_cast<int>(error)
  );
}

void test_gnss_utc_conversion_and_clock_discipline_are_strict() {
  eki::clock::UtcDateTime utc{2024, 1, 1, 0, 0, 0, 0};
  int64_t epochMs = 0;
  TEST_ASSERT_TRUE(eki::clock::utcToEpochMilliseconds(utc, epochMs));
  TEST_ASSERT_TRUE(epochMs == 1704067200000LL);

  utc = {2024, 2, 29, 12, 34, 56, 78};
  TEST_ASSERT_TRUE(eki::clock::utcToEpochMilliseconds(utc, epochMs));
  TEST_ASSERT_TRUE(epochMs == 1709210096780LL);

  utc = {2023, 2, 29, 12, 0, 0, 0};
  TEST_ASSERT_FALSE(eki::clock::utcToEpochMilliseconds(utc, epochMs));
  utc = {2024, 1, 1, 24, 0, 0, 0};
  TEST_ASSERT_FALSE(eki::clock::utcToEpochMilliseconds(utc, epochMs));

  utc = {2040, 1, 1, 0, 0, 0, 0};
  TEST_ASSERT_TRUE(eki::clock::utcToEpochMilliseconds(utc, epochMs));
  TEST_ASSERT_TRUE(epochMs > 2147483647000LL);
  TEST_ASSERT_TRUE(
    eki::clock::projectEpochMilliseconds(epochMs, UINT32_MAX - 500, 499) ==
    epochMs + 1000
  );
  int64_t projectedEpochMs = 0;
  TEST_ASSERT_TRUE(eki::clock::projectEpochMillisecondsIfFresh(
    epochMs, UINT32_MAX - 500, 499, 1000, projectedEpochMs
  ));
  TEST_ASSERT_TRUE(projectedEpochMs == epochMs + 1000);
  TEST_ASSERT_FALSE(eki::clock::projectEpochMillisecondsIfFresh(
    epochMs, 1000, 2001, 1000, projectedEpochMs
  ));
  bool referenceValid = true;
  TEST_ASSERT_FALSE(eki::clock::projectEpochMillisecondsFromReference(
    referenceValid, epochMs, 1000, 2001, 1000, projectedEpochMs
  ));
  TEST_ASSERT_FALSE(referenceValid);
  // Once expired before rollover, the same reference cannot become valid
  // again when a later counter cycle has a deceptively small modulo age.
  TEST_ASSERT_FALSE(eki::clock::projectEpochMillisecondsFromReference(
    referenceValid, epochMs, 1000, 1500, 1000, projectedEpochMs
  ));

  TEST_ASSERT_TRUE(eki::clock::shouldApplyGnssClock(
    false, 0, 0, 1704067200000LL
  ));
  TEST_ASSERT_FALSE(eki::clock::shouldApplyGnssClock(
    true, eki::clock::GNSS_CLOCK_REFRESH_MS - 1,
    1704067200000LL, 1704067205000LL
  ));
  TEST_ASSERT_FALSE(eki::clock::shouldApplyGnssClock(
    true, eki::clock::GNSS_CLOCK_REFRESH_MS,
    1704067200000LL, 1704067201000LL
  ));
  TEST_ASSERT_TRUE(eki::clock::shouldApplyGnssClock(
    true, eki::clock::GNSS_CLOCK_REFRESH_MS,
    1704067200000LL, 1704067202000LL
  ));
}

void test_wifi_retry_and_led_code_are_deterministic() {
  using namespace eki::connectivity;
  WifiRetrySupervisor supervisor;
  supervisor.observe(false, 100);
  TEST_ASSERT_TRUE(supervisor.attemptDue(100));
  supervisor.recordAttempt(100);
  TEST_ASSERT_FALSE(supervisor.attemptDue(5099));
  TEST_ASSERT_TRUE(supervisor.attemptDue(5100));
  supervisor.recordAttempt(5100);
  TEST_ASSERT_FALSE(supervisor.attemptDue(15099));
  TEST_ASSERT_TRUE(supervisor.attemptDue(15100));
  supervisor.observe(true, 15101);
  TEST_ASSERT_FALSE(supervisor.attemptDue(15101));

  TEST_ASSERT_TRUE(wifiCredentialsAreValid(
    "campus", 6, "password", 8
  ));
  TEST_ASSERT_FALSE(wifiCredentialsAreValid(
    "campus", 6, "short", 5
  ));
  TEST_ASSERT_FALSE(wifiCredentialsAreValid(
    "bad\0ssid", 8, "password", 8
  ));
  TEST_ASSERT_FALSE(wifiCredentialsAreValid(
    "campus", 6, "bad\npassword", 12
  ));
  TEST_ASSERT_FALSE(statusLedOn(FaultCode::None, 0));
  TEST_ASSERT_TRUE(statusLedOn(FaultCode::CredentialRejected, 0));
  TEST_ASSERT_TRUE(statusLedOn(FaultCode::CredentialRejected, 300));
  TEST_ASSERT_TRUE(statusLedOn(FaultCode::CredentialRejected, 600));
  TEST_ASSERT_FALSE(statusLedOn(FaultCode::CredentialRejected, 900));
  TEST_ASSERT_TRUE(pulsePatternLedOn(2, 0));
  TEST_ASSERT_TRUE(pulsePatternLedOn(2, 300));
  TEST_ASSERT_FALSE(pulsePatternLedOn(2, 600));
  TEST_ASSERT_TRUE(pulsePatternLedOn(4, 900));
  TEST_ASSERT_FALSE(pulsePatternLedOn(4, 1200));
}

void test_stale_connected_status_still_retries_after_ap_loss() {
  using namespace eki::connectivity;
  WifiRetrySupervisor supervisor;
  const bool staleConnected = wifiLinkUsable(true, false);
  TEST_ASSERT_FALSE(staleConnected);
  supervisor.observe(staleConnected, 100);
  TEST_ASSERT_TRUE(supervisor.attemptDue(100));
  supervisor.recordAttempt(100);
  TEST_ASSERT_FALSE(supervisor.attemptDue(5099));
  TEST_ASSERT_TRUE(supervisor.attemptDue(5100));
  supervisor.observe(wifiLinkUsable(true, true), 5101);
  TEST_ASSERT_FALSE(supervisor.attemptDue(5101));
}

void test_publish_policy_handles_floor_changes_and_heartbeats() {
  const auto decide = [](
    bool valid,
    bool hasPrevious,
    uint32_t age,
    bool moving,
    const char *state,
    const char *previousState,
    double lat,
    double speed,
    double heading
  ) {
    return shouldPublishFix(
      valid,
      hasPrevious,
      age,
      moving,
      state,
      previousState,
      lat,
      72.0,
      23.0,
      72.0,
      speed,
      10.0,
      heading,
      100.0,
      STOPPED_SETTLE_MS
    );
  };

  TEST_ASSERT_FALSE(decide(false, false, 0, false, "stopped", nullptr, 23.0, 0, 0));
  TEST_ASSERT_TRUE(decide(true, false, 0, false, "stopped", nullptr, 23.0, 0, 0));
  TEST_ASSERT_FALSE(decide(true, true, 999, true, "moving", "stopped", 23.1, 50, 200));
  TEST_ASSERT_TRUE(decide(true, true, 1000, true, "moving", "stopped", 23.0, 10, 100));
  TEST_ASSERT_TRUE(decide(true, true, 1000, true, "moving", "moving", 23.0001, 10, 100));
  TEST_ASSERT_TRUE(decide(true, true, 1000, true, "moving", "moving", 23.0, 15, 100));
  TEST_ASSERT_TRUE(decide(true, true, 1000, true, "moving", "moving", 23.0, 10, 115));
  TEST_ASSERT_TRUE(decide(true, true, 1000, true, "moving", "moving", 23.0, 10, 100));
  // Stopped-state cadence is covered in the next test. It cannot use this
  // helper: its raw speed of 10 km/h is at or above MOVING_SPEED_KMH, so with
  // a stopped last-sent state the departure trigger fires by design
  // (hand trace: departing = "stopped" == "stopped" && 10 >= 2.5 -> TRUE).
  // Moving keeps the 1 Hz cadence.
  TEST_ASSERT_FALSE(decide(true, true, 999, true, "moving", "moving", 23.0, 10, 100));
  TEST_ASSERT_TRUE(decide(true, true, 1000, true, "moving", "moving", 23.0, 10, 100));
}

void test_stopped_publish_policy_settles_at_one_hertz_and_departs_at_once() {
  const auto decide = [](
    uint32_t age,
    bool moving,
    const char *state,
    const char *previousState,
    double speed,
    uint32_t sinceStop
  ) {
    return shouldPublishFix(
      true, true, age, moving, state, previousState,
      23.0, 72.0, 23.0, 72.0,
      speed, speed, 100.0, 100.0, sinceStop
    );
  };

  // First 3 seconds of a stop stay at 1 Hz.
  TEST_ASSERT_FALSE(decide(999, false, "stopped", "stopped", 0.0, 0));
  TEST_ASSERT_TRUE(decide(1000, false, "stopped", "stopped", 0.0, 0));
  TEST_ASSERT_TRUE(decide(1000, false, "stopped", "stopped", 0.0, STOPPED_SETTLE_MS - 1));
  // After the settle window the 3 second heartbeat applies.
  TEST_ASSERT_FALSE(decide(1000, false, "stopped", "stopped", 0.0, STOPPED_SETTLE_MS));
  TEST_ASSERT_FALSE(decide(2999, false, "stopped", "stopped", 0.0, STOPPED_SETTLE_MS));
  TEST_ASSERT_TRUE(decide(3000, false, "stopped", "stopped", 0.0, STOPPED_SETTLE_MS));
  // Raw speed at the moving threshold sends at once while the confirmed
  // state is still stopped and the last sent state was stopped.
  TEST_ASSERT_TRUE(decide(1000, false, "stopped", "stopped", MOVING_SPEED_KMH, STOPPED_SETTLE_MS));
  TEST_ASSERT_FALSE(decide(1000, false, "stopped", "stopped", MOVING_SPEED_KMH - 0.1, STOPPED_SETTLE_MS));
  // The 1 second floor still applies to a departure.
  TEST_ASSERT_FALSE(decide(999, false, "stopped", "stopped", MOVING_SPEED_KMH, STOPPED_SETTLE_MS));
  // Hand trace of the cases above (distance, heading and speed deltas are 0):
  //   (999, ...)                      -> below the 1000 ms floor -> false
  //   (1000, settling, speed 0)       -> heartbeat 1000 -> true
  //   (1000, sinceStop 3000, speed 0) -> settling false, heartbeat 3000,
  //                                      departing false (0 < 2.5) -> false
  //   (3000, sinceStop 3000, speed 0) -> 3000 >= 3000 -> true
  //   (1000, speed 2.5, last stopped) -> departing -> true
  // A moving last-sent state is not tested for "no departure trigger" here:
  // the moving heartbeat is 1000 ms, the same as the floor, so any publish
  // that passes the floor would send by heartbeat regardless.
}

void test_location_transition_rejects_teleportation() {
  TEST_ASSERT_TRUE(locationTransitionIsPlausible(
    false, 0, 23.0, 72.5, 0, 0, 0, 0
  ));
  TEST_ASSERT_TRUE(locationTransitionIsPlausible(
    true, 3000, 23.0002, 72.5, 23.0, 72.5, 30, 30
  ));
  TEST_ASSERT_FALSE(locationTransitionIsPlausible(
    true, 3000, 23.05, 72.54, 23.0, 72.46, 0, 0
  ));
  TEST_ASSERT_FALSE(locationTransitionIsPlausible(
    true, GNSS_REACQUIRE_AFTER_MS, 23.05, 72.54, 23.0, 72.46, 0, 0
  ));
  TEST_ASSERT_TRUE(locationTransitionIsPlausible(
    true, GNSS_REACQUIRE_AFTER_MS + 1, 23.05, 72.54, 23.0, 72.46, 0, 0
  ));
}

void test_adaptive_gnss_error_budget_is_bounded() {
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 15.0f, static_cast<float>(adaptiveGnssErrorMeters(true, 0, 30, 30, 0)));
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 43.0f, static_cast<float>(adaptiveGnssErrorMeters(true, 4, 30, 30, 0)));
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 50.0f, static_cast<float>(adaptiveGnssErrorMeters(false, 99, 0, 0, 60000)));
  TEST_ASSERT_TRUE(locationTransitionIsPlausible(
    true, 3000, 23.0002, 72.5, 23.0, 72.5, 0, 0, true, 1, true, 1
  ));
  TEST_ASSERT_FALSE(locationTransitionIsPlausible(
    true, 3000, 23.001, 72.5, 23.0, 72.5, 0, 0, true, 1, true, 1
  ));
}

// Mirrors the plausibility gate in shouldCapture() (src/main.cpp): a rejected
// valid fix is offered to the re-anchor candidate, and any accepted fix becomes
// the new reference and clears the candidate.
struct CaptureGateSimulation {
  bool hasReference = false;
  double lat = 0;
  double lng = 0;
  double speed = 0;
  double hdop = 99.0;
  uint32_t at = 0;
  ReacquisitionCandidate candidate;

  void anchor(uint32_t now, double fixLat, double fixLng, double fixSpeed, double fixHdop) {
    hasReference = true;
    lat = fixLat;
    lng = fixLng;
    speed = fixSpeed;
    hdop = fixHdop;
    at = now;
    candidate.reset();
  }

  bool offer(uint32_t now, double fixLat, double fixLng, double fixSpeed, double fixHdop) {
    bool accepted = locationTransitionIsPlausible(
      hasReference, now - at, fixLat, fixLng, lat, lng, fixSpeed, speed,
      true, fixHdop, hdop <= GNSS_HDOP_MAX, hdop
    );
    if (!accepted) {
      accepted = candidate.observeRejected(
        now, fixLat, fixLng, fixSpeed, true, fixHdop, hasReference, now - at, lat, lng
      );
    }
    if (accepted) anchor(now, fixLat, fixLng, fixSpeed, fixHdop);
    return accepted;
  }
};

constexpr double METERS_PER_DEGREE_LAT = 111195.0;

void test_location_transition_allows_travel_through_one_to_five_minute_gap() {
  // Steady 30 km/h through a GNSS outage between the 60 s short-gap cap and
  // the 5 min reacquisition window: the full gap of travel is reachable.
  const double speedKmh = 30.0;
  int rejected = 0;
  for (uint32_t gapS = 61; gapS <= 300; ++gapS) {
    const double lat = 23.0 + (speedKmh / 3.6 * gapS) / METERS_PER_DEGREE_LAT;
    if (!locationTransitionIsPlausible(
      true, gapS * 1000, lat, 72.5, 23.0, 72.5, speedKmh, speedKmh, true, 1.0, true, 1.0
    )) ++rejected;
  }
  TEST_ASSERT_EQUAL_INT(0, rejected);

  // The envelope still follows reported speed: a bus stopped before and after
  // a 3-minute gap cannot single-fix relocate 1.5 km.
  TEST_ASSERT_FALSE(locationTransitionIsPlausible(
    true, 180000, 23.0 + 1500.0 / METERS_PER_DEGREE_LAT, 72.5, 23.0, 72.5, 0, 0, true, 1.0, true, 1.0
  ));

  // The device-side gate captures the first post-outage fix, well within
  // three fixes of reacquisition.
  CaptureGateSimulation gate;
  gate.anchor(0, 23.0, 72.5, speedKmh, 1.0);
  int firstAcceptedFix = -1;
  for (int fix = 0; fix < 3 && firstAcceptedFix < 0; ++fix) {
    const uint32_t gapS = 180 + fix;
    const double lat = 23.0 + (speedKmh / 3.6 * gapS) / METERS_PER_DEGREE_LAT;
    if (gate.offer(gapS * 1000, lat, 72.5, speedKmh, 1.0)) firstAcceptedFix = fix;
  }
  TEST_ASSERT_EQUAL_INT(0, firstAcceptedFix);
}

void test_coherent_fixes_reanchor_after_outlier_reference() {
  // The first fix after boot is accepted without a reference. If it is a
  // 300 m multipath outlier, correct fixes from the stopped bus must re-anchor
  // within seconds instead of being discarded for five minutes. A 300 m move
  // must first be reachable at 200 km/h, so it takes about five seconds.
  const double goodLat = 23.0 + 300.0 / METERS_PER_DEGREE_LAT;
  CaptureGateSimulation gate;
  TEST_ASSERT_TRUE(gate.offer(0, 23.0, 72.5, 0, 3.9));
  uint32_t firstAcceptedAt = 0;
  int rejectedAfterAnchor = 0;
  for (uint32_t s = 1; s <= 300; ++s) {
    const bool accepted = gate.offer(s * 1000, goodLat, 72.5, 0, 1.0);
    if (accepted && firstAcceptedAt == 0) firstAcceptedAt = s;
    else if (!accepted && firstAcceptedAt != 0) ++rejectedAfterAnchor;
  }
  TEST_ASSERT_TRUE(firstAcceptedAt >= 3);
  TEST_ASSERT_TRUE(firstAcceptedAt <= 7);
  TEST_ASSERT_EQUAL_INT(0, rejectedAfterAnchor);
  TEST_ASSERT_FLOAT_WITHIN(1e-9f, static_cast<float>(goodLat), static_cast<float>(gate.lat));
}

void test_isolated_outliers_never_reanchor() {
  const double outlierLat = 23.0 + 300.0 / METERS_PER_DEGREE_LAT;
  const double otherOutlierLat = 23.0 - 300.0 / METERS_PER_DEGREE_LAT;

  // One outlier after a short gap is rejected and does not move the anchor;
  // the next correct fix is still captured.
  CaptureGateSimulation gate;
  gate.anchor(0, 23.0, 72.5, 0, 1.0);
  TEST_ASSERT_FALSE(gate.offer(10000, outlierLat, 72.5, 0, 1.0));
  TEST_ASSERT_TRUE(gate.offer(11000, 23.0, 72.5, 0, 1.0));
  TEST_ASSERT_FALSE(gate.offer(12000, outlierLat, 72.5, 0, 1.0));
  TEST_ASSERT_TRUE(gate.offer(13000, 23.0, 72.5, 0, 1.0));
  TEST_ASSERT_FALSE(gate.candidate.has);

  // Outliers that disagree with each other never build a coherent chain.
  gate.anchor(20000, 23.0, 72.5, 0, 1.0);
  for (uint32_t s = 21; s <= 60; ++s) {
    TEST_ASSERT_FALSE(gate.offer(s * 1000, (s % 2) ? outlierLat : otherOutlierLat, 72.5, 0, 1.0));
  }

  // Agreeing outliers spaced beyond the corroboration window restart the count.
  gate.anchor(100000, 23.0, 72.5, 0, 1.0);
  for (uint32_t s = 0; s < 10; ++s) {
    TEST_ASSERT_FALSE(gate.offer(106000 + s * (GNSS_REANCHOR_MAX_SPACING_MS + 1), outlierLat, 72.5, 0, 1.0));
  }

  // Fixes with poor or missing HDOP are not corroborating evidence.
  ReacquisitionCandidate candidate;
  for (uint32_t s = 1; s <= 10; ++s) {
    TEST_ASSERT_FALSE(candidate.observeRejected(s * 1000, outlierLat, 72.5, 0, true, 4.5));
    TEST_ASSERT_FALSE(candidate.observeRejected(s * 1000 + 500, outlierLat, 72.5, 0, false, 1.0));
  }
  TEST_ASSERT_FALSE(candidate.has);
}

void test_brief_multipath_cluster_never_captures_reference() {
  // A stopped bus with a good reference sees a steady 300 m multipath cluster
  // for three seconds: coherent among itself, but not reachable from the
  // reference that quickly. The reference stays put and the bus's real fixes
  // are captured as soon as the cluster clears.
  const double clusterLat = 23.0 + 300.0 / METERS_PER_DEGREE_LAT;
  CaptureGateSimulation gate;
  gate.anchor(0, 23.0, 72.5, 0, 1.0);
  for (uint32_t s = 1; s <= 3; ++s) TEST_ASSERT_FALSE(gate.offer(s * 1000, clusterLat, 72.5, 0, 1.0));
  TEST_ASSERT_FLOAT_WITHIN(1e-9f, 23.0f, static_cast<float>(gate.lat));
  TEST_ASSERT_TRUE(gate.offer(4000, 23.0, 72.5, 0, 1.0));

  // A cluster 1 km away needs about 17 s of agreement before it may move the
  // reference, and the reference never jumps before then.
  const double farLat = 23.0 + 1000.0 / METERS_PER_DEGREE_LAT;
  gate.anchor(10000, 23.0, 72.5, 0, 1.0);
  uint32_t movedAt = 0;
  for (uint32_t s = 1; s <= 40 && movedAt == 0; ++s) {
    if (gate.offer(10000 + s * 1000, farLat, 72.5, 0, 1.0)) movedAt = s;
  }
  TEST_ASSERT_TRUE(movedAt >= 16);
  TEST_ASSERT_TRUE(movedAt <= 20);
}

void test_one_receiver_sentence_counts_once_toward_reanchoring() {
  // The loop evaluates the latest RMC sentence every second and the sentence
  // stays usable for two, so one fix can be seen twice. Re-evaluating it must
  // not stand in for a second corroborating fix.
  const double lat = 23.0 + 100.0 / METERS_PER_DEGREE_LAT;
  ReacquisitionCandidate candidate;
  TEST_ASSERT_FALSE(candidate.observeRejected(10000, lat, 72.5, 0, true, 1.0, true, 10000, 23.0, 72.5));
  TEST_ASSERT_FALSE(candidate.observeRejected(10000, lat, 72.5, 0, true, 1.0, true, 11000, 23.0, 72.5));
  TEST_ASSERT_FALSE(candidate.observeRejected(11000, lat, 72.5, 0, true, 1.0, true, 12000, 23.0, 72.5));
  TEST_ASSERT_EQUAL_UINT8(2, candidate.count);
  // A repeat inside a chain neither counts nor breaks it.
  TEST_ASSERT_FALSE(candidate.observeRejected(11000, lat, 72.5, 0, true, 1.0, true, 13000, 23.0, 72.5));
  TEST_ASSERT_EQUAL_UINT8(2, candidate.count);
  TEST_ASSERT_TRUE(candidate.observeRejected(12000, lat, 72.5, 0, true, 1.0, true, 14000, 23.0, 72.5));
}

void test_queue_delivers_newest_first_and_retains_failed_samples() {
  NewestFirstTelemetryQueue<QueuedSample, 4> queue;
  queue.reset(42);
  TEST_ASSERT_TRUE(queue.integrityIsValid());
  const uint32_t first = queue.push({1000, 0, 1});
  const uint32_t second = queue.push({2000, 0, 2});
  const uint32_t third = queue.push({3000, 0, 3});
  TEST_ASSERT_TRUE(queue.integrityIsValid());

  QueuedSample sample{};
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_INT(3, sample.value);
  TEST_ASSERT_EQUAL_UINT32(third, sample.sequence);

  // A retry does not mutate the queue. If a fresher fix arrives, it is the
  // next candidate while the failed sample remains available behind it.
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_UINT32(third, sample.sequence);
  const uint32_t fourth = queue.push({4000, 0, 4});
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_UINT32(fourth, sample.sequence);
  TEST_ASSERT_TRUE(queue.remove(fourth));
  TEST_ASSERT_TRUE(queue.remove(third));
  TEST_ASSERT_TRUE(queue.integrityIsValid());
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_UINT32(second, sample.sequence);
  TEST_ASSERT_TRUE(queue.remove(first));
  TEST_ASSERT_EQUAL_UINT32(1, queue.size());
}

void test_queue_acknowledgement_discards_superseded_samples() {
  NewestFirstTelemetryQueue<QueuedSample, 5> queue;
  queue.reset(42);
  queue.push({1000, 0, 1});
  queue.push({2000, 0, 2});
  const uint32_t acknowledged = queue.push({3000, 0, 3});
  const uint32_t newer = queue.push({4000, 0, 4});

  TEST_ASSERT_EQUAL_UINT32(3, queue.acknowledgeThrough(acknowledged));
  TEST_ASSERT_EQUAL_UINT32(1, queue.size());
  QueuedSample sample{};
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_UINT32(newer, sample.sequence);
  TEST_ASSERT_EQUAL_INT(4, sample.value);
  TEST_ASSERT_TRUE(queue.integrityIsValid());
  TEST_ASSERT_EQUAL_UINT32(0, queue.acknowledgeThrough(acknowledged));
}

void test_queue_rejects_corrupted_rtc_state() {
  NewestFirstTelemetryQueue<QueuedSample, 4> queue;
  queue.reset(42);
  queue.push({1000, 0, 1});
  auto *bytes = reinterpret_cast<uint8_t *>(&queue);
  // The middle of this fixed-capacity layout lies in the samples array.
  bytes[sizeof(queue) / 2] ^= 0x5A;

  TEST_ASSERT_FALSE(queue.integrityIsValid());
  TEST_ASSERT_FALSE(queue.initializeOrRecover(42));
  TEST_ASSERT_TRUE(queue.integrityIsValid());
  TEST_ASSERT_EQUAL_UINT32(0, queue.size());
}

void test_queue_wraparound_drops_oldest_and_counts_overflow() {
  NewestFirstTelemetryQueue<QueuedSample, 3> queue;
  queue.reset();
  const uint32_t evicted = queue.push({1000, 0, 1});
  const uint32_t oldest = queue.push({2000, 0, 2});
  const uint32_t middle = queue.push({3000, 0, 3});
  const uint32_t newest = queue.push({4000, 0, 4});

  const auto stats = queue.stats();
  TEST_ASSERT_EQUAL_UINT32(3, stats.depth);
  TEST_ASSERT_EQUAL_UINT32(3, stats.highWaterMark);
  TEST_ASSERT_EQUAL_UINT32(1, stats.overflowDrops);
  TEST_ASSERT_FALSE(queue.remove(evicted));

  QueuedSample sample{};
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_UINT32(newest, sample.sequence);
  TEST_ASSERT_EQUAL_INT(4, sample.value);

  // head_ is non-zero after wraparound. Exercise both the wrapped middle
  // shift and the O(1) oldest-removal path without disturbing the newest fix.
  TEST_ASSERT_TRUE(queue.remove(middle));
  TEST_ASSERT_EQUAL_UINT32(2, queue.size());
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_INT(4, sample.value);
  TEST_ASSERT_TRUE(queue.remove(oldest));
  TEST_ASSERT_EQUAL_UINT32(1, queue.size());
  TEST_ASSERT_TRUE(queue.newest(sample));
  TEST_ASSERT_EQUAL_UINT32(newest, sample.sequence);
}

void test_queue_purges_stale_samples_and_validates_rtc_identity() {
  NewestFirstTelemetryQueue<QueuedSample, 5> queue;
  queue.reset(7);
  queue.push({1000, 0, 1});
  queue.push({4000, 0, 4});
  queue.push({2000, 0, 2});
  TEST_ASSERT_EQUAL_UINT32(2, queue.dropOlderThan(3000));

  const auto stats = queue.stats();
  TEST_ASSERT_EQUAL_UINT32(1, stats.depth);
  TEST_ASSERT_EQUAL_UINT32(2, stats.staleDrops);
  TEST_ASSERT_TRUE(queue.initializeOrRecover(7));
  TEST_ASSERT_FALSE(queue.initializeOrRecover(8));
  TEST_ASSERT_EQUAL_UINT32(0, queue.size());
}

void test_clock_corroboration_rejects_duplicate_stalled_and_inconsistent_epochs() {
  eki::clock::GnssCorroboration samples;
  const int64_t base = 1704067200000LL;
  TEST_ASSERT_FALSE(samples.observe(base, UINT32_MAX - 999));
  TEST_ASSERT_FALSE(samples.observe(base + 1000, 0));
  TEST_ASSERT_TRUE(samples.observe(base + 2000, 1000));
  TEST_ASSERT_FALSE(samples.observe(base + 2000, 2000));
  TEST_ASSERT_FALSE(samples.observe(base + 3600000, 3000));
  TEST_ASSERT_FALSE(samples.observe(base + 3601000, 4000));
  TEST_ASSERT_TRUE(samples.observe(base + 3602000, 5000));
  TEST_ASSERT_FALSE(samples.observe(base + 3607000, 10000));
}

void test_large_clock_corrections_require_fresh_agreeing_peer() {
  using eki::clock::candidateSafe;
  const int64_t base = 1704067200000LL;
  TEST_ASSERT_TRUE(candidateSafe(0, base, false, 0)); // corroborated GNSS-only boot
  TEST_ASSERT_TRUE(candidateSafe(base, base + 10000, false, 0));
  TEST_ASSERT_FALSE(candidateSafe(base, base + 10001, false, 0));
  TEST_ASSERT_FALSE(candidateSafe(base, base - 10001, false, 0));
  TEST_ASSERT_FALSE(candidateSafe(base, base + 3600000, true, base));
  TEST_ASSERT_TRUE(candidateSafe(base, base + 3600000, true, base + 3600000));
  TEST_ASSERT_FALSE(candidateSafe(base, base + 1501, true, base));
  TEST_ASSERT_FALSE(candidateSafe(base, 0, false, 0));
}

void test_first_diagnostic_delay_is_rollover_safe_and_latched() {
    FirstDiagnosticDelay first(UINT32_MAX - 10000);
    TEST_ASSERT_FALSE(first.due(UINT32_MAX - 1, 30000));
    TEST_ASSERT_FALSE(first.due(19998, 30000));
    TEST_ASSERT_TRUE(first.due(19999, 30000));
    TEST_ASSERT_TRUE(first.due(UINT32_MAX - 10000, 30000)); // ready stays latched over another rollover
}

static DiagnosticFaultInputs healthyDiagnosticInputs() {
  DiagnosticFaultInputs inputs{};
  inputs.lastTelemetryResponseCode = 202;
  inputs.credentialFaultLatched = false;
  inputs.queueOverflowDrops = 7;
  inputs.queueStaleDrops = 3;
  inputs.reportedQueueOverflowDrops = 7;
  inputs.reportedQueueStaleDrops = 3;
  inputs.gnssFixAvailable = true;
  inputs.gnssNoFixMs = 0;
  inputs.firmwareCheckFailed = false;
  return inputs;
}

void test_diagnostic_interval_is_thirty_minutes_healthy_and_five_during_a_fault() {
  TEST_ASSERT_EQUAL_UINT32(30UL * 60 * 1000, REMOTE_DIAGNOSTIC_HEALTHY_INTERVAL_MS);
  TEST_ASSERT_EQUAL_UINT32(5UL * 60 * 1000, REMOTE_DIAGNOSTIC_FAULT_INTERVAL_MS);
  TEST_ASSERT_EQUAL_UINT32(60000, DIAGNOSTIC_NO_FIX_FAULT_MS);
  TEST_ASSERT_EQUAL_UINT32(1800000, remoteDiagnosticIntervalMs(false));
  TEST_ASSERT_EQUAL_UINT32(300000, remoteDiagnosticIntervalMs(true));

  // Healthy: due at exactly 30 min, not one millisecond before.
  TEST_ASSERT_FALSE(periodicDiagnosticDue(300000, false));
  TEST_ASSERT_FALSE(periodicDiagnosticDue(1799999, false));
  TEST_ASSERT_TRUE(periodicDiagnosticDue(1800000, false));
  // Fault: due at exactly 5 min.
  TEST_ASSERT_FALSE(periodicDiagnosticDue(299999, true));
  TEST_ASSERT_TRUE(periodicDiagnosticDue(300000, true));
  // A fault that starts 12 min into a healthy interval is reported at once.
  TEST_ASSERT_FALSE(periodicDiagnosticDue(720000, false));
  TEST_ASSERT_TRUE(periodicDiagnosticDue(720000, true));
  // The caller passes an unsigned millis() difference across a rollover.
  const uint32_t lastReportAt = UINT32_MAX - 1000;
  TEST_ASSERT_TRUE(periodicDiagnosticDue(static_cast<uint32_t>(299000u - lastReportAt), true));
  TEST_ASSERT_FALSE(periodicDiagnosticDue(static_cast<uint32_t>(298998u - lastReportAt), true));
}

void test_diagnostic_fault_test_covers_the_d4_fault_list() {
  TEST_ASSERT_FALSE(diagnosticFaultActive(healthyDiagnosticInputs()));

  // Last telemetry not accepted; no request yet is not a fault.
  DiagnosticFaultInputs inputs = healthyDiagnosticInputs();
  inputs.lastTelemetryResponseCode = 0;
  TEST_ASSERT_FALSE(diagnosticFaultActive(inputs));
  inputs.lastTelemetryResponseCode = 200;
  TEST_ASSERT_FALSE(diagnosticFaultActive(inputs));
  const int notAccepted[] = {-1, -11, 204, 400, 401, 403, 429, 500, 503};
  for (const int code : notAccepted) {
    inputs.lastTelemetryResponseCode = code;
    TEST_ASSERT_TRUE_MESSAGE(diagnosticFaultActive(inputs), "telemetry status not accepted");
  }

  inputs = healthyDiagnosticInputs();
  inputs.credentialFaultLatched = true;
  TEST_ASSERT_TRUE(diagnosticFaultActive(inputs));

  // Queue overflow or stale drops grew since the last accepted report.
  inputs = healthyDiagnosticInputs();
  inputs.queueOverflowDrops = 8;
  TEST_ASSERT_TRUE(diagnosticFaultActive(inputs));
  inputs = healthyDiagnosticInputs();
  inputs.queueStaleDrops = 4;
  TEST_ASSERT_TRUE(diagnosticFaultActive(inputs));
  inputs.reportedQueueStaleDrops = 4; // the next accepted report carried it
  TEST_ASSERT_FALSE(diagnosticFaultActive(inputs));

  // No GNSS fix for more than 60 s.
  inputs = healthyDiagnosticInputs();
  inputs.gnssFixAvailable = false;
  inputs.gnssNoFixMs = 60000;
  TEST_ASSERT_FALSE(diagnosticFaultActive(inputs));
  inputs.gnssNoFixMs = 60001;
  TEST_ASSERT_TRUE(diagnosticFaultActive(inputs));
  inputs.gnssFixAvailable = true; // a fix clears it whatever the stale age says
  TEST_ASSERT_FALSE(diagnosticFaultActive(inputs));

  inputs = healthyDiagnosticInputs();
  inputs.firmwareCheckFailed = true;
  TEST_ASSERT_TRUE(diagnosticFaultActive(inputs));
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_first_diagnostic_delay_is_rollover_safe_and_latched);
  RUN_TEST(test_diagnostic_interval_is_thirty_minutes_healthy_and_five_during_a_fault);
  RUN_TEST(test_diagnostic_fault_test_covers_the_d4_fault_list);
  RUN_TEST(test_haversine_and_heading_wrap);
  RUN_TEST(test_gnss_fix_requires_fresh_coherent_fields);
  RUN_TEST(test_out_of_range_coordinates_are_not_a_fix);
  RUN_TEST(test_implausible_speed_is_rejected_instead_of_clamped);
  RUN_TEST(test_receiver_hdop_must_fit_the_telemetry_contract);
  RUN_TEST(test_stale_receiver_fix_latches_invalid_before_millis_rollover);
  RUN_TEST(test_motion_hysteresis_filters_single_noisy_readings);
  RUN_TEST(test_motion_hysteresis_requires_consecutive_qualifying_readings);
  RUN_TEST(test_telemetry_timing_policy_is_explicit_and_safe);
  RUN_TEST(test_retry_backoff_is_jittered_and_bounded);
  RUN_TEST(test_diagnostic_retry_backoff_is_bounded);
  RUN_TEST(test_http_response_actions_cover_transport_and_status_families);
  RUN_TEST(test_retry_after_is_strict_bounded_and_status_aware);
  RUN_TEST(test_retry_retains_only_samples_that_can_stay_fresh);
  RUN_TEST(test_send_boundary_rechecks_original_sample_after_clock_rewind);
  RUN_TEST(test_firmware_configuration_validation_identifies_the_failing_field);
  RUN_TEST(test_example_configuration_compiles_but_cannot_boot_unchanged);
  RUN_TEST(test_gnss_utc_conversion_and_clock_discipline_are_strict);
  RUN_TEST(test_clock_corroboration_rejects_duplicate_stalled_and_inconsistent_epochs);
  RUN_TEST(test_large_clock_corrections_require_fresh_agreeing_peer);
  RUN_TEST(test_wifi_retry_and_led_code_are_deterministic);
  RUN_TEST(test_stale_connected_status_still_retries_after_ap_loss);
  RUN_TEST(test_publish_policy_handles_floor_changes_and_heartbeats);
  RUN_TEST(test_stopped_publish_policy_settles_at_one_hertz_and_departs_at_once);
  RUN_TEST(test_location_transition_rejects_teleportation);
  RUN_TEST(test_adaptive_gnss_error_budget_is_bounded);
  RUN_TEST(test_location_transition_allows_travel_through_one_to_five_minute_gap);
  RUN_TEST(test_coherent_fixes_reanchor_after_outlier_reference);
  RUN_TEST(test_isolated_outliers_never_reanchor);
  RUN_TEST(test_brief_multipath_cluster_never_captures_reference);
  RUN_TEST(test_one_receiver_sentence_counts_once_toward_reanchoring);
  RUN_TEST(test_queue_delivers_newest_first_and_retains_failed_samples);
  RUN_TEST(test_queue_acknowledgement_discards_superseded_samples);
  RUN_TEST(test_queue_rejects_corrupted_rtc_state);
  RUN_TEST(test_queue_wraparound_drops_oldest_and_counts_overflow);
  RUN_TEST(test_queue_purges_stale_samples_and_validates_rtc_identity);
  return UNITY_END();
}
