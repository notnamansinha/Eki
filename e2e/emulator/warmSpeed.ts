import { VehicleSpeedSmoother as RealSmoother } from "../../frontend/src/lib/vehicleEtaSpeed";

export * from "../../frontend/src/lib/vehicleEtaSpeed";

/**
 * The real smoother, started with the history of a bus that has already been
 * driving at the fixture's 20 km/h detour speed (#666). The passenger ETA is
 * hidden until the smoothed speed is stable (4 moving fixes over 45 s), and the
 * authenticated telemetry controls send fewer, closer fixes than that. The
 * history is dated before the controls' back-dated sample times (about 20-28 s
 * ago) so their fixes still count as newer.
 */
export class VehicleSpeedSmoother extends RealSmoother {
  constructor() {
    super();
    const now = Date.now();
    for (const age of [80_000, 65_000, 50_000]) this.update(now - age, 20, now);
  }
}
