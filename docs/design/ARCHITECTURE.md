# Eki Architecture

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-ARC-001 | 2.12 | Current | 2026-12-22 |

## 1. Introduction

### 1.1 Purpose and scope

This document is the architecture description of Eki, a campus bus tracking system, in the style of ISO/IEC/IEEE 42010 [1]. It names the stakeholders and their concerns and describes the system through context, container, deployment and runtime views. The context and container views follow the C4 model [2].

Detail lives in other documents:

| Topic | Document |
|---|---|
| Subsystems, ride lifecycle, roles, failure handling | [High-level design](HIGH_LEVEL_DESIGN.md) |
| Modules and source files | [Low-level design](LOW_LEVEL_DESIGN.md) |
| Map matching, stop progression, liveness | [Tracking algorithms](TRACKING_ALGORITHMS.md) |
| Which store holds what | [Storage architecture](../data/STORAGE_ARCHITECTURE.md) |
| Fields and access rules | [Firebase data model](../data/FIREBASE_DATA_MODEL.md) |
| Requirements | [Software requirements specification](../requirements/SOFTWARE_REQUIREMENTS_SPECIFICATION.md) |
| Trust boundaries | [Security architecture](../security/SECURITY_ARCHITECTURE.md) |
| Terms | [Glossary](../GLOSSARY.md) |

### 1.2 System summary

An ESP32 tracker in each bus reads a NEO-M8N GNSS (satellite positioning) receiver and posts a fix over HTTPS about once per second to an Express backend. The backend authenticates the device, writes the fix to Firebase Realtime Database (RTDB) and matches it to the bus route. A background worker, which runs in exactly one backend process at a time, advances the ride through its ordered stops and records ride history in Cloud Firestore. Passengers and administrators use a Next.js progressive web app (PWA) served by Firebase Hosting. The PWA receives live bus state through Firebase SDK listeners and sends commands to the backend over HTTPS. Terms are defined in the [glossary](../GLOSSARY.md).

Current state: every green push to `main` deploys the web app and database rules to the staging Firebase project. The staging backend runs on the Cloud Run service `eki-backend-staging` in `asia-south2`, which runs one instance at most and whose manifest enables the lease-owned workers (Section 5.2), and no production environment exists yet. Stop progress is validated on simulated rides only, and fleet firmware security is not yet proven on hardware. The [cost model](../cost/COST_MODEL.md#11-summary) estimates USD 80 to 87 a month for a three-bus pilot and USD 441 to 554 a month for a ten-bus campus service. Both totals price a workstation backend behind an ngrok tunnel, because the Cloud Run unit prices are not yet confirmed. The [risk register](../operations/ARCHITECTURE_RISK_REGISTER.md#11-summary) lists what remains open.

## 2. Stakeholders and concerns

| Stakeholder | Concerns | Views |
|---|---|---|
| Passenger | Where the bus is, when it arrives, whether the position is live, boarding and ride messages | Sections 3, 6.1, 7 |
| Administrator (transport office) | Fleet, device and route configuration; ending and resuming rides; feedback and ride history; who may do what | Sections 3, 6.3 |
| Operator (bus driver, role `driver`) | Assignment to a bus; rides that start without manual steps | Sections 3, 6.2 |
| Deployment owner (university IT) | Hosting, availability, database region, credentials, cost, data retention | Sections 5, 7 |
| Developer | Container boundaries, technology versions, recorded decisions | Sections 4, 8, 9 |
| Device provisioner | Device credentials, signed firmware, trusted root certificate, backend origin | Sections 4, 5 |

## 3. System context view

```mermaid
flowchart TB
    passenger["Passenger<br/>[Person]<br/>Finds a bus, boards, follows the ride"]
    admin["Administrator<br/>[Person]<br/>Manages fleet, routes and rides"]
    operator["Operator<br/>[Person]<br/>Drives one assigned bus"]
    subgraph eki["Eki [Software system]"]
        tracker["ESP32 tracker<br/>[Device in the bus]<br/>Reads GNSS, posts fixes"]
        app["Eki web app and backend<br/>[Software]<br/>Live map, ride lifecycle, administration"]
    end
    firebase["Firebase<br/>[External system]<br/>Authentication, Hosting, RTDB, Firestore"]
    maps["Google Maps Platform<br/>[External system]<br/>Maps JavaScript, Routes and Places APIs"]
    passenger -->|"Uses the PWA over HTTPS"| app
    admin -->|"Uses the PWA over HTTPS"| app
    operator -.->|"Assigned to a bus, may call the operator API"| app
    tracker -->|"Posts fixes over HTTPS"| app
    app -->|"Signs in users, serves the app, stores state"| firebase
    app -->|"Draws maps, computes routes, searches places"| maps
```

Figure 1. System context (C4 level 1).

Passengers and administrators sign in with Google through Firebase Authentication and use the PWA. Operators are the bus drivers. Each has a record in the `drivers` collection and the `driver` role: automatic service start requires exactly one operator assigned to the bus, and the operator API accepts an operator's commands for that bus. The web app has no operator workspace; a signed-in operator opens the passenger workspace. The tracker firmware is part of Eki and is maintained in `hardware/`. Firebase and Google Maps Platform are external services operated by Google.

## 4. Container view

```mermaid
flowchart LR
    subgraph bus["Bus"]
        fw["Tracker firmware<br/>[C++, Arduino and ESP-IDF on ESP32]"]
    end
    subgraph hosting["Firebase Hosting"]
        pwa["Web app<br/>[Next.js static export, React]"]
    end
    subgraph proc["Backend process [Node.js 26 container]"]
        api["HTTP API<br/>[Express 5]"]
        workers["Lease-owned workers<br/>[same process]"]
    end
    auth["Firebase Authentication"]
    rtdb[("Realtime Database<br/>live state")]
    fs[("Cloud Firestore<br/>configuration, recovery, history")]
    maps["Google Maps Platform"]
    fw -->|"POST telemetry, Device secret"| api
    pwa -->|"REST commands, Firebase ID token"| api
    pwa -->|"Google sign-in"| auth
    pwa -->|"Listeners on public live views"| rtdb
    pwa -->|"Listeners and reads, feedback writes"| fs
    pwa -->|"Maps JavaScript API"| maps
    api -->|"Verify tokens, set claims"| auth
    api -->|"Transactions on activeBuses"| rtdb
    api -->|"Sessions, locks, fleet, routes"| fs
    api -->|"Routes API, Places API"| maps
    workers -->|"Listen to activeBuses, publish public views"| rtdb
    workers -->|"Checkpoints, history, retention"| fs
```

Figure 2. Containers (C4 level 2).

| Container | Responsibility | Technology and location |
|---|---|---|
| Tracker firmware | Parses NMEA from the NEO-M8N at 9,600 baud, filters fixes by age and HDOP, classifies motion, queues up to 100 samples, posts telemetry over Wi-Fi with a pinned root certificate | `hardware/`, PlatformIO, ESP32 |
| Web app | Passenger workspace (`/passenger`), administrator workspace (`/admin`), feedback review (`/feedback`) and a guide to adding Eki to the home screen (`/install`); live map, ETA and liveness computed in the browser; one light Ahmedabad University brand palette for both workspaces (`frontend/src/app/brand-theme.css`), except the dark Admin Live Ops panel (see the [UI design system](UI_DESIGN_SYSTEM.md)); Workbox service worker that never caches authenticated responses | `frontend/`, static export to `frontend/out` |
| HTTP API | Device telemetry, diagnostics and firmware endpoints; ride session, fleet, route, settings, messaging and privacy endpoints; `/live`, `/health` and admin-only `/api/health`; every `/api` response defaults to `Cache-Control: no-store` | `backend/src/server.ts`, container image `backend/Dockerfile` (`node:26.13.0-alpine3.23`) |
| Lease-owned workers | Trip-state engine with stale presence sweep, public live projection, retention sweeper, privacy deletion, abandoned-ride reconciler, fleet authorization reconciliation. They run only in the process that holds the Firestore lease `_worker_leases/trip-state-worker` | `backend/src/services/workerCoordinator.ts` |
| Firebase Authentication | Google sign-in; custom claims `role`, `admin`, `driverId`, `assignedBusId`, `authorizationVersion` set only by the backend | Managed |
| Realtime Database | Latest live state per bus and route (`activeBuses`, backend-only), browser projections (`publicRouteBuses`, `liveRouteCatalog`, `activeRouteGeometry`) and internal nodes | Managed |
| Cloud Firestore | Fleet and route configuration, ride sessions and history, recovery records, locks, messages, feedback, operation records | Managed |

Every backend process serves HTTP and processes the telemetry it receives, including map matching and automatic ride admission. Lifecycle and cleanup work runs in exactly one process at a time; see [worker leadership](../operations/WORKER_LEADERSHIP.md). Devices hold no Firebase credentials, and browsers cannot write live state.

## 5. Deployment view

### 5.1 Environments

| Environment | Firebase project | Deployed by | What is deployed | Web origin |
|---|---|---|---|---|
| Staging (GitHub environment `staging`) | `bustrack-be165`, also the `.firebaserc` default | `.github/workflows/deploy.yml` after a successful "Production verification" run on a push to `main`, or a manual dispatch from `main` | Hosting, Firestore rules and indexes, RTDB rules; the backend to Cloud Run only by the manual job `deploy-backend-staging` | `https://bustrack-be165.web.app` |
| Production (GitHub environment `production`) | `eki-production`, named in the workflow but not yet provisioned | Manual dispatch from `main`. Approval depends on required reviewers on the `production` environment, which does not exist yet ([CI, deployment and releases](../operations/CI_CD_AND_RELEASES.md#55-repository-settings)). The job stops at its RTDB deploy-target check, because `.firebaserc` maps no `rtdb` target for `eki-production` | Hosting, Firestore rules and indexes, RTDB rules; the workflow has no production backend job | `https://eki-production.web.app` |
| Local development | A developer's own Firebase project; emulators for rules and browser suites | `npm run dev` | Frontend on port 3000; backend on `PORT`, 4000 by default (`backend/.env.example` sets 8080) | `http://localhost:3000` |

The deploy workflow uses Node.js 24 and `firebase-tools@15.14.0`. Before a client release it checks that `.firebaserc` maps the `rtdb` deploy target to an instance for the project (`scripts/verify-rtdb-deploy-target.mjs`), verifies that the backend and frontend RTDB URLs name the same instance in the region that `RTDB_EXPECTED_REGION` names (`npm run verify:rtdb-instance -- --require-region`), builds the web app in strict production mode, and turns off App Check enforcement. The production job always checks the live backend contract (`npm run verify:web-backend-contract`); the staging job checks it only on a dispatch that also deploys the backend. The workflow then deploys the Firestore indexes, waits for them to build, and deploys Hosting, the Firestore rules and the RTDB rules (`database:rtdb`). It deploys the backend only through the optional manual job `deploy-backend-staging`, which builds the image, applies the manifest as a candidate revision, gates it on `/health` and then moves traffic to it. The CI job `backend-image` in `.github/workflows/ci.yml` builds the container image, scans it and boot-tests `/live` and `/health`. The recorded field tests use `bustrack-be165` [3].

| Store | Instance | Location | Evidence |
|---|---|---|---|
| RTDB | `bustrack-be165-asia-rtdb`, the `rtdb` deploy target in `.firebaserc` | `asia-southeast1` (Singapore) | [RTDB region decision](RTDB_REGION_LATENCY_DECISION.md), cutover of 2026-11-02 |
| Firestore | Default database | `asia-south2` (Delhi) | [Non-motion inventory of 2026-10-11](../testing/LIVE_NON_MOTION_INVENTORY_2026_10_11.md) |

### 5.2 Current backend hosting

```mermaid
flowchart LR
    phone["Browser"]
    esp["ESP32 tracker"]
    subgraph gcp["Google Cloud project behind bustrack-be165"]
        run["Cloud Run eki-backend-staging<br/>asia-south2, NODE_ENV=production<br/>one instance at most, lease-owned workers"]
        sm["Secret Manager<br/>google-maps-server-key"]
    end
    subgraph fb["Firebase project bustrack-be165"]
        host["Hosting<br/>static files, no rewrites"]
        authn["Authentication"]
        db1[("RTDB<br/>asia-southeast1")]
        db2[("Firestore<br/>asia-south2")]
    end
    maps["Google Maps Platform<br/>Routes API, Places API"]
    phone -->|"Static app"| host
    phone -->|"REST commands"| run
    esp -->|"Telemetry"| run
    sm -->|"GOOGLE_MAPS_API_KEY"| run
    run --> authn
    run --> db1
    run --> db2
    run --> maps
    phone -->|"SDK listeners"| db1
    phone -->|"SDK listeners"| db2
```

Figure 3. Staging deployment.

The staging web app sends its REST commands to the Cloud Run service `eki-backend-staging` in `asia-south2`, and trackers post telemetry to the same origin. The manual job `deploy-backend-staging` deploys the service from [`deploy/cloud-run/staging.service.yaml`](../../deploy/cloud-run/staging.service.yaml) ([CI, deployment and releases](../operations/CI_CD_AND_RELEASES.md#52-steps)). The manifest runs the backend container with `NODE_ENV=production`, which trusts one forwarded hop by default, and sets `WORKER_ENABLED=true`. It allows at most one instance (revision `minScale` 0, `maxScale` 1), bills CPU per request (`run.googleapis.com/cpu-throttling: "true"`), limits each request to 60 s, and reads the Maps server key from the Secret Manager secret `google-maps-server-key`. The worker handoff to Cloud Run was rehearsed on staging ([issue #374](https://github.com/notnamansinha/Eki/issues/374)).

The service is request-billed and its minimum instances are pinned to 0, so the lease-owned workers run only while an instance is up: the first telemetry from a tracker starts an instance, that authenticated request starts its workers ([issue #591](https://github.com/notnamansinha/Eki/issues/591); an administrator request, a deletion request or the daily tick also does), it becomes the worker leader until it idles, and it stops 15 to 17 minutes after the last request ([staging runtime configuration](../operations/STAGING_RUNTIME_CONFIG.md#2-project-facts)). CPU is throttled between requests, so worker timers advance only while a request or a health probe is handled. The Cloud Scheduler jobs `eki-workers-up` and `eki-workers-down` are retired ([issue #573](https://github.com/notnamansinha/Eki/issues/573) D3). Because the service may be scaled to zero or closed to public calls, `deploy-staging` checks the live backend contract only on a dispatch that also deploys the backend (Section 5.1).

Clients call the service on its own origin. `firebase.json` defines no Hosting rewrites, so Hosting serves only static files. A preview-channel trial of rewrites for `/api/**`, `/health` and `/live` added latency and showed the backend a Google egress address instead of the caller's, which would merge the per-IP rate-limit buckets ([issue #372](https://github.com/notnamansinha/Eki/issues/372), [client IP](../operations/STAGING_RUNTIME_CONFIG.md#7-client-ip)). Before any rewrite is released, `npm run verify:hosting-rewrites -- --hosting <origin>` ([`scripts/verify-hosting-rewrites.mjs`](../../scripts/verify-hosting-rewrites.mjs)) checks it with GET requests only. Hosting must forward `/live`, `/health` and `/api/**` to the backend together with the `Authorization` header, API responses must carry `Cache-Control: no-store`, pages, `/sw.js` and `/__/auth/handler` must still come from Hosting, and an unknown page must not reach the backend. With `--direct <origin>` the script also reports the latency that Hosting adds.

The backend origin is compiled into both clients: `NEXT_PUBLIC_BACKEND_URL` in the web build and `BACKEND_URL` in the ignored `hardware/include/secrets.h`, whose template `hardware/include/secrets.example.h` names the Cloud Run origin. Moving the backend therefore requires a web rebuild and a reflash of every tracker. Trackers flashed with the ngrok tunnel origin cannot reach the backend until they are reflashed; a workstation backend behind a tunnel remains a bench and demonstration option ([ngrok tunnel](../operations/NGROK_TUNNEL.md)). One tracker was reflashed with the Cloud Run origin on 2026-11-02 ([issue #427](https://github.com/notnamansinha/Eki/issues/427)); the remaining device checks are in [issue #430](https://github.com/notnamansinha/Eki/issues/430). While a tracker cannot reach the backend, it queues and retries, Firebase listeners keep serving the last published state, and the PWA marks buses as delayed and then lost (Section 7).

### 5.3 Proposed managed backend

Partly implemented: the staging service exists (Section 5.2), and Hosting rewrites were evaluated and not adopted ([issue #372](https://github.com/notnamansinha/Eki/issues/372)); the worker handoff was rehearsed on 2026-11-02 and the manifest enables the workers ([issue #374](https://github.com/notnamansinha/Eki/issues/374)), and one tracker has the new origin; the fleet reflash and production are not done. The target is to run the existing container on Cloud Run in the Google Cloud project behind `bustrack-be165`, reach it on its own origin or a stable API domain, and keep the existing Authentication, Firestore and RTDB. The workers were written to run outside request lifetimes. Production is to use the same settings as staging ([issue #573](https://github.com/notnamansinha/Eki/issues/573) D1): request-billed CPU, a service minimum of 0 and no Cloud Scheduler jobs. Worker timers then advance only while a request or a health probe is handled, and nothing runs while the service is scaled to zero (Section 5.2); [issue #573](https://github.com/notnamansinha/Eki/issues/573) D2 accepts this. A daily wake on days without trips is left to [issue #591](https://github.com/notnamansinha/Eki/issues/591). Cloud Run needs a billing account linked to the Firebase project, which moves it to the Blaze plan [4]. The backend release workflow with rollback exists. Before the tunnel can be retired, every tracker needs the new origin and the checks in [issue #430](https://github.com/notnamansinha/Eki/issues/430) need to pass ([issue #378](https://github.com/notnamansinha/Eki/issues/378)). Production hosting is tracked in [issue #122](https://github.com/notnamansinha/Eki/issues/122).

### 5.4 Backup backend image and VPS host

The workflow "Publish backend image" (`.github/workflows/publish-backend-image.yml`) keeps a second way to run the same backend container; the Cloud Run deploy does not use it. It runs after a successful "Production verification" run on a push to `main` in this repository, or on a manual dispatch from `main`, and skips itself until the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` exist. It refuses a commit that `main` does not contain, builds `backend/Dockerfile`, applies the same Trivy policy as the CI job `backend-image` (critical and high findings with a fix fail the run), and pushes `<user>/eki-backend:<commit-sha>` to Docker Hub. It moves the `latest` tag only while that commit is still the head of `main`.

[`deploy/vps/docker-compose.yml`](../../deploy/vps/docker-compose.yml) runs that image on any Docker host. It takes the image from `EKI_BACKEND_IMAGE` and the backend variables from `deploy/vps/backend.env`, binds port 8080 to `127.0.0.1` only, for a TLS reverse proxy in front of it, and restarts the container unless it was stopped. Such a host supplies Firebase credentials through `FIREBASE_SERVICE_ACCOUNT`, sets `TRUST_PROXY=1` behind one proxy, and needs a web build whose `NEXT_PUBLIC_BACKEND_URL` names its HTTPS origin. When a VPS backend and the Cloud Run service use the same Firebase project with workers enabled, they share one Firestore worker lease, and only the holder runs the workers ([VPS backup path](../../deploy/vps/README.md), [worker leadership](../operations/WORKER_LEADERSHIP.md)).

## 6. Runtime views

### 6.1 Telemetry to the passenger map

```mermaid
sequenceDiagram
    autonumber
    participant T as ESP32 tracker
    participant A as HTTP API
    participant R as RTDB
    participant W as Leader worker
    participant F as Firestore
    participant P as Passenger PWA
    T->>A: POST /api/devices/{deviceId}/telemetry
    A->>A: Check 512 B body, verify Device secret, apply rate limit
    A->>R: Transaction on activeBuses/{busId}_{routeId}
    A-->>T: 202 accepted, or 200 for a duplicate
    A->>R: Matched position, written after the response
    R-->>W: child_changed on activeBuses
    W->>F: Lifecycle checkpoint when stop progress changes
    W->>R: Lifecycle fields, then publicRouteBuses/route:{routeId}
    R-->>P: Listener delivers the public bus record
    P->>P: Draw marker, compute ETA and liveness locally
```

Figure 4. Telemetry path.

The registry in Firestore, not the device, decides which bus and route a device serves. The RTDB transaction rejects older or duplicate timestamp and sequence pairs. Map matching, rerouting and automatic ride admission run after the response, so a slow Google or Firestore call does not delay the tracker. The public projection copies an allow-listed subset of fields; passengers read only their route's projection.

### 6.2 Ride start, progress and completion

```mermaid
sequenceDiagram
    participant A as HTTP API
    participant F as Firestore
    participant R as RTDB
    participant W as Leader worker
    Note over A: Qualified fix for a bus with no session
    A->>F: Transaction creates ride_sessions record and _active_bus_locks/{busId}
    A->>R: Transaction claims the activeBuses node for the session
    A->>F: Writes active_rides recovery record once direction is known
    loop Each accepted fix
        W->>W: Compare position with the next expected stop
        W->>F: Transaction stores checkpoint and newly reached stops
        W->>R: Guarded update of tripState and currentStopIndex
    end
    W->>F: Transaction writes completed_trips, completes session, releases lock
    W->>R: Marks node completed if the session still owns it
    Note over W: After a stopped dwell at the terminal, 30 s by default, the worker arms the return trip
```

Figure 5. Ride lifecycle at runtime.

A ride starts automatically from the first qualified fix ([automatic GNSS service](../operations/AUTOMATIC_GNSS_SERVICE.md)). The same internal operation serves the protected ride-session API, which an administrator uses for Resume tracking. The worker always commits progress to Firestore before it publishes the new stop index to RTDB. States and transitions are in the [high-level design](HIGH_LEVEL_DESIGN.md#4-ride-lifecycle).

### 6.3 Administrator ends a ride early

```mermaid
sequenceDiagram
    participant U as Administrator PWA
    participant A as HTTP API
    participant F as Firestore
    participant R as RTDB
    participant W as Leader worker
    participant P as Passenger PWA
    U->>A: POST /api/shifts/stop with Firebase ID token
    A->>A: Verify token, admin claims and current authorizationVersion
    A->>F: Transaction marks session interrupted, removes recovery and lock, pauses automatic start
    A->>R: Transaction removes ride fields if the session still owns the node
    A-->>U: 200 stopped
    R-->>W: child_changed on activeBuses
    W->>R: Republishes publicRouteBuses without the ride
    R-->>P: Bus is no longer shown in service
```

Figure 6. Administrator command.

Ride commands follow this pattern: bearer-token verification, a fresh check of the caller's authority, a Firestore transaction guarded by the session ID, then a guarded RTDB transaction. The pause stops further fixes from starting a new ride until the bus is back at its route's first stop, an administrator uses Resume tracking, or the assigned operator starts the ride again.

## 7. Quality attributes

The repository defines no end-to-end service level. The [test strategy](../testing/TEST_STRATEGY.md) leaves acceptance targets to the university owners. The table lists the targets and bounds that the code and decision records state.

| Attribute | Target or bound | Source | Status |
|---|---|---|---|
| Live position latency | Moving sample to first marker paint: p95 at most 2 s, p99 at most 5 s | [Realtime transport decision](REALTIME_TRANSPORT_DECISION.md) | Preregistered experiment target; not yet measured on a moving bus |
| Reconnect | Connected and fresh painted sample, each within 5 s of network restoration | Same | Not yet measured |
| Chat delivery | Send to listener: p95 at most 1 s, p99 at most 3 s | Same | Not yet measured |
| Liveness | "GPS signal lost" on the firmware loss packet; "Updates delayed" after 12 s; "Live tracking lost" after 30 s; last known point dropped after 300 s by default (`NEXT_PUBLIC_BUS_EXPIRY_MS`), or 90 min for a ride in service | [Tracking algorithms](TRACKING_ALGORITHMS.md#9-live-bus-health) | Implemented; evaluated in the browser on the server timeline |
| Device timing | 1 s evaluation and heartbeat; 1 s connect, 1.5 s request and 10 s TLS handshake timeouts; retries from 1 to 30 s with jitter | `hardware/include/telemetry_policy.h` | Implemented; see [telemetry deadlines](../operations/TELEMETRY_DEADLINES.md) |
| Ingestion bounds | 512 B telemetry body; 8 s response budget; 5 s per dependency | `backend/src/server.ts`, `backend/src/lib/executionDeadline.ts` | Implemented |
| Worker failover | Lease of 45 s renewed every 15 s; graceful shutdown within 10 s | `backend/src/services/workerCoordinator.ts`, `backend/src/server.ts` | Implemented; see [worker leadership](../operations/WORKER_LEADERSHIP.md) |
| Readiness | RTDB probe every 30 s and Firestore probe every 60 s (from the last lease renewal on the leader), 5 s timeout, results expire after 75 s | `backend/src/server.ts`, `backend/src/lib/healthState.ts` | Implemented |
| Region move | Singapore median and p95 at least 30% better than Iowa before cutover | [RTDB region decision](RTDB_REGION_LATENCY_DECISION.md) | Staging moved on 2026-11-02 without the gate; transport legs are measured in [Cloud Run latency, 2 November](../testing/CLOUD_RUN_LATENCY_2026_11_02.md) |
| Retention | Terminal ride sessions, completed trips and feedback 180 days; operation records 90 days | `backend/src/services/retentionSweeper.ts` | Implemented; see [storage architecture](../data/STORAGE_ARCHITECTURE.md) |
| Cost | No Google Maps call per fix; at most one Dynamic Maps load per page load that shows a map; Firestore written on lifecycle and presence changes, not per fix; ETA computed in the browser | [Cost model](../cost/COST_MODEL.md), [EKI-ADR-004](GOOGLE_MAP_REUSE_DECISION.md) | Implemented; the billing effect of map reuse is not yet confirmed in the Cloud Console |

## 8. Technology stack

Declared versions come from the `package.json` files, the GitHub workflows, `backend/Dockerfile`, `hardware/platformio.ini` and `hardware/requirements.txt`; locked versions come from `package-lock.json`.

| Layer | Technology | Declared | Locked |
|---|---|---|---|
| Runtime | Node.js | `node-version: 24` in the CI, QA and deploy workflows; backend image `node:26.13.0-alpine3.23`, pinned by digest | 26.13.0 in the image |
| Language | TypeScript | backend `^6.0.3`, frontend `^6` | 6.0.3 |
| Web framework | Next.js | `^16.4.1` | 16.4.3 |
| UI library | React, React DOM | `19.3.1` | 19.3.1 |
| Styling | Tailwind CSS | `^4` | 4.3.3 |
| Maps in the browser | `@vis.gl/react-google-maps` | `^1.10.1` | 1.10.1 |
| Firebase web SDK | `firebase` | `^13.1.0` | 13.1.0 |
| Service worker | Workbox | `^7.4.1` | 7.4.1 |
| HTTP server | Express | `^5.3.0` | 5.3.0 |
| Firebase server SDK | `firebase-admin` | `^14.5.0` | 14.5.0 |
| Security middleware | Helmet, `express-rate-limit` | `^8.3.0`, `^8.7.1` | 8.3.0, 8.7.1 |
| Logging and tracing | Pino, OpenTelemetry Node SDK | `^10.4.0`, `^0.300.0` | 10.4.0, 0.300.0 |
| Unit and component tests | Vitest | `^4.1.12` | 4.1.12 |
| Browser tests | Playwright | `^1.65.2` | 1.65.2 |
| Firmware platform | PlatformIO `espressif32`, board `esp32dev` | `espressif32@7.0.1`; CI installs `platformio==6.2.0` from `hardware/requirements.txt` | Pinned |
| Firmware libraries | TinyGPSPlus, ArduinoJson | `1.1.0`, `7.4.3` | Pinned |
| Deployment CLI | Firebase CLI | `firebase-tools@15.14.0` | Pinned |

## 9. Key decisions

| Decision | Reason | Record |
|---|---|---|
| Deliver live state through Firebase SDK listeners; add no SSE, WebSocket, GraphQL or webhook interface | Firebase already supplies authentication, reconnection and fan-out; no client needs another transport | [EKI-ADR-001](REALTIME_TRANSPORT_DECISION.md), Accepted |
| Place RTDB in Singapore (`asia-southeast1`); staging moved on 2026-11-02 | Front-door probes favoured Singapore; the cutover gate's database and listener measurements were not run before the move | [EKI-ADR-002](RTDB_REGION_LATENCY_DECISION.md), Current |
| Keep `activeBuses/{busId}_{routeId}` as the single atomic live record; browsers read a projection | No measurement shows single-node transaction contention | [EKI-ADR-003](TELEMETRY_STATE_PARTITION_DECISION.md), Accepted |
| Reuse one Google map instance per page with `reuseMaps`; keep React keys and mount gates; keep the Google basemap for passengers for now | Each constructed map is a billed Dynamic Maps load; reuse removes the load on every route, direction, bus, tab and editor change without changing per-ride state | [EKI-ADR-004](GOOGLE_MAP_REUSE_DECISION.md), Accepted |
| Ship the web client in English only, left to right, with no translation layer; show text that people enter in any script as typed | No user or owner has asked for another language; 320 px reflow of non-Latin and long-word text is tested instead | [EKI-ADR-005](LOCALE_SCOPE_DECISION.md), Proposed |
| Trackers push HTTPS to the backend; no message broker; no Firebase credentials on devices | One observable trust boundary for a small fleet | [High-level design](HIGH_LEVEL_DESIGN.md#7-design-rationale) |
| One lease-owned worker owns lifecycle and cleanup | Prevents duplicate stop progression and deletion across processes | [Worker leadership](../operations/WORKER_LEADERSHIP.md) |
| Stored route geometry and browser-side ETA | No routing call per fix | [Tracking algorithms](TRACKING_ALGORITHMS.md) |

## 10. Constraints and risks

- The staging backend depends on one Cloud Run instance without failover, and the workers run only while that instance is up (Section 5.2). Production hosting is not in place.
- RTDB is in Singapore while the backend and Firestore are in Delhi, so every backend RTDB operation crosses between the two regions. The cutover gate in [EKI-ADR-002](RTDB_REGION_LATENCY_DECISION.md) was not run before the move.
- The 40 m arrival corridor and the matcher's speed check are validated on synthetic tracks only ([field-ride repairs of 2026-10-29](../testing/PASSENGER_FIELD_RIDE_REPAIRS_2026_10_29.md)). Moving-bus acceptance is open.
- Retention periods need approval by the university's data owner before production use.

Open risks with closure conditions are in the [architecture risk register](../operations/ARCHITECTURE_RISK_REGISTER.md); deployment prerequisites are in the [university deployment checklist](../operations/UNIVERSITY_DEPLOYMENT_CHECKLIST.md).

## 11. References

[1] ISO/IEC/IEEE 42010:2022, "Software, systems and enterprise: Architecture description."

[2] S. Brown, "The C4 model for visualising software architecture," c4model.com. Accessed: 2026-10-30.

[3] Eki, "Live non-motion inventory, 2026-10-11," [docs/testing/LIVE_NON_MOTION_INVENTORY_2026_10_11.md](../testing/LIVE_NON_MOTION_INVENTORY_2026_10_11.md).

[4] Google, "Serve dynamic content and host microservices with Cloud Run," firebase.google.com/docs/hosting/cloud-run. Accessed: 2026-10-30.
