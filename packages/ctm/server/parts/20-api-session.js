const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const handleMemda = require('./04-handle-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const notifyConversation = require('./09-notify-conversation');
const scheduleRecent = require('./17-schedule-recent');
const loadCursor = require('./22-load-cursor');
const loadMessages = require('./23-load-messages');
const terminalTail = require('./28-terminal-tail');
const resolveMemda = require('./31-resolve-memda');
const sessionPayload = require('./44-session-payload');
const heartbeatToken = require('./46-heartbeat-token');
const path = require('path');
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;



// Thin wrapper over lib/standup-search-adapter.js — parses operators/phrases out of
// `q`, reads the CURRENT standup snapshot without triggering a rebuild (the
// standup materialized-snapshot protocol already keeps itself fresh; this route must not add a
// second rebuild trigger on the request path), partitions engine results into active/history,
// and applies the operator/phrase post-filters. Engine errors (including a known intermittent
// request-zone 500) are always turned into HTTP 200 { degraded:true } by
// buildStandupSearchResponse — this handler's own try/catch
// is a last-resort net for anything that escapes that contract (e.g. a malformed URL).
async function apiStandupSearch(req, res, url) {
  const startedAt = Date.now();
  try {
    if (!S.isStandupDeepSearchEnabled(process.env)) {
      S._standupSearchMetrics.disabledResponses += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache' });
      res.end(JSON.stringify({ disabled: true, active: [], history: [] }));
      return;
    }
    const q = url.searchParams.get('q') || '';
    // Read-only: _standupMaterialized.snapshot is whatever the background materialized-rebuild
    // protocol last produced (see _standupSnapshotForRequest) — this route never calls
    // _refreshStandupMaterializedSnapshot itself, so a search never forces a standup rebuild.
    const snapshot = S._standupMaterialized.snapshot;
    const response = await S.buildStandupSearchResponse({
      query: q,
      snapshot,
      // A fleet standup search fans out over the pool's own searched sessions. A
      // FORWARDED leg (X-CTM-Forwarded-By / X-CTM-Machine) is never a fleet request, so a box
      // answering the hub's fan-out stays local — hence isFleetRequest, not a raw scope read.
      searchFn: require('../../lib/fleet-session-lists').isFleetRequest(req, url)
        ? (searchQuery, searchOpts) => require('../../lib/fleet-session-lists').searchFleet(S.sessionMessagesApi.buildSessionSearchResponse, searchQuery, searchOpts)
        : S.sessionMessagesApi.buildSessionSearchResponse,
      limit: 60,
      includeSemantic: false,
    });
    S._standupSearchMetrics.record(Date.now() - startedAt, response);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache' });
    res.end(JSON.stringify(response));
  } catch (e) {
    console.error('[standup-search] adapter error:', e.stack || e.message || e);
    S._standupSearchMetrics.record(Date.now() - startedAt, { degraded: true });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ degraded: true, error: e.message || 'standup search failed', active: [], history: [] }));
  }
}

async function apiSessionAttentionDismiss(req, res, url, encodedSessionId) {
  try {
    const sessionId = decodeURIComponent(String(encodedSessionId || '')).trim();
    if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'missing_session_id' });
    const body = await S.readMobileJsonBody(req, 16 * 1024);
    const dismissed = body?.dismissed !== false;
    const now = Date.now();
    const session = S.sessions.get(sessionId) || null;
    let task = null;
    try { task = S.dbModule.getStartupTask?.(sessionId) || null; } catch {}
    if (!session && !task) {
      return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'session_not_found' });
    }
    const taskLastInputAt = completeRestore._attentionMarkerMs(task?.last_user_prompt_input_at || task?.lastUserPromptInputAt, now, session, 'lastUserPromptInputAt');
    const liveMarkers = completeRestore._sessionAttentionMarkers(session || {});
    const dismissedInputAt = dismissed
      ? (liveMarkers.lastInputAt || taskLastInputAt || 0)
      : 0;
    const dismissedAt = dismissed ? now : 0;
    if (session) {
      completeRestore._setSessionAttentionFields(session, {
        dismissedAt,
        dismissedInputAt,
        lastInputAt: liveMarkers.lastInputAt || taskLastInputAt || 0,
      });
    }
    try {
      S.dbModule.updateStartupTaskAttentionDismissal?.(sessionId, {
        dismissed,
        dismissedAt,
        dismissedInputAt,
      });
    } catch (e) {
      console.error('[attention-dismiss] persist error:', e.message);
      return handleMemda.sendJsonResponse(res, 500, { ok: false, error: 'persist_failed', message: e.message });
    }
    wsOutbound.recordSessionDiagnostic(sessionId, dismissed ? 'attention-dismissed' : 'attention-restored', {
      dismissedAt,
      dismissedInputAt,
    });
    heartbeatToken.broadcastSessionList(true, { reason: 'session-attention' });
    sessionPayload.broadcastDataChanged('sessions', 'update');
    sessionPayload.broadcastDataChanged('standup', 'update');
    const markers = completeRestore._sessionAttentionMarkers(session || {
      attentionDismissedAt: dismissedAt,
      attentionDismissedInputAt: dismissedInputAt,
      lastUserPromptInputAt: taskLastInputAt,
    }, now);
    // Targeted broadcast so OTHER clients (esp. the phone) apply the dismissal
    // instantly without waiting for a full standup refetch. The phone consumes this
    // via mergeAttentionDismissalPayload(); a missed push is still reconciled by the
    // standup feed on its next refresh (broadcastDataChanged above + reconnect-refresh).
    try {
      const adPayload = JSON.stringify({
        type: 'attention-dismiss',
        id: sessionId,
        dismissed,
        attentionDismissedActive: markers.active,
        attention_dismissed_active: markers.active,
        attentionDismissedAt: markers.dismissedAt || 0,
        attention_dismissed_at: markers.dismissedAt || 0,
        attentionDismissedInputAt: markers.dismissedInputAt || 0,
        attention_dismissed_input_at: markers.dismissedInputAt || 0,
        lastUserPromptInputAt: markers.lastInputAt || taskLastInputAt || 0,
        last_user_prompt_input_at: markers.lastInputAt || taskLastInputAt || 0,
      });
      for (const client of S.wss.clients) { if (client.readyState === 1) wsOutbound._wsSend(client, adPayload); }
    } catch (e) { console.error('[attention-dismiss] broadcast error:', e.message); }
    return handleMemda.sendJsonResponse(res, 200, {
      ok: true,
      sessionId,
      dismissed,
      attentionDismissedAt: markers.dismissedAt || 0,
      attention_dismissed_at: markers.dismissedAt || 0,
      attentionDismissedInputAt: markers.dismissedInputAt || 0,
      attention_dismissed_input_at: markers.dismissedInputAt || 0,
      lastUserPromptInputAt: markers.lastInputAt || taskLastInputAt || 0,
      last_user_prompt_input_at: markers.lastInputAt || taskLastInputAt || 0,
      attentionDismissedActive: markers.active,
      attention_dismissed_active: markers.active,
    });
  } catch (e) {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'bad_request', message: e.message });
  }
}

async function apiRecentSessions(req, res, url) {
  // A forwarded request
  // says owner=self and is answered from the `|self` variant (this host's owned rows only,
  // filtered before the limit). Absent -> today's path, byte for byte. Anything else -> 400.
  const owner = S.sessionMessagesApi.normalizeOwnerFilter(url.searchParams.get('owner'));
  // `sendJsonResponse`, not a hand-rolled body: this route is guarded against doing any
  // per-request serialization on the request path.
  if (!owner.ok) return handleMemda.sendJsonResponse(res, 400, { error: 'owner_invalid' });
  if (!S._RECENT_PUBLISHED_CATALOG_ENABLED) return S.sessionMessagesApi._apiRecentSessionsLegacy(req, res, url);
  const startedAt = S.performance.now();
  const limit = scheduleRecent._rememberRecentCatalogLimit(url.searchParams.get('limit') || 50);
  const forceRescan = url.searchParams.get('rescan') === '1';
  scheduleRecent._schedulePersistedRecentSessionsLoad();

  const now = Date.now();
  const cacheFresh = Array.isArray(S._recentSessionsCache)
    && now - S._recentSessionsCacheTime < S._RECENT_SESSIONS_CACHE_TTL;
  if (forceRescan) {
    scheduleRecent._scheduleRecentSessionsFullRescan(limit);
  } else if (!cacheFresh) {
    scheduleRecent._scheduleRecentSessionsRebuild({ force: !Array.isArray(S._recentSessionsCache) || S._recentSessionsCache.length === 0 });
  }
  if (S._recentCatalogPublished.generation !== S._recentCatalogGeneration) scheduleRecent._scheduleRecentCatalogBuild();

  const stale = forceRescan || !cacheFresh || S._recentCatalogPublished.generation !== S._recentCatalogGeneration;
  // `|self` first, then the all-variant — a sound fallback because the builder emits no
  // self variant exactly when no foreign-owned row exists (the all-variant IS the self answer then).
  const ownerSuffix = owner.owner === 'self' ? '|self' : '';
  let body = S._recentCatalogPublished.variants.get(`${limit}|${stale ? 1 : 0}${ownerSuffix}`);
  if (!body && ownerSuffix) body = S._recentCatalogPublished.variants.get(`${limit}|${stale ? 1 : 0}`);
  if (!body && S._recentCatalogPublished.generation > 0) {
    body = S._recentCatalogPublished.variants.get(`${limit}|1${ownerSuffix}`)
      || (ownerSuffix ? S._recentCatalogPublished.variants.get(`${limit}|1`) : undefined);
  }
  if (body) {
    S._recentCatalogMetrics.hits += 1;
    if (stale) S._recentCatalogMetrics.staleHits += 1;
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Recent-Cache': stale ? 'stale' : 'published',
      'X-Recent-Catalog-Generation': String(S._recentCatalogPublished.generation),
      'X-Recent-Request-Cpu-Ms': (S.performance.now() - startedAt).toFixed(3),
    });
    res.end(body);
    return;
  }

  const initialDeadlineExpired = S._recentCatalogPublished.variants.size === 0
    && Date.now() - S._recentCatalogStartedAt >= 30_000;
  if (S._recentCatalogDegraded || initialDeadlineExpired) {
    if (!S._recentCatalogDegraded) {
      S._recentCatalogDegraded = true;
      console.warn('[recent-catalog] initial publication deadline expired; serving degraded last-good catalog');
    }
    return S.sessionMessagesApi._apiRecentSessionsLegacy(req, res, url, { catalogDegraded: true });
  }

  S._recentCatalogMetrics.misses += 1;
  S._recentCatalogMetrics.pendingResponses += 1;
  scheduleRecent._scheduleRecentCatalogBuild();
  res.writeHead(202, {
    'Content-Type': 'application/json',
    'Retry-After': '1',
    'X-Recent-Cache': 'pending',
    'X-Recent-Request-Cpu-Ms': (S.performance.now() - startedAt).toFixed(3),
  });
  res.end(S._RECENT_CATALOG_PENDING_BUFFER);
}

function _recentStreamEventsForConversation(sessionId, limit = 200) {
  const identity = _resolveSessionTimelineIdentity(sessionId);
  return S.collectTimelineStreamEvents(identity, {
    limit,
    getRecentEvents: (lookupId, lookupLimit) => _getRecentStreamEventsForTimelineId(lookupId, lookupLimit),
  });
}

function _resolveSessionTimelineIdentity(sessionId) {
  const requestedId = String(sessionId || '').trim();
  const live = S.sessions.get(requestedId) || null;
  const published = S.rowCursorRegistry.resolveSources(requestedId);
  const ctmSessionId = String(published?.canonicalSessionId || requestedId).trim();
  const add = (set, value) => {
    const id = String(value || '').trim();
    if (id) set.add(id);
  };
  const agentSessionIds = new Set();
  add(agentSessionIds, live?._claudeSessionId);
  add(agentSessionIds, live?._providerResumeId);
  add(agentSessionIds, live?.agentSessionId);
  add(agentSessionIds, live?.agent_session_id);
  for (const id of live?.agentSessionIds || live?.agent_session_ids || []) add(agentSessionIds, id);
  for (const source of published?.sources || []) {
    if (String(source?.id || '') !== ctmSessionId) add(agentSessionIds, source?.id);
  }
  const conversationSourceIds = new Set(agentSessionIds);
  add(conversationSourceIds, ctmSessionId);
  add(conversationSourceIds, requestedId);
  const streamLookupIds = new Set();
  add(streamLookupIds, requestedId);
  add(streamLookupIds, ctmSessionId);
  for (const id of agentSessionIds) add(streamLookupIds, id);
  return {
    requestedId,
    ctmSessionId,
    agentSessionIds: [...agentSessionIds],
    conversationSourceIds: [...conversationSourceIds],
    streamLookupIds: [...streamLookupIds],
    hasDbIdentity: false,
    publishedGeneration: Number(published?.generation) || 0,
  };
}

function _publicTimelineIdentity(identity) {
  if (!identity) return null;
  return {
    requestedId: identity.requestedId || '',
    ctmSessionId: identity.ctmSessionId || '',
    agentSessionIds: Array.isArray(identity.agentSessionIds) ? identity.agentSessionIds : [],
    conversationSourceIds: Array.isArray(identity.conversationSourceIds) ? identity.conversationSourceIds : [],
    streamLookupIds: Array.isArray(identity.streamLookupIds) ? identity.streamLookupIds : [],
    hasDbIdentity: !!identity.hasDbIdentity,
  };
}

function _getRecentStreamEventsForTimelineId(sessionId, limit = 200) {
  try {
    if (S._sessionCapture && typeof S._sessionCapture.getRecentEvents === 'function') {
      return S._sessionCapture.getRecentEvents(sessionId, limit) || [];
    }
  } catch (e) {
    console.error('[session-messages] stream capture lookup error:', e.message);
  }

  try {
    if (!S._sessionStream || typeof S._sessionStream.getRecentEvents !== 'function') return [];
    let agentId = sessionId;
    const ctmSession = S.sessions.get(sessionId);
    if (ctmSession && ctmSession._claudeSessionId) agentId = ctmSession._claudeSessionId;
    return S._sessionStream.getRecentEvents(agentId, limit) || [];
  } catch (e) {
    console.error('[session-messages] stream tail lookup error:', e.message);
    return [];
  }
}

function _hotSummaryForSession(sessionId, turns = 3, identity = null) {
  const resolved = identity || _resolveSessionTimelineIdentity(sessionId);
  const ids = resolved?.streamLookupIds?.length ? resolved.streamLookupIds : [sessionId];
  const seen = new Set();
  for (const id of ids) {
    const lookupId = String(id || '').trim();
    if (!lookupId || seen.has(lookupId)) continue;
    seen.add(lookupId);
    try {
      const summary = S._sessionCapture && typeof S._sessionCapture.getSummary === 'function'
        ? S._sessionCapture.getSummary(lookupId, turns)
        : (S._sessionStream && typeof S._sessionStream.getSummary === 'function'
            ? S._sessionStream.getSummary(lookupId, turns)
            : null);
      if (summary) {
        return {
          ...summary,
          summaryLookupId: lookupId,
        };
      }
    } catch (e) {
      console.error('[session-summary] hot lookup error:', e.message);
    }
  }
  return null;
}

function _mergeSessionMessagesWithStreamTail(sessionId, messages, options = {}) {
  const baseMessages = Array.isArray(messages) ? messages : [];
  const identity = _resolveSessionTimelineIdentity(sessionId);
  if (options.disabled || baseMessages.length === 0 && !options.allowEmptyBase) {
    return { messages: baseMessages, added: 0, identity };
  }
  const events = S.collectTimelineStreamEvents(identity, {
    limit: options.limit || 200,
    getRecentEvents: (lookupId, lookupLimit) => _getRecentStreamEventsForTimelineId(lookupId, lookupLimit),
  });
  if (!events.length) return { messages: baseMessages, added: 0, identity, streamEventCount: 0 };
  const selectedEvents = typeof options.eventFilter === 'function'
    ? events.filter((event) => options.eventFilter(event) === true)
    : events;
  if (!selectedEvents.length) {
    return { messages: baseMessages, added: 0, identity, streamEventCount: events.length };
  }
  return {
    ...S.mergeMessagesWithStreamEvents(baseMessages, selectedEvents),
    identity,
    streamEventCount: events.length,
  };
}

function _sourceWithStreamTail(source, added) {
  if (!added) return source;
  const base = source || 'conversation-cache';
  return base.includes('stream-tail') ? base : `${base}+stream-tail`;
}

function _sessionConversationSourceIdFromPath(filePath) {
  return loadCursor._codexAgentIdFromRolloutPath(filePath)
    || path.basename(filePath || '').replace(/\.jsonl(\.bak)?$/, '');
}

async function _conversationImportPathInfo(filePath) {
  const inputPath = String(filePath || '');
  if (!inputPath) return null;
  const livePath = inputPath.endsWith('.jsonl.bak') ? inputPath.slice(0, -4) : inputPath;
  const candidates = [...new Set([inputPath, livePath, `${livePath}.bak`])];
  const stats = await S._mainTranscriptReads.statPaths(candidates);
  if (!stats || candidates.some((p) => !stats.has(p) || stats.get(p).state === 'error')) return null;
  const liveExists = stats.get(livePath).exists;
  const importPath = liveExists ? livePath : inputPath;
  let effectiveSize = 0;
  if (!stats.get(importPath)?.exists) return null;
  effectiveSize += stats.get(importPath).size || 0;
  if (!importPath.endsWith('.jsonl.bak')) {
    if (stats.get(`${importPath}.bak`)?.exists) effectiveSize += stats.get(`${importPath}.bak`).size || 0;
  }
  return {
    importPath,
    sourceId: _sessionConversationSourceIdFromPath(importPath),
    effectiveSize,
  };
}

function _transcriptProviderMapForSession(sessionId) {
  const map = {};
  try {
    const identity = S.dbModule.getSessionIdentity(sessionId);
    const fallbackProvider = S.normalizeAgentType(identity?.ctm?.provider || '') || identity?.ctm?.provider || '';
    for (const row of identity?.agents || []) {
      if (!row?.agent_session_id) continue;
      map[row.agent_session_id] = S.normalizeAgentType(row.provider || fallbackProvider || '') || row.provider || fallbackProvider || '';
    }
  } catch {}
  return map;
}

function _transcriptLookupIdsForSession(sessionId, extraIds = []) {
  const ids = new Set();
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean) ids.add(clean);
  };
  add(sessionId);
  add(loadCursor._resolveOwnerCtmSessionId(sessionId));
  for (const id of extraIds || []) add(id);
  try {
    const identity = _resolveSessionTimelineIdentity(sessionId);
    add(identity?.ctmSessionId);
    for (const id of identity?.agentSessionIds || []) add(id);
    for (const id of identity?.conversationSourceIds || []) add(id);
    for (const id of identity?.streamLookupIds || []) add(id);
  } catch {}
  try {
    for (const id of S.transcriptSourceIds(S.dbModule.getDb(), sessionId, [...ids]) || []) add(id);
  } catch {}
  return [...ids];
}

function _transcriptFallbackMaxRows() {
  return Math.max(50, Number(process.env.CTM_MAIN_TRANSCRIPT_FALLBACK_ROWS) || 200);
}
async function _loadTranscriptStoreMessagesOffThread(sessionId, extraIds = []) {
  if (!runCtm._getReadPoolClient()) {
    pdbOwner._markConversationFreshnessDebt(sessionId, { reason: 'transcript-store-read-unavailable' }, 'READ_POOL_UNAVAILABLE');
    return [];
  }
  if (S._transcriptBoundedBreaker.isOpen(Date.now())) {
    return S._degradedOperations.degradeInsteadOfMain(
      'loadTranscriptMessagesBounded',
      [],
      'breaker_open',
    ).value;
  }
  let ids;
  try {
    ids = _transcriptLookupIdsForSession(sessionId, extraIds);
  } catch (e) {
    console.error('[session-messages] transcript store lookup error:', e.message);
    return [];
  }
  if (!ids.length) return [];
  const messages = await scheduleRecent._offthreadRead({
    breaker: S._transcriptBoundedBreaker,
    op: 'loadTranscriptMessagesBounded',
    payload: { dbPath: S.dbModule.getDbPath(), ids, maxRows: _transcriptFallbackMaxRows() },
    timeoutMs: Math.max(1000, Number(process.env.CTM_TRANSCRIPT_BOUNDED_TIMEOUT_MS) || 15000),
    onSuccess: (res) => ((res && res.messages) || []),
    onFail: () => S._degradedOperations.degradeInsteadOfMain(
      'loadTranscriptMessagesBounded',
      [],
      'worker_failure',
    ).value,
  });
  return Array.isArray(messages) ? messages : [];
}

// Catch up a session's transcript_events from its JSONL tail, then return the session's
// current durable transcript messages.
//
// The heavy ingest (ingestJsonlFile) is dispatched to the db-owner WORKER and NOT awaited:
// on a cold, sync-backed DB a single ingest statement can fsync-stall for many seconds,
// and running it inline on the main thread froze the event loop (observed: a 24s main-thread
// hold during the cold boot/restore storm). Instead we return whatever is already durable in
// transcript_events immediately (stale-then-fresh) and let the worker append the new tail in
// the background; the next message poll reads the freshly-ingested rows from the main thread's
// own WAL-connected handle. Deduped per session so polling can't pile up catch-ups.
//
// When the owner worker is unavailable, preserve freshness debt and defer ingestion.
// async: the "already durable" read below runs on the read pool, not the main loop. Every real
// caller is already in an async request/timeline path and awaits the result; the one fire-and-forget
// caller (the apiSessionPrompts stale-nudge) passes scheduleOnly and returns before any await, so its
// probed sync cost is unchanged. The whole body stays inside the try/catch, so the promise never rejects.
async function _catchUpTranscriptStoreForSession(sessionId, filePaths, options = {}) {
  const ownerId = loadCursor._resolveOwnerCtmSessionId(sessionId) || sessionId;
  // Always let source-cursor ingest check the live JSONL. A count-based "rows complete" skip caused
  // giant sessions to freeze their history at an old row watermark while the source file kept growing.
  // ingestJsonlFile is byte-cursor/idempotent, so the no-op case is cheap and correctness stays tied
  // to source freshness instead of a retired legacy high-water mark.
  const dedupeKey = String(ownerId || sessionId || '');
  try {
    const worker = pdbOwner._getCtmDbWorkerClient();
    if (worker && dedupeKey) {
      if (!pdbOwner._dbOwnerIngestParked() && !S._transcriptCatchUpInFlight.has(dedupeKey)) {
        S._transcriptCatchUpInFlight.add(dedupeKey);
        runCtm._runCtmDbWorkerOp('catchUpTranscriptFiles', {
          sessionId: ownerId,
          filePaths,
          providerByAgentId: _transcriptProviderMapForSession(sessionId),
          maxBytesPerFile: options.maxBytesPerFile || S.LARGE_SESSION_TAIL_READ_BYTES,
          catchUpBudgetMs: options.catchUpBudgetMs || Math.max(0, Number(S.serverConfig.CTM_TRANSCRIPT_CATCHUP_BUDGET_MS || 5000)),
          ingestBudgetMs: options.ingestBudgetMs,
          maxFilesPerRun: options.maxFilesPerRun,
          transcriptRowsBackfillLimit: options.transcriptRowsBackfillLimit,
        }, {
          timeoutMs: Math.max(30 * 1000, Number(process.env.CTM_TRANSCRIPT_CATCHUP_WORKER_TIMEOUT_MS || 2 * 60 * 1000)),
          bestEffort: true,
          priority: 'low',
        }).then((result) => {
          pdbOwner._clearConversationFreshnessDebt(sessionId);
          const rowDelta = Number(result?.sessionRowsBackfilled || result?.sessionRowsInserted || 0) || 0;
          try {
            S.telemetry.track('session_messages_transcript_store_catchup', {
              session_id: String(sessionId || '').slice(0, 8),
              reason: options.reason || '',
              inserted: result?.inserted || 0,
              session_rows: rowDelta,
              parsed: result?.parsed || 0,
              bytes_read: result?.bytesRead || 0,
              failed: result?.failed || 0,
              cold_backfill_files: result?.coldBackfillFiles || 0,
              offloaded: 1,
            });
          } catch {}
          if (rowDelta > 0) {
            notifyConversation._notifyConversationUpdated(ownerId, {
              ctmSessionId: ownerId,
              sourceId: sessionId,
              inserted: rowDelta,
              reason: options.reason || 'transcript-store-catchup',
            });
          }
        }).catch((e) => {
          pdbOwner._markConversationFreshnessDebt(sessionId, {
            reason: options.reason || 'transcript-store-catchup',
            maxBytesPerFile: options.maxBytesPerFile || S.LARGE_SESSION_TAIL_READ_BYTES,
          }, e && (e.code || e.message));
          console.error('[session-messages] transcript store catch-up (worker) failed:', e.message);
        }).finally(() => {
          S._transcriptCatchUpInFlight.delete(dedupeKey);
        });
      }
      // scheduleOnly callers (the apiSessionPrompts stale-nudge) only want the background worker op
      // kicked off — they discard the returned messages. Skip the
      // transcript-store DB read (a throwaway blob read on the prompt request
      // path, part of the apiSessionPrompts I/O-wait freeze) for them.
      if (options.scheduleOnly) {
        return { inserted: 0, parsed: 0, bytesRead: 0, failed: 0, scheduled: true, messages: [] };
      }
      // Return what is already durable; the worker fills the new tail for the next poll. Read it on
      // the read pool — this is the `transcript-store:bounded-fallback` block that ate 26.8s of main
      // loop, and doing it here (on the db-worker-available path) is precisely when we must NOT.
      const messages = await _loadTranscriptStoreMessagesOffThread(sessionId);
      return { inserted: 0, parsed: 0, bytesRead: 0, failed: 0, scheduled: true, messages };
    }

    pdbOwner._markConversationFreshnessDebt(sessionId, {
      reason: options.reason || 'transcript-store-catchup',
      maxBytesPerFile: options.maxBytesPerFile || S.LARGE_SESSION_TAIL_READ_BYTES,
    }, runCtm._getReadPoolClient() ? 'DB_WORKER_UNAVAILABLE' : 'READ_POOL_UNAVAILABLE');
    return { inserted: 0, parsed: 0, bytesRead: 0, failed: 1, scheduled: false, messages: [], unavailable: true };
  } catch (e) {
    console.error('[session-messages] transcript store catch-up failed:', e.message);
    try {
      S.telemetry.track('session_messages_transcript_store_catchup_failed', {
        session_id: String(sessionId || '').slice(0, 8),
        reason: options.reason || '',
        error: e.message,
      });
    } catch {}
    return { inserted: 0, parsed: 0, bytesRead: 0, failed: 1, messages: [] };
  }
}

async function _refreshStaleCacheFromJsonlTail(sessionId, filePaths, staleCacheDetails, options = {}) {
  const staleIds = new Set((staleCacheDetails?.staleSourceIds || []).map(id => String(id || '').trim()).filter(Boolean));
  if (staleIds.size === 0 || !Array.isArray(filePaths) || filePaths.length === 0) return null;

  const seenImportPaths = new Set();
  const deferredSourceIds = new Set();

  for (const filePath of filePaths) {
    const info = await _conversationImportPathInfo(filePath);
    if (!info || !info.sourceId || !staleIds.has(info.sourceId)) continue;
    if (seenImportPaths.has(info.importPath)) continue;
    seenImportPaths.add(info.importPath);

    // Request paths never parse provider files or write rows. A watcher observation is only a
    // wake-up hint; the source coalescer retains one trailing request and the DB-owner adapter
    // performs the same bounded incremental reconciliation for every source size.
    deferredSourceIds.add(info.sourceId);
  }

  if (deferredSourceIds.size > 0) {
    try {
      void notifyConversation.requestTargetedConversationImport([...deferredSourceIds], 'on-demand-stale-tail-deferred', {
        cursorOnly: false,
        priority: options.priority || 'high',
      }).catch(() => { /* expected: import request can be refused/error; the source coalescer (see comment above) retains one trailing request per source, so the next watcher wake-up or reconciliation pass still picks it up */ });
    } catch { /* expected: same as above — a synchronous throw from the request call itself leaves the trailing-request coalescer to catch up on the next pass */ }
  }
  return {
    imported: 0,
    skippedLargeDelta: 0,
    deferredToWorker: deferredSourceIds.size,
    refreshedBytes: 0,
  };
}

function _latestMessageTimestampMs(messages) {
  return S.latestTimelineTimestampMs(messages);
}

function _isCodexRolloutFilePath(filePath) {
  const fp = String(filePath || '');
  return !!(S.codexRolloutIdFromPath(fp) || fp.includes(`${path.sep}.codex${path.sep}sessions${path.sep}`));
}


function _timelineFreshnessForSource(source, cacheFresh) {
  const s = String(source || '');
  if (s.includes('stream-tail')) return 'hot-tail';
  if (cacheFresh === true) return 'durable';
  if (s.includes('jsonl') || s.includes('file-tail') || s.includes('transcript-store') || s.includes('transcript-events-tail')) return 'durable';
  return 'stale-durable';
}

function _finalizeConversationTimelineProjection(sessionId, messages, details = {}, options = {}) {
  const baseMessages = Array.isArray(messages) ? messages : [];
  const merge = options.includeStreamTail === false
    ? { messages: baseMessages, added: 0, identity: _resolveSessionTimelineIdentity(sessionId), streamEventCount: 0 }
    : _mergeSessionMessagesWithStreamTail(sessionId, baseMessages, {
        allowEmptyBase: true,
        limit: options.streamLimit || 200,
      });
  const visibleMessages = loadCursor._applySessionMessageExclusions(sessionId, merge.messages, { codexSynthetic: true }) || [];
  const visibleBaseMessages = loadCursor._applySessionMessageExclusions(sessionId, baseMessages, { codexSynthetic: true }) || [];
  const streamTailAdded = Math.max(0, visibleMessages.length - visibleBaseMessages.length);
  const source = streamTailAdded > 0
    ? _sourceWithStreamTail(details.source || 'conversation-cache', streamTailAdded)
    : (details.source || 'none');
  return {
    ok: visibleMessages.length > 0,
    messages: visibleMessages,
    source,
    timelineFreshness: _timelineFreshnessForSource(source, details.cacheFresh),
    streamTailAdded,
    streamEventCount: merge.streamEventCount || 0,
    timelineIdentity: merge.identity || _resolveSessionTimelineIdentity(sessionId),
    cacheDetails: details.cacheDetails || null,
    cacheAvailable: details.cacheAvailable === true,
    cacheFresh: details.cacheFresh === true,
    stale: details.cacheFresh === false,
    partial: details.partial === true,
    totalFiles: details.totalFiles || 0,
    loadedBytes: details.loadedBytes || 0,
    totalBytes: details.totalBytes || 0,
  };
}

async function _loadConversationTimelineProjection(sessionId, options = {}) {
  const projectEntry = options.projectEntry || '';
  const reason = options.reason || 'timeline-projection';
  const allowFileRepair = options.allowFileRepair === true;
  let cacheDetails = null;
  let messages = [];
  let source = 'none';
  let cacheFresh = false;
  let cacheAvailable = false;
  let partial = false;
  let loadedBytes = 0;
  let totalBytes = 0;
  let totalFiles = 0;
  const hasReadPool = !!runCtm._getReadPoolClient();

  try {
    cacheDetails = await loadMessages._loadMessagesFromCacheDetailed(sessionId, {
      allowStale: true,
      reason,
    });
    cacheAvailable = cacheDetails?.cacheAvailable === true;
    cacheFresh = cacheDetails?.cacheFresh === true;
    if (Array.isArray(cacheDetails?.messages) && cacheDetails.messages.length > 0) {
      messages = loadCursor._applySessionMessageExclusions(sessionId, cacheDetails.messages, { codexSynthetic: true }) || [];
      source = cacheFresh ? 'conversation-cache' : 'conversation-cache-stale';
    }
  } catch (e) {
    console.error(`[session-timeline] ${reason} cache lookup error:`, e.message);
  }

  if (!messages.length) {
    try {
      const direct = await loadCursor._loadDirectSessionConversationMessages(sessionId);
      if (Array.isArray(direct) && direct.length > 0) {
        messages = loadCursor._applySessionMessageExclusions(sessionId, direct, { codexSynthetic: true }) || [];
        source = 'conversation-cache-direct';
        cacheAvailable = true;
        cacheFresh = false;
      }
    } catch (e) {
      console.error(`[session-timeline] ${reason} direct cache lookup error:`, e.message);
    }
  }

  try {
    const transcriptMessages = await _loadTranscriptStoreMessagesOffThread(sessionId);
    if (Array.isArray(transcriptMessages) && transcriptMessages.length > 0) {
      const merged = loadCursor._applySessionMessageExclusions(
        sessionId,
        S.mergeMessageLists(messages, transcriptMessages),
        { codexSynthetic: true }
      ) || [];
      const addsRows = merged.length > messages.length;
      const newer = _latestMessageTimestampMs(merged) > _latestMessageTimestampMs(messages);
      if (!messages.length || addsRows || newer) {
        messages = merged;
        source = source === 'none' ? 'transcript-store' : `${source}+transcript-store`;
        cacheFresh = cacheFresh && !newer;
      }
    }
  } catch (e) {
    console.error(`[session-timeline] ${reason} transcript store lookup error:`, e.message);
  }

  let filePaths = [];
  try { filePaths = await loadMessages._resolveAllSessionFilesOffThread(sessionId, projectEntry, { origin: 'conversation-timeline' }); } catch (e) {
    console.error(`[session-timeline] ${reason} file resolve error:`, e.message);
  }
  totalFiles = filePaths.length;
  const fileStats = await S._mainTranscriptReads.statPaths(filePaths);
  totalBytes = fileStats
    ? [...fileStats.values()].reduce((sum, stat) => sum + Number(stat?.size || 0), 0)
    : 0;

  const shouldRepairFromFiles = allowFileRepair && filePaths.length > 0 && (!cacheFresh || !messages.length || options.forceFileTail);
  if (shouldRepairFromFiles && (!hasReadPool || !fileStats)) partial = true;
  if (shouldRepairFromFiles && cacheDetails?.messages?.length) {
    try {
      await _refreshStaleCacheFromJsonlTail(sessionId, filePaths, cacheDetails, { priority: 'high' });
    } catch (e) {
      console.error(`[session-timeline] ${reason} cache tail refresh error:`, e.message);
    }
  }

  if (shouldRepairFromFiles && hasReadPool) {
    try {
      const transcriptRefresh = await _catchUpTranscriptStoreForSession(sessionId, filePaths, {
        reason,
        maxBytesPerFile: options.maxBytesPerFile || S.LARGE_SESSION_TAIL_READ_BYTES,
      });
      if (transcriptRefresh.messages?.length) {
        const merged = loadCursor._applySessionMessageExclusions(
          sessionId,
          S.mergeMessageLists(messages, transcriptRefresh.messages),
          { codexSynthetic: true }
        ) || [];
        const addsRows = merged.length > messages.length;
        const newer = _latestMessageTimestampMs(merged) > _latestMessageTimestampMs(messages);
        if (!messages.length || addsRows || newer || (transcriptRefresh.inserted || 0) > 0) {
          messages = merged;
          source = source === 'none'
            ? 'transcript-events-tail'
            : _sourceWithStreamTail(`${source}+transcript-events-tail`, 0);
          cacheFresh = false;
          partial = true;
          loadedBytes = Math.max(loadedBytes, transcriptRefresh.bytesRead || 0);
        }
      }
    } catch (e) {
      console.error(`[session-timeline] ${reason} transcript tail error:`, e.message);
    }
  }

  if (!messages.length) {
    try {
      const cursorFallback = await loadCursor._loadCursorLocalStoreMessagesForSession(sessionId);
      if (Array.isArray(cursorFallback?.messages) && cursorFallback.messages.length > 0) {
        messages = loadCursor._applySessionMessageExclusions(sessionId, cursorFallback.messages) || [];
        source = cursorFallback.source || 'cursor-local-store';
        cacheAvailable = true;
        cacheFresh = true;
        partial = false;
      }
    } catch (e) {
      console.error(`[session-timeline] ${reason} cursor local store lookup error:`, e.message);
    }
  }

  return _finalizeConversationTimelineProjection(sessionId, messages, {
    source,
    cacheDetails,
    cacheAvailable,
    cacheFresh,
    partial,
    loadedBytes,
    totalBytes,
    totalFiles,
  }, {
    includeStreamTail: options.includeStreamTail !== false,
    streamLimit: options.streamLimit || 200,
  });
}

async function apiSessionRuntimeDiagnostics(req, res, url) {
  void req;
  const sessionId = url.searchParams.get('id');
  const limit = Math.max(0, Math.min(1000, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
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
  getHeadless._focusConversationRecovery(sessionId);
  const source = await resolveMemda._resolveMemdaHistorySourceOffThread(sessionId);
  if (!source?.jsonlPath) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Runtime diagnostics are only available for Memda sessions with a transcript.' }));
    return;
  }
  let projected = null;
  try {
    projected = await runCtm._runReadPoolOp('extractMemdaRuntimeDiagnostics', {
      path: source.jsonlPath,
      limit,
    }, { timeoutMs: 10_000, telemetryReason: 'memda-runtime-diagnostics' });
  } catch {}
  if (!projected?.found || !projected.diagnostics) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Runtime diagnostics are only available for Memda sessions with a transcript.' }));
    return;
  }
  const diagnostics = projected.diagnostics;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    sessionId,
    source: {
      ctmSessionId: source.ctmSessionId,
      agentSessionId: source.agentSessionId,
      chatSessionId: source.chatSessionId,
      jsonlPath: source.jsonlPath,
    },
    diagnostics,
    sessionGeometry: S.sessionGeometryAuthority.diagnostics(sessionId),
    sessionBaseline: S.sessionBaselineAuthority.diagnostics(sessionId),
  }));
}

// GET /api/session/:id/scrollback?fromRow=<int>&count=<int> -- pages rows out of the durable
// scrollback archive (lib/scrollback-archive-store.js). Reading a shard means readFile + gunzip
// of up to a few MB, so this NEVER touches the filesystem on the main thread: the read is routed
// through the shared read-pool (workers/read-pool-worker.js's 'readScrollbackArchive' op), the
// same offload lib/transcript-store.js-backed routes like apiSessionRuntimeDiagnostics
// (extractMemdaRuntimeDiagnostics) and apiAgentSessionReplay already use. `complete`/`gaps` are
// forwarded from the store verbatim -- never papered over -- and a session with no archive comes
// back 200 with empty rows / zero bounds (the store's own read()/bounds() already default that
// way; there is nothing session-specific to check up front). Auth/ownership matches the sibling
// /api/session/... routes above (apiSessionRuntimeDiagnostics, apiSessionMessages): validate the
// id shape with SESSION_ID_RE and go -- no additional ownership check is invented here, because
// none of those siblings perform one either (this is a single-user local app; auth is gated by
// the outer request pipeline, not per-route).
async function apiSessionScrollbackArchive(req, res, url, encodedSessionId) {
  void req;
  let sessionId = '';
  try { sessionId = decodeURIComponent(encodedSessionId || ''); } catch {}
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid session id' }));
    return;
  }
  const fromRow = Math.max(0, parseInt(url.searchParams.get('fromRow') || '0', 10) || 0);
  const requestedCount = Math.max(1, parseInt(url.searchParams.get('count') || '1', 10) || 1);
  const count = Math.min(requestedCount, S.ARCHIVE_READ_MAX_ROWS);
  const metadataOnly = url.searchParams.get('metadataOnly') === '1';
  try {
    const [result, mirrorStatus] = await Promise.all([
      runCtm._runReadPoolOp('readScrollbackArchive', {
        sessionId,
        fromRow,
        count,
        metadataOnly,
      }, {
        requestClass: 'interactive',
        timeoutMs: 5000,
        telemetryReason: 'scrollback-archive-read',
      }),
      // Live pool-child measurement restored, bounded.
      S._getMeasuredMirrorScrollbackRows(sessionId),
    ]);
    const mirrorRowsMeasured = mirrorStatus?.known === true;
    const mirrorRows = mirrorRowsMeasured ? mirrorStatus.mirrorScrollbackRows : S.normalizeSnapshotScrollbackRows(S.sessions.get(sessionId)?._snapshotScrollbackRows);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      rows: Array.isArray(result?.rows) ? result.rows : [],
      firstRow: result?.firstRow ?? null,
      lastRow: result?.lastRow ?? null,
      // Gaps are surfaced verbatim -- `complete` defaults true only when the store said so
      // (an unreachable/errored read must never present as complete-but-empty).
      complete: result?.complete === true,
      gaps: Array.isArray(result?.gaps) ? result.gaps : [],
      archiveBounds: result?.archiveBounds || { firstRow: null, lastRow: null, bytes: 0 },
      metadataOnly: result?.metadataOnly === true,
      bytesRead: Math.max(0, Number(result?.bytesRead) || 0),
      bytesReturned: Math.max(0, Number(result?.bytesReturned) || 0),
      // The mirror's scrollback depth. The browser's live xterm keeps its OWN
      // scrollback, which can be deeper than the mirror; whatever it holds beyond
      // `mirrorRows` duplicates the archive's newest rows. The history viewport subtracts
      // that overlap so scrolling up out of the live tail lands on the next OLDER row
      // rather than re-showing rows the user just passed
      // (public/js/terminal-history-viewport.js computeSeam()).
      mirrorRows,
      mirrorRowsSource: mirrorRowsMeasured ? 'mirror-status' : 'snapshot-recorded',
      // Probe: the mirror's parsed modes next to the byte-scan belief, comparable in one GET.
      mirror: (mirrorRowsMeasured && mirrorStatus.mirror) || null,
      tuiModes: terminalTail._tuiModesProbe(S.sessions.get(sessionId)),
      seamProof: mirrorRowsMeasured ? (mirrorStatus.seamProof || null) : null, painted: mirrorRowsMeasured ? (mirrorStatus.painted || null) : null,
      requestedCount,
      count,
      maxRows: S.ARCHIVE_READ_MAX_ROWS,
    }));
  } catch (error) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ ok: false, error: error?.message || 'scrollback_archive_unavailable' }));
  }
}
// --- grant-evidence-fresh: production binding --
//
// The ONE production binding of lib/program/grant-evidence-fresh.js: the READ-YOUR-WRITES check the
// owner-words evidence reader runs before it reads, so a grant request or an owner-question close never
// judges a transcript CTM knows is stale (a prompt reached the v2 store minutes late,
// and the caller got a bare `quote_not_found`).
//
// It is bound HERE — not in lib/** — because this file already holds every helper the four injected
// readers need (`loadMessages`' resolver, the provider map, the cursor reader, `notifyConversation`'s
// import), so lib/program/grant-evidence-fresh.js stays a leaf, lib/** never requires server/**, and
// server/init/14.js needs no edit. Nothing runs until a request asks for the owner's words.

/** The v2 cursor source id of one of a session's transcript files, or '' when v2 does not ingest it. */
function _grantEvidenceSourceIdForFile(sessionId, file) {
  try {
    const agentSessionId = _sessionConversationSourceIdFromPath(file);
    const provider = _transcriptProviderMapForSession(sessionId)[agentSessionId] || '';
    if (!provider || !agentSessionId) return '';
    return require('../../lib/transcript-source-identity').transcriptCursorSourceId(provider, agentSessionId, file);
  } catch {
    return ''; // expected: an unreadable identity is not a v2 source — it contributes no pending bytes
  }
}

/** `conversation_ingest_cursor_v2.byte_offset` for one of a session's own transcript files. */
function _grantEvidenceCursorOffset(sessionId, file) {
  try {
    const sourceId = _grantEvidenceSourceIdForFile(sessionId, file);
    const db = sourceId && S.dbModule && typeof S.dbModule.getDomainDb === 'function'
      ? S.dbModule.getDomainDb('firehose') : null;
    const row = db ? db.prepare('SELECT byte_offset FROM conversation_ingest_cursor_v2 WHERE source_id = ?').get(sourceId) : null;
    // No row reads as "nothing committed": a source v2 has never ingested is exactly as far behind as
    // its whole size, which is the fail-toward-import direction we want.
    return row ? Math.max(0, Number(row.byte_offset) || 0) : 0;
  } catch {
    return 0; // expected: an unreadable cursor is not evidence of freshness — the check stays on
  }
}

/** The file's current size; a vanished transcript is 0 bytes behind, never a fault. */
async function _grantEvidenceFileSize(file) {
  try {
    return (await require('node:fs').promises.stat(String(file))).size;
  } catch {
    return 0; // expected: a file that is gone has no pending bytes
  }
}

require('../../lib/program/grant-evidence-fresh').bindProductionEnsureTranscriptFresh({
  // The same resolver the session-read catch-up uses, filtered to the files v2 actually ingests — a
  // subagent transcript has no cursor of its own and must not read as permanent freshness debt.
  // `requireAvailable` turns a missing/degraded read pool into a throw, which the freshness module
  // answers 'unavailable' (never the empty list's misleading "fresh").
  resolveSourceFiles: async (sessionId) => {
    const files = await loadMessages._resolveAllSessionFilesOffThread(sessionId, '', {
      requireAvailable: true, origin: 'grant-evidence-fresh',
    });
    return (Array.isArray(files) ? files : []).filter((file) => !!_grantEvidenceSourceIdForFile(sessionId, file));
  },
  readCursorOffset: (file, sessionId) => _grantEvidenceCursorOffset(sessionId, file),
  statSize: (file) => _grantEvidenceFileSize(file),
  requestImport: (ids, reason, opts) => notifyConversation.requestTargetedConversationImport(ids, reason, opts),
});

exports.apiStandupSearch = apiStandupSearch;
exports.apiSessionAttentionDismiss = apiSessionAttentionDismiss;
exports.apiRecentSessions = apiRecentSessions;
exports._recentStreamEventsForConversation = _recentStreamEventsForConversation;
exports._resolveSessionTimelineIdentity = _resolveSessionTimelineIdentity;
exports._publicTimelineIdentity = _publicTimelineIdentity;
exports._getRecentStreamEventsForTimelineId = _getRecentStreamEventsForTimelineId;
exports._hotSummaryForSession = _hotSummaryForSession;
exports._mergeSessionMessagesWithStreamTail = _mergeSessionMessagesWithStreamTail;
exports._sourceWithStreamTail = _sourceWithStreamTail;
exports._sessionConversationSourceIdFromPath = _sessionConversationSourceIdFromPath;
exports._conversationImportPathInfo = _conversationImportPathInfo;
exports._transcriptProviderMapForSession = _transcriptProviderMapForSession;
exports._transcriptLookupIdsForSession = _transcriptLookupIdsForSession;
exports._transcriptFallbackMaxRows = _transcriptFallbackMaxRows;
exports._loadTranscriptStoreMessagesOffThread = _loadTranscriptStoreMessagesOffThread;
exports._catchUpTranscriptStoreForSession = _catchUpTranscriptStoreForSession;
exports._refreshStaleCacheFromJsonlTail = _refreshStaleCacheFromJsonlTail;
exports._latestMessageTimestampMs = _latestMessageTimestampMs;
exports._isCodexRolloutFilePath = _isCodexRolloutFilePath;
exports._timelineFreshnessForSource = _timelineFreshnessForSource;
exports._finalizeConversationTimelineProjection = _finalizeConversationTimelineProjection;
exports._loadConversationTimelineProjection = _loadConversationTimelineProjection;
exports.apiSessionRuntimeDiagnostics = apiSessionRuntimeDiagnostics;
exports.apiSessionScrollbackArchive = apiSessionScrollbackArchive;
