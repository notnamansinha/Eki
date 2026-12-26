// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import RideHistoryPanel from "./RideHistoryPanel";
// The panel reads NEXT_PUBLIC_SERVICE_TIME_ZONE once, when it loads, so pin the zone these dates assume before the import runs.
vi.hoisted(() => { process.env.NEXT_PUBLIC_SERVICE_TIME_ZONE = "Asia/Kolkata"; });
const state = vi.hoisted(() => ({ sessions: [{ id: "qa-session", busId: "qa-bus", driverId: "qa-driver", routeId: "qa-route", status: "completed", interruptionReason: undefined as string | undefined, armedAt: 1_750_000_000_000, startTime: 1_750_000_001_000, endTime: 1_750_000_600_000, passengers: [] as {userId: string; userName: string; boardingStopId: string; alightingStopId: string | null; joinedAt: number}[], stopsReached: [] }], error: null as string | null, pendingLimit: null as number | null, rideLimits: [] as number[], retry: vi.fn() }));
vi.mock("@/hooks/useCollection", () => ({ useCollection: (path: string, options: { maxResults: number }) => { if (path === "ride_sessions") state.rideLimits.push(options.maxResults); return { data: path.endsWith("/archivedMessages") ? [{ id: "archived", senderName: "QA Passenger", text: "Chat retained after live clear", timestamp: 1_750_000_009_000 }] : path.endsWith("/messages") ? [{ id: "kept-message", senderName: "QA Passenger", text: "Stored ride chat", timestamp: 1_750_000_010_000 }] : options.maxResults === state.pendingLimit ? [] : state.sessions.slice(0, options.maxResults), loading: !path.includes("/") && options.maxResults === state.pendingLimit, error: state.error, retry: state.retry }; } }));
// Stable data arrays, as useCollection keeps between snapshots, so unchanged rides are not re-rendered on every parent render.
vi.mock("@/hooks/useBuses", () => { const result = { buses: [{ id: "qa-bus", name: "QA Bus" }], loading: false }; return { useBuses: () => result }; });
vi.mock("@/hooks/useDrivers", () => { const result = { drivers: [{ id: "qa-driver", name: "QA Driver" }], loading: false }; return { useDrivers: () => result }; });
vi.mock("@/hooks/useRoutes", () => { const result = { routes: [{ id: "qa-route", name: "QA route", stops: [{ id: "origin", name: "Origin" }, { id: "destination", name: "Destination" }] }], loading: false }; return { useRoutes: () => result }; });
vi.mock("@/lib/firebaseAuth", () => ({ auth: { currentUser: { getIdToken: async () => "test-token" } } }));
beforeEach(() => { state.pendingLimit = null; state.rideLimits = []; state.sessions[0].status = "completed"; state.sessions[0].interruptionReason = undefined; state.sessions[0].passengers = []; state.error = null; state.retry.mockClear(); vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
async function openConfirmation() {
  const user = userEvent.setup(); render(<RideHistoryPanel />);
  await user.click(screen.getByRole("button", { expanded: false }));
  await user.click(screen.getByRole("button", { name: "Delete ride history" }));
  return user;
}
describe("ride-history controls", () => {
  const serviceDate = (at: number) => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(new Date(at));
  it("dates the end of an overnight ride so it cannot read as ending before it started", () => {
    const session = state.sessions[0] as Record<string, unknown>;
    const original = { startTime: session.startTime, endTime: session.endTime };
    // 18:27:31 IST on 15 Jun 2025, last recorded 15:32:16 IST the next day.
    const start = Date.UTC(2025, 5, 15, 12, 57, 31), end = Date.UTC(2025, 5, 16, 10, 2, 16);
    Object.assign(session, { status: "interrupted", startTime: start, endTime: end });
    try {
      render(<RideHistoryPanel />);
      const row = screen.getByRole("button", { expanded: false });
      const lastRecorded = within(row).getByText("Last recorded").parentElement!;
      expect(lastRecorded.textContent).toContain(serviceDate(end));
      expect(within(row).getByText("Started").parentElement!.textContent).not.toContain(serviceDate(start));
    } finally { Object.assign(session, original); }
  });
  it.each([
    // 23:59 IST to 00:01 IST the next day: two minutes, two service days.
    ["crosses midnight in the service time zone", Date.UTC(2025, 5, 15, 18, 29), Date.UTC(2025, 5, 15, 18, 31), true],
    // 00:01 to 23:59 IST on one day, which spans two UTC dates.
    ["stays within one service day across a UTC date change", Date.UTC(2025, 5, 14, 18, 31), Date.UTC(2025, 5, 15, 18, 29), false],
  ])("dates the end only when the ride %s", (_label, start, end, dated) => {
    const session = state.sessions[0] as Record<string, unknown>;
    const original = { startTime: session.startTime, endTime: session.endTime };
    Object.assign(session, { startTime: start, endTime: end });
    try {
      render(<RideHistoryPanel />);
      const ended = within(screen.getByRole("button", { expanded: false })).getByText("Ended").parentElement!;
      expect(ended.textContent!.includes(serviceDate(end))).toBe(dated);
    } finally { Object.assign(session, original); }
  });
  it("labels the admin-only return leg in History (#662)", () => {
    const session = state.sessions[0] as Record<string, unknown>;
    Object.assign(session, { adminOnlyReturn: true });
    try {
      render(<RideHistoryPanel />);
      expect(screen.getByRole("button", { expanded: false }).textContent).toContain("Return trip (admin only)");
    } finally { delete session.adminOnlyReturn; }
  });
  it("keeps a same-day ride end as a time only", () => {
    render(<RideHistoryPanel />);
    const row = screen.getByRole("button", { expanded: false });
    expect(within(row).getByText("Ended").parentElement!.textContent).not.toContain(serviceDate(state.sessions[0].endTime));
  });
  it("names a session endpoint deleted from the route instead of showing its stop ID", () => {
    const session = state.sessions[0] as Record<string, unknown>;
    const original = { originStopId: session.originStopId, destinationStopId: session.destinationStopId, stopsReached: session.stopsReached, direction: session.direction };
    Object.assign(session, { direction: "forward", originStopId: "stop-1792491592188-7k28u2", destinationStopId: "stop-gone-without-record",
      stopsReached: [{ stopIndex: 0, stopId: "stop-1792491592188-7k28u2", stopName: "Old Gate", timestamp: 1_750_000_001_000 }] });
    try {
      render(<RideHistoryPanel />);
      const row = screen.getByRole("button", { expanded: false });
      expect(row.textContent).toContain("Direction: Old Gate → Removed stop");
      expect(row.textContent).not.toContain("stop-1792491592188-7k28u2");
    } finally { Object.assign(session, original); }
  });
  it("finds a removed endpoint's name in a duplicate record that deduplication drops", () => {
    const session = state.sessions[0] as Record<string, unknown>;
    const original = { originStopId: session.originStopId, destinationStopId: session.destinationStopId, stopsReached: session.stopsReached, direction: session.direction };
    // The observed arrival wins deduplication but has no name; the recovered duplicate has it.
    Object.assign(session, { direction: "forward", originStopId: "stop-gone", destinationStopId: "destination",
      stopsReached: [
        { stopIndex: 0, stopId: "stop-gone", stopName: "", timestamp: 1_750_000_001_000, evidence: "gnss_progress" },
        { stopIndex: 0, stopId: "stop-gone", stopName: "Old Gate", timestamp: 1_750_000_002_000, evidence: "recovered_checkpoint" },
      ] });
    try {
      render(<RideHistoryPanel />);
      expect(screen.getByRole("button", { expanded: false }).textContent).toContain("Direction: Old Gate → Destination");
    } finally { Object.assign(session, original); }
  });
  it.each([
    ["pending", "Not started"],
    ["armed", "Ready"],
    ["active", "In progress"],
    ["completed", "Completed"],
    ["failed", "Failed"],
    ["interrupted", "Ended early"],
  ])("identifies a %s ride with text before its details are expanded", (status, label) => {
    state.sessions[0].status = status;
    render(<RideHistoryPanel />);
    const row = screen.getByRole("button", { expanded: false });
    expect(within(row).getByText(label)).toBeTruthy();
    expect(screen.queryByText("Passenger Manifest")).toBeNull();
  });

  it.each([
    ["manual_end_early", "Manually ended before the final stop."],
    ["abandoned_session_timeout", "Closed after the ride's inactivity limit was reached."],
    ["route_schedule_switch", "Ended by the vehicle's route schedule."],
    [undefined, "The interruption reason was not recorded."],
    ["unrecognized_future_reason", "The interruption reason is unavailable."],
  ])("shows recorded interruption provenance without inferring a hardware cause: %s", (reason, message) => {
    state.sessions[0].status = "interrupted";
    state.sessions[0].interruptionReason = reason;
    render(<RideHistoryPanel />);
    expect(screen.getByText(message!)).toBeTruthy();
    expect(screen.queryByText(/GPS timeout|phone death|GNSS_TIMEOUT_15M/)).toBeNull();
  });
  it.each([
    [3, "Completed automatically: the bus reached no further stop for 3 hours. It did not reach the final stop."],
    [1, "Completed automatically: the bus reached no further stop for 1 hour. It did not reach the final stop."],
    [undefined, "Completed automatically: the bus reached no further stop for the no-progress limit. It did not reach the final stop."],
  ])("says a ride completed for no progress (%s h) did not reach its terminus", (hours, message) => {
    const session = state.sessions[0] as Record<string, unknown>;
    Object.assign(session, { completionReason: "no_progress_timeout", noProgressHours: hours });
    try {
      render(<RideHistoryPanel />);
      const row = screen.getByRole("button", { expanded: false });
      expect(within(row).getByText("Completed")).toBeTruthy();
      expect(within(row).getByText(message)).toBeTruthy();
    } finally { delete session.completionReason; delete session.noProgressHours; }
  });
  it("says that a ride ended on the bus's way back was not seen at its final stop", () => {
    const session = state.sessions[0] as Record<string, unknown>;
    session.completionReason = "turned_back";
    try {
      render(<RideHistoryPanel />);
      expect(screen.getByText("Completed automatically: the bus was on its way back. The tracker did not see it at the final stop.")).toBeTruthy();
    } finally { delete session.completionReason; }
  });
  it("adds no completion note to a ride that reached its terminus, or to another status", () => {
    const session = state.sessions[0] as Record<string, unknown>;
    render(<RideHistoryPanel />);
    expect(screen.queryByText(/Completed automatically/)).toBeNull();
    cleanup();
    Object.assign(session, { status: "interrupted", completionReason: "no_progress_timeout" });
    try {
      render(<RideHistoryPanel />);
      expect(screen.queryByText(/Completed automatically/)).toBeNull();
    } finally { delete session.completionReason; }
  });
  // Paging is exercised with three rides per page: mounting the real hundred-ride
  // page took most of each test's time and timed out at 5 s on a loaded machine.
  const PAGE = 3;
  const onePageAndOneMore = () => Array.from({ length: PAGE + 1 }, (_, i) => ({ ...state.sessions[0], id: `ride-${i}` }));
  const collapsedRows = (container: HTMLElement) => container.querySelectorAll('button[aria-expanded="false"]');
  it("asks for a hundred rides per page unless a page size is given", () => {
    render(<RideHistoryPanel />);
    expect(new Set(state.rideLimits)).toEqual(new Set([100]));
  });
  it("loads older rides beyond the first page without deleting retained history", async () => {
    const original = state.sessions;
    try {
      state.sessions = onePageAndOneMore();
      const { container } = render(<RideHistoryPanel pageSize={PAGE} />);
      expect(collapsedRows(container)).toHaveLength(PAGE);
      fireEvent.click(screen.getByText("Load older rides"));
      expect(state.rideLimits.at(-1)).toBe(PAGE * 2);
      expect(collapsedRows(container)).toHaveLength(PAGE + 1);
      expect(screen.queryByText("Load older rides")).toBeNull();
    } finally { state.sessions = original; }
  });
  it("keeps loaded rides on screen while an older page loads", async () => {
    const original = state.sessions;
    try {
      state.sessions = onePageAndOneMore();
      state.pendingLimit = PAGE * 2;
      const view = render(<RideHistoryPanel pageSize={PAGE} />);
      fireEvent.click(screen.getByText("Load older rides"));
      expect(collapsedRows(view.container)).toHaveLength(PAGE);
      const statuses = view.container.querySelectorAll('[role="status"]');
      expect(statuses).toHaveLength(1);
      expect(statuses[0].textContent).toBe("Loading older rides…");
      state.pendingLimit = null; view.rerender(<RideHistoryPanel pageSize={PAGE} />);
      expect(collapsedRows(view.container)).toHaveLength(PAGE + 1);
      expect(screen.queryByText("Loading older rides…")).toBeNull();
    } finally { state.sessions = original; }
  });
  it("formats only newly loaded rides while an older page loads and settles", () => {
    const original = state.sessions;
    const RealDateTimeFormat = Intl.DateTimeFormat;
    // `format` is a prototype getter, so each read is one formatted value.
    const formatDescriptor = Object.getOwnPropertyDescriptor(RealDateTimeFormat.prototype, "format")!;
    try {
      state.sessions = onePageAndOneMore();
      state.pendingLimit = PAGE * 2;
      const view = render(<RideHistoryPanel pageSize={PAGE} />);
      let constructed = 0, formatted = 0;
      Intl.DateTimeFormat = new Proxy(RealDateTimeFormat, {
        construct(target, args: ConstructorParameters<typeof Intl.DateTimeFormat>) { constructed += 1; return new target(...args); },
        apply(target, _thisArg, args: Parameters<typeof Intl.DateTimeFormat>) { constructed += 1; return target(...args); },
      });
      Object.defineProperty(RealDateTimeFormat.prototype, "format", { ...formatDescriptor, get() { formatted += 1; return formatDescriptor.get!.call(this); } });
      fireEvent.click(screen.getByText("Load older rides"));
      state.pendingLimit = null; view.rerender(<RideHistoryPanel pageSize={PAGE} />);
      expect(collapsedRows(view.container)).toHaveLength(PAGE + 1);
      expect(constructed).toBe(0);
      // Only the newly loaded completed ride formats its date, start and end
      // times, plus its end date to tell whether the ride ended on another day.
      expect(formatted).toBe(4);
    } finally {
      state.sessions = original;
      Intl.DateTimeFormat = RealDateTimeFormat;
      Object.defineProperty(RealDateTimeFormat.prototype, "format", formatDescriptor);
    }
  });
  it("does not resurface the pre-page snapshot when the larger page later reloads", async () => {
    const original = state.sessions;
    try {
      state.sessions = onePageAndOneMore();
      state.pendingLimit = PAGE * 2;
      const view = render(<RideHistoryPanel pageSize={PAGE} />);
      fireEvent.click(screen.getByText("Load older rides"));
      state.pendingLimit = null; view.rerender(<RideHistoryPanel pageSize={PAGE} />);
      state.pendingLimit = PAGE * 2; view.rerender(<RideHistoryPanel pageSize={PAGE} />);
      expect(screen.queryByText("Loading older rides…")).toBeNull();
      expect(collapsedRows(view.container)).toHaveLength(0);
    } finally { state.sessions = original; }
  });
  it("shows both persisted stop choices without inventing arrival time", async () => {
    state.sessions[0].passengers = [{ userId: "qa-user", userName: "QA Passenger", boardingStopId: "origin", alightingStopId: "destination", joinedAt: 1_750_000_010_000 }];
    render(<RideHistoryPanel />); await userEvent.setup().click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("Boarding stop:").parentElement?.textContent).toBe("Boarding stop: Origin");
    expect(screen.getByText("Arrival stop:").parentElement?.textContent).toBe("Arrival stop: Destination");
    expect(screen.getByText("Destination time not recorded")).toBeTruthy();
  });
  it("expands and collapses stored history without an API write", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock); render(<RideHistoryPanel />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("Passenger Manifest")).toBeTruthy();
    expect(screen.getByText("Stored ride chat")).toBeTruthy();
    expect(screen.getByText("Chat retained after live clear")).toBeTruthy();
    expect(screen.getByText(/Service armed:/)).toBeTruthy();
    await user.click(screen.getByRole("button", { expanded: true }));
    expect(screen.queryByText("Passenger Manifest")).toBeNull(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("focuses Cancel, traps focus and restores the initiating button after Escape without deleting", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock); const user = await openConfirmation();
    const dialog = screen.getByRole("dialog"); const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Permanently delete" }));
    await user.keyboard("{Escape}"); expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete ride history" }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("blocks duplicate delete clicks and keeps confirmation locked until the request resolves", async () => {
    let resolve!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(done => { resolve = done; })); vi.stubGlobal("fetch", fetchMock);
    const user = await openConfirmation(); await user.click(screen.getByRole("button", { name: "Permanently delete" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    await user.keyboard("{Escape}"); expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => resolve(new Response('{"deleted":true}', { status: 200 })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Ride history deleted.");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Ride History" }));
  });
  it("keeps the record and error available after a failed delete", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"error":"active ride cannot be deleted"}', { status: 409 })));
    const user = await openConfirmation(); await user.click(screen.getByRole("button", { name: "Permanently delete" }));
    expect(await screen.findByText(/active ride cannot be deleted/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Delete ride history" })).toBeTruthy();
  });
  it.each([{}, { deleted: false }, null])("keeps history after an unconfirmed successful HTTP response: %j", async body => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    const user = await openConfirmation();
    await user.click(screen.getByRole("button", { name: "Permanently delete" }));
    expect(await screen.findByText(/did not confirm/)).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Delete ride history" })).toBeTruthy();
  });
  it("never offers deletion for a ride in progress", async () => {
    state.sessions[0].status = "active"; render(<RideHistoryPanel />);
    await userEvent.setup().click(screen.getByRole("button", { expanded: false }));
    expect(screen.queryByRole("button", { name: "Delete ride history" })).toBeNull();
  });
  it("labels stops skipped during a GNSS gap and repaired checkpoints instead of showing them as observed arrivals", async () => {
    const original = state.sessions;
    try {
      const t0 = 1_750_000_000_000;
      state.sessions = [{ ...original[0], passengers: [
        { userId: "skipped-rider", userName: "Skipped Rider", boardingStopId: "origin", alightingStopId: "middle", joinedAt: t0 + 30_000 },
        { userId: "repaired-rider", userName: "Repaired Rider", boardingStopId: "origin", alightingStopId: "destination", joinedAt: t0 + 30_000 },
      ], stopsReached: {
        0: { stopIndex: 0, stopId: "origin", stopName: "Origin", timestamp: t0 + 60_000, evidence: "gnss_progress" },
        1: { stopIndex: 1, stopId: "middle", stopName: "Middle", timestamp: t0 + 1_800_000, evidence: "skipped_gnss_gap" },
        2: { stopIndex: 2, stopId: "destination", stopName: "Destination", timestamp: t0 + 1_900_000, evidence: "recovered_checkpoint" },
      } }] as unknown as typeof original;
      render(<RideHistoryPanel />);
      fireEvent.click(screen.getByRole("button", { expanded: false }));
      expect(screen.queryByText("Destination reached")).toBeNull();
      expect(screen.getAllByText("Destination time not recorded")).toHaveLength(2);
      expect(screen.getByText("Skipped (GNSS gap)")).toBeTruthy();
      expect(screen.getByText(/^Recovered \d/)).toBeTruthy();
    } finally { state.sessions = original; }
  });
  it("skips malformed stop and passenger records instead of crashing the history list", () => {
    const original = state.sessions;
    try {
      state.sessions = [{ ...original[0],
        passengers: [null, { userId: "rider", userName: "Rider", boardingStopId: "origin", alightingStopId: "destination", joinedAt: 1_750_000_010_000 }],
        stopsReached: [null, 7, { stopIndex: 1, stopId: "destination", stopName: "Destination", timestamp: 1_750_000_020_000 }],
      }] as unknown as typeof original;
      render(<RideHistoryPanel />);
      fireEvent.click(screen.getByRole("button", { expanded: false }));
      expect(screen.getByText("Rider")).toBeTruthy();
      expect(screen.getByText("Stop 2")).toBeTruthy();
    } finally { state.sessions = original; }
  });
  it("shows non-numeric recorded coordinates as not recorded instead of crashing on expand", () => {
    const original = state.sessions;
    try {
      state.sessions = [{ ...original[0],
        firstKnownLocation: { lat: "23.0", lng: "72.5", sampledAt: 1_750_000_001_000 },
        lastKnownLocation: { lat: null, lng: 72.5, sampledAt: 1_750_000_002_000 },
        connectionEvents: { bad: null, odd: { type: "signal_lost", observedAt: 1_750_000_003_000, location: { lat: {}, lng: 1 } } },
      }] as unknown as typeof original;
      render(<RideHistoryPanel />);
      fireEvent.click(screen.getByRole("button", { expanded: false }));
      expect(screen.getByText(/^First received GNSS: Not recorded/)).toBeTruthy();
      expect(screen.getByText(/^Last received GNSS: Not recorded/)).toBeTruthy();
      expect(screen.getByText(/^Signal lost: .* · Not recorded$/)).toBeTruthy();
    } finally { state.sessions = original; }
  });
  it("hides GNSS and signal-loss times from before the journey started", () => {
    const original = state.sessions;
    try {
      state.sessions = [{ ...original[0], status: "active", endTime: undefined,
        firstKnownLocation: { lat: 23.0, lng: 72.5, sampledAt: 1_750_000_001_000 },
        lastKnownLocation: { lat: 23.1, lng: 72.6, sampledAt: 1_749_999_900_000 },
        connectionEvents: { stale: { type: "signal_lost", observedAt: 1_749_999_950_000 }, live: { type: "signal_lost", observedAt: 1_750_000_050_000 } },
      }] as unknown as typeof original;
      render(<RideHistoryPanel />);
      fireEvent.click(screen.getByRole("button", { expanded: false }));
      expect(screen.getByText(/^First received GNSS:/)).toBeTruthy();
      expect(screen.queryByText(/^Last received GNSS:/)).toBeNull();
      expect(screen.getAllByText(/^Signal lost:/)).toHaveLength(1);
    } finally { state.sessions = original; }
  });
  it("keeps Delete ride history at the 44 px touch target", async () => {
    const user = userEvent.setup(); render(<RideHistoryPanel />);
    await user.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("button", { name: "Delete ride history" }).className).toMatch(/\bmin-h-11\b/);
  });
  it("exposes a read failure and retries both bounded history queries", async () => {
    state.error = "History unavailable"; render(<RideHistoryPanel />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(state.retry).toHaveBeenCalledTimes(2);
  });
});
