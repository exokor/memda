// @a4-section server/api-prompts/part-03 -- moved verbatim from ../../api-prompts.js (V lines 2073-3157) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES, CACHE_BEHIND_LIVELOCK_LIMIT,
  CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS, CACHE_BEHIND_LIVELOCK_WINDOW_MS, CONVERSATION_IMPORT_EVENT_DRIVEN,
  CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS, CONVERSATION_IMPORT_FORCE_BYTES,
  CONVERSATION_IMPORT_IDLE_GIANT_DRAIN, CONVERSATION_IMPORT_MIN_INTERVAL_MS, CONVERSATION_SOURCE_DEBT_ENABLED,
  GIANT_ARCHIVE_BYTES, GIANT_ARCHIVE_IDLE_MS, GIANT_WATCH_WARN_BYTES, IMPORT_SKIPPED_TRANSCRIPT_STATUS,
  MIGRATION_DISPOSITIONS, ORPHAN_BAK_STATUS, TRANSCRIPT_IMPORT_MAX_BYTES, _backgroundTranscriptHardDeferBytes,
  _backgroundTranscriptIdleMs, _backgroundTranscriptMaxBacklogBytes, _cacheBehindLivelock,
  _conversationImportFloorMs, _giantWatchWarned, _lastConversationFullRebuildAt, _lastConversationImportAt,
  _memdaMigrationMadeProgress, _memdaRecordDiagnostic, _memdaSourceSupersededResult, _readRequestControl,
  _recordMemdaImportSourceSuperseded, _shouldLogDeferredBackground, _shouldLogMemdaMigrationStep,
  checkMemdaImportAuthorityOrSuperseded, claudeDesktopSessions, committedBytesForCandidate,
  createIngestCooldown, db, getMemdaHistoryCutoverV2, giantSessionLifecycle, importMemdaHistoryTailWindowV2,
  isOverParseCap, jsonResponse, listReadResponse, markTranscriptFileStatus, migrateMemdaHistorySessionV2,
  normalizeSourceObservationErrorCode, normalizeTranscriptProvider, os, path, resolveMigrationDisposition,
  routeError, runSync, runTranscriptIngest, transcriptSourceIdFromPath;
srv.$mirrors({
  BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES: (v) => { BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES = v; },
  CACHE_BEHIND_LIVELOCK_LIMIT: (v) => { CACHE_BEHIND_LIVELOCK_LIMIT = v; },
  CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS: (v) => { CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS = v; },
  CACHE_BEHIND_LIVELOCK_WINDOW_MS: (v) => { CACHE_BEHIND_LIVELOCK_WINDOW_MS = v; },
  CONVERSATION_IMPORT_EVENT_DRIVEN: (v) => { CONVERSATION_IMPORT_EVENT_DRIVEN = v; },
  CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS: (v) => { CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS = v; },
  CONVERSATION_IMPORT_FORCE_BYTES: (v) => { CONVERSATION_IMPORT_FORCE_BYTES = v; },
  CONVERSATION_IMPORT_IDLE_GIANT_DRAIN: (v) => { CONVERSATION_IMPORT_IDLE_GIANT_DRAIN = v; },
  CONVERSATION_IMPORT_MIN_INTERVAL_MS: (v) => { CONVERSATION_IMPORT_MIN_INTERVAL_MS = v; },
  CONVERSATION_SOURCE_DEBT_ENABLED: (v) => { CONVERSATION_SOURCE_DEBT_ENABLED = v; },
  GIANT_ARCHIVE_BYTES: (v) => { GIANT_ARCHIVE_BYTES = v; },
  GIANT_ARCHIVE_IDLE_MS: (v) => { GIANT_ARCHIVE_IDLE_MS = v; },
  GIANT_WATCH_WARN_BYTES: (v) => { GIANT_WATCH_WARN_BYTES = v; },
  IMPORT_SKIPPED_TRANSCRIPT_STATUS: (v) => { IMPORT_SKIPPED_TRANSCRIPT_STATUS = v; },
  MIGRATION_DISPOSITIONS: (v) => { MIGRATION_DISPOSITIONS = v; },
  ORPHAN_BAK_STATUS: (v) => { ORPHAN_BAK_STATUS = v; },
  TRANSCRIPT_IMPORT_MAX_BYTES: (v) => { TRANSCRIPT_IMPORT_MAX_BYTES = v; },
  _backgroundTranscriptHardDeferBytes: (v) => { _backgroundTranscriptHardDeferBytes = v; },
  _backgroundTranscriptIdleMs: (v) => { _backgroundTranscriptIdleMs = v; },
  _backgroundTranscriptMaxBacklogBytes: (v) => { _backgroundTranscriptMaxBacklogBytes = v; },
  _cacheBehindLivelock: (v) => { _cacheBehindLivelock = v; },
  _conversationImportFloorMs: (v) => { _conversationImportFloorMs = v; },
  _giantWatchWarned: (v) => { _giantWatchWarned = v; },
  _lastConversationFullRebuildAt: (v) => { _lastConversationFullRebuildAt = v; },
  _lastConversationImportAt: (v) => { _lastConversationImportAt = v; },
  _memdaMigrationMadeProgress: (v) => { _memdaMigrationMadeProgress = v; },
  _memdaRecordDiagnostic: (v) => { _memdaRecordDiagnostic = v; },
  _memdaSourceSupersededResult: (v) => { _memdaSourceSupersededResult = v; },
  _readRequestControl: (v) => { _readRequestControl = v; },
  _recordMemdaImportSourceSuperseded: (v) => { _recordMemdaImportSourceSuperseded = v; },
  _shouldLogDeferredBackground: (v) => { _shouldLogDeferredBackground = v; },
  _shouldLogMemdaMigrationStep: (v) => { _shouldLogMemdaMigrationStep = v; },
  checkMemdaImportAuthorityOrSuperseded: (v) => { checkMemdaImportAuthorityOrSuperseded = v; },
  claudeDesktopSessions: (v) => { claudeDesktopSessions = v; },
  committedBytesForCandidate: (v) => { committedBytesForCandidate = v; },
  createIngestCooldown: (v) => { createIngestCooldown = v; }, db: (v) => { db = v; },
  getMemdaHistoryCutoverV2: (v) => { getMemdaHistoryCutoverV2 = v; },
  giantSessionLifecycle: (v) => { giantSessionLifecycle = v; },
  importMemdaHistoryTailWindowV2: (v) => { importMemdaHistoryTailWindowV2 = v; },
  isOverParseCap: (v) => { isOverParseCap = v; }, jsonResponse: (v) => { jsonResponse = v; },
  listReadResponse: (v) => { listReadResponse = v; },
  markTranscriptFileStatus: (v) => { markTranscriptFileStatus = v; },
  migrateMemdaHistorySessionV2: (v) => { migrateMemdaHistorySessionV2 = v; },
  normalizeSourceObservationErrorCode: (v) => { normalizeSourceObservationErrorCode = v; },
  normalizeTranscriptProvider: (v) => { normalizeTranscriptProvider = v; }, os: (v) => { os = v; },
  path: (v) => { path = v; }, resolveMigrationDisposition: (v) => { resolveMigrationDisposition = v; },
  routeError: (v) => { routeError = v; }, runSync: (v) => { runSync = v; },
  runTranscriptIngest: (v) => { runTranscriptIngest = v; },
  transcriptSourceIdFromPath: (v) => { transcriptSourceIdFromPath = v; },
});
// @a4-prelude-end

async function handleDeletePermRule(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  await db.deletePermissionRule(id);
  jsonResponse(res, 200, { ok: true });
}

async function handleListPermLog(req, res, url) {
  const { rows } = await _readRequestControl('permissionLog', {
    sessionId: url.searchParams.get('session_id') || '',
    toolName: url.searchParams.get('tool_name') || '',
    limit: url.searchParams.get('limit'),
  });
  jsonResponse(res, 200, rows);
}

// --- Session Conversations ---
let _conversationsListOffThread = null;
function setConversationsListOffThread(fn) { _conversationsListOffThread = typeof fn === 'function' ? fn : null; }

async function handleListConversations(req, res, url) {
  const opts = {};
  if (url.searchParams.has('search')) {
    opts.search = url.searchParams.get('search');
    // Semantic sidebar search only consumes matching session IDs. Exact message
    // counts require grouping the entire message-row table before LIMIT applies.
    opts.countsFromRows = false;
  }
  if (url.searchParams.has('limit')) opts.limit = parseInt(url.searchParams.get('limit'));
  if (url.searchParams.has('offset')) opts.offset = parseInt(url.searchParams.get('offset'));
  // Filter by current device unless all_devices=1
  if (url.searchParams.get('all_devices') === '1') {
    opts.allDevices = true;
  } else {
    if (!handleListConversations._hostname) handleListConversations._hostname = require('os').hostname();
    opts.hostname = handleListConversations._hostname;
  }
  try {
    if (!_conversationsListOffThread) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
    const result = await _conversationsListOffThread(opts);
    if (!listReadResponse(res, result)) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
  } catch (error) {
    routeError(res, 'GET /api/conversations', error);
  }
}

// Core import logic shared by API handler and auto-import
let getAllSessionFilesAsync, parseSessionFile, localCodexRolloutMetadataBatch, discoveryCursorKey; srv.$step(() => { ({ getAllSessionFilesAsync, parseSessionFile, localCodexRolloutMetadataBatch, discoveryCursorKey } = require('./session-utils')); }, 'const');
let mapLimit; srv.$step(() => { ({ mapLimit } = require('./lib/map-limit')); }, 'const');
let memdaTranscript; srv.$step(() => { (memdaTranscript = require('./lib/memda-transcript')); }, 'const');
let familyEquals; srv.$step(() => { ({ familyEquals } = require('@memda/shared/brand-family')); }, 'const');
let MEMDA_SESSION_CACHE_PARSER_VERSION, noopMetadataUpdatePayload; srv.$step(() => { ({
  MEMDA_SESSION_CACHE_PARSER_VERSION, noopMetadataUpdatePayload,
} = require('./lib/memda-session-cache')); }, 'const');
let fsp; srv.$step(() => { (fsp = require('fs').promises); }, 'const');
let transcriptSource; srv.$step(() => { (transcriptSource = require('./lib/transcript-source')); }, 'const');
const CODEX_CONVERSATION_IMPORT_PARSER_VERSION = 3;
const DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION = 1;
// Claude Code / Claude Desktop sessions are Anthropic, but their JSONL carries no explicit
// `modelProvider` field, so the parser leaves it ''. Storing '' makes the import's
// `missingModel` candidate predicate (`!existing.model_provider`) re-select the session on
// EVERY scan tick forever — re-stringifying + rewriting the whole conversation each time
// (a re-import storm: db-owner-worker saturation, write-lock contention).
// Default to a concrete provider so the row converges after one import. (Codex uses 'openai'
// and Cursor 'cursor' at their own call sites.)
const CLAUDE_MODEL_PROVIDER = 'anthropic';

// Parse JSONL content string into conversation messages (sync, CPU-bound but
// called after async file read so only the parse blocks — not disk I/O).
/**
 * Extract title-fallback signals from an adapter-projected message list.
 *
 * In addition to the message list we surface:
 *   - firstUserContent     — first non-empty user text (same as firstMessage
 *                            upstream; kept for symmetry with the fallback chain)
 *   - lastUserContent      — most recent user text (useful when a session's
 *                            first prompt is /compact, /continue, or otherwise
 *                            stops carrying signal — a stuck-title
 *                            pain)
 *   - firstAssistantText   — first non-empty assistant text (last-resort
 *                            title when no usable user text exists)
 *   - renameName           — the last `/rename <text>` the user issued in
 *                            the session; this always wins over everything
 *                            else because it is an explicit user decision
 */
const _RENAME_CMD_RE = /^\s*\/rename\s+(.+?)\s*$/m;

function _conversationSignalsFromMessages(messages) {
  let firstUserContent = '';
  let lastUserContent = '';
  let firstAssistantText = '';
  let renameName = '';
  let userCount = 0;
  let assistantCount = 0;

  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role || '');
    const text = String(message?.text || message?.content || '');
    if (role === 'user' && text) {
      userCount++;
      if (!firstUserContent) firstUserContent = text.slice(0, 500);
      lastUserContent = text.slice(0, 500);
      const match = text.match(_RENAME_CMD_RE);
      if (match && match[1]) renameName = match[1].slice(0, 200);
    } else if (role === 'assistant' && text && !message?.metadata?.kind) {
      assistantCount++;
      if (!firstAssistantText && !text.startsWith('[Tool: ')) {
        firstAssistantText = text.slice(0, 500);
      }
    }
  }

  return {
    firstUserContent,
    lastUserContent,
    firstAssistantText,
    renameName,
    userCount,
    assistantCount,
  };
}

/**
 * Import a compact pair as two members of one logical source. Each member
 * advances from its own durable cursor; no full-history restitch occurs.
 */
async function _importCompactPair(parsed, jsonlPath, bakPath, jsonlSize, bakSize, options = {}) {
  const totalSize = jsonlSize + bakSize;
  const existing = db.getSessionRowConversation(parsed.sessionId);
  // Archive and active are physical members of one logical source. Each member keeps its
  // own durable byte cursor, so steady-state work is O(new bytes) even when the archive is huge.
  // The archive is ingested first to preserve lineage order; source-event and semantic identities
  // prevent copied compact context from creating duplicate canonical rows.
  const archive = await _ingestTranscriptStoreForParsedFile(bakPath, {
    ...parsed, fileSize: bakSize,
  }, options);
  // Do not let post-compact rows overtake an archive continuation. The archive
  // cursor may need several bounded owner turns; only after it reaches EOF may
  // the active member claim row indexes in this logical source.
  const active = archive?.partial
    ? null
    : await _ingestTranscriptStoreForParsedFile(jsonlPath, {
        ...parsed, fileSize: jsonlSize,
      }, options);
  const committedOffset = Number(archive?.offset || 0) + Number(active?.offset || 0);
  _upsertConversationImportMetadataOnly(parsed, jsonlPath, parsed.cwd || parsed.project || '', parsed.projectEntry || '', {
    fileSize: committedOffset,
    compactBakSize: bakSize,
    parserVersion: DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION,
    reason: 'compound-log-members',
  });
  if (archive || active) {
    return Number(archive?.sessionRowsInserted || 0) + Number(active?.sessionRowsInserted || 0) > 0
      || !existing || Number(existing.file_size || 0) !== committedOffset;
  }
  return false;
}

// Defensive ceiling only:
// these 3 scans build a COMPLETE lookup index consumed by every candidate in the per-file
// loop below — a partial/paginated index here is worse than no bound at all, because
// `conversations.get(sessionId)` returning undefined for an already-imported session makes
// that session look brand-new and re-triggers a full re-import every tick (the exact
// "conversation-reimport-storm" class of bug already fixed once in this file — see
// tests/conversation-reimport-storm.test.js). So this is a hard cap against runaway table
// growth (each row is a handful of bytes; even the cap is a large, fast, indexed scan), not
// cursor pagination — cursor pagination of an INDEX (as opposed to the file enumeration
// below, which genuinely is safe to paginate) would trade a slow tick for silent staleness.
let CONVERSATION_INDEX_ROW_CAP; srv.$step(() => { (CONVERSATION_INDEX_ROW_CAP = Math.max(10000, Number(process.env.CTM_CONVERSATION_INDEX_ROW_CAP) || 250000)); }, 'const');
function _conversationImportIndexRows() {
  // Attribution: two full-table index scans built on every conversation-import
  // tick. They run as the sync prefix of _conversationImportCandidates, which is
  // itself called AFTER the job's `await getAllSessionFilesAsync()` — so the
  // scheduler's tag is already cleared and a slow scan would log as `(unknown)`.
  return runSync('conversation-import:buildIndexRows', () => {
    const conversations = new Map();
    const linkedAgentIds = new Set();
    const enrolledLocators = new Set();
    try {
      // agent_sessions is a core table — flip-aware handle (post-flip it lives in core.db).
      const rows = db.getDomainDb('core').prepare(`
        SELECT
          COALESCE(NULLIF(agent_session_id, ''), ctm_session_id) AS ctm_session_id,
          file_size,
          provider,
          COALESCE(NULLIF(model_provider, ''), provider, '') AS model_provider,
          import_parser_version
        FROM agent_sessions
        WHERE COALESCE(NULLIF(agent_session_id, ''), ctm_session_id, '') != ''
        LIMIT ?
      `).all(CONVERSATION_INDEX_ROW_CAP);
      if (rows.length >= CONVERSATION_INDEX_ROW_CAP) {
        console.warn(`[auto-import] agent_sessions index scan hit CONVERSATION_INDEX_ROW_CAP=${CONVERSATION_INDEX_ROW_CAP}; discovery may under-recognize existing sessions until this grows or the table is pruned`);
      }
      for (const row of rows) conversations.set(row.ctm_session_id, row);
    } catch {}
    try {
      // agent_sessions is a core table — flip-aware handle (post-flip it lives in core.db).
      const rows = db.getDomainDb('core').prepare(
        'SELECT agent_session_id FROM agent_sessions WHERE agent_session_id IS NOT NULL AND agent_session_id != "" LIMIT ?'
      ).all(CONVERSATION_INDEX_ROW_CAP);
      for (const row of rows) linkedAgentIds.add(row.agent_session_id);
    } catch {}
    try {
      const rows = db.getDb().prepare(
        "SELECT locator FROM conversation_source_members WHERE locator != '' LIMIT ?"
      ).all(CONVERSATION_INDEX_ROW_CAP);
      for (const row of rows) enrolledLocators.add(path.resolve(row.locator));
    } catch {}
    return { conversations, linkedAgentIds, enrolledLocators };
  });
}

async function _conversationImportEffectiveSize(filePath, stat) {
  let effectiveSize = Number(stat?.size || 0);
  let hasCompactSibling = false;
  if (!String(filePath || '').endsWith('.bak')) {
    try {
      const bakStat = await transcriptSource.statTranscriptOrThrow(claudeDesktopSessions.sourcePathForStat(`${filePath}.bak`));
      if (bakStat.isFile()) {
        hasCompactSibling = true;
        effectiveSize += Number(bakStat.size || 0);
      }
    } catch { /* expected: ENOENT when no .bak sibling exists; hasCompactSibling stays false and effectiveSize is not adjusted */ }
  }
  return { effectiveSize, hasCompactSibling };
}

function _transcriptFileRow(filePath) {
  try {
    return db.getDb().prepare('SELECT status, size, mtime_ms, offset, ctm_session_id FROM transcript_files WHERE jsonl_path = ?').get(path.resolve(String(filePath || '')));
  } catch {
    return null;
  }
}

function _transcriptArchiveProof(row, stat, agentSessionId) {
  if (!row || Number(row.offset || 0) < Number(stat?.size || 0)) {
    return { cursorAtEof: false, rowCoverageComplete: false };
  }
  let ownerId = String(row.ctm_session_id || '').trim();
  try {
    // agent_sessions is a core table — flip-aware handle (post-flip it lives in core.db).
    ownerId = String(db.getDomainDb('core').prepare(
      'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?'
    ).get(agentSessionId)?.ctm_session_id || ownerId).trim();
  } catch (error) {
    console.warn(`[prompt-execution-pairs] off-thread read failed: ${error.message}`);
  }
  if (!ownerId) return { cursorAtEof: true, rowCoverageComplete: false };
  try {
    const proof = db.getDb().prepare(`
      SELECT
        COALESCE((SELECT MAX(id) FROM transcript_events WHERE ctm_session_id = ?), 0) AS maxEventId,
        COALESCE((SELECT max_event_id FROM transcript_row_backfill_cursors WHERE ctm_session_id = ?), 0) AS coveredEventId
    `).get(ownerId, ownerId) || {};
    return {
      cursorAtEof: true,
      rowCoverageComplete: Number(proof.coveredEventId || 0) >= Number(proof.maxEventId || 0),
    };
  } catch {
    return { cursorAtEof: true, rowCoverageComplete: false };
  }
}

function _markTranscriptSourceStatus(filePath, stat, status, opts = {}) {
  try {
    markTranscriptFileStatus(db.getDb(), filePath, status, {
      agentSessionId: opts.agentSessionId || path.basename(String(filePath || '')).replace(/\.jsonl(\.bak)?$/, ''),
      ctmSessionId: opts.ctmSessionId || '',
      provider: opts.provider || '',
      stat,
      offset: opts.offset,
      lastError: opts.lastError || '',
    });
  } catch (error) {
    console.warn(`[prompt-execution-sessions] off-thread read failed: ${error.message}`);
  }
}

function _maybeSkipArchivedTranscript(filePath, stat, sessionId, projectEntry) {
  const fileSize = Number(stat?.size || 0) || 0;
  if (fileSize >= GIANT_WATCH_WARN_BYTES && !_giantWatchWarned.has(filePath)) {
    _giantWatchWarned.add(filePath);
    console.warn(`[conversation-import] giant source watched file=${path.basename(filePath)} sid=${String(sessionId || '').slice(0, 8)} bytes=${fileSize}`);
  }
  const row = _transcriptFileRow(filePath);
  const proof = _transcriptArchiveProof(row, stat, sessionId);
  const decision = giantSessionLifecycle.archivedTranscriptDecision({
    row,
    stat,
    now: Date.now(),
    archiveBytes: GIANT_ARCHIVE_BYTES,
    idleMs: GIANT_ARCHIVE_IDLE_MS,
    cursorAtEof: proof.cursorAtEof,
    rowCoverageComplete: proof.rowCoverageComplete,
  });
  if (decision.action === 'skip') return true;
  if (decision.action === 'revive') {
    _markTranscriptSourceStatus(filePath, stat, 'ok', {
      agentSessionId: sessionId,
      provider: normalizeTranscriptProvider('', filePath),
      offset: Number(row.offset || 0) || 0,
      lastError: `unarchived: mtime/size advanced for ${projectEntry || ''}`,
    });
    return false;
  }
  if (decision.action === 'archive') {
    _markTranscriptSourceStatus(filePath, stat, IMPORT_SKIPPED_TRANSCRIPT_STATUS, {
      agentSessionId: sessionId,
      provider: normalizeTranscriptProvider('', filePath),
      offset: Number(row.offset || 0),
      lastError: `archived stale giant source bytes=${fileSize}`,
    });
    console.warn(`[conversation-import] archived stale giant source file=${path.basename(filePath)} sid=${String(sessionId || '').slice(0, 8)} bytes=${fileSize}`);
    return true;
  }
  return false;
}

function _orphanBakSkipReason(filePath, stat, sessionId) {
  if (!String(filePath || '').endsWith('.jsonl.bak')) return '';
  const livePath = filePath.slice(0, -4);
  try {
    const liveStat = transcriptSource.statTranscriptOrThrowSync(claudeDesktopSessions.sourcePathForStat(livePath));
    if (liveStat.isFile()) return 'paired-bak';
  } catch { /* expected: ENOENT when the live sibling doesn't exist; falls through to the transcript-file-row / size-cap checks below to determine orphan status */ }
  const row = _transcriptFileRow(filePath);
  if (row && row.status === ORPHAN_BAK_STATUS) {
    const rowSize = Number(row.size || 0) || 0;
    const rowMtime = Number(row.mtime_ms || 0) || 0;
    if (Number(stat?.size || 0) <= rowSize && Number(stat?.mtimeMs || 0) <= rowMtime) return ORPHAN_BAK_STATUS;
  }
  if (isOverParseCap(Number(stat?.size || 0))) {
    _markTranscriptSourceStatus(filePath, stat, ORPHAN_BAK_STATUS, {
      agentSessionId: sessionId,
      provider: normalizeTranscriptProvider('', filePath),
      offset: Number(stat?.size || 0) || 0,
      lastError: `orphan .jsonl.bak over parse cap bytes=${Number(stat?.size || 0) || 0}`,
    });
    return ORPHAN_BAK_STATUS;
  }
  return '';
}

function _cacheBehindLivelockEntry(sessionId) {
  const now = Date.now();
  let entry = _cacheBehindLivelock.get(sessionId);
  if (!entry || (now - Number(entry.firstAt || 0)) > CACHE_BEHIND_LIVELOCK_WINDOW_MS) {
    entry = { firstAt: now, count: 0, cooledUntil: 0, lastStaleBytes: 0, logged: false };
    _cacheBehindLivelock.set(sessionId, entry);
  }
  return entry;
}

function _cacheBehindLivelockCooled(sessionId) {
  const entry = _cacheBehindLivelock.get(sessionId);
  return !!(entry && Number(entry.cooledUntil || 0) > Date.now());
}

function _noteCacheBehindImportResult(sessionId, imported, staleBytes) {
  if (!sessionId) return;
  if (imported) {
    _cacheBehindLivelock.delete(sessionId);
    return;
  }
  const entry = _cacheBehindLivelockEntry(sessionId);
  entry.count += 1;
  entry.lastStaleBytes = Math.max(0, Number(staleBytes || 0) || 0);
  if (entry.count > CACHE_BEHIND_LIVELOCK_LIMIT) {
    entry.cooledUntil = Date.now() + CACHE_BEHIND_LIVELOCK_NEGATIVE_CACHE_MS;
    if (!entry.logged) {
      entry.logged = true;
      console.warn(`[conversation-import] livelock suspect sid=${String(sessionId).slice(0, 8)} staleBytes=${entry.lastStaleBytes}`);
    }
  }
}

// The per-file loop below
// used to check no yield hook at all, even though the drain phase right after it checks two
// (_drainImportLanes, api-prompts.js ~3419) — a corpus of thousands of files each paying an
// `await fsp.stat` (possibly over Dropbox/network FS) plus a synchronous SQLite point-query
// could block the db-owner worker's single event loop for minutes with no way out. `opts` is
// optional and defaults to "no bound" so every existing 2-arg caller (tests included) is
// unaffected; only `_ensureConversationDiscovery` passes a real budget.
async function _conversationImportCandidates(allFiles, lastScanAt, opts = {}) {
  const { conversations, linkedAgentIds, enrolledLocators } = _conversationImportIndexRows();
  const candidates = [];
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : 0;
  const deadline = budgetMs > 0 ? now() + budgetMs : Infinity;
  const shouldYieldToUrgent = typeof opts.shouldYieldToUrgent === 'function' ? opts.shouldYieldToUrgent : null;
  const shouldYieldToPending = typeof opts.shouldYieldToPending === 'function' ? opts.shouldYieldToPending : null;
  const shouldCancel = typeof opts.shouldCancel === 'function' ? opts.shouldCancel : null;
  let processedCount = 0;
  let incomplete = false;
  let stopReason = '';

  for (const { filePath, projectPath, projectEntry, sessionId: listedSessionId } of allFiles) {
    // Bound checks run BEFORE touching this file, so a break here means `processedCount`
    // files (the prefix already iterated) were fully considered and everything from
    // `allFiles[processedCount]` onward is untouched — the caller resumes exactly there.
    if (shouldCancel && shouldCancel()) { incomplete = true; stopReason = 'cancelled'; break; }
    if (now() >= deadline) { incomplete = true; stopReason = 'budget'; break; }
    if ((shouldYieldToUrgent && shouldYieldToUrgent()) || (shouldYieldToPending && shouldYieldToPending())) {
      incomplete = true; stopReason = 'pending interactive request'; break;
    }
    processedCount++;
    // Enrolled locators belong exclusively to the source registry. Check this before stat so a
    // missing or temporarily unreadable enrolled member cannot also enter the discovery lane.
    if (CONVERSATION_SOURCE_DEBT_ENABLED && enrolledLocators.has(path.resolve(filePath))) continue;
    try {
      const stat = await transcriptSource.statTranscriptOrThrow(claudeDesktopSessions.sourcePathForStat(filePath));
      if (!stat.isFile()) continue;
      // Once a physical source is enrolled, the source registry HWM and durable
      // debt queue are the only freshness authority. This corpus pass remains a
      // low-frequency discovery mechanism for sources that do not exist in the
      // registry yet; agent_sessions.file_size is display metadata only.
      const sessionId = listedSessionId || path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');
      // Desktop sessions re-candidate forever via `linkedMissingCache`: importSessionFile
      // returns false for an empty desktop session (no messages), so no row import
      // row is ever written, so `!existing` stays true and the session is re-selected every
      // import tick. Skip dead/empty desktop sessions here — there is nothing to import, and a
      // healthy one (messages present) writes a cache row and stops matching this guard.
      if (claudeDesktopSessions.isVirtualSessionPath(filePath)
          && (claudeDesktopSessions.getMessages(sessionId) || []).length === 0) {
        continue;
      }
      const orphanBakSkip = _orphanBakSkipReason(filePath, stat, sessionId);
      if (orphanBakSkip) continue;
      if (_maybeSkipArchivedTranscript(filePath, stat, sessionId, projectEntry)) continue;
      const existing = conversations.get(sessionId);
      const { effectiveSize, hasCompactSibling } = await _conversationImportEffectiveSize(filePath, stat);
      const v2CommittedSize = committedBytesForCandidate(db.getDb(), { provider: existing?.provider, agentSessionId: sessionId, filePath, hasCompactSibling }), existingSize = v2CommittedSize === null ? Number(existing?.file_size || 0) : v2CommittedSize; // file_size is display metadata (the watcher advances it to EOF before a delta import); committed v2 cursor bytes answer "still pending?" once evidence exists, null keeps the display size
      // This cold-scan discovery lane is the ONE candidate source that
      // is NOT gated by _drainConversationSourceDebt's giant-defer rules — it only runs for files
      // `enrolledLocators` hasn't claimed yet (line above), i.e. a session never imported before, or
      // a legacy pre-registry cache row. A first-sight giant file (or a giant legacy row still
      // cache-behind) would otherwise import cold here every discovery tick with no size/idle gate
      // at all (the only other check, _maybeSkipArchivedTranscript, needs GIANT_ARCHIVE_BYTES/30d —
      // far too large/stale to catch this). Apply the SAME rules the registry debt path uses so this
      // lane can't reproduce the re-crawl shape for not-yet-enrolled sources; a targeted
      // session-open import still ingests it fully (importConversationSources' 'high' priority never
      // calls this discovery lane at all).
      const remainingBacklogBytes = Math.max(0, effectiveSize - existingSize);
      if (remainingBacklogBytes > 0) {
        const idleForDefer = Math.max(0, Date.now() - Number(stat.mtimeMs || 0));
        const activeForDefer = idleForDefer < _backgroundTranscriptIdleMs();
        const hardCeilingHit = giantSessionLifecycle.shouldHardDeferBackgroundIngest({
          remainingBytes: remainingBacklogBytes,
          thresholdBytes: _backgroundTranscriptHardDeferBytes(),
        });
        const idleDeferHit = !hardCeilingHit && giantSessionLifecycle.shouldDeferBackgroundIngest({
          remainingBytes: remainingBacklogBytes,
          active: activeForDefer,
          thresholdBytes: _backgroundTranscriptMaxBacklogBytes(),
        });
        const idleTailFirstAdmission = CONVERSATION_IMPORT_IDLE_GIANT_DRAIN && !activeForDefer;
        if ((hardCeilingHit || idleDeferHit) && !idleTailFirstAdmission) {
          if (_shouldLogDeferredBackground(filePath)) {
            console.log(
              `[conversation-import] deferring cold-scan candidate file=${path.basename(filePath)} `
              + `rule=${hardCeilingHit ? 'hard-ceiling' : 'idle'} `
              + `remaining=${Math.round(remainingBacklogBytes / (1024 * 1024))}MB (open the session to ingest)`
            );
          }
          continue;
        }
      }
      const isCodexRollout = projectEntry === 'codex' || String(filePath || '').includes(`${path.sep}.codex${path.sep}sessions${path.sep}`);
      const isMemdaTranscript = familyEquals(projectEntry, memdaTranscript.MEMDA_PROJECT_ENTRY);
      const changedSinceScan = stat.mtimeMs > lastScanAt;
      const cacheBehind = !!existing && effectiveSize > existingSize;
      if (cacheBehind && _cacheBehindLivelockCooled(sessionId)) continue;
      const cacheShrankAfterChange = !!existing && effectiveSize < existingSize && changedSinceScan;
      const linkedMissingCache = linkedAgentIds.has(sessionId) && !existing;
      const missingModel = !!existing && !existing.model_provider;
      const staleParser = !!existing && (
        (isCodexRollout && Number(existing.import_parser_version || 0) < CODEX_CONVERSATION_IMPORT_PARSER_VERSION) ||
        (isMemdaTranscript && Number(existing.import_parser_version || 0) < MEMDA_SESSION_CACHE_PARSER_VERSION)
      );
      const changedColdFile = changedSinceScan && !existing;

      if (
        !changedColdFile &&
        !cacheBehind &&
        !cacheShrankAfterChange &&
        !linkedMissingCache &&
        !missingModel &&
        !staleParser
      ) {
        continue;
      }

      // Debounce small-growth re-imports of a hot session (see CONVERSATION_IMPORT_MIN_INTERVAL_MS).
      // Only when cacheBehind is the SOLE trigger — every other reason is urgent and imports now.
      const _urgent = changedColdFile || cacheShrankAfterChange || linkedMissingCache || missingModel || staleParser;
      if (!_urgent && cacheBehind && CONVERSATION_IMPORT_MIN_INTERVAL_MS > 0) {
        const lastAt = _lastConversationImportAt.get(sessionId) || 0;
        const sinceLast = Date.now() - lastAt;
        const grewBytes = Math.max(0, effectiveSize - existingSize);
        // Near-real-time floor for the cheap append path; long floor right after a full rebuild.
        const floorMs = _conversationImportFloorMs({
          eventDriven: CONVERSATION_IMPORT_EVENT_DRIVEN,
          baseFloorMs: CONVERSATION_IMPORT_MIN_INTERVAL_MS,
          eventFloorMs: CONVERSATION_IMPORT_EVENT_DRIVEN_MIN_INTERVAL_MS,
          lastRebuildAt: _lastConversationFullRebuildAt.get(sessionId) || 0,
          now: Date.now(),
        });
        if (lastAt > 0 && sinceLast < floorMs && grewBytes < CONVERSATION_IMPORT_FORCE_BYTES) {
          continue; // imported very recently and only a little new data — let appends coalesce
        }
      }

      let priority = 6;
      let reason = 'missing_model';
      if (cacheBehind) { priority = 0; reason = 'cache_behind'; }
      else if (staleParser) { priority = 1; reason = 'stale_parser'; }
      else if (linkedMissingCache) { priority = 2; reason = 'linked_missing_cache'; }
      else if (cacheShrankAfterChange) { priority = 3; reason = 'cache_shrank_after_change'; }
      else if (hasCompactSibling && changedColdFile) { priority = 4; reason = 'compact_pair_cold_file'; }
      else if (changedColdFile) { priority = 5; reason = 'changed_cold_file'; }
      else if (missingModel) { priority = 6; reason = 'missing_model'; }

      candidates.push({
        filePath,
        projectPath,
        projectEntry,
        sessionId,
        mtimeMs: stat.mtimeMs,
        staleBytes: Math.max(0, effectiveSize - existingSize),
        priority,
        reason,
      });
    } catch (e) {
      candidates.push({
        filePath,
        projectPath,
        projectEntry,
        sessionId: listedSessionId || path.basename(filePath).replace(/\.jsonl(\.bak)?$/, ''),
        error: e,
        priority: 9,
        reason: 'stat_error',
        mtimeMs: 0,
        staleBytes: 0,
      });
    }
  }

  candidates.sort((a, b) => (
    a.priority - b.priority ||
    b.mtimeMs - a.mtimeMs ||
    b.staleBytes - a.staleBytes ||
    String(a.filePath).localeCompare(String(b.filePath))
  ));
  // Non-enumerable so `.length`/`.find`/`.some`/spread on the returned array (every existing
  // caller's contract) are unaffected — only the bounded discovery driver reads these.
  Object.defineProperty(candidates, 'processedCount', { value: processedCount, enumerable: false });
  Object.defineProperty(candidates, 'incomplete', { value: incomplete, enumerable: false });
  Object.defineProperty(candidates, 'stopReason', { value: stopReason, enumerable: false });
  return candidates;
}

function _backgroundTranscriptImportMaxBytes() {
  const raw = Number(process.env.CTM_BACKGROUND_TRANSCRIPT_IMPORT_MAX_BYTES || BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES);
  return Math.max(256 * 1024, Number.isFinite(raw) ? raw : BACKGROUND_TRANSCRIPT_IMPORT_DEFAULT_BYTES);
}

function _candidateAttribution({ filePath, sessionId, reason, priority, staleBytes, durationMs }) {
  return {
    file: path.basename(String(filePath || '')).slice(0, 80),
    sessionId: String(sessionId || '').slice(0, 8),
    reason: String(reason || ''),
    priority: Number(priority || 0),
    staleBytes: Number(staleBytes || 0),
    durationMs: Number(durationMs || 0),
  };
}

// OBSERVE-ONLY Codex prompt-provenance telemetry (step 1 of the Codex prompt-provenance spec).
// Accumulates the per-import audit summary the Codex parser returns (composer coverage + kept prompts
// that still look injected) so the eventual provenance flip is gated on real-corpus data, and new
// injected-context leak shapes surface as a METRIC instead of waiting for someone to spot them in the
// UI. Cumulative since boot; read via getCodexPromptAuditStats(). No behavior change.
const _codexPromptAuditStats = {
  imports: 0, keptUserPrompts: 0, composerCovered: 0, injectedLookingKept: 0,
  sessionsWithUncovered: 0, sessionsWithInjectedLooking: 0,
};
function getCodexPromptAuditStats() {
  const s = _codexPromptAuditStats;
  const coverage = s.keptUserPrompts > 0 ? s.composerCovered / s.keptUserPrompts : null;
  return { ...s, composerCoverage: coverage };
}
let _lastCodexAuditLogAt = 0;
function _recordCodexPromptAudit(sessionId, audit) {
  if (!audit) return;
  const kept = Number(audit.keptUserPrompts) || 0;
  const covered = Number(audit.composerCovered) || 0;
  const injected = Number(audit.injectedLookingKept) || 0;
  if (kept === 0 && injected === 0) return; // tail had no user prompts (incremental import) — skip noise
  const s = _codexPromptAuditStats;
  s.imports += 1; s.keptUserPrompts += kept; s.composerCovered += covered; s.injectedLookingKept += injected;
  if (kept > covered) s.sessionsWithUncovered += 1;
  if (injected > 0) s.sessionsWithInjectedLooking += 1;
  // Throttled, gated log: always on for a leaked-looking prompt (the actionable signal); otherwise
  // at most once/30s. CTM_CODEX_PROMPT_AUDIT=0 silences entirely.
  if (process.env.CTM_CODEX_PROMPT_AUDIT === '0') return;
  const now = Date.now();
  if (injected > 0 || now - _lastCodexAuditLogAt > 30000) {
    _lastCodexAuditLogAt = now;
    const cov = kept > 0 ? (100 * covered / kept).toFixed(0) + '%' : 'n/a';
    console.log(`[codex-prompt-audit] sid=${String(sessionId || '').slice(0, 8)} kept=${kept} composerCovered=${covered} (${cov}) injectedLooking=${injected}`);
  }
}

function _upsertConversationImportMetadataOnly(parsed, filePath, projectPath, projectEntry, opts = {}) {
  const sessionId = String(parsed?.sessionId || '').trim();
  if (!sessionId) return false;
  const existing = db.getSessionRowConversation(sessionId);
  let owner = null;
  try {
    // agent_sessions is a core table — flip-aware handle (post-flip it lives in core.db).
    owner = db.getDomainDb('core').prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(sessionId);
  } catch { /* expected: core-domain lookup failure leaves owner null; ctmId below falls back to sessionId itself */ }
  const ctmId = owner?.ctm_session_id || sessionId;
  const agent = String(parsed?.agent || '').trim() || (projectEntry === 'codex' ? 'codex' : 'claude');
  const modelProvider = parsed?.modelProvider
    || existing?.model_provider
    || (agent === 'codex' ? 'openai' : CLAUDE_MODEL_PROVIDER);
  const fileSize = Math.max(0, Number(opts.fileSize ?? parsed?.fileSize ?? 0) || 0);
  const metadataWrite = db.upsertSession(ctmId, {
    agentSessionId: sessionId,
    provider: agent,
    modelProvider,
    projectEntry: parsed?.projectEntry || projectEntry || '',
    projectPath: parsed?.cwd || parsed?.project || projectPath || '',
    cwd: parsed?.cwd || parsed?.project || projectPath || '',
    title: parsed?.title || existing?.title || '',
    jsonlPath: filePath || parsed?.jsonlPath || '',
    fileSize,
    compactBakSize: Math.max(0, Number(opts.compactBakSize || 0) || 0),
    importParserVersion: Number(opts.parserVersion || DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION),
    modifiedAt: parsed?.modifiedAt || '',
    firstMessage: parsed?.firstMessage || existing?.first_message || '',
    lastUserContent: parsed?.lastUserContent || existing?.last_user_content || '',
    firstAssistantText: parsed?.firstAssistantText || existing?.first_assistant_text || '',
    renameName: parsed?.renameName || existing?.rename_name || '',
    createdAt: parsed?.timestamp || '',
    model: parsed?.modelId || parsed?.model || existing?.model_id || '',
    gitBranch: parsed?.gitBranch || existing?.git_branch || '',
    slug: parsed?.slug || '',
    userMsgCount: parsed?.userMsgCount || existing?.user_msg_count || 0,
    hostname: parsed?.hostname || os.hostname(),
  }, owner?.ctm_session_id && owner.ctm_session_id !== sessionId ? { allowReclaim: true } : undefined);
  Promise.resolve(metadataWrite).catch(() => {});
  if (process.env.CTM_COOP_LOG === '1') {
    const fileMB = (fileSize / (1024 * 1024)).toFixed(1);
    console.log(`[coop-import] sid=${sessionId.slice(0, 8)} msgs=0 fileMB=${fileMB} path=overcap trigger=metadata reason=${opts.reason || 'metadata-only'}`);
  }
  return true;
}

async function _importCodexSessionFile(parsed, filePath, options = {}) {
  const sourceId = String(parsed?.sessionId || '').trim();
  const committed = options.transcriptIngest;
  if (!sourceId || !committed || committed.refused || committed.error) return false;

  const ownerId = String(committed.ctmSessionId || committed.rowCursorDelta?.ctmSessionId || sourceId).trim();
  const existing = db.getSessionRowMetadata(ownerId)
    || (ownerId !== sourceId ? db.getSessionRowMetadata(sourceId) : null);
  const parserVersion = CODEX_CONVERSATION_IMPORT_PARSER_VERSION;
  const delta = committed.rowCursorDelta || {};
  const insertedRows = Math.max(0, Number(committed.sessionRowsInserted || delta.insertedRows || 0));
  const bytesRead = Math.max(0, Number(committed.bytesRead || 0));
  const parserStale = !!existing && Number(existing.import_parser_version || 0) < parserVersion;
  if (!insertedRows && !bytesRead && !parserStale && existing?.model_provider) return false;
  const renderableChanged = insertedRows > 0;

  const firstUser = String(delta.firstInsertedUserText || existing?.first_message || parsed.firstMessage || '');
  const lastUser = String(delta.lastInsertedUserText || existing?.last_user_content || parsed.lastUserContent || firstUser);
  const firstAssistant = String(delta.firstInsertedAssistantText || existing?.first_assistant_text || parsed.firstAssistantText || '');
  const title = String(parsed.title || existing?.title || firstUser.split('\n')[0] || '')
    .replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim().slice(0, 80);
  const projectPath = parsed.project || parsed.cwd || existing?.project_path || '';
  const model = parsed.modelId || parsed.model || existing?.model_id || '';
  const modelProvider = parsed.modelProvider || existing?.model_provider || 'openai';
  const committedOffset = Math.max(0, Number(committed.offset || existing?.file_size || 0));
  const userMsgCount = Math.max(0,
    Number(existing?.user_msg_count || 0) + Number(delta.insertedUserRows || 0));
  const threadSource = String(parsed.threadSource || parsed.thread_source || '').trim().toLowerCase();
  const parentAgentSessionId = String(parsed.parentAgentSessionId || parsed.parent_agent_session_id || '').trim();

  const metadata = {
    provider: 'codex',
    modelProvider,
    providerResumeId: sourceId,
    cwd: projectPath,
    projectPath,
    title,
    jsonlPath: filePath,
    fileSize: committedOffset,
    modifiedAt: delta.maxInsertedTimestamp || parsed.modifiedAt || '',
    model,
    gitBranch: parsed.gitBranch || existing?.git_branch || '',
    hostname: parsed.hostname,
    userMsgCount,
    firstMessage: firstUser.slice(0, 500),
    lastUserContent: lastUser.slice(0, 500),
    firstAssistantText: firstAssistant.slice(0, 500),
    importParserVersion: parserVersion,
  };

  if (threadSource === 'subagent' && parentAgentSessionId) {
    await db.upsertAgentSessionIdentity(sourceId, {
      ...metadata,
      threadSource,
      parentAgentSessionId,
      agentNickname: parsed.agentNickname || '',
      agentRole: parsed.agentRole || '',
    });
    return renderableChanged;
  }
  await db.upsertSession(ownerId, {
    ...metadata,
    agentSessionId: sourceId,
  }, ownerId !== sourceId ? { allowReclaim: true } : undefined);

  try {
    try { _recordCodexPromptAudit(sourceId, committed.audit); } catch {}
  } catch (e) {
    console.error(`[auto-import] Codex session index update failed for ${sourceId.slice(0, 8)}: ${e.message}`);
  }

  return renderableChanged;
}

// Zero-yield backoff: a file whose slices keep consuming bytes without inserting any rows
// (a runaway multi-GB rollout full of dedup/non-message lines) cools down exponentially
// instead of claiming the write lock every tick. Productive slices reset it. Disable via
// CTM_TRANSCRIPT_INGEST_COOLDOWN_MS=0; see lib/ingest-cooldown.js.
let _ingestCooldownBaseMs; srv.$step(() => { (_ingestCooldownBaseMs = Number(process.env.CTM_TRANSCRIPT_INGEST_COOLDOWN_MS ?? 15000)); }, 'const');
let _ingestCooldown; srv.$step(() => { (_ingestCooldown = _ingestCooldownBaseMs > 0
  ? createIngestCooldown({
    baseMs: _ingestCooldownBaseMs,
    maxMs: Number(process.env.CTM_TRANSCRIPT_INGEST_COOLDOWN_MAX_MS) || undefined,
  })
  : null); }, 'const');

// Per-file FAILURE backoff for the whole-conversation importer (runIncrementalConversationImport):
// a file whose importSessionFile() THROWS (e.g. a transiently unreadable file, or — historically — an
// over-cap rollout that tripped a >512MB stringify) must not be retried every scan tick. A throw earns
// an exponential cooldown; a clean import (no throw) resets it. Same module/pattern as _ingestCooldown
// above, but a SEPARATE instance — the two track different concerns on possibly the same path and must
// not cross-suppress. Disable via CTM_CONVERSATION_IMPORT_FAILURE_COOLDOWN_MS=0.
let _importFailureCooldownBaseMs; srv.$step(() => { (_importFailureCooldownBaseMs = Number(process.env.CTM_CONVERSATION_IMPORT_FAILURE_COOLDOWN_MS ?? 30000)); }, 'const');
let _importFailureCooldown; srv.$step(() => { (_importFailureCooldown = _importFailureCooldownBaseMs > 0
  ? createIngestCooldown({
    baseMs: _importFailureCooldownBaseMs,
    maxMs: Number(process.env.CTM_CONVERSATION_IMPORT_FAILURE_COOLDOWN_MAX_MS) || undefined,
  })
  : null); }, 'const');
let MEMDA_DELTA_PROJECTION_ENABLED; srv.$step(() => { (MEMDA_DELTA_PROJECTION_ENABLED = process.env.CTM_MEMDA_DELTA_PROJECTION !== '0'); }, 'const');
// Map import outcomes onto the cooldown module's {inserted,bytesRead} contract: a throw is a strike
// (bytesRead>0, inserted=0 → exponential cooldown); a clean run resets (inserted>0).
function _markImportFailure(filePath) {
  if (!_importFailureCooldown || !filePath) return null;
  return _importFailureCooldown.recordResult(filePath, { inserted: 0, bytesRead: 1 });
}
function _markImportSuccess(filePath) {
  if (!_importFailureCooldown || !filePath) return;
  _importFailureCooldown.recordResult(filePath, { inserted: 1 });
}

async function _ingestTranscriptStoreForParsedFile(filePath, parsed, options = {}) {
  const importStartedAt = Date.now();
  // Claude Desktop sessions use a virtual path (`…#ctm-claude-desktop=<uuid>`) that is never a
  // real file on disk — a transcript ingest would always throw ENOENT on it. Their
  // transcript data lives in the Desktop cache (read via getMessages), not the JSONL transcript
  // store, so this ingest can only ever fail for them. Skipping removes a guaranteed-failing
  // synchronous statSync that was firing ~97×/sec in a hot loop on dead desktop sessions.
  if (claudeDesktopSessions.isVirtualSessionPath(filePath)) return null;
  const sourceVersion = {
    size: Number(parsed?.fileSize || 0),
    modifiedAt: parsed?.modifiedAt || '',
  };
  if (_ingestCooldown && _ingestCooldown.shouldSkip(filePath, sourceVersion)) return null;
  try {
    const size = Number(parsed?.fileSize || 0);
    const agentSessionId = String(parsed?.sessionId || transcriptSourceIdFromPath(filePath) || '').trim();
    if (!agentSessionId) return null;
    const provider = normalizeTranscriptProvider(parsed?.agent || parsed?.modelProvider || '', filePath);
    const maxBytes = Math.max(256 * 1024, Number(options.transcriptMaxBytes || TRANSCRIPT_IMPORT_MAX_BYTES));
    const ingestPayload = {
      sessionId: agentSessionId,
      filePaths: [filePath],
      providerByAgentId: { [agentSessionId]: provider },
      maxFilesPerRun: 1,
      maxBytesPerFile: Math.min(size || maxBytes, maxBytes),
      ingestBudgetMs: options.transcriptIngestBudgetMs,
    };
    // Wall-clock budget (see _conversationImportSliceBudgetMs) — thread it into
    // catchUpTranscriptFiles' own catchUpBudgetMs/deadline so a background-priority import of a
    // giant cold file stops mid-file and resumes on the next tick instead of holding this call
    // open. Only set when the caller actually asked for one (importConversationSources computes
    // this from its priority); omitted, catchUpTranscriptFiles keeps its own default.
    if (Number.isFinite(Number(options.catchUpBudgetMs)) && Number(options.catchUpBudgetMs) > 0) {
      ingestPayload.catchUpBudgetMs = Number(options.catchUpBudgetMs);
    }
    if (Number.isFinite(Number(options.deadline)) && Number(options.deadline) > 0) {
      ingestPayload.deadline = Number(options.deadline);
    }
    if (typeof options.shouldCancel === 'function') {
      ingestPayload.shouldCancel = options.shouldCancel;
    }
    if (typeof options.shouldYieldToUrgent === 'function') {
      ingestPayload.shouldYieldToUrgent = options.shouldYieldToUrgent;
    }
    if (typeof options.shouldYieldToPending === 'function') {
      ingestPayload.shouldYieldToPending = options.shouldYieldToPending;
    }
    const result = await runTranscriptIngest('catchUpTranscriptFiles', ingestPayload);
    if (!result || typeof result !== 'object') return null;
    if (_ingestCooldown) {
      const cooldown = _ingestCooldown.recordResult(filePath, result, sourceVersion);
      if (cooldown.cooling && cooldown.strikes === 1) {
        console.log(
          `[auto-import] backing off ${path.basename(filePath).slice(0, 32)} — zero-yield slice ` +
          `(bytes=${result.bytesRead || 0}, inserted=0); backlog drains at low priority`
        );
      }
    }
    const fileResult = Array.isArray(result.fileResults) ? result.fileResults[0] : result;
    const metrics = fileResult?.metrics || result.metrics || {};
    const observedBytes = Number(fileResult?.fileSize || size || 0);
    const committedBefore = Number(fileResult?.committedBytesBefore || 0);
    const committedAfter = Number(fileResult?.offset || committedBefore);
    // Record committed-byte progress for this file. The run-level accumulator
    // (`options.importProgress`) is threaded by runIncrementalConversationImport, so a slice that
    // only skips an oversized Codex line (items:0) still reports progressBytes > 0 to the
    // cooperative scheduler's breach-without-progress breaker.
    if (options.importProgress) {
      options.importProgress.bytes += Math.max(0, committedAfter - committedBefore);
    }
    const warmAllowance = 64 * 1024 + Number(metrics.guardBytesRead || 0)
      + Number(metrics.prefixBytesRead || 0);
    if (!metrics.fullScanReason
        && Number(metrics.sourceBytesRead || 0) > Math.max(0, observedBytes - committedBefore) + warmAllowance) {
      console.warn(JSON.stringify({
        event: 'conversation-import-overread',
        source_id: `${provider}:${agentSessionId}`,
        provider,
        observed_bytes: observedBytes,
        committed_bytes_before: committedBefore,
        bytes_read: Number(metrics.sourceBytesRead || 0),
        bounded_allowance: warmAllowance,
      }));
    }
    if ((result.inserted || 0) > 0 || (result.bytesRead || 0) > 0 || result.partial) {
      console.log(JSON.stringify({
        event: 'conversation-import-complete',
        source_id: `${provider}:${agentSessionId}`,
        provider,
        adapter_kind: provider === 'claude' ? 'compound-log' : 'append-log',
        generation: Number(fileResult?.generation || result.generation || 0),
        member_id: path.basename(filePath),
        identity_result: metrics.fullScanReason || 'cursor-resume',
        observed_bytes: observedBytes,
        committed_bytes_before: committedBefore,
        committed_bytes_after: committedAfter,
        lag_bytes: Math.max(0, observedBytes - committedAfter),
        bytes_read: Number(metrics.sourceBytesRead || result.bytesRead || 0),
        prefix_bytes_read: Number(metrics.prefixBytesRead || 0),
        guard_bytes_read: Number(metrics.guardBytesRead || 0),
        filesystem_calls: Number(metrics.fsReadCalls || 0),
        records_parsed: Number(metrics.recordsParsed || result.parsed || 0),
        rows_committed: Number(metrics.rowsCommitted || result.sessionRowsBackfilled || 0),
        mutations_attempted: Number(metrics.rowsCommitted || result.sessionRowsBackfilled || 0),
        sql_statements: Number(metrics.sqlStatements || 0),
        queue_wait_ms: Math.max(0, Number(options.queueWaitMs || 0)),
        transaction_hold_ms: Number(metrics.maxTransactionHoldMs || 0),
        db_wait_ms: Number.isFinite(Number(metrics.dbWaitMs)) ? Number(metrics.dbWaitMs) : null,
        stat_ms: Number(metrics.statMs || 0),
        read_ms: Number(metrics.readMs || 0),
        parse_ms: Number(metrics.parseMs || 0),
        publish_ms: null,
        total_ms: Math.max(Number(metrics.totalMs || 0), Date.now() - importStartedAt),
        continuation: !!result.partial,
        full_scan_reason: String(metrics.fullScanReason || ''),
      }));
    }
    return result;
  } catch (e) {
    console.error(`[auto-import] transcript-store ingest failed for ${path.basename(filePath).slice(0, 32)}: ${e.message}`);
    return null;
  }
}

function _unavailableMemdaMigrationResult({
  reason,
  errorCode,
  observationErrorCode = '',
  permanent = false,
}) {
  const disposition = permanent
    ? MIGRATION_DISPOSITIONS.failedPermanent
    : MIGRATION_DISPOSITIONS.waitForSourceChange;
  return {
    changed: false,
    partial: true,
    hasMore: true,
    action: permanent ? 'failed_permanent' : 'wait_for_source_change',
    reason,
    disposition,
    deferred: !permanent,
    retryAtMs: null,
    errorCode,
    observedSize: 0,
    observedMtimeMs: 0,
    observationErrorCode,
  };
}

async function _importMemdaSessionFile(parsed, filePath, options = {}) {
  const startedAt = Date.now();
  const sessionId = String(parsed?.sessionId || '').trim();
  const logicalSessionKey = String(
    parsed?.logicalSessionKey || parsed?.chatSessionId || sessionId,
  ).trim();
  const finish = (detail) => options.returnDetails ? detail : !!detail?.changed;
  if (!sessionId) return finish(_unavailableMemdaMigrationResult({
    reason: 'missing-session-id',
    errorCode: 'missing_session_id',
    permanent: true,
  }));
  let fileStat = null;
  let fileStatError = null;
  try {
    fileStat = await transcriptSource.statTranscriptOrThrow(filePath);
  } catch (error) {
    fileStatError = error;
  }
  const observationErrorCode = normalizeSourceObservationErrorCode(fileStatError, fileStat);
  if (observationErrorCode) return finish(_unavailableMemdaMigrationResult({
    reason: 'missing-file',
    errorCode: observationErrorCode === 'NOT_FILE' ? 'source_not_file'
      : (observationErrorCode === 'ENOENT' ? 'source_missing' : 'source_unavailable'),
    observationErrorCode,
  }));
  const sourceId = `memda:${sessionId}`; const supersededResult = await checkMemdaImportAuthorityOrSuperseded(sessionId, filePath); if (supersededResult) return finish(supersededResult);
  const existing = db.getSessionRowConversation(sessionId);
  let result;
  try {
    result = await migrateMemdaHistorySessionV2({
      db: db.getDb(),
      sessionId,
      sourceId,
      logicalSessionKey,
      filePath,
      parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
      owner: `ctm-memda-history:${process.pid}`,
      maxBytes: Math.max(256 * 1024, Number(
        options.transcriptMaxBytes || options.maxBytes || _backgroundTranscriptImportMaxBytes(),
      )),
      nowMs: Date.now(), recordDiagnostic: _memdaRecordDiagnostic,
    });
  } catch (error) {
    const rawErrorCode = String(error?.code || ''); if (rawErrorCode === 'source_path_mismatch') { _recordMemdaImportSourceSuperseded(sessionId, { reason: 'source_path_mismatch' }); return finish(_memdaSourceSupersededResult()); }
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'source_not_file'].includes(rawErrorCode)) {
      throw error;
    }
    const migrationObservationError = normalizeSourceObservationErrorCode(error);
    return finish(_unavailableMemdaMigrationResult({
      reason: 'missing-file',
      errorCode: rawErrorCode === 'source_not_file' ? 'source_not_file'
        : (migrationObservationError === 'ENOENT' ? 'source_missing' : 'source_unavailable'),
      observationErrorCode: rawErrorCode === 'source_not_file'
        ? 'NOT_FILE' : migrationObservationError,
    }));
  }
  // The session-open high-priority lane
  // (server.js's _scheduleMemdaSessionRowsCatchUp -> requestTargetedConversationImport ->
  // importConversationSources, which sets sessionOpenTailWindow: true only for priority:'high')
  // gets one tail-first admission attempt alongside the ordinary head-forward step above. This
  // never runs for background/low-priority imports — head-forward-only stays the default
  // behavior everywhere else, unchanged. A tail failure must never fail the head import: the
  // head result above already committed (or didn't) independently of anything below.
  let tailWindowResult = null;
  if (options.sessionOpenTailWindow === true && result?.state === 'active') {
    try {
      tailWindowResult = await importMemdaHistoryTailWindowV2({
        db: db.getDb(),
        sessionId,
        sourceId,
        filePath,
        owner: `ctm-memda-history:${process.pid}`,
        parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
        nowMs: Date.now(),
      });
    } catch (error) {
      // REPORT, never RETHROW: the head import above already succeeded or failed on its own
      // merits — a tail-window problem (lease contention, a mid-read source change, etc.) is
      // this pass's loss, not the head lane's.
      console.error(`[memda-tail-window] session-open tail import failed for ${sourceId.slice(0, 32)}: ${error?.message || error}`);
      tailWindowResult = { action: 'error', errorCode: String(error?.code || error?.message || 'tail_window_error') };
    }
  }
  const madeProgress = _memdaMigrationMadeProgress(result);
  if (madeProgress) {
    const cutover = getMemdaHistoryCutoverV2(db.getDb(), sessionId);
    const checkpoint = cutover?.importCheckpoint || {};
    const checkpointMeta = checkpoint?.fold?.sessionMeta || {};
    const meta = {
      cwd: checkpointMeta.cwd || parsed.cwd || parsed.project || existing?.project_path || '',
      label: checkpointMeta.label || parsed.title || existing?.title || '',
      modelId: checkpointMeta.modelId || parsed.modelId || existing?.model_id || '',
      modelProvider: checkpointMeta.modelProvider
        || parsed.modelProvider || existing?.model_provider || '',
    };
    await db.projectSessionMetadata({
      session_id: sessionId,
      project_path: meta.cwd,
      title: meta.label,
      first_message: existing?.first_message || '',
      last_user_content: existing?.last_user_content || '',
      first_assistant_text: existing?.first_assistant_text || '',
      user_msg_count: Math.max(0, Number(checkpoint.promptCount || existing?.user_msg_count || 0)),
      file_size: Math.max(0, Number(result.byteOffset || 0)),
      modified_at: fileStat.mtime instanceof Date ? fileStat.mtime.toISOString() : '',
      model_provider: meta.modelProvider,
      model_id: meta.modelId,
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
      hostname: parsed.hostname,
    });
  } else {
    // A byte-complete noop skipped madeProgress, so staleParser never cleared.
    const noopPayload = noopMetadataUpdatePayload({ sessionId, existing, result, fileStat, parsed });
    if (noopPayload) await db.projectSessionMetadata(noopPayload);
  }
  const logNowMs = Date.now();
  if (_shouldLogMemdaMigrationStep(sessionId, result, logNowMs)) {
    console.log(JSON.stringify({
      event: 'memda-history-v2-migration-step',
      session_id: sessionId,
      source_id: sourceId,
      state: result.state,
      generation: result.generation,
      action: result.action,
      disposition: resolveMigrationDisposition(result),
      byte_offset: result.byteOffset,
      source_size: result.sourceSize,
      has_more: result.hasMore === true,
      retry_at_ms: Number.isSafeInteger(result.retryAtMs) ? result.retryAtMs : null, error_code: result.errorCode || '',
      source_path_digest: result.sourcePath ? require('crypto').createHash('sha256').update(String(result.sourcePath)).digest('hex').slice(0, 16) : '', // digest, not the raw path
      total_ms: logNowMs - startedAt,
    }));
  }
  const disposition = resolveMigrationDisposition(result);
  const tailWindowChanged = tailWindowResult?.action === 'tail-append';
  const changed = ['append', 'stage', 'activate'].includes(String(result?.action || '')) || tailWindowChanged;
  return finish({
    changed,
    partial: result.hasMore === true,
    hasMore: result.hasMore === true,
    bytesRead: Math.max(0, Number(result.bytesRead || 0)),
    state: result.state,
    generation: result.generation,
    action: result.action,
    reason: result.action,
    disposition,
    deferred: disposition === MIGRATION_DISPOSITIONS.retryAt
      || disposition === MIGRATION_DISPOSITIONS.waitForSourceChange,
    retryAtMs: disposition === MIGRATION_DISPOSITIONS.retryAt
      && Number.isSafeInteger(result.retryAtMs) ? result.retryAtMs : null,
    errorCode: String(result.errorCode || ''), tailWindow: tailWindowResult,
    ...(typeof result.sourceFingerprint === 'string' && result.sourceFingerprint ? { sourceFingerprint: result.sourceFingerprint, parserVersion: Number(result.parserVersion || 0) } : {}),
  });
}
// @a4-epilogue-begin
srv.$provide({
  get handleDeletePermRule() { return handleDeletePermRule; },
  get handleListPermLog() { return handleListPermLog; },
  get setConversationsListOffThread() { return setConversationsListOffThread; },
  get handleListConversations() { return handleListConversations; },
  get getAllSessionFilesAsync() { return getAllSessionFilesAsync; },
  get parseSessionFile() { return parseSessionFile; },
  get localCodexRolloutMetadataBatch() { return localCodexRolloutMetadataBatch; },
  get discoveryCursorKey() { return discoveryCursorKey; }, get mapLimit() { return mapLimit; },
  get memdaTranscript() { return memdaTranscript; }, get familyEquals() { return familyEquals; },
  get fsp() { return fsp; }, get transcriptSource() { return transcriptSource; },
  get DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION() { return DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION; },
  get CLAUDE_MODEL_PROVIDER() { return CLAUDE_MODEL_PROVIDER; },
  get _conversationSignalsFromMessages() { return _conversationSignalsFromMessages; },
  get _importCompactPair() { return _importCompactPair; },
  get _markTranscriptSourceStatus() { return _markTranscriptSourceStatus; },
  get _noteCacheBehindImportResult() { return _noteCacheBehindImportResult; },
  get _conversationImportCandidates() { return _conversationImportCandidates; },
  get _backgroundTranscriptImportMaxBytes() { return _backgroundTranscriptImportMaxBytes; },
  get _candidateAttribution() { return _candidateAttribution; },
  get getCodexPromptAuditStats() { return getCodexPromptAuditStats; },
  get _upsertConversationImportMetadataOnly() { return _upsertConversationImportMetadataOnly; },
  get _importCodexSessionFile() { return _importCodexSessionFile; },
  get _importFailureCooldown() { return _importFailureCooldown; },
  get MEMDA_DELTA_PROJECTION_ENABLED() { return MEMDA_DELTA_PROJECTION_ENABLED; },
  get _markImportFailure() { return _markImportFailure; },
  get _markImportSuccess() { return _markImportSuccess; },
  get _ingestTranscriptStoreForParsedFile() { return _ingestTranscriptStoreForParsedFile; },
  get _unavailableMemdaMigrationResult() { return _unavailableMemdaMigrationResult; },
  get _importMemdaSessionFile() { return _importMemdaSessionFile; },
}, 'ffffcccccccccccffffffffffccfffff');
}; // @a4-epilogue-end
