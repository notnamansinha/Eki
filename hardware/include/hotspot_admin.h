#pragma once

#include <ArduinoJson.h>

#include <cstddef>
#include <cstdint>
#include <cstring>

namespace eki {
namespace hotspot {

// The bus hotspot is a "4G Wireless Modem" stick. Its admin page posts JSON to
// /api/json: "login" returns a session, and "rebootSystem" takes that session.
constexpr size_t REQUEST_CAPACITY = 192;
constexpr size_t SESSION_CAPACITY = 65;
constexpr size_t REPLY_CAPACITY = 1024;

/** Holds one whole reply. A longer one is refused and leaves nothing to read. */
class ReplyBuffer {
 public:
  size_t append(const uint8_t *data, size_t size) {
    if (overflowed_ || size >= REPLY_CAPACITY - length_) {
      overflowed_ = true;
      text_[0] = '\0';
      return 0;
    }
    std::memcpy(text_ + length_, data, size);
    length_ += size;
    text_[length_] = '\0';
    return size;
  }
  const char *text() const { return text_; }

 private:
  char text_[REPLY_CAPACITY] = {};
  size_t length_ = 0;
  bool overflowed_ = false;
};

/** The password is sent only to the configured hotspot, not to a namesake network. */
inline bool canReboot(const char *password, const char *host, const char *gateway) {
  return password[0] != '\0' && host[0] != '\0' && std::strcmp(host, gateway) == 0;
}

inline size_t writeRequest(const JsonDocument &request, char (&body)[REQUEST_CAPACITY]) {
  body[0] = '\0';
  if (request.overflowed() || measureJson(request) >= REQUEST_CAPACITY) return 0;
  return serializeJson(request, body, REQUEST_CAPACITY);
}

inline size_t writeLogin(const char *password, char (&body)[REQUEST_CAPACITY]) {
  JsonDocument request;
  request["fid"] = "login";
  request["username"] = "";  // The page has no user name field and sends this.
  request["password"] = password;
  return writeRequest(request, body);
}

inline size_t writeReboot(const char *session, char (&body)[REQUEST_CAPACITY]) {
  JsonDocument request;
  request["fid"] = "rebootSystem";
  request["sessionId"] = session;
  return writeRequest(request, body);
}

/** Leaves `session` empty unless the login was accepted. */
inline bool readSession(const char *reply, char (&session)[SESSION_CAPACITY]) {
  session[0] = '\0';
  JsonDocument document;
  if (reply == nullptr || deserializeJson(document, reply)) return false;
  const char *status = document["reply"].as<const char *>();
  const char *value = document["session"].as<const char *>();
  if (status == nullptr || std::strcmp(status, "ok") != 0 || value == nullptr) return false;
  const size_t length = std::strlen(value);
  if (length == 0 || length >= SESSION_CAPACITY) return false;
  for (size_t index = 0; index < length; ++index) {
    // It is sent back as a header, so only visible ASCII is safe.
    if (value[index] <= 0x20 || value[index] >= 0x7F) return false;
  }
  std::memcpy(session, value, length + 1);
  return true;
}

}  // namespace hotspot
}  // namespace eki
