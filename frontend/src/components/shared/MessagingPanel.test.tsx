// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MessagingPanel from "./MessagingPanel";

const mocks = vi.hoisted(() => ({
  auth: { currentUser: { uid: "qa-passenger", getIdToken: vi.fn(async () => "test-token") } },
  listen: vi.fn(), trace: vi.fn(),
}));
vi.mock("@/lib/firebaseAuth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/firebaseFirestore", () => ({ db: {} }));
vi.mock("@/lib/authState", () => ({ waitForAuth: async () => {} }));
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, ...path: string[]) => ({ path }),
  query: (source: { path: string[] }, ...constraints: unknown[]) => ({ ...source, constraints }),
  orderBy: (field: string, direction: string) => ({ orderBy: [field, direction] }),
  limitToLast: (count: number) => ({ limitToLast: count }),
  onSnapshot: mocks.listen, Timestamp: class {},
}));
vi.mock("@/lib/telemetryTrace", () => ({
  beginMessageWriteTrace: () => 42, recordMessageWriteTrace: mocks.trace,
  recordMessageListenerTrace: vi.fn(), recordRealtimePayload: vi.fn(),
  recordRealtimeWatch: vi.fn(), telemetryTraceEnabled: () => false,
}));
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev");
  mocks.listen.mockReset().mockReturnValue(vi.fn());
  mocks.trace.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
function panel(extra = {}) {
  return render(<MessagingPanel sessionId="qa-session" currentUserRole="passenger" currentUserId="qa-passenger" {...extra} />);
}
async function send(user = userEvent.setup()) {
  await user.type(screen.getByRole("textbox", { name: "Chat message" }), "Please wait at Alpha.");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  return user;
}
describe("ride chat user workflows", () => {
  // Field ride 1 Dec 2026 (AB N22): a passenger read "Session HVl1NOJX · …".
  it("tells a passenger the chat is filtered without showing the ride session id", () => {
    render(<MessagingPanel sessionId="HVl1NOJXYbNSBGxFjoUD" currentUserRole="passenger" currentUserId="qa-passenger" />);
    const header = screen.getByRole("heading", { name: "Live chat" }).parentElement!.textContent ?? "";
    expect(header).not.toContain("HVl1NOJX");
    expect(header).not.toContain("Session");
    expect(header).toMatch(/filtered and rate-limited/i);
  });
  it("keeps the short session reference for an administrator", () => {
    render(<MessagingPanel sessionId="HVl1NOJXYbNSBGxFjoUD" currentUserRole="admin" currentUserId="qa-admin" />);
    expect(screen.getByRole("heading", { name: "Live chat" }).parentElement!.textContent).toContain("Session HVl1NOJX · filtered and rate-limited");
  });
  it("distinguishes an administrator from an operator in received messages", async () => {
    panel();
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledOnce());
    act(() => mocks.listen.mock.calls[0][2]({
      docs: [
        { id: "admin-message", data: () => ({ from: "admin", senderId: "admin", senderName: "Campus Team", text: "Service update" }) },
        { id: "driver-message", data: () => ({ from: "driver", senderId: "driver", senderName: "Campus Driver", text: "At origin" }) },
      ], metadata: { fromCache: false },
    }));
    expect(screen.getByText("Administrator").parentElement?.textContent).toContain("Campus Team");
    expect(screen.getByText("Operator").parentElement?.textContent).toContain("Campus Driver");
  });
  it("reads the session's latest 200 messages, a window apart from the passenger unread badge's latest 10", async () => {
    // The panel keeps its own 200-message query; the badge listens to a separate latest-10 query.
    panel();
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledOnce());
    expect(mocks.listen.mock.calls[0][0]).toEqual({ path: ["ride_sessions", "qa-session", "messages"],
      constraints: [{ orderBy: ["timestamp", "asc"] }, { limitToLast: 200 }] });
  });
  it.each(["<html>proxy warning</html>", "null", "{}"])("preserves the draft on an invalid success acknowledgement: %s", async body => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    panel(); await send();
    expect(await screen.findByText("Message could not be sent. Please try again.")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Please wait at Alpha.");
  });
  it("retries an uncertain send with the same ID and records the server message ID and duplicate HTTP status", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("lost response"))
      .mockResolvedValueOnce(new Response('{"id":"qa-message","moderated":true}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    panel(); const user = await send();
    await screen.findByText("Message could not be sent. Please try again.");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Unsafe language was filtered before sending.");
    const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(requests[0].requestId).toBe(requests[1].requestId);
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get("ngrok-skip-browser-warning")).toBe("1");
    expect(mocks.trace).toHaveBeenCalledWith("qa-session", "qa-message", 42, 200);
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");
  });
  it("explains a reused request ID conflict without claiming the message was accepted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"Message request ID was already used."}', { status: 409 })));
    panel(); await send();
    expect(await screen.findByText("This message request was already used. Check the chat before sending again.")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Please wait at Alpha.");
  });
  it("says that chat has closed when the ride ended before the message arrived", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"Chat is closed for this ride."}', { status: 409 })));
    panel(); await send();
    expect(await screen.findByText("Chat is closed for this ride. Your message was not sent.")).toBeTruthy();
    expect(screen.queryByText(/already used/)).toBeNull();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Please wait at Alpha.");
  });
  it("names the bus in its heading and dialog when one is given", () => {
    panel({ isOverlay: true, busName: "AU (Bus01)" });
    expect(screen.getByRole("dialog", { name: "Live chat · AU (Bus01)" })).toBeTruthy();
  });
  it("blocks double sends while a request is in flight", async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal("fetch", fetchMock); panel(); const user = await send();
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(fetchMock).toHaveBeenCalledOnce();
    await act(async () => finish(new Response('{"id":"qa-message"}', { status: 201 })));
  });
  it("disables sending while a ride is unavailable", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    panel({ unavailableMessage: "Ride is closed." });
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("reconnects a failed read when Retry is clicked and unsubscribes the previous listener", async () => {
    const stop = vi.fn(); mocks.listen.mockReturnValue(stop); panel();
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledOnce());
    act(() => mocks.listen.mock.calls[0][3](Object.assign(new Error("Failed to get documents: the client is offline."), { code: "unavailable" })));
    expect(screen.getByText("Couldn't load messages")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledTimes(2));
    expect(stop).toHaveBeenCalledOnce();
  });
  // NEW-5, 14 Dec 2026 ride: a passenger who had not boarded opened chat and read
  // "Check your connection" with Retry, then "please try again" on send.
  const denied = () => Object.assign(new Error("Missing or insufficient permissions."), { code: "permission-denied" });
  it("shows an access message without Retry when the messages read is permission-denied", async () => {
    panel();
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledOnce());
    act(() => mocks.listen.mock.calls[0][3](denied()));
    expect(screen.getByText("Board this bus to chat")).toBeTruthy();
    expect(screen.queryByText(/Check your connection/)).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect((screen.getByRole("textbox", { name: "Chat message" }) as HTMLInputElement).disabled).toBe(true);
  });
  it("tells an administrator a denied read is an access problem, not a connection one", async () => {
    render(<MessagingPanel sessionId="qa-session" currentUserRole="admin" currentUserId="qa-admin" />);
    await waitFor(() => expect(mocks.listen).toHaveBeenCalledOnce());
    act(() => mocks.listen.mock.calls[0][3](denied()));
    expect(screen.getByText("No access to this chat")).toBeTruthy();
    expect(screen.queryByText(/Check your connection/)).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });
  it("shows the access message when a send is refused with 403, keeping the draft", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"You are not part of this ride."}', { status: 403 })));
    panel(); await send();
    expect(await screen.findByText("Board this bus to chat.")).toBeTruthy();
    expect(screen.queryByText(/try again/)).toBeNull();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Please wait at Alpha.");
  });
  it("asks the passenger to sign in again when a send returns 401", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"Authentication required."}', { status: 401 })));
    panel(); await send();
    expect(await screen.findByText("Your sign-in expired. Sign in again to chat.")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Please wait at Alpha.");
  });
});
