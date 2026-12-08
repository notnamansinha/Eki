import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cssForInlining, inlineLandingCss, inlineStyleElement } from "./inline-landing-css.mjs";

const href = "/_next/static/chunks/app.css";
const css = '@font-face{src:url(../media/a.woff2)format("woff2")}.x{background:url("data:image/svg+xml,%3Csvg/%3E")}\n/*# sourceMappingURL=app.css.map*/';

async function withExport(html, run) {
  const outDir = await mkdtemp(path.join(tmpdir(), "eki-inline-css-"));
  try {
    await mkdir(path.join(outDir, "_next", "static", "chunks"), { recursive: true });
    await writeFile(path.join(outDir, "_next", "static", "chunks", "app.css"), css);
    await writeFile(path.join(outDir, "index.html"), html);
    await run(outDir);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

test("rewrites relative asset URLs and drops the source map comment", () => {
  const out = cssForInlining(css);
  assert.match(out, /url\(\/_next\/static\/media\/a\.woff2\)/);
  assert.doesNotMatch(out, /sourceMappingURL/);
  assert.match(out, /data:image\/svg\+xml/);
});

test("cannot close the style element from inside the CSS", () => {
  assert.doesNotMatch(cssForInlining('.a:after{content:"</style><script>"}'), /<\/style/i);
});

test("keeps data-precedence and uses data-href so React adopts the element", () => {
  assert.match(inlineStyleElement(href, css), /^<style data-href="\/_next\/static\/chunks\/app\.css" data-precedence="next">/);
});

test("returns null over the gzip budget", () => {
  const noise = Array.from({ length: 40000 }, (_, i) => `.c${i}{margin:${(i * 7919) % 997}px}`).join("");
  assert.equal(inlineStyleElement(href, noise), null);
});

test("inlines the link, is idempotent, and fails loudly when the link is missing", async () => {
  const html = `<html><head><link rel="stylesheet" href="${href}" data-precedence="next"/></head></html>`;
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
