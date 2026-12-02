import { describe, expect, it, vi } from "vitest";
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
