'use strict';

// The ONE way a session
// payload row learns which program it belongs to.
//
// "program_members(ctm_session_id PK, program_id, role em|tl, ticket_id); workers are members
// through worker_sessions.parent_ctm_session_id. Session payloads (active and recent, including
// fleet rows) carry program: {id, label, role, ticketId, lane}." The `lane` field is the lane slug
// for a TL (and, through the inherited object, for its workers), null for the EM.
//
// The value's display text is `label`, read
// per read through store-read.js `programLabel` — the EM session's title, else `programs.title`, else
// `sa <last 4 of the id>`. The retired program name (programs.slug) is never read here.
//
// The rule that makes this cheap: the payload builders run per ROW (and per broadcast, for every
// session, ~5x/second), so a per-row `SELECT ... WHERE ctm_session_id = ?` is out of the question.
// The whole membership table is read ONCE into a Map keyed by ctm_session_id, and every row then
// answers from memory. The Map is refreshed (a) every PROGRAM_FIELD_TTL_MS (30 s, own
// budget), or (b) immediately when a membership writer calls `invalidateProgramCache(deps)`.
//
// The callers the payload builders already are — server/parts/44-session-payload.js
// `_sessionPayload(s)` and server/parts/16-recent-session.js `_recentSessionFromDbRow(row)` —
// cannot grow (file-size lint), so this module is also the POST-PROCESSING step they call: one
// `annotateProgramRows(rows, deps)` for a whole list, one DB read for N rows, `program: null` on
// every non-member (the field is always present, never omitted — a client can tell "no program"
// from "not asked").
//
// The map is
// the VIEWER's own truth, so it only ever stamps the viewer's OWN rows. A row tagged
// `machine` (another machine's row, fanned in by the catalog/fleet merge seams) keeps the `program`
// stamp it arrived with — the owner stamped it, not us. `CTM_PROGRAM_POOL=0`  restores the
// earlier single line.
//
// Every read degrades to "no program": a CTM whose program tables were never created, a closed or
// locked handle, or a corrupt row must never take a sessions payload down with it. A read failure
// caches an EMPTY map for the TTL rather than retrying per row — a doomed handle would otherwise
// turn every broadcast into N failing prepares.
//
// A TL LANE row also carries the two chips the sidebar draws —
// `question: {state, blocking}` (the lane's most urgent OPEN or ESCALATED question) and
// `approval: {tier}` (its pending approval tier). The question half rides the SAME statement as the
// memberships (a third UNION ALL branch), so the one-read-per-TTL-window property the payload's own
// tests pin is unchanged; the approval half is read from lane-approvals' in-memory registry, so it
// is live with no read at all. Both fields are ABSENT when there is nothing to show, and a lane with
// neither keeps the very object the cache holds.

const { resolveProgramDb } = require('./membership');
const { programLabel, safeJsonParse } = require('./store-read');
const { programPoolEnabled } = require('./pool-flag');
const { tlDecisionsEnabled } = require('./tl-decisions-flag');
// The lane-approval chip reader. Same module instance lib/program/board.js reads,
// so the board and the sidebar cannot disagree about a lane's pending approval.
const laneApprovals = require('./lane-approvals');
// The ONE payload-site view helper, so a LOCAL row's `titleView` — resolved by the
// payload/card builder BEFORE this pass stamps `program` — can be re-resolved once the row carries its
// lane. Pure string work; no read is added here (the membership map above is the only read).
const { resolvePayloadTitleView, membershipForRow } = require('../session-title/policy');

/** refresh budget: the map is at most this old unless a writer invalidates it first. */
const PROGRAM_FIELD_TTL_MS = 30_000;

// One cache entry per core handle (a WeakMap, so a replaced/closed handle is collectable and can
// never serve another database's memberships).
const _cache = new WeakMap();
let _defaultDbModule = null;

/** The production db module, resolved lazily so requiring this file never boots the database. */
function defaultDeps() {
  if (!_defaultDbModule) _defaultDbModule = require('../../db');
  return { dbModule: _defaultDbModule };
}

/** deps with a usable db module: the caller's when it named one, the production module otherwise. */
function effectiveDeps(deps) {
  // A caller that NAMED a handle owns it -- including an explicit `{ db: null }`, which must mean
  // "no program db here" and never fall through to the production module.
  if (deps && typeof deps === 'object' && ('db' in deps || 'dbModule' in deps)) return deps;
  return defaultDeps();
}

// The spawner-service head's queue numbers (`lib/oneoff/payload.js#serviceHeadLabel`) come from the
// landing root's own files, read by lib/oneoff/payload.js#queueFactsFor — never a fork, never git, and
// never a blocking read: it answers from its cache and refreshes in the background with async
// I/O, so the first list after a boot shows children only until that read lands. It is the DEFAULT
// here (not only at one call site) because the sessions list is built on three paths — the solicited
// reply (server/parts/42-active-session.js), the browser broadcast and the peer catalog
// (server/parts/46-heartbeat-token.js) — and a head that read its numbers on one of them and not the
// others would be a different row on each.
function defaultQueueFacts() {
  return require('../oneoff/payload').queueFactsFor;
}

/**
 * The id a session-list row keys its session by: every shape in the tree uses one of these
 * (`id` on the broadcast payload, `sessionId`/`ctmSessionId` on a catalog/fleet row).
 */
function rowSessionId(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.sessionId != null ? row.sessionId
    : row.id != null ? row.id
      : row.ctmSessionId != null ? row.ctmSessionId
        : row.ctm_session_id;
  return String(raw == null ? '' : raw).trim();
}

/** The lead a worker row was delegated from ("workers are members through their parent"). */
function rowParentId(row) {
  if (!row || typeof row !== 'object') return '';
  const raw = row.parentAgentSessionId != null ? row.parentAgentSessionId
    : row.parent_agent_session_id != null ? row.parent_agent_session_id
      : row.parentId != null ? row.parentId
        : row.parent_id;
  return String(raw == null ? '' : raw).trim();
}

// The lane chip's QUESTION half, as the third row type of the SAME statement —
// one read still answers the whole payload. `q_state` is the chip's own vocabulary (the ledger state a
// lane row shows: `open` or `escalated`); the where-clause is the one place the ledger's five states
// (lib/storage/program-store.js QUESTION_STATES) are narrowed to the two a lane is still waiting on. The
// most urgent row per lane is picked by rank in JS (`mostUrgentQuestion`) — never by row order — and two
// rows of equal rank are the same chip, so the statement needs no ORDER BY (which a UNION could only
// apply to the whole result anyway). The membership branches pad both columns with NULL.
const LANE_QUESTION_NULLS = 'NULL AS q_blocking, NULL AS q_state';
const QUESTION_LEDGER_SELECT = "SELECT 'question' AS src, NULL AS session_id, NULL AS program_id, NULL AS role,"
  + ' q.ticket_id AS ticket_id, NULL AS program_title, NULL AS em_title, NULL AS lane_slug,'
  + ' NULL AS lane_ended_json, NULL AS lane_report_state, NULL AS em_session_id,' // A ledger row is not a lane row
  + ' NULL AS claim_label, NULL AS home_instance_id,' // A ledger row is no lane row
  + " q.blocking AS q_blocking, q.state AS q_state FROM program_questions q"
  + " WHERE q.state IN ('open', 'escalated')";

// The LOCAL branch: this machine's own program_members rows. The query reaches the lane slug with a
// LEFT JOIN on the membership row's own ticket_id (a lane slug, when the ticket names one; null for the
// EM and for a ticket that is not a lane), and the label comes from a LEFT JOIN on the
// program's EM session (its title, else `programs.title`). Programs, program_members, program_lanes and
// ctm_sessions are all 'core' tables (lib/migrations/v64-program-store.js), so ONE core handle serves
// them all. Flag off  sends the LOCAL branch alone (plus the question branch below) — the
// earlier membership columns, byte for byte.
// The
// lane row's `ended_json` rides the SAME statement, so "this lane has ended" costs no second read and
// the one-read-per-TTL-window property stands. It is read through the row's own `ticket_id` join; a
// membership row that names no lane gets NULL, which is exactly "open".
// The
// stamp also names the program's EM session (`p.em_ctm_session_id AS em_session_id`) — the id a phone
// card uses to draw its "Open main session" door when the EM's own row is not in the group. The
// question-ledger and claim branches pad the SAME position with NULL, so all three branches keep one
// column order and the one-query-per-TTL-window property is untouched.
// The
// lane stamp also names the lane's LATEST report state (`program_reports.state` of the max-id row),
// read through the row's own `ticket_id` on the SAME statement — so a phone lane row can say "Ready"
// or "Blocked" instead of looking like any idle row. `report` is stamped only for a TL row
// whose lane has NOT ended (see laneReportFields); the claim and question branches pad the SAME
// position with NULL, so the one-column-order/one-statement-per-TTL property stands.
const LOCAL_MEMBERSHIP_COLUMNS = 'm.ctm_session_id AS session_id, m.program_id AS program_id, m.role AS role,'
  + ' m.ticket_id AS ticket_id, p.title AS program_title, s.title AS em_title, l.slug AS lane_slug,'
  + ' l.ended_json AS lane_ended_json,'
  + ' (SELECT r.state FROM program_reports r WHERE r.ticket_id = m.ticket_id ORDER BY r.id DESC LIMIT 1)'
  + ' AS lane_report_state, p.em_ctm_session_id AS em_session_id';
const LOCAL_MEMBERSHIP_FROM = ' FROM program_members m JOIN programs p ON p.id = m.program_id'
  + ' LEFT JOIN ctm_sessions s ON s.id = p.em_ctm_session_id'
  + ' LEFT JOIN program_lanes l ON l.ticket_id = m.ticket_id';
// The LAST-RUNG fallback: the earlier membership query on its own, with no question branch. A handle
// that predates the v68 ledger (lib/migrations/v68-program-questions.js) loses only the chips.
const LOCAL_MEMBERSHIP_SELECT = `SELECT ${LOCAL_MEMBERSHIP_COLUMNS}${LOCAL_MEMBERSHIP_FROM}`;
// The local branch as the union spells it: typed `src`, the two claim-only columns padded with NULL.
const LOCAL_MEMBERSHIP_BRANCH = `SELECT 'local' AS src, ${LOCAL_MEMBERSHIP_COLUMNS}, NULL AS claim_label,`
  + ` NULL AS home_instance_id, ${LANE_QUESTION_NULLS}${LOCAL_MEMBERSHIP_FROM}`;

// The CLAIM branch: the MEMBER machine's own claims, so a TL whose program is homed elsewhere still stamps
// `program` on its OWN rows — with `home`, the one field a local membership does not carry. The claim's
// program has no row on this machine, so its label travels in the claim itself. `src` types the row;
// the local branch pads the two claim-only columns with NULL and carries `src='local'`, so the two
// branches have the same shape and the WHOLE map is still built by ONE query per TTL window — the
// property tests/program-groups.test.js and tests/program-payload-owner-stamp.test.js pin. The query pads
// the lane's `ended_json` with NULL here too: the lane row itself lives on the HOME machine, so
// a claim can never speak for its end.
const CLAIM_MEMBERSHIP_SELECT = "SELECT 'claim' AS src, c.ctm_session_id AS session_id, c.program_id AS program_id,"
  + " 'tl' AS role, c.ticket_id AS ticket_id, NULL AS program_title, NULL AS em_title, c.lane_slug AS lane_slug,"
  + ' NULL AS lane_ended_json, NULL AS lane_report_state, NULL AS em_session_id,' // A claim stores no EM id; no lane row state here
  + ' c.label AS claim_label, c.home_instance_id AS home_instance_id, '
  + " NULL AS q_blocking, NULL AS q_state FROM program_member_claims c WHERE c.state = 'active'";

/**
 * The
 * value of a LANE row whose lane has ENDED gains `ended: true` — and, while the lane's session is
 * still being kept (hour), `endedKept: true`. Both keys are ABSENT on an open lane, so every
 * open-lane payload stays byte-for-byte what it was and the client can tell "open" from "no
 * program" the same way it always could.
 *
 * `ended_json` is non-null exactly when the lane has ended (lib/program/lane-close.js#isClosedProgramLane
 * reads the same column), and its `keep_session` flag is the keep the watchdog honours. A corrupt
 * record still means "ended" (the write happened); it just cannot claim to be kept.
 */
function laneEndedFields(value, endedJson) {
  if (endedJson === undefined || endedJson === null) return value;
  const out = Object.assign({}, value, { ended: true });
  const ended = safeJsonParse(endedJson);
  if (ended && ended.keep_session === true) out.endedKept = true;
  return out;
}

/** The report states the payload carries. `progress`/`waiting`/`dropped` say nothing the
 * phone row draws, so they are not in the set and leave the value untouched. */
const LANE_REPORT_STATES = Object.freeze(['ready', 'blocked', 'failed']);

/**
 * Add `report` to a
 * TL LANE row's value when — and only when — the lane's LATEST `program_reports` row is one of
 * LANE_REPORT_STATES and the lane has not ended. `reportState` is the statement's `lane_report_state`
 * column (NULL when the lane has no reports / is not a lane). `endedJson` is the identical value
 * `laneEndedFields` just read: an ended lane never grows `report` (the row says `Ended` instead). Every
 * other row — an EM row, a claim row, a lane with no reports — returns `value` UNCHANGED, so its
 * payload is byte-for-byte what it was before this field existed.
 */
function laneReportFields(value, reportState, endedJson) {
  if (String((value && value.role) || '') !== 'tl') return value;
  if (endedJson !== undefined && endedJson !== null) return value;
  const state = String(reportState == null ? '' : reportState);
  if (!LANE_REPORT_STATES.includes(state)) return value;
  return Object.assign({}, value, { report: state });
}

/** The question chip's precedence — escalated > blocking > open. Two rows of
 * equal rank produce the same chip, so the comparison is total on what the lane row draws. */
function questionRank(question) {
  if (question.state === 'escalated') return 2;
  return question.blocking === true ? 1 : 0;
}

/**
 * Fold ONE question-ledger row into the lane's chip state — the most urgent row
 * wins, and the first row of a rank wins (they are the same chip either way). A row the statement did
 * not ask for (a fake/older handle answering with membership rows) and a row with no ticket to key on
 * are both ignored, so this can never invent a chip.
 */
function mostUrgentQuestion(laneQuestions, row) {
  const ticketId = String(row.ticket_id == null ? '' : row.ticket_id).trim();
  const state = String(row.q_state == null ? '' : row.q_state);
  if (!ticketId || (state !== 'open' && state !== 'escalated')) return;
  const next = { state: state, blocking: row.q_blocking === true || Number(row.q_blocking) === 1 };
  const prior = laneQuestions.get(ticketId);
  if (prior && questionRank(prior) >= questionRank(next)) return;
  laneQuestions.set(ticketId, next);
}

/**
 * The whole membership table as one Map, plus the lane-question Map: ctm_session_id -> the
 * payload value `{id, label, role, ticketId, lane, emSessionId}`, plus `home` for a claim, and ticket_id ->
 * `{state, blocking}` for the lanes the chip is drawn on.
 * Exactly ONE statement per TTL window — in both flag states.
 *
 * Three rungs, each costing a prepare only on the handle the rung above it could not answer:
 *   1. claims + locals + the question ledger (the production shape);
 *   2. locals + the question ledger (a store predating v66's claims, or the pool flag off);
 *   3. the earlier membership query alone (a store predating v68's ledger — no chips, never no
 *      program: the SAME resilience the claims rung already had).
 */
function readMembershipMap(db) {
  const map = new Map();
  const laneQuestions = new Map();
  const claims = new Map();
  const pooled = programPoolEnabled();
  let rows = null;
  if (pooled) {
    try {
      rows = db.prepare(`${CLAIM_MEMBERSHIP_SELECT} UNION ALL ${LOCAL_MEMBERSHIP_BRANCH}`
        + ` UNION ALL ${QUESTION_LEDGER_SELECT}`).all();
    } catch {
      // HANDLE: a handle whose store predates v66 (or a bare fixture) has no program_member_claims,
      // and ONE missing table must not cost this machine its OWN memberships. Fall through to rung 2.
      rows = null;
    }
  }
  if (rows === null) {
    try {
      rows = db.prepare(`${LOCAL_MEMBERSHIP_BRANCH} UNION ALL ${QUESTION_LEDGER_SELECT}`).all();
    } catch {
      // HANDLE: ... and a store predating the v68 question ledger loses only the CHIPS. A failure here
      // reaches the caller's own catch, which means "no program tables at all".
      rows = db.prepare(LOCAL_MEMBERSHIP_SELECT).all();
    }
  }
  for (const row of rows || []) {
    if (String(row.src || '') === 'question') { mostUrgentQuestion(laneQuestions, row); continue; }
    const sessionId = String(row.session_id == null ? '' : row.session_id).trim();
    if (!sessionId) continue;
    if (String(row.src || '') === 'claim') claims.set(sessionId, row); // applied after the locals below
    else {
      const programId = String(row.program_id == null ? '' : row.program_id);
      map.set(sessionId, laneReportFields(laneEndedFields({
        id: programId,
        label: programLabel({ id: programId, title: row.program_title, em_title: row.em_title }),
        role: String(row.role == null ? '' : row.role),
        ticketId: row.ticket_id == null ? null : String(row.ticket_id),
        lane: row.lane_slug == null ? null : String(row.lane_slug),
        // The program's EM session, on the EM row and on every TL row alike. A row whose
        // statement did not carry the column (a legacy/hand-rolled fixture) stamps null, never throws.
        emSessionId: row.em_session_id == null ? null : String(row.em_session_id),
      }, row.lane_ended_json), row.lane_report_state, row.lane_ended_json));
    }
  }
  // A LOCAL member row WINS over a claim for the same session (a session this machine owns is
  // stamped from program_members, never from a claim) — hence the local pass above is the map the
  // claims may only ADD to. Flag off leaves `claims` empty because the branch is not in the query.
  for (const [sessionId, row] of claims) {
    if (map.has(sessionId)) continue;
    map.set(sessionId, {
      id: String(row.program_id == null ? '' : row.program_id),
      label: String(row.claim_label == null ? '' : row.claim_label),
      role: 'tl',
      ticketId: row.ticket_id == null ? null : String(row.ticket_id),
      lane: row.lane_slug == null ? null : String(row.lane_slug),
      home: String(row.home_instance_id == null ? '' : row.home_instance_id),
      // A claim holds no EM id, and inventing one would point a phone door at a
      // session this machine does not have — so the key is present and null.
      emSessionId: null,
    });
  }
  return { map, laneQuestions };
}

/**
 * The two chips a TL LANE row carries beside its value —
 * `question: {state, blocking}` (the lane's most urgent open/escalated ledger row, from the statement's
 * own question branch) and `approval: {tier, approval_id}` (its pending tier plus the card id, from
 * lib/program/lane-approvals.js's in-memory registry). The tier is read here, per build, and never
 * cached: the registry IS the live state, so the chip follows an approval the moment it is raised —
 * and `{tier, approval_id}` (no age) means the value cannot churn with an age the client has no reader
 * for. An empty `approval_id` is what tells the client no card was raised (`delivery_blocked`).
 *
 * The flag (CTM_PROGRAM_TL_DECISIONS) gates the approval chip exactly as lib/program/board.js gates its
 * own: with the flag off, no lane approval is routed, so no chip is drawn. Absent when there is nothing
 * to show, and a lane with neither keeps the very object the cache holds — a value with nothing pending
 * is byte-for-byte what it was before these fields existed, and a non-lane row never grows them.
 */
function laneChipFields(program, laneQuestions, decisionsOn) {
  if (!program || String(program.role || '') !== 'tl') return program;
  const ticketId = program.ticketId == null ? '' : String(program.ticketId);
  if (!ticketId) return program;
  const question = laneQuestions.get(ticketId) || null;
  const approval = decisionsOn ? laneApprovals.readLaneApproval(ticketId) : null;
  if (!question && !approval) return program;
  const out = Object.assign({}, program);
  if (question) out.question = { state: question.state, blocking: question.blocking === true };
  if (approval) out.approval = { tier: String(approval.tier || ''), approval_id: String(approval.approval_id || '') };
  return out;
}

/**
 * The cached read for `deps` core handle: `{at, map, laneQuestions}` — the membership Map plus the
 * lane-question Map, both answered by ONE statement per TTL window. Never throws. `options.force`
 * re-reads; `options.ttlMs` overrides the window (tests).
 */
function programCache(deps, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ttl = Number.isFinite(opts.ttlMs) ? Math.max(0, Number(opts.ttlMs)) : PROGRAM_FIELD_TTL_MS;
  let db = null;
  try {
    db = resolveProgramDb(effectiveDeps(deps));
  } catch {
    return { at: 0, map: new Map(), laneQuestions: new Map() }; // expected: no program handle to ask
  }
  if (!db) return { at: 0, map: new Map(), laneQuestions: new Map() };
  const now = Date.now();
  const cached = _cache.get(db);
  if (opts.force !== true && cached && now - cached.at < ttl) return cached;
  let read;
  try {
    read = readMembershipMap(db);
  } catch {
    // expected: no program tables (or an unreadable handle) means nobody is a member; cache the
    // empty answer for the TTL so a doomed handle is not re-prepared once per row per broadcast.
    read = { map: new Map(), laneQuestions: new Map() };
  }
  const entry = { at: now, map: read.map, laneQuestions: read.laneQuestions };
  _cache.set(db, entry);
  return entry;
}

/** The membership Map alone (the value per session) — what the older callers below ask for. */
function membershipMap(deps, options = {}) {
  return programCache(deps, options).map;
}

/**
 * payload value for ONE session: `{id, label, role, ticketId, lane}` for a program member,
 * else null. Pure after the first read in a TTL window.
 */
function programFieldFor(sessionId, deps = {}) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id) return null;
  return membershipMap(deps, deps).get(id) || null;
}

/**
 * payload value for one ROW, including a worker's inherited membership: a worker is a
 * program member through `worker_sessions.parent_ctm_session_id`, so a worker row whose own id is
 * not a member takes its (visible) parent lead's program. Null when neither is a member.
 *
 * The single-row twin of `annotateProgramRows`' `emPinned`: this helper sees ONE row, so
 * the program's pin is known only when the row IS the program's EM (its own `lifecyclePinned`). In that
 * one case the field is stamped on the returned copy; a TL row, or a worker whose pin lives on its
 * lead's row, leaves the key ABSENT rather than guessing `false` (the field is never defaulted). Gated
 * on the same `CTM_PROGRAM_POOL` switch as the list pass, so OFF restores the earlier line here too.
 */
function programFieldForRow(row, deps = {}) {
  if (!row || typeof row !== 'object') return null;
  const own = programFieldFor(rowSessionId(row), deps);
  const program = own || (rowParentId(row) ? programFieldFor(rowParentId(row), deps) : null);
  if (program && programPoolEnabled() && !rowMachine(row) && String(program.role || '') === 'em') {
    return Object.assign({}, program, { emPinned: row.lifecyclePinned === true || row.lifecycle_pinned === true });
  }
  return program;
}

/**
 * The machine a row is TAGGED with. `machine` is stamped by the merge seams —
 * lib/remote-machine-catalog.js's `remoteRows()` puts each catalog row's own machine instanceId on
 * it and `mergeSessionRows()` puts `''` on every local row, and lib/fleet-session-lists.js's
 * `dedupeFleetRows()` stamps `machine: list.machine_id` on each fanned-in box row while the local
 * rows are kept AS IS (no key at all, or the merge seam's `''`). So truthiness is the discriminator
 * names: non-empty = another machine's row, ''/absent = a local row.
 */
function rowMachine(row) {
  if (!row || typeof row !== 'object' || row.machine == null) return '';
  return String(row.machine).trim();
}

/** a remote row keeps the stamp it arrived with — a `program` object, else null (never a copy). */
function keptRemoteStamp(row) {
  const program = row ? row.program : null;
  return program && typeof program === 'object' ? program : null;
}

/**
 * The post-processing step the payload builders call: stamp `program` on every row of a list with
 * ONE membership read (never one per row). `program` is always set — `null` for a non-member.
 * A REMOTE row (`machine` a non-empty string) is never looked up here: it keeps the
 * program object its own machine delivered, or `null` when it arrived without one.
 * Returns the same array (mutated in place) so a caller can wrap a builder call site in one line.
 *
 * "A machine stamps `program` only on rows for its own sessions ... A row tagged
 * `machine` (from another machine) keeps the stamp it arrived with. No viewer recomputes another
 * machine's stamp." So the hub's own map is consulted for LOCAL rows only; a remote row is passed
 * through with its received stamp (null when it arrived with none) — including when the local map
 * happens to hold an entry for that id, which is the bug this change fixes (so every box row's stamp
 * used to be overwritten with null).
 *
 * `CTM_PROGRAM_POOL=0`  restores the earlier line exactly: every row from the local map.
 */
function annotateProgramRows(rows, deps = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const pool = programPoolEnabled();
  // The approval flag is read ONCE per list, exactly like the pool flag above (never per row).
  const decisionsOn = tlDecisionsEnabled();
  // ONE read for the whole list, whatever the rows turn out to be (the map is also what an empty
  // map short-circuits to: `map.get` on it yields undefined, so a non-member is null either way).
  const cache = programCache(deps, deps);
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (pool && rowMachine(row)) {
      row.program = keptRemoteStamp(row);
      continue;
    }
    let program = cache.map.get(rowSessionId(row)) || null;
    if (!program) {
      const parentId = rowParentId(row);
      if (parentId) program = cache.map.get(parentId) || null;
    }
    // A TL LANE value gains `question`/`approval` when — and only when — the lane has
    // something pending; every other value is the very object the cache holds.
    row.program = program ? laneChipFields(program, cache.laneQuestions, decisionsOn) : null;
    // A LOCAL row's payload/card — and so its `titleView` — is built BEFORE this
    // pass stamps `program`, and that builder resolved the view with NO membership (its db read is a
    // ctm_sessions join carrying no lane), so a local lane worker's view kept `prefix:''` with the lane
    // still inside `base`. Now that the row carries its lane stamp, re-resolve it with the SAME helper
    // the payload/card site uses (server/parts/44-session-payload.js#_titleFieldsFor,
    // lib/session-standup.js#classifySessionStandup), so the two surfaces cannot drift. A row with no
    // lane membership (a non-member, a TL, an EM) is left byte-for-byte untouched — same object.
    if (membershipForRow(row) && (row.titleSource || row.title_source)) row.titleView = resolvePayloadTitleView(row, row); // a rank-0 row (no stored source) keeps its builder view: it carries no fallback fields to re-resolve from
  }
  // The program's PIN rides every LOCAL member row, exactly like `emSessionId` already does.
  // The program head is rendered from the EM row alone, so a viewer that has a program's lane rows but
  // not its EM row (a filter dropped it, or a hub list frame transiently lacked it) could not tell the
  // program was pinned. Only the box that OWNS the program knows the EM's pin, and it learns it from the
  // EM's OWN row in this same list (`lifecyclePinned`, stamped by server/parts/44-session-payload.js), so
  // the split is the very local/remote one the stamp above obeys — a REMOTE row keeps the `emPinned` its
  // own machine delivered (`keptRemoteStamp`), never a value recomputed here.
  //   * `emPinnedByProgram` holds one boolean per program whose EM row is IN this list;
  //   * a program whose EM row is ABSENT keeps the field ABSENT — never defaulted to false — so a client
  //     can tell "the EM is here and unpinned" from "the EM is not in this list" (the rule).
  // Gated on `pool` for the same reason the whole split is: CTM_PROGRAM_POOL=0 is the earlier line,
  // which has no `emPinned` at all (tests/program-payload-owner-stamp.test.js pins byte-identity).
  if (pool) {
    const emPinnedByProgram = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || rowMachine(row)) continue; // local rows only
      const stamp = row.program;
      if (!stamp || String(stamp.role || '') !== 'em') continue;
      const programId = String(stamp.id == null ? '' : stamp.id);
      if (!programId) continue;
      emPinnedByProgram.set(programId, row.lifecyclePinned === true || row.lifecycle_pinned === true);
    }
    if (emPinnedByProgram.size) {
      for (const row of rows) {
        if (!row || typeof row !== 'object' || rowMachine(row)) continue;
        const stamp = row.program;
        if (!stamp) continue;
        const programId = String(stamp.id == null ? '' : stamp.id);
        if (!emPinnedByProgram.has(programId)) continue;
        row.program = Object.assign({}, stamp, { emPinned: emPinnedByProgram.get(programId) });
      }
    }
  }
  // The
  // SPAWNER-SERVICE stamp rides the same pass — `parentService`/`oneoff` on every local row whose
  // attempt is still un-reaped, from ONE cached ledger read (lib/oneoff/payload.js). It never throws
  // and never costs a second membership read: a row it cannot place simply keeps no service parent.
  //
  // The queue numbers behind that label come from the landing root's own files by
  // default (see `defaultQueueFacts` above). An explicit `queueFacts` — a function, or `null` to turn
  // the read off — still wins, so a caller that named its own reader keeps it.
  require('../oneoff/payload').oneoffParentFor(rows, {
    db: deps.db, dbModule: deps.dbModule, ledger: deps.oneoffLedger,
    queueFacts: deps.queueFacts === undefined ? defaultQueueFacts() : deps.queueFacts,
    ttlMs: deps.oneoffTtlMs, force: deps.oneoffForce === true, now: deps.now, onError: deps.onError,
  });
  // The session-GROUP stamp rides this same
  // pass, so the four wire sites (heartbeat broadcast, solicited list reply, Recent catalog, phone
  // standup) carry `row.group` with no call site of their own — exactly like `program` above. Unlike
  // `program`, the key is ABSENT on a non-member (the client's "is this row in a group" is a key check),
  // and a TL lane never draws one (the program's EM is the unit a client groups). `deps` is passed
  // through as-is: a caller that named its own world is stamped from THAT world, and `{}` — what every
  // wire site passes — resolves the production one (lib/session-group-stamp.js#_resolveSource).
  require('../session-group-stamp').annotateGroupRows(rows, deps);
  return rows;
}

/** Drop the cached map for `deps` handle — the write path calls this after a program_members write. */
function invalidateProgramCache(deps = {}) {
  try {
    const db = resolveProgramDb(effectiveDeps(deps));
    if (db) _cache.delete(db);
  } catch {
    // expected: nothing cached for an unanswerable db module; the next read rebuilds
  }
}

module.exports = {
  PROGRAM_FIELD_TTL_MS,
  membershipMap,
  programFieldFor,
  programFieldForRow,
  annotateProgramRows,
  invalidateProgramCache,
  rowSessionId,
  rowParentId,
};
