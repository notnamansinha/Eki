// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUS_RADIUS_M, MAX_PROXIMITY_ATTEMPTS, RETRY_INTERVAL_MS, distanceWithAllowance, isBoardingInRange, roundedBusDistanceM, useBoardingProximity,
} from "./boardingProximity";

// 0.001 degrees of latitude is about 111 m.
const stop = { lat: 23, lng: 72 };
const metresNorth = (m: number) => ({ lat: 23 + m / 111_195, lng: 72 });

describe("boarding proximity", () => {
  it("is in range with the passenger at the stop and the bus beside them", () => {
    expect(isBoardingInRange({ ...metresNorth(20), accuracy: 10 }, metresNorth(80), stop)).toBe(true);
  });

  it("is not in range when the bus is farther than the boarding radius", () => {
    expect(isBoardingInRange({ ...metresNorth(0), accuracy: 5 }, metresNorth(BUS_RADIUS_M + 60), stop)).toBe(false);
  });

  it("is not in range when the passenger is away from their boarding stop", () => {
    const far = metresNorth(600);
    expect(isBoardingInRange({ ...far, accuracy: 5 }, far, stop)).toBe(false);
  });

  it("is not in range without a fix, a bus position or a stop", () => {
    expect(isBoardingInRange(undefined, stop, stop)).toBe(false);
    expect(isBoardingInRange({ ...stop, accuracy: 5 }, undefined, stop)).toBe(false);
    expect(isBoardingInRange({ ...stop, accuracy: 5 }, stop, undefined)).toBe(false);
  });

  it("forgives at most 50 m of reported accuracy", () => {
    const raw = distanceWithAllowance(stop, metresNorth(400), 0);
    expect(distanceWithAllowance(stop, metresNorth(400), 30)).toBeCloseTo(raw - 30, 0);
    expect(distanceWithAllowance(stop, metresNorth(400), 900)).toBeCloseTo(raw - 50, 0);
    expect(distanceWithAllowance(stop, stop, 30)).toBe(0);
  });
});

describe("distance to the bus", () => {
  it("rounds to 10 m and is undefined without a fix or a bus", () => {
    expect(roundedBusDistanceM(stop, metresNorth(1234))).toBe(1230);
    expect(roundedBusDistanceM(undefined, stop)).toBeUndefined();
    expect(roundedBusDistanceM(stop, undefined)).toBeUndefined();
  });
});

describe("boarding proximity hook", () => {
  let deliver: (lat: number, lng: number, accuracy: number) => void;
  let fail: (code: number) => void;
  const clearWatch = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    clearWatch.mockClear();
    vi.stubGlobal("navigator", {
      geolocation: {
        watchPosition: (success: (p: unknown) => void, failure: (e: { code: number }) => void) => {
          fail = code => failure({ code });
          deliver = (latitude, longitude, accuracy) => success({ coords: { latitude, longitude, accuracy } });
          return 7;
        },
        clearWatch,
      },
    });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("attempts at once, then on an interval, and stops at the cap", async () => {
    const { result } = renderHook(() => useBoardingProximity(true, metresNorth(40), stop));
    expect(result.current).toMatchObject({ inRange: false, attempt: 0, distanceM: undefined, denied: false });
    act(() => deliver(stop.lat, stop.lng, 10));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toMatchObject({ inRange: true, attempt: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS); });
    expect(result.current.attempt).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 20); });
    expect(result.current.attempt).toBe(MAX_PROXIMITY_ATTEMPTS);
  });

  // Review of #668: the cap was for one stop of one ride, not for good.
  it("counts again from the first attempt for another boarding stop or ride", async () => {
    const { result, rerender } = renderHook(({ key }) => useBoardingProximity(true, metresNorth(40), stop, key),
      { initialProps: { key: "ride-1|alpha" } });
    act(() => deliver(stop.lat, stop.lng, 10));
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 20); });
    expect(result.current.attempt).toBe(MAX_PROXIMITY_ATTEMPTS);
    rerender({ key: "ride-1|beta" });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.attempt).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 20); });
    rerender({ key: "ride-2|beta" });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.attempt).toBe(1);
  });

  it("continues the count an earlier mount reached instead of starting again", async () => {
    const { result } = renderHook(() => useBoardingProximity(true, metresNorth(40), stop, "ride-1|alpha", 3));
    act(() => deliver(stop.lat, stop.lng, 10));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current).toMatchObject({ inRange: true, attempt: 3 });
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS); });
    expect(result.current.attempt).toBe(4);
  });

  it("makes no attempt while the bus is out of range", async () => {
    const { result } = renderHook(() => useBoardingProximity(true, metresNorth(900), stop));
    act(() => deliver(stop.lat, stop.lng, 10));
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS * 3); });
    expect(result.current).toMatchObject({ inRange: false, attempt: 0 });
  });

  it("reports the distance to the bus, and that location is denied", () => {
    const { result } = renderHook(() => useBoardingProximity(true, metresNorth(400), stop));
    act(() => deliver(stop.lat, stop.lng, 10));
    expect(result.current.distanceM).toBe(400);
    act(() => fail(1));
    expect(result.current).toMatchObject({ distanceM: undefined, denied: true });
    act(() => fail(2));
    expect(result.current.denied).toBe(false);
  });

  it("does not watch the device while disabled, and stops watching when disabled", () => {
    const watch = vi.spyOn(navigator.geolocation, "watchPosition");
    const { rerender } = renderHook(({ on }) => useBoardingProximity(on, stop, stop), { initialProps: { on: false } });
    expect(watch).not.toHaveBeenCalled();
    rerender({ on: true });
    expect(watch).toHaveBeenCalledTimes(1);
    rerender({ on: false });
    expect(clearWatch).toHaveBeenCalledWith(7);
  });
});
