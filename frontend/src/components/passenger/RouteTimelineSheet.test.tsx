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

// Owner, 15 Dec 2026: no "N stops before/after" folds. Every stop stays listed;
// a stop the bus has passed is greyed in place (data-passed), and From and To
// carry their own chips instead of a folded section.
const sixStops = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"].map((name, i) => ({ ...route.stops[0], id: `s${i}`, name, shortName: name[0] }));
const timelineRows = () => [...document.querySelectorAll(".pp-stop-row")].map(row => row.querySelector("p")?.textContent);
const passedRows = () => [...document.querySelectorAll('.pp-stop-row[data-passed="true"]')].map(row => row.querySelector("p")?.textContent);
const folds = () => screen.queryAllByRole("button", { name: /stops? (before|after)$/ });

it("lists every stop with From and To chosen, with no folds, and marks From and To (#675)", async () => {
  render(<RouteTimelineSheet route={{ ...route, stops: sixStops }} boardingStopId="s1" targetStopId="s3" stopETAs={{}} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(timelineRows()).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]);
  expect(folds()).toHaveLength(0);
  expect(inTimeline("Beta").closest(".pp-stop-row")!.textContent).toContain("Boarding stop");
  expect(inTimeline("Delta").closest(".pp-stop-row")!.textContent).toContain("Destination");
});

it("greys the stops behind the bus in place while it is on its way to From (#675)", async () => {
  const props = { route: { ...route, stops: sixStops }, boardingStopId: "s3", targetStopId: "s5", stopETAs: {} };
  const view = render(<RouteTimelineSheet {...props} currentStopIndex={1} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(screen.getByText("Next stop").parentElement!.textContent).toContain("Beta");
  expect(timelineRows()).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]);
  expect(passedRows()).toEqual(["Alpha"]);
  expect(inTimeline("Alpha").closest(".pp-stop-row")!.textContent).toContain("Passed");
  expect(folds()).toHaveLength(0);
  view.rerender(<RouteTimelineSheet {...props} currentStopIndex={2} atStopIndex={1} />);
  expect(screen.getByText("Bus is here").parentElement!.textContent).toContain("Beta");
  expect(passedRows()).toEqual(["Alpha"]);
});

it("lists every stop until both From and To are chosen (#675)", async () => {
  render(<RouteTimelineSheet route={route} boardingStopId="a" targetStopId="" stopETAs={{}} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(document.querySelectorAll(".pp-stop-row")).toHaveLength(route.stops.length);
  expect(folds()).toHaveLength(0);
});

// Review c2 (#732): 0, 1 and every stop behind the bus, and unknown progress.
it.each([
  // [what, published progress, rows greyed as passed]
  ["no stop passed (bus at the first stop)", { currentStopIndex: 0, atStopIndex: 0 }, []],
  ["one stop passed", { currentStopIndex: 1 }, ["Alpha"]],
  ["every stop passed (bus confirming the terminus)", { currentStopIndex: 5, atStopIndex: 5 }, ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]],
  ["progress past the last stop (unknown)", { currentStopIndex: 6 }, []],
])("lists every stop with %s and greys only the passed ones", async (_what, progress, passed) => {
  render(<RouteTimelineSheet route={{ ...route, stops: sixStops }} boardingStopId="s2" targetStopId="s4" stopETAs={{}} {...progress} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  expect(timelineRows()).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]);
  expect(passedRows()).toEqual(passed);
  expect(folds()).toHaveLength(0);
});

it("keeps every stop listed when the passenger picks another From or To", async () => {
  const props = { route: { ...route, stops: sixStops }, stopETAs: {}, targetStopId: "s4", currentStopIndex: 2 };
  const view = render(<RouteTimelineSheet {...props} boardingStopId="s2" />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  view.rerender(<RouteTimelineSheet {...props} boardingStopId="s3" />);
  expect(timelineRows()).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]);
  expect(passedRows()).toEqual(["Alpha", "Beta"]);
  expect(folds()).toHaveLength(0);
});

it("scrolls the bus's stop into view when the timeline opens, past the greyed stops", async () => {
  const scrolled: string[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.querySelector("p")?.textContent ?? ""); };
  try {
    render(<RouteTimelineSheet route={{ ...route, stops: sixStops }} boardingStopId="s4" targetStopId="s5" stopETAs={{}} currentStopIndex={4} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
    expect(scrolled).toEqual(["Epsilon"]);
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

// Live ride, 14 Dec 2026: every stop showed its name and then a grey chip repeating it, the
// route editor's 32-character cut ("Godrej Garden (Global School cro").
it("shows no chip that only repeats a stop's name or cuts it short, and keeps the chips that add something", async () => {
  const base = route.stops[0];
  const stops = [
    { ...base, id: "g", name: "Godrej Garden (Global School crossroad)", shortName: "Godrej Garden (Global School cro" },
    { ...base, id: "h", name: "Guest House", shortName: " guest  house " },
    { ...base, id: "c", name: "Central Campus", shortName: "CC" },
    { ...base, id: "n", name: "No short name", shortName: "" },
    { ...base, id: "u", name: "Ahmedabad University, Navrangpura", shortName: "Ahmedabad University" },
  ];
  render(<RouteTimelineSheet route={{ ...route, stops }} boardingStopId="h" targetStopId="c" currentStopIndex={1} stopETAs={{}} />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Route timeline" }));
  const chips = (name: string) => [...inTimeline(name).closest(".pp-stop-row")!.querySelectorAll(".pp-chip")].map(chip => chip.textContent);
  expect(chips("Godrej Garden (Global School crossroad)")).toEqual(["Start"]);
  expect(chips("Guest House")).toEqual(["Boarding stop"]);
  expect(chips("Central Campus")).toEqual(["CC", "Destination"]);
  expect(chips("No short name")).toEqual([]);
  expect(chips("Ahmedabad University, Navrangpura")).toEqual(["Terminus"]);
  expect(screen.queryByText("Godrej Garden (Global School cro")).toBeNull();
});
