// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AccountTab from "./AccountTab";
const mocks = vi.hoisted(() => ({ logout: vi.fn(),
  user: { uid: "qa-passenger", displayName: "QA Passenger", role: "passenger", photoURL: "" } as { uid: string; displayName: string; role: string; photoURL: string } | null,
  auth: { currentUser: { uid: "qa-passenger", getIdToken: vi.fn(async () => "test-token") } },
}));
const university = vi.hoisted(() => ({ links: [] as { label: string; href: string }[] }));
vi.mock("@/config/university", () => ({ UNIVERSITY_LINKS: university.links, BUILD_VERSION: "", BUILD_DATE: "" }));
vi.mock("@/lib/firebaseAuth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/feedbackStore", () => ({ submitFeedback: vi.fn(async () => undefined), feedbackErrorMessage: (_e: unknown, fallback: string) => fallback }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: mocks.user, logout: mocks.logout }) }));
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://qa.ngrok-free.dev"); mocks.logout.mockClear();
  mocks.user = { uid: "qa-passenger", displayName: "QA Passenger", role: "passenger", photoURL: "" };
});
afterEach(() => { university.links.length = 0; cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("University links", () => {
  it("opens every supplied link in a new tab, so the app does not reload", () => {
    university.links.push(
      { label: "Privacy notice", href: "https://university.example/privacy" },
      { label: "Terms of use", href: "https://university.example/terms" },
      { label: "Accessibility", href: "" },
    );
    render(<AccountTab />);
    const nav = screen.getByRole("navigation", { name: "University links" });
    const anchors = within(nav).getAllByRole("link");
    expect(anchors.map(a => a.getAttribute("href"))).toEqual(["https://university.example/privacy", "https://university.example/terms"]);
    for (const a of anchors) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
      expect(a.textContent).toContain("opens in a new tab");
    }
  });
  it("hides the links while no address is supplied", () => {
    university.links.push({ label: "Privacy notice", href: "" });
    render(<AccountTab />);
    expect(screen.queryByRole("navigation", { name: "University links" })).toBeNull();
  });
});
describe("account confirmations", () => {
  it("keeps the profile photo free of hidden easter eggs", () => {
    render(<AccountTab />);
    const photo = screen.getByRole("group", { name: "Profile photo" });
    fireEvent.click(photo);
    fireEvent.click(photo);
    expect(screen.queryByRole("img", { name: /coin/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /surprise/i })).toBeNull();
    expect(screen.getByRole("img", { name: "Default profile" })).toBeTruthy();
  });
  it("shows the admin panel link only while the current user has the admin role", () => {
    mocks.user = { uid: "qa-admin", displayName: "QA Admin", role: "admin", photoURL: "" };
    const view = render(<AccountTab />);
    expect(screen.getByRole("link", { name: "Admin panel" }).getAttribute("href")).toBe("/admin");

    for (const role of ["passenger", "driver", ""]) {
      mocks.user = { uid: "qa-user", displayName: "QA User", role, photoURL: "" };
      view.rerender(<AccountTab />);
      expect(screen.queryByRole("link", { name: "Admin panel" })).toBeNull();
    }

    mocks.user = null;
    view.rerender(<AccountTab />);
    expect(screen.queryByRole("link", { name: "Admin panel" })).toBeNull();
  });
  it("offers to replay the app tour when the workspace provides it", async () => {
    const onReplayTour = vi.fn();
    const view = render(<AccountTab />);
    expect(screen.queryByRole("button", { name: "Replay app tour" })).toBeNull();
    view.rerender(<AccountTab onReplayTour={onReplayTour} />);
    await userEvent.click(screen.getByRole("button", { name: "Replay app tour" }));
    expect(onReplayTour).toHaveBeenCalledOnce();
  });
  it("falls back after a photo failure and retries for a changed URL or account", () => {
    const account = { uid: "qa-passenger", displayName: "QA Passenger", role: "passenger", photoURL: "https://example.test/photo.png" };
    mocks.user = account;
    const view = render(<AccountTab />);
    fireEvent.error(screen.getByRole("img", { name: "Profile" }));
    expect(screen.queryByRole("img", { name: "Profile" })).toBeNull();
    expect(screen.getByRole("img", { name: "Default profile" })).toBeTruthy();
    account.photoURL = "https://example.test/new-photo.png";
    view.rerender(<AccountTab />);
    expect(screen.getByRole("img", { name: "Profile" }).getAttribute("src")).toBe(account.photoURL);
    fireEvent.error(screen.getByRole("img", { name: "Profile" }));
    account.uid = "another-passenger";
    view.rerender(<AccountTab />);
    expect(screen.getByRole("img", { name: "Profile" })).toBeTruthy();
    account.photoURL = "";
    view.rerender(<AccountTab />);
    expect(screen.getByRole("img", { name: "Default profile" })).toBeTruthy();
  });
  it("offers sign-in to guests without opening an unusable feedback form", () => {
    mocks.user = null;
    render(<AccountTab />);
    expect(screen.queryByRole("button", { name: "Send feedback" })).toBeNull();
    const signIn = screen.getByRole("button", { name: "Sign in with Google" });
    expect(signIn.getAttribute("data-tone")).toBe("accent");
    expect(signIn.innerHTML).not.toMatch(/#3B82F6|59, 130, 246/i);
  });
  it("clears the previous deletion failure when opening a new confirmation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{}')));
    render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete account" }));
    await screen.findByRole("status");
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("group", { name: "Profile photo" })).toBeTruthy();
  });
  it("opens deletion confirmation outside the scrolling, animated profile container", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    render(<div data-testid="profile-container" style={{ transform: "translateY(0)", overflow: "hidden", height: 300 }}><AccountTab /></div>);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const dialog = screen.getByRole("dialog", { name: "Delete account?" });
    expect(document.body.contains(dialog)).toBe(true);
    expect(screen.getByTestId("profile-container").contains(dialog)).toBe(false);
    expect(dialog.parentElement).toBe(document.body);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("cancel and Escape never queue deletion or sign out", async () => {
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock); render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.keyboard("{Escape}");
    expect(fetchMock).not.toHaveBeenCalled(); expect(mocks.logout).not.toHaveBeenCalled();
  });
  it.each(["<html>proxy warning</html>", "{}", "null"])("never shows deletion queued for invalid acknowledgement %s", async body => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body))); render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete account" }));
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.queryByText("Deletion queued. Your account will be removed shortly.")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Deletion requested" })).toBeNull();
    expect(mocks.logout).not.toHaveBeenCalled();
  });
  it("queues deletion only after explicit confirmation and server acceptance", async () => {
    const fetchMock = vi.fn(async () => new Response('{"accepted":true}', { status: 202 })); vi.stubGlobal("fetch", fetchMock);
    render(<AccountTab />); const user = userEvent.setup(); await user.click(screen.getByRole("button", { name: "Delete account" }));
    expect(within(screen.getByRole("dialog")).getByText(/Your feedback, passenger ride entries, and messages will be retained/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete account" }));
    const accepted = await screen.findByRole("dialog", { name: "Deletion requested" });
    expect(within(accepted).getByText(/Your account deletion request has been queued/)).toBeTruthy();
    expect(within(accepted).queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(mocks.logout).not.toHaveBeenCalled();
    await user.click(within(accepted).getByRole("button", { name: "OK" }));
    expect(mocks.logout).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("ngrok-skip-browser-warning")).toBe("1");
  });
  it("signs out when the accepted deletion popup is dismissed with Escape", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"accepted":true}', { status: 202 })));
    render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete account" }));
    await screen.findByRole("dialog", { name: "Deletion requested" });
    await user.keyboard("{Escape}");
    expect(mocks.logout).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it.each([
    [500, '{"error":"Synthetic service unavailable"}'],
    [202, '{"accepted":false}'],
    [202, 'invalid-json'],
  ])("surfaces a rejected deletion acknowledgement (%s) without signing out", async (status, body) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
    render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete account" }));
    await screen.findByRole("status");
    // The error must be reachable rather than hidden behind the confirmation.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.logout).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    expect(screen.getByRole("dialog", { name: "Delete account?" })).toBeTruthy();
  });
});
describe("profile feedback drafts", () => {
  it("keeps an unsent draft after the dialog is closed and reopened", async () => {
    render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    await user.type(screen.getByRole("textbox"), "Seats were wet");
    await user.click(screen.getByRole("button", { name: "Close feedback" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Seats were wet");
  });
  it("never offers one account's draft to another account", async () => {
    const view = render(<AccountTab />); const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    await user.type(screen.getByRole("textbox"), "Private note");
    await user.click(screen.getByRole("button", { name: "Close feedback" }));
    mocks.user = { uid: "another-passenger", displayName: "Other", role: "passenger", photoURL: "" };
    view.rerender(<AccountTab />);
    await user.click(screen.getByRole("button", { name: "Send feedback" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });
});
