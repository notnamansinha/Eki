import { Router, type Request, type Response } from "express";
import { FieldValue } from "firebase-admin/firestore";
import rateLimit from "express-rate-limit";
import { requireAdmin } from "../middleware/requireAdmin";
import { ipKeyGenerator } from "../lib/rateLimitIdentity";
import { CREDENTIAL_THROTTLE_RETRY_AFTER_MS, DeviceCredentialThrottledError } from "../lib/deviceCredentialGuard";
import { readRateLimitShardFactor, shardedLimit } from "../lib/rateLimitShard";
import { db } from "../lib/firebaseAdmin";
import { ensureWorkersStarted } from "../services/workerStartup";
import { singleRouteParam } from "../lib/requestParams";
import { TelemetryExecutionFailure } from "../lib/executionDeadline";
import {
  checkDeviceCredentials,
  ingestDeviceTelemetry,
  parseDeviceAuthorization,
  publishDeviceCredentialInvalidation,
  recordTelemetryRejection,
} from "../services/deviceTelemetryService";
import {
  parseFirmwareSequence,
  readFirmwareRelease,
} from "../services/firmwareRelease";
import { parseTelemetryValue } from "../services/telemetryPayload";
import { retireDeviceAssignment } from "../services/deviceAssignmentRetirement";
import { recordDiagnosticRejection, recordDiagnosticSchema } from "../services/telemetryDiagnosticCounters";
import {
  ingestDeviceDiagnostics,
  parseDeviceDiagnosticsValue,
} from "../services/deviceDiagnostics";

const router = Router();
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A refused unverified credential check: 429 so firmware waits and retries instead of latching a 401. */
function sendCredentialThrottled(res: Response, retryAfterMs: number): void {
  res.set("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  res.status(429).json({ error: "Too many failed device credential checks.", retryAfterMs });
}
// This is the pre-auth DoS limit, so it must not trust a deviceId or Device
// header supplied by the caller. ingestDeviceTelemetry keeps the authoritative
// per-device budget after credential verification.
// Expected replica count for the in-memory pre-auth limiter below; the
// authoritative per-device budget after credential verification uses local
// fixed windows only for explicitly single-instance deployments. Replicated
// deployments reserve bounded token leases from the shared RTDB budget.
const RATE_LIMIT_SHARD_FACTOR = readRateLimitShardFactor();
export function createTelemetryIngressLimiter(requestsPerWindow = 6_000, windowMs = 60_000) {
  return rateLimit({
    windowMs,
    // Fleet ingress budget; authenticated per-device limits remain authoritative.
    limit: shardedLimit(requestsPerWindow, RATE_LIMIT_SHARD_FACTOR),
    standardHeaders: false, // trackers discard ratelimit-* (issue #589); Retry-After is set below
    legacyHeaders: false,
    keyGenerator: ipKeyGenerator,
    handler: (_req, res, _next, options) => {
      const retryAfterMs = options.windowMs;
      res.set("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
      res.status(options.statusCode).json({
        error: "Telemetry request limit exceeded.",
        retryAfterMs,
      });
    },
  });
}
// Short windows limit recovery stalls after NAT-wide throttling. Capacity is
// configured from the largest fleet sharing one public IP, including stopped
// devices (budgeted at 1 Hz each: moving devices publish every second and
// stopped ones every 3 s). Caller-controlled IDs never create buckets.
function ingressFleetSize(): number {
  const raw = process.env.HTTPS_INGRESS_DEVICES_PER_IP ?? "100";
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1 || count > 100_000) {
    throw new Error("HTTPS_INGRESS_DEVICES_PER_IP must be an integer from 1 to 100000.");
  }
  return count;
}
const devicesPerIp = ingressFleetSize();
// 10 samples per device per window + 50% reconnect/burst headroom.
const telemetryLimiter = createTelemetryIngressLimiter(devicesPerIp * 15, 10_000);
// Separate pools prevent manifest/diagnostics traffic spending sample capacity.
const diagnosticsLimiter = createTelemetryIngressLimiter(devicesPerIp * 2, 10_000);
const firmwareLimiter = createTelemetryIngressLimiter(devicesPerIp * 2, 10_000);

/**
 * ESP32 devices send a closed nine-field payload over certificate-verified
 * HTTPS. The device secret is transmitted only in the Authorization header,
 * compared against a scrypt verifier, and never returned or logged. Routing
 * identity comes exclusively from the server-side device registry.
 * For the backend-first staged firmware rollout, two compatibility contracts
 * remain accepted: the bounded eight-field sequenced schema (no `gpsHdop`) and
 * the legacy six-field schema (no `seq`/`deviceSentAt`). Operators should
 * validate the schema their deployed firmware actually sends.
 */
router.post(
  "/:deviceId/telemetry",
  telemetryLimiter,
  async (req: Request, res: Response) => {
    const requestBoundary = res.locals.telemetryServerReceivedAt;
    const serverReceivedAt =
      typeof requestBoundary === "number" && Number.isSafeInteger(requestBoundary)
        ? requestBoundary
        : Date.now();
    res.set("Cache-Control", "no-store");
    const deviceId = singleRouteParam(req.params.deviceId);
    const secret = parseDeviceAuthorization(req.get("authorization"));
    let encodedLength = Number.POSITIVE_INFINITY;
    try {
      // Express leaves req.body undefined when the JSON parser skips a request
      // (missing or non-JSON Content-Type); that is a shape error, not a 413.
      const encoded: string | undefined = JSON.stringify(req.body);
      encodedLength = encoded === undefined ? 0 : Buffer.byteLength(encoded, "utf8");
    } catch {
      // parseTelemetryValue returns the generic shape error below.
    }
    const parsed =
      encodedLength <= 512
        ? parseTelemetryValue(req.body, serverReceivedAt)
        : { ok: false as const, reason: "payload_size" };
    if (deviceId === null || !SAFE_ID.test(deviceId) || !secret || !parsed.ok) {
      recordTelemetryRejection();
      recordDiagnosticRejection(!secret ? "credentials" : !parsed.ok ? parsed.reason : "payload");
      const payloadTooLarge = !parsed.ok && parsed.reason === "payload_size";
      res.status(!secret ? 401 : payloadTooLarge ? 413 : 400).json({
        error: !secret
          ? "Invalid device credentials."
          : payloadTooLarge
            ? "Request body is too large."
            : "Invalid telemetry payload.",
      });
      return;
    }

    try {
      const result = await ingestDeviceTelemetry(
        deviceId,
        secret,
        parsed.value,
        serverReceivedAt,
        { clientIp: ipKeyGenerator(req) },
      );
      if (!result.ok) {
        recordDiagnosticRejection(result.reason);
        if (result.reason === "rate_limit") {
          res.set(
            "Retry-After",
            String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
          );
          res.status(429).json({
            error: "Telemetry rate limit exceeded.",
            retryAfterMs: result.retryAfterMs,
          });
        } else if (result.reason === "unassigned") {
          res.status(403).json({ error: "Device assignment is unavailable." });
        } else {
          res.status(401).json({ error: "Invalid device credentials." });
        }
        return;
      }
      const serverRespondedAt = Date.now();
      recordDiagnosticSchema(req.body as Record<string, unknown>);
      res.set("X-Eki-Server-Received-At", String(serverReceivedAt));
      res.set("X-Eki-Server-Responded-At", String(serverRespondedAt));
      res.status(result.duplicate ? 200 : 202).json({
        accepted: true,
        duplicate: result.duplicate,
      });
      // After the response: the credential was accepted, and the start never slows the 202.
      ensureWorkersStarted("device");
    } catch (error) {
      recordTelemetryRejection();
      recordDiagnosticRejection("dependency");
      console.error("[Devices] HTTPS telemetry ingestion failed:", error);
      res.set("Retry-After", "1");
      res.status(503).json({ error: "Telemetry service unavailable.", retryAfterMs: 1_000,
        commitState: error instanceof TelemetryExecutionFailure && !error.uncertainCommit ? "not_dispatched" : "unknown" });
    }
  },
);

router.get(
  "/:deviceId/firmware",
  firmwareLimiter,
  async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const deviceId = singleRouteParam(req.params.deviceId);
    const secret = parseDeviceAuthorization(req.get("authorization"));
    const currentSequence = parseFirmwareSequence(req.query.sequence);
    if (deviceId === null || !SAFE_ID.test(deviceId) || !secret || currentSequence === null) {
      res.status(!secret ? 401 : 400).json({
        error: !secret
          ? "Invalid device credentials."
          : "Invalid firmware update request.",
      });
      return;
    }

    try {
      const credential = await checkDeviceCredentials(
        deviceId,
        secret,
        Date.now(),
        { clientIp: ipKeyGenerator(req) },
      );
      if (credential.status !== "assigned") {
        res.status(credential.status === "unassigned" ? 403 : 401).json({ error: credential.status === "unassigned" ? "Device assignment is unavailable." : "Invalid device credentials." });
        return;
      }
      const assignment = credential.assignment;
      ensureWorkersStarted("device");

      const configuration = readFirmwareRelease();
      if (configuration.state === "invalid") {
        console.error("[Firmware] Release configuration is incomplete or invalid.");
        res.status(503).json({ error: "Firmware service unavailable." });
        return;
      }
      if (
        configuration.state === "disabled" ||
        configuration.release.sequence <= currentSequence
      ) {
        res.status(204).end();
        return;
      }

      const [activeRide, activeBusLock] = await Promise.all([
        db.collection("active_rides")
          .doc(`${assignment.busId}_${assignment.routeId}`)
          .get(),
        db.collection("_active_bus_locks").doc(assignment.busId).get(),
      ]);
      if (activeRide.exists || activeBusLock.exists) {
        res.status(204).end();
        return;
      }

      res.json(configuration.release);
    } catch (error) {
      if (error instanceof DeviceCredentialThrottledError) { sendCredentialThrottled(res, error.retryAfterMs); return; }
      console.error("[Firmware] Release lookup failed:", error);
      res.status(503).json({ error: "Firmware service unavailable." });
    }
  },
);

router.post(
  "/:deviceId/firmware/installation",
  firmwareLimiter,
  async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const deviceId = singleRouteParam(req.params.deviceId);
    const secret = parseDeviceAuthorization(req.get("authorization"));
    const action = req.body?.action;
    if (!deviceId || !SAFE_ID.test(deviceId) || !secret ||
        !req.body || Object.keys(req.body).length !== 1 ||
        (action !== "acquire" && action !== "release")) {
      res.status(!secret ? 401 : 400).json({ error: "Invalid firmware maintenance request." });
      return;
    }
    try {
      const credential = await checkDeviceCredentials(deviceId, secret, Date.now(), { clientIp: ipKeyGenerator(req) });
      if (credential.status !== "assigned") { res.status(credential.status === "unassigned" ? 403 : 401).json({ error: credential.status === "unassigned" ? "Device assignment is unavailable." : "Invalid device credentials." }); return; }
      const assignment = credential.assignment;
      const lockRef = db.collection("_active_bus_locks").doc(assignment.busId);
      const rideRef = db.collection("active_rides").doc(`${assignment.busId}_${assignment.routeId}`);
      const deviceRef = db.collection("devices").doc(deviceId);
      const allowed = await db.runTransaction(async transaction => {
        const [lock, ride, device] = await Promise.all([transaction.get(lockRef), transaction.get(rideRef), transaction.get(deviceRef)]);
        const ownMaintenance = lock.data()?.kind === "firmware" && lock.data()?.deviceId === deviceId;
        if (action === "release") {
          if (ownMaintenance) transaction.delete(lockRef);
          return true;
        }
        if (ride.exists || lock.exists || !device.exists || device.data()?.enabled === false ||
            device.data()?.busId !== assignment.busId || device.data()?.routeId !== assignment.routeId) return false;
        // No timed expiry: a stalled/crashed flash must not overlap a new ride.
        // The same authenticated board releases after failure or on reboot.
        transaction.create(lockRef, {
          kind: "firmware", deviceId, routeId: assignment.routeId,
          createdAt: FieldValue.serverTimestamp(),
        });
        return true;
      });
      if (!allowed) { res.status(409).json({ error: "Bus is busy." }); return; }
      res.json({ acknowledged: true });
    } catch (error) {
      if (error instanceof DeviceCredentialThrottledError) { sendCredentialThrottled(res, error.retryAfterMs); return; }
      console.error("[Firmware] Maintenance reservation failed:", error);
      res.status(503).json({ error: "Firmware service unavailable." });
    }
  },
);

router.post(
  "/:deviceId/diagnostics",
  diagnosticsLimiter,
  async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const deviceId = singleRouteParam(req.params.deviceId);
    const secret = parseDeviceAuthorization(req.get("authorization"));
    const parsed = parseDeviceDiagnosticsValue(req.body);
    if (deviceId === null || !SAFE_ID.test(deviceId) || !secret || !parsed.ok) {
      res.status(!secret ? 401 : 400).json({
        error: !secret
          ? "Invalid device credentials."
          : "Invalid diagnostics payload.",
      });
      return;
    }
    try {
      const accepted = await ingestDeviceDiagnostics(
        deviceId,
        secret,
        parsed.value,
        Date.now(),
        { clientIp: ipKeyGenerator(req) },
      );
      if (accepted === "throttled") { sendCredentialThrottled(res, CREDENTIAL_THROTTLE_RETRY_AFTER_MS); return; }
      if (accepted !== "accepted") {
        res.status(accepted === "unassigned" ? 403 : 401).json({ error: accepted === "unassigned" ? "Device assignment is unavailable." : "Invalid device credentials." });
        return;
      }
      res.status(202).json({ accepted: true });
      ensureWorkersStarted("device");
    } catch (error) {
      console.error("[Devices] Diagnostics ingestion failed:", error);
      res.status(503).json({ error: "Diagnostics service unavailable." });
    }
  },
);

router.get(
  "/:deviceId/diagnostics",
  requireAdmin,
  async (req: Request, res: Response) => {
    const deviceId = singleRouteParam(req.params.deviceId);
    if (deviceId === null || !SAFE_ID.test(deviceId)) {
      res.status(400).json({ error: "Invalid device ID." });
      return;
    }
    try {
      const snapshot = await db.collection("_device_diagnostics").doc(deviceId).get();
      if (!snapshot.exists) {
        res.status(404).json({ error: "No diagnostics have been received." });
        return;
      }
      res.set("Cache-Control", "no-store");
      res.json(snapshot.data());
    } catch (error) {
      console.error("[Devices] Diagnostics lookup failed:", error);
      res.status(503).json({ error: "Diagnostics service unavailable." });
    }
  },
);

router.put("/:deviceId", requireAdmin, async (req: Request, res: Response) => {
  const deviceId = singleRouteParam(req.params.deviceId);
  const busId = req.body?.busId;
  const routeId = req.body?.routeId;
  // Omitting enabled keeps the registry state, so a reassignment can never
  // silently re-enable a device an administrator disabled.
  const requestedEnabled = Object.prototype.hasOwnProperty.call(req.body ?? {}, "enabled")
    ? req.body.enabled : undefined;
  if (
    deviceId === null ||
    !SAFE_ID.test(deviceId) ||
    typeof busId !== "string" ||
    !SAFE_ID.test(busId) ||
    typeof routeId !== "string" ||
    !SAFE_ID.test(routeId) ||
    (requestedEnabled !== undefined && typeof requestedEnabled !== "boolean")
  ) {
    res.status(400).json({ error: "Invalid device, bus, or route ID." });
    return;
  }

  try {
    const deviceRef = db.collection("devices").doc(deviceId);
    const result = await db.runTransaction(async (transaction) => {
      const busRef = db.collection("buses").doc(busId);
      const routeRef = db.collection("routes").doc(routeId);
      const targetRideRef = db.collection("active_rides").doc(`${busId}_${routeId}`);
      const targetLockRef = db.collection("_active_bus_locks").doc(busId);
      const targetDevicesQuery = db.collection("devices")
        .where("busId", "==", busId)
        .where("routeId", "==", routeId);
      const [busDoc, routeDoc, existingDevice, targetRide, targetLock, targetDevices] =
        await Promise.all([
          transaction.get(busRef),
          transaction.get(routeRef),
          transaction.get(deviceRef),
          transaction.get(targetRideRef),
          transaction.get(targetLockRef),
          transaction.get(targetDevicesQuery),
        ]);
      const bus = busDoc.data();
      const assignedRoutes = Array.isArray(bus?.assignedRoutes)
        ? bus.assignedRoutes
        : typeof bus?.assignedRouteId === "string"
          ? [bus.assignedRouteId]
          : [];
      if (!busDoc.exists || !routeDoc.exists || !assignedRoutes.includes(routeId)) {
        return "invalid_assignment" as const;
      }

      const previous = existingDevice.data();
      const enabled = typeof requestedEnabled === "boolean" ? requestedEnabled : previous?.enabled !== false;
      const assignmentChanged =
        !existingDevice.exists ||
        previous?.busId !== busId ||
        previous?.routeId !== routeId;
      const pending = previous?.pendingAssignmentRetirement as
        { busId: string; routeId: string; revision: number } | undefined;
      if (assignmentChanged && pending) return "retirement_pending" as const;
      const targetOwnedByAnotherDevice = targetDevices.docs.some(
        (candidate) => candidate.id !== deviceId,
      );
      if (
        targetOwnedByAnotherDevice ||
        (assignmentChanged && (targetRide.exists || targetLock.exists))
      ) {
        return "target_conflict" as const;
      }

      if (
        existingDevice.exists &&
        assignmentChanged &&
        typeof previous?.busId === "string" &&
        typeof previous?.routeId === "string"
      ) {
        const [previousRide, previousLock] = await Promise.all([
          transaction.get(
            db.collection("active_rides").doc(`${previous.busId}_${previous.routeId}`),
          ),
          transaction.get(db.collection("_active_bus_locks").doc(previous.busId)),
        ]);
        if (previousRide.exists || previousLock.exists) {
          return "active_previous_ride" as const;
        }
      }

      const revision = assignmentChanged
        ? (Number.isSafeInteger(previous?.assignmentRevision) ? Number(previous?.assignmentRevision) : 0) + 1
        : (Number.isSafeInteger(previous?.assignmentRevision) ? Number(previous?.assignmentRevision) : 0);
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid assignment revision.");
      const retirement = assignmentChanged && typeof previous?.busId === "string" && typeof previous?.routeId === "string"
        ? { busId: previous.busId, routeId: previous.routeId, revision } : pending;
      transaction.set(
        deviceRef,
        { deviceId, busId, routeId, enabled,
          assignmentRevision: revision,
          ...(retirement ? { pendingAssignmentRetirement: retirement } : {}),
          updatedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      return { saved: true, retirement, revision };
    });
    if (result === "invalid_assignment") {
      res.status(400).json({ error: "Device assignment must match an existing bus route." });
      return;
    }
    if (result === "target_conflict") {
      res.status(409).json({
        error: "The target bus route already has an active ride or registered device.",
      });
      return;
    }
    if (result === "active_previous_ride") {
      res.status(409).json({
        error: "An active ride device cannot be reassigned before the final stop.",
      });
      return;
    }
    if (result === "retirement_pending") {
      res.status(409).json({ error: "Retry the current assignment before assigning this device again." });
      return;
    }
    await publishDeviceCredentialInvalidation(deviceId);
    if (result.retirement) {
      const retirement = result.retirement;
      await retireDeviceAssignment(deviceId, retirement.busId, retirement.routeId, retirement.revision);
      await db.runTransaction(async transaction => {
        const current = await transaction.get(deviceRef);
        if (current.data()?.pendingAssignmentRetirement?.revision === retirement.revision) {
          transaction.update(deviceRef, { pendingAssignmentRetirement: FieldValue.delete() });
        }
      });
    }
    res.json({ saved: true });
  } catch (error) {
    console.error("[Devices] Registry update failed:", error);
    res.status(500).json({ error: "Unable to update device registry." });
  }
});

export const devicesV2Router = Router();

const disableDevice = async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const deviceId = singleRouteParam(req.params.deviceId);
  if (deviceId === null || !SAFE_ID.test(deviceId)) {
    res.status(400).json({ error: "Invalid device ID." });
    return;
  }
  try {
    // update() fails on a missing registry entry instead of creating a
    // credential-less phantom device and reporting a mistyped ID as disabled.
    try {
      await db.collection("devices").doc(deviceId).update(
        { enabled: false, disabledAt: FieldValue.serverTimestamp() },
      );
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 5) throw error;
      res.status(404).json({ error: "Device not found." });
      return;
    }
    await publishDeviceCredentialInvalidation(deviceId);
    res.json({ disabled: true });
  } catch (error) {
    console.error("[Devices] Disable failed:", error);
    res.status(500).json({ error: "Unable to disable device." });
  }
};

router.post("/:deviceId/disable", requireAdmin, disableDevice);
devicesV2Router.patch("/:deviceId", requireAdmin, (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || body.enabled !== false) {
    res.status(400).json({ error: "Only enabled:false is supported for device PATCH." });
    return;
  }
  void disableDevice(req, res);
});

export default router;
