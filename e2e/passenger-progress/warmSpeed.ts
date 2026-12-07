import { VehicleSpeedSmoother as RealSmoother } from "../../frontend/src/lib/vehicleEtaSpeed";

export * from "../../frontend/src/lib/vehicleEtaSpeed";

/**
 * The real smoother, started with the history a bus that has already been
 * driving for 45 s would have (four moving fixes over more than 45 s at the fixture's
 * 20 km/h, counting the first live one). `?cold` skips it, so a bus that has
 * just appeared shows "Calculating" until enough live fixes arrive (#666).
 */
export class VehicleSpeedSmoother extends RealSmoother {
  constructor() {
    super();
    if (new URLSearchParams(window.location.search).has("cold")) return;
    const now = Date.now();
    for (const age of [50_000, 35_000, 20_000]) this.update(now - age, 20, now);
  }
}
