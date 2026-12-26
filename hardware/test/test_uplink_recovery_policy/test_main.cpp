#include <unity.h>

#include <algorithm>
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
Action step(UplinkSupervisor &uplink, UplinkStats &stats, uint32_t now, bool link, Send send,
            bool canRebootHotspot = false) {
  uplink.observeLink(link, now, stats);
  if (send == Send::Fail) uplink.recordTransportFailure(now);
  if (send == Send::Answer) uplink.recordBackendAnswer(stats);
  const Action action = uplink.dueAction(link, now, stats, canRebootHotspot);
  if (action == Action::RejoinWifi) uplink.recordRejoin(now, stats);
  if (action == Action::RebootHotspot) uplink.recordHotspotReboot(now, stats);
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

// The hotspot has Wi-Fi but no mobile data: reboot it before restarting the board.
void test_stuck_uplink_reboots_the_hotspot_before_the_board() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  step(uplink, stats, 0, true, Send::Answer);
  uint32_t rebootAt = 0, restartAt = 0, reboots = 0;
  for (uint32_t s = 1; s <= 65 * 60 && restartAt == 0; ++s) {
    const Action action = step(uplink, stats, s * SECOND, true, Send::Fail, true);
    if (action == Action::RebootHotspot && ++reboots == 1) rebootAt = s * SECOND;
    if (action == Action::RestartDevice) restartAt = s * SECOND;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, HOTSPOT_REBOOT_AFTER_MS, rebootAt);
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, RESTART_AFTER_MS, restartAt);
  // It gets the rest of that time to come back; a second reboot would undo the first.
  TEST_ASSERT_EQUAL_UINT32(1, reboots);
}

void test_the_hotspot_is_never_rebooted_without_its_login() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  for (uint32_t s = 0; s <= 65 * 60; ++s) {
    TEST_ASSERT_TRUE(step(uplink, stats, s * SECOND, true, Send::Fail, false) != Action::RebootHotspot);
  }
}

void test_a_working_or_absent_hotspot_is_not_rebooted() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uint32_t now = 0;
  for (; now < 3600 * SECOND; now += SECOND) {
    TEST_ASSERT_TRUE(step(uplink, stats, now, true, Send::Answer, true) == Action::None);
  }
  // Without Wi-Fi there is nothing to send the command over.
  for (const uint32_t end = now + 30 * 60 * SECOND; now < end; now += SECOND) {
    TEST_ASSERT_TRUE(step(uplink, stats, now, false, Send::None, true) != Action::RebootHotspot);
  }
}

// A hotspot that lost power joins Wi-Fi before it has mobile data. Its own start
// must not count against it, however long it was off.
void test_a_hotspot_that_just_came_back_is_not_rebooted_at_once() {
  UplinkStats stats = freshStats();
  UplinkSupervisor uplink;
  uint32_t now = 0;
  step(uplink, stats, now, true, Send::Answer, true);
  for (int s = 0; s < 8 * 60; ++s) step(uplink, stats, now += SECOND, false, Send::None, true);
  const uint32_t linkUpAt = now;
  uint32_t rebootAt = 0;
  while (rebootAt == 0 && now < linkUpAt + 10 * MINUTE) {
    if (step(uplink, stats, now += SECOND, true, Send::Fail, true) == Action::RebootHotspot) rebootAt = now;
  }
  TEST_ASSERT_UINT32_WITHIN(2 * SECOND, REJOIN_AFTER_MS, rebootAt - linkUpAt);
}

// No signal for hours: each reboot costs the minute or two in which it could return.
void test_hotspot_reboots_back_off_across_board_restarts() {
  UplinkStats stats = freshStats();
  uint32_t total = 0, last = 0, reboots = 0, shortestLateGap = UINT32_MAX;
  while (total < 6 * 3600) {
    UplinkSupervisor uplink;  // RAM is new after each restart; stats are not.
    for (uint32_t s = 0; total < 6 * 3600; ++s, ++total) {
      const Action action = step(uplink, stats, s * SECOND, true, Send::Fail, true);
      if (action == Action::RebootHotspot) {
        if (++reboots > 3) shortestLateGap = std::min(shortestLateGap, total - last);
        last = total;
      }
      if (action == Action::RestartDevice) { stats.recordRestart(); ++total; break; }
    }
  }
  TEST_ASSERT_TRUE(reboots >= 5 && reboots <= 12);
  TEST_ASSERT_TRUE(shortestLateGap >= 20 * 60);
  UplinkSupervisor uplink;
  uplink.recordBackendAnswer(stats);
  TEST_ASSERT_EQUAL_UINT32(HOTSPOT_REBOOT_AFTER_MS, hotspotRebootDelayMs(stats.hotspotRebootsSinceDelivery));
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
  RUN_TEST(test_stuck_uplink_reboots_the_hotspot_before_the_board);
  RUN_TEST(test_the_hotspot_is_never_rebooted_without_its_login);
  RUN_TEST(test_a_working_or_absent_hotspot_is_not_rebooted);
  RUN_TEST(test_a_hotspot_that_just_came_back_is_not_rebooted_at_once);
  RUN_TEST(test_hotspot_reboots_back_off_across_board_restarts);
  RUN_TEST(test_restarts_back_off_and_reset_after_delivery);
  RUN_TEST(test_millis_rollover_does_not_trigger_or_hide_an_action);
  RUN_TEST(test_a_long_gap_between_observations_is_not_booked_as_outage);
  RUN_TEST(test_stats_survive_a_reset_but_not_a_power_cut_or_new_config);
  RUN_TEST(test_stats_saturate);
  return UNITY_END();
}
