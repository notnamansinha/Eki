const path = 'backend/src/qaTelemetryChain.integration.test.ts';
const suite = 'authenticated telemetry to durable lifecycle and public emulator projection';
const telemetryMappings = [
  ['GNSS01', 'publishes valid device presence without fabricating passenger service', 'Actual Device authentication, parser, scrypt registry, RTDB transaction and public projection; software only.'],
  ['GNSS03', 'rejects invalid credentials authority fields and original oversized bytes without a live write', 'Forged bus field and invalid credential rejected with absent RTDB/session mutation.'],
  ['GNSS10', 'rejects invalid credentials authority fields and original oversized bytes without a live write', '513 original HTTP bytes rejected before JSON normalization; other partitions remain separate.'],
  ['GNSS11', 'preserves durable ride identity through HTTP duplicate and delayed older fixes', 'Exact retry acknowledges duplicate; persistent/session/public state retains newest fix.'],
  ['GNSS12', 'preserves durable ride identity through HTTP duplicate and delayed older fixes', 'Delayed higher-sequence older capture cannot overwrite newer accepted state.'],
  ['GNSS32', 'publishes valid device presence without fabricating passenger service', 'Observed no-store ingress/responded headers, distinct from browser rendering.'],
].map(([caseId, title, scope]) => ({ caseId, scope,
  sourcePaths: ['backend/src/routes/devices.ts', 'backend/src/services/deviceTelemetryService.ts', 'backend/src/services/liveBusProjection.ts'],
  tests: [{ path, name: `${suite} > ${title}`, level: 'L2', semantics: scope }] }));

export const emulatorTestMap = [...telemetryMappings, {
  caseId: 'TRIP14',
  scope: 'Actual loopback Firestore/RTDB reconciliation expires an unused automatic return after one day of inactivity while preserving overnight readiness and a newer bus lock. Physical GNSS and live cloud behavior remain separate.',
  sourcePaths: ['backend/src/services/abandonedRideReconciler.ts', 'backend/src/services/abandonedRideReconciliationLogic.ts'],
  tests: [{ path: 'backend/src/reconciliation.integration.test.ts',
    name: 'bounded reconciliation against actual Firebase emulators > expires an unused automatic return after 16 hours while protecting overnight readiness and a replacement lock', level: 'L2',
    semantics: 'Seeds armed automatic returns at 13, 17 and 48 hours of inactivity in actual emulators; the production sweep protects the overnight session, interrupts expired returns, removes the matching live node/lock, and preserves a replacement session lock.' },
  { path: 'backend/src/reconciliation.integration.test.ts',
    name: 'bounded reconciliation against actual Firebase emulators > retires the 2026-10-28 stuck ride node after the 10 min grace and never touches running sessions', level: 'L2',
    semantics: 'Issue #577 step 6: the 2026-10-28 state (activeBuses/Bus01_route_01 active and in_service, its session interrupted by End ride early, no lock or active_rides) seeded through a second handle so the SDK transaction starts on a cold cache. The fenced stale pass leaves it alone 1 ms inside the 10 min grace, retires it at the grace (offline, paused, stamped with the pass generation, session fields gone) and repeats as a no-op; nodes of pending, armed and active sessions, a replacement ride and a node a successor generation stamped are untouched, and Firestore is not written. The scheduled reconciler then retires the same state and logs the key under [RideReconciliation] Stale live nodes.' },
  { path: 'backend/src/reconciliation.integration.test.ts',
    name: 'bounded reconciliation against actual Firebase emulators > completes an active ride that reached no stop for three hours while its tracker keeps reporting', level: 'L2',
    semantics: 'The 2026-12-14 Bus01 state in actual emulators: an active route_02 ride whose last stop is 4 h old while its live node has a 1 s old fix is completed with completionReason no_progress_timeout and endTime at that stop; its lock and active_rides record are deleted, the bus epoch advances by one, no completed_trips record is written and the node is retired without a pause, while a ride with a stop 1 h ago keeps its lock and live session.' },
  { path, name: `${suite} > starts a fresh automatic service after the reconciler completes a ride that reached no stop for three hours`, level: 'L2',
    semantics: 'Authenticated telemetry admits an automatic ride, which is then made active with one stop record; the production sweep, its clock 4 h on, completes it with completionReason no_progress_timeout and retires its live node, and the next authenticated fix admits a new session under the advanced automatic-service epoch instead of reporting the bus paused on the completed ride pinned to the old start key. No completed_trips record is written.' }],
}, {
  caseId: 'TRIP12',
  scope: 'Actual loopback Firestore/RTDB transactions move a bus\'s tracker to its scheduled route, ending whatever ride is still open on the old route, departed or not, and settle a completion that races the changeover once. Deployed timing and physical GNSS remain separate.',
  sourcePaths: ['backend/src/services/scheduledRouteSwitch.ts', 'backend/src/lib/busRouteSchedule.ts'],
  tests: [{ path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > ends the bus\'s undeparted evening ride and moves its tracker to the morning route', level: 'L2',
    semantics: 'At 06:05 India time an armed route_02 ride that has not departed is interrupted as route_schedule_switch, its lock and ride record are deleted, device_01 moves to route_01 at revision 4 with no pending retirement, and the old node (seeded through a second handle, so the SDK starts cold) is offline, tombstoned at revision 4, without a session or pause.' },
  { path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > ends last evening\'s admin-only return, left open when the bus parked, and moves its tracker to the morning route', level: 'L2',
    semantics: 'A departed route_02 ride stored as adminOnlyReturn is interrupted as route_schedule_switch with endTime at its bus\'s last fix; its lock and ride record are deleted, device_01 moves to route_01 at revision 4 and the old node keeps no session.' },
  { path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > ends an evening ride left open before its last stop, and moves its tracker to the morning route', level: 'L2',
    semantics: 'An active route_02 passenger ride is interrupted as route_schedule_switch with endTime at its bus\'s last fix; its lock and ride record are deleted, device_01 moves to route_01 at revision 4 and the old node keeps no session or pause.' },
  { path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > never ends a ride twice when it completes at the changeover: exactly one outcome is stored', level: 'L2',
    semantics: 'A completion transaction guarded by the bus lock runs before the switch, after it and at the same time: the session is either completed or interrupted, never both, the lock is released and the tracker moves either way.' },
  { path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > clears the records of a ride deleted from history, and moves the tracker', level: 'L2',
    semantics: 'A bus lock and ride record naming a session that no longer exists are deleted, device_01 moves to route_01 at revision 4 and no session is created.' },
  { path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > lifts an End ride early pause when it moves the tracker', level: 'L2',
    semantics: 'A manual_end_early pause on bus_locations is cleared with its time and reason, and automaticServiceEpoch rises from 4 to 5, in the same transaction as the move.' },
  { path: 'backend/src/scheduledRouteSwitch.integration.test.ts',
    name: 'scheduled route switch against actual Firebase emulators > moves the tracker once when two fixes at the window boundary race, on one or two backend instances', level: 'L2',
    semantics: 'Two concurrent switches from the same revision-3 credential: the real Firestore transaction lets exactly one switch (one invalidation, revision 4, ride interrupted, old node tombstoned once) and the other re-reads the moved registry and reports stale.' }],
}, {
  caseId: 'SEC02',
  scope: 'Actual Firestore and RTDB rules reject stale/missing authorization versions, reassigned/unassigned/deleted drivers and demoted admins while preserving current operator/admin and passenger membership/public reads. Tokens are synthetic; live Auth/provider propagation is separate.',
  sourcePaths: ['firestore.rules', 'database.rules.json'],
  tests: [
    'rejects stale driver tokens after reassignment, unassignment, deletion and repeated assignment',
    'requires current admin authorization in both databases and never revives an old version',
  ].map(title => ({ path: 'backend/src/rulesIntegration.test.ts', name: `Firebase security rules integration > ${title}`, level: 'L2',
    semantics: 'Synthetic old/current tokens exercise actual committed rules against isolated loopback Firestore/RTDB, including forbidden metadata reads and writes.' })),
}, {
  caseId: 'FEED03',
  scope: 'Actual Firestore rules accept direct ride feedback from an exact-manifest passenger of a completed or interrupted session and reject a failed one, and a passenger outside the manifest of an interrupted one. Auth is synthetic; the HTTP route is covered separately.',
  sourcePaths: ['firestore.rules'],
  tests: [{ path: 'backend/src/rulesIntegration.test.ts',
    name: 'Firebase security rules integration > feedback without the backend tunnel > accepts ride feedback from a manifest passenger of an interrupted ride but not a failed one (#665)', level: 'L2',
    semantics: 'Seeds a session with the passenger in its manifest, then submits the same direct ride feedback transaction under actual rules: denied for failed, allowed for interrupted.' },
  { path: 'backend/src/rulesIntegration.test.ts',
    name: 'Firebase security rules integration > feedback without the backend tunnel > rejects interrupted-ride feedback from a passenger outside the manifest (#665)', level: 'L2',
    semantics: 'An interrupted session whose manifest holds another passenger: the outsider, who has a profile, is denied the direct ride feedback transaction under actual rules, while the manifest passenger is allowed.' }],
}, {
  caseId: 'AUTH13',
  scope: 'Production fleet routes publish real emulator authorization records; a saved token loses access after reassignment/deletion/unassignment and cannot regain it when the same identity and assignment are restored. Auth SDK is mocked; live revocation and browser convergence are separate.',
  sourcePaths: ['backend/src/services/userAuthorization.ts', 'backend/src/routes/fleet.ts', 'backend/src/syncRoleClaims.ts'],
  tests: [{ path: 'backend/src/reconciliation.integration.test.ts',
    name: 'bounded reconciliation against actual Firebase emulators > denies a saved token through actual rules after production fleet reassignment and deletion', level: 'L2',
    semantics: 'Real fleet HTTP routes and Admin Firestore/RTDB SDK writes followed by saved-token rules reads; also verifies that null fields do not trigger recurring unassigned-driver revocation.' },
    { path: 'backend/src/reconciliation.integration.test.ts',
      name: 'bounded reconciliation against actual Firebase emulators > serializes CLI publication and fleet demotion with the real durable mutex', level: 'L2',
      semantics: 'Real Firestore mutex contention prevents concurrent fleet demotion/CLI publication; later CLI reads passenger state and publishes matching records in both emulators. Auth is synthetic.' }],
}];
emulatorTestMap.push({
  caseId: 'AUTH14',
  scope: 'Local Firestore sub-oracle: a preserved ride manifest loses passenger chat-read authority when the backend-owned profile is removed; admin and assigned-driver reads remain allowed. Actual OAuth revocation, disabled-account and deployed App Check behavior remain separate.',
  sourcePaths: ['firestore.rules'],
  tests: [{
    path: 'backend/src/rulesIntegration.test.ts',
    name: 'Firebase security rules integration > retained ride membership cannot authorize chat reads after the profile is deleted',
    level: 'L2',
    semantics: 'The same signed emulator principal reads a retained message with its profile present, then is denied after profile deletion while the manifest/message are retained; trusted operator/admin neighbors still succeed.',
  }],
});

// Issue #577 D6: catalog entries of routes deleted in Firestore.
emulatorTestMap.push({
  caseId: 'TRIP25',
  scope: 'Actual loopback Firestore/RTDB: the projection leader prunes the live catalog entries (values, revisions, generations) and the public route node of routes deleted in Firestore that have no bus, under its worker fence. Deployed rules and multi-replica acceptance remain separate.',
  sourcePaths: ['backend/src/services/routeCatalogPrune.ts', 'backend/src/services/liveBusProjection.ts'],
  tests: [{ path: 'backend/src/reconciliation.integration.test.ts',
    name: 'bounded reconciliation against actual Firebase emulators > prunes the catalog entries and public node of deleted routes, keeping routes that exist or still have a bus', level: 'L2',
    semantics: 'With route_01 and Route-1 in Firestore, the two staging QA routes are removed from all three catalog maps and publicRouteBuses; a deleted route with an activeBuses node and one whose public node lists a bus are kept; the remaining routes keep their generations under the new stamp, and a second run prunes nothing.' }],
});

// Public projection leaf writes (EKI-EVD-068): the stale-leader fence enforced by the committed rules, and measured bytes per fix.
const projectionSuite = 'R14 actual SDK publisher fences, recovery and listener isolation';
const projectionSources = ['backend/src/lib/workerFence.ts', 'backend/src/services/liveBusProjection.ts', 'backend/src/services/liveBusProjectionWriter.ts', 'database.rules.json'];
emulatorTestMap.push({
  caseId: 'TRIP26',
  scope: 'Loopback RTDB emulator with the committed rules: a public projection leaf update is accepted only from the generation that claimed the route, at the next revision, with a bus identity matching its keys; a still-running former leader is refused at the destination once its successor claims. Deployed rules and multi-replica acceptance remain separate.',
  sourcePaths: projectionSources,
  tests: [
    { path: 'backend/src/liveBusProjection.fences.integration.test.ts', name: `${projectionSuite} > accepts a fenced leaf update only from the claimed generation at the next revision, under the committed rules`, level: 'L2',
      semantics: 'A resent update, a skipped or omitted revision, a lower or unclaimed generation, a bus whose identity does not match its keys and the former leader after a successor claim are all refused by the committed rules; the writer identity has no other write.' },
    { path: 'backend/src/liveBusProjection.fences.integration.test.ts', name: `${projectionSuite} > stops a still-running former leader at the destination once its successor has claimed the route`, level: 'L2',
      semantics: 'With both generations publishing, the former leader makes one refused attempt and then stops, and the route holds only the successor state.' },
    { path: 'backend/src/liveBusProjection.fences.integration.test.ts', name: `${projectionSuite} > publishes an inline fix once under the claimed generation, with one revision step per fix and no write without the fence`, level: 'L2',
      semantics: 'A fix published from the request path under the claimed generation is one accepted write at the next revision, whichever of the request and the listener writes first; a call without the worker fence writes nothing.' },
    { path: 'backend/src/rulesIntegration.test.ts', name: 'Firebase security rules integration > lets the projection writer publish a packed fix leaf f of at most 256 characters beside the bus identity leaves', level: 'L2',
      semantics: 'The writer can publish f of 256 characters and not 257 or a non-string, a packed bus keeps busId and routeId beside f, and no one else can write f.' },
    { path: 'backend/src/rulesIntegration.test.ts', name: 'Firebase security rules integration > grants the projection writer identity only a route write fenced by the stored generation and the next revision', level: 'L2',
      semantics: 'Passenger, administrator and unauthenticated clients cannot write the projection; the writer uid gets only the fenced route write, once per revision, with matching bus identities.' },
  ],
}, {
  caseId: 'OBS07',
  scope: 'Loopback RTDB emulator measurement of protocol bytes per fix to a passenger route listener, the admin fleet listener and the publisher connections, for whole-route transactions against leaf writes with 1, 5 and 10 buses on a route. TLS and production billing remain separate.',
  sourcePaths: ['backend/src/services/liveBusProjection.ts', 'backend/src/services/liveBusProjectionWriter.ts', 'backend/src/lib/packedBusFix.ts'],
  tests: [{ path: 'backend/src/liveBusProjection.fences.integration.test.ts', name: `${projectionSuite} > delivers a route listener only the changed leaves of a fix, whatever the number of buses on the route`, level: 'L2',
    semantics: 'Leaf listener bytes per fix stay within 2 % across 1, 5 and 10 buses while transaction bytes grow with the bus count; the measurement is printed as R14_LISTENER_WIRE_MEASUREMENT.' },
    { path: 'backend/src/liveBusProjection.fences.integration.test.ts', name: `${projectionSuite} > delivers a packed on-route fix to a route listener in one small publication`, level: 'L2',
    semantics: 'With the packed format and the gate on, an on-route moving bus costs one publication per fix, at most 260 B to a passenger listener and 275 B to the fleet listener, and the first snapshot of one bus at most 1,000 B net of the listener handshake; printed as R14_PACKED_WIRE_MEASUREMENT.' }],
});
