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

size_t append(ReplyBuffer &reply, const std::string &part) {
  return reply.append(reinterpret_cast<const uint8_t *>(part.data()), part.size());
}

void test_a_reply_that_arrives_in_parts_is_read_whole() {
  ReplyBuffer reply;
  TEST_ASSERT_EQUAL_STRING("", reply.text());
  TEST_ASSERT_EQUAL_UINT32(14, append(reply, "{\"reply\":\"ok\","));
  TEST_ASSERT_EQUAL_UINT32(15, append(reply, "\"session\":\"ab\"}"));
  TEST_ASSERT_TRUE(read(reply.text()));
  TEST_ASSERT_EQUAL_STRING("ab", session);
}

void test_a_reply_is_capped_and_a_cut_one_is_never_read() {
  ReplyBuffer full;
  TEST_ASSERT_EQUAL_UINT32(REPLY_CAPACITY - 1, append(full, std::string(REPLY_CAPACITY - 1, 'x')));
  TEST_ASSERT_EQUAL_UINT32(REPLY_CAPACITY - 1, std::strlen(full.text()));
  TEST_ASSERT_EQUAL_UINT32(0, append(full, "x"));
  TEST_ASSERT_EQUAL_STRING("", full.text());

  // A valid login at the start must not count once the rest did not fit.
  ReplyBuffer cut;
  const std::string login = "{\"reply\":\"ok\",\"session\":\"ab\"}";
  TEST_ASSERT_EQUAL_UINT32(login.size(), append(cut, login));
  TEST_ASSERT_EQUAL_UINT32(0, append(cut, std::string(REPLY_CAPACITY, ' ')));
  TEST_ASSERT_EQUAL_UINT32(0, append(cut, login));
  TEST_ASSERT_FALSE(read(cut.text()));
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
  RUN_TEST(test_a_reply_that_arrives_in_parts_is_read_whole);
  RUN_TEST(test_a_reply_is_capped_and_a_cut_one_is_never_read);
  RUN_TEST(test_only_the_configured_hotspot_gets_the_password);
  return UNITY_END();
}
