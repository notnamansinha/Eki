import { expect, test, type Locator, type Page } from "@playwright/test";

// #673: the bus, the route and the next stop are never covered by app chrome.
// Runs the real passenger layout, workspace, From/To dock, bottom sheet and map
// logic on the synthetic Web Mercator camera of e2e/demo-ride (no Google SDK, no
// key), at 375 x 812, 768 x 1024 and 1280 x 585. Measurements are
// getBoundingClientRect boxes; the map is the whole tracking frame.

type Box = { x: number; y: number; w: number; h: number; right: number; bottom: number };
const toBox = (r: DOMRect | { x: number; y: number; width: number; height: number }): Box =>
  ({ x: r.x, y: r.y, w: r.width, h: r.height, right: r.x + r.width, bottom: r.y + r.height });
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y));

/** Visible chrome: every element that sits over the map and takes pixels from it. */
const CHROME: Record<string, string> = {
  backButton: "[data-tracking-controls] .pp-icon-button",
  headerCard: "[data-tracking-controls] .pp-float-card",
  cameraButtons: "[data-map-camera-controls] button",
  dock: "[data-tracking-dock] .pp-trip",
  sheetPeek: "[data-map-sheet]",
  tabBar: "nav[aria-label='Passenger sections']",
};

async function visibleBoxes(page: Page, selector: string): Promise<Box[]> {
  return page.locator(selector).evaluateAll(nodes => nodes.flatMap(node => {
    const element = node as HTMLElement;
    const style = getComputedStyle(element);
    const r = element.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || style.visibility === "hidden" || style.display === "none") return [];
    return [{ x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }];
  }));
}

async function measure(page: Page) {
  const map = toBox((await page.locator("[data-passenger-map]").boundingBox())!);
  const chrome: Record<string, Box[]> = {};
  for (const [name, selector] of Object.entries(CHROME)) chrome[name] = await visibleBoxes(page, selector);
  const bus = (await visibleBoxes(page, "[role='img'][title*=' — ']"))[0];
  const stops = await page.locator("button[aria-label^='Show stop']").evaluateAll(nodes => nodes.map(node => {
    // The numbered dot and its label are what a passenger reads; the 44 px hit target is padding.
    const parts = [...node.querySelectorAll<HTMLElement>(".pp-stop-dot, .pp-stop-label")];
    const rects = parts.map(part => part.getBoundingClientRect());
    const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
    const right = Math.max(...rects.map(r => r.right)), bottom = Math.max(...rects.map(r => r.bottom));
    return { name: node.getAttribute("title") ?? "", x, y, w: right - x, h: bottom - y, right, bottom };
  }));
  // The drawn route, sampled every 6 px along each polyline, in page coordinates.
  const samples = await page.locator("[data-road-overlays] polyline").evaluateAll(nodes => nodes.flatMap(node => {
    const line = node as unknown as SVGGeometryElement;
    const origin = line.ownerSVGElement!.getBoundingClientRect();
    const length = line.getTotalLength();
    const points: Array<{ x: number; y: number }> = [];
    for (let at = 0; at <= length; at += 6) { const p = line.getPointAtLength(at); points.push({ x: origin.x + p.x, y: origin.y + p.y }); }
    return points;
  }));
  const xs = samples.map(p => p.x), ys = samples.map(p => p.y);
  const route = samples.length ? toBox({ x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) }) : null;
  return { map, chrome, bus, stops, route, samples };
}

type Measured = Awaited<ReturnType<typeof measure>>;
function coverage(m: Measured, stops: Measured["stops"] = m.stops) {
  const covers: string[] = [];
  const targets: Array<[string, Box]> = [];
  if (m.bus) targets.push(["bus", m.bus]);
  for (const stop of stops) targets.push([`stop ${stop.name}`, stop]);
  for (const [name, target] of targets) {
    for (const [chromeName, boxes] of Object.entries(m.chrome)) {
      for (const box of boxes) if (overlap(target, box) > 0) covers.push(`${name} under ${chromeName}`);
    }
  }
  return covers;
}
const inside = (p: { x: number; y: number }, b: Box, pad = 0) => p.x >= b.x - pad && p.x <= b.right + pad && p.y >= b.y - pad && p.y <= b.bottom + pad;
const within = (inner: Box, outer: Box) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.right <= outer.right + 0.5 && inner.bottom <= outer.bottom + 0.5;

/**
 * The part of the map that chrome leaves free: below the Back button and header
 * card, above the dock, sheet and tab bar, and left of the map buttons.
 */
function freeArea(m: Measured): Box {
  let { y: top, bottom, right } = m.map;
  for (const box of [...m.chrome.backButton, ...m.chrome.headerCard]) top = Math.max(top, box.bottom);
  for (const box of [...m.chrome.dock, ...m.chrome.sheetPeek, ...m.chrome.tabBar]) bottom = Math.min(bottom, box.y);
  for (const box of m.chrome.cameraButtons) right = Math.min(right, box.x);
  return { x: m.map.x, y: top, w: right - m.map.x, h: bottom - top, right, bottom };
}
const allChrome = (m: Measured) => Object.entries(m.chrome).flatMap(([name, boxes]) => boxes.map(box => [name, box] as const));
const fmt = (b: Box | null | undefined) => b ? `x ${b.x.toFixed(0)}..${b.right.toFixed(0)} y ${b.y.toFixed(0)}..${b.bottom.toFixed(0)}` : "none";

/** Route samples that lie under chrome or outside the map. */
function routeCovered(m: Measured, only?: (p: { x: number; y: number }) => boolean) {
  const bad = new Set<string>();
  for (const p of m.samples) {
    if (only && !only(p)) continue;
    if (!inside(p, m.map)) { bad.add("route outside the map"); continue; }
    for (const [name, box] of allChrome(m)) if (inside(p, box)) bad.add(`route under ${name}`);
  }
  return [...bad];
}

async function openDemoRide(page: Page) {
  await page.clock.install({ time: new Date("2026-11-25T08:40:00+05:30") });
  await page.goto("/?scenario=empty");
  const raise = page.getByRole("button", { name: "Show live routes" });
  if (await raise.isVisible()) await raise.click();
  await page.getByRole("button", { name: "Try the demo ride" }).click();
  await expect(page.getByRole("button", { name: "Route timeline" })).toContainText(/Next ·|At /);
  await page.clock.runFor(2_000);
}
/** The stop the peek calls "Next", when the bus is between stops. */
async function nextStopName(page: Page) {
  const text = await page.getByRole("button", { name: "Route timeline" }).innerText();
  return /Next · (.+)/.exec(text)?.[1]?.trim();
}

test("follow mode keeps the bus, the next stop and the road between them clear of app chrome (#673)", async ({ page }, info) => {
  test.setTimeout(120_000);
  await openDemoRide(page);
  const rows: string[] = [];
  let framedNext = 0;
  // Sample the scripted ride through several legs; the bus moves, the camera follows.
  for (let sample = 0; sample < 8; sample++) {
    const m = await measure(page);
    const free = freeArea(m);
    const label = `${info.project.name} t+${sample * 30}s`;
    expect(m.bus, `${label}: bus marker present`).toBeTruthy();
    expect(within(m.bus!, free), `${label}: bus ${fmt(m.bus)} outside free area ${fmt(free)}`).toBe(true);
    const next = await nextStopName(page);
    const stop = next ? m.stops.find(s => s.name.startsWith(next)) : undefined;
    expect(coverage(m, stop ? [stop] : []), `${label}: bus or next stop under chrome`).toEqual([]);
    if (stop) {
      framedNext++;
      expect(within(stop, free), `${label}: next stop ${next} ${fmt(stop)} outside free area ${fmt(free)}`).toBe(true);
      // The road between the bus and the next stop is what a passenger watches.
      const lo = { x: Math.min(m.bus!.x, stop.x), y: Math.min(m.bus!.y, stop.y) }, hi = { x: Math.max(m.bus!.right, stop.right), y: Math.max(m.bus!.bottom, stop.bottom) };
      const between = routeCovered(m, p => p.x >= lo.x && p.x <= hi.x && p.y >= lo.y && p.y <= hi.y);
      expect(between, `${label}: road between bus and next stop`).toEqual([]);
    }
    rows.push(`${label} bus ${fmt(m.bus)} next ${next ?? "-"} ${fmt(stop)} free ${fmt(free)}`);
    if (sample === 1) await page.screenshot({ path: info.outputPath("follow.png") });
    await page.clock.runFor(30_000);
  }
  expect(framedNext, "the next stop was measured in most samples").toBeGreaterThanOrEqual(4);
  console.log(rows.join("\n"));
});

test("route overview fits the whole route in the area chrome leaves free (#673)", async ({ page }, info) => {
  await openDemoRide(page);
  await page.getByRole("button", { name: "Show route overview" }).click();
  await page.clock.runFor(500);
  await page.screenshot({ path: info.outputPath("overview.png") });
  const m = await measure(page);
  const free = freeArea(m);
  expect(coverage(m), "bus or stop under chrome").toEqual([]);
  expect(routeCovered(m), "route under chrome").toEqual([]);
  expect(m.route).toBeTruthy();
  for (const stop of m.stops) expect(within(stop, free), `stop ${stop.name} ${fmt(stop)} outside free area ${fmt(free)}`).toBe(true);
  expect(within(m.bus!, free), `bus ${fmt(m.bus)} outside free area ${fmt(free)}`).toBe(true);
  // The route fills the free area along its limiting axis, not a small part of it.
  const fillX = m.route!.w / free.w, fillY = m.route!.h / free.h;
  console.log(`${info.project.name} cam ${JSON.stringify(m.chrome.cameraButtons.map(fmt))} overview route ${fmt(m.route)} free ${fmt(free)} fill x ${(fillX * 100).toFixed(0)}% y ${(fillY * 100).toFixed(0)}%`);
  expect(Math.max(fillX, fillY), "route extent over free area").toBeGreaterThanOrEqual(0.85);
  expect(fillX).toBeLessThanOrEqual(1);
  expect(fillY).toBeLessThanOrEqual(1);
});
export type { Locator };
