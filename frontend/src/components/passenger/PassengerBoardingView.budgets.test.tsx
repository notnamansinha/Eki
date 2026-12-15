// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PassengerBoardingView, { TRIP_DOCK_DELAY_MS } from "./PassengerBoardingView";
import type { RouteData } from "@/hooks/useRoutes";
import { beginAuthVerification } from "@/lib/authState";

const sdk = vi.hoisted(() => ({ token: vi.fn(), auth: { currentUser: null as null | { uid: string; getIdToken: () => Promise<string> } } }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: sdk.auth }));
const route: RouteData = { id: "qa-route", name: "QA route", color: "#3B82F6", waypoints: [], stops: [
  { id: "alpha", name: "Alpha", shortName: "A", lat: 23, lng: 72 },
  { id: "beta", name: "Beta", shortName: "B", lat: 23.01, lng: 72.01 },
  { id: "gamma", name: "Gamma", shortName: "C", lat: 23.02, lng: 72.02 },
] };
// Preparation is the sign-in token alone: the passenger's location is never asked for.
let gps: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers(); sdk.token.mockReset().mockResolvedValue("test-token");
  sdk.auth.currentUser = { uid: "qa-passenger", getIdToken: sdk.token };
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
  gps = vi.fn();
  Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition: gps, watchPosition: gps, clearWatch: vi.fn() } });
});
afterEach(() => {
  const located = gps.mock.calls.length;
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  expect(located).toBe(0);
});
async function flush() { await act(async () => { await Promise.resolve(); }); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
/** A token request the test settles itself. */
function heldToken() {
  const held: { resolve: (token: string) => void; reject: (error: Error) => void } = { resolve: () => {}, reject: () => {} };
  sdk.token.mockImplementationOnce(() => new Promise<string>((resolve, reject) => { held.resolve = resolve; held.reject = reject; }));
  return held;
}
const value = (name: string) => (document.querySelector(`input[name="${name}"]`) as HTMLInputElement).value;
/** From → To through the picker; the bar then docks into the drawer. */
function chooseStops(from: string, to: string) {
  fireEvent.click(screen.getByRole("combobox", { name: "Boarding stop" }));
  fireEvent.click(screen.getByRole("option", { name: from }));
  fireEvent.click(screen.getByRole("option", { name: to }));
  act(() => { vi.advanceTimersByTime(TRIP_DOCK_DELAY_MS); });
}
function changeDestination(to: string) {
  fireEvent.click(screen.getByRole("button", { name: "Show trip" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Destination station" }));
  fireEvent.click(screen.getByRole("option", { name: to }));
  act(() => { vi.advanceTimersByTime(TRIP_DOCK_DELAY_MS); });
}
const approaching = { context: "s", minutes: { alpha: 2, beta: 6 }, nextStopIndex: 0 };
const atAlpha = { context: "s", minutes: { beta: 3 }, nextStopIndex: 1, atStopIndex: 0 };
function prepare() {
  const joined = vi.fn();
  const props = { sessionId: "qa-session", route, tripState: "in_service" as const, onJoined: joined };
  const view = render(<PassengerBoardingView {...props} stopEstimates={approaching} />);
  chooseStops("Alpha", "Beta");
  /** The bus reaches Alpha on `sessionId`; there is no Board button, so this boards. */
  const board = async (sessionId = "qa-session") => {
    await act(async () => { view.rerender(<PassengerBoardingView {...props} sessionId={sessionId} stopEstimates={atAlpha} />); });
  };
  return { ...view, joined, board };
}
function delayedFetch(ms: number) {
  const fetchMock = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(new Response('{"joined":true}')), ms);
    const abort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
    if (options.signal?.aborted) abort(); else options.signal?.addEventListener("abort", abort, { once: true });
  }));
  vi.stubGlobal("fetch", fetchMock); return fetchMock;
}

describe("boarding preparation and API budgets", () => {
  it("synchronizes changed destination props while preserving the boarding draft and local edits", () => {
    const view = prepare();
    const props = { sessionId: "qa-session", route, tripState: "in_service" as const, destinationStopId: "gamma" };
    view.rerender(<PassengerBoardingView {...props} />);
    expect(value("destination-station")).toBe("gamma");
    expect(value("boarding-stop")).toBe("alpha");
    expect(screen.queryByLabelText("Boarding code")).toBeNull();
    changeDestination("Beta");
    view.rerender(<PassengerBoardingView {...props} />);
    expect(value("destination-station")).toBe("beta");
    view.rerender(<PassengerBoardingView {...props} destinationStopId="" />);
    expect(value("destination-station")).toBe("");
  });

  it("sends the join at once when the bus reaches the stop, with only the trip in it", async () => {
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board();
    expect(screen.getByText("The bus has reached your stop. Marking you on board…")).toBeTruthy();
    await flush(); expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({ boardingStopId: "alpha", alightingStopId: "beta" });
    await advance(1);
    expect(view.joined).toHaveBeenCalledOnce(); expect(screen.queryByRole("alert")).toBeNull();
  });

  it("starts the ten-second API timeout only after token preparation", async () => {
    sdk.token.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve("test-token"), 9_000)));
    const fetchMock = delayedFetch(20_000); const view = prepare(); await view.board();
    await advance(9_000); expect(fetchMock).toHaveBeenCalledOnce();
    await advance(9_999); expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(false);
    await advance(1); expect(screen.getByRole("alert").textContent).toContain("boarding request timed out");
    expect(view.joined).not.toHaveBeenCalled();
  });

  it("does not start a request when the token arrives after unmount", async () => {
    const token = heldToken();
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board(); view.unmount();
    act(() => token.resolve("test-token")); await flush();
    expect(fetchMock).not.toHaveBeenCalled(); expect(view.joined).not.toHaveBeenCalled();
  });

  it("fences a former session's preparation and lets the new session board", async () => {
    const token = heldToken();
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board();
    view.rerender(<PassengerBoardingView sessionId="qa-next-session" route={route} tripState="in_service" onJoined={view.joined} />);
    act(() => token.resolve("test-token")); await flush(); expect(fetchMock).not.toHaveBeenCalled();
    await view.board("qa-next-session"); await flush(); await advance(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/qa-next-session/join"); expect(view.joined).toHaveBeenCalledOnce();
  });

  it("ignores an old HTTP acknowledgement after the session changes", async () => {
    let acknowledge: (response: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { acknowledge = resolve; })));
    const view = prepare(); await view.board(); await flush();
    view.rerender(<PassengerBoardingView sessionId="qa-next-session" route={route} tripState="in_service" onJoined={view.joined} />);
    await act(async () => acknowledge(new Response('{"joined":true}')));
    expect(view.joined).not.toHaveBeenCalled(); expect(screen.queryByText("On board")).toBeNull();
  });

  it("sends the trip once while the bus waits at the stop", async () => {
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board(); await view.board(); await view.board();
    await flush(); await advance(1);
    expect(sdk.token).toHaveBeenCalledOnce(); expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("bounds token preparation separately and never spends the network budget", async () => {
    sdk.token.mockImplementation(() => new Promise(() => {}));
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board();
    await advance(10_000); expect(screen.getByRole("alert").textContent).toContain("Sign-in verification timed out");
    expect(fetchMock).not.toHaveBeenCalled(); expect(view.joined).not.toHaveBeenCalled();
  });

  it("leaves the network budget intact when token acquisition takes nine seconds", async () => {
    sdk.token.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve("test-token"), 9_000)));
    const fetchMock = delayedFetch(9_000); const view = prepare(); await view.board();
    await advance(9_000); expect(fetchMock).toHaveBeenCalledOnce(); await advance(9_000);
    expect(view.joined).toHaveBeenCalledOnce();
  });

  it("sends an on-board passenger's stop change, and boards again in a different session", async () => {
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board(); await flush(); await advance(1);
    // On board, a changed destination is sent by itself.
    changeDestination("Gamma");
    await flush(); await advance(1);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ boardingStopId: "alpha", alightingStopId: "gamma" });
    view.rerender(<PassengerBoardingView sessionId="qa-next-session" route={route} tripState="in_service" onJoined={view.joined} />);
    await view.board("qa-next-session"); await flush(); await advance(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toContain("/qa-next-session/join");
  });

  it.each(["principal", "verification"])("fences preparation when the same UID changes %s", async change => {
    const token = heldToken();
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board();
    if (change === "principal") sdk.auth.currentUser = { uid: "qa-passenger", getIdToken: sdk.token };
    else beginAuthVerification();
    act(() => token.resolve("test-token")); await flush();
    expect(fetchMock).not.toHaveBeenCalled(); expect(view.joined).not.toHaveBeenCalled();
  });

  it.each(["principal", "verification"])("fences an HTTP acknowledgement when the same UID changes %s", async change => {
    let acknowledge: (response: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { acknowledge = resolve; })));
    const view = prepare(); await view.board(); await flush();
    if (change === "principal") sdk.auth.currentUser = { uid: "qa-passenger", getIdToken: sdk.token };
    else beginAuthVerification();
    await act(async () => acknowledge(new Response('{"joined":true}')));
    expect(view.joined).not.toHaveBeenCalled(); expect(screen.queryByText("On board")).toBeNull();
  });

  it("ignores late preparation failures after a session change", async () => {
    const token = heldToken();
    const fetchMock = delayedFetch(1); const view = prepare(); await view.board();
    view.rerender(<PassengerBoardingView sessionId="qa-next-session" route={route} tripState="in_service" onJoined={view.joined} />);
    act(() => token.reject(new Error("old token failed")));
    await flush(); expect(screen.queryByRole("alert")).toBeNull(); expect(fetchMock).not.toHaveBeenCalled();
    await view.board("qa-next-session"); await flush(); await advance(1); expect(view.joined).toHaveBeenCalledOnce();
  });
});
