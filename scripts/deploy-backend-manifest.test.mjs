import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import yaml from "js-yaml";

const root = fileURLToPath(new URL("..", import.meta.url));
const steps = yaml.load(readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8")).jobs["deploy-backend-staging"].steps;
const rtdbStep = steps.find((step) => step.name === "Require the Hosting build to target the RTDB instance the backend will use");
const candidateStep = steps.find((step) => step.name === "Deploy a candidate revision that receives no traffic");
const buildStep = steps.find((step) => step.name === "Build and push the backend image");
const manifest = readFileSync(path.join(root, "deploy/cloud-run/staging.service.yaml"), "utf8");

const works = (command, args) => spawnSync(command, args).status === 0;
const awk = works("awk", ["BEGIN { exit 0 }"]);
// The full step needs bash, jq and envsubst, as on the Linux runner; a Windows checkout may lack jq.
const fullStep = works("bash", ["-c", "true"]) && works("jq", ["-n", "1"]) && works("envsubst", ["--version"]);

describe("backend deploy manifest", () => {
  it("reads the RTDB URL only from the exact FIREBASE_DATABASE_URL entry", { skip: !awk && "no awk" }, () => {
    const program = rtdbStep.run.match(/awk '([^']+)'/)?.[1];
    assert.ok(program, "awk program not found");
    const dir = mkdtempSync(path.join(tmpdir(), "eki-manifest-"));
    try {
      const read = (text) => {
        const file = path.join(dir, "service.yaml");
        writeFileSync(file, text);
        return spawnSync("awk", [program, file], { encoding: "utf8" });
      };
      const url = "https://bustrack-be165-asia-rtdb.asia-southeast1.firebasedatabase.app";
      assert.equal(read(manifest).stdout.trim(), url);
      const entry = (name, value) => `            - name: ${name}\n              ${value}\n`;
      // A commented copy or a longer name before the real entry is not picked up.
      assert.equal(read(`# - name: FIREBASE_DATABASE_URL\n#   value: "https://wrong.firebaseio.com"\n${entry("FIREBASE_DATABASE_URL_LEGACY", 'value: "https://old.firebaseio.com"')}${entry("FIREBASE_DATABASE_URL", `value: "${url}"`)}`).stdout.trim(), url);
      assert.equal(read(entry("FIREBASE_DATABASE_URL", `value: ${url}`)).stdout.trim(), url);
      // A secret reference or a missing value line fails; no entry gives an empty URL.
      assert.notEqual(read(entry("FIREBASE_DATABASE_URL", "valueFrom:")).status, 0);
      assert.notEqual(read("            - name: FIREBASE_DATABASE_URL\n").status, 0);
      assert.equal(read(entry("OTHER", 'value: "x"')).stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps per-process device rate limiting only while one backend copy can run (#576 D12)", () => {
    const service = yaml.load(manifest.replace(/^\$\{TRAFFIC\}\r?$/m, "").replace(/\$\{[A-Z_]+\}/g, "0"));
    const env = Object.fromEntries(service.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry.value]));
    const limits = [
      ["revision maxScale", service.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"]],
      ["service maxScale", service.metadata.annotations?.["run.googleapis.com/maxScale"]],
    ].filter(([, value]) => value !== undefined);
    if (env.HTTPS_DEVICE_RATE_LIMIT_MODE === "local") {
      assert.equal(env.RATE_LIMIT_SHARD_FACTOR, "1", "local mode needs RATE_LIMIT_SHARD_FACTOR 1");
      // Cloud Run gives each revision the lower of the revision and service maximums, so the
      // revision runs one copy when either is 1. The service maximum may be 2 (#591) to leave
      // room for the candidate revision that deploy-backend-staging gates on /health.
      assert.ok(limits.length > 0, "local mode needs an explicit maxScale of 1");
      const effective = Math.min(...limits.map(([, value]) => Number(value)));
      assert.ok(effective <= 1, `a revision maximum of ${effective} would multiply every per-device cap in local mode; restore distributed mode first`);
    }
  });

  it("writes out the per-IP ingress budget and the failed-credential budgets (#576 D2, D3)", () => {
    const service = yaml.load(manifest.replace(/^\$\{TRAFFIC\}\r?$/m, "").replace(/\$\{[A-Z_]+\}/g, "0"));
    const env = Object.fromEntries(service.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry.value]));
    assert.equal(env.HTTPS_INGRESS_DEVICES_PER_IP, "3");
    assert.equal(env.DEVICE_CREDENTIAL_FAILURE_WINDOW_MS, "900000");
    assert.equal(env.DEVICE_CREDENTIAL_FAILURES_PER_IP, "20");
    assert.equal(env.DEVICE_CREDENTIAL_FAILURES_PER_DEVICE, "10");
  });

  // Issue #590 D7-b: the first deploy of the 24 h geometry rule was a dry run. Its
  // sweep log was checked on 2026-12-12 (revision 00011: dryRun true, 143
  // candidates, 0 deleted), so the RTDB sweep now deletes.
  it("deploys the 24 h unreferenced geometry rule with the RTDB sweep deleting after the checked dry run (issue #590 D7-b)", () => {
    const service = yaml.load(manifest.replace(/^\$\{TRAFFIC\}\r?$/m, "").replace(/\$\{[A-Z_]+\}/g, "0"));
    const env = Object.fromEntries(service.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry.value]));
    assert.equal(env.RETENTION_SWEEPER_ENABLED, "true");
    assert.equal(env.GEOMETRY_UNREFERENCED_RETENTION_HOURS, "24");
    assert.equal(env.RTDB_RETENTION_DRY_RUN, undefined, "the dry run ended after the 2026-12-12 check; add it back only for a new first deploy");
    assert.equal(env.LEGACY_RTDB_RETIRED, "false");
  });

  it("writes out the reroute spacing, the per-ride cap of 20 and the terminus radius (#660, #594 D4)", () => {
    const service = yaml.load(manifest.replace(/^\$\{TRAFFIC\}\r?$/m, "").replace(/\$\{[A-Z_]+\}/g, "0"));
    const env = Object.fromEntries(service.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry.value]));
    assert.equal(env.REROUTE_MIN_INTERVAL_S, "60");
    assert.equal(env.REROUTE_MAX_PER_RIDE, "20");
    // One leg per ride: a lower per-leg cap would always stop the ride before the per-ride cap.
    assert.ok(Number(env.REROUTE_MAX_PER_LEG) >= Number(env.REROUTE_MAX_PER_RIDE), "the per-leg cap must not undercut the per-ride cap");
    assert.equal(env.REROUTE_TERMINUS_RADIUS_M, "300");
  });

  it("renders every manifest placeholder the job provides", () => {
    const rendered = new Set([...candidateStep.run.matchAll(/envsubst '([^']+)'/g)].flatMap(([, list]) => list.match(/[A-Z_]+/g)));
    const used = new Set([...manifest.replace(/^\s*#.*$/gm, "").matchAll(/\$\{([A-Z_]+)\}/g)].map(([, name]) => name));
    assert.deepEqual([...used].sort(), [...rendered].sort());
  });

  // Cost plan step 02 (issue #573): request billing is what keeps Cloud Run compute at Rs0.
  it("pins request billing, scale to zero, one instance, 1 CPU / 512Mi and a 30 s liveness probe in every manifest", () => {
    const dir = path.join(root, "deploy/cloud-run");
    const files = readdirSync(dir).filter((name) => name.endsWith(".service.yaml"));
    assert.ok(files.length > 0, "no service manifest found");
    for (const name of files) {
      const text = readFileSync(path.join(dir, name), "utf8");
      const service = yaml.load(text.replace("${TRAFFIC}", "    - latestRevision: true\n      percent: 100"));
      const a = service.spec.template.metadata.annotations;
      const c = service.spec.template.spec.containers[0];
      assert.equal(a["run.googleapis.com/cpu-throttling"], "true", `${name}: instance billing costs about Rs1,058/month more (cost plan step 02, issue #573)`);
      assert.equal(a["autoscaling.knative.dev/minScale"], "0", `${name}: revision minScale (issue #573)`);
      assert.equal(service.metadata.annotations["run.googleapis.com/minScale"], "0", `${name}: service minScale (issue #573 D3)`);
      assert.equal(a["autoscaling.knative.dev/maxScale"], "1", `${name}: maxScale (issue #573)`);
      assert.deepEqual(c.resources.limits, { cpu: "1", memory: "512Mi" }, `${name}: size (issue #573)`);
      assert.equal(c.livenessProbe.periodSeconds, 30, `${name}: the 30 s probe is the only CPU an idle instance gets (issue #573)`);
    }
  });

  it("caps each revision at one instance, leaves the service room for the gated candidate, and starts workers lazily (issue #591)", () => {
    const service = yaml.load(manifest.replace(/^\${TRAFFIC}$/m, "    []").replace(/\$\{[A-Z_]+\}/g, "x"));
    // Service ceiling 2: the serving revision plus the 0 % candidate that
    // deploy-backend-staging gates on /health; the revision ceiling keeps each at one.
    assert.equal(service.metadata.annotations["run.googleapis.com/maxScale"], "2");
    assert.equal(service.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"], "1");
    const container = service.spec.template.spec.containers[0];
    const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]));
    assert.equal(env.WORKER_START_MODE, "lazy");
    assert.match(env.WORKER_TICK_AUDIENCE, /^https:\/\/.+\/internal\/worker-tick$/);
    assert.match(env.WORKER_TICK_SERVICE_ACCOUNT, /^eki-worker-tick@.+\.iam\.gserviceaccount\.com$/);
    assert.equal(container.startupProbe.httpGet.path, "/live");
    assert.equal(container.livenessProbe.periodSeconds, 30);
  });

  it("applies the pinned manifest whatever the live service says, and refuses a candidate that is not request-billed", { skip: !fullStep && "no bash, jq or envsubst" }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "eki-candidate-"));
    try {
      writeFileSync(path.join(dir, "step.sh"), candidateStep.run);
      // A fake gcloud: describe answers $FAKE_SERVICE_JSON (or "Cannot find service"),
      // replace copies the rendered manifest to $FAKE_APPLIED.
      writeFileSync(path.join(dir, "gcloud"), [
        "#!/bin/sh",
        // The after-replace billing check asks for the cpu-throttling annotation: answer it
        // from $FAKE_THROTTLING, or from the manifest that was just applied.
        'if [ "$1 $2 $3" = "run services describe" ] && case "$*" in *"value("*) true;; *) false;; esac; then',
        '  if [ -n "$FAKE_THROTTLING" ]; then echo "$FAKE_THROTTLING"; else sed -n \'s/.*cpu-throttling: "\\([a-z]*\\)".*/\\1/p\' "$FAKE_APPLIED"; fi',
        'elif [ "$1 $2 $3" = "run services describe" ]; then',
        '  [ -n "$FAKE_SERVICE_JSON" ] || { echo "ERROR: Cannot find service [eki-backend-staging]." >&2; exit 1; }',
        '  printf "%s\\n" "$FAKE_SERVICE_JSON"',
        'elif [ "$1 $2 $3" = "run services replace" ]; then',
        '  cp "$4" "$FAKE_APPLIED"',
        "fi",
        "",
      ].join("\n"));
      chmodSync(path.join(dir, "gcloud"), 0o755);
      const applied = path.join(dir, "applied.yaml");
      const deploy = (service, sourceSha = "f925ebd723949c3470cf2bf0eb9581638148ad6d", throttling = "") => {
        rmSync(applied, { force: true });
        const result = spawnSync("bash", ["-e", path.join(dir, "step.sh")], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${dir}${path.delimiter}${process.env.PATH}`,
            FAKE_SERVICE_JSON: service ? JSON.stringify(service) : "",
            FAKE_APPLIED: applied,
            FAKE_THROTTLING: throttling,
            RUNNER_TEMP: dir,
            GITHUB_ENV: path.join(dir, "github_env"),
            // Should a real gcloud ever run instead of the fake, it has no credentials
            // and names a project and service that do not exist.
            CLOUDSDK_CONFIG: path.join(dir, "gcloud-config"),
            CLOUDSDK_CORE_DISABLE_PROMPTS: "1",
            SERVICE: "eki-test-service",
            GCP_PROJECT: "eki-test-project-0000",
            REGION: "asia-south2",
            IMAGE: "asia-south2-docker.pkg.dev/bustrack-be165/eki/backend@sha256:0123",
            RUNTIME_SERVICE_ACCOUNT: "eki-backend-runtime@bustrack-be165.iam.gserviceaccount.com",
            GITHUB_SHA: sourceSha,
          },
        });
        return { ...result, service: existsSync(applied) ? yaml.load(readFileSync(applied, "utf8")) : undefined };
      };
      const serving = (annotations) => ({
        metadata: { annotations },
        status: { traffic: [{ revisionName: "eki-backend-staging-00007-k6j", percent: 100 }] },
      });

      const daytime = deploy(serving({ "run.googleapis.com/minScale": "1", "run.googleapis.com/ingress": "all" }));
      assert.equal(daytime.status, 0, daytime.stderr);
      // A live service-level minimum (for example from a resumed Scheduler job) is not carried over.
      assert.equal(daytime.service.metadata.annotations["run.googleapis.com/minScale"], "0");
      assert.equal(daytime.service.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], "true");
      assert.equal(daytime.service.spec.template.metadata.annotations["autoscaling.knative.dev/minScale"], "0");
      assert.deepEqual(daytime.service.spec.traffic[0], { revisionName: "eki-backend-staging-00007-k6j", percent: 100 });
      // The new revision names the commit it was built from (issue #504).
      assert.equal(daytime.service.spec.template.metadata.labels["eki-source-sha"], "f925ebd723949c3470cf2bf0eb9581638148ad6d");

      const overnight = deploy(serving({}));
      assert.equal(overnight.status, 0, overnight.stderr);
      assert.equal(overnight.service.metadata.annotations["run.googleapis.com/minScale"], "0");

      const first = deploy(undefined);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.service.metadata.annotations["run.googleapis.com/minScale"], "0");

      // Console drift or a wrong manifest value: the candidate is not request-billed, so the job stops.
      const instanceBilled = deploy(serving({}), undefined, "false");
      assert.notEqual(instanceBilled.status, 0);
      assert.match(instanceBilled.stdout, /The candidate is not request-billed/);

      for (const sourceSha of ["", "main", "f925ebd"]) {
        const unlabelled = deploy(serving({}), sourceSha);
        assert.notEqual(unlabelled.status, 0, `source "${sourceSha}" must refuse`);
        assert.equal(unlabelled.service, undefined);
        assert.match(unlabelled.stdout, /is not a full commit SHA; refusing to deploy/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 12-12: the runner's Docker pushed an OCI image index (amd64 image plus a
  // provenance manifest). Cloud Run served the amd64 child, so release evidence
  // compared two different digests and failed after a good rollout.
  it("pushes one image manifest and hands no image index to the deploy (issue #578)", { skip: !(works("bash", ["-c", "true"]) && works("jq", ["-n", "1"])) && "no bash or jq" }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "eki-build-"));
    try {
      writeFileSync(path.join(dir, "step.sh"), buildStep.run);
      writeFileSync(path.join(dir, "gcloud"), "#!/bin/sh\nexit 0\n");
      // A fake docker: records the build arguments, answers RepoDigests with a
      // digest reference and the registry manifest with $FAKE_MEDIA_TYPE.
      writeFileSync(path.join(dir, "docker"), [
        "#!/bin/sh",
        'case "$1" in',
        '  build) printf "%s\\n" "$@" > "$FAKE_BUILD_ARGS" ;;',
        "  push) ;;",
        '  inspect) echo "asia-south2-docker.pkg.dev/eki-test-project-0000/eki/backend@sha256:0123" ;;',
        '  buildx) [ "$2 $3 $4" = "imagetools inspect --raw" ] || exit 9; printf \'{"schemaVersion":2,"mediaType":"%s"}\\n\' "$FAKE_MEDIA_TYPE" ;;',
        "  *) exit 9 ;;",
        "esac",
        "",
      ].join("\n"));
      chmodSync(path.join(dir, "gcloud"), 0o755);
      chmodSync(path.join(dir, "docker"), 0o755);
      const build = (mediaType) => {
        const githubEnv = path.join(dir, "github_env");
        rmSync(githubEnv, { force: true });
        const result = spawnSync("bash", ["-e", path.join(dir, "step.sh")], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${dir}${path.delimiter}${process.env.PATH}`,
            FAKE_BUILD_ARGS: path.join(dir, "build_args"),
            FAKE_MEDIA_TYPE: mediaType,
            GITHUB_ENV: githubEnv,
            GITHUB_SHA: "f925ebd723949c3470cf2bf0eb9581638148ad6d",
            GCP_PROJECT: "eki-test-project-0000",
            REGION: "asia-south2",
            AR_REPOSITORY: "eki",
          },
        });
        return { ...result, env: existsSync(githubEnv) ? readFileSync(githubEnv, "utf8") : "" };
      };

      for (const manifestType of ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"]) {
        const single = build(manifestType);
        assert.equal(single.status, 0, single.stderr);
        assert.equal(single.env.trim(), "IMAGE=asia-south2-docker.pkg.dev/eki-test-project-0000/eki/backend@sha256:0123");
      }
      const args = readFileSync(path.join(dir, "build_args"), "utf8").split(/\r?\n/);
      assert.ok(args.includes("--provenance=false"), "the build must not attach a provenance attestation");
      assert.ok(args.includes("--sbom=false"), "the build must not attach an SBOM attestation");

      for (const indexType of ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json", ""]) {
        const index = build(indexType);
        assert.notEqual(index.status, 0, `"${indexType}" must stop the job`);
        assert.equal(index.env, "", "no image may reach the candidate step");
        assert.match(index.stdout, /not one image manifest/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
