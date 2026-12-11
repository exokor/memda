const S = require('../state');
const runCtm = require('./06-run-ctm');
const notifyConversation = require('./09-notify-conversation');
const checkpointWal = require('./10-checkpoint-wal');
const scheduleRecent = require('./17-schedule-recent');
const apiSession = require('./20-api-session');
const apiSession2 = require('./21-api-session-2');
const { resolveOwnerBySessionKey } = require('../../lib/session-owner-resolve'); // key, then its bare id (reads BOTH session-id brands)
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SESSION_MESSAGE_EXCLUSIONS_MAX_CACHE = 500;
const CTM_CATCHUP_REQUEUE_DEBOUNCE_MAX_ENTRIES = 2000;



function _codexAgentIdFromRolloutPath(filePath) {
  return S.codexRolloutIdFromPath(filePath || '');
}
function _publishedSessionExportMeta(sessionId) {
  const published = S.rowCursorRegistry.resolveSources(sessionId);
  const canonicalId = String(published?.canonicalSessionId || sessionId);
  const row = S._recentSessionRowsMapCache.map?.[sessionId]
    || S._recentSessionRowsMapCache.map?.[canonicalId]
    || S.sessions.get(sessionId)
    || S.sessions.get(canonicalId)
    || {};
  return {
    sessionName: row.title || row.display_title || row.name || row.label
      || row.first_message || row.firstMessage || sessionId,
    sessionId,
    projectPath: row.project_path || row.projectPath || row.cwd || '',
    createdAt: row.created_at || row.createdAt || row.modified_at || row.updatedAt || '',
  };
}

async function apiSessionExport(req, res, url) {
  const sessionId = url.searchParams.get('id');
  const formatKey = url.searchParams.get('format') || 'markdown';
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
  const formatInfo = S._msgExport.resolveFormat(formatKey);
  if (!formatInfo) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid format (expected md, json, or html)' }));
    return;
  }

  const desktopSession = S._desktopIndex.getSession(sessionId);
  if (desktopSession) {
    const exclusionRows = await _loadSessionMessageExclusionsOffThread(sessionId);
    const meta = {
      sessionName: desktopSession.title || desktopSession.name || desktopSession.summary || sessionId,
      sessionId,
      projectPath: S.claudeDesktopSessions.DESKTOP_PROJECT_PATH,
      createdAt: desktopSession.createdAt || desktopSession.updatedAt || '',
    };
    let body;
    try {
      body = await S._desktopIndex.getExportBuffer(sessionId, {
        format: formatInfo.ext,
        exclusionRows,
        filterCodexSynthetic: false,
        meta,
      });
    } catch (error) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ error: 'provider_index_unavailable', message: error?.message || 'Desktop index unavailable' }));
      return;
    }
    const filename = S._msgExport.sanitizeFilename(meta.sessionName) + '.' + formatInfo.ext;
    res.writeHead(200, {
      'Content-Type': formatInfo.contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  const meta = _publishedSessionExportMeta(sessionId);
  const exclusionRows = await _loadSessionMessageExclusionsOffThread(sessionId);
  const published = S.rowCursorRegistry.resolveSources(sessionId);
  const rowSourceId = String(published?.canonicalSessionId || sessionId);
  const payload = {
    dbPath: S.dbModule.getDbPath(),
    rowSourceId,
    format: formatInfo.ext,
    exclusionRows,
    filterCodexSynthetic: _sessionHasCodexMessageSource(sessionId),
    meta,
  };
  let result;
  try {
    result = await runCtm._runReadPoolOp('buildSessionExportResponse', payload, {
      requestClass: 'batch',
      timeoutMs: 60_000,
      telemetryReason: 'session-export-rows',
    });
  } catch (error) {
    console.warn(`[session-export] bulk render failed (${error.message}); deferring`);
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
    res.end(JSON.stringify({ error: 'Export busy, please retry', deferred: true }));
    return;
  }
  if (result?.empty) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Session not found' }));
    return;
  }
  const body = result?.__resultBuffer;
  if (!Buffer.isBuffer(body)) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
    res.end(JSON.stringify({ error: 'Export service returned no response', deferred: true }));
    return;
  }
  const filename = S._msgExport.sanitizeFilename(meta.sessionName) + '.' + formatInfo.ext;
  res.writeHead(200, {
    'Content-Type': formatInfo.contentType,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function _resolveOwnerCtmSessionId(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return '';
  return S.rowCursorRegistry.resolveSources(id)?.canonicalSessionId || id;
}

function _resolveMemdaWatcherOwner(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return '';
  const ownerOf = (key) => {
    try {
      const identity = S.dbModule.getSessionIdentity?.(key);
      return String(identity?.ctm_session_id || identity?.ctmSessionId || identity?.ctm?.id || '');
    } catch { return ''; /* expected: identity lookup can throw (e.g. transient DB error); falls through to the bare-id lookup, or ultimately returns id unresolved */ }
  };
  return resolveOwnerBySessionKey(id, { ownerOfKey: ownerOf, ownerOfBareId: ownerOf }) || id;
}

function _loadCompactSessionIdentityOffThread(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return Promise.resolve(null);
  return S._compactSessionIdentityFlight.run(id, () => scheduleRecent._offthreadRead({
    breaker: S._cursorReadPoolBreaker,
    op: 'getSessionIdentitiesCompact',
    payload: { dbPath: S.dbModule.getDbPath(), ids: [id] },
    timeoutMs: Math.max(2000, Number(process.env.CTM_CURSOR_READPOOL_TIMEOUT_MS) || 15000),
    onSuccess: (res) => res?.identities?.[id] || null,
    onFail: () => null,
  }));
}

// Off-thread the cursor reconstruction (Phase 3). loadCursorConversationForSession enumerates
// every cursor store and BFS-reconstructs the matching blob graph — the work the CPU profile
// flagged. Run it on the read pool. The conversation is NOT time-critical, so on a pool
// wedge we return null (a one-poll "loading" placeholder; the next poll re-fetches once a
// worker frees) rather than BFS-reconstructing on the main loop and freezing input for every
// session. Never main — the await already blocks only the request, not the event loop.
async function _loadCursorConversationOffThread(options) {
  return scheduleRecent._offthreadRead({
    breaker: S._cursorReadPoolBreaker,
    op: 'loadCursorConversation',
    payload: { options },
    onSuccess: (res) => (res && res.store) ? res.store : null,
    onFail: () => null,
  });
}

async function _loadCursorLocalStoreMessagesForSession(sessionId) {
  if (!sessionId || !S.cursorConversationStore) return null;
  const identity = await _loadCompactSessionIdentityOffThread(sessionId);
  const ownerCtmSessionId = identity?.ctmSessionId
    || _resolveOwnerCtmSessionId(sessionId)
    || sessionId;
  const live = S.sessions.get(ownerCtmSessionId) || S.sessions.get(sessionId) || null;

  const provider = S.normalizeAgentType(
    identity?.ctmProvider
    || identity?.primaryProvider
    || identity?.scrollbackAgentType
    || live?._providerId
    || live?.agentType
    || ''
  );
  if (provider !== 'cursor') return null;

  // Phase 2 — rows-first: the cursor-conversation-import job populates session_message_rows, so
  // serve those rows instead of parsing compatibility conversation JSON on the request path.
  try {
    const cached = await apiSession2._fetchSessionMessagesArrayOffThread(ownerCtmSessionId, { reason: 'cursor-local-store' }) || [];
    if (Array.isArray(cached) && cached.length > 0) {
      return { messages: cached, source: 'cursor-rows', cacheFresh: true };
    }
  } catch (e) {
    console.error(`[session-messages] cursor row read error for ${String(sessionId).slice(0, 8)}:`, e.message);
  }

  const cwd = String(
    identity?.ctmCwd
    || identity?.ctmProjectPath
    || identity?.scrollbackCwd
    || identity?.primaryProjectPath
    || live?.cwd
    || ''
  ).trim();
  if (!cwd) return null;

  const agentSessionIds = new Set();
  const addId = (value) => {
    const clean = String(value || '').trim();
    if (clean) agentSessionIds.add(clean);
  };
  addId(sessionId);
  addId(identity?.primaryAgentSessionId);
  addId(identity?.scrollbackAgentSessionId);
  addId(identity?.scrollbackProviderResumeId);
  addId(live?._claudeSessionId);
  addId(live?._providerResumeId);
  for (const id of identity?.agentSessionIds || []) addId(id);

  // Cold cache miss: kick an import so the NEXT poll is served from cache, and reconstruct
  // this once OFF the main thread (Phase 3).
  try { checkpointWal.requestCursorConversationImport('cursor-cache-miss'); } catch {}

  try {
    const store = await _loadCursorConversationOffThread({
      cwd,
      createdAt: identity?.primaryAgent?.created_at || '',
      updatedAt: identity?.primaryAgent?.modified_at || identity?.primaryAgent?.updated_at || '',
      agentSessionIds: [...agentSessionIds],
    });
    if (!Array.isArray(store?.messages) || store.messages.length === 0) return null;
    return {
      messages: store.messages,
      source: 'cursor-local-store',
      cacheFresh: false,
      cursorAgentId: store.agentId || '',
      cursorStoreName: store.name || '',
    };
  } catch (e) {
    console.error(`[session-messages] cursor local store lookup error for ${String(sessionId).slice(0, 8)}:`, e.message);
    return null;
  }
}

function _messageExclusionSourceIds(sessionId) {
  const ids = new Set();
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean) ids.add(clean);
  };
  add(sessionId);
  const owner = _resolveOwnerCtmSessionId(sessionId);
  add(owner);
  for (const source of S.rowCursorRegistry.resolveSources(sessionId)?.sources || []) add(source.id);
  if (owner && owner !== sessionId) {
    for (const source of S.rowCursorRegistry.resolveSources(owner)?.sources || []) add(source.id);
  }
  return [...ids];
}

// Cheap signature of the (few) exclusion rows for a session. Reuses the already
// TTL-cached _loadSessionMessageExclusions read, so it adds no DB cost on the hot
// path. Excluding a message changes this -> a different cache key -> rebuild.
// (Image-ref manifests need no version: a new image arrives with a new user
// message, which grows the base and changes _msgBaseSignature; refs for existing
// messages never change, so the cached buffer's attached thumbnails stay valid.)
function _msgExclusionsSignatureFromRows(rows) {
  if (!rows || !rows.length) return '0';
  let s = `${rows.length}`;
  for (const r of rows) {
    s += `|${r.role || ''}\0${String(r.text_hash || '').slice(0, 12)}\0${r.timestamp || ''}`;
  }
  return s;
}

function _loadSessionMessageExclusions(sessionId) {
  const ids = _messageExclusionSourceIds(sessionId);
  if (ids.length === 0) return [];
  const now = Date.now();
  if (S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS > 0) {
    const hit = S._sessionMessageExclusionsCache.get(sessionId);
    if (hit && (now - hit.at) < S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS) return hit.rows;
  }
  try {
    const db = S.dbModule.getDb();
    // NOTE: session_message_exclusions is created at DB init (runMigrations). Do NOT
    // CREATE TABLE IF NOT EXISTS here — this is a hot read path (twice per prompt-preview
    // compute) and the DDL needlessly acquired the write lock on every call.
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT ctm_session_id, role, text_hash, timestamp
         FROM session_message_exclusions
        WHERE ctm_session_id IN (${placeholders})`
    ).all(...ids);
    if (S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS > 0) {
      S._sessionMessageExclusionsCache.set(sessionId, { at: now, rows });
      if (S._sessionMessageExclusionsCache.size > SESSION_MESSAGE_EXCLUSIONS_MAX_CACHE) {
        S._sessionMessageExclusionsCache.delete(S._sessionMessageExclusionsCache.keys().next().value);
      }
    }
    return rows;
  } catch (e) {
    // session_message_exclusions is retired (v23 drops it) — an already-migrated DB
    // legitimately lacks it; that is not an error worth logging on every hot-path call.
    if (!/no such table/i.test(String(e && e.message || ''))) {
      console.error('[session-messages] exclusion lookup error:', e.message);
    }
    return [];
  }
}

async function _loadSessionMessageExclusionsOffThread(sessionId) {
  const ids = _messageExclusionSourceIds(sessionId);
  if (ids.length === 0) return [];
  const now = Date.now();
  if (S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS > 0) {
    const hit = S._sessionMessageExclusionsCache.get(sessionId);
    if (hit && (now - hit.at) < S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS) return hit.rows;
  }
  const result = await runCtm._runReadPoolOp('readSessionMessageExclusions', {
    dbPath: S.dbModule.getDbPath(),
    ids,
  }, {
    requestClass: 'interactive',
    // Same pressure-multiplier + restore-storm stretch every
    // `_offthreadRead` caller gets, instead of a hardcoded 2s that fails fast (and
    // fatally, before this change) right when the read pool is already under storm pressure.
    // Capped at 10s: exclusions are non-fatal now (memo fallback below), and blocking the
    // page longer than that just runs into the client's own 20s abort -- degrading fast
    // and serving the page beats waiting out the full 45s storm stretch on an auxiliary.
    // CTM_CONV_FAILSOFT=0 keeps the literal 2000ms this replaced.
    timeoutMs: apiSession2._convFailSoftEnabled() ? Math.min(scheduleRecent._effectiveOffthreadTimeoutMs(2000), 10000) : 2000,
    telemetryReason: 'session-message-exclusions',
  });
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  if (S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS > 0) {
    S._sessionMessageExclusionsCache.set(sessionId, { at: now, rows });
    if (S._sessionMessageExclusionsCache.size > SESSION_MESSAGE_EXCLUSIONS_MAX_CACHE) {
      S._sessionMessageExclusionsCache.delete(S._sessionMessageExclusionsCache.keys().next().value);
    }
  }
  return rows;
}

// Last-known-good exclusions ignoring TTL -- used ONLY when the
// live off-thread read failed and the foreground route needs SOMETHING to serve rather
// than a fabricated pending envelope. A TTL-expired-but-present memo is still real data
// (never worse than the `[]` a hard failure would otherwise force); `null` when nothing
// was ever cached for this session (caller falls back to `[]`).
function _peekSessionMessageExclusionsMemo(sessionId) {
  const hit = S._sessionMessageExclusionsCache.get(sessionId);
  return hit && Array.isArray(hit.rows) ? hit.rows : null;
}
function _sessionHasCodexMessageSource(sessionId) {
  if (!sessionId) return false;
  return S._sessionCodexSourceMemo.get(sessionId, () => {
    try {
      const catalogRow = S._recentSessionRowsMapCache.map?.[sessionId] || null;
      const rows = Array.isArray(catalogRow?.agent_sessions) ? catalogRow.agent_sessions : [];
      const live = S.sessions.get(sessionId);
      if (S.normalizeAgentType(live?.agentType || live?._providerId || '') === 'codex') return true;
      return rows.some((row) => {
        const provider = String(row?.provider || '').trim().toLowerCase();
        return provider === 'codex' || apiSession._isCodexRolloutFilePath(row?.jsonl_path);
      });
    } catch {
      return false;
    }
  });
}

function _messagesCarryCodexProvider(messages) {
  return Array.isArray(messages) && messages.some((msg) => {
    const provider = String(msg?.provider || msg?.metadata?.provider || '').trim().toLowerCase();
    return provider === 'codex';
  });
}

function _shouldFilterCodexSyntheticMessages(sessionId, messages, options = {}) {
  if (options.codexSynthetic === true) return true;
  if (options.codexSynthetic === false) return false;
  return _messagesCarryCodexProvider(messages) || _sessionHasCodexMessageSource(sessionId);
}

function _applySessionMessageExclusions(sessionId, messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  // Delegate to the shared pure projection module so the main thread and the read-pool worker
  // (op buildSessionMessagesPage) run literally the same exclusion code — parity by construction.
  // Only the two inputs are resolved here: codex flag + exclusion rows are main-thread/DB.
  const filterCodexSynthetic = _shouldFilterCodexSyntheticMessages(sessionId, messages, options);
  const exclusionRows = _loadSessionMessageExclusions(sessionId);
  return require('../../lib/session-messages-projection').applyExclusions(messages, { exclusionRows, filterCodexSynthetic });
}

function _applySessionMessageExclusionsFromRows(sessionId, messages, exclusionRows, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const filterCodexSynthetic = _shouldFilterCodexSyntheticMessages(sessionId, messages, options);
  return require('../../lib/session-messages-projection').applyExclusions(messages, {
    exclusionRows: Array.isArray(exclusionRows) ? exclusionRows : [],
    filterCodexSynthetic,
  });
}

function _resolveCanonicalRowSources(sessionId) {
  const id = String(sessionId || '').trim();
  const published = S.rowCursorRegistry.resolveSources(id);
  if (published) return published;
  const canonicalSessionId = _resolveOwnerCtmSessionId(id) || id;
  return {
    requestedId: id,
    canonicalSessionId,
    sources: [{ id: canonicalSessionId, reason: 'fallback', rank: 1, rowCount: 0, rowMaxTimestamp: '' }],
  };
}

function _sessionRowsFreshnessForSource(requestedSessionId, rowSourceId, opts = {}) {
  const sourceId = String(rowSourceId || requestedSessionId || '').trim();
  // knownRowCount: the off-thread page fetch already computed COUNT(*) over session_message_rows
  // (as page.total, in the read-pool worker). classifyDbConversationFreshness uses rowCount ONLY
  // for the hasRows (rowCount !== 0) gate; the freshness verdict itself is based on transcript
  // ingest/backfill cursors, so reuse the worker's count instead of re-running a slow
  // cold-page COUNT(*) on the main loop. When absent (no off-thread
  // total available), the published registry remains the only source of truth.
  const knownRowCount = (process.env.CTM_FRESHNESS_REUSE_PAGE_COUNT !== '0' && Number.isFinite(opts.knownRowCount))
    ? Number(opts.knownRowCount)
    : null;
  try {
    if (typeof S.dbModule.getSessionRowSourceCursorState === 'function') {
      const state = S.dbModule.getSessionRowSourceCursorState(sourceId, { knownRowCount });
      return {
        fresh: state.fresh === true,
        cacheFresh: state.fresh === true,
        state: state.state || (state.fresh ? 'fresh' : 'catching_up'),
        importedSize: Number(state.importedSize || 0),
        expectedSize: Number(state.expectedSize || 0),
        lagBytes: Number(state.lagBytes || 0),
        cursorLagBytes: Number(state.cursorLagBytes || 0),
        backfillLagBytes: Number(state.backfillLagBytes || 0),
        renderableTailBytes: Number(state.renderableTailBytes || 0),
        pendingEvents: Number(state.pendingEvents || 0),
        cursorLagEvents: Number(state.cursorLagEvents || 0),
        rowBackfillLastError: state.rowBackfillLastError || '',
        maxTranscriptEventId: Number(state.maxTranscriptEventId || 0),
        rowBackfillCursorEventId: Number(state.rowBackfillCursorEventId || 0),
        oldestLagMs: Number(state.oldestLagMs || 0),
        rowCount: Number(state.rowCount || 0),
      };
    }
  } catch {}
  // A mixed-version startup can briefly lack the registry API. Treat that window as pending;
  // never replace an unavailable O(1) oracle with a cold exact COUNT on the request thread.
  const rowCount = knownRowCount !== null ? knownRowCount : 0;
  const classified = S.classifyDbConversationFreshness({
    hasRows: rowCount > 0,
    rowCount,
    importedSize: 0,
    expectedSize: 0,
  });
  return classified;
}

function _catchupRequeueDebounceKey(sessionId, targetedSourceIds) {
  const sid = String(sessionId || '').trim();
  if (sid) return sid;
  if (Array.isArray(targetedSourceIds) && targetedSourceIds.length > 0) {
    return targetedSourceIds.map((id) => String(id || '').trim()).filter(Boolean).sort().join(',');
  }
  return '';
}

function _shouldDebounceCatchupRequeue(map, key, nowMs, minIntervalMs) {
  if (!key) return false;
  const last = map.get(key);
  return typeof last === 'number' && (nowMs - last) < minIntervalMs;
}

// Bounded LRU: Map iteration order is insertion order, so delete-then-set moves an existing key
// to the MRU end; once over the cap, the FIRST (oldest-queued) key is evicted. Keeps this map from
// growing unbounded across a long-running process with many distinct/churning source ids.
function _markCatchupRequeued(map, key, nowMs, maxEntries = CTM_CATCHUP_REQUEUE_DEBOUNCE_MAX_ENTRIES) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, nowMs);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function _queueConversationCatchUpIfNeeded(sessionId, freshness, reason, options = {}) {
  if (!freshness || (freshness.fresh === true && options.force !== true)) return false;
  const actionableStates = new Set([
    'catching_up',
    'rows_behind_cursor',
    'missing_import_watermark',
    'missing_rows',
    'missing_source',
  ]);
  const state = String(freshness.state || '');
  const shouldQueue = options.force === true || actionableStates.has(state);
  const targetedSourceIds = Array.isArray(options.sourceIds) ? options.sourceIds.filter(Boolean) : [];
  const priority = S.targetedConversationImportPriority(reason || 'session-db-catchup', options);
  const requestedMaxBytes = Number(
    options.maxBytesPerFile
    || process.env.CTM_TARGETED_CONVERSATION_IMPORT_INTERACTIVE_MAX_BYTES
    || 4 * 1024 * 1024
  );
  const maxBytesPerFile = Number.isFinite(requestedMaxBytes) && requestedMaxBytes > 0
    ? Math.max(256 * 1024, requestedMaxBytes)
    : 4 * 1024 * 1024;
  try {
    S.telemetry.track('session_messages_db_catchup_requested', {
      session_id: String(sessionId || '').slice(0, 8),
      reason: reason || '',
      freshness: freshness.state || '',
      imported_bytes: freshness.importedSize || 0,
      expected_bytes: freshness.expectedSize || 0,
      lag_bytes: freshness.lagBytes || 0,
      cursor_lag_bytes: freshness.cursorLagBytes || 0,
      pending_events: freshness.pendingEvents || 0,
      queued: shouldQueue,
      oldest_lag_ms: freshness.oldestLagMs || 0,
      targeted_sources: targetedSourceIds.length,
      priority,
      lane: priority === 'low' ? 'background-targeted' : 'interactive-targeted',
    });
  } catch { /* expected: best-effort telemetry emission; a track() failure must not block the catchup request evaluated below */ }
  if (!shouldQueue) return false;
  // Debounce: an explicit force refresh (e.g. no-cache reload) is a deliberate one-shot user
  // action, not the repeated background poll this guards against, so it bypasses the debounce the
  // same way it already bypasses the `shouldQueue` gate above.
  if (process.env.CTM_CATCHUP_REQUEUE_DEBOUNCE !== '0' && options.force !== true) {
    const debounceKey = _catchupRequeueDebounceKey(sessionId, targetedSourceIds);
    const nowMs = Date.now();
    const minIntervalMs = Math.max(0, Number(process.env.CTM_CATCHUP_REQUEUE_MIN_INTERVAL_MS) || 30000);
    if (_shouldDebounceCatchupRequeue(S._catchupRequeueLastQueuedAtMs, debounceKey, nowMs, minIntervalMs)) {
      return false;
    }
    _markCatchupRequeued(S._catchupRequeueLastQueuedAtMs, debounceKey, nowMs);
  }
  if (targetedSourceIds.length > 0) {
    void notifyConversation.requestTargetedConversationImport(
      targetedSourceIds,
      reason || 'session-db-catchup',
      { priority, maxBytesPerFile },
    ).catch(() => { /* expected: targeted import can be refused/error; the requestConversationImport() catchup call right below (and the periodic poll reconciler) still cover these sources on the next pass */ });
  }
  try { return notifyConversation.requestConversationImport(reason || 'session-db-catchup'); } catch { return false; }
}

async function _loadDirectSessionConversationMessages(sessionId) {
  if (!sessionId) return null;
  const ids = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  add(_resolveOwnerCtmSessionId(sessionId));
  add(sessionId);
  for (const source of S.rowCursorRegistry.resolveSources(sessionId)?.sources || []) add(source.id);

  for (const id of ids) {
    try {
      const rows = await apiSession2._fetchSessionMessagesArrayOffThread(id, { reason: 'direct-conversation' });
      if (Array.isArray(rows) && rows.length > 0) return rows;
    } catch (e) {
      console.error(`[session-messages] direct cache lookup error for ${String(id).slice(0, 8)}:`, e.message);
    }
  }
  return null;
}
exports._codexAgentIdFromRolloutPath = _codexAgentIdFromRolloutPath;
exports._publishedSessionExportMeta = _publishedSessionExportMeta;
exports.apiSessionExport = apiSessionExport;
exports._resolveOwnerCtmSessionId = _resolveOwnerCtmSessionId;
exports._resolveMemdaWatcherOwner = _resolveMemdaWatcherOwner;
exports._loadCompactSessionIdentityOffThread = _loadCompactSessionIdentityOffThread;
exports._loadCursorConversationOffThread = _loadCursorConversationOffThread;
exports._loadCursorLocalStoreMessagesForSession = _loadCursorLocalStoreMessagesForSession;
exports._messageExclusionSourceIds = _messageExclusionSourceIds;
exports._msgExclusionsSignatureFromRows = _msgExclusionsSignatureFromRows;
exports._loadSessionMessageExclusions = _loadSessionMessageExclusions;
exports._loadSessionMessageExclusionsOffThread = _loadSessionMessageExclusionsOffThread;
exports._peekSessionMessageExclusionsMemo = _peekSessionMessageExclusionsMemo;
exports._sessionHasCodexMessageSource = _sessionHasCodexMessageSource;
exports._messagesCarryCodexProvider = _messagesCarryCodexProvider;
exports._shouldFilterCodexSyntheticMessages = _shouldFilterCodexSyntheticMessages;
exports._applySessionMessageExclusions = _applySessionMessageExclusions;
exports._applySessionMessageExclusionsFromRows = _applySessionMessageExclusionsFromRows;
exports._resolveCanonicalRowSources = _resolveCanonicalRowSources;
exports._sessionRowsFreshnessForSource = _sessionRowsFreshnessForSource;
exports._catchupRequeueDebounceKey = _catchupRequeueDebounceKey;
exports._shouldDebounceCatchupRequeue = _shouldDebounceCatchupRequeue;
exports._markCatchupRequeued = _markCatchupRequeued;
exports._queueConversationCatchUpIfNeeded = _queueConversationCatchUpIfNeeded;
exports._loadDirectSessionConversationMessages = _loadDirectSessionConversationMessages;
