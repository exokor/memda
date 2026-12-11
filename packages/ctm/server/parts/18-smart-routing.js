const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const handleMemda = require('./04-handle-memda');
const runCtm = require('./06-run-ctm');
const recordRuntime = require('./14-record-runtime');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const apiSession = require('./20-api-session');
const loadCursor = require('./22-load-cursor');
const terminalTail = require('./28-terminal-tail');
const cachedSnapshot = require('./35-cached-snapshot');
const pactiveSession = require('./42-active-session');
const _SMART_ROUTING_SUMMARY_REFRESH_CONCURRENCY = 1;
const STANDUP_TERMINAL_ATTENTION_TAIL_BYTES = 131072;
const STANDUP_TERMINAL_ATTENTION_TEXT_LIMIT = 3200;
const STANDUP_TERMINAL_ATTENTION_CONTEXT_LINES = 72;
const STANDUP_TERMINAL_FAILURE_RE = /\b(cannot proceed|blocked|blocker|stuck|permission denied|fatal|panic|segmentation fault|uncaught|unhandled exception|traceback|command failed|build failed|tests? failed|npm err!|failed to run step|exceeded max retries|max retries|something went wrong)\b/i;
const STANDUP_TERMINAL_RESOLUTION_AFTER_FAILURE_RE = /\b(resolved|fixed|cleared|no longer|unblocked|passed|verified|working now|succeeded|successful|recovered|completed|complete|done|final summary)\b/i;



// GET /api/sessions/git-status?id=<sessionId> — returns {branch, parent, ahead, behind, diffLines}.
// If no id is supplied, returns status for every running session keyed by id.
async function apiSessionsGitStatus(req, res, url) {
  try {
    const { getGitStatus } = require('../../lib/git-status');
    const id = url.searchParams.get('id');
    const force = url.searchParams.get('force') === '1';
    if (id) {
      const s = S.sessions.get(id);
      if (!s) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session not found' }));
        return;
      }
      const status = await getGitStatus(s.cwd, { force });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, cwd: s.cwd, status }));
      return;
    }
    // Batch mode — limit to 25 sessions to avoid forking too many gits at once.
    const out = {};
    const batch = Array.from(S.sessions.values()).slice(0, 25);
    await Promise.all(batch.map(async (s) => {
      try { out[s.id] = await getGitStatus(s.cwd, { force }); } catch { out[s.id] = null; }
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

function _standupStreamSource() {
  return S._sessionCapture || S._sessionStream || null;
}

function _standupSummaryFor(source, ctmSessionId, agentSessionId, identity = null) {
  if (!source || typeof source.getSummary !== 'function') return null;
  const ids = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  if (identity && Array.isArray(identity.streamLookupIds)) {
    for (const id of identity.streamLookupIds) add(id);
  }
  add(ctmSessionId);
  add(agentSessionId);
  for (const id of ids) {
    try {
      const summary = source.getSummary(id, 6);
      if (summary) return {
        ...summary,
        summaryLookupId: summary.summaryLookupId || id,
      };
    } catch {}
  }
  return null;
}

function _smartRoutingAgentTypeForSession(session) {
  if (!session) return '';
  if (session.type === 'memda') return 'memda';
  return S.normalizeAgentType(session.agentType || session._providerId)
    || S.detectAgentType(session.cmd || '')
    || '';
}

function _smartRoutingHotSummaryValue(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  if (Array.isArray(value)) {
    return value.map(_smartRoutingHotSummaryValue).filter(Boolean).join(' ').trim();
  }
  if (typeof value === 'object') {
    for (const key of ['text', 'summary', 'content', 'message', 'title', 'label', 'prompt']) {
      const nested = _smartRoutingHotSummaryValue(value[key]);
      if (nested) return nested;
    }
  }
  return '';
}

function _smartRoutingSummaryText(summary) {
  if (!summary || typeof summary !== 'object') return '';
  for (const value of [
    summary.summary,
    summary.aiSummary,
    summary.currentTask,
    summary.progress,
    summary.latestPrompt,
    summary.lastPrompt,
  ]) {
    const text = _smartRoutingHotSummaryValue(value);
    if (text) return text;
  }
  return '';
}

function _smartRoutingLatestPrompt(summary) {
  if (!summary || typeof summary !== 'object') return '';
  for (const value of [summary.latestPrompt, summary.lastPrompt, summary.displayPrompt]) {
    const text = _smartRoutingHotSummaryValue(value);
    if (text) return text;
  }
  return '';
}

function _smartRoutingSummaryRefreshKey(sessionId) {
  return String(sessionId || '').trim();
}

function _smartRoutingSummaryIsLockBusy(err) {
  const text = String(err && (err.message || err.code || err) || '').toLowerCase();
  return text.includes('write lock busy') || text.includes('database is locked') || text.includes('sqlite_busy');
}

function _smartRoutingSummarySleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

async function _upsertSmartRoutingSummaryWithRetry(input = {}, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || 6) || 6);
  const baseDelayMs = Math.max(10, Number(options.baseDelayMs || 120) || 120);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await S.dbModule.upsertSmartRoutingSummary?.(input) || null;
    } catch (err) {
      if (!_smartRoutingSummaryIsLockBusy(err) || attempt >= attempts - 1) throw err;
      await _smartRoutingSummarySleep(baseDelayMs * (attempt + 1));
    }
  }
  return null;
}

function _kickSmartRoutingSummaryRefreshQueue(delayMs = 0) {
  if (S._smartRoutingSummaryRefreshTimer) return;
  S._smartRoutingSummaryRefreshTimer = setTimeout(() => {
    S._smartRoutingSummaryRefreshTimer = null;
    _drainSmartRoutingSummaryRefreshQueue();
  }, Math.max(0, Number(delayMs) || 0));
  if (S._smartRoutingSummaryRefreshTimer && typeof S._smartRoutingSummaryRefreshTimer.unref === 'function') {
    S._smartRoutingSummaryRefreshTimer.unref();
  }
}

function _drainSmartRoutingSummaryRefreshQueue() {
  while (
    S._smartRoutingSummaryRefreshRunning < _SMART_ROUTING_SUMMARY_REFRESH_CONCURRENCY
    && S._smartRoutingSummaryRefreshQueue.length > 0
  ) {
    const job = S._smartRoutingSummaryRefreshQueue.shift();
    if (!job || !job.key) continue;
    S._smartRoutingSummaryRefreshRunning += 1;
    let requeued = false;
    _refreshSmartRoutingSummary(job.sessionId, job.session, job.agentType, job.reason)
      .catch(async (err) => {
        if (_smartRoutingSummaryIsLockBusy(err) && (job.attempts || 0) < 3) {
          requeued = true;
          S._smartRoutingSummaryRefreshQueue.push({
            ...job,
            attempts: (job.attempts || 0) + 1,
            reason: `${job.reason || 'smart-routing'}-retry`,
          });
          _kickSmartRoutingSummaryRefreshQueue(250 * ((job.attempts || 0) + 1));
          return;
        }
        console.error('[smart-routing] summary refresh failed:', err && err.message ? err.message : err);
        if (!_smartRoutingSummaryIsLockBusy(err)) {
          try {
            await _upsertSmartRoutingSummaryWithRetry({
              ctmSessionId: job.sessionId,
              agentType: job.agentType,
              source: 'error',
              error: err && err.message ? err.message : String(err || 'summary refresh failed'),
              updatedAt: Date.now(),
            });
          } catch (recordError) {
            S.errorSink.report('smart-routing:error-record-upsert', recordError, { sessionId: job.sessionId });
          }
        }
      })
      .finally(() => {
        S._smartRoutingSummaryRefreshRunning = Math.max(0, S._smartRoutingSummaryRefreshRunning - 1);
        if (!requeued) S._smartRoutingSummaryRefreshQueued.delete(job.key);
        if (S._smartRoutingSummaryRefreshQueue.length > 0) _kickSmartRoutingSummaryRefreshQueue(0);
      });
  }
}

function _scheduleSmartRoutingSummaryRefresh(sessionId, session, agentType, reason = 'smart-routing') {
  const key = _smartRoutingSummaryRefreshKey(sessionId);
  if (!key || S._smartRoutingSummaryRefreshQueued.has(key)) return;
  S._smartRoutingSummaryRefreshQueued.add(key);
  S._smartRoutingSummaryRefreshQueue.push({ key, sessionId, session, agentType, reason, attempts: 0 });
  _kickSmartRoutingSummaryRefreshQueue(0);
}

async function _refreshSmartRoutingSummary(sessionId, session, agentType, reason = 'smart-routing') {
  const prior = S.dbModule.getSmartRoutingSummary?.(sessionId) || null;
  // R3-4: fingerprint-first short-circuit. getSmartRoutingSummaryRefreshInput's 24-row ORDER BY
  // DESC fetch used to run unconditionally (per turn-close AND per routing-panel poll) even when
  // the fingerprint comparison below would prove nothing changed. Probe the cheap COUNT+MAX(+1
  // row) fingerprint FIRST; only pay for the 24-row fetch when it actually moved.
  const fingerprintProbe = S.dbModule._getSmartRoutingSummaryFingerprint?.(sessionId);
  if (fingerprintProbe && prior && prior.inputFingerprint === fingerprintProbe.fingerprint && prior.summary) {
    return prior;
  }
  const input = S.dbModule.getSmartRoutingSummaryRefreshInput?.(sessionId, { limit: 24 });
  if (input && prior && prior.inputFingerprint === input.fingerprint && prior.summary) {
    return prior;
  }
  const titlePayload = session ? pactiveSession._activeSessionTitlePayload(session) : {};
  const sessionContext = {
    title: titlePayload.displayTitle || titlePayload.title || session?.title || session?.label || '',
    cwd: session?.cwd || '',
    branch: session?.branch || '',
  };
  const derived = input && Array.isArray(input.messages) && input.messages.length
    ? S.smartRoutingSummary.deriveSmartRoutingSummaryFromMessages(input.messages, sessionContext)
    : {
        summary: S.smartRoutingSummary.truncateText(
          [sessionContext.title || 'Active session', sessionContext.branch, sessionContext.cwd].filter(Boolean).join(' - '),
          200
        ),
        latestPrompt: '',
        latestOutcome: '',
        routingText: [sessionContext.title, sessionContext.branch, sessionContext.cwd].filter(Boolean).join('\n'),
        source: 'derived',
      };
  const row = await _upsertSmartRoutingSummaryWithRetry({
    ctmSessionId: sessionId,
    agentType,
    summary: derived.summary,
    latestPrompt: derived.latestPrompt,
    latestOutcome: derived.latestOutcome,
    routingText: derived.routingText,
    source: derived.source || 'derived',
    inputFingerprint: input?.fingerprint || '0:',
    messageCount: input?.messageCount || 0,
    lastMessageAt: input?.lastMessageAt || '',
    updatedAt: Date.now(),
    error: '',
  }) || null;
  wsOutbound.recordSessionDiagnostic(sessionId, 'smart-routing-summary-refreshed', {
    reason,
    source: row?.source || derived.source || '',
    messageCount: input.messageCount,
  });
  return row;
}

function _smartRoutingCachedSummariesFor(ids) {
  try { return S.dbModule.listSmartRoutingSummaries?.(ids) || {}; }
  catch { return {}; }
}

function _smartRoutingSummaryIsStale(row, session) {
  if (!row) return true;
  const updatedAt = Number(row.updatedAt || row.updated_at || 0) || 0;
  if (!updatedAt || Date.now() - updatedAt > S._SMART_ROUTING_SUMMARY_STALE_MS) return true;
  const lastActivity = Number(session?.lastActivity || 0) || 0;
  return !!lastActivity && lastActivity > updatedAt + 5000;
}

function _smartRoutingAvailability(sessionId, session, agentType, now = Date.now()) {
  if (!session) {
    return { available: false, dispatchable: false, reason: 'Session not found.' };
  }
  if (session._restoreDeferred) {
    return { available: false, dispatchable: false, reason: 'Session is asleep and must be activated first.' };
  }
  if (agentType === 'memda' || session.type === 'memda') {
    if (session.abortController) {
      return {
        available: false,
        dispatchable: true,
        queuedOnly: true,
        reason: 'Memda session is running; prompt will be queued.',
      };
    }
    return { available: true, dispatchable: true, reason: '' };
  }
  const blocker = recordRuntime._remoteTerminalSubmissionBlocker(sessionId, session, now, { text: '' });
  if (blocker) {
    return {
      available: false,
      dispatchable: true,
      queuedOnly: true,
      reason: blocker.message || blocker.reason || blocker.error || 'Session is busy; prompt will be queued.',
      blocker,
    };
  }
  return { available: true, dispatchable: true, reason: '' };
}

function _smartRoutingSessionLink(sessionId) {
  const id = encodeURIComponent(String(sessionId || ''));
  return id ? `/#session=${id}` : '';
}

function _buildSmartRoutingSessionRows(options = {}) {
  const now = Date.now();
  const managerSessionId = String(options.managerSessionId || '').trim();
  const includeUnavailable = options.includeUnavailable !== false;
  const requestedAgentType = S.smartRoutingManager.normalizeAgentFilter(options.agentType || '');
  const source = _standupStreamSource();
  const baseRows = [];
  for (const [sessionId, session] of S.sessions) {
    if (!sessionId || sessionId === managerSessionId) continue;
    const agentType = _smartRoutingAgentTypeForSession(session);
    if (!agentType || !['codex', 'claude', 'memda'].includes(agentType)) continue;
    if (requestedAgentType && agentType !== requestedAgentType) continue;
    const identity = apiSession._resolveSessionTimelineIdentity(sessionId);
    const agentSessionId = identity?.agentSessionIds?.[0] || session._claudeSessionId || session.agentSessionId || sessionId;
    const hotSummary = _standupSummaryFor(source, sessionId, agentSessionId, identity) || null;
    const availability = _smartRoutingAvailability(sessionId, session, agentType, now);
    if (!includeUnavailable && !availability.dispatchable) continue;
    const titlePayload = pactiveSession._activeSessionTitlePayload(session);
    baseRows.push({
      id: sessionId,
      sessionId,
      agentType,
      title: titlePayload.displayTitle || titlePayload.title || session.title || session.label || sessionId,
      cwd: session.cwd || '',
      branch: session.branch || '',
      status: markServer._standupLiveStatusForSession(session, now),
      available: availability.available,
      dispatchable: availability.dispatchable,
      queuedOnly: !!availability.queuedOnly,
      unavailableReason: availability.reason || '',
      _hotSummary: hotSummary,
      _sessionRef: session,
      lastActivity: markServer._serverObservedTimeMs(session.lastActivity, now, session, 'lastActivity', 'smart-routing') || 0,
      activeTurnOpen: markServer._sessionHasOpenTurn(session, now),
      waitingForInput: completeRestore._isServerWaitingForInput(sessionId, session, now),
      link: _smartRoutingSessionLink(sessionId),
      agentSessionId,
    });
  }
  const cachedById = _smartRoutingCachedSummariesFor(baseRows.map(row => row.sessionId));
  const rows = baseRows.map((row) => {
    const hotSummary = row._hotSummary || null;
    const cached = cachedById[row.sessionId] || null;
    if (!cached || _smartRoutingSummaryIsStale(cached, row._sessionRef)) {
      _scheduleSmartRoutingSummaryRefresh(row.sessionId, row._sessionRef, row.agentType, cached ? 'stale-row' : 'missing-row');
    }
    const hotText = _smartRoutingSummaryText(hotSummary);
    const hotPrompt = _smartRoutingLatestPrompt(hotSummary);
    const summary = hotText || cached?.summary || '';
    const latestPrompt = hotPrompt || cached?.latestPrompt || '';
    const latestOutcome = cached?.latestOutcome || '';
    const summarySource = hotText
      ? (hotSummary?.summaryLookupId ? 'stream' : 'hot-summary')
      : (cached?.source || 'pending');
    const routingText = [
      row.title,
      row.cwd,
      row.branch,
      summary,
      latestPrompt,
      latestOutcome,
      cached?.routingText || '',
    ].filter(Boolean).join('\n');
    const { _hotSummary, _sessionRef, ...publicRow } = row;
    return {
      ...publicRow,
      summary,
      latestPrompt,
      latestOutcome,
      routingText,
      summarySource,
      summaryFreshness: summary ? (cached && _smartRoutingSummaryIsStale(cached, row._sessionRef) ? 'stale' : 'fresh') : 'updating',
      summaryUpdatedAt: cached?.updatedAt || 0,
    };
  });
  rows.sort((a, b) => {
    if (a.dispatchable !== b.dispatchable) return a.dispatchable ? -1 : 1;
    return (b.lastActivity || 0) - (a.lastActivity || 0);
  });
  return rows;
}

async function apiSmartRoutingSessions(req, res, url) {
  try {
    const agentType = url.searchParams.get('agent') || url.searchParams.get('agentType') || '';
    const managerSessionId = url.searchParams.get('managerSessionId') || url.searchParams.get('currentSessionId') || '';
    const includeUnavailable = url.searchParams.get('available') === '1' ? false : true;
    const rows = _buildSmartRoutingSessionRows({ agentType, managerSessionId, includeUnavailable });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      generatedAt: Date.now(),
      sessions: rows,
      counts: {
        total: rows.length,
        available: rows.filter(row => row.dispatchable).length,
      },
    }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}

async function apiSmartRoutingRoute(req, res) {
  try {
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 256 * 1024 });
    const intent = S.smartRoutingManager.normalizeSmartRoutingIntent(body.smartRouting || body.smart_routing || body);
    const rows = _buildSmartRoutingSessionRows({
      agentType: intent.agentType,
      managerSessionId: body.currentSessionId || body.managerSessionId || body.id || '',
      includeUnavailable: true,
    });
    const decision = S.smartRoutingManager.selectSmartRoutingSession({
      prompt: body.prompt || body.text || body.message || '',
      sessions: rows,
      intent,
      currentSessionId: body.currentSessionId || body.managerSessionId || body.id || '',
      nowMs: Date.now(),
      lastRoutedTarget: body.lastRoutedTarget || body.last_routed_target || null,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), decision, sessions: rows }));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}
// R3-3: countSessionMessageRows was still a real indexed-but-synchronous SQL COUNT run on main
// EVERY 1.5s tick per active session (this fingerprint is recomputed on every
// _refreshStandupMaterializedSnapshot pass, cache or no cache). The db-owner already publishes
// a live rowCount into rowCursorRegistry on every write (see _sessionMessageRowsHwm) — read
// THAT instead of hitting SQLite. A session the registry has never heard of (fresh boot,
// before the db-owner's first publish sweep) uses version zero so every tick remains O(1).
function _timelineSummaryColdCountFallback(ctmId) {
  void ctmId;
  // A cold COUNT(*) can fault the complete giant-session index and block the loop
  // for a long time per session. Version zero is conservative:
  // the asynchronous boot seed publishes the real count and changes the cache
  // key on the next materialization pass.
  return 0;
}
function _timelineSummaryCacheVersion(ctmId, rawSummary) {
  // forCtmSession is the ONLY correct registry read here: it unions the ctmId-keyed entry (it
  // adds `id` itself when present — see lib/row-cursor-registry.js) with every agent source
  // grouped under this owner (sourcesByOwner). A bare get(ctmId) shortcut would read only the
  // canonical source's rowCount, so a session whose new rows arrive via a LINKED agent source
  // (e.g. memda-owned sessions with agent transcripts) would never bump its version — the
  // standup summary would serve stale until the max-age cap. Summing across ALL sources means
  // any source's append moves the version. Still zero SQL whenever the registry has any entry;
  // a fully-cold session (empty union) uses the zero fallback.
  const related = S.rowCursorRegistry.forCtmSession(ctmId);
  const count = related.length > 0
    ? related.reduce((sum, entry) => sum + Number(entry.rowCount || 0), 0)
    : _timelineSummaryColdCountFallback(ctmId);
  let streamMs = 0;
  try {
    const fn = require('../../lib/session-timeline-summary')._private?._summaryActivityMs;
    streamMs = rawSummary && typeof fn === 'function' ? (fn(rawSummary) || 0) : 0;
  } catch {}
  return `${count}:${streamMs}`;
}
async function _cachedTimelineSummaryForStandup(sessionId, identity, rawSummary) {
  if (process.env.CTM_TIMELINE_SUMMARY_CACHE === '0') return _timelineSummaryForStandup(sessionId, identity);
  const ctmId = loadCursor._resolveOwnerCtmSessionId(sessionId) || sessionId;
  const version = _timelineSummaryCacheVersion(ctmId, rawSummary);
  const now = Date.now();
  const hit = S._timelineStandupSummaryCache.get(ctmId);
  if (hit && hit.version === version && (now - hit.at) < S._TIMELINE_SUMMARY_CACHE_MAX_AGE_MS) {
    return hit.summary;
  }
  const summary = await _timelineSummaryForStandup(sessionId, identity);
  // Bound memory: this only ever keys active sessions, but a long-lived process churns through many —
  // drop the whole map if it grows past a sane ceiling (cheap to repopulate).
  if (S._timelineStandupSummaryCache.size > 512) S._timelineStandupSummaryCache.clear();
  S._timelineStandupSummaryCache.set(ctmId, { version, summary, at: now });
  return summary;
}

async function _timelineSummaryForStandupInline(sessionId, identity = null) {
  const resolved = identity || apiSession._resolveSessionTimelineIdentity(sessionId);
  let timeline = null;
  try {
    timeline = await apiSession._loadConversationTimelineProjection(sessionId, {
      reason: 'standup-summary',
      streamLimit: 200,
    });
  } catch (e) {
    console.error('[standup] timeline projection summary error:', e.message);
  }
  const mergedMessages = timeline?.messages || [];
  if (!mergedMessages.length) return null;
  return S.summarizeMessagesForTimeline(mergedMessages, {
    source: timeline?.source || 'conversation-timeline',
    freshness: timeline?.timelineFreshness || 'durable',
    sessionId,
    ctmSessionId: resolved?.ctmSessionId || loadCursor._resolveOwnerCtmSessionId(sessionId) || sessionId,
    agentSessionId: resolved?.agentSessionIds?.[0] || null,
  });
}

async function _timelineSummaryForStandup(sessionId, identity = null) {
  if (runCtm._getReadPoolClient()) {
    const published = S.rowCursorRegistry.resolveSources(sessionId);
    if (!published?.sources?.length) return null;
    const populatedSources = published.sources.filter(source => Number(source.rowCount || 0) > 0);
    if (populatedSources.length === 0) return null;
    const summary = await scheduleRecent._offthreadRead({
      breaker: S._sessionTimelineSummaryBreaker,
      op: 'getSessionTimelineSummary',
      timeoutMs: Math.max(2_000, Number(process.env.CTM_STANDUP_TIMELINE_TIMEOUT_MS) || 15_000),
      payload: {
        dbPath: S.dbModule.getDbPath(),
        sessionId,
        canonicalSessionId: published.canonicalSessionId || sessionId,
        sourceIds: populatedSources.map(source => source.id),
        turnCount: populatedSources.reduce(
          (sum, source) => sum + Number(source.semanticRowCount || 0),
          0,
        ),
        recentLimit: 256,
        telemetryReason: 'standup-timeline-summary',
      },
      onSuccess: (result) => (result && typeof result === 'object' ? result : null),
      onFail: () => null,
    });
    return summary;
  }
  return _timelineSummaryForStandupInline(sessionId, identity);
}

function _standupAttentionKey(session) {
  return String(session?.id || session?.ctmSessionId || session?.agentSessionId || session?.sessionId || '');
}

function _pruneStandupAttentionCache(now = Date.now()) {
  if (S._standupAttentionCache.size <= 250) return;
  for (const [key, value] of S._standupAttentionCache) {
    if (S._standupAttentionCache.size <= 200) break;
    if (!value?.updatedAt || now - value.updatedAt > 24 * 60 * 60 * 1000) {
      S._standupAttentionCache.delete(key);
    }
  }
}

function _standupMaterializedAgeMs(now = Date.now()) {
  const generatedAt = Date.parse(String(S._standupMaterialized.snapshot?.generatedAt || '')) || 0;
  const basis = Math.max(Number(S._standupMaterialized.updatedAt || 0) || 0, generatedAt);
  return basis ? Math.max(0, now - basis) : 0;
}

function _markStandupMaterializedDirty(reason = 'changed') {
  S._standupMaterialized.dirty = true;
  S._standupMaterialized.dirtyReason = reason || S._standupMaterialized.dirtyReason || 'changed';
}

function _standupAttentionSystemPrompt() {
  return [
    'Classify whether a CTM coding session has a current attention issue.',
    'Return only compact JSON with keys: severity, recommendation, evidence, confidence.',
    'severity must be one of: none, warning, failure.',
    'Use failure only for an unresolved blocker/failure that currently prevents progress or needs operator action.',
    'Use warning for a real non-blocking warning, risk, or caution that should remain visible.',
    'Use none for historical warning/failure wording, resolved issues, normal progress, or generic status text.',
    'evidence must be an array of at most 3 short phrases copied or paraphrased from the context.',
    'confidence must be low, medium, or high.',
  ].join(' ');
}

function _standupStatusText(session) {
  return String(
    session?.standupStatus ||
    session?.liveStatus ||
    session?.computedStatus ||
    session?.serverState ||
    session?.status ||
    ''
  ).toLowerCase().trim();
}

function _isStandupTerminalAttentionCandidate(session) {
  if (!session?.id || session.type === 'memda') return false;
  const status = _standupStatusText(session);
  if (status === 'running' || status === 'busy' || status === 'resuming') return false;
  if (session?.agentCapabilities?.terminalControl || session?.capabilities?.terminalControl) return true;
  return recordRuntime._remoteTerminalRequiresReadyPrompt(session);
}

function _cleanTerminalTailForStandupAttention(raw) {
  const clean = terminalTail.stripAnsi(String(raw || ''))
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '');
  return clean
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .filter(line => {
      const text = line.trim();
      if (!text) return false;
      if (/^(?:\?|\d*[;?]+|rgb:[0-9a-f/]+)$/i.test(text)) return false;
      return true;
    });
}

function _terminalFailureWindowForStandupAttention(lines) {
  if (!Array.isArray(lines) || !lines.length) return '';
  let failureIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (STANDUP_TERMINAL_FAILURE_RE.test(lines[i])) {
      failureIndex = i;
      break;
    }
  }
  if (failureIndex < 0) return '';

  const afterFailure = lines.slice(failureIndex + 1).join('\n');
  if (STANDUP_TERMINAL_RESOLUTION_AFTER_FAILURE_RE.test(afterFailure) &&
      !STANDUP_TERMINAL_FAILURE_RE.test(afterFailure)) {
    return '';
  }

  const start = Math.max(0, failureIndex - 10);
  const windowLines = lines.slice(start).slice(-STANDUP_TERMINAL_ATTENTION_CONTEXT_LINES);
  const text = windowLines.join('\n').trim();
  return text.length > STANDUP_TERMINAL_ATTENTION_TEXT_LIMIT
    ? text.slice(-STANDUP_TERMINAL_ATTENTION_TEXT_LIMIT)
    : text;
}

function _terminalAttentionTextForStandup(session) {
  if (!_isStandupTerminalAttentionCandidate(session)) return '';
  const tail = cachedSnapshot._loadScrollbackTail(session.id, STANDUP_TERMINAL_ATTENTION_TAIL_BYTES);
  if (!tail || !STANDUP_TERMINAL_FAILURE_RE.test(tail)) return '';
  return _terminalFailureWindowForStandupAttention(_cleanTerminalTailForStandupAttention(tail));
}

async function _classifyStandupAttentionWithAi(context) {
  if (!context?.text) return null;
  const result = await completeRestore.generateSessionSummaryWithMemdaProvider({
    turnsText: context.text,
    sysPrompt: _standupAttentionSystemPrompt(),
    maxTokens: 220,
    task: 'standup-attention',
  });
  return S.parseStandupAttentionResult(result?.text, {
    source: 'ai',
    model: result?.model || '',
  });
}

async function _standupAttentionFor(session, summary, now = Date.now()) {
  const key = _standupAttentionKey(session);
  if (!key) return null;
  const terminalAttentionText = _terminalAttentionTextForStandup(session);
  const attentionSummary = terminalAttentionText
    ? { ...(summary || {}), terminalAttentionText }
    : summary;
  const context = S.buildStandupAttentionContext({ session, summary: attentionSummary });
  const cached = S._standupAttentionCache.get(key);
  if (cached && cached.hash === context.hash && cached.attention) {
    return cached.attention;
  }

  let next = null;
  if (context.hasAttentionLanguage) {
    try {
      next = await _classifyStandupAttentionWithAi(context);
    } catch (e) {
      console.warn('[standup] attention classifier failed:', e.message || e);
    }
  }
  const heuristic = !next || terminalAttentionText ? S.heuristicStandupAttention(context) : null;
  if (!next) {
    next = heuristic;
  } else if (terminalAttentionText && heuristic?.severity === 'failure' && next.severity !== 'failure') {
    next = heuristic;
  }

  const attention = S.mergeStickyStandupAttention(cached?.attention || null, next, context.text, now);
  S._standupAttentionCache.set(key, {
    hash: context.hash,
    attention,
    updatedAt: now,
  });
  _pruneStandupAttentionCache(now);
  return attention;
}
exports.apiSessionsGitStatus = apiSessionsGitStatus;
exports._standupStreamSource = _standupStreamSource;
exports._standupSummaryFor = _standupSummaryFor;
exports._smartRoutingAgentTypeForSession = _smartRoutingAgentTypeForSession;
exports._smartRoutingHotSummaryValue = _smartRoutingHotSummaryValue;
exports._smartRoutingSummaryText = _smartRoutingSummaryText;
exports._smartRoutingLatestPrompt = _smartRoutingLatestPrompt;
exports._smartRoutingSummaryRefreshKey = _smartRoutingSummaryRefreshKey;
exports._smartRoutingSummaryIsLockBusy = _smartRoutingSummaryIsLockBusy;
exports._smartRoutingSummarySleep = _smartRoutingSummarySleep;
exports._upsertSmartRoutingSummaryWithRetry = _upsertSmartRoutingSummaryWithRetry;
exports._kickSmartRoutingSummaryRefreshQueue = _kickSmartRoutingSummaryRefreshQueue;
exports._drainSmartRoutingSummaryRefreshQueue = _drainSmartRoutingSummaryRefreshQueue;
exports._scheduleSmartRoutingSummaryRefresh = _scheduleSmartRoutingSummaryRefresh;
exports._refreshSmartRoutingSummary = _refreshSmartRoutingSummary;
exports._smartRoutingCachedSummariesFor = _smartRoutingCachedSummariesFor;
exports._smartRoutingSummaryIsStale = _smartRoutingSummaryIsStale;
exports._smartRoutingAvailability = _smartRoutingAvailability;
exports._smartRoutingSessionLink = _smartRoutingSessionLink;
exports._buildSmartRoutingSessionRows = _buildSmartRoutingSessionRows;
exports.apiSmartRoutingSessions = apiSmartRoutingSessions;
exports.apiSmartRoutingRoute = apiSmartRoutingRoute;
exports._timelineSummaryColdCountFallback = _timelineSummaryColdCountFallback;
exports._timelineSummaryCacheVersion = _timelineSummaryCacheVersion;
exports._cachedTimelineSummaryForStandup = _cachedTimelineSummaryForStandup;
exports._timelineSummaryForStandupInline = _timelineSummaryForStandupInline;
exports._timelineSummaryForStandup = _timelineSummaryForStandup;
exports._standupAttentionKey = _standupAttentionKey;
exports._pruneStandupAttentionCache = _pruneStandupAttentionCache;
exports._standupMaterializedAgeMs = _standupMaterializedAgeMs;
exports._markStandupMaterializedDirty = _markStandupMaterializedDirty;
exports._standupAttentionSystemPrompt = _standupAttentionSystemPrompt;
exports._standupStatusText = _standupStatusText;
exports._isStandupTerminalAttentionCandidate = _isStandupTerminalAttentionCandidate;
exports._cleanTerminalTailForStandupAttention = _cleanTerminalTailForStandupAttention;
exports._terminalFailureWindowForStandupAttention = _terminalFailureWindowForStandupAttention;
exports._terminalAttentionTextForStandup = _terminalAttentionTextForStandup;
exports._classifyStandupAttentionWithAi = _classifyStandupAttentionWithAi;
exports._standupAttentionFor = _standupAttentionFor;
