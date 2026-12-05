// Keep pure unit tests independent of a developer .env file and production
// Firebase configuration. Emulator tests provide their own host separately.
import { assertEmulatorEnvironment } from "./test-support/emulatorIsolation";
if (process.env.FIREBASE_RULES_TEST === "1") assertEmulatorEnvironment();
// Existing reducer fixtures model a 2 s terminal confirmation. The production
// default is 10 s; tests of the default read DEFAULT_TERMINAL_ARRIVAL_CONFIRMATION_MS.
if (!process.env.TERMINAL_ARRIVAL_CONFIRMATION_MS) process.env.TERMINAL_ARRIVAL_CONFIRMATION_MS = "2000";
if (!process.env.FIREBASE_DATABASE_URL) {
  process.env.FIREBASE_DATABASE_URL = "https://eki-unit-test-default-rtdb.firebaseio.com";
}
