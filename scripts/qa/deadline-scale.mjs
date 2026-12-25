// EKI_QA_DEADLINE_SCALE multiplies the emulator launcher deadline, the
// Playwright and Vitest child timeouts and the nightly campaign's launcher
// timeouts for a slower host (issue #500). Unset or invalid values keep the CI
// budgets; the scale is clamped to 1..4 so it cannot disable the deadline.
export function deadlineScale(env = process.env) {
  const value = Number(env.EKI_QA_DEADLINE_SCALE);
  return Number.isFinite(value) && value >= 1 ? Math.min(value, 4) : 1;
}

// The reviewed unit step runs one Vitest child per workspace. The slower one
// takes about 95 s on a fast GitHub runner and over 120 s on a slow one.
export const REVIEWED_UNIT_WORKSPACE_MS = 240_000;

// A budget in whole milliseconds: spawnSync rejects a fractional `timeout`
// (ERR_OUT_OF_RANGE), and a decimal scale such as 1.1 leaves a float tail.
export function scaledTimeout(ms, env = process.env) {
  return Math.round(ms * deadlineScale(env));
}
