# Eki Cost Model

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-CST-001 | 4.7 | Current | 2026-12-26 |

## 1. Purpose and scope

This model lets an operator estimate the monthly cost of running Eki and find the quotas that fail first. It covers Firebase (Realtime Database, Cloud Firestore, Authentication, Hosting), Google Maps Platform, backend hosting (the Cloud Run service that runs the staging backend, and a workstation reached through an ngrok tunnel), GitHub Actions and the tracker hardware fitted to each bus.

### 1.1 Summary

| Estimate | Pilot | Campus | Large |
|---|---|---|---|
| Fleet and riders (Section 4.1) | 3 buses, 2 routes, 300 passengers a day | 10 buses, 5 routes, 2,000 passengers a day | 30 buses, 12 routes, 10,000 passengers a day |
| Firebase and Google Maps, per month | USD 26 | USD 330 | USD 2,552 |
| Backend on a workstation through ngrok Pay-as-you-go, per month | USD 60 | USD 163 | USD 477 |
| Total per month with the ngrok backend | USD 86 (INR 8,216) | USD 494 (INR 47,069) | USD 3,029 (INR 288,891) |
| Tracker hardware, once per bus (Section 3.10) | INR 1,160 to 2,375, or INR 3,960 to 5,175 with a 4G hotspot | Same | Same |

All figures are estimates from Section 4.3, on the Firebase Blaze (pay-as-you-go) plan and the Google Maps India price list. "Firebase and Google Maps" is the Section 4.3 subtotal plus Firestore overage at `us-central1` prices.

- At campus scale and above, passenger downloads from the Realtime Database and Google Maps map loads make up most of the cost. Both grow with the number of daily passengers.
- The no-cost Spark plan cannot run the pilot: the pilot exhausts its Realtime Database download quota in about 8 days, and Firebase then turns the product off for the rest of the month (Section 5). The ngrok Free and Hobbyist plans run out within 10 hours of tracker traffic (Section 4.4).
- The backend figures price a backend on a workstation behind an ngrok tunnel. The staging backend runs on Cloud Run, whose unit prices are not confirmed (Section 3.7), so no total is given for the staging setup.
- Not included: the cellular data plan, about 1.9 GB per bus per month; and the automotive power converter, fuse holder and enclosure.

### 1.2 Conventions

Every quantity in Sections 3 and 4 is an estimate. Each one is derived from the code at the cited `path:line`, from recorded evidence, or from a stated assumption. Replace the assumptions in Section 4.1 with measured values before you commit to a budget. Section 6.7 describes how to measure.

- Prices are in US dollars (USD) as listed by the vendor. Indian rupee (INR) amounts use the Reserve Bank of India reference rate of INR 95.3688 per USD, published by FBIL for 2026-10-29 at 13:00 and retrieved 2026-10-30 [25].
- KB, MB and GB are decimal (1 GB = 10^9 bytes). The Firebase pricing pages do not define the unit.
- A month is 30 days.
- Tax (not legal or tax advice). The USD and INR figures in this model are list prices with no GST added; only the component prices in Section 3.10 include GST, where the listing says so. The [cost plan](https://github.com/notnamansinha/Eki/issues/571) assumes 18% GST on every Google line, a rate not yet checked against a real invoice; at that rate the cash paid to Google is 1.18 times the Google figures here (for example, USD 59.39 of GST on the Campus subtotal of USD 329.96 in Section 4.3). The plan's INR totals include that GST plus a SIM whose retail price already includes GST; this model leaves the cellular plan out. Who pays each Google bill, and whether that payer can recover the GST as input tax credit, is not yet known ([issue #599](https://github.com/notnamansinha/Eki/issues/599)); nothing is claimed until the payer's chartered accountant confirms it in writing. Only with a full credit does the net cost equal the figures here, about 15.3% (0.18 / 1.18) below the GST-inclusive bill; a partial credit saves less.

## 2. Pricing basis

All prices were retrieved on 2026-10-30. On 2026-11-07 the Firebase pricing page [1] listed the same Realtime Database and Hosting prices, and the Cloud Run pricing page [10] again did not render. "Not confirmed" means the official page did not render or did not state the value; this model does not substitute a remembered price.

### 2.1 Firebase

| Service | Item | No-cost allowance | Price above allowance (Blaze) | Source |
|---|---|---|---|---|
| Realtime Database | Simultaneous connections | Spark: 100. Blaze: 200,000 per database | Not applicable | [1], [3] |
| Realtime Database | Data stored | 1 GB | USD 5 per GB-month | [1], [2] |
| Realtime Database | Data downloaded | Spark: 10 GB per month. Blaze: 360 MB per day | USD 1 per GB | [1] |
| Cloud Firestore (Standard) | Reads, writes, deletes | 50,000 reads, 20,000 writes and 20,000 deletes per day per project, one free database per project | `us-central1`: USD 0.03 per 100,000 reads, USD 0.09 per 100,000 writes, USD 0.01 per 100,000 deletes | [1], [7], [9], [35] |
| Cloud Firestore (Standard) | Stored data, network egress | 1 GiB stored, 10 GiB egress per month | Not confirmed | [1], [7] |
| Cloud Firestore | Regional price for `asia-south2` (Delhi) | Not confirmed | Not confirmed | [8] |
| Authentication | Monthly active users (MAU) | 50,000 MAU | Not confirmed | [1] |
| Authentication | Daily active users on Spark (Identity Platform) | Tier 1: 3,000 per day | Not applicable | [13] |
| Hosting | Storage | 10 GB | USD 0.026 per GB | [1], [14] |
| Hosting | Data transfer | 360 MB per day (pricing page) or 10 GB per month (Hosting guide) | USD 0.15 per GB | [1], [14] |
| Hosting | Custom domain and SSL certificate | Included | Included | [1] |

The Firebase pricing page states that Blaze includes the Spark no-cost usage and calculates it daily [1]. Firebase publishes Firestore Standard edition operation prices for `us-central1` only [35]. The regional price list is on a Google Cloud page whose content did not render for retrieval [8]; read the `asia-south2` prices in the Cloud console or the Google Cloud pricing calculator.

### 2.2 Google Maps Platform

Google publishes a global price list and an India price list. The India list applies to accounts with "billing and a large majority of usage in India" and is charged in INR [17]. The India list shows prices in USD [16]; no official INR price per SKU was found, so this model converts the USD list.

| SKU | Category | India list: free calls per month | India list: USD per 1,000 above cap (up to 5,000,000) | Global list: free calls per month | Global list: USD per 1,000 (first paid tier, up to 100,000) |
|---|---|---|---|---|---|
| Dynamic Maps | Essentials | 70,000 | 2.10 | 10,000 | 7.00 |
| Compute Routes Pro | Pro | 35,000 | 3.00 | 5,000 | 10.00 |
| Compute Routes Essentials | Essentials | 70,000 | 1.50 | 10,000 | 5.00 |
| Text Search Pro (Places API (New)) | Pro | 35,000 | 9.60 | 5,000 | 32.00 |
| Geocoding | Essentials | 70,000 | 1.50 | 10,000 | 5.00 |

Sources: [15], [16]. The SKU depends on the request:

- Compute Routes requests with `TRAFFIC_AWARE` or `TRAFFIC_AWARE_OPTIMAL` bill as Compute Routes Pro [19]. Every Eki Routes request sets one of the two (Section 3.8).
- Text Search requests whose field mask includes `places.displayName`, `places.formattedAddress` or `places.location` bill as Text Search Pro [20].
- Dynamic Maps bills each successful map load from the Maps JavaScript API [18], [27].

### 2.3 Backend hosting, CI and exchange rate

| Service | Item | No-cost allowance | Price | Source |
|---|---|---|---|---|
| ngrok Free | HTTP/S requests, data transfer | 20,000 requests per month, 1 GB | USD 0 | [23] |
| ngrok Hobbyist | Monthly plan | 100,000 requests, 5 GB | USD 10 per month; endpoints stop when the usage credit is spent | [23] |
| ngrok Pay-as-you-go | Monthly plan | 100,000 requests, 5 GB | USD 20 per month, then USD 1 per 100,000 requests and USD 0.10 per GB | [23] |
| Cloud Run | Request-based billing free tier | 2,000,000 requests, 180,000 vCPU-seconds, 360,000 GB-seconds and 1 GB of outbound data transfer from North America per month per billing account | Not confirmed | [9], [10] |
| Cloud Run | Region pricing tier | `asia-south1` (Mumbai) is Tier 1; `asia-south2` (Delhi) is Tier 2 | Not confirmed | [11] |
| Cloud Logging | Request logs that Cloud Run writes for a service | Not confirmed | Not confirmed | [36], [37] |
| GitHub Actions | Standard GitHub-hosted runners | Free in public repositories | Linux 2-core USD 0.006 per minute in private repositories | [24] |
| Exchange rate | USD to INR | Not applicable | INR 95.3688 per USD (FBIL, 2026-10-29) | [25] |

`gh repo view notnamansinha/Eki --json visibility,isPrivate` returned `PUBLIC` on 2026-11-07, so the workflows in `.github/workflows/` run on free standard runners.

## 3. Usage model

### 3.1 Parameters

| Symbol | Meaning |
|---|---|
| `B` | Buses with a powered tracker |
| `R` | Routes; `n_r = B / R` is buses per route |
| `H` | Hours per day that each tracker is powered |
| `D` | Days per month (30) |
| `P` | Daily passengers |
| `V` | App opens per passenger per day |
| `T` | Seconds per passenger per day with the passenger workspace in the foreground |
| `A`, `H_a` | Admin dashboards open, and their hours per day |
| `V_a` | Administrator page loads (launch, reload or new tab) per admin per day |
| `r_b` | Rides per bus per day |
| `S` | Stops per route; `L` lifecycle changes per ride |
| `c_r` | Routes API calls per ride |

Figure 1 shows where each billed quantity arises.

```mermaid
flowchart LR
  ESP[ESP32 tracker] -->|"HTTPS POST, 1 per second"| EDGE[Cloud Run staging service, or ngrok tunnel to a workstation]
  EDGE --> API[Express backend and workers]
  API -->|"writes, not billed"| RTDB[(Realtime Database)]
  RTDB -->|"downloads, billed"| API
  API -->|"reads and writes"| FS[(Cloud Firestore)]
  API -->|"Compute Routes Pro, Text Search Pro"| GMP[Google Maps Platform]
  RTDB -->|"downloads, billed"| WEB[Passenger and admin browsers]
  FS -->|"listener reads"| WEB
  HOST[Firebase Hosting] -->|"static files"| WEB
  GMP -->|"Dynamic Maps loads"| WEB
  WEB -->|"API requests"| EDGE
```
Figure 1. Billable paths in Eki. Edge labels name the billed quantity.

### 3.2 Telemetry ingestion

The firmware evaluates and publishes one fix per second while moving and one every 3 s once stopped, after a 3 s settle window of 1 Hz fixes (`hardware/include/telemetry_policy.h:48-59`). Each fix is one HTTPS `POST /api/devices/{deviceId}/telemetry` with nine JSON fields (`hardware/src/main.cpp:1576-1584`); the backend rejects bodies over 512 bytes (`backend/src/routes/devices.ts:107-109`). The tracker also sends a diagnostic report every 30 min while it is healthy and every 5 min while a fault is active (`hardware/include/telemetry_policy.h:589-590`, `hardware/src/main.cpp:1817-1828`), and fleet builds check for firmware every 6 hours (`hardware/include/firmware_update_policy.h:13-14`). The backend accepts at most `HTTPS_DEVICE_RATE_PER_MINUTE=90` requests per device per minute (`backend/.env.example`).

| Quantity | Formula (estimate) |
|---|---|
| Telemetry requests per month | `B * H * 3,600 * D` |
| Diagnostic requests per month | `B * 2 * H * D` while every tracker is healthy; up to `B * 12 * H * D` while every tracker reports a fault (upper bound) |
| Cellular data per bus per month | `H * 3,600 * D * 1.5 KB`, about 1.9 GB for `H = 12` |

The 1.5 KB per request (headers, body, response, TLS and TCP framing) is an assumption; read the hotspot's data counter to replace it. The tracker connects to a 2.4 GHz Wi-Fi network or phone hotspot ([tracker bill of materials](../../hardware/README.md#2-bill-of-materials)).

### 3.3 Realtime Database

The Realtime Database bills stored data and downloaded data, not write operations. Downloaded data includes protocol and TLS overhead, which writes also generate [2]. The backend's Admin SDK listeners download like any other client. Each browser tab and each backend process is one simultaneous connection [3]. Trackers do not connect to the Realtime Database.

| Client | Path | Code | What it downloads |
|---|---|---|---|
| Backend, one connection per process | `activeBuses` child events | `backend/src/services/tripStateEngine.ts:860,1428-1430`, `backend/src/services/liveBusProjection.ts:124,304` | Every write to any bus node, about four per fix |
| Backend | `activeBuses/{busId}_{routeId}`, one read per public publication | `backend/src/services/liveBusProjection.ts:196` | One full bus node |
| Passenger | `publicRouteBuses/route:{routeId}/buses` only while the tracking view is open, plus any joined ride's route | `frontend/src/lib/liveBusStore.ts:17`, `frontend/src/components/passenger/PassengerWorkspace.tsx:335,353,374` | Route snapshot, then the changed fields of each publication on that route |
| Passenger | `liveRouteCatalog/values` and `clientProjectionStatus/public` | `frontend/src/hooks/useLiveRouteCatalog.ts:41,49` | The whole catalog on each change |
| Passenger | `activeRouteGeometry/{busId}_{routeId}/{version}`, one read | `frontend/src/lib/activeRouteGeometry.ts:73` | One encoded polyline per new route version |
| Admin | `publicRouteBuses` (all routes) | `frontend/src/components/admin/DashboardPanel.tsx:727`, `frontend/src/components/admin/FleetManagementPanel.tsx:101` | The changed fields of each publication |

The worker leader publishes each change to one bus as a multi-path update of only the changed fields under `publicRouteBuses/route:{routeId}/buses/node:{busId}_{routeId}` (`backend/src/services/liveBusProjectionWriter.ts:171-220`), two publications per fix (telemetry, then route match). A listener therefore receives the changed fields of one bus, whatever the number of buses on the route. Until 2026-11-21 each publication was a transaction on the whole route node, which resent every bus on the route to every listener and downloaded the node to the backend again; [EKI-EVD-068](../testing/LIVE_PROJECTION_LEAF_WRITES_2026_11_21.md) measures both. The worker rewrites the whole `liveRouteCatalog` node when a route's availability changes (`backend/src/services/liveBusProjection.ts:169-174`). Each bus's availability receipt moves in 30 s steps and the catalog stores one receipt per bus, so receipt changes add at most two catalog changes per minute per bus (`backend/src/services/liveBusProjection.ts:92-97`).

The public record can be packed and published once per fix (`LIVE_PROJECTION_PUBLIC_FORMAT`, `LIVE_PROJECTION_GATE_MS`, [issue #586](https://github.com/notnamansinha/Eki/issues/586)). The format defaults to today's behaviour (`full`), but `LIVE_PROJECTION_GATE_MS` defaults to 400 in the code and the manifest, so the next backend deploy changes the publications per fix even at `full`: a fix that the app would hold anyway is published once, with its route match, instead of twice. The constants below therefore describe the state before the gate; only `LIVE_PROJECTION_GATE_MS=0` turns the gate off, and an invalid value (for example `off` or `-1`) is `400`. The issue's emulator figures for the packed format (1,273 B per fix to a passenger listener before) were first measured on an earlier, longer string in CI (242 B per fix to a passenger listener, 256 B to the fleet listener, one publication and one message per fix); the shortened string (107 characters in the same fixture, 35 fewer) has not been re-measured. The owner's on-route measurement replaces them.

The inline publication (`LIVE_PROJECTION_INLINE_PUBLISH`, default `false`, [issue #587](https://github.com/notnamansinha/Eki/issues/587)) makes the tracker's request wait for the route match and then one publication: two writes in sequence, not one. The issue prices this at about 0.25 to 0.29 billable seconds per ping (an estimate, not measured), about Rs119 to Rs123 a month more at 5 h a day until the 3 s stopped heartbeat ships, against an acceptance threshold of 0.25. The constants below do not include it; the owner's staging measurement replaces the estimate.

The backend constant comes from the loopback emulator run in the [R14 live projection evidence](../testing/R14_LIVE_PROJECTION.md) and counts application JSON bytes only. The listener constants come from the protocol-level emulator measurement in [EKI-EVD-068](../testing/LIVE_PROJECTION_LEAF_WRITES_2026_11_21.md), which counts the JSON the database sends for a bus record carrying every public field. Neither includes TLS overhead, so treat them as lower bounds on billed bytes.

| Constant | Value | Evidence |
|---|---|---|
| Backend download per fix per bus | 4.8 KB | 78,611 bytes of listener events plus 17,626 bytes of source reads over 20 fixes (R14). It never included the whole-route transaction, which added about 9.3 KB per fix at one bus per route (EVD-068); leaf writes add only their acknowledgements |
| Passenger listener download per fix of one bus on the route | 1.15 KB | 1,152 bytes for 1, 5 and 10 buses on the route (EVD-068) |
| Admin fleet listener download per fix of one bus | 1.26 KB | 1,257 to 1,258 bytes for 1, 5 and 10 buses on the route (EVD-068) |
| Catalog size per route | 81 bytes | 811 bytes for 10 routes |
| TLS handshake per new connection | 3.5 KB | Firebase billing guide [2] |

The backend constant is decoded application JSON from a loopback emulator, so it leaves out protocol framing and TLS, which Firebase bills. The leaf-write backend is expected to download about 13 KB per ping on staging (inferred from the 2026-11-24 replay, not measured; #580). Issue #583 measures it on an on-route, armed ride, and this row and the Backend formula below are replaced from that measurement.

Because each publication carries only one bus's changed fields, both listener terms are linear in the number of buses. With whole-route transactions the same listener received `0.21 + 2.75 * n_r` KB per fix and the backend about 8 KB more per fix for each bus on the route (EVD-068), so the passenger term grew with `n_r^2`.

| Download | Formula, KB per day (estimate) |
|---|---|
| Backend | `B * H * 3,600 * 4.8` |
| Passengers, route buses | `P * T * 1.15 * n_r` |
| Passengers, catalog | `P * T * (2 * B / 60) * 0.081 * R` |
| Admin fleet view | `A * H_a * 3,600 * 1.26 * B` |

A page hidden for 30 s goes offline: `frontend/src/hooks/useRTDBResume.ts:118-123,129,145` calls `goOffline` once the timer ends (`useRTDBResume.ts:18`), which closes the Realtime Database socket and stops the downloads. Returning to visible before then cancels the timer. A page that went offline reconnects on return, bypassing the 5 s cooldown (`useRTDBResume.ts:67,136`), which adds a TLS handshake and a fresh route snapshot. A page hidden for less than 30 s keeps its connection and listeners.

Stored data stays small: `activeBuses` holds one node per bus, and the retention job removes an `activeRouteGeometry` version 24 h after a sweep first sees it unreferenced (`GEOMETRY_UNREFERENCED_RETENTION_HOURS`, `backend/src/services/rtdbRetention.ts:3-33`), so the node holds about one or two days of reroutes instead of 180 days ([issue #590](https://github.com/notnamansinha/Eki/issues/590)). With lazy worker start the limit is that period plus the time to the next worker start. See [RTDB retention](../operations/RTDB_RETENTION.md).

### 3.4 Cloud Firestore

Firestore bills one read per document returned, with a minimum of one read per query [7]. The backend generates a fixed background load whether or not buses run. Every leader-worker write runs in a transaction that first reads the lease document (`backend/src/lib/workerFence.ts:43-49`); the read counts below include that read.

| Source | Rate | Reads per day | Writes per day | Code |
|---|---|---|---|---|
| Worker lease renewal (leader) | Every 15 s | 5,760 | 5,760 | `backend/src/services/workerCoordinator.ts:15-16,96,109,199` |
| Worker lease attempt (each other replica) | Every 15 s | 5,760 | 0 | same |
| Health probe of `_health` (each process that is not the leader; the leader uses its lease renewal as the Firestore signal and runs no query) | Every 60 s | 1,440 (0 on the leader) | 0 | `backend/src/server.ts` (health timer), `backend/src/services/workerCoordinator.ts` (`lastLeaseRenewalAt`) |
| Privacy deletion queue scan: cursor, pending-request query, lease; also run at once when a deletion request is created; the cursor is written only when it changes | Every 15 min | 288 | About 96 | `backend/src/services/privacyDeletionWorker.ts:94-97,114-116,132` |
| Fleet authorization reconciliation: cursor, fleet lock, driver page, then driver, authorization and bus documents per driver; also run once after each administrator fleet change | Hourly | `24 * (5 + 4 * drivers)` (estimate) | 48, plus 24 deletes | `backend/src/services/workerCoordinator.ts:139-155,171`, `backend/src/routes/fleet.ts:27,82,181`, `backend/src/services/userAuthorization.ts:24-27`, `backend/src/services/fleetMutationLock.ts:18-29` |
| Abandoned ride reconciliation: cursor, ride page, lease | Hourly | 96 or more | 24 or more | `backend/src/services/abandonedRideReconciler.ts:20,237-245,254` |
| Retention sweep | At lease takeover, then daily, only with `RETENTION_SWEEPER_ENABLED=true` | Varies | Deletes | `backend/src/services/retentionSweeper.ts:187-195`, `backend/.env.example` |

Usage that scales with the fleet and with passengers:

| Source | Formula (estimate) | Code |
|---|---|---|
| Device credential cache fills: 3 reads per device per 60 s while sending | `180 * H * B` reads per day | `backend/src/services/deviceTelemetryService.ts:49,462,480-483` |
| Telemetry route cache: 1 read per route in use per 5 min while fixes arrive and the shared route listener is not current; none while it is ([issue #596](https://github.com/notnamansinha/Eki/issues/596)) | Up to `12 * H * R` reads per day (upper bound: the listener down all day) | `backend/src/services/telemetryRouteService.ts:68,188-211` |
| Tracker diagnostics: the latest report replaces one `_device_diagnostics` document every 30 min while the tracker is healthy and every 5 min while a fault is active | `2 * H * B` writes per day when healthy; up to `12 * H * B` (the upper bound used below) | `backend/src/services/deviceDiagnostics.ts:138` |
| Tracker powered without a ride: restore attempt (a blocked setup waits 30 s; an error waits 2 s, doubling to 60 s, and resets on success) | At most 2 reads per 30 s per bus | `backend/src/services/durableRideRecovery.ts:59-63,95` |
| Ride start and completion | About 10 reads and 10 writes per ride | `backend/src/services/rideSessionStart.ts:326-430`, `backend/src/services/tripStateEngine.ts:1398-1443` |
| Each lifecycle change (stop reached, activation, delay) | About 4 reads and 3 writes | `backend/src/services/tripStateEngine.ts:481-494,759-811` |
| Passenger app open: settings listener, user document, `routes` collection listener (one read per route), stored geometry, and the route schedule listener when the passenger opens the Routes tab | `R + 4` reads (upper bound: the Routes tab opened on every app open) | `frontend/src/hooks/useSettings.ts:68`, `frontend/src/hooks/useAuth.ts:294`, `frontend/src/hooks/useRoutes.ts:51`, `backend/src/services/routeGeometryReads.ts:22-24`, `frontend/src/hooks/usePassengerRouteConfig.ts:47` |
| Ride chat opened by an administrator | Up to 200 reads per opening, then 1 per message while open | `frontend/src/components/shared/MessagingPanel.tsx:84-114`, `frontend/src/lib/rideChatMessages.ts:5-12` |
| Passenger chat unread listener, for the whole joined ride | Up to 10 reads when the ride is joined or the page reloads during it (1 for an empty chat), then 1 per message. It is a separate query from the chat panel's, so opening the chat reads up to 200 more, and while the chat is open each new message is read twice | `frontend/src/hooks/useRideChatUnread.ts:98-110`, `frontend/src/components/passenger/PassengerWorkspace.tsx:809` |
| Administrator chat unread listeners on Live Ops, one per open ride | Up to 10 reads per open ride each time the Live Ops tab is opened, then 1 per message while it is open | `frontend/src/hooks/useRideChatUnread.ts`, `frontend/src/components/admin/DashboardPanel.tsx:510` |
| Chat of a bus with no ride running, opened by an administrator | Up to 25 ride sessions and 200 messages per opening (100 current and 100 archived); **Look further back** reads 75 more sessions per press | `frontend/src/components/admin/LastRideChat.tsx`, `frontend/src/components/admin/RideHistoryMessages.tsx` |
| Feedback submitted: one transaction over the feedback, cooldown and profile documents | 3 reads and 2 writes | `frontend/src/lib/feedbackStore.ts:76-104` |
| Admin dashboard day: drivers (up to 250), buses, bus locations and routes, ride history (2 x 100), feedback (up to 200), authorization check per admin request | About 1,000 reads per admin per day (assumption) | `frontend/src/hooks/useDrivers.ts:48-51`, `frontend/src/hooks/useBuses.ts:18`, `frontend/src/hooks/useRoutes.ts:51`, `frontend/src/components/admin/RideHistoryPanel.tsx:206-224`, `frontend/src/lib/feedbackStore.ts:120`, `backend/src/services/userAuthorization.ts:22-26` |
| Live Ops `bus_locations` listener: 1 read per bus lifecycle change while a dashboard is open | Up to `A * B * r_b * L` reads per day (upper bound: every dashboard open during every change) | `frontend/src/hooks/useBusLocations.ts:15`, `frontend/src/components/admin/DashboardPanel.tsx:734`, `backend/src/services/tripStateEngine.ts:653-664` |

Combined, for one backend process:

```text
reads/day  = 13,056 + 144 * (5 + 4 * B) + 180 * H * B + 12 * H * R + B * r_b * (10 + 4 * L) + P * V * (R + 4) + A * (1,000 + B * r_b * L)
writes/day = 7,512 + 12 * H * B + B * r_b * (10 + 3 * L)
```

The `12 * H * B` term is the diagnostics upper bound, with every tracker reporting a fault all day; healthy trackers write `2 * H * B`.

The constants add the fixed rows above with drivers equal to buses. The formulas exclude restore attempts by trackers powered without a ride, which add at most `240 * H` reads per such bus per day, and the backend route watcher, which reads every route document each time a process starts its workers and each time its listener reconnects. The route catalog and the leader's trip-state engine share that one listener, so a leader reads the collection once, not twice (`backend/src/services/routeCatalogWatcher.ts:102`). The web app does not call the cached route catalog API (`GET /api/routes-list`, `GET /api/v2/routes`, 5 s cache in `backend/src/services/apiReadCache.ts:35`); its `routes` listener reads every route document, up to the default listener limit of 250 documents (`frontend/src/hooks/useCollection.ts:76`).

The fixed rows assume a process that runs all day. A staging instance in wake-on-traffic mode (Section 3.7) runs only while requests arrive and for up to 17 min after, so its fixed load is lower. Each process that takes the worker lease runs the fleet reconciliation, the abandoned ride reconciliation, the privacy deletion scan and the retention sweep at once and then on the intervals above (`backend/src/services/workerCoordinator.ts:133-137,170`), so each process that starts its workers adds one run of each. With `WORKER_START_MODE=lazy`, which the staging manifest sets ([issue #591](https://github.com/notnamansinha/Eki/issues/591)), a process starts its workers only on its first authenticated tracker, administrator or passenger-deletion request or on the daily `POST /internal/worker-tick` (23:30 IST), so a wake by a bot, a 404 or any other unauthenticated request adds none, and a day without tracker or administrator traffic adds one run, from the tick.

Firestore retention defaults are 180 days for ride sessions, feedback and completed trips and 90 days for operation logs (`backend/.env.example`). The sweeper is off by default in `backend/.env.example`, but production startup refuses any value of `RETENTION_SWEEPER_ENABLED` other than `true` (`backend/src/server.ts:102-105`, `backend/src/services/retentionSweeper.ts:75-86`), and the staging manifest sets `true` (`deploy/cloud-run/staging.service.yaml:65-66`).

### 3.5 Authentication

Eki uses Google sign-in only (`frontend/src/lib/firebaseAuth.ts:30`, `frontend/src/hooks/useAuth.ts:655,700`). There is no phone sign-in, so there are no SMS charges. The Phone provider is turned off in the Firebase console of `bustrack-be165` (checked 2026-11-29); the planned `eki-production` project is not provisioned yet and has not been checked (#575). If phone sign-in is ever added, set an SMS region policy that allows only India and the `sent_sms_count` alert before turning it on. MAU is at most the number of distinct people who sign in during a month. Every scenario in Section 4 stays below 50,000 MAU.

### 3.6 Hosting

The frontend is a static export (`frontend/next.config.ts:92`) served from `frontend/out` (`firebase.json:13`). It publishes source maps (`frontend/next.config.ts:101`), which count toward storage but are excluded from the service worker precache (`scripts/generate-sw.mjs:49-52`). Files under `/_next/static/` carry a one-year immutable cache header (`firebase.json:96-100`), so a returning device fetches mostly HTML until the next deploy changes the chunk names. Hosting has no rewrites to the backend (`firebase.json`): browsers and trackers call the Cloud Run origin directly, so backend responses are not Hosting transfer ([Hosting rewrite check](../api/HTTP_CONTRACT.md#34-hosting-rewrite-check)).

Measured on a local production build of 2026-10-29. The measurement predates the transit artwork and the self-hosted Roboto and Playfair Display fonts (`frontend/src/app/layout.tsx:13-22`), so measure again before relying on it:

| Item | Size |
|---|---|
| `frontend/out`, all files | 17 MB, 140 files |
| `passenger.html`, gzip | 4.5 KB |
| JavaScript chunks referenced by `passenger.html`, gzip | 192 KB |
| All JavaScript, gzip | 715 KB |

To measure your own build, run `npm run build` from the repository root, then `du -sh frontend/out`. The model assumes 4.5 KB of HTML per app open and 0.5 MB per device on the first open after each deploy, with four deploys per month.

The sign-in page and the passenger shell show the transit artwork (`frontend/src/components/shared/TransitArtwork.tsx`). The browser selects one of six WebP files in `frontend/public/images/` by orientation and pixel density: 0.32 to 0.86 MB in landscape and 0.34 to 0.96 MB in portrait. A phone in portrait at a device pixel ratio of 3 selects the 0.96 MB file (estimate from the `sizes` and `srcSet` attributes). The six files add 3.85 MB to every release. Images carry a 30-day cache header (`firebase.json:105-109`), keep their names across deploys and are not precached by the service worker (`scripts/generate-sw.mjs:39-48`); the service worker caches each image on first use for up to 30 days (`frontend/src/sw.js:263-273`). A device therefore downloads the artwork on its first open and again only after those caches expire or are cleared. The Section 4 figures exclude it: a day on which `N` phones open the app for the first time in portrait adds about `N * 0.96 MB` of transfer (estimate), for example 1.92 GB when 2,000 passengers first open the app on the same day. A device that also turns to landscape fetches a landscape file as well.

### 3.7 Backend hosting

The staging backend runs on the Cloud Run service `eki-backend-staging` in `asia-south2`, which the manual job `deploy-backend-staging` deploys from [`deploy/cloud-run/staging.service.yaml`](../../deploy/cloud-run/staging.service.yaml) ([CI, deployment and releases](../operations/CI_CD_AND_RELEASES.md#52-steps)). Its cost is not confirmed, because the Cloud Run unit prices were not confirmed [10]. The ngrok figures in this model price the alternative: a backend on a workstation that receives device and browser traffic through an ngrok tunnel ([ngrok tunnel runbook](../operations/NGROK_TUNNEL.md)). Every telemetry request, diagnostic and browser API call counts as one ngrok request.

The service uses the container in `backend/Dockerfile` (port 8080). With `WORKER_START_MODE=lazy` (`deploy/cloud-run/staging.service.yaml:100-101`) the process starts the leader-elected workers on its first authenticated trigger, not with the HTTP server (`backend/src/server.ts:328-335`), and the workers hold Realtime Database listeners and renew a Firestore lease every 15 s ([worker leadership](../operations/WORKER_LEADERSHIP.md)). The manifest sets `WORKER_ENABLED=true` (`deploy/cloud-run/staging.service.yaml:89-90`), so the workers run on an instance once they have started. With request billing the CPU is throttled between requests, so this work advances only while a request or a health probe is handled and does not reliably run while an instance is idle ([issue #573](https://github.com/notnamansinha/Eki/issues/573) D2). These manifest values set the cost:

| Setting | Staging value | Cost effect |
|---|---|---|
| `run.googleapis.com/cpu-throttling` (line 54) | `"true"` | Request-based billing: Cloud Run charges only while a request or a health probe is handled, and the free tier page lists allowances for this mode [9]. The November 2026 billing export showed the CPU and memory free tier crediting both billing modes, as two separate monthly discounts of INR 411.39 for CPU and INR 85.71 for memory ([issue #573](https://github.com/notnamansinha/Eki/issues/573) E.5). The manifest was instance-billed before issue #573; see the [cost plan](https://github.com/notnamansinha/Eki/issues/571). |
| Revision `autoscaling.knative.dev/minScale` and `maxScale` (lines 49-50) | `0` and `1` | At most one instance per revision, so at most 24 instance-hours a day outside a deploy, which briefly starts a candidate revision beside the serving one. |
| Service `run.googleapis.com/minScale` (line 29) | `"0"` | Pinned so nothing holds an instance between requests. The Cloud Scheduler jobs `eki-workers-up` and `eki-workers-down` are retired ([issue #573](https://github.com/notnamansinha/Eki/issues/573) D3). |
| CPU and memory limits (lines 67-68) | `1` vCPU, `512Mi` | The vCPU and GiB factors below are 1 and 0.5. |
| `containerConcurrency` (line 58) | `80` | One instance serves up to 80 concurrent requests from trackers and browsers. |

With no minimum instance the service runs in wake-on-traffic mode: the first request after an idle period starts an instance, and the instance stops 15 to 17 min after the last request (measured on 2026-11-03, [staging runtime configuration](../operations/STAGING_RUNTIME_CONFIG.md#2-project-facts)). Cloud Run keeps an idle instance for at most 15 min after its last request unless a minimum holds it [12]. A tracker sends one request per second while moving, one every 3 s while stopped, and a diagnostic report every 30 min (every 5 min during a fault) while it is online (Section 3.2), so the instance runs while any tracker is powered and online.

One instance consumes `vCPU * t` vCPU-seconds and `GiB * t` GiB-seconds, where `t` is its billable seconds in a 30-day month. Under request billing, `t` is the time spent handling requests and health probes, not the time the instance is up. On staging a 1 Hz tracker request bills about 0.150 s, about 9 s a minute, and the idle tail, with only the 30 s liveness probe, bills about 0.2 s a minute (measured on an off-route replay in November 2026, [issue #573](https://github.com/notnamansinha/Eki/issues/573); [issue #583](https://github.com/notnamansinha/Eki/issues/583) re-measures on a real ride). Under instance billing, the setting before [issue #573](https://github.com/notnamansinha/Eki/issues/573), `t` is the whole time the instance is up (estimate):

| Billing and mode | `t` |
|---|---|
| Request billing, trackers powered in one block of `H` hours a day | About `0.150 * 3,600 * H * D`: 194,400 for `H = 12`. The costed route of [issue #573](https://github.com/notnamansinha/Eki/issues/573) (`H = 5`) measured 82,403 |
| Instance billing, always on (`minScale` 1) | 2,592,000 |
| Instance billing, wake-on-traffic, trackers powered in one block of `H` hours a day | About `(H * 3,600 + 1,020) * D`: 1,326,600 for `H = 12` |

A request that arrives while no instance runs, for example from an administrator outside the tracker hours, starts one. Under request billing it adds a few billable seconds (1 to 8 s, measured); under instance billing it adds the whole idle tail (440 s on average for an isolated wake, measured; [issue #573](https://github.com/notnamansinha/Eki/issues/573) E.12). For `H = 12` and the staging limits, request billing consumes about 194,400 vCPU-seconds and 97,200 GiB-seconds a month; instance billing would consume about 1,326,600 vCPU-seconds and 663,300 GiB-seconds. [Issue #374](https://github.com/notnamansinha/Eki/issues/374) records the owner's estimate of INR 3,500 to 4,000 a month for an always-on instance; it was not checked against the price list.

Responses to trackers and browsers leave Google Cloud as outbound data transfer. The free tier page lists 1 GB a month from North America and ties its allowances to request-based billing [9], although the billing export showed the CPU and memory allowances crediting both billing modes ([issue #573](https://github.com/notnamansinha/Eki/issues/573) E.5); the price for `asia-south2` was not confirmed [10].

Cloud Run creates request logs for a service automatically and does not control their volume; a Cloud Logging exclusion filters them out [36]. Log volume therefore grows with the telemetry request counts in Section 4.2. Cloud Logging prices and allowances were not confirmed [37].

### 3.8 Google Maps Platform

The frontend loads the Maps JavaScript API with `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` (`frontend/src/config/maps.ts:17`). The backend calls the Routes and Places web services with `GOOGLE_MAPS_API_KEY` (`backend/.env.example`). No code calls Geocoding, Directions, Distance Matrix or Places Autocomplete.

| SKU | Caller | Trigger | Existing bounds |
|---|---|---|---|
| Dynamic Maps | Passenger map (`frontend/src/components/maps/PassengerMap.tsx:744-746`) | The first opening of the tracking view in a page load (app launch, reload or new tab). The workspace downloads the map component's code in advance, but the Maps JavaScript API loads only when the tracking view mounts the map (`frontend/src/components/passenger/PassengerWorkspace.tsx:176-184`). The map unmounts in other views (`PassengerWorkspace.tsx:1537-1553`), but every later opening, route, direction or bus change in the same page reattaches the cached map | `reuseMaps` on every map (`frontend/src/config/maps.ts:1-15`) |
| Dynamic Maps | Admin dashboard and route editor maps (`frontend/src/components/admin/DashboardPanel.tsx:941-943`, `frontend/src/components/admin/RouteManagementPanel.tsx:689`) | Each administrator page load, because Live Ops is the default tab (`frontend/src/app/admin/page.tsx:45`). Switching tabs or opening the route editor (`frontend/src/app/admin/page.tsx:59-60`) reattaches the same map | Same as above |
| Compute Routes Pro | Route save (`backend/src/routes/polyline.ts:199,288-291`) | Two requests per changed save, one per direction; skipped when the stops are unchanged (`polyline.ts:669-672`) | 10 compute requests per admin per minute (`backend/src/lib/routeComputeLimiter.ts:9`); 2 concurrent and 8 queued (`polyline.ts:46`) |
| Compute Routes Pro | Route preview and `compute-polyline` (`polyline.ts:361-373,895-906`) | One request per preview | Same as above |
| Compute Routes Pro | Departure route (`backend/src/services/telemetryRouteService.ts:933-951,989-990`) | One request when a ride enters `pre_departure`; reused at departure for up to 5 min (`telemetryRouteService.ts:55`), otherwise one more; at most three attempts per phase | `LIVE_DEPARTURE_ROUTES_ENABLED` (`backend/.env.example`) |
| Compute Routes Pro | Off-route reroute (`telemetryRouteService.ts:1324-1336`) | One request per off-route episode | Retry backoff 10 s to 5 min (`backend/src/services/rerouteRetry.ts:1-2`); process-wide circuit opens after 5 failures (`rerouteRetry.ts:23-50`); success rate guard: 60 s between reroute attempts (success or failure), 10 per leg, 20 per ride (a ride session has one direction, so with the defaults the per-leg cap of 10 is the one reached; the first hold of either cap is logged and counted in `/api/health`), no reroute within 300 m of the final stop (`REROUTE_MIN_INTERVAL_S`, `REROUTE_MAX_PER_LEG`, `REROUTE_MAX_PER_RIDE`, `REROUTE_TERMINUS_RADIUS_M`) |
| Compute Routes Pro | `npm run seed --workspace=backend` (`backend/src/seed.ts:29-30`) | Two requests per seeded route | Manual |
| Text Search Pro | Admin stop search (`backend/src/routes/places.ts:73-80`) | Typing at least 3 characters, after a 300 ms pause (`frontend/src/components/admin/RouteManagementPanel.tsx:65,105`) | 20 searches per admin per minute (`places.ts:19-22`); 5 min cache of 100 queries (`places.ts:8,128-132`) |

A route with more than 27 points is split into several requests of up to 27 points each (`backend/src/lib/orderedRouteGeometry.ts:3-4,21-24`). The Maps JavaScript API also displays a traffic layer (`frontend/src/components/maps/TrafficLayer.tsx:12`); no separate SKU for it was found on the pricing pages.

The three maps share one map ID and one set of options, so the passenger map, Live Ops and the route editor reattach the same `google.maps.Map`, and a page constructs at most one ([EKI-ADR-004](../design/GOOGLE_MAP_REUSE_DECISION.md)). This model counts one Dynamic Maps load per constructed map. An app that resumes a page still in memory constructs no map; a relaunch, reload or new tab constructs one when it first shows a map. The passenger term below counts every app open as such a page load that opens the tracking view, so it is an upper bound.

| Quantity | Formula (estimate) |
|---|---|
| Dynamic Maps loads per month | `(P * V + A * V_a) * D` |
| Compute Routes Pro calls per month | `B * r_b * c_r * D` plus route saves and previews |
| Text Search Pro calls per month | Admin searches; assumed far below the free cap |

### 3.9 Other costs

| Item | Cost basis |
|---|---|
| Domain and DNS | Firebase Hosting includes custom domains and SSL [1]. A registrar or campus DNS charge is outside this model. See [DNS and domains](../operations/DNS_AND_DOMAINS.md). |
| OpenTelemetry export | Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set (`backend/.env.example`). The staging manifest sets `OTEL_SDK_DISABLED=true` (`deploy/cloud-run/staging.service.yaml:83-84`). A hosted collector is not priced here. |
| Firmware release hosting | Optional HTTPS URL in `FIRMWARE_RELEASE_URL` (`backend/.env.example`). Not priced here. |
| GitHub Actions | USD 0: public repository, and every job in `.github/workflows/` runs on `ubuntu-latest`. CI builds use a placeholder Maps key (`.github/workflows/ci.yml:174`), so CI makes no billable Maps calls. |
| Artifact Registry | Each `deploy-backend-staging` run pushes one backend image to the repository `eki` in the service region (`.github/workflows/deploy.yml:156-164`). Image storage is 0.5 GiB free, then USD 0.10 per GiB-month (INR 9.54) before GST. The cleanup policy keeps the 5 newest images and any image younger than 7 days, so storage costs about INR 0 while the repository holds 5 images (5 x 0.0994 GiB = 0.497 GiB) and more only after several pushes within 7 days ([issue #578](https://github.com/notnamansinha/Eki/issues/578)). |
| Docker Hub backup image | After each green push to `main`, `.github/workflows/publish-backend-image.yml` publishes the backend image to Docker Hub for a backup Docker host ([VPS guide](../../deploy/vps/README.md)). It skips itself until the `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets exist. Docker Hub plans and the host are not priced here. |
| Backups, secrets and schedules | Staging keeps backups in the private bucket `gs://bustrack-be165-eki-backups` (`asia-south2`), which deletes objects after 30 days, and a daily managed Firestore backup with 7-day retention ([staging runtime configuration](../operations/STAGING_RUNTIME_CONFIG.md#5-retention-before-enabling-the-sweeper)). Cloud Run reads the Maps server key from Secret Manager (`deploy/cloud-run/staging.service.yaml:87-92`). The Cloud Scheduler jobs of Section 3.7 are retired ([issue #573](https://github.com/notnamansinha/Eki/issues/573) D3). None of these is priced here. |

### 3.10 Tracker hardware per bus

Components follow the [tracker bill of materials](../../hardware/README.md#2-bill-of-materials). Prices are indicative, include GST where the listing says so, and were retrieved on 2026-10-30. "Page" means the retailer page was read; "search" means only a search-engine summary of the retailer page was available.

| Item | Indicative price (INR) | Source |
|---|---|---|
| ESP32 30-pin development board (`esp32dev`; fleet units need silicon revision ECO3 or newer) | 415 to 499 | [28] page, [29] search |
| u-blox NEO-M8N module with active antenna | 691 to 1,795 | [30] search, out of stock; [31] search |
| 12 V to 5 V buck module, hobby grade | 54 to 81 | [32], [33] search |
| Fused automotive-rated converter, fuse holder, enclosure, cabling | Not priced | No listing confirmed |
| Portable 4G hotspot, only when the bus has no Wi-Fi | 2,800 (JioFi M2S) | [34] page |
| Cellular data plan, about 1.9 GB per month (Section 3.2) | Not confirmed | None |

The priced items total INR 1,160 to 2,375 per bus without a hotspot, or INR 3,960 to 5,175 with one. Hobby buck modules are not automotive-rated; the tracker guide requires a fused automotive-rated converter.

## 4. Scenarios

### 4.1 Assumptions

| Parameter | Pilot | Campus | Large |
|---|---|---|---|
| Buses `B` | 3 | 10 | 30 |
| Routes `R` | 2 | 5 | 12 |
| Buses per route `n_r` | 1.5 | 2 | 2.5 |
| Daily passengers `P` | 300 | 2,000 | 10,000 |
| Admin dashboards `A` and hours `H_a` | 1 for 8 h | 2 for 12 h | 3 for 12 h |

All scenarios assume trackers powered for `H = 12` h a day (07:00 to 19:00) on `D = 30` days, `V = 2` app opens and `T = 960` s (two 8-minute views) per passenger per day, `r_b = 12` rides per bus per day, `S = 15` stops, `L = 2S = 30` lifecycle changes per ride, `c_r = 2` Routes calls per ride (on average 1 departure preview, 0.5 departure refresh and 0.5 reroute), `V_a = 2` administrator page loads per admin per day (the start of the day and one reload, for example after a deploy), one backend process that runs all day (an upper bound for the fixed Firestore load in wake-on-traffic mode, Section 3.4), and drivers equal to buses. They also assume that each tracker has a valid fix for all `H` hours, 40 route saves and previews per month, four Hosting deploys per month (Section 3.6), and, for ngrok, 10 browser API calls of 5 KB each per app open and 1.5 KB per tracker request (Section 3.2).

### 4.2 Monthly usage (estimate)

| Quantity | Pilot | Campus | Large |
|---|---|---|---|
| Telemetry requests | 3.89 million | 12.96 million | 38.88 million |
| RTDB download, backend | 18.7 GB | 62.2 GB | 186.6 GB |
| RTDB download, passengers | 14.9 GB | 132.5 GB | 828.0 GB |
| RTDB download, route catalog | 0.1 GB | 7.8 GB | 279.9 GB |
| RTDB download, admin fleet view | 3.3 GB | 32.7 GB | 147.0 GB |
| RTDB download, total | 37.0 GB | 235.1 GB | 1,441.5 GB |
| Peak RTDB connections, `0.5 * P * T / 7,200 + A + 1` (half of passenger time in a 2 h peak) | 22 | 136 | 671 |
| Firestore reads per day | 32,600 | 102,700 | 499,800 |
| Firestore writes per day | 11,500 | 21,000 | 47,800 |
| Dynamic Maps loads (passenger plus administrator) | 18,060 (18,000 + 60) | 120,120 (120,000 + 120) | 600,180 (600,000 + 180) |
| Compute Routes Pro calls | 2,200 | 7,240 | 21,640 |
| Hosting transfer on a deploy day | 0.15 GB | 1.02 GB | 5.09 GB |
| Requests through ngrok, assuming 10 API calls per app open | 4.08 million | 14.20 million | 45.01 million |
| Cellular data per bus | 1.9 GB | 1.9 GB | 1.9 GB |

### 4.3 Monthly cost (estimate)

Costs assume the Blaze plan, the India Maps price list and the daily Hosting allowance. INR is in parentheses.

| Service | Pilot | Campus | Large |
|---|---|---|---|
| RTDB download | USD 26.17 (INR 2,496) | USD 224.32 (INR 21,393) | USD 1,430.73 (INR 136,447) |
| Firestore | USD 0 | 1.58 million reads and 0.03 million writes above the free quota: USD 0.50 (INR 48) at `us-central1` prices; `asia-south2` price not confirmed | 13.49 million reads and 0.83 million writes above the free quota: USD 4.80 (INR 458) at `us-central1` prices; `asia-south2` price not confirmed |
| Authentication | USD 0 | USD 0 | USD 0 |
| Hosting | USD 0 | USD 0.39 (INR 37) | USD 2.84 (INR 271) |
| Maps: Dynamic Maps | USD 0 | USD 105.25 (INR 10,038) | USD 1,113.38 (INR 106,182) |
| Maps: Compute Routes Pro, Text Search Pro | USD 0 | USD 0 | USD 0 |
| GitHub Actions | USD 0 | USD 0 | USD 0 |
| Subtotal | USD 26.17 (INR 2,496) | USD 329.96 (INR 31,468) | USD 2,546.95 (INR 242,899) |
| Backend on a workstation: ngrok Pay-as-you-go | USD 59.98 (INR 5,720) | USD 163.08 (INR 15,553) | USD 477.45 (INR 45,534) |
| Backend (staging): Cloud Run, request-based billing, wake-on-traffic, at most one instance (Section 3.7) | Not confirmed | Not confirmed | Not confirmed |
| Tracker cellular data | Not confirmed | Not confirmed | Not confirmed |

The subtotals exclude Firestore overage and backend hosting. Under the global Maps list, the pilot's 18,060 map loads would exceed the 10,000 free loads and cost USD 56.42 (INR 5,381).

Passenger downloads from the Realtime Database and Dynamic Maps loads dominate at campus and large scale. Both grow with `P`; the Realtime Database term also grows with `n_r` (Section 3.3).

The same scenarios with whole-route transactions and the EVD-068 constants come to about 138 GB, 1,096 GB and 6,955 GB per month of backend, passenger and admin download, against 37 GB, 227 GB and 1,162 GB with leaf writes (catalog excluded in both).

### 4.4 Allowances exceeded first

| Scenario | Allowance exceeded | When |
|---|---|---|
| Pilot | ngrok Free, 20,000 requests per month | After about 1.9 h of three trackers |
| Pilot | ngrok Hobbyist, 100,000 requests per month | After about 9.3 h of three trackers |
| Pilot | RTDB Spark download, 10 GB per month | After about 8 days (1.23 GB per day) |
| Pilot | RTDB Blaze no-cost download, 360 MB per day | Every operating day |
| Campus | RTDB Spark connections, 100 | At peak (136) |
| Campus | Firestore reads, 50,000 per day, and writes, 20,000 per day | Every day (102,700 reads, 21,000 writes) |
| Campus | Hosting, 360 MB per day | On each deploy day (1.02 GB) |
| Campus | Dynamic Maps India cap, 70,000 per month | Around day 18 |
| Large | Authentication Spark, 3,000 daily active users | Daily, if the project uses Identity Platform on Spark |
| Large | Firestore writes, 20,000 per day | Every day (47,800) |

## 5. Quotas and limits that cause outages

These limits stop service instead of adding to the bill.

| Limit | Value | Effect when reached | Eki exposure |
|---|---|---|---|
| Spark no-cost quota, any product | Per product | The product is shut off for the rest of the calendar month for every app in the project [5]. The Realtime Database FAQ describes the app as "turned off" until the plan is upgraded or the quota resets [4]. | The pilot exhausts the RTDB download quota in about 8 days. Check the plan under Usage and billing in the Firebase console. |
| RTDB simultaneous connections | Spark 100; 200,000 per database | The limits page does not describe the behaviour at the limit [3]. | Campus peak of 136 exceeds Spark. |
| RTDB writes | 1,000 per second per database, soft | Writes may be rate-limited [3]. | About six writes per fix per bus (estimate: telemetry, matcher, metadata, two public commits, rate-limit lease), so about 160 buses per database. |
| Firestore daily quota on Spark | 50,000 reads, 20,000 writes | More quota requires billing; quotas reset around midnight Pacific time [7]. The Spark shut-off rule above also applies [5]. | Campus and large reads and writes. |
| Hosting transfer on Spark | 360 MB per day or 10 GB per month | After a short grace period the site is disabled until the next month [14]. | Deploy days at campus scale. |
| Hosting storage on Spark | 10 GB | New deploys fail [14]. | Each retained release adds about 21 MB (estimate: the 17 MB build of 2026-10-29 plus 3.85 MB of artwork, Section 3.6); set a release retention limit. |
| Authentication on Spark (Identity Platform) | 3,000 Tier 1 daily active users | Not described [13]. | Large scenario. |
| Authentication account creation | 100 accounts per hour per IP address [13] | Not described. Whether Google sign-in counts as account creation was not confirmed. | First-day onboarding of many students behind one campus NAT address. |
| Maps per-day quota | Set by the operator | Requests fail for the rest of the day [21]. | Only after an operator lowers a quota (Section 6.3). |
| ngrok Free and Hobbyist | 20,000 and 100,000 requests per month | Free allows no usage beyond its allowance; Hobbyist endpoints stop until the billing cycle resets [23]. | Any bus fleet; Section 4.4. |
| Backend device admission | `HTTPS_DEVICE_RATE_PER_MINUTE=90`; `HTTPS_INGRESS_DEVICES_PER_IP` 100 by default and 3 on staging, sized as `ceil(1.5 x` the senders that share one public IP`)`; failed credential checks 20 per IP and 10 per device ID per 15 min | Requests beyond a limit receive HTTP 429 (`backend/.env.example`, `deploy/cloud-run/staging.service.yaml`). Refused credential checks cost no Firestore read or scrypt run, but each request is still billed. | Staging: a third sender behind the tracker's public address. Default: a fleet sharing one public address above 100 devices. |

## 6. Cost controls

### 6.1 Budgets and alerts

1. Create a Cloud Billing budget for the project with alert thresholds, for example at 50%, 90% and 100% of the monthly figure from Section 4.3. Budgets send alerts and do not cap spending [5], [22].
2. Firebase spend caps pause a service at its budget, but they apply only to Firebase AI Logic, App Hosting, Cloud Functions and Extensions [6]. Eki uses none of these, so no spend cap protects the Realtime Database, Firestore, Hosting, Maps or Cloud Run.
3. When a Firebase usage alert email or console notification arrives, follow the Realtime Database FAQ steps for the limit named in it [4].

The operating rules, owner and review cadence that keep these controls in place are in the [cost guardrails runbook](../operations/COST_GUARDRAILS.md).

### 6.2 API key restrictions

| Key | Restrict to |
|---|---|
| `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | HTTP referrers of the Hosting origins; Maps JavaScript API only (`frontend/env.production.example:15`). Applied to the key in project `bustrack-501917` with the referrers `https://bustrack-be165.web.app/*`, `https://bustrack-be165.firebaseapp.com/*`, `http://localhost:3000/*` and `http://localhost:3001/*`. |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | HTTP referrers of the Hosting origins; Firebase APIs only (`frontend/env.production.example:6`) |
| `GOOGLE_MAPS_API_KEY` (server) | Routes API and Places API (New) only. No application restriction, because Cloud Run egress addresses are not fixed; Cloud Run reads the key from the Secret Manager secret `google-maps-server-key`. The server key calls both (`backend/src/routes/polyline.ts:217`, `backend/src/routes/places.ts:73`). |

Keep the browser and server Maps keys separate, as the comment above `GOOGLE_MAPS_API_KEY` in `backend/.env.example` requires. The [configuration reference](../CONFIGURATION.md) lists both keys. Key restrictions are set in the Google Cloud console, not in this repository.

### 6.3 Quota caps

Google documents a lower per-day quota as the way to put a hard cap on a Maps API [21]. Set the Maps JavaScript API, Routes API and Places API (New) daily quotas slightly above the forecast daily calls from Section 4.2. When a quota is reached, maps or route calculations fail for the rest of the day, so size caps from forecasts and review them monthly.

`LIVE_DEPARTURE_ROUTES_ENABLED=false` (`backend/.env.example`) removes the departure-route calls. Passengers then lose the traffic-aware route at departure.

### 6.4 Caching

| Cache | Lifetime | Effect | Code |
|---|---|---|---|
| Place search results | 5 min, 100 queries | Repeated searches make no Places call | `backend/src/routes/places.ts:8,128-132` |
| Stored route geometry | Reused while stops are unchanged | Route saves without stop changes make no Routes call | `backend/src/routes/polyline.ts:669-672` |
| Departure route preview | Reused for 5 min | One Routes call per ride when departure follows within 5 min | `backend/src/services/telemetryRouteService.ts:55,947-948` |
| Route catalog API | 5 s | Reduces Firestore reads for API clients under bursts; the web app reads the `routes` collection through a listener instead | `backend/src/services/apiReadCache.ts:35` |
| Route geometry document | 60 s | At most one Firestore read per route per minute | `backend/src/services/routeGeometryReads.ts:22-24` |
| Telemetry route data | Kept while the shared route listener is current; otherwise 5 min | No Firestore read while the listener is current; otherwise one per route in use per 5 min | `backend/src/services/telemetryRouteService.ts:68,192` |
| Device credentials | 60 s | 3 Firestore reads per device per minute | `backend/src/services/deviceTelemetryService.ts:49` |
| Static assets | One year, immutable | Returning devices fetch HTML only | `firebase.json:96-100` |
| Images, including the transit artwork | 30 days, then 1 day stale-while-revalidate | A returning device fetches the artwork at most once per 30 days | `firebase.json:105-109` |

The credential cache TTL, the telemetry route cache TTL and the lease renewal interval are code constants. Raising them reduces Firestore reads, at the cost of slower credential revocation, slower detection of a missed route edit and slower worker failover respectively. Review each trade-off before changing it.

### 6.5 Listener scoping and publication rate

Current behaviour:

- A passenger listens only to the selected route while tracking and a joined ride's route (`frontend/src/components/passenger/PassengerWorkspace.tsx:335,353,374`), not to the fleet.
- The public projection publishes only listed fields (`backend/src/services/liveBusProjection.ts:15-23,36-43`), about 1.35 KB for a record with every field, and each publication sends only the fields that changed (Section 3.3).
- The admin fleet view listens to every route, so its download grows with `B`.

Changes that would reduce the dominant Realtime Database terms (not implemented; each needs a design change and acceptance tests):

| Change | Term reduced |
|---|---|
| Publish one public commit per fix instead of two | Passenger and admin downloads, about half |
| Replace the passenger Google map with a route view that does not use Google Maps; prerequisites are listed in [EKI-ADR-004](../design/GOOGLE_MAP_REUSE_DECISION.md) | Passenger Dynamic Maps loads, the largest Maps term |
| Close admin dashboards when not in use | Admin fleet download |

### 6.6 Retention

- Firestore: production requires `RETENTION_SWEEPER_ENABLED=true` and the staging manifest sets it (Section 3.4). Review the retention periods, 180 or 90 days by default (`backend/.env.example`), and take a backup before the first run against data that must survive ([staging runtime configuration](../operations/STAGING_RUNTIME_CONFIG.md#5-retention-before-enabling-the-sweeper)).
- Realtime Database: run the retention job described in [RTDB retention](../operations/RTDB_RETENTION.md).
- Hosting: set a release retention limit so old releases do not accumulate storage [14].

### 6.7 Measurement

Repeat this check each month and whenever `B`, `R` or `P` changes:

1. Read the Realtime Database, Firestore, Hosting and Authentication usage in the Firebase console. Firebase bills these totals.
2. Run `firebase database:profile` during service hours to see downloaded bytes by path [26]. The profiler excludes protocol and TLS overhead, so use it to attribute traffic, not to price it.
3. Read `workQueues.publicProjection` and `apiReads` from the admin-only `GET /api/health` (`backend/src/server.ts:258,276,286`). They count public bytes, source reads and cache hits. `workQueues.publicProjection.writeMode` must read `leaf`; `transaction-fallback` means the deployed rules deny the leaf write and every listener is receiving whole routes ([EVD-068](../testing/LIVE_PROJECTION_LEAF_WRITES_2026_11_21.md#6-rollout)).
4. For a controlled capture of payload, watch and connection counts, follow [realtime transport measurements](../operations/REALTIME_TRANSPORT_MEASUREMENTS.md).
5. Read Maps calls per SKU in the Google Cloud console and compare them with Section 4.2.
6. Replace the assumptions in Section 4.1 with the measured values and recompute Section 4.

## 7. Assumptions and uncertainty

1. **Byte sizes.** The Realtime Database constants come from loopback emulator runs: the backend constant from one bus per route in application JSON bytes, the listener constants from protocol frames with one moving bus. They exclude TLS overhead, which Firebase bills [2], so billed bytes are higher. Production measurement with moving buses is still needed.
2. **Moving buses.** The listener constants are per fix of one bus. The model assumes every bus on a route sends one fix per second for `H` hours.
3. **Passenger behaviour.** `V`, `T` and the 2 h peak are assumptions. The passenger download and Dynamic Maps terms are linear in them. The Dynamic Maps term also assumes that every app open is a fresh page load that opens the tracking view, and that each open visits the Routes tab for the Firestore term; both are upper bounds. `V_a` is an assumption.
4. **Map load billing.** This model counts one Dynamic Maps load per constructed `google.maps.Map` and none for a reattached map. Google's pricing pages bill per map load without defining it in those terms, and the Cloud Console metric has not yet confirmed the effect of map reuse ([EKI-ADR-004](../design/GOOGLE_MAP_REUSE_DECISION.md)).
5. **Ride activity.** `r_b`, `L` and `c_r` are assumptions. Reroutes depend on driver behaviour and road works.
6. **Firestore operation counts.** Counts per ride, the fleet reconciliation factor of 4 reads per driver, 1,000 reads per admin day and one `bus_locations` change per lifecycle change are estimates from code reading, not measurements.
7. **Prices not confirmed.** Firestore prices for `asia-south2` and for stored data, Cloud Run unit and outbound data transfer prices, Cloud Logging prices, Identity Platform prices above 50,000 MAU and cellular data plans were not confirmed. Section 4.3 marks these.
8. **Maps price list.** The India list applies only if billing and most usage are in India [17]; otherwise use the global list. Google charges India accounts in INR, so the invoice amount depends on Google's conversion, not on the rate in Section 1.2.
9. **Plan and location.** Cloud Billing is linked to the deployed project `bustrack-be165` (checked on 2026-11-01), which places it on the Blaze plan [5]. The Realtime Database instance is `bustrack-be165-asia-rtdb` in `asia-southeast1` ([RTDB region decision](../design/RTDB_REGION_LATENCY_DECISION.md)). Realtime Database billing does not depend on the database location [2], so the Section 2.1 prices apply. The default Firestore database was recorded in `asia-south2` on 2026-10-11 ([non-motion inventory](../testing/LIVE_NON_MOTION_INVENTORY_2026_10_11.md)).
10. **Hardware prices** are indicative retail listings and change often.
11. **Hosting size and artwork.** The Section 3.6 build sizes predate the transit artwork and the self-hosted fonts, and the Section 4 Hosting figures exclude the one-time artwork download per device. Both understate Hosting storage and transfer.

## 8. References

[1] Google, "Firebase pricing," https://firebase.google.com/pricing. Accessed: 2026-10-30. Realtime Database and Hosting rows rechecked: 2026-11-07.

[2] Google, "Understand Realtime Database billing," https://firebase.google.com/docs/database/usage/billing. Accessed: 2026-11-07.

[3] Google, "Realtime Database limits," https://firebase.google.com/docs/database/usage/limits. Accessed: 2026-10-30.

[4] Google, "Realtime Database FAQ and troubleshooting," https://firebase.google.com/docs/database/faq-and-troubleshooting. Accessed: 2026-10-30.

[5] Google, "Firebase pricing plans," https://firebase.google.com/docs/projects/billing/firebase-pricing-plans. Accessed: 2026-10-30.

[6] Google, "Spend caps," https://firebase.google.com/docs/projects/billing/spend-caps. Accessed: 2026-10-30.

[7] Google, "Understand Cloud Firestore billing," https://firebase.google.com/docs/firestore/pricing. Accessed: 2026-10-30.

[8] Google Cloud, "Firestore pricing," https://cloud.google.com/firestore/pricing. Accessed: 2026-10-30. Page content did not render for retrieval.

[9] Google Cloud, "Free cloud features," https://docs.cloud.google.com/free/docs/free-cloud-features. Accessed: 2026-11-07.

[10] Google Cloud, "Cloud Run pricing," https://cloud.google.com/run/pricing. Accessed: 2026-11-07. Page content did not render for retrieval.

[11] Google Cloud, "Cloud Run locations," https://docs.cloud.google.com/run/docs/locations. Accessed: 2026-10-30.

[12] Google Cloud, "Billing settings for services," https://docs.cloud.google.com/run/docs/configuring/billing-settings. Accessed: 2026-11-07.

[13] Google, "Authentication limits," https://firebase.google.com/docs/auth/limits. Accessed: 2026-10-30.

[14] Google, "Hosting usage, quotas, and pricing," https://firebase.google.com/docs/hosting/usage-quotas-pricing. Accessed: 2026-10-30.

[15] Google, "Google Maps Platform core services pricing list," https://developers.google.com/maps/billing-and-pricing/pricing. Accessed: 2026-10-30.

[16] Google, "Google Maps Platform core services pricing list, India," https://developers.google.com/maps/billing-and-pricing/pricing-india. Accessed: 2026-10-30.

[17] Google, "Google Maps Platform pricing in India," https://developers.google.com/maps/billing-and-pricing/india. Accessed: 2026-10-30.

[18] Google, "Google Maps Platform API usage details," https://developers.google.com/maps/billing-and-pricing/sku-details. Accessed: 2026-10-30.

[19] Google, "Routes API usage and billing," https://developers.google.com/maps/documentation/routes/usage-and-billing. Accessed: 2026-10-30.

[20] Google, "Text Search (New)," https://developers.google.com/maps/documentation/places/web-service/text-search. Accessed: 2026-10-30.

[21] Google, "Manage your costs," https://developers.google.com/maps/billing-and-pricing/manage-costs. Accessed: 2026-10-30.

[22] Google Cloud, "Create, edit, or delete budgets and budget alerts," https://docs.cloud.google.com/billing/docs/how-to/budgets. Accessed: 2026-10-30.

[23] ngrok, "Pricing," https://ngrok.com/pricing. Accessed: 2026-10-30.

[24] GitHub, "GitHub Actions billing," https://docs.github.com/en/billing/concepts/product-billing/github-actions. Accessed: 2026-10-30.

[25] Reserve Bank of India, "Reference rate, INR per USD (source: FBIL)," https://www.rbi.org.in/. Accessed: 2026-10-30.

[26] Google, "Profile Realtime Database performance," https://firebase.google.com/docs/database/usage/profile. Accessed: 2026-10-30.

[27] Google, "Maps JavaScript API usage and billing," https://developers.google.com/maps/documentation/javascript/usage-and-billing. Accessed: 2026-10-30.

[28] techiesms, "ESP32 Development Board, 30 Pin WiFi Bluetooth Type-C (CP2102)," https://techiesms.com/product/esp32-development-board-30-pin-type-c/. Accessed: 2026-10-30.

[29] Probots, "ESP32 30 pin CP2102 development board," https://probots.co.in/esp32-30-pin-cp2102-development-board.html. Accessed: 2026-10-30.

[30] Robu.in, "NEO-M8N GPS Module with Ceramic Active Antenna," https://robu.in/?p=43095. Accessed: 2026-10-30.

[31] IndiaMART, "NEO-M8N GPS Module with Compass for APM," https://m.indiamart.com/proddetail/neo-m8n-gps-module-with-compass-for-apm-with-extra-connector-for-pixhawk-2853341537297.html. Accessed: 2026-10-30.

[32] Zbotic, "DC-DC 3A 5V-12V to 5V step-down power supply module," https://zbotic.in/product/dc-dc-3a-5v-12v-to-5v-step-down-power-supply-module/. Accessed: 2026-10-30.

[33] Zbotic, "Dual USB output car charger 5V 3A buck regulator module," https://zbotic.in/product/dual-usb-output-9v-12v-24v-36v-car-charger-switch-5v-dc-dc-power-supply-module-3a-buck-regulator/. Accessed: 2026-10-30.

[34] Reliance Jio, "What is the price of a JioFi M2S device?," https://www.jio.com/help/faq/devices/jiofi/what-is-the-price-of-the-jiofi-m2s-device/. Accessed: 2026-10-30.

[35] Google, "Native mode support in Cloud Firestore Standard and Enterprise editions," https://firebase.google.com/docs/firestore/compare-editions-for-native-mode. Accessed: 2026-10-30.

[36] Google Cloud, "Logging and viewing logs in Cloud Run," https://docs.cloud.google.com/run/docs/logging. Accessed: 2026-11-07.

[37] Google Cloud, "Google Cloud Observability pricing," https://cloud.google.com/stackdriver/pricing. Accessed: 2026-11-07. Page content did not render for retrieval.
