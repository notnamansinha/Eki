/**
 * inline-landing-css.mjs — Post-build step (#498): inline the landing page's
 * render-blocking stylesheet into `out/index.html`.
 *
 * On `/` the hero heading is the largest contentful paint and FCP equals LCP,
 * and the browser cannot paint until the external stylesheet arrives: one more
 * network round trip after the HTML. On the Android lab profile (562.5 ms RTT)
 * that round trip is most of the LCP time. Replacing the `<link>` with a
 * `<style>` that carries the same CSS removes it, at the price of the
 * stylesheet's gzipped bytes in the HTML (it is not cached separately for `/`;
 * other routes keep their own `<link>`).
 *
 * This removes the wait from the first paint only. React does not adopt the
 * `<style>`: during the hydration render it looks for
 * `link[rel="stylesheet"][href=…]`, finds none, adds its own
 * `<link rel="preload" as="style">` for the same file and holds the hydration
 * commit until that file has loaded; then it inserts a `<link rel="stylesheet">`
 * after the last element of the same precedence. The `<style>` keeps
 * `data-precedence="next"` so that late link lands next to it, and `data-href`
 * names the file it came from. Relative `url(../media/...)` references are
 * rewritten to absolute `/_next/static/media/...` paths because the stylesheet
 * no longer lives under `/_next/static/chunks/`, and any other relative `url()`
 * fails the build. The CSP already allows inline styles
 * (`style-src 'unsafe-inline'`), so no hash is needed;
 * `inline-landing-css.test.mjs` checks that it stays that way.
 *
 * Only index.html is changed. The step is idempotent, and refuses (leaves every
 * link in place and exits 0) when the stylesheets together are larger than the
 * gzip budget, so a growing stylesheet falls back to the previous behaviour
 * instead of bloating the HTML. It runs after compile-hints and before
 * generate-sw and update-csp, which read the final index.html.
 */
import { readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/**
 * Gzip budget for all the stylesheets that `/` links, added together (17.3 KiB
 * when this was set). Over it, none is inlined.
 */
export const INLINE_CSS_GZIP_BUDGET_BYTES = 24 * 1024;

const LINK = /<link rel="stylesheet" href="(\/_next\/static\/chunks\/[\w.-]+\.css)" data-precedence="next"\/>/g;

/** Every `url(...)` value, with optional whitespace and quotes around it. */
const URL_VALUE = /url\(\s*(["']?)(.*?)\1\s*\)/gis;

/** URL values that still resolve the same from `/`. */
const LOCATION_INDEPENDENT_URL = /^(?:\/|data:|https?:|#)/i;

/** Make a chunk's CSS valid when served from `/`: absolute asset URLs, no source map comment. */
export function cssForInlining(css) {
  return css
    .replace(/url\((\s*["']?)\.\.\/media\//gi, "url($1/_next/static/media/")
    .replace(/\/\*# sourceMappingURL=[^*]*\*\/\s*$/, "")
    .replace(/<\/style/gi, "<\\/style");
}

/** The `url()` values in `css` that would resolve against the page instead of the stylesheet. */
export function relativeUrls(css) {
  return [...css.matchAll(URL_VALUE)].map(([, , value]) => value.trim()).filter((value) => !LOCATION_INDEPENDENT_URL.test(value));
}

/** The inline element for a stylesheet chunk. Throws when a relative `url()` is left after rewriting. */
export function inlineStyleElement(href, css) {
  const text = cssForInlining(css);
  const relative = relativeUrls(text);
  if (relative.length > 0) throw new Error(`${href}: relative url() left after rewriting: ${relative.join(", ")}`);
  return `<style data-href="${href}" data-precedence="next">${text}</style>`;
}

/** Returns how many stylesheets were inlined or skipped; writes index.html only when it inlines them. */
export async function inlineLandingCss(outDir) {
  const file = path.join(outDir, "index.html");
  const html = await readFile(file, "utf8");
  const matches = [...html.matchAll(LINK)];
  if (matches.length === 0) {
    if (/<style data-href="\/_next\/static\/chunks\/[\w.-]+\.css" data-precedence="next">/.test(html)) {
      return { inlined: 0, skipped: 0, alreadyInlined: true };
    }
    throw new Error("index.html has no render-blocking /_next/static/chunks/*.css link. Did the Next.js export format change?");
  }
  const sheets = [];
  for (const [tag, href] of matches) {
    const css = await readFile(path.join(outDir, ...href.split("/").filter(Boolean)), "utf8");
    sheets.push({ tag, element: inlineStyleElement(href, css) });
  }
  // All or nothing: the HTML carries the stylesheets together, and a partly
  // inlined page would still wait for the remaining link before its first paint.
  const gzipBytes = sheets.reduce((sum, { element }) => sum + gzipSync(element, { level: 9 }).length, 0);
  if (gzipBytes > INLINE_CSS_GZIP_BUDGET_BYTES) return { inlined: 0, skipped: sheets.length, alreadyInlined: false };
  let next = html;
  for (const { tag, element } of sheets) next = next.replace(tag, () => element);
  await writeFile(file, next);
  return { inlined: sheets.length, skipped: 0, alreadyInlined: false };
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const outDir = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "..", "frontend", "out"));
  const result = await inlineLandingCss(outDir);
  const html = await readFile(path.join(outDir, "index.html"));
  console.log(
    `Inline landing CSS: ${result.inlined} inlined, ${result.skipped} over budget${result.alreadyInlined ? " (already inlined)" : ""}; ` +
      `index.html ${(gzipSync(html, { level: 9 }).length / 1024).toFixed(1)} KiB gzip.`,
  );
}
