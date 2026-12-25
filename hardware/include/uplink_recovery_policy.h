#pragma once

#include <algorithm>
#include <cstdint>

namespace eki {
namespace uplink {

// On 18 and 21 Dec 2026 the hotspot kept its Wi-Fi up without mobile data for
// over an hour. WifiRetrySupervisor saw a healthy link, so nothing was retried
// except the request itself. This policy notices that state, repairs what the
// tracker can repair, and counts it apart from lost Wi-Fi and lost power.

// Longer than any stall that recovered by itself on 14 Dec 2026 (63 s).
constexpr uint32_t REJOIN_AFTER_MS = 2UL * 60 * 1000;
constexpr uint32_t REJOIN_INTERVAL_MS = 3UL * 60 * 1000;
// The hotspot itself can be stuck: its Wi-Fi works, its mobile data does not.
// Rebooting it takes one to two minutes, so it comes well before the restart.
constexpr uint32_t HOTSPOT_REBOOT_AFTER_MS = 5UL * 60 * 1000;
constexpr uint32_t HOTSPOT_REBOOT_MAX_MS = 40UL * 60 * 1000;
// A restart clears stuck DNS, TLS, DHCP and radio state. The queue and these
// counters survive it in RTC memory, and the GNSS receiver stays powered.
constexpr uint32_t RESTART_AFTER_MS = 12UL * 60 * 1000;
constexpr uint32_t RESTART_MAX_MS = 60UL * 60 * 1000;
// A restart also restarts the wait, so an equal limit would end the reboots.
static_assert(HOTSPOT_REBOOT_MAX_MS < RESTART_MAX_MS, "The hotspot reboot must come before the restart.");
// Without a GNSS fix nothing is sent, so an old failure proves nothing.
constexpr uint32_t EVIDENCE_MAX_AGE_MS = 60UL * 1000;
// The publisher watchdog resets the board after 25 s without a pass.
constexpr uint32_t MAX_OBSERVATION_STEP_MS = 30UL * 1000;

inline uint32_t restartDelayMs(uint16_t restartsSinceDelivery) {
  const uint16_t exponent = std::min<uint16_t>(restartsSinceDelivery, 3);
  return std::min<uint32_t>(RESTART_AFTER_MS << exponent, RESTART_MAX_MS);
}

/** Doubles per unhelpful reboot: without coverage, a reboot only costs time. */
inline uint32_t hotspotRebootDelayMs(uint16_t rebootsSinceDelivery) {
  const uint16_t exponent = std::min<uint16_t>(rebootsSinceDelivery, 3);
  return std::min<uint32_t>(HOTSPOT_REBOOT_AFTER_MS << exponent, HOTSPOT_REBOOT_MAX_MS);
}

/** Outage totals since the last power-on, safe for RTC no-init storage. */
struct UplinkStats {
  uint32_t magic;
  uint32_t configurationTag;
  uint32_t checksum;
  uint32_t wifiDownMs;
  uint32_t noInternetMs;
  uint16_t wifiRejoins;
  uint16_t uplinkRestarts;
  uint16_t restartsSinceDelivery;
  uint16_t hotspotRebootsSinceDelivery;

  static constexpr uint32_t expectedMagic() { return 0x55504C32u; }  // "UPL2"

  bool initializeOrRecover(uint32_t tag) {
    if (magic == expectedMagic() && configurationTag == tag &&
        checksum == calculatedChecksum()) {
      return true;
    }
    magic = expectedMagic();
    configurationTag = tag;
    wifiDownMs = 0;
    noInternetMs = 0;
    wifiRejoins = 0;
    uplinkRestarts = 0;
    restartsSinceDelivery = 0;
    hotspotRebootsSinceDelivery = 0;
    seal();
    return false;
  }

  void addWifiDown(uint32_t ms) { wifiDownMs = saturatingAdd(wifiDownMs, ms); seal(); }
  void addNoInternet(uint32_t ms) { noInternetMs = saturatingAdd(noInternetMs, ms); seal(); }
  void recordRejoin() { increment(wifiRejoins); seal(); }
  void recordRestart() { increment(uplinkRestarts); increment(restartsSinceDelivery); seal(); }
  void recordHotspotReboot() { increment(hotspotRebootsSinceDelivery); seal(); }
  void recordDelivery() {
    if (restartsSinceDelivery == 0 && hotspotRebootsSinceDelivery == 0) return;
    restartsSinceDelivery = 0;
    hotspotRebootsSinceDelivery = 0;
    seal();
  }

 private:
  static uint32_t saturatingAdd(uint32_t value, uint32_t added) {
    return value > UINT32_MAX - added ? UINT32_MAX : value + added;
  }
  static void increment(uint16_t &value) { if (value < UINT16_MAX) ++value; }
  static uint32_t mix(uint32_t hash, uint32_t value) {
    for (uint8_t shift = 0; shift < 32; shift += 8) {
      hash ^= (value >> shift) & 0xFFu;
      hash *= 16777619u;
    }
    return hash;
  }
  uint32_t calculatedChecksum() const {
    uint32_t hash = mix(2166136261u, magic);
    hash = mix(hash, configurationTag);
    hash = mix(hash, wifiDownMs);
    hash = mix(hash, noInternetMs);
    hash = mix(hash, wifiRejoins);
    hash = mix(hash, uplinkRestarts);
    hash = mix(hash, restartsSinceDelivery);
    return mix(hash, hotspotRebootsSinceDelivery);
  }
  void seal() { checksum = calculatedChecksum(); }
};

enum class Action : uint8_t { None, RejoinWifi, RebootHotspot, RestartDevice };

/**
 * Publisher-task owned. An outage starts when the station link drops or a
 * request gets no HTTP status, and ends at any HTTP status: even a 503 proves
 * that the path to the backend works.
 */
class UplinkSupervisor {
 public:
  void observeLink(bool linkUp, uint32_t nowMs, UplinkStats &stats) {
    const uint32_t step = observed_ ? nowMs - lastObservedAt_ : 0;
    if (step > 0 && step <= MAX_OBSERVATION_STEP_MS) {
      if (!linkUp) stats.addWifiDown(step);
      else if (failureIsFresh(nowMs)) stats.addNoInternet(step);
    }
    observed_ = true;
    lastObservedAt_ = nowMs;
    if (!linkUp) {
      openOutage(nowMs);
      // A new association starts a new "Wi-Fi up, no internet" clock.
      failing_ = false;
    }
  }

  void recordTransportFailure(uint32_t nowMs) {
    // Nothing was sent since a stale failure, so it cannot date this outage.
    if (failing_ && !failureIsFresh(nowMs)) outage_ = failing_ = false;
    openOutage(nowMs);
    if (!failing_) {
      failing_ = true;
      failingSince_ = nowMs;
    }
    lastFailureAt_ = nowMs;
  }

  void recordBackendAnswer(UplinkStats &stats) {
    outage_ = false;
    failing_ = false;
    rejoined_ = false;
    hotspotRebooted_ = false;
    stats.recordDelivery();
  }

  /** `canRebootHotspot`: this Wi-Fi is the hotspot whose admin login is configured. */
  Action dueAction(bool linkUp, uint32_t nowMs, const UplinkStats &stats,
                   bool canRebootHotspot = false) const {
    if (!outage_ || (linkUp && !failureIsFresh(nowMs))) return Action::None;
    // A link that just came back gets the same time to find internet first.
    if (linkUp && nowMs - failingSince_ < REJOIN_AFTER_MS) return Action::None;
    if (nowMs - outageStartedAt_ >= restartDelayMs(stats.restartsSinceDelivery)) {
      return Action::RestartDevice;
    }
    if (!linkUp) return Action::None;
    const uint32_t waitingSince = hotspotRebooted_ ? lastHotspotRebootAt_ : outageStartedAt_;
    if (canRebootHotspot &&
        nowMs - waitingSince >= hotspotRebootDelayMs(stats.hotspotRebootsSinceDelivery)) {
      return Action::RebootHotspot;
    }
    return !rejoined_ || nowMs - lastRejoinAt_ >= REJOIN_INTERVAL_MS
      ? Action::RejoinWifi : Action::None;
  }

  void recordRejoin(uint32_t nowMs, UplinkStats &stats) {
    rejoined_ = true;
    lastRejoinAt_ = nowMs;
    stats.recordRejoin();
  }

  /** Counts the attempt, so a hotspot that refuses the command backs off too. */
  void recordHotspotReboot(uint32_t nowMs, UplinkStats &stats) {
    hotspotRebooted_ = true;
    lastHotspotRebootAt_ = nowMs;
    stats.recordHotspotReboot();
  }

 private:
  bool failureIsFresh(uint32_t nowMs) const {
    return failing_ && nowMs - lastFailureAt_ <= EVIDENCE_MAX_AGE_MS;
  }
  void openOutage(uint32_t nowMs) {
    if (outage_) return;
    outage_ = true;
    outageStartedAt_ = nowMs;
  }

  bool observed_ = false;
  bool outage_ = false;
  bool failing_ = false;
  bool rejoined_ = false;
  bool hotspotRebooted_ = false;
  uint32_t lastObservedAt_ = 0;
  uint32_t outageStartedAt_ = 0;
  uint32_t failingSince_ = 0;
  uint32_t lastFailureAt_ = 0;
  uint32_t lastRejoinAt_ = 0;
  uint32_t lastHotspotRebootAt_ = 0;
};

}  // namespace uplink
}  // namespace eki
