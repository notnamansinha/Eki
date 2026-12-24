// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import DashboardPanel from "./DashboardPanel";
import type { ActiveBusEntry } from "@/lib/activeBusEntries";
import type { RouteData } from "@/hooks/useRoutes";
import { fixtureBus, route } from "../../../../e2e/fixtures/state";
// Mocks copied from DashboardPanel.test.tsx.
const state = vi.hoisted(() => ({
  entries: [] as ActiveBusEntry[],
  routes: [] as RouteData[],
  resuming: false,
  // Unread count per session, and every call a card made to the unread hook.
  unread: {} as Record<string, number>,
  unreadCalls: [] as [string, string, boolean][],
}));
vi.mock("@vis.gl/react-google-maps", () => ({ Map: ({ children }: { children: ReactNode }) => <div>{children}</div>, AdvancedMarker: ({ children }: { children: ReactNode }) => <div>{children}</div>, useMap: () => null }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ role: "admin", user: { uid: "qa-admin" } }) }));
vi.mock("@/hooks/useActiveBuses", () => ({ useActiveBuses: () => state.entries }));
vi.mock("@/hooks/useBusLocations", () => ({ useBusLocations: () => ({ busLocations: [], error: null, retry: vi.fn() }) }));
vi.mock("@/hooks/useRTDBResume", () => ({ useRTDBResume: () => ({ isResuming: state.resuming }) }));
vi.mock("@/hooks/useBuses", () => ({ useBuses: () => ({ buses: [{ id: "qa-bus", name: "QA bus", assignedRoutes: ["qa-route"] }, { id: "qa-bus-2", name: "Second bus", assignedRoutes: ["qa-route"] }] }) }));
vi.mock("@/hooks/useDrivers", () => ({ useDrivers: () => ({ drivers: [{ id: "qa-driver", name: "QA driver", assignedBusId: "qa-bus" }], loading: false }) }));
vi.mock("@/hooks/useRoutes", () => ({ useRoutes: () => ({ routes: state.routes }) }));
vi.mock("@/hooks/useRideChatUnread", () => ({
  useRideChatUnread: (sessionId: string, userId: string, open: boolean) => {
    state.unreadCalls.push([sessionId, userId, open]);
    return open ? 0 : state.unread[sessionId] ?? 0;
  },
}));
vi.mock("@/components/shared/MessagingPanel", () => ({ default: ({ sessionId }: { sessionId: string }) => <p>Chat session {sessionId}</p> }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: { currentUser: { getIdToken: async () => "synthetic-token" } } }));
vi.mock("@/components/ui/CustomSelect", () => ({ default: () => <select /> }));
beforeEach(() => { state.entries = []; state.routes = [{ ...route, stops: [] }]; state.resuming = false; state.unread = {}; state.unreadCalls = []; vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://api.example.test"); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

const card = (name: string) => screen.getByText(name, { selector: "p" }).closest("[data-fleet-card]") as HTMLElement;

describe("Live Ops chat inside the bus card", () => {
  it("opens the chat inside its bus's card, not over the page, and the Chat button closes it", () => {
    state.entries = [
      { ...fixtureBus("forward") } as ActiveBusEntry,
      { ...fixtureBus("forward", "qa-session-2", "qa-bus-2") } as ActiveBusEntry,
    ];
    render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    const chat = screen.getByText("Chat session qa-session");
    expect(chat.closest("[data-fleet-card]")).toBe(card("QA bus"));
    expect(card("Second bus").querySelector("[data-fleet-chat]")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close live chat for QA bus (qa-bus)" }));
    expect(screen.queryByText(/Chat session/)).toBeNull();
  });

  it("moves the chat to the other card when that bus's Chat is opened", () => {
    state.entries = [
      { ...fixtureBus("forward") } as ActiveBusEntry,
      { ...fixtureBus("forward", "qa-session-2", "qa-bus-2") } as ActiveBusEntry,
    ];
    render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for Second bus (qa-bus-2)" }));
    expect(screen.queryByText("Chat session qa-session")).toBeNull();
    expect(screen.getByText("Chat session qa-session-2").closest("[data-fleet-card]")).toBe(card("Second bus"));
  });

  it("counts unread passenger messages on the Chat button and reads them once the chat is open", () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    state.unread = { "qa-session": 3 };
    render(<DashboardPanel />);
    const button = screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), 3 unread" });
    expect(button.querySelector("[data-chat-unread]")?.textContent).toBe("3");
    expect(state.unreadCalls.at(-1)).toEqual(["qa-session", "qa-admin", false]);
    fireEvent.click(button);
    expect(state.unreadCalls.at(-1)).toEqual(["qa-session", "qa-admin", true]);
    expect(screen.getByRole("button", { name: "Close live chat for QA bus (qa-bus)" }).querySelector("[data-chat-unread]")).toBeNull();
  });

  it("caps the count at 9+ and watches nothing for a bus without a ride", () => {
    state.entries = [
      { ...fixtureBus("forward") } as ActiveBusEntry,
      { ...fixtureBus("forward", "qa-session-2", "qa-bus-2"), sessionId: undefined, status: "offline", tripState: undefined } as ActiveBusEntry,
    ];
    state.unread = { "qa-session": 14 };
    render(<DashboardPanel />);
    expect(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus), 9+ unread" }).querySelector("[data-chat-unread]")?.textContent).toBe("9+");
    expect(screen.getByRole("button", { name: "Open live chat for Second bus (qa-bus-2)" }).querySelector("[data-chat-unread]")).toBeNull();
    expect(state.unreadCalls.some(([sessionId]) => sessionId === "qa-session-2")).toBe(false);
  });

  it("keeps an open chat on screen while live data is out and its card is gone", () => {
    state.entries = [{ ...fixtureBus("forward") } as ActiveBusEntry];
    const view = render(<DashboardPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Open live chat for QA bus (qa-bus)" }));
    state.resuming = true; state.entries = [];
    view.rerender(<DashboardPanel />);
    expect(screen.getByText("Chat session qa-session").closest("[data-fleet-chat]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close live chat for QA bus (qa-bus)" }));
    expect(screen.queryByText(/Chat session/)).toBeNull();
  });
});
