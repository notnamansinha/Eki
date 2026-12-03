// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import StopPickerSheet, { type PickerStop } from "./StopPickerSheet";
import { route } from "../../../../e2e/fixtures/state";

afterEach(cleanup);
const stops: PickerStop[] = route.stops.map((stop, index) => ({
  stop, index, letter: "AB"[index], visit: index === 0 ? "passed" : "next", detail: "", selectable: true,
}));
const props = { field: "boarding" as const, listId: "l", optionId: (i: number) => `o${i}`, stops, value: "", boardingIndex: -1, onChoose: vi.fn(), onClose: vi.fn() };

it("the passed-stops fold opens and collapses again (N33, #675)", async () => {
  const onTogglePassed = vi.fn();
  const { rerender } = render(<StopPickerSheet {...props} showPassed={false} onTogglePassed={onTogglePassed} />);
  const user = userEvent.setup();
  expect(screen.queryByRole("option", { name: route.stops[0].name })).toBeNull();
  await user.click(screen.getByRole("button", { name: "1 passed stop" }));
  expect(onTogglePassed).toHaveBeenCalledTimes(1);
  rerender(<StopPickerSheet {...props} showPassed onTogglePassed={onTogglePassed} />);
  expect(screen.getByRole("option", { name: route.stops[0].name })).toBeTruthy();
  const hide = screen.getByRole("button", { name: "Hide 1 passed stop" });
  expect(hide.getAttribute("aria-expanded")).toBe("true");
  await user.click(hide);
  expect(onTogglePassed).toHaveBeenCalledTimes(2);
});
