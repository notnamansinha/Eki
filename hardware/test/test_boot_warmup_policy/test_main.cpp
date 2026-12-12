#include <unity.h>

#include "boot_warmup_policy.h"

using namespace eki::warmup;

void setUp() {}
void tearDown() {}

void test_warmup_waits_for_the_station_link() {
  BootWarmup warmup;
  for (int poll = 0; poll < 100; ++poll) {
    TEST_ASSERT_FALSE(warmup.due(false));
    TEST_ASSERT_TRUE(warmup.pending());
  }
  TEST_ASSERT_TRUE(warmup.due(true));
}

void test_warmup_is_sent_once_per_boot() {
  BootWarmup warmup;
  TEST_ASSERT_TRUE(warmup.due(true));
  warmup.recordAttempt();
  TEST_ASSERT_FALSE(warmup.pending());
  // Link drops and reconnects never re-arm it, whatever the first result was.
  for (int poll = 0; poll < 1000; ++poll) {
    TEST_ASSERT_FALSE(warmup.due(poll % 2 == 0));
  }
  TEST_ASSERT_FALSE(warmup.pending());
}

void test_each_boot_gets_one_new_attempt() {
  BootWarmup previousBoot;
  previousBoot.recordAttempt();
  TEST_ASSERT_FALSE(previousBoot.due(true));
  // A reset reconstructs the state, so the next boot sends one warm-up again.
  BootWarmup nextBoot;
  TEST_ASSERT_TRUE(nextBoot.pending());
  TEST_ASSERT_TRUE(nextBoot.due(true));
}

void test_warmup_request_is_bounded() {
  TEST_ASSERT_EQUAL_STRING("/live", PATH);
  TEST_ASSERT_TRUE(CONNECT_TIMEOUT_MS > 0);
  // Long enough to see the 4.9 s cold-start answer, still only a few seconds.
  TEST_ASSERT_TRUE(RESPONSE_TIMEOUT_MS >= 4900);
  TEST_ASSERT_TRUE(RESPONSE_TIMEOUT_MS <= 10000);
  TEST_ASSERT_TRUE(LINK_POLL_INTERVAL_MS > 0);
  TEST_ASSERT_TRUE(LINK_POLL_INTERVAL_MS <= 1000);
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_warmup_waits_for_the_station_link);
  RUN_TEST(test_warmup_is_sent_once_per_boot);
  RUN_TEST(test_each_boot_gets_one_new_attempt);
  RUN_TEST(test_warmup_request_is_bounded);
  return UNITY_END();
}
