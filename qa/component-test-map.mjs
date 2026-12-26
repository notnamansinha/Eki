// Actual React/jsdom components/hooks; SDK, HTTP and selected children are mocked.
// These L1 observations do not establish browser/provider/emulator acceptance.
const auth = title => ({ path: 'frontend/src/hooks/useAuth.test.tsx', name: `verified auth publication > ${title}`, level: 'L1' });
const boarding = title => ({ path: 'frontend/src/components/passenger/PassengerBoardingView.test.tsx', name: `passenger boarding workflow > ${title}`, level: 'L1' });
const noLocation = title => ({ path: 'frontend/src/components/passenger/PassengerBoardingView.test.tsx', name: `boarding without the passenger's location > ${title}`, level: 'L1' });
const picker = title => ({ path: 'frontend/src/components/passenger/PassengerBoardingView.test.tsx', name: `From → To bar and stop picker > ${title}`, level: 'L1' });
const accountBoarding = title => ({ path: 'frontend/src/components/passenger/PassengerBoardingView.test.tsx', name: `an account that is not a passenger account > ${title}`, level: 'L1' });
const budget = title => ({ path: 'frontend/src/components/passenger/PassengerBoardingView.budgets.test.tsx', name: `boarding preparation and API budgets > ${title}`, level: 'L1' });
const restore = title => ({ path: 'frontend/src/components/passenger/PassengerWorkspace.restore.test.tsx', name: `verified reload boarding recovery > ${title}`, level: 'L1' });
const feedback = title => ({ path: 'frontend/src/components/shared/FeedbackModal.test.tsx', name: `passenger feedback workflow > ${title}`, level: 'L1' });
const authSources = ['frontend/src/hooks/useAuth.ts', 'frontend/src/lib/authState.ts', 'frontend/src/lib/firebaseAppCheck.ts'];
const boardingSources = ['frontend/src/components/passenger/PassengerBoardingView.tsx'];
const demoRide = title => ({ path: 'frontend/src/lib/demoRide.test.ts', name: title, level: 'L1' });
const demoWorkspace = title => ({ path: 'frontend/src/components/passenger/PassengerWorkspace.demoRide.test.tsx', name: title, level: 'L1' });
const tripCarry = title => ({ path: 'frontend/src/components/passenger/PassengerWorkspace.test.tsx', name: `From → To across route changes > ${title}`, level: 'L1' });
const onBoardWorkspace = title => ({ path: 'frontend/src/components/passenger/PassengerWorkspace.onBoard.test.tsx', name: `a passenger's trip across routes > ${title}`, level: 'L1' });
const tour = title => ({ path: 'frontend/src/components/passenger/PassengerWorkspace.tour.test.tsx', name: `app tour > ${title}`, level: 'L1' });
const feedbackSources = ['frontend/src/components/shared/FeedbackModal.tsx', 'frontend/src/lib/feedbackStore.ts'];
const fleetHook = title => ({ path: 'frontend/src/hooks/useActiveBuses.test.tsx', name: `useActiveBuses > ${title}`, level: 'L1' });
const liveOpsReconnect = title => ({ path: 'frontend/src/components/admin/DashboardPanel.test.tsx', name: `Live Ops through an RTDB reconnect > ${title}`, level: 'L1' });
const liveOpsGrace = title => ({ path: 'frontend/src/components/admin/DashboardPanel.liveAccess.test.tsx', name: `admin live data initial load > ${title}`, level: 'L1' });
const reconnectHome = title => ({ path: 'frontend/src/components/passenger/PassengerWorkspace.acceptance.test.tsx', name: `passenger home through a reconnect (NEW-6) > ${title}`, level: 'L1' });
const reconnectGrace = title => ({ path: 'frontend/src/hooks/useRTDBResume.test.tsx', name: `RTDB reconnect grace > ${title}`, level: 'L1' });
const chatPanel = title => ({ path: 'frontend/src/components/shared/MessagingPanel.test.tsx', name: `ride chat user workflows > ${title}`, level: 'L1' });
const rows = [
  ['OPS16', 'The real fleet hook on a synthetic store keeps the last live fleet through a store invalidation and the re-subscriptions of a reconnect until the next listener snapshot, and drops it on a listener failure; mounted Live Ops keeps the bus at its last live position, not an older bus_locations fix, labelled "Reconnecting" with its last update age and with unknown counts, then falls back to the last known fix once a snapshot lacks the bus (BX-02). Inside the reconnect grace the mocked resume state reads "Reconnecting to live data", not "Live data unavailable", and a permission denial still reads as access denied (NEW-6). Only buses in the loaded fleet registry fall back to their bus_locations fix, at any age; an unreadable registry hides none (NEW-7). Real RTDB reconnect timing remains separate.', ['frontend/src/hooks/useActiveBuses.ts', 'frontend/src/components/admin/DashboardPanel.tsx', 'frontend/src/lib/liveDataErrors.ts', 'frontend/src/lib/activeBusEntries.ts'], [
    fleetHook('keeps the last live fleet through a store invalidation until the next listener snapshot'),
    fleetHook('keeps the held fleet when a reconnect re-subscribes, until the new listener delivers'),
    fleetHook('drops the held fleet when the listener fails, since no reconnect will refill it'),
    liveOpsReconnect('does not redraw a live bus at its older bus_locations fix while resuming'),
    liveOpsReconnect('falls back to the last known fix once a snapshot says the bus has left live data'),
    liveOpsGrace('says reconnecting, not unavailable, while a reconnect is inside its grace'),
    liveOpsGrace('still reports a permission denial inside the reconnect grace'),
    { path: 'frontend/src/lib/activeBusEntries.test.ts', name: 'admin fleet last location > draws no last fix for a bus that is not in the fleet registry', level: 'L1' },
    { path: 'frontend/src/components/admin/DashboardPanel.test.tsx', name: 'admin service creation > does not draw the last fix of a bus that is not registered', level: 'L1' }]],
  ['PAX06', 'The real resume hook on a mocked .info/connected gives a drop after live data one reconnect grace of FIRST_LOAD_GRACE_MS, counted from the return of a hidden tab and not restarted by a flapping socket; the mounted passenger home keeps the routes and bus counts of the last delivery under "Reconnecting to live bus data…" through that grace, says "Loading live routes…" when none were held, shows what the reconnected catalog delivers (including no routes or a read failure) at once, and shows the offline copy at once when the browser goes offline; the mounted map leaves the grace to the page banner (NEW-6, 14 Dec 2026 ride). The catalog is a key-aware mock; real socket timing remains separate.', ['frontend/src/hooks/rtdbResumeState.ts', 'frontend/src/hooks/useRTDBResume.ts', 'frontend/src/components/passenger/PassengerWorkspace.tsx', 'frontend/src/components/maps/PassengerMap.tsx'], [
    reconnectGrace('calls a drop after live data a reconnect for the grace period, then an outage'),
    reconnectGrace('counts the grace from the return of a hidden tab whose socket was closed'),
    reconnectGrace('does not restart the grace while the socket flaps'),
    reconnectGrace('shows the outage at once when the browser goes offline'),
    reconnectHome("keeps the live routes under 'Reconnecting' when a hidden tab's socket reopens"),
    reconnectHome('holds the routes while the reopened socket waits for the catalog, then shows what it delivers'),
    reconnectHome('drops the held routes at once when the reconnected catalog read fails'),
    reconnectHome('says loading, not unavailable, when the reconnect has no routes to hold'),
    reconnectHome('shows the offline copy at once when the browser goes offline'),
    { path: 'frontend/src/components/maps/PassengerMap.test.tsx', name: "passenger map device and ride contexts > leaves a reconnect inside its grace to the page banner, not 'reload to retry'", level: 'L1' }]],
  ['CHAT07', 'Mounted passenger workspace with mocked live data offers chat only on the ride the passenger joined; the real chat panel with a mocked Firestore listener and HTTP shows a permission-denied read as an access message ("Board this bus to chat", or "No access to this chat" for an administrator) without Retry and with sending disabled, a 403 send as that access message and a 401 send as an expired sign-in, keeping the draft (NEW-5, 14 Dec 2026 ride). Real Firestore rules and the server 403 remain separate.', ['frontend/src/components/shared/MessagingPanel.tsx', 'frontend/src/components/passenger/PassengerWorkspace.tsx'], [
    { path: 'frontend/src/components/passenger/PassengerWorkspace.test.tsx', name: 'passenger workspace navigation > does not offer chat on a bus the passenger has not boarded', level: 'L1' },
    chatPanel('shows an access message without Retry when the messages read is permission-denied'),
    chatPanel('tells an administrator a denied read is an access problem, not a connection one'),
    chatPanel('shows the access message when a send is refused with 403, keeping the draft'),
    chatPanel('asks the passenger to sign in again when a send returns 401')]],
  ['AUTH07', 'Mounted auth provider keeps readiness closed after the eight-second restoration guard and before mocked role verification resolves; actual ten-second role-fetch/browser recovery remains separate.', authSources, [
    auth('does not mark a slow auth restoration ready or report it as an access error'), auth('does not publish cached/admin identity or open readiness before trusted role verification')]],
  ['AUTH08', 'Mounted auth provider rejects an admin role string without the trusted admin bit and exposes mocked role verification failure/recovery; real Firestore permission/malformed/profile partitions remain separate.', authSources, [
    auth('does not publish admin access from a role string without the trusted admin bit'), auth('keeps role verification failures visible and data readiness closed')]],
  ['AUTH11', 'Mounted auth provider suppresses pending verification/sign-out completions and shows sign-out failure recovery; private listener/chat/map cleanup and focus remain separate.', authSources, [
    auth('keeps pending verification from republishing access during sign-out'), auth('discards a token completion after sign-out'), auth('shows recovery when Firebase sign-out fails instead of leaving a silent closed gate')]],
  ['AUTH12', 'Mounted auth provider discards old-account completion; workspace refuses another UID local hint and aborts delayed previous-account recovery. Map/boarding children and status transport are mocked; all private listener/cache isolation remains separate.', [...authSources, 'frontend/src/components/passenger/PassengerWorkspace.tsx', 'frontend/src/lib/joinedRidePointer.ts'], [
    auth('discards old-account completion during a switch'), restore("does not query another account's local ride hint"), restore('ignores a delayed previous-account response')]],
  ['AUTH13', 'Manual access refresh publishes current mocked passenger claims after admin revocation and forces token refresh; actual deployed revocation and operator assignment propagation remain separate.', authSources, [auth('observes a revoked admin role during manual access refresh')]],
  ['AUTH18', 'Mounted auth provider coalesces manual/online/visible recovery, retries only transient failures with a bounded burst and keeps trusted access closed through timeout/offline recovery. SDK transport is mocked; deployed revocation and provider recovery remain separate.', authSources, [
    auth('coalesces simultaneous access retries, closes the old data gate and forces new security verification'), auth('refreshes a persisted passenger token to the current trusted admin claims before publishing access'),
    auth('recovers transient access with bounded backoff and current trusted claims without relogin'),
    auth('pauses a transient retry offline and coalesces online, visible and manual recovery'),
    auth('bounds a failed retry burst then resumes after ten minutes offline'),
    auth('stops automatic recovery if the next trusted request reveals revoked access'),
    auth('pauses retries while hidden and recovers only on visible resume'),
    auth('discards a timed-out verification after a successful retry'),
    auth('cancels queued automatic recovery on sign-out, account change and unmount')]],
  ['BOARD01', 'Actual boarding component sends the selected stops once, with no code and no passenger location, announcing only a joined acknowledgement. Server UID manifest/arrival/transaction acceptance remains separate.', boardingSources, [boarding('submits the chosen stops once, with no location, and only announces a confirmed join'), boarding('allows stop selection and boarding without displaying or submitting a code')]],
  ['BOARD02', 'Actual boarding component resets destination when boarding stop changes, synchronizes changed destination props without losing its draft, and has no Board button: boarding is sent only once both stops are set and the bus has reached the boarding stop (a published ETA of 1 min, rounded up, counts as arriving, with one more quiet try at 0 min, and a stop the bus has left counts too: while that late attempt is about to be sent or in flight the note says "The bus has left your stop. Marking you on board…" and the drawer "Bus has passed", asking to change stops only once it has failed or been refused, also for Try again and a remounted bar, and never to a restored or held passenger), and never once the bus has passed the destination too. The passenger location is never asked for: no location prompt, distance line or on-the-bus button, and a "not at your stop yet" refusal (BUS_NOT_AT_STOP) is waited out quietly until the next stage. Passenger boarding has no code-length requirement.',
    // boardingProximity.ts (the on-device location watch) was removed on 2026-12-15; it stays listed for the coverage gate.
    [...boardingSources, 'frontend/src/lib/boardingProximity.ts'], [
    noLocation('waits at the stop with no location prompt, distance line or on-the-bus button'),
    boarding('tries while the bus is under a minute away, waits quietly while it is not at the stop yet, and boards when it is'),
    boarding('waits quietly in the trip bar the passenger has reopened while the bus is not at the stop yet'),
    boarding('gives the next ride its own attempts after the bus was not at the stop on another'),
    boarding('boards a passenger who names a stop the bus has already left, as the bus reached it'),
    boarding('at a stop the bus has left > says the bus has left while it marks the passenger on board, and asks to change stops only once that fails'),
    boarding("at a stop the bus has left > says it again for Try again, and the bar's kicker shows no question either way"),
    boarding('at a stop the bus has left > asks to change stops once the backend says the bus has not reached the stop'),
    boarding('at a stop the bus has left > does not say it is marking a passenger whose confirmed trip is being restored, or one whose boarding is held'),
    boarding('at a stop the bus has left > keeps the late wording for a bar mounted again mid-ride, and not once that attempt has finished'),
    boarding('keeps boarding and destination stops distinct'), boarding('starts as a From → To bar with no Board button and nothing chosen'), budget('synchronizes changed destination props while preserving the boarding draft and local edits'),
    boarding('boards while the bus is a minute away'), boarding("tries again, quietly, once the bus is at the stop's point on the road, and never twice for either"),
    boarding('does not join once the bus has passed the destination too, and says so')]],
  ['BOARD04', 'Actual boarding component shows a refused join (other than "not at your stop yet") once with Try again in the drawer and in the reopened bar, never retrying it by itself, sends one join for a double tap, and bounds a never-settling token at ten seconds with no HTTP request. It never asks for the passenger location. Server manifest and retry partitions remain separate.', boardingSources, [
    boarding('shows a failed attempt with Try again and does not retry it by itself'), budget('bounds token preparation separately and never spends the network budget'),
    boarding('offers Try again in the reopened bar after a failed attempt, keeping focus in the bar once on board'), noLocation('sends one join for a double tap on Try again')]],
  ['BOARD20', 'Actual boarding component sends no join for an account whose verified role is administrator or operator and says "Boarding needs a passenger account. You can still track the bus." at every stage, in the drawer and the reopened bar, with no Try again; it takes the backend\'s 403 "A passenger account is required to board." as final for the ride (no later stage, changed stops or remounted bar sends again, also for a passenger on board), keeps Try again for other 403s, ignores a refusal that arrives after sign-out, boards once the verified role says passenger, and still boards any account on the demo ride. The mounted workspace (boarding child mocked) passes the verified role: administrators and operators cannot board, passengers and accounts with no role may. The server role policy itself is covered by the backend route tests (live ride, 14 Dec 2026).', ['frontend/src/components/passenger/PassengerWorkspace.tsx', ...boardingSources], [
    accountBoarding('sends no join for an administrator or operator and says why, at every stage of the bus'),
    accountBoarding("takes the backend's refusal of a non-passenger account as final: no Try again and no try at a later stage"),
    accountBoarding("still offers Try again for a 403 that is not about the account's role"),
    accountBoarding('takes the refusal as final for a passenger on board who changes stops, and sends nothing more'),
    accountBoarding('boards at the current stage once a verified role says passenger'),
    accountBoarding('boards any account on the demo ride, which sends nothing'),
    accountBoarding('ignores a refusal that arrives after the account signed out'),
    accountBoarding("matches the backend's refusal text"),
    { path: 'frontend/src/components/passenger/PassengerWorkspace.acceptance.test.tsx', name: 'scoped passenger acceptance > tells the trip bar that an administrator or operator account cannot board, and a passenger or an account with no role can', level: 'L1' }]],
  ['BOARD22', "Actual boarding component applies a preset trip (the app tour's Next) as a passenger's choice: both stops set and reported, the bar docked into the drawer, an out-of-order preset ignored and no join sent before the bus reaches the stop. The tour flow itself is covered in PassengerWorkspace.tour.test.tsx; server acceptance remains separate.", boardingSources, [boarding("applies a preset trip once, as a passenger's choice, and sends nothing before the bus arrives")]],
  ['MAP30', 'The mounted route timeline keeps a long stop name readable without a duplicate: a short-name chip shows only when it adds to the name, so the route editor\'s 32-character cut ("Godrej Garden (Global School cro"), a short name equal to the name (ignoring case and whitespace), a comma-cut prefix and an empty short name get no chip, while "CC", "Start", "Boarding stop", "Destination" and "Terminus" stay (live ride, 14 Dec 2026). Pixel layout of very long names and many-stop scrolling remain separate.', ['frontend/src/components/passenger/RouteTimelineSheet.tsx', 'frontend/src/lib/stopLabel.ts'], [
    { path: 'frontend/src/components/passenger/RouteTimelineSheet.test.tsx', name: "shows no chip that only repeats a stop's name or cuts it short, and keeps the chips that add something", level: 'L1' }]],
  ['MAP14', 'Actual boarding component and stop picker list every stop in route order with no fold control (owner, 15 Dec 2026): stops the bus has passed stay in place, greyed with "Passed", also when the bus is past every boarding choice; the picker opens on the first upcoming stop with the passed stops above it, the keyboard reaches them, and the list scrolls only when the active stop moves, not on every live update. Real screen-reader output, scrolling and touch acceptance remain separate.', [...boardingSources, 'frontend/src/components/passenger/StopPickerSheet.tsx'], [
    picker('shows live ETA beside every stop, lists passed stops greyed in place and replaces ETAs when telemetry is delayed'),
    picker('lists every stop with no fold control when the bus is past every boarding choice'),
    picker('scrolls the list only when the active stop moves, not on every live update'),
    picker('opens on the first upcoming stop with the passed stops above it, and the keyboard reaches them'),
    picker('goes on to the destination when the boarding stop is changed too, on the one already chosen'),
    picker('shows the page\'s quick ETA like any other, but never boards on it')]],
  ['BOARD09', 'Actual selector excludes the same stop and invalidates destination after a boarding stop change. Unknown/duplicate/reverse choices and authoritative server ordering remain separate.', boardingSources, [boarding('keeps boarding and destination stops distinct')]],
  ['BOARD13', 'Mounted boarding component sends an acknowledged member destination change by itself and boards again in another session, reports each confirmed trip, and keeps a later correction when an earlier confirmed trip is handed back; mocked HTTP does not prove retained joinedAt or atomic membership recheck.', boardingSources, [budget("sends an on-board passenger's stop change, and boards again in a different session"),
    boarding("reports the confirmed trip, and keeps the passenger's later change when that trip is handed back")]],
  ['BOARD18', 'Mounted boarding component ignores a previous session acknowledgement and sends a trip once while the bus waits at the stop, with one token acquisition; malformed/lost-commit reconciliation and durable membership remain separate.', boardingSources, [
    budget('ignores an old HTTP acknowledgement after the session changes'), budget('sends the trip once while the bus waits at the stop')]],
  ['BOARD19', 'Mounted boarding component fences token completion after unmount or session change, aborts in-flight HTTP, and ignores obsolete preparation failures. SDK/HTTP are mocked; real browser lifecycle and server effects remain separate.', boardingSources, [
    boarding('aborts an in-flight join when the boarding view unmounts'), budget('does not start a request when the token arrives after unmount'), budget("fences a former session's preparation and lets the new session board"), budget('ignores late preparation failures after a session change')]],
  ['PAX09', 'Mounted workspace gives each real route its From → To back when it is opened again after Back, Profile or a replayed app tour (the tour route keeps none), a joined passenger stays on board with no second join after viewing another route, and a passenger refused at a stage is not sent again at that stage when the bar is mounted again (an attempt cut short by leaving runs again). Real bar and tour in jsdom; map, live data and HTTP are fixtures.', ['frontend/src/components/passenger/PassengerWorkspace.tsx', ...boardingSources], [
    tripCarry('keeps the chosen stops when the same route is opened again, from Live routes or after Profile'),
    onBoardWorkspace("brings back the bar's stops and the map's when the same route is opened again"),
    onBoardWorkspace('keeps a joined passenger on board after they look at another route and come back'),
    onBoardWorkspace('does not send a refused join again at the same stage after the passenger looks at another route and comes back'),
    boarding('reports each finished attempt, and a bar mounted with it does not try that stage again'),
    tour("gives a real route its From → To back after a replayed tour, whether or not Next opened the tour's route")]],
  ['PAX11', 'Mounted workspace opens another route with no stops chosen (its map gets no destination), and gives the first route its own trip back afterwards. The boarding bar is a reduced mock; stale ETA, unread and chat context partitions remain separate.', ['frontend/src/components/passenger/PassengerWorkspace.tsx'], [
    tripCarry('opens another route with no stops chosen, and gives each route its own trip back')]],
  ['PAX25', 'Mounted workspace waits for mocked membership verification before restoring stops, clears a denied forged hint and refuses an ended ride, including one completed for no progress (completionReason no_progress_timeout); map/boarding children are mocked and real reload/mobile back/HTTP authority remain separate.', ['frontend/src/components/passenger/PassengerWorkspace.tsx', 'frontend/src/lib/joinedRidePointer.ts', ...boardingSources], [
    restore('restores tracking and stops only after membership verification'), restore('clears a forged pointer after membership denial'), restore('does not restore an ended ride as on board'), restore('says a ride completed for no progress has ended, as for an interrupted one'), boarding('shows verified restored choices without replaying boarding or caching a code'),
    boarding('does not say the bus has passed the stops to a passenger whose confirmed trip is being restored')]],
  ['FEED05', 'Mounted feedback modal displays mocked server cooldown without claiming storage; exact 24-hour transactional concurrency/account isolation remain separate.', feedbackSources, [feedback('honors the server cooldown without claiming the feedback was stored')]],
  ['FEED06', 'Mounted feedback modal preserves request ID across an ambiguous mocked network failure and retry. Durable replay and changed-payload conflict remain separate.', feedbackSources, [feedback('reuses the request ID after an ambiguous failure and retries the same feedback')]],
  ['FEED07', 'Mounted feedback modal submits without a backend URL or tunnel and refuses Firestore connection failures without a success or local cooldown; durable atomic rules outcomes are covered by the emulator suite.', feedbackSources, [
    feedback('shows a connection error without success or a local cooldown'), feedback('submits to Firestore with the tunnel offline and no backend URL')]],
  ['FEED09', 'Mounted general-feedback modal disables empty submission and handles Escape/close without sending; rating/backdrop/focus and retained draft partitions remain separate.', feedbackSources, [feedback('supports close and Escape without submitting an empty form')]],
  ['PAX13', 'The browser-simulated demo ride publishes a completed state for its session at the terminus, then starts the next ride as a new session; a mounted workspace with a joined demo ride shows "Demo ride complete" without the feedback prompt, a joined-ride pointer or any HTTP request. Real RTDB completion, feedback eligibility for real rides and the server session lifecycle remain separate.', ['frontend/src/lib/demoRide.ts', 'frontend/src/lib/rideSimulation.ts', 'frontend/src/components/passenger/PassengerWorkspace.tsx'], [
    demoRide('scripted ride > waits at the terminus, then completes so a joined passenger sees the ride end'),
    demoRide('shared demo ride > starts a fresh ride on request, and the next one after a ride completes'),
    demoWorkspace('riding the demo > boards without the backend, keeps no joined-ride pointer, and ends without feedback')]],
];
export const componentTestMap = rows.map(([caseId, scope, sourcePaths, tests]) => ({ caseId, scope, sourcePaths,
  tests: tests.map(link => ({ ...link, semantics: scope })) }));
