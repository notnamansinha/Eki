import { FieldValue, type Transaction } from "firebase-admin/firestore";
import { db, rtdb } from "../lib/firebaseAdmin";
import { endpointSnapshotVersion } from "../lib/endpointSnapshotVersion";
import { BoundedKeyedExecutor } from "../lib/boundedKeyedExecutor";
import { startAssignedService, RideSessionStartError, SessionCreationConflict } from "./rideSessionStart";
import { recordBackgroundFailure } from "../lib/backgroundFailureTracker";
import { returnIntentHolds } from "./durableRideRecoveryPolicy";
import { normalizeRideDirection, stopsInRideDirection } from "../lib/rideDirection";
import type { DeviceAssignment } from "./deviceTelemetryService";
import type { TelemetryPayload } from "./telemetryPayload";
import {
  MANUAL_PAUSE_CHECK_INTERVAL_MS, decideManualPauseRelease, MANUAL_END_EARLY_PAUSE_REASON, type ManualPauseState,
} from "../lib/manualPauseRelease";

type AdmissionState = "assignment_required" | "paused" | "awaiting_return" | "setup_pending";
class AdmissionBlocked extends Error {
  /** manualPausedAt: set when bus_locations holds an End ride early pause. */
  constructor(readonly state: AdmissionState, readonly manualPausedAt?: number) { super(state); }
}
const executor = new BoundedKeyedExecutor<string>({maxConcurrent:8,maxPending:128,maxPendingPerKey:1,maxQueueAgeMs:10000});
const pending = new Map<string,Promise<void>>();
const latest = new Map<string,{assignment:DeviceAssignment;sample:TelemetryPayload}>();
const invalidated = new Set<string>();
const retryAt = new Map<string,number>();
const safeId = /^[A-Za-z0-9_-]{1,128}$/;

async function publishBlocked(assignment:DeviceAssignment,state:AdmissionState,manualPausedAt?:number) {
  await rtdb.ref(`activeBuses/${assignment.busId}_${assignment.routeId}`).transaction(value=>{
    // A node recreated after the stale sweep removed the paused one (or under a new route key) has lost the
    // End ride early pause. Restore it so the first-stop release (scheduleManualPauseRelease) can still run.
    const restorePause=manualPausedAt!==undefined && value?.automaticServicePaused!==true;
    if (!value || value.sessionId || value.busId!==assignment.busId || value.routeId!==assignment.routeId ||
        Number(value.retiredAssignmentRevision)>Number(assignment.assignmentRevision??0) ||
        (value.automaticServiceState===state && !restorePause)) return;
    return {...value,automaticServiceState:state,...(restorePause?{automaticServicePaused:true,
      automaticPauseReason:MANUAL_END_EARLY_PAUSE_REASON,automaticPauseDeparted:false,automaticPausedAt:manualPausedAt}:{})};
  },undefined,false);
}

/**
 * How many times one attempt may re-read after a rearm. Each rearm, or each time another replica moved the bus
 * first, spends one; two covers a lost race followed by the next generation also ending early.
 */
const MAX_REARMS=2;
type Rearm="rearmed"|"raced"|"refused";

/**
 * A ride cut short without an operator pause (abandoned-ride cleanup, failure)
 * must not hold the bus paused. Moving to a fresh epoch releases the start key
 * pinned to that ride, so the next admission creates a new service. An admin's
 * "End ride early" sets automaticServicePaused, which holds until the bus is
 * back at its first stop (scheduleManualPauseRelease) or Resume tracking.
 *
 * This is a compare-and-swap on the epoch (and the return marker, when one is being released) the caller read.
 * "raced" means another replica or writer already moved that state, so the caller must re-read it rather than
 * treat the bus as paused: of several concurrent callers exactly one writes epoch + 1.
 */
async function rearmAfterEarlyEnd(busId:string,generation:number,release?:{consumedBy:unknown;sessionId:unknown}):Promise<Rearm> {
  const ref=db.collection("bus_locations").doc(busId);
  return db.runTransaction<Rearm>(async transaction=>{
    const data=(await transaction.get(ref)).data();
    if (data?.automaticServicePaused===true) return "refused";
    if (Number(data?.automaticServiceEpoch??0)!==generation) return "raced";
    // Release only the marker that was read: a turnaround may have consumed it, or a newer completion replaced it.
    if (release && (!data?.terminalJourney || data.terminalJourney.consumedBy!==release.consumedBy ||
        data.terminalJourney.sessionId!==release.sessionId)) return "raced";
    transaction.set(ref,{automaticServiceEpoch:FieldValue.increment(1),
      ...(release?{terminalJourney:FieldValue.delete()}:{})},{merge:true});
    return "rearmed";
  });
}

/**
 * An unconsumed return intent holds the bus only while the turnaround could still arm it: for the operator, route
 * and stops it was completed with, and inside its window or with the bus back at the completed destination.
 * Otherwise the turnaround and the durable restore both refuse it, and keeping it would hold the bus at
 * "awaiting return" indefinitely.
 */
function returnIntentIsVoid(journey:Record<string,any>,assignment:DeviceAssignment,driverId:string,
    endpointVersion:string|null,stops:unknown,sample:TelemetryPayload):boolean {
  if (journey.routeId!==assignment.routeId || journey.driverId!==driverId || journey.directionEndpointVersion!==endpointVersion) return true;
  const direction=normalizeRideDirection(journey.direction);
  const destination=direction && Array.isArray(stops) ? stopsInRideDirection(stops,direction).at(-1) : null;
  return !returnIntentHolds(journey,Date.now(),sample,destination);
}

async function admit(assignment:DeviceAssignment,sample:TelemetryPayload,rearms=MAX_REARMS):Promise<void> {
  if (!assignment.deviceId || !safeId.test(assignment.deviceId)) return;
  const driverQuery=db.collection("drivers").where("assignedBusId","==",assignment.busId).limit(2);
  const deviceRef=db.collection("devices").doc(assignment.deviceId);
  const busRef=db.collection("buses").doc(assignment.busId);
  const locationRef=db.collection("bus_locations").doc(assignment.busId);
  const routeRef=db.collection("routes").doc(assignment.routeId);
  const [drivers,location,route]=await Promise.all([driverQuery.get(),locationRef.get(),routeRef.get()]);
  if (drivers.size!==1) throw new AdmissionBlocked("assignment_required");
  const driverId=drivers.docs[0].id;
  const locationData=location.data();
  if (locationData?.automaticServicePaused===true) {
    const pausedAt=Number(locationData.automaticPausedAt);
    throw new AdmissionBlocked("paused",locationData.automaticPauseReason===MANUAL_END_EARLY_PAUSE_REASON
      ? (Number.isFinite(pausedAt) && pausedAt>0 ? pausedAt : Date.now()) : undefined);
  }
  const endpointVersion=endpointSnapshotVersion(route.data()?.stops);
  if (locationData?.terminalJourney) {
    const journey=locationData.terminalJourney;
    const consumedBy=journey.consumedBy;
    const release={consumedBy,sessionId:journey.sessionId};
    if (typeof consumedBy==="string" && safeId.test(consumedBy)) {
      const consumed=(await db.collection("ride_sessions").doc(consumedBy).get()).data();
      // On whichever route: its schedule may have moved the bus since, and an ended ride never comes back for the intent.
      // A missing one was deleted from history: the turnaround stores the ride and the marker in one transaction.
      if (!consumed || (consumed.busId===assignment.busId && ["failed","interrupted"].includes(consumed.status))) {
        if (rearms>0 && await rearmAfterEarlyEnd(assignment.busId,Number(locationData.automaticServiceEpoch??0),release)!=="refused")
          return admit(assignment,sample,rearms-1);
        throw new AdmissionBlocked("paused");
      }
    } else if (consumedBy==null && rearms>0 && returnIntentIsVoid(journey,assignment,driverId,endpointVersion,route.data()?.stops,sample)) {
      // The new epoch also releases the start key pinned to the completed ride.
      if (await rearmAfterEarlyEnd(assignment.busId,Number(locationData.automaticServiceEpoch??0),release)==="refused")
        throw new AdmissionBlocked("paused");
      return admit(assignment,sample,rearms-1);
    }
    throw new AdmissionBlocked("awaiting_return");
  }
  if (!safeId.test(driverId) || !endpointVersion) throw new AdmissionBlocked("assignment_required");
  const generation=Number(location.data()?.automaticServiceEpoch??0);
  const verify=async(transaction:Transaction)=>{
    const [currentDrivers,device,bus,currentLocation,currentRoute]=await Promise.all([
      transaction.get(driverQuery),transaction.get(deviceRef),transaction.get(busRef),transaction.get(locationRef),transaction.get(routeRef),
    ]);
    const registry=device.data(), fleet=bus.data(), lifecycle=currentLocation.data();
    const routes=fleet?.assignedRoutes??[fleet?.assignedRouteId];
    if (!device.exists || registry?.enabled===false || registry?.busId!==assignment.busId || registry?.routeId!==assignment.routeId ||
        Number(registry?.assignmentRevision??0)!==Number(assignment.assignmentRevision??0) || !bus.exists || fleet?.active===false ||
        !Array.isArray(routes) || !routes.includes(assignment.routeId) || currentDrivers.size!==1 || currentDrivers.docs[0].id!==driverId ||
        currentDrivers.docs[0].data().enabled===false || currentDrivers.docs[0].data().active===false ||
        endpointSnapshotVersion(currentRoute.data()?.stops)!==endpointVersion) throw new AdmissionBlocked("assignment_required");
    if (lifecycle?.automaticServicePaused===true || fleet?.automaticServiceEnabled===false || Number(lifecycle?.automaticServiceEpoch??0)!==generation)
      throw new AdmissionBlocked("paused");
    if (lifecycle?.terminalJourney) throw new AdmissionBlocked("awaiting_return");
  };
  try {
    await startAssignedService({busId:assignment.busId,routeId:assignment.routeId,driverId},{
      principalScope:`device:${assignment.deviceId}:${assignment.assignmentRevision??0}:${generation}`,
      idempotencyKey:"automatic-service-v1",automatic:true,assignmentRevision:assignment.assignmentRevision??0,verify,
    });
  } catch(error) {
    if (rearms>0 && error instanceof RideSessionStartError && error.reason==="interrupted_session" &&
        await rearmAfterEarlyEnd(assignment.busId,generation)!=="refused") return admit(assignment,sample,rearms-1);
    throw error;
  }
}

/** Exponential error backoff 2 s -> 60 s per key (issue #596, D8); reset on success and on invalidation. The 30 s blocked retry is separate. */
const errorFailures=new Map<string,number>();
export function errorBackoffMs(key:string):number {
  const failures=errorFailures.get(key)??0;
  if (errorFailures.size>=1000 && !errorFailures.has(key)) errorFailures.delete(errorFailures.keys().next().value!);
  errorFailures.set(key,failures+1);
  return Math.min(60_000,2_000*2**failures);
}

function admissionKey(assignment:DeviceAssignment):string {
  return `${assignment.busId}/${assignment.routeId}/${assignment.deviceId}/${assignment.assignmentRevision??0}`;
}

/** True while an attempt is running or backing off, so callers can skip work that only leads back here. */
export function isAutomaticServiceAdmissionDeferred(assignment:DeviceAssignment):boolean {
  const key=admissionKey(assignment);
  return pending.has(key) || (retryAt.get(key)??0)>performance.now();
}

/** One bounded startup attempt per bus; fresh position publication never awaits it. */
export function scheduleAutomaticServiceAdmission(assignment:DeviceAssignment,sample:TelemetryPayload):void {
  const now=Date.now();
  if (now-sample.timestamp>60000 || sample.timestamp>now+10000 || typeof sample.gpsHdop!=="number" ||
      !Number.isFinite(sample.gpsHdop) || sample.gpsHdop<0 || sample.gpsHdop>4 || sample.motionState==="uncertain") return;
  const key=admissionKey(assignment);
  if (pending.has(key)) { latest.set(key,{assignment,sample}); return; }
  if ((retryAt.get(key)??0)>performance.now()) return;
  if (retryAt.size>=1000) retryAt.delete(retryAt.keys().next().value!);
  let admitted:Promise<void>;
  try {
    admitted=executor.run(assignment.busId,async()=>{
      try { await admit(assignment,sample); retryAt.delete(key); errorFailures.delete(key); }
      catch(error) {
        if (!invalidated.has(key)) retryAt.set(key,performance.now()+30000);
        if (error instanceof SessionCreationConflict) {
          // A fresh accepted fix is the bounded retry trigger for an interrupted
          // projection. Configuration backoff must not discard that repair fix.
          retryAt.delete(key);
        }
        if (error instanceof AdmissionBlocked) await publishBlocked(assignment,error.state,error.manualPausedAt);
        else if (error instanceof RideSessionStartError || error instanceof SessionCreationConflict) {
          console.warn("[Devices] Automatic service setup pending:",error.message);
          await publishBlocked(assignment,error instanceof RideSessionStartError && (error.reason==="terminal_session" || error.reason==="interrupted_session") ? "paused" : "setup_pending");
        }
        else throw error;
      }
    });
  } catch(error) {
    retryAt.set(key,performance.now()+errorBackoffMs(key));
    recordBackgroundFailure("devices.automaticService","Automatic service setup","[Devices] Automatic service admission rejected:",error);
    return;
  }
  const work=admitted.catch(error=>{
    retryAt.set(key,performance.now()+errorBackoffMs(key));
    recordBackgroundFailure("devices.automaticService","Automatic service setup","[Devices] Automatic service setup failed:",error);
  }).finally(()=>{
    if(pending.get(key)===work)pending.delete(key);
    invalidated.delete(key);
    const next=latest.get(key);latest.delete(key);
    if(next)scheduleAutomaticServiceAdmission(next.assignment,next.sample);
  });
  pending.set(key,work);
}

export async function drainAutomaticServiceAdmission():Promise<void> {
  while(pending.size) await Promise.allSettled([...pending.values()]);
}

/** Registry invalidation also releases a blocked setup retry after configuration repair. */
export function invalidateAutomaticServiceAdmission(deviceId:string):void {
  for(const key of retryAt.keys()) if(key.split("/")[2]===deviceId) retryAt.delete(key);
  for(const key of errorFailures.keys()) if(key.split("/")[2]===deviceId) errorFailures.delete(key);
  for(const key of pending.keys()) if(key.split("/")[2]===deviceId) invalidated.add(key);
}

const manualPauseCheckedAt=new Map<string,number>();

/**
 * "End ride early" pauses only that ride. The pause is released by the bus
 * reporting from near the first stop of its route afterwards (issue #663), so
 * a paused bus is never stranded. Resume tracking stays as a manual override.
 * Bounded: one check per bus per MANUAL_PAUSE_CHECK_INTERVAL_MS, run through
 * the same keyed executor as admission. The next accepted fix then admits the new ride.
 */
export function scheduleManualPauseRelease(assignment:DeviceAssignment,sample:TelemetryPayload,state:ManualPauseState,windowStart:number|null=null):void {
  const now=Date.now();
  if (now-sample.timestamp>60000 || sample.timestamp>now+10000 || typeof sample.gpsHdop!=="number" ||
      !Number.isFinite(sample.gpsHdop) || sample.gpsHdop<0 || sample.gpsHdop>4 || sample.motionState==="uncertain") return;
  const key=`${assignment.busId}/${assignment.routeId}`;
  if (now-(manualPauseCheckedAt.get(key)??0)<MANUAL_PAUSE_CHECK_INTERVAL_MS) return;
  if (manualPauseCheckedAt.size>=1000) manualPauseCheckedAt.delete(manualPauseCheckedAt.keys().next().value!);
  manualPauseCheckedAt.set(key,now);
  const run=async()=>{
    const route=(await db.collection("routes").doc(assignment.routeId).get()).data();
    const first=Array.isArray(route?.stops)?route.stops[0]:undefined;
    if (!first || !Number.isFinite(first.lat) || !Number.isFinite(first.lng)) return;
    const decision=decideManualPauseRelease(state,sample,{lat:Number(first.lat),lng:Number(first.lng)},now,windowStart);
    const nodeRef=rtdb.ref(`activeBuses/${assignment.busId}_${assignment.routeId}`);
    if (decision==="mark_departed") {
      await nodeRef.transaction(value=>{
        if (!value || value.sessionId || value.automaticServicePaused!==true || value.automaticPauseReason!==MANUAL_END_EARLY_PAUSE_REASON) return;
        return {...value,automaticPauseDeparted:true};
      },undefined,false);
      return;
    }
    if (decision!=="release") return;
    const locationRef=db.collection("bus_locations").doc(assignment.busId);
    const released=await db.runTransaction(async transaction=>{
      const data=(await transaction.get(locationRef)).data();
      // Admission reads only bus_locations: when it holds no pause, a pause left on the live node
      // alone (shifts.ts retires it even when bus_locations was not paused) would strand the bus.
      if (data?.automaticServicePaused!==true) return true;
      if (data?.automaticPauseReason!==MANUAL_END_EARLY_PAUSE_REASON) return false;
      transaction.set(locationRef,{automaticServicePaused:false,automaticServiceEpoch:FieldValue.increment(1),
        automaticPauseReason:FieldValue.delete(),automaticPausedAt:FieldValue.delete()},{merge:true});
      return true;
    });
    if (!released) return;
    await nodeRef.transaction(value=>{
      if (!value || value.sessionId || value.automaticServicePaused!==true) return;
      const rest={...value};
      delete rest.automaticPauseReason;delete rest.automaticPauseDeparted;delete rest.automaticPausedAt;
      return {...rest,automaticServicePaused:false,automaticServiceState:null};
    },undefined,false);
  };
  try {
    executor.run(assignment.busId,run).catch(error=>{
      manualPauseCheckedAt.delete(key);
      recordBackgroundFailure("devices.manualPauseRelease","Manual pause release","[Devices] Manual pause release failed:",error);
    });
  } catch(error) {
    manualPauseCheckedAt.delete(key);
    recordBackgroundFailure("devices.manualPauseRelease","Manual pause release","[Devices] Manual pause release rejected:",error);
  }
}
