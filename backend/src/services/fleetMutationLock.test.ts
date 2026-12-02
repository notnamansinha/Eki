import {expect,it,vi} from "vitest";
vi.mock("../lib/firebaseAdmin",()=>({db:{}}));
vi.mock("./httpOperations",()=>({OPERATION_EXECUTOR_ID:"test-executor",trackFleetLock:()=>()=>{}}));
import {FLEET_RECONCILE_KICK_DEBOUNCE_MS,FleetReconciliationBusy,requestFleetReconcile,setFleetReconcileKick} from "./fleetMutationLock";
import {WorkerFence,bindWorkerCallback,workerGeneration} from "../lib/workerFence";
it("points operators to guarded recovery without suggesting automatic lock expiry",()=>{
  const error=new FleetReconciliationBusy();
  expect(error.message).toContain("/api/v2/fleet-reconciliation-jobs/lock");
  expect(error.message).toContain("previous executor has stopped");
});
it("debounces the fleet reconcile kick, survives a throwing kick, and is a no-op once cleared",()=>{
  vi.useFakeTimers();
  const kick=vi.fn();setFleetReconcileKick(kick);
  requestFleetReconcile();requestFleetReconcile();requestFleetReconcile();
  expect(kick).not.toHaveBeenCalled();
  vi.advanceTimersByTime(FLEET_RECONCILE_KICK_DEBOUNCE_MS-1);expect(kick).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);expect(kick).toHaveBeenCalledTimes(1);
  setFleetReconcileKick(()=>{throw new Error("kick failed");});requestFleetReconcile();
  expect(()=>vi.advanceTimersByTime(FLEET_RECONCILE_KICK_DEBOUNCE_MS)).not.toThrow();
  setFleetReconcileKick(kick);requestFleetReconcile();setFleetReconcileKick(null);
  vi.advanceTimersByTime(FLEET_RECONCILE_KICK_DEBOUNCE_MS);requestFleetReconcile();vi.advanceTimersByTime(FLEET_RECONCILE_KICK_DEBOUNCE_MS);
  expect(kick).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});
it("runs a kick registered under a worker fence inside that fence, and not after revocation",()=>{
  vi.useFakeTimers();
  const fence=new WorkerFence("owner",7,performance.now()+40_000);
  const seen:number[]=[];
  fence.run(()=>setFleetReconcileKick(bindWorkerCallback(()=>{seen.push(workerGeneration());})));
  requestFleetReconcile();vi.advanceTimersByTime(FLEET_RECONCILE_KICK_DEBOUNCE_MS);
  expect(seen).toEqual([7]);
  fence.revoke();requestFleetReconcile();vi.advanceTimersByTime(FLEET_RECONCILE_KICK_DEBOUNCE_MS);
  expect(seen).toEqual([7]);
  setFleetReconcileKick(null);vi.useRealTimers();
});
