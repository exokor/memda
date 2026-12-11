'use strict';

// The READ side of the
// injection ledger (the `memory_injections` table, lib/migrations/v76-memory-injections.js). Memda's
// judge reads these two routes to sample a delivered injection and then pull the turn's text:
//
//   GET /api/agent-memory/injections?since_ms=&cursor=&limit=   -> a page of text-free ledger rows
//   GET /api/agent-memory/injections/:receipt_id/turn           -> the prompt/reply/next-prompt text
//
// TRANSPORT. Both are loopback-only reads (`lib/auth-rules/init/02.js` rows, scope `read`, step-up
// `never`, NO `peerControl`: they hand out prompt and reply TEXT and are for this machine's own Memda
// only). The route is registered the same way lib/api/agent-memory.js is — from
// lib/agent-memory-bootstrap.js#configureForServer — so no server/init file, state slot or legacy
// handleApi branch is added (api-router-parity's no-dual-dispatch rule is satisfied by construction).
//
// READ-ONLY. The ledger's rows are read through the FIREHOSE domain
// (`require('../../db').dbFor('memory_injections')`, the same handle lib/turn-route-ledger.js reads
// `turn_routes` through) with plain SELECTs only: this module never writes, never ensures a schema and
// never opens its own connection.
//
// THE LEDGER READ RUNS OFF THE SERVING THREAD. Every HTTP request is served inside
// `lib/main-db-census.js#runInRequestZone` (server/parts/11-authorize-ws.js#handleHttpRequest), the
// main-thread DB handle is wrapped by that module's tripwire proxy (`maybeInstrument`, armed by
// default), and on a primary the request guard is in `throw` mode — so a synchronous main-DB op on the
// serving thread is REFUSED with `CTM_MAIN_DB_REQUEST_FORBIDDEN`. This reader used to run its
// `sqlite_master` probe there, the refusal was swallowed by `tableExists`'s blanket catch, and the route
// answered `503 ledger_unavailable no_table task-manager.db` about a populated ledger.
// The read now goes through the DECLARED read-pool op `readMemoryInjections`
// (lib/read-pool-op-registry.js), whose body is lib/memory-injections-read-op.js#readMemoryInjectionsFromDb
// — the same split lib/api/session-asks.js#productionOwnerEvidence uses for `readOwnerEvidence` and
// lib/mobile-auth-store.js#readPairingRequestsForRequestPath uses for `readMobileAuthStore`, because
// lib/main-db-census.js's own comment above `runOutsideRequestZone` forbids that escape hatch for data
// the response depends on ("Offload those to the read pool"). The probe runs inside the op, so
// `no_table` / `read_failed` come back typed from the worker. A process that never started a pool
// (a unit fixture, a standalone worker) falls back to the SAME read on its own handle.
//
// THE TURN READ RESOLVES AN UNLOADED SESSION OFF THE SERVING THREAD TOO. The supervisor
// samples OLD ledger rows, so most name sessions that are no longer in the in-memory map
// (`resolveSession` -> server-state.js `sessions.get`). The loaded-session rule is tried first and is
// correct when present; when it yields no path, `handleInjectionTurn` resolves the transcript through
// the async, pool-backed `resolveClaudeJsonlPathsBatch` dep — never a directory scan, never a
// cwd-derived guess, never a synchronous main-DB read on the serving thread (which the request zone
// refuses). An absent dep, a resolver fault or an empty answer stays the unchanged
// `404 transcript_unavailable`.
//
// THE RECEIPT ID COMES FROM THE URL PATH. The turn route's regex carries no capture group, so
// lib/api-router.js#paramsFromMatch hands `handleInjectionTurn` `params = {}` — the id is NEVER in
// `params`. The handler used to read `params['1']`, so every real routed request resolved the empty id
// and answered `404 injection_not_found` (the judge saw all rows `turn_unavailable` while the rows
// existed). The id is read from the path segment between `/api/agent-memory/injections/` and `/turn`
// and decoded; an undecodable one is the same `404 injection_not_found`, never a throw.
//
// AN UNREADABLE LEDGER IS AN ERROR, NEVER AN EMPTY PAGE. `memory_injections` is
// created by migration v76 and lives on the always-base-resident `firehose` handle, so "no handle" or
// "no such table on this handle" is a FAULT, not an empty ledger. Answering 200 `{rows:[]}` for it is
// exactly how the Memda judge read zero injections across a whole run with no errors:
// the judge cannot tell "CTM says
// there is nothing" from "CTM could not read the ledger", and its own rule forbids that
// conflation. Both reads below answer `503 {error:'ledger_unavailable', reason, db_file}` instead,
// where `reason` is one of `no_handle` / `no_table` / `read_failed` and `db_file` is the handle's
// BASENAME only — never a directory, never SQL text, never row content. A readable table with no rows
// is still a `200 {rows:[], next_cursor:null}`: that is a real answer, not a fault. A pool fault
// (timeout, quarantined op, worker death) is `read_failed`, never an empty page.
//
// NO TEXT IN THE LIST. The row shape is exactly the columns the store writes: ids, closed codes, counts
// and times. The three note arrays are returned PARSED (the store's own JSON columns), so a caller never
// re-parses a string it was handed.
//
// CODEX TURNS ARE JOINED TOO (the same behaviour for Claude and Codex). The turn route used to
// refuse every non-Claude row with `409 unjoinable`, which is one of five reader-side gates that kept
// measured Codex injections out of the report. It now dispatches on the row's CLIENT through
// `TURN_READERS` (lib/memory-injection-turn-codex.js): `codex` reads the rollout with
// `turnId: row.prompt_id`, `claude` reads today's transcript — any other client still answers
// `409 unjoinable`. Both readers answer the same shape, so this handler does not branch on the result.
// The CLIENT chooses the reader, never the transcript path: a Codex rollout need not live under
// `~/.codex/sessions/` (CODEX_HOME / CTM_CODEX_SESSIONS_DIR can point elsewhere, lib/codex-paths.js),
// and the row already records which client produced the turn.

const path = require('node:path');
const { registerApiRoutes } = require('../api-router');
const { encodeCursor, decodeCursor } = require('../storage/memory-injections-store');
// The client → reader registry (and the `READABLE_CLIENTS` derived from it). It lives in the
// Codex reader module because that module requires the Claude reader's search helper — a registry in
// lib/memory-injection-turn.js naming the Codex reader would be a require cycle.
const { TURN_READERS } = require('../memory-injection-turn-codex');
// The op's body: the ledger SQL, its probe and its typed verdicts. It lives in the LEAF module
// lib/memory-injections-read-op.js (which requires nothing but node:path) and NOT in
// lib/read-pool-extension-ops.js, whose other op reaches lib/owner-evidence-rows.js -> lib/program/* ->
// bin/* — requiring that module here would pull its whole closure into every route reachable through
// lib/agent-memory-bootstrap.js (test-reach ratchet: hubFilesOver25Pct). Both the op and this inline
// path load this one function, so they cannot drift.
const { readMemoryInjectionsFromDb } = require('../memory-injections-read-op');

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
// The three text bounds the turn route answers with.
const TURN_BOUNDS = Object.freeze({ prompt: 4000, reply: 6000, next_prompt: 4000 });

// The declared read-pool op and its STRICT bound. 5 s is a hard read deadline, not a
// pressure-scaled one (lib/api/session-asks.js#productionOwnerEvidence's rule): a saturated pool must
// fail promptly with a typed 503 rather than wedge the judge's poll.
const MEMORY_INJECTIONS_OP = 'readMemoryInjections';
const LEDGER_READ_TIMEOUT_MS = 5000;
const READ_POOL_INACTIVE_CODE = 'CTM_READ_POOL_INACTIVE';

let _deps = null;
// Process-wide one-shot: the route table is process-wide (`lib/api-router.js`), so the registration
// guard must be too — it is deliberately NOT cleared by `_resetForTest()`, which only drops `_deps`.
let _registered = false;

/**
 * Wire the two read routes. Every dependency is OPTIONAL and lazily resolved:
 *   getDb                  -> () => handle | null        (the firehose read handle; never written)
 *   getDbPath              -> () => string               (the read-pool op's routing key)
 *   getSession             -> (id) => session | undefined (the live session map)
 *   resolveClaudeJsonlPath -> (session) => string         (CTM's transcript resolver; see below)
 *   resolveClaudeJsonlPathsBatch -> (items) => Promise<Map<id,path>|null> (off-thread
 *                                 transcript fallback for sessions that are no longer LOADED)
 *   readTurn -> the transcript join (overridable for tests; the DEFAULT is
 *                             `TURN_READERS[row.client]` — claude -> readInjectionTurn,
 *                             codex -> readCodexInjectionTurn)
 *   offthreadRead          -> ({op,payload,timeoutMs,requestClass,strictTimeout}) => Promise (test seam)
 *   getRuntimeEventsDb -> () => handle | null (the `ctm_runtime_events` handle the
 *                                 POOL-LESS inline read uses for the in-context bound; default = the
 *                                 ledger handle, i.e. the single-file topology — no new open)
 */
function configure(deps = {}) {
  _deps = deps;
  return module.exports;
}

function _resetForTest() {
  _deps = null;
}

/** The firehose handle the ledger lives on. Absent module/handle is `no_handle`, not an empty page. */
function defaultGetDb() {
  try {
    return require('../../db').dbFor('memory_injections');
  } catch {
    // REPORT: a process with no db module (a unit test, a worker) has no ledger to read
    return null;
  }
}

/** The ledger file the op routes on. '' when this process cannot name one — the read then stays inline. */
function defaultGetDbPath() {
  try {
    const db = require('../../db');
    return db && typeof db.getDbPath === 'function' ? String(db.getDbPath() || '') : '';
  } catch {
    // expected: a process with no db module has no ledger path to route on
    return '';
  }
}

/**
 * The read pool's own seam, resolved LAZILY so requiring this module never loads the client plumbing,
 * with an explicit `{timeoutMs, requestClass}` (bin/read-pool-caller-lint.js).
 */
function _offthreadRead({ op, payload, timeoutMs, requestClass, strictTimeout }) {
  return require('../read-pool-client').requestOnActiveReadPool(op, payload, { timeoutMs, requestClass, strictTimeout });
}

/**
 * The op's routing key (`getDbPath`), or '' — and then the read stays in-process. A caller-injected
 * `getDb` with no `getDbPath` owns the handle and is never routed through a pool it did not ask for.
 */
function resolveDbPath() {
  const getDbPath = _deps && typeof _deps.getDbPath === 'function' ? _deps.getDbPath : null;
  if (getDbPath) {
    try {
      return String(getDbPath() || '');
    } catch {
      // REPORT: an accessor that throws names no path — the caller answers read_failed, never an empty page
      return '';
    }
  }
  if (_deps && typeof _deps.getDb === 'function') return '';
  return defaultGetDbPath();
}

/** The handle the inline (pool-less) read uses: the caller's, else the firehose accessor. */
function resolveDb() {
  const getDb = _deps && typeof _deps.getDb === 'function' ? _deps.getDb : defaultGetDb;
  try {
    return getDb();
  } catch {
    // REPORT: an accessor that throws hands out no handle — the caller answers ledger_unavailable
    return null;
  }
}

/**
 * The handle holding `ctm_runtime_events` for the POOL-LESS inline read. In production the
 * split is on and this path is never taken (the read goes through the op, where the worker's
 * `readonlyDomainDb` resolves telemetry.db); the inline path only runs in a process with no pool —
 * a unit fixture or standalone worker — where the runtime-events table is on the ledger handle
 * itself. So the DEFAULT is the ledger handle, and no database is opened on the serving thread. A
 * caller that wired a separate telemetry accessor (`getRuntimeEventsDb`) overrides it; a null answer
 * leaves the op to report its closed `runtime_events_unavailable`.
 */
function resolveRuntimeEventsDb(ledgerDb) {
  const getRuntimeEventsDb = _deps && typeof _deps.getRuntimeEventsDb === 'function' ? _deps.getRuntimeEventsDb : null;
  if (!getRuntimeEventsDb) return ledgerDb;
  try {
    return getRuntimeEventsDb() || null;
  } catch {
    // REPORT: an accessor that throws hands out no telemetry handle — the op answers runtime_events_unavailable
    return null;
  }
}

/** The ledger's file NAME only (never a directory), or '' when the handle cannot name one. */
function dbFileName(db) {
  try {
    return db && typeof db.name === 'string' && db.name ? path.basename(db.name) : '';
  } catch {
    // expected: a handle whose `name` is not readable has no file name to report
    return '';
  }
}

/**
 * One ledger read, off the serving thread. Returns the op's typed envelope
 * (`{status, db_file, rows?|row?}`, see lib/memory-injections-read-op.js#readMemoryInjectionsFromDb), or
 * `{status:'read_failed'}` for a pool fault. A pool that was never started is NOT a failure of the
 * read: this process then owns the main handle and reads inline through the same body.
 */
async function readLedger(payload) {
  const dbPath = resolveDbPath();
  if (dbPath) {
    const read = _deps && typeof _deps.offthreadRead === 'function' ? _deps.offthreadRead : _offthreadRead;
    try {
      const result = await read({
        op: MEMORY_INJECTIONS_OP,
        payload: { ...payload, dbPath },
        timeoutMs: LEDGER_READ_TIMEOUT_MS,
        requestClass: 'interactive',
        strictTimeout: true,
      });
      const value = result && typeof result === 'object' && 'value' in result ? result.value : result;
      if (value && typeof value === 'object' && typeof value.status === 'string') return value;
      // REPORT: a pool reply the op never shaped is a fault, not an empty ledger
      return { status: 'read_failed', db_file: path.basename(dbPath) };
    } catch (error) {
      // A pool that was never started is not a failure of the READ (lib/api/session-asks.js's rule):
      // fall through to the inline read below. Every OTHER fault — a timeout, a quarantined op, a dead
      // worker — PROPAGATES so the caller answers a typed 503 instead of an empty page.
      if (!error || error.code !== READ_POOL_INACTIVE_CODE) throw error; // RETHROW: a pool fault is a ledger fault
    }
  }
  const db = resolveDb();
  if (!db || typeof db.prepare !== 'function') return { status: 'no_handle', db_file: '' };
  // The `kind:'row'` read also needs the runtime-events handle for the compaction bound.
  // In this pool-less topology that is the ledger handle itself unless a caller wired a separate one.
  return readMemoryInjectionsFromDb(db, { ...payload, dbPath: dbFileName(db) }, resolveRuntimeEventsDb(db));
}

/**
 * The typed answer both reads give for an unreadable ledger, and the ONE place its REPORT line is
 * written. `db_file` is a basename; the reason is a closed code; nothing else leaves this module.
 */
function ledgerUnavailable(reason, dbFile) {
  const file = dbFile || '';
  console.error(`[agent-memory-injections] ledger unavailable (reason=${reason}, db_file=${file || 'unknown'})`);
  return { unavailable: reason, db_file: file };
}

/** The typed reason a read's envelope carries (a pool fault answers the same closed code). */
function readFailure(envelope) {
  const status = envelope && typeof envelope.status === 'string' ? envelope.status : 'read_failed';
  if (status === 'ok') return null;
  return status === 'no_handle' || status === 'no_table' || status === 'read_failed' ? status : 'read_failed';
}

/**
 * The transcript resolver. It is the SAME rule CTM already uses for a live session's Claude transcript
 * (server/init/04.js's injected `resolveClaudeJsonlPath`, lib/native-subagent-runtime.js's
 * `_leadTranscriptPath`): the hook-reported path when present, else the stored `jsonlPath`. This module
 * adds NO discovery of its own — no directory scan, no cwd-derived guess.
 */
function defaultResolveClaudeJsonlPath(session) {
  if (!session) return '';
  return String(session._claudeHookTranscriptPath || session.jsonlPath || '');
}

function resolveClaudeJsonlPath(session) {
  const resolver = _deps && typeof _deps.resolveClaudeJsonlPath === 'function'
    ? _deps.resolveClaudeJsonlPath
    : defaultResolveClaudeJsonlPath;
  try {
    const path = resolver(session);
    return typeof path === 'string' ? path : '';
  } catch {
    // REPORT: an unresolvable transcript is `transcript_unavailable`, never a guessed path
    return '';
  }
}

function resolveSession(sessionId) {
  const getSession = _deps && typeof _deps.getSession === 'function' ? _deps.getSession : null;
  if (!getSession) return null;
  try {
    return getSession(sessionId) || null;
  } catch {
    // REPORT: an unreadable session map is an absent transcript, never a failed request
    return null;
  }
}

/**
 * The OFF-THREAD transcript fallback. The judge only samples rows older than its MIN_AGE_MS,
 * so most name sessions that are no longer in the in-memory map — `resolveSession` returns null and the
 * loaded-session rule yields ''. CTM already resolves exactly these transcripts OFF the serving thread
 * (`resolveClaudeJsonlPathsBatch` -> the declared read-pool op `getSessionIdentitiesCompact`, which
 * reads the identity DB and derives the `<home>/.claude/projects/<slug>/<agentId>.jsonl` path). This
 * module never scans a directory or guesses a path itself.
 *
 * It runs inside the HTTP request zone (lib/main-db-census.js#runInRequestZone), where a synchronous
 * main-DB read is REFUSED (`CTM_MAIN_DB_REQUEST_FORBIDDEN`), so the fallback MUST stay off the thread:
 * the injected batch resolver is async and pool-backed, and `runOutsideRequestZone` is never used. A
 * missing dep, a resolver throw, or an empty/absent answer is `transcript_unavailable` (the caller's
 * 404) — never a throw and never a guessed path.
 */
async function resolveTranscriptOffThread(sessionId) {
  const resolveBatch = _deps && typeof _deps.resolveClaudeJsonlPathsBatch === 'function'
    ? _deps.resolveClaudeJsonlPathsBatch
    : null;
  if (!resolveBatch) return '';
  const id = String(sessionId == null ? '' : sessionId);
  if (!id) return '';
  let resolved = null;
  try {
    resolved = await resolveBatch([{ id }]);
  } catch {
    // REPORT: a resolver fault (pool timeout, quarantined op, dead worker) is an absent transcript,
    // never a failed request — the caller answers its unchanged 404
    return '';
  }
  if (!(resolved instanceof Map)) return '';
  const path = resolved.get(id);
  return typeof path === 'string' ? path : '';
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
  return true;
}

/** A query integer, or the fallback. A malformed value never becomes NaN in SQL. */
function intParam(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n;
}

/** The page size, CLAMPED to 1..200 (the store's own MAX_LIMIT), defaulting to 100. */
function clampLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(n), 1), MAX_LIMIT);
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(String(raw == null ? '[]' : raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // expected: a row whose JSON was truncated by an operator edit reads as "no notes recorded here"
    return [];
  }
}

/** One ledger row in the exact wire shape. */
function toWireRow(row) {
  return {
    receipt_id: String(row.receipt_id || ''),
    session_id: String(row.session_id || ''),
    prompt_id: String(row.prompt_id || ''),
    client: String(row.client || ''),
    arm: String(row.arm || ''),
    outcome: String(row.outcome || ''),
    carrier_stage: String(row.carrier_stage || ''),
    job_kind: row.job_kind == null ? null : String(row.job_kind),
    note_ids: parseJsonArray(row.note_ids_json),
    ranks: parseJsonArray(row.ranks_json),
    scores: parseJsonArray(row.scores_json),
    notice_chars: Number(row.notice_chars) || 0,
    elapsed_ms: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    holdout_u: row.holdout_u == null ? null : Number(row.holdout_u),
    at_ms: Number(row.at_ms) || 0,
    updated_at_ms: Number(row.updated_at_ms) || 0,
    // The two plan-telemetry fields, in the SAME positions on every schema
    // version — the op selects typed NULLs for them on a pre-v85 database (memory-injections-read-op.js
    // #memoryInjectionsTelemetryColumns), so a reader never branches on the column's presence.
    plan_outcome: row.plan_outcome == null ? null : String(row.plan_outcome),
    planner_ms: row.planner_ms == null ? null : Number(row.planner_ms),
    // The per-note retrieval provenance, aligned with
    // `note_ids` exactly as `ranks`/`scores` are — one bounded {leg, query_index, query_rank} per note,
    // never the query text. Same rule as the plan pair: typed NULL (read as []) on a pre-v87 database,
    // so the wire shape never changes with the schema version.
    provenance: parseJsonArray(row.provenance_json),
  };
}

/**
 * A page of the ledger, ordered by (at_ms, receipt_id) ascending, resuming exactly after `cursor`.
 * The cursor is the store's own opaque (at_ms, receipt_id) pair, so a page boundary can never skip or
 * repeat a row.
 */
async function listInjections({ sinceMs, cursor, limit }) {
  const pageSize = clampLimit(limit);
  const since = intParam(sinceMs, 0);
  const position = decodeCursor(cursor);
  let envelope = null;
  try {
    envelope = await readLedger({
      kind: 'page',
      sinceMs: since,
      limit: pageSize,
      afterAtMs: position ? position.atMs : null,
      afterReceiptId: position ? position.receiptId : null,
    });
  } catch {
    // REPORT: a pool fault (timeout, quarantined op, dead worker) is an unreadable ledger, never an
    // empty one — and the reason stays a closed code, never the SQL text
    return ledgerUnavailable('read_failed', '');
  }
  const reason = readFailure(envelope);
  if (reason) return ledgerUnavailable(reason, envelope && envelope.db_file);
  const mapped = (envelope.rows || []).map(toWireRow);
  const last = mapped.length === pageSize ? mapped[mapped.length - 1] : null;
  return {
    rows: mapped,
    next_cursor: last ? encodeCursor(last.at_ms, last.receipt_id) : null,
  };
}

/**
 * The one ledger row a receipt names, `null` when the ledger is readable and names no such receipt, or
 * `{unavailable, db_file}` when the ledger cannot be read at all.
 *
 * The row's in-context credit rides the SAME reply — the op computes it inside its own
 * off-thread read (`lib/memory-injections-read-op.js#readInContextForTurn`) and the route only FORWARDS
 * it, so the serving thread still leaves the request exactly once and reads no main-DB handle. The
 * answer is `{row, in_context_ids, in_context_error}`: `in_context_ids` is most recent first, deduped,
 * capped at 10, and `in_context_error` is the ONE closed code when it could not be read (null on
 * success, and null on a readable-but-empty window — nothing failed).
 */
async function readInjection(receiptId) {
  let envelope = null;
  try {
    envelope = await readLedger({ kind: 'row', receiptId: String(receiptId == null ? '' : receiptId) });
  } catch {
    // REPORT: a pool fault is an unreadable ledger, never "no such receipt"
    return ledgerUnavailable('read_failed', '');
  }
  const reason = readFailure(envelope);
  if (reason) return ledgerUnavailable(reason, envelope && envelope.db_file);
  if (!envelope.row) return null;
  return {
    row: toWireRow(envelope.row),
    in_context_ids: Array.isArray(envelope.in_context_ids) ? envelope.in_context_ids : [],
    in_context_error: envelope.in_context_error == null ? null : String(envelope.in_context_error),
  };
}

/** The one 503 both routes answer with — the typed reason and the file basename, nothing else. */
function sendLedgerUnavailable(res, detail) {
  return sendJson(res, 503, { error: 'ledger_unavailable', reason: detail.unavailable, db_file: detail.db_file });
}

async function handleListInjections(req, res, url) {
  try {
    const page = await listInjections({
      sinceMs: url.searchParams.get('since_ms'),
      cursor: url.searchParams.get('cursor'),
      limit: url.searchParams.get('limit'),
    });
    if (page && page.unavailable) return sendLedgerUnavailable(res, page);
    return sendJson(res, 200, page);
  } catch (error) {
    // REPORT: an unexpected throw outside the ledger reads is a bounded reason, never the row
    // contents or the SQL text
    console.error('[agent-memory-injections] list failed (reason=ledger_read_failed)');
    return sendJson(res, 500, { error: 'ledger_read_failed', message: String(error && error.message || '') });
  }
}

/**
 * The receipt id a turn request names, taken from the URL PATH — the segment between
 * `/api/agent-memory/injections/` and `/turn`. The route regex is
 * `/^\/api\/agent-memory\/injections\/[^/]+\/turn$/` and carries NO capture group, so
 * lib/api-router.js#paramsFromMatch hands the handler `params = {}` — the id is never in `params`.
 * Reading it from the path is the ONE source of truth (the regex still gates which paths reach here).
 * Returns the RAW (still percent-encoded) id, or '' when the path is not this route's shape.
 */
function receiptIdFromPath(pathname) {
  const prefix = '/api/agent-memory/injections/';
  const suffix = '/turn';
  if (typeof pathname !== 'string' || !pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return '';
  const raw = pathname.slice(prefix.length, pathname.length - suffix.length);
  // The regex's `[^/]+` forbids an empty segment and any inner slash; a request that somehow reaches
  // here without one names no row rather than guessing.
  if (!raw || raw.includes('/')) return '';
  return raw;
}

async function handleInjectionTurn(req, res, url) {
  let receiptId = '';
  try {
    receiptId = decodeURIComponent(receiptIdFromPath(url && url.pathname));
  } catch {
    // expected: an undecodable receipt id simply names no row
    return sendJson(res, 404, { error: 'injection_not_found' });
  }
  // `readInjection` never throws: an unreadable ledger is the typed 503 below, never "no such receipt".
  const found = await readInjection(receiptId);
  if (found && found.unavailable) return sendLedgerUnavailable(res, found);
  if (!found) return sendJson(res, 404, { error: 'injection_not_found' });
  const row = found.row;
  // The reader is chosen by the row's CLIENT through `TURN_READERS` (`claude` → the Claude
  // reader, `codex` → the Codex rollout reader). A row that cannot name its turn (no prompt id), or
  // whose client has NO reader, carries no transcript to join against — the honest answer is
  // `unjoinable`, not a best-effort lookup. Both readers take the same argument object and answer the
  // same shape, so only the `promptId`/`turnId` spelling of the row's key differs.
  const reader = TURN_READERS[row.client];
  if (!row.prompt_id || typeof reader !== 'function') return sendJson(res, 409, { error: 'unjoinable' });

  // The loaded-session path first (correct whenever the session is still live: a hook-reported path or
  // a stored `jsonlPath`). Only when it yields nothing — an ended/never-restored session — is the
  // transcript resolved OFF the serving thread, because the judge samples OLD rows and most
  // name sessions that are no longer loaded.
  let transcriptPath = resolveClaudeJsonlPath(resolveSession(row.session_id));
  if (!transcriptPath) transcriptPath = await resolveTranscriptOffThread(row.session_id);
  if (!transcriptPath) return sendJson(res, 404, { error: 'transcript_unavailable' });

  const readTurn = _deps && typeof _deps.readTurn === 'function' ? _deps.readTurn : reader;
  const turn = await readTurn({ transcriptPath, promptId: row.prompt_id, turnId: row.prompt_id, bounds: TURN_BOUNDS });
  if (!turn || turn.ok !== true) {
    return sendJson(res, 404, { error: (turn && turn.reason) || 'turn_not_found' });
  }
  // The in-context credit was computed INSIDE the row read above (the op's own off-thread
  // queries), so it is forwarded here verbatim — this handler reads no main-DB handle and never leaves
  // the serving thread a second time. A read failure is a closed `in_context_error` beside an empty
  // list, never a 5xx and never a failed turn.
  return sendJson(res, 200, {
    receipt_id: row.receipt_id,
    session_id: row.session_id,
    prompt_id: row.prompt_id,
    prompt_text: turn.prompt_text,
    reply_text: turn.reply_text,
    next_prompt_text: turn.next_prompt_text,
    // The current-session tail before the prompt ('' when none), for the judge's need card.
    context_tail: typeof turn.context_tail === 'string' ? turn.context_tail : '',
    // The notes already in the turn's uncompacted context (most recent first, ≤ 10), and the
    // ONE closed code when they could not be read (null on success).
    in_context_ids: found.in_context_ids,
    in_context_error: found.in_context_error,
    truncated: turn.truncated,
  });
}

// Idempotent, the same shape as lib/api/chrome-door.js#register: this module is reachable on its own
// (tools/generate-route-golden.js calls every lib/api/*.js register() in turn) AND from
// lib/agent-memory-bootstrap.js#configureForServer, which a test drives more than once in one process —
// so a second call must be a no-op rather than a duplicate-exact-route throw out of ApiRouter.
function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('agent-memory-injections', [
    { method: 'GET', path: '/api/agent-memory/injections', handler: (req, res, url) => handleListInjections(req, res, url) },
    {
      method: 'GET',
      regex: /^\/api\/agent-memory\/injections\/[^/]+\/turn$/,
      handler: (req, res, url) => handleInjectionTurn(req, res, url),
    },
  ]);
}

module.exports = {
  configure,
  register,
  handleListInjections,
  handleInjectionTurn,
  // Exported so the route test can drive the pure pieces without a listener.
  listInjections,
  readInjection,
  toWireRow,
  clampLimit,
  TURN_BOUNDS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MEMORY_INJECTIONS_OP,
  _resetForTest,
};
