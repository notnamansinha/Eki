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
 * The element keeps `data-precedence` and uses `data-href`, which is the shape
 * React 19 writes for an inline `precedence` style, so hydration adopts it
 * instead of fetching the stylesheet again. Relative `url(../media/...)`
 * references are rewritten to absolute `/_next/static/media/...` paths because
 * the stylesheet no longer lives under `/_next/static/chunks/`. The CSP already
 * allows inline styles (`style-src 'unsafe-inline'`), so no hash is needed.
 *
 * Only index.html is changed. The step is idempotent, and refuses (leaves the
 * link in place and exits 0) when the CSS is larger than the gzip budget, so a
 * growing stylesheet falls back to the previous behaviour instead of bloating
 * the HTML. It runs after compile-hints and before generate-sw, which
 * fingerprints the final files.
 */
import { readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/** Gzip budget for the stylesheet that is inlined (it was 17.3 KiB when this was set). */
export const INLINE_CSS_GZIP_BUDGET_BYTES = 24 * 1024;

const LINK = /<link rel="stylesheet" href="(\/_next\/static\/chunks\/[\w.-]+\.css)" data-precedence="next"\/>/g;

/** Make a chunk's CSS valid when served from `/`: absolute asset URLs, no source map comment. */
export function cssForInlining(css) {
  return css
    .replace(/url\((["']?)\.\.\/media\//g, "url($1/_next/static/media/")
    .replace(/\/\*# sourceMappingURL=[^*]*\*\/\s*$/, "")
    .replace(/<\/style/gi, "<\\/style");
}

/** The inline element for a stylesheet chunk, or null when it would exceed the budget. */
export function inlineStyleElement(href, css) {
  const text = cssForInlining(css);
  if (/url\((["']?)\.\.\//.test(text)) throw new Error(`${href}: relative url() left after rewriting.`);
  if (gzipSync(text, { level: 9 }).length > INLINE_CSS_GZIP_BUDGET_BYTES) return null;
  return `<style data-href="${href}" data-precedence="next">${text}</style>`;
}

/** Returns the new HTML and how many stylesheets were inlined or skipped. */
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
  let inlined = 0;
  let skipped = 0;
  let next = html;
  for (const [tag, href] of matches) {
    const css = await readFile(path.join(outDir, ...href.split("/").filter(Boolean)), "utf8");
    const element = inlineStyleElement(href, css);
    if (element === null) {
      skipped++;
      continue;
    }
    next = next.replace(tag, () => element);
    inlined++;
  }
  if (inlined > 0) await writeFile(file, next);
  return { inlined, skipped, alreadyInlined: false };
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
