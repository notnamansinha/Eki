// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESTORE_SCREEN_MAX_MS, RESTORING_ATTRIBUTE, SIGNED_IN_HINT_KEY, SIGNED_IN_HINT_SCRIPT,
  hasSignedInHint, landingView, type LandingState,
} from "./landingView";

// Installed app, 14 Dec 2026: an iPhone home-screen cold start showed "Track your campus bus /
// Continue with Google" for about a second to an account that was already signed in.
const settled: LandingState = { signedIn: false, loading: false, roleError: null, loginError: null, restoreSlow: false, signedInHint: false, waitedTooLong: false };
const restoring: LandingState = { ...settled, loading: true, signedInHint: true };

describe("landingView", () => {
  it("shows a returning signed-in account a loading screen, not the landing page, while sign-in restores", () => {
    expect(landingView(restoring)).toBe("restoring");
  });

  it("shows a first visit the landing page at once", () => {
    expect(landingView({ ...settled, loading: true })).toBe("landing");
    expect(landingView(settled)).toBe("landing");
  });

  it.each([
    ["sign-in restored no account (the hint was stale)", { loading: false }],
    ["the loading screen has waited long enough", { waitedTooLong: true }],
    ["restoration is slow (the landing page explains it)", { restoreSlow: true }],
    ["the sign-in code could not load (the landing page shows why)", { loginError: "Sign-in could not load. Check your connection; retrying automatically." }],
  ] as const)("falls back to the landing page when %s", (_why, change) => {
    expect(landingView({ ...restoring, ...change })).toBe("landing");
  });

  it("shows a verified account the redirect screen, whatever the hint", () => {
    expect(landingView({ ...restoring, signedIn: true })).toBe("signed-in");
    expect(landingView({ ...settled, signedIn: true })).toBe("signed-in");
    expect(landingView({ ...settled, signedIn: true, loading: true })).toBe("signed-in");
  });

  it("shows an access error once verification has finished, and the loading screen while it is still running", () => {
    expect(landingView({ ...settled, signedInHint: true, roleError: "We could not verify your access." })).toBe("access-error");
    expect(landingView({ ...restoring, roleError: "We could not verify your access." })).toBe("restoring");
  });
});

describe("the sign-in hint", () => {
  beforeEach(() => { localStorage.clear(); document.documentElement.removeAttribute(RESTORING_ATTRIBUTE); });
  afterEach(() => { vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); });

  const storageStates: Array<[string, () => void, boolean]> = [
    ["empty storage (a first visit)", () => {}, false],
    ["the provider's hint", () => localStorage.setItem(SIGNED_IN_HINT_KEY, "1"), true],
    ["a cleared hint value", () => localStorage.setItem(SIGNED_IN_HINT_KEY, "0"), false],
    // An account signed in before the hint existed: Firebase's own persisted user.
    ["Firebase's persisted account", () => localStorage.setItem("firebase:authUser:synthetic-key:[DEFAULT]", "{}"), true],
    // Kept by a signed-out browser (another account's role, the last workspace): not a session.
    ["only role and workspace memory", () => { localStorage.setItem("eki:role:old", "passenger"); localStorage.setItem("eki:last-workspace", "/passenger"); }, false],
  ];

  it.each(storageStates)("reads %s the same in the page and in the script that runs before it paints", (_what, arrange, expected) => {
    arrange();
    expect(hasSignedInHint()).toBe(expected);
    new Function(SIGNED_IN_HINT_SCRIPT)();
    expect(document.documentElement.hasAttribute(RESTORING_ATTRIBUTE)).toBe(expected);
  });

  it("marks only the landing page, never another route", () => {
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
    window.history.replaceState(null, "", "/passenger");
    new Function(SIGNED_IN_HINT_SCRIPT)();
    expect(document.documentElement.hasAttribute(RESTORING_ATTRIBUTE)).toBe(false);
  });

  it("treats blocked storage as no hint, in the page and in the script", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    expect(hasSignedInHint()).toBe(false);
    expect(() => new Function(SIGNED_IN_HINT_SCRIPT)()).not.toThrow();
    expect(document.documentElement.hasAttribute(RESTORING_ATTRIBUTE)).toBe(false);
  });

  // The script is hashed into the CSP by the build (scripts/update-csp.mjs): it must be one
  // constant, with nothing from the page or the account in it.
  it("is a constant with no markup that could end the script element, and leaves no globals behind", () => {
    expect(SIGNED_IN_HINT_SCRIPT).not.toMatch(/<\/?script|<!--/i);
    expect(SIGNED_IN_HINT_SCRIPT.length).toBeLessThan(400);
    localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
    const before = new Set(Object.keys(window));
    window.eval(SIGNED_IN_HINT_SCRIPT);
    expect(Object.keys(window).filter(key => !before.has(key))).toEqual([]);
    expect(document.documentElement.hasAttribute(RESTORING_ATTRIBUTE)).toBe(true);
  });
});

describe("before the first paint", () => {
  const source = (path: string) => readFileSync(join(__dirname, path), "utf8");

  it("runs the hint script in the root layout's head, before the landing page", () => {
    const layout = source("../app/layout.tsx");
    const head = layout.slice(layout.indexOf("<head>"), layout.indexOf("</head>"));
    expect(head).toContain("dangerouslySetInnerHTML={{ __html: SIGNED_IN_HINT_SCRIPT }}");
  });

  it("hides the landing page while the hint is set, and shows it anyway after the loading screen's limit", () => {
    const css = source("../app/globals.css");
    const rule = /html\[data-eki-restoring\] \.transit-landing \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("visibility: hidden");
    expect(rule).toContain(`${RESTORE_SCREEN_MAX_MS / 1000}s forwards`);
    expect(css).toMatch(/@keyframes eki-restoring-reveal \{\s*to \{ visibility: visible; \}\s*\}/);
  });
});
