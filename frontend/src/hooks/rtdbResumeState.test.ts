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
