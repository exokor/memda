'use strict';

// Lane close/reopen.
//
// WHY THIS MODULE CHANGED. `lane_end` used to PARK its session. A park
// leaves a placeholder in the session map, and a placeholder is listed, attachable and startable by
// fifteen legitimate revivers: an ended lane could be restarted many times after
// its end, most of them by the desktop client's focused terminal-bootstrap. The
// rule: close idle lanes actively; a closed session can be resumed later — so an ended lane's
// session is now CLOSED through the SAME owner close the × button uses
// (server/parts/39-handle-kill.js#closeSessionByOwner), reached through the injected `closeLaneRuntime`.
// A closed session is not in `S.sessions`, its startup task is retired, and its transcript plus
// `ctm_sessions` row stay — so Recent Sessions still lists it and `lane_resume` can relaunch the SAME
// id.
//
// The two readers here are PURE over their inputs and injected deps, the same discipline
// lib/program/lane-launch.js has: no store, no session map, no I/O. `closeLaneSession` never throws
// for a world-state outcome (remote / no session / already closed / deferred / failed / kept are all
// answers), and `isClosedProgramLane` fails safe (false) on an unreadable handle so the caller keeps
// its own behaviour rather than acting on a guess.
//
// No program code may kill, delete or destroy a session (enforced by the meta-test in
// tests/program-lane-close.test.js): every close goes through the injected `closeLaneRuntime`.
//
// This module also owns the doors' close/reopen GLUE (extracted so
// lib/program/program-ops.js and lib/api/programs/parts/02-handle-post.js stay inside the file-size
// cap): `recordLaneCloseOutcome` — the one write of `ended_json.close`, plus the conditional
// twin `recordLaneCloseOutcomeIfChanged` (the follow-through rewrites the verdict only when it
// changed) — and the reopen pair `relaunchClosedLane` (the relaunch verdict) /
// `clearLaneEndedRecord` (the un-end write), plus `laneRuntimeDeps`, the single reader of the runtime
// pair off a deps table.

const { safeJsonParse } = require('./store-read');
// The suggestion-override ledger row the un-end writes. Load-time only — this
// module still performs no I/O of its own.
const { recordLaneOverride } = require('./lane-create');
// `ADOPTED_SOURCE` is the ONE spelling of "this
// lane's session existed before the program did" (lib/program/lane-model.js stamps it at creation).
const { ADOPTED_SOURCE } = require('./lane-model');
// The lane OUTCOME LEDGER writer.
// `recordLaneCloseOutcome` is one of the three end writers, so it records the row too — through
// the same module program-ops.js uses, and ONLY when its caller hands it a handle (deps.db/getDb): this
// module keeps its "no store, no I/O" discipline for every existing caller.
const { recordLaneOutcome } = require('./lane-outcome');
// The ONE spelling of the rendered brief's first line, and the relaunch prompt built over it — so a
// relaunched lane's first turn is the needle lib/program/lane-brief-ack.js already matches.
const { LANE_BRIEF_HEADER_LINE, laneResumePrompt } = require('./lane-launch');

// The retire label `closeSessionByOwner` passes to
// `getHeadless._retireStartupTaskForUserClose` (where the ordinary × passes 'kill').
const LANE_CLOSE_REASON = 'program_lane_end';
const LANE_CLOSE_GRACE_MS = 10 * 60_000; // How old an ended lane's close becomes eligible
const LANE_CLOSE_RETRY_MS = 10 * 60_000; // The anti-flap retry interval for one lane
const LANE_CLOSE_MAX_PER_TICK = 2; // At most this many automatic closes per watchdog tick
const LANE_IDLE_NUDGE_MS = 45 * 60_000; // The idle_done nudge threshold
const LANE_KEEP_MAX_MS = 60 * 60_000; // How long keep_session:true holds — the promised hour
const LANE_READY_NUDGE_MS = 15 * 60_000; // The lane_ready_open nudge threshold
// How long a lane that reported `ready` — with
// nothing pending — waits for its EM before CTM ends it itself (`readyCloseStep`). Only the END is
// automatic: the session is then closed by the ordinary follow-through close, and
// `program_lane_resume` reopens it with its history.
const LANE_READY_CLOSE_MS = 30 * 60_000;
const LANE_CLOSE_DRAFT_MAX_CHARS = 2000; // How much of a stale draft is copied into ended_json
// The RELEASE verb's closed set. A release
// is `ended_json.release = {at, by:'em'|'owner'|'ctm', cause}` and it means ONE thing everywhere it is
// read — "this lane no longer owns its session". Frozen, and exported, so no caller writes a new cause
// as a bare string and no reader compares against an invented one.
const RELEASE_CAUSES = Object.freeze([
  'adopted_end',       // An EM ended an ADOPTED lane — the owner's own conversation keeps running
  'lane_release',      // `releaseLane`, the EM's explicit "out of the program"
  'owner_resume',      // The owner explicitly resumed the session after the end
  'owner_input',       // The owner typed into it after the end
  'backfill_adopted',  // CTM's one-time pass over the ended adopted lanes already on disk
]);

/** The ended record of a lane object (`ended`, store-read's camelCase rows) or a raw row (`ended_json`). */
function endedOf(lane) {
  if (lane.ended && typeof lane.ended === 'object') return lane.ended;
  const raw = lane.ended_json === undefined ? lane.ended : lane.ended_json;
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'object') return raw;
  return safeJsonParse(raw);
}

/**
 * Does this lane still OWN its session? FALSE only for a lane that is ended AND released —
 * `ended_json.release` is a non-null object. That is the ONE predicate every closer asks before it
 * touches a session, and it is what makes "release" a verb rather than a comment.
 *
 * Fail-safe direction: an absent, empty or unreadable ended record is an OPEN lane and OWNS its session.
 * A release is only ever read from a record that states one — this predicate never invents a released
 * lane, so a lane nobody released is never silently exempted from the follow-through.
 *
 * The lane's binding (`program_lanes.ctm_session_id`) is NOT touched by a release: the
 * row keeps naming the session so reports, waiters and the board can still read the history.
 *
 * PURE: no store, no clock, no I/O. Accepts a lane object with `ended` or a raw `program_lanes` row
 * with `ended_json` (the two shapes the callers in this tree hold).
 * @param {{ended?:object|null, ended_json?:string|object|null}|null|undefined} lane
 * @returns {boolean}
 */
function laneOwnsSession(lane) {
  if (!lane || typeof lane !== 'object') return true;
  const ended = endedOf(lane);
  if (!ended || typeof ended !== 'object') return true;
  return !(ended.release && typeof ended.release === 'object');
}

/**
 * Is this lane an ADOPTED one — a session the owner was already running when it joined the
 * program? The mark is `model_choice.source === 'adopted'` (lib/program/lane-model.js:98). PURE: accepts
 * the parsed `modelChoice` object (store-read rows) or the raw `model_choice_json` / `model_choice`
 * column, and answers false for anything it cannot read — an unreadable choice is never a licence to skip
 * a close (a lane is adopted only when the record says so).
 * @param {object|null|undefined} lane
 * @returns {boolean}
 */
function isAdoptedLane(lane) {
  if (!lane || typeof lane !== 'object') return false;
  let choice = lane.modelChoice && typeof lane.modelChoice === 'object' ? lane.modelChoice : null;
  if (!choice) {
    const raw = lane.model_choice_json !== undefined ? lane.model_choice_json : lane.model_choice;
    choice = typeof raw === 'string' ? safeJsonParse(raw) : (raw && typeof raw === 'object' ? raw : null);
  }
  return !!choice && String(choice.source == null ? '' : choice.source) === ADOPTED_SOURCE;
}

/**
 * The close gate — PURE, and it blocks only on what a close would DESTROY.
 *
 *   · `running`          a live turn, a pending approval or question, or queued input;
 *   · `draft-recent`     composer text typed within LANE_CLOSE_GRACE_MS (an OLDER draft is a stale
 *                        program delivery — its text is copied to `ended_json.close.draft`
 *                        and the close proceeds);
 *   · `background-shell` a running background shell (closing would kill a gate or job the lane started).
 *
 * Deliberately NOT blockers: active-tab, MRU, the idle threshold, visibility grace, CPU — and a lifecycle
 * PIN. Lanes are not pinnable any more, a pin left over
 * from before it is the owner pinning a row the program owns, and a pin that deferred a close would
 * make every EM end permanently `deferred`. The failure this guards: an EM could be told every one
 * of its lanes was "protected because they're pinned" — the tree renders lanes inside the
 * EM's PINNED section, and no lane row was pinned at all. The EM's end is the decision, like the ×.
 *
 * @param {object} view `recordLifecycle._sessionLifecycleView(session)` plus `lastUserInputAt`
 * @param {number} now epoch ms
 * @returns {string[]} a subset of ['running','draft-recent','background-shell'] — never 'pinned'
 */
function laneCloseBlockers(view, now) {
  const blockers = [];
  const v = view && typeof view === 'object' ? view : {};
  const liveStatus = String(v.liveStatus == null ? '' : v.liveStatus);
  const running = liveStatus === 'running' || liveStatus === 'generating' || liveStatus === 'working';
  if (running || v.hasPendingApproval === true || v.hasPendingInput === true || Number(v.queueDepth) > 0) {
    blockers.push('running');
  }
  // `v.pinned` is deliberately NOT read here — see this block's header.
  const composerDraft = String(v.composerDraft == null ? '' : v.composerDraft);
  if (composerDraft === 'text' && Number(v.lastUserInputAt) > Number(now) - LANE_CLOSE_GRACE_MS) {
    blockers.push('draft-recent');
  }
  if (v.hasBackgroundShell === true) blockers.push('background-shell');
  return blockers;
}

/**
 * Close ONE lane's session with the owner's own close. Never throws for a world-state outcome.
 *
 * State mapping:
 *   machineId non-empty        -> {state:'remote'}      (local lanes only)
 *   no ctmSessionId            -> {state:'no_session'}
 *   no closeLaneRuntime wired  -> {state:'failed', code:'close_unavailable'}
 *   runtime 'absent'           -> {state:'already_closed'}
 *   runtime 'released'         -> {state:'released'} (the fresh row says this lane no longer owns
 *                                 the session — the closer refused, so nothing was closed)
 *   runtime 'reclaimed'        -> {state:'reclaimed', cause} (the owner resumed or typed into
 *                                 the session after the end — the closer refused, nothing was closed)
 *   runtime 'closed'           -> {state:'closed'} (+ `draft` when the runtime copied a stale one)
 *   runtime 'deferred'         -> {state:'deferred', blockers}
 *   any other answer / a throw -> {state:'failed', code} (a throw reports 'close_threw' via console.warn)
 *
 * @param {{ctmSessionId:string|null, machineId:string|null, ticketId?:string, synthetic?:boolean}} lane
 *   `synthetic:true` (watchdog.js#unboundTlMembers) names no `program_lanes` row, so its `ticketId` is
 *   never forwarded to the closer (its fresh read would find no row and wrongly answer 'released').
 * @param {{ closeLaneRuntime?:(id:string, opts:{now:number, ticketId:string})=>Promise<{state:'closed'|'absent'|'deferred'|'released', blockers?:string[], draft?:string}> }} deps
 * @param {{ mode:'manual'|'auto', now?:number }} [opts] `mode` is RECORDED only — both modes use the
 *   same gate (the EM's end is the decision, like a click)
 * @returns {Promise<{state:'closed'|'already_closed'|'deferred'|'released'|'reclaimed'|'remote'|'no_session'|'failed',
 *                    blockers?:string[], code?:string, draft?:string, cause?:string|null}>}
 */
async function closeLaneSession(lane, deps = {}, opts = {}) {
  const machineId = lane && lane.machineId != null ? String(lane.machineId).trim() : '';
  const sessionId = lane && lane.ctmSessionId != null ? String(lane.ctmSessionId).trim() : '';
  if (machineId) return { state: 'remote' }; // local lanes only
  if (!sessionId) return { state: 'no_session' };
  const closeLaneRuntime = typeof deps.closeLaneRuntime === 'function' ? deps.closeLaneRuntime : null;
  // No runtime closer configured: the lane stays open and the caller is told exactly why. A missing
  // closer is a wiring gap, never an invitation to close the session another way.
  if (!closeLaneRuntime) return { state: 'failed', code: 'close_unavailable' };
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  // The lane's ticket rides along so the closer can re-read the ROW at close time instead of
  // trusting the lane object the caller read up to a tick ago (the tick list is up to 60 s stale). A lane
  // that names NO ticket adds no key at all — the closer's own `ticketId = ''` default is the same
  // "no fresh read" answer, and every earlier caller's opts object stays byte-identical.
  //
  // REGRESSION GUARD (lead review): a SYNTHETIC lane (`{ticketId:'member:<session>', synthetic:true}`,
  // built by lib/program/watchdog.js#unboundTlMembers for a TL member bound to no `program_lanes` row)
  // must NOT forward its ticket. The closer's fresh row read would find no row and answer
  // `{state:'released'}` — permanently un-closing every orphan TL member. A synthetic lane is the
  // watchdog's own, not a row's; its ticket is a synthetic `member:<session>` spelling, never a real key.
  const synthetic = !!(lane && lane.synthetic === true);
  const ticketId = !synthetic && lane && lane.ticketId != null ? String(lane.ticketId).trim() : '';
  // The lane's END rides along too — the closer asks the session's own stamps
  // whether the OWNER took the session back after that moment and, when they did, refuses to close it.
  // A SYNTHETIC lane carries it as well (it has a session and an `ended.at`; only its ticket is
  // row-bound and skipped above). A lane whose `ended.at` cannot be measured forwards no key, so the
  // closer's own "no end to compare against" default is the same answer as every earlier caller's.
  const laneEndedAt = endedAtMs(lane && lane.ended ? lane.ended.at : null);
  const runtimeOpts = { now, ...(ticketId ? { ticketId } : {}), ...(laneEndedAt === null ? {} : { endedAtMs: laneEndedAt }) };
  let result = null;
  try {
    result = await closeLaneRuntime(sessionId, runtimeOpts);
  } catch (error) {
    // REPORT: a closer that throws is a failed close, never a thrown program op — the end still stands.
    console.warn(`[program/lane-close] closeLaneRuntime(${sessionId}) threw:`, (error && error.message) || error);
    return { state: 'failed', code: 'close_threw' };
  }
  const state = result && result.state ? String(result.state) : '';
  if (state === 'absent') return { state: 'already_closed' };
  // The closer re-read the row and answered "this lane does not own the session any more" — an
  // ANSWER, not a failure, and never a close.
  if (state === 'released') return { state: 'released' };
  // The closer read the session's own stamps and answered "the OWNER took this session back
  // after the lane ended" — an ANSWER, never a close. The caller writes the release verb.
  if (state === 'reclaimed') return { state: 'reclaimed', cause: result.cause == null ? null : String(result.cause) };
  if (state === 'deferred') {
    return { state: 'deferred', blockers: Array.isArray(result.blockers) ? result.blockers : [] };
  }
  if (state === 'closed') {
    const draft = result.draft == null ? '' : String(result.draft);
    return draft ? { state: 'closed', draft } : { state: 'closed' };
  }
  // A closer that answers nothing at all is a failure, never a silent success.
  return { state: 'failed', code: state || 'close_failed' };
}

/** Epoch ms for an ISO string / Date / number, or null. Never throws, never guesses. */
function endedAtMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Did the OWNER take this session back AFTER the lane ended? The two stamps are
 * written where the owner acts — `session._ownerReclaimAt` in the resume doors
 * (server/parts/34-api-resume.js) and `session._ownerInputAt` in the client-socket input path
 * (lib/terminal-input-prepared.js) — and this predicate is the one reader of both.
 *
 * `'owner_resume'` WINS over `'owner_input'` when both are later than the end: the resume is the
 * deliberate act, the keystroke may be its first character echoed. A stamp that is absent, non-finite,
 * or `<= endedAtMs` is ignored — a keystroke BEFORE the end (the lane's own prompt, the EM's delivery)
 * is not a reclaim, and neither is a stamp the closer cannot measure. PURE: no clock, no store, no I/O.
 *
 * The incident this fixes: an ended lane's session was resumed by the owner and closed by the
 * watchdog moments later, losing the owner's prompt.
 * @param {{_ownerReclaimAt?:number, _ownerInputAt?:number}|null|undefined} session
 * @param {number} endedAtMs epoch ms of the lane's end; a non-finite value reclaims nothing
 * @returns {'owner_resume'|'owner_input'|null}
 */
function ownerReclaimCause(session, endedAtMs) {
  // A STRICT finite number: `Number(null)` and `Number('')` are 0, and a caller that names no end
  // (`null`) must never be read as "ended at the epoch", which would reclaim every session on earth.
  if (typeof endedAtMs !== 'number' || !Number.isFinite(endedAtMs)) return null;
  const s = session && typeof session === 'object' ? session : null;
  if (!s) return null;
  const stamp = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const resume = stamp(s._ownerReclaimAt);
  const input = stamp(s._ownerInputAt);
  if (resume !== null && resume > endedAtMs) return 'owner_resume';
  if (input !== null && input > endedAtMs) return 'owner_input';
  return null;
}

/**
 * Is this runtime session an ended program lane that must stay closed? (the drift relaunch guard.)
 *
 * True iff a `program_lanes` row names the session with a non-null `ended_json`, the row is LOCAL
 * (empty `machine_id`), and the lane is not inside its KEEP WINDOW: `keep_session !== true`,
 * OR the end is already `LANE_KEEP_MAX_MS` old. That is the hour `memda_program_lane_end`'s own tool
 * text promises ("only when you will message that lane again within the hour"), so a kept lane is the
 * SA's for exactly that hour and no longer — after it the lane is an ordinary ended lane again and the
 * follow-through close owns it. A kept record whose `at` cannot be read cannot measure a window
 * and is treated as closed (the safe answer: the lane is ended, and `lane_resume` reopens it).
 * @param {object|null} db an already-open core handle (any object with .prepare)
 * @param {string} sessionId
 * @param {number} [now] epoch ms; the caller's clock (the drift pass's, a test's), default `Date.now()`
 * @returns {boolean}
 */
function isClosedProgramLane(db, sessionId, now = Date.now()) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id || !db || typeof db.prepare !== 'function') return false;
  let row = null;
  try {
    row = db.prepare('SELECT ended_json, machine_id FROM program_lanes WHERE ctm_session_id = ? AND ended_json IS NOT NULL').get(id);
  } catch (error) {
    // REPORT: a database with no program_lanes table (or an unreadable one) cannot vouch for the lane,
    // so the caller keeps its own behaviour — never a throw into the drift loop, never a guess.
    console.warn('[program/lane-close] isClosedProgramLane read failed:', (error && error.message) || error);
    return false;
  }
  if (!row) return false;
  const machineId = row.machine_id == null ? '' : String(row.machine_id).trim();
  if (machineId) return false; // A remote lane is not closed from here
  const ended = safeJsonParse(row.ended_json);
  // A RELEASED row is not a closed lane. The drift relaunch guard (the reader of this
  // predicate) must let a released lane's session be launched — the program stopped managing it, so its
  // session is an ordinary one again.
  if (!laneOwnsSession({ ended })) return false;
  if (!ended || ended.keep_session !== true) return true;
  const endedAt = endedAtMs(ended.at);
  if (endedAt === null) return true;
  const clock = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return clock - endedAt >= LANE_KEEP_MAX_MS; // The hour is up — the lane is closed again
}

/**
 * Record the close's verdict on the lane's ended record — `ended_json.close = {state, at,
 * blockers?, draft?}` — through the caller's OWN mutation op (never a second writer, never a second
 * table). The end itself already stands ("lane_end never fails because of the close"); this is
 * the note the watchdog's follow-through and the EM read.
 *
 * Callers pass the mutate op rather than a deps bundle so this module keeps needing no store: the op
 * is the same `programLaneUpdate` laneEnd uses.
 *
 * This is one of the three end writers, so it also records the lane's OUTCOME
 * row — but only when the caller hands it a handle (`deps.db` or `deps.getDb`), because the store-free
 * callers (the watchdog's follow-through, and every test that exercises the close alone) must not be
 * forced to hold one. The ledger write can never fail the close (the rule extended to the ledger): a
 * refused write is reported and swallowed.
 *
 * @param {(op:string, args:object)=>Promise<unknown>} mutate
 * @param {{ticketId:string}} lane
 * @param {object} ended the ended record already written (its `at` is the close's timestamp)
 * @param {{state:string, blockers?:string[], draft?:string}} session
 * @param {string} nowIso
 * @param {{db?:object, getDb?:Function, [key:string]:unknown}} [deps] the caller's own bundle, when it
 *   holds a core handle (lib/program/program-ops.js#laneEnd passes its own)
 * @returns {Promise<void>}
 */
async function recordLaneCloseOutcome(mutate, lane, ended, session, nowIso, deps = null) {
  const close = { state: session.state, at: nowIso };
  // every real close is recorded, and a `closed` verdict carries a COUNT. `count > 1` is a
  // lane whose session someone keeps reopening — a fact a single boolean close left
  // behind nowhere. The count is derived from the verdict already on the record (`ended.close`),
  // so it needs no second reader: a previous `closed` counts as at least 1, and any other state
  // (deferred, kept, …) restarts the count, because a close after a deferral is a new close.
  if (String(session.state == null ? '' : session.state) === 'closed') {
    const prev = ended && ended.close && typeof ended.close === 'object' ? ended.close : null;
    close.count = (prev && String(prev.state) === 'closed' ? (Number(prev.count) || 1) : 0) + 1;
  }
  if (session.blockers) close.blockers = session.blockers;
  if (session.draft) close.draft = session.draft;
  const record = JSON.stringify({ ...ended, close });
  await mutate('programLaneUpdate', {
    ticketId: lane.ticketId,
    endedJson: record,
    updatedAt: nowIso,
  });
  // The ledger row, from the record this call just wrote — exactly one row per lane
  // (`recordLaneOutcome` upserts on `ticket_id`). A handle-less caller writes no row (still true).
  if (deps && (deps.db || typeof deps.getDb === 'function')) {
    const written = await recordLaneOutcome(lane.ticketId, deps);
    // REPORT: the close already stands; a ledger write that refused is logged, never thrown.
    if (!written.ok) console.warn(`[program/lane-close] lane outcome row not written for ${lane.ticketId}: ${written.code}`);
  }
}

/** Two blocker lists are the same when they carry the same words in the same order. */
function sameBlockers(left, right) {
  const a = Array.isArray(left) ? left.map(String) : [];
  const b = Array.isArray(right) ? right.map(String) : [];
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/**
 * Would recording this verdict CHANGE anything on the lane's ended record? The follow-through
 * asks this every 60 s for every ended lane, so an unconditional write would rewrite the same
 * JSON forever for a lane that stays `deferred` with the same blockers — a write storm with no reader.
 *
 * The verdict is "the same" when the recorded `ended_json.close.state` equals this one AND the blocker
 * set is unchanged (order included: the gate builds the list in a fixed order, so reordering it is not a
 * new fact either, but a set comparison here would only hide a real second blocker). A lane with no
 * recorded `close` at all has changed — that is the first verdict.
 *
 * A `closed` verdict is ALWAYS a change. A close that happened is never "the same as last
 * time" — the count on the record (see `recordLaneCloseOutcome`) is the evidence, and skipping the write
 * for an unchanged `closed` is exactly how a repeated close used to leave no trace.
 *
 * PURE over its two arguments; no store, no clock.
 * @param {object|null} ended the lane's ended record (`lane.ended`)
 * @param {{state?:string, blockers?:string[]}} session the verdict to record
 * @returns {boolean} true when the write should happen
 */
function laneCloseOutcomeChanged(ended, session) {
  const next = session && typeof session === 'object' ? session : {};
  if (String(next.state == null ? '' : next.state) === 'closed') return true;
  const recorded = ended && ended.close && typeof ended.close === 'object' ? ended.close : null;
  if (!recorded) return true;
  if (String(recorded.state == null ? '' : recorded.state) !== String(next.state == null ? '' : next.state)) return true;
  return !sameBlockers(recorded.blockers, next.blockers);
}

/**
 * `recordLaneCloseOutcome`, but ONLY when the verdict actually changed (the follow-through's
 * writer — `lane_end` keeps the unconditional one: its record is new by construction). Same op, same
 * field, same JSON shape; the difference is that a lane whose outcome is unchanged is not written at all.
 * @param {(op:string, args:object)=>Promise<unknown>} mutate
 * @param {{ticketId:string}} lane
 * @param {object} ended the ended record as READ this tick (its `close`, if any, is the previous verdict)
 * @param {{state:string, blockers?:string[], draft?:string}} session
 * @param {string} nowIso
 * @param {{db?:object, getDb?:Function, [key:string]:unknown}} [deps] forwarded unchanged (a
 *   caller that holds a core handle also gets the lane's OUTCOME row refreshed; one that does not
 *   writes no ledger row, exactly as before)
 * @returns {Promise<boolean>} true when the record was rewritten
 */
async function recordLaneCloseOutcomeIfChanged(mutate, lane, ended, session, nowIso, deps = null) {
  if (!laneCloseOutcomeChanged(ended, session)) return false;
  await recordLaneCloseOutcome(mutate, lane, ended, session, nowIso, deps);
  return true;
}

/**
 * Read the lane runtime pair off a deps table. ONE definition for the two wiring
 * sites (lib/api/programs/parts/03-register.js's `S._deps` and …/02-handle-post.js#programOpsDeps), so
 * a third spelling of "is it a function" cannot appear and the pass-through costs one line each.
 *
 * Every other dep is passed through as given; an absent or non-function value is null, which the ops
 * report as `close_unavailable` / `resume_launch_failed` (a wiring gap, never a guess).
 *
 * `watchBriefDelivery` / `laneBriefFirstLine` / `briefAckTimeoutMs` are the RELAUNCH's own deps: the
 * same delivery watch the lane launch already carries (server/init/14.js's programs configure) plus an
 * optional reader for the stored brief's first line. They are forwarded so `relaunchClosedLane` can
 * re-arm the watch on the restarted process (see `armRelaunchedLaneBrief`); a caller that wires none
 * still relaunches, it just cannot re-arm the check. `mutate` is deliberately NOT read here — the ops
 * tables that spread this already carry their own owner mutation and must keep it.
 * @param {object|null|undefined} source the deps table
 * @returns {{closeLaneRuntime:Function|null, resumeLaneRuntime:Function|null, resumeEmRuntime:Function|null,
 *   watchBriefDelivery:Function|null, laneBriefFirstLine:Function|null, briefAckTimeoutMs:number|undefined}}
 */
function laneRuntimeDeps(source) {
  const deps = source && typeof source === 'object' ? source : {};
  return {
    closeLaneRuntime: typeof deps.closeLaneRuntime === 'function' ? deps.closeLaneRuntime : null,
    resumeLaneRuntime: typeof deps.resumeLaneRuntime === 'function' ? deps.resumeLaneRuntime : null,
    // The program EM's relaunch,
    // published by server/init/14.js beside the lane pair above, read by programOpsDeps() and handed
    // to lib/program/program-ops.js#emResume. Absent → that door refuses `em_resume_unwired`, a
    // wiring gap it reports rather than a silent no-op.
    resumeEmRuntime: typeof deps.resumeEmRuntime === 'function' ? deps.resumeEmRuntime : null,
    watchBriefDelivery: typeof deps.watchBriefDelivery === 'function' ? deps.watchBriefDelivery : null,
    laneBriefFirstLine: typeof deps.laneBriefFirstLine === 'function' ? deps.laneBriefFirstLine : null,
    briefAckTimeoutMs: deps.briefAckTimeoutMs,
  };
}

/**
 * The FIRST LINE of the lane's brief — the needle a relaunch prompt opens with.
 *
 * `deps.laneBriefFirstLine(lane)` is the reader (a caller that can reach the stored brief text wires it);
 * a reader that is absent, answers nothing, or throws falls back to the rendered brief's own header line,
 * which is what an ordinary lane brief opens with. Never throws.
 * @param {object} lane
 * @param {{laneBriefFirstLine?:Function}} deps
 * @returns {string}
 */
function laneBriefFirstLineOf(lane, deps = {}) {
  if (typeof deps.laneBriefFirstLine === 'function') {
    try {
      const line = String(deps.laneBriefFirstLine(lane) || '').trim();
      if (line) return line;
    } catch (error) {
      // REPORT: an unreadable brief text costs the prompt its exact first line, never the relaunch.
      console.warn('[lane-close] lane brief first line unreadable; using the rendered header:', (error && error.message) || error);
    }
  }
  return LANE_BRIEF_HEADER_LINE;
}

/**
 * Announce a RELAUNCH on the lane row and start the delivery watch over it.
 *
 * A relaunch is a NEW launch: the row is rewritten `{state:'pending', at, launched_at, epoch,
 * session_id}`, so lib/program/lane-launch-failure.js measures the report window from THIS launch rather
 * than the process it replaced, and the delivery watch (lib/program/lane-brief-ack.js) is armed over the
 * new session so the lane reads `delivered`/`unconfirmed` for the turn the relaunch produces. The SAME
 * helper serves both relaunch paths, so they cannot drift.
 *
 * The prompt is built HERE (one `laneResumePrompt(...)` per relaunch, so the row's `at`, the argv operand
 * and the watch's `startedAt` can never disagree) and delivered by one of two doors:
 *   * `promptDelivery:'argv'` (the closed-lane relaunch) — the caller already handed the same string to
 *     the runtime, which lands it on the restarted process's argv.
 *   * `promptDelivery:'submit'` (the stranded-lead relaunch) — the restore path rebuilds the provider's
 *     own resume argv and carries no prompt, so the prompt is TYPED into the restarted session through
 *     the idle-only submission door the survival step and lib/program/park.js already use. Without it the
 *     restarted lead sits at an empty composer and the lane never files the report that clears its
 *     launch failure.
 *
 * Never throws: a refused write, an unwired watch or an undelivered prompt is REPORTED in the result
 * (`write_error` / `watch_error` / `prompt_error`), never left silent and never allowed to fail a
 * relaunch that already started.
 *
 * @param {{lane:object, atMs:number, epoch?:string, promptDelivery?:'argv'|'submit', prompt?:string,
 *   deps?:object}} input `prompt` is the caller's ALREADY-built string (the closed-lane relaunch hands the
 *   runtime the same one), so one relaunch never builds two prompts that could disagree.
 * @returns {Promise<{armed:boolean, first_line:string, at:string, prompt:string, prompt_delivery:string,
 *   write_error?:string, watch_error?:string, prompt_error?:string}>}
 */
async function armRelaunchedLaneBrief({ lane, atMs, epoch = 'resume', promptDelivery = 'argv', prompt: promptOverride = '', deps = {} } = {}) {
  const l = lane || {};
  const ticketId = String(l.ticketId == null ? '' : l.ticketId).trim();
  const sessionId = String(l.ctmSessionId == null ? '' : l.ctmSessionId).trim();
  const atMsValue = Number.isFinite(Number(atMs)) ? Number(atMs) : Date.now();
  const at = new Date(atMsValue).toISOString();
  const built = String(promptOverride || '');
  // The needle is the prompt's OWN first line — `laneResumePrompt` opens with the brief's first line, so
  // a caller that already built the prompt (and read the stored brief for it) never makes us read it
  // twice and the two can never disagree.
  const firstLine = built ? String(built.split('\n')[0]) : laneBriefFirstLineOf(l, deps);
  const prompt = built || laneResumePrompt({ ticketId, briefFirstLine: firstLine, relaunchedAt: at });
  let promptError = '';
  if (promptDelivery === 'submit') {
    if (!ticketId || !sessionId || typeof deps.submitPrompt !== 'function') {
      promptError = 'deps.submitPrompt is not wired';
    } else {
      try {
        const verdict = await deps.submitPrompt({ sessionId, text: prompt, clientMessageId: `lane-resume-${ticketId}-${atMsValue}` });
        // A submission seam ANSWERS as well as throws: `false` is "there is no wire at all" (the
        // watchdog's own seam resolves false when S.remoteSessionsApi is absent) and the remote door
        // resolves its own `{ok:false, reason}` when the write or the Enter was refused. Either one is a
        // prompt that did NOT reach the restarted lead — reporting it is the whole point, since the
        // relaunch that silently wakes nobody is the failure this arm exists to make visible.
        if (verdict === false) {
          promptError = 'the prompt was not delivered';
        } else if (verdict && typeof verdict === 'object' && verdict.ok === false) {
          promptError = String(verdict.reason || verdict.error || 'the prompt was refused');
        }
      } catch (error) {
        // REPORT: named in the result; the relaunch itself already started and the watch still runs.
        promptError = String((error && error.message) || error);
      }
    }
  }
  let writeError = '';
  if (!ticketId || typeof deps.mutate !== 'function') {
    writeError = 'deps.mutate is not wired';
  } else {
    try {
      await deps.mutate('programLaneUpdate', {
        ticketId,
        briefJson: JSON.stringify({ state: 'pending', at, launched_at: at, epoch, session_id: sessionId || null }),
      });
    } catch (error) {
      // REPORT: named in the result; the relaunch itself already started.
      writeError = String((error && error.message) || error);
    }
  }
  let watchError = '';
  if (!ticketId || !sessionId || typeof deps.watchBriefDelivery !== 'function') {
    watchError = 'deps.watchBriefDelivery is not wired';
  } else {
    try {
      const watching = deps.watchBriefDelivery({
        sessionId, ticketId, firstLine, startedAt: atMsValue,
        launchedAt: atMsValue, epoch, timeoutMs: deps.briefAckTimeoutMs,
      });
      if (watching && typeof watching.catch === 'function') {
        // REPORT: nothing awaits the watch, so its rejection is logged here rather than becoming an
        // unhandled rejection.
        watching.catch((error) => console.warn('[lane-close] relaunch brief watch failed:', (error && error.message) || error));
      }
    } catch (error) {
      // REPORT: named in the result; the relaunch itself already started.
      watchError = String((error && error.message) || error);
    }
  }
  return {
    armed: !writeError, first_line: firstLine, at, prompt, prompt_delivery: promptDelivery,
    ...(writeError ? { write_error: writeError } : {}),
    ...(watchError ? { watch_error: watchError } : {}),
    ...(promptError ? { prompt_error: promptError } : {}),
  };
}

/**
 * Relaunch a CLOSED lane under its own id (the door's side of the conversation).
 *
 * The runtime (server/parts/34-api-resume.js#resumeLaneRuntime, wired at server/init/14.js) resolves the
 * provider's resume command for the lane's transcript, builds the lane argv and creates the session;
 * this function decides WHAT to ask for — the lane row's harness and model choice — and normalizes the
 * answer. It never throws and never invents a success: a missing runtime, a refusal or a malformed
 * answer is a typed `{ok:false}` the caller turns into its refusal.
 *
 * A relaunch also WAKES the restarted process: it is handed `laneResumePrompt(...)` on its argv and,
 * once the launch is accepted, the lane row is re-stamped for this launch and the delivery watch armed
 * over the new session (see `armRelaunchedLaneBrief`). The launch is never failed by either step.
 *
 * @param {{ticketId:string, ctmSessionId:string, harness?:string|null, modelChoice?:object|null}} lane
 * @param {{resumeLaneRuntime?:Function, mutate?:Function, watchBriefDelivery?:Function,
 *          laneBriefFirstLine?:Function, briefAckTimeoutMs?:number, now?:Function}} deps
 * @returns {Promise<{ok:true, id:string, brief?:object} | {ok:false, code:string, message:string}>}
 */
async function relaunchClosedLane(lane, deps = {}) {
  const resumeLaneRuntime = typeof deps.resumeLaneRuntime === 'function' ? deps.resumeLaneRuntime : null;
  // A missing runtime is a wiring gap, reported as a failed relaunch — never a silent "live".
  if (!resumeLaneRuntime) {
    return { ok: false, code: 'resume_launch_failed', message: 'Relaunching a closed lane is not wired on this CTM.' };
  }
  const choice = lane.modelChoice && typeof lane.modelChoice === 'object' ? lane.modelChoice : {};
  const model = choice.model == null || choice.model === '' ? null : String(choice.model);
  const relaunchedAtMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const launchPrompt = laneResumePrompt({
    ticketId: lane.ticketId,
    briefFirstLine: laneBriefFirstLineOf(lane, deps),
    relaunchedAt: new Date(Number.isFinite(relaunchedAtMs) ? relaunchedAtMs : Date.now()).toISOString(),
  });
  const result = await resumeLaneRuntime({
    ctmSessionId: lane.ctmSessionId,
    harness: lane.harness == null ? null : String(lane.harness),
    model,
    effort: choice.effort == null || choice.effort === '' ? null : choice.effort,
    // Escalation-fix: when the lane RECORDED a model, its route rides too — a `null` route is an
    // EXPLICITLY NATIVE choice (drop the proxy env), not "leave whatever was stored". Previously only the
    // model was passed, so a lane switched from a routed model to a native one relaunched still routed.
    // An ADOPTED lane (no recorded model) passes no `route` key at all, so it keeps its transcript's own
    // launch — the same "keepLaunchModel" reading `model` above already carries.
    ...(model ? { route: choice.route == null || choice.route === '' ? null : String(choice.route) } : {}),
    ticketId: lane.ticketId,
    // The prompt the restarted process is woken with — without it the new process sits at an empty
    // composer and the lane never files the report that clears its launch failure.
    launchPrompt,
  });
  if (!result || result.ok !== true) {
    return {
      ok: false,
      code: (result && result.code) || 'resume_launch_failed',
      message: (result && result.message) || 'The lane session could not be relaunched just now.',
    };
  }
  // The relaunch STARTED: re-stamp this launch on the row and arm the delivery watch over it. Both are
  // observations of a launch that already happened — neither can turn it into a refusal.
  const brief = await armRelaunchedLaneBrief({ lane, atMs: relaunchedAtMs, epoch: 'resume', prompt: launchPrompt, deps });
  return { ok: true, id: result.id, brief };
}

/**
 * Clear the lane's ended record — the SAME `programLaneUpdate {endedJson:null}` write
 * lib/program/lane-create.js's failed-launch reuse makes, so there is no second un-end writer. It drops
 * the whole record, `close` included: a reopened lane is an open lane.
 *
 * Reached only AFTER the session is known live (or has been woken, or relaunched) — un-ending first
 * would count a dead lane against the program's lane suggestion.
 *
 * @param {(op:string, args:object)=>Promise<unknown>} mutate the caller's own store op
 * @param {string} ticketId
 * @param {string} nowIso
 * @param {object|null} [program] the program row (needed only to record a suggestion override)
 * @param {object|null} [override] the owner-words ledger row, when the reopen went past the cap
 * @returns {Promise<void>}
 */
async function clearLaneEndedRecord(mutate, ticketId, nowIso, program = null, override = null) {
  await mutate('programLaneUpdate', { ticketId, endedJson: null, updatedAt: nowIso });
  // The override row lands only after the un-end, so a failed wake — which never
  // reaches this function — records nothing.
  if (override && program) await recordLaneOverride(mutate, program, { ...override, ticketId, at: nowIso });
}

/**
 * Deliver the `message` a RESUME carried, through the SAME `lane.message` row the message door writes,
 * and answer the verdict to merge onto the resume's own result.
 *
 * The two writers are injected rather than required: `enqueueLaneMessage`/`laneDeliveryFor` live in
 * program-ops.js (this module is required BY it), and CTM has one enqueue — a second copy here is exactly
 * how "the message door works, the resume door does not" happened in the first place.
 *
 * A resume that carried no message returns `{}`, so the caller's answer keeps its exact previous shape.
 * An enqueue that throws is REPORTED (`delivery.state:'send_failed'`), never swallowed: the resume itself
 * stands, but the EM must be able to see that its words did not go out.
 *
 * @param {string|undefined} text the caller's raw `message`
 * @param {{deps:object, lane:object, from:string, enqueueLaneMessage:Function, laneDeliveryFor:Function}} ctx
 * @returns {Promise<object>} `{}`, or `{message_event_id, delivery}` on success,
 *   or `{delivery:{state:'send_failed', error}}` when the enqueue failed
 */
async function resumeMessageDelivery(text, ctx = {}) {
  const message = typeof text === 'string' ? text.trim() : '';
  if (!message) return {};
  const target = ctx.lane && ctx.lane.ctmSessionId;
  try {
    const eventId = await ctx.enqueueLaneMessage(ctx.deps, {
      programId: ctx.lane.programId, target, text, from: ctx.from,
    });
    return { message_event_id: eventId, delivery: ctx.laneDeliveryFor(ctx.deps, target) };
  } catch (error) {
    // REPORT: the resume stands; the caller is told its message never reached the queue.
    return { delivery: { state: 'send_failed', error: String((error && (error.code || error.message)) || error) } };
  }
}

/**
 * When was this lane last ENDED, as epoch ms — or `null` when it never was, or when the ledger cannot
 * answer. The row is `program_lane_outcomes`, written by EVERY `ended_json` writer
 * (lib/program/lane-outcome.js#recordLaneOutcome) and NEVER cleared by a reopen: `clearLaneEndedRecord`
 * nulls `program_lanes.ended_json` only. An OPEN lane whose most recent end is LATER than its newest
 * report was therefore ended AND reopened after that report — see watchdog-lane-steps.js#readyCloseStep.
 *
 * "Cannot answer" (no handle, no table on an old handle, an unparseable stamp) is `null`, never a guess:
 * the caller's own rule is that only a POSITIVE answer may change its behaviour.
 * @param {object|null} db
 * @param {string} ticketId
 * @returns {number|null}
 */
function laneEndedAtMs(db, ticketId) {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const row = db.prepare('SELECT ended_at FROM program_lane_outcomes WHERE ticket_id = ?').get(String(ticketId || ''));
    const ms = row ? Date.parse(String(row.ended_at || '')) : NaN;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null; // expected: no ledger table on this handle — "cannot answer", never "never ended"
  }
}

module.exports = {
  laneCloseBlockers, closeLaneSession, isClosedProgramLane, recordLaneCloseOutcome, laneRuntimeDeps,
  relaunchClosedLane, clearLaneEndedRecord,
  // the resume's own message delivery and the durable "when was this lane last ended" reader the
  // reopened-lane refusal consults.
  resumeMessageDelivery, laneEndedAtMs,
  // the relaunch's own arm: the brief-stamp + delivery-watch pair both relaunch paths use, and the
  // first-line reader that feeds the relaunch prompt.
  armRelaunchedLaneBrief, laneBriefFirstLineOf,
  // The follow-through's conditional writer and the pure predicate behind it.
  laneCloseOutcomeChanged, recordLaneCloseOutcomeIfChanged,
  // The release verb — the one
  // ownership predicate every closer asks, the adopted-lane test, and the closed set of causes.
  laneOwnsSession, isAdoptedLane, RELEASE_CAUSES,
  // The owner-reclaim reader — "did the owner resume or type into this
  // session after the lane ended?", asked by the runtime closer before it closes anything.
  ownerReclaimCause,
  LANE_CLOSE_REASON, LANE_CLOSE_GRACE_MS, LANE_CLOSE_RETRY_MS, LANE_CLOSE_MAX_PER_TICK,
  LANE_IDLE_NUDGE_MS, LANE_KEEP_MAX_MS, LANE_READY_NUDGE_MS, LANE_CLOSE_DRAFT_MAX_CHARS,
  LANE_READY_CLOSE_MS, // The ready-lane auto-close threshold
};
