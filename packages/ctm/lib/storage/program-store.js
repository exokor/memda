'use strict';

// The program store's writer. Lives in lib/storage/ (an approved owner-execution zone) because every
// statement runs INSIDE the DB-owner worker: db.js binds `mutate` as the single
// DB_OWNER_MUTATION_ACTIONS entry `programStoreMutate`, so the serving process
// (lib/api/programs.js) calls `dbModule.programStoreMutate(op, args)` and never holds a write
// handle itself — the exact shape lib/storage/session-edit-paths-store.js already uses.
//
// ONE ACTION, ONE OP VOCABULARY. One owner-mutation surface, so the closed switch
// below is the ENTIRE write/read vocabulary of the program store; a caller cannot smuggle SQL or a
// table name through it. The tables are ensure-only (lib/migrations/v64-program-store.js, no ladder
// step), created the first time a program write (or a board read, which ensures through
// ensureProgramStore) touches a handle.
//
// IDS are minted here when the caller does not supply one: programs `prg_` + 16 hex, lanes `lane_` +
// 16 hex, rulings `rul_` + 16 hex (crypto.randomBytes(8)).

const crypto = require('node:crypto');
const { ensureProgramStoreSchema } = require('../migrations/v64-program-store');
const { ensureProgramPeer } = require('../migrations/v66-program-peer');
// The two machine columns the remote ask adds to session_asks
// (v64 owns the CREATE TABLE, so they arrive as guarded ALTERs on the same ensure path as v66's).
const { ensureSessionAskMachines } = require('../migrations/v67-session-ask-machines');
// The machine column a REMOTE
// watch adds to program_watches (v64 owns the CREATE TABLE, so it arrives as a guarded ALTER on the
// same ensure path as v67's).
const { ensureProgramWatchMachine } = require('../migrations/v68-program-watch-machine');
// The six provenance columns a
// design rule needs (v64 owns the CREATE TABLE, so they arrive as guarded ALTERs on the same ensure
// path as v67's/v68's).
const { ensureRulingProvenance } = require('../migrations/v69-ruling-provenance');
// The question ledger —
// `program_reports.decision_json` plus `program_questions`. Same ensure-only path, strictly after
// v64's two parent tables.
const { ensureProgramQuestions } = require('../migrations/v68-program-questions');
// The durable EM->owner question
// record (owner_questions + its open index). v64's ensure path is its only creator — no ladder step,
// the same shape as v67/v68 above.
const { ensureOwnerQuestions } = require('../migrations/v70-owner-questions');
// The one ensure-only `program_lanes`
// column a lane brief's delivery state needs (`brief_json`). Same ensure-only path as v67..v70.
const { ensureProgramLaneBrief } = require('../migrations/v73-program-lane-brief');
// The six membership ops live in their own module so this file's `createProgramStore` stays inside its own-line budget (tools/file-size-lint.js function-size view).
const { createProgramPeerOps } = require('./program-peer-store');
// The four owner-question writes live
// in their own module for the same reason — `createProgramStore` stays inside its own-line budget.
const { createOwnerQuestionOps } = require('./program-owner-question-store');
// The per-target claim and its
// ride-claim filter renderer, lifted out whole so THIS file stays inside its own 1500-line cap
// (tools/file-size-lint.js file-size view). Behaviour is byte-identical — the factory below receives the
// very helpers the claim used to capture.
const { createProgramEventClaimOps } = require('./program-event-claim');
// The session-ask settle — now
// carrying the asker's reply in the SAME transaction — lifted out whole so THIS file stays inside its
// own 1500-line cap (tools/file-size-lint.js file-size view). Behaviour is the earlier settle plus the
// new optional `reply`; the factory below receives the very helpers the settle used to capture.
const { createProgramAskSettleOps } = require('./program-ask-settle');
// The guarded grant-consume
// transaction, lifted out whole so THIS file stays inside its 1500-line cap and `createProgramStore`
// inside its own-line budget. Behaviour is byte-identical — the delegation below hands it the very
// helpers the op used to capture.
const { consumeGrantRow } = require('./program-grant-consume'); const { createPublicationHoldOps } = require('./program-publication-hold-store'); const { createFollowupOps } = require('./program-followup-store'); const { withdrawLaneQuestions } = require('../program/lane-question-settle'); // the hold's ONE write; the program follow-up record's four ops; the lane-end write withdraws the lane's open questions

const PROGRAM_OPS = Object.freeze([
  'programCreate',
  'programUpdate',
  'programLaneCreate',
  'programLaneUpdate',
  // The ONE
  // writer of `program_lanes.ctm_session_id` — a compare-and-swap on the expected value. It sits
  // beside `programLaneUpdate` because that op no longer accepts a `ctmSessionId` key at all.
  'programLaneRebind',
  'programReportAppend',
  'programMemberUpsert',
  'programRulingAdd',
  'programRulingRevoke',
  'programEventEnqueue',
  'programEventClaim',
  // The per-TARGET claim the inbox path uses —
  // every pending row for one session, whatever its own backoff timer says.
  'programEventClaimForTarget',
  'programEventSettle',
  // The owner's grant. Create / move state / consume — the write vocabulary a grant
  // needs; every other read (grantee check, target compare) is a plain SELECT in lib/program/grants.js.
  'programGrantCreate',
  'programGrantSetState',
  'programGrantConsume',
  // The EM's open question — open
  // (dedupe inside the op), close, the re-key, the reminder booking, + `ownerQuestionRecordAnswer`
  // (the delivered answer, row kept open). Reads are plain SELECTs — this process holds no write handle.
  'ownerQuestionOpen',
  'ownerQuestionClose',
  'ownerQuestionRecordAnswer',
  'ownerQuestionNotePrompt',
  'ownerQuestionMarkReminded',
  // The program BATCH vocabulary — open one, add a handed-in member, close it
  // with a reason, and the two state setters the integrator will drive (batch lifecycle, member
  // merged/ejected/landed). Reads live in lib/program/store-read.js.
  'programBatchOpen',
  'programBatchAddMember',
  'programBatchClose',
  'programBatchSetState',
  'programBatchMemberSetState',
  // The member row an EM's
  // `program_lane_release` deletes. There was no member delete in the vocabulary before, which is
  // exactly why an adopt could not be undone.
  'programMemberDelete',
  // The two writes an
  // END needs — settle every still-pending event of the program, and drop all of its memberships.
  'programEventsCancelPending',
  'programMembersDeleteByProgram',
  // The session ask/reply rows. The three writes are the ask state machine's
  // transitions (create -> delivered -> settled, settled only from queued/delivered); the three reads
  // ride the same closed switch because the serving process holds no SQL of its own (see the header).
  'sessionAskCreate',
  'sessionAskMarkDelivered',
  'sessionAskSettle',
  'sessionAskGet',
  'sessionAskList',
  'sessionAskOpenCount',
  // The ORIGIN's shadow-row binding — the remote ask's target answers
  // with its own instance id and the shadow is pinned to it, guarded so a second answer cannot move it.
  'sessionAskBindRemote',
  // The /sa watch list. One
  // write pair (add — which un-removes — and remove) plus the read the EM's route and the board use.
  // A watch is deliberately NOT a membership row: nothing here touches program_members.
  'programWatchAdd',
  'programWatchRemove',
  'programWatchList',
  // The
  // two-sided membership. The HOME writes its lane + members row + join outbox event in one
  // transaction (`programAdoptRemote`) and moves the saga state (`programLaneJoinState`,
  // `programAdoptCompensate`); the MEMBER writes its claim + inbox + relay event in one transaction
  // (`programClaimApply`, `programClaimRelease`). Six ops, one owner mutation, no second writer —
  // the sixth (`programLaneMemberRevisionBump`) is the "bumped when label/charter repos/slug/
  // ended change" writer, atomic so two ends of the same lane cannot lose a revision.
  'programAdoptRemote',
  'programLaneJoinState',
  'programAdoptCompensate',
  'programClaimApply',
  'programClaimRelease',
  'programLaneMemberRevisionBump',
  // The member's delivery inbox write and the home drain's lease release.
  'programInboxApply',
  'programEventReleaseLease',
  // The reconciler's own
  // two writes — the member applying the home's digest answers to its claims (both the newer fields and
  // the 'released' drop), and the inbox's 30-day retention sweep.
  'programClaimDigestApply',
  'programInboxPrune',
  // The "continued from"
  // link a fork records on its OWN session row — the column (ctm_sessions.continued_from_session_id)
  // had no writer, and the source session stays a plain non-member session.
  'programContinuedFromSet',
  // The question ledger's two writes
  // and its one read — insert one question, settle exactly one open row (the `changes` bit is the
  // "this row settled once" gate every sender reads), and list the open rows a caller may see.
  'programQuestionInsert',
  'programQuestionSettle',
  'listOpenQuestions', 'programFollowupAdd', 'programFollowupGet', 'programFollowupList', 'programFollowupUpdate', 'programPublicationHoldSet', // the follow-up record (add/get/list/update); the publication hold's ONE write (set/release)
]);

const PROGRAM_STATES = Object.freeze(['active', 'paused', 'ended']);
const EVENT_STATES = Object.freeze(['pending', 'delivered', 'target_gone']);
const GRANT_STATES = Object.freeze(['pending', 'active', 'consumed', 'expired', 'revoked', 'denied']);
// The owner question's three states, and (separately) the two a close
// may move it TO — 'open' is never an argument to a close.
const OWNER_QUESTION_STATES = Object.freeze(['open', 'answered', 'withdrawn']);
const OWNER_QUESTION_CLOSE_STATES = Object.freeze(['answered', 'withdrawn']);
// The batch lifecycle and its member states, exactly the two CHECK lists the schema declares.
const BATCH_STATES = Object.freeze(['open', 'closed', 'integrating', 'gating', 'landing', 'landed', 'failed']);
const BATCH_MEMBER_STATES = Object.freeze(['pending', 'merged', 'ejected', 'landed']);
// The ask state machine.
const ASK_STATES = Object.freeze(['queued', 'delivered', 'answered', 'needs_owner', 'declined', 'unanswered', 'expired']);
// The states an ask may be settled INTO, and (separately) the states a settle may move FROM.
const ASK_SETTLE_STATES = Object.freeze(['answered', 'needs_owner', 'declined', 'unanswered', 'expired']);
const ASK_OPEN_STATES = Object.freeze(['queued', 'delivered']);
// parked-ask (B): the constant program id asks ride under — lib/program/session-asks.js#ASK_PROGRAM_ID.
// A settled ask must also cancel its still-pending delivery row, and the cancel is keyed by this id in
// the same transaction as the settle.
const ASK_PROGRAM_ID = 'session-asks';
const EVENT_MAX_LEASE_MS = 24 * 60 * 60 * 1000;
// The per-target claim's default page. The same
// 200 lib/program/events.js#CLAIM_LIMIT uses, so one inbox take and one drain tick see the same world.
const EVENT_CLAIM_LIMIT = 200;
// The saga state on program_lanes and the claim state.
const JOIN_STATES = Object.freeze(['joining', 'active', 'join_failed']);
const CLAIM_STATES = Object.freeze(['active', 'released']);
// The two ruled-length text
// columns. The DOOR (lib/api/programs/parts/02-handle-post.js) refuses a context outside [20, 400]; the
// store clips both defensively so a direct caller can never write an unbounded column. A reason is a
// sentence, never refused — only clipped.
const RULING_CONTEXT_MAX = 400;
const RULING_REASON_MAX = 400;

// Columns programLaneUpdate may touch. The map is camelCase arg -> snake_case column; the CHECK
// columns (lane_class / why_session / harness) are validated by SQLite itself.
//
// `ctm_session_id` is NOT
// here. The lane's session binding is the one column with an invariant attached (one live session per
// lane), so it moves only through `programLaneRebind`'s compare-and-swap — and an updater that
// still names it is refused loudly (programLaneUpdate) rather than silently ignored.
const LANE_UPDATE_COLUMNS = Object.freeze({
  slug: 'slug',
  title: 'title',
  laneClass: 'lane_class',
  whySession: 'why_session',
  scopeMd: 'scope_md',
  sourceMd: 'source_md',
  repoRoot: 'repo_root',
  machineId: 'machine_id',
  harness: 'harness',
  modelChoiceJson: 'model_choice_json',
  placementJson: 'placement_json',
  waitingOnJson: 'waiting_on_json',
  stallCount: 'stall_count',
  deliveryError: 'delivery_error',
  endedJson: 'ended_json',
  // The two ensure-only columns v66-program-peer.js reconciles onto program_lanes.
  joinState: 'join_state',
  memberRevision: 'member_revision', doneCriteriaJson: 'done_criteria_json', reviewJson: 'review_json', // the review-worker verdict columns
  briefJson: 'brief_json', // lane brief delivery state; ensure-only, v73
});

const PROGRAM_UPDATE_COLUMNS = Object.freeze({
  title: 'title',
  state: 'state',
  emCtmSessionId: 'em_ctm_session_id',
  charterJson: 'charter_json',
  charterVersion: 'charter_version',
  endedAt: 'ended_at',
  // The durable
  // {at, by, outcome, reason}. The column is ensure-only (lib/migrations/v66-program-peer.js).
  endedJson: 'ended_json',
});

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function storeError(code, message, extra = {}) {
  const error = new Error(message);
  error.name = 'ProgramStoreError';
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function requireString(value, name) {
  const text = value === null || value === undefined ? '' : String(value);
  if (!text) throw storeError('invalid_args', `${name} is required`, { field: name });
  return text;
}

function toIso(value) {
  if (value === undefined || value === null) return new Date().toISOString();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function toInt(value, fallback = null) {
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

/** `closed_reason` / the sha columns / `decision_json` are TEXT: an absent value is NULL, never 'null'. */
function nullableText(value) {
  return value === undefined || value === null ? null : String(value);
}

/** A JSON column written from a value that may already be a string: '' and absent fall back, else text. */
function jsonColumn(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** An optional machine instance id: absent/blank writes NULL (NULL = local). */
function optionalText(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/** A revoke reason is a sentence, never a transcript — CLIPPED at `max`, not refused. */
function clippedText(value, max) {
  const text = optionalText(value);
  return text === null || text.length <= max ? text : text.slice(0, max);
}

/** The INSERT's trailing machine pair — NULL = local, so a caller
 *  naming no machine writes exactly the row this op wrote before. */
function askMachineColumns(args = {}) {
  return [optionalText(args.fromMachineInstanceId), optionalText(args.toMachineInstanceId)];
}

/** The same two ends read back off a row, camelCase ('' = local). */
function askMachineFields(row) {
  const text = (value) => (value === undefined || value === null ? '' : String(value));
  return { fromMachineInstanceId: text(row.from_machine_instance_id), toMachineInstanceId: text(row.to_machine_instance_id) };
}

// The process-wide ensure memory. Keyed by the HANDLE OBJECT, not the path: a re-opened / re-routed
// handle is ensured again, and a hook/burst of program writes costs one DDL exec, not one per row.
const _ensured = new WeakSet();

/** Create the program tables on `db` if this handle has not done so yet. Idempotent; returns `db`. */
function ensureProgramStore(db) {
  if (!db || _ensured.has(db)) return db;
  ensureProgramStoreSchema({ getDb: () => db });
  // The two-sided membership tables and the two program_lanes columns. Strictly
  // AFTER v64 — v66's guarded ALTER needs program_lanes to exist, and v64 owns that CREATE TABLE.
  ensureProgramPeer(db);
  // The same ordering rule — v67's guarded ALTER needs v64's session_asks.
  ensureSessionAskMachines(db);
  // And v68's guarded ALTER needs v64's program_watches.
  ensureProgramWatchMachine(db);
  // And v69's guarded ALTERs need v64's program_rulings.
  ensureRulingProvenance(db);
  // And v68's ledger needs v64's program_lanes + program_reports. Off by flag:
  // with TL decisions OFF nothing writes a question row, so the table is not grown either.
  ensureProgramQuestions(db);
  // The owner_questions table and its open
  // index, created beside the program tables they are read with.
  ensureOwnerQuestions(db); require('../migrations/v97-program-followups').ensureProgramFollowups(db); // strictly after v70 — v97 guarded-ALTERs owner_questions
  // And v72's guarded ALTER needs v64's program_lanes.
  ensureProgramLaneBrief(db);
  _ensured.add(db);
  return db;
}

// --- the two event-claim paths, at module scope ------------------------------------------------
// These are closured over NOTHING — the caller
// hands in the already-ensured handle — so they live outside createProgramStore and its own-line
// budget. Both claim ops below are one-line wrappers around them.

// The one row mapper both claim ops share: the drain and the inbox must hand the prompt builder the
// same row shape, or the two paths could render the same row differently.
function toEventRow(row) {
  return {
    id: Number(row.id),
    programId: String(row.program_id),
    targetCtmSessionId: String(row.target_ctm_session_id),
    kind: String(row.kind),
    payloadJson: String(row.payload_json),
    state: String(row.state),
    attemptCount: Number(row.attempt_count || 0),
    nextRetryAtMs: Number(row.next_retry_at_ms || 0),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAtMs: row.lease_expires_at_ms == null ? null : Number(row.lease_expires_at_ms),
    lastError: row.last_error == null ? null : String(row.last_error),
    createdAtMs: Number(row.created_at_ms || 0),
    deliveredAtMs: row.delivered_at_ms == null ? null : Number(row.delivered_at_ms),
  };
}

// The lease predicate both claim ops build their SQL from — one source, so "free or expired" can
// never mean two different things. A constant, never caller text.

// The two ruling writes.
// Module scope (like updateProgram/claimEventsDue) so createProgramStore keeps its function-size budget.
//
// version = max(version)+1 WITHIN SCOPE, read and written in one transaction so two concurrent
// additions can never mint the same version for a scope. The row also carries WHO filed it and the
// filer's own context; `said_in_session` keeps its legacy name but is written with the SAME value as
// `filed_by_session`, so an older reader and the new one can never disagree about the speaker.
function rulingAddRow(db, args = {}) {
  const id = args.id ? String(args.id) : newId('rul');
  const scope = requireString(args.scope, 'scope');
  const text = requireString(args.textVerbatim, 'textVerbatim');
  // The caller's proven session (the route stamps `filedBySession` from the bearer); `saidInSession` is
  // the legacy field name, read as a fallback so an older caller writes the same row it always did.
  const filedBy = optionalText(args.filedBySession === undefined ? args.saidInSession : args.filedBySession);
  const txn = db.transaction(() => {
    const row = db.prepare('SELECT MAX(version) AS v FROM program_rulings WHERE scope = ?').get(scope);
    const version = Number(row && row.v) + 1 || 1;
    db.prepare(`INSERT INTO program_rulings
        (id, scope, version, text_verbatim, said_at, said_in_session, revoked_at,
         filed_by_session, filed_by_line, context)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`).run(
      id, scope, version, text, toIso(args.saidAt), filedBy,
      filedBy, optionalText(args.filedByLine), clippedText(args.context, RULING_CONTEXT_MAX),
    );
    return version;
  });
  return { id, version: txn() };
}

// A revoke is a change the scope's watermark must see: the ruling takes the scope's next version, so a
// session that missed the one-off ruling.changed event still gets the withdrawal in its next delta.
// It records WHO withdrew it (`revokedBySession`, bearer-stamped at the door), the
// identity line rendered at revoke time, and WHY (`reason`, clipped to 400).
function rulingRevokeRow(db, args = {}) {
  const id = requireString(args.id, 'id');
  const txn = db.transaction(() => {
    const row = db.prepare('SELECT scope FROM program_rulings WHERE id = ? AND revoked_at IS NULL').get(id);
    if (!row) return 0;
    const max = db.prepare('SELECT MAX(version) AS v FROM program_rulings WHERE scope = ?').get(row.scope);
    return db.prepare(`UPDATE program_rulings
        SET revoked_at = ?, version = ?, revoked_by_session = ?, revoked_by_line = ?, revoke_reason = ?
        WHERE id = ? AND revoked_at IS NULL`)
      .run(
        toIso(args.revokedAt), Number(max && max.v) + 1,
        optionalText(args.revokedBySession), optionalText(args.revokedByLine),
        clippedText(args.reason, RULING_REASON_MAX), id,
      ).changes || 0;
  });
  return { changes: txn() };
}

/** The programs-row update (module scope, like claimEventsDue; carries the from-state guard). */
function updateProgram(db, args = {}) {
  const id = requireString(args.id, 'id');
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(PROGRAM_UPDATE_COLUMNS)) {
    if (args[key] === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(args[key] === null ? null : String(args[key]));
  }
  sets.push('updated_at = ?');
  values.push(toIso(args.updatedAt));
  values.push(id);
  const guard = programStateGuard(args.fromStates); // the atomic end flip
  const result = db.prepare(`UPDATE programs SET ${sets.join(', ')} WHERE id = ?${guard.sql}`).run(...values, ...guard.params);
  return { changes: result.changes || 0 };
}

// --- Program end ----------
// Module scope (like claimEventsDue) so createProgramStore keeps its function-size budget.

/**
 * An optional from-state guard for programUpdate, the same shape programGrantSetState uses
 * (`fromStates`). The `programs.state` flip is ONE statement, so N callers racing to end the same
 * program change exactly one row between them — the losers read `changes: 0` and write nothing else.
 * Omitted (or empty) means the historical unguarded update.
 */
function programStateGuard(fromStates) {
  const states = (Array.isArray(fromStates) ? fromStates : [])
    .map((state) => String(state)).filter((state) => PROGRAM_STATES.includes(state));
  return { sql: states.length ? ` AND state IN (${states.map(() => '?').join(', ')})` : '', params: states };
}

/** Settle ONE claimed row — the store's only `state`/reason/lease writer, shared by
 * `programEventSettle` and the lifecycle sweeps below. */
function settleEventRow(db, args = {}) {
  const state = requireString(args.state, 'state');
  if (!EVENT_STATES.includes(state)) throw storeError('invalid_args', `unknown event state: ${state}`, { field: 'state' });
  const result = db.prepare(`UPDATE program_events SET
        state = @state,
        attempt_count = CASE WHEN @state = 'pending' THEN attempt_count + 1 ELSE attempt_count END,
        next_retry_at_ms = COALESCE(@nextRetryAtMs, next_retry_at_ms),
        last_error = CASE WHEN @state = 'delivered' THEN COALESCE(@lastError, last_error) ELSE @lastError END,
        delivered_at_ms = CASE WHEN @state = 'delivered' THEN COALESCE(@deliveredAtMs, @nowMs) ELSE delivered_at_ms END,
        lease_owner = NULL,
        lease_expires_at_ms = NULL
      WHERE id = @id`).run({
    id: requireString(args.id, 'id'),
    state,
    nextRetryAtMs: args.nextRetryAtMs === undefined || args.nextRetryAtMs === null ? null : toInt(args.nextRetryAtMs, null),
    lastError: args.lastError === undefined || args.lastError === null ? null : String(args.lastError),
    deliveredAtMs: args.deliveredAtMs === undefined || args.deliveredAtMs === null ? null : toInt(args.deliveredAtMs, null),
    nowMs: toInt(args.nowMs, Date.now()),
  });
  return { changes: result.changes || 0 };
}

// `listRetainedNotices` — the HUMAN-facing reader for the notice text
// `settleEventRow` settles but never rewrites — moved to lib/storage/retained-notices.js. It is the
// ONE reader here that RENDERS a row (lib/attention.js#attentionText), and this module is the one
// nearly every program/session-status test reaches, so holding that renderer require put
// lib/attention.js over the test-reach hub ceiling (tools/test-reach-lint.js `hubFilesOver25Pct`).
// The reader takes this module's own row helpers (`toInt`, `decodeEventPayload`, both
// exported below) rather than a copy of them; no behaviour changed.

// --- Lifecycle ends a session's role
// mail. A program-scoped event is addressed to a ROLE, so when the role goes away (the program ends,
// or a rebind moves the lane) the row is history, not mail. Every other kind — `session.ask`,
// `session.reply`, `program.notice`, `program.unwatch` — addresses a SESSION and is never swept.
// These are the program-scoped kinds; `ruling.changed` / `watchdog.alert` name no lane (a rebind
// settles the previous holder's rows of those kinds for the PROGRAM itself).
const PROGRAM_SCOPED_KINDS = Object.freeze([
  'lane.message', 'lane.stage', 'lane.question', 'lane.approval', 'landing.settled',
  'ruling.changed', 'watchdog.alert', 'grant.issued', 'grant.decided', 'lane.unreachable',
  // The 2-min stuck-screen notice, addressed to the program's EM (lib/program/lane-resume-blocked.js) —
  // program-scoped for the same reason every other row here is: its target is checked as the EM.
  'lane.resume_blocked',
]);
const PROGRAM_WIDE_SCOPED_KINDS = Object.freeze(['ruling.changed', 'watchdog.alert']);

/** A payload column as an object; a value that is not JSON names nothing (never a throw). */
function decodeEventPayload(payloadJson) {
  try {
    const parsed = JSON.parse(String(payloadJson == null ? '' : payloadJson));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; // expected: a payload that is not JSON names no program and no lane
  }
}

/** The program a row BELONGS to — its own `program_id`, else the `program_id` / `programId` its
 * payload names (the pre-constraint rows the production table can still hold: `CREATE TABLE IF NOT
 * EXISTS` never revisits a table created before that clause). A row naming another program is not ours. */
function eventNamesProgram(row, programId) {
  const own = row && row.program_id != null ? String(row.program_id) : '';
  if (own) return own === String(programId);
  const payload = decodeEventPayload(row && row.payload_json);
  const named = payload.program_id != null ? payload.program_id : payload.programId;
  return String(named == null ? '' : named) === String(programId);
}

/** The lane a row is about, from its payload's `ticket_id` / `ticketId` ('' when it names none). */
function eventLaneTicket(row) {
  const payload = decodeEventPayload(row && row.payload_json);
  const ticket = payload.ticket_id != null ? payload.ticket_id : payload.ticketId;
  return String(ticket == null ? '' : ticket);
}

/** Program end: the sessions that program's role mail may be addressed to — its members and its
 * lanes' sessions (a plain READ on the caller's handle). [] when the handle has no program tables. */
function programRoleSessions(db, programId) {
  try {
    return db.prepare(`SELECT ctm_session_id AS id FROM program_members WHERE program_id = ?
        UNION SELECT ctm_session_id AS id FROM program_lanes WHERE program_id = ?`)
      .all(String(programId), String(programId))
      .map((row) => String(row.id == null ? '' : row.id))
      .filter((id) => id.length > 0);
  } catch {
    return []; // expected: no program tables on this handle — the program has no member or lane rows
  }
}

/** Program end: the still-pending PROGRAM-SCOPED rows addressed to that program's member or lane
 * sessions and belonging to it (`eventNamesProgram`) settle through the store's own `settleEventRow`.
 * Returns how many moved. */
function settleEndedProgramRoleMail(db, { programId, lastError }) {
  const targets = programRoleSessions(db, programId);
  if (!targets.length) return 0;
  const kinds = PROGRAM_SCOPED_KINDS.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT id, program_id, payload_json FROM program_events
      WHERE state = 'pending' AND kind IN (${kinds}) AND target_ctm_session_id IN (${targets.map(() => '?').join(', ')})
      ORDER BY id ASC`).all(...PROGRAM_SCOPED_KINDS, ...targets);
  const txn = db.transaction(() => {
    let settled = 0;
    for (const row of rows) {
      if (!eventNamesProgram(row, programId)) continue;
      settled += Number(settleEventRow(db, { id: row.id, state: 'target_gone', lastError }).changes) || 0;
    }
    return settled;
  });
  return txn();
}

/**
 * Rebind: the previous holder's still-pending PROGRAM-SCOPED rows for THIS lane — a row whose
 * payload names this lane, plus the two program-wide kinds. READ-ONLY on the caller's handle.
 */
function listLaneRebindRoleEventIds(db, args = {}) {
  const programId = requireString(args.programId, 'programId');
  const target = requireString(args.targetCtmSessionId, 'targetCtmSessionId');
  const ticketId = requireString(args.ticketId, 'ticketId');
  const kinds = PROGRAM_SCOPED_KINDS.map(() => '?').join(', ');
  let rows = [];
  try {
    rows = db.prepare(`SELECT id, program_id, payload_json, kind FROM program_events
        WHERE state = 'pending' AND kind IN (${kinds}) AND target_ctm_session_id = ?
        ORDER BY id ASC`).all(...PROGRAM_SCOPED_KINDS, target);
  } catch {
    return []; // expected: no program_events table on this handle — the holder has no mail to settle
  }
  return rows
    .filter((row) => eventNamesProgram(row, programId)
      && (PROGRAM_WIDE_SCOPED_KINDS.includes(String(row.kind)) || eventLaneTicket(row) === ticketId))
    .map((row) => row.id);
}

/**
 * Every STILL-PENDING event of an ended program is settled `target_gone` — the rows
 * are history, never delivered, and the drain's claim predicate cannot pick them up again (guarded on
 * `state = 'pending'`, so a delivered row's timestamp is never rewritten). The statement only sees
 * rows whose OWN column names the program, so the role-mail pass runs after it.
 */
function cancelProgramPendingEvents(db, args = {}) {
  const programId = requireString(args.programId, 'programId');
  const lastError = args.lastError === undefined || args.lastError === null ? null : String(args.lastError);
  const result = db.prepare(`UPDATE program_events SET state = 'target_gone', last_error = ?,
        lease_owner = NULL, lease_expires_at_ms = NULL
      WHERE program_id = ? AND state = 'pending'`).run(lastError, programId);
  return { changes: (result.changes || 0) + settleEndedProgramRoleMail(db, { programId, lastError }) };
}

/**
 * The program's memberships, in one statement. The 30 s stamp query then stops stamping
 * `program` for those sessions, and the EM may start a new program — one program per SESSION is
 * enforced by the membership row, which is exactly what this removes.
 */
function deleteProgramMembers(db, args = {}) {
  const result = db.prepare('DELETE FROM program_members WHERE program_id = ?')
    .run(requireString(args.programId, 'programId'));
  return { changes: result.changes || 0 };
}

function assertAskState(state, allowed, field = 'state') {
  if (!allowed.includes(state)) throw storeError('invalid_args', `unknown ask state: ${state}`, { field });
  return state;
}

// The session-ask settle + its asker reply, now in ONE transaction, live
// in their own module (the earlier body over the helpers this file already has); the OPS table below
// still exposes the op as `sessionAskSettle` and callers see no difference.
const { settleAskRow } = createProgramAskSettleOps({
  requireString, assertAskState, toInt, ASK_SETTLE_STATES, ASK_PROGRAM_ID,
});

const EVENT_LEASE_FREE =
  "(lease_owner IS NULL OR lease_owner = '' OR lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)";

// Atomically claim the rows `selectSql` names. The SELECT picks candidates and the guarded UPDATE
// re-checks the SAME lease predicate per row, so two claimers running back to back can never be
// handed the same row (the shape conversation_session_cutover_v2 uses).
function claimEventIds(db, { selectSql, params, owner, leaseExpiresAtMs, now }) {
  const claim = db.transaction(() => {
    const candidates = db.prepare(selectSql).all(...params);
    const claimed = [];
    const update = db.prepare(`UPDATE program_events SET lease_owner = ?, lease_expires_at_ms = ?
        WHERE id = ? AND state = 'pending' AND ${EVENT_LEASE_FREE}`);
    for (const row of candidates) {
      if (update.run(owner, leaseExpiresAtMs, row.id, now).changes) claimed.push(Number(row.id));
    }
    return claimed;
  });
  return claim();
}

// Claim up to `limit` due pending rows whose lease is free or expired.
function claimEventsDue(db, args = {}) {
  const owner = requireString(args.leaseOwner, 'leaseOwner');
  const now = toInt(args.nowMs, Date.now());
  const leaseMs = Math.min(Math.max(toInt(args.leaseMs, 60_000), 1), EVENT_MAX_LEASE_MS);
  const limit = Math.max(toInt(args.limit, 1), 1);
  const ids = claimEventIds(db, {
    selectSql: `SELECT id FROM program_events
        WHERE state = 'pending' AND kind <> 'program.join' AND next_retry_at_ms <= ? AND ${EVENT_LEASE_FREE} -- join rows: the reconciler's alone
        ORDER BY next_retry_at_ms ASC, id ASC LIMIT ?`,
    params: [now, now, limit],
    owner, leaseExpiresAtMs: now + leaseMs, now,
  });
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return db.prepare(`SELECT * FROM program_events WHERE id IN (${placeholders}) ORDER BY next_retry_at_ms ASC, id ASC`)
    .all(...ids).map(toEventRow);
}

// The per-target claim and its filter renderer now live in their own module (the byte-identical
// bodies, over the helpers this file already has); the OPS table below still exposes the op as
// `programEventClaimForTarget` and callers see no difference.
const { claimEventsForTarget } = createProgramEventClaimOps({
  storeError, requireString, toInt, EVENT_MAX_LEASE_MS, EVENT_CLAIM_LIMIT, EVENT_LEASE_FREE,
  claimEventIds, toEventRow,
});

/**
 * Pin the ORIGIN's shadow row to the target machine's own answer —
 * the target session id it resolved and its instance id. Guarded on `to_machine_instance_id IS NULL
 * OR ''`, so a second answer (a duplicate `ask.deliver` reply, a retry) changes nothing and the
 * caller sees `changes: 0`. `args.toCtmSessionId` is required: the binding IS that session.
 *
 * Module scope, like `claimEventsForTarget`/`cancelProgramPendingEvents` above: the op takes the
 * ensured handle as its first argument, so `createProgramStore`'s own-line budget (tools/file-size-lint.js,
 * function-size export view) pays one line for the wrapper and nothing for the body.
 */
function bindSessionAskRemote(db, args = {}) {
  const result = db.prepare(`UPDATE session_asks SET
        to_ctm_session_id = @toCtmSessionId,
        to_machine_instance_id = @toMachineInstanceId
      WHERE id = @id AND (to_machine_instance_id IS NULL OR to_machine_instance_id = '')`).run({
    id: requireString(args.id, 'id'),
    toCtmSessionId: requireString(args.toCtmSessionId, 'toCtmSessionId'),
    toMachineInstanceId: requireString(args.toMachineInstanceId, 'toMachineInstanceId'),
  });
  return { changes: result.changes || 0 };
}

// --- The question ledger -----------
// Module scope, like the ask/event helpers above: lib/program/report.js, lib/program/board.js,
// lib/program/watchdog.js and lib/program/program-ops.js all read the ledger, and none of them should
// have to hold a store instance to do it. Every statement is a plain SELECT/UPDATE on the CALLER'S
// handle — the same shape lib/program/store-read.js already uses for program_lanes/program_reports.

const QUESTION_STATES = Object.freeze(['open', 'answered', 'defaulted', 'escalated', 'withdrawn']);
// The four states a row may be settled INTO. 'open' is the initial state, never a settle target.
const QUESTION_SETTLE_STATES = Object.freeze(['answered', 'defaulted', 'escalated', 'withdrawn']);
const QUESTION_DECIDERS = Object.freeze(['em', 'owner', 'default']);

/** One `program_questions` row, camelCase — the shape every other program reader returns. */
function toQuestionRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    reportId: row.report_id === undefined || row.report_id === null ? null : Number(row.report_id),
    question: String(row.question),
    defaultChoice: String(row.default_choice),
    blocking: Number(row.blocking) === 1,
    blockingReason: row.blocking_reason === undefined || row.blocking_reason === null ? null : String(row.blocking_reason),
    state: String(row.state),
    answer: row.answer === undefined || row.answer === null ? null : String(row.answer),
    decidedBy: row.decided_by === undefined || row.decided_by === null ? null : String(row.decided_by),
    overridesDefault: row.overrides_default === undefined || row.overrides_default === null
      ? null : Number(row.overrides_default) === 1,
    askedAt: row.asked_at === undefined || row.asked_at === null ? null : String(row.asked_at),
    dueAt: row.due_at === undefined || row.due_at === null ? null : String(row.due_at),
    settledAt: row.settled_at === undefined || row.settled_at === null ? null : String(row.settled_at),
  };
}

function assertQuestionState(state, allowed) {
  if (!allowed.includes(state)) throw storeError('invalid_args', `unknown question state: ${state}`, { field: 'state' });
  return state;
}

/**
 * One question row, or null. A database that never ran a program has no ledger at all, which is the
 * same answer as "no such question" — the caller then refuses `question_not_in_program`.
 * @param {object} db an already-ensured core handle
 * @param {string} id the row id ('q_' + 16 hex)
 * @returns {object|null}
 */
function programQuestionGet(db, id) {
  const wanted = id === undefined || id === null ? '' : String(id);
  if (!wanted || !db || typeof db.prepare !== 'function') return null;
  try {
    return toQuestionRow(db.prepare('SELECT * FROM program_questions WHERE id = ?').get(wanted));
  } catch {
    return null; // expected: no program_questions table yet — there is no such question
  }
}

/**
 * The ledger's reader: the OPEN rows, optionally narrowed to one lane and/or to those already DUE.
 * `dueBefore` is inclusive (`due_at <= dueBefore`) so one tick settles a row whose deadline is exactly
 * now, and oldest-first ordering makes the sweep's messages arrive in the order the questions were
 * asked.
 * @param {object} db an already-ensured core handle
 * @param {{ticketId?:string, dueBefore?:string|number|Date}} [args]
 * @returns {Array<object>} camelCase rows, oldest first; [] on any read failure
 */
function listOpenQuestions(db, args = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const where = ["state = 'open'"];
  const params = [];
  const ticketId = args.ticketId === undefined || args.ticketId === null ? '' : String(args.ticketId);
  if (ticketId) {
    where.push('ticket_id = ?');
    params.push(ticketId);
  }
  if (args.dueBefore !== undefined && args.dueBefore !== null && args.dueBefore !== '') {
    where.push('due_at <= ?');
    params.push(toIso(args.dueBefore));
  }
  let rows = [];
  try {
    rows = db.prepare(`SELECT * FROM program_questions WHERE ${where.join(' AND ')} ORDER BY asked_at ASC, rowid ASC`)
      .all(...params);
  } catch {
    return []; // expected: no program_questions table yet — nothing is open
  }
  return rows.map(toQuestionRow);
}

/**
 * EVERY question row one lane ever filed, all states, oldest first — the settled history, not just the
 * OPEN rows `listOpenQuestions` returns. The progress ledger's `em_wait_answered` fact
 * (lib/program/em-wait-answered.js) is the reader this exists for: "did the question behind this lane's
 * EM wait already settle?" cannot be answered from the open rows alone. `[]` on any read failure, so a
 * database that never ran a program yields no fact rather than a throw.
 * @param {object} db an already-ensured core handle
 * @param {{ticketId?:string}} [args]
 * @returns {Array<object>} camelCase rows, oldest first; [] on any read failure
 */
function listLaneQuestions(db, args = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const ticketId = args.ticketId === undefined || args.ticketId === null ? '' : String(args.ticketId);
  if (!ticketId) return [];
  let rows = [];
  try {
    rows = db.prepare('SELECT * FROM program_questions WHERE ticket_id = ? ORDER BY asked_at ASC, rowid ASC')
      .all(ticketId);
  } catch {
    return []; // expected: no program_questions table yet — nothing was ever filed
  }
  return rows.map(toQuestionRow);
}

/**
 * The one-row-per-message gate: the row leaves 'open' at most once, so a sender that retries a tick (or two ticks that race) delivers its message exactly once. An `escalated` row may also move, but ONLY to `answered`/`withdrawn`.
 * `COALESCE` keeps an `answer` written by a later settle of a DIFFERENT row from being nulled here, and leaves every unset field as it was.
 *
 * The answer is `{changed}` (deliberately NOT the `{changes}` the upsert-style ops
 * return, because this 0/1 is the GATE every sender reads before it speaks, not a row count).
 * @returns {{changed:0|1}}
 */
function settleQuestionRow(db, args = {}) {
  const state = assertQuestionState(requireString(args.state, 'state'), QUESTION_SETTLE_STATES);
  const decidedBy = args.decidedBy === undefined || args.decidedBy === null ? null : String(args.decidedBy);
  if (decidedBy !== null && !QUESTION_DECIDERS.includes(decidedBy)) {
    throw storeError('invalid_args', `unknown decided_by: ${decidedBy}`, { field: 'decidedBy' });
  }
  const result = db.prepare(`UPDATE program_questions SET
        state = @state,
        answer = COALESCE(@answer, answer),
        decided_by = COALESCE(@decidedBy, decided_by),
        overrides_default = COALESCE(@overridesDefault, overrides_default),
        settled_at = @settledAt
      WHERE id = @id AND (state = 'open' OR (state = 'escalated' AND @state IN ('answered', 'withdrawn')))`).run({
    id: requireString(args.id, 'id'),
    state,
    answer: args.answer === undefined || args.answer === null ? null : String(args.answer),
    decidedBy,
    overridesDefault: args.overridesDefault === undefined || args.overridesDefault === null
      ? null : (args.overridesDefault === true || args.overridesDefault === 1 ? 1 : 0),
    settledAt: toIso(args.settledAt),
  });
  return { changed: result.changes || 0 };
}

/**
 * One ledger row per question. The id is CALLER-supplied — lib/program/report.js
 * mints `q_` + 16 hex at the report boundary so the id can be returned to the TL in the same report's
 * answer — falling back to the store's own `q_` + 16 hex mint.
 * @param {object} db an already-ensured core handle
 * @returns {{id:string}}
 */
function insertQuestionRow(db, args = {}) {
  const id = args.id ? String(args.id) : newId('q');
  db.prepare(`INSERT INTO program_questions
      (id, ticket_id, report_id, question, default_choice, blocking, blocking_reason, state, asked_at, due_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(
    id,
    requireString(args.ticketId, 'ticketId'),
    args.reportId === undefined || args.reportId === null ? null : toInt(args.reportId, null),
    requireString(args.question, 'question'),
    requireString(args.defaultChoice, 'defaultChoice'),
    args.blocking === true || args.blocking === 1 ? 1 : 0,
    args.blockingReason === undefined || args.blockingReason === null ? null : String(args.blockingReason),
    toIso(args.askedAt),
    toIso(args.dueAt),
  );
  return { id };
}

/**
 * The ledger's three store ops, bound to a caller's `handle()`. Module scope,
 * like the ask readers, so lib/storage/program-store.js#createProgramStore stays inside its own-line
 * budget while the report recorder, the board, the watchdog and the EM answer door all read/write the
 * SAME rows through the SAME statements.
 * @param {Function} handle () => an already-ensured core handle
 * @returns {object} the three ops keyed as PROGRAM_OPS names them
 */
function createQuestionOps(handle) {
  return {
    programQuestionInsert: (args = {}) => insertQuestionRow(handle(), args),
    programQuestionSettle: (args = {}) => settleQuestionRow(handle(), args),
    listOpenQuestions: (args = {}) => ({ questions: listOpenQuestions(handle(), args) }),
  };
}

// Sibling op sets composed into the OPS table with ONE spread, so createProgramStore stays inside its budget.
function siblingOps(ctx) {
  return { ...createProgramPeerOps(ctx), ...createOwnerQuestionOps(ctx), ...createPublicationHoldOps(ctx), ...createFollowupOps(ctx) };
}

/**
 * The compare-and-swap
 * that is the ONE writer of `program_lanes.ctm_session_id`. Module scope, like the question ops above,
 * so `createProgramStore` (already at its own-line budget) grows by exactly the one registration line
 * in the OPS table.
 *
 * The compared value IS the binding: the SQL matches `ctm_session_id IS ?`, so `changes:0` means
 * someone else moved the lane while this caller was deciding, and the caller writes nothing else
 * `IS` — not `=` — is what makes "unbound" a comparable value: `expectedCtmSessionId: null`
 * matches only a row whose binding is NULL, which is exactly the state a lane launch is legal for.
 * An ABA (A → B → A) is benign: the binding's whole content equals what the caller expected.
 *
 * @param {object} db an already-ensured core handle (the caller's `handle()`)
 * @param {{ticketId:string, expectedCtmSessionId:string|null, ctmSessionId:string|null, updatedAt?:string}} args
 *   `expectedCtmSessionId` is REQUIRED — omitting it is a caller bug, never "no compare".
 * @returns {{changes:0|1}}
 */
function rebindProgramLaneRow(db, args = {}) {
  const ticketId = requireString(args.ticketId, 'ticketId');
  if (!Object.prototype.hasOwnProperty.call(args, 'expectedCtmSessionId')) {
    throw new TypeError('programLaneRebind: expectedCtmSessionId is required (null for an unbound lane)');
  }
  const expected = args.expectedCtmSessionId === null ? null : String(args.expectedCtmSessionId);
  const next = args.ctmSessionId === null ? null : requireString(args.ctmSessionId, 'ctmSessionId');
  const result = db.prepare('UPDATE program_lanes SET ctm_session_id = ?, updated_at = ? WHERE ticket_id = ? AND ctm_session_id IS ?')
    .run(next, toIso(args.updatedAt), ticketId, expected);
  return { changes: result.changes || 0 };
}

function createProgramStore({ getCoreDb, flushWal = () => {} } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  function handle() {
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') throw storeError('no_core_handle', 'the core database handle is not open');
    ensureProgramStore(db);
    return db;
  }

  // --- individual ops --------------------------------------------------------------------------

  function programCreate(args = {}) {
    const db = handle();
    const id = args.id ? String(args.id) : newId('prg');
    const at = toIso(args.createdAt);
    // The `slug` column is
    // DEAD — `programs.slug` is written with the program's own id and never read again. A caller that
    // still passes a `slug` (an older client, a fixture) is TOLERATED and ignored (never refused),
    // which is also what keeps the NOT NULL UNIQUE column satisfied by construction (the id is the PK).
    // `title` may be '' — the label falls through to the EM session's title and then to `sa <4>`.
    db.prepare(`INSERT INTO programs
        (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
      id,
      id,
      args.title === undefined || args.title === null ? '' : String(args.title),
      String(args.emCtmSessionId || ''),
      typeof args.charterJson === 'string' ? args.charterJson : JSON.stringify(args.charter || {}),
      toInt(args.charterVersion, 1),
      PROGRAM_STATES.includes(args.state) ? args.state : 'active',
      at, at,
    );
    return { id };
  }

  function programLaneCreate(args = {}) {
    const db = handle();
    const ticketId = args.ticketId ? String(args.ticketId) : newId('lane');
    const at = toIso(args.createdAt);
    db.prepare(`INSERT INTO program_lanes
        (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
         ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json,
         stall_count, delivery_error, ended_json, created_at, updated_at, done_criteria_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`).run(
      ticketId,
      requireString(args.programId, 'programId'),
      requireString(args.slug, 'slug'),
      requireString(args.title, 'title'),
      requireString(args.laneClass, 'laneClass'),
      requireString(args.whySession, 'whySession'),
      String(args.scopeMd || ''),
      String(args.sourceMd || ''),
      String(args.repoRoot || ''),
      args.ctmSessionId === undefined || args.ctmSessionId === null ? null : String(args.ctmSessionId),
      args.machineId === undefined || args.machineId === null ? null : String(args.machineId),
      args.harness === undefined || args.harness === null ? null : String(args.harness),
      typeof args.modelChoiceJson === 'string' ? args.modelChoiceJson : JSON.stringify(args.modelChoice || {}),
      args.placementJson === undefined ? null : (typeof args.placementJson === 'string' ? args.placementJson : JSON.stringify(args.placementJson)),
      args.waitingOnJson === undefined ? null : (typeof args.waitingOnJson === 'string' ? args.waitingOnJson : JSON.stringify(args.waitingOnJson)),
      toInt(args.stallCount, 0),
      at, at, nullableText(args.doneCriteriaJson),
    );
    return { ticket_id: ticketId };
  }

  function programLaneUpdate(args = {}) {
    if (args.ctmSessionId !== undefined) throw new TypeError('programLaneUpdate: ctmSessionId moves only through programLaneRebind'); // (see LANE_UPDATE_COLUMNS)
    const db = handle();
    const ticketId = requireString(args.ticketId, 'ticketId');
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(LANE_UPDATE_COLUMNS)) {
      if (args[key] === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(args[key] === null ? null : String(args[key]));
    }
    sets.push('updated_at = ?');
    values.push(toIso(args.updatedAt));
    values.push(ticketId);
    const result = db.prepare(`UPDATE program_lanes SET ${sets.join(', ')} WHERE ticket_id = ?`).run(...values);
    if (args.endedJson !== undefined && args.endedJson !== null) withdrawLaneQuestions(db, ticketId, toIso(args.updatedAt)); // ending a lane withdraws its still-open questions in the SAME write
    return { changes: result.changes || 0 };
  }

  // `pushJson` is the READY report's
  // push target, already normalized + validated by lib/program/report.js#parsePushTarget and passed as
  // a JSON STRING (or null). Stored in `program_reports.push_json` — the ensure-only column
  // lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS reconciles onto an existing table.
  function programReportAppend(args = {}) {
    const db = handle();
    // lib/program/report.js's
    // derived verdict for a `ready` report, written into the ensure-only `unverified_ready` column WHEN
    // IT EXISTS. The ALTER that adds it belongs to lib/migrations/** — the DDL lint's only sanctioned
    // home, and a file outside this module — so a database that predates it still APPENDS (the feature
    // degrades, exactly as push_json does) instead of failing a report on a missing column.
    const unverified = args.unverifiedReady === true
      && db.prepare('PRAGMA table_info(program_reports)').all().some((row) => row.name === 'unverified_ready');
    const result = db.prepare(`INSERT INTO program_reports
        (ticket_id, ctm_session_id, state, summary, question, waiting_on_json, landing_job_id, push_json, decision_json, at, criteria_json, criteria_ack${unverified ? ', unverified_ready' : ''})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${unverified ? ', 1' : ''})`).run(
      requireString(args.ticketId, 'ticketId'),
      String(args.ctmSessionId || ''),
      requireString(args.state, 'state'),
      String(args.summary == null ? '' : args.summary),
      args.question === undefined || args.question === null ? null : String(args.question),
      args.waitingOnJson === undefined ? null : (typeof args.waitingOnJson === 'string' ? args.waitingOnJson : JSON.stringify(args.waitingOnJson)),
      args.landingJobId === undefined || args.landingJobId === null ? null : String(args.landingJobId),
      args.pushJson === undefined || args.pushJson === null ? null : String(args.pushJson),
      nullableText(args.decisionJson), // the TL's decision, JSON text; read by the board's `recent_decisions`
      toIso(args.at), nullableText(args.criteriaJson), args.criteriaAck === 1 ? 1 : null, // the TL's criteria ack
    );
    return { id: Number(result.lastInsertRowid) };
  }

  function programMemberUpsert(args = {}) {
    const db = handle();
    const result = db.prepare(`INSERT INTO program_members
        (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          program_id = excluded.program_id,
          role = excluded.role,
          ticket_id = excluded.ticket_id,
          rulings_seen_version = excluded.rulings_seen_version`).run(
      requireString(args.ctmSessionId, 'ctmSessionId'),
      requireString(args.programId, 'programId'),
      requireString(args.role, 'role'),
      args.ticketId === undefined || args.ticketId === null ? null : String(args.ticketId),
      toInt(args.rulingsSeenVersion, 0),
      toIso(args.joinedAt),
    );
    return { changes: result.changes || 0 };
  }

  // The row also carries WHO filed it and the filer's OWN context. The bodies live
  // at module scope (like updateProgram) so createProgramStore keeps its function-size budget.
  function programRulingAdd(args = {}) {
    return rulingAddRow(handle(), args);
  }

  function programRulingRevoke(args = {}) {
    return rulingRevokeRow(handle(), args);
  }

  function programEventEnqueue(args = {}) {
    const db = handle();
    const result = db.prepare(`INSERT INTO program_events
        (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms,
         lease_owner, lease_expires_at_ms, last_error, created_at_ms, delivered_at_ms)
        VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, NULL)`).run(
      requireString(args.programId, 'programId'),
      requireString(args.targetCtmSessionId, 'targetCtmSessionId'),
      requireString(args.kind, 'kind'),
      typeof args.payloadJson === 'string' ? args.payloadJson : JSON.stringify(args.payload || {}),
      toInt(args.nextRetryAtMs, Date.now()),
      toInt(args.createdAtMs, Date.now()),
    );
    return { id: Number(result.lastInsertRowid) };
  }

  // Settle a claimed row — the module-scope statement (`settleEventRow`) the lifecycle sweeps
  // share, so `target_gone` with a reason has exactly ONE writer in this file.
  function programEventSettle(args = {}) {
    return settleEventRow(handle(), args);
  }

  // --- The owner's grant ---------------------------------------------------------

  function programGrantCreate(args = {}) {
    const db = handle();
    const id = args.id ? String(args.id) : newId('g');
    const state = args.state === undefined || args.state === null ? 'pending' : String(args.state);
    if (!GRANT_STATES.includes(state)) throw storeError('invalid_args', `unknown grant state: ${state}`, { field: 'state' });
    const at = toIso(args.createdAt);
    db.prepare(`INSERT INTO program_grants
        (id, program_id, grantee_session_id, requested_by, action, target_json, quote, state,
         attestation_json, expires_at, max_uses, consumed_uses, result_json, created_at, updated_at, label,
         ttl_ms, pending_until)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)`).run(
      id,
      requireString(args.programId, 'programId'),
      requireString(args.granteeSessionId, 'granteeSessionId'),
      String(args.requestedBy == null ? '' : args.requestedBy),
      requireString(args.action, 'action'),
      jsonColumn(args.targetJson === undefined ? args.target : args.targetJson, '{}'),
      String(args.quote == null ? '' : args.quote),
      state,
      jsonColumn(args.attestationJson === undefined ? args.attestation : args.attestationJson),
      requireString(args.expiresAt, 'expiresAt'),
      toInt(args.maxUses, 1),
      at, at,
      args.label === undefined || args.label === null || args.label === '' ? null : String(args.label),
      toInt(args.ttlMs, null), nullableText(args.pendingUntil),
    );
    return { id };
  }

  // A single UPDATE, optionally guarded by the states it may leave (`fromStates`). The guard turns a
  // racing approve/deny/revoke into `changes: 0` instead of an overwrite of a decided grant.
  function programGrantSetState(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    const state = requireString(args.state, 'state');
    if (!GRANT_STATES.includes(state)) throw storeError('invalid_args', `unknown grant state: ${state}`, { field: 'state' });
    const params = [
      state,
      jsonColumn(args.attestationJson === undefined ? args.attestation : args.attestationJson),
      jsonColumn(args.resultJson === undefined ? args.result : args.resultJson),
      args.quote === undefined || args.quote === null ? null : String(args.quote),
      toIso(args.updatedAt),
    ];
    let sql = `UPDATE program_grants SET state = ?,
        attestation_json = COALESCE(?, attestation_json),
        result_json = COALESCE(?, result_json),
        quote = COALESCE(?, quote),
        updated_at = ?`;
    // The two optional columns ride the SAME UPDATE — `expiresAt` only when named, `pendingReason` whenever the key is present (null clears).
    if (args.expiresAt !== undefined) { sql += ', expires_at = ?'; params.push(requireString(args.expiresAt, 'expiresAt')); }
    if ('pendingReason' in args) { sql += ', pending_reason = ?'; params.push(nullableText(args.pendingReason)); }
    sql += ' WHERE id = ?';
    params.push(id);
    const fromStates = Array.isArray(args.fromStates) ? args.fromStates.filter((s) => GRANT_STATES.includes(s)) : [];
    if (fromStates.length) {
      sql += ` AND state IN (${fromStates.map(() => '?').join(', ')})`;
      params.push(...fromStates);
    }
    const result = db.prepare(sql).run(...params);
    return { changes: result.changes || 0 };
  }

  // The transaction lives in ./program-grant-consume.js; this hands the leaf its helpers.
  function programGrantConsume(args = {}) {
    return consumeGrantRow(handle(), args, { requireString, jsonColumn, toIso });
  }

  // --- The program batch ------------------------------------------

  function programBatchOpen(args = {}) {
    const db = handle();
    const id = args.id ? String(args.id) : newId('bat');
    const at = toIso(args.openedAt);
    db.prepare(`INSERT INTO program_batches
        (id, program_id, state, opened_at, closes_at, closed_reason, base_sha, commit_sha, followup_sha,
         landing_job_id, gate_run_id, attempt, updated_at)
        VALUES (?, ?, 'open', ?, ?, NULL, ?, NULL, NULL, NULL, NULL, 0, ?)`).run(
      id,
      requireString(args.programId, 'programId'),
      at,
      requireString(args.closesAt, 'closesAt'),
      nullableText(args.baseSha),
      at,
    );
    return { id };
  }

  // INSERT-or-update on the (batch_id, ticket_id) primary key: a lane that hands in twice into the
  // SAME batch replaces its own row (the batch's hand-in order — its rowid — is unchanged), and a
  // hand-in after the batch closed opens a NEW batch (lib/program/batch.js), never this row.
  // `handedInAt` is the integrator's reading: it derives the batch's hand-in spread from
  // the members' own clocks, so a re-hand-in replaces the time with the latest one.
  function programBatchAddMember(args = {}) {
    const db = handle();
    const state = args.state === undefined || args.state === null ? 'pending' : String(args.state);
    if (!BATCH_MEMBER_STATES.includes(state)) throw storeError('invalid_args', `unknown batch member state: ${state}`, { field: 'state' });
    const result = db.prepare(`INSERT INTO program_batch_members
        (batch_id, ticket_id, branch, tip, base, paths_json, precheck_json, state, eject_reason, handed_in_at)
        VALUES (@batchId, @ticketId, @branch, @tip, @base, @pathsJson, @precheckJson, @state, NULL, @handedInAt)
        ON CONFLICT(batch_id, ticket_id) DO UPDATE SET
          branch = excluded.branch,
          tip = excluded.tip,
          base = excluded.base,
          paths_json = excluded.paths_json,
          precheck_json = excluded.precheck_json,
          state = excluded.state,
          handed_in_at = excluded.handed_in_at`).run({
      batchId: requireString(args.batchId, 'batchId'),
      ticketId: requireString(args.ticketId, 'ticketId'),
      branch: requireString(args.branch, 'branch'),
      tip: requireString(args.tip, 'tip'),
      base: requireString(args.base, 'base'),
      pathsJson: jsonColumn(args.pathsJson === undefined ? args.paths : args.pathsJson, '[]'),
      precheckJson: jsonColumn(args.precheckJson === undefined ? args.precheck : args.precheckJson, '{}'),
      state,
      handedInAt: nullableText(args.handedInAt),
    });
    return { changes: result.changes || 0 };
  }

  // Guarded by `state = 'open'`, so a second close of the same batch (two ticks, or an EM close
  // racing the deadline) writes nothing and reports changes 0 rather than overwriting the reason.
  function programBatchClose(args = {}) {
    const db = handle();
    const result = db.prepare(`UPDATE program_batches SET state = 'closed', closed_reason = ?, updated_at = ?
        WHERE id = ? AND state = 'open'`).run(
      nullableText(args.closedReason),
      toIso(args.closedAt),
      requireString(args.id, 'id'),
    );
    return { changes: result.changes || 0 };
  }

  // The generic lifecycle setter the integrator drives (`integrating`→`gating`→`landing`→`landed`/`failed`).
  // Every column but `state`/`updated_at` is COALESCEd, so a caller names only what changed.
  // `evidenceJson` is the whole object (a caller replaces it, never merges it): the hand-in
  // spread, batch size, generator receipts and ejections are one record per integration.
  function programBatchSetState(args = {}) {
    const db = handle();
    const state = requireString(args.state, 'state');
    if (!BATCH_STATES.includes(state)) throw storeError('invalid_args', `unknown batch state: ${state}`, { field: 'state' });
    const result = db.prepare(`UPDATE program_batches SET
          state = @state,
          closed_reason = COALESCE(@closedReason, closed_reason),
          base_sha = COALESCE(@baseSha, base_sha),
          commit_sha = COALESCE(@commitSha, commit_sha),
          followup_sha = COALESCE(@followupSha, followup_sha),
          landing_job_id = COALESCE(@landingJobId, landing_job_id),
          gate_run_id = COALESCE(@gateRunId, gate_run_id),
          attempt = COALESCE(@attempt, attempt),
          evidence_json = COALESCE(@evidenceJson, evidence_json),
          updated_at = @updatedAt
        WHERE id = @id`).run({
      id: requireString(args.id, 'id'),
      state,
      closedReason: nullableText(args.closedReason),
      baseSha: nullableText(args.baseSha),
      commitSha: nullableText(args.commitSha),
      followupSha: nullableText(args.followupSha),
      landingJobId: nullableText(args.landingJobId),
      gateRunId: nullableText(args.gateRunId),
      attempt: args.attempt === undefined || args.attempt === null ? null : toInt(args.attempt, 0),
      evidenceJson: jsonColumn(args.evidenceJson === undefined ? args.evidence : args.evidenceJson, null),
      updatedAt: toIso(args.updatedAt),
    });
    return { changes: result.changes || 0 };
  }

  function programBatchMemberSetState(args = {}) {
    const db = handle();
    const state = requireString(args.state, 'state');
    if (!BATCH_MEMBER_STATES.includes(state)) throw storeError('invalid_args', `unknown batch member state: ${state}`, { field: 'state' });
    const result = db.prepare(`UPDATE program_batch_members SET state = ?, eject_reason = COALESCE(?, eject_reason)
        WHERE batch_id = ? AND ticket_id = ?`).run(
      state,
      nullableText(args.ejectReason),
      requireString(args.batchId, 'batchId'),
      requireString(args.ticketId, 'ticketId'),
    );
    return { changes: result.changes || 0 };
  }

  // --- The member row a release deletes ----------------------------------------------

  // The one way a membership ends. `program_members` is keyed by the session, so the id alone is the
  // whole predicate (a caller cannot delete another program's row by naming it).
  function programMemberDelete(args = {}) {
    const db = handle();
    const result = db.prepare('DELETE FROM program_members WHERE ctm_session_id = ?')
      .run(requireString(args.ctmSessionId, 'ctmSessionId'));
    return { changes: result.changes || 0 };
  }

  // --- Session asks -----------------------------------------------------------

  /** One row, normalized to camelCase — the same shape store-read.js gives every other program row. */
  function toAskRow(row) {
    if (!row) return null;
    return {
      id: String(row.id),
      fromCtmSessionId: String(row.from_ctm_session_id),
      toCtmSessionId: String(row.to_ctm_session_id),
      question: String(row.question == null ? '' : row.question),
      state: String(row.state),
      answer: row.answer == null ? null : String(row.answer),
      askEventId: row.ask_event_id == null ? null : Number(row.ask_event_id),
      replyEventId: row.reply_event_id == null ? null : Number(row.reply_event_id),
      createdAtMs: Number(row.created_at_ms || 0),
      deliveredAtMs: row.delivered_at_ms == null ? null : Number(row.delivered_at_ms),
      expiresAtMs: Number(row.expires_at_ms || 0),
      settledAtMs: row.settled_at_ms == null ? null : Number(row.settled_at_ms),
      ...askMachineFields(row),
    };
  }

  function sessionAskCreate(args = {}) {
    const db = handle();
    const id = args.id ? String(args.id) : newId('ask');
    const state = args.state === undefined || args.state === null ? 'queued' : String(args.state);
    assertAskState(state, ASK_STATES);
    db.prepare(`INSERT INTO session_asks
        (id, from_ctm_session_id, to_ctm_session_id, question, state, answer, ask_event_id, reply_event_id,
         created_at_ms, delivered_at_ms, expires_at_ms, settled_at_ms, from_machine_instance_id, to_machine_instance_id)
        VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, NULL, ?, ?)`).run(
      id,
      requireString(args.fromCtmSessionId, 'fromCtmSessionId'),
      requireString(args.toCtmSessionId, 'toCtmSessionId'),
      requireString(args.question, 'question'),
      state,
      args.askEventId === undefined || args.askEventId === null ? null : toInt(args.askEventId, null),
      toInt(args.createdAtMs, Date.now()),
      toInt(args.expiresAtMs, Date.now()),
      // NULL = local — an unnamed machine writes the row exactly as before.
      ...askMachineColumns(args),
    );
    return { id };
  }

  // queued -> delivered, ONCE: guarded by `state = 'queued'`, so a redelivery after a lease expiry (or
  // two drains racing the same row) cannot move the delivery clock again.
  function sessionAskMarkDelivered(args = {}) {
    const db = handle();
    const result = db.prepare(`UPDATE session_asks SET state = 'delivered', delivered_at_ms = ?,
          ask_event_id = COALESCE(?, ask_event_id)
        WHERE id = ? AND state = 'queued'`).run(
      toInt(args.deliveredAtMs, Date.now()),
      args.askEventId === undefined || args.askEventId === null ? null : toInt(args.askEventId, null),
      requireString(args.id, 'id'),
    );
    return { changes: result.changes || 0 };
  }

  // The settle + its pending-delivery cancel + the asker's reply
  // live in their own module (settleAskRow) so this factory stays inside its own-line budget; the op is
  // a thin call with the open handle.
  function sessionAskSettle(args = {}) {
    return settleAskRow(handle(), args);
  }

  function sessionAskGet(args = {}) {
    const db = handle();
    return { ask: toAskRow(db.prepare('SELECT * FROM session_asks WHERE id = ?').get(requireString(args.id, 'id'))) };
  }

  // direction 'in' = asks TO this session, 'out' = asks FROM it. `openOnly` narrows to the open
  // states, and the order is newest-first (the list a caller reads). A MISSING sessionId with
  // `openOnly` is the sweep's reading — every open ask, whoever it belongs to — and is refused
  // otherwise, so the op can never be used to enumerate closed asks across sessions.
  function sessionAskList(args = {}) {
    const db = handle();
    const sessionId = args.sessionId === undefined || args.sessionId === null ? '' : String(args.sessionId);
    const limit = Math.min(Math.max(toInt(args.limit, 20), 1), 200);
    const openOnly = `state IN ('queued','delivered')`;
    if (!sessionId) {
      if (!args.openOnly) throw storeError('invalid_args', 'sessionAskList needs sessionId or openOnly', { field: 'sessionId' });
      return { asks: db.prepare(`SELECT * FROM session_asks WHERE ${openOnly} ORDER BY created_at_ms ASC, rowid ASC LIMIT ?`)
        .all(limit).map(toAskRow) };
    }
    const column = String(args.direction || 'in') === 'out' ? 'from_ctm_session_id' : 'to_ctm_session_id';
    let sql = `SELECT * FROM session_asks WHERE ${column} = ?`;
    if (args.openOnly) sql += ` AND ${openOnly}`;
    sql += ' ORDER BY created_at_ms DESC, rowid DESC LIMIT ?';
    return { asks: db.prepare(sql).all(sessionId, limit).map(toAskRow) };
  }

  /** The abuse cap's reading: how many asks from `from` to `to` are still open. */
  function sessionAskOpenCount(args = {}) {
    const db = handle();
    const row = db.prepare(`SELECT COUNT(*) AS n FROM session_asks
        WHERE from_ctm_session_id = ? AND to_ctm_session_id = ? AND state IN ('queued','delivered')`)
      .get(requireString(args.fromCtmSessionId, 'fromCtmSessionId'), requireString(args.toCtmSessionId, 'toCtmSessionId'));
    return { count: Number((row && row.n) || 0) };
  }

  // --- The /sa watch list ----------------------------------------------------

  /** One row, normalized to camelCase — the same shape every other program row reader gives. */
  function toWatchRow(row) {
    if (!row) return null;
    return {
      programId: String(row.program_id),
      ctmSessionId: String(row.ctm_session_id),
      ownerQuote: String(row.owner_quote == null ? '' : row.owner_quote),
      addedAt: row.added_at == null ? null : String(row.added_at),
      removedAt: row.removed_at == null ? null : String(row.removed_at),
    };
  }

  // The one way a watch starts (or comes back): the PK is (program_id, ctm_session_id), so a second
  // add of a REMOVED row un-removes it instead of failing — that is the "re-watch works" rule, and the
  // whole reason the row is soft-deleted rather than deleted.
  function programWatchAdd(args = {}) {
    const db = handle();
    const result = db.prepare(`INSERT INTO program_watches
        (program_id, ctm_session_id, owner_quote, added_at, removed_at, machine_id)
        VALUES (?, ?, ?, ?, NULL, ?)
        ON CONFLICT(program_id, ctm_session_id) DO UPDATE SET
          owner_quote = excluded.owner_quote,
          added_at = excluded.added_at,
          removed_at = NULL,
          machine_id = excluded.machine_id`).run(
      requireString(args.programId, 'programId'),
      requireString(args.ctmSessionId, 'ctmSessionId'),
      requireString(args.ownerQuote, 'ownerQuote'),
      toIso(args.addedAt),
      // The machine the watched session runs on, bound at the point of use. Absent
      // (or blank) writes NULL, i.e. a LOCAL watch — the row every earlier caller writes, exactly.
      optionalText(args.machineId),
    );
    return { changes: result.changes || 0 };
  }

  // Guarded by `removed_at IS NULL`, so a second remove of the same pair changes nothing (the caller
  // then answers "not watched" rather than reporting a second removal).
  function programWatchRemove(args = {}) {
    const db = handle();
    // The removed row's `machine_id` is read BEFORE the soft delete and returned
    // beside `changes`, so `unwatchSession` can enqueue the UNWATCH notice to the row's machine
    // without re-resolving the target. A row that was not live names no machine: '' (local).
    const programId = requireString(args.programId, 'programId');
    const ctmSessionId = requireString(args.ctmSessionId, 'ctmSessionId');
    const live = db.prepare(`SELECT machine_id FROM program_watches
        WHERE program_id = ? AND ctm_session_id = ? AND removed_at IS NULL`).get(programId, ctmSessionId);
    const result = db.prepare(`UPDATE program_watches SET removed_at = ?
        WHERE program_id = ? AND ctm_session_id = ? AND removed_at IS NULL`).run(
      toIso(args.removedAt), programId, ctmSessionId,
    );
    const changes = result.changes || 0;
    const machineId = changes > 0 && live && live.machine_id ? String(live.machine_id) : '';
    return { changes, machineId };
  }

  // The EM's list and the board's `watched` block. `includeRemoved` is the history reading; the
  // default is the LIVE list (a removed watch is simply not watched any more).
  function programWatchList(args = {}) {
    const db = handle();
    const programId = requireString(args.programId, 'programId');
    const sql = args.includeRemoved
      ? 'SELECT * FROM program_watches WHERE program_id = ? ORDER BY added_at ASC, rowid ASC'
      : 'SELECT * FROM program_watches WHERE program_id = ? AND removed_at IS NULL ORDER BY added_at ASC, rowid ASC';
    return { watches: db.prepare(sql).all(programId).map(toWatchRow) };
  }
  const OPS = Object.freeze({
    programCreate,
    programUpdate: (args = {}) => updateProgram(handle(), args),
    programLaneCreate,
    programLaneUpdate,
    programLaneRebind: (args = {}) => rebindProgramLaneRow(handle(), args), // module-scope CAS body
    programReportAppend,
    programMemberUpsert,
    programRulingAdd,
    programRulingRevoke,
    programEventEnqueue,
    // Both claim paths are module scope — `claimEventsDue` keeps the per-row backoff,
    // `claimEventsForTarget` is the per-target claim that ignores `next_retry_at_ms`.
    programEventClaim: (args = {}) => claimEventsDue(handle(), args),
    programEventClaimForTarget: (args = {}) => claimEventsForTarget(handle(), args),
    programEventSettle,
    programGrantCreate,
    programGrantSetState,
    programGrantConsume,
    programBatchOpen,
    programBatchAddMember,
    programBatchClose,
    programBatchSetState,
    programBatchMemberSetState,
    programMemberDelete,
    programEventsCancelPending: (args = {}) => cancelProgramPendingEvents(handle(), args),
    programMembersDeleteByProgram: (args = {}) => deleteProgramMembers(handle(), args),
    sessionAskCreate,
    sessionAskMarkDelivered,
    sessionAskSettle,
    sessionAskGet,
    sessionAskList,
    sessionAskOpenCount, sessionAskBindRemote: (args = {}) => bindSessionAskRemote(handle(), args), // the remote-ask shadow-row binding
    programWatchAdd,
    programWatchRemove,
    programWatchList,
    ...createQuestionOps(handle), // the ledger's writes + open-row read
    ...siblingOps({ handle, newId, storeError, requireString, toIso, toInt, JOIN_STATES, CLAIM_STATES, optionalText, OWNER_QUESTION_CLOSE_STATES }),
  });

  /**
   * The ONE owner-mutation surface: a closed switch over the program ops. Unknown op names
   * are refused — the map above IS the write vocabulary.
   * @param {string} op one of PROGRAM_OPS
   * @param {object} args the op's named arguments
   */
  function mutate(op, args = {}) {
    const fn = OPS[String(op || '')];
    if (!fn) throw storeError('unknown_op', `Unknown program store op: ${String(op || '')}`, { op: String(op || '') });
    const result = fn(args || {});
    flushWal();
    return result;
  }

  return { mutate, ensureOnce: ensureProgramStore, ops: PROGRAM_OPS };
}

module.exports = {
  createProgramStore, ensureProgramStore, PROGRAM_OPS, PROGRAM_STATES, EVENT_STATES, GRANT_STATES,
  BATCH_STATES, BATCH_MEMBER_STATES, LANE_UPDATE_COLUMNS, JOIN_STATES, CLAIM_STATES,
  // The question-ledger readers/writer helper — module scope so the report
  // recorder, the board, the watchdog and the EM answer door all read the SAME rows and refusal
  // semantics without holding a store instance.
  listOpenQuestions, listLaneQuestions, programQuestionGet, toQuestionRow, QUESTION_STATES, QUESTION_SETTLE_STATES, QUESTION_DECIDERS,
  // `listRetainedNotices` now lives in lib/storage/retained-notices.js (the
  // store keeps no renderer require); these two row helpers are exported for that reader.
  toInt, decodeEventPayload,
  // The rebind's read half — lib/program/lane-rebind.js settles each id via mutate.
  listLaneRebindRoleEventIds, PROGRAM_SCOPED_KINDS,
};
