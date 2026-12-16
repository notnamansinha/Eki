/**
 * What `/` shows while sign-in restores.
 *
 * An installed app (an iPhone home-screen PWA on the 14 Dec 2026 ride) opens at
 * `/`. Firebase needs a moment to restore and verify a returning account, and
 * until then the page used to show the signed-out landing page ("Track your
 * campus bus / Continue with Google") to an account already signed in. When this
 * browser says it holds a sign-in, `/` shows a loading screen instead until the
 * account is verified, Firebase reports no account, or RESTORE_SCREEN_MAX_MS
 * passes. A first visit holds no sign-in and gets the landing page at once.
 *
 * Two parts read the same hint:
 * - SIGNED_IN_HINT_SCRIPT, inline in the root layout's head, marks `<html>`
 *   before the first paint, and globals.css hides the server-rendered landing
 *   page while that mark is there (for at most RESTORE_SCREEN_MAX_MS).
 * - The page reads hasSignedInHint() once React runs and shows the loading
 *   screen; it removes the mark as soon as it shows anything else.
 */

/** Set by the AuthProvider while Firebase reports an account; removed when it reports none or on sign-out. */
export const SIGNED_IN_HINT_KEY = "eki:signed-in";
/** The mark on `<html>` that hides the landing page before React runs. */
export const RESTORING_ATTRIBUTE = "data-eki-restoring";
/**
 * Longest the loading screen stays before the landing page shows anyway. The same
 * as useAuth's slow-restoration mark, so a slow restoration lands on the landing
 * page with its "Still checking your sign-in" notice. globals.css has the same
 * delay for the mark.
 */
export const RESTORE_SCREEN_MAX_MS = 8_000;
// Firebase's own record of a persisted account (browserLocalPersistence), for an
// account signed in before the hint existed.
const FIREBASE_ACCOUNT_PREFIX = "firebase:authUser:";

/** Whether this browser probably holds a signed-in account. Unreadable storage counts as no. */
export function hasSignedInHint(): boolean {
  try {
    const storage = window.localStorage;
    if (storage.getItem(SIGNED_IN_HINT_KEY) === "1") return true;
    for (let index = 0; index < storage.length; index++) {
      if (storage.key(index)?.startsWith(FIREBASE_ACCOUNT_PREFIX)) return true;
    }
  } catch { /* Blocked storage: no hint, so the landing page shows at once. */ }
  return false;
}

/**
 * hasSignedInHint() before the first paint, marking `<html>` on `/` only. A
 * constant: the build hashes it into the CSP's script-src (scripts/update-csp.mjs).
 */
export const SIGNED_IN_HINT_SCRIPT =
  "(function(){try{var s=localStorage,h=s.getItem(" + JSON.stringify(SIGNED_IN_HINT_KEY) + ")===\"1\";" +
  "for(var i=0;!h&&i<s.length;i++)h=(s.key(i)||\"\").indexOf(" + JSON.stringify(FIREBASE_ACCOUNT_PREFIX) + ")===0;" +
  "if(h&&location.pathname===\"/\")document.documentElement.setAttribute(" + JSON.stringify(RESTORING_ATTRIBUTE) + ",\"\")}catch(e){}})()";

export type LandingView = "access-error" | "signed-in" | "restoring" | "landing";

export interface LandingState {
  /** A verified account (useAuth's user). */
  signedIn: boolean;
  loading: boolean;
  roleError: string | null;
  loginError: string | null;
  restoreSlow: boolean;
  /** hasSignedInHint() on the client; false until React has read it. */
  signedInHint: boolean;
  /** The loading screen has shown for RESTORE_SCREEN_MAX_MS. */
  waitedTooLong: boolean;
}

export function landingView(state: LandingState): LandingView {
  if (!state.loading && state.roleError) return "access-error";
  if (state.signedIn) return "signed-in";
  // A sign-in code that cannot load, or a slow restoration, is explained on the landing page.
  if (state.signedInHint && state.loading && !state.loginError && !state.restoreSlow && !state.waitedTooLong) {
    return "restoring";
  }
  return "landing";
}
