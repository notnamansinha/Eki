// EKI_QA_DEADLINE_SCALE multiplies the emulator launcher deadline and the
// Playwright child timeout for a slower host (issue #500). Unset or invalid
// values keep the CI budgets; the scale is clamped to 1..4 so it cannot
// disable the deadline.
export function deadlineScale(env = process.env) {
  const value = Number(env.EKI_QA_DEADLINE_SCALE);
  return Number.isFinite(value) && value >= 1 ? Math.min(value, 4) : 1;
}
