/**
 * The backend completes an active ride that reached no stop for its
 * no-progress threshold (`RIDE_NO_PROGRESS_HOURS`) with this reason. The ride
 * is `completed`, but the bus did not reach its terminus.
 */
export const NO_PROGRESS_COMPLETION_REASON = "no_progress_timeout";

/** True for a ride that was completed because it stopped reaching stops, not at its terminus. */
export function completedWithoutTerminus(status: { status: string; completionReason?: string | null }): boolean {
  return status.status === "completed" && status.completionReason === NO_PROGRESS_COMPLETION_REASON;
}
