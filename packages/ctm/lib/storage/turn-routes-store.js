'use strict';

// The turn-route ledger's writer. Lives in lib/storage/ (an approved owner-execution zone) because EVERY
// statement below runs inside the DB-owner worker: lib/turn-route-ledger.js dispatches the typed
// owner ops (`recordTurnRouteDecision` / `recordTurnRouteToolCall` / `recordTurnRouteEditPath`,
// workers/db-owner-worker/parts/02-run-op.js) and the serving process never holds a write handle.
//
// The table is ensure-only (lib/migrations/v72-turn-routes.js, no ladder step) and is created the
// first time a row is recorded on a given handle — exactly the lib/storage/session-edit-paths-store.js
// convention.
//
// WHAT A ROW MAY HOLD. Tool NAMES and counts only, plus the classifier's own closed-vocabulary
// verdict. There is deliberately no column for a tool input, a command, a file content or a prompt:
// a caller that passes one is ignored, not persisted.

const { ensureTurnRoutesSchema } = require('../migrations/v72-turn-routes');

const MAX_TOOL_NAME_CHARS = 128;
// Bounded distinct tool names per turn: a run-away tool could otherwise grow one row's JSON without
// limit. Beyond the cap a NEW name is dropped (counted names keep incrementing) — the row stays a
// bounded observation rather than a log.
const MAX_TOOL_KEYS = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 180;
// The route vocabulary this process writes today (a learned router comes later; until then every row
// says which v1 classifier answered).
const ROUTER_VERSION = 'job-kind/v1';
const SOURCE_V1 = 'v1';
// A row created by a tool call / edit path BEFORE (or without) a node decision has no session facts
// to name, and says so rather than guessing one.
const ROLE_UNKNOWN = 'other';

// The source-fidelity
// evidence counts that ride the SAME tool-call op. Only the check's own closed vocabulary, its
// finding COUNTS and the coverage GAP CODES are ever stored — never a claim, a quote or a passage.
const EVIDENCE_STATUSES = Object.freeze([
  'ran', 'no_sources', 'skipped', 'off', 'corpus_unavailable', 'judge_unavailable', 'judge_timeout', 'unknown', '',
]);
const EVIDENCE_GAP_CODES = Object.freeze(['truncated_bytes', 'source_unavailable', 'machine_not_searched']);

// The CLOSED
// vocabulary of publish-gate denial reason codes the ledger counts. A code outside this list is
// DROPPED at the write boundary rather than persisted, exactly like a status outside EVIDENCE_STATUSES
// — the row must never become an open-vocabulary log.
//
//   no_check        the publish text had no covering writing-check receipt in its turn
//   other_surface   the only covering receipt was a check run for a DIFFERENT rule surface
//   too_long        the wrapper cut the text, so no receipt could cover it
//   source_skipped  the covering check ran with the source comparison skipped
//   source_blocked  the covering check found a blocking, undisputed claim still in the text
const DENY_REASON_CODES = Object.freeze([
  'no_check', 'other_surface', 'too_long', 'source_skipped', 'source_blocked',
]);

// The rule surfaces the ledger's `sink_surface` column may name. '' is the honest "no surface
// observed this turn" — a bare '' (not NULL) keeps the column NOT NULL and the read simple.
const RULE_SURFACES = Object.freeze(['chat', 'email', 'document']);

const INSERT_COLUMNS = '(session_id, prompt_id, at_ms, session_role, router_version, label, source, probability, v1_family, v1_author, tools_json, sink_calls, sink_denied, check_calls, edit_paths, evidence_json, sink_surface, deny_reasons_json)';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/** A non-negative integer, or the fallback — the ONLY shape a count column accepts. */
function nonNegativeInt(value, fallback = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function readEvidenceObject(raw) {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // expected: a row whose JSON was truncated by an operator edit is reported as "no evidence yet"
  }
  return {};
}

/**
 * The six-key evidence object the row stores: the newest check's values, plus the turn's
 * cumulative `sent_after_blocking`. Every value is validated HERE, at the write boundary: a status
 * outside the nine-value vocabulary, a non-integer count and a gap code outside the three known
 * codes are DROPPED (to the empty/zero default) rather than persisted.
 */
function sanitizeEvidence(raw, sentAfterBlocking) {
  const evidence = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const status = typeof evidence.status === 'string' && EVIDENCE_STATUSES.includes(evidence.status)
    ? evidence.status : '';
  const gaps = [];
  if (Array.isArray(evidence.gaps)) {
    for (const code of evidence.gaps) {
      if (EVIDENCE_GAP_CODES.includes(code) && !gaps.includes(code)) gaps.push(code);
    }
  }
  return {
    status,
    findings: nonNegativeInt(evidence.findings),
    blocking: nonNegativeInt(evidence.blocking),
    disputed: nonNegativeInt(evidence.disputed),
    gaps,
    sent_after_blocking: nonNegativeInt(sentAfterBlocking),
  };
}

function knownTime(value, now) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Math.trunc(Number(value)) : now;
}

/** The rule surface a write names, or '' — a value outside the closed vocabulary is DROPPED. */
function sanitizeRuleSurface(raw) {
  return RULE_SURFACES.includes(raw) ? raw : '';
}

function readDenyReasonsObject(raw) {
  let parsed = {};
  try {
    const value = JSON.parse(String(raw || '{}'));
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
  } catch {
    // expected: a row whose JSON was truncated by an operator edit is reported as "no denials yet"
    parsed = {};
  }
  // Re-validated on READ as well as on write: only the five known codes, only whole counts.
  const counts = {};
  for (const code of DENY_REASON_CODES) {
    const count = nonNegativeInt(parsed[code]);
    if (count > 0) counts[code] = count;
  }
  return counts;
}

/**
 * Add this call's denial counts to the turn's own ("reasons: counts add"). A code outside the
 * closed vocabulary and a non-integer count are dropped, so a caller cannot grow the row's vocabulary.
 */
function mergeDenyReasons(reasonsJson, incoming) {
  const counts = readDenyReasonsObject(reasonsJson);
  const add = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
  for (const code of DENY_REASON_CODES) {
    const added = nonNegativeInt(add[code]);
    if (added > 0) counts[code] = (counts[code] || 0) + added;
  }
  return counts;
}

function mergeToolCount(toolsJson, toolName) {
  let tools = {};
  try {
    const parsed = JSON.parse(String(toolsJson || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) tools = parsed;
  } catch {
    // expected: a row whose JSON was truncated by an operator edit is replaced, never trusted
    tools = {};
  }
  const existing = Number(tools[toolName]);
  if (Number.isFinite(existing)) {
    tools[toolName] = existing + 1;
    return tools;
  }
  if (Object.keys(tools).length >= MAX_TOOL_KEYS) return tools; // bounded: a new name past the cap is dropped
  tools[toolName] = 1;
  return tools;
}

// `getDb` resolves the FIREHOSE handle — the base task-manager.db, where turn_routes lives
// (lib/db-domain-tables.js classifies it 'firehose'), and the file Memda opens read-only.
function createTurnRoutesStore({
  getDb, flushWal = () => {}, now = () => Date.now(), retentionDays = DEFAULT_RETENTION_DAYS,
} = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const retention = Number.isFinite(Number(retentionDays)) && Number(retentionDays) > 0
    ? Number(retentionDays) : DEFAULT_RETENTION_DAYS;
  // Once per handle object, not once per row: a hook fires on every tool call, and a DDL exec per
  // call would be a needless write-lock acquisition. A re-opened / re-routed handle is ensured again.
  const ensured = new WeakSet();
  function ensureOnce(db) {
    if (ensured.has(db)) return;
    ensureTurnRoutesSchema({ getDb: () => db });
    ensured.add(db);
  }

  function usableHandle() {
    const db = getDb();
    if (!db || typeof db.prepare !== 'function') return null;
    ensureOnce(db);
    return db;
  }

  /**
   * The route DECISION for one turn. UPSERT on the turn's own key: a replayed hook
   * rewrites the same row rather than stacking a second one, and the turn's tool/check/edit counters
   * (written by the other two ops) are never clobbered — only the decision columns move.
   * @returns {number} rows written (0 or 1)
   */
  function recordRouteDecision({
    sessionId, promptId = '', atMs, sessionRole, routerVersion, label = null, source, probability = null,
    v1Family = null, v1Author = null,
  } = {}) {
    if (!isNonEmptyString(sessionId)) return 0;
    const db = usableHandle();
    if (!db) return 0;
    const at = knownTime(atMs, now());
    const changes = db.prepare(`
      INSERT INTO turn_routes ${INSERT_COLUMNS}
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, 0, 0, '{}', '', '{}')
      ON CONFLICT(session_id, prompt_id) DO UPDATE SET
        at_ms = excluded.at_ms,
        session_role = excluded.session_role,
        router_version = excluded.router_version,
        label = excluded.label,
        source = excluded.source,
        probability = excluded.probability,
        v1_family = excluded.v1_family,
        v1_author = excluded.v1_author
    `).run(
      sessionId, String(promptId == null ? '' : promptId), at,
      isNonEmptyString(sessionRole) ? sessionRole : ROLE_UNKNOWN,
      isNonEmptyString(routerVersion) ? routerVersion : ROUTER_VERSION,
      label == null ? null : String(label),
      isNonEmptyString(source) ? source : SOURCE_V1,
      // A REAL probability only: `Number.isFinite` on the raw value keeps `null` (no vote share —
      // every v1 row) as SQL NULL instead of coercing it to 0, which would read as a measured 0%.
      Number.isFinite(probability) ? probability : null,
      v1Family == null ? null : String(v1Family),
      v1Author == null ? null : String(v1Author),
    ).changes || 0;
    if (changes) {
      // Retention rides the ONE write per turn (never the per-tool-call write): an indexed range
      // delete over `idx_turn_routes_at`, bounded by the 180-day window.
      db.prepare('DELETE FROM turn_routes WHERE at_ms < ?').run(at - retention * DAY_MS);
      flushWal();
    }
    return changes;
  }

  /**
   * One PostToolUse: bump tools_json[toolName] by name (names only — a tool input never reaches this
   * module) and check_calls when the call was an owner-writing check. Creates the turn's row when the
   * decision has not been recorded (a turn whose prompt never reached the broker), with source 'v1'.
   *
   * The same call also carries the publish gate's two counters — `isSink` (this call
   * published text as the owner) and `denied` (the gate refused it). They are booleans on the SAME op
   * rather than a new action, so the ledger keeps exactly three writer actions.
   *
   * The same op also carries a check call's `evidence` counts (the newest check's values)
   * and `sentAfterBlocking` (a publish completed in a turn whose earlier check found a blocking claim).
   * `sent_after_blocking` is CUMULATIVE for the turn; the five evidence fields are the newest check's.
   *
   * The same op carries the two DESTINATION facts — `sinkSurface` (the rule surface this
   * call published to, or the surface its writing check ran for) and `denyReasons` (this call's
   * denial counts, closed vocabulary). The surface is "last non-empty wins" (the turn's most recent
   * destination describes the turn) and the reason counts ADD. Counts and a surface only: no text.
   * @returns {number} rows written (0 or 1)
   */
  function recordToolCall({
    sessionId, promptId = '', atMs, toolName, isCheck = false, isSink = false, denied = false,
    evidence = null, sentAfterBlocking = false, sinkSurface = '', denyReasons = null,
  } = {}) {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(toolName)) return 0;
    const name = String(toolName).slice(0, MAX_TOOL_NAME_CHARS);
    const db = usableHandle();
    if (!db) return 0;
    const id = sessionId;
    const pid = String(promptId == null ? '' : promptId);
    const at = knownTime(atMs, now());
    const row = db.prepare('SELECT tools_json, check_calls, sink_calls, sink_denied, evidence_json, sink_surface, deny_reasons_json FROM turn_routes WHERE session_id = ? AND prompt_id = ?').get(id, pid);
    const tools = mergeToolCount(row ? row.tools_json : '{}', name);
    const checks = (row ? Number(row.check_calls) || 0 : 0) + (isCheck ? 1 : 0);
    const sinks = (row ? Number(row.sink_calls) || 0 : 0) + (isSink ? 1 : 0);
    const denials = (row ? Number(row.sink_denied) || 0 : 0) + (denied ? 1 : 0);
    // The newest check's values replace the previous ones; a non-check call keeps them. Only
    // `sent_after_blocking` accumulates across the whole turn.
    const previousEvidence = row ? readEvidenceObject(row.evidence_json) : null;
    const sentAfter = nonNegativeInt(previousEvidence ? previousEvidence.sent_after_blocking : 0)
      + (sentAfterBlocking === true ? 1 : 0);
    const storedEvidence = JSON.stringify(sanitizeEvidence(evidence == null ? previousEvidence : evidence, sentAfter));
    // A call that names no surface leaves the turn's previous one standing, and one that names none
    // adds no reason count: a schema/read test writes both empty and gets the honest '' and '{}'.
    const surface = sanitizeRuleSurface(sinkSurface)
      || sanitizeRuleSurface(row ? row.sink_surface : '');
    const reasons = JSON.stringify(mergeDenyReasons(row ? row.deny_reasons_json : '{}', denyReasons));
    if (!row) {
      db.prepare(`INSERT INTO turn_routes ${INSERT_COLUMNS} VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, ?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(id, pid, at, ROLE_UNKNOWN, ROUTER_VERSION, SOURCE_V1, JSON.stringify(tools), sinks, denials, checks, storedEvidence, surface, reasons);
    } else {
      db.prepare('UPDATE turn_routes SET tools_json = ?, sink_calls = ?, sink_denied = ?, check_calls = ?, evidence_json = ?, sink_surface = ?, deny_reasons_json = ? WHERE session_id = ? AND prompt_id = ?')
        .run(JSON.stringify(tools), sinks, denials, checks, storedEvidence, surface, reasons, id, pid);
    }
    flushWal();
    return 1;
  }

  /**
   * One repo edit the turn made: edit_paths + 1 (the "what did this turn touch" count).
   * The row is created when absent, the same way recordToolCall creates it.
   * @returns {number} rows written (0 or 1)
   */
  function recordEditPath({ sessionId, promptId = '', atMs } = {}) {
    if (!isNonEmptyString(sessionId)) return 0;
    const db = usableHandle();
    if (!db) return 0;
    const id = sessionId;
    const pid = String(promptId == null ? '' : promptId);
    const at = knownTime(atMs, now());
    const changed = db.prepare('UPDATE turn_routes SET edit_paths = edit_paths + 1 WHERE session_id = ? AND prompt_id = ?')
      .run(id, pid).changes || 0;
    if (!changed) {
      db.prepare(`INSERT INTO turn_routes ${INSERT_COLUMNS} VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, '{}', 0, 0, 0, 1, '{}', '', '{}')`)
        .run(id, pid, at, ROLE_UNKNOWN, ROUTER_VERSION, SOURCE_V1);
    }
    flushWal();
    return 1;
  }

  return { recordRouteDecision, recordToolCall, recordEditPath };
}

module.exports = {
  createTurnRoutesStore,
  sanitizeEvidence,
  readDenyReasonsObject,
  MAX_TOOL_KEYS,
  MAX_TOOL_NAME_CHARS,
  DEFAULT_RETENTION_DAYS,
  EVIDENCE_STATUSES,
  EVIDENCE_GAP_CODES,
  DENY_REASON_CODES,
  RULE_SURFACES,
};
