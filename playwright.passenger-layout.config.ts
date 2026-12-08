import { defineConfig } from "@playwright/test";
const qaPort = Number(process.env.EKI_QA_PORT || 3100);
const baseURL = `http://127.0.0.1:${qaPort}`;
// map-chrome.spec.ts measures the map framing on the demo-ride fixture, which has the real
// From/To dock and a projected camera (e2e/demo-ride); the placeholder dock here has no height.
// That fixture gets the port after EKI_QA_PORT, not demo-ride's 3131, so it can run beside
// playwright.demo-ride.config.ts, and always the synthetic map: EKI_DEMO_ENV_FILE (real tiles,
// served on localhost:3001) would move it off the URL this config waits on.
const mapChromePort = qaPort + 1;
const mapChromeURL = `http://127.0.0.1:${mapChromePort}`;
const layoutOnly = { testIgnore: /map-chrome\.spec\.ts/ };
// Playwright starts every web server before any project runs. Start the demo-ride fixture only
// when a map-chrome project can run: no --project filter, or one that names or globs it.
const projectFilters = process.argv.flatMap((arg, i, all) =>
  arg === "--project" ? [all[i + 1] ?? ""] : arg.startsWith("--project=") ? [arg.slice("--project=".length)] : []);
const runsMapChrome = projectFilters.length === 0 || projectFilters.some(name => name.includes("map-chrome") || name.includes("*"));

export default defineConfig({
  testDir: "./e2e/passenger-layout", workers: 1, timeout: 30_000,
  outputDir: "artifacts/passenger-layout",
  use: { baseURL, trace: "retain-on-failure" },
  webServer: [
    { command: "node node_modules/vite/bin/vite.js --config e2e/fixtures/vite.config.mts",
      url: baseURL, reuseExistingServer: false },
    ...(runsMapChrome ? [{ command: "node node_modules/vite/bin/vite.js --config e2e/demo-ride/vite.config.mts",
      url: mapChromeURL, reuseExistingServer: false,
      env: { EKI_DEMO_PORT: String(mapChromePort), EKI_DEMO_ENV_FILE: "" } }] : []),
  ],
  projects: [
    { name: "narrow", ...layoutOnly, use: { viewport: { width: 360, height: 800 }, hasTouch: true } },
    { name: "mobile", ...layoutOnly, use: { viewport: { width: 390, height: 844 }, hasTouch: true } },
    { name: "reported-phone", ...layoutOnly, use: { viewport: { width: 440, height: 956 }, hasTouch: true } },
    { name: "short-desktop", ...layoutOnly, use: { viewport: { width: 1280, height: 585 } } },
    { name: "desktop", ...layoutOnly, use: { viewport: { width: 1280, height: 800 } } },
    // The #673 viewport matrix: phone, tablet and the short desktop of the first live ride.
    { name: "map-chrome-375x812", testMatch: /map-chrome\.spec\.ts/, use: { baseURL: mapChromeURL, viewport: { width: 375, height: 812 }, hasTouch: true } },
    { name: "map-chrome-768x1024", testMatch: /map-chrome\.spec\.ts/, use: { baseURL: mapChromeURL, viewport: { width: 768, height: 1024 }, hasTouch: true } },
    { name: "map-chrome-1280x585", testMatch: /map-chrome\.spec\.ts/, use: { baseURL: mapChromeURL, viewport: { width: 1280, height: 585 } } },
  ],
});
