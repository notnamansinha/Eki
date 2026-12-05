import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// iOS Safari zooms the page when a focused control computes below 16px (#672).
it("admin theme sets form controls to at least 1rem", () => {
  const css = readFileSync(join(__dirname, "theme.css"), "utf8");
  const rule = css.match(/\.admin-layout :is\(\.input-rc, input:not[^{]*\{([^}]*)\}/);
  expect(rule).not.toBeNull();
  const size = rule![1].match(/font-size:\s*([\d.]+)(rem|px)/);
  expect(size).not.toBeNull();
  const px = Number(size![1]) * (size![2] === "rem" ? 16 : 1);
  expect(px).toBeGreaterThanOrEqual(16);
});

it("CustomSelect does not use a sub-16px text class", () => {
  const src = readFileSync(join(__dirname, "../../components/ui/CustomSelect.tsx"), "utf8");
  expect(src).not.toMatch(/<select[\s\S]*?className=\{`[^`]*\btext-(xs|sm)\b/);
});
