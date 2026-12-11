'use strict';

// The ONE
// importable jsonl for a memda CTM session lives in server.js's _resolveMemdaHistorySource
// (in-memory session map + startup_tasks.chat_session_id + agent-row fallback, in that order)
// — logic that cannot move into api-prompts.js without a server.js require cycle. server.js
// wires this in via setMemdaImportAuthorityResolver(resolveMemdaImportAuthority) and
// setSessionDiagnosticRecorder(recordSessionDiagnostic) at boot; until it does, both stay null
// and _importMemdaSessionFile behaves exactly as it did before (no authority to compare
// against, no diagnostic recorded). Split out of api-prompts.js so that file's file-size
// ceiling did not have to grow for this change.
const fs = require('fs');
const fsp = fs.promises;
const sessionIds = require('@memda/shared/session-id.js'); // the ONE session-prefix decision (reads BOTH brands)

let _resolver = null;
function setMemdaImportAuthorityResolver(fn) {
  _resolver = typeof fn === 'function' ? fn : null;
}

let _diagnosticRecorder = null;
function setSessionDiagnosticRecorder(fn) {
  _diagnosticRecorder = typeof fn === 'function' ? fn : null;
}

// Review fix: the db-owner WORKER process (workers/db-owner-worker.js's
// runMemdaHistoryMigrationStep -> api-prompts.js's importSessionFile — the actual path the live
// incident runs imports through) never calls setMemdaImportAuthorityResolver /
// setSessionDiagnosticRecorder; only server.js's main-process boot code does. Without a
// fallback, this was a silent no-op there. These lazy-required deps mirror db-owner-client.js's
// own require pattern (direct db.js access when off the main thread, no IPC needed) and
// server.js's _memdaTranscriptPathForSession/_resolveMemdaHistorySource DB branch.
// Deliberately NOT memoized beyond Node's own require cache: a test harness that re-inits the
// db singleton (freshModules()-style: delete require.cache for '../db'/'../db-owner-client',
// then re-require) must see the fresh instance on its very next call here, not a stale one
// pinned by our own extra caching layer.
function _requireDbClient() {
  try { return require('../db-owner-client'); } catch { return null; /* expected: not loadable outside the CTM process tree (e.g. a standalone unit test) */ }
}

function _requireMemdaTranscript() {
  try { return require('./memda-transcript'); } catch { return null; /* expected: same as _requireDbClient above */ }
}

// Mirrors server.js's _memdaTranscriptPathForSession exactly: prefer the provider-named file
// (memda-<chatSessionId>.jsonl) if it exists on disk, else the legacy <ctmSessionId>.jsonl if
// IT exists, else fall back to the provider path (today's default-write location). Async (no
// existsSync) — this repo's main-thread-lint forbids new synchronous fs calls, so every probe goes
// through memda-transcript's async finder rather than an fs call of this module's own.
async function _defaultTranscriptPathForSession(ctmSessionId, chatSessionId) {
  const memdaTranscript = _requireMemdaTranscript();
  if (!memdaTranscript) return '';
  const sessionsDir = memdaTranscript.defaultSessionsDir(process.env);
  // The provider id as carried: the stored chatSessionId, else the CARRIED legacy id when its
  // transcript file exists, else the freshly minted CURRENT prefix (packages/shared/session-id.js). Probing
  // is async AND nested-aware (`findSessionFileAsync`: the agent writes `<root>/<slug>/<id>.jsonl`
  // too), one probe per candidate, legacy first so a carried session keeps its identity after the export.
  let providerSessionId = String(chatSessionId || '').trim();
  if (!providerSessionId && ctmSessionId) {
    const bare = sessionIds.stripSessionIdPrefix(ctmSessionId);
    for (const prefix of [sessionIds.SESSION_ID_LEGACY_PREFIX, sessionIds.SESSION_ID_PREFIX]) {
      const candidate = prefix + bare;
      if (await memdaTranscript.findSessionFileAsync(sessionsDir, candidate)) { providerSessionId = candidate; break; }
    }
    if (!providerSessionId) providerSessionId = sessionIds.mintSessionId(ctmSessionId);
  }
  const existing = await memdaTranscript.findSessionFileAsync(sessionsDir, providerSessionId);
  if (existing) return existing;
  const legacyPath = await memdaTranscript.findSessionFileAsync(sessionsDir, ctmSessionId);
  if (legacyPath) return legacyPath;
  // Nothing on disk: the flat path a writer CREATES (this is a name, not a read).
  return memdaTranscript.sessionPath(sessionsDir, providerSessionId);
}

// DB-only default authority resolver — no in-memory live-session lookup (the worker has none).
// Mirrors _resolveMemdaHistorySource's DB branch: startup_tasks.chat_session_id's file first,
// then the newest agent_sessions row's jsonl_path (getSessionIdentity's primaryAgent, ordered
// the same way db.js's _orderedAgentSessionsForCtm orders it), then the legacy path.
async function _defaultResolveAuthorityPath(sessionId) {
  const dbClient = _requireDbClient();
  if (!dbClient) return '';
  let identity = null;
  try { identity = dbClient.getSessionIdentity(sessionId); } catch { identity = null; /* expected: no identity to resolve against */ }
  const ctmSessionId = String(identity?.ctm_session_id || sessionId).trim();
  let task = null;
  try {
    task = dbClient.getDomainDb('core')
      .prepare('SELECT chat_session_id FROM startup_tasks WHERE ctm_session_id=?')
      .get(ctmSessionId);
  } catch { task = null; /* expected: no startup_tasks row (or table) to consult */ }
  const chatSessionId = String(task?.chat_session_id || '').trim();
  if (chatSessionId) return _defaultTranscriptPathForSession(ctmSessionId, chatSessionId);
  const agentJsonlPath = String(identity?.primaryAgent?.jsonl_path || '').trim();
  if (agentJsonlPath) return agentJsonlPath;
  return _defaultTranscriptPathForSession(ctmSessionId, '');
}

// Resolves the authority path from the injected resolver (main process, once server.js wires
// it) or, when none is injected, the DB-only default above (the worker's actual process state).
async function _resolveAuthorityPath(sessionId) {
  if (typeof _resolver === 'function') {
    try {
      const authority = _resolver(sessionId);
      return String(authority?.jsonlPath || '').trim();
    } catch { return ''; /* expected: an injected resolver's own failure has no fallback — it opted in */ }
  }
  return _defaultResolveAuthorityPath(sessionId);
}

// Records the (throttled) diagnostic via the injected recorder (main process) or, when none is
// injected, directly through db-owner-client's flushSessionDiagnostics — the same table
// recordSessionDiagnostic eventually writes to, and (per db-owner-client.js's own Proxy) a
// direct in-process call, not an IPC round trip, when this runs inside the worker itself.
function _recordDiagnostic(sessionId, event, details) {
  if (typeof _diagnosticRecorder === 'function') {
    try { _diagnosticRecorder(sessionId, event, details); } catch { /* expected: a diagnostic-write failure must never fail the import path */ }
    return;
  }
  const dbClient = _requireDbClient();
  if (!dbClient || typeof dbClient.flushSessionDiagnostics !== 'function') {
    console.error(`[memda-import-source-authority] ${event} session=${String(sessionId).slice(0, 8)} ${JSON.stringify(details || {})}`);
    return;
  }
  try {
    dbClient.flushSessionDiagnostics([{ sessionId, event, details: details || {} }]);
  } catch { /* expected: a diagnostic-write failure must never fail the import path */ }
}

const _loggedAtMs = new Map();
const SUPERSEDED_LOG_INTERVAL_MS = 60 * 60 * 1000;

// "records at most one memda-import-source-superseded session diagnostic per session per
// hour" — this throttle is the mechanism.
function recordMemdaImportSourceSuperseded(sessionId, details) {
  const nowMs = Date.now();
  const lastAtMs = _loggedAtMs.get(sessionId) || 0;
  if (nowMs - lastAtMs < SUPERSEDED_LOG_INTERVAL_MS) return;
  _loggedAtMs.set(sessionId, nowMs);
  _recordDiagnostic(sessionId, 'memda-import-source-superseded', details);
}

// Resolve the session's ONE importable source and compare it (by realpath) against
// filePath. Returns null when there is nothing to compare (no authority resolvable by either
// the injected resolver or the DB-only default, or either path fails to realpath) — in every
// one of those cases the import proceeds exactly as it did before.
async function memdaImportAuthorityMismatch(sessionId, filePath) {
  const authorityPath = await _resolveAuthorityPath(sessionId);
  if (!authorityPath) return null;
  let realFilePath = null;
  let realAuthorityPath = null;
  try { realFilePath = await fsp.realpath(filePath); } catch { /* expected: no comparison below */ }
  try { realAuthorityPath = await fsp.realpath(authorityPath); } catch { /* expected: may not exist yet */ }
  if (!realFilePath || !realAuthorityPath || realFilePath === realAuthorityPath) return null;
  return { observedPath: realFilePath, authorityPath: realAuthorityPath };
}

// The shared "skip, untouched" result shape both call sites in
// api-prompts.js's _importMemdaSessionFile return (the raw authority mismatch, and
// source_path_mismatch mapped from inside the migrator) — kept in one place to keep both
// call sites down to a single `return finish(...)` line.
function supersededResult() {
  return {
    changed: false, action: 'wait_for_source_change', errorCode: 'source_superseded', permanent: false,
    reason: 'source_superseded', hasMore: true, retryAtMs: null, disposition: 'wait_for_source_change',
  };
}

// The full check-and-skip step for _importMemdaSessionFile — resolves the authority
// mismatch, records the (throttled) diagnostic, and returns a ready-to-return finish() payload,
// or null when there is nothing to skip (import should proceed normally).
async function checkMemdaImportAuthorityOrSuperseded(sessionId, filePath) {
  const mismatch = await memdaImportAuthorityMismatch(sessionId, filePath);
  if (!mismatch) return null;
  recordMemdaImportSourceSuperseded(sessionId, mismatch);
  return supersededResult();
}

module.exports = {
  setMemdaImportAuthorityResolver,
  // Exported for the session-prefix reader tests (the carried-legacy-id probe).
  _defaultTranscriptPathForSession,
  setSessionDiagnosticRecorder,
  recordMemdaImportSourceSuperseded,
  memdaImportAuthorityMismatch,
  supersededResult,
  checkMemdaImportAuthorityOrSuperseded,
  // Exported so api-prompts.js can pass the SAME injected-recorder-or-
  // worker-fallback function into migrateMemdaHistorySessionV2's options.recordDiagnostic,
  // instead of the migrator's `memda-history-source-switch-refused` / `memda-history-cutover-
  // repointed` diagnostics silently going nowhere (no recorder was ever wired for them).
  recordDiagnostic: _recordDiagnostic,
};
