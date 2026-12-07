import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeRouteGeometry,
  LIVE_REROUTE_TIMEOUT_MS,
  ROUTE_GEOMETRY_TIMEOUT_MS,
} from "./googleMaps";

const validRouteResponse = {
  routes: [
    {
      polyline: { encodedPolyline: "abc123" },
      distanceMeters: 1234,
      duration: "123s",
    },
  ],
};

function fetchResponse(body: unknown) {
  return { ok: true, json: async () => body } as Response;
}

describe("computeRouteGeometry", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_MAPS_API_KEY", "test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("aborts the upstream request when it exceeds the timeout", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, options: RequestInit) => {
        capturedSignal = options.signal;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        });
      }),
    );

    const pending = computeRouteGeometry(
      { lat: 23, lng: 72 },
      { lat: 23.1, lng: 72.1 },
    );
    // Register the rejection handler before firing the abort so the mock's
    // rejection is never momentarily unhandled.
    const aborted = expect(pending).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(ROUTE_GEOMETRY_TIMEOUT_MS);
    await aborted;
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("returns the geometry when the upstream responds in time", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => fetchResponse(validRouteResponse)));

    const result = await computeRouteGeometry(
      { lat: 23, lng: 72 },
      { lat: 23.1, lng: 72.1 },
    );

    expect(result).toEqual({
      encodedPolyline: "abc123",
      distanceMeters: 1234,
      duration: "123s",
      polylineQuality: "HIGH_QUALITY",
    });
    const [, request] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(request?.body as string)).toMatchObject({
      routingPreference: "TRAFFIC_AWARE_OPTIMAL",
      polylineQuality: "HIGH_QUALITY",
      polylineEncoding: "ENCODED_POLYLINE",
    });
  });

  it("sends the bus heading only on the origin so a reroute does not start with a U-turn", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => fetchResponse(validRouteResponse)));
    const body = (call: number) => JSON.parse(vi.mocked(fetch).mock.calls[call][1]?.body as string);

    await computeRouteGeometry({ lat: 23, lng: 72 }, { lat: 23.1, lng: 72.1 }, [{ lat: 23.05, lng: 72.05 }], { originHeading: 459.6 });
    expect(body(0).origin.location).toEqual({ latLng: { latitude: 23, longitude: 72 }, heading: 100 });
    expect(body(0).intermediates[0].location).not.toHaveProperty("heading");
    expect(body(0).destination.location).not.toHaveProperty("heading");

    for (const originHeading of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      await computeRouteGeometry({ lat: 23, lng: 72 }, { lat: 23.1, lng: 72.1 }, [], { originHeading });
    }
    for (const call of [1, 2, 3]) expect(body(call).origin.location).not.toHaveProperty("heading");
  });

  it("applies the origin heading only to the first chunk of a long itinerary", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => fetchResponse(validRouteResponse)));
    const stops = Array.from({ length: 30 }, (_, index) => ({ lat: 23 + index / 1000, lng: 72 }));
    await computeRouteGeometry({ lat: 22.99, lng: 72 }, { lat: 23.1, lng: 72 }, stops, { originHeading: 10 }).catch(() => undefined);
    const origins = vi.mocked(fetch).mock.calls.map(([, request]) => JSON.parse(request?.body as string).origin.location);
    expect(origins.length).toBeGreaterThan(1);
    expect(origins.filter(location => "heading" in location)).toEqual([{ latLng: { latitude: 22.99, longitude: 72 }, heading: 10 }]);
  });

  it("reports every Google Routes request it sends, one per chunk of a long itinerary", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => fetchResponse({ routes: [{
      polyline: { encodedPolyline: "_p~iF~ps|U_ulLnnqC" }, distanceMeters: 10, duration: "1s" }] })));
    const stops = (count: number) => Array.from({ length: count }, (_, index) => ({ lat: 23 + index / 1000, lng: 72 }));
    const onRequest = vi.fn();
    await computeRouteGeometry({ lat: 22.99, lng: 72 }, { lat: 23.1, lng: 72 }, stops(25), { onRequest });
    expect(onRequest.mock.calls).toEqual([["success"]]);
    onRequest.mockClear();
    await computeRouteGeometry({ lat: 22.99, lng: 72 }, { lat: 23.1, lng: 72 }, stops(26), { onRequest });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(3);
    expect(onRequest.mock.calls).toEqual([["success"], ["success"]]);
  });

  it("reports a failed chunk as a failure and the sent one as a success", async () => {
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++call === 2
      ? { ok: false, status: 500, json: async () => ({}) } as Response
      : fetchResponse(validRouteResponse))));
    const onRequest = vi.fn();
    const stops = Array.from({ length: 40 }, (_, index) => ({ lat: 23 + index / 1000, lng: 72 }));
    await expect(computeRouteGeometry({ lat: 22.99, lng: 72 }, { lat: 23.1, lng: 72 }, stops, { onRequest }))
      .rejects.toThrow("HTTP 500");
    expect(onRequest.mock.calls.map(([outcome]) => outcome).sort()).toEqual(["failure", "success"]);
  });

  it("reports nothing when no request is sent", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const onRequest = vi.fn();
    await expect(computeRouteGeometry({ lat: Number.NaN, lng: 72 }, { lat: 23, lng: 72 }, [], { onRequest })).rejects.toThrow(RangeError);
    vi.stubEnv("GOOGLE_MAPS_API_KEY", "");
    await expect(computeRouteGeometry({ lat: 23, lng: 72 }, { lat: 23.1, lng: 72 }, [], { onRequest })).rejects.toThrow("GOOGLE_MAPS_API_KEY");
    expect(request).not.toHaveBeenCalled();
    expect(onRequest).not.toHaveBeenCalled();
  });

  it("rejects invalid coordinates before calling Google", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(computeRouteGeometry(
      { lat: Number.NaN, lng: 72 }, { lat: 23, lng: 72 },
    )).rejects.toThrow(RangeError);
    await expect(computeRouteGeometry(
      { lat: 23, lng: 72 }, { lat: 23, lng: 72 }, [{ lat: 91, lng: 1 }],
    )).rejects.toThrow(RangeError);
    expect(request).not.toHaveBeenCalled();
  });
  it("reports provider fallback instead of claiming the requested traffic mode was used", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => fetchResponse({ ...validRouteResponse,
      fallbackInfo: { routingMode: "FALLBACK_TRAFFIC_UNAWARE", reason: "SERVER_ERROR" } })));
    expect(await computeRouteGeometry({ lat: 23, lng: 72 }, { lat: 23.1, lng: 72.1 }))
      .toMatchObject({ trafficFallback: true });
    const [, request] = vi.mocked(fetch).mock.calls[0];
    expect(new Headers(request?.headers).get("X-Goog-FieldMask")).toContain("fallbackInfo");
  });

  it("preserves upstream HTTP status when its error body is not JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false, status: 503, json: async () => { throw new SyntaxError("not JSON"); },
    })));
    await expect(computeRouteGeometry(
      { lat: 23, lng: 72 }, { lat: 23.1, lng: 72.1 },
    )).rejects.toThrow("Google Routes request failed (HTTP 503).");
  });

  it("clears the timeout after a successful response", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => fetchResponse(validRouteResponse)));

    await computeRouteGeometry(
      { lat: 23, lng: 72 },
      { lat: 23.1, lng: 72.1 },
    );

    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the bounded live-reroute policy without changing the admin default", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, options: RequestInit) => {
        capturedSignal = options.signal;
        expect(JSON.parse(options.body as string).routingPreference)
          .toBe("TRAFFIC_AWARE");
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        });
      }),
    );

    const pending = computeRouteGeometry(
      { lat: 23, lng: 72 },
      { lat: 23.1, lng: 72.1 },
      [],
      {
        routingPreference: "TRAFFIC_AWARE",
        timeoutMs: LIVE_REROUTE_TIMEOUT_MS,
      },
    );
    const aborted = expect(pending).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(LIVE_REROUTE_TIMEOUT_MS);
    await aborted;
    expect(capturedSignal?.aborted).toBe(true);
  });
});
