import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import yaml from "js-yaml";

const workflow = yaml.load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
// CRLF in a Windows checkout would otherwise end every table cell with "\r".
const releases = readFileSync(new URL("../docs/operations/CI_CD_AND_RELEASES.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");

// The slowest successful `web` job observed on GitHub-hosted runners: 29.9 min on
// 9 December 2026. Runs took 24.5 to 29.9 min, so a 30 min limit cancelled 5 of 33
// completed runs, main's included, with every test still passing.
const SLOWEST_OBSERVED_WEB_MINUTES = 29.9;
const MARGIN_MINUTES = 10;

describe("Production verification job timeouts", () => {
  it("gives the web job a margin over its slowest observed successful run", () => {
    assert.ok(workflow.jobs.web["timeout-minutes"] >= SLOWEST_OBSERVED_WEB_MINUTES + MARGIN_MINUTES,
      `web times out after ${workflow.jobs.web["timeout-minutes"]} min`);
  });

  it("documents each job's timeout as the workflow sets it", () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const row = releases.split("\n").find(line => line.startsWith(`| \`${name}\` |`));
      assert.ok(row, `CI_CD_AND_RELEASES has no row for ${name}`);
      assert.equal(row.split("|")[2].trim(), `${job["timeout-minutes"]} min`, `${name} timeout`);
    }
  });
});
