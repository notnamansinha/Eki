import { beforeAll, beforeEach, expect, it, vi } from "vitest";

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

// The first import loads firebase-admin/firestore; outside the 5 s test timeout under load.
beforeAll(async () => { await import("./automaticServiceAdmission"); }, 60_000);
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

it("releases a pause left from an earlier service on a fix far from the first stop", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  scheduleManualPauseRelease(assignment, sample(23.08), { departed: true, pausedAt: Date.now() - 12 * 3_600_000 });
  await flush();
  expect(state.location).toMatchObject({ automaticServicePaused: false, released: true });
  expect(state.node).toMatchObject({ automaticServicePaused: false });
});

it("releases a pause from before the route's current service window on a fix far from the first stop", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  scheduleManualPauseRelease(assignment, sample(23.08), { departed: true, pausedAt: Date.now() - 7 * 3_600_000 }, Date.now() - 5 * 3_600_000);
  await flush();
  expect(state.location).toMatchObject({ automaticServicePaused: false, released: true });
  expect(state.node).toMatchObject({ automaticServicePaused: false });
});

it("ignores stale, low-quality or uncertain fixes and throttles checks per bus", async () => {
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  scheduleManualPauseRelease(assignment, { ...sample(23.0003), gpsHdop: 9 }, { departed: true, pausedAt: 1 });
  scheduleManualPauseRelease(assignment, { ...sample(23.0003), motionState: "uncertain" }, { departed: true, pausedAt: 1 });
  await flush();
  expect(state.location).not.toHaveProperty("released");
  scheduleManualPauseRelease(assignment, sample(23.02), { departed: false, pausedAt: Date.now() });
  state.node = paused({ automaticPauseDeparted: true });
  scheduleManualPauseRelease(assignment, sample(23.0003), { departed: true, pausedAt: Date.now() });
  await flush();
  expect(state.location).not.toHaveProperty("released");
});

it("still releases the pause after the stale sweep removed the paused live node (tracker off for more than BUS_STALE_MS)", async () => {
  // End ride early 20 minutes ago. The retired node is offline with no ride, so once the tracker
  // was silent for BUS_STALE_MS the stale sweep removed it (staleBusSweeper.ts). The next fix
  // recreates it as a presence-only node without the pause fields; bus_locations is still paused.
  const { scheduleAutomaticServiceAdmission, scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  const { manualPauseState } = await import("../lib/manualPauseRelease");
  state.location = { automaticServicePaused: true, automaticPauseReason: "manual_end_early", automaticPausedAt: Date.now() - 20 * 60_000 };
  state.node = { busId: "bus", routeId: "route", status: "offline", deviceState: "online" };
  const atFirstStop = sample(23.0003);
  // As deviceTelemetryService does: admission for a node with no ride and no pause...
  scheduleAutomaticServiceAdmission(assignment, atFirstStop);
  await flush();
  // ...then, on the next fixes, the release check for a node carrying an End ride early pause.
  for (const fix of [sample(23.0003), sample(23.0004)]) {
    const pause = manualPauseState(state.node);
    if (pause) scheduleManualPauseRelease(assignment, fix, pause);
    await flush();
  }
  expect(state.location).toMatchObject({ automaticServicePaused: false });
});

it("clears an End ride early pause that only the live node carries, so the bus is not stranded", async () => {
  // End ride early on a stale node whose session the reconciler had already interrupted: no lock and
  // no active ride, so shifts.ts never paused bus_locations, but it retired the node with the pause.
  // Admission reads bus_locations, yet is never scheduled while the node says paused.
  const { scheduleManualPauseRelease } = await import("./automaticServiceAdmission");
  state.location = {};
  state.node = paused({ automaticPauseDeparted: true });
  scheduleManualPauseRelease(assignment, sample(23.0003), { departed: true, pausedAt: Date.now() });
  await flush();
  expect(state.node).toMatchObject({ automaticServicePaused: false });
  expect(state.node).not.toHaveProperty("automaticPauseReason");
  expect(state.location).not.toHaveProperty("released");
});
