# Eki Frontend

| Document ID | Version | Status | Last updated |
|---|---|---|---|
| EKI-PKG-002 | 5.5 | Current | 2026-12-26 |

## 1. Purpose

`frontend/` is the Eki web client. It is a Next.js 16 App Router application that `next build` exports as static files, served by Firebase Hosting as an installable progressive web app (PWA). It contains the passenger workspace, the administrator workspace, the feedback console and a home-screen install guide.

This guide covers building, running, data access, sign-in, the service worker and the Content Security Policy (CSP). Colours, screens and components are described in the [UI design system](../docs/design/UI_DESIGN_SYSTEM.md). Environment variables are listed in the [configuration reference](../docs/CONFIGURATION.md).

`AGENTS.md` and `CLAUDE.md` in this folder hold the constraints for coding agents. `next dev` writes the rules block in `AGENTS.md`; leave that block as generated.

## 2. Prerequisites

| Requirement | Detail |
|---|---|
| Node.js | Version 24, the version CI uses (`.github/workflows/ci.yml`). |
| Dependencies | Installed from the repository root with `npm ci`. The root `package.json` declares `frontend` and `backend` as npm workspaces with one `package-lock.json`. |
| Firebase project | Authentication with the Google provider, Firestore and Realtime Database (RTDB). |
| Google Maps | A browser API key for the Maps JavaScript API and a Map ID. |
| Backend | Required for profile bootstrap, boarding, chat and every administrator action. See [getting started](../docs/GETTING_STARTED.md). |

Locked versions in `package-lock.json`:

| Package | Version |
|---|---|
| `next` | 16.4.3 |
| `react`, `react-dom` | 19.3.1 |
| `firebase` | 13.1.0 |
| `@vis.gl/react-google-maps` | 1.10.1 |
| `lucide-react` | 1.62.0 |
| `tailwindcss`, `@tailwindcss/postcss` | 4.3.3 |
| `workbox-build` | 7.4.1 |
| `vitest` | 4.1.12 |
| `typescript` | 6.0.3 |

TypeScript 6 defaults `compilerOptions.types` to an empty list, so an `@types` package that no file imports declares no global names unless the list includes it. `tsconfig.json` therefore lists `node` and `google.maps`. Add any other package that only declares global names to that list.

## 3. Run the development server

1. From the repository root, run `npm ci`. Expected result: one `node_modules/` folder at the root.
2. Create `frontend/.env.local` with the `NEXT_PUBLIC_*` values from the [frontend variables](../docs/CONFIGURATION.md#4-frontend-variables). `frontend/env.production.example` lists every public variable except the optional Profile build label variables `NEXT_PUBLIC_BUILD_VERSION` and `NEXT_PUBLIC_BUILD_DATE`. For a backend on the same computer, set `NEXT_PUBLIC_BACKEND_URL=http://localhost:4000`.
3. Run `npm run dev --workspace=frontend`, or `npm run dev` to start the frontend and backend together. Expected result: Next.js listens on port 3000 on all interfaces.
4. Open `http://localhost:3000`. Expected result: the landing page with **Continue with Google**.

Next.js compiles `NEXT_PUBLIC_*` values into the client bundle. Restart the development server after changing one. To open the app from a phone on the same network, see [local testing](../docs/operations/LOCAL_TESTING.md).

## 4. Scripts

Scripts in `frontend/package.json`, run with `npm run <script> --workspace=frontend`:

| Script | Command | Use |
|---|---|---|
| `dev` | `cross-env NODE_OPTIONS=--max-old-space-size=4096 next dev --hostname 0.0.0.0` | Development server with a 4 GB Node heap, reachable from the local network. |
| `build` | `next build` | Static export to `frontend/out/`. It does not generate the service worker or the CSP. |
| `start` | `next start` | Not usable: Next.js refuses `next start` with `output: "export"`. |
| `lint` | `eslint` | ESLint flat config in `eslint.config.mjs`. |
| `test` | `vitest run src` | Unit and component tests (`*.test.ts`, `*.test.tsx`) beside the source. |

Root scripts that build or check the frontend:

| Script | Effect on the frontend |
|---|---|
| `npm run build` | Backend build, `next build`, `scripts/compile-hints.mjs`, `scripts/inline-landing-css.mjs`, `scripts/generate-sw.mjs`, `scripts/update-csp.mjs`, `scripts/verify-web-backend-contract.mjs`. |
| `npm run build:production` | `npm run build` with `EKI_STRICT_PRODUCTION_BUILD=true`. See [Section 11](#11-static-export-and-hosting). |
| `npm run verify:ui-contracts` | Source checks in `scripts/verify-ui-contracts.mjs`, for example that the passenger map uses the shared stop-label helper. |
| `npm run test:e2e:admin` | Playwright admin, auth, landing-page layout and feedback suite with synthetic Firebase dependencies. |

Test suites and their viewports are described in the [test strategy](../docs/testing/TEST_STRATEGY.md).

## 5. Routes

| Route | Source | Access | Content |
|---|---|---|---|
| `/` | `src/app/page.tsx` | Public | Landing page and Google sign-in. The footer links to `/install` (**Install the app**, `src/components/shared/InstallGuideLink.tsx`). A signed-in user is redirected to a workspace. |
| `/passenger` | `src/app/passenger/` | `RoleGuard` roles `passenger`, `driver`, `admin` | Passenger workspace with the bottom tabs Live (live routes and tracking), Routes (published route schedules) and Profile. |
| `/admin` | `src/app/admin/` | `RoleGuard` role `admin` | Administrator workspace with the tabs Live Ops, Routes, Fleet & People, History, Feedback and Settings. |
| `/feedback` | `src/app/feedback/` | `RoleGuard` role `admin` | Standalone feedback console. The admin Feedback tab renders the same `FeedbackPanel`. |
| `/install` | `src/app/install/` | Public | Home-screen install guide. `lib/installPlatform.ts` classifies the device. Android shows **Install Eki** once the browser fires `beforeinstallprompt`, otherwise the Chrome menu steps. iOS Safari shows the Share and **Add to Home Screen** steps. Other iOS browsers and in-app views show **Copy link** with advice to open the page in Safari. A desktop browser is asked to open the link on a phone and gets the same **Copy link** button, and a standalone window reports that Eki is installed. With JavaScript turned off, a `<noscript>` section lists the manual steps for every platform (the landing page likewise explains that Eki needs JavaScript). Every branch ends with a **Back to Eki** link to `/`, so the page is never a dead end. |
| `/manifest.webmanifest` | `src/app/manifest.ts` | Public | PWA manifest. |
| `/robots.txt`, `/sitemap.xml` | `src/app/robots.ts`, `src/app/sitemap.ts` | Public | When `NEXT_PUBLIC_SITE_INDEXING` is not `false`, robots disallows `/admin`, `/passenger`, `/feedback` and `/api/`, and the sitemap lists `/` and `/install`. Otherwise robots disallows everything. |

There is no driver route. A user with the `driver` role opens `/passenger`. The protected layouts also set `robots: { index: false, follow: false }`.

After sign-in, `/` opens the workspace saved in `localStorage` key `eki:last-workspace` when the role allows it, otherwise `/admin` for administrators and `/passenger` for everyone else. `RoleGuard` writes that key whenever an allowed workspace renders.

## 6. Source layout

| Path | Contents |
|---|---|
| `src/app/` | Routes, the root layout, metadata routes, `icon.png` and `apple-icon.png`. The root layout self-hosts Roboto and Playfair Display through `next/font` as the CSS variables `--font-roboto` and `--font-playfair`. |
| `src/app/globals.css` | The Tailwind import, the default tokens on `:root` (warm blacks and the orange accent `#FA5D29`) that the landing page, `/install` and `/feedback` keep, the `@theme inline` colour aliases (`ui-*`, `brand-*`), the transit artwork and landing layout, passenger layout classes and shared component classes. It imports `brand-theme.css`. |
| `src/app/brand-theme.css` | The Ahmedabad University palette, font and gradient tokens shared by the passenger and administrator workspaces, scoped with `:root:has(.passenger-layout, .admin-layout)` so that dialogs portalled outside a layout inherit them. |
| `src/app/passenger/theme.css`, `src/app/admin/theme.css` | The surface rules of each workspace, imported by its `layout.tsx`. The passenger file holds the `pp-*` classes, the phone Live routes sheet and the bottom navigation. The admin file holds the dark Live Ops scope and the continuous corners. |
| `src/components/admin/` | Live Ops dashboard, route editor, fleet and personnel, ride history, feedback console, settings with the passenger route schedule editor (`PassengerRoutesSettings`), and `AdminPanelErrorBoundary`. |
| `src/components/passenger/` | `PassengerWorkspace`, the Thumb drawer stop picker (`PassengerBoardingView` and `StopPickerSheet`), the app tour (`AppTour`), account tab, route schedule tab (`RoutesTab`), route timeline, layout constants (`passengerFrame.ts`) and loading shell. `ui/` holds `BottomSheet`, `RouteCarousel` and `PassengerDate` (today's date above the Live Routes title). |
| `src/components/maps/` | Passenger map, road polylines (`DirectionsRoute`), bus glyph, traffic layer. |
| `src/components/shared/` | Components used by both roles: `RoleGuard`, chat (`MessagingPanel`), `FeedbackModal`, workspace links, prefetch and loading, `TransitArtwork` (the background paintings of the landing page and the passenger workspace) and `InstallGuideLink` (the landing footer link to `/install`). |
| `src/components/ui/` | `ConfirmModal`, `AlertModal`, `InAppSelect` (listbox) and `CustomSelect` (native select). |
| `src/components/*.tsx` | `Providers`, `MapProviders`, `ServiceWorkerRegistrar`, `TelemetryTraceControls`. |
| `src/hooks/` | Auth, Firestore collections, settings, passenger route schedules, live route catalog, RTDB reconnect, live-health clock, marker smoothing, dialog focus. |
| `src/lib/` | Code without React: Firebase clients, API client, live bus store, bus health, stop progress, ETAs, route geometry, feedback store, route line labels (`routeLineLabel.ts`), install platform detection (`installPlatform.ts`), the browser-simulated rides (`rideSimulation.ts`, driving the demo ride in `demoRide.ts` and the app tour's ride on a published route, the Vaishnodevi route first, in `tourRide.ts`, served to the map through `passengerLiveSource.ts`) and the first-sign-in check for the app tour (`firstRunTour.ts`). |
| `src/config/` | `maps.ts` (Maps key, Map ID, default centre, map options), `passenger.ts` (default service start time, feedback word limit of 200) and `university.ts` (University links, each shown only when its URL is set, and the optional Profile build label from `NEXT_PUBLIC_BUILD_VERSION` and `NEXT_PUBLIC_BUILD_DATE`). |
| `src/test-support/` | `fakeGoogleMapsSdk.ts`, a test-only Google Maps SDK that counts map constructions for the map-load tests. |
| `src/sw.js` | Service worker source. |
| `public/` | Manifest icons, the Google mark `google-g.svg`, logo files and other images. `images/` holds the transit artwork WebP delivery sizes and the 1200x630 Open Graph/Twitter card `social-card.jpg` (`node scripts/generate-social-card.mjs`). |

Imports use the alias `@/` for `src/` (`tsconfig.json`, `vitest.config.mts`).

## 7. Data access

The browser reads live and configuration data directly from Firebase and sends every privileged or validated write to the backend. Firestore listeners, the live bus store and the route catalog wait for `waitForAuth()` (`lib/authState.ts`) and discard results from an earlier sign-in generation. Collection and document shapes are defined in the [Firebase data model](../docs/data/FIREBASE_DATA_MODEL.md).

### 7.1 Firebase reads

| Data | Location | Mechanism | Code |
|---|---|---|---|
| Live buses of one route | RTDB `publicRouteBuses/route:<routeId>/buses` | One snapshot, then child deltas. One shared store per route, disposed when the last subscriber leaves. The passenger workspace subscribes only while the tracking view is open, plus a joined ride's route. | `lib/liveBusStore.ts`, `lib/createLiveBusStore.ts` |
| Live fleet (admin) | RTDB `publicRouteBuses` | Same store in fleet scope. | same |
| Route availability | RTDB `liveRouteCatalog/values`, `clientProjectionStatus/public` | `onValue` | `hooks/useLiveRouteCatalog.ts` |
| Reroute geometry | RTDB `activeRouteGeometry/<node>/<version>` | Read once per geometry version. | `lib/activeRouteGeometry.ts` |
| Connection and server clock | RTDB `.info/connected`, `.info/serverTimeOffset` | `onValue` | `hooks/useRTDBResume.ts`, `lib/serverClockSync.ts` |
| Routes, buses, last known locations, ride sessions | Firestore `routes`, `buses`, `bus_locations`, `ride_sessions` | `onSnapshot` through one shared cache per query. | `hooks/useCollection.ts` |
| Operators | Firestore `drivers` (administrators: up to 250; others: their own record) | `onSnapshot` | `hooks/useDrivers.ts` |
| Global settings | Firestore `settings/global` | `onSnapshot` | `hooks/useSettings.ts` |
| Passenger route schedules | Firestore `settings/passengerRoutes`, joined with `routes` | `onSnapshot`; malformed entries are dropped and deleted routes and stops skipped (`lib/passengerRouteSchedule.ts`) | `hooks/usePassengerRouteConfig.ts` |
| Chat | Firestore `ride_sessions/<id>/messages`, latest 200 | `onSnapshot` while the chat is open | `components/shared/MessagingPanel.tsx`, `lib/rideChatMessages.ts` |
| Chat unread count (the passenger's joined ride; for an administrator, each open ride on Live Ops) | Same collection, its own query of the latest 10 messages (enough for 1 to 9 and "9+") | `onSnapshot` for the whole joined ride, or while Live Ops is open, apart from the chat panel's 200-message query | `hooks/useRideChatUnread.ts` |
| Ride chat history (admin) | Firestore `ride_sessions/<id>/messages` and `ride_sessions/<id>/archivedMessages` | `onSnapshot` through `useCollection`, 100 messages per page, only while the ride is expanded in History or shown as the last ride in Live Ops | `components/admin/RideHistoryMessages.tsx` |
| Last ride of a bus with no ride running (admin chat) | Firestore `ride_sessions`, the 25 newest of the fleet by `armedAt`, 75 more per **Look further back** | `onSnapshot` through `useCollection`, only while that chat is open | `components/admin/LastRideChat.tsx` |
| Role fallback | Firestore `users/<uid>` | `getDoc` | `hooks/useAuth.ts` |

The browser writes to Firestore only for feedback (`lib/feedbackStore.ts`): a transaction that creates the `feedbacks` record and the `feedbackCooldowns` stamp, a server read of the latest 200 records for administrators, and a status update. It never writes to RTDB. Reconnect timing is described in the [RTDB reconnect runbook](../docs/operations/RTDB_RECONNECT_RECOVERY.md).

### 7.2 HTTP calls

`lib/apiClient.ts` sends requests to `NEXT_PUBLIC_BACKEND_URL` with a Firebase ID token as `Authorization: Bearer`. It applies a 10 s default timeout, validates the response shape and honours `Retry-After`. It rejects a backend URL that uses `http:` on a non-local host or contains credentials, a query or a fragment. For ngrok hosts it adds the `ngrok-skip-browser-warning` header.

| Caller | Request |
|---|---|
| Sign-in | `POST /api/users/bootstrap` |
| Boarding | `POST /api/sessions/<id>/join`; restore with `GET /api/sessions/<id>/status` |
| Chat | `POST /api/sessions/<id>/messages` |
| Passenger map | `GET /api/routes/<id>/geometry` when stored geometry is missing |
| Account deletion | `POST /api/v2/privacy-deletion-requests` |
| Route editor | `PUT /api/routes/<id>`, save-operation polling, `DELETE /api/routes/<id>`, `/api/places/search` |
| Fleet | `PUT` and `DELETE /api/fleet/buses/<id>` and `/api/fleet/drivers/<id>` |
| Live Ops | `POST /api/shifts/stop`, `PATCH /api/shifts/delay`, `DELETE /api/shifts/<id>/messages`, `POST /api/v2/ride-sessions` |
| History and settings | `DELETE /api/shifts/<id>/history`, `PATCH /api/v2/settings/global`, `PUT /api/v2/settings/passenger-routes` |
| Telemetry trace | `GET /api/health` (administrators only) from `window.__ekiTelemetryTrace.downloadHealth()` in a tab opened with `?telemetryTrace=1`; see the [browser telemetry trace](../docs/operations/BROWSER_TELEMETRY_TRACE.md) |

The [HTTP contract](../docs/api/HTTP_CONTRACT.md) and the [API reference](../backend/API.md) define each endpoint.

## 8. Authentication flow

1. The root layout mounts `AuthProvider` (`hooks/useAuth.ts`). It imports the sign-in code (Firebase Auth) one attempt at a time, and when depends on the page (`lib/authLoadPolicy.ts`). On `/passenger`, `/admin` and `/feedback` it loads after first paint. On the landing page it also loads after first paint when the browser probably holds an account (a `firebase:authUser:` record, an `eki:role:` hint or `eki:last-workspace` in local storage, unreadable storage, or a Google redirect in progress), so a signed-in visitor is still sent to their workspace. A signed-out landing page shows **Continue with Google** at once and loads the code on the visitor's first pointer, touch, key, focus or wheel input, or on the tap itself. `/install` and the 404 page never load it. This keeps Firebase out of the public pages' hydration (#522); the slow-restoration notice starts only once loading starts. A failed download is retried after 2, 5, 10, 20 and then every 30 s, or at once when the browser goes `online`; meanwhile the page shows "Sign-in could not load. Check your connection; retrying automatically." A Firebase Auth setup error such as `auth/invalid-api-key` is not retried and asks for a reload.
2. `lib/firebaseAuth.ts` initialises Auth with persistence in this order: local storage, IndexedDB, session storage. On `<project>.web.app` or `<project>.firebaseapp.com`, the auth domain is the current host (`lib/firebaseAuthDomain.ts`); on other hosts it is `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`. It installs Firebase's popup and redirect resolver at startup only on popup platforms or while the tab returns from a Google redirect, because with the resolver installed Firebase loads Google's sign-in frame before it reports the first auth state. Redirect sign-in passes the resolver per call.
3. Google is the only provider. Sign-in uses a popup, or a full-page redirect when the auth domain equals the page host and the device is a phone or tablet or the app runs standalone (`lib/googleSignInFlow.ts`). When the popup takes longer than 8 s or fails with an error that permits it, the page offers **Continue with full-page Google sign-in**.
4. **Continue with Google** becomes usable as soon as the sign-in code loads (on a signed-out landing page, at once; the tap loads the code), while Firebase may still be restoring a saved session. Only while a Google redirect is pending (the app's `eki:google-redirect-pending` marker or Firebase's `firebase:pendingRedirect:<apiKey>:[DEFAULT]` flag in session storage) does the button read "Preparing sign-in…" until the redirect result settles. On a phone, a tap during restoration waits for the restored state. On every platform, a tap while a restored account is being verified finishes that verification instead of opening Google again. A redirect that fails before leaving the page clears both pending flags.
5. Until Firebase reports its first auth state, the user state is unknown, not signed out: protected views stay closed. After 8 s from the start of loading, the landing page shows "Still checking your sign-in. The connection looks slow; this continues on its own." and `RoleGuard` shows "Still signing you in." with the same explanation; both offer **Reload**. `RoleGuard` also shows that screen after 10 s of loading. A browser that holds a sign-in (an `eki:signed-in` hint that `AuthProvider` keeps while Firebase reports an account, or Firebase's own `firebase:authUser:` record) sees "Checking your sign-in…" on `/` instead of the signed-out landing page until the account is verified or Firebase reports none, for at most 8 s (`lib/landingView.ts`). A constant inline script in the root layout marks `<html>` before the first paint so the exported landing page stays hidden until React runs; the build hashes it into the CSP with the other inline scripts.
6. On every Auth state change, `beginAuthVerification()` closes the readiness gate and the client refreshes the ID token (10 s timeout). A `role` claim of `passenger`, `driver` or `admin` is accepted. `role: "admin"` also requires `admin: true`; otherwise the user sees "Your administrator access is not synchronized". A transient failure is retried after 1, 2, 4, 8, 16 and 30 s; during these timer retries the error stays on screen with "retrying automatically" ([RTDB reconnect runbook](../docs/operations/RTDB_RECONNECT_RECOVERY.md)).
7. Without a role claim, the client reads `users/<uid>` and calls `POST /api/users/bootstrap`. A driver or admin profile role must then appear in the refreshed claims. An unknown profile role becomes `passenger`.
8. `notifyAuthReady()` opens the gate, and data hooks start their listeners.
9. Sign-out closes the gate, removes `eki:role:<uid>` and `eki:last-workspace`, and clears the collection, settings and live bus caches.

`RoleGuard` only controls presentation and navigation. The backend and the Firebase security rules enforce authorization; see [privileged database authorization](../docs/security/PRIVILEGED_DATABASE_AUTHORIZATION.md).

## 9. PWA and service worker

`src/app/manifest.ts` produces the manifest. Its colours and icons are listed in the [UI design system](../docs/design/UI_DESIGN_SYSTEM.md#9-pwa-manifest-and-map-styling).

`scripts/generate-sw.mjs` runs after `next build` and `scripts/compile-hints.mjs`. It uses Workbox `injectManifest` to bundle `src/sw.js` into `frontend/out/sw.js`. The precache holds every exported HTML file, `manifest.webmanifest`, `icon*.png`, `apple-icon.png`, and every `/_next/static` JavaScript or CSS file that an exported HTML file references. The build fails if one file exceeds 1 MB or the precache exceeds 2 MB. When the inputs are unchanged, the script reuses the `sw.js` cached in `frontend/.next/cache/sw/`.

| Requests | Strategy | Cache |
|---|---|---|
| Page navigations | Network first. When Hosting has not answered within 2.5 s, the worker serves the HTML shell precached with this worker (whose chunks are precached too), or else the cached copy, while the network response keeps updating the cache; with nothing readable it keeps waiting. When the fetch fails, it serves the route's precached shell or `/index.html`. A cache read that fails counts as a miss. One entry per path with the query string removed; at most 10 entries for 7 days. | `eki-navigations` |
| Same-origin `/_next/static/` | Cache first, at most 120 entries for 30 days. | `eki-next-static` |
| Same-origin images | Cache first, at most 100 entries for 30 days. | `eki-images` |
| Google Fonts CSS and files | Stale-while-revalidate and cache first, readable responses only. The app requests nothing from Google Fonts: `next/font` serves Roboto and Playfair Display from the app's own `/_next/static/` path. | `eki-google-fonts-css`, `eki-google-fonts-woff` |
| Google Maps loader, tiles and icons | Network only. | none |
| Google Auth helpers, RTDB, Identity Toolkit, Secure Token | Network only. | none |
| Everything else, including the backend API | Network only. | none |

`ServiceWorkerRegistrar` registers `/sw.js` after the `load` event with scope `/` and `updateViaCache: "none"`. It checks for updates every 15 minutes and when the tab becomes visible. A new worker waits until every tab of the app is closed. On activation it deletes the caches `eki-firebase-sdk`, `eki-navigations` and `eki-google-maps`. In development the registrar unregisters any worker instead. The reasons no account-scoped response is cached are given in [security architecture](../docs/security/SECURITY_ARCHITECTURE.md#63-service-worker).

## 10. Content Security Policy

The policy is the `Content-Security-Policy` header for source `**` in `firebase.json`. After the service worker step, `scripts/update-csp.mjs` hashes every inline script in the exported HTML and rewrites `script-src`, `connect-src`, `img-src` and `frame-src`; `connect-src` receives the origin of `NEXT_PUBLIC_BACKEND_URL`. The generated sources and the fixed directives are listed in [security architecture](../docs/security/SECURITY_ARCHITECTURE.md#62-content-security-policy-generation).

For work on this package:

- The script reads `frontend/.env*` through `@next/env`, as `next build` does, so a backend URL set only in `frontend/.env.local` still reaches the policy.
- It fails when it finds no inline script or when a managed directive is missing.
- `scripts/verify-web-backend-contract.mjs` then checks that `connect-src` contains the backend origin. In a production build a missing `NEXT_PUBLIC_BACKEND_URL` fails the build.
- `npm run build` edits the tracked `firebase.json`. Commit changed hashes with the change that caused them, but not a local backend origin or RTDB host taken from `frontend/.env.local`; the tracked policy carries neither.

## 11. Static export and hosting

`next.config.ts` sets:

| Setting | Value and effect |
|---|---|
| `output` | `"export"`: `next build` writes static HTML, JavaScript and CSS to `frontend/out/`. There is no Node.js server, middleware or proxy at runtime. |
| `generateBuildId` | SHA-256 hash of the build inputs (source, `public/`, configuration and the root lockfile), truncated to 32 hexadecimal characters. Unchanged source gives an identical `out/`. |
| `images.unoptimized` | `true`: no image optimisation server. `TransitArtwork` serves the background paintings through a `<picture>` element: portrait and landscape WebP sources with three widths each in `srcset`, and the full-size landscape WebP as the fallback `<img>`. |
| `productionBrowserSourceMaps` | `true`. The service worker does not precache `.map` files. |
| `experimental.optimizePackageImports` | `["lucide-react"]`. |
| `devIndicators` | Shown only when `EKI_DEVTOOLS=true`. |

With `EKI_STRICT_PRODUCTION_BUILD=true`, which `npm run build:production` sets, `next.config.ts` fails if any required `NEXT_PUBLIC_*` value is missing, or if `NEXT_PUBLIC_FIREBASE_DATABASE_URL` or `NEXT_PUBLIC_BACKEND_URL` is not a non-local HTTPS URL.

After `next build`, `scripts/compile-hints.mjs` processes the chunks that the landing page loads at start-up: every `/_next/static/chunks/*.js` file that `out/index.html` loads with a `<script src>`, except the `nomodule` polyfill. All but one of them are root chunks that every page loads.

- The step adds V8's `//# allFunctionsCalledOnLoad` comment as the first line of each chunk and moves the chunk's source map down one line: a flat map gets an empty first line, and an index map (the form Next.js 16.5's bundler emits) has every section offset moved down one line. Chromium then compiles the whole file on the background thread that streams it, instead of compiling each Turbopack module on the main thread when hydration first runs it. Other browsers ignore the comment.
- Eager compilation also compiles functions that never run. It uses background CPU time and memory, and a streamed chunk runs only after it is compiled.
- The build fails when a chunk's source map reference is not a single `//# sourceMappingURL=` line inside `/_next/static/`, when a map is neither flat nor an index map whose sections carry their own maps, or when the chunks exceed 170 KiB gzipped (`LANDING_JS_GZIP_BUDGET_BYTES` in the script). The budget message lists each chunk's size.
- Chunk names do not change, and Hosting serves them as immutable for one year, so a browser can keep an unmarked copy until a later release renames the chunk. The step therefore adds only comments.

`scripts/compile-hints.test.mjs` checks the step and that it runs before `scripts/generate-sw.mjs`.

Then `scripts/inline-landing-css.mjs` replaces the render-blocking stylesheet link in `out/index.html` with an inline `<style>` of the same CSS (asset URLs made absolute), so the first paint no longer waits for a second round trip (`index.html` grows from 4.6 to 21.9 KiB gzipped). Hydration still waits for React to fetch the same CSS file, as described in the lab budget section below. The step leaves every link in place when the stylesheets together exceed 24 KiB gzipped. `scripts/inline-landing-css.test.mjs` checks the step and that the CSP still allows inline styles; `scripts/compile-hints.test.mjs` checks that it runs after `scripts/compile-hints.mjs` and before `scripts/generate-sw.mjs` and `scripts/update-csp.mjs`.

### Landing page lab budget (LCP 2.5 s, Android TBT 600 ms)

`node scripts/qa/measure-landing-vitals.mjs [frontend/out] [label] [runs] [path]` serves a built export gzipped on 127.0.0.1 and drives Playwright Chromium over CDP, one cold context per run, with the service worker blocked. Desktop: 1350x940, 40 ms RTT, 10 Mbps, no CPU throttle. Android: 412x823 at 2x, 562.5 ms RTT, 1474.56 kbps down, 6x CPU. It prints each run and the median, minimum and maximum of LCP, FCP and TBT, plus the LCP element. TBT is the sum of (duration - 50 ms) of long tasks that start after FCP, over a settle window of 8 s (Android) or 4 s (desktop) after `load`. It needs `@playwright/test` with Chromium installed and a build made with `npm run build`. It is a lab number, not field p75.

CPU throttling is relative to the host, so a host busy with other work inflates the Android numbers. Check the load before a run and record it.

Measured 2026-12-08 on the `origin/main` code of that day, Node v26.8.2 (the repo targets 24), Windows 11, a build without Firebase or backend environment values, 5 cold runs per profile, four sessions:

| Session (host CPU load) | Desktop LCP median (range) | Android LCP median (range) | Android TBT median (range) |
| --- | --- | --- | --- |
| 1 (54%) | 408 ms (352-1424) | 2548 ms (2360-3460) | 348 ms (139-531) |
| 2 (25%) | 452 ms (432-796) | 2132 ms (2100-2476) | 149 ms (5-195) |
| 3 (57%) | 400 ms (376-480) | 2732 ms (2440-3304) | 482 ms (217-1066) |
| 4 (56%) | 376 ms (368-420) | 2248 ms (2044-3396) | 396 ms (178-793) |

- Desktop TBT is 0 ms in every run.
- The LCP element is the hero `h1` (text), not the artwork picture. FCP equals LCP in every run.
- Android TBT is within 600 ms at the median in every session after the compile hints, with single runs up to 1066 ms on a loaded host.
- Android LCP is within 2.5 s at the median only on the quiet host (session 2); one of the three loaded sessions is also within it, two are over. The result is not stable enough to call the budget met.
- Android LCP is bound by network round trips, not by script. With every script tag removed, FCP does not change (2.4-3.2 s); with the stylesheet link removed as well, FCP drops to about 0.9 s. The render-blocking stylesheet (one extra 562.5 ms round trip, 17.3 KiB gzipped) is what FCP waits for. `experimental.inlineCss` was tried and not adopted: it moved the Android LCP median from about 2.5 s to 2.2 s, but grows `index.html` from 4.6 KiB to 58 KiB gzipped and breaks `scripts/compile-hints.mjs`. The post-build step below fixes it without those costs.
- Field p75 on the deployed site is not covered by this lab run.

#### After inlining the landing stylesheet (#498)

`scripts/inline-landing-css.mjs` (a post-build step, after `compile-hints.mjs` and before `generate-sw.mjs` and `update-csp.mjs`) replaces the `<link rel="stylesheet">` in `out/index.html` with a `<style data-href data-precedence="next">` that holds the same CSS, with `url(../media/...)` rewritten to absolute `/_next/static/media/...` paths; any other relative `url()` stops the build. `index.html` grows from 4.6 KiB to 21.9 KiB gzipped; other pages are unchanged. The CSP already allows inline styles (`style-src 'unsafe-inline'`). Browsers ignore `'unsafe-inline'` when the same directive also lists a hash or a nonce, so the test fails if `style-src` gains one. The step leaves every link in place when the stylesheets together would exceed 24 KiB gzipped (`INLINE_CSS_GZIP_BUDGET_BYTES`). `scripts/inline-landing-css.test.mjs` checks it.

The first paint no longer waits for the CSS, but hydration still does. React 19 does not adopt the inline `<style>`. During the hydration render it looks for a `<link rel="stylesheet">` with the file's URL, finds none, adds its own `<link rel="preload" as="style">` for the same file, and holds the hydration commit until that file has loaded. It then inserts a `<link rel="stylesheet">` after the inline `<style>`, in the same precedence, which is why the `<style>` keeps `data-precedence="next"`. That fetch starts only when React starts hydrating, so on a cold load the hydration commit comes at least one network round trip later. The fetch also puts the file in the HTTP cache for the other routes. A `<link rel="preload" as="style">` written into the exported HTML would start the fetch with the HTML, and React reuses a preload it finds in the document; the CSS would then share the connection with the HTML and the scripts before the first paint. That is a known follow-up option, not part of this step.

Interleaved before/after on the same host: three sessions of 5 cold runs per variant (before = the export without the step, after = the same export with it), Node v26.8.2, host CPU load 77-100% throughout (other work was running, so these numbers are pessimistic):

| Session | Android LCP median before (range) | Android LCP median after (range) | Android TBT median before | Android TBT median after (range) |
| --- | --- | --- | --- | --- |
| 1 | 2564 ms (2448-2644) | 1916 ms (1332-2288) | 407 ms | 481 ms (89-709) |
| 2 | 2516 ms (2360-2856) | 1796 ms (1572-1896) | 415 ms | 248 ms (203-506) |
| 3 | 2392 ms (2316-2724) | 1684 ms (1548-1896) | 378 ms | 447 ms (268-616) |

Desktop LCP median fell from 428-436 ms to about 330 ms and TBT stayed 0 ms. Single-run Android TBT after the change can be higher because first paint now comes earlier, so more hydration tasks start after FCP and are counted; the medians stay within 600 ms. This is a lab result only: field p75 on the deployed site is not measured here and stays open in #498.

Firebase Hosting serves `frontend/out` with `cleanUrls: true`. The header rule for `/`, `/admin`, `/feedback`, `/install` and `/passenger` sends `Cache-Control: no-cache`, so a browser keeps a copy but asks Hosting before every use and gets a 304 of about 0.5 KB when nothing changed. It lists every top-level page folder in `src/app`, and `backend/src/securityConfig.test.ts` fails when a new page is not added to it. `/_next/static/**` is sent as immutable for one year, and images for 30 days with one day of stale-while-revalidate. `/sw.js` is sent with `no-cache` too and carries `Service-Worker-Allowed: /`. A path with no file gets `404.html` (exported from `src/app/not-found.tsx`, with a link back to `/`) and HTTP 404. Hosting matches header rules for that page against `404.html`, so the `/404.html` rule sends it with the same `no-cache, no-store, must-revalidate`; without it Hosting adds its default one-hour `max-age=3600`, and a URL that becomes valid after a release could keep showing the 404 for an hour. `scripts/hosting-not-found.test.mjs` checks this. The release procedure is in [CI/CD and releases](../docs/operations/CI_CD_AND_RELEASES.md).

Hosting also sets `trailingSlash: false`. The export writes each page as `<page>.html`, so without it `/install/`, `/passenger/`, `/admin/` and `/feedback/` returned 404. Hosting now answers a trailing-slash URL with a 301 to the slashless page and keeps the query string, so `/install/?a=b` goes to `/install?a=b`. It redirects only when that page exists: `/nope/` still returns 404, `/` is served as it is, and files such as `/sw.js` and `/_next/static/**` are not affected. `backend/src/securityConfig.test.ts` checks the setting.

## 12. Next.js 16 specifics

The installed version is described by its own guides in `node_modules/next/dist/docs/`. Read the relevant guide before changing framework code, as `AGENTS.md` requires.

| Behaviour | Where it shows in this package |
|---|---|
| Turbopack is the default bundler for `next dev` and `next build`. | No custom webpack configuration exists; adding one would fail `next build`. |
| `next lint` was removed. | The `lint` script runs the ESLint CLI with `eslint-config-next/core-web-vitals` and `eslint-config-next/typescript`. |
| Next.js no longer overrides `scroll-behavior` during navigation. | The root `<html>` sets `data-scroll-behavior="smooth"` to keep the override. |
| `catchError` from `next/error` creates an error boundary component. | `AdminPanelErrorBoundary` keeps a crash inside one admin tab and offers **Try again**. |
| `useLinkStatus` from `next/link` reports a pending navigation. | `WorkspaceLink` shows **Opening…** and falls back to a full page load after 5 s. |
| Metadata routes in a static export must be static. | `manifest.ts`, `robots.ts` and `sitemap.ts` export `dynamic = "force-static"`. |
| Client-only modules load with `next/dynamic` and `ssr: false`. | The passenger workspace, every admin panel, the feedback panel and the passenger map. |

Google Maps loads only where a map renders. The admin layout mounts `MapProviders` for the whole workspace; the passenger workspace mounts it only while a route is tracked. The passenger workspace downloads the `PassengerTrackingMap` code when it mounts, without mounting it, so a connection lost at the moment of **Track** cannot fail that import and unmount the workspace; a failed early download is retried when **Track** mounts the map (`src/components/passenger/PassengerWorkspace.tsx`). The landing page, `/install` and `/feedback` never load the Maps SDK. The SDK script loads once per page. Every map element sets `reuseMaps` with the shared `MAPS_MAP_ID` and `MAP_OPTIONS` (`src/config/maps.ts`), so leaving and reopening tracking, changing route, direction or bus, and switching admin tabs or the route editor reattach one cached map instead of constructing a new, billed one. Keep per-map options in `MAP_OPTIONS`, never mount two maps at once, and keep `src/config/maps.reuse.test.ts` passing; the decision is [EKI-ADR-004](../docs/design/GOOGLE_MAP_REUSE_DECISION.md).

## 13. Verification

Run from the repository root:

```powershell
npm run lint --workspace=frontend
npm run test --workspace=frontend
npm run verify:ui-contracts
npm run build
```

Expected result: lint and tests pass, `frontend/out/sw.js` exists, and the build prints `Updated CSP with <n> inline-script hashes.`

## 14. Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| A changed `NEXT_PUBLIC_*` value has no effect. | The value is compiled into the bundle. | Restart `next dev`, or rebuild. |
| Every API call fails with "Backend URL is invalid or not configured." | `NEXT_PUBLIC_BACKEND_URL` is missing, uses `http:` on a non-local host, or has credentials, a query or a fragment. | Correct the value and restart. |
| A deployed site loads, but the browser blocks every backend request. | The build ran without `NEXT_PUBLIC_BACKEND_URL`, so `connect-src` lacks the backend origin. A plain `npm run build` only skips the check. | Build with `npm run build:production`, which fails when the value is missing. |
| `npm run start --workspace=frontend` exits with an error. | `next start` does not support `output: "export"`. | Serve `frontend/out` with Firebase Hosting or another static server. |
| An administrator sees "Your administrator access is not synchronized". | The ID token has `role: "admin"` without `admin: true`. | Synchronize the claims; see [admin permission recovery](../docs/testing/ADMIN_PERMISSION_RECOVERY.md). |
| An installed app still shows the previous release. | The new service worker waits until every tab closes. | Close all tabs and windows of the app, then reopen it. |
| The sign-in button reads "Preparing sign-in…". | The sign-in code has not loaded, or a Google redirect is still being completed. After 10 s without a message the page shows "Sign-in is still loading." with **Reload**; a failed download shows "Sign-in could not load" and retries on its own. | Wait or reload. If it persists, check the network and the Firebase values in `frontend/.env.local`. |
| "Still checking your sign-in" or "Still signing you in". | Firebase has not restored the saved session within 8 s, usually on a slow network. | Wait; the page recovers in place when restoration finishes. **Reload** starts again. |
