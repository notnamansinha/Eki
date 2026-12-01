import { expect, test } from "@playwright/test";
import { backToHome, trackRoute } from "./liveRoutes";

async function scenario(page: import("@playwright/test").Page, value: string) {
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
  await page.getByLabel("QA scenario").selectOption(value);
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
}
// Every element a screen reader treats as a live region.
const LIVE_REGIONS = '[role="status"], [role="alert"], [role="log"], [aria-live]:not([aria-live="off"])';
// Remember the header's live region, so a later check can tell whether it was there before the change.
async function rememberTrackingStatus(page: import("@playwright/test").Page) {
  const status = page.locator("[data-tracking-status]");
  // No retry: the region has to be there, empty, at this moment, before the change.
  expect(await status.count()).toBe(1);
  expect(await status.textContent()).toBe("");
  await status.evaluate(region => { (window as unknown as { trackingStatus: Element }).trackingStatus = region; });
}
// The text of the remembered region if it is still mounted, so a newly inserted region does not count.
const rememberedTrackingStatusText = (page: import("@playwright/test").Page) => page.evaluate(() => {
  const region = (window as unknown as { trackingStatus?: Element }).trackingStatus;
  return region?.isConnected ? region.textContent : null;
});
async function fullMap(page: import("@playwright/test").Page) {
  const frame = (await page.locator("[data-passenger-tracking]").boundingBox())!;
  const map = (await page.locator("[data-passenger-map]").boundingBox())!;
  expect(map.y).toBeCloseTo(frame.y, 0);
  expect(map.height).toBeCloseTo(frame.height, 0);
  expect(frame.y).toBeGreaterThanOrEqual(0);
}
test("reconnecting retains a full map and paused tracking without new ride controls", async ({ page }, info) => {
  await page.goto("/");
  await trackRoute(page);
  await scenario(page, "reconnecting");
  await expect(page.getByText("Reconnecting to live bus data…",{exact:true})).toBeVisible();
  await expect(page.getByText("Live tracking paused", { exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Destination station" })).toHaveCount(0);
  // No From → To bar either (this fixture's placeholder for it names the session).
  await expect(page.getByText("Isolated map or panel qa-session", { exact: true })).toHaveCount(0);
  await fullMap(page);
  await backToHome(page);
  await expect(page.getByRole("button", { name: "Track QA route", exact: true })).toHaveCount(0);
  await page.screenshot({path:info.outputPath("reconnecting-header.png")});
});

// Before the ride starts, or while its direction is pending, the status card only says so and
// the stops are chosen in the From → To bar, as on a live ride (1 Dec 2026: Bus01 still showed
// the old destination dropdown). This fixture replaces the bar with a placeholder that names the
// session; e2e/passenger-progress renders the real one and checks its picker above the notices.
for (const [value, status, session] of [["pending", "Direction pending", "qa-session"], ["device", "Bus online · service not started", ""]] as const) {
  test(`a ${value === "device" ? "bus with no ride" : "ride with its direction pending"} gets the From → To bar, not a dropdown in the status card`, async ({ page }) => {
    await page.goto(`/?scenario=${value}`);
    await trackRoute(page);
    await expect(page.getByText(status, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(`Isolated map or panel ${session}`.trim(), { exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Destination station" })).toHaveCount(0);
    await fullMap(page);
  });
}

test("location delay stays below variable ride controls and clears on recovery", async ({ page }, info) => {
  await page.clock.install();
  await page.goto("/");
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
  await page.getByLabel("QA scenario").selectOption("multiple");
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
  await trackRoute(page);
  const warning = page.locator("[data-map-notices]").getByText("Live tracking lost", { exact: true });
  await expect(page.getByLabel("Synthetic map", { exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
  // Silence alone (no snapshot, no backend) crosses the 30 s threshold.
  await page.clock.runFor(31_000);
  await expect(warning).toBeVisible();
  // Visibility alone does not establish that another layer leaves text readable.
  const header = page.getByRole("button", { name: "Back to home", exact: true }).locator("..").locator("..");
  // The header grows when tracking is lost; the notice inset follows it on the next layout pass.
  await expect.poll(async () => {
    const headerBox = (await header.boundingBox())!;
    return (await warning.boundingBox())!.y - (headerBox.y + headerBox.height);
  }).toBeGreaterThanOrEqual(0);
  await fullMap(page);
  expect(await warning.evaluate(element => {
    const box = element.getBoundingClientRect();
    // Notices deliberately pass pointer events through to the map. Enable
    // hit testing only for this visual occlusion probe; preserve layout/stacking.
    const prior = element.style.pointerEvents;
    try {
      element.style.pointerEvents = "auto";
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return top === element || element.contains(top);
    } finally { element.style.pointerEvents = prior; }
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await expect(page.getByRole("button", { name: "Route timeline", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("location-delay.png"), fullPage: true });
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
  await page.getByLabel("QA scenario").selectOption("reverse");
  await expect(warning).toHaveCount(0);
});

test("an offline ride disappears like an offline device and returns on fresh telemetry", async ({ page }) => {
  await page.goto("/");
  await trackRoute(page);
  await scenario(page, "offline");
  // Once its receiver is offline the ride is not shown at all, even to a viewer already tracking it.
  await expect(page.getByText("Waiting for live bus data…", { exact: true })).toBeVisible();
  await expect(page.getByText("Live tracking paused", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toHaveCount(0);
  await backToHome(page);
  await expect(page.getByRole("button", { name: "Track QA route", exact: true })).toHaveCount(0);
  await scenario(page, "pending");
  await trackRoute(page);
  // The From → To bar (a placeholder in this fixture) is back for the returned ride.
  await expect(page.getByText("Isolated map or panel qa-session", { exact: true })).toBeVisible();
  await fullMap(page);
});

test("one stale bus neither hides another fresh bus nor becomes a picker option", async ({ page }) => {
  await page.goto("/");
  await trackRoute(page);
  await scenario(page, "multiple-stale");
  await expect(page.getByText("Live tracking lost", { exact: true }).first()).toBeVisible();
  await page.getByRole("combobox", { name: "Live bus", exact: true }).click();
  await expect(page.getByRole("listbox", { name: "Live bus", exact: true }).getByRole("option")).toHaveCount(1);
  await page.getByRole("option", { name: "Bus qa-bus-2 · B → A", exact: true }).click();
  await expect(page.getByText("Live tracking lost", { exact: true })).toHaveCount(0);
  await backToHome(page);
  await expect(page.getByRole("button", { name: "Track QA route", exact: true })).toBeVisible();
});

test("navigation cannot scroll the tracking frame under the viewport", async ({ page }) => {
  await page.goto("/");
  for (let visit = 0; visit < 3; visit++) {
    await trackRoute(page);
    await page.getByLabel("Synthetic map", { exact: true }).waitFor();
    await fullMap(page);
    await backToHome(page);
    await page.getByRole("button", { name: "Profile", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
  }
});

test("a GNSS-loss packet is announced at once in the header and map without overlap, and clears on a fresh fix", async ({ page }, info) => {
  await page.goto("/");
  await scenario(page, "forward");
  await trackRoute(page);
  // The boarding card is stubbed here; live chat shows the bus is selectable.
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toBeVisible();
  await rememberTrackingStatus(page);
  await scenario(page, "gnss-lost");
  const header = page.getByRole("button", { name: "Back to home", exact: true }).locator("..").locator("..");
  await expect(header.getByText("GPS signal lost", { exact: true })).toBeVisible();
  const notice = page.locator("[data-map-notices]").getByText("GPS signal lost", { exact: true });
  await expect(notice).toBeVisible();
  // Both stay visible, but only the header is a live region: a screen reader hears it once.
  await expect(page.locator(LIVE_REGIONS).filter({ hasText: "GPS signal lost" })).toHaveCount(1);
  await expect(page.locator("[data-map-notices]").locator(LIVE_REGIONS).filter({ hasText: "GPS signal lost" })).toHaveCount(0);
  // ...and that region was mounted before the loss, so the change happens inside it.
  expect(await rememberedTrackingStatusText(page)).toContain("GPS signal lost");
  // Chat needs the connection, not a GPS fix: it stays available through the loss.
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toBeVisible();
  const headerBox = (await header.boundingBox())!;
  expect((await notice.boundingBox())!.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
  await fullMap(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath("gnss-lost.png"), fullPage: true });
  await scenario(page, "forward");
  await expect(page.getByText("GPS signal lost", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toBeVisible();
});

test("a silent bus is announced as lost from the header only, though the map's clock gets there first", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await scenario(page, "forward");
  await trackRoute(page);
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toBeVisible();
  // Record every DOM commit in which the map notice is a status region saying "Live tracking lost".
  await page.evaluate(() => {
    const probe = window as unknown as { mapLostAnnouncements: number };
    probe.mapLostAnnouncements = 0;
    new MutationObserver(() => {
      if ([...document.querySelectorAll("[data-map-notices] [role=status]")].some(region => region.textContent?.includes("Live tracking lost"))) {
        probe.mapLostAnnouncements++;
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await page.clock.runFor(27_000);
  // Delayed is the map's alone to announce; the header card is not shown, but its live region is mounted and empty.
  await expect(page.locator("[data-map-notices]").getByRole("status").filter({ hasText: "Updates delayed" })).toHaveCount(1);
  await rememberTrackingStatus(page);
  // The map crosses 30 s on the exact deadline, the header on its next 2 s tick: step through that gap.
  for (let elapsed = 27_000; elapsed < 34_000; elapsed += 100) await page.clock.runFor(100);
  const header = page.getByRole("button", { name: "Back to home", exact: true }).locator("..").locator("..");
  await expect(header.getByText("Live tracking lost", { exact: true })).toBeVisible();
  await expect(page.locator("[data-map-notices]").getByText("Live tracking lost", { exact: true })).toBeVisible();
  await expect(page.locator(LIVE_REGIONS).filter({ hasText: "Live tracking lost" })).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { mapLostAnnouncements: number }).mapLostAnnouncements)).toBe(0);
  // The one announcer is the region that already existed, not one inserted already filled.
  expect(await rememberedTrackingStatusText(page)).toContain("Live tracking lost");
});
