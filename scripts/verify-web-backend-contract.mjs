import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backendOriginFromUrl } from "./csp-backend-origin.mjs";
import { loadFrontendEnv } from "./load-frontend-env.mjs";

export function connectSourcesFromCsp(csp) {
  const directive = csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("connect-src "));
  return directive ? directive.split(/\s+/).slice(1) : [];
}

export function assertWebBackendContract(firebase, backendUrl, strict = false) {
  const origin = backendOriginFromUrl(backendUrl);
  if (!origin) {
    if (strict) {
      throw new Error(
        "NEXT_PUBLIC_BACKEND_URL is required for a production web build (shell or frontend/.env* files).",
      );
    }
    return { checked: false, origin: null };
  }
  const globalHeaders = firebase?.hosting?.headers?.find(
    (entry) => entry?.source === "**",
  );
  const csp = globalHeaders?.headers?.find(
    (header) => header?.key?.toLowerCase() === "content-security-policy",
  )?.value;
  if (typeof csp !== "string") {
    throw new Error("Global Content-Security-Policy header not found.");
  }
  if (!connectSourcesFromCsp(csp).includes(origin)) {
    throw new Error("The configured backend origin is missing from CSP connect-src.");
  }
  return { checked: true, origin };
}

// A backend that scaled to zero starts on the first request and answers 503
// until its first Firestore and RTDB probes succeed (about 3 s on Cloud Run).
// These answers mean "not ready yet"; every other failure stops the release at
// once, so a dead tunnel (404) or an error page is never waited for.
const STARTING_STATUSES = new Set([502, 503, 504]);

const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Read-only release gate: reject dead tunnels, error pages and blocked CORS. */
export async function verifyBackendAvailability(origin, frontendOrigin, fetchImpl = fetch, {
  readinessDeadlineMs = 90_000, sleep = sleepFor, now = () => Date.now(), log = console.log,
  timeoutSignal = ms => AbortSignal.timeout(ms),
} = {}) {
  if (!frontendOrigin || new URL(frontendOrigin).origin !== frontendOrigin) {
    throw new Error("EKI_FRONTEND_ORIGIN must be the deployed frontend origin.");
  }
  const isNgrok = [".ngrok-free.dev", ".ngrok-free.app", ".ngrok.io"]
    .some(suffix => new URL(origin).hostname.endsWith(suffix));
  const headers = { Origin: frontendOrigin, ...(isNgrok ? { "ngrok-skip-browser-warning": "1" } : {}) };
  const requestedHeaders = ["authorization", "content-type", ...(isNgrok ? ["ngrok-skip-browser-warning"] : [])];
  const deadline = now() + readinessDeadlineMs;
  let response;
  let body;
  let notReady;
  const notReadyError = attempts => new Error(`Backend health probe failed with ${notReady} after ${attempts} attempt(s).`);
  for (let attempt = 1; ; attempt += 1) {
    // The deadline bounds the retries: the first request gets the full 10 s, and a
    // retry starts only before the deadline and may run only until it.
    const left = deadline - now();
    if (attempt > 1 && left <= 0) throw notReadyError(attempt - 1);
    const timeoutMs = attempt === 1 ? 10_000 : Math.min(10_000, left);
    try {
      response = await fetchImpl(`${origin}/health`, {
        headers, redirect: "error", signal: timeoutSignal(timeoutMs),
      });
      if (!STARTING_STATUSES.has(response.status)) {
        // The timeout also covers the body: read it here, so a body that stalls
        // is retried like a request that stalls.
        if (response.ok) body = await response.json();
        break;
      }
      notReady = `HTTP ${response.status}`;
      await response.body?.cancel();
    } catch (error) {
      if (error?.name !== "TimeoutError") throw error;
      notReady = `no complete answer within ${timeoutMs / 1000} s`;
    }
    const wait = Math.min(2_000 * attempt, 10_000);
    // Stop when the next wait would reach the deadline, leaving no time to ask again.
    if (deadline - now() <= wait) throw notReadyError(attempt);
    log(`Backend /health: ${notReady}; the backend may still be starting. Retrying in ${wait / 1000} s.`);
    await sleep(wait);
  }
  if (!response.ok) throw new Error(`Backend health probe failed with HTTP ${response.status}.`);
  if (body?.status !== "ok") throw new Error("Backend did not report healthy readiness.");
  const allowsOrigin = response.headers.get("access-control-allow-origin");
  if (allowsOrigin !== frontendOrigin && allowsOrigin !== "*") {
    throw new Error("Backend CORS does not allow the deployed frontend.");
  }
  // The browser sends this preflight before authenticated JSON mutations.
  // OPTIONS does not create a profile or modify an account.
  const preflight = await fetchImpl(`${origin}/api/users/bootstrap`, {
    method: "OPTIONS", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { ...headers, "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": requestedHeaders.join(",") },
  });
  const tokens = name => (preflight.headers.get(name) ?? "").toLowerCase().split(",").map(value => value.trim());
  const preflightOrigin = preflight.headers.get("access-control-allow-origin");
  if (!preflight.ok || ![frontendOrigin, "*"].includes(preflightOrigin) ||
      !tokens("access-control-allow-methods").includes("post") ||
      !requestedHeaders.every(name => tokens("access-control-allow-headers").includes(name))) {
    throw new Error("Backend rejected the authenticated browser request preflight.");
  }
}

/**
 * A contract with no backend URL is not checked, and an unchecked contract is
 * not a pass. A local `npm run build` may skip it; an explicit verification
 * (`--require`, which `npm run verify:web-backend-contract` passes) and any CI
 * run may not, so a QA log can never show exit 0 for a check that did not run.
 */
export function contractSkipAllowed(args, env) {
  const unknown = args.filter((arg) => arg !== "--require");
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(" ")}. Only --require is supported.`);
  // EKI_QA_STRICT=1 is the opt-in "a skip is a failure" switch for release QA runs.
  return !args.includes("--require") && !/^(1|true)$/i.test(env.CI ?? "") && !/^(1|true)$/i.test(env.EKI_QA_STRICT ?? "");
}

async function run() {
  const root = path.resolve(import.meta.dirname, "..");
  const skipAllowed = contractSkipAllowed(process.argv.slice(2), process.env);
  // Check the URL `next build` compiled into the bundle, not only the shell's.
  loadFrontendEnv(root);
  const firebase = JSON.parse(await readFile(path.join(root, "firebase.json"), "utf8"));
  const result = assertWebBackendContract(
    firebase,
    process.env.NEXT_PUBLIC_BACKEND_URL,
    process.env.EKI_STRICT_PRODUCTION_BUILD === "true",
  );
  if (!result.checked) {
    const reason = "no NEXT_PUBLIC_BACKEND_URL in the shell or frontend/.env* files";
    if (!skipAllowed) {
      console.error(
        `Web/backend contract: FAILED (not verified): ${reason}. A required check cannot be skipped; set NEXT_PUBLIC_BACKEND_URL to the backend this build targets.`,
      );
      console.error(contractSummaryLine({ passed: 0, skipped: 0, failed: 1 }));
      process.exitCode = 1;
      return;
    }
    console.log(
      `Web/backend contract: SKIPPED (not verified): ${reason}. This is not a pass; release QA must run npm run verify:web-backend-contract with the deployed backend URL (or set EKI_QA_STRICT=1 to fail on skips).`,
    );
    console.log(contractSummaryLine({ passed: 0, skipped: 1, failed: 0 }));
    return;
  }
  if (process.env.EKI_RUNTIME_SMOKE === "1") {
    await verifyBackendAvailability(result.origin, process.env.EKI_FRONTEND_ORIGIN);
  }
  console.log("Web/backend contract: PASSED (CSP contract verified).");
  console.log(contractSummaryLine({ passed: 1, skipped: 0, failed: 0 }));
}

/** One countable line so a QA log shows skipped checks next to passed ones. */
export function contractSummaryLine({ passed, skipped, failed }) {
  return `Web/backend contract summary: passed ${passed}, skipped ${skipped}, failed ${failed}`;
}

/** The one line every failed check prints, so a QA log never ends in a bare stack trace. */
export function contractFailureLine(error) {
  // fetch reports a refused connection as an AggregateError with no message of its own.
  const reason = (value) => value?.message || value?.errors?.map(reason).filter(Boolean).join("; ")
    || value?.code || String(value);
  const cause = error?.cause ? ` (${reason(error.cause)})` : "";
  return `Web/backend contract: FAILED: ${reason(error)}${cause}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await run();
  } catch (error) {
    console.error(contractFailureLine(error));
    console.error(contractSummaryLine({ passed: 0, skipped: 0, failed: 1 }));
    process.exitCode = 1;
  }
}
