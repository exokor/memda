'use strict';

// The program watchdog's
// LANE-LIFECYCLE steps, moved VERBATIM out of lib/program/watchdog.js when the keep window and placeholder
// close took that file past its 1500-line cap. `createWatchdog` still owns the tick loop and calls
// `createLaneCloseSteps` once with its injected deps. The two pure helpers below are shared with
// watchdog.js, which re-imports them from here (so there is one copy of each and no require cycle).

const {
  LANE_CLOSE_GRACE_MS, LANE_CLOSE_RETRY_MS, LANE_CLOSE_MAX_PER_TICK, LANE_IDLE_NUDGE_MS,
  LANE_KEEP_MAX_MS, LANE_READY_NUDGE_MS, LANE_READY_CLOSE_MS, recordLaneCloseOutcomeIfChanged,
  // The ONE ownership predicate this step
  // asks before it reads anything else about a lane.
  laneOwnsSession,
  // The durable "when was this lane last ended" reader the auto-close consults, so a lane the EM just
  // REOPENED is never re-ended off the stale `ready` report the reopen made history.
  laneEndedAtMs,
} = require('./lane-close');
// The lane-outcome ledger's ONE writer — reached from every
// `ended_json` writer, this module's ready auto-close among them.
const { recordLaneOutcome } = require('./lane-outcome');
// `laneMessageDeliveredBetween` is the SAME reader lib/program/lane-wake.js#isReplyReport
// uses for its reply edge — one rule for "was this lane's session handed something after that moment",
// never a second query. store-read.js requires nothing, so there is no cycle.
// The MIRROR of `laneMessageDeliveredBetween`
// — was this lane's OWN ready report handed to its EM, rather than whether the EM answered it? It is the
// same `program_events` read shape as that function, defined here beside its only caller; `getProgram`
// resolves the EM target and `safeJsonParse` reads a row's payload for the ticket it names.
const { laneMessageDeliveredBetween, getProgram, safeJsonParse } = require('./store-read');
// The silence
// episode's decision table (pure) and its switch. This file is the IMPURE half: it reads the platform
// (agent progress, live workers, the ledger verdict, the receipts already in `program_events`) and
// writes the two facts (the nudge through the program door, the EM push through the alert sink), plus
// The diagnostic receipt — WHY a nudge that was already due did not fire (see
// `recordSilenceDecision`, a JSONL line beside the data dir and never a delivered fact).
// lib/program/lane-silence.js requires nothing but lib/env-flags, so there is no cycle.
// `LANE_SILENT_NUDGE_MS` is the bound: the receipt is written only where a nudge was ALREADY due.
const { decideLaneSilence, laneSilenceEnabled, LANE_SILENT_NUDGE_MS } = require('./lane-silence');
// The OPEN-QUESTION ledger read — the same `listOpenQuestions` the board and the report
// recorder read, so "this lane has an unanswered question" has ONE answer in this process. Imported
// (like `laneMessageDeliveredBetween` above) rather than injected: it is a pure read over the caller's
// handle, and lib/storage/program-store.js requires no program module, so there is no cycle.
const { listOpenQuestions } = require('../storage/program-store');
// The ONE truthiness parser for the step's switch (never a raw process.env read —
// tools/flag-lint.js). Read at CALL time, so an operator who sets it before boot is honoured.
const { boolFlag, registerFlag, strFlag } = require('../env-flags');
// The clause in
// `readyCloseStep` — an evidence-less `ready` is the EM's to judge, never code's to discard. The record
// is lib/program/lane-evidence.js (pure) and the push-target parser is lib/program/report.js's own
// (`pushTargetOfRow`, the same rule the report write validates with); neither module requires this one,
// so there is no cycle.
const { laneEvidence } = require('./lane-evidence');
const { laneEvidenceEnabled } = require('./lane-evidence-flag');
const { pushTargetOfRow } = require('./report');
// The DECISION RECEIPT. `decideLaneSilence` computes a
// precise reason on EVERY call and this step used to throw it away, so "why did no nudge fire at that moment?"
// had no answer on disk afterwards. The record is a JSONL line beside the data dir, through the same
// appender/reader the restart ledger and the park journal already use (lib/lifecycle-journal.js) — NOT a
// program event, so it never enters the delivery queue and never spends a wake (see `recordSilenceDecision`).
const { appendLifecycleLine, readLastLifecycleLine } = require('../lifecycle-journal');
// The OWNER FALLBACK's own module — the two texts, the 15-min bound, the durable receipt
// read/write and the production readers. The step below stays a few clauses over them, the way every
// other step in this file stays a few clauses over its own pure decision module.
const {
  laneDialogOwnerText, laneDialogOwnerHowToAnswer, laneDialogOwnerAsk, dialogOwnerAskedFor,
  appendDialogOwnerReceipt, DIALOG_OWNER_ASKED_KIND,
} = require('./lane-dialog-owner');
// Dialog half: a LAUNCHED remote lane's dialog raise is forwarded to the HOME (which owns the
// owner's surface) rather than opened here — the SAME channel the EM-tier approval raise rides.
const { routeRemoteLaneDialogRaise } = require('./lane-approvals');
// The ONE blocking-screen
// policy table — this step's owner-question threshold is the SCREEN's (`ownerAfterMs`), not one global
// 15 min, so a login/settings-trust/foreign-folder screen asks the owner on the first tick while a
// generic dialog keeps the EM's 15 min.
const blockingScreenPolicy = require('../blocking-screen-policy');
// The liveness reader wrapper, reused: "read the injected reader, or null" is the same three lines
// every step here would otherwise write a fourth time, and lib/program/lane-key.js owns no classifier.
const { readLiveness } = require('./lane-key');
const { getDataDir } = require('../data-dir');
const path = require('path');

registerFlag('CTM_LANE_SILENCE_RECEIPT_DIR', {
  kind: 'string',
  default: '',
  desc: 'Directory holding the lane-silence DECISION receipts (one JSONL per ticket, written only when a due nudge is held back); empty → <dataDir>/logs/lane-silence',
});

registerFlag('CTM_LANE_READY_CLOSE', {
  kind: 'bool',
  default: true,
  desc: 'A local lane whose newest report is `ready` with nothing pending is ended by CTM after LANE_READY_CLOSE_MS (30 min); 0 restores the earlier behaviour, where such a lane is only nudged',
});

/**
 * The flag's switch. Default ON, read at call time (never memoized at load).
 * @returns {boolean} true → `readyCloseStep` may end a ready lane
 */
function laneReadyCloseEnabled() {
  return boolFlag('CTM_LANE_READY_CLOSE', true);
}

/** Epoch ms for an ISO string / Date / number, or null. Never throws, never guesses. */
function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/** One injected dep call, never throwing: a dep that refuses is "no evidence this tick", never a dead
 *  watchdog. Module-level because the pure helper below owns the same rule as every step inside. */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    // expected: a dep reading the platform (a job file mid-removal, a closed host sampler) may
    // refuse; the honest answer is "no evidence this tick", never a dead watchdog
    return null;
  }
}

// The kind a `ready` REPORT writes
// toward its EM — `lane.stage`, from events/parts/03-create-event.js#onReport (the report
// producer), which is exactly the lane→EM row (state `pending`, `last_error:'target_busy'`).
// `lane.evidence` (report.js#enqueueLaneEvidence) is deliberately NOT counted: it is written only when
// the report is UNVERIFIED, which the clause below already refuses — so no auto-closable lane
// ever has one, and counting it would only relabel that refusal (every existing clause test
// stays unchanged).
const READY_REPORT_EVENT_KINDS = Object.freeze(['lane.stage']);
// The producers stamp `created_at_ms` from their own clock a beat after the report row's `at`, so a row
// written in the same instant is matched rather than missed.
const READY_REPORT_EVENT_SLACK_MS = 5_000;

/** True when a `program_events` payload names this ticket (or names none at all — fail OPEN, never
 *  discard a row the lane might own). */
function eventNamesTicket(row, ticketId) {
  const id = ticketId === null || ticketId === undefined ? '' : String(ticketId);
  if (!id) return true;
  const payload = safeJsonParse(row && row.payload_json);
  const named = payload && payload.ticket_id !== undefined && payload.ticket_id !== null ? String(payload.ticket_id) : '';
  return !named || named === id;
}

/**
 * The delivery time of the lane→EM `program_events` row(s) carrying this lane's latest `ready`
 * report. Read-only, over the caller's own handle — the mirror of `laneMessageDeliveredBetween`.
 *
 *   · `null` — such a row exists and ANY of them is not `delivered`: the EM has NOT seen the hand-in, so
 *     the lane must not be ended (a held EM can leave the READY pending);
 *   · the MAX `delivered_at_ms` — every such row was delivered: the auto-close window counts from here;
 *   · the REPORT time — no such row exists (older data, or a remote producer that wrote none): today's
 *     behavior, anchored on `report.at`.
 *
 * @param {object} db an already-open core handle
 * @param {{programId:string, ticketId:string}} lane
 * @param {{at:string}} report the newest `ready` report
 * @returns {number|null}
 */
function readyDeliveredAtMs(db, lane, report) {
  const reportAt = toMs(report && report.at);
  if (reportAt === null) return null; // no report time: "cannot say" → the conservative refusal
  if (!db || typeof db.prepare !== 'function' || !lane || !lane.programId) return reportAt;
  const program = callSafely(() => getProgram(db, lane.programId));
  const em = program ? String(program.emCtmSessionId || '') : '';
  if (!em) return reportAt; // addressed to nobody → nothing was ever written for it
  const kinds = READY_REPORT_EVENT_KINDS.map(() => '?').join(', ');
  const rows = callSafely(() => db.prepare(`SELECT state, delivered_at_ms, payload_json FROM program_events
      WHERE program_id = ? AND target_ctm_session_id = ? AND kind IN (${kinds}) AND created_at_ms >= ?`)
    .all(String(lane.programId), em, ...READY_REPORT_EVENT_KINDS, reportAt - READY_REPORT_EVENT_SLACK_MS)) || [];
  const mine = rows.filter((row) => eventNamesTicket(row, lane.ticketId));
  if (!mine.length) return reportAt; // no row at all → today's anchor is the report itself
  let deliveredMax = null;
  for (const row of mine) {
    if (String(row.state || '') !== 'delivered') return null; // one unread row holds the lane open
    const at = Number(row.delivered_at_ms);
    if (Number.isFinite(at)) deliveredMax = deliveredMax === null ? at : Math.max(deliveredMax, at);
  }
  return deliveredMax === null ? reportAt : deliveredMax;
}

/**
 * The same read, off an injected `db` dep (a handle, or a getter — `createWatchdog`'s own
 * shape). A handle that cannot be read answers `null`, and the caller reads `null` as "the EM has not
 * seen it": refusing to end a lane is the conservative direction, so "cannot check" never closes one
 * (the rule `laneMessageDeliveredAfter` already states). Top-level so `createLaneCloseSteps` keeps its
 * own-line budget (it is at its pinned ceiling — lint/file-size.config.json).
 * @returns {number|null}
 */
function readyDeliveredAt(dbReader, lane, report) {
  const db = dbReader ? callSafely(() => dbReader()) : null;
  if (!db || typeof db.prepare !== 'function') return null;
  return callSafely(() => readyDeliveredAtMs(db, lane, report));
}

/**
 * Write the OWNER's reclaim onto the lane's ended record — `ended_json.release =
 * {at, by:'owner', cause}` — through the caller's OWN store op (`programLaneUpdate`), the SAME writer and
 * the SAME field `recordLaneCloseOutcome` uses (one `ended_json` writer, never a second table). The
 * release verb is what `laneOwnsSession` reads, so the lane stops being closed for good: the
 * follow-through's first clause skips a released lane on every later tick.
 *
 * Module scope, taking the resolved store op as an argument, so `createLaneCloseSteps` own-line budget
 * is untouched by this body. A refused write is REPORTED and swallowed: the owner's reclaim stands
 * regardless (the next tick's close attempt re-reads the stamps and reaches the same answer).
 * @param {((op:string, args:object)=>Promise<unknown>)|null} store the caller's own program mutation
 * @param {{ticketId:string, synthetic?:boolean}} lane
 * @param {object} ended the lane's ended record as read this tick
 * @param {string|null} cause `ownerReclaimCause` answer (`owner_resume` | `owner_input`)
 * @param {number} at epoch ms
 * @param {object} log the step's logger
 * @returns {Promise<boolean>} true when the release was written
 */
async function recordOwnerReclaim(store, lane, ended, cause, at, log) {
  if (!store) return false;
  const release = { at: toIso(at), by: 'owner', cause: cause == null ? null : String(cause) };
  try {
    await store('programLaneUpdate', {
      ticketId: lane.ticketId,
      endedJson: JSON.stringify({ ...ended, release }),
      updatedAt: toIso(at),
    });
    return true;
  } catch (error) {
    // REPORT: a failed release note is never a lost reclaim — the session is already untouched, and
    // the next tick derives the same verdict from the same two stamps.
    log.error(`[program-watchdog] lane reclaim ${lane.ticketId} could not be recorded:`, (error && error.message) || error);
    return false;
  }
}

/**
 * How many OPEN questions this lane has in the ledger, or `null` when the question could
 * not be ASKED at all (no handle wired, a handle that will not prepare, a reader that threw). `null` is
 * not `0`: "cannot check" never closes a lane — the same rule the delivered-message check reads. Module
 * scope, so the factory's own-line budget is untouched by its body.
 * @param {Function|null} dbReader () => the core handle
 * @param {{ticketId:string}} lane
 * @returns {number|null}
 */
function openQuestionCountOf(dbReader, lane) {
  if (!dbReader) return null;
  const db = callSafely(() => dbReader());
  if (!db || typeof db.prepare !== 'function') return null;
  const count = callSafely(() => listOpenQuestions(db, { ticketId: lane.ticketId }).length);
  return Number.isFinite(count) ? count : null;
}

/**
 * The MISSING-CLOSER
 * episode — one `console.error` per process per transition, naming how many ended lanes the tick could
 * not close for want of a runtime closer.
 *
 * WHY AN EPISODE AND NOT A LINE PER TICK. The tick is 60 s (lib/program/watchdog.js#WATCHDOG), so
 * reporting every tick would print a line a minute for one wiring gap; reporting once per transition
 * makes the gap loud within a minute and quiet afterwards, and a closer that comes back and goes again
 * is a NEW episode with its own line. The state is the steps' own (the caller cannot reset it from
 * outside), module scope because `createLaneCloseSteps` is at its own-line budget.
 *
 * `note()` counts the lanes this tick could not close; `report(closerAvailable)` prints the PREVIOUS
 * tick's count once per episode — and a tick that counted nothing while a closer IS resolvable closes
 * the episode, so a later loss reports again.
 * @param {{error:Function}} log where the one line per episode goes
 * @returns {{note:Function, report:(closerAvailable:boolean)=>void}}
 */
function createCloserGapReport(log) {
  let missing = 0;
  let reported = false;
  return {
    note() { missing += 1; },
    report(closerAvailable) {
      if (missing > 0 && !reported) {
        reported = true;
        log.error(`[program-watchdog] lane close: no runtime closer is wired; ${missing} ended lane(s) cannot be closed`);
      } else if (missing === 0 && closerAvailable) {
        reported = false;
      }
      missing = 0;
    },
  };
}

// --- The two lane-lifecycle steps -----------------------------------------------------------
//
// WHY THIS IS A FACTORY AND NOT MORE OF `createWatchdog`. These two steps were written inside
// `createWatchdog` first, and that put its function-size ratchet over budget (275 own-lines vs the
// 200 limit; `createWatchdog` is not in lint/function-size-baseline.json, so the budget is the lint's
// own 200). The fix the repo asks for is to SPLIT THE FUNCTION, never to raise a ceiling, and this is
// the natural seam: neither step touches the stall counter, the wait de-dup, the divergence episode or
// the host-load episode, and both need exactly the same injected readers. They are lifted out
// VERBATIM — `createWatchdog` still owns the tick loop and the episode state that is its own
// (`stallState` / `waitAlerted` / `mainEpisode` / `hostAlerted`).
//
// The state below (`closeTried`, `closeBudget`, `idleState`, `readyAlerted`) is the steps' own: the
// caller cannot accidentally share or reset it from outside, and `beginTick()` is the caller's one duty
// per tick.
//
// The three rules:
//
//   * `closeStep` — the FOLLOW-THROUGH close. `lane_end` CLOSES the session when the SA ends a lane,
//     but that close is a world-state attempt (the lane had a running turn, a pending question, a live
//     background shell — the gate DEFERRED it). An ended LOCAL lane whose session is still in the map
//     and whose keep window (`keep_session`, for LANE_KEEP_MAX_MS) has passed is a close that did
//     not happen yet. The step closes a PLACEHOLDER (`parked`/`deferred`: no process) at once and
//     outside the budget — the ended-lane backlog drains on one tick — while a `live` session waits out
//     `LANE_CLOSE_GRACE_MS`, is closed at most `LANE_CLOSE_MAX_PER_TICK` per tick across all programs,
//     and is never re-asked within `LANE_CLOSE_RETRY_MS`. The verdict is written back to
//     `ended_json.close` through the caller's store, and ONLY when it changed. The only
//     primitive reachable here is the injected `closeLaneSession` (lib/program/lane-close.js), which
//     closes through the injected `closeLaneRuntime` — the owner's own close, never a kill.
//
//   * `idleDoneStep` — the IDLE DONE NUDGE. A live, local, not-ended lane that reads stage `idle` with
//     nothing pending (no wait, no question, no in-flight landing job) gets ONE
//     `watchdog.alert {type:'idle_done'}` per idle episode once the idle passes `LANE_IDLE_NUDGE_MS`.
//     The watchdog never ends or closes a non-ended lane: it nudges, the SA decides.
//
//   * `readyOpenStep` — the READY-OPEN NUDGE. The idle nudge measures SILENCE (45 min of no
//     activity); this one measures a DELIVERY that was never acted on: the lane's newest report says
//     `ready`, LANE_READY_NUDGE_MS has passed since that report, and the lane's session has been handed
//     no `lane.message` since — so the EM still owes the lane an answer (end it, or give it its next
//     task). One alert per newest-report id, kept in an in-memory Set; a restart may repeat one nudge.
//     It never ends a lane either: the watchdog nudges, the SA decides.
//
//   * `silenceStep` — the SILENCE EPISODE.
//     A LOCAL, open lane that has made no AGENT-authored progress with nothing live in flight
//      gets ONE nudge and, if that nudge goes unanswered for
//     LANE_SILENT_ESCALATE_MS, its EM gets ONE `watchdog.alert {type:'lane_silent'}` push. The episode's
//     dedup is the `program_events` row itself, so a restart cannot repeat it. The DECISION is
//     pure (./lane-silence.js#decideLaneSilence); this step just gathers the inputs and writes the fact.
//   * `readyCloseStep` — the READY AUTO-CLOSE. The nudge
//     above assumes the EM is there to answer; past `LANE_READY_CLOSE_MS` (30 min) with nothing pending
//     at all — no open question, no delivered `lane.message` since the report, no `waiting_on`, no
//     landing job in flight — CTM stops waiting for the answer and ENDS the lane itself, exactly as the
//     EM's own `program_lane_end` would (`ended_json {at, by:'ctm', outcome:'completed',
//     reason:'ready_auto_close'}`). The ordinary follow-through `closeStep` then closes the session on a
//     later tick: ONE close path, its 10 min grace and its per-tick budget. No alert and no
//     program event is produced, so an unanswered ready lane no longer wakes anybody — `lane_resume`
//     reopens it with its history, and the board shows it ended.
//
// `readyStep` is the tick's ONE entry point for the pair: it runs the auto-close first and, only when
// the lane was NOT ended, the nudge. That ordering is what makes "no EM wake" true — a lane the tick
// just closed is not also nagged about in the same breath — and it keeps `createWatchdog` own-line
// budget untouched (the tick calls the same single method it always did).
//
// `readyCloseStep` clauses, each of which REFUSES rather than guesses (the refusal slug is its `why`):
//
//   · the switch is ON (CTM_LANE_READY_CLOSE, default ON in source) and a store is wired — with no
//     writer there is nothing to write, and the lane stays exactly as it is (`no_store`);
//   · LOCAL, not ended, with a session — a remote lane is out of scope in v1, and the same
//     `ctmSessionId` clause every sibling step reads: with no session there is nothing the close path
//     this feeds could ever close (`remote` / `ended` / `no_session`);
//   · `keep_session` — the session was left up at the owner's request (the keep field; a lane that is
//     already ended never reaches here at all) (`keep_session`);
//   · the NEWEST report reads `ready` — a `progress`/`blocked`/`waiting` lane is not "done, waiting for
//     the EM to answer" — and `at - report.at >= LANE_READY_CLOSE_MS`, so the EM has the whole window
//     before CTM acts (`not_ready` / `inside_window`);
//   · no declared wait (`waiting_on`, on the lane or on its newest report) and no landing job in flight
//     — a wait has its own alert and its own resolution, and a submitted job is not "nothing left to
//     do" (`waiting_on` / `in_flight`);
//   · no delivered `lane.message` since the report — a message IS the next task, delivered, so the lane
//     is not unanswered, and an UNKNOWN answer never closes (`answered`);
//   · no open ledger question for the ticket — an unanswered question is the EM's to answer, and
//     closing the lane would strand it (`open_question`; an UNREADABLE ledger refuses the same way).
//
// Its write is the EM's own (`programLaneUpdate {endedJson}` — the one lane-end writer, exactly as
// lib/program/program-ops.js#laneEnd writes it), so the follow-through `closeStep` owns the session
// close on a later tick: one close path, one grace, one budget. NOTHING else is produced — no
// alert, no program event — so an unanswered ready lane wakes nobody (`write_failed` when the store
// refuses; the next tick re-derives the same level-triggered fact).
//
// Every dependency is INJECTED, so the steps perform no I/O of their own and a test can drive them on
// plain objects. An ABSENT dep is a no-op rather than a guess: no closer means no ended lane is
// touched, no status reader means the stage `idle` is unreachable, and no alert sink means nothing
// is nudged.
//
//
// This block uses the module-level pure helpers below it — `toMs`, `callSafely`, `toIso` and
// `laneSilenceNudgeText` / `laneSilencePayload` — and nothing else from this file.

/**
 * Build the two lane-lifecycle steps over injected deps. PURE factory: it starts nothing, schedules
 * nothing and holds no reference to the store.
 *
 * @param {object} deps
 * @param {Function} [deps.closeLaneSession] `(lane, deps, opts) => Promise<{state:string}>` —
 *   close primitive (lib/program/lane-close.js#closeLaneSession, called with the runtime closer below).
 *   Absent → `closeStep` is a no-op
 * @param {Function} [deps.closeLaneRuntime] `(sessionId, {now}) => Promise<{state:string}>` — the ONE
 *   owner close (server/parts/39-handle-kill.js#closeLaneRuntime) the primitive closes through; passed
 *   to it per call. Absent → `closeStep` is a no-op (there is no second way to close a lane.)
 * @param {Function|{mutate:Function}} [deps.store] the program store's owner mutation, `store(op, args)`.
 *   Used ONLY to write the close verdict onto `ended_json.close` (and only when it changed).
 *   Absent → the close still happens and nothing is recorded
 * @param {Function} [deps.laneLiveness] (sessionId) => {state:'live'|'parked'|'deferred'|'absent'}|null
 * @param {Function} [deps.sessionStatusFor] (sessionId) => 'running'|'idle'|'needs_you'|…|null — the
 *   status LEDGER's verdict; without it a lane can never read stage `idle`
 * @param {Function} [deps.lifecycleConfig] () => object — accepted and IGNORED by this factory
 * @param {Function} [deps.sendAlert] `(programId, alert) => Promise<boolean>` — the watchdog's one
 *   alert sink (`router.onWatchdogAlert`); absent → nothing is nudged
 * @param {Function} [deps.laneActivityMs] `(lane, latestReportAt) => number|null` — (a)'s activity
 *   stamp, the same reader the stall step ages on
 * @param {Function} [deps.inFlightLandingJob] `(lane, reports, readLandingJob, readRunnerAlive) =>
 *   string|null` — the SAME predicate the stall branch calls, so "is this lane waiting on the queue?"
 *   has one answer in this process (`readRunnerAlive` is threaded through, never defaulted)
 * @param {Function} [deps.readLandingJob] (jobId, lane) => job|null — the queue's own job record
 * @param {Function} [deps.readRunnerAlive] (lane) => boolean|null — the second half of
 *   "in flight" (a provably dead runner releases the lane). Absent → the earlier state-only answer
 * @param {object|Function} [deps.db] the core handle (or a getter), exactly as `createWatchdog` passes
 *   it — the `readyOpenStep` and the `readyCloseStep` read their two ledger rules
 *   (`laneMessageDeliveredBetween`, `listOpenQuestions`) off it and nothing else. Absent → neither rule
 *   can be checked, so no `lane_ready_open` nudge is sent and no ready lane is auto-closed
 * @param {{info?:Function, error?:Function}} [deps.log] where the one line per close attempt goes
 *   (default `console`); injected so a test can capture it
 * @param {Function} [deps.agentActivityMsFor] (sessionId) => number|null — the session's
 *   AGENT-authored progress only (the ledger's `lastAgentOutputAt`/`lastAgentEvidenceAt`); a PTY
 *   repaint, a browser attach or CTM's own nudge delivery is NOT progress, so it never ends an episode
 * @param {Function} [deps.liveWorkerIdsFor] (laneSessionId) => string[] — the lane's
 *   workers whose row is non-terminal AND whose session is still in CTM
 * @param {Function} [deps.ledgerRunningFor] (sessionId) => boolean — the lane's ledger
 *   verdict is `running` (an open turn, a tool call or declared background work)
 * @param {Function} [deps.lastLaneSilenceAtMs] (db, ticketId, which) => number|null — the
 *   `program_events` receipt (the nudge row, or the escalation row) — the episode's durable dedup
 * @param {Function} [deps.enqueueProgramEvent] `(store, programId, target, kind, payload, at)` — the
 *   watchdog's own program-event writer (lib/program/watchdog.js#enqueueProgramEvent), shared rather
 *   than copied so the nudge is one row through the ONE door. Absent → nothing is nudged
 * @returns {{beginTick:Function, closeStep:Function, idleDoneStep:Function, readyOpenStep:Function,
 *   silenceStep:Function, readyCloseStep:Function, readyStep:Function, sessionStatusOf:Function, livenessOf:Function}}
 */
function createLaneCloseSteps(deps = {}) {
  const closeLaneSession = typeof deps.closeLaneSession === 'function' ? deps.closeLaneSession : null;
  const closeLaneRuntime = typeof deps.closeLaneRuntime === 'function' ? deps.closeLaneRuntime : null;
  // The program store's ONE owner mutation, used only to write the close verdict
  // back onto `ended_json.close`. Read exactly as `createWatchdog` reads it (a bare op, or `{mutate}`),
  // and ABSENT means "no write-back": the close still happens, nothing is recorded.
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && typeof deps.store.mutate === 'function' ? deps.store.mutate : null);
  const laneLivenessReader = typeof deps.laneLiveness === 'function' ? deps.laneLiveness : null;
  const sessionStatusFor = typeof deps.sessionStatusFor === 'function' ? deps.sessionStatusFor : null;
  const sendAlert = typeof deps.sendAlert === 'function' ? deps.sendAlert : null;
  const laneActivityMs = typeof deps.laneActivityMs === 'function' ? deps.laneActivityMs : null;
  const inFlightLandingJobOf = typeof deps.inFlightLandingJob === 'function' ? deps.inFlightLandingJob : null;
  const readLandingJob = typeof deps.readLandingJob === 'function' ? deps.readLandingJob : null;
  // The runner-liveness half of the SAME predicate. Both call sites below pass it through,
  // so the idle nudge/ready nudge and the stall branch cannot disagree about whether a lane is waiting.
  const readRunnerAlive = typeof deps.readRunnerAlive === 'function' ? deps.readRunnerAlive : null;
  // The core handle, read exactly as `createWatchdog#handle` reads it (a handle, or a
  // getter). Only `readyOpenStep` delivered-message check touches it.
  const dbReader = typeof deps.db === 'function' ? deps.db : (deps.db ? () => deps.db : null);
  /** where the one line per close attempt / idle nudge / silence action goes (default `console`) */
  const log = deps.log && typeof deps.log === 'object' ? deps.log : console;

  // ticketId → the epoch ms of the last close ATTEMPT. Written even when the close was REFUSED
  // (`deferred`, a blocker the gate would not override), because the anti-flap interval is about not
  // re-asking the same question every 60 s — the next attempt is LANE_CLOSE_RETRY_MS later. A lane
  // never attempted (the budget ran out, the grace has not passed) is not stamped, so it stays
  // eligible on the next tick.
  const closeTried = new Map();
  // the per-tick close budget, reset by `beginTick()` and shared across every program the
  // tick walks. It is spent by LIVE sessions only — a placeholder holds no process, so closing
  // one costs nothing and must not be rate-limited behind the backlog.
  let closeBudget = 0;
  // ticketId → { activityMs, alerted }, the same shape the stall step keeps: the activity seen on
  // the previous tick, and whether this idle episode has already produced its one nudge.
  const idleState = new Map();
  // `ticketId\u0000reportId` — the `ready` reports already nudged about. A Set, not an
  // episode map: the fact is "this exact report is still the newest and still unanswered", so a NEW
  // report (a new id) is a new nudge and nothing has to be cleared. In-memory, so a restart may
  // repeat ONE nudge — the same accepted trade de-dup state makes.
  const readyAlerted = new Set();
  // The missing-closer episode (`createCloserGapReport` above), and the probe it
  // and `closeStep` read. A dep with no `.available()` is the earlier shape — a bare function — and
  // reads as always available.
  const closerGap = createCloserGapReport(log);
  const closerAvailable = () => Boolean(closeLaneRuntime)
    && (typeof closeLaneRuntime.available !== 'function' || closeLaneRuntime.available() !== false);

  /**
   * the lane session's status-ledger verdict, read through the injected reader. A reader that
   * throws or answers nothing is `null` — "no verdict this tick", which the stage table reads as
   * today's `working` rather than as a guessed `idle`.
   * @returns {string|null}
   */
  function sessionStatusOf(lane) {
    if (!sessionStatusFor || !lane || !lane.ctmSessionId) return null;
    const value = callSafely(() => sessionStatusFor(lane.ctmSessionId));
    return value === null || value === undefined ? null : String(value);
  }

  /**
   * the lane session's liveness (lib/program/lane-liveness.js's classification, read through
   * the injected reader). `null` = no reader wired, or a reader that refused — "unknown", which never
   * closes a lane and never treats one as idle.
   * @returns {{state?:string}|null}
   */
  function livenessOf(lane) {
    if (!laneLivenessReader || !lane || !lane.ctmSessionId) return null;
    const value = callSafely(() => laneLivenessReader(lane.ctmSessionId));
    return value && typeof value === 'object' ? value : null;
  }

  /**
   * start a fresh per-tick close budget. The CALLER owns the tick, so it owns this call.
   * The same call is where the PREVIOUS tick's missing-closer count is reported (once per episode).
   */
  function beginTick() {
    closeBudget = LANE_CLOSE_MAX_PER_TICK;
    closerGap.report(closerAvailable());
    // The silence step owns its receipt memo; this is the tick boundary it resets on.
    silenceStep.beginTick();
  }

  /**
   * The reader bag `readyCloseStep` derives the evidence record from — the
   * caller's own bag (`deps.evidenceReaders`), filled in with the two landing readers this factory was
   * already handed, plus the ONE this file can answer itself: the newest report's push target, read off
   * the row through lib/program/report.js's own parser (lib/program/store-read.js#toReportRow carries
   * only the columns the stage needs). A missing db or a database older than the column is "no push
   * target" — never a throw, never a guessed one.
   * @returns {(report:object) => object|null}
   */
  function pushTargetOf(report) {
    const id = Number(report && report.id);
    const db = dbReader ? callSafely(() => dbReader()) : null;
    if (!db || typeof db.prepare !== 'function' || !Number.isFinite(id)) return null;
    return callSafely(() => pushTargetOfRow(db.prepare('SELECT push_json FROM program_reports WHERE id = ?').get(id)));
  }

  /** the evidence readers, exactly as the report path builds them (lib/program/report.js). */
  function evidenceReaders() {
    const own = deps.evidenceReaders && typeof deps.evidenceReaders === 'object' ? deps.evidenceReaders : {};
    return {
      ...own,
      readLandingJob: own.readLandingJob || readLandingJob || undefined,
      readRunnerAlive: own.readRunnerAlive || readRunnerAlive || undefined,
      readPushTarget: own.readPushTarget || pushTargetOf,
    };
  }

  /**
   * Write the verdict onto the lane's ended record — through the caller's OWN store op, and
   * ONLY when it changed (`recordLaneCloseOutcomeIfChanged` is the module that owns the `ended_json.close`
   * shape). A refused write is REPORTED and swallowed: the close itself already happened, and the next
   * tick re-derives the same verdict.
   * @returns {Promise<boolean>} true when the record was rewritten
   */
  async function recordOutcome(lane, ended, session, state, at) {
    if (!store || !state || state === 'unknown') return false;
    try {
      return await recordLaneCloseOutcomeIfChanged(store, lane, ended, session, toIso(at));
    } catch (error) {
      // REPORT: a failed note is never a failed close — the session is already closed this tick.
      log.error(`[program-watchdog] lane close ${lane.ticketId} could not be recorded:`, (error && error.message) || error);
      return false;
    }
  }

  /**
   * the FOLLOW-THROUGH close — see this block's header for the rule and its rationale.
   *
   * ELIGIBILITY (every clause is one line):
   *   · the lane is ENDED, and NOT inside its keep window — `ended_json.keep_session !== true`, or the
   *     end is already LANE_KEEP_MAX_MS old;
   * · it is LOCAL;
   *   · it has a session at all, and that session is not `absent` (a session that is already gone has
   *     nothing left to close);
   *   · a `parked`/`deferred` PLACEHOLDER — a session holding no process — is closed at once and does
   *     NOT draw on the per-tick budget: the backlog drains on the first tick;
   *   · a `live` session additionally needs `at - ended.at >= LANE_CLOSE_GRACE_MS`, a clean anti-flap
   *     interval (`LANE_CLOSE_RETRY_MS`) and room in the per-tick budget (`LANE_CLOSE_MAX_PER_TICK`,
   *     shared across every program) — the three numbers are unchanged.
   *
   * The gate is lib/program/lane-close.js#laneCloseBlockers: running, a draft typed within the grace, a live
   * background shell defer the close. Active-tab, MRU and a lifecycle PIN do not.
   *
   * Never throws: a refused close is an ANSWER (`deferred`, `failed`, `released`, …).
   * @returns {Promise<string|null>} the closeLaneSession state (incl. `released`), or null when not eligible
   */
  async function closeStep(lane, at) {
    // No closer, or no runtime to close with: no ended lane is touched here (there is no second
    // way to close a session from program code).
    // A RELEASED lane does not own its session — asked first, before any liveness read.
    if (!closeLaneSession || !closeLaneRuntime || !lane || !laneOwnsSession(lane)) return null;
    const ended = lane.ended;
    if (!ended) return null;
    if (String(lane.machineId || '').trim()) return null; // local lanes only in v1
    if (!lane.ctmSessionId) return null;
    // an ended lane with a session and no closer resolvable RIGHT NOW is a wiring
    // gap, not a silent no-op — counted here and reported by the next `beginTick()`.
    if (!closerAvailable()) {
      closerGap.note();
      return null;
    }
    const endedAt = toMs(ended.at);
    // `keep_session:true` holds for LANE_KEEP_MAX_MS after the end — the hour the tool text
    // already promises — and no longer. Inside that window the lane is the SA's and nothing happens
    // here; outside it (or with an unreadable `at`, which cannot measure a window) it is an ordinary
    // ended lane and the follow-through owns it.
    if (ended.keep_session === true && endedAt !== null && at - endedAt < LANE_KEEP_MAX_MS) return null;
    const livenessState = livenessOf(lane)?.state;
    // No reader, a reader that refused, or a session already gone: nothing to close. An UNKNOWN
    // liveness is never a close (the same rule the idle nudge reads).
    if (!livenessState) return null;
    const state = String(livenessState);
    if (state === 'absent') return null;
    if (state === 'live') {
      // A LIVE session is the only one that can cost a running process, so it is the only one that
      // waits out the grace, shares the anti-flap retry and draws on the per-tick budget.
      if (endedAt === null || at - endedAt < LANE_CLOSE_GRACE_MS) return null;
      const lastTry = closeTried.get(lane.ticketId);
      if (lastTry !== undefined && at - lastTry < LANE_CLOSE_RETRY_MS) return null;
      if (closeBudget <= 0) return null;
      closeBudget -= 1;
    } else if (state !== 'parked' && state !== 'deferred') {
      return null; // an unrecognized liveness is "unknown", never a close
    }
    // Stamped BEFORE the call so a closer that hangs or throws still counts as this lane's attempt.
    closeTried.set(lane.ticketId, at);
    let result = null;
    try {
      // The primitive takes (lane, deps, opts) — the runtime closer is the dep,
      // `mode` is recorded only (both modes use the same gate).
      result = await closeLaneSession(lane, { closeLaneRuntime }, { mode: 'auto', now: at });
    } catch (error) {
      // REPORT: a closer that throws is a failed close, not a dead tick — the lane stays ended and the
      // next attempt is LANE_CLOSE_RETRY_MS away (the stamp above already happened).
      log.error(`[program-watchdog] lane close ${lane.ticketId} threw:`, (error && error.message) || error);
      return null;
    }
    const outcome = result && result.state ? String(result.state) : 'unknown';
    log.info(`[program-watchdog] lane close ${lane.ticketId}: ${outcome}`);
    // A SYNTHETIC lane (an unbound `program_members` row, lib/program/watchdog.js
    // #unboundTlMembers) has no `program_lanes` row for the verdict to land on — the line above IS its
    // record. Every other clause above treated it exactly as a real lane, so this is the one skip.
    // `released` = the FRESH row no longer owns the session; the release is already recorded.
    // `reclaimed` = the OWNER resumed or typed into the session after the lane ended — the
    // release verb is written instead of a close verdict, so the lane stops drawing this step's attention.
    if (lane.synthetic !== true && outcome !== 'released') { await (outcome === 'reclaimed' ? recordOwnerReclaim(store, lane, ended, result.cause, at, log) : recordOutcome(lane, ended, result, outcome, at)); }
    return outcome;
  }

  /**
   * the IDLE DONE NUDGE — "the SA decides; the watchdog only nudges". See this block's header.
   *
   * The episode works exactly like the stall step's: `idleState` holds the activity stamp the previous
   * tick saw and whether this episode has already alerted; the mark is cleared when the stamp MOVES
   * FORWARD (real progress), so a lane that works and goes quiet again is nudged again — and never more
   * than once per idle episode.
   * @returns {Promise<boolean>} true when this tick sent a nudge
   */
  async function idleDoneStep(lane, stage, reports, at) {
    if (!sendAlert || !lane) return false; // no sink: there is nothing to say
    if (String(lane.machineId || '').trim()) return false; // local lanes only
    if (!stage || stage.stage !== 'idle') return false;
    const latest = (Array.isArray(reports) ? reports : [])[0] || null;
    if (latest && latest.question) return false; // an open question is the SA's to answer, not idleness
    // A declared dependency — on the lane or on its latest report — is a WAIT, and a wait has its own
    // (b) alert. (The stage table already reaches `waiting` for a valid report-level wait; the
    // lane-level field is the one the row carries directly.)
    if (lane.waitingOn || (latest && latest.waitingOn)) return false;
    if (inFlightLandingJobOf && inFlightLandingJobOf(lane, reports, readLandingJob, readRunnerAlive)) return false;
    const liveness = livenessOf(lane);
    // A known liveness that is not `live` is asleep/gone, not idle. An UNKNOWN one (no reader wired)
    // is left to the stage test above, which cannot answer `idle` without a status reader.
    if (liveness && String(liveness.state || '') !== 'live') return false;
    if (!laneActivityMs) return false; // no activity reader: no idle duration to measure
    const activityMs = laneActivityMs(lane, latest ? latest.at : null);
    const previous = idleState.get(lane.ticketId) || { activityMs: null, alerted: false };
    let alerted = previous.alerted === true;
    const progressed = previous.activityMs !== null && activityMs !== null && activityMs > previous.activityMs;
    if (progressed) alerted = false; // the episode is over: a new quiet spell nudges again
    const idleMs = activityMs === null ? null : at - activityMs;
    let sent = false;
    if (idleMs !== null && idleMs >= LANE_IDLE_NUDGE_MS && !alerted) {
      sent = await sendAlert(lane.programId, {
        type: 'idle_done', lane: lane.slug, ticket_id: lane.ticketId, idle_ms: idleMs,
      });
      alerted = sent || alerted;
    }
    idleState.set(lane.ticketId, { activityMs, alerted });
    return sent;
  }

  /**
   * Was the lane's session handed a `lane.message` strictly AFTER `sinceMs`? `true`/`false`
   * is the reader's own answer; `null` means the question could not be ASKED (no handle wired, a handle
   * that will not prepare, or a reader that threw) — and "cannot check" is not "nothing was delivered",
   * so the caller treats null as "no nudge" rather than nagging on a guess.
   * @returns {boolean|null}
   */
  function laneMessageDeliveredAfter(lane, sinceMs, untilMs) {
    if (!dbReader) return null;
    const db = callSafely(() => dbReader());
    if (!db || typeof db.prepare !== 'function') return null;
    const delivered = callSafely(() => laneMessageDeliveredBetween(db, {
      programId: lane.programId,
      targetCtmSessionId: lane.ctmSessionId,
      sinceMs,
      untilMs,
    }));
    return delivered === true || delivered === false ? delivered : null;
  }

  /** the de-dup key of one report — the id when the row has one, else the lane and its stamp. */
  function readyReportKey(lane, report) {
    const id = report && report.id !== null && report.id !== undefined ? String(report.id) : '';
    return `${lane.ticketId}\u0000${id || String((report && report.at) || '')}`;
  }

  /**
   * The READY-OPEN NUDGE — see this block's header. The lane is DONE but still OPEN: its
   * newest report is `ready`, LANE_READY_NUDGE_MS has passed, and nothing has been delivered to it
   * since, so the EM still owes it one of the two answers (end it, or give it its next task).
   *
   * Every condition is one clause of the rule:
   *   · LOCAL, not ended, with a session — a remote lane is out of scope in v1 and an ended
   *     lane is the follow-through's business, not a nudge;
   *   · the NEWEST report reads `ready` — a `progress`/`blocked` lane is working or waiting, neither of
   *     which is "done and unanswered";
   *   · `at - report.at >= LANE_READY_NUDGE_MS` — the EM is not prodded the minute a report lands;
   *   · no declared wait (`waiting_on`) and no in-flight landing job — a wait has its own alert, and a
   *     submitted job is not an unanswered lane;
   *   · no delivered `lane.message` since the report — a message IS the next task, delivered.
   *
   * ONE alert per newest-report id (an in-memory Set; a restart may repeat one nudge). The payload is
   * `{type:'lane_ready_open', lane, ticket_id, report_at}` — the renderer (lib/program/events-render.js)
   * owns the sentence the EM reads.
   * @returns {Promise<boolean>} true when this tick sent a nudge
   */
  async function readyOpenStep(lane, reports, at) {
    if (!sendAlert || !lane) return false; // no sink: there is nothing to say
    if (lane.ended) return false; // an ended lane is not "a lane that is done but open"
    if (String(lane.machineId || '').trim()) return false; // local lanes only
    if (!lane.ctmSessionId) return false;
    const latest = (Array.isArray(reports) ? reports : [])[0] || null;
    if (!latest || String(latest.state || '') !== 'ready') return false;
    const reportAt = toMs(latest.at);
    if (reportAt === null || at - reportAt < LANE_READY_NUDGE_MS) return false;
    // A declared dependency — on the lane or on its newest report — is a WAIT, and a wait has its own
    // (b) alert (the same rule idleDoneStep reads).
    if (lane.waitingOn || latest.waitingOn) return false;
    if (inFlightLandingJobOf && inFlightLandingJobOf(lane, reports, readLandingJob, readRunnerAlive)) return false;
    if (laneMessageDeliveredAfter(lane, reportAt, at) !== false) return false; // true = answered; null = unknown
    const key = readyReportKey(lane, latest);
    if (readyAlerted.has(key)) return false; // this exact report has already had its one nudge
    const sent = await sendAlert(lane.programId, {
      type: 'lane_ready_open', lane: lane.slug, ticket_id: lane.ticketId, report_at: latest.at,
    });
    // Marked only on a SENT nudge, so a refused enqueue is retried on the next tick (exactly as the
    // idle nudge and the budget step treat their own sink).
    if (sent) readyAlerted.add(key);
    return sent === true;
  }

  /**
   * the READY AUTO-CLOSE. Each clause refuses rather than guesses, and the first one that refuses
   * is this call's `why` — see the header block above for every clause and its reason.
   * @returns {Promise<{ended:boolean, why:string}>} `ended:true` with `why:'ready_auto_close'` when the
   *   lane was ended; otherwise `ended:false` and the slug of the first clause that refused
   */
  async function readyCloseStep(lane, reports, at) {
    if (!lane) return { ended: false, why: 'no_lane' };
    if (!laneReadyCloseEnabled()) return { ended: false, why: 'flag_off' };
    if (!store) return { ended: false, why: 'no_store' };
    if (lane.ended) return { ended: false, why: 'ended' };
    if (String(lane.machineId || '').trim()) return { ended: false, why: 'remote' };
    if (!lane.ctmSessionId) return { ended: false, why: 'no_session' };
    if (lane.keepSession === true) return { ended: false, why: 'keep_session' };
    const latest = (Array.isArray(reports) ? reports : [])[0] || null;
    if (!latest || String(latest.state || '') !== 'ready') return { ended: false, why: 'not_ready' };
    const reportAt = toMs(latest.at);
    if (reportAt === null || at - reportAt < LANE_READY_CLOSE_MS) return { ended: false, why: 'inside_window' };
    if (lane.waitingOn || latest.waitingOn) return { ended: false, why: 'waiting_on' };
    if (inFlightLandingJobOf && inFlightLandingJobOf(lane, reports, readLandingJob, readRunnerAlive)) {
      return { ended: false, why: 'in_flight' };
    }
    if (laneMessageDeliveredAfter(lane, reportAt, at) !== false) return { ended: false, why: 'answered' };
    // THE CLAUSE THIS CHANGE ADDS, right after `answered`: a lane's OWN READY must have
    // REACHED its EM before code may end it. `null` = a lane→EM row exists and is not delivered (the
    // incident: the EM was held, its READY sat pending, and the lane was closed "with nothing
    // pending"). The window then counts from DELIVERY, not the report time, so a hand-in the EM
    // first saw an hour late still gets its own full 30 min — never a window already spent while it waited.
    const deliveredAt = readyDeliveredAt(dbReader, lane, latest);
    if (deliveredAt === null) return { ended: false, why: 'ready_undelivered' };
    if (at - deliveredAt < LANE_READY_CLOSE_MS) return { ended: false, why: 'inside_window' };
    if (openQuestionCountOf(dbReader, lane) !== 0) return { ended: false, why: 'open_question' };
    // THE ONE CLAUSE THIS CHANGE ADDS, and it is LAST on purpose: every clause above keeps
    // its exact precedence and its exact `why`, and this one only fires on a lane today's code would have
    // CLOSED. "An evidence-less ready is flagged and pushed, never auto-closed" — auto-close is
    // precisely the mechanism that can silently discard a real hand-in, so a lane whose record is EMPTY — no landing job, no push target,
    // nothing saying the tip is on main — is the EM's to judge, not code's to end. Flag off ⇒ this
    // clause does not exist and the step behaves exactly as it did before this change.
    if (laneEvidenceEnabled() && laneEvidence(lane, reports, evidenceReaders()).unverified_ready === true) {
      return { ended: false, why: 'unverified' };
    }
    // THE CLAUSE THIS FIX ADDS, and it is LAST for the same reason the one above is: every clause
    // before it keeps its exact precedence and its exact `why`, so this one only fires on a lane today's
    // code would have CLOSED. A lane the EM brought back with `program_lane_resume` was ENDED after this
    // report was written (a `ready` that predates the reopen is no longer its current state), so the
    // window that would have ended it has not started. The reopen's durable trace is the lane-outcome
    // row, which `clearLaneEndedRecord` never clears — `ended_at > report.at` while the lane is OPEN
    // means "ended, then reopened, after this report". An unanswerable ledger reads `null` and changes
    // nothing (the `answered` rule above).
    const lastEndedAt = laneEndedAtMs(dbReader ? callSafely(() => dbReader()) : null, lane.ticketId);
    if (lastEndedAt !== null && lastEndedAt > reportAt) return { ended: false, why: 'reopened' };
    // The EM's own end shape (program-ops.js#laneEnd), with `by:'ctm'` and reason: the board and
    // every `ended_json` reader keep working unchanged, and the lane is an ordinary ENDED lane from here
    // on — `closeStep` closes the session, `lane_resume` reopens it with its history.
    const ended = { at: toIso(at), by: 'ctm', outcome: 'completed', reason: 'ready_auto_close' };
    try {
      await store('programLaneUpdate', {
        ticketId: lane.ticketId, endedJson: JSON.stringify(ended), updatedAt: ended.at,
      });
      // This auto-close is an eighth `ended_json` writer, so it records
      // the lane-outcome ledger row through the SAME `dbReader` the rest of this step reads.
      const outcomeDb = dbReader ? callSafely(() => dbReader()) : null;
      if (outcomeDb) await recordLaneOutcome(lane.ticketId, { db: outcomeDb });
    } catch (error) {
      // REPORT: a refused write is a lane left open, never a dead tick — the next tick re-derives the
      // same level-triggered fact and tries again.
      log.error(`[program-watchdog] lane auto-close ${lane.ticketId} failed:`, (error && error.message) || error);
      return { ended: false, why: 'write_failed' };
    }
    const waitedMin = Math.round((at - reportAt) / 60_000);
    log.info(`[program-watchdog] lane ${lane.ticketId} auto-closed: ready ${waitedMin} min with nothing pending`);
    return { ended: true, why: 'ready_auto_close' };
  }

  /**
   * the tick's ONE entry point for a `ready` lane — the auto-close first, the nudge only if the
   * lane is still open. Closing writes no alert of its own, and a lane this tick just ended must not
   * also be nudged about in the same breath: that is what "no EM wake" means here. A switch that is OFF
   * (or any other refusal) leaves the lane open and the nudge runs exactly as it always has.
   * @returns {Promise<boolean>} true when the nudge was sent
   */
  async function readyStep(lane, reports, at) {
    const closed = await readyCloseStep(lane, reports, at);
    if (closed.ended) return false;
    return readyOpenStep(lane, reports, at);
  }

  // The silence episode, built in its own factory below (this function is at its size budget).
  const silenceStep = createLaneSilenceStep({ ...deps, sendAlert });
  // The dialog's owner fallback — its own factory for the same reason.
  const dialogOwnerStep = createLaneDialogOwnerStep({ ...deps });
  const emHeldOwnerStep = require('./em-held-owner').createEmHeldOwnerStep({ ...deps });
  const resumeBlockedStep = require('./lane-resume-blocked').createResumeBlockedStep({ ...deps }); // stuck-screen notice; body in its own module

  return { beginTick, closeStep, dialogOwnerStep, emHeldOwnerStep, idleDoneStep, readyOpenStep, readyCloseStep, readyStep, resumeBlockedStep, silenceStep, sessionStatusOf, livenessOf };
}

/**
 * The SILENCE EPISODE
 * step, built over its own injected readers.
 *
 * WHY A FACTORY OF ITS OWN. `createLaneCloseSteps` (above) is at its function-size budget, and this
 * step shares none of that closure's state: its episode is the `program_events` ROW, not an
 * in-memory map, so there is nothing to hand over and nothing to reset on a restart. The caller
 * (`createWatchdog`) still calls it beside `idleDoneStep`; the shape of a step is unchanged.
 *
 * Every dep is optional and an ABSENT one is "no evidence this tick", never a guess:
 *   · `agentActivityMsFor` / `liveWorkerIdsFor` / `ledgerRunningFor` — progress stamp and
 *     three live-dependency inhibitors (see lib/program/watchdog-wiring.js, which builds the
 *     production readers);
 *   · `lastLaneSilenceAtMs` — durable receipt (the nudge row / the escalation row);
 *   · `enqueueProgramEvent` — the watchdog's ONE program-event writer, so the nudge is a plain
 *     `lane.message` through the existing door rather than a second copy of that store op;
 *   · `sendAlert` — the watchdog's one alert sink (the EM's `lane_silent` push);
 *   · `laneSilenceReceiptPath` — WHERE this lane's decision receipts live (one JSONL per ticket).
 *     Absent → a path beside the data dir, resolved the way lib/restart-ledger.js resolves its own.
 * @param {object} deps see `createLaneCloseSteps`'s own list, plus the six above
 * @returns {Function} `(lane, stage, reports, at) => Promise<'none'|'nudge'|'escalate'>`
 */
function createLaneSilenceStep(deps = {}) {
  const store = typeof deps.store === 'function'
    ? deps.store
    : (deps.store && typeof deps.store.mutate === 'function' ? deps.store.mutate : null);
  const dbReader = typeof deps.db === 'function' ? deps.db : (deps.db ? () => deps.db : null);
  const sendAlert = typeof deps.sendAlert === 'function' ? deps.sendAlert : null;
  const inFlightLandingJobOf = typeof deps.inFlightLandingJob === 'function' ? deps.inFlightLandingJob : null;
  const readLandingJob = typeof deps.readLandingJob === 'function' ? deps.readLandingJob : null;
  // The runner-liveness half of `inFlightLandingJob`, threaded exactly as the ready steps do.
  const readRunnerAlive = typeof deps.readRunnerAlive === 'function' ? deps.readRunnerAlive : null;
  const agentActivityMsFor = typeof deps.agentActivityMsFor === 'function' ? deps.agentActivityMsFor : null;
  const liveWorkerIdsFor = typeof deps.liveWorkerIdsFor === 'function' ? deps.liveWorkerIdsFor : null;
  const ledgerRunningFor = typeof deps.ledgerRunningFor === 'function' ? deps.ledgerRunningFor : null;
  const lastLaneSilenceAtMs = typeof deps.lastLaneSilenceAtMs === 'function' ? deps.lastLaneSilenceAtMs : null;
  // the nudge row's own delivery state (see lib/program/watchdog-wiring.js#laneSilenceNudgeDelivery).
  // Absent means "no evidence", and the escalation keeps its original sentence rather than guessing.
  const laneSilenceNudgeDelivery = typeof deps.laneSilenceNudgeDelivery === 'function' ? deps.laneSilenceNudgeDelivery : null;
  const enqueueProgramEvent = typeof deps.enqueueProgramEvent === 'function' ? deps.enqueueProgramEvent : null;
  // Where a decision receipt is written. Injected so a test (or another host) can point the receipts
  // at a directory of its own; the default is `laneSilenceReceiptPath` below.
  const receiptPathFor = typeof deps.laneSilenceReceiptPath === 'function'
    ? deps.laneSilenceReceiptPath
    : laneSilenceReceiptPath;
  // This tick's receipt memo, OWNED here so the step can reset it through the
  // `beginTick` hook it grows below — one reset per tick, however the step was built.
  const receiptMemo = new Map();
  const log = deps.log && typeof deps.log === 'object' ? deps.log : console;

  /** The memo key: one receipt per (ticket, which) per tick — the `\0` cannot appear in either half. */
  function receiptKey(ticketId, which) {
    return String(ticketId) + '\0' + String(which);
  }

  /**
   * The newest silence receipt for this ticket — the nudge row (`which === 'nudge'`) or the
   * escalation row (`which === 'escalate'`) — read through the injected reader. An unreadable handle, a
   * reader that refuses, or a database with no `program_events` table is "no receipt": the fact is
   * level-triggered, so the next tick re-derives it.
   *
   * The answer is memoized per `ticketId\0which` for the tick, so a lane whose receipt is
   * asked for twice pays one SQL. The step INVALIDATES the entry whenever it writes a row (see
   * `silenceStep`), so a receipt this same tick wrote is still seen by a later read.
   * @returns {number|null} epoch ms
   */
  function silenceReceiptAt(lane, which) {
    if (!lastLaneSilenceAtMs || !dbReader) return null;
    const key = receiptKey(lane.ticketId, which);
    if (receiptMemo.has(key)) return receiptMemo.get(key);
    const db = callSafely(() => dbReader());
    if (!db || typeof db.prepare !== 'function') return null; // no handle: not a fact to cache
    const value = toMs(callSafely(() => lastLaneSilenceAtMs(db, lane.ticketId, which)));
    receiptMemo.set(key, value);
    return value;
  }

  /**
   * the nudge row's OWN delivery state, read through the injected reader — `'delivered'`, `'gone'`,
   * `'held:<reason>'`, or `null` when nothing can be read. The escalation asks this once, on the one tick
   * it pushes, so it needs no memo: the answer annotates the alert and is never compared.
   * @returns {string|null}
   */
  function nudgeDeliveryFor(lane) {
    if (!laneSilenceNudgeDelivery || !dbReader) return null;
    const db = callSafely(() => dbReader());
    if (!db || typeof db.prepare !== 'function') return null; // expected: no handle is "no evidence"
    const value = callSafely(() => laneSilenceNudgeDelivery(db, lane.ticketId));
    return value === null || value === undefined ? null : String(value);
  }

  /**
   * the SINGLE start of this silence episode — the LATER of the lane's newest report, its launch stamp
   * and every AGENT-authored stamp the lane session and each live worker carry (`agentActivityMsFor`,
   * which deliberately excludes PTY output and CTM-typed input: a restore repaint or a viewer attach
   * cannot end an episode). `null` when nothing measurable exists — a lane that has never reported and
   * has no agent evidence has no silence to measure, so no silent nudge is due (an interrupted turn
   * still gets its one, because its own receipt row — not a clock reading — is the dedup).
   *
   * The launch stamp (`brief_json.launched_at`, written by lib/program/lane-launch.js and rewritten by
   * every relaunch, lib/program/lane-close.js) is a FLOOR: a relaunch is a NEW process, so the episode
   * it may be nudged about starts when that process started. Without it a lane relaunched into a fresh
   * session carried the replaced process's silence into the new one, and the EM was told the lane had
   * been silent for hours when the new lead had barely begun. An unparseable or absent stamp changes
   * nothing — the other stamps still decide.
   * @returns {number|null}
   */
  function silenceSinceMsFor(lane, latest, workerIds) {
    const candidates = [toMs(latest ? latest.at : null), toMs(lane && lane.brief && lane.brief.launched_at)];
    if (agentActivityMsFor) {
      for (const sessionId of [lane.ctmSessionId, ...workerIds]) {
        if (sessionId) candidates.push(toMs(callSafely(() => agentActivityMsFor(sessionId))));
      }
    }
    const known = candidates.filter((value) => value !== null);
    return known.length ? Math.max(...known) : null;
  }

  /**
   * Send the episode's ONE nudge — a plain `lane.message` to the lane's own session,
   * through the watchdog's existing program-event door (`deps.enqueueProgramEvent`), carrying the text
   * the lane reads plus the fields the receipt query reads back. No new kind, no new renderer, no new
   * typing path.
   * @returns {Promise<'nudge'|'none'>} `'none'` when the row was not written, so the next tick retries
   */
  async function nudgeLane(lane, decision, silenceSinceMs, at) {
    if (!enqueueProgramEvent || !store) {
      log.error(`[program-watchdog] lane silence nudge ${lane.ticketId} not sent: no program-event door is wired`);
      return 'none';
    }
    const payload = laneSilencePayload(lane, decision, silenceSinceMs, at);
    let id = null;
    try {
      id = await enqueueProgramEvent(store, lane.programId, lane.ctmSessionId, 'lane.message', payload, at);
    } catch (error) {
      // REPORT: the receipt IS the row, so a failed write leaves the episode unnudged and the next
      // tick tries again — never a dead tick, and never a lost fact.
      log.error(`[program-watchdog] lane silence nudge ${lane.ticketId} failed:`, (error && error.message) || error);
      return 'none';
    }
    log.info(`[program-watchdog] lane silence nudge ${lane.ticketId}: ${decision.reason} `
      + `(silent ${decision.silenceMs === null ? 'unknown' : Math.round(decision.silenceMs / 60_000)} min)`);
    return id === null ? 'none' : 'nudge';
  }

  /**
   * The EM's ONE push for this episode — an ordinary `watchdog.alert {type:'lane_silent'}`
   * through the existing alert sink, so the delivery verdict (push) and the renderer are the registry's
   * and lib/program/events-render.js#watchdogSentence's, not a second path.
   * @returns {Promise<'escalate'|'none'>}
   */
  async function escalateLane(lane, decision, lastNudgeAtMs) {
    if (!sendAlert) {
      log.error(`[program-watchdog] lane silence escalation ${lane.ticketId} not sent: no alert sink is wired`);
      return 'none';
    }
    // WHAT BECAME OF THE NUDGE: the alert says the lane was asked and did not answer, so it must also
    // carry whether the ask was ever handed over. Omitted (never null) when nothing can be read, which
    // keeps the rendered sentence exactly as it was for a row written without the field.
    const nudgeDelivery = nudgeDeliveryFor(lane);
    // `sendAlert` never throws (it reports and answers false), so a refused enqueue leaves the episode
    // un-escalated and the next tick re-derives the same level-triggered fact.
    const sent = await sendAlert(lane.programId, {
      type: 'lane_silent',
      lane: lane.slug,
      ticket_id: lane.ticketId,
      silence_ms: decision.silenceMs,
      nudged_at: lastNudgeAtMs === null ? null : toIso(lastNudgeAtMs),
      reason: decision.reason,
      ...(nudgeDelivery === null ? {} : { nudge_delivery: nudgeDelivery }),
    });
    log.info(`[program-watchdog] lane silence escalate ${lane.ticketId}: ${decision.reason} `
      + `(silent ${decision.silenceMs === null ? 'unknown' : Math.round(decision.silenceMs / 60_000)} min)`);
    return sent ? 'escalate' : 'none';
  }

  /**
   * Record WHY this tick answered `'none'`, when that is
   * NEWS. Three properties, and each one is deliberate:
   *
   *   · ONLY THE ANOMALOUS CASE: a nudge was ALREADY DUE (`silenceMs >= LANE_SILENT_NUDGE_MS`) and
   *     the step still answered `'none'` — an inhibitor (`in_flight:*`), the EM's own row (`person`), a
   *     stage that is neither `working` nor `idle` (`stage`), or an episode whose nudge has already gone
   *     (`nudged`) held it back. Below that line `'none'` is the expected answer and earns no row: a row per
   *     tick per lane would flood the instrumentation.
   *   · ONLY ON A REASON TRANSITION: the newest reason already on disk for this ticket is read back
   *     — the same shape of durable-receipt read the nudge dedup performs (`silenceReceiptAt`) — and an
   *     identical reason writes nothing, so a lane parked on one inhibitor for a day leaves ONE row. Both
   *     the read (one bounded ≤ 8 KiB tail, never the whole file) and the write happen ONLY on the branch
   *     above, so the common tick pays for neither.
   *   · NEVER A THROW, NEVER A WAKE: the row is a JSONL line through lib/lifecycle-journal.js
   *     — NOT a program event, so it never enters the delivery queue, never spends a wake-budget `push` or
   *     `ride`, and is never rendered in the lane or program UI. The appender and the reader both answer
   *     "nothing" instead of throwing, and an unwritable path degrades to "recorded nothing" (the appender
   *     answers false), so a failed write can never become a failed tick.
   *
   * @returns {{at:string|null, reason:string, silence_ms:number, since:string|null, stage:string|null,
   *   ticket_id:string|null, program_id:string|null, slug:string|null}|null} the row written, or null
   */
  function recordSilenceDecision(lane, decision, stage, silenceSinceMs, at) {
    if (!decision || decision.action !== 'none') return null;
    // The bound, tightened to "a FINITE measurement at or past the line": no measurement, a torn one or
    // a clock that ran backwards all answer "not the anomaly" rather than writing a row with no number in it.
    if (!Number.isFinite(decision.silenceMs) || decision.silenceMs < LANE_SILENT_NUDGE_MS) return null;
    const filePath = callSafely(() => receiptPathFor(lane));
    if (typeof filePath !== 'string' || !filePath) return null;
    const previous = callSafely(() => readLaneSilenceDecision(filePath));
    if (previous && previous.reason === decision.reason) return null;
    const atMs = toMs(at);
    const sinceMs = toMs(silenceSinceMs);
    const record = {
      at: atMs === null ? null : toIso(atMs),
      reason: decision.reason,
      silence_ms: decision.silenceMs,
      since: sinceMs === null ? null : toIso(sinceMs),
      stage: stage && stage.stage ? String(stage.stage) : null,
      ticket_id: lane.ticketId ? String(lane.ticketId) : null,
      program_id: lane.programId ? String(lane.programId) : null,
      slug: lane.slug ? String(lane.slug) : null,
    };
    return appendLifecycleLine(filePath, record) ? record : null;
  }

  /**
   * The SILENCE EPISODE step — see this block's header. Two phases and nothing
   * else: a lane that has made no agent-authored progress gets ONE nudge, and a nudged lane that still
   * says nothing 10 min later gives its EM ONE push. The decision itself is PURE
   * (lib/program/lane-silence.js#decideLaneSilence); this step only gathers the four inputs and writes
   * the one fact the decision chose.
   *
   * The dedup is the DURABLE `program_events` row, read back per tick: no in-memory episode state
   * exists here, so a CTM restart — or a watchdog re-creation — cannot produce a second nudge for the
   * same episode. In particular CTM's own nudge delivery is a delivery, not progress, so
   * it can never end the episode it belongs to.
   *
   * The `'none'` arm also records the decision's REASON when a nudge was already due and something
   * else (an inhibitor, the EM's own row, a foreign stage) held it back — see
   * `recordSilenceDecision`. It cannot change this step's answer, and it cannot throw.
   * @returns {Promise<'none'|'nudge'|'escalate'>} what this tick did
   */
  async function silenceStep(lane, stage, reports, at) {
    // The whole step is behind the flag — off means the tick behaves exactly as it did before.
    if (!laneSilenceEnabled()) return 'none';
    if (!lane || lane.ended) return 'none';
    if (String(lane.machineId || '').trim()) return 'none'; // local lanes only; a remote lane is its box's
    if (!lane.ctmSessionId) return 'none';
    const latest = (Array.isArray(reports) ? reports : [])[0] || null;
    const workerIds = callSafely(() => (liveWorkerIdsFor ? liveWorkerIdsFor(lane.ctmSessionId) : null));
    const liveWorkerIds = Array.isArray(workerIds) ? workerIds : [];
    const silenceSinceMs = silenceSinceMsFor(lane, latest, liveWorkerIds);
    const lastNudgeAtMs = silenceReceiptAt(lane, 'nudge');
    const decision = decideLaneSilence({
      lane,
      stage,
      latestReport: latest,
      at,
      silenceSinceMs,
      inFlight: {
        waitingOn: lane.waitingOn || (latest ? latest.waitingOn : null) || null,
        landingJob: inFlightLandingJobOf
          ? callSafely(() => inFlightLandingJobOf(lane, reports, readLandingJob, readRunnerAlive))
          : null,
        liveWorkerIds,
        ledgerRunning: ledgerRunningFor ? callSafely(() => ledgerRunningFor(lane.ctmSessionId)) === true : false,
      },
      lastNudgeAtMs,
      lastEscalationAtMs: silenceReceiptAt(lane, 'escalate'),
    });
    if (decision.action === 'nudge') {
      const result = await nudgeLane(lane, decision, silenceSinceMs, at);
      // This tick just wrote the nudge receipt. Drop the (pre-write) memo entry so a LATER
      // read in this same tick re-queries and sees the row, exactly as the un-memoized read would. A
      // nudge that was not written (`'none'`) changed nothing, so its entry stays.
      if (result === 'nudge') receiptMemo.delete(receiptKey(lane.ticketId, 'nudge'));
      return result;
    }
    if (decision.action === 'escalate') {
      const result = await escalateLane(lane, decision, lastNudgeAtMs);
      // Same invalidation for the escalation receipt (see the nudge branch above).
      if (result === 'escalate') receiptMemo.delete(receiptKey(lane.ticketId, 'escalate'));
      return result;
    }
    // The answer is `'none'` — say WHY on disk when that is news. The return value below is
    // still exactly `'none'`, whatever the receipt did.
    try {
      recordSilenceDecision(lane, decision, stage, silenceSinceMs, at);
    } catch (error) {
      // REPORT: the record is instrumentation and may never fail a tick. `recordSilenceDecision`
      // is built from non-throwing reads and writes, so reaching here is a BUG — it is logged with the
      // reason it was about rather than swallowed, and the tick still answers `'none'`.
      log.error(`[program-watchdog] lane silence receipt ${lane.ticketId} (${decision.reason}) not recorded:`,
        (error && error.message) || error);
    }
    return 'none';
  }

  // The caller's tick boundary — the memo is exactly one tick long.
  silenceStep.beginTick = () => receiptMemo.clear();
  return silenceStep;
}

/**
 * The instant the owner clock starts for this dialog. Normally the own detection stamp,
 * but when the SAME `dialog_id` changes its policy KIND, the NEW kind's threshold applies FROM THAT CHANGE — so the clock restarts at the
 * tick that first saw the new kind. `kindSeen` is the caller's per-step memory, bounded here (ids are
 * per-episode and this is only a re-arm hint); the once-per-dialog dedup is the durable receipt.
 * @param {Map<string,string>} kindSeen dialog_id → last kind seen
 * @param {string} dialogId
 * @param {string} kind the raise's `screen_kind` for this tick ('' when none)
 * @param {number} at this tick's epoch ms
 * @param {number} detectedAt the raise's own detection stamp (epoch ms)
 * @returns {number} epoch ms the age is measured from
 */
function dialogKindSince(kindSeen, dialogId, kind, at, detectedAt) {
  const seen = String(kind || '');
  const prev = kindSeen.get(dialogId);
  if (prev === seen) return detectedAt;
  if (kindSeen.size > 512) kindSeen.clear(); // bounded: a re-arm hint only, never the dedup
  kindSeen.set(dialogId, seen);
  return prev === undefined ? detectedAt : Number(at);
}

/**
 * The OWNER FALLBACK step — a
 * program lane that has sat on a blocking dialog for `LANE_DIALOG_OWNER_MS` (15 min) gets ONE owner
 * question, asked once per `dialog_id` for ever.
 *
 * WHY A FACTORY OF ITS OWN. `createLaneCloseSteps` is at its function-size budget, and this step shares
 * none of that closure's per-lane state: its episode is the durable `lane.dialog_owner_asked`
 * `program_events` row, not an in-memory map, so a CTM restart or a re-created watchdog re-derives
 * the same answer — the owner is asked once, not once per boot. The caller (`createWatchdog`, through
 * `createLaneCloseSteps`) still calls it beside `silenceStep`; the shape of a step is unchanged.
 *
 * WHY THE EM GETS ITS CHANCE FIRST. This puts this 15 min AFTER the EM's own 10 min window: the ledger's
 * `lane_blocked_dialog` row and the key door are the EM's path, and this step only exists for
 * the case the incident showed — an EM that cannot or does not answer.
 *
 * Every dep is optional and an ABSENT one is "no evidence this tick", never a guess:
 *   · `laneLiveness` — the classifier reader, read exactly as `idleDoneStep` reads it: a lane whose
 *     verdict is not `{state:'live', block_code:'dialog'}` is not waiting on a dialog at all;
 *   · `dialogDetectedAtMs` — clock (see lib/program/lane-dialog-owner.js#createLaneDialogOwnerDeps);
 *     no stamp ⇒ no age ⇒ no question this tick (the fact is level-triggered);
 *   · `programInfoFor` — the program's display label and EM session;
 *   · `openOwnerQuestion` — the producer `memda_owner_question_open` calls;
 *   · `store` — the program store's own mutation op (`programEventEnqueue`), for receipt row;
 *   · `db` — the handle the receipt is read from.
 * @param {object} deps see `createLaneCloseSteps`'s own list, plus the six above
 * @returns {Function} `(lane, stage, reports, at) => Promise<'none'|'asked'>`
 */
function createLaneDialogOwnerStep(deps = {}) {
  const laneLivenessReader = typeof deps.laneLiveness === 'function' ? deps.laneLiveness : null;
  const dialogDetectedAtMs = typeof deps.dialogDetectedAtMs === 'function' ? deps.dialogDetectedAtMs : null;
  const programInfoFor = typeof deps.programInfoFor === 'function' ? deps.programInfoFor : null;
  const openOwnerQuestion = typeof deps.openOwnerQuestion === 'function' ? deps.openOwnerQuestion : null;
  // Dialog half: the box transport + the box's own claim reader, injected by
  // lib/program/watchdog-wiring.js (see createLaneDialogOwnerDeps). Both optional: an unwired transport
  // is a reported refusal, never a local fallback.
  const callHome = typeof deps.callHome === 'function' ? deps.callHome : null;
  const activeClaimFor = typeof deps.activeClaimFor === 'function' ? deps.activeClaimFor : null;
  // the store op bag the receipt is written with — same reading as createLaneCloseSteps (a bare op, or
  // `{mutate}`), because the caller spreads the same `store` dep into both.
  const store = typeof deps.store === 'function'
    ? deps.store
    : (deps.store && typeof deps.store.mutate === 'function' ? deps.store.mutate : null);
  const dbReader = typeof deps.db === 'function' ? deps.db : (deps.db ? () => deps.db : null);
  const log = deps.log && typeof deps.log === 'object' ? deps.log : console;
  // The per-step memory of the last KIND seen per `dialog_id`, so a kind change on the
  // same dialog re-arms its threshold. Deliberately NOT the store: the once-per-dialog dedup stays the
  // durable `lane.dialog_owner_asked` receipt; this is only a re-arm hint and is bounded below.
  const kindSeen = new Map();

  /**
   * The lane's live dialog, or null. Every clause refuses rather than guesses, and the
   * `dialog_id` is REQUIRED: it is the receipt's key (once per dialog) and the EM's fence, so a wait
   * that cannot name one is unanswerable and un-deduplicable — the next tick re-derives it.
   * The verdict also carries the blocking-screen policy KIND (`screen_kind`) and the
   * folder-trust refusal's `screen_reason`, so the threshold and the question sentence are read
   * off the SAME fact the raise produced — never re-classified here.
   * @returns {{dialog_id:string, excerpt:string, screen_kind:string, screen_reason:string}|null}
   */
  function liveDialogOf(lane) {
    const liveness = readLiveness(laneLivenessReader, lane.ctmSessionId);
    if (!liveness || String(liveness.state || '') !== 'live') return null;
    if (String(liveness.block_code || '') !== 'dialog') return null;
    // A PROVIDER USAGE LIMIT is not an answerable dialog — no key clears it, so the owner
    // is never asked about it here (the ONE question per episode is lib/program/usage-limit-owner.js).
    // No question, no `lane.dialog_owner_asked` receipt: this clause refuses before either is reached.
    if (String(liveness.dialog_kind || '') === 'usage_limit') return null;
    const dialogId = liveness.dialog_id === undefined || liveness.dialog_id === null
      ? '' : String(liveness.dialog_id).trim();
    if (!dialogId) return null;
    return {
      dialog_id: dialogId,
      excerpt: typeof liveness.dialog === 'string' ? liveness.dialog : '',
      screen_kind: liveness.screen_kind === undefined || liveness.screen_kind === null ? '' : String(liveness.screen_kind),
      screen_reason: liveness.screen_reason === undefined || liveness.screen_reason === null ? '' : String(liveness.screen_reason),
    };
  }

  /**
   * the two sentences, addressed with the program's own labels (a program row that cannot be
   * read still asks — the lane's ticket is in the record and "unknown" is not a name CTM invents).
   * @returns {{askerSessionId:string, programId:string, ask:string, question:string, howToAnswer:string}}
   */
  function questionFor(lane, dialog, ageMs) {
    const program = programInfoFor ? callSafely(() => programInfoFor(lane.programId)) : null;
    return {
      // The program's EM asked as far as the owner is concerned: the EM owned the 10 min window
      // — so the row points at the session whose job the answer was. A program with no EM row
      // falls back to the lane itself — the tab the dialog is actually on.
      askerSessionId: String((program && program.emCtmSessionId) || lane.ctmSessionId),
      programId: lane.programId,
      question: laneDialogOwnerText({
        slug: lane.slug, programLabel: program && program.label, ageMin: ageMs / 60_000, excerpt: dialog.excerpt,
        // An owner-tier screen says what it IS ("is on Claude Code's login screen"), and the
        // folder-trust pair names the refusal reason — both read off the raise's own fact.
        kind: dialog.screen_kind, reason: dialog.screen_reason,
      }),
      howToAnswer: laneDialogOwnerHowToAnswer(),
      // the ONE line the owner answers, built from the same slot/kind the question above used.
      ask: laneDialogOwnerAsk({ slug: lane.slug, kind: dialog.screen_kind }),
    };
  }

  /**
   * The whole rule: one question per dialog_id, 15 min in, never for a lane that is not live on
   * that dialog. `'asked'` means the owner question is OPEN — not that the lane moved: the lane is
   * still blocked, and the EM still owns the answer.
   * @returns {Promise<'none'|'asked'>}
   */
  async function dialogOwnerStep(lane, stage, reports, at) {
    if (!lane || lane.ended) return 'none';
    if (!lane.ctmSessionId) return 'none';
    // Dialog half: this step reads the dialog on the machine that RUNS the session. A lane row
    // that names ANOTHER machine (`machineId` set) is not this machine's — unless this machine holds that
    // lane's ACTIVE `origin='launched'` claim (the box; lib/program/lane-approvals.js#laneOfSession derives
    // a claim-backed lane the same way). A claim-backed lane carries no `machineId`, so it runs here by
    // construction. Local lanes keep today's behaviour exactly.
    const hostedElsewhere = String(lane.machineId || '').trim();
    // The claim is read either way: on the BOX a launched lane's session IS hosted here and its lane is
    // derived FROM that claim (so it carries no `machineId`), while on the HOME its own lane row names the
    // box and no claim exists — which is exactly what stops the home ever asking about a dialog it cannot
    // see. A remote lane row with no local claim is not this machine's to step.
    const claim = activeClaimFor ? callSafely(() => activeClaimFor(lane.ctmSessionId)) : null;
    if (hostedElsewhere && !claim) return 'none';
    // Where the OWNER's surface lives: the home a remote lane was launched from (its claim's
    // `home_instance_id`), or '' for a lane this machine hosts itself.
    const homeInstanceId = String((lane.remote && lane.remote.homeInstanceId) || (claim && claim.homeInstanceId) || '');
    const dialog = liveDialogOf(lane);
    if (!dialog) return 'none';
    if (!dialogDetectedAtMs) return 'none'; // no clock: no age, and an age CTM cannot measure is not a fact
    const detectedAt = toMs(callSafely(() => dialogDetectedAtMs(lane.ctmSessionId)));
    if (detectedAt === null) return 'none';
    // The OWNER window is the SCREEN's own `ownerAfterMs`, from the ONE policy
    // table. `null` means this step asks nobody — a policy answerer (folder trust, the auto-mode
    // notice) or the usage-limit flow owns the screen; `0` asks on the first tick that sees an
    // owner-tier screen (login / settings trust / a failed or foreign folder trust), where the EM's
    // 15 min would be pure delay; `LANE_DIALOG_OWNER_MS` keeps today's EM-first window for a generic
    // dialog. With `CTM_BLOCKING_SCREEN_POLICY` off this is 15 min for every kind — today's behaviour.
    const ownerAfterMs = blockingScreenPolicy.blockingScreenOwnerAfterMs(dialog.screen_kind);
    if (ownerAfterMs === null) return 'none';
    const ageMs = Number(at) - dialogKindSince(kindSeen, dialog.dialog_id, dialog.screen_kind, at, detectedAt);
    if (!(ageMs >= ownerAfterMs)) return 'none';
    const db = dbReader ? callSafely(() => dbReader()) : null;
    if (dialogOwnerAskedFor(db, lane.programId, dialog.dialog_id)) return 'none'; // ONE per dialog_id
    const args = questionFor(lane, dialog, ageMs);
    // Dialog half: a LAUNCHED remote lane's owner surface lives on the HOME, so the raise is
    // forwarded there (the home opens the ONE owner question); the box keeps the pending row so the
    // home's answer can resolve it once.
    if (homeInstanceId) {
      if (!callHome) {
        log.error(`[program-watchdog] lane ${lane.ticketId} remote dialog raise not forwarded: no box transport is wired`);
        return 'none';
      }
      routeRemoteLaneDialogRaise({
        deps: { dialogs: deps.dialogs, router: { callHome } },
        sessionId: lane.ctmSessionId,
        lane,
        dialog,
        ownerArgs: args,
        resolve: typeof deps.resolveLaneDialog === 'function' ? deps.resolveLaneDialog : null,
      });
      await writeDialogOwnerReceipt({ lane, dialog, at, ageMs, reused: false });
      log.info(`[program-watchdog] lane ${lane.ticketId} remote dialog raise forwarded home (${Math.round(ageMs / 60_000)} min): ${dialog.dialog_id}`);
      return 'asked';
    }
    if (!openOwnerQuestion) {
      log.error(`[program-watchdog] lane ${lane.ticketId} dialog owner question not asked: no owner-question producer is wired`);
      return 'none';
    }
    let result = null;
    try {
      // the one-line ask rides `args` — questionFor() above builds it beside the question text.
      result = await openOwnerQuestion(args);
    } catch (error) {
      // REPORT: the row was not written, so no receipt is written either and the next tick re-derives
      // the same level-triggered fact — never a dead tick, never a lost dialog.
      log.error(`[program-watchdog] lane ${lane.ticketId} dialog owner question failed:`, (error && error.message) || error);
      return 'none';
    }
    if (!result || result.ok !== true) {
      /* expected: a refused open (surface off, store unavailable) leaves no receipt, so the next tick retries */
      log.error(`[program-watchdog] lane ${lane.ticketId} dialog owner question refused: ${(result && result.code) || 'unknown'}`);
      return 'none';
    }
    // ORDER MATTERS: the receipt is written AFTER the question exists, so a store that cannot write
    // the receipt cannot lose the question — the worst case is one repeated question, never silence.
    await writeDialogOwnerReceipt({ lane, dialog, at, ageMs, reused: result.reused === true });
    log.info(`[program-watchdog] lane ${lane.ticketId} owner dialog open (${Math.round(ageMs / 60_000)} min): ${dialog.dialog_id}`);
    return 'asked';
  }

  /**
   * The durable receipt write, in ONE place for both the local and the forwarded raise: the receipt is
   * addressed to the LANE (the record is about ITS dialog), rides out like every ride fact (RIDE_HOLD_MS),
   * and can never wake anyone. A store that cannot write it is REPORTED by appendDialogOwnerReceipt.
   */
  async function writeDialogOwnerReceipt({ lane, dialog, at, ageMs, reused }) {
    await appendDialogOwnerReceipt({
      mutate: store,
      programId: lane.programId,
      sessionId: lane.ctmSessionId,
      payload: {
        kind: DIALOG_OWNER_ASKED_KIND,
        ticket_id: lane.ticketId,
        dialog_id: dialog.dialog_id,
        program_id: lane.programId,
        asked_at: toIso(at),
        age_ms: ageMs,
        reused: reused === true,
      },
      at: Number(at),
      log,
    });
  }

  return dialogOwnerStep;
}

/** Epoch ms → ISO string (now when the input is not a finite number). Shared with watchdog.js. */
function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The two nudge texts, VERBATIM. Generic by construction: they
 * name no machine, no session, no owner, no ticket — only the lane's own times and the gap it has been
 * silent for. PURE. Module scope so `createLaneCloseSteps` keeps its own-line budget.
 * @param {'interrupted'|'silent'} reason
 * @param {{silenceMs:number|null, sinceIso:string|null, atIso:string}} parts
 * @returns {string}
 */
function laneSilenceNudgeText(reason, { silenceMs, sinceIso, atIso }) {
  if (reason === 'interrupted') {
    // `sinceIso` is the episode start (the lane's last agent progress), not the restart instant, so the
    // sentence states it as such rather than as the restart time.
    return `A CTM restart cut your turn (last progress ${sinceIso || atIso}), and the model's answer `
      + 'was lost. Continue the task from where you left off. Re-check any worker or landing job you '
      + 'were waiting on first.';
  }
  return `No progress for ${Math.round(Number(silenceMs || 0) / 60_000)} min and nothing in flight `
    + '(no live worker, landing job or declared wait). Continue the task, or report your state with '
    + 'program_report.';
}

/**
 * The `lane.message` payload the nudge carries — the text plus the fields the EPISODE's
 * receipt query reads back (`source`/`ticket_id`) and the episode's own start (`since`, `silence_ms`).
 * PURE.
 * @returns {{text:string, source:string, reason:string, ticket_id:string, silence_ms:number|null, since:string|null}}
 */
function laneSilencePayload(lane, decision, silenceSinceMs, at) {
  const sinceIso = toMs(silenceSinceMs) === null ? null : toIso(silenceSinceMs);
  return {
    text: laneSilenceNudgeText(decision.reason, { silenceMs: decision.silenceMs, sinceIso, atIso: toIso(at) }),
    source: 'lane_silence',
    reason: decision.reason,
    ticket_id: lane.ticketId,
    silence_ms: decision.silenceMs === null ? null : decision.silenceMs,
    since: sinceIso,
  };
}

/**
 * The receipt FILE for one lane's ticket — one JSONL per
 * TICKET (not per lane row, not per tick), so every silent episode of the same unit of work reads back as
 * one trail. Everything outside `[A-Za-z0-9._-]` folds to `_` (the ticket id is an opaque board string and
 * must never be able to steer the path) and the name is capped so a pathological id cannot overflow a path
 * component. `CTM_LANE_SILENCE_RECEIPT_DIR` relocates the whole directory — the same escape hatch
 * lib/restart-ledger.js and lib/park-journal.js carry — and an empty value means `<dataDir>/logs/lane-silence`.
 * @returns {string|null} absolute path, or null when there is no ticket to name the file after
 */
function laneSilenceReceiptPath(lane) {
  const ticket = String((lane && lane.ticketId) || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  if (!ticket) return null;
  const override = String(strFlag('CTM_LANE_SILENCE_RECEIPT_DIR', '') || '').trim();
  return path.join(override || path.join(getDataDir(), 'logs', 'lane-silence'), `${ticket}.jsonl`);
}

/**
 * The newest decision receipt already on disk for this path, or null. One bounded tail read
 * (`readLastLifecycleLine`, ≤ 8 KiB) — never the whole file, and never a throw: an absent file, a partial
 * line or a torn read all answer "nothing recorded", which the caller treats as "this reason is new".
 * @returns {object|null}
 */
function readLaneSilenceDecision(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const last = readLastLifecycleLine(filePath);
  return last && typeof last === 'object' && !Array.isArray(last) ? last : null;
}

module.exports = {
  createLaneCloseSteps, createLaneSilenceStep, createLaneDialogOwnerStep,
  toMs, callSafely, toIso, laneSilenceNudgeText, laneSilencePayload,
  laneReadyCloseEnabled, // The switch itself, so a caller (or a test) can pin the rule it reads
  // The receipt path and the receipt read, so a caller (or a test) can pin exactly what is read
  // back, and so the next reader of these receipts does not have to re-derive the layout.
  laneSilenceReceiptPath, readLaneSilenceDecision,
};
