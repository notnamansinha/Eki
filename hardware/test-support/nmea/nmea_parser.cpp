#include <TinyGPSPlus.h>
#include "telemetry_policy.h"
#include <cassert>
#include <cstdio>
#include <string>
uint32_t testMillis = 1000;

static std::string sentence(const std::string &body) {
  unsigned checksum = 0;
  for (char c : body) checksum ^= static_cast<unsigned char>(c);
  char suffix[8];
  std::snprintf(suffix, sizeof(suffix), "*%02X\r\n", checksum);
  return "$" + body + suffix;
}
static void feed(TinyGPSPlus &gps, const std::string &bytes) {
  for (char c : bytes) gps.encode(c);
}
static bool fresh(TinyGPSPlus &gps) {
  return eki::telemetry::gnssFixFieldsAreFresh(
    gps.location.isValid(), gps.location.age(), gps.hdop.isValid(), gps.hdop.age(),
    gps.speed.isValid(), gps.speed.age(), gps.course.isValid(), gps.course.age());
}

// Mirrors processGpsByte() in src/main.cpp: an RMC fix is completed with the
// HDOP of the GGA from the same receiver epoch.
struct EpochFix {
  bool completed;
  bool accepted;
  double hdop;
  double lat;
};
struct EpochReader {
  TinyGPSPlus gps;
  eki::telemetry::GnssEpochHdop epochHdop;
  double pendingLat = 0;
  double hdopAtRmc = -1;
  EpochFix fix{};

  void complete(bool known, double hdop) {
    fix = {true, !known || eki::telemetry::gnssHdopIsAcceptable(hdop), known ? hdop : 99.0, pendingLat};
  }
  void read(const std::string &bytes) {
    bool committed = false;
    for (char c : bytes) committed = gps.encode(c) || committed;
    if (!committed) return;
    if (bytes.compare(3, 3, "GGA") == 0) {
      if (epochHdop.observeGga(gps.time.value(), gps.hdop.isValid(), gps.hdop.hdop())) {
        complete(epochHdop.ggaHdopValid, epochHdop.ggaHdop);
      }
      return;
    }
    if (bytes.compare(3, 3, "RMC") != 0) return;
    if (bytes.find(",A,") == std::string::npos) {
      epochHdop.cancel();
      return;
    }
    pendingLat = gps.location.lat();
    hdopAtRmc = gps.hdop.isValid() ? gps.hdop.hdop() : -1;
    fix = {};
    if (epochHdop.observeRmc(gps.time.value(), testMillis)) complete(epochHdop.ggaHdopValid, epochHdop.ggaHdop);
  }
};

static void sameEpochHdop() {
  EpochReader reader;
  reader.read(sentence("GNRMC,123519.00,A,2300.0000,N,07200.0000,E,30.0,0.0,111026,,,A"));
  reader.read(sentence("GNGGA,123519.00,2300.0000,N,07200.0000,E,1,12,0.8,10.0,M,0.0,M,,"));
  assert(reader.fix.completed && reader.fix.accepted && std::abs(reader.fix.hdop - 0.8) < 1e-8);

  // Epoch 2 is 25 m off the lane with HDOP 6.0. At its RMC the parser still
  // holds epoch 1's 0.8, so a fix built there would pass the HDOP gate.
  testMillis += 1000;
  reader.read(sentence("GNRMC,123520.00,A,2300.0135,N,07200.0000,E,30.0,0.0,111026,,,A"));
  assert(std::abs(reader.hdopAtRmc - 0.8) < 1e-8 && !reader.fix.completed);
  reader.read(sentence("GNGGA,123520.00,2300.0135,N,07200.0000,E,1,05,6.0,10.0,M,0.0,M,,"));
  assert(reader.fix.completed && !reader.fix.accepted && std::abs(reader.fix.hdop - 6.0) < 1e-8);

  // Epoch 3 is good again; at its RMC the parser holds epoch 2's 6.0.
  testMillis += 1000;
  reader.read(sentence("GNRMC,123521.00,A,2300.0150,N,07200.0000,E,30.0,0.0,111026,,,A"));
  assert(std::abs(reader.hdopAtRmc - 6.0) < 1e-8 && !reader.fix.completed);
  reader.read(sentence("GNGGA,123521.00,2300.0150,N,07200.0000,E,1,12,0.8,10.0,M,0.0,M,,"));
  assert(reader.fix.completed && reader.fix.accepted && std::abs(reader.fix.hdop - 0.8) < 1e-8);
  assert(std::abs(reader.fix.lat - (23.0 + 0.0150 / 60.0)) < 1e-8);
  std::puts("NMEA: each RMC fix carries the HDOP of its own epoch's GGA");

  // After a no-fix epoch the parser holds the no-fix GGA's 99.99 when the
  // first fixed RMC commits. That epoch is judged by its own GGA instead.
  testMillis += 1000;
  reader.read(sentence("GNRMC,123522.00,V,,,,,,,111026,,,N"));
  reader.read(sentence("GNGGA,123522.00,,,,,0,00,99.99,,,,,,"));
  testMillis += 1000;
  reader.read(sentence("GNRMC,123523.00,A,2300.0200,N,07200.0000,E,30.0,0.0,111026,,,A"));
  assert(std::abs(reader.hdopAtRmc - 99.99) < 1e-6 && !reader.fix.completed);
  reader.read(sentence("GNGGA,123523.00,2300.0200,N,07200.0000,E,1,10,0.9,10.0,M,0.0,M,,"));
  assert(reader.fix.completed && reader.fix.accepted && std::abs(reader.fix.hdop - 0.9) < 1e-8);
  std::puts("NMEA: the first fixed epoch after a no-fix GGA is accepted on its own HDOP");

  // A GGA lost to a checksum error leaves the fix to the 500 ms timeout.
  testMillis += 1000;
  reader.read(sentence("GNRMC,123524.00,A,2300.0250,N,07200.0000,E,30.0,0.0,111026,,,A"));
  auto corrupt = sentence("GNGGA,123524.00,2300.0250,N,07200.0000,E,1,10,0.9,10.0,M,0.0,M,,");
  corrupt[corrupt.find('*') + 1] = corrupt[corrupt.find('*') + 1] == '0' ? '1' : '0';
  reader.read(corrupt);
  assert(!reader.fix.completed);
  if (reader.epochHdop.expire(testMillis + eki::telemetry::GNSS_GGA_PAIRING_TIMEOUT_MS + 1)) reader.complete(false, 99.0);
  assert(reader.fix.completed && reader.fix.accepted && reader.fix.hdop == 99.0);
  std::puts("NMEA: an epoch without its GGA is completed with HDOP unknown");
}

int main() {
  sameEpochHdop();
  testMillis = 1000;
  TinyGPSPlus gps;
  const auto rmc = sentence("GNRMC,123519.00,A,2300.0000,N,07200.0000,E,0.0,90.0,111026,,,A");
  const auto gga = sentence("GNGGA,123519.00,2300.0000,N,07200.0000,E,1,08,0.9,10.0,M,0.0,M,,");
  feed(gps, rmc.substr(0, rmc.size() - 5));
  assert(!gps.location.isValid());
  feed(gps, rmc.substr(rmc.size() - 5));
  feed(gps, gga);
  assert(fresh(gps));
  assert(std::abs(gps.location.lat() - 23.0) < 1e-8);
  assert(std::abs(gps.location.lng() - 72.0) < 1e-8);
  assert(gps.satellites.value() == 8 && std::abs(gps.hdop.hdop() - 0.9) < 1e-8);
  assert(gps.date.year() == 2026 && gps.date.month() == 10 && gps.date.day() == 11);
  std::puts("NMEA: fragmented GN RMC/GGA fix, coordinates, UTC and HDOP passed");

  testMillis += 1000;
  auto corrupt = sentence("GNRMC,123520.00,A,2400.0000,N,07300.0000,E,0.0,90.0,111026,,,A");
  corrupt[corrupt.find('*') + 1] = corrupt[corrupt.find('*') + 1] == '0' ? '1' : '0';
  feed(gps, corrupt);
  assert(gps.failedChecksum() == 1 && gps.location.age() == 1000);
  assert(std::abs(gps.location.lat() - 23.0) < 1e-8);
  std::puts("NMEA: bad checksum does not commit position or refresh age");

  // Valid no-fix sentences keep the old coordinate in TinyGPS++; production
  // freshness must expire it rather than treating sentence traffic as fixes.
  feed(gps, sentence("GNRMC,123521.00,V,,,,,,,111026,,,N"));
  feed(gps, sentence("GNGGA,123521.00,,,,,0,00,99.9,,,,,,"));
  testMillis = 6001;
  assert(!fresh(gps));
  feed(gps, rmc);
  feed(gps, gga);
  assert(fresh(gps));
  std::puts("NMEA: no-fix traffic expires and a valid fix reacquires");

  testMillis = UINT32_MAX - 500;
  feed(gps, rmc);
  feed(gps, gga);
  testMillis = 499;
  assert(gps.location.age() == 1000 && fresh(gps));
  testMillis = 5000;
  assert(!fresh(gps));
  std::puts("NMEA: receiver age and production freshness survive millis rollover");
}
