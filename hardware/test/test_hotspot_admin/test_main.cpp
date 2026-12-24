#include <unity.h>

#include <cstring>
#include <string>

#include "hotspot_admin.h"

using namespace eki::hotspot;

void setUp() {}
void tearDown() {}

namespace {
char session[SESSION_CAPACITY];
bool read(const char *body) {
  std::strcpy(session, "stale");
  return readSession(body, session);
}
}  // namespace

void test_login_uses_the_shape_of_the_hotspot_page() {
  char body[REQUEST_CAPACITY];
  TEST_ASSERT_TRUE(writeLogin("pass\"word\\1", body) > 0);
  TEST_ASSERT_EQUAL_STRING("{\"fid\":\"login\",\"username\":\"\",\"password\":\"pass\\\"word\\\\1\"}", body);
}

void test_reboot_carries_the_session() {
  char body[REQUEST_CAPACITY];
  TEST_ASSERT_TRUE(writeReboot("0f8c-41", body) > 0);
  TEST_ASSERT_EQUAL_STRING("{\"fid\":\"rebootSystem\",\"sessionId\":\"0f8c-41\"}", body);
}

void test_a_request_that_does_not_fit_is_not_sent() {
  char body[REQUEST_CAPACITY];
  const std::string longPassword(REQUEST_CAPACITY, 'x');
  TEST_ASSERT_EQUAL_UINT32(0, writeLogin(longPassword.c_str(), body));
  TEST_ASSERT_EQUAL_STRING("", body);
}

void test_an_accepted_login_yields_its_session() {
  TEST_ASSERT_TRUE(read("{\"reply\":\"ok\",\"session\":\"123e4567-e89b-12d3-a456-426614174000\"}"));
  TEST_ASSERT_EQUAL_STRING("123e4567-e89b-12d3-a456-426614174000", session);
}

void test_every_other_answer_yields_no_session() {
  const char *const answers[] = {
    "", "<html>", "[]", "null", "{}", "{\"reply\":\"ok\"}", "{\"reply\":\"ok\",\"session\":\"\"}",
    "{\"reply\":\"ok\",\"session\":7}", "{\"reply\":\"password_error\",\"session\":\"abc\"}",
    "{\"reply\":\"empty\"}", "{\"session\":\"abc\"}", "{\"reply\":\"ok\",\"session\":\"abc",
    // The session becomes a request header, so it must not be able to add one.
    "{\"reply\":\"ok\",\"session\":\"abc\\r\\nX-Injected: 1\"}", "{\"reply\":\"ok\",\"session\":\"a b\"}",
  };
  for (const char *answer : answers) {
    TEST_ASSERT_FALSE_MESSAGE(read(answer), answer);
    TEST_ASSERT_EQUAL_STRING_MESSAGE("", session, answer);
  }
  const std::string tooLong = "{\"reply\":\"ok\",\"session\":\"" + std::string(SESSION_CAPACITY, 'a') + "\"}";
  TEST_ASSERT_FALSE(read(tooLong.c_str()));
  TEST_ASSERT_FALSE(read(nullptr));
}

// The password goes only to the hotspot, never to another network of the same name.
void test_only_the_configured_hotspot_gets_the_password() {
  TEST_ASSERT_TRUE(canReboot("secret", "192.168.1.1", "192.168.1.1"));
  TEST_ASSERT_FALSE(canReboot("secret", "192.168.1.1", "172.20.10.1"));
  TEST_ASSERT_FALSE(canReboot("secret", "192.168.1.1", "0.0.0.0"));
  TEST_ASSERT_FALSE(canReboot("", "192.168.1.1", "192.168.1.1"));
  TEST_ASSERT_FALSE(canReboot("secret", "", ""));
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_login_uses_the_shape_of_the_hotspot_page);
  RUN_TEST(test_reboot_carries_the_session);
  RUN_TEST(test_a_request_that_does_not_fit_is_not_sent);
  RUN_TEST(test_an_accepted_login_yields_its_session);
  RUN_TEST(test_every_other_answer_yields_no_session);
  RUN_TEST(test_only_the_configured_hotspot_gets_the_password);
  return UNITY_END();
}
