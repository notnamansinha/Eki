import { describe, expect, it } from "vitest";
import { distinctShortName, stopLabel } from "./stopLabel";

describe("stopLabel", () => {
  it.each([
    [0, "A"],
    [25, "Z"],
    [26, "AA"],
    [51, "AZ"],
    [52, "BA"],
    [99, "CV"],
  ])("labels stop index %i as %s", (index, label) => {
    expect(stopLabel(index)).toBe(label);
  });

  it.each([-1, 1.5, Number.NaN])("rejects invalid index %p", (index) => {
    expect(stopLabel(index)).toBe("?");
  });
});

// Live ride, 14 Dec 2026: the route timeline showed each stop's name and then a grey chip
// repeating it, the route editor's 32-character short name.
describe("distinctShortName", () => {
  it.each([
    ["Godrej Garden (Global School crossroad)", "Godrej Garden (Global School cro"],
    ["Guest House", "Guest House"],
    ["Guest House", " guest  HOUSE "],
    ["Ahmedabad University, Navrangpura", "Ahmedabad University"],
    ["Guest  House", "GuestHouse"],
    ["Alpha", "A"],
    ["Alpha", ""],
    ["Alpha", "   "],
    ["Alpha", undefined],
  ])("hides the short name of %s (%j), which adds nothing", (name, shortName) => {
    expect(distinctShortName({ name, shortName })).toBeUndefined();
  });

  it.each([
    ["Central Campus", "CC", "CC"],
    ["Ahmedabad University", "AU Gate 2", "AU Gate 2"],
    ["Guest House", "  Guest House Annexe ", "Guest House Annexe"],
    ["QA 1", "A", "A"],
  ])("keeps the short name of %s (%j), which adds something", (name, shortName, shown) => {
    expect(distinctShortName({ name, shortName })).toBe(shown);
  });
});
