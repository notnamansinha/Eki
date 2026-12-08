import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  INLINE_CSS_GZIP_BUDGET_BYTES,
  cssForInlining,
  inlineLandingCss,
  inlineStyleElement,
} from "./inline-landing-css.mjs";

const href = "/_next/static/chunks/app.css";
const css = '@font-face{src:url(../media/a.woff2)format("woff2")}.x{background:url("data:image/svg+xml,%3Csvg/%3E")}\n/*# sourceMappingURL=app.css.map*/';

const link = (name) => `<link rel="stylesheet" href="/_next/static/chunks/${name}" data-precedence="next"/>`;

/** A temporary export whose index.html is `html`, with each `sheets` entry under `_next/static/chunks/`. */
async function withExport(html, run, sheets = { "app.css": css }) {
  const outDir = await mkdtemp(path.join(tmpdir(), "eki-inline-css-"));
  try {
    const chunks = path.join(outDir, "_next", "static", "chunks");
    await mkdir(chunks, { recursive: true });
    for (const [name, text] of Object.entries(sheets)) await writeFile(path.join(chunks, name), text);
    await writeFile(path.join(outDir, "index.html"), html);
    await run(outDir);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

/** A stylesheet of about `bytes` gzipped bytes: random base64 barely compresses. */
function incompressibleCss(bytes) {
  return `.n{content:"${randomBytes(bytes).toString("base64")}"}`;
}

test("rewrites relative asset URLs and drops the source map comment", () => {
  const out = cssForInlining(css);
  assert.match(out, /url\(\/_next\/static\/media\/a\.woff2\)/);
  assert.doesNotMatch(out, /sourceMappingURL/);
  assert.match(out, /data:image\/svg\+xml/);
  assert.match(cssForInlining('.b{background:url( "../media/b.png" )}'), /url\( "\/_next\/static\/media\/b\.png" \)/);
});

test("cannot close the style element from inside the CSS", () => {
  assert.doesNotMatch(cssForInlining('.a:after{content:"</style><script>"}'), /<\/style/i);
});

test("keeps data-href and data-precedence so React inserts its late <link> next to it, in the same precedence", () => {
  assert.match(inlineStyleElement(href, css), /^<style data-href="\/_next\/static\/chunks\/app\.css" data-precedence="next">/);
});

// The inline CSS is served from `/`, not `/_next/static/chunks/`, so any
// relative url() would resolve against the page and load the wrong file.
for (const value of ["url(./x)", "url(x.png)", 'url( "../a" )']) {
  test(`refuses a relative ${value} left after rewriting`, () => {
    assert.throws(() => inlineStyleElement(href, `.a{background:${value}}`), /relative url\(\)/);
  });
}

test("accepts absolute, data:, http(s): and fragment url() values", () => {
  for (const value of ["url(/a.png)", "URL( '/b.png' )", 'url("data:image/svg+xml,%3Csvg (x)/%3E")', "url(https://x.test/a)", "url( http://x.test/a )", "url(#f)"]) {
    assert.doesNotThrow(() => inlineStyleElement(href, `.a{background:${value}}`), value);
  }
});

test("leaves the link when the stylesheet is over the gzip budget", async () => {
  const noise = Array.from({ length: 40000 }, (_, i) => `.c${i}{margin:${(i * 7919) % 997}px}`).join("");
  const html = `<html><head>${link("app.css")}</head></html>`;
  await withExport(html, async (outDir) => {
    assert.deepEqual(await inlineLandingCss(outDir), { inlined: 0, skipped: 1, alreadyInlined: false });
    assert.equal(await readFile(path.join(outDir, "index.html"), "utf8"), html);
  }, { "app.css": noise });
});

test("applies the gzip budget to the stylesheets together: two that each fit but not together stay links", async () => {
  const sheets = { "a.css": incompressibleCss(Math.round(INLINE_CSS_GZIP_BUDGET_BYTES * 0.6)), "b.css": incompressibleCss(Math.round(INLINE_CSS_GZIP_BUDGET_BYTES * 0.6)) };
  const sizes = Object.values(sheets).map((text) => gzipSync(text, { level: 9 }).length);
  assert.ok(sizes.every((size) => size < INLINE_CSS_GZIP_BUDGET_BYTES), `each sheet fits alone: ${sizes}`);
  assert.ok(sizes[0] + sizes[1] > INLINE_CSS_GZIP_BUDGET_BYTES, `together they do not: ${sizes}`);
  const html = `<html><head>${link("a.css")}${link("b.css")}</head></html>`;
  await withExport(html, async (outDir) => {
    assert.deepEqual(await inlineLandingCss(outDir), { inlined: 0, skipped: 2, alreadyInlined: false });
    assert.equal(await readFile(path.join(outDir, "index.html"), "utf8"), html);
  }, sheets);
});

test("inlines every stylesheet when they fit the budget together", async () => {
  const html = `<html><head>${link("a.css")}${link("b.css")}</head></html>`;
  await withExport(html, async (outDir) => {
    assert.deepEqual(await inlineLandingCss(outDir), { inlined: 2, skipped: 0, alreadyInlined: false });
    const after = await readFile(path.join(outDir, "index.html"), "utf8");
    assert.doesNotMatch(after, /<link rel="stylesheet"/);
    assert.match(after, /<style data-href="\/_next\/static\/chunks\/a\.css" data-precedence="next">\.a\{color:red\}<\/style><style data-href="\/_next\/static\/chunks\/b\.css"/);
  }, { "a.css": ".a{color:red}", "b.css": ".b{color:blue}" });
});

test("inlines the link, is idempotent, and fails loudly when the link is missing", async () => {
  const html = `<html><head>${link("app.css")}</head></html>`;
  await withExport(html, async (outDir) => {
    assert.deepEqual(await inlineLandingCss(outDir), { inlined: 1, skipped: 0, alreadyInlined: false });
    const after = await readFile(path.join(outDir, "index.html"), "utf8");
    assert.doesNotMatch(after, /<link rel="stylesheet"/);
    assert.match(after, /<style data-href=/);
    assert.equal((await inlineLandingCss(outDir)).alreadyInlined, true);
  });
  await withExport("<html><head></head></html>", async (outDir) => {
    await assert.rejects(inlineLandingCss(outDir), /no render-blocking/);
  });
});

// The inlined <style> on `/` has no hash or nonce: only `'unsafe-inline'` in
// style-src lets it apply. Browsers ignore `'unsafe-inline'` once the directive
// also lists a hash or a nonce, and a style-src-elem directive overrides
// style-src for <style> elements, so either change would leave the landing page
// unstyled. Keep this check while scripts/inline-landing-css.mjs is in the build.
test("the shipped CSP still allows the inline landing stylesheet", async () => {
  const firebase = JSON.parse(await readFile(new URL("../firebase.json", import.meta.url), "utf8"));
  const policies = firebase.hosting.headers.flatMap((rule) => rule.headers)
    .filter((header) => header.key === "Content-Security-Policy").map((header) => header.value);
  assert.ok(policies.length > 0, "firebase.json has no Content-Security-Policy");
  for (const policy of policies) {
    const directives = new Map(policy.split(";").map((directive) => directive.trim()).filter(Boolean)
      .map((directive) => { const [name, ...sources] = directive.split(/\s+/); return [name.toLowerCase(), sources]; }));
    assert.ok(directives.has("style-src"), policy);
    for (const name of ["style-src", "style-src-elem"].filter((directive) => directives.has(directive))) {
      const sources = directives.get(name);
      assert.ok(sources.includes("'unsafe-inline'"), `${name} must keep 'unsafe-inline': ${sources.join(" ")}`);
      assert.deepEqual(sources.filter((source) => /^'(?:sha256|sha384|sha512|nonce)-/i.test(source)), [], `${name} must not list a hash or nonce`);
    }
  }
});
