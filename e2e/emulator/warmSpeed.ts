import { VehicleSpeedHistory as RealHistory, VehicleSpeedSmoother as RealSmoother } from "../../frontend/src/lib/vehicleEtaSpeed";

export * from "../../frontend/src/lib/vehicleEtaSpeed";

/**
 * The real smoother, started with the history of a bus that has already been
 * driving at the fixture's 20 km/h detour speed (#666). Until the smoothed speed
 * is stable (4 moving fixes over 45 s) the passenger ETA is priced at the route's
 * planned speed, and the authenticated telemetry controls send fewer, closer
 * fixes than that. Four fixes already make it stable, so the ETAs follow the
 * measured speed from the start, and a bus parked just short of a stop (whose
 * stopped fixes add no samples) gets the "<1 min" ETA that starts its
 * passengers' boarding. The history is dated before the controls' back-dated
 * sample times (about 20-28 s ago) so their fixes still count as newer.
 */
export class VehicleSpeedSmoother extends RealSmoother {
  constructor() {
    super();
    const now = Date.now();
    for (const age of [95_000, 80_000, 65_000, 50_000]) this.update(now - age, 20, now);
  }
}

/**
 * The workspace keeps each ride's smoother in a history across map openings;
 * its default smoother is the warm one above, as the map's own would be.
 */
export class VehicleSpeedHistory extends RealHistory {
  constructor(create: () => RealSmoother = () => new VehicleSpeedSmoother()) {
    super(create);
  }
}
