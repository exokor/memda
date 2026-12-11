const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const notifyConversation = require('./09-notify-conversation');
const scheduleRecent = require('./17-schedule-recent');
const apiSession = require('./20-api-session');
const crypto = require('crypto');
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const _HISTORY_WINDOW_CACHE_TTL_MS = 30000;
const PROMPT_VERSION_SUMMARY_MAX = 400;
const _PROMPT_SOURCE_IDS_CACHE_MAX = 400;
const PROMPT_PREVIEW_CACHE_MAX = 200;



function _historyWindowCacheKey(sessionId, beforeMessageOffset, lineBudget, cols) {
  return `${sessionId}\0${beforeMessageOffset}\0${lineBudget}\0${cols}`;
}

// Painted rows by index, answered by the session host (lib/api/painted-rows.js); never the read pool.
async function apiSessionPaintedRows(req, res, url, encodedSessionId) {
  void req;
  await S.servePaintedRows(res, url, encodedSessionId, { read: S._readPaintedRows, sessionIdRe: SESSION_ID_RE });
} // v3 retired (client gone); 410, log 1/min/process
async function apiSessionHistoryWindow(req, res, url, encodedSessionId) {
  let sessionId = '';
  try { sessionId = decodeURIComponent(encodedSessionId || ''); } catch {}
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid session id' })); return;
  }
  const historyVersion = url.searchParams.get('version');
  if (historyVersion === '3') {
    const now = Date.now();
    if (now - S._historyV3RetiredLogAt >= 60000) { S._historyV3RetiredLogAt = now; console.log('[history-v3] retired'); }
    res.writeHead(410, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'history_window_v3_retired' })); return;
  }
  if (historyVersion === '2') {
    const session = S.sessions.get(sessionId);
    const options = { req, res, url, sessionId, defaultCols: Number(session?._ptyCols) || 120, dbPath: S.dbModule.getDbPath(), runReadPoolOp: runCtm._runReadPoolOp, askPaintedAfter: S._askPaintedAfter, timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic };
    await S.transcriptHistoryApi.serveTranscriptHistoryV2({ ...options, provider: session ? S.codexRolloutHistory._transcriptHistoryProvider(session) : '', cursorSecret: S._TRANSCRIPT_HISTORY_CURSOR_SECRET, cliVersion: session?._codexCliVersion || '' });
    return;
  }
  void req;
  // Same auth posture as apiSessionScrollbackArchive: no invented per-session ownership
  // check here -- the outer request pipeline gates auth uniformly.
  const session = S.sessions.get(sessionId);
  const agentType = session ? S.codexRolloutHistory._transcriptHistoryProvider(session) : null;
  const rowBase = agentType ? S.codexRolloutHistory._codexRowHistoryBase(session, sessionId) : null;
  if (!agentType || !rowBase?.id) {
    // Refusal over stitching: this session has no transcript row source to page --
    // refuse honestly (matches the scrollback archive's 503-on-unavailable posture) rather
    // than guess or fall back to a different projection.
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ ok: false, error: 'history_window_unavailable' }));
    return;
  }

  const beforeMessageOffset = Math.max(0, parseInt(url.searchParams.get('beforeMessageOffset') || '0', 10) || 0);
  const requestedLineBudget = parseInt(url.searchParams.get('lineBudget') || '1000', 10);
  const lineBudget = Math.min(2000, Math.max(100, Number.isFinite(requestedLineBudget) ? requestedLineBudget : 1000));
  // Render at the SAME cols the live activation render uses for this session
  // (_projectTerminalActivationRowHistory's request.grid.cols, sourced from session._ptyCols)
  // -- a window rendered at a different width would reflow differently from the client's
  // live pane and the seam between "live tail" and "older window" would misalign.
  const cols = Math.max(1, Number(session._ptyCols) || 120);

  // beforeMessageOffset is newest-relative, so a cached window for an ACTIVE session
  // drifts wrong as soon as a message is appended -- the TTL below (not an invalidation hook
  // on every append path) is what bounds that staleness; see the cache's own doc comment.
  const cacheKey = _historyWindowCacheKey(sessionId, beforeMessageOffset, lineBudget, cols);
  const cached = S._historyWindowCache.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.createdAt <= _HISTORY_WINDOW_CACHE_TTL_MS) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(cached.payload));
      return;
    }
    // Expired: evict through the budget's own removal path so its byte accounting and this
    // Map stay in sync (mirrors _historyWindowBudget's onEvict wiring above).
    S._historyWindowBudget.remove(cacheKey, 'ttl-expired');
  }

  try {
    const result = await runCtm._runReadPoolOp('renderRolloutHistoryWindow', {
      dbPath: S.dbModule.getDbPath(),
      rowSourceId: rowBase.id,
      agentType,
      cols,
      cliVersion: session._codexCliVersion || '',
      historyLineCap: lineBudget,
      historyRenderFidelity: true,
      seedMsgs: 0,
      minSeedMessages: S.CODEX_ROLLOUT_HISTORY_TAIL_SEED_MSGS,
      messageLimit: S.CODEX_ROLLOUT_HISTORY_TAIL_MAX_MSGS,
      rowBaseCount: rowBase.count || 0,
      fromMessageOffset: beforeMessageOffset,
    }, {
      requestClass: 'interactive',
      timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
      telemetryReason: 'rollout-history-window',
    });

    const payload = (!result || result.empty || !result.ansi)
      ? {
        ok: true,
        rows: [],
        fromMessageOffset: beforeMessageOffset,
        toMessageOffset: beforeMessageOffset,
        totalMessages: rowBase.count || 0,
        renderMs: Number(result?.workerRenderMs) || 0,
      }
      : {
        ok: true,
        rows: S.orderedAnsiRows(result.ansi),
        fromMessageOffset: Number(result.fromMessageOffset) || beforeMessageOffset,
        toMessageOffset: Number(result.toMessageOffset) || beforeMessageOffset,
        totalMessages: Number(result.totalMessages) || (rowBase.count || 0),
        renderMs: Number(result.workerRenderMs) || 0,
      };

    if (S._historyWindowBudget.admit(cacheKey, Buffer.byteLength(JSON.stringify(payload), 'utf8'))) {
      // createdAt drives the TTL check on the read path above; not part of the wire
      // response (payload alone is what res.end below and the cache-hit path serve).
      S._historyWindowCache.set(cacheKey, { payload, createdAt: Date.now() });
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  } catch (error) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ ok: false, error: error?.message || 'history_window_unavailable' }));
  }
}

// The exact twin of lib/session-messages-page.js isTurnStart —
// Review/Conversation parity means these two predicates must never diverge.
function _isSessionMessagesTurnStart(message) {
  if (!message) return false;
  const kind = String(message.kind || '').trim();
  const provenance = String(message.provenance || message?.metadata?.provenance || '');
  // Mirrors lib/session-messages-page.isTurnStart: only a DURABLE kind is the
  // store's verdict; a legacy render class ('conversation') or a kindless
  // live-tail event is decided by role plus the stamped provenance.
  if (S.DURABLE_KINDS.has(kind)) return kind === 'user_prompt' && provenance === 'human';
  return String(message.role || '').trim() === 'user' && provenance === 'human';
}
function _noteMemdaHistoryReadMiss(error) {
  const queueFullKind = S.readPoolQueueFullKind(error);
  if (queueFullKind) {
    S._memdaHistoryReadMissCounters.queueFull[queueFullKind] += 1;
    return;
  }
  const reason = S.classifyReadPoolMiss(error);
  if (reason === 'breaker_open') S._memdaHistoryReadMissCounters.breakerOpen += 1;
  else if (reason === 'pool_timeout') S._memdaHistoryReadMissCounters.timeout += 1;
  else S._memdaHistoryReadMissCounters.unavailable += 1;
}
function _historyBreakerSnapshot() {
  return Object.fromEntries(Object.entries(S._historyBreakerRegistry).map(([name, breaker]) => {
    const state = breaker.getState();
    return [name, { ...state, open: breaker.isOpen(Date.now()) }];
  }));
}
async function _sessionMessageRowsHwmOffThread(
  rowSourceId,
  ctmSessionId = rowSourceId,
  { preferRichProjection = false, breaker = null } = {},
) {
  const id = String(rowSourceId || '').trim();
  const ownerId = String(ctmSessionId || id).trim() || id;
  const published = notifyConversation._sessionMessageRowsHwm(id);
  if (published.rowCount > 0
      && (preferRichProjection !== true
        || published.sourceAuthority === 'structured-projection')) return published;
  // This function has exactly one caller (apiSessionMessages), so an
  // optional dedicated breaker isolates the foreground HWM read from background/batch
  // read-pool callers without forking a second `_runReadPoolOp`-shaped wrapper.
  if (breaker && breaker.isOpen(Date.now())) {
    const error = new Error('Read pool circuit breaker open');
    error.code = 'CTM_READ_POOL_BREAKER_OPEN';
    throw error;
  }
  let hwm;
  try {
    hwm = await runCtm._runReadPoolOp('getSessionMessagesHwm', {
      dbPath: S.dbModule.getDbPath(),
      sessionId: id,
      ctmSessionId: ownerId,
      preferRichProjection: preferRichProjection === true,
    }, { timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS, requestClass: 'interactive' });
    if (breaker) breaker.recordSuccess();
  } catch (e) {
    if (breaker) breaker.recordFailure(Date.now());
    throw e;
  }
  const normalized = {
    rowCount: Math.max(0, Number(hwm?.rowCount || 0)),
    maxRowId: Math.max(0, Number(hwm?.maxRowId || 0)),
    maxMessageIndex: Number(hwm?.maxMessageIndex ?? -1),
    rowMaxTimestamp: String(hwm?.rowMaxTimestamp || ''),
    projectionEpoch: Math.max(0, Number(hwm?.projectionEpoch || 0)),
    sourceAuthority: String(hwm?.sourceAuthority || ''),
  };
  S.rowCursorRegistry.publish(id, { ctmSessionId: ownerId, ...normalized });
  return normalized;
}
function _responseBufferWithMetadata(result, fallback) {
  if (!result || !Buffer.isBuffer(result.__resultBuffer)) return fallback();
  result.__resultBuffer[S._RESPONSE_SETTLED] = result.__resultMetadata?.settled;
  result.__resultBuffer[S._RESPONSE_CONTRACT_STATUS] = result.__resultMetadata?.status;
  result.__resultBuffer[S._RESPONSE_CONTRACT_REASON] = result.__resultMetadata?.reason;
  result.__resultBuffer[S._RESPONSE_CONTRACT_RANGE_METRICS] = result.__resultMetadata?.rangeMetrics;
  require('../../lib/conversation-read-protocol').recordConversationProtocolFieldDrops(
    'session_message_rows', result.__resultMetadata?.protocolFieldDrops,
  );
  return result.__resultBuffer;
}
// Structural: serve the paginated bounded page from rows even when the row store is
// stale/non-dense (sessionContentRowsAvailable=false), instead of continuing to the cache/JSONL
// ladder. The bounded page (getSessionMessagesPage/TurnPage, O(limit)) is a WINDOW of the exact
// same session_message_rows the ladder loads in FULL via _loadMessagesFromCacheDetailed —
// identical content — but it runs BEFORE the ladder's full-array materialize, so it skips BOTH
// giant-array main blocks the single-hop patches only partially removed: the
// worker→main receive-decode of getSessionMessagesArray (block #1, the biggest [perf-lag] op) AND
// the main→worker postMessage re-post (block #2). Stale pages are marked catching_up + schedule the
// same catch-up the ladder would. This collapses the whole two-hop serve class for row-backed
// paginated giants into one O(limit) off-thread path. Non-paginated full serves keep the availability
// gate (they can't window; the ladder's inline tail-merge still matters).
// Both call sites of this function are inside apiSessionMessages (the
// foreground conv route), so it rides the dedicated foreground breaker unconditionally --
// no background caller exists to isolate FROM here, only TO protect from.
async function _buildSessionMessagesPageResponseFromRowsOffThread(payload) {
  if (!runCtm._getReadPoolClient()) return null;
  const requestStartedAt = S.performance.now();
  return scheduleRecent._offthreadRead({
    breaker: S._sessionMessagesForegroundBreaker,
    op: 'buildSessionMessagesPageResponseFromRows',
    timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
    requestClass: 'interactive',
    payload,
    onSuccess: (result) => require('../../lib/session-messages-page-response')
      .mapSessionMessagesPageReadResult(result, {
        requestStartedAt,
        responseBufferWithMetadata: _responseBufferWithMetadata,
        responseHistoryTiming: S._RESPONSE_HISTORY_TIMING,
      }),
    onFail: () => null,
  });
}

// Contract v4 (turn-paged) read: one worker op. The worker returns { error } on exception; a
// pool failure maps to the same shape so the route can serve the typed 503 with a reason.
async function _buildConversationPageV4OffThread(payload) {
  return scheduleRecent._offthreadRead({
    breaker: S._sessionMessagesForegroundBreaker,
    op: 'buildConversationPageV4',
    timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
    requestClass: 'interactive',
    payload,
    onSuccess: (result) => {
      if (result && Buffer.isBuffer(result.__resultBuffer)) return _responseBufferWithMetadata(result, () => null);
      if (result && result.error) return { error: result.error };
      return { error: { code: 'invalid_worker_result', message: 'conversation page v4 worker returned no page' } };
    },
    onFail: (err) => ({
      error: { code: String(err?.code || 'read_pool_failed'), message: String(err?.message || err).slice(0, 300) },
    }),
  });
}

// Move the NON-paginated full row materialize (SELECT all rows + row→object map) OFF the main
// loop. For a large session that read faults in cold pages synchronously — a multi-second
// getSessionMessagesArray / `(unknown)` block in the live CPU profile. The worker reads + maps via
// the SAME shared lib (byte-identical), returning the array as bytes; we parse on receive (warm
// CPU) so only the on-main projection in sendMessages remains, not the cold-page I/O stall.
// Under read-pool saturation return null so the caller serves stale via the cache/JSONL ladder;
// pool-disabled mode follows the same no-main-fallback contract.
// `requestClass` is an optional per-call DOWNGRADE onto the pool's
// existing interactive-reserve lane (see resolveReadPoolClass) -- pass 'interactive' only
// from a caller serving a live-connected viewer; background callers omit it and keep the
// op's declared 'service' class, unchanged.
async function _fetchSessionMessagesArrayOffThread(sessionId, { allowMainFallback = false, reason = 'unspecified', requestClass } = {}) {
  void allowMainFallback;
  if (!runCtm._getReadPoolClient()) return null;
  return scheduleRecent._offthreadRead({
    breaker: S._sessionMessagesPageBreaker,
    op: 'getSessionMessagesArray',
    timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
    requestClass,
    payload: { dbPath: S.dbModule.getDbPath(), sessionId, telemetryReason: reason },
    onSuccess: (res) => Array.isArray(res) ? res : null,
    onFail: () => null,
  });
}

async function _fetchSessionConversationMetaOffThread(sessionId) {
  if (!runCtm._getReadPoolClient()) return null;
  return scheduleRecent._offthreadRead({
    breaker: S._sessionMessagesPageBreaker,
    op: 'getSessionRowMetadata',
    timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
    payload: { dbPath: S.dbModule.getDbPath(), sessionId },
    onSuccess: (res) => res && typeof res === 'object' ? res : null,
    onFail: () => null,
  });
}

async function _fetchMemdaHistoryMetaOffThread(sessionId, timeoutMs) {
  if (timeoutMs <= 0) return { __miss: 'budget_exhausted' };
  return scheduleRecent._offthreadRead({
    breaker: S._memdaHistoryMetaBreaker,
    op: 'getSessionRowMetadata',
    timeoutMs,
    requestClass: 'interactive',
    strictTimeout: true,
    payload: { dbPath: S.dbModule.getDbPath(), sessionId, telemetryReason: 'memda-history-meta' },
    onSuccess: (res) => res && typeof res === 'object' ? res : { __miss: 'meta_unavailable' },
    onFail: (error) => {
      _noteMemdaHistoryReadMiss(error);
      return { __miss: S.classifyReadPoolMiss(error) };
    },
  });
}

async function _fetchCanonicalConversationResponseOffThread(sessionId) {
  if (!runCtm._getReadPoolClient()) return null;
  return scheduleRecent._offthreadRead({
    breaker: S._sessionMessagesPageBreaker,
    op: 'getCanonicalConversationResponse',
    timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
    payload: { dbPath: S.dbModule.getDbPath(), sessionId },
    onSuccess: (res) => (res && Buffer.isBuffer(res.__resultBuffer)) ? res.__resultBuffer : null,
    onFail: () => null,
  });
}

async function _fetchSessionSummaryPageOffThread(sessionId, { limit, priority } = {}) {
  if (!runCtm._getReadPoolClient()) return null;
  return scheduleRecent._offthreadRead({
    breaker: S._sessionMessagesPageBreaker,
    op: 'getSessionMessagesRecent',
    timeoutMs: S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS,
    payload: { dbPath: S.dbModule.getDbPath(), sessionId, limit },
    onSuccess: (res) => (res && Array.isArray(res.messages)) ? res : null,
    onFail: () => null,
    priority,
  });
}

async function apiSessionMessageContent(req, res, url) {
  const sessionId = String(url.searchParams.get('id') || '');
  const messageIndexRaw = url.searchParams.get('index');
  const messageIndex = Number(messageIndexRaw);
  if (!SESSION_ID_RE.test(sessionId) || messageIndexRaw === null
      || !Number.isSafeInteger(messageIndex) || messageIndex < 0) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid session id or message index' }));
    return;
  }
  try {
    const result = await runCtm._runReadPoolOp('getSessionMessageFullContent', {
      dbPath: S.dbModule.getDbPath(),
      sessionId,
      messageIndex,
    }, {
      timeoutMs: Math.max(1000, Number(process.env.CTM_TRANSCRIPT_FULL_CONTENT_TIMEOUT_MS) || 30_000),
      requestClass: 'interactive',
    });
    if (!result?.found || !result.message) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Full message content is unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ message: result.message }));
  } catch (error) {
    console.warn('[session-message-content] off-thread hydration failed:', error?.message || error);
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ error: 'Full message content is temporarily unavailable' }));
  }
}
function _convFailSoftEnabled() {
  return require('../../lib/env-flags').boolFlag('CTM_CONV_FAILSOFT', true);
}


// A UI read that found no servable canonical rows: seed the scoped row cursors and request the
// targeted import (fire-and-forget). Returns the source ids it acted on ([] when none is known).
function _kickUiRowMissImport(sessionId, rowSources, canonicalSourceKnown) {
  const sourceIds = canonicalSourceKnown ? [...new Set(rowSources
    .map((source) => String(source?.id || '').trim())
    .filter(Boolean))].slice(0, 16) : [];
  if (sourceIds.length > 0) {
    void runCtm._seedScopedRowCursorRegistryOffMain(sourceIds, {
      timeoutMs: 5_000,
      priority: 'high',
      coalesceKey: `ui-row-miss-seed:${sourceIds.slice().sort().join(',')}`,
    }).catch((error) => {
      S.errorSink.report('conversation:ui-row-miss-seed', error, { sessionId });
      return null;
    }).then(() => notifyConversation.requestTargetedConversationImport(sourceIds, 'ui-row-miss', {
      priority: 'high',
      maxBytesPerFile: 2 * 1024 * 1024,
      focusedViewer: true,
    })).catch((error) => {
      S.errorSink.report('conversation:ui-row-miss-import', error, { sessionId });
    });
  }
  return sourceIds;
}

function _promptVersionHash(input) {
  return crypto.createHash('sha1').update(String(input || '')).digest('hex').slice(0, 16);
}

function _normalizePromptVersionText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

function _promptTextFromMessage(message) {
  if (!message) return '';
  return message.text || message.content || message.message || '';
}

function _promptTimestampFromMessage(message) {
  return message?.timestamp || message?.created_at || message?.createdAt || '';
}

function _promptSummaryFromMessages(messages, sourceIds = []) {
  const prompts = [];
  const responsePrompts = [];
  const source = Array.isArray(messages) ? messages : [];
  for (let index = 0; index < source.length; index += 1) {
    const message = source[index];
    const responseText = _promptTextFromMessage(message);
    const timestamp = String(_promptTimestampFromMessage(message) || '');
    if (responseText) responsePrompts.push({ text: responseText, timestamp });
    const text = _normalizePromptVersionText(responseText);
    if (text) prompts.push({ text, timestamp, index });
  }

  const last = prompts.length ? prompts[prompts.length - 1] : null;
  const promptFingerprint = prompts.length > 0
    ? _promptVersionHash(prompts.map(p => [
        p.index,
        _promptVersionHash(p.text),
        p.timestamp,
      ].join(':')).join('|'))
    : '';

  return {
    sourceIds,
    cacheAvailable: prompts.length > 0,
    userPromptCount: prompts.length,
    lastPromptPreview: last ? last.text.slice(0, 240) : '',
    lastPromptTimestamp: last ? last.timestamp : '',
    promptFingerprint,
    responsePrompts,
  };
}

function _promptSourceShouldUseMessageIndex(cacheSummary, indexSummary) {
  if (!indexSummary || !indexSummary.userPromptCount) return false;
  if (!cacheSummary || !cacheSummary.cacheAvailable || !cacheSummary.userPromptCount) return true;

  const cacheCount = Number(cacheSummary.userPromptCount || 0);
  const indexCount = Number(indexSummary.userPromptCount || 0);
  if (indexCount > cacheCount) return true;

  // When the serialized conversation cache is stale, the row-level message
  // index is the fresher durable source. It is updated by the same importer
  // that powers the Conversation/Review transcript, so use it when it can
  // account for at least the same number of user prompts.
  if (cacheSummary.cacheFresh === false && indexCount >= cacheCount) return true;

  const cacheLast = _normalizePromptVersionText(cacheSummary.lastPromptPreview || '');
  const indexLast = _normalizePromptVersionText(indexSummary.lastPromptPreview || '');
  if (indexCount >= cacheCount && indexLast && cacheLast !== indexLast) return true;
  if (cacheSummary.cacheFresh === false && indexLast && cacheLast && indexLast !== cacheLast) return true;

  return false;
}


function _messageCacheAgentCandidatesForSession(sessionId, reason = 'messages-cache') {
  void reason;
  const id = String(sessionId || '').trim();
  if (!id) return [];
  const published = S.rowCursorRegistry.resolveSources(id);
  const candidates = (published?.sources || []).map((source) => {
    const cursor = S.rowCursorRegistry.get(source.id);
    return {
      id: source.id,
      dbFileSize: Math.max(0, Number(cursor?.jsonlSize || 0)),
      provider: '',
    };
  });
  if (candidates.length > 0) return candidates;

  // The asynchronous boot seed publishes every durable source. During the brief
  // pre-seed window, retain a deterministic standalone fallback without replacing
  // the O(1) registry lookup with synchronous identity queries on the event loop.
  return [{ id, dbFileSize: 0, provider: '' }];
}

function _rememberPromptVersionSummary(sessionId, details) {
  const id = String(sessionId || '').trim();
  if (!id || !details || details._deferred) return;
  S._promptVersionSummaryCache.delete(id);
  const promptFreshness = typeof S.dbModule.getSessionRowRegistryFreshness === 'function'
    ? S.dbModule.getSessionRowRegistryFreshness(details.sourceIds || [id])
    : null;
  S._promptVersionSummaryCache.set(id, {
    source: details.source || 'message-index',
    sourceIds: Array.isArray(details.sourceIds) ? details.sourceIds.slice() : [],
    cacheAvailable: details.cacheAvailable === true || Number(details.userPromptCount || 0) > 0,
    cacheFresh: details.cacheFresh === true,
    userPromptCount: Number.isFinite(Number(details.userPromptCount)) ? Number(details.userPromptCount) : null,
    lastPromptPreview: String(details.lastPromptPreview || ''),
    promptFingerprint: String(details.promptFingerprint || ''),
    streamTailAdded: Number(details.streamTailAdded || 0),
    latestImportedAt: String(details.latestImportedAt || ''),
    indexPromptCount: Number(details.indexPromptCount ?? details.userPromptCount ?? 0),
    cachePromptCount: Number(details.cachePromptCount || 0),
    userPromptVersion: Number(promptFreshness?.version || 0),
  });
  while (S._promptVersionSummaryCache.size > PROMPT_VERSION_SUMMARY_MAX) {
    S._promptVersionSummaryCache.delete(S._promptVersionSummaryCache.keys().next().value);
  }
}

function _sessionPromptVersionFromRegistry(sessionId) {
  const id = String(sessionId || '').trim();
  let resolved = S.rowCursorRegistry.resolveSources(id);
  if (!resolved) {
    // Preserve cold correctness: the registry oracle owns the one permitted slow
    // fallback and memoizes it. Seeded prompt-version polls never enter this branch.
    try { S.dbModule.getSessionRowSourceCursorState(id); } catch {}
    resolved = S.rowCursorRegistry.resolveSources(id);
  }
  const sourceIds = resolved?.sources?.map((source) => source.id) || (id ? [id] : []);
  const cursors = sourceIds.map((sourceId) => ({ sourceId, cursor: S.rowCursorRegistry.get(sourceId) }))
    .filter((item) => item.cursor);
  const fileCursors = cursors.filter(({ cursor }) => (
    Number(cursor.jsonlSize || 0) !== 0
    || Number(cursor.cursorOffset || 0) !== 0
    || Number(cursor.jsonlMtimeMs || 0) !== 0
  ));
  const totalFileSize = fileCursors.reduce((sum, { cursor }) => sum + Math.max(0, Number(cursor.jsonlSize || 0)), 0);
  const latestFileMtimeMs = fileCursors.reduce((max, { cursor }) => Math.max(max, Number(cursor.jsonlMtimeMs || 0)), 0);
  const tolerance = Math.max(0, Number(process.env.CTM_SESSION_ROWS_SOURCE_LAG_TOLERANCE_BYTES ?? 65536));
  const cursorLagBytes = fileCursors.reduce((sum, { cursor }) => {
    const size = Math.max(0, Number(cursor.jsonlSize || 0));
    return sum + Math.max(0, size - Math.min(size, Number(cursor.cursorOffset || 0)));
  }, 0);
  const missingSource = fileCursors.some(({ cursor }) => Number(cursor.jsonlSize) < 0);
  const hasRows = cursors.some(({ cursor }) => Number(cursor.rowCount || 0) > 0);
  const ownerId = cursors[0]?.cursor?.ctmSessionId || id;
  const oracle = S.rowCursorRegistry.getOracleState(id)
    || S.rowCursorRegistry.getOracleState(ownerId)
    || {};
  const rowsFresh = hasRows
    && !missingSource
    && Number(oracle.pendingEvents || 0) === 0
    && cursorLagBytes <= tolerance;
  const userPromptCount = cursors.reduce((sum, { cursor }) => sum + Number(cursor.userPromptCount || 0), 0);
  const userPromptVersion = cursors.reduce(
    (max, { cursor }) => Math.max(max, Number(cursor.userPromptVersion || 0)),
    0,
  );
  const userCursorFingerprint = _promptVersionHash(cursors.map(({ sourceId, cursor }) => [
    sourceId,
    cursor.userPromptCount,
    cursor.maxUserMessageIndex,
    cursor.userPromptVersion,
  ].join(':')).sort().join('|'));
  const summary = S._promptVersionSummaryCache.get(id) || null;
  const promptFingerprint = summary?.promptFingerprint || userCursorFingerprint;
  const version = _promptVersionHash([
    promptFingerprint || 'no-prompts',
    userCursorFingerprint,
  ].join('|'));
  return {
    sessionId: id,
    source: summary?.source || 'row-cursor-registry',
    sourceIds,
    cacheAvailable: summary?.cacheAvailable === true,
    cacheFresh: rowsFresh,
    conversationCacheAvailable: summary?.cacheAvailable === true,
    conversationCacheFresh: rowsFresh,
    userPromptCount: summary?.userPromptCount ?? userPromptCount,
    lastPromptPreview: summary?.lastPromptPreview || '',
    promptFingerprint,
    streamTailAdded: Number(summary?.streamTailAdded || 0),
    latestImportedAt: summary?.latestImportedAt || '',
    indexPromptCount: Number(summary?.indexPromptCount || 0),
    cachePromptCount: Number(summary?.cachePromptCount || 0),
    fileChangedSinceCache: summary != null && Number(summary.userPromptVersion || 0) !== userPromptVersion,
    fileCount: fileCursors.length,
    totalFileSize,
    latestFileMtimeMs,
    fileSignature: userCursorFingerprint,
    version,
  };
}

async function apiSessionPromptVersion(req, res, url) {
  const sessionId = url.searchParams.get('id');
  if (!sessionId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing id' }));
    return;
  }
  if (!SESSION_ID_RE.test(sessionId)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid id format' }));
    return;
  }

  try {
    const versionState = _sessionPromptVersionFromRegistry(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(versionState));
  } catch (e) {
    console.error('[prompt-version] error:', e.stack || e.message || e);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'prompt version failed' }));
  }
}
function _messageIndexPromptSourceIds(sessionId) {
  const key = String(sessionId || '').trim();
  const published = S.rowCursorRegistry.resolveSources(key);
  if (published?.sources?.length) return published.sources.map((source) => source.id);
  if (key) {
    const hit = S._promptSourceIdsCache.get(key);
    if (hit && (Date.now() - hit.at) < S._PROMPT_SOURCE_IDS_TTL_MS) return hit.ids;
  }
  const identity = apiSession._resolveSessionTimelineIdentity(key);
  const ids = Array.from(new Set(
    (identity.conversationSourceIds || [key]).map(String).filter(Boolean),
  ));
  if (key) {
    S._promptSourceIdsCache.delete(key);
    S._promptSourceIdsCache.set(key, { at: Date.now(), ids });
    if (S._promptSourceIdsCache.size > _PROMPT_SOURCE_IDS_CACHE_MAX) {
      S._promptSourceIdsCache.delete(S._promptSourceIdsCache.keys().next().value);
    }
  }
  return ids;
}

function _promptRowsFreshness(sessionId, sourceIds = []) {
  const ids = Array.from(new Set([...(sourceIds || []), sessionId].map(id => String(id || '').trim()).filter(Boolean)));
  const staleSourceIds = [];
  const presentSourceIds = [];
  for (const id of ids) {
    let state = null;
    try {
      state = typeof S.dbModule.getSessionRowSourceCursorState === 'function'
        ? S.dbModule.getSessionRowSourceCursorState(id)
        : null;
    } catch {}
    const rowCount = Number(state?.rowCount || 0);
    if (rowCount <= 0) continue;
    presentSourceIds.push(id);
    if (!state || state.fresh !== true) staleSourceIds.push(id);
  }
  return {
    fresh: presentSourceIds.length > 0 && staleSourceIds.length === 0,
    state: staleSourceIds.length > 0 ? 'catching_up' : (presentSourceIds.length > 0 ? 'fresh' : 'missing_rows'),
    sourceIds: ids,
    presentSourceIds,
    staleSourceIds,
  };
}
function _promptPreviewFreshnessKey(sessionId) {
  return S._promptFreshnessKeyMemo.get(sessionId, () => {
    try {
      const ids = _messageIndexPromptSourceIds(sessionId);
      // USER-scoped: the prompt list only changes when a user prompt is added. Keying on
      // user-only freshness means a session streaming assistant output (which grows the
      // all-message index every chunk) no longer busts the prompt-preview cache, so the
      // sha1-per-prompt summary isn't recomputed on every poll of an active session.
      const entries = ids.map((id) => S.rowCursorRegistry.get(id)).filter(Boolean);
      if (entries.length === 0) return null;
      let version = 0;
      let maxIndex = -1;
      let rows = 0;
      for (const entry of entries) {
        version = Math.max(version, Number(entry.userPromptVersion) || 0);
        maxIndex = Math.max(maxIndex, Number(entry.maxUserMessageIndex) || -1);
        rows += Math.max(0, Number(entry.userPromptCount) || 0);
      }
      return `u${version}:${maxIndex}:${rows}`;
    } catch { return null; }
  }, (key) => key != null); // never pin a null "do-not-trust" key for the TTL
}
function _promptIndexCachePath() {
  try {
    const path = require('path');
    return path.join(path.dirname(S.dbModule.getDbPath()), 'prompt-index-cache.json');
  } catch { return null; }
}
function _persistPromptIndexCache() {
  if (!S._PROMPT_INDEX_PERSIST_ENABLED) return;
  const now = Date.now();
  if (now - S._promptIndexPersistAt < S._PROMPT_INDEX_PERSIST_MIN_INTERVAL_MS) return;
  S._promptIndexPersistAt = now;
  const p = _promptIndexCachePath();
  if (!p) return;
  const indexes = S._promptIndexDiskCache.buildPromptIndexSnapshot(
    Array.from(S._promptIndexResultCache.entries()),
    { max: S._PROMPT_INDEX_PERSIST_MAX, maxPrompts: S._PROMPT_INDEX_PERSIST_MAX_PROMPTS },
  );
  if (Object.keys(indexes).length === 0) return;
  require('fs').promises.writeFile(p, JSON.stringify({ at: now, indexes })).catch(() => {});
}
function _loadPersistedPromptIndexCache() {
  if (!S._PROMPT_INDEX_PERSIST_ENABLED) return;
  const p = _promptIndexCachePath();
  if (!p) return;
  let text = '';
  try { text = require('fs').readFileSync(p, 'utf8'); }
  catch { return; /* no persisted cache yet / unreadable — fine, fall through to off-thread build */ }
  let seeded = 0;
  for (const { sid, value } of S._promptIndexDiskCache.parsePromptIndexSnapshot(text)) {
    if (S._promptIndexResultCache.size >= S._PROMPT_INDEX_RESULT_CACHE_MAX) break;
    if (!S._promptIndexResultCache.has(sid)) {
      S._promptIndexResultCache.set(sid, value);
      seeded += 1;
    }
  }
  if (seeded > 0 && S._perfTracker.perfLogsEnabled()) console.log(`  Prompt-index cache: seeded ${seeded} session(s) from disk (warm cold-boot).`);
}

function _promptIndexFallback(sessionId) {
  const cached = S._promptIndexResultCache.get(sessionId);
  // The off-thread prompt-index compute failed (read pool contended / timed out / breaker open).
  // NEVER run the heavy compute (computeUserPromptIndex: SELECT all user rows + a SHA256+SHA1
  // hash per prompt, a multi-second job) on the main loop — under sustained multi-session load the pool
  // is constantly contended, so the old "calm first-load builds on main" path fired repeatedly
  // and froze input for EVERY session. Serve a stale cache if present, else an explicitly
  // _deferred empty index (not cached as final → the next poll re-fetches once the pool catches
  // up). Offloading is pointless if the fallback re-freezes the loop.
  const deferred = { messages: [], summary: null, _deferred: true };
  return S.offthreadFallback({
    inStorm: scheduleRecent._inRestoreStorm(),
    hasCached: !!(cached && Array.isArray(cached.messages)),
    cached, // stale but no freeze
    stormEmpty: deferred,
    mainCompute: () => deferred, // never compute on the main loop
  });
}

async function _computeUserPromptIndexOffThread(sessionId, inputs) {
  // Cold boot: seed the in-memory cache from the persisted prompt-index ONCE so the storm
  // fallback (_promptIndexFallback) serves a warm list instead of stormEmpty on first load.
  if (!S._promptIndexPersistLoaded) {
    S._promptIndexPersistLoaded = true;
    _loadPersistedPromptIndexCache();
  }
  const remember = (r) => {
    if (r && Array.isArray(r.messages)) {
      S._promptIndexResultCache.delete(sessionId);
      S._promptIndexResultCache.set(sessionId, r);
      if (S._promptIndexResultCache.size > S._PROMPT_INDEX_RESULT_CACHE_MAX) {
        S._promptIndexResultCache.delete(S._promptIndexResultCache.keys().next().value);
      }
      _persistPromptIndexCache(); // best-effort, throttled — survive restart → warm cold boots
    }
    return r;
  };
  // inputs === null => resolve the 3 inputs on the worker (default). Otherwise the caller
  // resolved them on main (legacy path / flag off) and passes them through.
  const payload = inputs
    ? {
        dbPath: S.dbModule.getDbPath(),
        sourceIds: inputs.sourceIds,
        exclusionRows: inputs.exclusionRows,
        filterCodexSynthetic: inputs.filterCodexSynthetic,
      }
    : {
        dbPath: S.dbModule.getDbPath(),
        sessionId,
        resolveInputs: true,
      };
  return scheduleRecent._offthreadRead({
    breaker: S._promptIndexBreaker,
    op: 'computeUserPromptIndex',
    timeoutMs: S._PROMPT_INDEX_READPOOL_TIMEOUT_MS,
    payload,
    onSuccess: (res) => (res && Array.isArray(res.messages)) ? remember(res) : _promptIndexFallback(sessionId),
    onFail: () => _promptIndexFallback(sessionId),
  });
}

async function _loadPromptMessagesFromFreshestSource(sessionId, options = {}) {
  const noCache = options.noCache === true;
  const now = Date.now();
  const freshnessKey = noCache ? null : _promptPreviewFreshnessKey(sessionId);
  if (freshnessKey != null) {
    const hit = S._promptPreviewCache.get(sessionId);
    if (hit && hit.key === freshnessKey && (now - hit.at) < S.PROMPT_PREVIEW_CACHE_TTL_MS) {
      _rememberPromptVersionSummary(sessionId, hit.result);
      return hit.result;
    }
  }
  // Collapse concurrent identical computes for this session onto one shared
  // promise. _computePromptMessagesFromFreshestSource(sessionId) ignores the
  // noCache flag (it always computes the same thing), so a refresh and a normal
  // poll arriving together can safely share one off-thread job.
  const result = await S._promptComputeFlight.run(`prompt-index:${sessionId}`, () => S.sessionMessagesApi._computePromptMessagesFromFreshestSource(sessionId));
  _rememberPromptVersionSummary(sessionId, result);
  // Only cache when we have a trustworthy freshness key (DB readable) AND the result isn't a
  // storm-deferred placeholder — caching the empty deferred list would hide real prompts for
  // the cache TTL; leaving it uncached makes the next poll re-fetch once the pool catches up.
  if (freshnessKey != null && !result._deferred) {
    if (S._promptPreviewCache.size >= PROMPT_PREVIEW_CACHE_MAX) {
      const oldest = S._promptPreviewCache.keys().next().value;
      if (oldest !== undefined) S._promptPreviewCache.delete(oldest);
    }
    S._promptPreviewCache.set(sessionId, { key: freshnessKey, at: now, result });
  }
  return result;
}

async function apiSessionPrompts(req, res, url) {
  const sessionId = url.searchParams.get('id');
  if (!sessionId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing id' }));
    return;
  }
  if (!SESSION_ID_RE.test(sessionId)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid id format' }));
    return;
  }

  try {
    // [slow-load], NOT [freeze-probe]: this measures WALL-CLOCK around an `await`
    // on the off-thread prompt-index compute (read pool). The prompt index runs
    // OFF the main loop and its main-thread fallback never computes (serves a
    // stale/deferred list — see _promptIndexFallback), so a slow value here is
    // read-pool QUEUE LATENCY under multi-session polling, not a main-loop block.
    // Labelling it [freeze-probe]...blocked cried wolf (reported "freezes" while the
    // loop was free). The real synchronous main-thread cost is wrapped separately
    // by the prompts:* runSyncProbed spans below. Latency still matters (the Queue
    // Builder waits on it), so we keep the line — just honestly labelled.
    const _promptLoadStart = Date.now();
    const _promptNoCache = url.searchParams.get('refresh') === '1' || url.searchParams.get('nocache') === '1';
    const sourceDetails = await _loadPromptMessagesFromFreshestSource(sessionId, { noCache: _promptNoCache });
    const _promptLoadMs = Date.now() - _promptLoadStart;
    S._apiSessionPromptsLoadHistogram.record(_promptLoadMs);
    if (_promptLoadMs >= 1500 && S._perfTracker.shouldLogPerf(_promptLoadMs)) {
      console.warn(`[slow-load] apiSessionPrompts:load sid=${String(sessionId).slice(0, 8)} took ${_promptLoadMs}ms (off-thread latency, loop free) source=${sourceDetails.source || 'none'} prompts=${(sourceDetails.promptMessages || []).length} activeSessions=${S.sessions.size}`);
    }
    // Post-await sync chunk — the exact response projection is already materialized
    // off-thread, leaving only JSON.stringify + res.end on the main loop. Keep the
    // probe so [perf-lag] attributes serialization cost to the prompt endpoint.
    S._perfTracker.runSyncProbed(
      'apiSessionPrompts:respond',
      () => {
        const cacheDetails = sourceDetails.cacheDetails || {};
        const prompts = Array.isArray(sourceDetails.responsePrompts)
          ? sourceDetails.responsePrompts
          : [];

        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          sessionId,
          source: sourceDetails.source,
          prompts,
          count: prompts.length,
          cacheAvailable: !!cacheDetails?.cacheAvailable,
          cacheFresh: cacheDetails?.cacheFresh === true,
          stale: cacheDetails?.cacheFresh !== true,
          promptFingerprint: sourceDetails.promptFingerprint || '',
          lastPromptPreview: sourceDetails.lastPromptPreview || '',
          userPromptCount: sourceDetails.userPromptCount ?? prompts.length,
          indexPromptCount: sourceDetails.indexPromptCount || 0,
          cachePromptCount: sourceDetails.cachePromptCount || 0,
          streamTailAdded: sourceDetails.streamTailAdded || 0,
          sourceIds: sourceDetails.sourceIds || cacheDetails?.sourceIds || [],
          staleSourceIds: cacheDetails?.staleSourceIds || [],
          missingSourceIds: cacheDetails?.missingSourceIds || [],
        }));
      },
      {
        context: () => ({
          sid: String(sessionId).slice(0, 8),
          prompts: (sourceDetails.promptMessages || []).length,
          source: sourceDetails.source || 'none',
        }),
      }
    );
  } catch (e) {
    console.error('[session-prompts] error:', e.stack || e.message || e);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message || 'prompt preview failed' }));
  }
}
exports._historyWindowCacheKey = _historyWindowCacheKey;
exports.apiSessionPaintedRows = apiSessionPaintedRows;
exports.apiSessionHistoryWindow = apiSessionHistoryWindow;
exports._isSessionMessagesTurnStart = _isSessionMessagesTurnStart;
exports._noteMemdaHistoryReadMiss = _noteMemdaHistoryReadMiss;
exports._historyBreakerSnapshot = _historyBreakerSnapshot;
exports._sessionMessageRowsHwmOffThread = _sessionMessageRowsHwmOffThread;
exports._responseBufferWithMetadata = _responseBufferWithMetadata;
exports._buildSessionMessagesPageResponseFromRowsOffThread = _buildSessionMessagesPageResponseFromRowsOffThread;
exports._buildConversationPageV4OffThread = _buildConversationPageV4OffThread;
exports._fetchSessionMessagesArrayOffThread = _fetchSessionMessagesArrayOffThread;
exports._fetchSessionConversationMetaOffThread = _fetchSessionConversationMetaOffThread;
exports._fetchMemdaHistoryMetaOffThread = _fetchMemdaHistoryMetaOffThread;
exports._fetchCanonicalConversationResponseOffThread = _fetchCanonicalConversationResponseOffThread;
exports._fetchSessionSummaryPageOffThread = _fetchSessionSummaryPageOffThread;
exports.apiSessionMessageContent = apiSessionMessageContent;
exports._convFailSoftEnabled = _convFailSoftEnabled;
exports._kickUiRowMissImport = _kickUiRowMissImport;
exports._promptVersionHash = _promptVersionHash;
exports._normalizePromptVersionText = _normalizePromptVersionText;
exports._promptTextFromMessage = _promptTextFromMessage;
exports._promptTimestampFromMessage = _promptTimestampFromMessage;
exports._promptSummaryFromMessages = _promptSummaryFromMessages;
exports._promptSourceShouldUseMessageIndex = _promptSourceShouldUseMessageIndex;
exports._messageCacheAgentCandidatesForSession = _messageCacheAgentCandidatesForSession;
exports._rememberPromptVersionSummary = _rememberPromptVersionSummary;
exports._sessionPromptVersionFromRegistry = _sessionPromptVersionFromRegistry;
exports.apiSessionPromptVersion = apiSessionPromptVersion;
exports._messageIndexPromptSourceIds = _messageIndexPromptSourceIds;
exports._promptRowsFreshness = _promptRowsFreshness;
exports._promptPreviewFreshnessKey = _promptPreviewFreshnessKey;
exports._promptIndexCachePath = _promptIndexCachePath;
exports._persistPromptIndexCache = _persistPromptIndexCache;
exports._loadPersistedPromptIndexCache = _loadPersistedPromptIndexCache;
exports._promptIndexFallback = _promptIndexFallback;
exports._computeUserPromptIndexOffThread = _computeUserPromptIndexOffThread;
exports._loadPromptMessagesFromFreshestSource = _loadPromptMessagesFromFreshestSource;
exports.apiSessionPrompts = apiSessionPrompts;
