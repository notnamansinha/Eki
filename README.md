# Eki Campus Bus Tracking

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-GEN-001 | 2.0 | Current | 2026-12-15 |

Eki tracks university buses in real time. An ESP32 tracker with a NEO-M8N GNSS receiver in each bus sends its position to an Express backend, which runs each ride through its stops in order and publishes live state through Firebase. Passengers follow buses and board rides in a progressive web app; administrators manage routes, the fleet and ride operations.

https://github.com/user-attachments/assets/4a55223e-c014-4ae8-a8c9-92db10e9e29a

Video 1. The passenger app in 1 min 58 s: the first-login tour, live routes and the map, stop estimates, driver chat, choosing your stops, a ride to campus (time-lapse), arrival, rating the ride, route schedules and the profile. The bus in the video is scripted.

## 1. Features

| Role | What Eki provides |
|---|---|
| Passenger | Routes with live buses, the bus position with live health ("Updates delayed", "GPS signal lost", "Live tracking lost"), stop estimates and progress, published route schedules with a time for each stop, boarding when the bus reaches the passenger's stop, with no code and no passenger location, ride chat, ride feedback, account deletion, and an install page (`/install`) with home-screen steps for Android and iPhone |
| Administrator | **Live Ops** map with delay, chat, **End ride early** and **Resume tracking**; route editor with Google road geometry; vehicles and operators; ride history with stop evidence; feedback review; passenger-facing service hours, no-bus message, announcement banner and route schedules |
| Operator | No browser action needed: the operator's assignment to a bus lets the tracker start, advance and complete rides automatically |
| Tracker | Authenticated HTTPS telemetry once per second, GNSS loss reporting, signed fleet firmware and signed over-the-air updates |

## 2. How data moves

```mermaid
flowchart LR
  GNSS[NEO-M8N receiver] --> ESP[ESP32 tracker]
  ESP -->|HTTPS telemetry| API[Express backend]
  API -->|live record| RTDB[(Realtime Database)]
  API <-->|routes, fleet, ride sessions| FS[(Firestore)]
  WORKER[Worker in one backend process] -->|ride state and history| FS
  WORKER -->|passenger projection| RTDB
  RTDB -->|listeners| WEB[Next.js PWA]
  FS <-->|reads, feedback| WEB
  WEB -->|authenticated HTTP commands| API
```
Figure 1. Telemetry path from the receiver to the browser.

The backend takes each tracker's bus and route from the device registry, never from the device. Browsers never read raw live records: passengers subscribe to a per-route projection that the worker writes. Commands such as route edits, boarding and ending a ride go through authenticated HTTP; feedback is written directly to Firestore under security rules. The [architecture](docs/design/ARCHITECTURE.md) document describes the full design.

## 3. Quick start

### 3.1 Prerequisites

- Git, and Node.js 24 with its bundled npm (the CI version).
- A Firebase development project with Google sign-in, Firestore, Realtime Database and a web app, plus Google Maps browser and server keys.
- Java 21 for Firebase rules tests; Python 3.12 and PlatformIO 6.2.0 (pinned in `hardware/requirements.txt`) for firmware work.
- Docker, only for the backend container image (`docker build -f backend/Dockerfile .` from the repository root) and the optional observability stack. The image runs Node.js 26 on Alpine Linux, pinned by digest in `backend/Dockerfile`.

### 3.2 Install and configure

From the repository root, in PowerShell:

```powershell
npm ci
Copy-Item backend/.env.example backend/.env
Copy-Item frontend/env.production.example frontend/.env.local
```

Both templates hold production values. Edit them as described in [getting started](docs/GETTING_STARTED.md#4-configure-the-backend): at minimum `NODE_ENV=development`, `PORT=4000` and `CORS_ORIGIN=http://localhost:3000` in the backend file, and the Firebase, Maps and `NEXT_PUBLIC_BACKEND_URL=http://localhost:4000` values in the frontend file. The [configuration reference](docs/CONFIGURATION.md) lists every variable.

### 3.3 Run and check

```powershell
npm run dev
Invoke-RestMethod http://localhost:4000/health
```

Open `http://localhost:3000`. The health check returns `status: ok` when the backend reaches Firestore and RTDB; HTTP 503 with `status: degraded` means the credentials or the RTDB URL need fixing. [Getting started](docs/GETTING_STARTED.md) continues with an administrator account, routes, buses, operators, a tracker and a walkthrough of each role.

## 4. Repository map

| Path | Contents |
|---|---|
| `frontend/` | Next.js 16 and React 19 static-export PWA: passenger and admin workspaces, which share an Ahmedabad University brand theme |
| `backend/` | Express 5 API, telemetry ingestion, ride lifecycle worker and admin command-line tools |
| `hardware/` | ESP32 firmware (PlatformIO, Arduino and ESP-IDF), native tests, fleet build verification scripts and the PlatformIO pin that CI installs (`requirements.txt`) |
| `e2e/` | Playwright browser suites with synthetic Firebase and Maps fixtures |
| `qa/` | Acceptance maps that link requirements to tests, and evidence guides |
| `scripts/` | Build, CSP, deployment preflight, documentation, QA, benchmark, field capture, artwork optimisation and trace analysis scripts, and tests for the workflows and the Cloud Run manifest |
| `tools/` | `next-lint-glob`, a local replacement for the `fast-glob` dependency of the Next.js ESLint plugin |
| `observability/` | Optional local OpenTelemetry Collector and Jaeger stack, and a Grafana dashboard |
| `deploy/` | Cloud Run service manifest for the staging backend (`cloud-run/staging.service.yaml`) and a Docker Compose backup path that runs the published backend image on a VPS (`vps/`) |
| `docs/` | Documentation set, including generated mirrors of Markdown files kept beside the code |
| `.github/` | Workflows (CI, CodeQL, scheduled QA, deployment, backend image publishing and footer removal), Dependabot configuration, `CODEOWNERS`, and issue and pull request templates |
| `firestore.rules`, `database.rules.json`, `firestore.indexes.json` | Firebase security rules and indexes |

## 5. Documentation

The [documentation index](docs/README.md) lists every document with reading paths by role. Start with [getting started](docs/GETTING_STARTED.md), the [glossary](docs/GLOSSARY.md) and the [architecture](docs/design/ARCHITECTURE.md). Evaluators and budget owners can start with the [architecture summary](docs/design/ARCHITECTURE.md#12-system-summary), the [cost model summary](docs/cost/COST_MODEL.md#11-summary) and the [risk register summary](docs/operations/ARCHITECTURE_RISK_REGISTER.md#11-summary). Package guides: [backend](backend/README.md), [API reference](backend/API.md), [frontend](frontend/README.md) and [hardware](hardware/README.md).

## 6. Verify a change

```powershell
npm run verify
```

This runs lint; the script tests, the OpenAPI and UI contract checks, and the backend and frontend unit tests; the production build with service worker and CSP generation; and the production dependency audit. [Contributing](CONTRIBUTING.md) lists the extra checks for rules, browser, workflow, firmware and documentation changes.

## 7. Deployment status

A green `Production verification` run on a push to `main` deploys Firebase Hosting, Firestore and RTDB rules, and Firestore indexes to the staging project `bustrack-be165`. Production deploys run only by manual dispatch from `main`; the approving reviewer depends on a `production` GitHub environment and an `eki-production` Firebase project, neither of which exists. Of the workflows, only the manual job `deploy-backend-staging` deploys the Express backend: it builds the container from `backend/Dockerfile`, deploys it from `deploy/cloud-run/staging.service.yaml` to the Cloud Run service `eki-backend-staging` in `asia-south2` (the default `cloud_run_region` input), and moves traffic from the serving revision to the new one only after the new one passes `/health`. The staging web app calls that service; the [staging runtime configuration](docs/operations/STAGING_RUNTIME_CONFIG.md) lists its settings. For a backup host, the `Publish backend image` workflow builds the same Dockerfile and pushes the image to Docker Hub after each green push to `main`, once the `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets exist, and `deploy/vps/` runs it on any Docker host ([VPS backup path](deploy/vps/README.md)). Bench and demonstration setups can run the backend on a workstation behind an [ngrok tunnel](docs/operations/NGROK_TUNNEL.md). A university production release also needs owned backend hosting, approved retention, monitoring, protected firmware provisioning and field acceptance; see the [risk register](docs/operations/ARCHITECTURE_RISK_REGISTER.md), the [deployment checklist](docs/operations/UNIVERSITY_DEPLOYMENT_CHECKLIST.md) and [CI, deployment and releases](docs/operations/CI_CD_AND_RELEASES.md).

Report vulnerabilities as described in the [security policy](SECURITY.md).

## 8. License

Eki is released under the [MIT License](LICENSE).
