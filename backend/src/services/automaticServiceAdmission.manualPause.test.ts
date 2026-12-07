import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  location: {} as Record<string, unknown>,
  node: {} as Record<string, unknown> | null,
  firstStop: { id: "a", lat: 23, lng: 72 },
  failure: vi.fn(),
}));
vi.mock("../lib/boundedKeyedExecutor", () => ({
  BoundedKeyedExecutor: class { run(_key: string, work: () => Promise<void>) { return work(); } },
}));
vi.mock("../lib/firebaseAdmin", () => ({
  db: {
    collection: (name: string) => ({
      where: () => ({ limit: () => ({ get: async () => ({ size: 1, docs: [{ id: "driver" }] }) }) }),
      doc: () => ({ get: async () => ({ data: () => (name === "routes" ? { stops: [state.firstStop, { id: "z", lat: 23.1, lng: 72.1 }] } : state.location) }) }),
    }),
    runTransaction: async (work: (t: unknown) => Promise<unknown>) => work({
      get: async () => ({ data: () => state.location }),
      set: (_ref: unknown, data: Record<string, unknown>) => {
        state.location = { ...state.location, automaticServicePaused: data.automaticServicePaused, released: true };
      },
    }),
  },
  rtdb: { ref: () => ({ transaction: async (update: (v: unknown) => unknown) => {
    const next = update(state.node);
    if (next !== undefined) state.node = next as Record<string, unknown>;
  } }) },
}));
vi.mock("./rideSessionStart", () => ({ startAssignedService: vi.fn(), RideSessionStartError: class extends Error {}, SessionCreationConflict: class extends Error {} }));
vi.mock("../lib/backgroundFailureTracker", () => ({ recordBackgroundFailure: state.failure }));

const assignment = { busId: "bus", routeId: "route", deviceId: "device", assignmentRevision: 1 };
const sample = (lat: number) => ({ lat, lng: 72, speed: 0, heading: 0, gpsHdop: 1, motionState: "stopped" as const, seq: 1, timestamp: Date.now(), deviceSentAt: Date.now() });
const paused = (extra: Record<string, unknown> = {}) => ({
  busId: "bus", routeId: "route", automaticServicePaused: true, automaticServiceState: "paused",
  automaticPauseReason: "manual_end_early", automaticPauseDeparted: false, automaticPausedAt: Date.now(), ...extra,
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetModules();
  state.location = { automaticServicePaused: true, automaticPauseReason: "manual_end_early" };
  state.node = paused();
});

it("marks the bus as departed while it is away from the first stop, and keeps it paused", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  scheduleManualPauseRelease(assignment, sample(23.02), { departed: false, pausedAt: Date.now() });
  await flush();
  expect(state.node).toMatchObject({ automaticServicePaused: true, automaticPauseDeparted: true });
  expect(state.location).not.toHaveProperty("released");
});

it("releases the pause on both stores when the bus is back near the first stop", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  state.node = paused({ automaticPauseDeparted: true });
  scheduleManualPauseRelease(assignment, sample(23.0003), { departed: true, pausedAt: Date.now() });
  await flush();
  expect(state.location).toMatchObject({ automaticServicePaused: false, released: true });
  expect(state.node).toMatchObject({ automaticServicePaused: false, automaticServiceState: null });
  expect(state.node).not.toHaveProperty("automaticPauseReason");
});

it("does not release a pause that is no longer an End ride early pause (admin resumed first)", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  state.location = { automaticServicePaused: false };
  scheduleManualPauseRelease(assignment, sample(23.0003), { departed: true, pausedAt: Date.now() });
  await flush();
  expect(state.location).not.toHaveProperty("released");
});

it("ignores stale, low-quality or uncertain fixes and throttles checks per bus", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  scheduleManualPauseRelease(assignment, { ...sample(23.0003), gpsHdop: 9 }, { departed: true, pausedAt: 1 });
  scheduleManualPauseRelease(assignment, { ...sample(23.0003), motionState: "uncertain" }, { departed: true, pausedAt: 1 });
  await flush();
  expect(state.location).not.toHaveProperty("released");
  scheduleManualPauseRelease(assignment, sample(23.02), { departed: false, pausedAt: 1 });
  state.node = paused({ automaticPauseDeparted: true });
  scheduleManualPauseRelease(assignment, sample(23.0003), { departed: true, pausedAt: 1 });
  await flush();
  expect(state.location).not.toHaveProperty("released");
});
