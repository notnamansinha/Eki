import { OAuth2Client } from "google-auth-library";

export type TickAuthVerifier = (idToken: string) => Promise<{ email?: string; email_verified?: boolean } | undefined>;

const client = new OAuth2Client();

/**
 * Verifies a Google-signed OIDC token from Cloud Scheduler: signature, expiry,
 * the configured audience, and the configured service-account email. Returns
 * false on any failure or when either WORKER_TICK_* value is unset.
 */
export async function verifyWorkerTick(
  authorization: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  verify?: TickAuthVerifier,
): Promise<boolean> {
  const audience = env.WORKER_TICK_AUDIENCE?.trim();
  const serviceAccount = env.WORKER_TICK_SERVICE_ACCOUNT?.trim().toLowerCase();
  if (!audience || !serviceAccount) return false;
  const match = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(authorization ?? "");
  if (!match) return false;
  try {
    const payload = verify
      ? await verify(match[1])
      : (await client.verifyIdToken({ idToken: match[1], audience })).getPayload();
    return payload?.email_verified === true && payload.email?.toLowerCase() === serviceAccount;
  } catch {
    return false;
  }
}
