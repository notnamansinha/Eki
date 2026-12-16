"use client";

import { Loader2 } from "lucide-react";
import Image from "next/image";
import { useAuth } from "@/hooks/useAuth";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import TransitArtwork from "@/components/shared/TransitArtwork";
import InstallGuideLink from "@/components/shared/InstallGuideLink";
import { DEVELOPER_CREDIT } from "@/config/branding";
import { RESTORE_SCREEN_MAX_MS, RESTORING_ATTRIBUTE, hasSignedInHint, landingView } from "@/lib/landingView";

const WORKSPACES = ["/admin", "/passenger"] as const;

function readSavedWorkspace(): string | null {
  try { return window.localStorage.getItem("eki:last-workspace"); } catch { return null; }
}

function canOpenWorkspace(role: string | null, path: string): boolean {
  if (role === "admin") return WORKSPACES.includes(path as (typeof WORKSPACES)[number]);
  return path === "/passenger";
}

const subscribeNothing = () => () => {};
// Unknown while hydrating: the server-rendered landing page stays, hidden by the
// head script's mark when this browser holds a sign-in, until React reads the hint.
const hintUnknown = () => null;

export default function HomePage() {
  const {
    user,
    loading,
    restoreSlow,
    roleError,
    loginReady,
    loginError,
    loginFallbackAvailable,
    loginLoading,
    loginWithGoogle,
    loginWithGoogleRedirect,
    logout,
    refreshAccess,
  } = useAuth();
  const router = useRouter();
  const [redirectDelayed, setRedirectDelayed] = useState(false);
  // A disabled sign-in button must never be the only thing on the page.
  const loginStalled = !user && !roleError && !loginReady && !loginError;
  const [loginStallVisible, setLoginStallVisible] = useState(false);

  useEffect(() => {
    if (!loginStalled) return;
    const timer = window.setTimeout(() => setLoginStallVisible(true), 10_000);
    return () => {
      window.clearTimeout(timer);
      setLoginStallVisible(false);
    };
  }, [loginStalled]);

  useEffect(() => {
    if (!user) return;
    const timer = window.setTimeout(() => setRedirectDelayed(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [user]);

  useEffect(() => {
    if (!loading && user && !roleError) {
      const savedPath = readSavedWorkspace();
      const fallbackPath = user.role === "admin" ? "/admin" : "/passenger";
      router.replace(
        savedPath && canOpenWorkspace(user.role, savedPath)
          ? savedPath
          : fallbackPath,
      );
    }
  }, [user, loading, roleError, router]);

  // A returning account sees a loading screen, not the signed-out landing page,
  // while sign-in restores (installed-app cold start, 14 Dec 2026 ride).
  const signedInHint = useSyncExternalStore<boolean | null>(subscribeNothing, hasSignedInHint, hintUnknown);
  const [waitedTooLong, setWaitedTooLong] = useState(false);
  const view = landingView({
    signedIn: user !== null, loading, roleError, loginError, restoreSlow, signedInHint: signedInHint === true, waitedTooLong,
  });
  const restoring = view === "restoring";

  useEffect(() => {
    if (!restoring) return;
    const timer = window.setTimeout(() => setWaitedTooLong(true), RESTORE_SCREEN_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [restoring]);

  // The head script's mark hides the landing page; drop it once the page shows anything else.
  useLayoutEffect(() => {
    if (signedInHint !== null && !restoring) document.documentElement.removeAttribute(RESTORING_ATTRIBUTE);
  }, [signedInHint, restoring]);
  useLayoutEffect(() => () => document.documentElement.removeAttribute(RESTORING_ATTRIBUTE), []);

  if (view === "access-error") {
    return (
      <main className="min-h-dvh flex flex-col items-center justify-center gap-4 px-6 text-center bg-black text-white" role="alert">
        <h1 className="text-xl font-semibold">Access could not be verified</h1>
        <p>{roleError}</p>
        <div className="flex items-center gap-4">
          <button type="button" className="btn-primary px-5 py-2.5" onClick={() => void refreshAccess()}>Try again</button>
          {/* A revoked, deleted or unsynchronized account must be able to switch accounts. */}
          <button type="button" className="text-sm font-semibold underline underline-offset-4" onClick={() => void logout()}>Sign out</button>
          <button type="button" className="text-sm font-semibold underline underline-offset-4" onClick={() => window.location.reload()}>Reload</button>
        </div>
      </main>
    );
  }

  // Only replace the page with a redirect spinner once we KNOW there's a
  // signed-in user. Do NOT block on `loading` — that hides the hero and
  // tanks LCP by 7–22 seconds in Lighthouse while Firebase Auth initialises.
  // The one exception is a browser that holds a sign-in (landingView.ts), never
  // a first visit, and only for RESTORE_SCREEN_MAX_MS.
  if (view === "signed-in") {
    return (
      <main className="min-h-dvh flex flex-col items-center justify-center gap-3 bg-black text-white">
        <Loader2 className="w-6 h-6 animate-spin" />
        <p className="text-sm text-white/80">
          {loading ? "Finishing your sign-in…" : "Opening your workspace…"}
        </p>
        {redirectDelayed && (
          <button type="button" className="text-sm underline underline-offset-4" onClick={() => window.location.reload()}>
            Try reloading
          </button>
        )}
      </main>
    );
  }

  if (restoring) {
    return (
      <main className="min-h-dvh flex flex-col items-center justify-center gap-3 bg-black text-white">
        <Loader2 className="w-6 h-6 animate-spin" aria-hidden="true" />
        <p className="text-sm text-white/80" role="status">Checking your sign-in…</p>
      </main>
    );
  }

  return (
    <main className="transit-landing relative isolate min-h-dvh w-full flex flex-col bg-black">
      <TransitArtwork landing />

      <section className="transit-landing-content relative z-10 flex-1 flex flex-col items-center justify-center text-center px-6 md:px-12 w-full max-w-5xl mx-auto py-6">
        <h1
          className="font-black leading-[1.05] text-white w-full mx-auto"
          style={{
            letterSpacing: "0.5px",
            textShadow: "0 2px 8px rgba(0,0,0,0.48)",
            WebkitTextStroke: "1px rgba(255,255,255,0.08)",
          }}
        >
          Track your<br className="hidden md:block" /> campus bus
        </h1>

        <p
          className="text-white text-balance max-w-[30em] mx-auto font-medium"
          style={{
            letterSpacing: "0.2px",
            textShadow: "0 2px 8px rgba(0,0,0,0.45)",
          }}
        >
          View University bus routes and available bus locations<br />{" "}
          Arrival estimates depend on live service data
        </p>

        {/* Static fallback (#512): without JavaScript sign-in never becomes ready. */}
        <noscript>
          <div role="note" aria-label="JavaScript is turned off" className="max-w-md mx-auto rounded-3xl bg-black/70 px-6 py-5 text-white text-balance shadow-xl">
            <p className="text-lg font-bold">Eki needs JavaScript</p>
            <p className="mt-2 text-sm">
              Sign-in and live bus locations run in your browser. Turn on JavaScript for this site in your
              browser settings, then reload this page.
            </p>
          </div>
        </noscript>
        <div className="flex flex-col sm:flex-row w-full sm:w-auto gap-4 [@media(scripting:none)]:hidden">
          <button
            type="button"
            onClick={loginWithGoogle}
            disabled={loginLoading || !loginReady}
            className="flex items-center justify-center gap-3 px-5 sm:px-10 py-5 text-lg font-bold bg-white text-black rounded-[2.125rem] text-balance hover:bg-gray-200 active:scale-95 transition-transform disabled:opacity-60 shadow-xl"
          >
            {loginLoading || !loginReady ? (
              <Loader2 className="size-6 animate-spin" aria-hidden="true" />
            ) : (
              <Image src="/google-g.svg" width={20} height={20} className="shrink-0" alt="" />
            )}
            <span>{loginLoading ? "Opening Google…" : loginReady ? "Continue with Google" : "Preparing sign-in…"}</span>
          </button>
        </div>
        <div className="mt-3 text-sm text-white drop-shadow-md">
          For campus travel information, contact{" "}
          <a
            href="https://ahduni.edu.in/academics/schools-centres/office-of-the-dean-of-students/getting-around/"
            className="font-semibold underline underline-offset-4"
            target="_blank"
            rel="noreferrer"
          >
            Campus Operations
          </a>
        </div>
        {loginReady && loginFallbackAvailable && (
          <button
            type="button"
            onClick={loginWithGoogleRedirect}
            className="mt-4 text-sm font-semibold text-white underline underline-offset-4"
          >
            Continue with full-page Google sign-in
          </button>
        )}
        {loginError && (
          <div className="mt-4 flex flex-col items-center gap-2">
            <p className="max-w-lg text-sm text-white" role="alert">{loginError}</p>
          </div>
        )}
        {!roleError && (restoreSlow || (loginStalled && loginStallVisible)) && (
          <div className="mt-4 flex flex-col items-center gap-2">
            <p className="max-w-lg text-sm text-white" role="status">
              {restoreSlow
                ? "Still checking your sign-in. The connection looks slow; this continues on its own."
                : "Sign-in is still loading."}
            </p>
            <button type="button" className="text-sm font-semibold text-white underline underline-offset-4" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        )}
      </section>

      {/* A grid, so the install link and the developer credit under it (#752)
          sit exactly on the page's centre line; globals.css places each item. */}
      <footer className="transit-landing-footer relative z-10 w-full pb-8 px-6 md:px-12 text-white">
        <span className="transit-landing-copyright text-xs font-bold drop-shadow-md">© 2026 Eki Transit</span>
        <span className="transit-landing-install"><InstallGuideLink /></span>
        <span className="transit-landing-place text-xs font-bold uppercase tracking-widest drop-shadow-md">Ahmedabad, India</span>
        <p className="transit-landing-credit pointer-events-none select-none text-center text-xs leading-none text-white drop-shadow-md">
          {DEVELOPER_CREDIT}
        </p>
      </footer>
    </main>
  );
}
