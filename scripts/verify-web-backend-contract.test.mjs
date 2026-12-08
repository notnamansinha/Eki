import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertWebBackendContract,
  connectSourcesFromCsp,
  contractFailureLine,
  verifyBackendAvailability,
} from "./verify-web-backend-contract.mjs";

function config(csp) {
  return {
    hosting: {
      headers: [{
        source: "**",
        headers: [{ key: "Content-Security-Policy", value: csp }],
      }],
    },
  };
}

describe("web/backend deployment contract", () => {
  it("extracts only connect-src tokens", () => {
    assert.deepEqual(
      connectSourcesFromCsp("default-src 'self'; connect-src 'self' https://api.test; img-src data:;"),
      ["'self'", "https://api.test"],
    );
  });

  it("accepts the exact configured backend origin", () => {
    assert.deepEqual(
      assertWebBackendContract(
        config("default-src 'self'; connect-src 'self' https://api.test;"),
        "https://api.test/v1",
        true,
      ),
      { checked: true, origin: "https://api.test" },
    );
  });

  it("rejects a missing origin and an unset strict production URL", () => {
    assert.throws(() => assertWebBackendContract(
      config("connect-src 'self' https://old.test;"),
      "https://api.test",
      true,
    ));
    assert.throws(() => assertWebBackendContract(config("connect-src 'self';"), "", true));
  });
});

const execute = promisify(execFile);

/**
 * Runs the real verifier CLI in an isolated repo layout. The temp tree stays
 * below the workspace so `@next/env` resolves through the root node_modules.
 */
async function runVerifier({ envFiles = {}, csp, shell = {}, args = [] }) {
  const scratch = fileURLToPath(new URL("../temp/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "eki-contract-"));
  try {
    await mkdir(path.join(root, "scripts"));
    await mkdir(path.join(root, "frontend"));
    for (const file of ["verify-web-backend-contract.mjs", "csp-backend-origin.mjs", "load-frontend-env.mjs"])
      await copyFile(new URL(file, import.meta.url), path.join(root, "scripts", file));
    for (const [name, contents] of Object.entries(envFiles))
      await writeFile(path.join(root, "frontend", name), contents);
    await writeFile(path.join(root, "firebase.json"), JSON.stringify(config(csp)));
    const env = { ...process.env, ...shell };
    // CI is cleared too, so these cases behave the same locally and on a CI runner.
    for (const name of ["NEXT_PUBLIC_BACKEND_URL", "EKI_STRICT_PRODUCTION_BUILD", "EKI_RUNTIME_SMOKE", "NODE_ENV", "CI", "EKI_QA_STRICT"])
      if (!(name in shell)) delete env[name];
    try {
      const { stdout } = await execute(process.execPath, [path.join(root, "scripts/verify-web-backend-contract.mjs"), ...args], { env });
      return { code: 0, output: stdout };
    } catch (error) {
      return { code: error.code, output: `${error.stdout}${error.stderr}` };
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("web/backend contract CLI resolves the URL the way next build does", () => {
  it("checks a backend URL that only frontend/.env.local configures", async () => {
    const result = await runVerifier({
      envFiles: { ".env.local": "NEXT_PUBLIC_BACKEND_URL=http://localhost:4000\n" },
      csp: "default-src 'self'; connect-src 'self';",
    });
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /missing from CSP connect-src/);
    // Checked, not skipped: no SKIPPED line, and the summary counts the failure.
    assert.doesNotMatch(result.output, /SKIPPED/);
    assert.match(result.output, /summary: passed 0, skipped 0, failed 1/);
  });

  it("passes when the CSP contains the env-file origin", async () => {
    const result = await runVerifier({
      envFiles: { ".env.local": "NEXT_PUBLIC_BACKEND_URL=http://localhost:4000\n" },
      csp: "default-src 'self'; connect-src 'self' http://localhost:4000;",
    });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /contract verified/);
  });

  it("lets the strict production gate accept a URL from frontend/.env.production", async () => {
    const result = await runVerifier({
      envFiles: { ".env.production": "NEXT_PUBLIC_BACKEND_URL=https://api.example.test\n" },
      csp: "default-src 'self'; connect-src 'self' https://api.example.test;",
      shell: { EKI_STRICT_PRODUCTION_BUILD: "true" },
    });
    assert.equal(result.code, 0, result.output);
  });

  it("keeps a shell value ahead of frontend env files, as next build does", async () => {
    const result = await runVerifier({
      envFiles: { ".env.local": "NEXT_PUBLIC_BACKEND_URL=http://localhost:4000\n" },
      csp: "default-src 'self'; connect-src 'self' https://api.example.test;",
      shell: { NEXT_PUBLIC_BACKEND_URL: "https://api.example.test" },
    });
    assert.equal(result.code, 0, result.output);
  });

  it("skips only when neither the shell nor any frontend env file sets the URL", async () => {
    const result = await runVerifier({ csp: "default-src 'self'; connect-src 'self';" });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /SKIPPED \(not verified\): no NEXT_PUBLIC_BACKEND_URL in the shell or frontend\/\.env\* files/);
  });

  it("reports a skipped contract as SKIPPED, never as a pass", async () => {
    const skipped = await runVerifier({ csp: "default-src 'self'; connect-src 'self';" });
    assert.match(skipped.output, /Web\/backend contract: SKIPPED/);
    assert.match(skipped.output, /not a pass/);
    assert.doesNotMatch(skipped.output, /PASSED|verified\./);
    const passed = await runVerifier({
      envFiles: { ".env.local": "NEXT_PUBLIC_BACKEND_URL=http://localhost:4000\n" },
      csp: "default-src 'self'; connect-src 'self' http://localhost:4000;",
    });
    assert.match(passed.output, /Web\/backend contract: PASSED/);
    assert.doesNotMatch(passed.output, /SKIPPED/);
  });

  it("fails instead of skipping when the check is required explicitly or by CI", async () => {
    for (const run of [{ args: ["--require"] }, { shell: { CI: "true" } }, { shell: { CI: "1" } }]) {
      const result = await runVerifier({ csp: "default-src 'self'; connect-src 'self';", ...run });
      assert.equal(result.code, 1, `${JSON.stringify(run)}: ${result.output}`);
      assert.match(result.output, /Web\/backend contract: FAILED \(not verified\): no NEXT_PUBLIC_BACKEND_URL/);
      assert.doesNotMatch(result.output, /SKIPPED|PASSED/);
    }
  });

  it("prints a summary that counts the skip, and EKI_QA_STRICT=1 turns the skip into a failure", async () => {
    const csp = "default-src 'self'; connect-src 'self';";
    const skipped = await runVerifier({ csp });
    assert.equal(skipped.code, 0, skipped.output);
    assert.match(skipped.output, /summary: passed 0, skipped 1, failed 0/);
    for (const value of ["1", "true"]) {
      const strict = await runVerifier({ csp, shell: { EKI_QA_STRICT: value } });
      assert.equal(strict.code, 1, strict.output);
      assert.match(strict.output, /FAILED \(not verified\)/);
      assert.match(strict.output, /summary: passed 0, skipped 0, failed 1/);
    }
    const off = await runVerifier({ csp, shell: { EKI_QA_STRICT: "0" } });
    assert.equal(off.code, 0, off.output);
  });

  it("still passes a required check that has a backend URL", async () => {
    const result = await runVerifier({
      csp: "default-src 'self'; connect-src 'self' https://api.example.test;",
      shell: { NEXT_PUBLIC_BACKEND_URL: "https://api.example.test", CI: "true" },
      args: ["--require"],
    });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /PASSED/);
  });

  it("rejects an unknown argument instead of ignoring it", async () => {
    const result = await runVerifier({ csp: "connect-src 'self';", args: ["--allow-skip"] });
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /Unknown argument/);
  });

  // Each failure prints one "Web/backend contract: FAILED" line, then the summary line, and no stack trace.
  for (const [name, run, reason] of [
    ["an unknown argument", { csp: "connect-src 'self';", args: ["--bogus"] }, /Unknown argument\(s\): --bogus/],
    ["a strict production build without a backend URL", { csp: "connect-src 'self';", shell: { EKI_STRICT_PRODUCTION_BUILD: "true" } },
      /NEXT_PUBLIC_BACKEND_URL is required/],
    ["a backend origin missing from connect-src", { csp: "connect-src 'self';", shell: { NEXT_PUBLIC_BACKEND_URL: "https://api.test" } },
      /missing from CSP connect-src/],
    ["a runtime smoke check without a frontend origin", { csp: "connect-src 'self' https://api.test;",
      shell: { NEXT_PUBLIC_BACKEND_URL: "https://api.test", EKI_RUNTIME_SMOKE: "1", EKI_FRONTEND_ORIGIN: "" } }, /EKI_FRONTEND_ORIGIN/],
  ]) {
    it(`reports ${name} as one FAILED line, not a stack trace`, async () => {
      const result = await runVerifier(run);
      assert.equal(result.code, 1, result.output);
      const lines = result.output.split(/\r?\n/).filter((line) => line.includes("Web/backend contract"));
      assert.equal(lines.length, 2, result.output);
      assert.match(lines[0], /^Web\/backend contract: FAILED: /);
      assert.match(lines[0], reason);
      // A thrown failure ends with the same countable summary as a skip or a pass.
      assert.equal(lines[1], "Web/backend contract summary: passed 0, skipped 0, failed 1");
      assert.doesNotMatch(result.output, /^\s+at |file:\/\/|^\w*Error: /m, "no stack trace");
    });
  }

  it("names the cause of a failure on the same line", () => {
    const error = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:9") });
    assert.equal(contractFailureLine(error), "Web/backend contract: FAILED: fetch failed (connect ECONNREFUSED 127.0.0.1:9)");
    assert.equal(contractFailureLine(new Error("plain")), "Web/backend contract: FAILED: plain");
    // A refused connection: fetch's cause is an AggregateError without a message of its own.
    const refused = new AggregateError([new Error("connect ECONNREFUSED ::1:4000"), new Error("connect ECONNREFUSED 127.0.0.1:4000")], "");
    refused.code = "ECONNREFUSED";
    assert.equal(contractFailureLine(new TypeError("fetch failed", { cause: refused })),
      "Web/backend contract: FAILED: fetch failed (connect ECONNREFUSED ::1:4000; connect ECONNREFUSED 127.0.0.1:4000)");
    assert.equal(contractFailureLine(new TypeError("fetch failed", { cause: Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" }) })),
      "Web/backend contract: FAILED: fetch failed (ECONNREFUSED)");
  });

  it("keeps the explicit npm verifier script strict", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.match(manifest.scripts["verify:web-backend-contract"], /verify-web-backend-contract\.mjs --require$/);
  });
});

describe("live backend release preflight", () => {
  const origin = "https://api.example.test";
  const frontend = "https://eki.example.test";
  const healthy = () => new Response(JSON.stringify({ status: "ok" }), {
    headers: { "access-control-allow-origin": frontend },
  });
  const allowed = () => new Response(null, { status: 204, headers: {
    "access-control-allow-origin": frontend,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "Authorization,Content-Type,Ngrok-Skip-Browser-Warning",
  } });

  it("checks readiness and an actual browser preflight without writing data", async () => {
    const calls = [];
    await verifyBackendAvailability(origin, frontend, async (url, init) => {
      calls.push([url, init]);
      return calls.length === 1 ? healthy() : allowed();
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], `${origin}/health`);
    assert.equal(calls[1][0], `${origin}/api/users/bootstrap`);
    assert.equal(calls[1][1].method, "OPTIONS");
    assert.equal(calls[1][1].headers.Origin, frontend);
    assert.equal(calls[1][1].body, undefined);
    assert.equal(calls[0][1].redirect, "error");
    assert.equal(calls[1][1].headers["Access-Control-Request-Headers"], "authorization,content-type");
  });

  it("includes the browser's ngrok interstitial bypass header only for ngrok", async () => {
    const calls = [];
    await verifyBackendAvailability("https://example.ngrok-free.dev", frontend, async (url, init) => {
      calls.push([url, init]); return calls.length === 1 ? healthy() : allowed();
    });
    assert.equal(calls[0][1].headers["ngrok-skip-browser-warning"], "1");
    assert.match(calls[1][1].headers["Access-Control-Request-Headers"], /ngrok-skip-browser-warning/);
  });

  it("rejects dead DNS and degraded or misleading health responses", async () => {
    await assert.rejects(verifyBackendAvailability(origin, frontend, async () => { throw new TypeError("fetch failed"); }));
    for (const response of [
      new Response('{"status":"degraded"}', { status: 503 }),
      new Response('{"status":"degraded"}'),
      new Response('<html>Tunnel offline</html>'),
    ]) await assert.rejects(verifyBackendAvailability(origin, frontend, async () => response, { readinessDeadlineMs: 0, log: () => {} }));
  });

  /** A clock that advances only when the check sleeps. */
  const fakeClock = () => {
    const clock = { t: 0, sleeps: [] };
    clock.options = { now: () => clock.t, sleep: async ms => { clock.sleeps.push(ms); clock.t += ms; }, log: () => {} };
    return clock;
  };

  it("waits for a backend that is still starting", async () => {
    const clock = fakeClock();
    const answers = [
      () => new Response('{"status":"degraded"}', { status: 503 }),
      () => { throw new DOMException("The operation timed out.", "TimeoutError"); },
      () => new Response("Bad Gateway", { status: 502 }),
      healthy, allowed,
    ];
    const urls = [];
    await verifyBackendAvailability(origin, frontend, async (url) => { urls.push(url); return answers.shift()(); }, clock.options);
    assert.deepEqual(urls, [...Array(4).fill(`${origin}/health`), `${origin}/api/users/bootstrap`]);
    assert.deepEqual(clock.sleeps, [2_000, 4_000, 6_000]);
  });

  it("stops waiting at the readiness deadline", async () => {
    const clock = fakeClock();
    let calls = 0;
    await assert.rejects(
      verifyBackendAvailability(origin, frontend, async () => { calls += 1; return new Response("", { status: 503 }); }, { ...clock.options, readinessDeadlineMs: 30_000 }),
      /HTTP 503 after 5 attempt\(s\)/,
    );
    // At 20 s the next 10 s wait would reach the deadline, so the check stops there.
    assert.equal(calls, 5);
    assert.deepEqual(clock.sleeps, [2_000, 4_000, 6_000, 8_000]);
  });

  it("never waits or requests past the readiness deadline", async () => {
    const clock = fakeClock();
    const started = [];
    await assert.rejects(
      verifyBackendAvailability(origin, frontend, async () => { started.push(clock.t); return new Response("", { status: 503 }); },
        { ...clock.options, readinessDeadlineMs: 25_000 }),
      /HTTP 503 after 5 attempt\(s\)/,
    );
    assert.deepEqual(started, [0, 2_000, 6_000, 12_000, 20_000]);
    assert.ok(started.every((t) => t < 25_000), `a request started at or after the deadline: ${started}`);
  });

  it("caps each retry's timeout to the time left before the deadline", async () => {
    const clock = fakeClock();
    const timeouts = [];
    await assert.rejects(
      verifyBackendAvailability(origin, frontend, async () => new Response("", { status: 503 }), {
        ...clock.options,
        readinessDeadlineMs: 25_000,
        timeoutSignal: (ms) => { timeouts.push(ms); return AbortSignal.timeout(ms); },
      }),
      /HTTP 503 after 5 attempt\(s\)/,
    );
    // Requests start at 0, 2, 6, 12 and 20 s: the first keeps 10 s, the last only has 5 s left.
    assert.deepEqual(timeouts, [10_000, 10_000, 10_000, 10_000, 5_000]);
  });

  it("releases the body of every not-ready answer before retrying", async () => {
    const clock = fakeClock();
    let cancelled = 0;
    const starting = () => ({ status: 503, ok: false, headers: new Headers(), body: { cancel: async () => { cancelled += 1; } } });
    const answers = [starting, starting, healthy, allowed];
    await verifyBackendAvailability(origin, frontend, async () => answers.shift()(), clock.options);
    assert.equal(cancelled, 2);
  });

  it("asks no more once a wait overruns the deadline", async () => {
    // A real sleep can overrun a little; here the 2 s wait ends 5 ms past a 2.001 s deadline.
    const clock = fakeClock();
    clock.options.sleep = async (ms) => { clock.sleeps.push(ms); clock.t += ms + 5; };
    let calls = 0;
    await assert.rejects(
      verifyBackendAvailability(origin, frontend, async () => { calls += 1; return new Response("", { status: 503 }); },
        { ...clock.options, readinessDeadlineMs: 2_001 }),
      /HTTP 503 after 1 attempt\(s\)/,
    );
    assert.equal(calls, 1);
  });

  it("retries a health answer whose body stalls", async () => {
    const clock = fakeClock();
    const stalled = { status: 200, ok: true, headers: new Headers({ "access-control-allow-origin": frontend }),
      body: null, json: async () => { throw new DOMException("The operation timed out.", "TimeoutError"); } };
    const answers = [() => stalled, healthy, allowed];
    await verifyBackendAvailability(origin, frontend, async () => answers.shift()(), clock.options);
    assert.deepEqual(clock.sleeps, [2_000]);
  });

  it("fails at once on a dead tunnel, a redirect or an unreachable host", async () => {
    for (const answer of [
      () => new Response("<html>ERR_NGROK_3200</html>", { status: 404 }),
      () => new Response("", { status: 500 }),
      () => { throw new TypeError("fetch failed"); },
    ]) {
      const clock = fakeClock();
      let calls = 0;
      await assert.rejects(verifyBackendAvailability(origin, frontend, async () => { calls += 1; return answer(); }, clock.options));
      assert.equal(calls, 1);
      assert.deepEqual(clock.sleeps, []);
    }
  });

  it("rejects healthy APIs that the deployed browser cannot access", async () => {
    await assert.rejects(verifyBackendAvailability(origin, frontend, async () => new Response('{"status":"ok"}')), /CORS/);
    for (const missing of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
      let calls = 0;
      await assert.rejects(verifyBackendAvailability(origin, frontend, async () => {
        if (++calls === 1) return healthy();
        const response = allowed(); response.headers.delete(missing); return response;
      }), /preflight/);
    }
  });

  it("requires an explicit frontend origin", async () => {
    await assert.rejects(verifyBackendAvailability(origin, undefined), /EKI_FRONTEND_ORIGIN/);
    await assert.rejects(verifyBackendAvailability(origin, `${frontend}/path`), /EKI_FRONTEND_ORIGIN/);
  });
});
