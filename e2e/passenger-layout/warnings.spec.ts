import { expect, test } from "@playwright/test";
import { backToHome, trackRoute } from "./liveRoutes";

async function scenario(page: import("@playwright/test").Page, value: string) {
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
  await page.getByLabel("QA scenario").selectOption(value);
  await page.getByText("QA controls (synthetic)", { exact: true }).click();
}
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

test("an offline ride stays listed and open, labelled as not live, and returns on fresh telemetry", async ({ page }) => {
  await page.goto("/");
  await trackRoute(page);
  await scenario(page, "offline");
  // The ride goes on without its tracker: the bus stays where it was last seen, never as live.
  const header = page.getByRole("button", { name: "Back to home", exact: true }).locator("..").locator("..");
  await expect(header.getByText("Tracker offline", { exact: true })).toBeVisible();
  await expect(header.getByText(/^Last seen \d{1,2}:\d{2} [ap]m\./)).toBeVisible();
  await expect(page.getByText("Waiting for live bus data…", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Live tracking paused", { exact: true })).toHaveCount(0);
  // This passenger is not on board, so has no chat.
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await backToHome(page);
  const card = page.getByRole("button", { name: "Track QA route", exact: true });
  await expect(card.getByText(/^Tracker offline · last seen \d{1,2}:\d{2} [ap]m$/)).toBeVisible();
  await expect(page.getByText("No buses running", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  // Its ride ends during the outage: the route leaves at once.
  await scenario(page, "completed");
  await expect(card).toHaveCount(0);
  await scenario(page, "pending");
  await trackRoute(page);
  // The From → To bar (a placeholder in this fixture) is back for the returned ride.
  await expect(page.getByText("Isolated map or panel qa-session", { exact: true })).toBeVisible();
  await fullMap(page);
});

test("a boarded passenger keeps the bus and live chat while its tracker is offline", async ({ page }, info) => {
  await page.goto("/?joined=1&rideStatus=active");
  await scenario(page, "forward");
  await trackRoute(page);
  const chat = page.getByRole("button", { name: "Open live chat", exact: true });
  await expect(chat).toBeVisible();
  await scenario(page, "offline");
  const header = page.getByRole("button", { name: "Back to home", exact: true }).locator("..").locator("..");
  await expect(header.getByText("Tracker offline", { exact: true })).toBeVisible();
  // Longer than the first status check may wait (0 to 5 s): the open ride must not be ended by it.
  await page.waitForTimeout(6_000);
  await expect(header.getByText("Tracker offline", { exact: true })).toBeVisible();
  await expect(chat).toBeVisible();
  await fullMap(page);
  await page.screenshot({ path: info.outputPath("offline-joined.png") });
  await chat.click();
  await expect(chat).toHaveCount(0);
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
  // The stubbed boarding card boards the passenger, so chat is offered (NEW-5).
  await page.goto("/?joined=1");
  await scenario(page, "forward");
  await trackRoute(page);
  // Live chat shows the bus is selectable.
  await expect(page.getByRole("button", { name: "Open live chat", exact: true })).toBeVisible();
  await scenario(page, "gnss-lost");
  const header = page.getByRole("button", { name: "Back to home", exact: true }).locator("..").locator("..");
  await expect(header.getByText("GPS signal lost", { exact: true })).toBeVisible();
  const notice = page.locator("[data-map-notices]").getByText("GPS signal lost", { exact: true });
  await expect(notice).toBeVisible();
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
