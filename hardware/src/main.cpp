#include "boot_warmup_policy.h"
#include "clock_policy.h"
#include "json_payload.h"
#include "connectivity_policy.h"
#include "firmware_config.h"
#include "firmware_update_policy.h"
#include "http_response.h"
#include "bounded_dns_resolver.h"
#include "hotspot_admin.h"
#include "secrets.h"
#include "telemetry_policy.h"
#include "telemetry_queue.h"
#include "uplink_recovery_policy.h"
#include "encrypted_checkpoint.h"
#include "reset_stats.h"
#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Update.h>
#include <TinyGPSPlus.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#include <esp_attr.h>
#include <esp_heap_caps.h>
#include <esp_flash_encrypt.h>
#include <esp_sntp.h>
#include <esp_secure_boot.h>
#include <esp_system.h>
#include <esp_idf_version.h>
#include <esp_ota_ops.h>
#include <esp_wifi.h>
#include <esp_task_wdt.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <mbedtls/sha256.h>
#include <cstdio>
#include <cstring>
#include <limits>
#include <atomic>
#include <sys/time.h>

// Optional in secrets.h. Without the password the tracker never reboots the hotspot.
#ifndef HOTSPOT_ADMIN_PASSWORD
#define HOTSPOT_ADMIN_PASSWORD ""
#endif
#ifndef HOTSPOT_ADMIN_HOST
#define HOTSPOT_ADMIN_HOST "192.168.1.1"
#endif
#ifndef EKI_FLEET_BUILD
#define EKI_FLEET_BUILD 0
#endif
#ifndef EKI_ENABLE_FLEET_TRACES
#define EKI_ENABLE_FLEET_TRACES (!EKI_FLEET_BUILD)
#endif
#define EKI_TRACE_PRINTF(...) do { if (EKI_ENABLE_FLEET_TRACES) Serial.printf(__VA_ARGS__); } while (0)
#if EKI_FLEET_BUILD
#define EKI_FIRMWARE_VERSION esp_ota_get_app_description()->version
#elif !defined(EKI_FIRMWARE_VERSION)
#define EKI_FIRMWARE_VERSION "development"
#endif
#ifndef EKI_FIRMWARE_SEQUENCE
#define EKI_FIRMWARE_SEQUENCE 0
#endif

#if EKI_FLEET_BUILD
static_assert(EKI_FIRMWARE_SEQUENCE > 0, "Fleet firmware requires a positive release sequence.");
static_assert(
  eki::config::literalStartsWith(
    BACKEND_URL,
    sizeof(BACKEND_URL) - 1,
    "https://",
    sizeof("https://") - 1
  ),
  "Fleet builds require an HTTPS BACKEND_URL in secrets.h."
);
#endif

#if EKI_FLEET_BUILD
#if !defined(CONFIG_ESP32_REV_MIN_3) || !CONFIG_ESP32_REV_MIN_3
#error "Fleet builds require ESP32 ECO3 or newer."
#endif
#if !defined(CONFIG_SECURE_BOOT) || !CONFIG_SECURE_BOOT
#error "Fleet builds require secure boot."
#endif
#if !defined(CONFIG_SECURE_BOOT_V2_ENABLED) || !CONFIG_SECURE_BOOT_V2_ENABLED
#error "Fleet builds require Secure Boot V2."
#endif
#if !defined(CONFIG_SECURE_BOOT_BUILD_SIGNED_BINARIES) || !CONFIG_SECURE_BOOT_BUILD_SIGNED_BINARIES
#error "Fleet builds require signed application binaries."
#endif
#if defined(CONFIG_SECURE_BOOT_ALLOW_JTAG) && CONFIG_SECURE_BOOT_ALLOW_JTAG
#error "Fleet builds must disable JTAG during secure provisioning."
#endif
#if !defined(CONFIG_SECURE_FLASH_ENC_ENABLED) || !CONFIG_SECURE_FLASH_ENC_ENABLED
#error "Fleet builds require flash encryption."
#endif
#if !defined(CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE) || !CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE
#error "Fleet builds require bootloader application rollback."
#endif
#if !defined(CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE) || !CONFIG_SECURE_FLASH_ENCRYPTION_MODE_RELEASE
#error "Fleet builds require release-mode flash encryption."
#endif
#if !defined(CONFIG_SECURE_DISABLE_ROM_DL_MODE) || !CONFIG_SECURE_DISABLE_ROM_DL_MODE
#error "Fleet builds require ROM download mode lockdown."
#endif
#endif

void prepareTelemetryTlsKey();
void releaseTelemetryTlsKey();

namespace {
constexpr uint32_t GNSS_UTC_MAX_AGE_MS = 2000;
constexpr uint32_t GNSS_EPOCH_REFERENCE_MAX_AGE_MS = 24UL * 60 * 60 * 1000;
constexpr uint32_t NTP_CROSS_CHECK_INTERVAL_MS = 6UL * 60 * 60 * 1000;
// The longest telemetry read: the first request after boot or after a failure.
constexpr uint32_t HTTP_TIMEOUT_MS = eki::telemetry::HTTP_COLD_REQUEST_TIMEOUT_MS;
constexpr uint32_t WATCHDOG_TIMEOUT_MS = 25000;
static_assert(eki::dns::RESPONSE_BUDGET_MS + eki::telemetry::HTTP_CONNECT_TIMEOUT_MS +
  eki::telemetry::TLS_HANDSHAKE_TIMEOUT_SECONDS * 1000 + HTTP_TIMEOUT_MS +
  eki::http::TELEMETRY_RESPONSE_DRAIN_TIMEOUT_MS < WATCHDOG_TIMEOUT_MS,
  "Cold network phase budgets must leave publisher watchdog headroom.");
static_assert(
  HTTP_TIMEOUT_MS < WATCHDOG_TIMEOUT_MS,
  "A bounded HTTP request must leave time for the publisher watchdog."
);
// TelemetryFix grew when receiver HDOP and monotonic sequencing were added.
// Keep the retained ring below the 6 KiB RTC-state budget with reset stats.
constexpr size_t TELEMETRY_QUEUE_CAPACITY = 100;
constexpr uint32_t FIRST_REMOTE_DIAGNOSTIC_DELAY_MS = 30000;
// Later reports follow eki::telemetry::remoteDiagnosticIntervalMs (issue #589 D4).

const char *httpTransportFailureName(int code) {
  switch (code) {
    case HTTPC_ERROR_CONNECTION_REFUSED: return "connection refused";
    case HTTPC_ERROR_SEND_HEADER_FAILED: return "header send failed";
    case HTTPC_ERROR_SEND_PAYLOAD_FAILED: return "payload send failed";
    case HTTPC_ERROR_NOT_CONNECTED: return "not connected";
    case HTTPC_ERROR_CONNECTION_LOST: return "connection lost";
    case HTTPC_ERROR_NO_STREAM: return "no stream";
    case HTTPC_ERROR_NO_HTTP_SERVER: return "invalid HTTP server";
    case HTTPC_ERROR_TOO_LESS_RAM: return "insufficient RAM";
    case HTTPC_ERROR_ENCODING: return "unsupported encoding";
    case HTTPC_ERROR_STREAM_WRITE: return "stream write failed";
    case HTTPC_ERROR_READ_TIMEOUT: return "read timeout";
    default: return "unknown transport error";
  }
}
constexpr uint32_t PUBLISHER_IDLE_MS = 100;
constexpr uint32_t PUBLISHER_TASK_STACK_BYTES = 20480;
constexpr UBaseType_t PUBLISHER_TASK_PRIORITY = 1;
// Network work runs on another core, but this buffer still absorbs scheduler
// jitter and diagnostic output without risking NMEA loss.
constexpr size_t GPS_RX_BUFFER_BYTES = 8192;
constexpr uint8_t STATUS_LED_PIN = 2;

struct HttpClock {
  static uint32_t now() { return millis(); }
  static void idle() { delay(1); }
};

TinyGPSPlus gps;
HardwareSerial &gpsSerial = Serial2;
using ReuseSafePlainClient = eki::http::ReuseGuardedClient<WiFiClient>;
using ReuseSafeSecureClient = eki::http::ReuseGuardedClient<WiFiClientSecure>;
eki::dns::BoundedResolver dnsResolver;
class TimedSecureClient : public ReuseSafeSecureClient {
  const char *channel;
public:
  explicit TimedSecureClient(const char *name = "telemetry") : channel(name) {}
  using ReuseSafeSecureClient::connect;
  int connect(const char *host, uint16_t port, int32_t timeout) override {
    const uint32_t heapBefore = EKI_ENABLE_FLEET_TRACES ? ESP.getFreeHeap() : 0;
    const uint32_t started = millis();
    IPAddress address;
    const bool resolved = dnsResolver.resolve(host, address);
    const uint32_t resolvedAt = millis();
    const uint32_t preparingAt = millis();
    if (resolved) prepareTelemetryTlsKey();
    const uint32_t preparedAt = millis();
    _timeout = timeout;
    const int result = resolved ? WiFiClientSecure::connect(
      address, port, host, _CA_cert, _cert, _private_key) : 0;
    releaseTelemetryTlsKey();
    EKI_TRACE_PRINTF("[TlsResources] channel=%s heapBefore=%lu heapAfter=%lu minimumHeap=%lu largestBlock=%lu stackHeadroomBytes=%lu\n",
      channel, static_cast<unsigned long>(heapBefore), static_cast<unsigned long>(ESP.getFreeHeap()),
      static_cast<unsigned long>(ESP.getMinFreeHeap()),
      static_cast<unsigned long>(heap_caps_get_largest_free_block(MALLOC_CAP_8BIT)),
      static_cast<unsigned long>(uxTaskGetStackHighWaterMark(nullptr)));
    EKI_TRACE_PRINTF("[NetworkTiming] dnsMs=%lu tlsConnectMs=%lu timeoutMs=%ld configuredHandshakeTimeoutMs=%lu result=%d channel=%s preparationMs=%lu\n",
      static_cast<unsigned long>(resolvedAt - started),
      static_cast<unsigned long>(millis() - preparedAt), static_cast<long>(timeout),
      static_cast<unsigned long>(sslclient->handshake_timeout), result, channel,
      static_cast<unsigned long>(preparedAt - preparingAt));
    return result;
  }
};
TimedSecureClient tlsClient;
ReuseSafePlainClient plainClient;
WiFiClientSecure maintenanceTlsClient;
// Diagnostic transport belongs exclusively to its worker. Manifest checks
// retain maintenanceTlsClient on the maintenance worker; no TLS object crosses tasks.
struct DiagnosticJob { char payload[1024]; size_t length; };
struct DiagnosticResult { int status; uint32_t durationMs; };
QueueHandle_t diagnosticJobs = nullptr;
QueueHandle_t diagnosticResults = nullptr;
bool diagnosticInFlight = false; // publisher-owned
#if EKI_FLEET_BUILD
WiFiClientSecure firmwareTlsClient;
#endif

constexpr size_t ENDPOINT_MAX_LENGTH =
  eki::config::BACKEND_URL_MAX_LENGTH +
  eki::config::DEVICE_ID_MAX_LENGTH + 64;
char telemetryEndpoint[ENDPOINT_MAX_LENGTH]{};
char diagnosticsEndpoint[ENDPOINT_MAX_LENGTH]{};
char firmwareEndpoint[ENDPOINT_MAX_LENGTH]{};
char warmupEndpoint[ENDPOINT_MAX_LENGTH]{};
char authorizationHeader[eki::config::DEVICE_SECRET_MAX_LENGTH + 8]{};
bool flashEncryptionActive = false;
bool secureBootActive = false;

#if EKI_FLEET_BUILD
struct FirmwareManifest {
  char version[eki::update::VERSION_MAX_LENGTH + 1];
  char url[eki::update::URL_MAX_LENGTH + 1];
  char sha256[eki::update::SHA256_HEX_LENGTH + 1];
  uint32_t sequence;
  size_t size;
};

std::atomic<bool> otaValidationPending{false};
uint32_t otaValidationStartedAt = 0;
bool firmwareCheckedBefore = false;
bool previousFirmwareCheckFailed = false;
uint32_t lastFirmwareCheckAt = 0;
// Maintenance-owned outcome of the latest release check or signed-image
// install, read by the publisher's diagnostics fault test (issue #589 D4).
std::atomic<bool> firmwareReleaseCheckFailed{false};
#endif

enum class MotionState : uint8_t {
  Moving,
  Stopped,
  Uncertain,
};

struct TelemetryFix {
  double lat;
  double lng;
  double speed;
  double heading;
  double gpsHdop;
  int64_t timestamp;
  uint32_t sequence;
  MotionState motionState;
  bool valid;
};

using TelemetryQueue = eki::telemetry::NewestFirstTelemetryQueue<
  TelemetryFix,
  TELEMETRY_QUEUE_CAPACITY
>;
static_assert(
  sizeof(TelemetryQueue) <= 6 * 1024,
  "Telemetry queue must leave headroom in the ESP32's 8 KiB RTC slow memory."
);
static_assert(
  std::is_trivial<TelemetryQueue>::value,
  "RTC no-init queue must not be rewritten by a global constructor."
);

// RTC no-init memory preserves the bounded queue across software/watchdog
// resets. initializeOrRecover() rejects stale firmware layouts explicitly.
RTC_NOINIT_ATTR TelemetryQueue telemetryQueue;
eki::checkpoint::FlashStorage checkpointStorage;
eki::checkpoint::EncryptedCodec<TelemetryFix> checkpointCodec;
eki::checkpoint::Journal<TelemetryFix, eki::checkpoint::FlashStorage, eki::checkpoint::EncryptedCodec<TelemetryFix>> checkpointJournal(checkpointStorage, checkpointCodec);
constexpr uint32_t CHECKPOINT_INTERVAL_MS = 10000;
uint32_t lastCheckpointAt = 0;
bool checkpointReady = false;
bool checkpointWrittenThisBoot = false;
// Reset statistics survive brownout/panic/watchdog resets in RTC no-init
// memory, so operators see recovery events instead of a silent reboot.
RTC_NOINIT_ATTR eki::reset::ResetStats resetStats;
static_assert(
  sizeof(eki::reset::ResetStats) <= 512,
  "Reset stats must leave headroom in the ESP32's 8 KiB RTC slow memory."
);
static_assert(
  std::is_trivial<eki::reset::ResetStats>::value,
  "RTC no-init reset stats must not be rewritten by a global constructor."
);
// Outage totals survive resets the same way, so the first health report after
// an outage can say what was missing: Wi-Fi, internet or power.
RTC_NOINIT_ATTR eki::uplink::UplinkStats uplinkStats;
static_assert(
  std::is_trivial<eki::uplink::UplinkStats>::value,
  "RTC no-init uplink stats must not be rewritten by a global constructor."
);
static_assert(
  sizeof(TelemetryQueue) + sizeof(eki::reset::ResetStats) + sizeof(eki::uplink::UplinkStats) <= 6 * 1024,
  "RTC telemetry state must retain at least 2 KiB of slow-memory headroom."
);
portMUX_TYPE telemetryQueueMux = portMUX_INITIALIZER_UNLOCKED;
portMUX_TYPE healthMetricsMux = portMUX_INITIALIZER_UNLOCKED;
TaskHandle_t publisherTaskHandle = nullptr;

enum class PublishResult : uint8_t {
  Accepted,
  RetryLatest,
  Dropped,
  CredentialFault,
};

double lastCapturedLat = 0;
double lastCapturedLng = 0;
double lastCapturedSpeed = 0;
double lastCapturedHdop = 99.0;
double lastCapturedHeading = 0;
bool hasCapturedLocation = false;
MotionState lastCapturedMotionState = MotionState::Uncertain;
eki::telemetry::MotionTracker motionTracker;
// millis() when the confirmed state last became "stopped"; drives the 1 Hz
// settle window at the start of each stop.
uint32_t stopStartedAt = 0;
eki::telemetry::ReacquisitionCandidate reacquisitionCandidate;
uint32_t lastCaptureAt = 0;
uint32_t lastEvaluationAt = 0;
uint32_t latestRmcAt = 0;
uint32_t latestRmcStartedAt = 0;
int64_t latestRmcReceiverUtcMs = 0;
uint32_t lastNtpCrossCheckAt = 0;
uint32_t lastHttpsFailureAt = 0;
uint32_t httpsRetryDelayMs = 0;
uint32_t lastRemoteDiagnosticAt = 0;
eki::telemetry::FirstDiagnosticDelay firstDiagnosticDelay;
int lastTelemetryResponseCode = 0;
bool remoteDiagnosticPublished = false;
uint32_t remoteDiagnosticRetryStartedAt = 0;
uint32_t remoteDiagnosticRetryDelayMs = 0;
uint8_t consecutiveRemoteDiagnosticFailures = 0;
// Queue drop counters carried by the last accepted report and by the report
// in flight; a change since the last accepted report is a diagnostics fault.
uint32_t reportedQueueOverflowDrops = 0;
uint32_t reportedQueueStaleDrops = 0;
uint32_t inFlightQueueOverflowDrops = 0;
uint32_t inFlightQueueStaleDrops = 0;
eki::telemetry::DeliveryRetrySchedule httpsRetrySchedule;
bool ntpCrossCheckStarted = false;
bool gnssClockApplied = false;
bool timeRangeWarningLogged = false;
uint32_t lastGnssClockAppliedAt = 0;
portMUX_TYPE clockCrossCheckMux = portMUX_INITIALIZER_UNLOCKED;
int64_t latestGnssEpochMs = 0;
uint32_t latestGnssReferenceAt = 0;
// Monotonic time of the newest corroborated, accepted RMC. The reference above
// is held through latency jitter for up to an hour, so its age is not evidence
// that GNSS is still healthy; the NTP cross-check uses this instead.
uint32_t latestGnssCorroboratedAt = 0;
int64_t pendingNtpDivergenceMs = 0;
bool latestGnssReferenceValid = false;
bool pendingNtpCrossCheck = false;
bool pendingNtpCrossCheckHasGnss = false;
SemaphoreHandle_t clockDisciplineMutex = nullptr;
eki::clock::GnssCorroboration gnssCorroboration;
int64_t ntpCandidateEpochMs = 0;
uint32_t ntpCandidateAt = 0;
std::atomic<bool> clockDisagreementActive{false};
std::atomic<bool> credentialFaultActive{false};
std::atomic<bool> firmwareCredentialRejected{false};
portMUX_TYPE maintenanceSnapshotMux = portMUX_INITIALIZER_UNLOCKED;
struct MaintenanceSnapshot { bool valid; bool stopped; uint32_t observedAt; };
MaintenanceSnapshot maintenanceSnapshot{};
bool gpsFixWasLost = false;
bool trustworthyGpsFixObserved = false;
bool wifiStatusKnown = false;
bool lastWifiConnected = false;
bool gnssStatusKnown = false;
bool lastGnssConnected = false;
bool lossMessageQueued = false;
bool wifiConfigured = false;

WiFiClient &getNetworkClient() {
  if (std::strncmp(BACKEND_URL, "http://", 7) == 0) {
    return plainClient;
  }
  return tlsClient;
}

void guardNetworkClientReuse() {
  WiFiClient *client = &getNetworkClient();
  if (client == &plainClient) {
    plainClient.guardNextRequest();
    return;
  }
  tlsClient.guardNextRequest();
}
eki::connectivity::WifiRetrySupervisor wifiRetrySupervisor;
// Publisher-task owned, like the retry schedule.
eki::uplink::UplinkSupervisor uplinkSupervisor;
eki::reset::ResetReason bootResetReason = eki::reset::ResetReason::Unknown;
// A backend older than the outage fields answers 400 to them.
bool diagnosticsOutageFieldsRejected = false;
portMUX_TYPE deviceFaultMux = portMUX_INITIALIZER_UNLOCKED;
eki::connectivity::FaultCode deviceFault = eki::connectivity::FaultCode::None;
uint32_t uartBufferOverflowCount = 0;
uint32_t uartFifoOverflowCount = 0;
uint32_t acceptedFixCount = 0;
uint32_t rejectedFixCount = 0;
uint32_t nmeaChecksumFailureCount = 0;
uint32_t capturedFixCount = 0;
uint32_t publishAttemptCount = 0;
uint32_t scheduledHttpsRetryCount = 0;
uint32_t lastCapturedEvidenceAt = 0;
uint32_t lastAcceptedEvidenceAt = 0;
bool captureEvidenceSeen = false;
bool acceptedEvidenceSeen = false;
bool diagnosticGnssAvailable = false;
uint32_t diagnosticNoFixStartedAt = 0;

struct HealthCounters {
  uint32_t uartBufferOverflows;
  uint32_t uartFifoOverflows;
  uint32_t acceptedFixes;
  uint32_t rejectedFixes;
  uint32_t nmeaChecksumFailures;
  uint32_t capturedFixes;
  uint32_t publishAttempts;
  uint32_t scheduledHttpsRetries;
  uint32_t lastCapturedAt;
  uint32_t lastAcceptedAt;
  bool captureSeen;
  bool acceptedSeen;
};

uint32_t elapsed(uint32_t since) {
  return millis() - since;
}

void setDeviceFault(eki::connectivity::FaultCode fault) {
  portENTER_CRITICAL(&deviceFaultMux);
  deviceFault = fault;
  portEXIT_CRITICAL(&deviceFaultMux);
}

eki::connectivity::FaultCode currentDeviceFault() {
  portENTER_CRITICAL(&deviceFaultMux);
  const eki::connectivity::FaultCode fault = deviceFault;
  portEXIT_CRITICAL(&deviceFaultMux);
  return fault;
}

void updateStatusLed() {
  digitalWrite(
    STATUS_LED_PIN,
    eki::connectivity::statusLedOn(currentDeviceFault(), millis()) ? HIGH : LOW
  );
}

const char *faultCodeName(eki::connectivity::FaultCode fault) {
  switch (fault) {
    case eki::connectivity::FaultCode::CredentialRejected:
      return "credential-rejected";
    case eki::connectivity::FaultCode::None:
    default:
      return "none";
  }
}

eki::reset::ResetReason resetReasonFromEsp(esp_reset_reason_t reason) {
  switch (reason) {
    case ESP_RST_POWERON:
      return eki::reset::ResetReason::PowerOn;
    case ESP_RST_EXT:
      return eki::reset::ResetReason::External;
    case ESP_RST_SW:
      return eki::reset::ResetReason::Software;
    case ESP_RST_PANIC:
      return eki::reset::ResetReason::Panic;
    case ESP_RST_INT_WDT:
      return eki::reset::ResetReason::InterruptWatchdog;
    case ESP_RST_TASK_WDT:
      return eki::reset::ResetReason::TaskWatchdog;
    case ESP_RST_WDT:
      return eki::reset::ResetReason::OtherWatchdog;
    case ESP_RST_DEEPSLEEP:
      return eki::reset::ResetReason::DeepSleep;
    case ESP_RST_BROWNOUT:
      return eki::reset::ResetReason::Brownout;
    case ESP_RST_SDIO:
      return eki::reset::ResetReason::Sdio;
#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 1, 0)
    case ESP_RST_USB:
      return eki::reset::ResetReason::Usb;
    case ESP_RST_JTAG:
      return eki::reset::ResetReason::Jtag;
    case ESP_RST_EFUSE:
      return eki::reset::ResetReason::Efuse;
    case ESP_RST_PWR_GLITCH:
      return eki::reset::ResetReason::PowerGlitch;
    case ESP_RST_CPU_LOCKUP:
      return eki::reset::ResetReason::CpuLockup;
#endif
    case ESP_RST_UNKNOWN:
    default:
      return eki::reset::ResetReason::Unknown;
  }
}

const char *motionStateName(MotionState state) {
  switch (state) {
    case MotionState::Moving:
      return "moving";
    case MotionState::Stopped:
      return "stopped";
    case MotionState::Uncertain:
    default:
      return "uncertain";
  }
}

MotionState motionStateFromTracker(const char *state) {
  return strcmp(state, "moving") == 0
    ? MotionState::Moving
    : MotionState::Stopped;
}

void notifyPublisher() {
  if (publisherTaskHandle != nullptr) xTaskNotifyGive(publisherTaskHandle);
}

void enqueueFix(TelemetryFix fix, bool receiverBacked = true) {
  portENTER_CRITICAL(&telemetryQueueMux);
  fix.sequence = telemetryQueue.push(fix);
  portEXIT_CRITICAL(&telemetryQueueMux);
  const uint32_t enqueuedAt = millis();
  // Release the network publisher before doing checkpoint encryption/I/O.
  notifyPublisher();
  EKI_TRACE_PRINTF("[TelemetryTrace] {\"version\":2,\"event\":\"device_capture\",\"seq\":%lu,\"sampledAtDeviceMs\":%lld,\"receiverBacked\":%s,\"receiverUtcMs\":%lld,\"receiverStartedAtMonotonicMs\":%lu,\"receiverAtMonotonicMs\":%lu,\"evaluationAtMonotonicMs\":%lu,\"enqueuedAtMonotonicMs\":%lu}\n",
    static_cast<unsigned long>(fix.sequence), static_cast<long long>(fix.timestamp),
    receiverBacked ? "true" : "false", static_cast<long long>(latestRmcReceiverUtcMs),
    static_cast<unsigned long>(latestRmcStartedAt), static_cast<unsigned long>(latestRmcAt),
    static_cast<unsigned long>(lastEvaluationAt), static_cast<unsigned long>(enqueuedAt));
  // Sole capture-task writer. Flash is outside the queue's critical section;
  // the GNSS RX buffer continues collecting during a bounded sector erase.
  if (checkpointReady && WiFi.getMode() != WIFI_MODE_NULL && (!checkpointWrittenThisBoot || elapsed(lastCheckpointAt) >= CHECKPOINT_INTERVAL_MS)) {
    const uint32_t started = millis();
    const bool committed = checkpointJournal.append(fix);
    lastCheckpointAt = millis();
    checkpointWrittenThisBoot = true;
    Serial.printf("[PowerCheckpoint] committed=%s seq=%lu writeMs=%lu\n", committed ? "true" : "false", static_cast<unsigned long>(fix.sequence), static_cast<unsigned long>(millis() - started));
  }
}

bool newestFreshFix(int64_t minimumTimestamp, TelemetryFix &fix, size_t &staleDrops) {
  portENTER_CRITICAL(&telemetryQueueMux);
  staleDrops = telemetryQueue.dropOlderThan(minimumTimestamp);
  const bool available = telemetryQueue.newest(fix);
  portEXIT_CRITICAL(&telemetryQueueMux);
  return available;
}

bool removeQueuedFix(uint32_t sequence) {
  portENTER_CRITICAL(&telemetryQueueMux);
  const bool removed = telemetryQueue.remove(sequence);
  portEXIT_CRITICAL(&telemetryQueueMux);
  return removed;
}

size_t acknowledgeQueuedFix(uint32_t sequence) {
  portENTER_CRITICAL(&telemetryQueueMux);
  const size_t removed = telemetryQueue.acknowledgeThrough(sequence);
  portEXIT_CRITICAL(&telemetryQueueMux);
  return removed;
}

TelemetryQueue::Stats telemetryQueueStats() {
  portENTER_CRITICAL(&telemetryQueueMux);
  const TelemetryQueue::Stats stats = telemetryQueue.stats();
  portEXIT_CRITICAL(&telemetryQueueMux);
  return stats;
}

void onGpsSerialError(hardwareSerial_error_t error) {
  portENTER_CRITICAL(&healthMetricsMux);
  if (error == UART_BUFFER_FULL_ERROR) {
    ++uartBufferOverflowCount;
  } else if (error == UART_FIFO_OVF_ERROR) {
    ++uartFifoOverflowCount;
  }
  portEXIT_CRITICAL(&healthMetricsMux);
}

void recordPublishResult(bool accepted) {
  portENTER_CRITICAL(&healthMetricsMux);
  if (accepted) {
    ++acceptedFixCount;
    lastAcceptedEvidenceAt = millis();
    acceptedEvidenceSeen = true;
  } else {
    ++rejectedFixCount;
  }
  portEXIT_CRITICAL(&healthMetricsMux);
}

void recordCapturedFix() {
  portENTER_CRITICAL(&healthMetricsMux);
  ++capturedFixCount;
  lastCapturedEvidenceAt = millis();
  captureEvidenceSeen = true;
  portEXIT_CRITICAL(&healthMetricsMux);
}

void recordPublishAttempt() {
  portENTER_CRITICAL(&healthMetricsMux);
  ++publishAttemptCount;
  portEXIT_CRITICAL(&healthMetricsMux);
}

void recordHttpsRetry() {
  portENTER_CRITICAL(&healthMetricsMux);
  ++scheduledHttpsRetryCount;
  portEXIT_CRITICAL(&healthMetricsMux);
}

HealthCounters healthCounters() {
  portENTER_CRITICAL(&healthMetricsMux);
  const HealthCounters counters = {
    uartBufferOverflowCount,
    uartFifoOverflowCount,
    acceptedFixCount,
    rejectedFixCount,
    nmeaChecksumFailureCount,
    capturedFixCount,
    publishAttemptCount,
    scheduledHttpsRetryCount,
    lastCapturedEvidenceAt,
    lastAcceptedEvidenceAt,
    captureEvidenceSeen,
    acceptedEvidenceSeen,
  };
  portEXIT_CRITICAL(&healthMetricsMux);
  return counters;
}

bool initializeRequestStrings() {
  const char *base = BACKEND_URL;
  size_t baseLength = std::strlen(base);
  while (baseLength > 0 && base[baseLength - 1] == '/') --baseLength;
  const int telemetryLength = std::snprintf(
    telemetryEndpoint,
    sizeof(telemetryEndpoint),
    "%.*s/api/devices/%s/telemetry",
    static_cast<int>(baseLength),
    base,
    DEVICE_ID
  );
  const int diagnosticsLength = std::snprintf(
    diagnosticsEndpoint,
    sizeof(diagnosticsEndpoint),
    "%.*s/api/devices/%s/diagnostics",
    static_cast<int>(baseLength),
    base,
    DEVICE_ID
  );
  const int firmwareLength = std::snprintf(
    firmwareEndpoint,
    sizeof(firmwareEndpoint),
    "%.*s/api/devices/%s/firmware?sequence=%u",
    static_cast<int>(baseLength),
    base,
    DEVICE_ID,
    static_cast<unsigned>(EKI_FIRMWARE_SEQUENCE)
  );
  const int warmupLength = std::snprintf(
    warmupEndpoint,
    sizeof(warmupEndpoint),
    "%.*s%s",
    static_cast<int>(baseLength),
    base,
    eki::warmup::PATH
  );
  const int authorizationLength = std::snprintf(
    authorizationHeader,
    sizeof(authorizationHeader),
    "Device %s",
    DEVICE_SECRET
  );
  return telemetryLength > 0 &&
         static_cast<size_t>(telemetryLength) < sizeof(telemetryEndpoint) &&
         diagnosticsLength > 0 &&
         static_cast<size_t>(diagnosticsLength) < sizeof(diagnosticsEndpoint) &&
         firmwareLength > 0 &&
         static_cast<size_t>(firmwareLength) < sizeof(firmwareEndpoint) &&
         warmupLength > 0 &&
         static_cast<size_t>(warmupLength) < sizeof(warmupEndpoint) &&
         authorizationLength > 0 &&
         static_cast<size_t>(authorizationLength) < sizeof(authorizationHeader);
}

uint32_t telemetryConfigurationTag() {
  uint32_t hash = 2166136261UL;
  const char *values[] = {DEVICE_ID, BACKEND_URL};
  for (const char *value : values) {
    while (*value != '\0') {
      hash ^= static_cast<uint8_t>(*value++);
      hash *= 16777619UL;
    }
    hash ^= 0xFF;
    hash *= 16777619UL;
  }
  return hash == 0 ? 1 : hash;
}

int64_t systemEpochMilliseconds() {
  timeval tv{};
  gettimeofday(&tv, nullptr);
  return static_cast<int64_t>(tv.tv_sec) * 1000 + tv.tv_usec / 1000;
}

int64_t epochMilliseconds() {
  const uint32_t now = millis();
  int64_t epochMs = 0;
  portENTER_CRITICAL(&clockCrossCheckMux);
  eki::clock::projectEpochMillisecondsFromReference(
    latestGnssReferenceValid,
    latestGnssEpochMs,
    latestGnssReferenceAt,
    now,
    GNSS_EPOCH_REFERENCE_MAX_AGE_MS,
    epochMs
  );
  portEXIT_CRITICAL(&clockCrossCheckMux);
  return epochMs >= eki::clock::TRUSTED_EPOCH_MIN_MS
    ? epochMs
    : systemEpochMilliseconds();
}

void expireGnssEpochReference(uint32_t now) {
  int64_t ignoredEpochMs = 0;
  portENTER_CRITICAL(&clockCrossCheckMux);
  eki::clock::projectEpochMillisecondsFromReference(
    latestGnssReferenceValid,
    latestGnssEpochMs,
    latestGnssReferenceAt,
    now,
    GNSS_EPOCH_REFERENCE_MAX_AGE_MS,
    ignoredEpochMs
  );
  portEXIT_CRITICAL(&clockCrossCheckMux);
}

bool clockIsSynchronized() {
  return !clockDisagreementActive && epochMilliseconds() >= eki::clock::TRUSTED_EPOCH_MIN_MS;
}

bool httpsRetryIsPending() {
  return httpsRetryDelayMs > 0 &&
         elapsed(lastHttpsFailureAt) < httpsRetryDelayMs;
}

bool parseEpochMillisecondsHeader(const String &value, int64_t &parsed) {
  if (value.length() < 13 || value.length() > 14) return false;
  int64_t result = 0;
  for (size_t index = 0; index < value.length(); ++index) {
    const char digit = value[index];
    if (digit < '0' || digit > '9') return false;
    result = result * 10 + static_cast<int64_t>(digit - '0');
  }
  if (result < eki::clock::TRUSTED_EPOCH_MIN_MS) return false;
  parsed = result;
  return true;
}

void scheduleHttpsRetry(uint32_t minimumDelayMs = 0, bool transportFailure = false) {
  // Per-device jitter prevents a recovering hotspot/backend from receiving a
  // synchronized retry wave from the whole fleet.
  httpsRetryDelayMs =
    httpsRetrySchedule.schedule(minimumDelayMs, transportFailure, esp_random());
  lastHttpsFailureAt = millis();
  recordHttpsRetry();
  Serial.printf(
    "[HTTPS] Retry %u scheduled in %lums (minimum %lums).\n",
    static_cast<unsigned>(httpsRetrySchedule.failures()),
    static_cast<unsigned long>(httpsRetryDelayMs),
    static_cast<unsigned long>(minimumDelayMs)
  );
}

void resetHttpsRetry() {
  httpsRetrySchedule.reset();
  httpsRetryDelayMs = 0;
}

void disciplineClockFromGnss() {
  if (
    !gps.date.isValid() ||
    !gps.time.isValid() ||
    gps.date.age() > GNSS_UTC_MAX_AGE_MS ||
    gps.time.age() > GNSS_UTC_MAX_AGE_MS
  ) {
    return;
  }

  const eki::clock::UtcDateTime utc = {
    gps.date.year(),
    gps.date.month(),
    gps.date.day(),
    gps.time.hour(),
    gps.time.minute(),
    gps.time.second(),
    gps.time.centisecond(),
  };
  int64_t gnssEpochMs = 0;
  if (!eki::clock::utcToEpochMilliseconds(utc, gnssEpochMs)) return;
  gnssEpochMs += gps.time.age();
  xSemaphoreTake(clockDisciplineMutex, portMAX_DELAY);
  const uint32_t observedAt = millis();
  const bool corroborated = gnssCorroboration.observe(gnssEpochMs, observedAt);
  int64_t peerEpochMs = 0;
  const bool peerFresh = ntpCandidateEpochMs >= eki::clock::TRUSTED_EPOCH_MIN_MS &&
    eki::clock::projectEpochMillisecondsIfFresh(ntpCandidateEpochMs, ntpCandidateAt,
      observedAt, eki::clock::PEER_REFERENCE_MAX_AGE_MS, peerEpochMs);
  if (!corroborated || !eki::clock::candidateSafe(systemEpochMilliseconds(), gnssEpochMs, peerFresh, peerEpochMs)) {
    if (corroborated) {
      clockDisagreementActive = true;
      Serial.println("[Clock] GNSS correction rejected; TLS/telemetry paused pending corroboration.");
    }
    xSemaphoreGive(clockDisciplineMutex);
    return;
  }
  clockDisagreementActive = false;

  // Keep a monotonic-time-anchored GNSS reference for sample times and the
  // asynchronous SNTP callback. TinyGPS++ age accounts for time since this
  // sentence arrived. Hold the reference through per-sentence latency jitter,
  // so the projected sample clock does not step back between capture and send.
  // The reference can therefore be up to an hour old; every corroborated RMC
  // still refreshes latestGnssCorroboratedAt for the SNTP cross-check.
  portENTER_CRITICAL(&clockCrossCheckMux);
  latestGnssCorroboratedAt = observedAt;
  int64_t projectedEpochMs = 0;
  const bool referenceFresh = latestGnssReferenceValid &&
    eki::clock::projectEpochMillisecondsIfFresh(latestGnssEpochMs, latestGnssReferenceAt,
      observedAt, GNSS_EPOCH_REFERENCE_MAX_AGE_MS, projectedEpochMs);
  if (eki::clock::shouldReplaceGnssReference(
      referenceFresh, projectedEpochMs, observedAt - latestGnssReferenceAt, gnssEpochMs)) {
    latestGnssEpochMs = gnssEpochMs;
    latestGnssReferenceAt = observedAt;
    latestGnssReferenceValid = true;
  }
  portEXIT_CRITICAL(&clockCrossCheckMux);

  const int64_t gnssEpochSeconds = gnssEpochMs / 1000;
  if (gnssEpochSeconds > static_cast<int64_t>(std::numeric_limits<time_t>::max())) {
    if (!timeRangeWarningLogged) {
      Serial.println(
        "[Clock] System time_t range exhausted; telemetry continues on the 64-bit GNSS clock. TLS depends on platform support."
      );
      timeRangeWarningLogged = true;
    }
    xSemaphoreGive(clockDisciplineMutex);
    return;
  }

  const int64_t systemEpochMs = systemEpochMilliseconds();
  if (!eki::clock::shouldApplyGnssClock(
    gnssClockApplied,
    elapsed(lastGnssClockAppliedAt),
    systemEpochMs,
    gnssEpochMs
  )) {
    xSemaphoreGive(clockDisciplineMutex);
    return;
  }

  timeval tv{};
  tv.tv_sec = static_cast<time_t>(gnssEpochSeconds);
  tv.tv_usec = static_cast<suseconds_t>((gnssEpochMs % 1000) * 1000);
  if (settimeofday(&tv, nullptr) != 0) {
    Serial.println("[Clock] GNSS UTC was valid but settimeofday failed.");
    xSemaphoreGive(clockDisciplineMutex);
    return;
  }
  const bool initialSynchronization = !gnssClockApplied;
  gnssClockApplied = true;
  lastGnssClockAppliedAt = millis();
  xSemaphoreGive(clockDisciplineMutex);
  if (!initialSynchronization) {
    Serial.printf(
      "[Clock] GNSS UTC corrected system clock by %lldms; NTP remains a cross-check.\n",
      static_cast<long long>(eki::clock::absoluteDifference(systemEpochMs, gnssEpochMs))
    );
  }
}

void configureStationRadio() {
  // This must be set before mode() initializes the driver; setting it later
  // leaves the Arduino Wi-Fi layer backed by flash for the current boot.
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  // The tracker is vehicle-powered. Disabling modem sleep avoids periodic
  // wake latency during short HTTPS telemetry bursts.
  WiFi.setSleep(false);
  WiFi.setScanMethod(WIFI_FAST_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
}

bool stationAssociated() {
  wifi_ap_record_t accessPoint{};
  return esp_wifi_sta_get_ap_info(&accessPoint) == ESP_OK;
}

bool stationLinkPresent() {
  // Arduino-ESP32's WL_CONNECTED is event-backed and can remain stale after
  // an AP disappears. The driver must still know the associated access point.
  return eki::connectivity::wifiLinkUsable(WiFi.status() == WL_CONNECTED, stationAssociated());
}

void attemptWifiConnection() {
  if (credentialFaultActive) return;
  getNetworkClient().stop();
  if (!wifiConfigured) {
    configureStationRadio();
    const wl_status_t status = WiFi.begin(WIFI_SSID, WIFI_PASS);
    wifiConfigured = true;
    Serial.printf("[WiFi] Initial station attempt, status=%d.\n", static_cast<int>(status));
    return;
  }
  // WiFi.reconnect() returns early if esp_wifi_disconnect() fails. WiFi.begin()
  // can also return early when its event-backed status is stale. Always issue
  // the connect operation, including after an already-disconnected result.
  const esp_err_t disconnectStatus = esp_wifi_disconnect();
  const esp_err_t connectStatus = esp_wifi_connect();
  Serial.printf("[WiFi] Station retry %u, disconnect=%d connect=%d.\n",
    static_cast<unsigned>(wifiRetrySupervisor.completedAttempts() + 1),
    static_cast<int>(disconnectStatus), static_cast<int>(connectStatus));
}

void updateConnectivityFault() {
  setDeviceFault(
    credentialFaultActive
      ? eki::connectivity::FaultCode::CredentialRejected
      : eki::connectivity::FaultCode::None
  );
}

[[noreturn]] void haltWithStatusLed(uint8_t pulseCount, bool feedWatchdog = false) {
  while (true) {
    if (feedWatchdog) esp_task_wdt_reset();
    digitalWrite(
      STATUS_LED_PIN,
      eki::connectivity::pulsePatternLedOn(pulseCount, millis()) ? HIGH : LOW
    );
    delay(25);
  }
}

void latchCredentialFault() {
  if (credentialFaultActive) return;
  credentialFaultActive = true;
  resetHttpsRetry();
  // Compile-time credentials can only be replaced by reflashing. Stop the
  // radio after a definitive rejection so the device cannot retry stale
  // credentials until corrected firmware is installed.
  WiFi.setAutoReconnect(false);
  const bool disconnected = WiFi.disconnect(true, false);
  const bool radioDisabled = WiFi.mode(WIFI_OFF);
  if (!disconnected || !radioDisabled || WiFi.getMode() != WIFI_MODE_NULL) {
    Serial.println("[Security] Station isolation reported a failure.");
  }
  updateConnectivityFault();
}

void serviceConnectivity() {
  const uint32_t now = millis();
  const bool connected = stationLinkPresent();
  if (!wifiStatusKnown || connected != lastWifiConnected) {
    wifiStatusKnown = true;
    lastWifiConnected = connected;
    Serial.printf(
      "[WiFi] %s.\n",
      connected ? "Connected" : "Not connected; waiting"
    );
  }
  wifiRetrySupervisor.observe(connected, now);
  if (!connected && !credentialFaultActive &&
      wifiRetrySupervisor.attemptDue(now, stationAssociated())) {
    attemptWifiConnection();
    wifiRetrySupervisor.recordAttempt(now);
  }
  updateConnectivityFault();
}

bool onConfiguredHotspot() {
  const IPAddress address = WiFi.gatewayIP();
  char gateway[16];
  std::snprintf(gateway, sizeof(gateway), "%u.%u.%u.%u", address[0], address[1], address[2], address[3]);
  return eki::hotspot::canReboot(HOTSPOT_ADMIN_PASSWORD, HOTSPOT_ADMIN_HOST, gateway);
}

// HTTPClient stops reading once a write is refused, so a reply cannot fill the heap.
class HotspotReply : public Stream {
 public:
  eki::hotspot::ReplyBuffer body;
  size_t write(uint8_t byte) override { return body.append(&byte, 1); }
  size_t write(const uint8_t *data, size_t size) override { return body.append(data, size); }
  int available() override { return 0; }
  int read() override { return -1; }
  int peek() override { return -1; }
  void flush() override {}
};

// Runs on the publisher task, whose watchdog allows 25 s: both requests together
// stay under half of that. Neither the password nor the session is logged.
bool postToHotspot(const char *body, size_t length, const char *session, HotspotReply &reply) {
  WiFiClient client;
  HTTPClient http;
  http.setReuse(false);
  http.setConnectTimeout(2000);
  http.setTimeout(3000);
  if (length == 0 || !http.begin(client, "http://" HOTSPOT_ADMIN_HOST "/api/json")) return false;
  http.addHeader("Content-Type", "application/json;charset=UTF-8");
  if (session != nullptr) http.addHeader("Authorization", session);
  const int status = http.POST(reinterpret_cast<uint8_t *>(const_cast<char *>(body)), length);
  esp_task_wdt_reset();
  if (status != HTTP_CODE_OK) return false;
  const bool read = session != nullptr || http.writeToStream(&reply) >= 0;
  http.end();
  esp_task_wdt_reset();
  return read;
}

bool rebootHotspot() {
  char body[eki::hotspot::REQUEST_CAPACITY];
  char session[eki::hotspot::SESSION_CAPACITY];
  HotspotReply reply;
  getNetworkClient().stop();
  size_t length = eki::hotspot::writeLogin(HOTSPOT_ADMIN_PASSWORD, body);
  const bool answered = postToHotspot(body, length, nullptr, reply);
  if (!answered || !eki::hotspot::readSession(reply.body.text(), session)) {
    Serial.printf("[Uplink] Hotspot admin login %s.\n", answered ? "was refused" : "did not answer");
    return false;
  }
  length = eki::hotspot::writeReboot(session, body);
  return postToHotspot(body, length, session, reply);
}

// Repairs what the tracker can repair while the hotspot has no internet.
void serviceUplink() {
  const uint32_t now = millis();
  const bool linkUp = stationLinkPresent();
  uplinkSupervisor.observeLink(linkUp, now, uplinkStats);
  if (credentialFaultActive) return;
  switch (uplinkSupervisor.dueAction(linkUp, now, uplinkStats, linkUp && onConfiguredHotspot())) {
    case eki::uplink::Action::RejoinWifi:
      uplinkSupervisor.recordRejoin(now, uplinkStats);
      Serial.printf("[Uplink] Wi-Fi is up but the backend is unreachable; rejoining Wi-Fi (rejoin %u).\n",
        static_cast<unsigned>(uplinkStats.wifiRejoins));
      attemptWifiConnection();
      break;
    case eki::uplink::Action::RebootHotspot:
      uplinkSupervisor.recordHotspotReboot(now, uplinkStats);
      Serial.println("[Uplink] The hotspot has Wi-Fi but no internet; rebooting it.");
      Serial.printf("[Uplink] Hotspot reboot %s.\n", rebootHotspot() ? "accepted" : "failed");
      break;
    case eki::uplink::Action::RestartDevice:
#if EKI_FLEET_BUILD
      // A reset before validation would roll a good candidate image back.
      if (otaValidationPending) return;
#endif
      uplinkStats.recordRestart();
      Serial.printf("[Uplink] No backend contact for %lu min; restarting (restart %u).\n",
        static_cast<unsigned long>(
          eki::uplink::restartDelayMs(uplinkStats.restartsSinceDelivery - 1) / 60000UL),
        static_cast<unsigned>(uplinkStats.uplinkRestarts));
      Serial.flush();
      ESP.restart();
      break;
    case eki::uplink::Action::None:
      break;
  }
}

void configureWatchdog() {
#if ESP_IDF_VERSION_MAJOR >= 5
  esp_task_wdt_config_t configuration{};
  configuration.timeout_ms = WATCHDOG_TIMEOUT_MS;
  configuration.idle_core_mask = (1U << portNUM_PROCESSORS) - 1U;
  configuration.trigger_panic = true;
  esp_err_t result = esp_task_wdt_init(&configuration);
  if (result == ESP_ERR_INVALID_STATE) {
    result = esp_task_wdt_reconfigure(&configuration);
  }
#else
  const esp_err_t result = esp_task_wdt_init(WATCHDOG_TIMEOUT_MS / 1000, true);
#endif
  const esp_err_t addResult = esp_task_wdt_add(nullptr);
  if (result != ESP_OK || addResult != ESP_OK) {
    Serial.printf(
      "[Watchdog] Setup failed (configure=%d, subscribe=%d).\n",
      result,
      addResult
    );
  }
}

void synchronizeClock() {
  if (
    ntpCrossCheckStarted &&
    elapsed(lastNtpCrossCheckAt) < (clockDisagreementActive ? 60000UL : NTP_CROSS_CHECK_INTERVAL_MS)
  ) return;
  lastNtpCrossCheckAt = millis();
  ntpCrossCheckStarted = true;
  configTime(0, 0, "pool.ntp.org", "time.google.com");
}

void onNtpTimeSynchronized(struct timeval *ntpTime) {
  const uint32_t now = millis();
  bool comparableToGnss = false;
  int64_t divergenceMs = 0;

  portENTER_CRITICAL(&clockCrossCheckMux);
  int64_t projectedGnssEpochMs = 0;
  // Compare with GNSS only while a corroborated RMC is recent, then project
  // the held reference, which may be much older, over its own lifetime.
  if (
    eki::clock::projectCorroboratedGnssEpochMs(
      latestGnssReferenceValid,
      latestGnssEpochMs,
      latestGnssReferenceAt,
      latestGnssCorroboratedAt,
      now,
      GNSS_UTC_MAX_AGE_MS * 2,
      GNSS_EPOCH_REFERENCE_MAX_AGE_MS,
      projectedGnssEpochMs
    )
  ) {
    const int64_t ntpEpochMs =
      static_cast<int64_t>(ntpTime->tv_sec) * 1000 + ntpTime->tv_usec / 1000;
    divergenceMs = ntpEpochMs - projectedGnssEpochMs;
    comparableToGnss = true;
  }
  pendingNtpDivergenceMs = divergenceMs;
  pendingNtpCrossCheckHasGnss = comparableToGnss;
  pendingNtpCrossCheck = true;
  portEXIT_CRITICAL(&clockCrossCheckMux);
}

void reportNtpCrossCheck() {
  bool pending = false;
  bool comparedWithGnss = false;
  int64_t divergenceMs = 0;
  portENTER_CRITICAL(&clockCrossCheckMux);
  pending = pendingNtpCrossCheck;
  if (pending) {
    comparedWithGnss = pendingNtpCrossCheckHasGnss;
    divergenceMs = pendingNtpDivergenceMs;
    pendingNtpCrossCheck = false;
  }
  portEXIT_CRITICAL(&clockCrossCheckMux);

  if (!pending) return;
  if (comparedWithGnss) {
    Serial.printf(
      "[Clock] NTP/GNSS divergence=%lldms; GNSS discipline remains authoritative.\n",
      static_cast<long long>(divergenceMs)
    );
  } else {
    Serial.println(
      "[Clock] NTP fallback synchronized system time; awaiting fresh GNSS UTC cross-check."
    );
  }
}

// Called by the strong override of IDF's weak sntp_sync_time below. The normal
// notification callback is too late: default SNTP has already set TLS time.
void applyNtpCandidate(struct timeval *candidate) {
  if (!clockDisciplineMutex || !candidate) return;
  xSemaphoreTake(clockDisciplineMutex, portMAX_DELAY);
  const uint32_t now = millis();
  const int64_t epoch = static_cast<int64_t>(candidate->tv_sec) * 1000 + candidate->tv_usec / 1000;
  int64_t peer = 0;
  const bool peerFresh = gnssCorroboration.count >= 3 &&
    eki::clock::projectEpochMillisecondsIfFresh(gnssCorroboration.epoch, gnssCorroboration.monotonic,
      now, GNSS_UTC_MAX_AGE_MS * 2, peer);
  if (epoch >= eki::clock::TRUSTED_EPOCH_MIN_MS && candidate->tv_usec >= 0 && candidate->tv_usec < 1000000) {
    ntpCandidateEpochMs = epoch;
    ntpCandidateAt = now;
  }
  const bool accepted = candidate->tv_usec >= 0 && candidate->tv_usec < 1000000 &&
    eki::clock::candidateSafe(systemEpochMilliseconds(), epoch, peerFresh, peer);
  if (accepted && settimeofday(candidate, nullptr) == 0) {
    clockDisagreementActive = false;
    sntp_set_sync_status(SNTP_SYNC_STATUS_COMPLETED);
    onNtpTimeSynchronized(candidate);
  } else {
    clockDisagreementActive = true;
    Serial.println("[Clock] NTP correction rejected before changing TLS time.");
  }
  xSemaphoreGive(clockDisciplineMutex);
}

#if EKI_FLEET_BUILD
bool decodeSha256(const char *hex, uint8_t output[32]) {
  if (!eki::update::sha256IsValid(hex)) return false;
  const auto nibble = [](char value) -> uint8_t {
    if (value >= '0' && value <= '9') return static_cast<uint8_t>(value - '0');
    if (value >= 'a' && value <= 'f') return static_cast<uint8_t>(value - 'a' + 10);
    return static_cast<uint8_t>(value - 'A' + 10);
  };
  for (size_t index = 0; index < 32; ++index) {
    output[index] = static_cast<uint8_t>(
      (nibble(hex[index * 2]) << 4) | nibble(hex[index * 2 + 1])
    );
  }
  return true;
}

void initializeOtaRollbackState() {
  const esp_partition_t *running = esp_ota_get_running_partition();
  esp_ota_img_states_t state = ESP_OTA_IMG_UNDEFINED;
  if (
    running != nullptr &&
    esp_ota_get_state_partition(running, &state) == ESP_OK &&
    state == ESP_OTA_IMG_PENDING_VERIFY
  ) {
    otaValidationPending = true;
    otaValidationStartedAt = millis();
    Serial.println(
      "[OTA] Candidate image pending backend health validation before it becomes permanent."
    );
  }
}

void markOtaValidAfterBackendAcceptance() {
  if (!otaValidationPending) return;
  if (esp_ota_mark_app_valid_cancel_rollback() != ESP_OK) {
    Serial.println("[OTA] Unable to confirm candidate image; preserving rollback state.");
    return;
  }
  otaValidationPending = false;
  Serial.println("[OTA] Candidate image validated by authenticated backend acceptance.");
}

void enforceOtaValidationDeadline() {
  if (
    !otaValidationPending ||
    elapsed(otaValidationStartedAt) < eki::update::ROLLBACK_VALIDATION_TIMEOUT_MS
  ) return;
  Serial.println("[OTA] Candidate failed backend validation; rolling back.");
  delay(50);
  esp_ota_mark_app_invalid_rollback_and_reboot();
  ESP.restart();
}

bool parseFirmwareManifest(HTTPClient &http, FirmwareManifest &manifest) {
  const int contentLength = http.getSize();
  if (contentLength <= 0 || contentLength > 1024) return false;
  JsonDocument document;
  const DeserializationError error = deserializeJson(document, http.getStream());
  if (error || document.overflowed()) return false;

  const char *version = document["version"] | "";
  const char *url = document["url"] | "";
  const char *sha256 = document["sha256"] | "";
  if (
    !document["sequence"].is<uint32_t>() ||
    !document["size"].is<size_t>()
  ) return false;
  const uint32_t sequence = document["sequence"].as<uint32_t>();
  const size_t size = document["size"].as<size_t>();
  if (!eki::update::manifestIsValid(
    version,
    sequence,
    url,
    sha256,
    size,
    EKI_FIRMWARE_SEQUENCE
  )) return false;

  std::strncpy(manifest.version, version, sizeof(manifest.version) - 1);
  std::strncpy(manifest.url, url, sizeof(manifest.url) - 1);
  std::strncpy(manifest.sha256, sha256, sizeof(manifest.sha256) - 1);
  manifest.version[sizeof(manifest.version) - 1] = '\0';
  manifest.url[sizeof(manifest.url) - 1] = '\0';
  manifest.sha256[sizeof(manifest.sha256) - 1] = '\0';
  manifest.sequence = sequence;
  manifest.size = size;
  return true;
}

bool installationLocallySafe() {
  portENTER_CRITICAL(&maintenanceSnapshotMux);
  const MaintenanceSnapshot snapshot = maintenanceSnapshot;
  portEXIT_CRITICAL(&maintenanceSnapshotMux);
  return !credentialFaultActive && !otaValidationPending && clockIsSynchronized() &&
    eki::update::installationSnapshotSafe(snapshot.valid, snapshot.stopped, snapshot.observedAt, millis());
}


bool reserveFirmwareMaintenance(bool acquire) {
  char endpoint[ENDPOINT_MAX_LENGTH]{};
  const char *query = strchr(firmwareEndpoint, '?');
  const size_t baseLength = query ? static_cast<size_t>(query - firmwareEndpoint) : strlen(firmwareEndpoint);
  const int length = snprintf(endpoint, sizeof(endpoint), "%.*s/installation", static_cast<int>(baseLength), firmwareEndpoint);
  if (length <= 0 || static_cast<size_t>(length) >= sizeof(endpoint)) return false;
  HTTPClient http;
  http.setConnectTimeout(eki::telemetry::MAINTENANCE_HTTP_TIMEOUT_MS);
  http.setTimeout(eki::telemetry::MAINTENANCE_HTTP_TIMEOUT_MS);
  if (!http.begin(maintenanceTlsClient, endpoint)) return false;
  http.addHeader("Authorization", authorizationHeader);
  http.addHeader("Content-Type", "application/json");
  const int status = http.POST(acquire ? "{\"action\":\"acquire\"}" : "{\"action\":\"release\"}");
  JsonDocument acknowledgment;
  const bool accepted = status == 200 && http.getSize() > 0 && http.getSize() <= 128 &&
    !deserializeJson(acknowledgment, http.getStream()) && acknowledgment["acknowledged"] == true;
  http.end();
  maintenanceTlsClient.stop();
  return accepted;
}

bool firmwareReservationMayBeHeld = false; // maintenance worker only

bool installSignedFirmware(const FirmwareManifest &manifest) {
  const esp_partition_t *candidatePartition = esp_ota_get_next_update_partition(nullptr);
  if (candidatePartition == nullptr || manifest.size > candidatePartition->size) {
    Serial.println("[OTA] No inactive application slot can accept this release.");
    return false;
  }
  HTTPClient http;
  http.setConnectTimeout(eki::telemetry::HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(15000);
  // The device credential is deliberately not attached to the artifact-host
  // request. Secure Boot authenticates the image; this digest binds the exact
  // immutable object selected by the authenticated backend manifest.
  if (!http.begin(firmwareTlsClient, manifest.url)) {
    Serial.println("[OTA] Unable to initialize signed-image download.");
    return false;
  }
  const int responseCode = http.GET();
  const int contentLength = http.getSize();
  if (
    responseCode != 200 ||
    contentLength <= 0 ||
    static_cast<size_t>(contentLength) != manifest.size
  ) {
    Serial.printf("[OTA] Signed-image response rejected (HTTP %d, size %d).\n", responseCode, contentLength);
    http.end();
    firmwareTlsClient.stop();
    return false;
  }
  if (!installationLocallySafe() || !Update.begin(manifest.size, U_FLASH)) {
    Serial.printf("[OTA] Inactive slot cannot accept image (error %u).\n", Update.getError());
    http.end();
    return false;
  }

  mbedtls_sha256_context hashContext;
  mbedtls_sha256_init(&hashContext);
  if (mbedtls_sha256_starts_ret(&hashContext, 0) != 0) {
    mbedtls_sha256_free(&hashContext);
    Update.abort();
    http.end();
    return false;
  }

  WiFiClient *stream = http.getStreamPtr();
  uint8_t buffer[2048];
  size_t received = 0;
  uint32_t lastProgressAt = millis();
  bool streamOk = true;
  while (received < manifest.size) {
    esp_task_wdt_reset();
    if (!installationLocallySafe()) { streamOk = false; break; }
    const size_t available = stream->available();
    if (available == 0) {
      if (!http.connected() || elapsed(lastProgressAt) >= 15000) {
        streamOk = false;
        break;
      }
      delay(1);
      continue;
    }
    const size_t requested = min(
      sizeof(buffer),
      min(available, manifest.size - received)
    );
    const int count = stream->readBytes(buffer, requested);
    if (count <= 0) {
      streamOk = false;
      break;
    }
    if (
      mbedtls_sha256_update_ret(&hashContext, buffer, count) != 0 ||
      Update.write(buffer, count) != static_cast<size_t>(count)
    ) {
      streamOk = false;
      break;
    }
    received += static_cast<size_t>(count);
    lastProgressAt = millis();
  }

  uint8_t actualDigest[32]{};
  const bool digestFinished =
    mbedtls_sha256_finish_ret(&hashContext, actualDigest) == 0;
  mbedtls_sha256_free(&hashContext);
  uint8_t expectedDigest[32]{};
  const bool digestMatches =
    digestFinished &&
    decodeSha256(manifest.sha256, expectedDigest) &&
    std::memcmp(actualDigest, expectedDigest, sizeof(actualDigest)) == 0;

  esp_app_desc_t candidateDescription{};
  uint32_t signedSequence = 0;
  const bool descriptorMatches =
    streamOk &&
    received == manifest.size &&
    esp_ota_get_partition_description(
      candidatePartition,
      &candidateDescription
    ) == ESP_OK &&
    std::strncmp(
      candidateDescription.version,
      manifest.version,
      sizeof(candidateDescription.version)
    ) == 0 &&
    eki::update::signedVersionSequence(
      candidateDescription.version,
      signedSequence
    ) &&
    signedSequence == manifest.sequence;

  if (!streamOk || received != manifest.size || !digestMatches || !descriptorMatches) {
    Serial.println(
      "[OTA] Image stream, digest, or signed version/sequence verification failed; inactive slot discarded."
    );
    Update.abort();
    http.end();
    firmwareTlsClient.stop();
    return false;
  }
  if (!installationLocallySafe() || !Update.end(false) || !Update.isFinished()) {
    Update.abort();
    Serial.printf("[OTA] Signed image was rejected (error %u).\n", Update.getError());
    http.end();
    return false;
  }
  http.end();
  firmwareReservationMayBeHeld = !reserveFirmwareMaintenance(false);
  Serial.printf(
    "[OTA] Installed signed candidate %s (sequence %u); rebooting into rollback validation.\n",
    manifest.version,
    static_cast<unsigned>(manifest.sequence)
  );
  delay(100);
  ESP.restart();
  return true;
}

void checkForSignedFirmware() {
  const TelemetryQueue::Stats queue = telemetryQueueStats();
  if (
    !stationLinkPresent() ||
    !eki::update::locallySafeToUpdate(
      credentialFaultActive,
      clockIsSynchronized(),
      queue.depth,
      true,
      installationLocallySafe(),
      otaValidationPending
    ) ||
    !eki::update::checkIsDue(
      millis(),
      firmwareCheckedBefore,
      lastFirmwareCheckAt,
      previousFirmwareCheckFailed
    )
  ) return;

  firmwareCheckedBefore = true;
  lastFirmwareCheckAt = millis();
  previousFirmwareCheckFailed = true;

  HTTPClient http;
  http.setConnectTimeout(eki::telemetry::MAINTENANCE_HTTP_TIMEOUT_MS);
  http.setTimeout(eki::telemetry::MAINTENANCE_HTTP_TIMEOUT_MS);
  if (!http.begin(maintenanceTlsClient, firmwareEndpoint)) {
    firmwareReleaseCheckFailed = true;
    Serial.println("[OTA] Unable to initialize authenticated release check.");
    return;
  }
  http.addHeader("Authorization", authorizationHeader);
  http.addHeader("Cache-Control", "no-store");
  const int responseCode = http.GET();
  if (responseCode == 401) {
    http.end();
    firmwareCredentialRejected = true;
    firmwareReleaseCheckFailed = true;
    Serial.println("[OTA] Credential fault latched during release check.");
    return;
  }
  if (responseCode == 204) {
    previousFirmwareCheckFailed = false;
    firmwareReleaseCheckFailed = false;
    http.end();
    return;
  }
  FirmwareManifest manifest{};
  if (responseCode != 200 || !parseFirmwareManifest(http, manifest)) {
    firmwareReleaseCheckFailed = true;
    Serial.printf("[OTA] Release manifest rejected (HTTP %d).\n", responseCode);
    http.end();
    maintenanceTlsClient.stop();
    return;
  }
  http.end();
  maintenanceTlsClient.stop();
  // The check itself succeeded; an install deferred for safety is not a fault.
  firmwareReleaseCheckFailed = false;
  if (!installationLocallySafe()) return;
  firmwareReservationMayBeHeld = true; // unknown response may still commit
  if (!reserveFirmwareMaintenance(true)) return;
  // Reservation is durable, shared with ride startup and intentionally has
  // no expiry while an installation can still be writing flash.
  if (installationLocallySafe()) {
    previousFirmwareCheckFailed = !installSignedFirmware(manifest);
    firmwareReleaseCheckFailed = previousFirmwareCheckFailed;
  }
  firmwareReservationMayBeHeld = !reserveFirmwareMaintenance(false);
}

void firmwareMaintenanceWorker(void *) {
  esp_task_wdt_add(nullptr);
  bool recoveredReservation = false;
  for (;;) {
    esp_task_wdt_reset();
    if (stationLinkPresent() && clockIsSynchronized()) {
      if (!recoveredReservation || firmwareReservationMayBeHeld) {
        recoveredReservation = reserveFirmwareMaintenance(false);
        firmwareReservationMayBeHeld = !recoveredReservation;
      }
      if (recoveredReservation) checkForSignedFirmware();
    }
    vTaskDelay(pdMS_TO_TICKS(1000));
  }
}
#endif

PublishResult publishFix(const TelemetryFix &fix) {
  if (
    !fix.valid ||
    !stationLinkPresent() ||
    !clockIsSynchronized()
  ) {
    return PublishResult::RetryLatest;
  }
  if (httpsRetryIsPending()) return PublishResult::RetryLatest;

  const int64_t deviceSentAt = epochMilliseconds();
  // The GNSS/NTP reference can change after dequeue. Recheck the exact clock
  // value carried in the payload; never clamp send time to invent ordering.
  if (!eki::telemetry::retryKeepsSampleFresh(
    fix.timestamp, deviceSentAt, 0, eki::telemetry::TELEMETRY_FRESHNESS_MARGIN_MS
  )) {
    Serial.println("[HTTPS] Dropping sample outside send-time clock/freshness bounds.");
    return PublishResult::Dropped;
  }
  const uint32_t jsonStartedAt = EKI_ENABLE_FLEET_TRACES ? micros() : 0;
  const uint32_t heapBeforeJson = EKI_ENABLE_FLEET_TRACES ? ESP.getFreeHeap() : 0;
  JsonDocument document;
  document["deviceSentAt"] = deviceSentAt;
  document["lat"] = fix.lat;
  document["lng"] = fix.lng;
  document["speed"] = fix.speed;
  document["heading"] = fix.heading;
  document["gpsHdop"] = fix.gpsHdop;
  document["motionState"] = motionStateName(fix.motionState);
  document["seq"] = fix.sequence;
  document["timestamp"] = fix.timestamp;

  char payload[512]{};
  const size_t payloadLength = eki::json::serializeCompletePayload(document, 9, payload, sizeof(payload));
  if (payloadLength == 0 || payloadLength >= sizeof(payload)) {
    Serial.println("[HTTPS] Refusing incomplete or oversized telemetry payload.");
    scheduleHttpsRetry(eki::telemetry::HTTPS_REJECTED_SAMPLE_RETRY_MS);
    return PublishResult::Dropped;
  }
  EKI_TRACE_PRINTF("[AllocationTiming] channel=telemetry jsonPrepareUs=%lu heapBefore=%lu heapAfter=%lu largestBlock=%lu stackHeadroomBytes=%lu\n",
    static_cast<unsigned long>(micros() - jsonStartedAt), static_cast<unsigned long>(heapBeforeJson),
    static_cast<unsigned long>(ESP.getFreeHeap()),
    static_cast<unsigned long>(heap_caps_get_largest_free_block(MALLOC_CAP_8BIT)),
    static_cast<unsigned long>(uxTaskGetStackHighWaterMark(nullptr)));

  recordPublishAttempt();
  /* keep one parser so its destructor cannot close the reusable socket. */
  static HTTPClient http;
  static bool configured = false;
  if (!configured) {
    http.setConnectTimeout(eki::telemetry::HTTP_CONNECT_TIMEOUT_MS);
    http.setReuse(true);
    http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
    const char *responseHeaders[] = {
      "Retry-After",
      "X-Eki-Server-Received-At",
      "X-Eki-Server-Responded-At",
      "Ngrok-Error-Code",
      "Content-Length",
      "Transfer-Encoding",
    };
    http.collectHeaders(responseHeaders, 6);
    configured = true;
  }
  WiFiClient &networkClient = getNetworkClient();
  if (!http.begin(networkClient, telemetryEndpoint)) {
    networkClient.stop();
    http.end();
    Serial.println("[HTTPS] Unable to initialize telemetry request.");
    scheduleHttpsRetry();
    return eki::telemetry::retryKeepsSampleFresh(
      fix.timestamp,
      epochMilliseconds(),
      httpsRetryDelayMs,
      eki::telemetry::TELEMETRY_FRESHNESS_MARGIN_MS
    ) ? PublishResult::RetryLatest : PublishResult::Dropped;
  }
  // Short on a warm link, longer for a backend instance that may be starting.
  http.setTimeout(static_cast<uint16_t>(eki::telemetry::httpRequestTimeoutMs(
    lastTelemetryResponseCode, httpsRetrySchedule.failures())));
  http.addHeader("Authorization", authorizationHeader);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Cache-Control", "no-store");
  /* guard reuse until httpclient commits the first request write. */
  guardNetworkClientReuse();

  const uint32_t startedAt = millis();
  const int responseCode = http.POST(
    reinterpret_cast<uint8_t *>(payload),
    payloadLength
  );
  const uint32_t httpDurationMs = elapsed(startedAt);
  const uint32_t headersReceivedAt = millis();
  const int64_t deviceReceivedAt = epochMilliseconds();
  int64_t serverReceivedAt = 0;
  int64_t serverRespondedAt = 0;
  const bool hasServerTiming =
    parseEpochMillisecondsHeader(
      http.header("X-Eki-Server-Received-At"),
      serverReceivedAt
    ) &&
    parseEpochMillisecondsHeader(
      http.header("X-Eki-Server-Responded-At"),
      serverRespondedAt
    ) &&
    serverRespondedAt >= serverReceivedAt;
  const unsigned int attempt =
    static_cast<unsigned int>(httpsRetrySchedule.failures()) + 1U;
  if (hasServerTiming) {
    EKI_TRACE_PRINTF(
      "[TelemetryTrace] {\"version\":1,\"event\":\"device_http\",\"deviceId\":\"%s\",\"seq\":%lu,\"motionState\":\"%s\",\"sampledAtDeviceMs\":%lld,\"deviceSentAtDeviceMs\":%lld,\"deviceReceivedAtDeviceMs\":%lld,\"serverReceivedAtMs\":%lld,\"serverRespondedAtMs\":%lld,\"httpDurationMs\":%lu,\"httpStatus\":%d,\"attempt\":%u}\n",
      DEVICE_ID,
      static_cast<unsigned long>(fix.sequence),
      motionStateName(fix.motionState),
      static_cast<long long>(fix.timestamp),
      static_cast<long long>(deviceSentAt),
      static_cast<long long>(deviceReceivedAt),
      static_cast<long long>(serverReceivedAt),
      static_cast<long long>(serverRespondedAt),
      static_cast<unsigned long>(httpDurationMs),
      responseCode,
      attempt
    );
  } else {
    EKI_TRACE_PRINTF(
      "[TelemetryTrace] {\"version\":1,\"event\":\"device_http\",\"deviceId\":\"%s\",\"seq\":%lu,\"motionState\":\"%s\",\"sampledAtDeviceMs\":%lld,\"deviceSentAtDeviceMs\":%lld,\"deviceReceivedAtDeviceMs\":%lld,\"serverReceivedAtMs\":null,\"serverRespondedAtMs\":null,\"httpDurationMs\":%lu,\"httpStatus\":%d,\"attempt\":%u}\n",
      DEVICE_ID,
      static_cast<unsigned long>(fix.sequence),
      motionStateName(fix.motionState),
      static_cast<long long>(fix.timestamp),
      static_cast<long long>(deviceSentAt),
      static_cast<long long>(deviceReceivedAt),
      static_cast<unsigned long>(httpDurationMs),
      responseCode,
      attempt
    );
  }
  const int policyResponseCode = eki::telemetry::classifyIngressResponse(
    responseCode, http.header("Ngrok-Error-Code").c_str());
  lastTelemetryResponseCode = responseCode;
  if (responseCode > 0) uplinkSupervisor.recordBackendAnswer(uplinkStats);
  else uplinkSupervisor.recordTransportFailure(millis());
  const eki::telemetry::HttpResponseAction action =
    eki::telemetry::httpResponseAction(policyResponseCode);
  const uint32_t retryAfterMs = responseCode == 429 || responseCode == 503
    ? eki::telemetry::retryAfterDelayMs(http.header("Retry-After").c_str())
    : 0;
  const int64_t sampleAgeAtResponseMs = deviceReceivedAt - fix.timestamp;
  const bool expiredInTransit =
    eki::telemetry::sampleExpiredInTransit(policyResponseCode, sampleAgeAtResponseMs);
  if (responseCode < 0) {
    Serial.printf(
      "[HTTPS] Transport failure %d (%s) in %lums (RSSI %d dBm). Check DNS, hostname, CA, clock, and backend reachability.\n",
      responseCode,
      httpTransportFailureName(responseCode),
      static_cast<unsigned long>(httpDurationMs),
      WiFi.RSSI()
    );
  } else if (action != eki::telemetry::HttpResponseAction::Accept) {
    Serial.printf(
      "[HTTPS] Telemetry %s (HTTP %d) in %lums (%u bytes, RSSI %d dBm)\n",
      action == eki::telemetry::HttpResponseAction::Accept
        ? "accepted"
        : action == eki::telemetry::HttpResponseAction::RetrySample
          ? "retryable"
          : action == eki::telemetry::HttpResponseAction::HaltCredentials
            ? "credential-fault"
            : "rejected",
      responseCode,
      static_cast<unsigned long>(httpDurationMs),
      payloadLength,
      WiFi.RSSI()
    );
    if (expiredInTransit) {
      Serial.printf(
        "[HTTPS] Sample expired in transit (%lldms old at the response); dropped without a retry pause.\n",
        static_cast<long long>(sampleAgeAtResponseMs)
      );
    } else if (responseCode == 400 || responseCode == 413 || responseCode == 422) {
      Serial.println("[HTTPS] Check the telemetry payload and GNSS/NTP-disciplined timestamps.");
    } else if (responseCode == 401) {
      Serial.println("[HTTPS] Credential fault latched; repair registry or secrets.h, then restart. Changed secrets.h requires reflashing.");
    } else if (responseCode == 403) {
      Serial.println("[HTTPS] Device assignment unavailable; retrying without disabling Wi-Fi.");
    } else if (policyResponseCode == 408 && responseCode != 408) {
      Serial.println("[HTTPS] Tunnel or upstream is temporarily offline; retrying the latest fix.");
    } else if (responseCode == 404) {
      Serial.println("[HTTPS] Check BACKEND_URL; the telemetry endpoint was not found.");
    } else if (responseCode == 429) {
      Serial.printf(
        "[HTTPS] Rate limited; server retry delay=%lus.\n",
        static_cast<unsigned long>(
          eki::telemetry::minimumHttpRetryDelayMs(responseCode, retryAfterMs) / 1000
        )
      );
    } else if (responseCode >= 500) {
      Serial.println("[HTTPS] Backend dependency is unavailable; retaining the latest fix.");
    }
  }
  /* consume the exact bounded body before retaining this connection. */
  const bool responseComplete =
    action == eki::telemetry::HttpResponseAction::Accept &&
    eki::http::consumeAcceptedResponse<HttpClock>(http, responseCode);
  const uint32_t drainCompletedAt = millis();
  EKI_TRACE_PRINTF("[TelemetryTrace] {\"version\":2,\"event\":\"device_http_complete\",\"seq\":%lu,\"sampledAtDeviceMs\":%lld,\"sendAtMonotonicMs\":%lu,\"headersAtMonotonicMs\":%lu,\"drainCompletedAtMonotonicMs\":%lu,\"attempt\":%u,\"responseComplete\":%s}\n",
    static_cast<unsigned long>(fix.sequence), static_cast<long long>(fix.timestamp),
    static_cast<unsigned long>(startedAt), static_cast<unsigned long>(headersReceivedAt),
    static_cast<unsigned long>(drainCompletedAt), attempt, responseComplete ? "true" : "false");
  if (!responseComplete) networkClient.stop();
  http.end();
  if (action != eki::telemetry::HttpResponseAction::Accept) {
    if (action == eki::telemetry::HttpResponseAction::HaltCredentials) {
      latchCredentialFault();
      return PublishResult::CredentialFault;
    }
    // The backend answered, so the link works. A retry delay here, even the
    // backoff after an outage's transport failures, would only hold back the
    // fresh fix queued behind this expired sample.
    if (expiredInTransit) return PublishResult::Dropped;
    scheduleHttpsRetry(
      eki::telemetry::minimumHttpRetryDelayMs(policyResponseCode, retryAfterMs),
      policyResponseCode <= 0 || policyResponseCode == 408
    );
    const bool retryableAndFresh =
      action == eki::telemetry::HttpResponseAction::RetrySample &&
      eki::telemetry::retryKeepsSampleFresh(
        fix.timestamp,
        epochMilliseconds(),
        httpsRetryDelayMs,
        eki::telemetry::TELEMETRY_FRESHNESS_MARGIN_MS
      );
    return retryableAndFresh ? PublishResult::RetryLatest : PublishResult::Dropped;
  }

  resetHttpsRetry();
#if EKI_FLEET_BUILD
  markOtaValidAfterBackendAcceptance();
#endif
  return PublishResult::Accepted;
}

// Issue #589 D4: the fault test that shortens the diagnostics interval.
bool diagnosticFaultActive() {
  const TelemetryQueue::Stats queue = telemetryQueueStats();
  portENTER_CRITICAL(&healthMetricsMux);
  const bool gnssAvailable = diagnosticGnssAvailable;
  const uint32_t noFixStartedAt = diagnosticNoFixStartedAt;
  portEXIT_CRITICAL(&healthMetricsMux);
  eki::telemetry::DiagnosticFaultInputs inputs{};
  inputs.lastTelemetryResponseCode = lastTelemetryResponseCode;
  inputs.credentialFaultLatched = credentialFaultActive;
  inputs.queueOverflowDrops = queue.overflowDrops;
  inputs.queueStaleDrops = queue.staleDrops;
  inputs.reportedQueueOverflowDrops = reportedQueueOverflowDrops;
  inputs.reportedQueueStaleDrops = reportedQueueStaleDrops;
  inputs.gnssFixAvailable = gnssAvailable;
  inputs.gnssNoFixMs = gnssAvailable ? 0 : elapsed(noFixStartedAt);
#if EKI_FLEET_BUILD
  inputs.firmwareCheckFailed = firmwareReleaseCheckFailed;
#endif
  return eki::telemetry::diagnosticFaultActive(inputs);
}

bool remoteDiagnosticIsDue() {
  if (remoteDiagnosticRetryDelayMs > 0) {
    return elapsed(remoteDiagnosticRetryStartedAt) >= remoteDiagnosticRetryDelayMs;
  }
  if (!remoteDiagnosticPublished) {
    return firstDiagnosticDelay.due(millis(), FIRST_REMOTE_DIAGNOSTIC_DELAY_MS);
  }
  const uint32_t sinceLastReport = elapsed(lastRemoteDiagnosticAt);
  // Neither interval has passed yet, so skip reading the fault inputs.
  if (sinceLastReport < eki::telemetry::REMOTE_DIAGNOSTIC_FAULT_INTERVAL_MS) return false;
  return eki::telemetry::periodicDiagnosticDue(sinceLastReport, diagnosticFaultActive());
}

void scheduleRemoteDiagnosticRetry() {
  if (consecutiveRemoteDiagnosticFailures < UINT8_MAX) {
    ++consecutiveRemoteDiagnosticFailures;
  }
  remoteDiagnosticRetryStartedAt = millis();
  remoteDiagnosticRetryDelayMs = eki::telemetry::diagnosticRetryDelayMs(
    consecutiveRemoteDiagnosticFailures,
    esp_random()
  );
}

void publishRemoteDiagnostic() {
  // Advance/latch the first deadline even while Wi-Fi or clock readiness blocks sending.
  const bool diagnosticDue = remoteDiagnosticIsDue();
  if (
    !stationLinkPresent() ||
    !clockIsSynchronized() ||
    credentialFaultActive ||
    diagnosticInFlight ||
    !diagnosticDue
  ) return;

  const TelemetryQueue::Stats queue = telemetryQueueStats();
  const HealthCounters counters = healthCounters();
  const eki::reset::ResetStats resets = resetStats;
  const eki::connectivity::FaultCode fault = currentDeviceFault();
  const uint32_t captureAgeMs = counters.captureSeen
    ? elapsed(counters.lastCapturedAt)
    : 0;
  const uint32_t acceptedAgeMs = counters.acceptedSeen
    ? elapsed(counters.lastAcceptedAt)
    : 0;
  const uint32_t retryAgeMs = elapsed(lastHttpsFailureAt);
  const uint32_t retryRemainingMs = httpsRetryDelayMs > retryAgeMs
    ? httpsRetryDelayMs - retryAgeMs
    : 0;
  // This serial evidence is intentionally kept out of the closed diagnostics
  // schema until the backend capacity work defines which fields to retain.
  // captureAgeMs describes an intentional heartbeat/GNSS gap; acceptedAgeMs,
  // queue depth and retryRemainingMs describe delivery state.
  Serial.printf(
    "[Telemetry] Evidence captures=%u attempts=%u retries=%u captureSeen=%d captureAgeMs=%lu acceptedSeen=%d acceptedAgeMs=%lu queue=%u retryRemainingMs=%lu.\n",
    static_cast<unsigned>(counters.capturedFixes),
    static_cast<unsigned>(counters.publishAttempts),
    static_cast<unsigned>(counters.scheduledHttpsRetries),
    counters.captureSeen ? 1 : 0,
    static_cast<unsigned long>(captureAgeMs),
    counters.acceptedSeen ? 1 : 0,
    static_cast<unsigned long>(acceptedAgeMs),
    static_cast<unsigned>(queue.depth),
    static_cast<unsigned long>(retryRemainingMs)
  );
  JsonDocument document;
  document["firmwareVersion"] = EKI_FIRMWARE_VERSION;
  document["uptimeMs"] = millis();
  document["freeHeapBytes"] = ESP.getFreeHeap();
  document["rssiDbm"] = WiFi.RSSI();
  document["queueDepth"] = queue.depth;
  document["queueHighWater"] = queue.highWaterMark;
  document["queueOverflowDrops"] = queue.overflowDrops;
  document["queueStaleDrops"] = queue.staleDrops;
  document["acceptedFixes"] = counters.acceptedFixes;
  document["rejectedFixes"] = counters.rejectedFixes;
  document["nmeaChecksumFailures"] = counters.nmeaChecksumFailures;
  document["uartBufferOverflows"] = counters.uartBufferOverflows;
  document["uartFifoOverflows"] = counters.uartFifoOverflows;
  document["resetTotal"] = resets.total();
  document["fault"] = faultCodeName(fault);
  document["flashEncryption"] = flashEncryptionActive;
  document["secureBoot"] = secureBootActive;
  document["timestamp"] = epochMilliseconds();
  portENTER_CRITICAL(&healthMetricsMux);
  const bool gnssAvailable = diagnosticGnssAvailable;
  const uint32_t noFixStartedAt = diagnosticNoFixStartedAt;
  portEXIT_CRITICAL(&healthMetricsMux);
  document["gnssFixAvailable"] = gnssAvailable;
  document["gnssNoFixMs"] = gnssAvailable ? 0 : elapsed(noFixStartedAt);
  document["lastTelemetryResponseCode"] = lastTelemetryResponseCode;
  if (!diagnosticsOutageFieldsRejected) {
    document["resetReason"] = eki::reset::resetReasonName(bootResetReason);
    document["wifiDownMs"] = uplinkStats.wifiDownMs;
    document["noInternetMs"] = uplinkStats.noInternetMs;
    document["wifiRejoins"] = uplinkStats.wifiRejoins;
    document["uplinkRestarts"] = uplinkStats.uplinkRestarts;
  }

  char payload[1024]{};
  const size_t payloadLength = eki::json::serializeCompletePayload(
    document, diagnosticsOutageFieldsRejected ? 21 : 26, payload, sizeof(payload));
  if (payloadLength == 0 || payloadLength >= sizeof(payload)) {
    Serial.println("[Diagnostics] Refusing incomplete or oversized health payload.");
    scheduleRemoteDiagnosticRetry();
    return;
  }
  Serial.printf("[FirmwareResources] minimumHeap=%lu largestBlock=%lu publisherStackHeadroomBytes=%lu\n",
    static_cast<unsigned long>(ESP.getMinFreeHeap()),
    static_cast<unsigned long>(heap_caps_get_largest_free_block(MALLOC_CAP_8BIT)),
    static_cast<unsigned long>(uxTaskGetStackHighWaterMark(publisherTaskHandle)));

  DiagnosticJob job{};
  memcpy(job.payload, payload, payloadLength);
  job.length = payloadLength;
  diagnosticInFlight = xQueueSend(diagnosticJobs, &job, 0) == pdTRUE;
  if (!diagnosticInFlight) {
    scheduleRemoteDiagnosticRetry();
    return;
  }
  inFlightQueueOverflowDrops = queue.overflowDrops;
  inFlightQueueStaleDrops = queue.staleDrops;
}

void collectDiagnosticResult() {
  DiagnosticResult result{};
  if (xQueueReceive(diagnosticResults, &result, 0) != pdTRUE) return;
  diagnosticInFlight = false;
  const int responseCode = result.status;
  if (responseCode > 0) uplinkSupervisor.recordBackendAnswer(uplinkStats);
  if (responseCode == 401) {
    latchCredentialFault();
    Serial.println("[Diagnostics] Credential fault latched; repair registry or secrets.h, then restart. Changed secrets.h requires reflashing.");
    return;
  }
  if (responseCode == 403) {
    remoteDiagnosticRetryStartedAt = millis();
    remoteDiagnosticRetryDelayMs = eki::telemetry::HTTPS_CONFIGURATION_RETRY_MS;
    Serial.println("[Diagnostics] Device assignment unavailable; retrying later.");
    return;
  }
  if (responseCode >= 200 && responseCode < 300) {
#if EKI_FLEET_BUILD
    markOtaValidAfterBackendAcceptance();
#endif
    remoteDiagnosticPublished = true;
    lastRemoteDiagnosticAt = millis();
    reportedQueueOverflowDrops = inFlightQueueOverflowDrops;
    reportedQueueStaleDrops = inFlightQueueStaleDrops;
    consecutiveRemoteDiagnosticFailures = 0;
    remoteDiagnosticRetryDelayMs = 0;
  } else {
    // Keep health reports working against a backend deployed before the outage
    // fields; the next boot tries them again.
    if (responseCode == 400) diagnosticsOutageFieldsRejected = true;
    Serial.printf(
      "[Diagnostics] Remote health failed (HTTP %d, %lums).\n",
      responseCode,
      static_cast<unsigned long>(result.durationMs)
    );
    scheduleRemoteDiagnosticRetry();
  }
}

// Issue #591 D4: one GET /live per boot starts a backend instance that scaled
// to zero before the first telemetry POST needs it. It runs on this worker's
// own connection, which it closes, so it never holds the publisher, the
// telemetry socket or the GNSS loop. No credential, no body, no retry; the
// result is only logged.
void sendBootWarmup(TimedSecureClient &secure, WiFiClient &plain) {
  const uint32_t startedAt = millis();
  HTTPClient http;
  http.setConnectTimeout(eki::warmup::CONNECT_TIMEOUT_MS);
  http.setTimeout(eki::warmup::RESPONSE_TIMEOUT_MS);
  http.setReuse(false);
  int status = -1;
  if (http.begin(
      eki::config::backendUrlUsesHttps(BACKEND_URL)
        ? static_cast<WiFiClient &>(secure) : plain, warmupEndpoint)) {
    http.addHeader("Cache-Control", "no-store");
    status = http.GET();
  }
  http.end();
  secure.stop();
  plain.stop();
  Serial.printf("[Warmup] GET /live -> %d in %lu ms\n", status,
    static_cast<unsigned long>(elapsed(startedAt)));
}

// Only immutable request snapshots cross this boundary. Credential faults,
// retry counters and OTA acceptance remain owned by the publisher task.
void diagnosticWorker(void *) {
  WiFiClient plain;
  TimedSecureClient secure("diagnostics");
  secure.setCACert(BACKEND_ROOT_CA);
  secure.setHandshakeTimeout(eki::telemetry::TLS_HANDSHAKE_TIMEOUT_SECONDS);
  eki::warmup::BootWarmup bootWarmup;
  for (;;) {
    if (bootWarmup.due(stationLinkPresent())) {
      bootWarmup.recordAttempt();
      sendBootWarmup(secure, plain);
    }
    DiagnosticJob job{};
    const TickType_t wait = bootWarmup.pending()
      ? pdMS_TO_TICKS(eki::warmup::LINK_POLL_INTERVAL_MS) : portMAX_DELAY;
    if (xQueueReceive(diagnosticJobs, &job, wait) != pdTRUE) continue;
    const uint32_t startedAt = millis();
    HTTPClient http;
    http.setConnectTimeout(eki::telemetry::MAINTENANCE_HTTP_TIMEOUT_MS);
    http.setTimeout(eki::telemetry::MAINTENANCE_HTTP_TIMEOUT_MS);
    int status = -1;
    if (stationLinkPresent() && http.begin(
        eki::config::backendUrlUsesHttps(BACKEND_URL)
          ? static_cast<WiFiClient &>(secure) : plain, diagnosticsEndpoint)) {
      http.addHeader("Authorization", authorizationHeader);
      http.addHeader("Content-Type", "application/json");
      http.addHeader("Cache-Control", "no-store");
      status = http.POST(reinterpret_cast<uint8_t *>(job.payload), job.length);
    }
    http.end();
    secure.stop();
    plain.stop();
    DiagnosticResult result{status, elapsed(startedAt)};
    xQueueOverwrite(diagnosticResults, &result);
    if (publisherTaskHandle != nullptr) xTaskNotifyGive(publisherTaskHandle);
  }
}

// Position, speed and course exactly as one RMC committed them. HDOP and the
// motion state are applied when the GGA of the same epoch completes the fix.
TelemetryFix snapshotRmcFields() {
  TelemetryFix fix{};
  if (!eki::telemetry::gnssFixFieldsAreFresh(
    gps.location.isValid(),
    gps.location.age(),
    false,
    0,
    gps.speed.isValid(),
    gps.speed.age(),
    gps.course.isValid(),
    gps.course.age()
  )) {
    // Reject mixed-epoch GNSS fields as one sample; publishing only the fresh
    // subset would misrepresent receiver quality and motion at this position.
    return fix;
  }

  fix.lat = gps.location.lat();
  fix.lng = gps.location.lng();
  if (!eki::telemetry::coordinatesAreValid(fix.lat, fix.lng)) return fix;
  const double rawSpeed = gps.speed.isValid() ? gps.speed.kmph() : 0.0;
  if (!eki::telemetry::speedIsPlausible(rawSpeed)) return fix;
  fix.speed = rawSpeed;
  fix.heading = gps.course.isValid()
    ? fmod(max(gps.course.deg(), 0.0), 360.0)
    : 0.0;
  fix.valid = true;
  return fix;
}

TelemetryFix latestRmcFix{};
// The newest RMC, waiting for the GGA that carries its epoch's HDOP
// (GnssEpochHdop in telemetry_policy.h). Loop-task owned, like latestRmcFix.
TelemetryFix pendingRmcFix{};
uint32_t pendingRmcAt = 0;
uint32_t pendingRmcStartedAt = 0;
int64_t pendingRmcReceiverUtcMs = 0;
eki::telemetry::GnssEpochHdop gnssEpochHdop;
eki::telemetry::CapturedEpoch capturedEpoch;

void completeRmcFix(bool hdopKnown, double hdop) {
  TelemetryFix fix = pendingRmcFix;
  if (fix.valid && hdopKnown && !eki::telemetry::gnssHdopIsAcceptable(hdop)) fix = TelemetryFix{};
  if (fix.valid) {
    fix.gpsHdop = hdopKnown ? hdop : 99.0;
    fix.motionState = motionStateFromTracker(motionTracker.update(fix.speed));
  }
  // GNSS quality and wall-clock readiness are separate signals.
  // evaluateTelemetry() waits for NTP before enqueueing, without misreporting
  // a healthy receiver as lost. currentFix() stamps the sample time.
  latestRmcFix = fix;
  latestRmcAt = pendingRmcAt;
  latestRmcStartedAt = pendingRmcStartedAt;
  latestRmcReceiverUtcMs = pendingRmcReceiverUtcMs;
  EKI_TRACE_PRINTF("[GnssTrace] epoch=%s valid=%d hdop=%.2f rmcToCompleteMs=%lu\n",
    hdopKnown ? "paired" : "unpaired", fix.valid ? 1 : 0, hdopKnown ? hdop : 99.0,
    static_cast<unsigned long>(elapsed(pendingRmcAt)));
}

TelemetryFix currentFix() {
  // Loop-task owned. Latch staleness while millis() is still in this cycle,
  // so a receiver that went silent cannot replay its last fix after rollover.
  eki::telemetry::latchFreshness(
    latestRmcFix.valid, latestRmcAt, millis(), GNSS_UTC_MAX_AGE_MS);
  TelemetryFix fix = latestRmcFix;
  // Stamp the receiver epoch, not this evaluation: the trusted device clock
  // projected back to the RMC's arrival. Raw receiver UTC is traced separately.
  fix.timestamp = eki::telemetry::receiverEpochTimestampMs(
    epochMilliseconds(), millis(), latestRmcAt);
  return fix;
}

void configureGnssMessages() {
  // Volatile current-port CFG-MSG settings. Keep position, UTC, speed,
  // course and HDOP while avoiding multi-constellation GSV UART congestion.
  for (uint8_t id = 0; id <= 5; ++id) {
    uint8_t packet[] = {0xb5, 0x62, 0x06, 0x01, 0x03, 0x00,
      0xf0, id, static_cast<uint8_t>(id == 0 || id == 4), 0, 0};
    for (size_t i = 2; i < 9; ++i) {
      packet[9] += packet[i];
      packet[10] += packet[9];
    }
    gpsSerial.write(packet, sizeof(packet));
  }
}

void processGpsByte(char byte) {
  // ACK/NAK frames are ten bytes; verify checksums before reporting them.
  static uint8_t ack[10]{};
  static size_t ackLength = 0;
  const uint8_t value = static_cast<uint8_t>(byte);
  if (ackLength == 0 && value == 0xb5) ack[ackLength++] = value;
  else if (ackLength != 0) {
    ack[ackLength++] = value;
    if (ackLength == sizeof(ack)) {
      uint8_t a = 0, b = 0;
      for (size_t i = 2; i < 8; ++i) { a += ack[i]; b += a; }
      if (ack[1] == 0x62 && ack[2] == 5 && ack[4] == 2 && ack[5] == 0 &&
          ack[6] == 6 && ack[7] == 1 && a == ack[8] && b == ack[9]) {
        Serial.printf("[GNSS] CFG-MSG %s\n", ack[3] == 1 ? "ACK" : "NAK");
      }
      ackLength = 0;
    }
  }
  static char sentence[128]{};
  static size_t length = 0;
  static uint32_t sentenceStartedAt = 0;
  if (byte == '$') { length = 0; sentenceStartedAt = millis(); }
  if (length + 1 < sizeof(sentence)) sentence[length++] = byte;
  sentence[length] = '\0';
  const bool committed = gps.encode(byte);
  if (!committed || length < 7) return;
  if (strncmp(sentence + 3, "GGA", 3) == 0) {
    // GGA carries the HDOP of its epoch; it completes the RMC of that epoch.
    if (gnssEpochHdop.observeGga(gps.time.value(), gps.hdop.isValid(), gps.hdop.hdop())) {
      completeRmcFix(gnssEpochHdop.ggaHdopValid, gnssEpochHdop.ggaHdop);
    }
    return;
  }
  if (strncmp(sentence + 3, "RMC", 3) != 0) return;
  const uint32_t receiverArrivedAt = millis();
  // TinyGPS++ commits all RMC fields only after a valid checksum. Snapshot
  // immediately, before a later GGA changes time/location independently.
  const char *timeEnd = strchr(sentence + 7, ',');
  if (timeEnd == nullptr || timeEnd[1] != 'A') {
    gnssEpochHdop.cancel();
    latestRmcFix.valid = false;
    return;
  }
  // The previous epoch's GGA never arrived: complete that fix without HDOP.
  if (gnssEpochHdop.rmcPending) {
    gnssEpochHdop.cancel();
    completeRmcFix(false, 99.0);
  }
  eki::clock::UtcDateTime receiverUtc{gps.date.year(), gps.date.month(), gps.date.day(),
    gps.time.hour(), gps.time.minute(), gps.time.second(), gps.time.centisecond()};
  pendingRmcReceiverUtcMs = 0;
  eki::clock::utcToEpochMilliseconds(receiverUtc, pendingRmcReceiverUtcMs);
  pendingRmcAt = receiverArrivedAt;
  pendingRmcStartedAt = sentenceStartedAt;
  disciplineClockFromGnss();
  pendingRmcFix = snapshotRmcFields();
  EKI_TRACE_PRINTF("[GnssTrace] utc=%lld system=%lld mono=%lu timeAge=%lu locationAge=%lu buffered=%d rmc=%.6s receiverUtc=%lld\n",
    static_cast<long long>(latestGnssEpochMs),
    static_cast<long long>(systemEpochMilliseconds()),
    static_cast<unsigned long>(pendingRmcAt),
    static_cast<unsigned long>(gps.time.age()),
    static_cast<unsigned long>(gps.location.age()), gpsSerial.available(), sentence,
    static_cast<long long>(pendingRmcReceiverUtcMs));
  if (gnssEpochHdop.observeRmc(gps.time.value(), receiverArrivedAt)) {
    completeRmcFix(gnssEpochHdop.ggaHdopValid, gnssEpochHdop.ggaHdop);
  }
}

bool shouldCapture(const TelemetryFix &fix) {
  // Travel is judged over the sample-time delta the backend will also see, so
  // a skipped receiver epoch carries its full 2 s of reachable travel.
  const uint32_t travelGapMs = capturedEpoch.travelGapMs(fix.timestamp);
  if (!eki::telemetry::locationTransitionIsPlausible(
    hasCapturedLocation,
    travelGapMs,
    fix.lat,
    fix.lng,
    lastCapturedLat,
    lastCapturedLng,
    fix.speed,
    lastCapturedSpeed,
    gps.hdop.isValid(),
    fix.gpsHdop,
    lastCapturedHdop <= eki::telemetry::GNSS_HDOP_MAX,
    lastCapturedHdop
  )) {
    const double jumpMeters = eki::telemetry::haversineMeters(
      lastCapturedLat,
      lastCapturedLng,
      fix.lat,
      fix.lng
    );
    // The reference itself may be the outlier, or the bus outran its reported
    // speed during an outage. Three coherent rejected fixes, each reachable
    // from the reference, re-anchor it. The RMC arrival time identifies the
    // fix, so a sentence evaluated twice is counted once.
    if (!reacquisitionCandidate.observeRejected(
      latestRmcAt,
      fix.lat,
      fix.lng,
      fix.speed,
      gps.hdop.isValid(),
      fix.gpsHdop,
      hasCapturedLocation,
      travelGapMs,
      lastCapturedLat,
      lastCapturedLng
    )) {
      Serial.printf(
        "[GNSS] Ignoring implausible position jump (%.2fm from last fix).\n",
        jumpMeters
      );
      return false;
    }
    Serial.printf(
      "[GNSS] Re-anchoring after %u coherent fixes (%.2fm from last fix).\n",
      static_cast<unsigned>(eki::telemetry::GNSS_REANCHOR_FIXES),
      jumpMeters
    );
  } else {
    reacquisitionCandidate.reset();
  }
  return eki::telemetry::shouldPublishFix(
    fix.valid,
    hasCapturedLocation,
    elapsed(lastCaptureAt),
    motionTracker.moving,
    motionStateName(fix.motionState),
    hasCapturedLocation ? motionStateName(lastCapturedMotionState) : nullptr,
    fix.lat,
    fix.lng,
    lastCapturedLat,
    lastCapturedLng,
    fix.speed,
    lastCapturedSpeed,
    fix.heading,
    lastCapturedHeading,
    elapsed(stopStartedAt)
  );
}

void rememberCapturedFix(const TelemetryFix &fix) {
  lastCapturedLat = fix.lat;
  lastCapturedLng = fix.lng;
  lastCapturedSpeed = fix.speed;
  lastCapturedHdop = fix.gpsHdop;
  lastCapturedHeading = fix.heading;
  // The stopped-bus settle window starts when the first stopped fix is captured,
  // not when the confirming reading is parsed (up to 1 s earlier), so the three
  // 1 Hz fixes that confirm arrival at the last stop are never cut short.
  // Also covers a stopped first fix after boot.
  if (fix.motionState == MotionState::Stopped &&
      (!hasCapturedLocation || lastCapturedMotionState != MotionState::Stopped)) {
    stopStartedAt = lastEvaluationAt;
  }
  lastCapturedMotionState = fix.motionState;
  // The heartbeat is evaluated against the start of this same cycle. Using
  // its completion time can make the next 1000ms tick look only 999ms old,
  // unintentionally halving a stationary bus's capture rate. RMC arrival
  // times jitter by a few ms, so they must not drive the heartbeat either.
  lastCaptureAt = lastEvaluationAt;
  capturedEpoch.remember(latestRmcAt, fix.timestamp);
  hasCapturedLocation = true;
  reacquisitionCandidate.reset();
  recordCapturedFix();
}

void evaluateTelemetry() {
  const TelemetryFix fix = currentFix();
  portENTER_CRITICAL(&healthMetricsMux);
  if (diagnosticGnssAvailable && !fix.valid) diagnosticNoFixStartedAt = millis();
  diagnosticGnssAvailable = fix.valid;
  portEXIT_CRITICAL(&healthMetricsMux);
  portENTER_CRITICAL(&maintenanceSnapshotMux);
  maintenanceSnapshot = {fix.valid, fix.motionState == MotionState::Stopped, millis()};
  portEXIT_CRITICAL(&maintenanceSnapshotMux);
  if (
    stationLinkPresent() &&
    (!gnssStatusKnown || fix.valid != lastGnssConnected)
  ) {
    gnssStatusKnown = true;
    lastGnssConnected = fix.valid;
    Serial.printf(
      "[GNSS] %s.\n",
      fix.valid ? "Connected" : "Not connected; waiting for valid fix"
    );
  }
  if (!fix.valid) {
    if (trustworthyGpsFixObserved && !gpsFixWasLost) {
      gpsFixWasLost = true;
      lossMessageQueued = false;
    }
    if (hasCapturedLocation && !lossMessageQueued && clockIsSynchronized()) {
      TelemetryFix uncertain{};
      uncertain.lat = lastCapturedLat;
      uncertain.lng = lastCapturedLng;
      uncertain.speed = 0;
      uncertain.heading = lastCapturedHeading;
      uncertain.gpsHdop = 99.0;
      uncertain.motionState = MotionState::Uncertain;
      // Queue the packet now, even while a newer RMC waits for its GGA. It is
      // then stamped just before that RMC, so a good pending epoch still
      // follows it in sample time.
      uncertain.timestamp = eki::telemetry::gnssLossTimestampMs(
        epochMilliseconds(), millis(), gnssEpochHdop.rmcPending, pendingRmcAt);
      uncertain.valid = true;
      enqueueFix(uncertain, false);
      lossMessageQueued = true;
    }
    return;
  }

  if (gpsFixWasLost) {
    gpsFixWasLost = false;
    lossMessageQueued = false;
  }
  trustworthyGpsFixObserved = true;

  if (!clockIsSynchronized()) return;
  // Capture each receiver epoch at most once. A lost or late RMC leaves the
  // captured one in place; sending it again would report 1 s of time and no
  // travel, and the next epoch would then carry 2 s of travel under 1 s.
  if (capturedEpoch.alreadyCaptured(latestRmcAt)) return;
  if (!shouldCapture(fix)) return;
  enqueueFix(fix);
  rememberCapturedFix(fix);
}

void publisherTask(void *) {
  const esp_err_t watchdogResult = esp_task_wdt_add(nullptr);
  if (watchdogResult != ESP_OK) {
    Serial.printf(
      "[Watchdog] Publisher subscription failed (%d).\n",
      watchdogResult
    );
  }

  for (;;) {
    esp_task_wdt_reset();
    serviceConnectivity();
    if (firmwareCredentialRejected.exchange(false)) latchCredentialFault();
    collectDiagnosticResult();
    serviceUplink();
    reportNtpCrossCheck();
#if EKI_FLEET_BUILD
    enforceOtaValidationDeadline();
#endif

    bool drainedSample = false;
    bool freshTelemetryQueued = false;
    if (stationLinkPresent()) {
      synchronizeClock();
      if (clockIsSynchronized()) {
        TelemetryFix fix{};
        size_t staleDrops = 0;
        const int64_t minimumTimestamp =
          epochMilliseconds() - eki::telemetry::TELEMETRY_FRESHNESS_MARGIN_MS;
        const bool hasFreshFix = newestFreshFix(
          minimumTimestamp,
          fix,
          staleDrops
        );
        if (staleDrops > 0) {
          Serial.printf(
            "[Telemetry] Dropped %u stale queued sample(s).\n",
            static_cast<unsigned>(staleDrops)
          );
        }
        if (hasFreshFix) {
          freshTelemetryQueued = true;
          if (!credentialFaultActive && !httpsRetryIsPending()) {
            const PublishResult result = publishFix(fix);
            if (result == PublishResult::Accepted) {
              acknowledgeQueuedFix(fix.sequence);
              recordPublishResult(true);
            } else if (result == PublishResult::Dropped) {
              removeQueuedFix(fix.sequence);
              recordPublishResult(false);
            } else if (result == PublishResult::CredentialFault) {
              recordPublishResult(false);
            }
            drainedSample = true;
          }
        }
      }
      // Diagnostics enqueue to a separate worker without waiting for HTTP.
      // Prefer sending queued fixes before preparing maintenance work, even
      // during retry backoff, so recovery always favors current telemetry.
      if (!drainedSample && !freshTelemetryQueued) {
        if (remoteDiagnosticIsDue()) {
          publishRemoteDiagnostic();
        }
      }
    }

    esp_task_wdt_reset();
    ulTaskNotifyTake(
      pdTRUE,
      pdMS_TO_TICKS(drainedSample ? 1 : PUBLISHER_IDLE_MS)
    );
  }
}

} // namespace

extern "C" void sntp_sync_time(struct timeval *candidate) {
  applyNtpCandidate(candidate);
}

void setup() {
  Serial.begin(115200);
  pinMode(STATUS_LED_PIN, OUTPUT);
  digitalWrite(STATUS_LED_PIN, LOW);
  const eki::config::ValidationError configurationError = eki::config::validate(
    WIFI_SSID,
    std::strlen(WIFI_SSID),
    WIFI_PASS,
    std::strlen(WIFI_PASS),
    DEVICE_ID,
    std::strlen(DEVICE_ID),
    DEVICE_SECRET,
    std::strlen(DEVICE_SECRET),
    BACKEND_URL,
    std::strlen(BACKEND_URL),
    BACKEND_ROOT_CA,
    std::strlen(BACKEND_ROOT_CA)
  );
  if (configurationError != eki::config::ValidationError::None) {
    Serial.printf(
      "[Boot] Invalid compile-time configuration field %s; halted.\n",
      eki::config::validationErrorName(configurationError)
    );
    haltWithStatusLed(2);
  }
  if (EKI_FLEET_BUILD && !eki::config::backendUrlUsesHttps(BACKEND_URL)) {
    Serial.println("[Security] Fleet firmware requires an HTTPS backend; halted.");
    haltWithStatusLed(4);
  }
  flashEncryptionActive = esp_flash_encryption_enabled();
  secureBootActive = esp_secure_boot_enabled();
  if (EKI_FLEET_BUILD && (!flashEncryptionActive || !secureBootActive)) {
    Serial.println(
      "[Security] Fleet firmware refuses to run until Flash Encryption and Secure Boot V2 are both verified."
    );
    haltWithStatusLed(4);
  }
#if EKI_FLEET_BUILD
  initializeOtaRollbackState();
#endif
  const uint32_t configurationTag = telemetryConfigurationTag();
  const esp_reset_reason_t espBootReason = esp_reset_reason();
  const eki::reset::ResetReason bootReason = resetReasonFromEsp(espBootReason);
  resetStats.initializeOrRecover(configurationTag);
  resetStats.record(bootReason);
  bootResetReason = bootReason;
  uplinkStats.initializeOrRecover(configurationTag);
  const size_t gpsRxBuffer = gpsSerial.setRxBufferSize(GPS_RX_BUFFER_BYTES);
  gpsSerial.begin(9600, SERIAL_8N1, 16, 17);
  gpsSerial.onReceiveError(onGpsSerialError);
  delay(500);
  configureGnssMessages();

  if (
    bootReason == eki::reset::ResetReason::Brownout ||
    bootReason == eki::reset::ResetReason::Panic ||
    bootReason == eki::reset::ResetReason::TaskWatchdog ||
    bootReason == eki::reset::ResetReason::InterruptWatchdog ||
    bootReason == eki::reset::ResetReason::OtherWatchdog
  ) {
    Serial.printf(
      "[Boot] Recovered from %s reset (%d); reset total=%u.\n",
      eki::reset::resetReasonName(bootReason),
      static_cast<int>(espBootReason),
      static_cast<unsigned>(resetStats.total())
    );
  }

  portENTER_CRITICAL(&telemetryQueueMux);
  const bool rtcRecovered = telemetryQueue.initializeOrRecover(configurationTag);
  portEXIT_CRITICAL(&telemetryQueueMux);
  checkpointReady = checkpointStorage.begin() && checkpointCodec.begin(DEVICE_SECRET, configurationTag);
  bool flashRecovered = false;
  if (checkpointReady) {
    checkpointJournal.initialize();
    checkpointReady = checkpointJournal.ready();
    TelemetryFix saved{};
    if (!rtcRecovered && checkpointJournal.newest(saved) &&
        saved.sequence != 0 && saved.timestamp > 0 &&
        std::isfinite(saved.lat) && saved.lat >= -90 && saved.lat <= 90 &&
        std::isfinite(saved.lng) && saved.lng >= -180 && saved.lng <= 180 &&
        eki::telemetry::speedIsPlausible(saved.speed) &&
        saved.motionState <= MotionState::Uncertain) {
      flashRecovered = telemetryQueue.restoreNewest(saved, configurationTag);
    }
  }
  Serial.printf("[PowerCheckpoint] ready=%s recovered=%s slots=%u intervalMs=%lu\n", checkpointReady ? "true" : "false", flashRecovered ? "true" : "false", static_cast<unsigned>(checkpointStorage.recordCount()), static_cast<unsigned long>(CHECKPOINT_INTERVAL_MS));
  if (gpsRxBuffer != GPS_RX_BUFFER_BYTES) {
    Serial.printf(
      "[GPS] RX buffer setup returned %u bytes; expected %u.\n",
      static_cast<unsigned>(gpsRxBuffer),
      static_cast<unsigned>(GPS_RX_BUFFER_BYTES)
    );
  }

  if (eki::config::backendUrlUsesHttps(BACKEND_URL)) {
    tlsClient.setCACert(BACKEND_ROOT_CA);
    tlsClient.setHandshakeTimeout(eki::telemetry::TLS_HANDSHAKE_TIMEOUT_SECONDS);
    maintenanceTlsClient.setCACert(BACKEND_ROOT_CA);
    maintenanceTlsClient.setHandshakeTimeout(eki::telemetry::TLS_HANDSHAKE_TIMEOUT_SECONDS);
#if EKI_FLEET_BUILD
    firmwareTlsClient.setCACert(BACKEND_ROOT_CA);
    firmwareTlsClient.setHandshakeTimeout(eki::telemetry::TLS_HANDSHAKE_TIMEOUT_SECONDS);
#endif
  }
  if (!initializeRequestStrings()) {
    Serial.println("[Boot] Compile-time request configuration is too long; halted.");
    haltWithStatusLed(2);
  }
  clockDisciplineMutex = xSemaphoreCreateMutex();
  if (!clockDisciplineMutex) haltWithStatusLed(2);
  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t) {
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED || event == ARDUINO_EVENT_WIFI_STA_GOT_IP) dnsResolver.networkChanged();
  });
  configureWatchdog();
#if EKI_FLEET_BUILD
  if (xTaskCreatePinnedToCore(firmwareMaintenanceWorker, "firmware-maintenance", 12288,
      nullptr, PUBLISHER_TASK_PRIORITY, nullptr, 0) != pdPASS) {
    Serial.println("[Boot] Unable to start firmware maintenance.");
    haltWithStatusLed(2, true);
  }
#endif
  diagnosticJobs = xQueueCreate(1, sizeof(DiagnosticJob));
  diagnosticResults = xQueueCreate(1, sizeof(DiagnosticResult));
  if (diagnosticJobs == nullptr || diagnosticResults == nullptr ||
      xTaskCreatePinnedToCore(diagnosticWorker, "diagnostic-http", 12288,
        nullptr, PUBLISHER_TASK_PRIORITY, nullptr, 0) != pdPASS) {
    Serial.println("[Boot] Unable to start diagnostic transport.");
    haltWithStatusLed(2, true);
  }
  const BaseType_t taskResult = xTaskCreatePinnedToCore(
    publisherTask,
    "telemetry-publisher",
    PUBLISHER_TASK_STACK_BYTES,
    nullptr,
    PUBLISHER_TASK_PRIORITY,
    &publisherTaskHandle,
    0
  );
  if (taskResult != pdPASS) {
    Serial.println("[Boot] Unable to start telemetry publisher task.");
    haltWithStatusLed(2, true);
  }
}

void loop() {
  esp_task_wdt_reset();
  while (gpsSerial.available() > 0) processGpsByte(static_cast<char>(gpsSerial.read()));
  // A GGA that never arrives must not hold the newest RMC fix back.
  if (gnssEpochHdop.expire(millis())) completeRmcFix(false, 99.0);

  if (elapsed(lastEvaluationAt) >= eki::telemetry::TELEMETRY_EVALUATION_INTERVAL_MS) {
    lastEvaluationAt = millis();
    // Expire stale monotonic references while the 32-bit counter is still in
    // its current cycle, so rollover cannot make an old reference look fresh.
    expireGnssEpochReference(lastEvaluationAt);
    // TinyGPSPlus belongs exclusively to this loop task. Only the protected
    // scalar snapshot crosses to the publisher task for diagnostics.
    portENTER_CRITICAL(&healthMetricsMux);
    nmeaChecksumFailureCount = gps.failedChecksum();
    portEXIT_CRITICAL(&healthMetricsMux);
    evaluateTelemetry();
  }

  updateStatusLed();
  delay(5);
}
