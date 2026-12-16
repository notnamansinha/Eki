import { describe, expect, it } from "vitest";
import {
  initialRTDBResumeLifecycle,
  reduceRTDBResumeLifecycle,
} from "./rtdbResumeState";

describe("RTDB resume lifecycle", () => {
  it("starts disconnected and waiting for confirmed data", () => {
    expect(initialRTDBResumeLifecycle).toMatchObject({
      connected: false,
      awaitingSnapshot: true,
      outage: false,
    });
  });

  it("treats the initial not-connected state as loading, and only a real disconnect as an outage", () => {
    const initialFalse = reduceRTDBResumeLifecycle(initialRTDBResumeLifecycle, { type: "connection", connected: false });
    expect(initialFalse.outage).toBe(false);
    const up = reduceRTDBResumeLifecycle(initialFalse, { type: "connection", connected: true });
    const dropped = reduceRTDBResumeLifecycle(up, { type: "connection", connected: false, outage: true });
    expect(dropped.outage).toBe(true);
    const back = reduceRTDBResumeLifecycle(dropped, { type: "connection", connected: true });
    expect(back.outage).toBe(true);
    expect(reduceRTDBResumeLifecycle(back, { type: "snapshot-received" }).outage).toBe(false);
    expect(reduceRTDBResumeLifecycle(up, { type: "reconnect-requested" }).outage).toBe(true);
  });

  it("counts a first load that outlives its grace period as an outage, but not a loaded one", () => {
    const waiting = reduceRTDBResumeLifecycle(initialRTDBResumeLifecycle, { type: "connection", connected: true });
    expect(reduceRTDBResumeLifecycle(waiting, { type: "first-load-timed-out" }).outage).toBe(true);
    const loaded = reduceRTDBResumeLifecycle(waiting, { type: "snapshot-received" });
    expect(reduceRTDBResumeLifecycle(loaded, { type: "first-load-timed-out" })).toBe(loaded);
  });

  it("starts one reconnect generation and suppresses duplicates", () => {
    const requested = reduceRTDBResumeLifecycle(
      initialRTDBResumeLifecycle,
      { type: "reconnect-requested" },
    );
    const duplicate = reduceRTDBResumeLifecycle(requested, {
      type: "reconnect-requested",
    });

    expect(requested.resumeGeneration).toBe(1);
    expect(duplicate).toBe(requested);
  });

  it("does not accept a cached snapshot while disconnected", () => {
    const result = reduceRTDBResumeLifecycle(
      initialRTDBResumeLifecycle,
      { type: "snapshot-received" },
    );

    expect(result.awaitingSnapshot).toBe(true);
  });

  it("clears reconnecting only after connection and snapshot", () => {
    const connected = reduceRTDBResumeLifecycle(
      initialRTDBResumeLifecycle,
      { type: "connection", connected: true },
    );
    const ready = reduceRTDBResumeLifecycle(connected, {
      type: "snapshot-received",
    });

    expect(connected.awaitingSnapshot).toBe(true);
    expect(ready.awaitingSnapshot).toBe(false);
    expect(ready.connectionGeneration).toBe(1);
  });

  // NEW-6, 14 Dec 2026 ride: a reopened socket is a reconnect, not an outage, for
  // FIRST_LOAD_GRACE_MS after the passenger can see it.
  describe("reconnect grace", () => {
    const live = reduceRTDBResumeLifecycle(
      reduceRTDBResumeLifecycle(initialRTDBResumeLifecycle, { type: "connection", connected: true }),
      { type: "snapshot-received" },
    );
    const drop = (state = live, extra: { visible?: boolean; browserOnline?: boolean } = {}) =>
      reduceRTDBResumeLifecycle(state, { type: "connection", connected: false, outage: true, visible: true, browserOnline: true, ...extra });

    it("starts at a visible drop after a first connection and ends at the next snapshot", () => {
      const dropped = drop();
      expect(dropped.reconnectGrace).toBe("running");
      const back = reduceRTDBResumeLifecycle(dropped, { type: "connection", connected: true });
      expect(back.reconnectGrace).toBe("running");
      expect(reduceRTDBResumeLifecycle(back, { type: "snapshot-received" }).reconnectGrace).toBe("none");
    });

    it("waits for the page to be visible when the socket drops while hidden", () => {
      const hidden = drop(live, { visible: false });
      expect(hidden.reconnectGrace).toBe("pending");
      const shown = reduceRTDBResumeLifecycle(hidden, { type: "page-visible" });
      expect(shown.reconnectGrace).toBe("running");
      expect(shown.graceEpisode).toBe(hidden.graceEpisode + 1);
      // A forced reconnect on return starts it too, once.
      expect(reduceRTDBResumeLifecycle(hidden, { type: "reconnect-requested" }).reconnectGrace).toBe("running");
    });

    it("runs once per outage: flapping connections neither restart nor extend it", () => {
      const running = drop();
      const ended = reduceRTDBResumeLifecycle(running, { type: "reconnect-grace-ended", episode: running.graceEpisode });
      expect(ended.reconnectGrace).toBe("spent");
      let flapped = ended;
      for (let flap = 0; flap < 3; flap++) {
        flapped = reduceRTDBResumeLifecycle(flapped, { type: "connection", connected: true });
        flapped = drop(flapped);
        flapped = reduceRTDBResumeLifecycle(flapped, { type: "page-visible" });
        flapped = reduceRTDBResumeLifecycle(flapped, { type: "reconnect-requested" });
        flapped = reduceRTDBResumeLifecycle(flapped, { type: "reconnect-cooldown-ended" });
      }
      expect(flapped.reconnectGrace).toBe("spent");
      expect(flapped.graceEpisode).toBe(running.graceEpisode);
    });

    it("ignores the end of an earlier episode's grace", () => {
      const first = drop();
      const second = drop(reduceRTDBResumeLifecycle(reduceRTDBResumeLifecycle(first, { type: "connection", connected: true }), { type: "snapshot-received" }));
      expect(reduceRTDBResumeLifecycle(second, { type: "reconnect-grace-ended", episode: first.graceEpisode }).reconnectGrace).toBe("running");
    });

    it("gives no grace to a browser that is offline, and ends a running one when it goes offline", () => {
      expect(drop(live, { browserOnline: false }).reconnectGrace).toBe("spent");
      expect(drop(drop(), { browserOnline: false }).reconnectGrace).toBe("spent");
    });

    it("leaves the first load to the first-load grace", () => {
      const initialFalse = reduceRTDBResumeLifecycle(initialRTDBResumeLifecycle, { type: "connection", connected: false, visible: true, browserOnline: true });
      expect(initialFalse.reconnectGrace).toBe("none");
      expect(reduceRTDBResumeLifecycle(initialRTDBResumeLifecycle, { type: "connection", connected: false, outage: true, visible: true, browserOnline: true }).reconnectGrace).toBe("none");
    });
  });

  it("returns to reconnecting when RTDB disconnects", () => {
    const ready = {
      ...initialRTDBResumeLifecycle,
      connected: true,
      awaitingSnapshot: false,
    };
    const disconnected = reduceRTDBResumeLifecycle(ready, {
      type: "connection",
      connected: false,
    });

    expect(disconnected).toMatchObject({
      connected: false,
      awaitingSnapshot: true,
    });
  });
});
