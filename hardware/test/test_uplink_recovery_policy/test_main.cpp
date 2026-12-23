#include <unity.h>

#include <cstring>

#include "uplink_recovery_policy.h"

using namespace eki::uplink;

void setUp() {}
void tearDown() {}

namespace {
constexpr uint32_t SECOND = 1000;
constexpr uint32_t MINUTE = 60 * SECOND;
constexpr uint32_t TAG = 0x1234;

UplinkStats freshStats() {
  UplinkStats stats;
  std::memset(&stats, 0xA5, sizeof(stats));
  stats.initializeOrRecover(TAG);
  return stats;
}

// Drives one publisher second: the link state, then an optional send result.
enum class Send { None, Fail, Answer };
Action step(UplinkSupervisor &uplink, UplinkStats &stats, uint32_t now, bool link, Send send) {
  uplink.observeLink(link, now, stats);
  if (send == Send::Fail) uplink.recordTransportFailure(now);
  if (send == Send::Answer) uplink.recordBackendAnswer(stats);
  const Action action = uplink.dueAction(link, now, stats);
  if (action == Action::RejoinWifi) uplink.recordRejoin(now, stats);
  if (action == Action::CutPower) uplink.recordPowerCut(now, stats);
  if (action == Action::RestorePower) uplink.recordPowerRestored(now);
  return action;
}
}  // namespace

void test_healthy_delivery_never_acts() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  for (uint32_t s = 0; s < 4 * 3600; ++s) {
    TEST_ASSERT_TRUE(step(uplink, stats, s * SECOND, true, Send::Answer) == Action::None);
  }
  TEST_ASSERT_EQUAL_UINT32(0, stats.wifiDownMs);
  TEST_ASSERT_EQUAL_UINT32(0, stats.noInternetMs);
}

// 21 Dec 2026, 18:01 to 19:06: Wi-Fi up, GNSS fine, every send failed.
void test_stuck_uplink_rejoins_wifi_then_restarts() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  step(uplink, stats, 0, true, Send::Answer);
  uint32_t firstRejoin = 0, restartAt = 0, rejoins = 0;
  for (uint32_t s = 1; s <= 65 * 60 && restartAt == 0; ++s) {
    const Action action = step(uplink, stats, s * SECOND, true, Send::Fail);
    if (action == Action::RejoinWifi) {
      ++rejoins;
      if (firstRejoin == 0) firstRejoin = s * SECOND;
    }
    if (action == Action::RestartDevice) restartAt = s * SECOND;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, REJOIN_AFTER_MS, firstRejoin);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, RESTART_AFTER_MS, restartAt);
  TEST_ASSERT_TRUE(rejoins >= 2);
  TEST_ASSERT_EQUAL_UINT16(rejoins, stats.wifiRejoins);
  TEST_ASSERT_UINT32_WITHIN(3 * SECOND, restartAt, stats.noInternetMs);
  TEST_ASSERT_EQUAL_UINT32(0, stats.wifiDownMs);
}

void test_short_mobile_stalls_are_left_alone() {
  // 14 Dec 2026 lost the uplink for up to 63 s and recovered by itself.
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uint32_t now = 0;
  for (int stall = 0; stall < 20; ++stall) {
    for (int s = 0; s < 63; ++s) {
      now += SECOND;
      TEST_ASSERT_TRUE(step(uplink, stats, now, true, Send::Fail) == Action::None);
    }
    now += SECOND;
    TEST_ASSERT_TRUE(step(uplink, stats, now, true, Send::Answer) == Action::None);
  }
}

void test_any_backend_status_proves_the_uplink_works() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  // A backend that answers 503 for an hour is not an uplink outage.
  for (uint32_t s = 0; s < 3600; ++s) {
    TEST_ASSERT_TRUE(step(uplink, stats, s * SECOND, true, Send::Answer) == Action::None);
  }
}

void test_no_gnss_fix_means_no_evidence_and_no_action() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  // Two failures, then no fix to send for two hours (parked indoors).
  step(uplink, stats, 0, true, Send::Fail);
  step(uplink, stats, SECOND, true, Send::Fail);
  for (uint32_t s = 2; s < 2 * 3600; ++s) {
    TEST_ASSERT_TRUE(step(uplink, stats, s * SECOND, true, Send::None) == Action::None);
  }
  // Only the time with fresh evidence counts as "no internet".
  TEST_ASSERT_TRUE(stats.noInternetMs <= EVIDENCE_MAX_AGE_MS + 2 * SECOND);
}

void test_wifi_down_is_counted_apart_and_does_not_rejoin() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uint32_t restartAt = 0;
  for (uint32_t s = 0; s <= 30 * 60 && restartAt == 0; ++s) {
    const Action action = step(uplink, stats, s * SECOND, false, Send::None);
    // WifiRetrySupervisor already owns rejoining while the link is down.
    TEST_ASSERT_TRUE(action != Action::RejoinWifi);
    if (action == Action::RestartDevice) restartAt = s * SECOND;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, RESTART_AFTER_MS, restartAt);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, restartAt, stats.wifiDownMs);
  TEST_ASSERT_EQUAL_UINT32(0, stats.noInternetMs);
}

// A hotspot switched off and on again joins Wi-Fi about a minute before it has
// mobile data (22 Dec 2026: 59 s). Restarting the board then undoes the repair.
void test_a_hotspot_that_just_came_back_is_given_time() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uint32_t now = 0;
  step(uplink, stats, now, true, Send::Answer);
  while (now < RESTART_AFTER_MS - 5 * SECOND) {
    now += SECOND;
    TEST_ASSERT_TRUE(step(uplink, stats, now, false, Send::None) == Action::None);
  }
  const uint32_t linkUpAt = now;
  uint32_t restartAt = 0;
  while (restartAt == 0 && now < linkUpAt + 10 * MINUTE) {
    now += SECOND;
    if (step(uplink, stats, now, true, Send::Fail) == Action::RestartDevice) restartAt = now;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, REJOIN_AFTER_MS, restartAt - linkUpAt);
}

// A failure, 20 min without a GNSS fix, then one more failure: nothing was sent
// in between, so the second failure starts a new outage.
void test_a_failure_from_before_a_gnss_gap_does_not_date_the_next_one() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uint32_t now = 0;
  step(uplink, stats, now, true, Send::Answer);
  now += SECOND;
  step(uplink, stats, now, true, Send::Fail);
  for (uint32_t s = 0; s < 20 * 60; ++s) {
    now += SECOND;
    TEST_ASSERT_TRUE(step(uplink, stats, now, true, Send::None) == Action::None);
  }
  const uint32_t failingAgainAt = now;
  uint32_t firstActionAt = 0;
  Action first = Action::None;
  while (first == Action::None && now < failingAgainAt + 30 * MINUTE) {
    now += SECOND;
    first = step(uplink, stats, now, true, Send::Fail);
    firstActionAt = now;
  }
  TEST_ASSERT_TRUE(first == Action::RejoinWifi);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, REJOIN_AFTER_MS, firstActionAt - failingAgainAt);
}

void test_restarts_back_off_and_reset_after_delivery() {
  UplinkStats stats = freshStats();
  uint32_t previous = 0;
  for (int boot = 0; boot < 6; ++boot) {
    UplinkSupervisor uplink;  // RAM is new after each restart; stats are not.
    uint32_t restartAt = 0;
    for (uint32_t s = 0; s <= 3 * 3600 && restartAt == 0; ++s) {
      if (step(uplink, stats, s * SECOND, true, Send::Fail) == Action::RestartDevice) {
        restartAt = s * SECOND;
        stats.recordRestart();
      }
    }
    TEST_ASSERT_TRUE(restartAt >= previous);
    TEST_ASSERT_TRUE(restartAt <= RESTART_MAX_MS + 2 * SECOND);
    previous = restartAt;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, RESTART_MAX_MS, previous);
  TEST_ASSERT_EQUAL_UINT16(6, stats.uplinkRestarts);
  UplinkSupervisor uplink;
  uplink.recordBackendAnswer(stats);
  TEST_ASSERT_EQUAL_UINT32(RESTART_AFTER_MS, restartDelayMs(stats.restartsSinceDelivery));
  // The total stays, so the next health report still shows it.
  TEST_ASSERT_EQUAL_UINT16(6, stats.uplinkRestarts);
}

void test_millis_rollover_does_not_trigger_or_hide_an_action() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  const uint32_t start = 0xFFFFFFFFu - 30 * SECOND;
  step(uplink, stats, start, true, Send::Answer);
  uint32_t firstRejoin = 0;
  for (uint32_t s = 1; s <= 5 * 60 && firstRejoin == 0; ++s) {
    const uint32_t now = start + s * SECOND;
    if (step(uplink, stats, now, true, Send::Fail) == Action::RejoinWifi) firstRejoin = s * SECOND;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, REJOIN_AFTER_MS, firstRejoin);
  TEST_ASSERT_TRUE(stats.noInternetMs < 6 * MINUTE);
}

void test_a_long_gap_between_observations_is_not_booked_as_outage() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uplink.observeLink(false, 0, stats);
  // The publisher watchdog is 25 s, so a larger step is a clock artefact.
  uplink.observeLink(false, 10 * MINUTE, stats);
  TEST_ASSERT_TRUE(stats.wifiDownMs <= MAX_OBSERVATION_STEP_MS);
}

void test_stats_survive_a_reset_but_not_a_power_cut_or_new_config() {
  UplinkStats stats = freshStats();
  stats.addWifiDown(5 * SECOND);
  stats.addNoInternet(7 * SECOND);
  stats.recordRejoin();
  stats.recordRestart();
  TEST_ASSERT_TRUE(stats.initializeOrRecover(TAG));
  TEST_ASSERT_EQUAL_UINT32(5 * SECOND, stats.wifiDownMs);
  TEST_ASSERT_EQUAL_UINT32(7 * SECOND, stats.noInternetMs);
  TEST_ASSERT_EQUAL_UINT16(1, stats.wifiRejoins);
  TEST_ASSERT_EQUAL_UINT16(1, stats.uplinkRestarts);

  UplinkStats corrupted = stats;
  corrupted.noInternetMs ^= 1u;
  TEST_ASSERT_FALSE(corrupted.initializeOrRecover(TAG));
  TEST_ASSERT_EQUAL_UINT32(0, corrupted.noInternetMs);

  TEST_ASSERT_FALSE(stats.initializeOrRecover(TAG + 1));
  TEST_ASSERT_EQUAL_UINT32(0, stats.wifiDownMs);
}

void test_stats_saturate() {
  UplinkStats stats = freshStats();
  stats.addWifiDown(0xFFFFFFFFu);
  stats.addWifiDown(10);
  TEST_ASSERT_EQUAL_UINT32(0xFFFFFFFFu, stats.wifiDownMs);
  for (uint32_t i = 0; i < 70000; ++i) stats.recordRejoin();
  TEST_ASSERT_EQUAL_UINT16(0xFFFFu, stats.wifiRejoins);
}

void test_without_a_switch_the_power_is_never_cut() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  for (uint32_t s = 0; s < 3600; ++s) {
    TEST_ASSERT_TRUE(step(uplink, stats, s * SECOND, false, Send::None) != Action::CutPower);
  }
  TEST_ASSERT_EQUAL_UINT16(0, stats.powerCycles);
}

// 23 Dec 2026 report: the dongle serves a phone but the tracker cannot join.
void test_a_lost_dongle_is_power_cycled_with_back_off() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uplink.usePowerSwitch();
  uint32_t cuts[4]{}, restores[4]{};
  int cut = 0, restore = 0;
  for (uint32_t s = 0; s < 50 * 60; ++s) {
    const Action action = step(uplink, stats, s * SECOND, false, Send::None);
    if (action == Action::CutPower && cut < 4) cuts[cut++] = s * SECOND;
    if (action == Action::RestorePower && restore < 4) restores[restore++] = s * SECOND;
  }
  TEST_ASSERT_EQUAL_INT(4, cut);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, POWER_CYCLE_AFTER_MS, cuts[0]);
  for (int i = 0; i < 4; ++i) {
    TEST_ASSERT_UINT32_WITHIN(SECOND, POWER_OFF_MS, restores[i] - cuts[i]);
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, 6 * MINUTE, cuts[1] - restores[0]);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, 12 * MINUTE, cuts[2] - restores[1]);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, 24 * MINUTE, cuts[3] - restores[2]);
  TEST_ASSERT_EQUAL_UINT32(POWER_CYCLE_MAX_MS, powerCycleDelayMs(40));
}

void test_wifi_without_internet_cycles_the_dongle_after_a_rejoin() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uplink.usePowerSwitch();
  step(uplink, stats, 0, true, Send::Answer);
  uint32_t cutAt = 0, rejoins = 0;
  for (uint32_t s = 1; s <= 10 * 60 && cutAt == 0; ++s) {
    const Action action = step(uplink, stats, s * SECOND, true, Send::Fail);
    if (action == Action::RejoinWifi) ++rejoins;
    if (action == Action::CutPower) cutAt = s * SECOND;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, POWER_CYCLE_AFTER_MS, cutAt);
  TEST_ASSERT_EQUAL_UINT32(1, rejoins);
}

void test_a_brief_drop_during_a_quiet_spell_does_not_cut_power() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uplink.usePowerSwitch();
  uint32_t now = 0;
  // Boot opens an outage, then the link is up with nothing to send.
  step(uplink, stats, now, false, Send::None);
  for (int s = 0; s < 10 * 60; ++s) {
    now += SECOND;
    TEST_ASSERT_TRUE(step(uplink, stats, now, true, Send::None) == Action::None);
  }
  for (int s = 0; s < 30; ++s) {
    now += SECOND;
    TEST_ASSERT_TRUE(step(uplink, stats, now, false, Send::None) != Action::CutPower);
  }
  step(uplink, stats, now += SECOND, true, Send::Answer);
  TEST_ASSERT_EQUAL_UINT16(0, stats.powerCycles);
}

void test_power_comes_back_even_if_the_backend_answers_meanwhile() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uplink.usePowerSwitch();
  uint32_t now = 0;
  while (step(uplink, stats, now, false, Send::None) != Action::CutPower) now += SECOND;
  step(uplink, stats, now += SECOND, false, Send::Answer);
  TEST_ASSERT_EQUAL_UINT16(0, stats.powerCyclesSinceDelivery);
  TEST_ASSERT_EQUAL_UINT16(1, stats.powerCycles);
  TEST_ASSERT_TRUE(step(uplink, stats, now + POWER_OFF_MS, false, Send::None) == Action::RestorePower);
}

void test_only_safe_pins_can_switch_the_dongle() {
  TEST_ASSERT_TRUE(powerSwitchPinAllowed(-1));
  TEST_ASSERT_TRUE(powerSwitchPinAllowed(26));
  const int refused[] = {0, 2, 5, 12, 14, 15, 16, 17, 34, 40};
  for (int pin : refused) TEST_ASSERT_FALSE(powerSwitchPinAllowed(pin));
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_healthy_delivery_never_acts);
  RUN_TEST(test_stuck_uplink_rejoins_wifi_then_restarts);
  RUN_TEST(test_short_mobile_stalls_are_left_alone);
  RUN_TEST(test_any_backend_status_proves_the_uplink_works);
  RUN_TEST(test_no_gnss_fix_means_no_evidence_and_no_action);
  RUN_TEST(test_wifi_down_is_counted_apart_and_does_not_rejoin);
  RUN_TEST(test_a_hotspot_that_just_came_back_is_given_time);
  RUN_TEST(test_a_failure_from_before_a_gnss_gap_does_not_date_the_next_one);
  RUN_TEST(test_restarts_back_off_and_reset_after_delivery);
  RUN_TEST(test_millis_rollover_does_not_trigger_or_hide_an_action);
  RUN_TEST(test_a_long_gap_between_observations_is_not_booked_as_outage);
  RUN_TEST(test_stats_survive_a_reset_but_not_a_power_cut_or_new_config);
  RUN_TEST(test_stats_saturate);
  RUN_TEST(test_without_a_switch_the_power_is_never_cut);
  RUN_TEST(test_a_lost_dongle_is_power_cycled_with_back_off);
  RUN_TEST(test_wifi_without_internet_cycles_the_dongle_after_a_rejoin);
  RUN_TEST(test_a_brief_drop_during_a_quiet_spell_does_not_cut_power);
  RUN_TEST(test_power_comes_back_even_if_the_backend_answers_meanwhile);
  RUN_TEST(test_only_safe_pins_can_switch_the_dongle);
  return UNITY_END();
}
