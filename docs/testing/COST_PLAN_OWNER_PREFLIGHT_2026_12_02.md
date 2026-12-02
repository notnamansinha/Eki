# Cost Plan Owner Preflight: 2 December 2026

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-EVD-070 | 1.0 | Historical | 2026-12-02 |

## 1. Purpose and scope

This record covers the afternoon cloud work and read-only checks performed for [issue #701](https://github.com/notnamansinha/Eki/issues/701) on 2026-12-02. Identity, IAM, alert and legacy-key readbacks were confirmed at approximately 16:04 IST. It is partial execution evidence, not acceptance of the full cost-plan rollout. The issue remains open. The repository base at the start was `068f01da` on `origin/main`.

The operator authorized the available GCP and Firebase changes. The recorded maintainer decisions on [#578](https://github.com/notnamansinha/Eki/issues/578#issuecomment-7268162304), [#577](https://github.com/notnamansinha/Eki/issues/577#issuecomment-7315934847) and [#591](https://github.com/notnamansinha/Eki/issues/591#issuecomment-7270808042) define the backup, deletion and worker-tick settings. This record contains no tokens, billing account identifiers, notification recipients, device credentials, database payloads or private backup contents.

## 2. Completed cloud changes

### 2.1 Worker-tick identity

Created `eki-worker-tick@bustrack-be165.iam.gserviceaccount.com` with display name `Eki daily worker tick`:

```text
gcloud iam service-accounts create eki-worker-tick --project=bustrack-be165 --display-name="Eki daily worker tick"
Created service account [eki-worker-tick].

Service account readback: present
Project IAM bindings containing this service account: 0
```

No project roles, keys or service-level invoker grants were added. The Scheduler job was not created: its API is blocked as described in Section 3. The service account alone does not schedule or execute a worker tick.

### 2.2 Leaf-write fallback alert

Created and read back one enabled Cloud Monitoring policy named `EKI cost: Live projection leaf-write fallback`, using the existing enabled notification channel from the project. Before this change there were five enabled `EKI cost:` policies. The new policy has one notification channel.

Its matched-log condition uses the warning in the projection writer included in [PR #633](https://github.com/notnamansinha/Eki/pull/633), also required by #580:

```text
resource.type="cloud_run_revision"
AND resource.labels.service_name="eki-backend-staging"
AND (jsonPayload.message:"Rules refused a valid per-bus projection write after a confirmed claim"
     OR textPayload:"Rules refused a valid per-bus projection write after a confirmed claim")
```

Notification rate limit: `86400s`. Automatic incident close: `604800s`. The policy documentation directs the operator to check the deployed `database.rules.json` and projection `writeMode`. Readback confirmed the condition, enabled state, notification channel count and rate limit. No synthetic fallback was generated, so notification delivery and production log matching remain unverified.

## 3. Blocking billing condition and backup result

The project billing association reports `billingEnabled: true`, but paid service calls fail. These observations do not establish that the linked billing account can pay for operations:

| Call | Redacted result |
|---|---|
| Cloud Scheduler jobs list in `asia-south2` | `PERMISSION_DENIED`, reason `BILLING_DISABLED` |
| Artifact Registry repositories list | `BILLING_DISABLED` |
| Both calls retried with `--billing-project=bustrack-be165` | Same billing failure |
| Firestore export of `routes,settings` | `BILLING_DISABLED`; no successful export recorded |
| Cloud Storage upload to the existing backup bucket | HTTP 403: `The billing account for the owning project is disabled in state delinquent.` |

The legacy RTDB snapshot was saved locally outside the repository. The attempted upload to `gs://bustrack-be165-eki-backups/rtdb/<UTC>/legacy-rtdb.json` failed. The procedure stopped at that failure, before its download/hash verification and conditional database deletion. A subsequent shallow read confirmed that all three top-level keys still exist. No legacy or staging database deletion was performed.

The billing account owner must resolve the delinquent account before these steps can continue. Do not interpret the successful project billing association read as proof that the backup, Scheduler or registry APIs work. Retry the failed calls themselves.

## 4. Live inventory and rollout gates

| Item | Observed result | Consequence |
|---|---|---|
| Serving revision | `eki-backend-staging-00010-jz7`, receiving 100% of traffic | Backend rollout has not occurred |
| Serving image digest | `sha256:f95eaca252037d22a96d5306aa61a11d59d178fc26514646d26b1801f605ec6a` | Recorded from the traffic-serving revision, not just the latest service template |
| Revision settings | CPU throttling `true`, minimum `0`, maximum `1` | Current readback only; does not prove the proposed release |
| Service maximum | `20` | Does not meet #701's requested post-deploy maximum of `2` |
| Prerequisite PRs | #609, #616, #618, #626, #627, #645, #628, #633, #635, #638, #636, #640, #646, #631, #629, #632, #637, #639 and #692 were all open | Do not dispatch the backend rollout from this base |
| Backup bucket | `ASIA-SOUTH2`, uniform bucket access enabled, public access prevention enforced, lifecycle delete after 30 days | Location/privacy settings verified; writes still fail because of billing |
| Managed Firestore backups | Seven `READY`; newest snapshot `2026-12-02T07:04:15.302051Z` | Daily managed backup exists; does not replace the required cleanup export |
| Legacy RTDB | `_userAuthorization`, `clientProjectionStatus`, `driverRouteAssignments` | Exact three-key inventory still present after the failed upload |
| Legacy RTDB rules | `{"rules":{".read":false,".write":false}}` | Keep the instance and deny-all rules when removing the keys |
| Hosting live channel | `retainedReleaseCount: 5` | Retention setting confirmed |
| `rollback-stable-20261102` | Still listed; expires `2026-12-02T16:20:42.557144694Z` (21:50:42 IST) | Not expired at this observation; recheck after expiry |
| `activeBuses/Bus01_route_01` | `null` | The stuck node described in #701 is already absent; no End ride early call was made |
| Routes | Nine document IDs, listed below | Six approved QA deletions still remain; preserve the additional `route_02` |
| RTDB public routes and catalog values | QA keys for `qa-balcony-20261008` and `qa-stationary-20261009` remain, alongside `route_01` and `route_02` | Back up before deleting the eight approved QA entries |

The route inventory was:

```text
Route-1
qa-balcony-20261008
qa-stationary-20261006
qa-stationary-20261009
route-subagent-live-express
route-vsfdsdd
route_01
route_011
route_02
```

The project contained one notification channel and five enabled cost policies before the fallback policy was added: Cloud Run requests, Auth SMS, RTDB download, Firestore reads and Cloud Run billable time. The log-volume and missing-tick alerts requested by #701 were not added or verified in this run.

A later repository check during preparation of this record found #609 and #692 merged and `origin/main` advanced to `b3c34d3c`. The other seventeen prerequisites in the initial inventory remained open. A partial set of merges does not satisfy the rollout gate.

## 5. Owner continuation order

1. Resolve the linked GCP billing account's delinquent state. Repeat Scheduler and registry reads and verify a backup upload and download. Keep billing identifiers and backup data private.
2. Recheck current state before applying changes. The service, routes, backups and channel expiry can change while billing is repaired. Confirm #572's budget and notification prerequisites, including delivery.
3. Delete the two paused worker-window jobs after confirming their names and state. Keep the new worker-tick service account without project roles. Create the daily tick job using #701 and the worker-tick procedure in #633; do not force-run it until the endpoint is deployed.
4. After #626 supplies the cleanup policy, confirm the image used by every traffic-serving revision, apply the policy in dry-run mode and inspect the result before enabling deletion. Verify that the `us-central1` repository is empty before deleting it. The observed digest above is evidence from this run, not permission to delete an image without a fresh check.
5. Repeat the legacy RTDB export to the approved private bucket. Download it and compare its hash before deleting data. Use an ETag condition so a concurrent write stops deletion. Keep the instance and deny-all rules, then verify a shallow root read returns `null`.
6. Successfully export Firestore `routes,settings` and the affected staging RTDB nodes before any staging cleanup. Recheck Bus01 and tracker activity. If the live node remains absent, do not manufacture a session to end. Use the admin route deletion flow so bus/device/ride reference guards apply. Delete only the six QA route IDs approved in #577 and their eight QA projection/catalog entries. Preserve `route_02`, `route_01` and `Route-1`; confirm Bus01 stays paused.
7. Recheck Hosting's five-version setting and the rollback channel after its recorded expiry. Complete the log-volume and missing-tick alerts using the #572 notification setup; the fallback policy still needs delivery verification.
8. Wait for every prerequisite PR to land on `main`. Record the approved deploy window on #602, outside service hours, then dispatch Deploy from `main` with staging, `asia-south2` and `deploy_backend=true`. This run did not dispatch or merge anything.
9. Record #701's post-deploy settings, authenticated `/api/health` credential guard, leaf write mode and first accepted worker tick. Keep projection format `full` and inline publishing disabled until their separate measurements permit a manifest PR.
10. Complete the first service-day measurements, outdoor firmware soak and tracker flashing, phone/desktop checks, preview-channel 304 checks, backup restore/retention work, backup-maintainer and fleet-device identification, service schedule, and payer/CA decisions on the linked issues. No physical or financial acceptance was performed in this run.

## 6. Reproducing the read-only checks

Run from the repository root in PowerShell with the intended GCP account. These commands do not deploy, delete data or start a worker tick:

```powershell
gcloud billing projects describe bustrack-be165 --format='value(billingEnabled)'
gcloud scheduler jobs list --project=bustrack-be165 --location=asia-south2
gcloud artifacts repositories list --project=bustrack-be165
gcloud run services describe eki-backend-staging --project=bustrack-be165 --region=asia-south2 --format='json(status.traffic,metadata.annotations,spec.template.metadata.annotations)'
gcloud run revisions describe eki-backend-staging-00010-jz7 --project=bustrack-be165 --region=asia-south2 --format='value(status.imageDigest)'
gcloud iam service-accounts describe eki-worker-tick@bustrack-be165.iam.gserviceaccount.com --project=bustrack-be165 --format='value(email,disabled)'
gcloud projects get-iam-policy bustrack-be165 --flatten='bindings[].members' --filter='bindings.members:eki-worker-tick@bustrack-be165.iam.gserviceaccount.com' --format='value(bindings.role)'
gcloud firestore backups list --project=bustrack-be165 --location=asia-south2 --format='table(state,snapshotTime)'
gcloud storage buckets describe gs://bustrack-be165-eki-backups --format='json(location,uniform_bucket_level_access,public_access_prevention,lifecycle_config)'
gh pr list --repo notnamansinha/Eki --state open --limit 100 --json number,title
```

For Firebase Hosting and Cloud Monitoring REST reads, set the `x-goog-user-project: bustrack-be165` header as well as the Bearer token. The Hosting API rejected the first read without this quota-project header. Never print the token or commit the full API responses: they may include recipients, principals or database content. Review and redact output before attaching evidence to #701.

## 7. Recovery and limitations

The worker-tick service account can be deleted if the daily tick is abandoned, after confirming that no job uses it. The fallback alert can be disabled or removed by its display name after checking for duplicates. Neither change modifies the running backend. No device was flashed, no backend revision was created, and no route or database data was deleted.

The checks are snapshots and do not certify the current project state after their observation time. This record cannot close #701. Publish later execution and service-day results as new evidence rather than rewriting this Historical record.
