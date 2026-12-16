import { VehicleSpeedHistory as RealHistory, VehicleSpeedSmoother as RealSmoother } from "../../frontend/src/lib/vehicleEtaSpeed";
import { DEMO_SPEED_KMH } from "../../frontend/src/lib/demoRide";

export * from "../../frontend/src/lib/vehicleEtaSpeed";

/**
 * The real smoother, started with the history of a bus that has already been
 * driving for 45 s at the demo speed (four moving fixes over more than 45 s,
 * counting the first live one). The demo bus is scripted as already in service,
 * and until the smoothed speed is stable the passenger ETA is priced at the
 * route's planned speed (#666), not the demo speed.
 */
export class VehicleSpeedSmoother extends RealSmoother {
  constructor() {
    super();
    const now = Date.now();
    for (const age of [50_000, 35_000, 20_000]) this.update(now - age, DEMO_SPEED_KMH, now);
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
