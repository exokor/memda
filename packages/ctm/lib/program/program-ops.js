'use strict';

// The four program doors the Memda MCP tools call — `program_start`, `program_lane_message`,
// `program_lane_end` and `program_adopt`.
//
// WHY THEY LIVE HERE. `lib/api/programs.js` already carries five route arrays and is inside its
// file-size budget; every line of behaviour for the new doors lives in this module, and programs.js
// owns only the thin rows (the same split lib/program/lane-create.js, rulings.js and grants.js use).
//
// THE CALLER IDENTITY IS THE DOOR'S, NEVER AN ARGUMENT. Each op takes `callerSessionId` (resolved by
// the route from `X-CTM-Session-Id` / body `ctm_session_id` behind the runtime bearer) and resolves
// what the caller may do from `program_members` — naming another program's ticket buys nothing.
//
//   * `startProgram`  — the caller becomes the program's EM (role 'em'); a session that is already a
//     member of ANY program is refused `already_member` (one program per session). The caller's
//     title is set to the program slug at TIER 1 through the injected rename op — the SAME
//     db-owner `renameSession` op POST /api/sessions/rename uses — never a second title writer.
//   * `laneMessage`   — EM → TL only (`not_em`). Enqueues one `lane.message` event to the lane's
//     session; the router (lib/program/events.js, injected through setEventRouter) renders and
//     delivers it, so the EM never chats a lane directly.
//   * `laneEnd`       — EM only. Marks the lane ended ({ by:'em', outcome, reason }) AND CLOSES its
//     session through the owner's own close (`closeLaneSession` over the injected
//     `closeLaneRuntime` — the same close the × uses, never a kill). `keepSession:true` opts out and
//     records `ended_json.keep_session`; a refused or deferred close never fails the end — the response
//     carries `session:{state, blockers?, code?, draft?}` and `ended_json.close` records it.
//   * `laneResume`    — EM only. Idempotent: live → {state:'live'} (nothing woken),
//     EXCEPT a live-but-stranded lead (`_leadRouteAdoptFailed`) → the ONE dead-lead relaunch,
//     {state:'relaunched', reason:'credential_lost'} (or `resume_relaunch_deferred` / `resume_launch_failed`);
//     parked/deferred → the ONE wake primitive, {state:'waking'}; ABSENT (a closed lane) →
//     relaunched under its OWN id through `resumeLaneRuntime`, `{state:'relaunched'}`. Never asks
//     the owner to click Resume. An ENDED lane is REOPENED (then `ended_json` cleared and
//     `reopened:true`), subject to the lane cap (`lane_cap_reached`); a failed wake or relaunch leaves
//     it ended, refused `resume_failed` / `resume_no_transcript` / `resume_launch_failed`.
//   * `adoptSession`  — EM only. A lane row for an ALREADY-EXISTING session, plus a membership row
//     with role 'tl', so a session the owner started by hand can join a program (`/sa adopt`).
//     An unknown session is refused before any row is written, and the adopted session gets
//     exactly one `lane.message` carrying the lane brief.
//     A target that lives on
//     ANOTHER pool machine joins through the adopt SAGA — the local lane goes 'joining' → 'active'
//     (or 'join_failed'), the member machine holds the claim, and the brief crosses as the
//     `program.join` outbox payload rather than as a local lane.message.
//   * `releaseLane`   — EM only. The inverse: the membership row is deleted and the lane marked
//     ended 'dropped', so the session is a plain session again and can be adopted anew. A lane whose
//     session lives elsewhere also gets a `program.release` outbox row for its machine; delivering
//     an outbox row to a remote target is the remote-delivery path, so here the row simply waits `pending`).

const { ProgramError, readStaffing, ROLES, HARNESSES } = require('./staffing');
// The typed
// `lane.message` — its closed set, its parser and its payload writer. A LEAF (it requires no program
// module this file's own require graph closes back onto), which is why the rule lives there and this
// door only asks it, exactly as lib/program/lane-criteria.js is asked by lane-create.js.
const { laneMessageKindEnabled, parseLaneMessageKind, withLaneMessageKind, LANE_MESSAGE_KINDS } = require('./lane-message-kind');
const { getMember, getProgram, getProgramLabel, programLabel, getLane, listLanes, activeRulings, latestReports } = require('./store-read');
// The EM's two decision doors live in
// lib/program/lane-decision-doors.js (moved out for the file-size
// limit); they are built below from this module's own door helpers and exported from here unchanged.
const { createLaneDecisionDoors } = require('./lane-decision-doors');
// Program end withdraws every live watch, and the notice it sends is the ONE
// `program.unwatch` renderer lib/program/watch.js already owns — never a second writer of that kind.
const { enqueueWatchEvent, watchNoticePayload } = require('./watch');
// The lane-suggestion rule is lib/program/lane-create.js — the admissions here.
const { admitLaneReopen } = require('./lane-create');
// Close = the owner's own close, never
// a kill and no longer a park. The primitive is its own module (pure + deps-injected, the same
// discipline lane-launch.js has) so this file keeps being about the doors.
const {
  closeLaneSession, recordLaneCloseOutcome, clearLaneEndedRecord,
  resumeMessageDelivery, // delivers the resume's `message` through the ONE `lane.message` enqueue
  // The adopted-lane test that decides
  // whether an EM's end RELEASES the owner's session instead of closing it.
  isAdoptedLane,
} = require('./lane-close');
const { recommendLaneModel, normalizeScopePaths } = require('./lane-model');
// The lane OUTCOME
// LEDGER — this module's two `ended_json` writers (`laneEnd`, `releaseLane`) each record the row, and
// `DROP_CAUSES` is the closed vocabulary the end door validates the EM's `drop_cause` against.
const { recordLaneOutcome, DROP_CAUSES } = require('./lane-outcome');
// `clearLaneGoneEpisode` and the
// closed-lane relaunch now live behind lib/program/lane-resume-core.js (see the resume section below).
// `laneEnd` clears the lane's own worktree marker as its last act (the worktree stops being this lane's
// the moment the record says the lane is over); see the call site for why only a non-adopted git one.
const { clearLaneMarker } = require('./lane-marker');
// The one pre-clear read of the marker plus the lane diff's record-only nature signals.
const { snapshotLaneEvidence } = require('../lane-policy/lane-evidence');
// Module split (tools/file-size-lint.js): the ADOPT paths and their private helpers — including
// the owner-resolver readers, the pool rule and the placement fork — now live in their own module so this
// file stays inside its size budget. `staleMembershipReason` is re-exported from here unchanged.
const programAdopt = require('./program-adopt');
const { staleMembershipReason } = require('./program-adopt');

// The budget field's one
// rule, from the module that spends it (see CHARTER_FIELDS below).
const { normalizeDailyUsd } = require('./program-spend');
// The lane-end gate:
// The gate reads the SAME derived record the board does (lib/program/lane-evidence.js) — never a
// second reading of "does this lane hold anything checkable" — turned on by its own ONE read of the
// flag (lib/program/lane-end-gate-flag.js).
const { laneEvidenceGap } = require('./lane-evidence');
const { laneEndGateEnabled } = require('./lane-end-gate-flag');
// The record's push half is read with lib/program/report.js's OWN parser — the same rule
// lib/program/board.js reads the raw `push_json` column with, because lib/program/store-read.js
// #toReportRow keeps only the columns the stage needs and drops that one.
const { pushTargetOfRow, PUSH_COLUMN } = require('./report');
// The lane-end NEXT-STEP gate and its follow-up writer — the logic
// lives in lib/program/followups.js (this file is at its 1 500-line cap, so it only calls in).
const { createFollowups, validateLaneEndNextStep, fileLaneEndNextStep, settleFiledFollowupOnFailure, applyUnlandedAck } = require('./followups');
// The
// unlanded-work gate — its read and its sentence live in lib/program/lane-unlanded.js (this file is
// at its 1 500-line cap, so it only calls in).
const { laneEndUnlandedCheck, sessionCwdReader } = require('./lane-unlanded');
// The AMEND door for an EM settling unlanded work on a lane that is ALREADY ended (see its own header).
const { ackEndedLane } = require('./lane-ended-ack');
// The remote lane's lifecycle. `laneResume`/`laneEnd` branch here for
// a lane LAUNCHED on another machine; an adopted remote lane keeps today's release-only behaviour.
const { isLaunchedRemote, remoteLaneResume, remoteLaneEnd } = require('./lane-remote-lifecycle');

// The lane-end vocabulary. The fourth name — "this lane was adopted for the
// record, its work finished earlier" — is the outcome the refusal points an EM at when nothing about
// the lane is checkable, and the three that predate it keep their exact meaning and order.
const LANE_END_OUTCOMES = Object.freeze(['completed', 'dropped', 'stopped', 'adopted_closed']);
/** The fourth outcome, by name (the gate's alternative to `accept_unverified_reason`). */
const ADOPTED_CLOSED = 'adopted_closed';
/** The bound on an unverified close's reason — the same 500 every other recorded reason carries. */
const ACCEPT_UNVERIFIED_REASON_MAX = 500;
/** How many of the lane's reports the gate hands the record (the board's own depth). */
const GATE_REPORTS = 5;
// program_start's charter fields — everything the store keeps about what the program is FOR.
// Adds `daily_usd`, the OWNER-SET daily budget: a charter field and nothing
// more (nothing is stopped automatically). Its rule lives with its reader,
// lib/program/program-spend.js#normalizeDailyUsd / #dailyUsdOf, which this file calls.
const CHARTER_FIELDS = Object.freeze(['goal_md', 'repos', 'max_lanes', 'harnesses', 'machines', 'protected_paths', 'daily_usd']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function toIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function requireMutate(deps) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/program-ops: deps.mutate is required');
  return deps.mutate;
}

function requireDb(deps) {
  if (!deps.db) throw new TypeError('program/program-ops: deps.db is required');
  return deps.db;
}

/**
 * The deps the lane OUTCOME LEDGER is recorded with — the caller's own bundle (its
 * `now`, its injected readers) plus the core handle this door already resolved. One line, so both
 * `ended_json` writers in this module reach `recordLaneOutcome` with the same read of the lane.
 */
function outcomeDeps(deps, db, evidence = null) {
  // `evidence` = { marker, natureSignals }: the pre-clear marker snapshot + the record-only signals.
  return evidence ? { ...deps, db, laneMarker: evidence.marker, natureSignals: evidence.natureSignals } : { ...deps, db };
}

/** The caller's membership row, or null. */
function memberOf(db, callerSessionId) {
  return callerSessionId ? getMember(db, callerSessionId) : null;
}

// The session-liveness reader,
// moved to its own module (this file is at its 1 500-line cap) and re-exported below unchanged.
const { sessionExistsIn } = require('./session-exists');
// The queued answer's `lead_status` reader — extracted for the same 1 500-line cap.
const { withLeadStatus } = require('./lane-delivery-status');

// Both adopt paths below pass
// `model_choice` — before that they passed none, so `programLaneCreate`/`programAdoptRemote` stored
// `{}` for most lanes. The reader + builder live in lib/program/lane-create.js#adoptedChoiceFor.

/**
 * The role/harness pairs with no staffing default (the "unset" list returned beside the
 * snapshot). A caller shows the owner ONE question listing these.
 * @returns {Array<{role:string, harness:string}>}
 */
function unsetStaffingPairs(staffingDeps = {}) {
  const staffing = readStaffing(staffingDeps);
  const unset = [];
  for (const role of ROLES) {
    const bucket = staffing[role] && typeof staffing[role] === 'object' ? staffing[role] : {};
    for (const harness of HARNESSES) {
      if (!bucket[harness] || typeof bucket[harness] !== 'object') unset.push({ role, harness });
    }
  }
  return unset;
}

function staffingSnapshot(staffingDeps = {}) {
  const staffing = readStaffing(staffingDeps);
  // The `staffing: { em:{…}, tl:{…} }` shape — the role buckets alone; placement/set_by stay internal.
  return { em: { ...(staffing.em || {}) }, tl: { ...(staffing.tl || {}) } };
}

/**
 * The caller session's CURRENT title, or '' when it has none. A database with no
 * `ctm_sessions` table has no name to preserve, so the read is fail-soft to '' (the caller is then
 * "unnamed" and may be renamed from `args.title`, exactly as a nameless session is).
 */
function callerTitleOf(db, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id || !db || typeof db.prepare !== 'function') return '';
  try {
    const row = db.prepare('SELECT title FROM ctm_sessions WHERE id = ?').get(id);
    return row ? String(row.title == null ? '' : row.title).trim() : '';
  } catch {
    return ''; // expected: no ctm_sessions table — there is no existing name to protect
  }
}

// The
// caller's harness by its `ctm_sessions.provider` token — the same two labels `program_lanes.harness`
// stores (lib/program/lane-create.js#HARNESS_OF_PROVIDER). Any other/absent token answers null.
const HARNESS_OF_PROVIDER = Object.freeze({ claude: 'claude-code', codex: 'codex-cli' });

/** The caller's harness label, or null. Fail-soft: an unreadable/absent row answers null. */
function callerHarnessOf(db, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id || !db || typeof db.prepare !== 'function') return null;
  const row = db.prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get(id);
  const provider = row && row.provider !== null && row.provider !== undefined ? String(row.provider).trim().toLowerCase() : '';
  return HARNESS_OF_PROVIDER[provider] || null;
}

/** The caller's current model (`startup_tasks.model_id`), or null when there is no row / it is blank. */
function callerObservedModel(db, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  if (!id || !db || typeof db.prepare !== 'function') return null;
  const row = db.prepare('SELECT model_id FROM startup_tasks WHERE ctm_session_id = ?').get(id);
  const model = row && row.model_id !== null && row.model_id !== undefined ? String(row.model_id).trim() : '';
  return model || null;
}

/**
 * What the CALLER is running versus what the owner staffed for its harness. REPORT ONLY —
 * `startProgram` never parks, switches, relaunches or pins the caller (a switch is a park+relaunch
 * that would kill the very turn calling `/sa`), so this reads two rows and answers a plain object.
 * `matches` is null whenever either side is unknown; a read failure is REPORTED (one bounded line) and
 * answers null fields — it is never a refusal.
 * @returns {{harness:string|null, observed:string|null, staffed:string|null, matches:boolean|null}}
 */
function emModelReport(db, ctmSessionId, emBucket) {
  let harness = null;
  let observed = null;
  let staffed = null;
  try {
    harness = callerHarnessOf(db, ctmSessionId);
    observed = callerObservedModel(db, ctmSessionId);
    const entry = harness && emBucket ? emBucket[harness] : null;
    staffed = entry && nonEmptyString(entry.model) ? entry.model : null;
  } catch (error) {
    console.error('[program-start] em_model could not be read:', (error && error.message) || error);
    return { harness: null, observed: null, staffed: null, matches: null };
  }
  const matches = observed === null || staffed === null ? null : observed === staffed;
  return { harness, observed, staffed, matches };
}

/** The caller must be this program's EM. Anything else is `not_em` (these doors are EM-only). */
function requireEm(db, callerSessionId, programId) {
  const member = memberOf(db, callerSessionId);
  if (!member || member.role !== 'em' || String(member.programId) !== String(programId)) {
    throw refuse('not_em', 'Only the program EM may do that.', { ctmSessionId: callerSessionId, program_id: programId });
  }
  return member;
}

// --- POST /api/programs ---------------------------------------------------------------------------

/**
 * `program_start`. The caller session becomes the EM. The response also carries
 * `em_model` (`{harness, observed, staffed, matches}`) — a REPORT of the caller's model vs. the
 * staffed EM model, never a switch (this door parks, relaunches and pins nothing).
 * @returns {Promise<{program_id:string, em_ctm_session_id:string, staffing:object, unset:Array<{role:string,harness:string}>, em_model:{harness:string|null, observed:string|null, staffed:string|null, matches:boolean|null}}>}
 */
async function startProgram(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'program_start needs the caller session identity.', {});
  // A program has NO name of
  // its own — a `slug` in the body (an older sa skill copy) is IGNORED, never refused and never
  // stored/echoed. The program's label is its EM session's title, and `programs.title` keeps
  // the start-time copy as the fallback.
  const emTitle = callerTitleOf(db, callerSessionId);
  const requestedTitle = String(args.title || '').trim();
  const title = requestedTitle || emTitle || '';

  // One program per session. A second start by the same caller is the typed refusal, never a
  // silent second membership row.
  if (memberOf(db, callerSessionId)) {
    throw refuse('already_member', 'This session is already a member of a program.', { ctmSessionId: callerSessionId });
  }

  const charter = {};
  for (const field of CHARTER_FIELDS) {
    if (args[field] !== undefined) charter[field] = args[field];
  }
  // `daily_usd` is VALIDATED here rather than passed through like the free-form fields —
  // a bad number is the caller's typed 400 (`invalid_request`, field: 'daily_usd'), never a charter
  // the watchdog has to interpret.
  normalizeDailyUsd(charter);

  const created = await mutate('programCreate', {
    title,
    emCtmSessionId: callerSessionId,
    charter,
    createdAt: nowMs(deps.now),
  });
  const programId = created && created.id ? created.id : created;
  await mutate('programMemberUpsert', {
    ctmSessionId: callerSessionId,
    programId,
    role: 'em',
    ticketId: null,
    joinedAt: toIso(deps.now),
  });

  // Step 4: the owner's own name for this session SURVIVES /sa. Only an UNNAMED caller is
  // renamed, to args.title. The op is CTM's existing db-owner `renameSession`
  // (server/parts/08-get-headless.js#_persistSessionRenameOnDbOwner — the writer POST
  // /api/sessions/rename uses; /sa passes source:'program', a rank-40 name, so a later owner rename wins). It is injected
  // because it lives in server scope; without one the program is still created and the caller still
  // becomes EM, and the response reports `title_set:false` rather than inventing a second title writer.
  let titleSet = false;
  if (!emTitle && requestedTitle && typeof deps.renameSession === 'function') {
    const result = await deps.renameSession({ sessionId: callerSessionId, title: requestedTitle, source: 'program' });
    titleSet = !(result && result.renamed === false);
  }

  // `/sa adopt` in the same call — each listed session becomes a lane of the new program. The
  // lane is named by the LANE alone (`lane-1`, `lane-2`, …): the program contributes no prefix,
  // which is also what makes the name pass the lane SLUG_RE.
  const adoptIds = Array.isArray(args.adopt_session_ids) ? args.adopt_session_ids : [];
  for (let index = 0; index < adoptIds.length; index += 1) {
    await adoptSession({
      callerSessionId,
      ctm_session_id: adoptIds[index],
      lane_slug: `lane-${index + 1}`,
      lane_class: 'implementation',
      scope_md: '',
    }, deps);
  }

  // Computed once — the EM question the caller shows the owner (lib/program/staffing.js) and the
  // em_model report both read the same snapshot.
  const staffing = staffingSnapshot(deps.staffingDeps);
  return {
    program_id: programId,
    em_ctm_session_id: callerSessionId,
    title_set: titleSet,
    staffing,
    unset: unsetStaffingPairs(deps.staffingDeps),
    // Report-only: becoming an EM never changes the caller's model; the caller (the sa
    // skill) tells the owner in one line when `matches` is false and offers the chip switch. No park,
    // switch, relaunch or pin happens here (and no new dep is read to decide it).
    em_model: emModelReport(db, callerSessionId, staffing.em),
  };
}

// --- POST /api/programs/lanes/:ticket/message ------------------------------------------------------

/**
 * One `lane.message` event to `target`: through the router when the caller wired one, otherwise through
 * the very store op the router enqueues with. The single writer of a lane message — `laneMessage`,
 * `adoptSession`'s brief and `releaseLane`'s notice all come through here, so "exactly one event" is a
 * property of this function rather than of three call sites.
 * @returns {Promise<number|null>} the event id, when the store answers with one.
 */
async function enqueueLaneMessage(deps, { programId, target, text, from, notice, kind, kindOn }) {
  const built = laneMessagePayload(deps, { text, from, kind, kindOn });
  const payload = notice === 'release' ? { ...built, notice } : built;
  const router = deps.router;
  if (router && typeof router.enqueue === 'function') {
    return router.enqueue({ programId, target, kind: 'lane.message', payload });
  }
  const at = nowMs(deps.now);
  const result = await requireMutate(deps)('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind: 'lane.message',
    payloadJson: JSON.stringify(payload),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
  return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
}

/**
 * The payload a `lane.message`
 * carries. Every one of these was `{ text }` alone — rendered with no sender at all —
 * so a lane read `message: <text>` and could not tell its EM's instruction from a peer's.
 *
 * The EM's session id is stored as `from`, and its identity (`deps.senderIdentity`) fills
 * `from_title`/`from_line` when a caller wired one. With no resolver the payload keeps `{ text, from }`
 * — the renderer's own `(sender not recorded)` is the only anonymous form left, and never a UUID. PURE.
 */
function laneMessagePayload(deps, { text, from, kind, kindOn }) {
  const sender = nonEmptyString(from) ? String(from).trim() : '';
  // The typed kind
  // rides the message the EM's own door (`laneMessage`) sent it through, and a producer that names none
  // (an answer/approval, a rebind brief, a release notice) stores none — "type only correction and
  // default the rest to info", with every reader defaulting an absent kind to `info`
  // (lib/program/lane-message-kind.js#laneMessageKindOf). The door resolves the switch (`kindOn`) and
  // passes the ANSWER; a caller that passes none has it read here at CALL time, and with the flag OFF the
  // payload keeps exactly the keys it had before this change.
  const enabled = kindOn === undefined ? laneMessageKindEnabled(deps.env) : kindOn === true;
  const typed = (base) => withLaneMessageKind(base, enabled, kind);
  if (!sender) return typed({ text });
  const payload = { text, from: sender };
  const identity = typeof deps.senderIdentity === 'function' ? readSenderIdentity(deps, sender) : null;
  if (!identity) return typed(payload);
  if (nonEmptyString(identity.title)) payload.from_title = String(identity.title).trim();
  if (nonEmptyString(identity.line)) payload.from_line = String(identity.line).trim();
  return typed(payload);
}

/** The injected resolver, read at CALL time; a throw costs the two identity fields, never the message. */
function readSenderIdentity(deps, id) {
  try {
    const identity = deps.senderIdentity(id);
    return identity && typeof identity === 'object' ? identity : null;
  } catch {
    return null; // expected: an identity reader that throws names nothing — `{ text, from }` is the answer
  }
}

/**
 * The home's `program.release` outbox row for a lane whose session lives elsewhere.
 * The same `program_events` table the router writes, one kind further on — the DELIVERY of a remote
 * target's rows is the remote delivery path (`lib/program/events-wiring.js`), so this only puts the fact on the queue.
 * @returns {Promise<number|null>} the event id
 */
async function enqueueReleaseNotice(deps, { programId, target, text }) {
  const at = nowMs(deps.now);
  const result = await requireMutate(deps)('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind: 'program.release',
    payloadJson: JSON.stringify({ text }),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
  return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
}

// The ONE next step a
// blocked lane's message needs, in the EM's own vocabulary — the tool call, never "ask the owner".
const LANE_BLOCKED_NEXT = 'This message will not reach the lane while it is blocked: call memda_program_lane_resume({ticket_id}) to clear the block, then send the message again';

/** The `lane_blocked` verdict, with the code when the store named one. */
function blockedDelivery(blockCode) {
  return {
    state: 'lane_blocked',
    block_code: blockCode === undefined || blockCode === null || blockCode === '' ? null : String(blockCode),
    next: LANE_BLOCKED_NEXT,
  };
}

/**
 * WHAT HAPPENS TO THIS MESSAGE, so `ok:true` is never read as "the lane heard
 * it". The classifier is `deps.laneLiveness(target)` — the board's own reader, which reports `blocked`
 * for a quarantined session and `absent` for one with no runtime record — and a caller that wired only
 * the block store (`deps.resumeBlockOf`) still gets the block verdict. No reader at all → `queued`,
 * today's answer.
 * @returns {{state:'queued'|'lane_blocked'|'lane_absent', block_code?:string|null, next?:string}}
 */
function laneDeliveryFor(deps, target) {
  try {
    const liveness = typeof deps.laneLiveness === 'function' ? deps.laneLiveness(target) : null;
    const state = liveness && liveness.state ? String(liveness.state) : '';
    if (state === 'blocked') return blockedDelivery(liveness.block_code);
    if (state) return withLeadStatus({ state: state === 'absent' ? 'lane_absent' : 'queued' }, deps, target);
    const block = typeof deps.resumeBlockOf === 'function' ? deps.resumeBlockOf(target) : null;
    return block ? blockedDelivery(block.code) : withLeadStatus({ state: 'queued' }, deps, target);
  } catch {
    // expected: a faulty reader is "no verdict" — the message is ALREADY enqueued by the time this runs,
    // so a reader fault must never turn a successful enqueue into a 500. `queued` is the honest answer.
    return { state: 'queued' };
  }
}

/**
 * `program_lane_message` (EM → TL). Enqueues exactly one `lane.message` event to the lane's
 * session through the router (or, for a caller with no router, through the same store op the router
 * uses) and returns its id, plus the `delivery` verdict: the row is written either way, but a lane that cannot answer is named as such —
 * a blocked lane's row is settled undeliverable by the drain, so the EM must resend after lane_resume.
 * @returns {Promise<{event_id:number|null, delivery:{state:string, block_code?:string|null, next?:string}}>}
 */
async function laneMessage(args = {}, deps = {}) {
  requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const text = typeof args.text === 'string' ? args.text : '';
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  requireEm(db, callerSessionId, lane.programId);
  if (!text.trim()) throw refuse('invalid_request', 'A lane message needs text.', { field: 'text' });
  // The message's TYPE. An unknown kind is refused `invalid_request`
  // with field `kind` (a typo must not silently become 'info'); an absent one is the default. With the
  // flag OFF the field is not read at all, so the door behaves exactly as it did before this change.
  const kindOn = laneMessageKindEnabled(deps.env);
  const parsedKind = parseLaneMessageKind(args.kind);
  if (kindOn && !parsedKind.ok) {
    throw refuse('invalid_request', `Unknown lane message kind: ${parsedKind.value}.`, {
      field: 'kind', accepted: LANE_MESSAGE_KINDS,
    });
  }
  const target = lane.ctmSessionId;
  if (!target) throw refuse('lane_unknown', 'This lane has no session to message.', { ticket_id: ticketId });
  // The caller IS this program's EM (requireEm above), so the message names it.
  const eventId = await enqueueLaneMessage(deps, {
    // The caller's OWN word is what travels ("type only correction and default the rest to info"),
    // so a message that named no kind stores none and every reader defaults it to `info`.
    programId: lane.programId, target, text, from: callerSessionId, kind: args.kind, kindOn,
  });
  return { event_id: eventId, delivery: laneDeliveryFor(deps, target) };
}

/**
 * CTM's OWN lane
 * delivery — the INTERNAL enqueue BELOW `laneMessage`'s EM-caller authority check, with `from:'CTM'`.
 * A final-review verdict is authored by CTM, not by any EM, so it must not (and cannot) name an EM
 * caller: this door resolves the lane from its ticket and writes the SAME `lane.message` row the EM's
 * door writes, through the SAME router/store seam. Returns the event id (or null when the store
 * declines). Throws `lane_unknown` when the ticket names no lane.
 *
 * @param {{ticketId:string, kind:string, text:string}} args
 * @param {{db:object, mutate?:Function, router?:object, env?:object, now?:Function}} deps
 * @returns {Promise<number|null>}
 */
async function deliverToLane(args = {}, deps = {}) {
  const db = requireDb(deps);
  const ticketId = String(args.ticketId || '').trim();
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  const target = lane.ctmSessionId;
  if (!target) throw refuse('lane_unknown', 'This lane has no session to message.', { ticket_id: ticketId });
  const kindOn = laneMessageKindEnabled(deps.env);
  return enqueueLaneMessage(deps, {
    programId: lane.programId, target, text: typeof args.text === 'string' ? args.text : '', from: 'CTM', kind: args.kind, kindOn,
  });
}

// The EM's decision doors (`memda_program_lane_answer` / `memda_program_lane_approval`): see
// lib/program/lane-decision-doors.js. Function declarations hoist, so every helper exists here.
const { laneAnswer, laneApproval } = createLaneDecisionDoors({ refuse, requireEm, requireDb, requireMutate, toIso, enqueueLaneMessage });

// --- POST /api/programs/lanes/:ticket/resume --------------------------------------------------------

// The
// resume MECHANICS — the ONE wake primitive (detailed, then boolean), the closed-lane relaunch and the
// stranded-lead relaunch — moved to lib/program/lane-resume-core.js, so the EM door below and the
// watchdog's level-triggered step (lib/program/watchdog-lane-resume.js, actor `system:lane-survival`)
// act through the SAME code path. This door is now only its guards plus the reopen bookkeeping, which
// the system actor has no authority over.
const { createLaneResumeCore } = require('./lane-resume-core');

/**
 * `program_lane_resume` (EM only). The
 * session parker leaves a lane ASLEEP, not gone (the local runtime record carries `_restoreDeferred` /
 * `_lifecycleState:'parked'`), so the EM needs one call that starts it again. Idempotent: a live lane
 * is reported `live` and nothing is woken (the same check-then-act race removed from the
 * sender — liveness is read HERE, once, and the wake is the deliverer's own primitive).
 *
 * Refusals (all typed, all via `refuse`): `lane_unknown` (no lane, or a lane with no session),
 * `not_em` (the caller is not this program's EM), `lane_ended` (the lane's PROGRAM ended),
 * `lane_cap_reached` (reopening an ended lane would take the program at or over the lane
 * SUGGESTION — refused, unless the caller carries `over_suggestion_said`, the owner's own words),
 * `invalid_request` (an `over_suggestion_said` that is not the owner's words, 3..2000 chars),
 * `lane_remote` (an ADOPTED lane whose session lives on another machine — a LAUNCHED remote lane
 * is asked over `program.lane_control` instead, and its box raises `lane_machine_unreachable` when it
 * cannot be reached),
 * `resume_no_transcript` (the session id has no resumable identity — the provider's resume
 * command cannot be resolved for it, which REPLACES the old `resume_unavailable`), `resume_launch_failed`
 * (the relaunch did not start, or no relauncher is wired), `resume_blocked` (the session is
 * quarantined — carries `block_code`/`block_message`, HTTP 409) and `resume_failed` (the wake returned
 * false or threw; carries the typed `reason` and, for a throw, the error's own `code`).
 *
 * An ENDED lane is reopened. The order is wake/relaunch-then-un-end — un-ending first would
 * count a dead lane against the suggestion if the wake failed — so `ended_json` is cleared only after
 * `live`, a successful wake or a successful relaunch. A failed wake or relaunch leaves the lane ended.
 *
 * A LIVE lane whose session is flagged `_leadRouteAdoptFailed` (its
 * proxy credential was refused at restore) is NOT answered `{state:'live'}` — the door runs the
 * dead-lead relaunch for that one session and answers `{state:'relaunched', reason:'credential_lost'}`,
 * or refuses `resume_relaunch_deferred` (the box's gate deferred it; carries `protections`) /
 * `resume_launch_failed` (no relauncher, or it did not start). The relauncher's own budget is bypassed
 * for this explicit call (server/parts/27-state-sync.js#relaunchDeadLeadSession).
 * @returns {Promise<{ok:true, ticket_id:string, state:'live'|'waking'|'relaunched', reason?:string, liveness?:object|null, reopened?:true}>}
 */
async function laneResume(args = {}, deps = {}) {
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  requireEm(db, callerSessionId, lane.programId);
  if (!lane.ctmSessionId) throw refuse('lane_unknown', 'This lane has no session to resume.', { ticket_id: ticketId });
  const program = getProgram(db, lane.programId);
  if (!program || program.ended) throw refuse('lane_ended', 'This program has ended; its lanes are not resumed.', { ticket_id: ticketId });
  // Reopening an ended lane makes it count again, so the suggestion is read BEFORE anything is
  // woken. It is a SUGGESTION — at or over it the reopen needs the owner's own
  // words, which are recorded once the lane really reopened (lib/program/lane-create.js#admitLaneReopen).
  const wasEnded = Boolean(lane.ended);
  const pendingOverride = wasEnded
    ? admitLaneReopen({ db, program, ticketId, args, getSetting: deps.staffingDeps && deps.staffingDeps.getSetting })
    : null;
  // Every success answer passes through `reply`, which delivers the caller's `message` through the SAME
  // `lane.message` enqueue `laneMessage` writes; a failed enqueue answers `send_failed`, never a drop.
  const replyCtx = { deps, lane, from: callerSessionId, enqueueLaneMessage, laneDeliveryFor };
  const reply = async (base) => ({ ...base, ...(await resumeMessageDelivery(args.message, replyCtx)) });
  // A LAUNCHED remote lane runs on its box, so the CELL that holds the session resumes it:
  // The home asks the box over `program.lane_control` and follows its answer here. An ADOPTED remote lane
  // keeps today's refusal, byte for byte.
  if (nonEmptyString(lane.machineId)) {
    if (!isLaunchedRemote(lane)) {
      throw refuse('lane_remote', "This lane's session lives on another machine; only that box can resume it.", {
        ticket_id: ticketId, machine: lane.machineId,
      });
    }
    const remoteResult = await remoteLaneResume(lane, {
      db, mutate: requireMutate(deps), now: deps.now, deps, programId: lane.programId, callerSessionId,
      homeInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId() : '',
    });
    if (wasEnded) await clearLaneEndedRecord(requireMutate(deps), lane.ticketId, toIso(deps.now), program, pendingOverride);
    return reply({
      ok: true, ticket_id: lane.ticketId, state: remoteResult.state, liveness: remoteResult.liveness,
      ...(remoteResult.reason ? { reason: remoteResult.reason } : {}), ...(wasEnded ? { reopened: true } : {}),
    });
  }
  // The state machine itself lives in lane-resume-core.js, the SAME primitive the
  // watchdog's level-triggered step calls with actor `system:lane-survival`. This door keeps only its
  // guards (above) and its reopen bookkeeping (below) — ending/un-ending is EM authority, not the
  // system actor's.
  const result = await createLaneResumeCore(deps).resumeLaneCore(lane, { actor: `em:${callerSessionId}` });
  if (!result.ok) throw refuse(result.code, result.message, { ticket_id: ticketId, ...(result.fields || {}) });
  const liveness = result.liveness;
  if (result.state === 'live') {
    if (!wasEnded) return reply({ ok: true, ticket_id: lane.ticketId, state: 'live', liveness });
    await clearLaneEndedRecord(requireMutate(deps), lane.ticketId, toIso(deps.now), program, pendingOverride);
    return reply({ ok: true, ticket_id: lane.ticketId, state: 'live', liveness, reopened: true });
  }
  if (result.state === 'waking') {
    if (!wasEnded) return reply({ ok: true, ticket_id: lane.ticketId, state: 'waking', liveness });
    await clearLaneEndedRecord(requireMutate(deps), lane.ticketId, toIso(deps.now), program, pendingOverride);
    return reply({ ok: true, ticket_id: lane.ticketId, state: 'waking', liveness, reopened: true });
  }
  // state === 'relaunched'. The credential-lost relaunch carries a `liveness` verdict; the closed-lane
  // relaunch (the `absent` case) never has — preserving the door's exact historical response shape.
  if (wasEnded) await clearLaneEndedRecord(requireMutate(deps), lane.ticketId, toIso(deps.now), program, pendingOverride);
  if (result.reason === 'credential_lost' || result.reason === 'review_lost') {
    return reply({ ok: true, ticket_id: lane.ticketId, state: 'relaunched', reason: result.reason, liveness, reopened: wasEnded || undefined });
  }
  return reply({ ok: true, ticket_id: lane.ticketId, state: 'relaunched', reopened: wasEnded || undefined });
}

// --- POST /api/programs/:id/em/resume ---------------------------------------------------------------

/**
 * The ONE
 * in-flight registry for this door. A program id is held from just before the launch is asked for until
 * it settles (`finally`), so two clicks on the owner's Resume button spend one launch and the second is
 * told `em_resume_in_progress` rather than starting a second PTY under the same id. Module scope on
 * purpose: the op is stateless in every other way, and a per-call Set could not see the other call.
 */
const _emResumeInFlight = new Set();

/**
 * The program-scoped "resume the EM" door — the OWNER's, from the program head
 * (never an EM tool: no caller identity, no bearer). On the machine that owns the program it relaunches
 * `programs.em_ctm_session_id` under the SAME CTM id with the provider's own resume argv
 * (`deps.resumeEmRuntime`); it never calls `buildLaneArgv`/`markProgramLaneSpawn`, never touches
 * `program_members`, `program_lanes` or `programs` and never auto-resumes.
 *
 * The checks run in this order: an unknown program (`program_not_found`
 * 404), an ended program (`program_ended` 409), a program whose EM membership row is gone
 * (`em_membership_missing` 409 — reported, NEVER repaired here), a resume already running for this
 * program (`em_resume_in_progress` 409), no runtime wired (`em_resume_unwired` 503). Each of those
 * throws a typed `ProgramError`; the HTTP layer maps it (lib/api/programs/parts/02-handle-post.js#
 * opsRefusalStatus). A liveness verdict other than `absent` is NOT an error — nothing is launched and
 * the caller is answered `200 {ok, id, already:'live'}`; an absent EM is relaunched and answered
 * `201 {ok, id}`, or with the runtime's own typed failure (`{status, body}`, the same refusal/return
 * shape the runtime spells).
 *
 * @param {{programId:string}} args
 * @param {{db?:object, laneLiveness?:Function, resumeEmRuntime?:Function}} [deps]
 * @returns {Promise<{status:number, body:object}>}
 */
async function emResume(args = {}, deps = {}) {
  const db = requireDb(deps);
  const programId = String(args.programId == null ? '' : args.programId).trim();
  const program = programId ? getProgram(db, programId) : null;
  if (!program) throw refuse('program_not_found', 'Unknown program.', { program_id: programId });
  if (program.state === 'ended' || program.ended) {
    throw refuse('program_ended', 'This program has ended; its main session is not resumed.', { program_id: programId });
  }
  // What makes a session the EM is the DB rows alone. A missing membership row is REPORTED, not
  // repaired — re-adding it here would invent a member the owner may have removed on purpose.
  const emId = String(program.emCtmSessionId || '').trim();
  const emMember = emId ? getMember(db, emId) : null;
  if (!emId || !emMember || emMember.programId !== programId || emMember.role !== 'em') {
    throw refuse('em_membership_missing', 'This program has no main-session membership row to resume.', {
      program_id: programId, ctmSessionId: emId,
    });
  }
  if (_emResumeInFlight.has(programId)) {
    throw refuse('em_resume_in_progress', 'This program\'s main session is already being resumed.', { program_id: programId });
  }
  // A live, parked or deferred EM (any verdict but `absent`) is nothing to launch: the session parker
  // leaves a placeholder behind, and a live session is the head's own row.
  const verdict = typeof deps.laneLiveness === 'function' ? deps.laneLiveness(emId) : null;
  const state = verdict && verdict.state ? String(verdict.state) : '';
  // An unreadable liveness is never answered "already live": the owner would be told a closed EM runs.
  if (state && state !== 'absent') return { status: 200, body: { ok: true, id: emId, already: 'live' } };
  // A wiring gap is a 503 the caller can retry after the box is upgraded — never a silent "live".
  if (!state || typeof deps.resumeEmRuntime !== 'function') {
    throw refuse('em_resume_unwired', 'Relaunching a program main session is not wired on this CTM.', { program_id: programId });
  }
  _emResumeInFlight.add(programId);
  try {
    const launched = await deps.resumeEmRuntime({ ctmSessionId: emId });
    if (launched && launched.ok) return { status: 201, body: { ok: true, id: emId } };
    // The runtime's own typed verdict passes straight through (a 404/400 it resolved itself stays
    // what it said; anything else is a 500 the owner sees as a toast).
    return {
      status: (launched && launched.status) || 500,
      body: {
        ok: false,
        code: (launched && launched.code) || 'resume_launch_failed',
        error: launched && launched.error,
      },
    };
  } finally {
    _emResumeInFlight.delete(programId); // ok, refused OR thrown — the next click is accepted
  }
}

// --- POST /api/programs/lanes/:ticket/end ----------------------------------------------------------

// The lane-end gate's own helpers — they live here, beside the door, because they are about
// THIS door's one extra question — "is anything about this lane checkable?" — and nothing
// else calls them.

/**
 * The outcomes the door accepts. `LANE_END_OUTCOMES` is the whole vocabulary this release
 * ships; the fourth name exists only as the gate's alternative ("adopted for the record"), so
 * with the flag OFF the door accepts exactly the three it always did — same op result, same row, and
 * the same refusal text an unknown outcome always produced.
 */
function acceptedOutcomes() {
  return laneEndGateEnabled()
    ? LANE_END_OUTCOMES
    : LANE_END_OUTCOMES.filter((name) => name !== ADOPTED_CLOSED);
}

/**
 * The `accept_unverified_reason` the EM passed, or null when none (or only whitespace) was given.
 * A blank reason is NOT a reason — it leaves the gate refusing — and the bound is the same 500 every
 * other recorded reason carries: long enough to say why, short enough for `ended_json`.
 * @throws {ProgramError} `invalid_request` when the text is over the bound
 */
function acceptUnverifiedReasonOf(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > ACCEPT_UNVERIFIED_REASON_MAX) {
    throw refuse('invalid_request', `accept_unverified_reason must be at most ${ACCEPT_UNVERIFIED_REASON_MAX} characters.`, { field: 'accept_unverified_reason' });
  }
  return text;
}

/**
 * The gate's readers: the caller's own bag (`deps.evidenceReaders` — the route
 * wires lib/program/lane-evidence-readers.js#createLaneEvidenceReaders, the SAME pair the board and the
 * report door are handed) plus the ONE reader the route cannot answer, the push target the lane
 * DECLARED. That one lives in the report row's `push_json` column, which lib/program/store-read.js
 * #toReportRow does not carry, so it is read here off the row itself through lib/program/report.js's own
 * parser: one rule for "is this a push target", never a second copy of it.
 *
 * Every reader stays optional, exactly as the record's contract says: with a reader that
 * refuses (or none at all), the record is empty and the gate refuses — the honest "nothing here is
 * checkable" for a lane whose facts CTM cannot read.
 */
function gateEvidenceReaders(db, deps) {
  const readers = deps && typeof deps.evidenceReaders === 'object' && deps.evidenceReaders !== null
    ? deps.evidenceReaders : {};
  if (typeof readers.readPushTarget === 'function') return readers;
  return { ...readers, readPushTarget: (report) => storedPushTargetOf(db, report) };
}

/**
 * One stored report row's push target, read RAW off the row (`push_json`). A store that predates
 * the column, a missing table or a hand-edited row is "no target" — never a throw on the EM's door.
 */
function storedPushTargetOf(db, report) {
  const id = Number(report && report.id);
  if (!db || typeof db.prepare !== 'function' || !Number.isFinite(id)) return null;
  try {
    return pushTargetOfRow(db.prepare(`SELECT ${PUSH_COLUMN} FROM program_reports WHERE id = ?`).get(id));
  } catch {
    /* expected: a store whose program_reports predates push_json has no target to read — the gate then
       reads the lane the way it would for a lane that declared none (REPORT: value) */
    return null;
  }
}

/**
 * The job-state fix's readings: the record's own
 * gap (lib/program/lane-evidence.js#laneEvidenceGap), through the SAME readers the board publishes it
 * with — one rule, never a second copy of it. A job the lane named is evidence only when the QUEUE calls
 * it `landed`; any other state (queued, in_progress, forwarded/forwarding, failed, blocked, canceled,
 * parked_conflict) is a hand-in CTM cannot confirm, which is the shape that read as verified before.
 *
 * The refusal's two shapes: the sentence verbatim, when the lane named no job at all
 * (`gap.job === null`); and the same refusal NAMING the job and the state the queue reported for it when
 * it did name one. Both carry the same two ways forward, so the door's contract is unchanged.
 */
function completedUnverifiedRefusal(lane, gap) {
  const job = gap.job;
  // review: an unreadable state must SAY why — a remote-machine lane, or a lane with an empty
  // `repo_root`, whose job state cannot be read here stays unverified and needs the EM's own reason. And
  // it must not claim a state nobody read: "not known to have landed", never "not landed".
  const stateText = job && (job.state
    ? `whose state is "${job.state}" — not landed`
    : 'job state unreadable from this machine — not known to have landed');
  const message = job
    ? `This lane names landing job ${job.id}, ${stateText}, so nothing about it is evidence the work is in. `
      + 'Land it, or report a push target, and end the lane `completed`; or pass accept_unverified_reason '
      + 'saying why you accept it unverified; or use outcome `adopted_closed` for a lane adopted only for the record.'
    : 'This lane holds nothing a machine can check: no landing job it named, no push target, and nothing '
      + 'saying its tip is on main. Land the branch or report a push target and end it `completed`; or '
      + 'pass accept_unverified_reason saying why you accept it unverified; or use outcome `adopted_closed` '
      + 'for a lane adopted only for the record.';
  return refuse('completed_unverified', message, {
    ticket_id: lane.ticketId,
    missing: job ? ['landed_job', 'push_target', 'on_main'] : ['landing_job', 'push_target', 'on_main'],
    ...(job ? { landing_job: { id: job.id, state: job.state } } : {}),
    ways_forward: ['accept_unverified_reason', ADOPTED_CLOSED],
  });
}

/**
 * `program_lane_end` (EM only). Marks the lane ended AND CLOSES its session through the owner's
 * own close: the process exits, the
 * startup task is retired and the session leaves the map, so no attach can revive it — the transcript
 * and the `ctm_sessions` row stay, so Recent Sessions lists it and `lane_resume` relaunches the SAME id
 * `keepSession:true` opts out (recorded in `ended_json.keep_session`), and the end NEVER fails
 * because of the close: the verdict is reported in `session` and recorded in `ended_json.close`.
 * @returns {Promise<{ok:true, session:{state:'closed'|'already_closed'|'deferred'|'released'|'kept'
 *                                      |'remote'|'no_session'|'failed', blockers?:string[], code?:string,
 *                                      draft?:string}}>}
 */
async function laneEnd(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  requireEm(db, callerSessionId, lane.programId);
  // ALREADY-ENDED lane + no outcome + non-null `unlanded_ack`: AMEND, don't re-end (lib/program/lane-ended-ack.js).
  if (lane.ended && !String(args.outcome || '').trim() && args.unlandedAck !== undefined && args.unlandedAck !== null) {
    return ackEndedLane(args, deps, lane, db);
  }
  const outcome = String(args.outcome || '').trim();
  // The flag decides whether the fourth outcome exists for THIS door. Flag off ⇒ the
  // refusal below names the three names it always named, byte for byte.
  const accepted = acceptedOutcomes();
  if (!accepted.includes(outcome)) {
    throw refuse('invalid_request', `outcome must be one of ${accepted.join(', ')}.`, { field: 'outcome' });
  }
  // THE GATE. "Completed" is a claim about
  // work, so CTM checks it against state it already owns before the lane stops being counted: a lane
  // whose evidence record holds nothing checkable — no landing job it LANDED (the job-state
  // fix: a job the lane named is evidence only once the QUEUE calls it `landed`), no push target,
  // nothing saying its tip is on main — is refused `completed_unverified` unless the EM records WHY it
  // accepts it as-is. The check runs HERE, before the first `mutate`, so a refused end writes nothing at
  // all: no ended_json, no revision bump, no close row, no event.
  const gateOn = laneEndGateEnabled();
  const acceptReason = gateOn ? acceptUnverifiedReasonOf(args.acceptUnverifiedReason) : null;
  if (outcome === 'completed' && gateOn && !acceptReason) {
    const gap = laneEvidenceGap(lane, latestReports(db, lane.ticketId, GATE_REPORTS), gateEvidenceReaders(db, deps));
    if (gap.missing) throw completedUnverifiedRefusal(lane, gap);
  }
  // A DESIGN lane closed completed/adopted_closed must name its next step (which files a follow-up) or a waiver; the flag off skips it whole. Refused HERE, beside the evidence gate and before the first write, so nothing is written on a refusal.
  const nextStepGate = validateLaneEndNextStep(lane, args);
  if (!nextStepGate.ok) throw refuse(nextStepGate.code, nextStepGate.message, nextStepGate.field ? { field: nextStepGate.field } : {});
  const keepSession = args.keepSession === true;
  // An ADOPTED lane is the owner's own
  // conversation — it existed before the program did. Ending it RELEASES the session (the program stops
  // managing it, the session keeps running) instead of closing it: CTM never closes a session the owner
  // started. Read from the row (never from the caller's argument), the same `model_choice.source` the
  // adopt path stamped.
  const adopted = isAdoptedLane(lane);
  // THE UNLANDED-WORK GATE. For every outcome except an ADOPTED lane's release, CTM asks whether this lane's branch still holds commits that are not on its landing target with no job carrying them, and refuses `unlanded_work` unless the EM passes a valid `unlanded_ack`. Read HERE, before the first write, so a refusal writes nothing; an adopted lane and an unreadable state (`checked:false`) never refuse.
  // Hand the reader a `getSession` so a lane with no recorded `placement.workspace` is still read from its session cwd. A caller that wired its own runtime reader wins; otherwise the durable `ctm_sessions` row is the source (the same route the box-wide sweep takes).
  const unlandedDeps = {
    ...deps,
    getSession: typeof deps.getSession === 'function' ? deps.getSession : sessionCwdReader(db),
  };
  const unlandedGate = await laneEndUnlandedCheck({ lane, args, adopted, deps: unlandedDeps });
  if (unlandedGate.refuse) throw refuse(unlandedGate.refuse.code, unlandedGate.refuse.message, unlandedGate.refuse.extra);
  const ended = { at: toIso(deps.now), by: 'em', outcome };
  if (nonEmptyString(args.reason)) ended.reason = String(args.reason).trim();
  // The reason is recorded VERBATIM (trimmed, and never paraphrased) on the lane row — the
  // field is what turns "CTM could not check this" into a record the EM owns. `adopted_closed` does not
  // carry it (its own `reason` is the EM's word for the same thing).
  if (outcome === 'completed' && acceptReason) ended.accept_unverified_reason = acceptReason;
  // The `drop_cause` field — the EM's one extra field at lane end, closed to
  // DROP_CAUSES so the ledger's vocabulary cannot fill up with free text. A value outside the closed set
  // is refused here (this field's own refusal code), BEFORE any write, exactly like an unknown outcome.
  // It rides the ended record (the same single `programLaneUpdate`), which is where the ledger reads it.
  if (args.dropCause !== undefined && args.dropCause !== null && String(args.dropCause).trim() !== '') {
    const dropCause = String(args.dropCause).trim();
    if (!DROP_CAUSES.includes(dropCause)) {
      throw refuse('drop_cause_required', `drop_cause must be one of ${DROP_CAUSES.join(', ')}.`, {
        field: 'drop_cause', allowed: DROP_CAUSES, outcome,
      });
    }
    if (outcome === 'dropped') ended.drop_cause = dropCause;
  }
  // Written only when true, so every existing ended record is byte-identical (and `keep_session` reads
  // as "not kept" everywhere it is absent — lib/program/lane-close.js#isClosedProgramLane included).
  if (keepSession) ended.keep_session = true;
  // The release rides the ENDED RECORD, in the same single `programLaneUpdate` — no schema
  // change, no second writer, and the binding column is left alone.
  if (adopted) ended.release = { at: ended.at, by: 'em', cause: 'adopted_end' };
  // A next_step FILES its follow-up (source_kind lane_end, source_ticket_id this lane) and stamps `ended.next_step = {followup_id}`; a waiver is stored verbatim as `ended.next_step_waiver`. Order is validate → file → end, so a refused end files nothing.
  const followups = deps.followups || createFollowups({ store: mutate });
  const filedNext = args.nextStep ? await fileLaneEndNextStep({ followups, lane, nextStep: args.nextStep, ended }) : null;
  if (filedNext && !filedNext.ok) throw refuse(filedNext.code, filedNext.message, filedNext.field ? { field: filedNext.field } : {});
  if (typeof args.nextStepWaiver === 'string' && args.nextStepWaiver.trim() !== '') ended.next_step_waiver = args.nextStepWaiver.trim();
  // Apply the ACCEPTED `unlanded_ack` — a `discard` rides the ended record verbatim, a `followup` files exactly one `unlanded_work` row. A store refusal travels back BEFORE the write, so nothing is written when filing fails.
  const unlandedRefusal = await applyUnlandedAck({ followups, lane, gate: unlandedGate, ended });
  if (unlandedRefusal) throw refuse(unlandedRefusal.code, unlandedRefusal.message, unlandedRefusal.field ? { field: unlandedRefusal.field } : {});
  try {
    await mutate('programLaneUpdate', { ticketId: lane.ticketId, endedJson: JSON.stringify(ended), updatedAt: ended.at });
  } catch (error) {
    await settleFiledFollowupOnFailure(followups, ended, lane.programId); // The honest record — a follow-up filed just before a failed end is settled `waived`, not left open (no cross-module transaction).
    throw error;
  }
  // `member_revision` is "bumped when label/charter repos/slug/ended change". Ending a
  // lane IS an `ended` change, and for a lane whose session lives on another machine that revision is
  // the value the member's claim mirrors — so the home bumps it here, exactly as `releaseLane` already
  // does for the release door. A local lane has no claim anywhere and is not bumped (nothing reads it).
  if (nonEmptyString(lane.machineId)) {
    await mutate('programLaneMemberRevisionBump', { ticketId: lane.ticketId, updatedAt: ended.at });
  }
  // A lane LAUNCHED on another machine runs on its box, so the BOX closes and
  // its worktree's marker is cleared there. The home records the same `remote` close verdict it always
  // did and skips the LOCAL marker clear — the marker is in the box's worktree, not this repo. An
  // unreachable box still ends the home lane and leaves ONE outbox row for the reconciler to re-send.
  if (nonEmptyString(lane.machineId) && !adopted && isLaunchedRemote(lane)) {
    const remoteEnd = await remoteLaneEnd(lane, {
      db, mutate, now: deps.now, deps, programId: lane.programId, callerSessionId,
      homeInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId() : '',
    });
    await recordLaneCloseOutcome(mutate, lane, ended, { state: 'remote' }, ended.at, outcomeDeps(deps, db, null));
    return { ok: true, ended: true, session: { state: 'remote' }, ...(remoteEnd.end_pending_remote ? { end_pending_remote: true } : {}) };
  }
  // The lane is over, so the worktree it was given stops being its lane. The marker in that worktree
  // names THIS ticket (lib/program/lane-marker.js), and the pre-commit hook reads it to pick the focused
  // pre-check tier — a marker left behind gates the NEXT lane to run there as a lane that no longer
  // exists. Only a git workspace CTM created for this lane alone is touched: an ADOPTED workspace is the
  // owner's own (lib/program/lane-workspace.js#prepareAdoptedWorkspace already clears a foreign marker
  // there) and a folder lane has no worktree and no marker at all. A failure here is REPORTED, never
  // fatal: the ended record is already written and the lane is over either way.
  const laneWorkspace = lane.placement && typeof lane.placement === 'object' ? lane.placement.workspace : null;
  const worktreePath = laneWorkspace && laneWorkspace.kind === 'git' && laneWorkspace.adopted !== true && nonEmptyString(laneWorkspace.path)
    ? String(laneWorkspace.path).trim()
    : '';
  // The lead policy: pre-clear marker read + diff signals; `deps` carries test seams.
  const laneEvidenceSnapshot = await snapshotLaneEvidence(worktreePath, deps);
  if (worktreePath) {
    const clearMarker = typeof deps.clearLaneMarker === 'function' ? deps.clearLaneMarker : clearLaneMarker;
    try {
      await clearMarker({ worktreePath });
    } catch (error) {
      // REPORT: a marker we could not clear costs the next lane a stricter gate at worst, never this end.
      console.error('[program-ops] could not clear the lane marker on lane end:', (error && error.message) || error);
    }
  }
  // An adopted lane NEVER reaches the closer — any outcome, `keep_session` or not. The
  // membership row goes (so the watchdog's synthetic-lane reader cannot re-adopt the session, and the
  // session is a plain session again), the release already stands on the ended record, and there is no
  // close verdict to write because nothing was closed. The EM cannot close the owner's own conversation;
  // the owner closes it from the UI.
  if (adopted) {
    const target = lane.ctmSessionId;
    if (target) await mutate('programMemberDelete', { ctmSessionId: target });
    // An ADOPTED lane never reaches the closer, so its ledger row is written here — the
    // same `recordLaneOutcome` the non-adopted path reaches through the lane-close writer below. Exactly
    // one row per end: this call, OR that one.
    await recordLaneOutcome(lane.ticketId, outcomeDeps(deps, db, laneEvidenceSnapshot));
    return { ok: true, session: { state: 'released' } };
  }
  // (after the store write, never before): close through the owner's own close, then
  // record its verdict. A kept lane is not touched, and the end stands either way.
  const session = keepSession
    ? { state: 'kept' }
    : await closeLaneSession(lane, { closeLaneRuntime: deps.closeLaneRuntime }, { mode: 'manual' });
  // The lane-close end writer records the ledger row from the ended record it just wrote
  // (lib/program/lane-close.js#recordLaneCloseOutcome). `deps` carries the caller's own reader bag and
  // clock, so the row is computed the way this request read the lane — never from a second reading.
  await recordLaneCloseOutcome(mutate, lane, ended, session, ended.at, outcomeDeps(deps, db, laneEvidenceSnapshot));
  return { ok: true, session };
}

// --- POST /api/programs/mine/end -------------------------------------------------------------------

// A program
// can END. Until this op existed `programs.state` was written once, as 'active', by the INSERT
// (lib/storage/program-store.js#programCreate), so a program whose work was over kept its EM awake
// forever — a stream of `main_diverged` alerts went to a 0-lane program on box-a.
//
//   Only the program's EM may end it. The program is the CALLER's own — its membership row, never
//       a body field (`requireEm`'s rule, restated here because this op has no ticket to resolve it
//       from). The idempotent answer needs the second read: a retry AFTER the end has no membership row left, so the
//       program's own `em_ctm_session_id` answers which program a session may still see as ended.
//   Open lanes block: any lane with `ended_json IS NULL` refuses the call `lanes_open` (409),
//       listing {ticket_id, slug}. No cascade flag, no implicit orphaning.
//   Idempotent terminal: an already-ended program answers `already_ended:true` and writes
//       NOTHING; no path in this module writes `state` back to 'active'.
//   Recorded: state='ended', ended_at, ended_json {at, by:'em', outcome, reason}. Program, lane,
//       report and event rows are kept — a close is a transition, never a delete.
//   Releases in one fixed order (b..e best-effort, each reported in `released.errors[]`).
//   A non-active program has no EM target (lib/program/events.js#emTargetFor's job).
//   A consequence of the release: with the membership row gone the same session may `program_start` again.
const PROGRAM_END_OUTCOMES = Object.freeze(['completed', 'dropped']);
const PROGRAM_END_REASON_MAX = 500;

/** The release tally. Every step of the release is best-effort and reported here; none of them can unsay it. */
function emptyRelease() {
  return { events_cancelled: 0, watches_removed: 0, grants_revoked: 0, members_deleted: 0, errors: [] };
}

function releaseReport(released, step, error) {
  // REPORT: the end itself already stands (the row is the truth); a failed release step is
  // recorded in the response and logged, never thrown — a half-released program is still ended.
  console.error(`[program-end] ${step} failed:`, (error && error.message) || error);
  released.errors.push({ step, message: String((error && error.message) || error) });
}

/**
 * The program's own still-open grants. Ad-hoc read (store-read.js has no program-scoped grant
 * reader) and fail-soft: a database with no `program_grants` table simply has none to revoke.
 */
function openGrantIdsOf(db, programId) {
  try {
    return db.prepare("SELECT id FROM program_grants WHERE program_id = ? AND state IN ('pending','active') ORDER BY created_at ASC, id ASC")
      .all(String(programId)).map((row) => String(row.id));
  } catch {
    return []; // expected: no program tables on this handle — nothing can be pending
  }
}

/** One live watch off, one `program.unwatch` notice — the SAME notice program_unwatch sends. */
async function releaseOneWatch(deps, { programId, programLabel: label, target }) {
  const removed = await requireMutate(deps)('programWatchRemove', {
    programId, ctmSessionId: target, removedAt: toIso(deps.now),
  });
  // A watch bound to another
  // machine is told through `program.notice`, routed by the ROW's machine — never as a local event.
  const machineId = String((removed && removed.machineId) || '');
  if (machineId) {
    await enqueueWatchEvent(deps, {
      programId, programLabel: label, target, kind: 'program.notice',
      payload: watchNoticePayload({ programId, programLabel: label, machineInstanceId: machineId, kind: 'program.unwatch' }),
    });
  } else {
    await enqueueWatchEvent(deps, { programId, programLabel: label, target, kind: 'program.unwatch' });
  }
  return Number((removed && removed.changes) || 0);
}

/**
 * The release steps, in order: settle the program's pending events, withdraw its live watches (+notice),
 * revoke its pending/active grants, drop its memberships. Each step is its own best-effort unit.
 * @returns {Promise<{events_cancelled:number, watches_removed:number, grants_revoked:number, members_deleted:number, errors:Array<{step:string,message:string}>}>}
 */
async function releaseProgram(programId, label, reason, deps) {
  const released = emptyRelease();
  const step = async (name, run) => {
    try {
      return await run();
    } catch (error) {
      releaseReport(released, name, error);
      return null;
    }
  };

  // (b) BEFORE the unwatch notices below, so those notices are written after the sweep and stay
  // pending (that order is what makes "the watched session is told" true). The same op also carries:
  // the program's ROLE mail to its member and lane sessions is settled `target_gone` / `program_ended`
  // too (program-store.js#cancelProgramPendingEvents), so nothing expires into a dead role.
  const cancelled = await step('events_cancelled', () => requireMutate(deps)('programEventsCancelPending', { programId, lastError: 'program_ended' }));
  released.events_cancelled = Number((cancelled && cancelled.changes) || 0);

  // (c) The `program.unwatch` notices written here are the ONLY rows allowed after the cancel
  // above — a watch is not a role, so the ended program's own "you are no longer watched" notice still
  // delivers. Every LIVE watch (programWatchList's default excludes an already-removed one).
  const listed = await step('watch_list', () => requireMutate(deps)('programWatchList', { programId }));
  for (const watch of (listed && listed.watches) || []) {
    const changes = await step('watches_removed', () => releaseOneWatch(deps, { programId, programLabel: label, target: watch.ctmSessionId }));
    released.watches_removed += Number(changes) || 0;
  }

  // (d) The owner's go is withdrawn through the grants surface's OWN rule, never by writing the
  // state column here: `by:'program_end'` lands in result_json.revoked_by. A caller with no grants
  // surface (a unit caller) still ends the program — and the leftover grants are reported, not hidden.
  const grants = deps.grants && typeof deps.grants.revokeGrant === 'function' ? deps.grants : null;
  const openGrants = openGrantIdsOf(requireDb(deps), programId);
  if (openGrants.length && !grants) {
    releaseReport(released, 'grants_revoked', new Error(`${openGrants.length} open grant(s) left behind: no grants surface is wired`));
  }
  for (const id of openGrants) {
    if (!grants) break;
    const revoked = await step('grants_revoked', () => grants.revokeGrant({ id, by: 'program_end', reason }));
    if (revoked && revoked.ok) released.grants_revoked += 1;
  }

  // (e) The memberships go LAST: until they do, the program still stamps for its sessions, and the
  // "start again" is measured by exactly this row.
  const members = await step('members_deleted', () => requireMutate(deps)('programMembersDeleteByProgram', { programId }));
  released.members_deleted = Number((members && members.changes) || 0);
  return released;
}

/**
 * The flip + the release, shared by the EM's own `program_end` and by the OWNER's
 * close of an EM (`lib/program/program-close.js`). The CALLER owns the checks — who may end it, why,
 * and whether an open lane blocks it; this
 * function owns only "make the row the truth, then release".
 *
 * The flip is ONE statement guarded on `state = 'active'`, inside the store's serialized owner
 * mutation, so N concurrent callers change exactly one row between them and the losers
 * (`changes: 0`) write nothing else — no second unwatch notice, no second revoke.
 *
 * @param {{programId:string, ended:{at:string, by:'em'|'owner', outcome:string, reason:string, leftLanes?:string[]}, label?:string}} args
 *   `label` is the label the caller already resolved; omitted, it is read here.
 * @param {{db:object, mutate:Function, now?:Function, grants?:{revokeGrant:Function}}} deps
 * @returns {Promise<{flipped:boolean, programId:string, ended:object|null, released:object}>}
 *   `flipped:false` means another caller won the race (or the row was already terminal) and NOTHING
 *   was written; `ended` then carries the winner's record when the row has one.
 */
async function _endProgramCore({ programId, ended, label } = {}, deps = {}) {
  const db = requireDb(deps);
  const id = String(programId || '');
  const flip = await requireMutate(deps)('programUpdate', {
    id, state: 'ended', endedAt: ended.at, endedJson: JSON.stringify(ended), updatedAt: ended.at, fromStates: ['active'],
  });
  if (!flip || Number(flip.changes) !== 1) {
    const current = getProgram(db, id);
    return { flipped: false, programId: id, ended: (current && current.endedRecord) || null, released: emptyRelease() };
  }
  const program = label ? null : getProgram(db, id);
  const programLabelText = label || (program && program.label) || programLabel({ id });
  const released = await releaseProgram(id, programLabelText, ended.reason, deps);
  return { flipped: true, programId: id, ended, released };
}

/**
 * The program this caller OWNS. Normally its `program_members` row. A caller whose row is
 * already gone (`ended_json`) is still the EM of the program it ended — `programs.em_ctm_session_id`
 * is the durable record of that — so a second, sequential call can answer the idempotent
 * `already_ended` instead of a misleading `not_member`. The newest one wins if a session ended
 * more than one program.
 * @returns {string|null}
 */
function endedProgramOf(db, callerSessionId) {
  try {
    const row = db.prepare("SELECT id FROM programs WHERE em_ctm_session_id = ? AND state = 'ended' ORDER BY ended_at DESC, rowid DESC LIMIT 1")
      .get(String(callerSessionId));
    return row ? String(row.id) : null;
  } catch {
    return null; // expected: no programs table on this handle — no program can be the caller's own
  }
}

/** The idempotent answer: the terminal program, and nothing written. */
function alreadyEnded(programId, record) {
  return { ok: true, already_ended: true, program_id: programId, ended: record || null, released: emptyRelease() };
}

/**
 * `program_end` (EM only). Ends the caller's own program.
 * @param {{callerSessionId:string, outcome:'completed'|'dropped', reason:string}} args
 * @param {{db:object, mutate:Function, now?:Function, grants?:{revokeGrant:Function}, router?:object}} deps
 * @returns {Promise<{ok:true, already_ended:boolean, program_id:string, ended:object|null, released:object}>}
 * @throws {ProgramError} caller_unresolved(401) | not_member(404) | not_em(403) | invalid_request(400)
 *   | lanes_open(409, {lanes:[{ticket_id,slug}]})
 */
async function endProgram(args = {}, deps = {}) {
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'program_end needs the caller session identity.', {});

  // The caller's OWN membership row decides which program this is (and whether it may end it) —
  // never a body field. A sequential retry is resolved by the program's own EM column, because
  // the release has already deleted the membership row by then.
  const member = memberOf(db, callerSessionId);
  if (member && member.role !== 'em') {
    throw refuse('not_em', 'Only the program EM may end it.', { ctmSessionId: callerSessionId, program_id: member.programId });
  }
  const ownedEndedId = member && member.programId ? null : endedProgramOf(db, callerSessionId);
  if (!member && !ownedEndedId) {
    throw refuse('not_member', 'This session is not in a program.', { ctmSessionId: callerSessionId });
  }
  const programId = String((member && member.programId) || ownedEndedId);
  const program = getProgram(db, programId);
  if (!program) throw refuse('program_not_found', 'Unknown program.', { program_id: programId });

  const outcome = String(args.outcome || '').trim();
  if (!PROGRAM_END_OUTCOMES.includes(outcome)) {
    throw refuse('invalid_request', `outcome must be one of ${PROGRAM_END_OUTCOMES.join(', ')}.`, { field: 'outcome' });
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!reason) throw refuse('invalid_request', 'program_end needs a reason.', { field: 'reason' });
  if (reason.length > PROGRAM_END_REASON_MAX) {
    throw refuse('invalid_request', `reason is capped at ${PROGRAM_END_REASON_MAX} characters.`, { field: 'reason' });
  }

  // Already terminal — zero writes, whatever brought us here (a retry, or the row flipped while
  // this call was being made; the atomic flip below is what arbitrates the racing case).
  if (program.state !== 'active') return alreadyEnded(programId, program.endedRecord);

  // An open lane blocks the end before ANY row is touched — the EM ends lanes first.
  const open = listLanes(db, programId).filter((lane) => !lane.ended);
  if (open.length) {
    throw refuse('lanes_open', `This program still has ${open.length} open lane(s); end them first (program_lane_end).`, {
      program_id: programId,
      lanes: open.map((lane) => ({ ticket_id: lane.ticketId, slug: lane.slug })),
    });
  }

  // The flip is ONE statement guarded on `state = 'active'` (see _endProgramCore), so the
  // losers (changes: 0) write nothing else — no second unwatch notice, no second revoke.
  const ended = { at: toIso(deps.now), by: 'em', outcome, reason };
  const core = await _endProgramCore({ programId, ended, label: program.label || programLabel(program) }, deps);
  if (!core.flipped) return alreadyEnded(programId, core.ended || program.endedRecord);
  // The release steps, in order, after the row is the truth.
  return { ok: true, already_ended: false, program_id: programId, ended, released: core.released };
}


// --- POST /api/programs/:id/adopt ------------------------------------------------------------------
//
// Module split: the adopt paths and their private helpers now live in
// lib/program/program-adopt.js — this file keeps the doors. They are re-exported below unchanged, so
// every existing caller is untouched; the module's one dependency on this file (the program's
// `lane.message` writer) is handed in here, and `staleMembershipReason` is re-exported for
// lib/program/peer-handlers.js, which has always imported it from this module.

/** The adopt module's deps: the caller's own bundle plus the ONE writer it must not own. */
function adoptDeps(deps) {
  return { ...deps, enqueueLaneMessage: (opts) => enqueueLaneMessage(deps, opts) };
}

async function adoptSession(args = {}, deps = {}) {
  return programAdopt.adoptSession(args, adoptDeps(deps));
}

async function adoptLocalSession(args = {}, deps = {}, ctx = {}) {
  return programAdopt.adoptLocalSession(args, adoptDeps(deps), ctx);
}

// --- POST /api/programs/lanes/:ticket/release ------------------------------------------------------

/**
 * Release a lane — the EM takes an adopted session OUT of the program. The membership row is
 * deleted (so the session is a plain session again and can be adopted anew), the lane is marked ended
 * `dropped`, and the released session is told once, in a `lane.message`, why.
 * @returns {Promise<{released:true}>}
 * @throws {ProgramError} not_em | lane_unknown | reason_required
 */
async function releaseLane(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  requireEm(db, callerSessionId, lane.programId);
  const reason = nonEmptyString(args.reason) ? String(args.reason).trim() : '';
  if (!reason) throw refuse('reason_required', 'program_lane_release needs a reason.', { field: 'reason' });

  // The lane ends first: a row that is memberless but still live is exactly the state the board must
  // never see. `programLaneUpdate` is the same lane-end op `laneEnd` uses — there is no second writer.
  // Releasing is the RELEASE verb, so the ended record says so — `release {at, by:'em',
  // cause:'lane_release'}` — in the very same write. "The session keeps running; only its membership
  // goes" is now a fact on the row rather than a comment, which is what stops the follow-through
  // (lib/program/watchdog-lane-steps.js#closeStep) from closing a session this lane no longer owns.
  const ended = { at: toIso(deps.now), by: 'em', outcome: 'dropped', reason };
  ended.release = { at: ended.at, by: 'em', cause: 'lane_release' };
  await mutate('programLaneUpdate', { ticketId: lane.ticketId, endedJson: JSON.stringify(ended), updatedAt: ended.at });
  // The release is this module's SECOND `ended_json` writer, so it records the ledger row
  // too (a release with no failure code stays `unmeasured` — an EM decision is never a model failure).
  await recordLaneOutcome(lane.ticketId, outcomeDeps(deps, db));

  const target = lane.ctmSessionId;
  // The session keeps running; only its membership goes. A lane whose session is gone (or was never
  // recorded) still releases — there is simply nobody to write to and nobody to notify.
  if (target) await mutate('programMemberDelete', { ctmSessionId: target });
  const program = getProgram(db, lane.programId);
  // When the session lives on ANOTHER machine, the home's member row is only
  // half the release — that machine's `program_member_claims` row is its own truth, so it is told.
  // The home writes the `program.release` outbox row and bumps the lane's `member_revision` (the value
  // the member's claim mirrors). DELIVERING a program_events row to a remote target is the remote
  // drain's job, so here the row is written and waits `pending` — and the lane.message below is
  // the same shape of promise for the same reason.
  if (target && nonEmptyString(lane.machineId)) {
    const label = program ? program.label || programLabel(program) : getProgramLabel(db, lane.programId);
    await enqueueReleaseNotice(deps, {
      programId: lane.programId,
      target,
      text: `released from program "${label}" (${lane.programId}): ${reason}`,
    });
    await mutate('programLaneMemberRevisionBump', { ticketId: lane.ticketId, updatedAt: ended.at });
  }
  if (target) {
    // The notice names the program by its LABEL (the EM session's title) and also
    // carries the program ID, so the label is never the only handle for a session reading this.
    const label = program ? program.label || programLabel(program) : getProgramLabel(db, lane.programId);
    await enqueueLaneMessage(deps, {
      programId: lane.programId,
      target,
      // The EM that released the lane is the caller (requireEm above).
      from: callerSessionId,
      notice: 'release', // Exempts the release: the released session is the one reader this notice has
      text: `released from program "${label}" (${lane.programId}): ${reason}`,
    });
  }
  return { released: true };
}

/** The one lane count a board/route helper may want without re-reading the store twice. */
function lanesOf(db, programId) {
  return listLanes(db, programId);
}

// --- POST /api/programs/lanes/:ticket/model --------------------------------------------------------

// The EM's model change for ONE lane. It is never applied
// mid-turn: the request is recorded on the lane row (in `model_choice.pending`, the JSON column the
// store already owns) and `lib/program/escalation.js#applyReportBoundary` applies it when the lane's
// next report arrives. An `economy` request must still pass the rule, and its refusal carries the
// rule's own reason.
const LANE_MODEL_TIERS = Object.freeze(['default', 'economy']);

/**
 * `program_lane_model` (EM only).
 * @returns {Promise<{scheduled_at_next_boundary:true}>}
 */
async function laneModel(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  if (lane.ended) throw refuse('lane_ended', 'This lane has ended; its model can no longer change.', { ticket_id: ticketId });
  requireEm(db, callerSessionId, lane.programId);
  const tier = String(args.tier || '').trim();
  if (!LANE_MODEL_TIERS.includes(tier)) throw refuse('invalid_request', `tier must be one of ${LANE_MODEL_TIERS.join(', ')}.`, { field: 'tier' });
  const reason = nonEmptyString(args.reason) ? String(args.reason).trim() : '';
  if (!reason) throw refuse('reason_required', 'program_lane_model needs a reason.', { field: 'reason' });

  const program = getProgram(db, lane.programId);
  const protectedPaths = Array.isArray(program && program.charter && program.charter.protected_paths)
    ? program.charter.protected_paths : [];
  const rulings = activeRulings(db, ['global', lane.programId]);
  // Normalise the declared scope ONCE, here where it enters the door —
  // against THIS lane's effective root — so the rule reads one spelling and an absolute `<repoRoot>/…`
  // cannot dodge a protected glob. PURE and non-refusing (a path outside the root or with `..` is kept).
  const scopePaths = normalizeScopePaths(args.scope_paths, lane.repoRoot);
  const delegateDefault = typeof deps.delegateDefault === 'function'
    ? deps.delegateDefault(lane.harness)
    : (deps.delegateDefault && typeof deps.delegateDefault === 'object' ? deps.delegateDefault : null);

  // The rules path's own two inputs ride the EM's request too —
  // the needs the EM declared (steps 3/4/5 match need-keyed rules only against a declared need) and the
  // rules themselves (pre-fetched by the caller, or a `fetchRoutingRules` dep for `recommendLaneModel` to
  // read through). Both are absent on an unwired CTM, so the validation is exactly today's.
  const needs = Array.isArray(args.needs) ? args.needs.filter((need) => typeof need === 'string' && need.trim()) : [];
  const rulesInput = {
    ticketId: lane.ticketId,
    needs,
    rules: Array.isArray(args.rules) ? args.rules : undefined,
    fetchRoutingRules: typeof deps.fetchRoutingRules === 'function' ? deps.fetchRoutingRules : undefined,
    // The EM's own session id is the rule read's recall session — the
    // `parent_agent_session_id` `packages/agent/lib/agent-memory-tools.js#callerSessionId` reads first, so the
    // read resolves this EM's scope exactly as its per-prompt recall does.
    sessionId: callerSessionId || undefined,
  };

  if (tier === 'economy') {
    // The rule still decides: an ineligible lane is refused with the rule's reason, never downgraded.
    await recommendLaneModel({
      harness: lane.harness, laneClass: lane.laneClass, scopePaths, protectedPaths, rulings,
      delegateDefault, routeHealth: deps.routeHealth, modelTier: 'economy', ...rulesInput,
    }, deps.staffingDeps || {});
  }

  const at = toIso(deps.now);
  const pending = {
    tier, reason, at, by: callerSessionId, scopePaths, protectedPaths, rulings,
    // The declared needs and the pre-fetched rules are recorded ON the pending choice, so
    // the boundary that applies it (lib/program/escalation.js#applyPendingChoice) re-evaluates with the
    // SAME evidence — never a second, later read that could disagree. Omitted when empty, so a pending
    // row written without them stays byte-for-byte what it was.
    ...(needs.length ? { needs } : {}),
    ...(Array.isArray(args.rules) ? { rules: args.rules } : {}),
  };
  const modelChoice = { ...(lane.modelChoice && typeof lane.modelChoice === 'object' ? lane.modelChoice : {}), pending };
  await mutate('programLaneUpdate', { ticketId: lane.ticketId, modelChoiceJson: JSON.stringify(modelChoice), updatedAt: at });
  return { scheduled_at_next_boundary: true };
}

module.exports = {
  startProgram,
  laneMessage,
  // CTM's own lane delivery, below the EM-caller authority check.
  deliverToLane,
  // The ONE lane-message writer, exported so the
  // refusal door (lib/program/lane-denial-door.js) sends its one `lane.message` through this same function
  // instead of a second copy of the payload rules. `deps` is the caller's own bundle, as always.
  enqueueLaneMessage,
  // The EM's answer door, beside the lane message it delivers through.
  laneAnswer,
  // The EM's approval door, beside the answer door it is modelled on.
  laneApproval,
  // The EM's own resume door, beside the message door it wakes a lane for.
  laneResume,
  // The OWNER's program-scoped
  // "resume the EM" door — the closed EM relaunched under its own id, beside the lane door above.
  emResume,
  laneEnd,
  endProgram,
  // The flip+release shared with the
  // owner's close of an EM (lib/program/program-close.js) — one end transaction, two callers.
  _endProgramCore,
  adoptSession,
  // The local half of `program_adopt`, exported so `continueLocally` adopts the
  // session it forked through this one path instead of a second copy of it.
  adoptLocalSession,
  // adopt-ended-lane: the ONE spelling of "this membership row is a leftover, not a
  // membership", shared with lib/program/peer-handlers.js#alreadyMemberHere so the member machine's own
  // check frees the same rows the home does, for the same reasons.
  staleMembershipReason,
  releaseLane,
  sessionExistsIn,
  laneModel,
  unsetStaffingPairs,
  staffingSnapshot,
  lanesOf,
  LANE_END_OUTCOMES,
  LANE_MODEL_TIERS,
  CHARTER_FIELDS,
  PROGRAM_END_OUTCOMES,
  PROGRAM_END_REASON_MAX,
};
