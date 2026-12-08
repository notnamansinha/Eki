import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyWorkerTick } from "./workerTickAuth";

const env = { WORKER_TICK_AUDIENCE: "https://eki.example/internal/worker-tick", WORKER_TICK_SERVICE_ACCOUNT: "eki-worker-tick@proj.iam.gserviceaccount.com" };
const good = async () => ({ email: "Eki-Worker-Tick@proj.iam.gserviceaccount.com", email_verified: true });

describe("worker tick OIDC verification", () => {
  it("accepts a verified token from the configured service account", async () => {
    expect(await verifyWorkerTick("Bearer abc.def.ghi", env, good)).toBe(true);
  });
  it("rejects a token from another service account", async () => {
    expect(await verifyWorkerTick("Bearer abc", env, async () => ({ email: "other@proj.iam.gserviceaccount.com", email_verified: true }))).toBe(false);
  });
  it("rejects an unverified email", async () => {
    expect(await verifyWorkerTick("Bearer abc", env, async () => ({ email: env.WORKER_TICK_SERVICE_ACCOUNT, email_verified: false }))).toBe(false);
  });
  it("rejects when the verifier throws, as for a bad signature, audience or expiry", async () => {
    expect(await verifyWorkerTick("Bearer abc", env, async () => { throw new Error("Wrong recipient"); })).toBe(false);
  });
  it("rejects a missing or malformed Authorization header without verifying", async () => {
    const verify = vi.fn(good);
    expect(await verifyWorkerTick(undefined, env, verify)).toBe(false);
    expect(await verifyWorkerTick("Basic abc", env, verify)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });
  it("rejects everything when the audience or service account is not configured", async () => {
    const verify = vi.fn(good);
    expect(await verifyWorkerTick("Bearer abc", { WORKER_TICK_SERVICE_ACCOUNT: env.WORKER_TICK_SERVICE_ACCOUNT }, verify)).toBe(false);
    expect(await verifyWorkerTick("Bearer abc", { WORKER_TICK_AUDIENCE: env.WORKER_TICK_AUDIENCE }, verify)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  });
  it("passes a real token to Google's verifier, which rejects a forged one", async () => {
    expect(await verifyWorkerTick("Bearer a.b.c", env)).toBe(false);
  });
});

// The cases above inject the verifier, so signature, audience, issuer and expiry
// were never exercised. These sign real tokens with a local key that stands in
// for Google's published certificate; no network call is made.
describe("worker tick OIDC verification through google-auth-library", () => {
  const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const certs = { "test-kid": google.publicKey.export({ type: "spki", format: "pem" }).toString() };
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = (claims: Record<string, unknown> = {}, options: { key?: KeyObject; header?: Record<string, unknown> } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: "https://accounts.google.com", aud: env.WORKER_TICK_AUDIENCE, email: env.WORKER_TICK_SERVICE_ACCOUNT,
      email_verified: true, sub: "1", iat: now, exp: now + 3600, ...claims };
    const signed = `${b64(options.header ?? { alg: "RS256", kid: "test-kid", typ: "JWT" })}.${b64(payload)}`;
    return `Bearer ${signed}.${createSign("RSA-SHA256").update(signed).sign(options.key ?? google.privateKey).toString("base64url")}`;
  };
  beforeEach(() => {
    vi.spyOn(OAuth2Client.prototype, "getFederatedSignonCertsAsync").mockResolvedValue({ certs, format: "PEM" } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("accepts a correctly signed token for the configured audience and account", async () => {
    expect(await verifyWorkerTick(token(), env)).toBe(true);
  });
  it.each([
    ["another audience", { aud: "https://eki.example/other" }],
    ["another issuer", { iss: "https://evil.example" }],
    ["an expired token", { iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }],
    ["a token issued in the future", { iat: Math.floor(Date.now() / 1000) + 3600, exp: Math.floor(Date.now() / 1000) + 7200 }],
    ["another service account", { email: "other@proj.iam.gserviceaccount.com" }],
    ["no email_verified claim", { email_verified: undefined }],
  ])("rejects %s", async (_name, claims) => {
    expect(await verifyWorkerTick(token(claims), env)).toBe(false);
  });
  it("rejects a token signed with another key, an unknown key id or no signature algorithm", async () => {
    expect(await verifyWorkerTick(token({}, { key: attacker.privateKey }), env)).toBe(false);
    expect(await verifyWorkerTick(token({}, { header: { alg: "RS256", kid: "other-kid" } }), env)).toBe(false);
    const unsigned = token({}, { header: { alg: "none", kid: "test-kid" } }).split(".").slice(0, 2).join(".");
    expect(await verifyWorkerTick(`${unsigned}.`, env)).toBe(false);
  });
});
