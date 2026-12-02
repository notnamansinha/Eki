import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const route = vi.hoisted(() => ({ schedule: vi.fn(), now: vi.fn() }));
vi.mock("./telemetryRouteService", () => ({ scheduleTelemetryRouteProcessing: route.schedule, processTelemetryRouteNow: route.now }));
import { tryInlinePublish } from "./inlinePublish";
import { getInlinePublishStatus, registerInlinePublisher, resetInlinePublishStatus } from "../lib/inlinePublishState";
import { setLeaderFence, WorkerFence } from "../lib/workerFence";
import type { DeviceAssignment } from "./deviceTelemetryService";
import type { TelemetryPayload } from "./telemetryPayload";

const assignment = { busId: "bus1", routeId: "route1" } as DeviceAssignment;
const sample = { timestamp: 1_000 } as TelemetryPayload;
let unregister = () => {};
const leader = (generation = 3) => { const fence = new WorkerFence("w", generation, performance.now() + 60_000); setLeaderFence(fence); return fence; };
const publisher = (publish: (key: string, routeId: string) => Promise<boolean>, generation = 3) => { unregister = registerInlinePublisher({ generation, publish }); };

beforeEach(() => {
  vi.useFakeTimers(); resetInlinePublishStatus(); route.schedule.mockReset(); route.now.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("LIVE_PROJECTION_INLINE_PUBLISH", "true");
});
afterEach(() => { unregister(); unregister = () => {}; setLeaderFence(null); vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("inline publication of a committed fix", () => {
  it("with the flag off schedules the background matcher exactly as before and does nothing else", () => {
    vi.stubEnv("LIVE_PROJECTION_INLINE_PUBLISH", "");
    leader(); const publish = vi.fn(); publisher(publish);
    expect(tryInlinePublish(assignment, sample, Date.now())).toBeNull();
    expect(route.schedule).toHaveBeenCalledExactlyOnceWith(assignment, sample);
    expect(route.now).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled();
    expect(getInlinePublishStatus()).toMatchObject({ enabled: false, inlineAttempts: 0, inlineSkippedNoLease: 0 });
  });
  it("waits for the match and one publication under the leader's fence, then settles", async () => {
    const fence = leader(); const order: string[] = [];
    route.now.mockImplementation(async () => { order.push("match"); });
    const publish = vi.fn(async () => { order.push("publish"); return true; }); publisher(publish);
    const run = vi.spyOn(fence, "run");
    await tryInlinePublish(assignment, sample, Date.now());
    expect(order).toEqual(["match", "publish"]);
    expect(publish).toHaveBeenCalledExactlyOnceWith("bus1_route1", "route1");
    expect(run).toHaveBeenCalledOnce();
    expect(route.schedule).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getInlinePublishStatus()).toMatchObject({ inlineAttempts: 1, inlinePublished: 1, inlineTimeouts: 0 });
  });
  it("replies at the 400 ms cap when the publication is slow, counts a timeout and leaves the listener to publish", async () => {
    leader(); publisher(() => new Promise<boolean>(() => {}));
    let settled = false; void tryInlinePublish(assignment, sample, Date.now())!.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(399); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect(settled).toBe(true);
    expect(getInlinePublishStatus()).toMatchObject({ inlineAttempts: 1, inlineTimeouts: 1, inlinePublished: 0 });
  });
  it("does not count a late publication twice after the cap", async () => {
    leader(); let release!: () => void; publisher(() => new Promise<boolean>(resolve => { release = () => resolve(true); }));
    void tryInlinePublish(assignment, sample, Date.now());
    await vi.advanceTimersByTimeAsync(400); release(); await vi.advanceTimersByTimeAsync(0);
    expect(getInlinePublishStatus()).toMatchObject({ inlineTimeouts: 1, inlinePublished: 0 });
  });
  it("honors LIVE_PROJECTION_INLINE_CAP_MS", async () => {
    vi.stubEnv("LIVE_PROJECTION_INLINE_CAP_MS", "250"); leader(); publisher(() => new Promise<boolean>(() => {}));
    let settled = false; void tryInlinePublish(assignment, sample, Date.now())!.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(250); expect(settled).toBe(true);
  });
  it("clamps the cap to 1000 ms and the skip age to 1500 ms, so a request stays inside the response deadline", async () => {
    vi.stubEnv("LIVE_PROJECTION_INLINE_CAP_MS", "5000"); leader(); publisher(() => new Promise<boolean>(() => {}));
    let settled = false; void tryInlinePublish(assignment, sample, Date.now())!.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1000); expect(settled).toBe(true);
    vi.stubEnv("LIVE_PROJECTION_INLINE_SKIP_AFTER_MS", "9000");
    expect(tryInlinePublish(assignment, sample, Date.now() - 1500)).toBeNull();
    expect(getInlinePublishStatus().inlineSkippedLate).toBe(1);
  });
  it("skips, never writing, when this instance is not the confirmed leader", () => {
    const publish = vi.fn(); publisher(publish);
    expect(tryInlinePublish(assignment, sample, Date.now())).toBeNull();
    expect(publish).not.toHaveBeenCalled();
    expect(route.schedule).toHaveBeenCalledExactlyOnceWith(assignment, sample);
    expect(getInlinePublishStatus()).toMatchObject({ inlineSkippedNoLease: 1, inlineAttempts: 0 });
  });
  it("skips when the lease deadline has passed or the leadership was revoked", () => {
    const publish = vi.fn(); publisher(publish);
    leader().revoke();
    expect(tryInlinePublish(assignment, sample, Date.now())).toBeNull();
    expect(publish).not.toHaveBeenCalled(); expect(getInlinePublishStatus().inlineSkippedNoLease).toBe(1);
  });
  it("skips when the publisher belongs to another generation than the fence", () => {
    leader(3); const publish = vi.fn(); publisher(publish, 2);
    expect(tryInlinePublish(assignment, sample, Date.now())).toBeNull();
    expect(publish).not.toHaveBeenCalled();
  });
  it("skips when 900 ms have already passed since the request arrived, and runs at 899 ms", async () => {
    leader(); const publish = vi.fn(async () => true); publisher(publish);
    expect(tryInlinePublish(assignment, sample, Date.now() - 900)).toBeNull();
    expect(getInlinePublishStatus()).toMatchObject({ inlineSkippedLate: 1, inlineAttempts: 0 });
    expect(route.schedule).toHaveBeenCalledOnce(); expect(publish).not.toHaveBeenCalled();
    await tryInlinePublish(assignment, sample, Date.now() - 899);
    expect(publish).toHaveBeenCalledOnce();
  });
  it("counts a denied publication and still settles without throwing", async () => {
    leader(); publisher(async () => false);
    await expect(tryInlinePublish(assignment, sample, Date.now())).resolves.toBeUndefined();
    expect(getInlinePublishStatus()).toMatchObject({ inlineDenied: 1, inlinePublished: 0 });
  });
  it("counts a failed publication, never rejects, and leaves the queued match for the listener path", async () => {
    leader(); const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    publisher(async () => { throw new Error("rtdb unavailable"); });
    await expect(tryInlinePublish(assignment, sample, Date.now())).resolves.toBeUndefined();
    expect(getInlinePublishStatus()).toMatchObject({ inlineFailed: 1, inlinePublished: 0 });
    warn.mockRestore();
  });
  it("treats a lease that lapses mid-request like no fence", async () => {
    const fence = leader(); publisher(async () => true);
    route.now.mockImplementation(async () => { fence.revoke(); });
    await tryInlinePublish(assignment, sample, Date.now());
    expect(getInlinePublishStatus()).toMatchObject({ inlineSkippedNoLease: 1, inlinePublished: 0, inlineFailed: 0 });
  });
  it("survives a matcher that never settles by replying at the cap", async () => {
    leader(); publisher(async () => true); route.now.mockReturnValue(new Promise(() => {}));
    let settled = false; void tryInlinePublish(assignment, sample, Date.now())!.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(400); expect(settled).toBe(true);
    expect(getInlinePublishStatus().inlineTimeouts).toBe(1);
  });
  it("reports latency percentiles of in-request publications", async () => {
    leader(); publisher(async () => { await new Promise(resolve => setTimeout(resolve, 50)); return true; });
    const done = tryInlinePublish(assignment, sample, Date.now())!; await vi.advanceTimersByTimeAsync(60); await done;
    expect(getInlinePublishStatus().inlineLatencyMs.p50).toBeGreaterThanOrEqual(50);
  });
  it("samples a request that reached the cap at the cap, so the p95 shows the tail", async () => {
    leader(); publisher(async () => { await new Promise(resolve => setTimeout(resolve, 50)); return true; });
    for (let fix = 0; fix < 9; fix++) { const done = tryInlinePublish(assignment, sample, Date.now())!; await vi.advanceTimersByTimeAsync(60); await done; }
    route.now.mockReturnValue(new Promise(() => {}));
    const capped = tryInlinePublish(assignment, sample, Date.now())!; await vi.advanceTimersByTimeAsync(400); await capped;
    expect(getInlinePublishStatus()).toMatchObject({ inlinePublished: 9, inlineTimeouts: 1 });
    expect(getInlinePublishStatus().inlineLatencyMs.p50).toBeLessThan(400);
    expect(getInlinePublishStatus().inlineLatencyMs.p95).toBe(400);
  });
});
