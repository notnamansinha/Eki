import type { LiveBusSnapshot } from "./liveBusSnapshot";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The buses of one `publicRouteBuses/route:{id}` node for the admin fleet
 * view: the passengers' `buses`, plus `adminBuses`, where the backend
 * publishes the automatic return after a ride (#662). Only an admin can read
 * `adminBuses`; each of its buses is marked `adminOnlyReturn: true` here so
 * Live Ops can name the leg. Passenger stores read `buses` alone and never
 * call this. A bus listed under both (never published that way) keeps its
 * passenger record.
 */
export function fleetRouteBuses(route: unknown): LiveBusSnapshot {
  if (!isRecord(route)) return {};
  const adminOnly = isRecord(route.adminBuses)
    ? Object.entries(route.adminBuses).map(([key, bus]) => [key, isRecord(bus) ? { ...bus, adminOnlyReturn: true } : bus] as const)
    : [];
  const passenger = isRecord(route.buses) ? Object.entries(route.buses) : [];
  return Object.fromEntries([...adminOnly, ...passenger]) as LiveBusSnapshot;
}
