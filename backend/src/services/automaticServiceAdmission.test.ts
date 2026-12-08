import {beforeAll,beforeEach,expect,it,vi} from "vitest";
const state=vi.hoisted(()=>({run:vi.fn(),start:vi.fn(),failure:vi.fn(),
  location:{} as Record<string,unknown>,consumed:{} as Record<string,unknown>,blocked:[] as unknown[],stops:[] as unknown[]}));
vi.mock("../lib/boundedKeyedExecutor",()=>({BoundedKeyedExecutor:class {run(...args:unknown[]){return state.run(...args);}}}));
vi.mock("../lib/firebaseAdmin",()=>({db:{collection:(name:string)=>({
  where:()=>({limit:()=>({get:async()=>({size:1,docs:[{id:"driver"}]})})}),
  doc:()=>({get:async()=>({data:()=>name==="bus_locations"?state.location:name==="ride_sessions"?state.consumed:{stops:state.stops}})}),
}),runTransaction:async(work:(transaction:unknown)=>Promise<unknown>)=>work({
  get:async()=>({data:()=>state.location}),
  set:(_ref:unknown,data:Record<string,unknown>)=>{
    const next={...state.location,automaticServiceEpoch:Number(state.location.automaticServiceEpoch??0)+1};
    if("terminalJourney" in data)delete next.terminalJourney;
    state.location=next;
  },
})},rtdb:{ref:()=>({transaction:async(update:(value:unknown)=>unknown)=>{
  state.blocked.push(update({busId:"bus",routeId:"route"}));
}})}}));
vi.mock("../lib/endpointSnapshotVersion",()=>({endpointSnapshotVersion:()=>"route-version"}));
vi.mock("./rideSessionStart",()=>({startAssignedService:state.start,RideSessionStartError:class extends Error{constructor(readonly statusCode:number,message:string,readonly reason?:string){super(message);}},SessionCreationConflict:class extends Error{}}));
vi.mock("../lib/backgroundFailureTracker",()=>({recordBackgroundFailure:state.failure}));
const assignment={busId:"bus",routeId:"route",deviceId:"device",assignmentRevision:1};
const sample=()=>({lat:23,lng:72,speed:0,heading:0,gpsHdop:1,motionState:"stopped" as const,seq:1,timestamp:Date.now(),deviceSentAt:Date.now()});
// The first import loads firebase-admin/firestore; keep it outside the 5 s test timeout under load.
beforeAll(async()=>{await import("./automaticServiceAdmission");},60_000);
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();state.location={};state.consumed={};state.blocked=[];state.stops=[];state.run.mockReset();state.start.mockReset();});
async function admitOnce(){
  state.run.mockImplementation((_key:string,work:()=>Promise<void>)=>work());
  const {scheduleAutomaticServiceAdmission,drainAutomaticServiceAdmission}=await import("./automaticServiceAdmission");
  const {RideSessionStartError}=await import("./rideSessionStart");
  return {RideSessionStartError,run:async()=>{scheduleAutomaticServiceAdmission(assignment,sample());await drainAutomaticServiceAdmission();}};
}
it("starts a new automatic service after cleanup interrupts the previous one",async()=>{
  const {RideSessionStartError,run}=await admitOnce();
  state.start.mockRejectedValueOnce(new RideSessionStartError(409,"ended early","interrupted_session")).mockResolvedValueOnce(undefined);
  await run();
  expect(state.start).toHaveBeenCalledTimes(2);
  expect(state.start.mock.calls[1][1].principalScope).toBe("device:device:1:1");
  expect(state.blocked).toEqual([]);
});
it("keeps an operator-ended service paused until an explicit resume",async()=>{
  const {RideSessionStartError,run}=await admitOnce();
  state.location={automaticServicePaused:true};
  state.start.mockRejectedValue(new RideSessionStartError(409,"ended early","interrupted_session"));
  await run();
  expect(state.start).not.toHaveBeenCalled();
  expect(state.blocked).toEqual([expect.objectContaining({automaticServiceState:"paused"})]);
});
it("starts a new automatic service after a consumed return ride is cut short",async()=>{
  const {run}=await admitOnce();
  state.location={terminalJourney:{consumedBy:"return_ride"}};
  state.consumed={busId:"bus",routeId:"route",status:"interrupted"};
  state.start.mockResolvedValue(undefined);
  await run();
  expect(state.location).toEqual({automaticServiceEpoch:1});
  expect(state.start).toHaveBeenCalledOnce();
});
it("handles synchronous capacity rejection without escaping telemetry background scheduling",async()=>{
  const exhausted=new Error("capacity exhausted");state.run.mockImplementation(()=>{throw exhausted;});
  const {scheduleAutomaticServiceAdmission,drainAutomaticServiceAdmission}=await import("./automaticServiceAdmission");
  expect(()=>scheduleAutomaticServiceAdmission(assignment,sample())).not.toThrow();
  await drainAutomaticServiceAdmission();
  expect(state.failure).toHaveBeenCalledWith("devices.automaticService","Automatic service setup",expect.any(String),exhausted);
  scheduleAutomaticServiceAdmission(assignment,sample());expect(state.run).toHaveBeenCalledTimes(1);
});
it("contains a synchronous capacity rejection while rescheduling the retained latest fix",async()=>{
  let finish!:()=>void;state.start.mockReturnValue(new Promise<void>(resolve=>{finish=resolve;}));
  const exhausted=new Error("reschedule capacity exhausted");
  state.run.mockImplementationOnce((_key:string,work:()=>Promise<void>)=>work()).mockImplementation(()=>{throw exhausted;});
  const {scheduleAutomaticServiceAdmission,drainAutomaticServiceAdmission}=await import("./automaticServiceAdmission");
  scheduleAutomaticServiceAdmission(assignment,sample());await vi.waitFor(()=>expect(state.start).toHaveBeenCalledOnce());
  scheduleAutomaticServiceAdmission(assignment,{...sample(),seq:2});
  const drained=drainAutomaticServiceAdmission();finish();await drained;
  expect(state.run).toHaveBeenCalledTimes(2);
  expect(state.failure).toHaveBeenCalledWith("devices.automaticService","Automatic service setup",expect.any(String),exhausted);
});
it("backs error retries off 2, 4, 8 ... 60 s and resets after a success",async()=>{
  let now=1_000_000;vi.spyOn(performance,"now").mockImplementation(()=>now);
  const {run}=await admitOnce();
  let starts=0;
  const fail=async()=>{state.start.mockRejectedValueOnce(new Error("firestore down"));await run();starts+=1;};
  for(const wait of [2_000,4_000,8_000,16_000,32_000,60_000,60_000]){
    await fail();
    expect(state.start).toHaveBeenCalledTimes(starts);
    now+=wait-1;await run();expect(state.start).toHaveBeenCalledTimes(starts);
    now+=1;
  }
  state.start.mockResolvedValueOnce(undefined);await run();starts+=1;
  await fail();now+=1_999;await run();expect(state.start).toHaveBeenCalledTimes(starts);
  now+=1;state.start.mockRejectedValueOnce(new Error("again"));await run();expect(state.start).toHaveBeenCalledTimes(starts+1);
  vi.restoreAllMocks();
});
it("keeps the 30 s blocked retry and does not escalate it",async()=>{
  let now=2_000_000;vi.spyOn(performance,"now").mockImplementation(()=>now);
  const {run}=await admitOnce();
  state.location={automaticServicePaused:true};
  state.start.mockResolvedValue(undefined);
  for(let i=0;i<3;i+=1){
    await run();
    now+=29_999;await run();now+=1;
  }
  vi.restoreAllMocks();
  expect(state.blocked).toHaveLength(3);
});
const intent=(overrides:Record<string,unknown>={})=>({busId:"bus",routeId:"route",driverId:"driver",sessionId:"evening_ride",
  direction:"forward",directionEndpointVersion:"route-version",completedAt:Date.now()-60_000,turnaroundEligibleAt:Date.now()-30_000,
  consumedBy:null,...overrides});
it("keeps waiting for the return while an unconsumed intent is inside its window",async()=>{
  const {run}=await admitOnce();
  state.location={terminalJourney:intent()};
  state.start.mockResolvedValue(undefined);
  await run();
  expect(state.start).not.toHaveBeenCalled();
  expect(state.blocked).toEqual([expect.objectContaining({automaticServiceState:"awaiting_return"})]);
});
it("starts automatic service in a new generation once an unconsumed return intent's window has passed",async()=>{
  const {run}=await admitOnce();
  const completedAt=Date.now()-22*60*60*1000;
  state.location={automaticServiceEpoch:4,terminalJourney:intent({completedAt,turnaroundEligibleAt:completedAt+30_000})};
  state.start.mockResolvedValue(undefined);
  await run();
  expect(state.location).toEqual({automaticServiceEpoch:5});
  expect(state.start).toHaveBeenCalledOnce();
  expect(state.start.mock.calls[0][1].principalScope).toBe("device:device:1:5");
  expect(state.blocked).toEqual([]);
});
it("releases an unconsumed return intent that can no longer arm after the route's stops changed",async()=>{
  const {run}=await admitOnce();
  state.location={terminalJourney:intent({directionEndpointVersion:"stops-before-the-pin-moved"})};
  state.start.mockResolvedValue(undefined);
  await run();
  expect(state.location).toEqual({automaticServiceEpoch:1});
  expect(state.start).toHaveBeenCalledOnce();
});
it("releases an unconsumed return intent left by another operator or on another route",async()=>{
  const {run}=await admitOnce();
  state.start.mockResolvedValue(undefined);
  state.location={terminalJourney:intent({driverId:"previous_driver"})};
  await run();
  state.location={...state.location,terminalJourney:intent({routeId:"previous_route"})};
  await run();
  expect(state.location).toEqual({automaticServiceEpoch:2});
  expect(state.start).toHaveBeenCalledTimes(2);
  expect(state.blocked).toEqual([]);
});
it("keeps holding an expired return intent while the bus is back at the completed destination",async()=>{
  const {run}=await admitOnce();
  // The sample is at 23,72: the final stop of the forward ride.
  state.stops=[{id:"origin",lat:23.1,lng:72.1},{id:"destination",lat:23,lng:72}];
  const completedAt=Date.now()-22*60*60*1000;
  state.location={automaticServiceEpoch:4,terminalJourney:intent({completedAt,turnaroundEligibleAt:completedAt+30_000})};
  state.start.mockResolvedValue(undefined);
  await run();
  expect(state.start).not.toHaveBeenCalled();
  expect(state.location).toMatchObject({automaticServiceEpoch:4,terminalJourney:expect.objectContaining({sessionId:"evening_ride"})});
  expect(state.blocked).toEqual([expect.objectContaining({automaticServiceState:"awaiting_return"})]);
});
