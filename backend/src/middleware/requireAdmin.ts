import { Request, Response, NextFunction } from "express";
import {
  AuthVerificationCapacityError,
} from "../services/authTokenVerifier";
import { verifyRequestToken } from "./verifiedRequest";
import { recordAuthAttempt } from "../lib/metrics";
import { ensureWorkersStarted } from "../services/workerStartup";
import { authorizationIsCurrent } from "../services/userAuthorization";

const EXPECTED_AUTH_ERROR_CODES = new Set([
  "auth/argument-error",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/invalid-id-token",
  "auth/user-disabled",
  "auth/user-not-found",
]);

function authErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as {
    code?: unknown;
    errorInfo?: { code?: unknown };
  };
  const code = candidate.code ?? candidate.errorInfo?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Express middleware that verifies a Firebase ID token from the Authorization header
 * and checks current, backend-published admin authority in both databases.
 *
 * Usage:  router.post("/compute-polyline", requireAdmin, handler);
 *
 * Expected header:  Authorization: Bearer <Firebase ID Token>
 */
export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    recordAuthAttempt("missing");
    res.status(401).json({
      error: "Missing or malformed Authorization header.",
      code: "AUTH_REQUIRED",
      phase: "authentication",
    });
    return;
  }

  const idToken = authHeader.split("Bearer ")[1];

  try {
    const decoded = await verifyRequestToken(req, idToken);

    // Match the database policy, including legacy tokens without a version.
    if (decoded.admin !== true || decoded.role !== "admin" ||
        typeof decoded.authorizationVersion !== "string") {
      recordAuthAttempt("denied");
      res.status(403).json({
        error: "Forbidden: Admin access required.",
        code: "ADMIN_REQUIRED",
        phase: "authentication",
      });
      return;
    }

    // Auth revocation has second resolution: auth_time === validSince remains
    // provider-valid. A saved token must still lose HTTP privilege immediately,
    // including across a later restoration of the same account's admin role.
    let current: boolean;
    try {
      current = await authorizationIsCurrent(decoded.uid, decoded);
    } catch {
      recordAuthAttempt("error");
      res.set("Retry-After", "1").status(503).json({
        error: "Authorization service unavailable. Retry shortly.",
        code: "AUTH_UNAVAILABLE", phase: "authentication",
      });
      return;
    }
    if (!current) {
      recordAuthAttempt("denied");
      res.status(403).json({
        error: "Forbidden: Admin access required.",
        code: "ADMIN_REQUIRED", phase: "authentication",
      });
      return;
    }

    // Attach user info to request for downstream handlers
    req.user = decoded;
    recordAuthAttempt("success");
    ensureWorkersStarted("admin");
    next();
  } catch (error: unknown) {
    if (error instanceof AuthVerificationCapacityError) {
      recordAuthAttempt("capacity");
      res.set("Retry-After", "1");
      res.status(503).json({
        error: "Authentication service is busy. Retry shortly.",
        code: "AUTH_BUSY",
        phase: "authentication",
      });
      return;
    }
    const code = authErrorCode(error);
    if (!code || !EXPECTED_AUTH_ERROR_CODES.has(code)) {
      recordAuthAttempt("error");
      console.error("[Auth] Admin token verification failed unexpectedly.", {
        code: code ?? "unknown",
        message: error instanceof Error ? error.message : "Non-Error thrown",
      });
    } else {
      recordAuthAttempt("denied");
    }
    res.status(401).json({
      error: "Invalid or expired token.",
      code: "AUTH_INVALID",
      phase: "authentication",
    });
  }
}
