# Cost Guardrails Runbook

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-031 | 1.3 | Current | 2026-12-13 |

## 1. Purpose

This runbook lists the operations that raise the monthly bill, who may stop them, and the checks that find them. A normal month costs about Rs1,782 at 100 daily users and Rs11,362 at 1,000 users once the backend bills per request. The expensive months come from operational mistakes, not from passengers. These figures and the extra cost of each mistake in Section 4 come from [issue #579](https://github.com/notnamansinha/Eki/issues/579) section 3.1 (edge cases E12 to E40); [the cost model](../cost/COST_MODEL.md#6-cost-controls) describes the controls but does not hold these figures yet.

Every live command in this runbook is read-only. Never paste a device secret, a token or a billing identifier into this file, an issue or a log row. The decisions behind the rules are recorded on [issue #579](https://github.com/notnamansinha/Eki/issues/579).

Two projects matter: `bustrack-be165` (staging and, until a production project exists, the project that serves passengers) and `bustrack-501917` (the Maps browser key).

## 2. Owner, backup and reversible actions

| Role | Holder | Duty |
|---|---|---|
| Cost owner | Repository owner | Accountable for this runbook, the monthly review and the bill |
| Backup maintainer | Maintainer `suryaraj09` (GitHub), who also receives the alert emails | Runs the checks when the owner is away |

Both roles need read access to both billing accounts. Until that access exists, the review covers only the billing export that the owner can read, and the Maps account is checked by its administrator.

Any maintainer with project access may take the following reversible actions at once, without waiting for the owner, and shall tell the owner the same day. No other cost action is pre-approved.

| Action | Command or step | Undo |
|---|---|---|
| Pause a worker-window Scheduler job (`eki-workers-up` or `eki-workers-down`, both deleted on 2026-12-12 under #573 D3, so this applies only if one is created again; never the daily `eki-worker-tick` that #633 adds) | `gcloud scheduler jobs pause <job> --location asia-south2 --project bustrack-be165` | Resume only with owner approval |
| Delete an uptime check | `gcloud monitoring uptime delete <check-id> --project <project-id>` | Create it again only after an approved decision |
| Power off and disable a bench device | Switch the device off, then `POST /api/devices/<device-id>/disable` ([CI, deployment and releases](CI_CD_AND_RELEASES.md#10-rollback)) | Provision a new secret ([Section 5](#5-qa-devices-and-test-procedure)) |
| Set the service minimum to 0 | `gcloud run services update eki-backend-staging --region asia-south2 --project bustrack-be165 --min 0` (`--min` is the service-level minimum that the Scheduler jobs set; `--min-instances` is the revision-level one, already 0 in the manifest, and Cloud Run uses the larger of the two) | None needed |
| Move traffic to the last request-billed revision | `gcloud run services update-traffic eki-backend-staging --to-revisions <revision>=100 --region asia-south2 --project bustrack-be165` | Move traffic back after the fix |

A traffic move during a service block may pause live updates for a short time (not yet measured). Prefer a time outside the blocks in [Section 3](#3-service-blocks).

## 3. Service blocks

A service block is the time a bus is in service. Test runs, backend deploys and the off-hours telemetry check use these hours.

| Rule | Hours |
|---|---|
| Primary | From the first stop time to the last stop time of each run in the published route schedule, plus 30 minutes before and after |
| Fallback until a schedule is published | 06:00 to 22:00 IST |

Until the schedule is copied into this table, use the fallback. Update the table in the same pull request that changes the published schedule.

| Route | Run | Block start (IST) | Block end (IST) |
|---|---|---|---|
| `route_02` Campus to Vaishnodevi | Evening run; published stop times 18:00 to 19:07 | 17:30 | 19:37 |

This is the only published schedule as of 2026-12-12: `route_01` was unpublished that day ([issue #689](https://github.com/notnamansinha/Eki/issues/689)). The fallback no longer applies while a schedule is published.

## 4. Never list

Each line names the mistake and its extra cost per month at 100 daily users on the request-billed stack (an estimate from #579 section 3.1, which also has the 1,000-user and `main` figures).

| Never | Why | Extra cost |
|---|---|---|
| Leave a bench or QA tracker posting | One fix a second, around the clock (E32) | about Rs5,782 |
| Resume the Scheduler jobs `eki-workers-up` and `eki-workers-down` | Holds an instance 06:00 to 22:00 IST (E16) | about Rs984 |
| Set a minimum instance outside a logged demo (an owner-approved demo may hold one instance for its window, then sets the minimum back to 0) | Hides the 4.2 to 4.9 s cold start and bills idle time (E34) | about Rs1,504 |
| Turn CPU always-allocated on (instance billing) | Bills every running second (E39) | about Rs1,058 |
| Create an uptime check, synthetic monitor, status page or OTel exporter against Cloud Run | Keeps the service awake (E17, E39); use the passive alerts from #572 | about Rs23, and about Rs5,026 on instance billing |
| Resize the service from 1 vCPU and 512 MiB, or raise the revision `maxScale` (`autoscaling.knative.dev/maxScale`) above 1 or the service `maxScale` (`run.googleapis.com/maxScale`) above 2 | Doubles CPU and memory cost (E40); a revision `maxScale` above 1 also needs distributed rate limiting (Section 9) | about Rs153 to Rs161 |
| Paste the Cloud Run URL where link previews are fetched | Crawlers wake the backend (E12) | about Rs142 |
| Enforce App Check | See Section 8 (E27) | Rs0 at 100 users, about Rs899 at 1,000 users |
| Run replays, load tests or DAST scans against the cloud | See Section 5 (E33) | about Rs79 per 10 replays |
| After a production project exists, run staging instance-billed, with a minimum above 0, or on a second billing account to double the free tiers | Shares or doubles free tiers | not modelled |

The repository test `scripts/cost-guardrails.test.mjs` fails a pull request that adds a Scheduler resume, a minimum instance, a CPU always-allocated flag, an uptime check, App Check enforcement in the deploy job or a resize in a tracked workflow, script or manifest. A line that must stay needs a row in the test's allow-list with its reason. The manifest values themselves are asserted by `scripts/deploy-backend-manifest.test.mjs`, which asserts request billing from #616 on. The manifest is request-billed since #616, so it needs no allow-list row.

## 5. QA devices and test procedure

### 5.1 Where tests may run

Until the production project exists, `bustrack-be165` serves passengers, so test state there is visible to passengers.

| Test | Where |
|---|---|
| Replays, load tests, DAST scans | The emulator only |
| Field tests with a real tracker | The cloud, logged in the test log |
| Any other cloud run (for example the on-route re-measure in #583) | The cloud, only as a named exception logged in the test log, outside the service blocks |

After the production project exists (#598), cloud tests run in the staging project only, never in production.

### 5.2 QA device list

Two devices are registered. Record the device id, never its secret.

| Device id | Holder | Purpose | Enabled | Last test |
|---|---|---|---|---|
| `device_01` | Bus01 (AU) | Fleet tracker (registry: bus `Bus01`, route `route_02`) | Yes | 2026-12-01 field ride |
| `bus_01` | Not installed | Registration from 2026-07-13 for `route_01`, with no bus and no `enabled` flag; not a fleet tracker | No assignment | Not recorded |

The fleet tracker is never disabled for a test. Check the id against this table twice before disabling a device: a disabled fleet tracker takes the bus offline until it is provisioned again and restarted.

### 5.3 Procedure for one test

1. Add a row to the test log ([Section 12.1](#121-test-log-and-exceptions)) with the date, tester, tool, project, planned pings and listeners.
2. Run the test.
3. Power the bench device off.
4. Disable it with `POST /api/devices/<device-id>/disable` (administrator).
5. Run the stale-ride and test-route check from #577 and fill the "cleaned up" column.
6. Before the next test, provision a new secret: `npm run provision-device --workspace=backend -- --device-id <device-id> --bus-id <bus-id> --route-id <route-id>` (refused during an active ride). Load the secret on the device and restart it; the firmware stays halted after a 401.

### 5.4 Daily off-hours telemetry check

Every day, an owner or backup looks for accepted telemetry outside the service blocks in Section 3. Expect only sessions that the test log lists. Query accepted telemetry for the last day (read-only; the `timestamp` values are UTC, while the service blocks in Section 3 are IST, which is UTC+5:30):

```bash
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="eki-backend-staging" AND logName="projects/bustrack-be165/logs/run.googleapis.com%2Frequests" AND httpRequest.requestMethod="POST" AND httpRequest.requestUrl:"/telemetry" AND httpRequest.status=202' \
  --project bustrack-be165 --freshness=1d --limit=20000 --format="value(timestamp,httpRequest.status,httpRequest.userAgent)"
```

A session that the log does not list is a forgotten device: switch it off and disable it (Section 2), then tell the owner. One forgotten day costs about Rs193 (estimate).

## 6. Deploy windows

1. Frontend, Hosting and rules deploy on every green push to `main`; this costs Rs0 in the model.
2. Dispatch a backend deploy only outside the service blocks. A hotfix inside a block needs the owner's approval.
3. After a backend deploy, run the post-deploy cost check below and compare with the expected values.

```bash
# Expect cpu-throttling 'true', revision minScale '0', maxScale '1', cpu '1', memory 512Mi,
# and, under metadata.annotations, the service-level run.googleapis.com/minScale absent or '0'
# and run.googleapis.com/maxScale '2'
gcloud run services describe eki-backend-staging --region asia-south2 --project bustrack-be165 \
  --format="yaml(metadata.annotations,spec.template.metadata.annotations,spec.template.spec.containers[0].resources.limits)"
gcloud scheduler jobs list --location asia-south2 --project bustrack-be165     # expect eki-workers-up and eki-workers-down PAUSED or none; after #633, the daily eki-worker-tick is also listed, ENABLED
gcloud monitoring uptime list-configs --project bustrack-be165                 # expect none
gcloud monitoring uptime list-configs --project bustrack-501917                # expect none
```

Anything else is drift: take the matching action from Section 2 and open an issue naming the rule.

## 7. Review cadence

For the first month after launch, run the weekly subset every week and the monthly review at the end of the month. After that, run the monthly review only.

| Review | Contents | Time |
|---|---|---|
| Weekly subset | The post-deploy commands of Section 6, the QA device list against the registry, and telemetry outside service blocks (the query in [Section 5.4](#54-daily-off-hours-telemetry-check)) | about 10 min |
| Monthly review | Section 7.1 | about 30 min |
| Quarterly restore drill | Section 11, restore drill row; record in Section 12.3 | about 30 min, most of it waiting for the restore |

### 7.1 Monthly review

```bash
gcloud monitoring policies list --project bustrack-be165 --format="value(displayName)"  # expect the #572 set
# Instance starts by reason over the month
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="eki-backend-staging" AND textPayload:"Starting new instance"' \
  --project bustrack-be165 --freshness=31d --limit=500 --format="value(textPayload)" | cut -c1-60 | sort | uniq -c
```

Run the post-deploy commands of Section 6 as well. Expect an autoscaling start count of about 5 a day or less outside logged tests, and 0 starts caused by a minimum instance outside logged demos; above that, find who wakes the service. Also check:

- The month's gross and net cost per service from the billing export, against the budgets set in #572.
- The Maps spend and its daily cap (#574), by the Maps account administrator.
- Sign-in providers and the SMS count (#575).
- Artifact Registry (#578): `gcloud artifacts docker images list asia-south2-docker.pkg.dev/bustrack-be165/eki --include-tags` lists at most 5 images plus any younger than 7 days and includes the digest that `gcloud run services describe eki-backend-staging --region asia-south2 --project bustrack-be165 --format="value(spec.template.spec.containers[0].image)"` reports; `gcloud artifacts repositories list --project bustrack-be165` lists only `asia-south2/eki`, with `SIZE (MB)` at most 512 (the column is MiB).
- Retired resources (#578): the `eki` repository in `us-central1` is deleted and `us-central1` is no longer a deploy region. The legacy default RTDB instance `bustrack-be165-default-rtdb` stays enabled with its deny-all rules as the rollback target but holds no data: `firebase database:get / --shallow --instance bustrack-be165-default-rtdb --project bustrack-be165` prints `null`. Never deploy `database.rules.json` to it; if keys come back, find the writer before deleting them again.
- The last Deploy run's App Check step still reports `UNENFORCED`.
- The QA device list against the registry.
- The idle APIs and secrets in [Section 10](#10-idle-apis-and-secrets).

Record the results in the table in [Section 12.2](#122-review-results). If the bill differs from the #579 section 3.1 figures by more than 50% in two monthly reviews in a row, open an issue against the cost model. A single value outside its expected range opens an issue naming the rule.

## 8. App Check

App Check stays off at launch. Every Hosting deploy forces Firestore and RTDB enforcement to `UNENFORCED` (`scripts/disable-appcheck-enforcement.mjs`), and `scripts/cost-guardrails.test.mjs` fails if either deploy job loses that step. Turning it on needs browser code that does not exist yet; enforcement without it rejects the app's own requests. With one reCAPTCHA assessment per open it adds about Rs899 a month at 1,000 users. Revisit the decision in #598, measuring token exchanges on staging first.

## 9. Thresholds and runtime settings recorded by other changes

| Item | Rule |
|---|---|
| Staging rate-limit mode | The manifest on `main` sets `HTTPS_DEVICE_RATE_LIMIT_MODE=local` with `RATE_LIMIT_SHARD_FACTOR=1` (#618), which holds only while the revision `maxScale` is 1. Restore `distributed` before the revision `maxScale` goes above 1 or a second backend runs |
| Devices per IP | The manifest sets `HTTPS_INGRESS_DEVICES_PER_IP=3`, which is `ceil(1.5 x senders sharing one public IP)` (#618). Raise it before adding trackers and for load tests |
| Credential guard | `GET /api/health` reports refusals under `credentialGuard`. A log-based alert on its per-minute summary line may be added under #572 |
| Budgets (#572 D2) | Main billing account: `500 RS`, Rs500 a month for the whole account with credits, alerts at 50, 100 and 200 % of actual and 100 % of forecast; `eki-cloud-run-gross`, Rs500 a month for Cloud Run only without credits, alerts at 50, 100 and 200 %; the older project budget (Rs500, 50/90/100 %) is still there. The Maps key's account has no budget yet: the maintainer login cannot reach it (#572, #574 D2) |
| Alert policies and recipients (#572 D3, D4) | Every `EKI` policy emails two recipients, the owner and the maintainer (#572 D4), through one email channel each in `bustrack-be165` and in `bustrack-501917`. Delivery was tested on 2026-12-13 with a temporary policy. In `bustrack-be165`: RTDB download over 300 MB a day; Firestore reads over 35,000 a day; Cloud Run billable time over 2 h a day; Cloud Run requests over 25,000 a day; Auth SMS sent (expected 0); live projection leaf-write fallback, 2 or more warnings in 15 min (log metric `eki_projection_leaf_fallback`, #580 D6); log ingestion over 25 GiB in a month (#589 D6); Firestore reads over 25,000 a day (#596 D1 trigger); daily worker tick missing (#591). In `bustrack-501917`: Maps map loads over 800 a day (#574 D4) |
| Maps and Routes caps (#574 D3, D7) | `bustrack-501917`, which owns the browser Maps key and Map ID: "Map loads" (`maps-backend` `billable_default`) 1,000 a day, set 2026-12-13, with the alert at 800. Raise it to 2,150 production plus 100 dev once the project bills on the main account and the India SKU is confirmed (#574 D2, D3). `bustrack-be165`: `routes.googleapis.com` `compute_routes_requests` 500 a day and `places.googleapis.com` `SearchTextRequest` 100 a day (set 2026-12-12). 30-day peaks were 62, 40 and 55 |
| Flood guard (#576 D3, D4) | 20 failed credential checks per client IP and 10 per device ID in 15 min, then 429 with `Retry-After: 10`. Staging test on 2026-12-12, outside the service block: 25 wrong-secret posts from one IP to an unknown device ID returned 401 until 20 counted failures, then 429. Repeats of the same wrong secret are answered from the rejected-credential cache without counting, so the 429 came at the 24th post. The test cost about 2 Firestore reads and 5.4 billable seconds |
| Daily worker tick (#591) | Cloud Scheduler `eki-worker-tick`, 23:30 Asia/Kolkata, POST `/internal/worker-tick` with an OIDC token from `eki-worker-tick@`. The log-based metric `eki_worker_tick_accepted` counts `[Worker] Tick accepted`; the alert fires about 25 h after the last one |
| Reroute terminus radius (#594 D4) | `REROUTE_TERMINUS_RADIUS_M` stays at its default, 300 m: no reroute when only the final stop remains and the bus is within 300 m of it. Measured on 2026-12-13 against the 83 final-segment reroutes of the 10-20 storm: their start points were 49 m to about 1.6 km from the destination, and 300 m covers 21 of them. Covering all would need about 1.7 km, which would also stop real diversions on most of a last leg. That storm is now bounded by the 60 s spacing and the caps of 10 per leg and 20 per ride (#634, #717), and by terminus completion (#714). Raise R only if `routes_call` logs show `leg_cap` hits near a terminus |
| Live projection rollback (#580 D7, D8) | Roll back when a bus is missing from the passenger map for over 120 s while its tracker posts, when fix-to-listener p95 stays over 3 s for 10 min, or when new projection errors appear after a deploy. Method: move 100 % of traffic to the previous revision (Section 2) and keep the rules. Set `LIVE_PROJECTION_WRITE_MODE=transaction` in the manifest by PR only if transaction mode must stay on for more than a day. A fallback warning alone is not a rollback trigger: fix the rules forward. If a measurement disagrees with the model, keep leaf mode while it beats the old path (backend under 22.8 KB per ping, listener under 2.84 KB/s), investigate when it is more than 15 % above the model (13.11 KB per ping, 1.171 KB/s), and re-price in #583 |

## 10. Idle APIs and secrets

These APIs have no use today, and the secret is empty. Check in the monthly review that none has traffic or a new value; do not delete anything without the owner.

| Kind | Name |
|---|---|
| API | `cloudfunctions` |
| API | `cloudbuild` |
| API | `containerregistry` |
| API | `firebaseapphosting` |
| API | `firebasestorage` |
| API | `dataform` |
| API | `dataplex` |
| Secret | `otlp-exporter-headers` (empty) |

## 11. Follow-up checks from other changes

| Check | Rule | Source |
|---|---|---|
| Retention sweep | Open an issue if the sweep runs more than once per UTC day, if `scanned` plus `currentGeometry` exceeds 120, or if a node exceeds 1 MB | #590 D6 |
| CORS preflight caching | Consider `Access-Control-Max-Age` as a follow-up if preflight requests are a visible share of requests | #592 D5 |
| Firestore reads | For 2 weeks after launch, read `firestore.googleapis.com/document/read_count` daily. Under 40,000 a day: stop the check. Over 50,000 a day with chat a main cause: consider a Realtime Database counter | #595 D5 |
| Fenced source leaf writes | Build only when a trigger is hit: a second bus is approved, daily users pass about 700, or the tracker runs on constant power (#582) or a bench tracker posts all day. The cost owner (Section 2) checks the triggers at each monthly review | #600 D2 |
| ETA-first passenger view | Prepare it (a clickable mock tested with 5 to 8 riders) at 35,000 Maps JavaScript loads in 30 days; build it at 56,000, or when the #574 80 %-of-cap alert fires on 3 days in 30. Read the loads at the monthly review (Monitoring, `bustrack-501917`, `maps-backend` method `google.maps.BaseMap.Javascript`): 200 in the 30 days to 2026-12-12 | #601 D1 |
| Restore drill | Quarterly, by the owner or backup: restore the latest managed Firestore backup into a database named `restore-drill-<date>`, compare document counts with `(default)`, delete the drill database the same day, and add a row to Section 12.3 | #596 D3 |

## 12. Records

### 12.1 Test log and exceptions

| Date | Who | Tool | Project | Pings | Listeners | Cleaned up |
|---|---|---|---|---|---|---|
| 2026-12-12 22:45 IST | Owner's maintenance session | `curl`, 25 wrong-secret telemetry posts to an unknown device ID from one IP (#576 D9) | `bustrack-be165` | 25, all refused (23 x 401, then 429) | 0 | Nothing stored; no device touched |

### 12.2 Review results

| Date | Reviewer | Review | Result | Issues opened |
|---|---|---|---|---|
| 2026-12-12 | Owner's maintenance session | First monthly review (Section 7.1) | Within every rule except one: 26 instance starts in 31 days (25 autoscaling, 1 deployment); bill far under budget (November net Rs1.30, December to date Rs1.06); Google sign-in only and 0 SMS; Artifact Registry 5 versions, about 432 MB; legacy RTDB `null`; App Check `UNENFORCED`; device list matches the registry. **Finding:** the idle APIs `firebasestorage`, `cloudfunctions`, `cloudbuild` and `firebaseapphosting` had 147, 34, 19 and 1 calls; trace the callers before disabling any | None (finding recorded on [issue #579](https://github.com/notnamansinha/Eki/issues/579)) |

### 12.3 Restore drills

| Date | Backup restored | Drill database | Restore time | Check | Deleted |
|---|---|---|---|---|---|
| 2026-12-12 | Daily managed backup of 2026-12-12 08:27 UTC | `restore-drill-20261212` | 11 min 36 s (17:14:57 to 17:26:33 UTC) | Document counts per collection matched `(default)` except the changes made after the backup (6 QA routes and `bus_history` deleted that day; a few operation records removed by the retention sweep); `settings/global` held the pre-change value | Same day |

## 13. References

- [Cost model](../cost/COST_MODEL.md)
- [CI, deployment and releases](CI_CD_AND_RELEASES.md)
- [Staging runtime configuration](STAGING_RUNTIME_CONFIG.md)
- [Telemetry ingestion load test](TELEMETRY_INGESTION_LOAD_TEST.md)
- [Deployment checklist](UNIVERSITY_DEPLOYMENT_CHECKLIST.md)
