#include <unity.h>

#include "clock_policy.h"
#include "connectivity_policy.h"
#include "dns_resolution_policy.h"
#include "firmware_config.h"
#include "secrets.example.h"
#include "telemetry_policy.h"
#include "telemetry_queue.h"

#include <vector>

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

void test_503_after_six_transport_failures_retries_within_retry_after() {
  // Field ride: the network attached after a run of failed sends, the first
  // answer was the backend's 503 with Retry-After: 1, and the tracker then
  // waited the full 30 s because the outage's count set the 503's backoff.
  DeliveryRetrySchedule schedule;
  for (int failure = 0; failure < 6; ++failure) {
    TEST_ASSERT_TRUE(schedule.schedule(0, true, 999) <= 2000);
  }
  TEST_ASSERT_EQUAL_UINT8(6, schedule.failures());
  const uint32_t retryAfter = retryAfterDelayMs("1");
  const uint32_t first = schedule.schedule(minimumHttpRetryDelayMs(503, retryAfter), false, 999);
  TEST_ASSERT_TRUE(first >= 1000);
  TEST_ASSERT_TRUE(first <= 2000);
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(1000000 - 20000, 1000000, first, TELEMETRY_FRESHNESS_MARGIN_MS));

  // Repeated 503s still double to the 30 s cap and stay there.
  const uint32_t expected[] = {2999, 4999, 8999, 16999, 30000, 30000};
  for (const uint32_t delay : expected) {
    TEST_ASSERT_EQUAL_UINT32(
      delay,
      schedule.schedule(minimumHttpRetryDelayMs(503, retryAfter), false, 999)
    );
  }
  // A transport failure in between neither restarts nor feeds that backoff.
  TEST_ASSERT_TRUE(schedule.schedule(0, true, 999) <= 2000);
  TEST_ASSERT_EQUAL_UINT32(30000, schedule.schedule(0, false, 999));

  // An acceptance restarts both counts.
  schedule.reset();
  TEST_ASSERT_EQUAL_UINT8(0, schedule.failures());
  TEST_ASSERT_EQUAL_UINT32(250, schedule.schedule(0, true, 0));
  TEST_ASSERT_EQUAL_UINT32(1000, schedule.schedule(0, false, 0));
  TEST_ASSERT_EQUAL_UINT32(2000, schedule.schedule(0, false, 0));
  TEST_ASSERT_EQUAL_UINT32(1000, schedule.schedule(0, true, 0));

  // Retry-After on 503 sets a floor of at most 5 s; other 5xx ignore it.
  TEST_ASSERT_EQUAL_UINT32(3000, minimumHttpRetryDelayMs(503, 3000));
  TEST_ASSERT_EQUAL_UINT32(HTTPS_UNAVAILABLE_RETRY_AFTER_MAX_MS, minimumHttpRetryDelayMs(503, 120000));
  TEST_ASSERT_EQUAL_UINT32(5000, HTTPS_UNAVAILABLE_RETRY_AFTER_MAX_MS);
  TEST_ASSERT_EQUAL_UINT32(0, minimumHttpRetryDelayMs(500, 3000));
  TEST_ASSERT_EQUAL_UINT32(0, minimumHttpRetryDelayMs(502, 3000));
  DeliveryRetrySchedule fresh;
  TEST_ASSERT_EQUAL_UINT32(4000, fresh.schedule(minimumHttpRetryDelayMs(503, 4000), false, 999));
  TEST_ASSERT_EQUAL_UINT8(1, fresh.failures());
  // Retry-After: 0, or a date the firmware does not parse, leaves the backoff.
  DeliveryRetrySchedule zero;
  TEST_ASSERT_EQUAL_UINT32(1000, zero.schedule(minimumHttpRetryDelayMs(503, retryAfterDelayMs("0")), false, 0));
  TEST_ASSERT_EQUAL_UINT32(
    2000,
    zero.schedule(minimumHttpRetryDelayMs(503, retryAfterDelayMs("Wed, 21 Oct 2026 07:28:00 GMT")), false, 0)
  );

  // Other statuses after an outage keep their own floors, not the 30 s backoff.
  DeliveryRetrySchedule outage;
  for (int failure = 0; failure < 6; ++failure) outage.schedule(0, true, 0);
  TEST_ASSERT_EQUAL_UINT32(10000, outage.schedule(minimumHttpRetryDelayMs(429, retryAfterDelayMs("10")), false, 0));
  outage.reset();
  for (int failure = 0; failure < 6; ++failure) outage.schedule(0, true, 0);
  TEST_ASSERT_EQUAL_UINT32(HTTPS_CONFIGURATION_RETRY_MS, outage.schedule(minimumHttpRetryDelayMs(403), false, 0));
  TEST_ASSERT_EQUAL_UINT32(HTTPS_REJECTED_SAMPLE_RETRY_MS, outage.schedule(minimumHttpRetryDelayMs(400), false, 0));
}

void test_first_request_after_boot_or_a_failure_waits_for_a_cold_backend() {
  // Cold Cloud Run instances answered the first request in 4.0 to 4.5 s, so a
  // 1.5 s read gave up on requests the backend went on to accept.
  TEST_ASSERT_EQUAL_UINT32(6000, HTTP_COLD_REQUEST_TIMEOUT_MS);
  TEST_ASSERT_EQUAL_UINT32(HTTP_COLD_REQUEST_TIMEOUT_MS, httpRequestTimeoutMs(0, 0));
  TEST_ASSERT_EQUAL_UINT32(HTTP_REQUEST_TIMEOUT_MS, httpRequestTimeoutMs(202, 0));
  TEST_ASSERT_EQUAL_UINT32(HTTP_REQUEST_TIMEOUT_MS, httpRequestTimeoutMs(200, 0));
  for (const int code : {-11, -1, 400, 403, 408, 429, 500, 503}) {
    TEST_ASSERT_EQUAL_UINT32(HTTP_COLD_REQUEST_TIMEOUT_MS, httpRequestTimeoutMs(code, 1));
    TEST_ASSERT_EQUAL_UINT32(HTTP_COLD_REQUEST_TIMEOUT_MS, httpRequestTimeoutMs(code, 0));
  }
  // An acceptance followed by a failure before any request (a payload or
  // client set-up fault) still counts as after a failure.
  TEST_ASSERT_EQUAL_UINT32(HTTP_COLD_REQUEST_TIMEOUT_MS, httpRequestTimeoutMs(202, 1));
  TEST_ASSERT_TRUE(
    eki::dns::RESPONSE_BUDGET_MS + HTTP_CONNECT_TIMEOUT_MS +
      TLS_HANDSHAKE_TIMEOUT_SECONDS * 1000 + HTTP_COLD_REQUEST_TIMEOUT_MS + 1000 < 25000
  );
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

void test_stale_sample_rejection_does_not_pause_delivery() {
  constexpr int64_t margin = TELEMETRY_FRESHNESS_MARGIN_MS;
  // A cold connect spends up to the DNS wait, TCP connect and TLS handshake
  // limits before the backend stamps receipt. A sample that was fresh at send
  // can therefore reach the backend past its 60 s window and get 400.
  constexpr int64_t coldConnectMs = eki::dns::RESPONSE_BUDGET_MS + HTTP_CONNECT_TIMEOUT_MS +
    TLS_HANDSHAKE_TIMEOUT_SECONDS * 1000;
  constexpr int64_t now = 1704067260000LL;
  TEST_ASSERT_TRUE(retryKeepsSampleFresh(now - 54900, now, 0, margin));
  TEST_ASSERT_TRUE(54900 + coldConnectMs > 60000);
  TEST_ASSERT_TRUE(sampleExpiredInTransit(400, 54900 + coldConnectMs));
  TEST_ASSERT_TRUE(sampleExpiredInTransit(400, 60500));
  TEST_ASSERT_TRUE(sampleExpiredInTransit(400, margin));
  TEST_ASSERT_FALSE(sampleExpiredInTransit(400, margin - 1));
  TEST_ASSERT_FALSE(sampleExpiredInTransit(400, 10000));
  // Other statuses keep their own delays, whatever the sample's age.
  for (const int code : {-1, 403, 404, 408, 413, 422, 429, 500, 503}) {
    TEST_ASSERT_FALSE(sampleExpiredInTransit(code, 60500));
  }
  // A 400 for a fresh sample is a payload fault and still pauses for 30 s.
  TEST_ASSERT_EQUAL_UINT32(HTTPS_REJECTED_SAMPLE_RETRY_MS, minimumHttpRetryDelayMs(400));
  TEST_ASSERT_EQUAL_UINT32(HTTPS_CONFIGURATION_RETRY_MS, minimumHttpRetryDelayMs(403));
  TEST_ASSERT_EQUAL_UINT32(120000, minimumHttpRetryDelayMs(429, 120000));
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

// 24 Dec 2026: the hotspot restarts whenever the engine starts and is back in
// about 40 s. A 60 s wait then costs more than the restart itself.
void test_an_absent_hotspot_is_retried_every_15_seconds() {
  using namespace eki::connectivity;
  WifiRetrySupervisor supervisor;
  uint32_t now = 0, last = 0, longest = 0;
  supervisor.observe(false, now);
  for (; now <= 60UL * 60 * 1000; now += 100) {
    if (!supervisor.attemptDue(now, false)) continue;
    longest = std::max(longest, now - last);
    last = now;
    supervisor.recordAttempt(now);
  }
  TEST_ASSERT_EQUAL_UINT32(15000, longest);
}

// Joined but still without an address: a retry would drop the join and start over.
void test_a_joined_hotspot_gets_longer_to_give_an_address() {
  using namespace eki::connectivity;
  WifiRetrySupervisor supervisor;
  supervisor.observe(false, 0);
  uint32_t now = 0;
  for (int attempt = 0; attempt < 6; ++attempt) {
    while (!supervisor.attemptDue(now, false)) now += 100;
    supervisor.recordAttempt(now);
  }
  TEST_ASSERT_FALSE(supervisor.attemptDue(now + 59999, true));
  TEST_ASSERT_TRUE(supervisor.attemptDue(now + 60000, true));
  // The join was lost again, so the short wait applies again.
  TEST_ASSERT_TRUE(supervisor.attemptDue(now + 15000, false));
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
  // A settled bus that starts moving between two 3 s heartbeats goes out at the
  // next 1 s evaluation, not at the next heartbeat.
  TEST_ASSERT_TRUE(decide(1500, false, "stopped", "stopped", MOVING_SPEED_KMH, 60000));
  TEST_ASSERT_TRUE(decide(2999, false, "stopped", "stopped", MOVING_SPEED_KMH + 10.0, 60000));
  // main.cpp passes millis() differences as uint32_t, so a stop that began just
  // before the 2^32 ms rollover is still settling just after it.
  const uint32_t stopStartedAt = UINT32_MAX - 499;
  TEST_ASSERT_TRUE(decide(1000, false, "stopped", "stopped", 0.0, static_cast<uint32_t>(1500u - stopStartedAt)));
  TEST_ASSERT_FALSE(decide(1000, false, "stopped", "stopped", 0.0, static_cast<uint32_t>(2500u - stopStartedAt)));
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

void test_gnss_reference_ignores_sub_jitter_latency_steps() {
  using namespace eki::clock;
  const int64_t projected = 1704067200000LL;
  // Each corroborated RMC is stamped when it is processed. A sentence that
  // arrives 15 ms later than the last one must not step the sample clock back.
  TEST_ASSERT_FALSE(shouldReplaceGnssReference(true, projected, 1000, projected - 15));
  TEST_ASSERT_FALSE(shouldReplaceGnssReference(true, projected, 1000, projected + 15));
  TEST_ASSERT_FALSE(shouldReplaceGnssReference(true, projected, 1000, projected - GNSS_REFERENCE_JITTER_MS));
  TEST_ASSERT_TRUE(shouldReplaceGnssReference(true, projected, 1000, projected - 51));
  TEST_ASSERT_TRUE(shouldReplaceGnssReference(true, projected, 1000, projected + 51));
  TEST_ASSERT_TRUE(shouldReplaceGnssReference(false, 0, 0, projected));
  TEST_ASSERT_FALSE(shouldReplaceGnssReference(true, projected, GNSS_REFERENCE_REFRESH_MS - 1, projected - 10));
  TEST_ASSERT_TRUE(shouldReplaceGnssReference(true, projected, GNSS_REFERENCE_REFRESH_MS, projected - 10));

  // A drifting projection is held through latency jitter, then re-anchored
  // once it is more than 50 ms off. Sample times never step back by more.
  int64_t referenceEpoch = projected;
  uint32_t referenceAt = 0;
  int64_t previousSample = projected;
  int64_t largestRewind = 0;
  int replacements = 0;
  for (uint32_t second = 1; second <= 600; ++second) {
    const uint32_t at = second * 1000;
    const int64_t candidate = projected + second * 1000 + static_cast<int64_t>((second * 37) % 31) -
      static_cast<int64_t>(second / 10);  // up to 30 ms latency jitter plus 100 ppm drift
    const int64_t current = projectEpochMilliseconds(referenceEpoch, referenceAt, at);
    if (shouldReplaceGnssReference(true, current, at - referenceAt, candidate)) {
      referenceEpoch = candidate;
      referenceAt = at;
      ++replacements;
    }
    const int64_t sample = projectEpochMilliseconds(referenceEpoch, referenceAt, at);
    largestRewind = std::max<int64_t>(largestRewind, previousSample + 1000 - sample);
    previousSample = sample;
  }
  TEST_ASSERT_TRUE(largestRewind <= GNSS_REFERENCE_JITTER_MS + 31);
  TEST_ASSERT_TRUE(replacements >= 1);
  TEST_ASSERT_TRUE(replacements <= 3);
}

int64_t absoluteMs(int64_t value) { return value < 0 ? -value : value; }

// Mirrors the capture glue in src/main.cpp (processGpsByte, currentFix,
// evaluateTelemetry, shouldCapture and rememberCapturedFix). A 1 Hz receiver's
// RMC sentences arrive 70..75 ms after each epoch. The loop re-arms its timer
// 1000..1005 ms after the previous evaluation, so its phase against the
// receiver drifts and wraps every few minutes.
struct EpochCaptureSimulation {
  struct Sample { int epoch; int64_t timestamp; };
  static constexpr int64_t EPOCH_ZERO_MS = 1764547200000LL;
  static constexpr uint32_t START_MS = 100000;
  static constexpr uint32_t RMC_LATENCY_MS = 70;
  std::vector<Sample> sent;
  int rejected = 0;

  static uint32_t rmcArrivedAt(int epoch) {
    return START_MS + 1000U * static_cast<uint32_t>(epoch) + RMC_LATENCY_MS +
      static_cast<uint32_t>((epoch * 7) % 6);
  }

  // The disciplined device clock: receiver UTC at the moment an RMC commits.
  static int64_t deviceEpochMs(uint32_t nowMs) {
    return EPOCH_ZERO_MS + static_cast<int64_t>(nowMs - START_MS) - RMC_LATENCY_MS;
  }

  void run(int epochs, double speedKmh, double hdop, int lostRmc = -1) {
    CapturedEpoch captured;
    ReacquisitionCandidate candidate;
    double lastLat = 0;
    double lastSpeed = 0;
    double lastHdop = 99.0;
    uint32_t lastCaptureAt = 0;
    const char *state = speedKmh >= MOVING_SPEED_KMH ? "moving" : "stopped";
    uint32_t evaluationAt = START_MS + 500;
    for (int tick = 0; evaluationAt < rmcArrivedAt(epochs - 1) + 1000; ++tick) {
      int latest = -1;
      for (int epoch = 0; epoch < epochs && rmcArrivedAt(epoch) <= evaluationAt; ++epoch) {
        if (epoch != lostRmc) latest = epoch;
      }
      if (latest >= 0) evaluate(latest, evaluationAt, speedKmh, hdop, state, captured, candidate,
        lastLat, lastSpeed, lastHdop, lastCaptureAt);
      evaluationAt += 1000 + static_cast<uint32_t>(tick % 6);
    }
  }

  void evaluate(int epoch, uint32_t evaluationAt, double speedKmh, double hdop, const char *state,
      CapturedEpoch &captured, ReacquisitionCandidate &candidate, double &lastLat,
      double &lastSpeed, double &lastHdop, uint32_t &lastCaptureAt) {
    const uint32_t rmcAt = rmcArrivedAt(epoch);
    const double lat = 23.0 + (speedKmh / 3.6 * epoch) / 111195.0;
    const int64_t timestamp = receiverEpochTimestampMs(deviceEpochMs(evaluationAt), evaluationAt, rmcAt);
    if (captured.alreadyCaptured(rmcAt)) return;
    const uint32_t gapMs = captured.travelGapMs(timestamp);
    if (!locationTransitionIsPlausible(captured.has, gapMs, lat, 72.5, lastLat, 72.5,
        speedKmh, lastSpeed, true, hdop, lastHdop <= GNSS_HDOP_MAX, lastHdop)) {
      if (!candidate.observeRejected(rmcAt, lat, 72.5, speedKmh, true, hdop,
          captured.has, gapMs, lastLat, 72.5)) {
        ++rejected;
        return;
      }
    } else {
      candidate.reset();
    }
    // msSinceStopStarted 0: the model checks epoch capture at the 1 s cadence,
    // which a stopped bus also keeps inside its settle window.
    if (!shouldPublishFix(true, captured.has, evaluationAt - lastCaptureAt, speedKmh > 0,
        state, captured.has ? state : nullptr, lat, 72.5, lastLat, 72.5, speedKmh, lastSpeed, 0, 0, 0)) {
      return;
    }
    sent.push_back({epoch, timestamp});
    lastLat = lat;
    lastSpeed = speedKmh;
    lastHdop = hdop;
    lastCaptureAt = evaluationAt;
    captured.remember(rmcAt, timestamp);
    candidate.reset();
  }

  int64_t largestEpochOffsetMs() const {
    int64_t largest = 0;
    for (const Sample &sample : sent) {
      const int64_t offset = sample.timestamp - (EPOCH_ZERO_MS + 1000LL * sample.epoch);
      largest = std::max<int64_t>(largest, absoluteMs(offset));
    }
    return largest;
  }
};

void test_capture_stamps_each_receiver_epoch_once() {
  // 20 min at 75 km/h with field-quality HDOP. Every wrap of the timer's phase
  // skips one receiver epoch; that sample must carry its 2 s of travel under
  // a 2 s timestamp delta, so neither the device nor the backend rejects it.
  EpochCaptureSimulation highway;
  highway.run(1200, 75.0, 0.6);
  TEST_ASSERT_EQUAL_INT(0, highway.rejected);
  TEST_ASSERT_TRUE(highway.sent.size() >= 1190);
  TEST_ASSERT_TRUE(highway.largestEpochOffsetMs() <= 10);
  int skipped = 0;
  for (size_t index = 1; index < highway.sent.size(); ++index) {
    const int epochDelta = highway.sent[index].epoch - highway.sent[index - 1].epoch;
    const int64_t timestampDelta = highway.sent[index].timestamp - highway.sent[index - 1].timestamp;
    TEST_ASSERT_TRUE(epochDelta >= 1);
    TEST_ASSERT_TRUE(absoluteMs(timestampDelta - 1000LL * epochDelta) <= 10);
    if (epochDelta == 2) ++skipped;
  }
  TEST_ASSERT_TRUE(skipped >= 1);

  // A parked bus keeps its 1 Hz stopped heartbeat.
  EpochCaptureSimulation parked;
  parked.run(300, 0.0, 0.6);
  TEST_ASSERT_TRUE(parked.sent.size() >= 295);
  TEST_ASSERT_EQUAL_INT(0, parked.rejected);

  // An RMC lost to a checksum error is not sent again as a new capture with
  // +1 s and no travel: the next epoch follows with a 2 s delta.
  EpochCaptureSimulation corrupted;
  corrupted.run(40, 40.0, 0.7, 20);
  TEST_ASSERT_EQUAL_INT(0, corrupted.rejected);
  for (size_t index = 1; index < corrupted.sent.size(); ++index) {
    TEST_ASSERT_TRUE(corrupted.sent[index].epoch > corrupted.sent[index - 1].epoch);
    TEST_ASSERT_TRUE(corrupted.sent[index].epoch != 20);
    if (corrupted.sent[index].epoch == 21) {
      TEST_ASSERT_EQUAL_INT(19, corrupted.sent[index - 1].epoch);
      TEST_ASSERT_TRUE(absoluteMs(corrupted.sent[index].timestamp -
        corrupted.sent[index - 1].timestamp - 2000) <= 10);
    }
  }
}

void test_hdop_pairs_with_the_gga_of_the_same_receiver_epoch() {
  // u-blox sends each epoch's RMC before its GGA, and only GGA carries HDOP.
  GnssEpochHdop epoch;
  TEST_ASSERT_FALSE(epoch.observeRmc(12351900, 1000));
  TEST_ASSERT_TRUE(epoch.observeGga(12351900, true, 0.8));
  TEST_ASSERT_TRUE(epoch.ggaHdopValid);
  TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.8f, static_cast<float>(epoch.ggaHdop));
  // The next RMC must wait for its own GGA instead of taking 0.8.
  TEST_ASSERT_FALSE(epoch.observeRmc(12352000, 2000));
  TEST_ASSERT_TRUE(epoch.rmcPending);
  TEST_ASSERT_TRUE(epoch.observeGga(12352000, true, 6.0));
  TEST_ASSERT_FLOAT_WITHIN(1e-6f, 6.0f, static_cast<float>(epoch.ggaHdop));
  TEST_ASSERT_FALSE(gnssHdopIsAcceptable(epoch.ggaHdop));

  // The first fixed epoch after a no-fix GGA (99.99) is judged by its own GGA.
  TEST_ASSERT_FALSE(epoch.observeGga(12352100, true, 99.99));
  TEST_ASSERT_FALSE(epoch.observeRmc(12352200, 4000));
  TEST_ASSERT_TRUE(epoch.observeGga(12352200, true, 0.9));
  TEST_ASSERT_TRUE(gnssHdopIsAcceptable(epoch.ggaHdop));

  // A GGA from another epoch never completes the pending RMC.
  TEST_ASSERT_FALSE(epoch.observeRmc(12352300, 5000));
  TEST_ASSERT_FALSE(epoch.observeGga(12352200, true, 0.7));
  TEST_ASSERT_TRUE(epoch.rmcPending);
  // Without its GGA the fix is completed after 500 ms with HDOP unknown.
  TEST_ASSERT_FALSE(epoch.expire(5000 + GNSS_GGA_PAIRING_TIMEOUT_MS));
  TEST_ASSERT_TRUE(epoch.expire(5001 + GNSS_GGA_PAIRING_TIMEOUT_MS));
  TEST_ASSERT_FALSE(epoch.rmcPending);
  TEST_ASSERT_FALSE(epoch.expire(9000));

  // A receiver that sends GGA first pairs as soon as the RMC commits.
  TEST_ASSERT_FALSE(epoch.observeGga(12352400, true, 1.1));
  TEST_ASSERT_TRUE(epoch.observeRmc(12352400, 6100));
  TEST_ASSERT_FALSE(epoch.rmcPending);
  TEST_ASSERT_FLOAT_WITHIN(1e-6f, 1.1f, static_cast<float>(epoch.ggaHdop));

  // The timeout survives a millis() rollover.
  TEST_ASSERT_FALSE(epoch.observeRmc(12352500, UINT32_MAX - 100));
  TEST_ASSERT_FALSE(epoch.expire(300));
  TEST_ASSERT_TRUE(epoch.expire(400));
}

// Mirrors the RMC/GGA pairing in src/main.cpp processGpsByte and the loss path
// of evaluateTelemetry. At 9600 baud each epoch's GGA completes about 80 ms
// after its RMC. The HDOP gate fails from epoch `degradedFrom` until
// `recoveredFrom` while every RMC stays status A, so each RMC still waits for
// its GGA.
struct GnssLossSimulation {
  static constexpr int64_t EPOCH_ZERO_MS = 1764547200000LL;
  static constexpr uint32_t START_MS = 100000;
  static constexpr uint32_t RMC_LATENCY_MS = 70;
  static constexpr uint32_t GGA_AFTER_RMC_MS = 80;

  bool lossQueued = false;
  bool lossWhilePending = false;
  uint32_t lossAt = 0;
  int64_t lossTimestamp = 0;
  int64_t capturedBeforeLoss = 0;
  int firstEpochAfterLoss = -1;
  int64_t firstTimestampAfterLoss = 0;

  static uint32_t rmcAt(int epoch) {
    return START_MS + 1000U * static_cast<uint32_t>(epoch) + RMC_LATENCY_MS +
      static_cast<uint32_t>((epoch * 7) % 6);
  }
  static uint32_t ggaAt(int epoch) { return rmcAt(epoch) + GGA_AFTER_RMC_MS; }
  static uint32_t receiverTime(int epoch) { return 12000000U + 100U * static_cast<uint32_t>(epoch); }
  static int64_t deviceEpochMs(uint32_t nowMs) {
    return EPOCH_ZERO_MS + static_cast<int64_t>(nowMs - START_MS) - RMC_LATENCY_MS;
  }

  void run(int epochs, int degradedFrom, int recoveredFrom, uint32_t firstEvaluationAt,
      bool fieldPeriod) {
    GnssEpochHdop hdop;
    CapturedEpoch captured;
    bool latestValid = false;
    int latestEpoch = -1;
    uint32_t latestAt = 0;
    int nextRmc = 0;
    int nextGga = 0;
    uint32_t evaluationAt = firstEvaluationAt;
    for (int tick = 0; evaluationAt < rmcAt(epochs - 1) + 1000; ++tick) {
      // Receiver sentences that committed before this evaluation, in order.
      while (true) {
        const uint32_t rmc = nextRmc < epochs ? rmcAt(nextRmc) : UINT32_MAX;
        const uint32_t gga = nextGga < epochs ? ggaAt(nextGga) : UINT32_MAX;
        if (std::min(rmc, gga) > evaluationAt) break;
        int completed = -1;
        if (rmc <= gga) {
          if (hdop.observeRmc(receiverTime(nextRmc), rmc)) completed = nextRmc;
          ++nextRmc;
        } else {
          const bool degraded = nextGga >= degradedFrom && nextGga < recoveredFrom;
          if (hdop.observeGga(receiverTime(nextGga), true, degraded ? 6.0 : 0.6)) completed = nextGga;
          ++nextGga;
        }
        if (completed >= 0) {
          latestValid = gnssHdopIsAcceptable(hdop.ggaHdop);
          latestEpoch = completed;
          latestAt = hdop.rmcAt;
        }
      }
      if (latestEpoch >= 0 && !latestValid) {
        if (captured.has && !lossQueued) {
          lossQueued = true;
          lossWhilePending = hdop.rmcPending;
          lossAt = evaluationAt;
          lossTimestamp = gnssLossTimestampMs(
            deviceEpochMs(evaluationAt), evaluationAt, hdop.rmcPending, hdop.rmcAt);
          capturedBeforeLoss = captured.timestamp;
        }
      } else if (latestEpoch >= 0 && !captured.alreadyCaptured(latestAt)) {
        const int64_t timestamp =
          receiverEpochTimestampMs(deviceEpochMs(evaluationAt), evaluationAt, latestAt);
        if (lossQueued && firstEpochAfterLoss < 0) {
          firstEpochAfterLoss = latestEpoch;
          firstTimestampAfterLoss = timestamp;
        }
        captured.remember(latestAt, timestamp);
      }
      evaluationAt += 1000 + (fieldPeriod ? 2U : static_cast<uint32_t>(tick % 6));
    }
  }
};

void test_gnss_loss_packet_is_not_held_behind_a_pending_rmc() {
  // The evaluation starts inside the RMC-to-GGA window and drifts through it
  // by only 0..5 ms per tick. The loss packet must still go out at the first
  // evaluation after the first gated epoch completes.
  GnssLossSimulation window;
  window.run(80, 20, 80, GnssLossSimulation::rmcAt(0) + 10, true);
  TEST_ASSERT_TRUE(window.lossQueued);
  TEST_ASSERT_TRUE(window.lossWhilePending);
  TEST_ASSERT_TRUE(window.lossAt - GnssLossSimulation::ggaAt(20) <= 1005);
  // Stamped after the last captured epoch and before the pending epoch's own
  // sample time, which is its RMC arrival.
  TEST_ASSERT_TRUE(window.lossTimestamp > window.capturedBeforeLoss);
  TEST_ASSERT_TRUE(window.lossTimestamp <
    GnssLossSimulation::deviceEpochMs(GnssLossSimulation::rmcAt(21)));

  // A one-epoch HDOP spike: the pending epoch is good, and its sample must
  // still be newer than the loss packet queued before it.
  GnssLossSimulation spike;
  spike.run(80, 20, 21, GnssLossSimulation::rmcAt(0) + 10, true);
  TEST_ASSERT_TRUE(spike.lossWhilePending);
  TEST_ASSERT_EQUAL_INT(21, spike.firstEpochAfterLoss);
  TEST_ASSERT_TRUE(spike.firstTimestampAfterLoss > spike.lossTimestamp);

  // Every evaluation phase, both timer periods, several loss epochs.
  for (const bool fieldPeriod : {true, false}) {
    for (int degradedFrom = 20; degradedFrom < 26; ++degradedFrom) {
      for (uint32_t phase = 0; phase < 1000; phase += 7) {
        GnssLossSimulation sweep;
        sweep.run(60, degradedFrom, 60, GnssLossSimulation::START_MS + phase, fieldPeriod);
        TEST_ASSERT_TRUE(sweep.lossQueued);
        TEST_ASSERT_TRUE(sweep.lossAt - GnssLossSimulation::ggaAt(degradedFrom) <= 1005);
        TEST_ASSERT_TRUE(sweep.lossTimestamp > sweep.capturedBeforeLoss);
      }
    }
  }

  // Without a pending RMC the packet keeps the evaluation time.
  TEST_ASSERT_EQUAL_INT64(1764547200000LL, gnssLossTimestampMs(1764547200000LL, 5000, false, 4930));
  TEST_ASSERT_EQUAL_INT64(1764547200000LL - 41, gnssLossTimestampMs(1764547200000LL, 5000, true, 4960));
}

void test_ntp_cross_check_uses_recent_gnss_corroboration() {
  using namespace eki::clock;
  // main.cpp compares NTP with GNSS while a corroborated RMC is at most
  // 2 * GNSS_UTC_MAX_AGE_MS old, and projects the held reference over 24 h.
  constexpr uint32_t corroborationMaxAgeMs = 4000;
  constexpr uint32_t referenceMaxAgeMs = 24UL * 60 * 60 * 1000;
  const int64_t referenceEpoch = 1704067200000LL;
  const uint32_t referenceAt = 1000;
  int64_t projected = 0;

  // GNSS is healthy and the reference is held through jitter. Wi-Fi connects
  // 10 s after lock: the reference alone looks too old to compare with...
  uint32_t now = referenceAt + 10000;
  TEST_ASSERT_FALSE(projectEpochMillisecondsIfFresh(
    referenceEpoch, referenceAt, now, corroborationMaxAgeMs, projected));
  // ...but the last RMC corroborated it 900 ms ago, so NTP is still compared.
  TEST_ASSERT_TRUE(projectCorroboratedGnssEpochMs(true, referenceEpoch, referenceAt, now - 900,
    now, corroborationMaxAgeMs, referenceMaxAgeMs, projected));
  TEST_ASSERT_EQUAL_INT64(referenceEpoch + 10000, projected);

  // The 6-hourly re-check with a reference held for 59 min.
  now = referenceAt + 59UL * 60 * 1000;
  TEST_ASSERT_TRUE(projectCorroboratedGnssEpochMs(true, referenceEpoch, referenceAt, now - 400,
    now, corroborationMaxAgeMs, referenceMaxAgeMs, projected));
  TEST_ASSERT_EQUAL_INT64(referenceEpoch + 59LL * 60 * 1000, projected);

  // No recent corroboration, or no valid reference: NTP is not compared.
  TEST_ASSERT_FALSE(projectCorroboratedGnssEpochMs(true, referenceEpoch, referenceAt,
    now - corroborationMaxAgeMs - 1, now, corroborationMaxAgeMs, referenceMaxAgeMs, projected));
  TEST_ASSERT_FALSE(projectCorroboratedGnssEpochMs(false, referenceEpoch, referenceAt, now - 400,
    now, corroborationMaxAgeMs, referenceMaxAgeMs, projected));
  TEST_ASSERT_FALSE(projectCorroboratedGnssEpochMs(true, referenceEpoch, referenceAt,
    referenceAt + referenceMaxAgeMs, referenceAt + referenceMaxAgeMs + 1,
    corroborationMaxAgeMs, referenceMaxAgeMs, projected));

  // Both ages survive a millis() rollover.
  TEST_ASSERT_TRUE(projectCorroboratedGnssEpochMs(true, referenceEpoch, UINT32_MAX - 5000,
    UINT32_MAX - 100, 900, corroborationMaxAgeMs, referenceMaxAgeMs, projected));
  TEST_ASSERT_EQUAL_INT64(referenceEpoch + 5901, projected);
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
  RUN_TEST(test_503_after_six_transport_failures_retries_within_retry_after);
  RUN_TEST(test_first_request_after_boot_or_a_failure_waits_for_a_cold_backend);
  RUN_TEST(test_retry_retains_only_samples_that_can_stay_fresh);
  RUN_TEST(test_send_boundary_rechecks_original_sample_after_clock_rewind);
  RUN_TEST(test_stale_sample_rejection_does_not_pause_delivery);
  RUN_TEST(test_firmware_configuration_validation_identifies_the_failing_field);
  RUN_TEST(test_example_configuration_compiles_but_cannot_boot_unchanged);
  RUN_TEST(test_gnss_utc_conversion_and_clock_discipline_are_strict);
  RUN_TEST(test_clock_corroboration_rejects_duplicate_stalled_and_inconsistent_epochs);
  RUN_TEST(test_large_clock_corrections_require_fresh_agreeing_peer);
  RUN_TEST(test_gnss_reference_ignores_sub_jitter_latency_steps);
  RUN_TEST(test_ntp_cross_check_uses_recent_gnss_corroboration);
  RUN_TEST(test_an_absent_hotspot_is_retried_every_15_seconds);
  RUN_TEST(test_a_joined_hotspot_gets_longer_to_give_an_address);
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
  RUN_TEST(test_capture_stamps_each_receiver_epoch_once);
  RUN_TEST(test_hdop_pairs_with_the_gga_of_the_same_receiver_epoch);
  RUN_TEST(test_gnss_loss_packet_is_not_held_behind_a_pending_rmc);
  RUN_TEST(test_queue_delivers_newest_first_and_retains_failed_samples);
  RUN_TEST(test_queue_acknowledgement_discards_superseded_samples);
  RUN_TEST(test_queue_rejects_corrupted_rtc_state);
  RUN_TEST(test_queue_wraparound_drops_oldest_and_counts_overflow);
  RUN_TEST(test_queue_purges_stale_samples_and_validates_rtc_identity);
  return UNITY_END();
}
