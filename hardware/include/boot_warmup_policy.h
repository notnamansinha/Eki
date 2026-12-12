#pragma once

#include <cstdint>

namespace eki {
namespace warmup {

// Issue #591 D4: one unauthenticated GET <BACKEND_URL>/live per boot starts a
// Cloud Run instance that scaled to zero before the first telemetry POST
// needs it. /live answers 200 and starts no backend workers.
constexpr char PATH[] = "/live";
constexpr uint32_t CONNECT_TIMEOUT_MS = 1000;
// A cold start answered the client after 4.9 s (#591 section 4.10). The
// instance keeps starting even if the device stops waiting earlier.
constexpr uint32_t RESPONSE_TIMEOUT_MS = 6000;
// How often the idle worker checks the station link while the warm-up waits.
constexpr uint32_t LINK_POLL_INTERVAL_MS = 250;

/**
 * Allows exactly one warm-up attempt per boot, as soon as the station link is
 * up. The state lives in ordinary RAM, so every power-on or reset re-arms it.
 * Record the attempt before sending: a failed, timed-out or interrupted
 * request is never repeated.
 */
class BootWarmup {
  bool attempted_ = false;

public:
  bool pending() const { return !attempted_; }
  bool due(bool stationLinkPresent) const { return pending() && stationLinkPresent; }
  void recordAttempt() { attempted_ = true; }
};

} // namespace warmup
} // namespace eki
