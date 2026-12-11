'use strict';

// The read half of the
// program store.
//
// Every function takes an ALREADY-OPEN core handle and only SELECTs — no ensure, no write, no I/O
// beyond the handle it is given. That is the same split lib/session-edit-paths.js uses for
// listEditPathsAfter(db, …): the writer lives in lib/storage/ behind one owner mutation, the reader
// is a plain function a route (or the board builder) can call with the handle it already holds.
//
// Rows are normalized to camelCase on the way out so callers never re-derive JSON columns or
// Number() the TEXT-stored timestamps more than once. `program_lanes.ended_json`,
// `waiting_on_json`, `model_choice_json` and `placement_json` are parsed here; a corrupt JSON column
// degrades to null rather than throwing (a hand-edited row must not take a whole board read down).
//
// `machine_id` is read through lib/program/lane-machine.js#canonicalLaneMachineId, so a lane written
// before THIS box re-minted its instance id resolves to the successor id and reads as local
// instead of stranding as a remote lane. `canonicalMachineId` is a no-op while the process has
// recorded no alias, so every other lane row is byte-for-byte what it was.

const { canonicalLaneMachineId } = require('./lane-machine');

function safeJsonParse(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null; // expected: a corrupt/hand-edited JSON column degrades to null, never a crash
  }
}

// A program has NO name of its own. Its
// label is its EM session's title, read when shown; `programs.title` is the start-time copy kept as
// the fallback, and `sa <last 4 of the id>` is the last resort. PURE, over `{ id, title, em_title }`
// (any of which may be null). The retired name column is dead: written with the id at create time
// and never read.
const PROGRAM_LABEL_SQL = 'SELECT p.id, p.title, s.title AS em_title FROM programs p'
  + ' LEFT JOIN ctm_sessions s ON s.id = p.em_ctm_session_id WHERE p.id = ?';

// The fixed labels of the
// pseudo-programs that have no `programs` row. `session-notices` is where every attention is
// delivered (lib/attention.js#ATTENTION_PROGRAM_ID); its header must read as a notice, not as an
// unknown program's id suffix.
const FIXED_LABELS = Object.freeze({ 'session-notices': 'notice' });

/** PURE. row = { id, title, em_title } (any may be null). */
function programLabel(row) {
  const id = String((row && row.id) || '');
  // The pseudo-programs a
  // delivery can be addressed to that have no `programs` row at all. Their label is FIXED — checked
  // before every SQL path below — so the prompt header reads `[program notice]`, never `sa xxxx`.
  if (id && FIXED_LABELS[id]) return FIXED_LABELS[id];
  const em = String((row && row.em_title) || '').trim();
  if (em) return em;
  const own = String((row && row.title) || '').trim();
  if (own) return own;
  return id ? `sa ${id.slice(-4)}` : 'sa';
}

/**
 * The label of ONE program, by id — the read callers that hold only an id use (events' prompt
 * header, park's re-seat brief, watch notices, the release notice). Never throws: a database with no
 * `ctm_sessions` table (or no `programs` table at all) falls back to the id's own suffix rather than
 * failing the notice it is rendering.
 * @param {object|null} db an already-open core handle
 * @param {string} programId
 * @returns {string}
 */
function getProgramLabel(db, programId) {
  const id = String(programId == null ? '' : programId).trim();
  // A fixed-label pseudo-program answers before the SQL — there is no row to read, and a
  // database that has never run a program must still label its notices.
  if (id && FIXED_LABELS[id]) return FIXED_LABELS[id];
  if (!db || typeof db.prepare !== 'function' || !id) return programLabel({ id });
  try {
    const row = db.prepare(PROGRAM_LABEL_SQL).get(id);
    return programLabel(row || { id });
  } catch {
    // expected: no ctm_sessions table (a bare program store) — the join is the only part that cannot
    // run, so the second choice, programs.title, is still available.
  }
  try {
    return programLabel(db.prepare('SELECT id, title FROM programs WHERE id = ?').get(id) || { id });
  } catch {
    return programLabel({ id }); // expected: no programs table yet — the id's own suffix
  }
}

function toProgramRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    // The program's name, read when the row is read — the EM session's title when the query
    // joined it (getProgram always tries), else `programs.title`, else `sa <4 of the id>`. Never a
    // stored second name.
    label: programLabel(row),
    title: String(row.title),
    emCtmSessionId: String(row.em_ctm_session_id == null ? '' : row.em_ctm_session_id),
    charter: safeJsonParse(row.charter_json),
    charterVersion: Number(row.charter_version || 0),
    state: String(row.state),
    ended: row.ended_at == null ? null : String(row.ended_at),
    // The durable
    // resolution — `{at, by:'em', outcome, reason}` — parsed like every other JSON column here, so a
    // corrupt/absent value degrades to null instead of taking a board read down. `ended` above stays
    // the raw timestamp column (lane rows use `ended` for their own JSON; a program row must not).
    endedRecord: safeJsonParse(row.ended_json),
    createdAt: row.created_at == null ? null : String(row.created_at),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
  };
}

function toLaneRow(row) {
  if (!row) return null;
  return {
    ticketId: String(row.ticket_id),
    programId: String(row.program_id),
    slug: String(row.slug),
    title: String(row.title),
    laneClass: String(row.lane_class),
    whySession: String(row.why_session),
    scopeMd: String(row.scope_md == null ? '' : row.scope_md),
    sourceMd: String(row.source_md == null ? '' : row.source_md),
    repoRoot: String(row.repo_root == null ? '' : row.repo_root),
    ctmSessionId: row.ctm_session_id == null ? null : String(row.ctm_session_id),
    // The RESOLVED machine id (the raw column read through the proven alias graph), so a
    // re-minted box's own lanes read local. '' = this machine.
    machineId: canonicalLaneMachineId(row.machine_id),
    harness: row.harness == null ? null : String(row.harness),
    modelChoice: safeJsonParse(row.model_choice_json),
    placement: safeJsonParse(row.placement_json),
    waitingOn: safeJsonParse(row.waiting_on_json),
    stallCount: Number(row.stall_count || 0),
    deliveryError: row.delivery_error == null ? null : String(row.delivery_error),
    // The lane brief's DELIVERY state —
    // `{state:'pending'|'delivered'|'unconfirmed', at, session_id}` — written by the acknowledgement
    // watch. The column is ensure-only (lib/migrations/v73-program-lane-brief.js), so a lane row read
    // from a database this change never touched has no `brief_json` at all: `undefined` parses to null, which
    // is the honest "no reading" (the board must not invent `pending` for a lane nobody watched).
    brief: safeJsonParse(row.brief_json),
    ended: safeJsonParse(row.ended_json),
    createdAt: row.created_at == null ? null : String(row.created_at),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
  };
}

function toReportRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    ticketId: String(row.ticket_id),
    ctmSessionId: String(row.ctm_session_id == null ? '' : row.ctm_session_id),
    state: String(row.state),
    summary: String(row.summary == null ? '' : row.summary),
    question: row.question == null ? null : String(row.question),
    waitingOn: safeJsonParse(row.waiting_on_json),
    landingJobId: row.landing_job_id == null ? null : String(row.landing_job_id),
    // The derived "this
    // `ready` carried nothing a machine could check" flag lib/program/report.js wrote on the row. NULL
    // — a row written before the column existed, or with the flag off — stays null, never `false`: the
    // record's own `unverified_ready` is what a reader acts on, and this is record-keeping.
    unverifiedReady: row.unverified_ready === undefined || row.unverified_ready === null
      ? null : Number(row.unverified_ready) === 1,
    at: row.at == null ? null : String(row.at),
  };
}

function toMemberRow(row) {
  if (!row) return null;
  return {
    ctmSessionId: String(row.ctm_session_id),
    programId: String(row.program_id),
    role: String(row.role),
    ticketId: row.ticket_id == null ? null : String(row.ticket_id),
    rulingsSeenVersion: Number(row.rulings_seen_version || 0),
    joinedAt: row.joined_at == null ? null : String(row.joined_at),
  };
}

// The follow-up record
// ("pending next") normalized the way every other row here is — camelCase keys, JSON columns parsed, the
// INTEGER 0/1 `needs_owner` surfaced as a boolean. `rulings_listed_json` degrades to null when unreadable
// (safeJsonParse), never a throw: a hand-edited row must not take the board read down.
function toFollowupRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    programId: String(row.program_id),
    sourceKind: String(row.source_kind),
    sourceTicketId: row.source_ticket_id == null ? null : String(row.source_ticket_id),
    sourceRef: row.source_ref == null ? null : String(row.source_ref),
    kind: String(row.kind),
    text: String(row.text),
    needsOwner: Number(row.needs_owner) === 1,
    ownerQuestionId: row.owner_question_id == null ? null : String(row.owner_question_id),
    state: String(row.state),
    successorTicketId: row.successor_ticket_id == null ? null : String(row.successor_ticket_id),
    settleNote: row.settle_note == null ? null : String(row.settle_note),
    settledBy: row.settled_by == null ? null : String(row.settled_by),
    rulingsListed: safeJsonParse(row.rulings_listed_json),
    pushCount: Number(row.push_count || 0),
    clockBaseMs: Number(row.clock_base_ms || 0),
    createdAt: row.created_at == null ? null : String(row.created_at),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
    settledAt: row.settled_at == null ? null : String(row.settled_at),
  };
}

function toRulingRow(row) {
  if (!row) return null;
  // The provenance columns
  // are exposed under their camelCase names; a NULL column (every row written before those columns existed, and
  // any row whose caller wired no identity resolver) becomes null, never ''.
  const text = (value) => (value === undefined || value === null ? null : String(value));
  return {
    id: String(row.id),
    scope: String(row.scope),
    version: Number(row.version || 0),
    textVerbatim: String(row.text_verbatim == null ? '' : row.text_verbatim),
    saidAt: text(row.said_at),
    saidInSession: text(row.said_in_session),
    revokedAt: text(row.revoked_at),
    filedBySession: text(row.filed_by_session),
    filedByLine: text(row.filed_by_line),
    context: text(row.context),
    revokedBySession: text(row.revoked_by_session),
    revokedByLine: text(row.revoked_by_line),
    revokeReason: text(row.revoke_reason),
  };
}

function toEventRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    programId: String(row.program_id),
    targetCtmSessionId: String(row.target_ctm_session_id),
    kind: String(row.kind),
    payload: safeJsonParse(row.payload_json),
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

// --- The program batch ------------------------------------------------------------

function toBatchRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    programId: String(row.program_id),
    state: String(row.state),
    openedAt: row.opened_at == null ? null : String(row.opened_at),
    closesAt: row.closes_at == null ? null : String(row.closes_at),
    closedReason: row.closed_reason == null ? null : String(row.closed_reason),
    baseSha: row.base_sha == null ? null : String(row.base_sha),
    commitSha: row.commit_sha == null ? null : String(row.commit_sha),
    followupSha: row.followup_sha == null ? null : String(row.followup_sha),
    landingJobId: row.landing_job_id == null ? null : String(row.landing_job_id),
    gateRunId: row.gate_run_id == null ? null : String(row.gate_run_id),
    attempt: Number(row.attempt || 0),
    // The integrator's own record — hand-in spread, size, generator receipts,
    // ejections. Null until an integration ran.
    evidence: safeJsonParse(row.evidence_json),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
  };
}

function toBatchMemberRow(row) {
  if (!row) return null;
  return {
    batchId: String(row.batch_id),
    ticketId: String(row.ticket_id),
    branch: String(row.branch),
    tip: String(row.tip),
    base: String(row.base),
    paths: safeJsonParse(row.paths_json),
    precheck: safeJsonParse(row.precheck_json),
    state: String(row.state),
    ejectReason: row.eject_reason == null ? null : String(row.eject_reason),
    // The member's own hand-in clock, so the batch's spread is last - first.
    handedInAt: row.handed_in_at == null ? null : String(row.handed_in_at),
  };
}

/** The program's OPEN batch (state 'open'), or null. At most one is open at a time. */
function getOpenBatch(db, programId) {
  if (!db || !programId) return null;
  return toBatchRow(db.prepare("SELECT * FROM program_batches WHERE program_id = ? AND state = 'open' ORDER BY opened_at DESC, rowid DESC LIMIT 1")
    .get(String(programId)));
}

/** The program's NEWEST batch whatever its state — what `program_batch_status` reports. */
function latestBatch(db, programId) {
  if (!db || !programId) return null;
  return toBatchRow(db.prepare('SELECT * FROM program_batches WHERE program_id = ? ORDER BY opened_at DESC, rowid DESC LIMIT 1')
    .get(String(programId)));
}

/** Every open batch, oldest first — the watchdog's `closeDue` sweep. */
function listOpenBatches(db) {
  if (!db) return [];
  return db.prepare("SELECT * FROM program_batches WHERE state = 'open' ORDER BY opened_at ASC, rowid ASC")
    .all().map(toBatchRow);
}

function getBatch(db, id) {
  if (!db || !id) return null;
  return toBatchRow(db.prepare('SELECT * FROM program_batches WHERE id = ?').get(String(id)));
}

/** The batch's members in HAND-IN order (rowid = insertion order; the rows carry no timestamp). */
function listBatchMembers(db, batchId) {
  if (!db || !batchId) return [];
  return db.prepare('SELECT * FROM program_batch_members WHERE batch_id = ? ORDER BY rowid ASC')
    .all(String(batchId)).map(toBatchMemberRow);
}

/** The program row, by id, WITH its label (the EM session's title, joined). */
function getProgram(db, id) {
  if (!db || !id) return null;
  const key = String(id);
  try {
    return toProgramRow(db.prepare('SELECT p.*, s.title AS em_title FROM programs p'
      + ' LEFT JOIN ctm_sessions s ON s.id = p.em_ctm_session_id WHERE p.id = ?').get(key));
  } catch {
    // expected: a database with no ctm_sessions table (a bare program store) still has the row — the
    // join is the only part that cannot run, so the label falls back to programs.title.
  }
  try {
    return toProgramRow(db.prepare('SELECT * FROM programs WHERE id = ?').get(key));
  } catch {
    return null; // expected: no programs table yet — "no such program" is the honest answer
  }
}

/** Every lane of a program, oldest first (insertion order is the board's stable order). */
function listLanes(db, programId) {
  if (!db || !programId) return [];
  return db.prepare('SELECT * FROM program_lanes WHERE program_id = ? ORDER BY created_at ASC, ticket_id ASC')
    .all(String(programId)).map(toLaneRow);
}

function getLane(db, ticketId) {
  if (!db || !ticketId) return null;
  return toLaneRow(db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(String(ticketId)));
}

/** The n most recent reports for a lane, NEWEST FIRST (the order computeLaneStage reads). */
function latestReports(db, ticketId, n = 1) {
  if (!db || !ticketId) return [];
  const limit = Number.isFinite(Number(n)) && Number(n) > 0 ? Math.trunc(Number(n)) : 1;
  return db.prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY at DESC, id DESC LIMIT ?')
    .all(String(ticketId), limit).map(toReportRow);
}

/**
 * Was `targetCtmSessionId` DELIVERED a
 * `lane.message` of `programId` in (sinceMs, untilMs]? The derived "reply edge" the report producer
 * reads — no row is written for it (`program_events` already records kind, target, state and
 * delivered_at_ms). Only `state = 'delivered'` counts: a message still pending (`target_busy`) has not
 * reached the TL, so a report cannot answer it. Read-only; false on any missing argument.
 */
function laneMessageDeliveredBetween(db, { programId, targetCtmSessionId, sinceMs, untilMs } = {}) {
  if (!db || !programId || !targetCtmSessionId) return false;
  const row = db.prepare(`SELECT 1 FROM program_events
     WHERE program_id = ? AND target_ctm_session_id = ? AND kind = 'lane.message'
       AND state = 'delivered' AND delivered_at_ms > ? AND delivered_at_ms <= ? LIMIT 1`)
    .get(String(programId), String(targetCtmSessionId), Number(sinceMs) || 0,
      Number.isFinite(Number(untilMs)) ? Number(untilMs) : Number.MAX_SAFE_INTEGER);
  return !!row;
}

function getMember(db, ctmSessionId) {
  if (!db || !ctmSessionId) return null;
  return toMemberRow(db.prepare('SELECT * FROM program_members WHERE ctm_session_id = ?').get(String(ctmSessionId)));
}

function listMembers(db, programId) {
  if (!db || !programId) return [];
  return db.prepare('SELECT * FROM program_members WHERE program_id = ? ORDER BY joined_at ASC, ctm_session_id ASC')
    .all(String(programId)).map(toMemberRow);
}

/**
 * The program's follow-up rows, oldest first (insertion order is the board's stable
 * order). `states` names the states to keep; an absent/empty list means every state (the board
 * wants 'em all, the route's list action and the core default pass `['open']`). Never throws: a
 * database that predates the v97 table (this change never touched it) answers `[]` rather than failing the
 * board read — the same "bare presence probe, never a create" rule the rest of this module follows.
 */
function listFollowups(db, programId, states = null) {
  if (!db || !programId) return [];
  const wanted = Array.isArray(states) && states.length ? states.map(String) : null;
  try {
    if (wanted) {
      const placeholders = wanted.map(() => '?').join(', ');
      return db.prepare(`SELECT * FROM program_followups
          WHERE program_id = ? AND state IN (${placeholders})
          ORDER BY created_at ASC, rowid ASC`).all(String(programId), ...wanted).map(toFollowupRow);
    }
    return db.prepare('SELECT * FROM program_followups WHERE program_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(String(programId)).map(toFollowupRow);
  } catch {
    return []; // expected: no program_followups table yet — "no follow-ups" is the honest answer
  }
}

/** Unrevoked rulings whose scope is in `scopeList` (typically ['global', programId]). */
function activeRulings(db, scopeList) {
  const scopes = (Array.isArray(scopeList) ? scopeList : [scopeList]).filter((s) => typeof s === 'string' && s).map(String);
  if (!db || !scopes.length) return [];
  const placeholders = scopes.map(() => '?').join(', ');
  return db.prepare(`SELECT * FROM program_rulings WHERE revoked_at IS NULL AND scope IN (${placeholders}) ORDER BY scope ASC, version ASC`)
    .all(...scopes).map(toRulingRow);
}

/** Pending events whose retry time has arrived, oldest-due first. Read-only; claiming is a mutation. */
function dueEvents(db, nowMs, limit = 50) {
  if (!db) return [];
  const now = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : 50;
  return db.prepare("SELECT * FROM program_events WHERE state = 'pending' AND next_retry_at_ms <= ? ORDER BY next_retry_at_ms ASC, id ASC LIMIT ?")
    .all(now, cap).map(toEventRow);
}

module.exports = {
  getProgram, programLabel, getProgramLabel, listLanes, getLane, latestReports, laneMessageDeliveredBetween, getMember, listMembers,
  listFollowups,
  activeRulings, dueEvents,
  getOpenBatch, latestBatch, listOpenBatches, getBatch, listBatchMembers,
  toProgramRow, toLaneRow, toReportRow, toMemberRow, toFollowupRow, toRulingRow, toEventRow, toBatchRow, toBatchMemberRow,
  safeJsonParse, PROGRAM_LABEL_SQL,
};
