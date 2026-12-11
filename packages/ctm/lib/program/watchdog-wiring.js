'use strict';

// production wiring of the
// program watchdog. The lead adds the one-line call beside `startProgramEvents(S)` in
// server/init/14.js; this module exists so that line stays ONE statement (that file's split plan maps
// its statement ranges, and lib/program/events-wiring.js carries the same warning).
//
// Every dependency lib/program/watchdog.js needs is built here from the LIVE platform, and nothing
// here decides anything: the thresholds, the counting and the de-duplication are the core module's.
//
//   * `lastActivityAt` is the session-status LEDGER's own timestamps (`S._statusLedgerVerdict(...)`
//     — the same call lib/program/events-wiring.js#isIdle makes), falling back to the session's raw
//     PTY/input activity. Reading the verdict has a side effect the platform wants anyway: a verdict
//     that moved only because time passed is recorded on that read (lib/session-status-runtime.js
//     #verdictFor), so the watchdog cannot see a stale verdict.
//   * `readLandingJob` is byte-for-byte lib/program/events-wiring.js's reader: the queue root under
//     `<git common dir>/landing`, resolved from the lane's own declared repo root, never the server's
//     cwd. A lane without a repo root has no queue to read.
//   * `mainDivergence` reads the same two facts `land status --json` `origin.ahead` is built from —
//     the target branch and the publish remote/branch — but ASYNCHRONOUSLY and fork-free, through
// lib/program/main-divergence.js: one brokered
//     `rev-list --left-right --count` per tick, no synchronous git, no re-validation of the policy's
//     authoring-time properties. It also owns the one piece of state the core's contract asks for:
//     SINCE WHEN the divergence has been continuous (measures duration, not a single reading).
//     V1 watches THIS machine's checkout alone; "local main on any box" needs the hub's fleet view of
//     every box, a later change.
//   * `hostLoad` is the host-stats sampler the server already builds: `S._hostStats`
//     (server/init/07.js), whose `latest()` is the same sample lib/api/host-stats.js serves. No
//     sampler on `S` ⇒ null ⇒ no (e) alerts, rather than a guessed load.
// * `runBatchLoop` is batch loop (`lib/program/batch-loop.js#runBatchLoopOnce`), which the
//     core starts DETACHED on the same tick, right after `closeDue`: it integrates each `closed`
// batch, hands the one gate's verdict to verdict handler, and reconciles a submitted
//     landing job back onto the batch row. Its two per-batch dep sets are built here (see
//     `integrationDepsForBatch` / `verdictDepsForBatch`), because the batch commit's gate slot stamp
//     `CTM_PROGRAM_BATCH_GATE=<batchId>` has to be part of the env those deps are CONSTRUCTED with.
// * `groupSync` is session-group replicator (lib/session-group-sync.js), and it is passed as
//     a THUNK — `() => sessionGroupSync()`, resolved at TICK time, never at wiring time — for two
//     reasons. The process singleton is configured by server/init/13.js, and a wiring-time resolve
//     would make this dep depend on boot order for no gain; and a thunk that answers `null` (a CTM
//     that never wired a pool) is exactly the "no pool, dial nothing" default the core then ignores.
//     It sits OUTSIDE the `programPoolEnabled()` gate the reconciler is built under: the anti-entropy
//     sweep is the session-group lane's own, and a CTM with the program pool off still wants it.
//
// adds four more, and each
// is an EXISTING server-scope surface rather than a new one:
//
//   * `closeLaneSession` — lib/program/lane-close.js bound to `S.sessionPark.parkSession` (the same
//     primitive `lane_end` parks through, so a follow-through close and the SA's own end are one code
//     path) and to `laneLiveness`. It is what makes "close = park, never kill"  hold on the tick.
//   * `laneLiveness` / `sessionStatusFor` — the runtime session map's classification and the status
//     LEDGER's verdict, both spelled exactly as lib/api/programs/parts/02-handle-post.js's board doors
//     spell them, so the tick's stage, the nudge's `idle` test and the board's row cannot disagree.
// `sessionStatusFor` additionally
//     answers 'interrupted' for a non-blocking `waiting:interrupted` verdict, so the interrupted stage
//     row lib/program/stage.js#computeLaneStage computes is reachable from the tick at all.
//   * `lifecycleConfig` — `S._lifecycleConfig`, the process's ONE lifecycle policy: the automatic park
//     gate the follow-through is evaluated against.
//
// The watchdog only runs while programs are enabled (CTM_SUPER_AGENT, default ON) — the same gate
// lib/program/events-wiring.js#startProgramEvents applies, so "OFF stops the engine" stays true.

const path = require('node:path');
const programWatchdog = require('./watchdog');
// the dialog's owner fallback —
// the 15-min bound, the two texts and the receipt/dep builders the step reads. startProgramWatchdog
// builds its three readers once (`laneDialogOwner`) and spreads them into createWatchdog's deps.
const { createLaneDialogOwnerDeps } = require('./lane-dialog-owner');
// the stuck-screen notice's production readers, spread into createWatchdog's deps beside `laneDialogOwner`.
const { createLaneResumeBlockedDeps } = require('./lane-resume-blocked');
// the close rule and the liveness
// classifier the follow-through is built from. Both are pure; the platform surfaces they run over
// (`parkSession`, the runtime session map) are the ones this module already reads off `S`.
const laneClose = require('./lane-close');
const { laneLiveness } = require('./lane-liveness');
// the ONE flag read, the interrupted-verdict predicate and the silence decision's thresholds. A
// restart-cut turn is work, so `sessionStatusFor` below substitutes the stage-table word 'interrupted'
// for the ledger's `needs_you`; the four readers adds below feed `decideLaneSilence` instead.
const { sessionStatusWord } = require('./lane-silence');
// the ONE reading of a lane that lives on another machine (the live catalog row
// behind the machine registry). It lives in lib/program/board.js — the module that already resolves a
// lane's machine — so the board's badge and the watchdog's activity can never disagree about which
// machines are answering; the watchdog borrows it rather than growing a second copy.
const { machineEvidenceFor, laneMachineOf, boardCatalog } = require('./board');
// sa the pool reconciler and the machine facts it shares with the rest of the pool lane
// now live in ./watchdog-wiring-deps, together with the program batch's close rule + loop
// — this file's size cap. `startProgramWatchdog` still builds them, at the same point and in the same
// order, through the two factories that module exports.
const { createMachineFacts, createPlatformSteps, waitResolvedFact, laneFactsFor, reviewStuckFact, laneActivityMsFor, silenceFactFor } = require('./watchdog-wiring-deps');
// main-thread-lint's `cliOnlyModules` reviews the CLI-only landing library (lib/landing/git.js) per FILE
// in lib/main-thread-lint-exemptions.json, and THIS file is its reviewed requirer. The reader is handed
// to ./watchdog-wiring-deps#createMachineFacts as an explicit argument instead of being required there,
// so the reviewed list stays exactly one requirer long and the module that walks the checkout stays here.
const landingGit = require('../landing/git');
const programPeerHandlers = require('./peer-handlers');
const programsApi = require('../api/programs');
// the three landing-queue readers the watchdog ((d)/) and the evidence record
// are built from — lifted into a leaf so the programs API can reach them without this module's own
// require of ../api/programs. See the note beside their former home below.
const { readLandingJob, createLaneEvidenceReaders, createReadRunnerAlive, createReadLaneReview } = require('./lane-evidence-readers');
// F3: the "stored flag stands only while nothing landed" RULE lives in lane-evidence.js, not here.
const { unverifiedReadyNow } = require('./lane-evidence');
const { createMainDivergenceReader } = require('./main-divergence');
// sa the owner-question reminder tick that rides this watchdog's 60 s beat.
const { createOwnerQuestionReminders } = require('./owner-question-reminders');
// the follow-up sweep — EM cadence, successor check, push
// auto-settle — on the SAME 60 s beat as the reminder tick below. The loop itself lives in the leaf.
const { startFollowupSweep, openOwnerQuestionIds } = require('./followup-sweep');
// the progress ledger —
// its PURE composer, its own switch and period, the two rules it reports rather than re-implements
// (escalationTrigger's verdict,; the silence episode's decision) and the leaf that owns
// unacked-correction fact. Every one of them is a leaf or a pure module, so this wiring file
// stays the only place the ledger is CONNECTED to the platform.
const { ledgerFor, ledgerPayload, ledgerFactKeys, ledgerDueKeys, openFollowupsSection, machineRestartedPayload } = require('./progress-ledger');
const { progressLedgerEnabled, progressLedgerIntervalMs } = require('./progress-ledger-flag');
// the ONE switch behind which the ledger emits the four new reasons —
// read HERE (this file is not at its cap in the require block) and handed to the tick as a boolean, so
// the pure composer never reads env. CTM_LEDGER_LANE_GONE, default ON; a flag-off tick behaves byte for
// byte as it did before (no lane_gone, no unlanded_work, no boot pass).
const envFlags = require('../env-flags');
const { quietRepeat } = require('./ledger-repeat');
// the ledger's durable push-history readers — moved to their own module so
// this wiring file stays under its file-size cap; see lib/program/watchdog-wiring-steps.js.
const { LEDGER_PUSH_WINDOW_MS, readLatestLedgerPayload, readLedgerPushes, startProgressLedgerLoop, startBootLedgerPass, machineRestartedRowFor, unlandedFactsFor, laneEndedMs, UNLANDED_ENDED_WINDOW_MS } = require('./watchdog-wiring-steps');
// the per-lane `unlanded_work` fact (via lane-unlanded.js
// #laneUnlandedWork) and the ONE-shot `machine_restarted` boot row  live in watchdog-wiring-steps.js
// — this file is at its 1,500-line cap, so they are built there and only CALLED from the tick below.
// the read-only review worker dispatch that rides the SAME tick —
// one review per (lane, ready report), never a gate on landing.
const { createLaneReviewStep, createReviewLauncher, LANE_REVIEW_CLASSES, REVIEW_VERDICTS } = require('./lane-review');
// the periodic hold re-assert's wiring, in its own module (this file is at its cap) —
// `buildHoldReseedStep` picks the caller's own step, `runHoldReseedStep` ticks a present one.
const { buildHoldReseedStep, runHoldReseedStep } = require('./publication-hold-wiring');
const { unackedCorrections } = require('./lane-message-kind');
// the ledger's `dialog` fact, and the one
// guarded read of a liveness reader. Both live in lib/program/lane-key.js — this file is at its
// file-size ceiling, and the fact's subject (the dialog on a lane) is that module's.
const { dialogFactFor, readLiveness: livenessOf } = require('./lane-key');
// the ledger's `em_wait_answered` fact — whether the question behind a lane's EM
// wait was already settled, so its `em_wait` clock stops instead of paging the EM for an answered wait.
// In its own leaf (this file is at its file-size ceiling), like `dialogFactFor` above.
const { emWaitAnsweredFact } = require('./em-wait-answered');
// `applyReportBoundary` is the ESCALATION
// ENTRY POINT the two report doors call — the stall hook below hands the fact over to it rather than
// selecting a trigger or re-stating a threshold of its own.
const { escalationTrigger, collectLaneJobs, applyReportBoundary, retryFailedSwitch, reconcileLaneModel } = require('./escalation');
// (lib/program/lane-silence.js is already imported above for `sessionStatusWord`; the decision itself
// is the same module's, so the tick and the watchdog's silence step can never disagree.)
const { decideLaneSilence } = require('./lane-silence');
// `getLane` is the lane row dedup reads back (the escalation writes `model_choice.source`) —
// the same reader lib/program/escalation.js applies the decision over.
const { listLanes, latestReports, getLane, listFollowups } = require('./store-read');
const { computeLaneStage } = require('./stage');

// The CTM checkout this process runs from. `landingGit.toplevel` walks UP to the repository root, so
// this is correct both in a plain checkout and in a linked worktree (the same answer
// lib/landing/rewake-watch.js#landingRootFor gets from the common dir).
const CTM_ROOT = path.resolve(__dirname, '..', '..');

// ONE reader per process.
// It memoises the toplevel and the parsed landing policy, and every git call it makes goes through
// the boot-time spawn broker (lib/program/main-divergence.js), so the 60 s tick costs at most one
// brokered child — `rev-list --left-right --count` — instead of the 20 synchronous forks that froze
// the main thread for 1.5-2.1 s every minute.
const divergenceReader = createMainDivergenceReader({ ctmRoot: CTM_ROOT });

/** This machine's OWN reading for a session it holds: the status-ledger verdict's stamps, then the
 *  session's raw PTY/input activity. Null = no local session / no readable stamp. */
function localLastActivityAt({ getSession, statusLedgerVerdict }, sessionId) {
  if (!sessionId || typeof getSession !== 'function') return null;
  const session = getSession(sessionId);
  if (!session) return null;
  let verdict = null;
  if (typeof statusLedgerVerdict === 'function') {
    try {
      verdict = statusLedgerVerdict(session, Date.now());
    } catch {
      // expected: a session mid-teardown has no ledger verdict; its raw stamps below still count
      verdict = null;
    }
  }
  const stamps = [
    verdict && verdict.lastAgentOutputAt,
    verdict && verdict.lastAgentEvidenceAt,
    verdict && verdict.lastUserInputAt,
    session.lastPtyActivity,
    session._lastInputTs,
    session.lastUserInputAt,
    session.lastAgentOutputAt,
  ].map(programWatchdog.toMs).filter((value) => value !== null && value > 0);
  return stamps.length ? Math.max(...stamps) : null;
}

/** / the machine reading for a lane,
 * as ONE named function of a session — `machineEvidenceFor` keyed by the machine the session's LANE
 * lives on. Two readers share it: `createLastActivityAt` below (activity stamp) and the
 * watchdog's own freeze test (lib/program/watchdog.js#hasEvidence), so the
 * counter and the badge can never disagree about whether a machine answered.
 * @param {{db:Function}} deps `db()` is the core handle
 * @returns {(sessionId:string) => {known:boolean, reachable:boolean, updatedAtMs:number|null}}
 */
function createMachineEvidence(deps = {}) {
  const db = typeof deps.db === 'function' ? deps.db : () => null;
  return function machineEvidence(sessionId) {
    return machineEvidenceFor(laneMachineOf(db(), sessionId), sessionId);
  };
}

/** (a)'s `lastActivityAt`, built
 * here rather than inline so the reading is a named, testable function (the same reason
 * lib/program/events-wiring.js#createPoolWiring is a factory) — `startProgramWatchdog` injects the
 * production one, tests drive this one.
 * A lane whose `machine_id ≠ ''` has no session on this machine, so the local reading answers null
 * for it and "latest activity" would be the last REPORT alone — a lane working happily on the box
 * would look silent to the hub. The box's own LIVE catalog row is the one freshness reading this side
 * has (`machineEvidenceFor`, lib/program/board.js — the same reader the board badges from), and
 * lib/program/watchdog.js#laneActivityMs already takes the MAX of its candidates, so returning it
 * here makes the lane's activity exactly "the later of its last report and the live catalog row's
 * `updatedAt`".
 * An UNREACHABLE machine has no reading at all, and is explicit that this is UNKNOWN, never
 * "gone": this side must not count the silence as a stall on a box it cannot see. Unknown is
 * therefore answered as "active NOW". That answer can never INCREMENT the counter (`at - activityMs`
 * is 0) — but it must not DECAY it either, which is exactly what its freshness did to the progress
 * test; sa fixes that in lib/program/watchdog.js#stallStep, which now consults
 * `createMachineEvidence` directly and FREEZES the count on an evidence-less tick. The box keeps its
 * own watchdog for its own lane, so the alert is not lost, only un-duplicated here. Same answer when
 * the machine answers but does not list the session: a box that is up and not listing it is not
 * evidence this side may accuse on either (and now not evidence to decay on, either).
 * @param {{db:Function, getSession:Function, statusLedgerVerdict:Function|null}} deps
 * @returns {(sessionId:string) => number|null}
 */
function createLastActivityAt(deps = {}) {
  const local = (sessionId) => localLastActivityAt(deps, sessionId);
  const machineEvidence = createMachineEvidence(deps);
  return function lastActivityAt(sessionId) {
    const evidence = machineEvidence(sessionId);
    if (!evidence.known) return local(sessionId);
    return evidence.reachable && evidence.updatedAtMs !== null ? evidence.updatedAtMs : Date.now();
  };
}

/** the PRODUCTION
 * `lastActivityAt` reader, as a function of the server scope — the same reader `startProgramWatchdog`
 * hands the tick, built here so a caller OUTSIDE this module can have it too.
 * WHY IT IS EXPORTED. lib/program/board.js publishes `idle_since` from exactly this stamp, and the board's caller (lib/api/programs.js's
 * configure, server/init/14.js) is a different module with no access to the wiring's closure. One
 * factory, one reading — the board and the 45 min nudge can never disagree about when a lane went
 * quiet.
 * @param {object} S the server's state object (dbModule, getSession, _statusLedgerVerdict)
 * @returns {(sessionId:string) => number|null}
 */
function createProductionLastActivityAt(S) {
  const scope = S || {};
  return createLastActivityAt({
    db: () => (typeof scope.dbModule.dbFor === 'function' ? scope.dbModule.dbFor('programs') : scope.dbModule.getDomainDb('core')),
    getSession: (id) => (typeof scope.getSession === 'function' ? scope.getSession(id) : null),
    statusLedgerVerdict: typeof scope._statusLedgerVerdict === 'function'
      ? (session, at) => scope._statusLedgerVerdict(session, at)
      : null,
  });
}

/** the SILENCE reader —
 * the last AGENT-authored progress for a session, and NOTHING else.
 * WHY IT IS NOT `localLastActivityAt` (above). That reader is (a)'s activity stamp and deliberately
 * takes the MAX with the session's raw PTY output (`lastPtyActivity`), CTM-typed input (`_lastInputTs`,
 * `lastUserInputAt`) and viewer output. None of those is progress here: a PTY repaint (a restore or a
 * browser attach) can happen while a lane's turn is dead, so a reader that counts paint can never see
 * the stall.
 * WHICH LEDGER STAMP, EXACTLY (audit). The ledger answers five stamps; exactly ONE is
 * provably agent-authored, and it is the one read here — `lastAgentOutputAt`, written ONLY at
 * lib/session-status-ledger.js:678, and only for `AGENT_OUTPUT_KINDS` (66-67):
 * · `agent:transcript`     — the provider transcript FILE grew (lib/session-status-runtime.js:617,
 *                              651): the model wrote words. Agent-authored.
 *   · `agent:output`         — a PTY chunk the classifier called agent words
 *                              (lib/terminal-activity-evidence.js:76 via session-status-runtime.js:532).
 *                              It is recorded only when the chunk is NOT viewer/mouse-provoked, NOT a
 *                              CTM UI refresh, NOT the echo of CTM's own typed input — the echo gate is
 *                              how a nudge typed into a session is excluded (server/parts/
 *                              03-complete-restore.js:789) — and NOT a restore repaint
 *                              (`restoreActivitySuppressed`, lib/restore-runtime.js:51). Agent-authored.
 *   · `agent:busy-line`      — a LIVE busy/spinner line (terminal-activity-evidence.js:56; a stale
 *                              buffered tail is rejected at 03-complete-restore.js:236). The ledger's own
 *                              rule is that a live spinner repaint is still agent work; this is the ONE
 *                              PTY-shaped source left in the stamp, and it needs live bytes.
 * DELIBERATELY NOT READ — `lastAgentEvidenceAt`, which the SAME sample advances (677) for
 * `process:cpu-active`: PROCESS CPU ALONE, whose only guard drops a NON-authoritative provider's sample
 * overlapping a viewer/user stamp (669-672) and an authoritative provider with no open turn (673-674).
 * It is also advanced by `agent:turn-start` / `agent:turn-end` / `agent:waiting` / `agent:background*`
 * and by CTM's own `looping:scheduled-wake` bookkeeping (session-status-runtime.js:1033), and by the
 * rollout's tool-call bookkeeping (597, :602). A CPU-only or CTM-side fact may not end a silence
 * episode, so the narrower stamp is the one that counts. `tests/program-watchdog-silence.test.js` pins
 * this against the REAL ledger: viewer/user/CPU-shaped records move the wider stamp and not this reader.
 * A closer-to-perfect stamp would exclude `agent:busy-line` too (a new ledger field advanced only for
 * `agent:transcript`/`agent:output`). That lives in lib/session-status-ledger.js, a different
 * module, and is left to a separate change.
 * @param {{getSession:Function, statusLedgerVerdict:Function|null}} deps
 * @returns {(sessionId:string) => number|null} epoch ms, or null when the session is unknown / silent
 */
function createAgentActivityMsFor(deps = {}) {
  const getSession = typeof deps.getSession === 'function' ? deps.getSession : () => null;
  const statusLedgerVerdict = typeof deps.statusLedgerVerdict === 'function' ? deps.statusLedgerVerdict : null;
  return function agentActivityMsFor(sessionId) {
    if (!sessionId) return null;
    const session = getSession(String(sessionId));
    if (!session) return null;
    let verdict = null;
    if (statusLedgerVerdict) {
      try {
        verdict = statusLedgerVerdict(session, Date.now());
      } catch {
        // expected: a session mid-teardown has no ledger verdict; a lane with none reads as silent
        verdict = null;
      }
    }
    const stamps = [
      verdict && verdict.lastAgentOutputAt,
      // A host that ever mirrors the ledger's stamp onto the session keeps working (the same defensive
      // read `localLastActivityAt` makes) — never the evidence/CPU/viewer/user stamps above.
      session.lastAgentOutputAt,
    ].map(programWatchdog.toMs).filter((value) => value !== null && value > 0);
    return stamps.length ? Math.max(...stamps) : null;
  };
}

/** (c)'s second half, spelled exactly as lib/program/events-wiring.js#sessionFactsOf.exists and
 *  `isLocalAlive` spell it (`server/parts/*` and this module both ask "is this session still here?"). */
function sessionInCtm(getSession, sessionId) {
  const session = getSession(String(sessionId));
  return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
}

/** `worker_sessions`' own terminal rule — lib/session-create/worker-observability.js#isTerminalWorkerRow
 *  (`report_ready`/`failed`/`exited`, or a `terminal_at` stamp). Duplicated as a two-field predicate
 *  rather than required, so this wiring module keeps its require graph out of lib/session-create. */
function isNonTerminalWorkerRow(row) {
  if (!row) return false;
  const status = String(row.terminal_status == null ? '' : row.terminal_status);
  return !(status === 'report_ready' || status === 'failed' || status === 'exited' || row.terminal_at);
}

/** ((c)): the lane's LIVE workers — rows whose `parent_ctm_session_id` is the
 * lane session, that are NOT terminal, AND whose session is still in CTM.
 * The second half is the whole point of the incident: a worker row that stays non-terminal for an hour
 * after its process is gone (one worker's row did, for over an hour) is a DEAD worker, and CTM never relaunches
 * one — so it must not inhibit the lane's nudge forever. The parent query is the same one
 * `lib/program/watchdog.js#workerSessionIdsFor` has always used; this reader only adds the two liveness
 * halves. An unreadable table is `[]` (no worker evidence), exactly as that reader answers.
 * @param {{db:Function, getSession:Function}} deps
 * @returns {(laneSessionId:string) => string[]}
 */
function createLiveWorkerIdsFor(deps = {}) {
  const db = typeof deps.db === 'function' ? deps.db : () => null;
  const getSession = typeof deps.getSession === 'function' ? deps.getSession : () => null;
  return function liveWorkerIdsFor(laneSessionId) {
    if (!laneSessionId) return [];
    let rows;
    try {
      rows = db().prepare(
        'SELECT ctm_session_id, terminal_status, terminal_at FROM worker_sessions WHERE parent_ctm_session_id = ?',
      ).all(String(laneSessionId));
    } catch (error) {
      const message = String((error && error.message) || error || '');
      if (/no such table/i.test(message)) {
        // expected: the workers table is not on this handle (another domain / a program-less database)
        return [];
      }
      // REPORT: any OTHER read fault must not masquerade as "no live worker" — that answer would let the
      // silence step nudge a lane whose worker is really running, and page its EM for a healthy lane.
      // The answer is still [] ("no evidence this tick"), but the fault is visible in the log.
      console.error('[program-watchdog] live-worker read failed:', message);
      return [];
    }
    return rows.filter((row) => isNonTerminalWorkerRow(row))
      .map((row) => String(row.ctm_session_id || ''))
      .filter((id) => id && sessionInCtm(getSession, id));
  };
}

/** ((d)): is the session's ledger verdict `running` — an open turn, a tool call or declared
 * background work? That is "something live is in flight" for the lane itself, so the silence step
 * inhibits. No verdict readable is `false` ("no evidence of an open turn"), which is the same answer
 * the stage table gets from the same reader.
 * @param {{getSession:Function, statusLedgerVerdict:Function|null}} deps
 * @returns {(sessionId:string) => boolean}
 */
function createLedgerRunningFor(deps = {}) {
  const getSession = typeof deps.getSession === 'function' ? deps.getSession : () => null;
  const statusLedgerVerdict = typeof deps.statusLedgerVerdict === 'function' ? deps.statusLedgerVerdict : null;
  return function ledgerRunningFor(sessionId) {
    if (!sessionId || !statusLedgerVerdict) return false;
    const session = getSession(String(sessionId));
    if (!session) return false;
    try {
      const verdict = statusLedgerVerdict(session, Date.now());
      return Boolean(verdict) && verdict.status === 'running';
    } catch {
      // expected: a session mid-teardown has no verdict; "no open turn" is the honest answer
      return false;
    }
  };
}

/** the EPISODE's durable receipt, straight out of `program_events` — the
 * newest silence nudge for the ticket (`which === 'nudge'`), or the newest `lane_silent` escalation
 * (`which === 'escalate'`). This is what makes "one nudge and at most one push per episode" survive a
 * CTM restart: the row is the state, and the in-memory `Map`s the other steps keep are caches.
 * The payload keys are the ones the producers write (`lane.message` rows carry `source:'lane_silence'`
 * and `ticket_id`; `watchdog.alert` rows carry `type:'lane_silent'` and `ticket_id`), read with
 * `json_extract` and BOUND parameters — never string interpolation. A database that never ran a
 * program has no `program_events` table: that is "no receipt", not an error.
 * @param {object} db the core handle
 * @param {string} ticketId
 * @param {'nudge'|'escalate'} which
 * @returns {number|null} epoch ms of the newest matching row
 */
function lastLaneSilenceAtMs(db, ticketId, which) {
  if (!db || !ticketId || typeof db.prepare !== 'function') return null;
  const sql = which === 'escalate'
    ? `SELECT max(created_at_ms) AS at FROM program_events
        WHERE kind = 'watchdog.alert'
          AND json_extract(payload_json, '$.type') = 'lane_silent'
          AND json_extract(payload_json, '$.ticket_id') = ?`
    : `SELECT max(created_at_ms) AS at FROM program_events
        WHERE kind = 'lane.message'
          AND json_extract(payload_json, '$.source') = 'lane_silence'
          AND json_extract(payload_json, '$.ticket_id') = ?`;
  try {
    const row = db.prepare(sql).get(String(ticketId));
    // `max()` over zero rows is SQL NULL — "no receipt", never the epoch.
    if (!row || row.at === null || row.at === undefined) return null;
    const at = Number(row.at);
    return Number.isFinite(at) ? at : null;
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) {
      // expected: a database that never ran a program has no `program_events` — nothing has been nudged
      return null;
    }
    // REPORT: any other read fault is a real one. The answer is still "no receipt" (so the tick retries
    // rather than silently never nudging), but the fault must be visible.
    console.error('[program-watchdog] lane-silence receipt read failed:', message);
    return null;
  }
}

/**
 * WHAT BECAME OF THE NUDGE — the newest silence nudge row's own delivery state, in the vocabulary the
 * escalation line reads. The receipt above says a nudge was SENT; this says whether it was ever handed
 * over, which is the difference between "the lane was asked and did not answer" and "the lane was never
 * asked". `program_events.state` is the queue's own column (the same one the drain settles):
 *   · `delivered`    -> `'delivered'` — the lane received it, so a silent lane is a silent lane;
 *   · `target_gone`  -> `'gone'`      — the queue settled the row because the session is not there;
 *   · otherwise      -> `'held:<last_error>'` — still on the queue, with the queue's own last reason
 *                       (empty when it recorded none), so the reader never has to guess why.
 * `null` when there is no nudge row, no db handle, or the table does not exist — "no evidence", which
 * leaves the escalation's original sentence exactly as it was.
 * @param {object} db the core handle
 * @param {string} ticketId
 * @returns {string|null} `'delivered'` | `'gone'` | `'held:<reason>'` | null
 */
function laneSilenceNudgeDelivery(db, ticketId) {
  if (!db || !ticketId || typeof db.prepare !== 'function') return null;
  const sql = `SELECT state, last_error FROM program_events
      WHERE kind = 'lane.message'
        AND json_extract(payload_json, '$.source') = 'lane_silence'
        AND json_extract(payload_json, '$.ticket_id') = ?
      ORDER BY created_at_ms DESC, id DESC
      LIMIT 1`;
  try {
    const row = db.prepare(sql).get(String(ticketId));
    if (!row) return null;
    const state = row.state === null || row.state === undefined ? '' : String(row.state);
    if (state === 'delivered') return 'delivered';
    if (state === 'target_gone') return 'gone';
    const reason = row.last_error === null || row.last_error === undefined ? '' : String(row.last_error).trim();
    return `held:${reason || (state === 'pending' ? '' : state)}`;
  } catch (error) {
    const message = String((error && error.message) || error || '');
    if (/no such table/i.test(message)) {
      // expected: a database that never ran a program has no `program_events` — nothing was nudged
      return null;
    }
    // REPORT: a real read fault is still "no evidence", so the escalation keeps its original sentence
    // rather than inventing a delivery state; but the fault must be visible.
    console.error('[program-watchdog] lane-silence nudge delivery read failed:', message);
    return null;
  }
}

/** The status LEDGER's verdict reader as a `(session, at)` function, or null when the scope has none.
 *  PURE accessor: the same call `sessionStatusFor` below makes. */
function statusLedgerVerdictOf(S) {
  return S && typeof S._statusLedgerVerdict === 'function' ? (session, at) => S._statusLedgerVerdict(session, at) : null;
}

/** the four readers
 * the silence episode is decided from, built once per process. Module scope rather than inline in
 * `startProgramWatchdog` (which is at its function-size budget) and each measured over a surface this
 * module already reads — no new platform, no second copy of the session-alive rule:
 * * `agentActivityMsFor` — progress stamp: the LEDGER's agent-authored fields only. It is
 *     deliberately NOT `lastActivityAt` (which includes PTY output and CTM-typed input), because a
 *     restore repaint or a browser attach must never end an episode.
 *   * `liveWorkerIdsFor` — (c): the lane's workers that are non-terminal AND still in CTM.
 *   * `ledgerRunningFor` — (d): the lane's own verdict is `running` (an open turn / tool call).
 *   * `lastLaneSilenceAtMs` —: the episode's durable receipt, read back from `program_events`.
 *   * `laneSilenceNudgeDelivery` —: whether that receipt's nudge row was ever handed to the lane.
 * @param {{getSession:Function, statusLedgerVerdict:Function|null, db:Function}} deps
 * @returns {{agentActivityMsFor:Function, liveWorkerIdsFor:Function, ledgerRunningFor:Function,
 *   lastLaneSilenceAtMs:Function, laneSilenceNudgeDelivery:Function}}
 */
function createLaneSilenceReaders({ getSession, statusLedgerVerdict, db } = {}) {
  return {
    agentActivityMsFor: createAgentActivityMsFor({ getSession, statusLedgerVerdict }),
    liveWorkerIdsFor: createLiveWorkerIdsFor({ db, getSession }),
    ledgerRunningFor: createLedgerRunningFor({ getSession, statusLedgerVerdict }),
    lastLaneSilenceAtMs,
    laneSilenceNudgeDelivery,
  };
}

/** the landing-queue readers used to
 * be defined HERE (readLandingJob, createLaneEvidenceReaders, createReadRunnerAlive). They now live in
 * lib/program/lane-evidence-readers.js — a LEAF that reaches only lib/landing/*, so
 * lib/api/programs/parts/02-handle-post.js can require them at top level without the
 * `watchdog-wiring.js <-> lib/api/programs` cycle this module's own route wiring creates. This module
 * imports them from there and RE-EXPORTS the same two names at the bottom, so its public surface is
 * byte-for-byte what it was.
 */

/** sa the owner-question reminder tick's two OWNER-FACING deliveries, resolved
 * from the caller's dep bundle rather than reached for here.
 * WHY INJECTED. Neither surface is a member of the server state object: the browser fan-out is
 * lib/idle-notify.js's `_deps.broadcastToAll` — `waitState.broadcastToAll`
 * (server/parts/30-wait-state.js), the one fan-out that also records the capture signal — and the phone
 * push is the idle-notify pair `dispatchMobileNotification(mobileNotifications.notifyWaitingInput(input))`
 * (server/parts/07-dispatch-mobile.js; lib/mobile-notification-dispatcher.js#notifyWaitingInput). And no
 * lib file may require `server/parts/*` (lint/dependency-rules.json, the backend ladder), so this module
 * cannot reach for them itself: the caller hands them in, exactly as server/init/14.js already hands
 * lib/program/events-wiring.js#startProgramEvents its `wakeSession`.
 * A bundle missing any of the three is answered `null` — the tick is NOT started rather than started
 * half-wired, because a tick with no `broadcast` would still book `markReminded` and silently eat the
 * schedule (reminders would never be seen again).
 * @param {object} [deps]
 * @param {Function} [deps.broadcastToAll] the browser fan-out (lib/idle-notify.js `_deps.broadcastToAll`)
 * @param {Function} [deps.dispatchMobileNotification] the promise-catching push dispatcher
 * @param {object} [deps.mobileNotifications] the dispatcher instance (`notifyWaitingInput`)
 * @returns {{broadcast:Function, notifyMobile:Function}|null}
 */
function ownerQuestionReminderDeps(deps = {}) {
  const broadcast = typeof deps.broadcastToAll === 'function' ? deps.broadcastToAll : null;
  const dispatch = typeof deps.dispatchMobileNotification === 'function' ? deps.dispatchMobileNotification : null;
  const mobile = deps.mobileNotifications && typeof deps.mobileNotifications.notifyWaitingInput === 'function'
    ? deps.mobileNotifications
    : null;
  if (!broadcast || !dispatch || !mobile) return null;
  // The idle-notify pair, verbatim: the dispatcher owns the promise, so a failed push is reported
  // there and never thrown back into the tick.
  return { broadcast, notifyMobile: (input) => dispatch(mobile.notifyWaitingInput(input)) };
}

/** sa the reminder tick on its own 60 s timer (`WATCHDOG.tickMs`, the same beat as the watchdog's
 * loop), unref'd so it never holds the process open and stopped by the returned function. One pass at a
 * time: a store slower than the beat is skipped, never stacked.
 * @param {{broadcast:Function, notifyMobile:Function}} deps see `ownerQuestionReminderDeps`
 * @param {(error:Error) => void} onError the last-resort report (each row already reports its own fault)
 * @returns {Function} stop
 */
function startOwnerQuestionReminderLoop(deps, onError) {
  const reminders = createOwnerQuestionReminders({
    // The live instance the routes write through (lib/api/programs.js#ownerQuestions, a getter — null
    // until the programs API is configured), read per tick so a late configure() is still seen.
    store: () => programsApi.ownerQuestions,
    broadcast: deps.broadcast,
    notifyMobile: deps.notifyMobile,
    nowMs: () => Date.now(),
  });
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    reminders.tick()
      .catch((error) => { if (typeof onError === 'function') onError(error); })
      .finally(() => { running = false; });
  }, programWatchdog.WATCHDOG.tickMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

// the ledger's five per-lane FACT builders — `waitResolvedFact`,
// `laneFactsFor`, `reviewStuckFact`, `laneActivityMsFor` and `silenceFactFor` — moved VERBATIM into
// lib/program/watchdog-wiring-deps.js (a module this one is not, and which is free of the ./watchdog
// require cycle this file carries). Re-exported below, so every existing caller and
// tests/program-progress-ledger.test.js keeps requiring them from the same module.
/** THE PROGRESS LEDGER TICK — one pass over every ACTIVE program that
 * has ≥ 1 open lane, and exactly ONE `program.ledger` row per program per pass.
 * Bound is a property of this function rather than of a claim: the loop below enqueues ONCE per
 * program whatever the number of lanes (the tick does not fan out, and the payload carries every lane),
 * and the row's own delivery key is the fact — `needs_em` (a PUSH, at most one wake per program per
 * tick) when at least one lane needs its EM AND its fact key is due on the reminder ladder; otherwise
 * `needs_em_known` (a RIDE row, the same fact, already pushed, not yet due a reminder) when a
 * lane still needs its EM, or `quiet` (a RIDE row, 24 h out, nothing woken) when none does.
 * Nothing here writes a lane row: no `program_lane_update`, no park, no end, no model change — the
 * watchdog's own steps and the EM's own doors are the only writers.
 * Every dependency is injected (`db`, `router`, the clock, the landing/silence readers, the review
 * reader), so a test drives the whole thing over an in-memory store and a fake clock without a server.
 * @param {{db:Function, router:object|null, now?:Function, env?:object, readLandingJob?:Function|null,
 *   silenceReaders?:object|null, activityMsFor?:Function|null, readReview?:Function|null}} deps
 * `activityMsFor(sessionId)` is (a)'s activity reader; `readReview` is record reader.
 *   Ctx-after-compact: a `quiet` payload gains `changed:false` when it repeats the last tick.
 * @returns {{tickOnce:Function}}
 */
function createProgressLedgerTick(deps = {}) {
  const handle = typeof deps.db === 'function' ? deps.db : () => deps.db;
  const router = deps.router || null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const env = deps.env;
  const readLandingJob = typeof deps.readLandingJob === 'function' ? deps.readLandingJob : null;
  const silenceReaders = deps.silenceReaders || null;
  const activityMsFor = typeof deps.activityMsFor === 'function' ? deps.activityMsFor : null;
  // the liveness reader the ledger's `dialog` fact is derived from — the SAME
  // classification the board and the watchdog's own steps read (lib/program/watchdog-wiring.js
  // #startProgramWatchdog passes its own `laneLivenessFor`). Absent → every lane carries no dialog fact,
  // exactly as this tick behaved before.
  const laneLiveness = typeof deps.laneLiveness === 'function' ? deps.laneLiveness : null;
  // follow-up: the review record's ONE reader — the SAME one lane-review's own pass
  // (lib/program/lane-review.js#createLaneReviewStep) writes through, so `review_stuck` and the
  // dispatch can never disagree about whether a verdict exists. Built here rather than per lane
  // because it memoises nothing but the two injected surfaces.
  const readReview = typeof deps.readReview === 'function'
    ? deps.readReview
    : createReadLaneReview({ db: () => handle(), env });
  // the review dispatch rides this tick as its OWN step with its OWN flag — a
  // caller can hand one in (a test's recording launcher), or the three deps below build the production
  // one. Absent, the step still runs: the class gate answers, and only `launch` being null suppresses
  // the dispatch itself (nothing is recorded, the next pass re-derives the fact).
  const reviewStep = deps.reviewStep && typeof deps.reviewStep.tickOnce === 'function'
    ? deps.reviewStep
    : createLaneReviewStep({
      db: () => handle(), store: deps.store, now, env,
      launch: typeof deps.launchReview === 'function' ? deps.launchReview : null,
      readWorkerStatus: typeof deps.readWorkerStatus === 'function' ? deps.readWorkerStatus : null,
      requested: typeof deps.reviewRequested === 'function' ? deps.reviewRequested : null,
    });
  /** last-pass counters (see `reviewSummary` on the returned object). */
  const reviewState = { reviews: { dispatched: 0, settled: 0 } };
  /** the hold re-assert rides this tick under its OWN condition (like the review step); a
   *  caller can hand in its own (a test's recording step) or the production one is built here. */
  const holdReseedStep = buildHoldReseedStep(deps, { db: handle, now, env });
  // ONE switch (CTM_LEDGER_LANE_GONE, default ON) behind all four new reasons. Read once per build; the
  // pure composer never reads env. Off → this tick is byte-for-byte the tick.
  const wp5 = envFlags.ledgerLaneGoneEnabled(env);
  const cappedLanes = typeof deps.cappedLanes === 'function' ? deps.cappedLanes : () => [];          //
  const resumeFailedLanes = typeof deps.resumeFailedLanes === 'function' ? deps.resumeFailedLanes : () => []; //
  const bootSettled = typeof deps.bootRestoreSettled === 'function' ? deps.bootRestoreSettled : () => true;   //
  const unlandedDeps = deps.unlandedDeps && typeof deps.unlandedDeps === 'object' ? deps.unlandedDeps : undefined; // seam
  const machineIdOf = () => (typeof deps.machineId === 'function' ? deps.machineId() : (deps.machineId || '')); //
  const bootCauseOf = () => (typeof deps.bootCause === 'function' ? deps.bootCause() : (deps.bootCause || null)); //
  // the machine catalog the `lane_machine_unknown` fact is judged against — the
  // SAME handle the board reads (lib/program/board.js#boardCatalog): the pool catalog when the pool
  // feature is on, else null ("no catalog, no claim"). Injectable (`deps.catalog`) so a unit can drive
  // the verdict; the fact is only ever ASKED under own flag (`catalog: wp5? …: null` below).
  const machineCatalog = deps.catalog !== undefined ? deps.catalog : boardCatalog();

  /** Every ACTIVE program row. Ad-hoc, like the watchdog's own list: a database that never ran one has
   *  no `programs` table at all, which is an empty set rather than an error. */
  function activePrograms() {
    try {
      return handle().prepare("SELECT * FROM programs WHERE state = 'active'").all();
    } catch {
      // expected: no programs table yet — nothing to report a ledger about
      return [];
    }
  }

  /** One program's ledger pass. `null` when the program has neither an open lane nor an open
   *  follow-up (nothing to report) or no active EM to address.*/
  async function tickProgram(program, at) {
    const programId = String(program.id);
    const allLanes = listLanes(handle(), programId);
    const lanes = allLanes.filter((lane) => !lane.ended);
    // an open follow-up alone is enough to report — incident shape is a
    // program whose own lane ENDED leaving one open, so a lane-only reader's `null` would miss it.
    const openFollowups = listFollowups(handle(), programId, ['open']);
    // the `unlanded_work` facts — every OPEN lane, plus any lane ENDED in the
    // last 7 days. Read BEFORE the "nothing to report" guard because an ended lane carrying unlanded
    // work is exactly incident shape: the program's own lane is gone and the commits it left
    // behind are the last thing anyone still needs to know about. Off (or with no git evidence) this is
    // one loop over an empty set and nothing changes.
    let unlanded = [];
    if (wp5) {
      const sinceMs = at - UNLANDED_ENDED_WINDOW_MS;
      const endedRecent = allLanes.filter((lane) => lane.ended && laneEndedMs(lane) !== null && laneEndedMs(lane) >= sinceMs);
      unlanded = await unlandedFactsFor(lanes.concat(endedRecent), {
        laneLiveness, latestReports: (ticketId, n) => latestReports(handle(), ticketId, n), deps: { ...(unlandedDeps || {}), followups: listFollowups(handle(), programId) }, // every state: a followup ack settles the ended lane (lane-landing-sweep.js recordedUnlandedAck)
      });
    }
    if (!lanes.length && !openFollowups.length && !unlanded.length) return null;
    const reportsByLane = {};
    const facts = {};
    // the lane-resume step's own two verdicts for THIS pass — the cap and a refused resume.
    // Read once; a lane in neither set is never called gone. The FLAG gates the three inputs (never the
    // pure composer): with CTM_LEDGER_LANE_GONE off, `bootSettled` is false and both sets are empty, so
    // lib/program/lane-silence.js#decideLaneSilence's `lane_gone` branch is inert and the tick is the
    // tick byte for byte.
    const capped = wp5 ? new Set(cappedLanes().map(String)) : new Set();
    const failed = wp5 ? new Set(resumeFailedLanes().map(String)) : new Set();
    const settled = wp5 ? bootSettled() === true : false;
    for (const lane of lanes) {
      const reports = latestReports(handle(), lane.ticketId, 5);
      reportsByLane[lane.ticketId] = reports;
      // The stage is computed exactly as the watchdog's own tick computes it, so the ledger's row and
      // the board cannot disagree about what stage a lane is in — hands it the SAME
      // liveness verdict the `dialog` fact below is built from, so a lane parked at a dialog reads
      // `blocked` on the row and `lane_blocked_dialog` as its reason, never one without the other.
      const liveness = livenessOf(laneLiveness, lane.ctmSessionId);
      const stage = computeLaneStage(lane, reports, () => false, null, liveness, null);
      facts[lane.ticketId] = laneFactsFor({ lane, reports, stage, at, db: handle(), readLandingJob, silenceReaders, activityMsFor, readReview, liveness,
        bootSettled: settled, resumeCapped: capped.has(String(lane.ticketId)), resumeFailed: failed.has(String(lane.ticketId)),
        // the identity fact rides ONE flag — off, no catalog reaches the
        // builder, so `lane_machine_unknown` is never set (the byte-for-byte tick).
        catalog: wp5 ? machineCatalog : null });
    }
    // An ended lane joins the ROW list only when it actually carries unlanded work, so a program with
    // none keeps the row set byte for byte.
    let rowLanes = lanes;
    if (unlanded.length) {
      rowLanes = lanes.slice();
      for (const entry of unlanded) {
        reportsByLane[entry.lane.ticketId] = entry.reports;
        facts[entry.lane.ticketId] = { ...(facts[entry.lane.ticketId] || {}), stage: entry.stage, unlanded_work: entry.fact };
        if (entry.lane.ended) rowLanes.push(entry.lane);
      }
    }
    const rows = ledgerFor(program, rowLanes, reportsByLane, facts, at);
    // the FACT KEY, then the ladder. A needs-EM lane whose
    // `ticket_id|reason|since` was already pushed and is not yet due a reminder is NOT re-pushed — the
    // row is written `needs_em_known` (a ride) instead of `needs_em` (a push). The history is this
    // program's own durable rows, so a restart cannot repeat a push ; a quiet tick reads nothing.
    const keys = ledgerFactKeys(rows);
    const due = keys.length
      ? ledgerDueKeys(keys, readLedgerPushes(handle(), programId, at - LEDGER_PUSH_WINDOW_MS), at).due.length > 0
      : false;
    const payload = {
      // delivery key: the registry resolves `program.ledger:needs_em` (push),
      // `program.ledger:needs_em_known` (ride) or `program.ledger:quiet` (ride) from this one
      // field — see delivery-class.js#REASON_FIELDS.
      reason: !keys.length ? 'quiet' : (due ? 'needs_em' : 'needs_em_known'),
      tick_ms: progressLedgerIntervalMs(env),
      at: new Date(at).toISOString(),
      ...ledgerPayload(rows),
    };
    // the open-follow-up section, added ONLY when there is one, so a program with
    // none keeps the payload byte-identical to the shape (`openOwnerQuestionIds` is the set).
    if (openFollowups.length) {
      payload.followups = openFollowupsSection(openFollowups, at, openOwnerQuestionIds(handle()));
      payload.followups_open = openFollowups.length;
    }
    // ctx-after-compact: a quiet row that repeats the previous tick (same open lanes, same
    // usage-limit part) is written `changed:false`, so the drain never re-sends the identical line.
    if (payload.reason === 'quiet') payload.changed = !quietRepeat(readLatestLedgerPayload(handle(), programId), payload);
    const target = program.em_ctm_session_id ? String(program.em_ctm_session_id) : '';
    if (!target || !router || typeof router.enqueue !== 'function') return null;
    const id = await router.enqueue({ programId, target, kind: 'program.ledger', payload });
    // `push` (the summary's counter) is the ROW's push-ness, not "a lane needs the EM": a
    // `needs_em_known` row is a ride and must not be counted as a wake.
    return id === null ? null : { id, push: payload.reason === 'needs_em' };
  }

  /** THE ONE-SHOT BOOT PASS. Runs the ledger's `machine_restarted`
   * row for every active program that has a NON-ENDED lane ON THIS BOX — exactly one row per such
   * program, carrying the boot's `startedBecause` and each lane's `resumed|adopted|gone`. It is started
   * by lib/program/watchdog-wiring-steps.js#startBootLedgerPass at bootRestoreSettled() + 60 s, so
   * "next tick" after a restart is never the 15-minute cadence; it is NOT the loop's tick and never runs
   * on the interval. Off (the flag) → nothing at all. Never throws: one program's failure is REPORTED.
   * @returns {Promise<{programs:number, rows:number}>}
   */
  async function bootPassOnce() {
    const summary = { programs: 0, rows: 0 };
    if (!wp5 || !progressLedgerEnabled(env)) return summary;
    const at = Number(now());
    const programs = activePrograms();
    summary.programs = programs.length;
    for (const program of programs) {
      try {
        const id = await machineRestartedRowFor(program, {
          listLanes: (programId) => listLanes(handle(), programId),
          machineId: machineIdOf, bootCause: bootCauseOf, cappedLanes, router, at: Number.isFinite(at) ? at : Date.now(),
        });
        if (id !== null) summary.rows += 1;
      } catch (error) {
        // REPORT: one program's failure must not cost the others their boot row; the pass is one-shot.
        console.error('[program-ledger] boot pass failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  /** half of the pass, on its OWN flag: a refused review pass must never cost the EM its ledger
   * row — the review dispatch is an add-on, and a throwing launcher is REPORTED here rather than
   * escaping into the ledger's own summary.
   */
  async function runReviewStep(step, state) {
    if (!step || typeof step.tickOnce !== 'function') return null;
    try {
      const written = await step.tickOnce();
      if (written) state.reviews = { dispatched: written.dispatched || 0, settled: written.settled || 0 };
      return written;
    } catch (error) {
      // REPORT: the review dispatch is bounded and level-triggered — the next pass re-derives it
      console.error('[lane-review] pass failed:', (error && error.message) || error);
      return null;
    }
  }

  /** ONE pass over every active program. Ticks never overlap (the loop below owns that), a per-program
   * failure is REPORTED and the pass continues (the fact is level-triggered: the next tick re-derives
   * it), and with the flag OFF nothing at all happens — no read, no row (counter-case).
   * THE SUMMARY SHAPE IS AND STAYS: `{programs, rows, pushes}`, exactly as
   * tests/program-progress-ledger.test.js pins it. Own pass
   * reports through `reviewSummary()` below instead of growing this object — a shipped shape is not a
   * place to hang a second feature's counters.
   * @returns {Promise<{programs:number, rows:number, pushes:number}>}
   */
  async function tickOnce() {
    const summary = { programs: 0, rows: 0, pushes: 0 };
    // runs FIRST and under its OWN flag: the two steps share a tick, never a switch
    // (CTM_PROGRAM_LEDGER=0 must not silently disable the review dispatch, and vice versa).
    await runReviewStep(reviewStep, reviewState);
    // re-assert active programs' holds into their landing-root ledgers, before the ledger
    // gate (own flag, own cadence; async fs only, never throws — a failure is REPORTed inside the step).
    await runHoldReseedStep(holdReseedStep);
    if (!progressLedgerEnabled(env)) return summary;
    const at = Number(now());
    const programs = activePrograms();
    summary.programs = programs.length;
    for (const program of programs) {
      try {
        const written = await tickProgram(program, Number.isFinite(at) ? at : Date.now());
        if (!written) continue;
        summary.rows += 1;
        if (written.push) summary.pushes += 1;
      } catch (error) {
        // REPORT: one program's failure must not cost the others their tick; the next tick retries
        console.error('[program-ledger] tick failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  return {
    tickOnce,
    // the one-shot boot pass, exposed so lib/program/watchdog-wiring-steps.js
    // #startBootLedgerPass can run it once at settle + 60 s and a test can drive it directly.
    bootPassOnce,
    // counters, read beside own summary so the shipped `{programs, rows, pushes}` shape
    // never grows a second feature's keys.
    reviewSummary: () => ({ ...reviewState.reviews }),
    // C-c: the hold-reseed step's own refresh loop, stopped with the watchdog (absent for a test's step).
    stopHoldReseed: typeof holdReseedStep.stop === 'function' ? holdReseedStep.stop : () => {},
  };
}

/** the review dispatch's production deps — the
 * SAME store op every lane write goes through, the launcher that writes the generated brief and calls
 * `createWorkerSession({worker_profile:'review', parentAgentSessionId: <the program's EM>})`, and the
 * worker-status reader that settles the verdict. `startProgramWatchdog` is at its own function-size
 * budget, so the block lives here as one named unit rather than inline at the call site; nothing here is
 * a second worker-launch path — it is the one `POST /api/sessions/delegate` is a thin wrapper around,
 * and `require`ing the delegate module INSIDE the readers keeps this wiring module from pulling the
 * whole session-create graph at load time.
 * @param {(op:string, args:object) => Promise<any>} store the caller's own program-store door
 * @returns {{store:Function, launchReview:Function, readWorkerStatus:Function}}
 */
function reviewDispatchDeps(store) {
  return {
    store,
    launchReview: createReviewLauncher(),
    readWorkerStatus: (ctmSessionId) => {
      const status = require('../session-create/delegate-worker').getWorkerStatus(ctmSessionId);
      return status ? { status: status.status, report_text: status.report_text || '' } : null;
    },
  };
}

/** (escalation-) The convergence an ALREADY-ESCALATED lane still owes, run BEFORE the de-dup
 * answers `already_escalated` so the de-dup never strands a lane on the old model (the failure mode:
 * the escalation was accepted, the switch failed asynchronously, and every later tick hit
 * `already_escalated` and did nothing for a long stretch).
 * Two existing, already-bounded steps, in order:
 *   1. {@link retryFailedSwitch} — a `model_switch_failed` marker the escalation (or the async
 *      write-back) left behind is retried, bounded by MAX_SWITCH_ATTEMPTS.
 *   2. {@link reconcileLaneModel} — the durable running-vs-recorded comparison, bounded by
 *      RECONCILE_MAX_ATTEMPTS, re-requests a divergent lane or records `switch_stuck_queued`.
 * No new loop, timer or flag: this is the SAME convergence the report boundary runs, just reachable from
 * the idle tick. Reports `{converged:false}` when neither step changed anything (→ `already_escalated`).
 * @returns {Promise<{converged:boolean, reason?:string, model_switch_failed?:object}>}
 */
async function convergeEscalatedLane(lane, deps = {}) {
  let current = lane;
  let reason = null;
  let modelSwitchFailed = null;
  const retried = await retryFailedSwitch(current, deps);
  if (retried) {
    if (retried.lane) current = retried.lane;
    if (retried.retried) reason = retried.ok ? 'switch_retried' : 'switch_retry_failed';
  }
  const reconciled = await reconcileLaneModel(current, deps);
  if (reconciled && reconciled.reconciled && !reason) {
    reason = reconciled.reason;
    modelSwitchFailed = reconciled.model_switch_failed || null;
  }
  return reason ? { converged: true, reason, model_switch_failed: modelSwitchFailed } : { converged: false };
}

/** the STALL ESCALATION HOOK —
 * the ONE off-report path permits. It exists because had no
 * production call site at all: a lane hung INSIDE a tool call never crosses a report
 * boundary, so the two report doors could never escalate it — the long hang this hook fixes.
 * WHAT IT CALLS. `lib/program/escalation.js#applyReportBoundary` — the SAME entry point the two
 * report doors call (`lib/api/programs/parts/02-handle-post.js#applyBoundarySafely` and
 * `lib/api/programs/init/01.js`), with the report door's own input `{ticketId, readLandingJob}`. The
 * watchdog owns the COUNT  and `lib/program/escalation.js` owns the DECISION, so this hook
 * selects no trigger, states no threshold and inlines no `3`: everything from T1/T2/T3 to an EM-pending
 * model change is that call's own verdict.
 * WHY IT CANNOT FIRE 660 TIMES. Lib/program/watchdog.js:1157 gates on `stallCount >=
 * WATCHDOG.stallAlertAt` alone, so the hook is invoked on EVERY 60 s tick of a long stall — ~660 calls
 * across 11 hours. The de-dup is DURABLE and is the escalation's OWN record: `escalateAtBoundary`
 * writes `program_lanes.model_choice_json` with `source:'escalation'`, and this hook reads that row
 * back before handing anything over. The row is SQLite state, so a CTM restart — or a re-created
 * watchdog — cannot produce a second escalation for the same lane (the in-memory `Map`s the other steps
 * keep are caches). This is the same disposition `lastLaneSilenceAtMs` above gives its episode, read
 * from the row rather than from memory.
 * WHY IT CANNOT TAKE THE TICK DOWN. The returned function is `async`, so it can never throw
 * SYNCHRONOUSLY into the tick's lane loop, and its whole body sits in one try/catch that REPORTS and
 * resolves to `{escalated:false, reason:'error'}`. lib/program/watchdog.js:1159-1161 only catches a
 * RETURNED rejection, so a synchronous throw here would cost every remaining step of that lane's tick.
 * THE MID-TURN GUARD. The entry point records the choice and REQUESTS the park + relaunch through
 * lib/lead-model-switch.js, which never moves a busy session mid-turn (it defers to the next idle
 * edge — lib/lead-model-switch/parts/02-create-lead.js:306/655). Off the report boundary the count can
 * be a tick — or a process restart — old, so this hook additionally refuses to act on a lane with
 * something IN FLIGHT: the same `inFlightLandingJob` fact the counter itself consults, which is only ever true when the counter did NOT
 * count this tick. It can therefore never withhold a count the counter made.
 * @param {{db:Function|object, mutate:Function, router?:object, readLandingJob?:Function,
 *   readRunnerAlive?:Function, now?:Function, staffingDeps?:object, switchLeadModel?:Function,
 *   delegateDefault?:object, routeHealth?:Function, landingRoot?:string, apply?:Function}} deps `db` is
 *   the core handle or a thunk answering it; `apply` and every escalation dep are seams a test injects
 *   (`productionStallEscalationDeps` builds the production set, including `landingRoot`).
 * @returns {Function} `({lane, stallCount, reports}) => Promise<object>` — never throws, never rejects
 */
function createStallEscalation(deps = {}) {
  const apply = typeof deps.apply === 'function' ? deps.apply : applyReportBoundary;
  const readLandingJobFor = typeof deps.readLandingJob === 'function' ? deps.readLandingJob : null;
  const readRunnerAliveFor = typeof deps.readRunnerAlive === 'function' ? deps.readRunnerAlive : null;
  const escalationDeps = {
    mutate: deps.mutate,
    router: deps.router || null,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    staffingDeps: deps.staffingDeps,
    switchLeadModel: deps.switchLeadModel,
    delegateDefault: deps.delegateDefault || null,
    routeHealth: deps.routeHealth,
    // (escalation-): the two launch-truth readers `reconcileLaneModel` compares, carried
    // by `productionStallEscalationDeps` economy bundle. This allow-list is a filter, not a spread, so
    // without these two the idle tick would converge nothing — its boundary would keep escalating a lane
    // whose lead already runs the recorded choice (and never record `switch_stuck_queued`).
    leadRunningModel: deps.leadRunningModel,
    leadSwitchPending: deps.leadSwitchPending,
    // the landing root the fix-request read walks, when this bundle wires one
    // (`productionStallEscalationDeps`); escalation.js resolves the lane's own repoRoot otherwise.
    landingRoot: deps.landingRoot,
  };

  /** durable read: has THIS lane's escalation already been recorded? The record is the lane row
   * the escalation application itself writes (`model_choice.source === 'escalation'`,
   * lib/program/escalation.js:160-180) — read back from the DB on every invocation, never from memory.
   * Any source is accepted (T1, T2 or T3): the fact is "this lane was already escalated", which is
   * exactly the state the entry point's own `isOnTlDefault` guard declines to escalate again.
   * @returns {boolean}
   */
  function alreadyEscalated(handle, lane) {
    try {
      const row = getLane(handle, lane.ticketId) || lane;
      const choice = row && row.modelChoice;
      return Boolean(choice) && choice.source === 'escalation';
    } catch (error) {
      // REPORT: an unreadable row is NOT "already escalated" — the escalation is level-triggered, so
      // the next tick re-derives it (the disposition `lastLaneSilenceAtMs` gives its own read fault).
      console.error('[program-watchdog] stall escalation receipt read failed:', (error && error.message) || error);
      return false;
    }
  }

  return async function onStallEscalate({ lane, stallCount, reports } = {}) {
    try {
      if (!lane || !lane.ticketId || lane.ended) return { escalated: false, reason: 'no_lane' };
      const handle = typeof deps.db === 'function' ? deps.db() : deps.db;
      if (!handle) return { escalated: false, reason: 'no_store' };
      if (alreadyEscalated(handle, lane)) {
        // (escalation-) The de-dup must not BLOCK convergence: an escalated lane still gets
        // the bounded retry of a switch that failed asynchronously, then the running-vs-recorded
        // reconciliation. A lane that has nothing to converge answers `already_escalated` exactly as
        // before — this is level-triggered, so the next tick re-derives the same fact.
        const row = getLane(handle, lane.ticketId) || lane;
        const converged = await convergeEscalatedLane(row, { db: handle, ...escalationDeps });
        if (converged.converged) {
          return {
            escalated: false, reason: converged.reason, stall_count: Number(stallCount) || 0,
            ...(converged.model_switch_failed ? { model_switch_failed: converged.model_switch_failed } : {}),
          };
        }
        return { escalated: false, reason: 'already_escalated', stall_count: Number(stallCount) || 0 };
      }
      if (programWatchdog.inFlightLandingJob(lane, Array.isArray(reports) ? reports : [], readLandingJobFor, readRunnerAliveFor)) {
        return { escalated: false, reason: 'in_flight', stall_count: Number(stallCount) || 0 };
      }
      return await apply(
        { ticketId: String(lane.ticketId), readLandingJob: readLandingJobFor },
        { db: handle, ...escalationDeps },
      );
    } catch (error) {
      // REPORT: a failed escalation never takes the tick down, and the promise RESOLVES — the count is
      // level-triggered, so the next tick re-derives the same fact.
      console.error('[program-watchdog] stall escalation failed:', (error && error.message) || error);
      return { escalated: false, reason: 'error' };
    }
  };
}

/** the escalation's PRODUCTION deps for the watchdog tick — the same two surfaces the report door
 * hands `applyReportBoundary` (`{...programOpsDeps(), switchLeadModel}`), so the boundary and the tick
 * escalate a lane through ONE implementation:
 * * `staffingDeps.getSetting` is the process's ONE settings reader (`S._controlSnapshot`, the exact
 *     expression server/init/14.js passes as the programs API's `getSetting`), which is what makes the
 *     TL default  resolvable here at all — unwired, every escalation would answer
 *     `staffing_error` and the seam would be dead in production for a second time.
 *   * `switchLeadModel` / `delegateDefault` / `routeHealth` are lib/program/economy-wiring.js
 *     #buildEconomyDeps(S) — the bundle server/init/14.js spreads into the programs API's deps: the
 *     park + relaunch request that never moves a busy lead mid-turn, and the two model rules.
 * The bundle also carries its own `readLandingJob`; the caller spreads this FIRST and its own reader
 * (lib/program/lane-evidence-readers.js, the (d) one) over the top, so the tick keeps ONE landing
 * reader — the two are the same queue read and only one of them may win by accident.
 * `listModelOptions` answers the EMPTY list: the production reader is an upstream HTTP read of Memda's
 * catalog (lib/api/programs/parts/01-super-agent.js#defaultLoadCatalogItems), which a 60 s tick must
 * never start. It is consulted only on the unset-refusal path, and the refusal CODE escalation.js
 * reports — `staffing_default_unset` — is unchanged by it.
 * @param {object} S the server boot scope (server/init/14.js)
 * @returns {{staffingDeps:object|undefined, delegateDefault:Function, routeHealth:Function,
 *   switchLeadModel:Function, landingRoot:string|undefined}}
 */
function productionStallEscalationDeps(S) {
  const scope = S && typeof S === 'object' ? S : {};
  const control = scope._controlSnapshot;
  return {
    // the fix-request landing root this machine's lanes land into — CTM's own
    // `<git common dir>/landing` (the expression lib/program/events-wiring.js#readLandingJob uses, and
    // the value lib/landing/rewake-watch.js#landingRootFor returns). Resolved ONCE, at wiring, by
    // `ctmLandingRoot`; escalation.js falls back to the lane's own repoRoot when it is undefined.
    landingRoot: ctmLandingRoot(),
    staffingDeps: typeof (control && control.getSetting) === 'function'
      ? {
        getSetting: (key, defaultValue) => control.getSetting(key, defaultValue),
        listModelOptions: async () => [],
      }
      : undefined,
    ...require('./economy-wiring').buildEconomyDeps(scope),
  };
}

/** CTM's own landing root — `<git common dir>/landing` of its checkout — or `undefined`
 * when the git dir cannot be read at wiring time (lib/landing/git.js#commonDir spawns `git rev-parse`).
 * A missing root is not fatal: lib/program/escalation.js#landingRootOf resolves each lane's OWN repoRoot
 * instead, so T5 still works and a broken git never takes the watchdog's boot down.
 * @returns {string|undefined}
 */
function ctmLandingRoot() {
  try {
    return path.join(landingGit.commonDir(CTM_ROOT), 'landing');
  } catch (error) {
    // REPORT: no wiring-time root; the escalation falls back to the lane's own repoRoot per lane.
    console.error('[program-watchdog] CTM landing root resolution failed:', (error && error.message) || error);
    return undefined;
  }
}

/** the watchdog's two close deps, resolved at CALL time.
 * WHY CALL TIME. `S.closeLaneRuntime` is published on the boot scope by server/init/14.js:589, seven
 * lines AFTER :582 calls `startProgramEvents(S)` → `startProgramWatchdog(S, router)` — so a read at
 * wiring time is null for the whole process lifetime, `closeStep` returns on its first guard and every
 * ended lane keeps its session (the regression: 50 h, zero `[program-watchdog] lane close` lines).
 * The forwarder reads the property on every call, so the boot order cannot matter; `S.sessionPark`, the
 * other runtime this file binds, arrives from server/init/01.js and is unaffected.
 * `.available()` is probe: `closeStep` reads it each tick so a closer that is missing is a
 * REPORTED fact (lib/program/watchdog-lane-steps.js#createCloserGapReport) rather than a silent no-op.
 * A closer that is gone answers `{state:'failed', reason:'close_unavailable'}` — the same "failed" the
 * primitive itself answers with no closer (lib/program/lane-close.js:118); neither is a second way to
 * close a session .
 * @param {object} S the server boot scope (server/init/14.js)
 * @returns {{closeLaneRuntime:Function, closeLaneSession:Function}} both ALWAYS functions
 */
function createLaneCloseRuntime(S) {
  const runtimeCloser = () => (S && typeof S.closeLaneRuntime === 'function' ? S.closeLaneRuntime : null);
  const closeLaneRuntime = (sessionId, opts) => {
    const fn = runtimeCloser();
    if (!fn) return { state: 'failed', reason: 'close_unavailable' };
    return fn(sessionId, opts);
  };
  closeLaneRuntime.available = () => runtimeCloser() !== null;
  const closeLaneSession = (lane, deps, opts) => laneClose.closeLaneSession(lane, { ...deps, closeLaneRuntime }, opts);
  return { closeLaneRuntime, closeLaneSession };
}

/** Start the program watchdog on the hub.
 * @param {object} S the server's state object
 * @param {{onWatchdogAlert:Function}} router the event router (lib/program/events.js)
 * @param {object} [reminderWiring] sa the owner-question reminder deliveries (see
 *   `ownerQuestionReminderDeps`); omitted, the watchdog runs exactly as before and tick is not
 *   started (the boot log says so).
 * @returns {{watchdog:object, stop:Function}|null} null when programs are disabled 
 */
function startProgramWatchdog(S, router, reminderWiring = {}) {
  if (!programsApi.superAgentEnabled()) return null;
  require('./lane-denials').installDenialRouter(router); // bind the ONE program-event router so a lane's auto-mode denial mints its `lane.denial`
  // The SAME surface the report door writes through (lib/api/programs.js#programMutate) — never a
  // second store. `programLaneUpdate.stall_count` is (a)'s one durable field.
  const store = (op, args) => {
    if (typeof S.dbModule.programStoreMutate === 'function') return S.dbModule.programStoreMutate(op, args);
    return S.dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
  };
  // Programs are domain 'core' (lib/migrations/v64-program-store.js), read as programs.js#coreHandle does.
  const db = () => (typeof S.dbModule.dbFor === 'function' ? S.dbModule.dbFor('programs') : S.dbModule.getDomainDb('core'));
  // sa the process's own identity readers + the box lane, from the ONE bundle the adopt path uses
  // (lib/program/peer-handlers.js#productionPeerDeps) — so "who am I" and "how do I reach a peer" have
  // one answer on every program path. Resolved lazily by that bundle, so requiring it boots nothing.
  const peerDeps = programPeerHandlers.productionPeerDeps();

  // / (c)/(e): the machine facts every reader below answers with — see
  // lib/program/watchdog-wiring-deps.js#createMachineFacts. Built HERE, so the episode state the two
  // readers hold (`repoRootCache`, `divergenceSince`) has exactly the lifetime it had inline, and the
  // `toplevel` probe is still taken through this file's own reviewed landing-git require.
  const { repoRoot, mainDivergence, hostLoad } = createMachineFacts({
    S, ctmRoot: CTM_ROOT, divergenceReader, gitReader: landingGit,
  });

  const lastActivityAt = createProductionLastActivityAt(S);
  // sa the same reading, handed to the watchdog's stall step, which FREEZES a lane's stall
  // count on a tick with no evidence (an unreachable machine used to look like fresh activity and
  // decay the count to 0). One reader, two consumers — see `createMachineEvidence`.
  const machineEvidence = createMachineEvidence({ db });

  // the four readers the
  // two new tick steps are built from, each an EXISTING server-scope surface rather than a new one.
  //
  //   * `laneLiveness` is the same classification lib/api/programs/parts/02-handle-post.js
  //     #boardLaneLiveness makes over the runtime session map, so the board's `liveness` and the
  //     tick's "is this lane asleep?" can never disagree. No session getter on `S` → null ("unknown",
  //     never a fabricated `live`).
  //   * `sessionStatusFor` is the status LEDGER's verdict, spelled exactly as the programs API's own
  //     configure() lambda spells it, and it is what makes stage `idle` reachable in the tick
  // (`sessionStatusFor` was never wired here, so `idle_done` could not fire at all).
  //   * `lifecycleConfig` is the process's ONE lifecycle policy (`S._lifecycleConfig`,
  // server/init/02.js) — kept in the deps for compatibility; since the close gate is
  //     lib/program/lane-close.js#laneCloseBlockers  and consults no parker policy.
  //   * `closeLaneSession` is lib/program/lane-close.js over `closeLaneRuntime` — the SAME owner close
  //     `lane_end` closes through (server/parts/39-handle-kill.js#closeSessionByOwner), so a
  //     follow-through close and an SA's `lane_end` are one code path. With no runtime on `S` the dep
  //     is null and step is a no-op — a wiring gap, never a second way to close a session .
  const getSession = (id) => (typeof S.getSession === 'function' ? S.getSession(id) : null);
  const laneLivenessFor = (sessionId) => laneLiveness(getSession(sessionId));
  const sessionStatusFor = (id) => {
    const session = getSession(id);
    const verdict = session && typeof S._statusLedgerVerdict === 'function'
      ? S._statusLedgerVerdict(session, Date.now())
      : null;
    // a turn the CTM
    // restart cut mid-flight leaves a NON-blocking `waiting:interrupted` verdict (needs_you for 30 min)
    // while the session sits at its prompt; the shared word maps it to 'interrupted' (stage
    // working/interrupted). The programs API's board reader (server/init/14.js) uses the same helper.
    return sessionStatusWord(verdict);
  };
  const parkSession = S && S.sessionPark && typeof S.sessionPark.parkSession === 'function'
    ? S.sessionPark.parkSession
    : null;
  // the ONE owner close,
  // resolved at CALL time — see `createLaneCloseRuntime` (the eager read this replaces was null for the
  // process lifetime: server/init/14.js:582 starts this watchdog seven lines before :589 publishes it).
  const { closeLaneRuntime, closeLaneSession } = createLaneCloseRuntime(S);

  // the silence episode's four readers, built in ONE place — see the factory.
  const laneSilence = createLaneSilenceReaders({ getSession, statusLedgerVerdict: statusLedgerVerdictOf(S), db });
  // the status-ledger reader the em-held
  // step’s `target_busy` sentence reads — the SAME `S._statusLedgerVerdict` park wiring and `laneSilence`
  // above use (never the raw session map). Its absence was the incident’s "status: unknown".
  const laneDialogOwner = createLaneDialogOwnerDeps({
    getSession, db, ownerQuestions: () => programsApi.ownerQuestions,
    statusLedgerVerdict: statusLedgerVerdictOf(S), now: () => Date.now(),
    // (dialog half): the box transport a REMOTE lane's dialog raise forwards home through —
    // the ONE router lib/program/lane-approvals.js#installLaneEventRouter publishes on `S._laneEventRouter`
    // (read LAZILY: server/init/08.js installs it before this wiring runs, but a test may install later).
    // No transport → the step reports `bridge_not_wired` and asks no owner, never a local fallback.
    callHome: (req) => {
      const router = S && S._laneEventRouter;
      if (router && typeof router.callHome === 'function') return router.callHome(req);
      return Promise.resolve({ ok: false, code: 'bridge_not_wired', message: 'no lane event router is wired on this machine' });
    },
  });

  // the stuck-screen notice's readers — the same lazy
  // `getSession` every reader above uses (never the raw session map) and the DB handle its durable dedup
  // reads. Built here, like `laneDialogOwner` above, so the step keeps its own-line budget and the ONE
  // session reader is reused.
  const laneResumeBlocked = createLaneResumeBlockedDeps({ getSession, db, now: () => Date.now() });

  // The platform steps the tick is handed, built at the SAME point and in the SAME order as they were
  // inline: the pool reconciler, the landing-runner liveness reader and the program batch's close rule
  // + loop — see lib/program/watchdog-wiring-deps.js#createPlatformSteps for the contract of each.
  const { reconcile, readRunnerAlive, closeDue, runBatchLoop, survivalStep } = createPlatformSteps({
    db, store, router, readLandingJob, repoRoot, ctmRoot: CTM_ROOT, peerDeps, S, laneLiveness: laneLivenessFor, getSession,
    // The launch-failure pass reads a lane's stage through the SAME status-ledger verdict every other
    // step here reads — wired now, so a lane whose lead exited reads `lead_exited` rather than a
    // guessed `no_first_report`.
    sessionStatusFor,
  });

  const watchdog = programWatchdog.createWatchdog({
    db,
    store,
    router,
    now: () => Date.now(),
    lastActivityAt,
    readLandingJob,
    // the runner half of "in flight" — see createReadRunnerAlive above.
    readRunnerAlive,
    mainDivergence,
    hostLoad,
    closeDue,
    runBatchLoop,
    // the lane-trial
    // guardrail's deps, resolved PER CALL (the live program handle, the DB-owner lane-trial write and
    // the ONE event sink the pause notice rides). The write is db.js's `laneTrialStoreMutate` binding
    // — the same resolution lib/api/programs/init/01.js#laneTrialMutate and lib/program/lane-create.js
    // use — so the serving thread never writes lane_trials itself. Without it the guardrail still
    // EVALUATES (and the board shows the verdict) but cannot pause; wiring it here is what makes the
    // watchdog the production trigger.
    //
    // The two owner-mutation calls return synchronously from a BLOCK-bodied arrow, each behind its
    // own explicit `return`. The previous concise-arrow
    // ternary returned the same promise at runtime, but the disposition scanner in
    // tests-integration/main-write-owner-migration.test.js cannot see through `?`/`:`, so it
    // flagged the first branch. Keep the explicit returns.
    guardrailDeps: () => ({
      db: db(),
      laneTrialMutate: (op, args) => {
        if (typeof S.dbModule.laneTrialStoreMutate === 'function') return S.dbModule.laneTrialStoreMutate(op, args);
        return S.dbModule.runDbOwnerMutationAction('laneTrialStoreMutate', [op, args]);
      },
      router,
      now: () => new Date().toISOString(),
    }),
    // the stall escalation; without this key lib/program/watchdog.js:1157 is dead.
    onStallEscalate: createStallEscalation({
      ...productionStallEscalationDeps(S), db, mutate: store, router, readLandingJob, readRunnerAlive, now: () => Date.now(),
    }),
    onNoProgressCheck: require('./no-progress-takeover').createNoProgressCheck(require('./no-progress-takeover').productionNoProgressDeps(S, { ...productionStallEscalationDeps(S), db, mutate: store, router, readLandingJob, readRunnerAlive, now: () => Date.now() })),
    // sa the two new tick participants — (a)'s evidence test and the reconciler itself.
    machineEvidence,
    reconcile, survivalStep,
    groupSync: () => require('../session-group-sync').sessionGroupSync(), // resolved lazily at tick time
    // follow-through close, idle nudge and the two readers they
    // measure against — all optional in the core, all wired here.
    closeLaneSession,
    closeLaneRuntime,
    laneLiveness: laneLivenessFor,
    sessionStatusFor,
    // the silence episode's four readers (see `createLaneSilenceReaders`).
    ...laneSilence,
    ...laneDialogOwner,
    // the stuck-screen notice's readers (getSession + db) — see `laneResumeBlocked` above.
    ...laneResumeBlocked,
    // Kept for compatibility: the close gate is laneCloseBlockers  now, not a parker policy.
    lifecycleConfig: () => S._lifecycleConfig,
    // the budget_exceeded step's 24 h spend read, off the read pool —
    // the same reader the board uses. Without it the step answers `no_spend_reader` and never alerts.
    readProgramSpend: require('./program-spend').createProgramSpendReader({
      runReadPoolOp: (op, payload, opts) => require('../read-pool-client').requestOnActiveReadPool(op, payload, opts),
      getDbPath: () => (S.dbModule && typeof S.dbModule.getDbPath === 'function' ? String(S.dbModule.getDbPath() || '') : ''),
    }),
  });
  const loop = watchdog.startLoop({
    // the production 60 s tick, overridable through CTM_PROGRAM_WATCHDOG_MS (floored at
    // 200 ms) so the e2e reaches the level-triggered survival steps in budget; unset is unchanged.
    intervalMs: envFlags.programWatchdogMs(),
    onError: (error) => console.error('[program-watchdog] tick failed:', (error && error.message) || error),
  });
  // sa the owner-question reminder tick, created and cleared alongside the
  // watchdog's own interval. Its deliveries are injected (see `ownerQuestionReminderDeps`); with any of
  // them missing the tick is NOT started — a half-wired tick would book `markReminded` and eat
  // schedule without ever telling the owner — and the boot log names the missing wiring once.
  const reminderDeps = ownerQuestionReminderDeps(reminderWiring);
  if (!reminderDeps) {
    console.warn('[program-watchdog] owner-question reminders not started: no broadcastToAll/dispatchMobileNotification/mobileNotifications wiring was injected');
  }
  const stopReminders = reminderDeps
    ? startOwnerQuestionReminderLoop(reminderDeps, (error) => console.error('[program-watchdog] owner-question reminder tick failed:', (error && error.message) || error))
    : null;
  // the follow-up sweep on its own 60 s beat beside the reminder tick.
  // Its writer is the watchdog's own `enqueueProgramEvent` (no second event writer); its follow-up
  // writes go through the live instance lib/api/programs.js#followups builds (a getter, so a late
  // configure() is seen); its EM target is the program's active EM session.
  const followup = startFollowupSweep({
    store,
    db,
    followups: () => programsApi.followups,
    enqueueProgramEvent: programWatchdog.enqueueProgramEvent,
    onError: (error) => console.error('[program-watchdog] follow-up sweep failed:', (error && error.message) || error),
  });
  // the PROGRESS LEDGER, on its own beat beside the watchdog's 60 s
  // interval (see `startProgressLedger` — the tick is NOT a check and its period is, not the
  // watchdog's).
  const ledger = startProgressLedger({ db, router, readLandingJob, silenceReaders: laneSilence, lastActivityAt, laneLiveness: laneLivenessFor, survivalStep, ...reviewDispatchDeps(store) });
  const unlanded = require('../unlanded-work-sweep').startUnlandedWorkSweep({ S, router, onError: (error) => console.error('[unlanded-sweep] tick failed:', (error && error.message) || error) }); // the box-wide unlanded-work sweep on its own 15-minute beat beside the reminder/follow-up ticks — see lib/unlanded-work-sweep.js (readers built from `S`/`router` inside, delivered through the router's deduped `raiseAttention`). One line: this file is at its 1,500-line cap.
  return {
    watchdog,
    // The ledger tick is exposed beside the watchdog (a caller that wants one pass on demand — the same
    // reason `tickOnce` is on the watchdog itself).
    progressLedger: ledger.tick,
    stop() {
      loop.stop();
      if (stopReminders) stopReminders();
      followup.stop();
      ledger.stop(); unlanded.stop();
    },
  };
}

/** BUILD AND START the progress-ledger tick — its own interval, its own
 * period (CTM_PROGRAM_LEDGER_MS, default 15 min, floored at 5), its own stop. Module scope because
 * `startProgramWatchdog` is at its own-line budget and this is the
 * one call it makes for the whole change.
 * It is built from the same surfaces the watchdog is handed — the program read handle, the ONE event
 * router, the landing reader, the silence readers and (a)'s activity reader — so "is this lane
 * moving?" and "is it waiting on the queue?" have ONE answer in the tick and in the ledger.
 * @param {{db:Function, router:object, readLandingJob:Function|null, silenceReaders:object|null,
 *   lastActivityAt:Function, laneLiveness:Function|null}} deps
 * @returns {{tick:object, stop:Function}}
 */
function startProgressLedger({ db, router, readLandingJob, silenceReaders, lastActivityAt, laneLiveness, survivalStep, store, launchReview, readWorkerStatus }) {
  // "nothing is called gone before the boot's restore head settles" — the SAME global
  // reader lib/boot-restore-state.js publishes for the resume step, read lazily (a module that reports
  // no boot window answers "settled", i.e. today's behaviour). Read at CALL time, never memoised.
  const bootRestoreSettled = () => {
    try { return require('../boot-restore-state').bootRestoreSettled() !== false; } catch { return true; }
  };
  const tick = createProgressLedgerTick({
    db, router, now: () => Date.now(), readLandingJob, silenceReaders, activityMsFor: lastActivityAt,
    // the SAME liveness classification the watchdog's own steps and the board read, so
    // the ledger's `dialog` fact and the board's `blocked/dialog` stage can never disagree. It is
    // HANDED IN (`startProgramWatchdog` passes its own `laneLivenessFor`); a caller that wires none
    // gets a tick whose lanes simply carry no dialog fact, never a ReferenceError.
    laneLiveness,
    // the boot-restore gate — a lane is never called `lane_gone` before the boot's
    // restore head has settled (the resume step's own cap would be re-read mid-restore otherwise).
    bootRestoreSettled,
    // the four new facts' inputs — the resume step's cap/failure
    // accessors, the boot-restore gate  and this box's id + boot cause . Every
    // one is read off the SAME survival step the watchdog tick runs, so the ledger and the resume step
    // can never disagree about which lanes CTM gave up on. A caller that wires no step gets an inert
    // tick (nothing capped, nothing gone), never a throw.
    cappedLanes: survivalStep && typeof survivalStep.cappedLanes === 'function' ? () => survivalStep.cappedLanes() : null,
    resumeFailedLanes: survivalStep && typeof survivalStep.resumeFailedLanes === 'function' ? () => survivalStep.resumeFailedLanes() : null,
    machineId: survivalStep && typeof survivalStep.machineId === 'function' ? () => survivalStep.machineId() : null,
    bootCause: survivalStep && typeof survivalStep.bootCause === 'function' ? () => survivalStep.bootCause() : null,
    // the review dispatch's own three deps — the lane's ONE updater, the launcher (step 0's path)
    // and the worker-status reader. A caller that omits them gets a tick that still decides, never one
    // that throws.
    store, launchReview, readWorkerStatus,
  });
  // the ONE-SHOT boot pass — settle + 60 s, independent of
  // CTM_PROGRAM_LEDGER_MS. It writes the `machine_restarted` row(s) once per boot and then stops.
  const bootPass = startBootLedgerPass({
    runOnce: () => tick.bootPassOnce(), bootRestoreSettled, delayMs: envFlags.programBootLedgerMs(), log: (line) => console.error(line),
  });
  const stopLoop = startProgressLedgerLoop(tick, (error) => console.error('[program-ledger] tick failed:', (error && error.message) || error));
  return {
    tick,
    stop() {
      stopLoop();
      bootPass.stop();
      if (typeof tick.stopHoldReseed === 'function') tick.stopHoldReseed();
    },
  };
}

module.exports = {
  startProgramWatchdog, createLastActivityAt, createMachineEvidence, createProductionLastActivityAt,
  // the four silence readers, exported so a test can drive them over fakes instead of a
  // booted server (the same reason `createLastActivityAt` is exported).
  createAgentActivityMsFor, createLiveWorkerIdsFor, createLedgerRunningFor, createLaneSilenceReaders,
  lastLaneSilenceAtMs, laneSilenceNudgeDelivery,
  // the runner-liveness reader, exported for the same reason the two above are — the
  // production one is injected by `startProgramWatchdog`, and a test drives this one directly.
  createReadRunnerAlive,
  // the evidence record's reader pair — the same landing readers the
  // watchdog is handed, exported so lib/api/programs/parts/02-handle-post.js can hand them to the
  // board doors and to `recordReport` without a second reader of the landing queue.
  createLaneEvidenceReaders,
  // Exported for the reminder tests and for a caller that wants to assert the wiring decision.
  ownerQuestionReminderDeps, startOwnerQuestionReminderLoop,
  // follow-up sweep lives in lib/program/followup-sweep.js (`startFollowupSweep`, its own tests).
  // the stall escalation hook and the deps
  // it is built from — exported for the same reason the readers above are, so a test drives the REAL
  // hook over an in-memory store and an injected clock instead of a booted server.
  createStallEscalation, productionStallEscalationDeps,
  // the progress ledger's tick and its own interval — exported so
  // tests/program-progress-ledger.test.js can drive ONE pass over an in-memory store and a fake clock
  // (the same reason the silence readers above are exported) without starting a server or a timer.
  createProgressLedgerTick, startProgressLedgerLoop, startProgressLedger, waitResolvedFact, silenceFactFor,
  laneFactsFor, reviewStuckFact, laneActivityMsFor,
  // the ledger's durable push history — exported so a test can prove the read
  // REPORTS and reads as empty when the database cannot answer (never as "already known").
  readLedgerPushes,
};
