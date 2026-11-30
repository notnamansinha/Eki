import {expect,it,vi} from "vitest";
vi.mock("../lib/firebaseAdmin",()=>({db:{}}));
vi.mock("./httpOperations",()=>({OPERATION_EXECUTOR_ID:"test-executor",trackFleetLock:()=>()=>{}}));
import {FleetReconciliationBusy,requestFleetReconcile,setFleetReconcileKick} from "./fleetMutationLock";
it("points operators to guarded recovery without suggesting automatic lock expiry",()=>{
  const error=new FleetReconciliationBusy();
  expect(error.message).toContain("/api/v2/fleet-reconciliation-jobs/lock");
  expect(error.message).toContain("previous executor has stopped");
});
it("calls the registered fleet reconcile kick, survives a throwing kick, and is a no-op once cleared",()=>{
  const kick=vi.fn();setFleetReconcileKick(kick);requestFleetReconcile();expect(kick).toHaveBeenCalledTimes(1);
  setFleetReconcileKick(()=>{throw new Error("kick failed");});expect(()=>requestFleetReconcile()).not.toThrow();
  setFleetReconcileKick(null);requestFleetReconcile();expect(kick).toHaveBeenCalledTimes(1);
});
