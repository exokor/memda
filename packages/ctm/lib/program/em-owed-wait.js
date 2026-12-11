'use strict';

// The ONE predicate that decides whether a lane's own newest
// report is a wait only its EM can clear.
//
// WHY THIS EXISTS. A program lane (TL session) reported `state:'waiting'` with
// `waiting_on:{kind:'external', url, check}` because it needed its EM to resume workers that only the EM
// may resume. CTM sent the EM nothing for 58 minutes: `lane.stage:waiting/*` is a `drop` in
// lib/program/delivery-class.js, so no row was written; the ledger's `em_wait` reason only fires for
// `waiting_on.kind === 'em'` (lib/program/progress-ledger.js#emWaitSince), so the 15-minute tick said
// `needs_em:false`; and the EM's Stop hook had no program-lane input at all. This module is the single
// reading all three surfaces share, so they can never disagree about which wait is the EM's.
//
// THE RULE. A LIVE lane has an EM-owed wait when its newest report is a `waiting` whose
// `waiting_on` is one of:
//
//   · `kind:'em'`        — the lane waits on a question it filed; only its EM answers it. (Any
//                          `question_id`.)
//   · `kind:'external'`  — nobody in CTM evaluates an external check (the ledger's own comment at
//                          lib/program/progress-ledger.js:303 says so), so chasing it is the EM's; the
//                          CTM deliberately counts it as EM-owed.
//   · `kind:'worker'`    — whose `ctm_session_id` names a worker whose recorded parent is NOT the lane's
//                          own session: CTM refuses resume/stop by anyone but the parent
//                          (`worker_not_owned`, lib/api/sessions/parts/01-functions.js:741-749), so a
//                          foreign worker is the EM's to move. An UNKNOWN worker (no row, no parent)
//                          counts as owed: CTM cannot prove the lane owns it, and the ownership check
//                          itself treats an unreadable row as "no ownership to prove".
//
// `landing_job`, `lane`, `timer`, `owner`, and a worker the lane DOES own are self-resolving or have their
// own surface, and are NOT EM-owed.
//
// A SECOND EM-owed fact rides the same predicate: a LIVE lane whose newest report is
// `state:'ready'` is owed the EM's REVIEW — kind `ready`, `since` = that report's own `at`, no
// `waiting_on`. It ends the moment the EM sends the lane a `lane.message`, the lane is
// ended, or a newer report supersedes it. `emOwedStageChange` returns null for it (the report's own
// `lane.stage:person/*` is already a push — no second row), and the ledger already names the same fact
// `ready_open`, so `progress-ledger.js` is untouched.
//
// THE `since`. The wait's `since` is the `at` of the EARLIEST report in the lane's current unbroken
// run of newest `waiting` reports whose `waiting_on` has the same `kind`. A report of another state, or
// of another kind, ends the run.
//
// THE SWITCH. `CTM_PROGRAM_EM_OWED_WAIT` is read as `!== '0'`: ON in source, never set by a plist
// or a `.env`. Off, every caller here returns null/false and the product is exactly today's behaviour.
//
// PURITY. `emOwedWait` / `emOwedWaitAddressed` / `emOwedStageChange` read only their arguments — every
// platform fact arrives as an injected reader — so they are unit-testable with no DB. The DB-backed
// readers live in `createEmOwedReaders` beside them, so the three surfaces (the report producer, the
// ledger, the Stop hook) share ONE implementation.

const { listLaneQuestions, QUESTION_SETTLE_STATES } = require('../storage/program-store');

/** The window: how long an EM-owed wait may sit before the LEDGER names it `em_owed_wait`. */
const EM_OWED_DUE_MS = 5 * 60e3;

/** The `waiting_on.kind` values the EM owns; every other kind is self-resolving. */
const EM_OWED_KINDS = Object.freeze(['em', 'external', 'worker']);

const WAITING_STATE = 'waiting';
// A lane whose newest report is `ready` and that the EM has not ended is EM-owed with this
// kind — a review the EM owes, aged from the ready report's own `at`. It is NOT one of EM_OWED_KINDS
// (`waiting_on` is null for it), and `emOwedStageChange` returns null for it because the report's own
// `lane.stage:person/*` is already a push (the ledger already names the fact `ready_open`).
const READY_STATE = 'ready';

/**
 * A stamp as epoch ms, or null. Accepts an epoch NUMBER or an ISO/parseable string — the ledger's clock
 * arrives as a number while a report's `at` arrives as an ISO string, and both must read here.
 * @param {unknown} value
 * @returns {number|null}
 */
function msOf(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The `waiting_on` object of one report row. Report rows mapped by lib/program/store-read.js#toReportRow
 * carry `waitingOn`; a computeLaneStage result (lib/program/stage.js) carries `waiting_on`. Read both so
 * one predicate serves the producer and the ledger. Never throws.
 * @param {object|null|undefined} report
 * @returns {object|null}
 */
function waitingOnOf(report) {
  if (!report || typeof report !== 'object') return null;
  const camel = report.waitingOn;
  if (camel && typeof camel === 'object') return camel;
  const snake = report.waiting_on;
  return snake && typeof snake === 'object' ? snake : null;
}

/** The `kind` half of a wait, or ''. */
function kindOf(wait) {
  return wait && typeof wait === 'object' ? String(wait.kind || '') : '';
}

/** The `waiting_on.kind` of a computeLaneStage result, or null when it is not a `waiting` stage. */
function stageWaitingKind(stage) {
  if (!stage || typeof stage !== 'object' || String(stage.stage || '') !== WAITING_STATE) return null;
  const kind = kindOf(waitingOnOf(stage));
  return kind || null;
}

/**
 * Is a `worker` wait's session owned by this lane? Owned iff the worker row exists AND its recorded
 * parent is the lane's own session — the SAME comparison the resume/stop paths make. An unreadable or
 * missing parent is NOT owned (CTM cannot prove it), which is exactly the ownership check's own
 * "an unreadable row leaves no ownership to prove" (lib/api/sessions/parts/01-functions.js:746-749).
 * @returns {boolean}
 */
function laneOwnsWorker(lane, wait, deps) {
  const workerId = wait ? wait.ctm_session_id : null;
  if (!workerId || typeof deps.workerParentOf !== 'function') return false;
  let parent = null;
  try {
    parent = deps.workerParentOf(String(workerId));
  } catch {
    // expected: an unreadable worker row proves no ownership — the wait stays the EM's
    return false;
  }
  return parent !== null && parent !== undefined && String(parent) === String((lane && lane.ctmSessionId) || '');
}

/** Is this newest wait one the EM owns? */
function isEmOwedKind(lane, wait, deps) {
  const kind = kindOf(wait);
  if (kind === 'em' || kind === 'external') return true;
  if (kind === 'worker') return !laneOwnsWorker(lane, wait, deps);
  return false;
}

/**
 * The `at` of the earliest report in the newest unbroken same-kind `waiting` run.
 * @param {Array<object>} reports newest-first
 * @param {string} kind
 * @param {object} newest the newest report (the run's head)
 * @returns {string|null}
 */
function waitSince(reports, kind, newest) {
  let since = newest && newest.at !== undefined && newest.at !== null ? String(newest.at) : null;
  for (const report of reports) {
    if (!report || String(report.state || '') !== WAITING_STATE) break;
    if (kindOf(waitingOnOf(report)) !== kind) break;
    if (report.at !== undefined && report.at !== null) since = String(report.at);
  }
  return since;
}

/**
 * The lane's EM-owed wait, or null. PURE. An ENDED lane is never
 * owed. The newest report decides: a `ready` report is the EM's review to give (kind `ready`,
 * `since` = that report's own `at`); a `waiting` report is owed only when `waiting_on` is a kind the EM
 * owns. Any other newest state ends the wait.
 * @param {object|null} lane S.getLane row (ticketId, ctmSessionId, ended)
 * @param {Array<object>} reports newest-first program_reports rows for the lane
 * @param {{workerParentOf?: (workerId:string) => string|null}} [deps]
 * @returns {{kind:string, since:string|null, waiting_on:object|null, summary:string}|null}
 */
function emOwedWait(lane, reports, deps = {}) {
  const list = Array.isArray(reports) ? reports : [];
  const newest = list.length ? list[0] : null;
  if (!newest) return null;
  // The EM has ended the lane — nothing it files is still owed to it.
  if (lane && typeof lane === 'object' && lane.ended) return null;
  const state = String(newest.state || '');
  const summary = newest.summary === undefined || newest.summary === null ? '' : String(newest.summary);
  if (state === READY_STATE) {
    // Kind `ready`, since = the ready report's own `at` (the moment the EM was asked to review).
    return {
      kind: 'ready',
      since: newest.at === undefined || newest.at === null ? null : String(newest.at),
      waiting_on: null,
      summary,
    };
  }
  if (state !== WAITING_STATE) return null;
  const wait = waitingOnOf(newest);
  if (!wait || !isEmOwedKind(lane, wait, deps || {})) return null;
  const kind = kindOf(wait);
  return {
    kind,
    since: waitSince(list, kind, newest),
    waiting_on: wait,
    summary,
  };
}

/**
 * Addressed when (a) an EM `lane.message` to the lane's session was created at/after `since`, or
 * (b) for `kind:'em'` the named question is settled. (A resumed foreign worker is NOT
 * implemented: `worker_sessions` stores no readable generation START time — only an ordinal `generation`
 * — so the fact cannot be proven; see the task report.) All readers injected. PURE.
 * @param {{ticketId?:string, ctmSessionId?:string}} lane
 * @param {{kind:string, since:string|null, waiting_on:object}} wait an emOwedWait result
 * @param {{laneMessageSince?:Function, questionSettled?:Function}} [deps]
 * @returns {boolean}
 */
function emOwedWaitAddressed(lane, wait, deps = {}) {
  if (!wait || typeof wait !== 'object') return false;
  const laneSessionId = String((lane && lane.ctmSessionId) || '');
  const sinceMs = msOf(wait.since);
  if (laneSessionId && sinceMs !== null && typeof deps.laneMessageSince === 'function'
    && deps.laneMessageSince(laneSessionId, sinceMs) === true) return true;
  if (kindOf(wait) === 'em' && typeof deps.questionSettled === 'function') {
    const questionId = wait.waiting_on && wait.waiting_on.question_id;
    if (questionId && deps.questionSettled(String(questionId)) === true) return true;
  }
  return false;
}

/**
 * ON in source; `CTM_PROGRAM_EM_OWED_WAIT=0` turns the whole feature off. `env` is injectable so a
 * test pins it per call and the raw read stays out of the call sites.
 * @param {object} [env]
 * @returns {boolean}
 */
function emOwedWaitEnabled(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  return String(source.CTM_PROGRAM_EM_OWED_WAIT ?? '') !== '0';
}

/**
 * The due test: has this wait sat at/over EM_OWED_DUE_MS? Returns the wait's own `since` (ISO) when it
 * has, else null — the same shape lib/program/progress-ledger.js#emWaitSince keeps, so the ladder branch
 * reads identically. PURE.
 * @param {{since?:string|null}|null|undefined} wait
 * @param {number} atMs the tick clock
 * @returns {string|null}
 */
function emOwedWaitSince(wait, atMs) {
  const sinceMs = msOf(wait && wait.since);
  const at = msOf(atMs);
  if (sinceMs === null || at === null) return null;
  if (at - sinceMs < EM_OWED_DUE_MS) return null;
  return new Date(sinceMs).toISOString();
}

/**
 * The producer helper: the EM-owed `lane.stage` change for a report, or null. Returned as
 * `{reason:'em_owed/<kind>', em_owed:{kind, since}}` so lib/program/events/parts/03-create-event.js
 * #onReport can prefer it over `stageChangeEvent` and spread `em_owed` into the payload. Null when the
 * switch is off, the report did not move to `waiting`, the wait is not EM-owed, or the previous stage
 * was a `waiting` of the SAME kind (a re-report of the same wait is not a new transition).
 *
 * `kind:'em'` returns null HERE: a report that files a question ALREADY pushes `lane.question`
 * (lib/api/programs/parts/02-handle-post.js#routeLaneQuestion, whose comment pins "no double wake"), so
 * pushing `em_owed/em` as well would wake the EM twice for one wait. `kind:'ready'` returns null too:
 * the ready report's own `lane.stage:person/*` is already a push, so a second `em_owed/ready`
 * row would double-wake. This helper therefore covers only `external` and a foreign `worker` — the two
 * kinds that had NO producer at all. `em` keeps its own surfaces: the `lane.question` push and the
 * ledger's existing `em_wait` reason.
 * @param {{before?:object|null, after?:object|null, lane?:object|null, reports?:Array<object>,
 *   workerParentOf?:Function, env?:object}} args
 * @returns {{reason:string, em_owed:{kind:string, since:string|null}}|null}
 */
function emOwedStageChange({ before = null, after = null, lane = null, reports = [], workerParentOf = null, env = process.env } = {}) {
  if (!emOwedWaitEnabled(env)) return null;
  if (!after || String(after.stage || '') !== WAITING_STATE) return null;
  const wait = emOwedWait(lane, reports, { workerParentOf });
  if (!wait) return null;
  if (wait.kind === 'em') return null; // no double wake — `lane.question` already pushed this wait
  if (wait.kind === 'ready') return null; // `lane.stage:person/*` already pushed the review ask
  const beforeKind = stageWaitingKind(before);
  if (beforeKind !== null && beforeKind === wait.kind) return null;
  return { reason: `em_owed/${wait.kind}`, em_owed: { kind: wait.kind, since: wait.since } };
}

/**
 * The DB-backed readers, shared by the ledger (`lib/program/watchdog-wiring-deps.js#laneFactsFor`) and
 * the Stop hook (`lib/program/em-wait-stop.js`). All read a core handle and NEVER throw.
 * @param {object} db an already-ensured core handle
 * @returns {{workerParentOf:Function, laneMessageSince:Function}}
 */
function createEmOwedReaders(db) {
  const handle = typeof db === 'function' ? db : () => db;
  return {
    /** The worker row's recorded parent, or null (unreadable / absent). */
    workerParentOf(workerId) {
      try {
        const row = handle().prepare('SELECT parent_ctm_session_id FROM worker_sessions WHERE ctm_session_id = ?').get(String(workerId));
        return row && row.parent_ctm_session_id !== undefined && row.parent_ctm_session_id !== null
          ? String(row.parent_ctm_session_id) : null;
      } catch {
        // expected: no worker_sessions table / unreadable row proves no ownership
        return null;
      }
    },
    /** Was a `lane.message` to this session written at/after `sinceMs`? */
    laneMessageSince(laneSessionId, sinceMs) {
      try {
        const row = handle().prepare(
          "SELECT 1 AS hit FROM program_events WHERE target_ctm_session_id = ? AND kind = 'lane.message' AND created_at_ms >= ? LIMIT 1",
        ).get(String(laneSessionId), Number(sinceMs));
        return Boolean(row);
      } catch {
        // expected: no program_events table yet — nothing was delivered
        return false;
      }
    },
  };
}

/**
 * The `em_owed` / `em_owed_addressed` fact for one lane, from a core handle. Returns null when there is
 * no EM-owed wait. `deps` overrides the DB-backed readers (a test injects its own).
 * @param {{db?:object, lane?:object, reports?:Array<object>, deps?:object}} args
 * @returns {{wait:object, addressed:boolean}|null}
 */
function emOwedWaitFact({ db = null, lane = null, reports = [], deps = {} } = {}) {
  const readers = db ? createEmOwedReaders(db) : {};
  const ticketId = String((lane && lane.ticketId) || '');
  let settledIds = null;
  if (ticketId) {
    try {
      settledIds = new Set(listLaneQuestions(handleOf(db), { ticketId })
        .filter((row) => row && QUESTION_SETTLE_STATES.includes(row.state))
        .map((row) => String(row.id)));
    } catch {
      // expected: no program_questions table yet — no question can be settled
      settledIds = null;
    }
  }
  const questionSettled = settledIds ? (questionId) => settledIds.has(String(questionId)) : null;
  const merged = {
    ...readers,
    ...(questionSettled ? { questionSettled } : {}),
    ...deps,
  };
  const wait = emOwedWait(lane, reports, merged);
  if (!wait) return null;
  return { wait, addressed: emOwedWaitAddressed(lane, wait, merged) };
}

/** `db` as a callable handle (a handle or a thunk), for the store readers. */
function handleOf(db) {
  return typeof db === 'function' ? db() : db;
}

module.exports = {
  emOwedWait,
  emOwedWaitAddressed,
  emOwedWaitFact,
  emOwedStageChange,
  emOwedWaitSince,
  emOwedWaitEnabled,
  createEmOwedReaders,
  EM_OWED_DUE_MS,
  EM_OWED_KINDS,
};
