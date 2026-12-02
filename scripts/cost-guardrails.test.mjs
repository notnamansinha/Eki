import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

// Enforces docs/operations/COST_GUARDRAILS.md (issue #579, decision D7-B): a tracked workflow,
// script or manifest must not add an operation the runbook forbids. The manifest values
// themselves (request billing, minimum 0) belong to scripts/deploy-backend-manifest.test.mjs.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const self = "scripts/cost-guardrails.test.mjs";
const read = (path) => readFileSync(resolve(root, path), "utf8").replace(/\r\n/g, "\n");

export const FORBIDDEN = [
  ["E16", /scheduler\s+jobs\s+resume/i, "never resume the worker-window Scheduler jobs (about +Rs984/month)"],
  [
    "E34",
    /--min-instances[= ]+["']?[1-9]|--min[= ]+["']?[1-9]|minInstanceCount["']?\s*[:=]\s*["']?[1-9]|min[_-]?scale["']?\s*[:=]\s*["']?[1-9]/i,
    "no minimum instance outside a logged demo, which sets it by hand and back to 0 (about +Rs1,504/month)",
  ],
  [
    "E39",
    /cpu-throttling["']?\s*[:=]\s*["']?false|--no-cpu-throttling|--cpu-always-allocated/i,
    "request billing only; CPU always allocated is instance billing (about +Rs1,058/month)",
  ],
  [
    "E17",
    /monitoring\s+uptime\s+create|uptimeCheckConfigs|--no-use-http2.*uptime/i,
    "no uptime check against Cloud Run; use the passive alerts (about +Rs5,026/month on instance billing)",
  ],
  [
    "E27",
    /enforcementMode["']?\s*[:=]\s*["']?ENFORCED|--enforce\b|appcheck[^\n]*\benforce\b/i,
    "App Check stays unenforced at launch (decision D4; revisit in #598)",
  ],
  [
    "E40",
    /--cpu[= ]+["']?[2-9]|--memory[= ]+["']?[1-9]\d*Gi|\bcpu["']?\s*:\s*["']?[2-9]["']?\s*$|\bmemory["']?\s*:\s*["']?[1-9]\d*Gi/im,
    "no resize without a measured reason (about +Rs153 to +Rs161/month)",
  ],
];

// A match is ignored only when the file, the rule id and the reason are listed here.
// Add a row only with the reason and, if a rule really must change, update the runbook too.
export const ALLOW = [
  {
    file: "deploy/cloud-run/staging.service.yaml",
    rule: "E39",
    reason: "the manifest is instance-billed until #616 (#573) pins request billing; #616 does not edit this file, so remove this row once #616 is on main",
  },
  {
    file: "scripts/deploy-backend-manifest.test.mjs",
    rule: "E34",
    reason: "test fixtures simulate a live service minimum of 1 to prove the deploy copies it",
  },
  {
    file: "scripts/disable-appcheck-enforcement.test.mjs",
    rule: "E27",
    reason: "fixture for the script that turns enforcement off; it asserts the ENFORCED to UNENFORCED change",
  },
];

const inScope = (path) =>
  path !== self &&
  /^(?:\.github\/workflows\/|scripts\/|deploy\/)/.test(path) &&
  /\.(?:ya?ml|mjs|js|sh|json|py)$/.test(path);

const tracked = () =>
  execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
    .split(/\r?\n/)
    .filter((path) => path && inScope(path) && existsSync(resolve(root, path)));

/** Returns "file:line: rule: reason" for every forbidden match in `files` that is not allow-listed. */
export function findViolations(files, readFile = read, allow = ALLOW) {
  const found = [];
  for (const file of files) {
    const text = readFile(file);
    for (const [rule, pattern, reason] of FORBIDDEN) {
      if (allow.some((entry) => entry.file === file && entry.rule === rule)) continue;
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        if (/^\s*(?:#|\/\/)/.test(line)) return; // comments describe, they do not operate
        if (pattern.test(line)) found.push(`${file}:${index + 1}: ${rule}: ${reason}`);
      });
    }
  }
  return found;
}

describe("cost guardrails", () => {
  it("finds no forbidden operation in tracked workflows, scripts and manifests", () => {
    const files = tracked();
    assert.ok(files.some((file) => file.startsWith(".github/workflows/")), "no workflows scanned");
    assert.ok(files.includes("deploy/cloud-run/staging.service.yaml"), "manifest not scanned");
    assert.deepEqual(findViolations(files), []);
  });

  it("flags each forbidden operation and honours the allow-list", () => {
    const samples = {
      E16: "gcloud scheduler jobs resume eki-workers-up --location asia-south2",
      E34: "gcloud run services update eki --min-instances=1",
      E39: "gcloud run services update eki --no-cpu-throttling",
      E17: "gcloud monitoring uptime create eki-health",
      E27: "node scripts/disable-appcheck-enforcement.mjs --project p --enforce",
      E40: "gcloud run services update eki --memory 1Gi",
    };
    for (const [rule, line] of Object.entries(samples)) {
      const hit = findViolations(["x.yml"], () => line, []);
      assert.equal(hit.length, 1, `${rule} not flagged: ${line}`);
      assert.match(hit[0], new RegExp(`: ${rule}:`));
      assert.deepEqual(findViolations(["x.yml"], () => line, [{ file: "x.yml", rule, reason: "t" }]), []);
    }
    // The service-level minimum is --min; the revision-level one is --min-instances.
    for (const line of ["gcloud run services update eki-backend-staging --min 1", "gcloud run services update eki-backend-staging --min=1", "gcloud run services update eki-backend-staging --min \"2\""]) {
      assert.equal(findViolations(["x.yml"], () => line, []).length, 1, `E34 not flagged: ${line}`);
    }
    assert.deepEqual(findViolations(["x.yml"], () => "gcloud run services update eki-backend-staging --min 0", []), []);
    assert.deepEqual(findViolations(["x.yml"], () => 'minScale: "0"\ncpu: "1"\nmemory: 512Mi\n# --min-instances=1', []), []);
  });

  it("keeps every deploy job forcing App Check enforcement off", () => {
    const text = read(".github/workflows/deploy.yml");
    const disabling = text.match(/disable-appcheck-enforcement\.mjs --project \S+ --disable/g) ?? [];
    assert.ok(disabling.length >= 2, "staging and production jobs must both run the disable step");
    const jobs = yaml.load(text).jobs;
    for (const [name, project] of [["deploy-staging", "bustrack-be165"], ["deploy-production", "eki-production"]]) {
      const runs = (jobs[name].steps ?? []).map((step) => step.run ?? "").join("\n");
      assert.ok(runs.includes(`disable-appcheck-enforcement.mjs --project ${project} --disable`), `${name} lost the App Check disable step`);
    }
  });

  it("indexes the runbook in the documentation index and the operator reading list", () => {
    const index = read("docs/README.md");
    assert.ok(existsSync(resolve(root, "docs/operations/COST_GUARDRAILS.md")), "runbook missing");
    assert.match(index, /\| EKI-OPS-031 \| \[[^\]]+\]\(operations\/COST_GUARDRAILS\.md\)/);
    assert.match(index, /\| Operator or administrator \|[^\n]*operations\/COST_GUARDRAILS\.md/);
    assert.match(index, /\| Budget owner \|[^\n]*operations\/COST_GUARDRAILS\.md/);
  });
});
