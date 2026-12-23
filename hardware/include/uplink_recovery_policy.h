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
// A restart clears stuck DNS, TLS, DHCP and radio state. The queue and these
// counters survive it in RTC memory, and the GNSS receiver stays powered.
constexpr uint32_t RESTART_AFTER_MS = 12UL * 60 * 1000;
constexpr uint32_t RESTART_MAX_MS = 60UL * 60 * 1000;
// On 23 Dec 2026 the dongle was reported to sometimes serve a phone but not
// the tracker until it was unplugged and replugged. With a switch on its 5 V
// supply the tracker does that itself, even when it cannot reach the dongle.
// The delay doubles so that a place without coverage is not cycled all day.
constexpr uint32_t POWER_CYCLE_AFTER_MS = 3UL * 60 * 1000;
constexpr uint32_t POWER_CYCLE_MAX_MS = 30UL * 60 * 1000;
constexpr uint32_t POWER_OFF_MS = 10UL * 1000;
// Health reports can be 30 minutes apart, so an outage may still look open long
// after the path recovered. A brief drop must not cut the power.
constexpr uint32_t POWER_CYCLE_MIN_LINK_DOWN_MS = 60UL * 1000;
// Without a GNSS fix nothing is sent, so an old failure proves nothing.
constexpr uint32_t EVIDENCE_MAX_AGE_MS = 60UL * 1000;
// The publisher watchdog resets the board after 25 s without a pass.
constexpr uint32_t MAX_OBSERVATION_STEP_MS = 30UL * 1000;

inline uint32_t restartDelayMs(uint16_t restartsSinceDelivery) {
  const uint16_t exponent = std::min<uint16_t>(restartsSinceDelivery, 3);
  return std::min<uint32_t>(RESTART_AFTER_MS << exponent, RESTART_MAX_MS);
}

// High cuts the power. Boot-strapping pins, pins that pulse at boot and pins
// this tracker already uses are refused. -1 means no switch is fitted.
constexpr bool powerSwitchPinAllowed(int pin) {
  return pin == -1 || pin == 13 || pin == 18 || pin == 19 || (pin >= 21 && pin <= 23) ||
    (pin >= 25 && pin <= 27) || pin == 32 || pin == 33;
}

inline uint32_t powerCycleDelayMs(uint16_t cyclesSinceDelivery) {
  const uint16_t exponent = std::min<uint16_t>(cyclesSinceDelivery, 4);
  return std::min<uint32_t>(POWER_CYCLE_AFTER_MS << exponent, POWER_CYCLE_MAX_MS);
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
  uint16_t powerCycles;
  uint16_t powerCyclesSinceDelivery;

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
    powerCycles = 0;
    powerCyclesSinceDelivery = 0;
    seal();
    return false;
  }

  void addWifiDown(uint32_t ms) { wifiDownMs = saturatingAdd(wifiDownMs, ms); seal(); }
  void addNoInternet(uint32_t ms) { noInternetMs = saturatingAdd(noInternetMs, ms); seal(); }
  void recordRejoin() { increment(wifiRejoins); seal(); }
  void recordRestart() { increment(uplinkRestarts); increment(restartsSinceDelivery); seal(); }
  void recordPowerCycle() { increment(powerCycles); increment(powerCyclesSinceDelivery); seal(); }
  void recordDelivery() {
    if (restartsSinceDelivery == 0 && powerCyclesSinceDelivery == 0) return;
    restartsSinceDelivery = 0;
    powerCyclesSinceDelivery = 0;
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
    hash = mix(hash, powerCycles);
    return mix(hash, powerCyclesSinceDelivery);
  }
  void seal() { checksum = calculatedChecksum(); }
};

enum class Action : uint8_t { None, RejoinWifi, RestartDevice, CutPower, RestorePower };

/**
 * Publisher-task owned. An outage starts when the station link drops or a
 * request gets no HTTP status, and ends at any HTTP status: even a 503 proves
 * that the path to the backend works.
 */
class UplinkSupervisor {
 public:
  /** Call once when a switch on the dongle's supply is fitted. */
  void usePowerSwitch() { powerSwitch_ = true; }

  void observeLink(bool linkUp, uint32_t nowMs, UplinkStats &stats) {
    const uint32_t step = observed_ ? nowMs - lastObservedAt_ : 0;
    if (step > 0 && step <= MAX_OBSERVATION_STEP_MS) {
      if (!linkUp) stats.addWifiDown(step);
      else if (failureIsFresh(nowMs)) stats.addNoInternet(step);
    }
    observed_ = true;
    lastObservedAt_ = nowMs;
    if (linkUp) linkDown_ = false;
    else if (!linkDown_) {
      linkDown_ = true;
      linkDownSince_ = nowMs;
    }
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
    cycled_ = false;
    stats.recordDelivery();
  }

  Action dueAction(bool linkUp, uint32_t nowMs, const UplinkStats &stats) const {
    // Power comes back first, whatever happened while it was off.
    if (powerOff_) {
      return nowMs - powerChangedAt_ >= POWER_OFF_MS ? Action::RestorePower : Action::None;
    }
    if (!outage_ || (linkUp && !failureIsFresh(nowMs))) return Action::None;
    // A link that just came back gets the same time to find internet first.
    if (linkUp && nowMs - failingSince_ < REJOIN_AFTER_MS) return Action::None;
    if (powerCycleDue(linkUp, nowMs, stats)) return Action::CutPower;
    if (nowMs - outageStartedAt_ >= restartDelayMs(stats.restartsSinceDelivery)) {
      return Action::RestartDevice;
    }
    if (!linkUp) return Action::None;
    return !rejoined_ || nowMs - lastRejoinAt_ >= REJOIN_INTERVAL_MS
      ? Action::RejoinWifi : Action::None;
  }

  void recordPowerCut(uint32_t nowMs, UplinkStats &stats) {
    powerOff_ = cycled_ = true;
    powerChangedAt_ = nowMs;
    stats.recordPowerCycle();
  }

  void recordPowerRestored(uint32_t nowMs) {
    powerOff_ = false;
    powerChangedAt_ = nowMs;
  }

  void recordRejoin(uint32_t nowMs, UplinkStats &stats) {
    rejoined_ = true;
    lastRejoinAt_ = nowMs;
    stats.recordRejoin();
  }

 private:
  bool failureIsFresh(uint32_t nowMs) const {
    return failing_ && nowMs - lastFailureAt_ <= EVIDENCE_MAX_AGE_MS;
  }
  bool powerCycleDue(bool linkUp, uint32_t nowMs, const UplinkStats &stats) const {
    if (!powerSwitch_) return false;
    if (!linkUp && nowMs - linkDownSince_ < POWER_CYCLE_MIN_LINK_DOWN_MS) return false;
    const uint32_t since = cycled_ ? powerChangedAt_ : outageStartedAt_;
    return nowMs - since >= powerCycleDelayMs(stats.powerCyclesSinceDelivery);
  }
  void openOutage(uint32_t nowMs) {
    if (outage_) return;
    cycled_ = false;
    outage_ = true;
    outageStartedAt_ = nowMs;
  }

  bool observed_ = false;
  bool outage_ = false;
  bool failing_ = false;
  bool rejoined_ = false;
  bool linkDown_ = false;
  bool powerSwitch_ = false;
  bool powerOff_ = false;
  bool cycled_ = false;
  uint32_t lastObservedAt_ = 0;
  uint32_t outageStartedAt_ = 0;
  uint32_t failingSince_ = 0;
  uint32_t lastFailureAt_ = 0;
  uint32_t lastRejoinAt_ = 0;
  uint32_t linkDownSince_ = 0;
  uint32_t powerChangedAt_ = 0;
};

}  // namespace uplink
}  // namespace eki
