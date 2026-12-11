'use strict';

// The turn-route ledger's thin API — the ONE place the broker (route decision) and the hook ingress
// (PostToolUse tool calls / edit paths) write the ledger through.
//
// TRANSPORT. Every write is a typed DB-owner mutation action (`recordTurnRouteDecision` /
// `recordTurnRouteToolCall` / `recordTurnRouteEditPath`, db/init/02.js's DB_OWNER_MUTATION_ACTIONS)
// called on the db-owner client, i.e. exactly the path lib/api/ingress.js#recordLeadEditPath uses for
// `recordSessionEditPath`: db-owner-client's Proxy turns the name into a `runDbMutation` request, so
// the serving thread never holds a write handle and the ledger can never contend with a user-visible
// write.
//
// Nothing private crosses: the payload carries ids, the classifier's own closed
// vocabulary and tool NAMES with counts — never a prompt, a command, a tool input, a file path or a
// recalled context. Every field is bounded here, at the boundary, and an unreadable payload is
// DROPPED rather than truncated into a different identity.
//
// A LEDGER FAILURE IS NEVER A TURN FAILURE. Every write is fire-and-forget: it may not throw, may
// not reject, and may not delay the hook. The first failure in a process prints exactly ONE bounded
// reason-code line (no ids, no payload, no error text) and every later failure is silent, so a wedged
// owner worker cannot turn the user's prompt into a log storm.

const MAX_ID_CHARS = 256;
// The two CLOSED destination vocabularies — the rule surface a row may name and the
// reason codes a denial may carry. They live with the WRITER (lib/storage/turn-routes-store.js), the
// module that must validate them at the write boundary; importing them here keeps the transport half
// from ever accepting a value the store would drop.
const { DENY_REASON_CODES, RULE_SURFACES, readDenyReasonsObject } = require('./storage/turn-routes-store');
const MAX_TOOL_NAME_CHARS = 128;
const MAX_DEFAULT_LIST_LIMIT = 5000;
const ROUTER_VERSION = 'job-kind/v1';
const SOURCE_V1 = 'v1';
// The owner-writing check tool: a call whose name ends with this marks the turn as one that PUBLISHED
// through a check (the sink half is not built yet; this records the fact).
const CHECK_TOOL_SUFFIX = 'memda_writing_check';
const SESSION_ROLES = Object.freeze(['owner', 'worker', 'lane', 'other']);

const OWNER_OPS = Object.freeze({
  decision: 'recordTurnRouteDecision',
  toolCall: 'recordTurnRouteToolCall',
  editPath: 'recordTurnRouteEditPath',
});

// A bounded, control-character-free field, or null. `null` means "this write cannot name its turn",
// never "write a truncated one": a cut id would attribute a row to a different session.
function boundedField(value, max) {
  if (typeof value !== 'string' || !value || value.length > max) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function boundedId(value, max = MAX_ID_CHARS) {
  return boundedField(value, max);
}

/**
 * The prompt id as the ledger keys it: the provider's own turn identity, or '' when it gave none.
 * '' is a LEGITIMATE value here (a provider that names no turn), which is why this is not
 * `boundedField` — but a control-character-bearing key is dropped to '', never stored raw, because a
 * rewritten key would name a turn the provider never ran.
 */
function boundedPromptId(value) {
  if (value == null) return '';
  const text = String(value);
  if (text.length > MAX_ID_CHARS) return '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

/**
 * One call's denial counts, bounded to the closed vocabulary, or null. A code outside the
 * five, a negative or non-integer count and a non-object are DROPPED rather than forwarded — the same
 * "drop, never truncate into a different claim" rule the ids above follow. `null` means "this call
 * denied nothing", which the store reads as "add no counts".
 */
function boundedDenyReasons(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const counts = {};
  for (const code of DENY_REASON_CODES) {
    const count = value[code];
    if (typeof count === 'number' && Number.isInteger(count) && count > 0) counts[code] = count;
  }
  return Object.keys(counts).length ? counts : null;
}

/**
 * The turn key EVERY ledger writer agrees on, read from a provider hook payload.
 * `recordRouteDecision` (prompt time) and `recordToolCall` / `recordEditPath` (tool time) are handed
 * DIFFERENT hook payloads — the prompt hook carries no tool input, the tool hook carries no prompt —
 * so the key has to be a fact both streams carry:
 *   * Claude Code names the turn `prompt_id` and mints the same value on every event of the prompt
 *     (the wrapper forwards it on both the prompt and the PostToolUse request);
 *   * Codex names the turn `turn_id` (its PostToolUse stream has no `prompt_id` at all).
 * `prompt_id` wins when both are present, so a provider that grows a `turn_id` cannot relabel a turn
 * that already had a `prompt_id`. Nothing is ever DERIVED here: a payload with neither names no turn
 * and yields '' — the honest "this provider names no turn" the store already keys on, never an
 * invented id that would attribute a row to a turn no provider ran.
 */
function turnKeyOf(payload) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  return boundedPromptId(p.prompt_id) || boundedPromptId(p.turn_id);
}

/** True for the owner-writing check tool (suffix match on the tool NAME only — never an input). */
function isWritingCheckTool(toolName) {
  return typeof toolName === 'string' && toolName.length > 0 && toolName.endsWith(CHECK_TOOL_SUFFIX);
}

/**
 * The session's ROLE, from CTM's OWN session metadata — never from prompt text:
 *   worker — a delegated worker session (`session.agentRole === 'worker'`, lib/session-class.js);
 *   lane   — a program-lane spawn CTM marked before its createSession (lib/lead-session-policy.js);
 *   owner  — an interactive session, i.e. a tab a human drives;
 *   other  — anything else (unknown id, no session object, a class CTM does not name).
 * The predicates are the existing ones (session-class is the single class authority, lead-policy the
 * single lane marker); this function adds no second classification of its own.
 * @param {object|null} session the CTM session object, when one was found
 * @param {string} sessionId the id the session was read by
 * @returns {'owner'|'worker'|'lane'|'other'}
 */
function sessionRoleOf(session, sessionId = '') {
  if (!session || typeof session !== 'object') return 'other';
  if (require('./session-class').isWorkerSession(session)) return 'worker';
  const id = String(sessionId || session.id || '');
  let isLane = false;
  try {
    isLane = id !== '' && require('./lead-session-policy').isProgramLaneSpawn(id);
  } catch {
    // REPORT: a lane-marker read that throws is "not a lane" (the alternative is inventing a role).
    isLane = false;
  }
  if (isLane) return 'lane';
  return require('./session-class').sessionClassOf(session) === 'interactive' ? 'owner' : 'other';
}

// One reason-code line per PROCESS, and nothing else: no id, no payload, no error text (a node
// payload is not private, but the rule is simpler to keep than to scope).
let failureReported = false;
function reportLedgerFailure() {
  if (failureReported) return;
  failureReported = true;
  console.error('[turn-route] ledger write failed (reason=ledger_write_failed)');
}

function resetLedgerFailureReportForTest() {
  failureReported = false;
}

// The production transport: the ONE db-owner client (db-owner-client.js), whose Proxy routes an
// action name that is a key of db.js's DB_OWNER_MUTATION_ACTIONS through the DB-owner worker (and, in
// a process with no worker armed — a bare harness, a unit test — calls the same action in-process on
// the local handle). Required LAZILY so this module adds no load-order edge to db.js.
function ownerTransport(action, payload) {
  return require('../db-owner-client')[action](payload);
}

/**
 * One ledger, over an injected transport. The transport contract is a SINGLE synchronous call
 * `(opName, payload) -> Promise|value`; a transport that throws synchronously is the same failure as
 * one that rejects. Tests inject a recording or a throwing transport.
 */
function createTurnRouteLedger({ transport = ownerTransport, logFailure = reportLedgerFailure } = {}) {
  const send = typeof transport === 'function' ? transport : ownerTransport;
  const report = typeof logFailure === 'function' ? logFailure : reportLedgerFailure;

  function dispatch(op, payload) {
    const failed = () => {
      try {
        report();
      } catch {
        /* expected: the failure reporter is an observation — it can never fail the turn it observes */
      }
      return { ok: false, reason: 'ledger_write_failed' };
    };
    let pending;
    try {
      pending = send(op, payload);
    } catch {
      return Promise.resolve(failed());
    }
    return Promise.resolve(pending).then(
      (value) => (value && typeof value === 'object' ? value : { ok: true }),
      failed,
    );
  }

  return {
    /**
     * The route decision for one turn. `decision` is the classifier's own verdict and
     * `v1` the v1 job-kind result recorded BESIDE it, so a later reader can replay the comparison.
     */
    recordRouteDecision({
      sessionId, promptId = '', atMs, sessionRole, decision = {}, v1 = {},
    } = {}) {
      const id = boundedId(sessionId);
      if (!id) return Promise.resolve({ ok: false, reason: 'invalid_session' });
      if (!SESSION_ROLES.includes(sessionRole)) return Promise.resolve({ ok: false, reason: 'invalid_session_role' });
      // A REAL vote share, or null. `null` must not become 0 (a measured 0% is a different claim),
      // so the check is on the raw value, never on `Number(...)`.
      const probability = typeof decision.probability === 'number' && Number.isFinite(decision.probability)
        ? decision.probability : null;
      return dispatch(OWNER_OPS.decision, {
        sessionId: id,
        promptId: boundedPromptId(promptId),
        atMs: Number.isFinite(Number(atMs)) ? Math.trunc(Number(atMs)) : Date.now(),
        sessionRole,
        routerVersion: boundedField(decision.routerVersion, 64) || ROUTER_VERSION,
        label: decision.label == null ? null : boundedField(String(decision.label), 64),
        source: boundedField(decision.source, 32) || SOURCE_V1,
        probability,
        v1Family: v1.family == null ? null : boundedField(String(v1.family), 64),
        v1Author: v1.author == null ? null : boundedField(String(v1.author), 64),
      });
    },

    /**
     * One completed tool call: the tool's NAME (bounded), whether it was the owner-writing check, and
     * — whether it was a publish SINK and, when the gate refused it, that denial.
     * Still names and booleans only: the published text never reaches this module.
     *
     * A check call also carries its `evidence` COUNTS (`{status, findings, blocking,
     * disputed, gaps}` — numbers and closed-vocabulary codes only) and `sentAfterBlocking` for a
     * publish that followed a blocking finding. The store validates and shapes them; this op only
     * forwards, exactly as it forwards `isSink`/`denied`.
     *
     * The same op carries the two DESTINATION facts — `sinkSurface` (this call's rule
     * surface, or '') and `denyReasons` (this call's denial counts by reason code). Both are bounded
     * to their closed vocabularies HERE, so nothing outside them reaches the wire; the store
     * re-validates, because it is the write boundary and trusts no caller.
     */
    recordToolCall({
      sessionId, promptId = '', atMs, toolName, isCheck = false, isSink = false, denied = false,
      evidence = null, sentAfterBlocking = false, sinkSurface = '', denyReasons = null,
    } = {}) {
      const id = boundedId(sessionId);
      if (!id) return Promise.resolve({ ok: false, reason: 'invalid_session' });
      const name = boundedField(toolName, MAX_TOOL_NAME_CHARS);
      // A provider with no tool name (the Codex PostToolUse stream) records NOTHING rather than a
      // placeholder: an unnamed bump would be an un-attributable count.
      if (!name) return Promise.resolve({ ok: false, reason: 'tool_name_missing' });
      return dispatch(OWNER_OPS.toolCall, {
        sessionId: id,
        promptId: boundedPromptId(promptId),
        atMs: Number.isFinite(Number(atMs)) ? Math.trunc(Number(atMs)) : Date.now(),
        toolName: name,
        isCheck: isCheck === true,
        isSink: isSink === true,
        denied: denied === true,
        evidence: evidence && typeof evidence === 'object' && !Array.isArray(evidence) ? evidence : null,
        sentAfterBlocking: sentAfterBlocking === true,
        sinkSurface: RULE_SURFACES.includes(sinkSurface) ? sinkSurface : '',
        denyReasons: boundedDenyReasons(denyReasons),
      });
    },

    /** One repo edit this turn made (a count, never the path). */
    recordEditPath({ sessionId, promptId = '', atMs } = {}) {
      const id = boundedId(sessionId);
      if (!id) return Promise.resolve({ ok: false, reason: 'invalid_session' });
      return dispatch(OWNER_OPS.editPath, {
        sessionId: id,
        promptId: boundedPromptId(promptId),
        atMs: Number.isFinite(Number(atMs)) ? Math.trunc(Number(atMs)) : Date.now(),
      });
    },
  };
}

/**
 * The ledger rows in [sinceMs, now], NEWEST FIRST, bounded by `limit`. A pure read over
 * a caller-supplied handle — the same shape lib/session-edit-paths.js#listEditPathsAfter uses — so
 * the reader can run wherever the caller's handle lives (the read pool, Memda's read-only open of
 * task-manager.db, or a test's own database).
 * @param {{prepare: Function}} db
 * @param {{sinceMs?: number, limit?: number}} [options]
 * @returns {Array<{session_id:string, prompt_id:string, at_ms:number, session_role:string,
 *   router_version:string, label:string|null, source:string, probability:number|null,
 *   v1_family:string|null, v1_author:string|null, tools:object, sink_calls:number,
 *   sink_denied:number, check_calls:number, edit_paths:number, evidence:object,
 *   sink_surface:string, deny_reasons:object}>}
 */
function listTurnRoutes(db, { sinceMs = 0, limit = MAX_DEFAULT_LIST_LIMIT } = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const since = Number.isFinite(Number(sinceMs)) ? Math.trunc(Number(sinceMs)) : 0;
  const bound = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : MAX_DEFAULT_LIST_LIMIT;
  const rows = db.prepare(`
    SELECT session_id, prompt_id, at_ms, session_role, router_version, label, source, probability,
           v1_family, v1_author, tools_json, sink_calls, sink_denied, check_calls, edit_paths, evidence_json,
           sink_surface, deny_reasons_json
      FROM turn_routes
     WHERE at_ms >= ?
     ORDER BY at_ms DESC, session_id ASC, prompt_id ASC
     LIMIT ?
  `).all(since, bound);
  return rows.map((row) => {
    let tools = {};
    try {
      const parsed = JSON.parse(String(row.tools_json || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) tools = parsed;
    } catch {
      // expected: an unreadable tools_json is reported as "no tool names known", never as text
      tools = {};
    }
    let evidence = {};
    try {
      const parsed = JSON.parse(String(row.evidence_json || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) evidence = parsed;
    } catch {
      // expected: an unreadable evidence_json is reported as "no evidence yet", never as text
      evidence = {};
    }
    // The store's own closed-vocabulary reader: a row edited outside the writer can only ever read
    // back the five known codes, never a code it did not write.
    const denyReasons = readDenyReasonsObject(row.deny_reasons_json);
    return {
      session_id: String(row.session_id),
      prompt_id: String(row.prompt_id == null ? '' : row.prompt_id),
      at_ms: Number(row.at_ms),
      session_role: String(row.session_role),
      router_version: String(row.router_version),
      label: row.label == null ? null : String(row.label),
      source: String(row.source),
      probability: row.probability == null ? null : Number(row.probability),
      v1_family: row.v1_family == null ? null : String(row.v1_family),
      v1_author: row.v1_author == null ? null : String(row.v1_author),
      tools,
      sink_calls: Number(row.sink_calls) || 0,
      sink_denied: Number(row.sink_denied) || 0,
      check_calls: Number(row.check_calls) || 0,
      edit_paths: Number(row.edit_paths) || 0,
      evidence,
      sink_surface: typeof row.sink_surface === 'string' ? row.sink_surface : '',
      deny_reasons: denyReasons,
    };
  });
}

/**
 * This session's MOST RECENT ledger row BEFORE the current turn —
 * exactly the three counters and the rule surface the next prompt's route is built from, and nothing
 * else (`null` when the session has no earlier row, which the caller reads as "keep the base route").
 *
 * WHERE IT RUNS AND WHY IT IS SYNC. The caller is the prompt path (lib/agent-memory-broker.js), which
 * needs the answer BEFORE it builds the recall recipe — so this is one indexed single-row read on the
 * caller's own handle, not an owner RPC. `session_id` is the primary key's leading column, so the
 * lookup is a bounded B-tree seek: no scan, no JSON parse, no text (the row carries none).
 *
 * `excludePromptId` drops the CURRENT turn's own row (`boundedPromptId`, so it is bounded exactly like
 * the key the writers use): a replayed prompt hook must read the turn BEFORE it, never itself. A
 * handle is resolved lazily and only when the caller supplies none, so a test (or a reader on another
 * thread) can hand in its own database. Any failure — no handle, no table yet, a closed database —
 * answers `null`, never an exception: this read may not fail a prompt.
 * @param {string} sessionId
 * @param {{db?: {prepare: Function}|null, excludePromptId?: string}} [options]
 * @returns {{sink_calls:number, sink_denied:number, check_calls:number, sink_surface:string}|null}
 */
function previousTurnRouteForSession(sessionId, { db = null, excludePromptId = '' } = {}) {
  try {
    const id = boundedId(sessionId);
    if (!id) return null;
    const handle = db && typeof db.prepare === 'function' ? db : require('../db').dbFor('turn_routes');
    if (!handle || typeof handle.prepare !== 'function') return null;
    const row = handle.prepare(`
      SELECT sink_calls, sink_denied, check_calls, sink_surface
        FROM turn_routes
       WHERE session_id = ? AND prompt_id <> ?
       ORDER BY at_ms DESC, prompt_id DESC
       LIMIT 1
    `).get(id, boundedPromptId(excludePromptId));
    if (!row) return null;
    return {
      sink_calls: Number(row.sink_calls) || 0,
      sink_denied: Number(row.sink_denied) || 0,
      check_calls: Number(row.check_calls) || 0,
      sink_surface: typeof row.sink_surface === 'string' ? row.sink_surface : '',
    };
  } catch {
    // expected: this read is best-effort — an absent table or handle leaves the route as it was
    return null;
  }
}

// The process-wide ledger the broker and the hook ingress write through.
const defaultLedger = createTurnRouteLedger();

module.exports = {
  ...defaultLedger,
  createTurnRouteLedger,
  listTurnRoutes,
  previousTurnRouteForSession,
  sessionRoleOf,
  isWritingCheckTool,
  boundedPromptId,
  turnKeyOf,
  reportLedgerFailure,
  resetLedgerFailureReportForTest,
  SESSION_ROLES,
  OWNER_OPS,
  ROUTER_VERSION,
  SOURCE_V1,
  CHECK_TOOL_SUFFIX,
  MAX_ID_CHARS,
  MAX_TOOL_NAME_CHARS,
  MAX_DEFAULT_LIST_LIMIT,
  DENY_REASON_CODES,
  RULE_SURFACES,
};
