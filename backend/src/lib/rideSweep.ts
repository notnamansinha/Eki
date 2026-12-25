type RideSweep = () => Promise<boolean>;
let current: RideSweep | null = null;

/**
 * The worker leader publishes its open-ride sweep here (`startAbandonedRideReconciler`),
 * so an HTTP handler can run it without importing the worker graph. Returns a
 * function that withdraws exactly this sweep.
 */
export function publishRideSweep(sweep: RideSweep): () => void {
  current = sweep;
  return () => { if (current === sweep) current = null; };
}

/**
 * Runs the leader's sweep of open rides now, or joins the one in flight.
 * Resolves true when both of its passes succeeded. Null when this instance is not the leader.
 */
export function sweepRidesNow(): Promise<boolean> | null {
  return current?.() ?? null;
}
