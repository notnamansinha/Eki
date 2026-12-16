import { createHash } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { requireAuth } from "../middleware/requireAuth";
import { hasCurrentAdminAuthority } from "../middleware/adminAuthority";
import { db, rtdb } from "../lib/firebaseAdmin";
import { haversineMeters } from "../lib/geo";
import { singleRouteParam } from "../lib/requestParams";
import { normalizeRideDirection } from "../lib/rideDirection";
import { NO_PROGRESS_COMPLETION_REASON } from "../services/abandonedRideReconciliationLogic";
import {
  evaluateChatRate,
  moderateChatText,
} from "../services/chatRateLimit";
import {
  JOIN_RADIUS_M,
  MAX_PASSENGER_ACCURACY_M,
  generateBoardingCode,
  normalizeBoardingCode,
  validateLiveBoardingProjection,
  validatePassengerPosition,
  validateStopSelection,
} from "../services/boardingPolicy";

const router = Router();
export const rideSessionBoardingRouter = Router();
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{16,128}$/;
const BOARDING_STATUSES = new Set(["armed", "active"]);
const CHAT_STATUSES = new Set(["armed", "active"]);
// Each manifest entry is at most ~200 bytes (userName capped at 100 chars, a
// fixed stop selection, and one timestamp). Capping at 1000 entries keeps the
// worst-case manifest near 200 KB — a 5× margin under Firestore's 1 MiB
// document cap — so a join-request spammer cannot brick the session doc for
// every other passenger (issue #75).
const MAX_PASSENGER_MANIFEST_ENTRIES = 1000;
/** `code` on the join route's 403 when the passenger is outside JOIN_RADIUS_M of the bus. */
export const TOO_FAR_FROM_BUS = "TOO_FAR_FROM_BUS";

type AuthenticatedRequest = Request & {
  user?: {
    uid: string;
    role?: string;
    name?: string;
    driverId?: string;
    assignedBusId?: string;
    admin?: boolean;
  };
};

class BoardingPolicyError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Machine-readable reason, for refusals a client handles on its own. */
    public readonly code?: string,
  ) {
    super(message);
  }
}

class ChatPolicyError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function sendBoardingError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof BoardingPolicyError) {
    res.status(error.status).json(error.code
      ? { error: error.message, code: error.code }
      : { error: error.message });
    return;
  }
  console.error(`[Sessions] ${fallback}:`, error);
  res.status(500).json({ error: fallback });
}

function passengerManifest(value: unknown): Record<string, Record<string, unknown>> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, Record<string, unknown>>
    : {};
}

function hasPassenger(
  manifest: Record<string, Record<string, unknown>>,
  uid: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(manifest, uid);
}

function valueToMillis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const millis = value.getTime();
    return Number.isFinite(millis) ? millis : undefined;
  }
  if (value && typeof value === "object" && "toMillis" in value) {
    const toMillis = (value as { toMillis?: unknown }).toMillis;
    if (typeof toMillis === "function") {
      const millis = toMillis.call(value);
      return typeof millis === "number" && Number.isFinite(millis) ? millis : undefined;
    }
  }
  return undefined;
}

function stableHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * POST /api/sessions/:sessionId/boarding-code
 *
 * Legacy operator endpoint retained for cached clients. Codes remain private;
 * passenger boarding no longer requires or consumes them.
 */
async function issueBoardingCode(req: AuthenticatedRequest, res: Response) {
  const sessionId = singleRouteParam(req.params.sessionId);
  const user = req.user;
  if (sessionId === null || !SAFE_ID.test(sessionId)) {
    res.status(400).json({ error: "Invalid session ID." });
    return;
  }
  let isAdmin: boolean;
  try {
    isAdmin = await hasCurrentAdminAuthority(req);
  } catch (error) {
    sendBoardingError(res, error, "Unable to issue the boarding code.");
    return;
  }
  if (
    !isAdmin && (
      user?.role !== "driver" ||
      typeof user.driverId !== "string" ||
      typeof user.assignedBusId !== "string"
    )
  ) {
    res.status(403).json({ error: "Only the assigned operator or an administrator can view the boarding code." });
    return;
  }

  try {
    const proposedCode = generateBoardingCode();
    const sessionRef = db.collection("ride_sessions").doc(sessionId);
    const boardingCode = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(sessionRef);
      const data = snapshot.data();
      if (!snapshot.exists || !data) {
        throw new BoardingPolicyError(404, "Ride session was not found.");
      }
      if (
        !BOARDING_STATUSES.has(String(data.status)) ||
        (!isAdmin && (
          data.driverId !== user?.driverId ||
          data.busId !== user?.assignedBusId
        ))
      ) {
        throw new BoardingPolicyError(403, "Operator is not assigned to this active session.");
      }
      const existing = normalizeBoardingCode(data.boardingCode);
      if (existing) return existing;
      transaction.update(sessionRef, {
        boardingCode: proposedCode,
        boardingCodeIssuedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return proposedCode;
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ sessionId, boardingCode });
  } catch (error) {
    sendBoardingError(res, error, "Unable to issue the boarding code.");
  }
}

/**
 * POST /api/sessions/:sessionId/join
 *
 * Passenger boarding requires a verified account, ordered stops and proximity
 * to a fresh trusted bus fix. Browser location is client supplied; it is not
 * independent proof of physical presence. No driver code is required.
 */
async function joinSession(req: AuthenticatedRequest, res: Response) {
  const sessionId = singleRouteParam(req.params.sessionId);
  const user = req.user;
  if (sessionId === null || !SAFE_ID.test(sessionId)) {
    res.status(400).json({ error: "Invalid session ID." });
    return;
  }
  if (!user?.uid || (user.role !== undefined && user.role !== "passenger")) {
    res.status(403).json({ error: "A passenger account is required to board." });
    return;
  }

  const passengerPosition = validatePassengerPosition(
    req.body?.lat,
    req.body?.lng,
    req.body?.accuracy,
  );
  try {
    const sessionRef = db.collection("ride_sessions").doc(sessionId);
    const session = await sessionRef.get();
    const data = session.data();
    if (!session.exists || !data) {
      throw new BoardingPolicyError(404, "Ride session was not found.");
    }
    if (data.adminOnlyReturn === true) {
      throw new BoardingPolicyError(409, "This trip is not open for boarding.");
    }
    if (!BOARDING_STATUSES.has(String(data.status))) {
      throw new BoardingPolicyError(409, "This ride is no longer boarding.");
    }

    const busId = typeof data.busId === "string" && SAFE_ID.test(data.busId)
      ? data.busId
      : "";
    const routeId = typeof data.routeId === "string" && SAFE_ID.test(data.routeId)
      ? data.routeId
      : "";
    if (!busId || !routeId) {
      throw new BoardingPolicyError(422, "This session has no active vehicle.");
    }
    const direction = normalizeRideDirection(data.direction);
    if (!direction) {
      throw new BoardingPolicyError(
        409,
        "Ride direction is pending; wait for the bus to reach a route endpoint.",
      );
    }

    // An already-authorized passenger may correct their selected stops after
    // location permission disappears. First-time boarding still requires a
    // fresh proximity check, and the transaction below rechecks membership.
    const requiresProximity = !hasPassenger(passengerManifest(data.passengers), user.uid);
    if (requiresProximity && !passengerPosition) {
      const reported = req.body?.accuracy;
      if (
        typeof reported === "number" && Number.isFinite(reported) &&
        reported > MAX_PASSENGER_ACCURACY_M &&
        validatePassengerPosition(req.body?.lat, req.body?.lng, 0)
      ) {
        throw new BoardingPolicyError(
          400,
          `Your location is too imprecise (about ${Math.round(reported)} m). Move to open sky or turn on precise location, then try again.`,
        );
      }
      throw new BoardingPolicyError(400, "Location access is required to board this bus.");
    }

    const [route, liveSnapshot] = await Promise.all([
      db.collection("routes").doc(routeId).get(),
      requiresProximity
        ? rtdb.ref(`activeBuses/${busId}_${routeId}`).once("value")
        : Promise.resolve(null),
    ]);
    const stopSelection = validateStopSelection(
      route.data()?.stops,
      req.body?.boardingStopId,
      req.body?.alightingStopId,
      direction,
    );
    if (!route.exists || !stopSelection) {
      throw new BoardingPolicyError(400, "Select valid stops in route order.");
    }

    if (requiresProximity) {
      const busPosition = validateLiveBoardingProjection(
        liveSnapshot?.val() as Record<string, unknown> | null,
        { sessionId, busId, routeId },
      );
      if (!busPosition) {
        throw new BoardingPolicyError(
          409,
          "The live bus position is unavailable; wait for a fresh hardware fix.",
        );
      }
      const distanceM = haversineMeters(passengerPosition!, busPosition);
      if (!Number.isFinite(distanceM) || distanceM > JOIN_RADIUS_M) {
        // Say how far, so the passenger can tell a distant bus from a poor fix.
        // The code tells the proximity refusal apart from other 403s (a
        // missing profile), so the client explains only this one as "too far".
        throw new BoardingPolicyError(403, Number.isFinite(distanceM)
          ? `You must be near the bus to board: you are about ${Math.round(distanceM / 10) * 10} m away, and boarding needs ${JOIN_RADIUS_M} m or less.`
          : "You must be near the bus to board.", TOO_FAR_FROM_BUS);
      }
    }

    await db.runTransaction(async (transaction) => {
      const current = await transaction.get(sessionRef);
      const currentData = current.data();
      if (
        !current.exists ||
        !currentData ||
        !BOARDING_STATUSES.has(String(currentData.status)) ||
        currentData.busId !== busId ||
        currentData.routeId !== routeId ||
        normalizeRideDirection(currentData.direction) !== direction
      ) {
        throw new BoardingPolicyError(409, "The ride changed before boarding; refresh and try again.");
      }
      const profile = await transaction.get(db.collection("users").doc(user.uid));
      if (!profile.exists) throw new BoardingPolicyError(403, "An active passenger profile is required.");
      const profileName = profile.data()?.displayName;
      const tokenName = user.name;
      const userName = (
        typeof profileName === "string" && profileName.trim()
          ? profileName.trim()
          : typeof tokenName === "string" && tokenName.trim()
            ? tokenName.trim()
            : "Passenger"
      ).slice(0, 100);

      const passengers = passengerManifest(currentData.passengers);
      const passengerStillExists = hasPassenger(passengers, user.uid);
      if (
        !passengerStillExists &&
        Object.keys(passengers).length >= MAX_PASSENGER_MANIFEST_ENTRIES
      ) {
        throw new BoardingPolicyError(
          409,
          "This ride is at capacity; no more passengers can join.",
        );
      }
      const existingPassenger = passengerStillExists ? passengers[user.uid] : undefined;
      if (!requiresProximity && !passengerStillExists) {
        throw new BoardingPolicyError(
          409,
          "Passenger membership changed; verify proximity and board again.",
        );
      }
      transaction.update(
        sessionRef,
        new FieldPath("passengers", user.uid),
        {
          userId: user.uid,
          userName,
          ...stopSelection,
          joinedAt: existingPassenger?.joinedAt ?? FieldValue.serverTimestamp(),
        },
        "updatedAt",
        FieldValue.serverTimestamp(),
        // Indexable membership mirror: privacy deletion queries array-contains
        // instead of the unindexable passengers.{uid}.userId map path
        // (issue #49 L3).
        "passengerIds",
        FieldValue.arrayUnion(user.uid),
      );
    });

    res.json({ joined: true, sessionId });
  } catch (error) {
    sendBoardingError(res, error, "Unable to join the ride.");
  }
}

/**
 * POST /api/sessions/:sessionId/messages
 *
 * Server-authoritative chat send. The client no longer writes messages or
 * rate-limit docs; the backend enforces membership, the 60/hr and 10/minute
 * rolling limits, the 3s gap, and Unicode-aware moderation before persisting.
 */
async function sendMessage(req: AuthenticatedRequest, res: Response) {
  try {
    // Decided from the token alone, before any request field is read, and
    // outside the transaction so a retry does not repeat the lookup.
    const isAdmin = await hasCurrentAdminAuthority(req);
    const sessionId = singleRouteParam(req.params.sessionId);
    const uid = req.user?.uid;
    if (sessionId === null || !SAFE_ID.test(sessionId) || typeof uid !== "string") {
      res.status(400).json({ error: "Invalid session ID." });
      return;
    }

    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Invalid message." });
      return;
    }
    const bodyKeys = Object.keys(body);
    if (bodyKeys.some((key) => key !== "text" && key !== "requestId")) {
      res.status(400).json({ error: "Invalid message fields." });
      return;
    }
    const { text, requestId } = body;
    const moderatedText = moderateChatText(text);
    if (
      !moderatedText ||
      typeof requestId !== "string" ||
      !SAFE_REQUEST_ID.test(requestId)
    ) {
      res.status(400).json({ error: "Invalid message." });
      return;
    }

    const sessionRef = db.collection("ride_sessions").doc(sessionId);
    const rateRef = sessionRef
      .collection("messageRateLimits").doc(uid);
    const messageRef = sessionRef
      .collection("messages")
      .doc(stableHash(`${uid}\0${requestId}`));
    const requestHash = stableHash(`${uid}\0${requestId}\0${moderatedText.normalized}`);

    const result = await db.runTransaction(async (transaction) => {
      const [session, rateSnap, existingMessage] = await transaction.getAll(
        sessionRef,
        rateRef,
        messageRef,
      );

      const sessionData = session.data();
      const privilegedSender = isAdmin ||
        (req.user?.role === "driver" && sessionData?.driverId === req.user?.driverId && sessionData?.busId === req.user?.assignedBusId);
      if (!privilegedSender) {
        const profile = await transaction.get(db.collection("users").doc(uid));
        if (!profile.exists) throw new ChatPolicyError(403, "An active passenger profile is required.");
      }

      const retainedMessage = existingMessage.exists ? existingMessage : await transaction.get(
        sessionRef.collection("archivedMessages").doc(messageRef.id),
      );
      if (retainedMessage.exists) {
        const previous = retainedMessage.data();
        if (previous?.senderId !== uid || previous?.requestHash !== requestHash) {
          throw new ChatPolicyError(409, "Message request ID was already used.");
        }
        return { id: messageRef.id, duplicate: true };
      }

      const data = session.data();
      if (!session.exists || !data) {
        throw new ChatPolicyError(404, "Ride session was not found.");
      }
      if (!CHAT_STATUSES.has(String(data.status))) {
        throw new ChatPolicyError(409, "Chat is closed for this ride.");
      }

      const passengers = passengerManifest(data.passengers);
      const passengerEntry = hasPassenger(passengers, uid) ? passengers[uid] : undefined;
      const isPassenger = passengerEntry?.userId === uid;
      const userRole = req.user?.role;
      const isDriver =
        userRole === "driver" &&
        data.driverId === req.user?.driverId &&
        data.busId === req.user?.assignedBusId;
      if (!isPassenger && !isDriver && !isAdmin) {
        throw new ChatPolicyError(403, "You are not part of this ride.");
      }

      const from = isAdmin ? "admin" : isDriver ? "driver" : "passenger";
      const passengerName = passengerEntry?.userName;
      const tokenName = req.user?.name;
      const rawSenderName = (
        from === "passenger" && typeof passengerName === "string" && passengerName.trim()
          ? passengerName.trim()
          : typeof tokenName === "string" && tokenName.trim()
            ? tokenName.trim()
            : isAdmin
              ? "Administrator"
              : from === "driver"
                 ? "Operator"
                 : "Passenger"
      );
      const senderName = (
        moderateChatText(rawSenderName)?.text ??
        (isAdmin ? "Administrator" : from === "driver" ? "Operator" : "Passenger")
      ).slice(0, 100);

      const existing = rateSnap.data();
      const normalized = existing
        ? {
            sentAt: Array.isArray(existing.sentAt)
              ? existing.sentAt.map(valueToMillis).filter((value): value is number => value !== undefined)
              : undefined,
            lastSentAt: valueToMillis(existing.lastSentAt),
            windowStartedAt: valueToMillis(existing.windowStartedAt),
            count: typeof existing.count === "number" ? existing.count : undefined,
          }
        : undefined;

      const now = Date.now();
      const check = evaluateChatRate(normalized, now);
      if (!check.allowed) {
        throw new ChatPolicyError(
          429,
          check.reason === "hourly"
            ? "Rolling message limit reached."
            : check.reason === "burst"
              ? "Short-term message limit reached."
              : "Please wait before sending another message.",
          check.retryAfterMs,
        );
      }

      transaction.set(rateRef, {
        userId: uid,
        sentAt: check.nextSentAt.map((timestamp) => new Date(timestamp)),
        lastSentAt: FieldValue.serverTimestamp(),
      });
      transaction.set(messageRef, {
        text: moderatedText.text,
        from,
        senderName,
        senderId: uid,
        requestHash,
        moderated: moderatedText.censored,
        moderationVersion: 2,
        timestamp: FieldValue.serverTimestamp(),
      });
      return { id: messageRef.id, duplicate: false };
    });

    res.status(result.duplicate ? 200 : 201).json({
      id: result.id,
      sent: true,
      moderated: moderatedText.censored,
    });
  } catch (error) {
    if (error instanceof ChatPolicyError) {
      if (error.status === 429 && error.retryAfterMs !== undefined) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
      }
      res.status(error.status).json({
        error: error.message,
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      });
      return;
    }
    console.error("[Sessions] Failed to send message:", error);
    res.status(500).json({ error: "Unable to send message." });
  }
}

function privateResponse(_req: Request, res: Response, next: NextFunction) {
  res.set("Cache-Control", "no-store");
  next();
}
/** Closed recovery status and the requesting passenger's own stop choices. */
router.get("/:sessionId/status", requireAuth, async (req: AuthenticatedRequest, res) => {
  const sessionId = singleRouteParam(req.params.sessionId);
  res.setHeader("Cache-Control", "no-store");
  if (!sessionId || !SAFE_ID.test(sessionId)) { res.status(400).json({ error: "Invalid session ID." }); return; }
  try {
    const snapshot = await db.collection("ride_sessions").doc(sessionId).get();
    const data = snapshot.data(), user = req.user;
    const admin = await hasCurrentAdminAuthority(req);
    const entry = user ? passengerManifest(data?.passengers)[user.uid] : null;
    const allowed = data && user && (admin ||
      (user.role === "driver" && typeof user.driverId === "string" && SAFE_ID.test(user.driverId) && typeof user.assignedBusId === "string" && SAFE_ID.test(user.assignedBusId) && user.driverId === data.driverId && user.assignedBusId === data.busId) ||
      ((user.role === undefined || user.role === "passenger") && hasPassenger(passengerManifest(data.passengers), user.uid) && entry && typeof entry === "object" && !Array.isArray(entry) && entry.userId === user.uid));
    // Identical response for an unknown session and another passenger's ride.
    if (!snapshot.exists || !allowed) { res.status(403).json({ error: "Ride status is unavailable for this account." }); return; }
    if (!admin && (user.role === undefined || user.role === "passenger") &&
        !(await db.collection("users").doc(user.uid).get()).exists) {
      res.status(403).json({ error: "Ride status is unavailable for this account." }); return;
    }
    if (typeof data.busId !== "string" || !SAFE_ID.test(data.busId) || typeof data.routeId !== "string" || !SAFE_ID.test(data.routeId) || typeof data.status !== "string" || !["pending", "armed", "active", "completed", "interrupted", "failed"].includes(data.status)) {
      res.status(503).json({ error: "Ride status is temporarily unavailable." }); return;
    }
    const ownBoarding = !admin && (user.role === undefined || user.role === "passenger") &&
      entry && typeof entry === "object" && !Array.isArray(entry) && entry.userId === user.uid &&
      typeof entry.boardingStopId === "string" && SAFE_ID.test(entry.boardingStopId) &&
      (entry.alightingStopId === null || (typeof entry.alightingStopId === "string" && SAFE_ID.test(entry.alightingStopId)))
      ? { boardingStopId: entry.boardingStopId, alightingStopId: entry.alightingStopId }
      : undefined;
    // A ride the worker completed after it stopped reaching stops says so, so
    // the passenger is not told the bus reached its terminus.
    const completedWithoutProgress = data.status === "completed" && data.completionReason === NO_PROGRESS_COMPLETION_REASON;
    res.json({ sessionId, busId: data.busId, routeId: data.routeId, status: data.status,
      ...(completedWithoutProgress ? { completionReason: NO_PROGRESS_COMPLETION_REASON } : {}),
      ...(ownBoarding ? { boarding: ownBoarding } : {}) });
  } catch { res.status(503).json({ error: "Ride status is temporarily unavailable." }); }
});
router.post("/:sessionId/boarding-code", requireAuth, issueBoardingCode);
router.post("/:sessionId/join", requireAuth, joinSession);
router.post("/:sessionId/messages", requireAuth, sendMessage);
rideSessionBoardingRouter.post("/:sessionId/boarding-code", privateResponse, requireAuth, issueBoardingCode);
rideSessionBoardingRouter.put("/:sessionId/passengers/me", privateResponse, requireAuth, joinSession);
rideSessionBoardingRouter.post("/:sessionId/messages", privateResponse, requireAuth, sendMessage);

export default router;
