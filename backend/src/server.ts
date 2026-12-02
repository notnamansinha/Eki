/**
 * BusTrack Backend - Main Server Entry Point
 *
 * Responsibilities:
 * - Initialize Express app with middleware (CORS, JSON, Helmet, rate-limit, dotenv)
 * - Create the HTTP server and mount protected REST API route groups
 * - Initialize Firebase-backed trip-state and recovery services
 * - Start the server and listen on PORT from .env
 *
 * Security notes:
 * - Authenticated API routes require a valid Firebase ID token
 */

import { getRouteMatchingWork } from "./services/routeMatching";
import "dotenv/config";
import { createRouteComputeLimiter } from "./lib/routeComputeLimiter";

import express from "express";
import http from "http";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { deleteApp } from "firebase-admin/app";
import { db, firebaseAdminApp, rtdb } from "./lib/firebaseAdmin";
import { shutdownTelemetry } from "./instrumentation";
import {
  getHttpsTelemetryStatus,
  TELEMETRY_METRIC_SAMPLE_CAPACITY,
} from "./services/deviceTelemetryService";
import {
  drainTelemetryRouteProcessing,
  getRouteProcessingStatus,
  startTelemetryRouteWatcher,
} from "./services/telemetryRouteService";
import { OPERATION_EXECUTOR_ID, drainHttpOperations } from "./services/httpOperations";
import { drainDurableRideRecovery } from "./services/durableRideRecovery";
import { drainAutomaticServiceAdmission } from "./services/automaticServiceAdmission";
import { backgroundFailures } from "./lib/backgroundFailureTracker";
import { createHealthState, probeRtdbConnection } from "./lib/healthState";
import { readReleaseIdentity } from "./lib/releaseIdentity";
import { createHttpMetricsMiddleware, registerOperationalMetrics } from "./lib/metrics";
import { createDeviceIngressHeaderTrim } from "./lib/deviceIngressResponse";
import { createBrowserAdmission, createBrowserIngressLimiter, isDeviceIngressRequest } from "./lib/browserAdmission";
import { verifiedUserKeyGenerator } from "./lib/rateLimitIdentity";
import { readRateLimitShardFactor, shardedLimit } from "./lib/rateLimitShard";
import { readTrustProxySetting } from "./lib/trustProxy";
import { assertBooleanEnvConfiguration } from "./lib/booleanEnv";
import { assertRerouteGuardEnvConfiguration } from "./lib/rerouteGuard";
import { configureWorkerStartup, ensureWorkersStarted, stopStartedWorkers, workerStartMode } from "./services/workerStartup";
import { workerTickHandler } from "./routes/workerTick";
import { createRouteSaveBodyParser } from "./lib/routeSaveBody";
import { requireAdmin } from "./middleware/requireAdmin";
import { clientRequestErrorHandler, notFoundHandler, REQUEST_ERROR_CODES, unhandledRequestErrorHandler } from "./lib/requestErrors";
import { assertRetentionConfiguration } from "./services/retentionSweeper";
import { startWorkerCoordinator, lastLeaseRenewalAt } from "./services/workerCoordinator";
import { getTripStateQueueStatus } from "./services/tripStateEngine";
import { getLiveBusProjectionStatus } from "./services/liveBusProjection";
import busRoutes from "./routes/buses";
import { apiCompatibilityStatus, createApiCompatibilityTraffic } from "./lib/apiCompatibilityTraffic";
import { apiReadCacheStatus } from "./services/apiReadCache";
import analyticsRoutes from "./routes/analytics";
import requestRoutes from "./routes/requests";
import polylineRoutes, { routeSaveResourcesRouter, routeGeometryPreviewsRouter } from "./routes/polyline";
import planRoutes, { segmentRoutes } from "./routes/plan";
import routesListRoutes, { routesCollectionRoutes } from "./routes/routesList";
import devicesRoutes, { devicesV2Router } from "./routes/devices";
import placesRoutes from "./routes/places";
import shiftsRoutes, { rideSessionsRouter } from "./routes/shifts";
import sessionsRoutes, { rideSessionBoardingRouter } from "./routes/sessions";
import feedbackRoutes, { feedbackV2Router } from "./routes/feedback";
import usersRoutes from "./routes/users";
import settingsRoutes, { passengerRoutesSettingsRouter, settingsV2Router } from "./routes/settings";
import fleetRoutes, { drainFleetMutations, fleetReconciliationJobsRouter } from "./routes/fleet";
import privacyRoutes, { privacyDeletionRequestsRouter } from "./routes/privacy";
import { drainPrivacyDeletions } from "./services/privacyDeletionWorker";

const PORT = process.env.PORT || 4000;
// Expected replica count behind the load balancer. Every in-memory limiter
// divides its budget by this factor so N replicas enforce the same aggregate
// budget as one instance (issue #28); the edge LB/WAF stays the authoritative
// global cap. Default 1 keeps single-instance behavior unchanged.
const RATE_LIMIT_SHARD_FACTOR = readRateLimitShardFactor();
const configuredCorsOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean);

// Which reverse proxy may supply X-Forwarded-For for pre-auth IP buckets:
// one hop in production by default; TRUST_PROXY=loopback behind a local ngrok
// agent so tunnelled clients do not all share the agent's loopback bucket.
const TRUST_PROXY = readTrustProxySetting();
assertBooleanEnvConfiguration();
assertRerouteGuardEnvConfiguration();
workerStartMode(); // a typo in WORKER_START_MODE stops startup

const app = express();
app.use(createHttpMetricsMiddleware());
app.use(createApiCompatibilityTraffic());
if (TRUST_PROXY !== false) app.set("trust proxy", TRUST_PROXY);
if (process.env.NODE_ENV === "production") {
  // Fail closed (issue #39 D6): a production API with no configured browser
  // origin is misconfigured. Refuse to start rather than serve with an empty
  // allowlist. CORS is not an auth boundary, but the missing env var almost
  // always means the deploy forgot the frontend origin.
  if (configuredCorsOrigins.length === 0) {
    throw new Error("CORS_ORIGIN must be set (comma-separated) in production.");
  }
}
assertRetentionConfiguration(
  process.env.RETENTION_SWEEPER_ENABLED,
  process.env.NODE_ENV,
);
const httpServer = http.createServer(app);
httpServer.requestTimeout = 15_000;
httpServer.headersTimeout = 70_000;
httpServer.keepAliveTimeout = 65_000;
httpServer.maxRequestsPerSocket = 100;

// ── Security Middleware ───────────────────────────────────────────────────────
// Helmet sets safe HTTP headers (X-Content-Type-Options, X-Frame-Options, etc.)
// SEC-08 fix: enable a minimal CSP for this pure JSON API server.
// (Frontend CSP for Google Maps/Firebase is handled via firebase.json headers.)
app.use(createDeviceIngressHeaderTrim([helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'none'"],
      scriptSrc:  ["'none'"],
      objectSrc:  ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
})]));

// Default for every API response, including authentication failures, rate-limit
// rejections, parse errors and CORS preflights that no route handler reaches. Hosting and other
// shared caches must never store these. A route that needs another policy sets
// its own header, which replaces this one.
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// ── CORS ──────────────────────────────────────────────────────────────────────
// Browser origins come exclusively from the CORS_ORIGIN env var (issue #39
// D6): no hardcoded project-specific defaults. Production fails closed above.
const CORS_ORIGINS = [...new Set([
  ...configuredCorsOrigins,
  ...(process.env.NODE_ENV === "production" ? [] : ["http://localhost:3000"]),
])];
const corsMiddleware = cors({ origin: CORS_ORIGINS, credentials: false, exposedHeaders: ["Location", "Retry-After", "X-Reconciliation-Complete", "X-Next-Cursor"] });
// The four device-credential routes get no CORS headers (issue #589).
app.use((req, res, next) => isDeviceIngressRequest(req) ? next() : corsMiddleware(req, res, next));
app.use(createBrowserIngressLimiter(RATE_LIMIT_SHARD_FACTOR));
app.use((req, res, next) => {
  if (req.method === "TRACE" || req.method === "CONNECT") {
    res.status(405).json({ error: "Method not allowed.", code: REQUEST_ERROR_CODES.methodNotAllowed });
    return;
  }
  next();
});

// Route computation calls a billable upstream API. The admin-only route editor
// normally sends one request per save, so this guard leaves normal use ample
// headroom while limiting accidental loops and compromised admin sessions.
const routeComputeLimiter = createRouteComputeLimiter(RATE_LIMIT_SHARD_FACTOR);
const routePlanLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: shardedLimit(30, RATE_LIMIT_SHARD_FACTOR),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: verifiedUserKeyGenerator,
  message: { error: "Route planning rate limit exceeded." },
});
// Enforce the hardware contract against the original request bytes before the
// broader API parser runs. This prevents whitespace or duplicate-key payloads
// from bypassing the 512-byte telemetry limit after JSON normalization.
app.use(
  "/api/devices/:deviceId/telemetry",
  (_req, res, next) => {
    res.locals.telemetryServerReceivedAt = Date.now();
    next();
  },
);
app.use(
  "/api/devices/:deviceId/telemetry",
  express.json({ limit: "512b", strict: true }),
);
app.use(
  "/api/devices/:deviceId/diagnostics",
  express.json({ limit: "1kb", strict: true }),
);
// Route saves may carry 100 stops at their maximum validated field lengths,
// which exceeds the general cap (64 KiB for exact PUT saves only).
const parseRouteSaveBody = createRouteSaveBodyParser();
app.use("/api/routes/:routeId", parseRouteSaveBody);
app.use("/api/v2/routes/:routeId", parseRouteSaveBody);
app.use(express.json({ limit: "16kb", strict: true })); // Prevent request body size attacks
app.use("/api", createBrowserAdmission(RATE_LIMIT_SHARD_FACTOR));

// ── REST Routes ───────────────────────────────────────────────────────────────
app.use("/api/buses", busRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/requests", requestRoutes);
app.use("/api/routes", routeComputeLimiter, polylineRoutes);
app.use(
  "/api/v2/routes",
  (req, res, next) => req.method === "PUT" ? routeComputeLimiter(req, res, next) : next(),
  routeSaveResourcesRouter,
);
app.use("/api/v2/route-geometry-previews", routeComputeLimiter, routeGeometryPreviewsRouter);
app.use("/api/v2/fleet-reconciliation-jobs", fleetReconciliationJobsRouter);
// Route planner — zero Google Maps API cost at runtime
app.use("/api/plan", routePlanLimiter, planRoutes);
app.use("/api/routes-list", routesListRoutes);
app.use("/api/v2/routes", routesCollectionRoutes);
app.use("/api/v2/routes", routePlanLimiter, segmentRoutes);
app.use("/api/devices", devicesRoutes);
app.use("/api/v2/devices", devicesV2Router);
app.use("/api/places", placesRoutes);
app.use("/api/shifts", shiftsRoutes);
app.use("/api/sessions", sessionsRoutes);
app.use("/api/v2/ride-sessions", rideSessionsRouter, rideSessionBoardingRouter);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/v2/feedback", feedbackV2Router);
app.use("/api/users", usersRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/v2/settings/global", settingsV2Router);
// Sibling of /global, not nested under it; the /api browser admission above
// applies the same verified-UID 30/minute mutation budget as settings saves.
app.use("/api/v2/settings/passenger-routes", passengerRoutesSettingsRouter);
app.use("/api/fleet", fleetRoutes);
app.use("/api/privacy", privacyRoutes);
app.use("/api/v2/privacy-deletion-requests", privacyDeletionRequestsRouter);

// ── Health Check ──────────────────────────────────────────────────────────────
const health = createHealthState();
registerOperationalMetrics({
  health: health.snapshot,
  telemetry: getHttpsTelemetryStatus,
  background: backgroundFailures.snapshot,
});
const probeFirestore = () => db.collection("_health").limit(1).get();
const probeRtdb = () => probeRtdbConnection(rtdb);
void health.probe(probeFirestore, probeRtdb);
// Firestore freshness (issue #596, D6): the leader's last successful lease
// renewal replaces the query; every other instance queries once a minute.
// RTDB is still probed every 30 s.
const FIRESTORE_QUERY_EVERY_MS = 55_000;
let lastFirestoreQuery = performance.now();
const healthProbeTimer = setInterval(() => {
  const renewed = lastLeaseRenewalAt();
  const renewedAt = renewed !== null && performance.now() - renewed < 45_000 ? renewed : null;
  if (renewedAt !== null) health.noteFirestoreFresh(renewedAt);
  const due = renewedAt === null && performance.now() - lastFirestoreQuery >= FIRESTORE_QUERY_EVERY_MS;
  if (due) lastFirestoreQuery = performance.now();
  void health.probe(due ? probeFirestore : null, probeRtdb);
}, 30_000);
healthProbeTimer.unref();

// Return only cached readiness publicly, so load balancers can probe the
// service without learning internal dependency, telemetry, or failure data.
app.get("/live", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.status(200).json({ status: "alive" });
});
app.get("/health", (_req, res) => {
  res.set("Cache-Control", "no-store");
  const state = health.snapshot();
  res.status(state.ready ? 200 : 503).json({
    status: state.ready ? "ok" : "degraded",
  });
});

// The build and Cloud Run revision this process runs (issue #504), read once.
// Admin-only: public /health and /live stay status-only.
const releaseIdentity = readReleaseIdentity();

// Detailed diagnostics are operationally sensitive and admin-only. This uses
// the same cached probes as /health, so monitoring cannot amplify billable
// Firebase reads.
app.get("/api/health", requireAdmin, (_req, res) => {
  res.set("Cache-Control", "no-store");
  const telemetry = getHttpsTelemetryStatus();
  const routeProcessing = getRouteProcessingStatus();
  const backgroundTasks = backgroundFailures.snapshot();
  const state = health.snapshot();
  res.status(state.ready ? 200 : 503).json({
    status: state.ready ? "ok" : "degraded",
    firestore: state.firestore,
    rtdb: state.rtdb,
    telemetry: {
      transport: "https",
      accepted: telemetry.accepted,
      rejected: telemetry.rejected,
      lastAcceptedAt: telemetry.lastAcceptedAt,
      lastRejectedAt: telemetry.lastRejectedAt,
      credentialCacheHitRate: telemetry.credentialCacheHitRate,
      credentialFills: telemetry.credentialFills,
      workQueues: { kdf: telemetry.kdfExecution, ingestion: telemetry.ingestionExecution, ...getTripStateQueueStatus(), publicProjection: getLiveBusProjectionStatus() },
      processingLatencyMs: telemetry.processingLatencyMs,
      deviceQueueLatencyMs: telemetry.deviceQueueLatencyMs,
      networkLatencyMs: telemetry.networkLatencyMs,
      deviceToServerLatencyMs: telemetry.deviceToServerLatencyMs,
      rtdbWriteLatencyMs: telemetry.rtdbWriteLatencyMs,
      rtdbTransactionAttempts: telemetry.rtdbTransactionAttempts,
      routeMatching: getRouteMatchingWork(),
      rateLimit: telemetry.rateLimit,
      serverIngressGapMs: telemetry.serverIngressGapMs,
      apiReads: apiReadCacheStatus(),
      apiCompatibility: apiCompatibilityStatus(),
      routeProcessing,
      metricWindow: {
        scope: "process",
        maximumSamplesPerMetric: TELEMETRY_METRIC_SAMPLE_CAPACITY,
        resetsOnRestart: true,
        crossClockValuesAreEstimates: true,
      },
    },
    // Fire-and-forget write health (issue #38): counts plus a sustained-failure
    // flag so an external monitor can alert without scraping logs. Kept out of
    // the readiness bit on purpose — one flapping background write must not
    // take the whole probe down (see healthState.ts).
    backgroundTasks: {
      totalFailures: backgroundTasks.totalFailures,
      sustainedSources: backgroundTasks.sustainedSources,
      sources: backgroundTasks.sources,
    },
    release: releaseIdentity,
    checkedAt: state.checkedAt,
  });
});

// Cloud Scheduler tick (issue #591): OIDC-verified, outside /api and browser admission.
app.post("/internal/worker-tick", workerTickHandler);

app.use(notFoundHandler);
app.use(clientRequestErrorHandler);
app.use(unhandledRequestErrorHandler);

// ── Start Server ──────────────────────────────────────────────────────────────
configureWorkerStartup({ startCoordinator: startWorkerCoordinator, startRouteWatcher: startTelemetryRouteWatcher });
httpServer.listen(Number(PORT), "0.0.0.0", () => {
  console.log(`[Operations] Executor identity: ${OPERATION_EXECUTOR_ID}`);
  console.log(`✅ BusTrack backend running on port ${PORT} (0.0.0.0)`);
  // eager keeps the pre-#591 start at listen; lazy waits for an authenticated trigger.
  if (workerStartMode() === "eager") ensureWorkersStarted("boot");
  else console.log("[Worker] WORKER_START_MODE=lazy: workers start on the first authenticated trigger.");
});

let shuttingDown = false;
const SHUTDOWN_FLUSH_MS = 500;
/** Drains network, worker, and Firebase resources within the platform grace period. */
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] ${signal} received; shutting down.`);
  const shutdownBackstop = setTimeout(() => {
    console.error("[Server] Forced exit after 10-second shutdown timeout.");
    httpServer.closeAllConnections();
    process.exit(1);
  }, 10_000);

  clearInterval(healthProbeTimer);
  const closeServer = new Promise<void>((resolve, reject) => {
    httpServer.close((error) => error ? reject(error) : resolve());
    httpServer.closeIdleConnections();
  });
  const stopBackgroundWorkers = Promise.all([stopStartedWorkers(), drainHttpOperations(), drainFleetMutations(), drainPrivacyDeletions()]);
  const [serverResult, workerResult] = await Promise.allSettled([
    closeServer,
    stopBackgroundWorkers,
  ]);
  const routingResult = await drainTelemetryRouteProcessing().then(
    () => ({ status: "fulfilled" as const }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  const recoveryResult = await drainDurableRideRecovery().then(() => drainAutomaticServiceAdmission()).then(
    () => ({ status: "fulfilled" as const }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  const telemetryResult = await shutdownTelemetry().then(
    () => ({ status: "fulfilled" as const }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  const firebaseResult = await deleteApp(firebaseAdminApp).then(
    () => ({ status: "fulfilled" as const }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  clearTimeout(shutdownBackstop);

  const failures = [
    serverResult,
    workerResult,
    telemetryResult,
    routingResult,
    recoveryResult,
    firebaseResult,
  ].filter((result) => result.status === "rejected");
  for (const failure of failures) {
    if (failure.status === "rejected") {
      console.warn("[Server] Shutdown task failed:", failure.reason);
    }
  }
  process.exitCode = failures.length > 0 ? 1 : 0;
  // Every drain has settled, but an SDK retry timer can outlive deleteApp():
  // an in-flight health probe against a degraded Firestore keeps a ref'd
  // gRPC backoff timer alive for tens of seconds. Leave a short flush window
  // for buffered logs, then exit with the computed status instead of waiting
  // for the orchestrator's SIGKILL.
  setTimeout(() => process.exit(process.exitCode), SHUTDOWN_FLUSH_MS).unref();
}
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

export {};
