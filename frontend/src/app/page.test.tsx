// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "./page";
import { DEVELOPER_CREDIT } from "@/config/branding";
import { RESTORE_SCREEN_MAX_MS, RESTORING_ATTRIBUTE, SIGNED_IN_HINT_KEY } from "@/lib/landingView";

const fixture = vi.hoisted(() => ({
  auth: { user: null as null | { role: string }, loading: true, loginReady: true, restoreSlow: false,
    loginFallbackAvailable: false, loginLoading: false, roleError: null as string | null,
    loginError: null as string | null, loginWithGoogle: vi.fn(), loginWithGoogleRedirect: vi.fn(), refreshAccess: vi.fn(), logout: vi.fn() },
  replace: vi.fn(),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => fixture.auth }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: fixture.replace }) }));
beforeEach(() => {
  Object.assign(fixture.auth, { user: null, loading: true, loginReady: true, loginLoading: false, restoreSlow: false, loginFallbackAvailable: false, roleError: null, loginError: null });
  fixture.replace.mockClear(); fixture.auth.logout.mockClear();
  localStorage.clear(); document.documentElement.removeAttribute(RESTORING_ATTRIBUTE);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("landing sign-in and redirect recovery", () => {
  it("qualifies tracking and arrival estimates by live service availability", () => {
    render(<HomePage />);
    expect(screen.getByRole("heading", { name: "Track your campus bus" })).toBeTruthy();
    expect(screen.getByText(/Arrival estimates depend on live service data/)).toBeTruthy();
  });
  it("enables sign-in when ready and shows redirect fallback only after a popup failure", () => {
    const { rerender } = render(<HomePage />);
    expect((screen.getByRole("button", { name: "Continue with Google" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: /Continue with full-page/ })).toBeNull();
    fixture.auth.loginFallbackAvailable = true;
    rerender(<HomePage />);
    expect(screen.getByRole("button", { name: /Continue with full-page/ })).toBeTruthy();
  });
  it("updates the sign-in label after a translator wraps its text node", () => {
    const { rerender } = render(<HomePage />);
    const button = screen.getByRole("button", { name: "Continue with Google" });
    const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
    let label = walker.nextNode();
    while (label && label.textContent !== "Continue with Google") label = walker.nextNode();
    expect(label).not.toBeNull();
    const translated = document.createElement("font");
    translated.textContent = "Weiter mit Google";
    label!.parentNode!.replaceChild(translated, label!);

    fixture.auth.loginLoading = true;
    rerender(<HomePage />);
    expect(screen.getByRole("button", { name: "Opening Google…" })).toBe(button);
    expect((button as HTMLButtonElement).disabled).toBe(true);

    fixture.auth.loginLoading = false;
    rerender(<HomePage />);
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBe(button);
  });
  it("offers reload after ten seconds if opening the workspace stalls", async () => {
    vi.useFakeTimers();
    fixture.auth.user = { role: "passenger" }; fixture.auth.loading = false;
    render(<HomePage />);
    expect(fixture.replace).toHaveBeenCalledWith("/passenger");
    expect(screen.queryByRole("button", { name: "Try reloading" })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByRole("button", { name: "Try reloading" })).toBeTruthy();
  });
  it.each([ ["admin", "/admin"], ["passenger", "/passenger"] ])(
    "waits for verification before routing a returned %s account", (role, workspace) => {
      localStorage.clear();
      fixture.auth.user = { role };
      const { rerender } = render(<HomePage />);
      expect(fixture.replace).not.toHaveBeenCalled();
      fixture.auth.loading = false;
      rerender(<HomePage />);
      expect(fixture.replace).toHaveBeenCalledWith(workspace);
    },
  );
  it.each(["https://example.invalid", "//example.invalid", "javascript:alert(1)", "/admin"])(
    "routes a passenger safely when the saved destination is %s", destination => {
      const originalUrl = window.location.href;
      window.history.replaceState(null, "", "/?next=https%3A%2F%2Fexample.invalid&returnUrl=%2F%2Fexample.invalid");
      localStorage.setItem("eki:last-workspace", destination);
      fixture.auth.user = { role: "passenger" };
      fixture.auth.loading = false;
      try {
        render(<HomePage />);
        expect(fixture.replace).toHaveBeenCalledExactlyOnceWith("/passenger");
      } finally {
        localStorage.removeItem("eki:last-workspace");
        window.history.replaceState(null, "", originalUrl);
      }
    },
  );
  it("routes to the default workspace when browser storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    fixture.auth.user = { role: "admin" }; fixture.auth.loading = false;
    render(<HomePage />);
    expect(fixture.replace).toHaveBeenCalledWith("/admin");
  });
  it("lets an account with a permanent access error sign out from the landing page", () => {
    fixture.auth.loading = false; fixture.auth.roleError = "Your administrator access is not synchronized.";
    render(<HomePage />);
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(fixture.auth.logout).toHaveBeenCalledOnce();
  });
});
describe("sign-in initialization stall", () => {
  it("explains a disabled sign-in button and offers reload when sign-in never becomes ready", async () => {
    vi.useFakeTimers();
    Object.assign(fixture.auth, { loading: false, loginReady: false, loginError: null, roleError: null });
    render(<HomePage />);
    expect((screen.getByRole("button", { name: "Preparing sign-in…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByRole("status").textContent).toContain("still loading");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
  it("does not show the stall notice once sign-in is ready", async () => {
    vi.useFakeTimers();
    Object.assign(fixture.auth, { loading: false, loginReady: true, loginError: null, roleError: null });
    render(<HomePage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });
});

describe("cold open while sign-in restores", () => {
  it("explains a sign-in button that is not ready yet instead of showing a dead button", () => {
    fixture.auth.loginReady = false;
    render(<HomePage />);
    const button = screen.getByRole("button", { name: "Preparing sign-in…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
  it("keeps the landing page and an enabled sign-in while a slow restoration continues", () => {
    fixture.auth.restoreSlow = true; fixture.auth.loading = true;
    render(<HomePage />);
    expect(screen.queryByText("Access could not be verified")).toBeNull();
    expect((screen.getByRole("button", { name: "Continue with Google" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("status").textContent).toContain("Still checking your sign-in");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
  it("offers Reload alongside Try again and Sign out when access verification fails", () => {
    fixture.auth.loading = false; fixture.auth.roleError = "We could not verify your access.";
    render(<HomePage />);
    for (const name of ["Try again", "Sign out", "Reload"]) expect(screen.getByRole("button", { name })).toBeTruthy();
  });
});

// Installed app, 14 Dec 2026 ride: an iPhone home-screen cold start showed "Track your
// campus bus / Continue with Google" for about a second to an account already signed in.
describe("installed-app cold start of a signed-in account", () => {
  const hero = () => screen.queryByRole("heading", { name: "Track your campus bus" });
  const restoring = () => document.documentElement.hasAttribute(RESTORING_ATTRIBUTE);
  // What the script in layout.tsx does before the first paint when this browser holds a sign-in.
  const markedBeforePaint = () => document.documentElement.setAttribute(RESTORING_ATTRIBUTE, "");

  it("shows a loading screen, not the signed-out landing page, until the account is verified", () => {
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1"); markedBeforePaint();
    const { rerender } = render(<HomePage />);
    expect(screen.getByRole("status").textContent).toBe("Checking your sign-in…");
    expect(hero()).toBeNull();
    expect(screen.queryByRole("button", { name: /Continue with Google|Preparing sign-in/ })).toBeNull();
    expect(restoring()).toBe(true);
    fixture.auth.user = { role: "passenger" }; fixture.auth.loading = false;
    rerender(<HomePage />);
    expect(screen.getByText("Opening your workspace…")).toBeTruthy();
    expect(fixture.replace).toHaveBeenCalledWith("/passenger");
    expect(restoring()).toBe(false);
  });

  it("also knows an account Firebase kept before this hint existed", () => {
    localStorage.setItem("firebase:authUser:synthetic-key:[DEFAULT]", "{}");
    render(<HomePage />);
    expect(screen.getByText("Checking your sign-in…")).toBeTruthy();
    expect(hero()).toBeNull();
  });

  it("shows the landing page once restoration finds the account signed out", () => {
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1"); markedBeforePaint();
    const { rerender } = render(<HomePage />);
    expect(hero()).toBeNull();
    fixture.auth.loading = false;
    rerender(<HomePage />);
    expect(hero()).toBeTruthy();
    expect((screen.getByRole("button", { name: "Continue with Google" }) as HTMLButtonElement).disabled).toBe(false);
    expect(restoring()).toBe(false);
  });

  it("gives up waiting after eight seconds and shows the landing page with its slow-sign-in notice", async () => {
    vi.useFakeTimers();
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1"); markedBeforePaint();
    const { rerender } = render(<HomePage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_SCREEN_MAX_MS - 1); });
    expect(hero()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(hero()).toBeTruthy();
    expect(restoring()).toBe(false);
    fixture.auth.restoreSlow = true;
    rerender(<HomePage />);
    expect(screen.getByRole("status").textContent).toContain("Still checking your sign-in");
    // Restoration finishing later still opens the workspace.
    Object.assign(fixture.auth, { restoreSlow: false, loading: false, user: { role: "admin" } });
    rerender(<HomePage />);
    expect(fixture.replace).toHaveBeenCalledWith("/admin");
  });

  it("shows the landing page at once when the sign-in code cannot load", () => {
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
    fixture.auth.loginError = "Sign-in could not load. Check your connection; retrying automatically.";
    render(<HomePage />);
    expect(hero()).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Sign-in could not load");
  });

  it("shows an access error, not the loading screen, once verification fails", () => {
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1"); markedBeforePaint();
    Object.assign(fixture.auth, { loading: false, roleError: "We could not verify your access. Check your connection; retrying automatically." });
    render(<HomePage />);
    expect(screen.getByText("Access could not be verified")).toBeTruthy();
    expect(screen.queryByText("Checking your sign-in…")).toBeNull();
    expect(restoring()).toBe(false);
  });

  it("shows a first visit the landing page at once", () => {
    render(<HomePage />);
    expect(hero()).toBeTruthy();
    expect(screen.queryByText("Checking your sign-in…")).toBeNull();
  });

  // The exported HTML is the landing page. Hydrating it must not drop the mark
  // (which would show the landing page) before the page has read the hint.
  it.each([
    ["a returning account", true, "Checking your sign-in…"],
    ["a first visit", false, "Continue with Google"],
  ] as const)("hydrates the exported landing page for %s without showing the wrong screen or a hydration error", async (_who, signedIn, shown) => {
    const { renderToString } = await import("react-dom/server");
    const { hydrateRoot } = await import("react-dom/client");
    const html = renderToString(<HomePage />);
    expect(html).toContain("Track your");
    if (signedIn) { localStorage.setItem(SIGNED_IN_HINT_KEY, "1"); markedBeforePaint(); }
    const changes: MutationRecord[] = [];
    const marks = new MutationObserver(records => { changes.push(...records); });
    marks.observe(document.documentElement, { attributes: true, attributeFilter: [RESTORING_ATTRIBUTE] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const container = document.body.appendChild(document.createElement("div"));
    container.innerHTML = html;
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => { root = hydrateRoot(container, <HomePage />); });
    expect(screen.getByText(shown)).toBeTruthy();
    changes.push(...marks.takeRecords());
    expect(changes).toEqual([]);
    expect(restoring()).toBe(signedIn);
    expect(errors).not.toHaveBeenCalled();
    act(() => root.unmount());
    container.remove(); marks.disconnect();
  });

  it("shows the landing page at once when browser storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    render(<HomePage />);
    expect(hero()).toBeTruthy();
  });
});

describe("install guide discoverability", () => {
  it("links signed-out visitors to the public install guide", () => {
    fixture.auth.loading = false;
    render(<HomePage />);
    const link = screen.getByRole("link", { name: "Install the app" });
    expect(link.getAttribute("href")).toBe("/install");
    expect(link.closest("footer")).not.toBeNull();
  });
});

describe("developer credit (#752)", () => {
  it("shows the credit in the sign-in footer without taking focus or clicks", () => {
    fixture.auth.loading = false;
    render(<HomePage />);
    const credit = screen.getByText(DEVELOPER_CREDIT);
    const footer = credit.closest("footer")!;
    expect(footer).not.toBeNull();
    // jsdom applies no stylesheet: e2e/admin-access/landing-layout.spec.ts checks
    // in a browser that the credit shows on every screen, centred under the install link.
    for (const token of ["transit-landing-credit", "pointer-events-none", "select-none", "text-xs"]) {
      expect(credit.classList.contains(token), token).toBe(true);
    }
    // Its own footer row in normal flow (owner, 15 Dec 2026), not laid over the
    // footer's bottom padding, where a phone's home indicator would cover it.
    for (const token of ["absolute", "hidden"]) expect(credit.classList.contains(token), token).toBe(false);
    expect(credit.parentElement).toBe(footer);
    const install = screen.getByRole("link", { name: "Install the app" });
    expect(install.compareDocumentPosition(credit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(credit.tabIndex).toBe(-1);
    expect(credit.querySelector("a, button")).toBeNull();
  });
  it("is not rendered while redirecting a signed-in user", () => {
    fixture.auth.user = { role: "passenger" }; fixture.auth.loading = false;
    render(<HomePage />);
    expect(screen.queryByText(DEVELOPER_CREDIT)).toBeNull();
  });
});
