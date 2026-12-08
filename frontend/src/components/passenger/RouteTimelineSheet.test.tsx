// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import RouteTimelineSheet from "./RouteTimelineSheet";
import { route } from "../../../../e2e/fixtures/state";

afterEach(cleanup);
// The peek also names the next stop; these are the timeline's own rows.
const inTimeline = (name: string) => screen.getAllByText(name).find(node => node.closest(".pp-stop-row"))!;
it.each([undefined, null, "1", -1, 0.5, 2, Number.MAX_SAFE_INTEGER])("does not treat missing ETA as arrival when the published index is %s", async value => {
  render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={value as number | undefined} stopETAs={{ b: 1 }} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(screen.queryByText("Next stop")).toBeNull();
  expect(inTimeline("Alpha").parentElement!.parentElement!.getAttribute("data-passed")).toBe("false");
  expect(inTimeline("Beta").parentElement!.parentElement!.getAttribute("data-passed")).toBe("false");
});

it("uses the published next stop even when its ETA is unavailable", async () => {
  render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={1} stopETAs={{}} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(screen.getByText("Next stop").parentElement!.textContent).toContain("Beta");
  expect(inTimeline("Alpha").parentElement!.parentElement!.getAttribute("data-passed")).toBe("true");
  // data-current drives the current-stop highlight in theme.css.
  expect(inTimeline("Beta").parentElement!.parentElement!.getAttribute("data-current")).toBe("true");
  expect(inTimeline("Alpha").parentElement!.parentElement!.getAttribute("data-current")).toBe("false");
});

it("does not show live progress in a preview", async () => {
  render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={1} stopETAs={{ b: 1 }} preview />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Configured route" }));
  expect(screen.queryByText("Next stop")).toBeNull();
  expect(inTimeline("Alpha").parentElement!.parentElement!.getAttribute("data-passed")).toBe("false");
});

it("does not apply one bus's index to an aggregate fleet timeline", async () => {
  render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={1} stopETAs={{ b: 1 }} aggregateArrivals />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(screen.queryByText("Next stop")).toBeNull();
  expect(inTimeline("Alpha").parentElement!.parentElement!.getAttribute("data-passed")).toBe("false");
});

it("shows the bus at the origin before departure instead of waiting for the next stop (field ride, 29 Oct 2026)", async () => {
  render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={0} atStopIndex={0} stopETAs={{ a: 0, b: 2 }} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(screen.getByText("Bus is here").parentElement!.textContent).toContain("Alpha");
  expect(inTimeline("Alpha").parentElement!.parentElement!.getAttribute("data-passed")).toBe("false");
});

it("marks an intermediate stop on arrival and keeps an unobserved pass distinct", async () => {
  const stops = [...route.stops, { ...route.stops[0], id: "c", name: "Gamma", shortName: "C" },
    { ...route.stops[0], id: "d", name: "Delta", shortName: "D" }];
  render(<RouteTimelineSheet route={{ ...route, stops }} targetStopId="d" currentStopIndex={stops.length - 1}
    atStopIndex={stops.length - 2} unobservedStopIndices={[1]} stopETAs={{}} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(screen.getByText("Bus is here").parentElement!.textContent).toContain(stops.at(-2)!.name);
  expect(screen.getByText("Passed · not confirmed").parentElement!.textContent).toContain(stops[1].name);
  expect(inTimeline(stops[1].name).parentElement!.parentElement!.getAttribute("data-passed")).toBe("true");
});

it("names the next stop in the peek, and the stop the bus is at, with Live only when live", () => {
  const view = render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={1} stopETAs={{ b: 2 }} live />);
  const toggle = screen.getByRole("button", { name: "Route timeline" });
  expect(toggle.textContent).toContain("Next · Beta");
  expect(toggle.textContent).toContain("Live");
  // The summary describes the toggle; its name stays "Route timeline".
  expect(document.getElementById(toggle.getAttribute("aria-describedby")!)?.textContent).toContain("Beta");
  view.rerender(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={1} atStopIndex={0} stopETAs={{ b: 2 }} />);
  expect(toggle.textContent).toContain("At Alpha");
  expect(toggle.textContent).not.toContain("Live");
});

it("keeps the plain title when there is no single bus's progress to report", () => {
  render(<RouteTimelineSheet route={route} targetStopId="b" currentStopIndex={1} stopETAs={{ b: 1 }} aggregateArrivals live />);
  const toggle = screen.getByRole("button", { name: "Route timeline" });
  expect(toggle.textContent).toContain("Route timeline");
  expect(toggle.hasAttribute("aria-describedby")).toBe(false);
});

it("focuses on the From to To section and folds the rest behind collapsible counts (#675)", async () => {
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
  const stops = names.map((name, i) => ({ ...route.stops[0], id: `s${i}`, name, shortName: name[0] }));
  render(<RouteTimelineSheet route={{ ...route, stops }} boardingStopId="s1" targetStopId="s3" stopETAs={{}} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Route timeline" }));
  const rows = () => [...document.querySelectorAll(".pp-stop-row")].map(row => row.textContent);
  expect(rows().join("|")).not.toMatch(/Alpha|Epsilon/);
  expect(rows().join("|")).toMatch(/Beta.*Gamma.*Delta/);
  await user.click(screen.getByRole("button", { name: "1 stop before" }));
  expect(rows()[0]).toContain("Alpha");
  await user.click(screen.getByRole("button", { name: "Hide 1 stop before" }));
  expect(rows().join("|")).not.toContain("Alpha");
  await user.click(screen.getByRole("button", { name: "1 stop after" }));
  expect(rows().join("|")).toContain("Epsilon");
});

it("keeps the bus's stop in view while it is still on its way to From (#675)", async () => {
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"];
  const stops = names.map((name, i) => ({ ...route.stops[0], id: `s${i}`, name, shortName: name[0] }));
  const props = { route: { ...route, stops }, boardingStopId: "s3", targetStopId: "s5", stopETAs: {} };
  const view = render(<RouteTimelineSheet {...props} currentStopIndex={1} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  const rows = () => [...document.querySelectorAll(".pp-stop-row")].map(row => row.textContent);
  expect(screen.getByText("Next stop").parentElement!.textContent).toContain("Beta");
  // From the bus to To, with only the stop behind the bus folded away.
  expect(rows().join("|")).toMatch(/^Next stopBeta.*\|Gamma.*\|Delta.*\|Epsilon.*\|Zeta/);
  expect(screen.getByRole("button", { name: "1 stop before" })).toBeTruthy();
  view.rerender(<RouteTimelineSheet {...props} currentStopIndex={2} atStopIndex={1} />);
  expect(screen.getByText("Bus is here").parentElement!.textContent).toContain("Beta");
  expect(rows()[0]).toContain("Beta");
});

it("lists every stop until both From and To are chosen (#675)", async () => {
  render(<RouteTimelineSheet route={route} boardingStopId="a" targetStopId="" stopETAs={{}} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(document.querySelectorAll(".pp-stop-row")).toHaveLength(route.stops.length);
  expect(screen.queryByRole("button", { name: /stops? (before|after)/ })).toBeNull();
});

// Review c2 (#732): the focused section with 0, 1 and every stop behind the bus.
const sixStops = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"].map((name, i) => ({ ...route.stops[0], id: `s${i}`, name, shortName: name[0] }));
const timelineRows = () => [...document.querySelectorAll(".pp-stop-row")].map(row => row.querySelector("p")?.textContent);
const folds = () => screen.queryAllByRole("button", { name: /stops? (before|after)$/ }).map(button => button.textContent);
it.each([
  // [what, published progress, rows shown, folds]
  ["no stop passed (bus at the first stop)", { currentStopIndex: 0, atStopIndex: 0 }, ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"], ["1 stop after"]],
  ["one stop passed", { currentStopIndex: 1 }, ["Beta", "Gamma", "Delta", "Epsilon"], ["1 stop before", "1 stop after"]],
  ["every stop passed (bus confirming the terminus)", { currentStopIndex: 5, atStopIndex: 5 }, ["Gamma", "Delta", "Epsilon", "Zeta"], ["2 stops before"]],
  ["progress past the last stop (unknown)", { currentStopIndex: 6 }, ["Gamma", "Delta", "Epsilon"], ["2 stops before", "1 stop after"]],
])("focuses From to To with %s", async (_what, progress, rows, expectedFolds) => {
  render(<RouteTimelineSheet route={{ ...route, stops: sixStops }} boardingStopId="s2" targetStopId="s4" stopETAs={{}} {...progress} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(timelineRows()).toEqual(rows);
  expect(folds()).toEqual(expectedFolds);
});

it("collapses the folds again when the passenger picks another From or To (#675 D1)", async () => {
  const props = { route: { ...route, stops: sixStops }, stopETAs: {}, targetStopId: "s4" };
  const view = render(<RouteTimelineSheet {...props} boardingStopId="s2" />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Route timeline" }));
  await user.click(screen.getByRole("button", { name: "2 stops before" }));
  expect(timelineRows()[0]).toBe("Alpha");
  // A new From: the new section opens focused, with the rest folded away.
  view.rerender(<RouteTimelineSheet {...props} boardingStopId="s3" />);
  expect(timelineRows()).toEqual(["Delta", "Epsilon"]);
  expect(folds()).toEqual(["3 stops before", "1 stop after"]);
});
