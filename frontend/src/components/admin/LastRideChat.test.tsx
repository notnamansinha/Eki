// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatServiceDate, formatServiceTime } from "@/lib/serviceTime";
import LastRideChat from "./LastRideChat";

type Result = { data: unknown[]; loading: boolean; error: string | null; retry: () => void };
const mocks = vi.hoisted(() => ({ results: {} as Record<string, unknown>, queries: [] as [string, unknown][] }));
vi.mock("@/hooks/useCollection", () => ({ useCollection: (path: string, options: unknown): Result => {
  mocks.queries.push([path, options]);
  return { data: [], loading: false, error: null, retry: vi.fn(), ...(mocks.results[path] as Partial<Result> | undefined) };
} }));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: ({ sessionId, busName }: { sessionId: string; busName?: string }) => <p>Live chat {sessionId} of {busName}</p> }));
const at = Date.UTC(2026, 11, 24, 12, 32); // 24 Dec 2026, 18:02 in India
const ride = (id: string, more: object = {}) => ({ id, busId: "Bus01", routeId: "route_02", status: "completed", armedAt: at, startTime: at, ...more });
const show = (onClose = vi.fn(), rideStarting = false) => {
  render(<LastRideChat rideStarting={rideStarting} busId="Bus01" busName="AU (Bus01)" routes={[{ id: "route_02", name: "Campus to Vaishnodevi" }]} currentUserId="qa-admin" onClose={onClose} />);
  return onClose;
};
beforeEach(() => { mocks.results = {}; mocks.queries = []; });
afterEach(() => { cleanup(); });

describe("chat of a bus with no passenger ride running", () => {
  it("says that no ride is running, and shows the bus's last ride and its messages read-only", () => {
    mocks.results["ride_sessions"] = { data: [ride("other", { busId: "Bus02" }), ride("evening"), ride("older", { armedAt: at - 86_400_000 })] };
    mocks.results["ride_sessions/evening/messages"] = { data: [{ id: "m1", text: "Is the bus late?", senderName: "Rider", from: "passenger", timestamp: at }] };
    show();
    expect(screen.getByRole("dialog", { name: "Chat of AU (Bus01)" })).toBeTruthy();
    expect(screen.getByText("No ride is running on this bus. This chat connects by itself when its next ride starts.")).toBeTruthy();
    expect(screen.getByText(`Last ride: Campus to Vaishnodevi, ${formatServiceDate(at)}, ${formatServiceTime(at)}`)).toBeTruthy();
    expect(screen.getByText("Is the bus late?")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(mocks.queries.some(([path]) => path === "ride_sessions/older/messages" || path === "ride_sessions/other/messages")).toBe(false);
  });
  it("reads only the 25 newest rides, in the order History uses", () => {
    show();
    expect(mocks.queries[0]).toEqual(["ride_sessions", { maxResults: 25, orderByField: "armedAt", orderByDirection: "desc" }]);
  });
  // The return to the first stop is a ride of its own that nobody can board (#662).
  it("skips an admin-only return, so the passengers' messages stay in view after the evening ride", () => {
    mocks.results["ride_sessions"] = { data: [ride("return", { status: "active", adminOnlyReturn: true }), ride("evening")] };
    mocks.results["ride_sessions/evening/messages"] = { data: [{ id: "m1", text: "Thank you", from: "passenger", timestamp: at }] };
    show();
    expect(screen.getByText("Thank you")).toBeTruthy();
  });
  it("skips rides that never opened to passengers", () => {
    mocks.results["ride_sessions"] = { data: [ride("setup", { status: "pending" }), ride("broken", { status: "failed" }), ride("evening")] };
    show();
    expect(mocks.queries.some(([path]) => path === "ride_sessions/evening/messages")).toBe(true);
    expect(mocks.queries.some(([path]) => path === "ride_sessions/setup/messages" || path === "ride_sessions/broken/messages")).toBe(false);
  });
  // An idling bus arms a ride that the next route window ends unused (#818).
  it("skips a ride that ended before it departed with nobody on board, but keeps one that passengers had joined", () => {
    mocks.results["ride_sessions"] = { data: [
      ride("idle", { status: "interrupted", startTime: null, passengers: {} }),
      ride("boarded", { status: "interrupted", startTime: null, passengers: { rider: { userId: "rider" } } }),
      ride("evening"),
    ] };
    show();
    expect(mocks.queries.some(([path]) => path === "ride_sessions/boarded/messages")).toBe(true);
    expect(mocks.queries.some(([path]) => path === "ride_sessions/idle/messages" || path === "ride_sessions/evening/messages")).toBe(false);
  });
  it("says that chat opens once the direction is known while a ride is starting", () => {
    mocks.results["ride_sessions"] = { data: [ride("starting", { status: "pending", startTime: null }), ride("evening")] };
    show(vi.fn(), true);
    expect(screen.getByText("A ride is starting on this bus. This chat connects by itself once the bus's direction is known.")).toBeTruthy();
    expect(screen.queryByText(/No ride is running/)).toBeNull();
    expect(mocks.queries.some(([path]) => path === "ride_sessions/evening/messages")).toBe(true);
  });
  it.each(["armed", "active"])("opens the live chat when the newest ride is still %s but its live record is missing", (status) => {
    mocks.results["ride_sessions"] = { data: [ride("running", { status })] };
    show();
    expect(screen.getByText("Live chat running of AU (Bus01)")).toBeTruthy();
    expect(screen.queryByText(/No ride is running/)).toBeNull();
  });
  it("points to History when the bus has no recent ride", () => {
    mocks.results["ride_sessions"] = { data: [ride("other", { busId: "Bus02" })] };
    show();
    expect(screen.getByText("No recent ride to show. Older chats are in History.")).toBeTruthy();
  });
  it("does not call a ride missing while rides load, and offers a retry when they cannot be read", async () => {
    mocks.results["ride_sessions"] = { loading: true };
    show();
    expect(screen.getByText("Loading the last ride…")).toBeTruthy();
    expect(screen.queryByText(/No recent ride/)).toBeNull();
    cleanup();
    const retry = vi.fn();
    mocks.results["ride_sessions"] = { error: "denied", retry };
    show();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.queryByText(/No recent ride/)).toBeNull();
  });
  it("closes with its button and with Escape", async () => {
    const user = userEvent.setup();
    const onClose = show();
    await user.click(screen.getByRole("button", { name: "Close chat" }));
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
  });
  it("shows a ride whose route was deleted by its route ID", () => {
    mocks.results["ride_sessions"] = { data: [ride("evening", { routeId: "route_gone" })] };
    show();
    expect(screen.getByText(/Last ride: route_gone, /)).toBeTruthy();
  });
});
