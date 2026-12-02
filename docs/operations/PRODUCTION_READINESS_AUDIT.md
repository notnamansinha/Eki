# Production Readiness Audit

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-OPS-011 | 1.1 | Historical | 2026-11-30 |

> Historical evidence: original run dates, commits, measurements and limits below remain authoritative for that run. This documentation update does not rerun the test. See [current testing gates](../testing/README.md).

> Update 2026-11-30: uptime checks are replaced by passive alerts, and an uptime check against Cloud Run is forbidden because it keeps the service awake. App Check stays off at launch. See [cost guardrails](COST_GUARDRAILS.md).

Audit refreshed: 2026-09-14. Scope: every tracked project source,
configuration, documentation, build/deploy and CI surface across firmware,
backend, Firebase and frontend. Generated dependencies/build output were
validated through their manifests/builds rather than treated as maintained
source. Private prompts, credentials, deployment tokens and untracked local
files are intentionally outside the public documentation scope.

## How to use this audit

This is a historical audit, not a live readiness certificate. The original
scope and verification record below are preserved. For maintained behavior use
[architecture](../design/ARCHITECTURE.md), [configuration](../CONFIGURATION.md)
and [frontend](../../frontend/README.md). For October evidence and pending
physical gates use [acceptance index](../testing/README.md); for deployment
closure use [risk register](ARCHITECTURE_RISK_REGISTER.md).

## Outcome

The modular-monolith/RTDB/Firestore design is appropriate for the current university fleet. Live telemetry is already push-based: ESP32 pushes HTTPS; Firebase pushes `onValue`/`onSnapshot` changes. REST commands already use native `fetch`. Switching “polling to fetch” would be conceptually wrong; the only misleading `fetchETAs` function was local math, was renamed, and its redundant timer was removed.

The audit's recorded dependency scan, linters/tests/builds and firmware
compilation passed at its historical baseline. Those results do not certify
the current branch or deployed environment; use current CI and the acceptance
index for later evidence. The repository cannot, by itself, certify radio/GNSS/power behavior or configure university infrastructure; those remain explicit acceptance work.

## Issues corrected in this audit

| Area | Problem | Resolution |
|---|---|---|
| Service worker/security | Network-first cache could store authenticated Firebase/backend responses by URL and replay them across accounts | Firebase/Auth and unknown/API requests are `NetworkOnly`; only explicit public/static resources cache |
| Retention safety | Unset env enabled destructive cleanup | Exact opt-in `RETENTION_SWEEPER_ENABLED=true`, with tests |
| Route planner | Reverse/via slicing could create empty/wrong segments and unordered stops | Pure direction-safe segment builder, via constraint and four behavior tests |
| Settings reliability | Listener could attach before Auth, receive permission denied and never recover | Wait for first auth state, coalesce start, guard stale generations and retry transient errors |
| Ride concurrency | Same bus could start two different route nodes | Transactional deterministic `_active_bus_locks/{busId}`; conditional release/reconciliation |
| Completion race | Delayed old completion could update/delete newer state | Firestore and RTDB completion operations compare session ID transactionally |
| Device provisioning | CLI did not enforce API-equivalent uniqueness/active conflict | Transactional bus/route/device/ride/lock checks; one-time scrypt secret |
| Seed integrity | Maps failure could persist empty route geometry; service-account JSON was unnecessarily mandatory | Fail seed without geometry; support ADC or JSON through shared Admin setup |
| Telemetry observability | Only counts/timestamps; no transmission/write latency evidence | Rolling average/p50/p95/p99 processing, device-to-server and RTDB write metrics plus cache rate |
| Hardware reliability | Unpinned platform/libs, no watchdog, local-only `.clangd`, SSID log | Pinned dependencies, 25 s task watchdog, portable config, no SSID, HTTPS fail-closed |
| Horizontal scale and abuse controls | In-process limits could multiply across replicas and identity traffic could be bucketed only by shared IP | Replica-sharded budgets, identity-aware limiting, startup guardrails and edge/WAF ownership documented |
| Background operations | Fire-and-forget failures were invisible to readiness/monitoring | Bounded background-failure counters, sustained-source health output and episode logging |
| Memory growth | Credential/rate/retry/recovery caches could grow without a hard bound | Capacity-bounded caches and explicit eviction behavior |
| Operations workspace | A separate driver-facing workspace duplicated admin operations | Ride operations are admin-managed and assigned-operator authorization is enforced server-side |
| Hardware latency | Default Wi-Fi power behavior added burst latency | Vehicle-powered modem sleep disabled, fast strongest-AP selection; retry/timeout/buffer retained |
| UI performance | Every visited admin tab stayed mounted with listeners/maps/timers | Mount only active tab; chunks remain browser-cached |
| Firebase Auth / Privacy | Storage-partitioning browsers (Safari/Firefox) broke auth popup/redirect state on web.app | `resolveFirebaseAuthDomain` dynamically resolves same-origin auth helper; CSP mandates `frame-src 'self'` for `/__/auth/iframe` with build-time contract test |
| Deployment integrity | Custom backend or missing auth frame policies could break production deployment silently | `verify-web-backend-contract.mjs` enforces exact CSP connect-src and frame-src contracts during builds |
| RTDB region latency | Default Iowa RTDB instance adds ~300 ms roundtrip latency from India | Issue #169 measured 67.8% lower front-door latency in Singapore candidate (`asia-southeast1`); staged cutover gate and preflight script (`verify:rtdb-instance`) established |
| Telemetry recovery | Transport timeouts delayed next fix by full interval | 250–749 ms immediate retry on first timeout, validated via live 175-request stationary bench (0 errors) |
| ETA correctness/performance | Timer recomputed arrival timestamps from unchanged positions and hid countdown | Recompute only on pushed route/bus change; local 15-second countdown remains |
| Accessibility | Custom listbox keyboard gaps; dialogs lacked complete focus behavior; clickable divs | At that baseline: native select, reusable top-dialog focus trap/restore/Escape/scroll lock, semantic tabs/collapsibles/cards |
| Motion accessibility | JS map interpolation ignored reduced-motion preference | Immediate target update under `prefers-reduced-motion` |
| Coordinate correctness | Truthiness rejected valid zero coordinates | Shared numeric coordinate validation |
| Metadata | Nonexistent/private routes were indexed; protected pages inherited public metadata | Deterministic root-only sitemap, private robots exclusions and per-workspace no-index titles |
| Production configuration | Production build could silently embed an empty/local backend | Strict required-variable and non-local HTTPS validation |
| Documentation | Auth scheme, NTP, env vars, tenancy, paths and data model were incomplete/outdated | Rewritten README/API/hardware/frontend docs plus HLD, LLD, data dictionary, telemetry and test strategy |

## Verification record

- `npm run lint`: passed frontend and backend.
- Backend Vitest: 248 passed, with 7 environment-dependent cases skipped in the local run.
- Frontend Vitest: 93 passed.
- PlatformIO native tests: 26 cases passed.
- Backend TypeScript build: passed.
- Next.js 16.2.12 static production build: passed during final verification. `npm run build:production` remains a separate deployment gate and must be run with every value in `frontend/env.production.example`.
- Workbox/CSP generation: passed; authenticated/default network cache removed.
- `npm audit --omit=dev --omit=optional`: zero vulnerabilities.
- PlatformIO 6.1.19, Espressif32 7.0.1 development firmware build: passed; 48,356/327,680 bytes RAM (14.8%), 949,481/3,145,728 bytes flash (30.2%). The secure fleet build was not uploaded or physically exercised in this refresh.
- Secret-pattern review: no committed device/service secrets; templates/placeholders only.
- Dead-code/dependency scan: no actionable orphan application module; build-entry/optional-runtime tooling explains reported false positives. Admin dormant mounting and then-unused custom select code were removed at that baseline. Current passenger controls use the tested in-app listbox described in the frontend guide.

The skipped rule-integration cases require the Firebase emulators and should be
run before release. No physical bus test was claimed.

## Architecture conclusions

- Keep the brokerless HTTPS ingestion boundary. A broker/microservice/Redis split adds operational failure modes without current scale evidence.
- Keep RTDB as latest-state push and Firestore as durable state. Do not duplicate every coordinate into Firestore.
- Keep server-only ordered lifecycle truth. Do not make browser, driver or dead-reckoned positions authoritative.
- Keep one lease-owned worker across API replicas; alert on lease/readiness and use edge/global limits in multi-instance deployment.
- Use stored polyline/local ETA for predictable cost; clearly treat ETA as heuristic.

## Residual/open production work

These require external authority or physical evidence and were not fabricated as software fixes:

1. Run Firestore/RTDB emulator integration in a Java-enabled environment and archive output.
2. Conduct the complete physical test matrix in [Test strategy](../testing/TEST_STRATEGY.md) and [Live demo runbook](LIVE_DEMO_RUNBOOK.md), including power, GNSS, coverage, CA and concurrent-session faults.
3. Deploy managed backend TLS/DNS near Firebase, WAF/global rate limits, structured logs/alerts, uptime checks and dashboards for `/health` percentiles/rejections/worker lease.
4. Restrict Firebase/Maps keys, enforce App Check after staged validation, use Workload Identity/Secret Manager and rehearse secret/CA rotation.
5. Approve retention/privacy policy, configure backups/export and prove restore.
6. Execute the committed signing-key/secure-first-boot procedure on spare boards and retain Secure Boot V2/flash-encryption evidence; configure immutable signed-release hosting and prove the implemented active-ride gate, wrong-image rejection, healthy confirmation and automatic rollback before routine fleet updates.
7. Validate automotive enclosure, power/EMI/antenna installation and assign maintenance/incident owners.
8. Establish quantified p95/p99 acceptance targets from the real route rather than a laptop/emulator.

Until these are completed, call the repository software-verified and deployment-ready for controlled acceptance—not physically or institutionally certified production.
