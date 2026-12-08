import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeEmulatorRuleset } from "./rules-for-emulator.mjs";
import { safetyPreflight } from "./qa/safety-preflight.mjs";
import {
  assertEmulatorPortsFree,
  killProcessTree,
  reapOrphanedEmulators,
  resolveJavaHome,
  resolveWindowsNpxCli,
  withJdkFirstOnPath,
} from "./qa/emulator-process.mjs";
import { workingTreeState } from "./qa/working-tree.mjs";
import { nodeVersionWarning } from "./qa/node-version.mjs";
import { deadlineScale } from "./qa/deadline-scale.mjs";

/**
 * Runs the Firebase emulator rules-integration suite against isolated copies
 * of the rules (see rules-for-emulator.mjs). The emulators:exec test
 * command contains spaces, so it is passed as a single argv element: POSIX
 * spawns the npx shim directly, and Windows spawns node with npm's npx CLI
 * entry (avoiding .cmd shims and cmd.exe quote mangling entirely). The
 * deployable repository rule files are never modified.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
// Each scope names its evidence prefix, the script run inside the emulators and
// the runner deadline. No argument runs the rules and emulator suites.
const BROWSER_SCOPE = { prefix: 'browser', runner: 'scripts/qa/run-browser-tests.mjs', minutes: 8, browser: true };
const SCOPES = {
  '': { prefix: 'emulator', runner: 'scripts/qa/run-emulator-tests.mjs', minutes: 6 },
  '--browser': BROWSER_SCOPE, '--browser-providers': BROWSER_SCOPE, '--browser-service': BROWSER_SCOPE,
  '--api': { prefix: 'api', runner: 'scripts/qa/run-api.mjs', minutes: 6 },
  '--dast': { prefix: 'dast-local', runner: 'scripts/qa/run-dast.mjs', minutes: 60 },
  '--load': { prefix: 'load-local', runner: 'scripts/qa/run-load.mjs', minutes: 45 },
  '--observability': { prefix: 'observability', runner: 'scripts/qa/run-observability-drill.mjs', minutes: 6 },
  '--observability-relay': { prefix: 'observability-relay', runner: 'scripts/qa/run-observability-drill.mjs', runnerArgs: '--relay-in-emulators', minutes: 6 },
};
const scopeName = args[0] ?? '';
if (args.length > 1 || !Object.hasOwn(SCOPES, scopeName)) {
  throw new Error(`Only one of these scopes is supported: ${Object.keys(SCOPES).filter(Boolean).join(', ')}`);
}
const scope = SCOPES[scopeName];
const browser = scope.browser === true;
const evidenceDirectory = path.join(ROOT, 'artifacts/qa'); mkdirSync(evidenceDirectory, { recursive: true });
const prefix = scope.prefix;
for (const name of [`${prefix}-${browser ? 'playwright' : 'vitest'}.json`, `${prefix}-junit.xml`, `${prefix}-report.md`, `${prefix}-run.log`, ...(browser ? ['browser-results', 'browser-progress.json'] : [])]) rmSync(path.join(evidenceDirectory, name), { force: true, recursive: true });
writeFileSync(path.join(evidenceDirectory, `${prefix}-report.json`), JSON.stringify({
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
  ...workingTreeState(ROOT),
  startedAt: new Date().toISOString(), timezone: 'Asia/Calcutta', verdict: 'BLOCKED',
  setupError: 'Emulator setup has not yet produced observed execution evidence', counts: null,
  physicalMotionExecuted: false, realProvidersExecuted: false,
  node: process.version, platform: process.platform, firebaseTools: '15.14.0',
}, null, 2) + '\n');
const nodeWarning = nodeVersionWarning();
if (nodeWarning) console.warn(nodeWarning);
safetyPreflight(process.env); // Reject inherited provider/cloud credentials before tooling starts.
// Fail fast (naming port and owner) when a previous run's emulators still hold a port.
try {
  await assertEmulatorPortsFree();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const { configPath, firestorePath, databasePath } = await writeEmulatorRuleset();

const emulatorArgs = [
  "--yes",
  "firebase-tools@15.14.0",
  "emulators:exec",
  "--config",
  configPath,
  "--only",
  "firestore,database,auth",
  "--project",
  "demo-eki-qa",
  `node "${path.join(ROOT, scope.runner)}"${scope.runnerArgs ? ` ${scope.runnerArgs}` : ''}`,
];

function spawnNpx() {
  // Windows: put the real JDK first on PATH so firebase-tools spawns java.exe
  // itself rather than Oracle's javapath launcher stub; otherwise its SIGINT
  // only terminates the stub and the emulator JVMs keep their ports open.
  const baseEnv = process.platform === "win32"
    ? withJdkFirstOnPath(process.env, resolveJavaHome(process.env))
    : process.env;
  const env = {
    ...baseEnv,
    FIREBASE_RULES_TEST: "1",
    FIRESTORE_RULES_PATH: firestorePath,
    DATABASE_RULES_PATH: databasePath,
    GCLOUD_PROJECT: 'demo-eki-qa',
    FIREBASE_DATABASE_URL: 'http://127.0.0.1:9005/',
    EKI_QA_EXTERNAL_PROVIDERS: 'mock',
    EKI_QA_CONFIRM_DISPOSABLE: '1',
    EKI_QA_BASE_URL: 'http://127.0.0.1:3116/',
    EKI_QA_BROWSER_SCOPE: args[0] === '--browser-providers' ? 'providers' : args[0] === '--browser-service' ? 'service' : 'all',
    DOTENV_CONFIG_PATH: path.join(ROOT, 'artifacts/qa/nonexistent.env'),
    METADATA_SERVER_DETECTION: 'none', // No GCP environment discovery in local demo tests.
  };
  const opts = { stdio: "inherit", cwd: ROOT, env };

  if (process.platform !== "win32") {
    return spawn("npx", emulatorArgs, opts);
  }

  // Windows: node + npm's npx CLI keeps every argument (including the quoted
  // emulators:exec script) intact — no .cmd shim, no cmd.exe quote parsing.
  // There is no `npx.cmd` shell fallback: cmd.exe always splits that argument
  // and firebase-tools then fails with "Too many arguments" (issue #500).
  const npxCli = resolveWindowsNpxCli();
  if (!npxCli) {
    console.error("Cannot find npm's npx-cli.js (checked npm_execpath and next to node.exe). Run this through npm, e.g. `npm run test:rules` or `npm run qa:browser`.");
    process.exit(1);
  }
  return spawn(process.execPath, [npxCli, ...emulatorArgs], opts);
}

const child = spawnNpx();
// Deadline: kill the whole tree (Windows: taskkill /T), not just the npx process.
const deadline = setTimeout(() => { console.error('Emulator runner deadline exceeded; dependent tests BLOCKED.'); killProcessTree(child); }, scope.minutes * 60_000 * deadlineScale());

function finish(code) {
  clearTimeout(deadline);
  // Windows: emulator JVMs are spawned detached, outside the job object, and
  // can outlive the runner. The port preflight proved the ports were free at
  // start, so any java.exe still listening on them was orphaned by this run.
  const reaped = reapOrphanedEmulators();
  if (reaped.length) console.error(`Stopped orphaned emulator JVM(s): ${reaped.join(", ")}`);
  process.exit(code);
}

child.on("error", (err) => {
  console.error("Failed to start emulator runner:", err);
  finish(1);
});
child.on("exit", (code) => finish(code ?? 1));
