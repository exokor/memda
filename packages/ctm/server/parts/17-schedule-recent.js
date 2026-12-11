const S = require('../state');
const runCtm = require('./06-run-ctm');
const recentSession = require('./16-recent-session');
const { readAllSessionsPaged } = require('../../lib/all-sessions-paged');
const fsp = require('fs/promises');
const _RECENT_SESSIONS_PERSIST_MAX = 200;
const _RECENT_SESSIONS_PERSIST_MIN_INTERVAL_MS = 30000;
const _RECENT_CATALOG_MAX_SHAPES = 16;


function _recentSessionsPersistPath() {
  try {
    const path = require('path');
    return path.join(path.dirname(S.dbModule.getDbPath()), 'recent-sessions-cache.json');
  } catch { return null; }
}
function _persistRecentSessionsCache(list) {
  if (!Array.isArray(list) || list.length === 0) return;
  const now = Date.now();
  if (now - S._recentSessionsPersistAt < _RECENT_SESSIONS_PERSIST_MIN_INTERVAL_MS) return;
  S._recentSessionsPersistAt = now;
  const p = _recentSessionsPersistPath();
  if (!p) return;
  // Async + best-effort; a small top-N snapshot keeps the cold-boot read fast.
  const payload = JSON.stringify({
    at: now,
    sessions: S.snapshotRecentCatalogSessions(list.slice(0, _RECENT_SESSIONS_PERSIST_MAX)),
  });
  require('fs').promises.writeFile(p, payload).catch(() => {});
}
async function _loadPersistedRecentSessionsCache() {
  const p = _recentSessionsPersistPath();
  if (!p) return;
  try {
    const parsed = JSON.parse(await fsp.readFile(p, 'utf8'));
    const sessions = parsed && Array.isArray(parsed.sessions) ? parsed.sessions : null;
    if (sessions && sessions.length > 0) {
      S._recentSessionsCache = sessions;
      S._recentSessionsCacheTime = 0; // stale → served immediately (SWR) but refreshed off-thread
      _advanceRecentCatalogGeneration();
    }
  } catch { /* no persisted cache yet / unreadable — fine, fall through to off-thread build */ }
}

function _schedulePersistedRecentSessionsLoad() {
  if (S._recentSessionsPersistLoaded) return S._recentSessionsPersistLoadPromise;
  S._recentSessionsPersistLoaded = true;
  S._recentSessionsPersistLoadPromise = _loadPersistedRecentSessionsCache().finally(() => {
    S._recentSessionsPersistLoadPromise = null;
  });
  return S._recentSessionsPersistLoadPromise;
}
function _getCachedStarredSessionIds() {
  const now = Date.now();
  if (S._starredIdsCache && (now - S._starredIdsCacheAt) < S._STARRED_IDS_CACHE_TTL_MS) return S._starredIdsCache;
  const rows = S.dbModule.getStarredSessionIds() || [];
  S._starredIdsCache = rows;
  S._starredIdsCacheAt = now;
  return rows;
}
function _invalidateStarredIdsCache() { S._starredIdsCache = null; S._starredIdsCacheAt = 0; }
async function _setRecentSessionRowsMapCache(rows, now, providerChildMappings = []) {
  if (!Array.isArray(rows)) return;
  S._recentSessionRowsMapCache = {
    at: now || Date.now(),
    map: await recentSession.buildSessionRowLookup(rows, providerChildMappings),
    rows,
  };
}

function _rememberRecentCatalogLimit(limit) {
  const normalized = S.normalizeRecentCatalogShape({ limit }).limit;
  if (S._recentCatalogRequestedLimits.has(normalized)) return normalized;
  if (S._recentCatalogRequestedLimits.size >= _RECENT_CATALOG_MAX_SHAPES) {
    for (const existing of S._recentCatalogRequestedLimits) {
      if (!S._RECENT_CATALOG_COMMON_LIMITS.includes(existing)) {
        S._recentCatalogRequestedLimits.delete(existing);
        break;
      }
    }
  }
  S._recentCatalogRequestedLimits.add(normalized);
  return normalized;
}

function _advanceRecentCatalogGeneration() {
  S._recentCatalogGeneration += 1;
  _scheduleRecentCatalogBuild();
}

function _deferRecentCatalogBuild(reason) {
  S._recentCatalogMetrics.lastDeferReason = reason;
  if (S._recentCatalogRetryTimer) return;
  S._recentCatalogMetrics.buildDeferred += 1;
  _recordRecentCatalogFailure(reason);
  S._recentCatalogRetryTimer = setTimeout(() => {
    S._recentCatalogRetryTimer = null;
    _scheduleRecentCatalogBuild();
  }, S._RECENT_CATALOG_RETRY_MS);
  S._recentCatalogRetryTimer.unref?.();
}

function _recordRecentCatalogFailure(reason) {
  S._recentCatalogMetrics.buildFailures += 1;
  S._recentCatalogMetrics.lastFailureReason = reason;
  S._recentCatalogConsecutiveFailures += 1;
  if (S._recentCatalogConsecutiveFailures >= 3 && !S._recentCatalogDegraded) {
    S._recentCatalogDegraded = true;
    console.warn('[recent-catalog] entering degraded last-good mode after repeated publish failures');
  }
}

function _scheduleRecentCatalogBuild() {
  if (!S._RECENT_PUBLISHED_CATALOG_ENABLED) return;
  if (S._recentCatalogBuildInFlight) {
    S._recentCatalogBuildPending = true;
    return;
  }
  const readPool = runCtm._getReadPoolClient();
  if (readPool?.poolHasCapacity && !readPool.poolHasCapacity('batch')) {
    _deferRecentCatalogBuild('read_pool_pressure');
    return;
  }
  if (S._recentCatalogRetryTimer) {
    clearTimeout(S._recentCatalogRetryTimer);
    S._recentCatalogRetryTimer = null;
  }
  const generation = S._recentCatalogGeneration;
  const limits = [...S._recentCatalogRequestedLimits];
  S._recentCatalogBuildInFlight = true;
  const startedAt = Date.now();
  setImmediate(async () => {
    let deferred = false;
    try {
      const result = await runCtm._runReadPoolOp('buildRecentCatalogVariants', {
        generation,
        limits,
        hostname: S.HOSTNAME,
        dbPath: S.dbModule.getDbPath(),
        liveSessionIds: [...S.sessions.keys()],
        // Main's cheap registry snapshot, so the worker can stamp machine/machineName
        // without any registry read of its own (the read-pool worker has no registry).
        machineTags: S.remoteMachineCatalog.machineTagInputs(),
        // This host's own id plus its lineage — the ids a row may name to count as
        // OURS. The worker spreads this payload into the bundle input, so the `|self` variants are
        // built from the same set this host would filter with. Lazily derived (never a boot-time
        // snapshot) and null-safe before the DB is open.
        ownerLocalIds: [...(require('../../lib/instance-identity-access')
          .getInstanceIdentity({ required: false })?.lineage || [])],
      }, {
        timeoutMs: Math.max(5000, Number(process.env.CTM_RECENT_CATALOG_BUILD_TIMEOUT_MS) || 30_000),
        telemetryReason: 'recent-catalog-publish',
      });
      if (!Buffer.isBuffer(result?.__resultBuffer)) throw new Error('catalog worker returned no byte bundle');
      const variants = S.decodeRecentSessionCatalogVariantBundle(result.__resultBuffer);
      if (generation === S._recentCatalogGeneration) {
        S._recentCatalogPublished = {
          generation,
          builtAt: Date.now(),
          variants,
          bytes: result.__resultBuffer.byteLength,
        };
      } else {
        S._recentCatalogBuildPending = true;
      }
      S._recentCatalogMetrics.builds += 1;
      S._recentCatalogMetrics.lastBuildMs = Date.now() - startedAt;
      S._recentCatalogMetrics.lastBuildBytes = result.__resultBuffer.byteLength;
      S._recentCatalogConsecutiveFailures = 0;
      if (S._recentCatalogDegraded) {
        S._recentCatalogDegraded = false;
        console.warn('[recent-catalog] worker publication recovered');
      }
    } catch (error) {
      if (error?.code === 'QUEUE_FULL') {
        deferred = true;
        _deferRecentCatalogBuild('read_pool_queue_full');
      } else {
        _recordRecentCatalogFailure(error?.code || 'publish_failed');
        console.error('[recent-catalog] publish failed:', error?.message || error);
      }
    } finally {
      S._recentCatalogBuildInFlight = false;
      if (S._recentCatalogBuildPending) {
        S._recentCatalogBuildPending = false;
        if (!deferred) _scheduleRecentCatalogBuild();
      }
    }
  });
}


function _recentSessionMatchesAnyId(session, ids) {
  if (!session || !ids || ids.size === 0) return false;
  return S._recentSessionApiIds(session).some(id => ids.has(id));
}

function _applyUserTitleToRecentApiSession(session, title, nowIso) {
  if (!session || !title) return false;
  session.title = title;
  session.aiTitle = title;
  session.displayTitle = title;
  session.userRenamed = true;
  session.titleSource = 'user';
  session.titleStatus = 'user_renamed';
  session.titleStatusReason = 'manual_rename';
  session.titleUpdatedAt = nowIso;
  return true;
}

function _patchRecentSessionTitleCaches(sessionId, liveSessionId, title) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return;
  const ids = new Set([sessionId, liveSessionId].map(value => String(value || '').trim()).filter(Boolean));
  if (ids.size === 0) return;
  const nowIso = new Date().toISOString();

  if (Array.isArray(S._recentSessionsCache)) {
    for (const session of S._recentSessionsCache) {
      if (_recentSessionMatchesAnyId(session, ids)) {
        _applyUserTitleToRecentApiSession(session, cleanTitle, nowIso);
      }
    }
  }

  const rows = Array.isArray(S._recentSessionRowsMapCache.rows) ? S._recentSessionRowsMapCache.rows : [];
  for (const row of rows) {
    if (!row) continue;
    const rowIds = [row.id, ...recentSession.dbRowAgentSessionIds(row)].map(value => String(value || '').trim()).filter(Boolean);
    if (!rowIds.some(id => ids.has(id))) continue;
    row.title = cleanTitle;
    row.user_renamed = 1;
    row.title_source = 'user';
    row.title_status = 'user_renamed';
    row.title_status_reason = 'manual_rename';
    row.title_updated_at = nowIso;
    row.updated_at = nowIso;
  }
}
function _inRestoreStorm() {
  return S.inRestoreStorm({
    restoreInProgress: S._restoreInProgress,
    restoreCompletedAt: S._restoreCompletedAt,
    now: Date.now(),
    graceMs: S._RESTORE_STORM_GRACE_MS,
  });
}
function _recentlyResumedFromSleep() {
  return S._lastSuspectedSleepAt > 0 && (Date.now() - S._lastSuspectedSleepAt) < S._SLEEP_RESUME_GRACE_MS;
}
// The system is under a transient load surge — boot restore storm OR a just-woke-from-sleep recovery —
// where the read pool is saturated and an on-main fallback would freeze the loop. Used to gate
// defer-to-stale paths.
function _underTransientLoadSurge() {
  return _inRestoreStorm() || _recentlyResumedFromSleep() || S._loadPressure.getStatus().shedding;
}

function _recoveryHardGate(conditions = []) {
  const common = [
    { allowed: !_inRestoreStorm(), reason: 'restore-storm' },
    { allowed: !_recentlyResumedFromSleep(), reason: 'sleep-wake-grace' },
    ...conditions,
  ];
  const blocked = common.find((condition) => condition.allowed === false);
  return blocked || { allowed: true, reason: 'ready' };
}
// Catalog row projection is CPU-only but can still take seconds for a multi-megabyte catalog.
// Keep each event-loop turn bounded so terminal traffic can interleave with the rebuild.
async function _mapRecentSessionRows(rows) {
  const projected = await require('../../lib/recent-catalog-query').mapRecentSessionRowsCooperatively(rows, {
    hostname: S.HOSTNAME,
    sliceMs: S._SESSION_CATALOG_SLICE_MS,
    liveSessionIds: new Set(S.sessions.keys()),
    // This is the CPU projection the legacy path serves and persists from, so it
    // stamps the same machine tag the read-pool worker does (both from main's registry snapshot).
    machineTags: S.remoteMachineCatalog.machineTagInputs(),
  });
  // A REAPED one-off attempt's Recent row
  // gets the same `parentService` stamp the Active tree nests live attempts under, so Recent groups it
  // under its "Merge queue · <target>" / "Fleet sync · <repo>" head instead of a loose row (which
  // keeps that stamp OFF the live list: `oneoffParentFor` below reads un-reaped rows only).
  require('../../lib/oneoff/payload').oneoffReapedParentFor(projected, {});
  // The legacy projection stamps `program` (null for a non-member) on the rows
  // `_recentSessionsCache` takes — NOT on that assignment line, which tests/recent-sessions-breaker.test.js
  // slices into a vm context with no `require` (an inline require there throws "require is not defined").
  return require('../../lib/program/payload-program').annotateProgramRows(projected, {});
}
// Shared read-pool boundary. onFail must serve cache/empty/degraded state; it must never run a
// synchronous DB or transcript parse unless the caller separately proved the pool feature was
// disabled from boot for a test or standalone process.
// The
// pressure-multiplier + restore-storm stretch _offthreadRead applies to every off-thread
// read, extracted so a caller that goes through `_runReadPoolOp` directly (e.g. the
// session-message-exclusions read, which has no `_offthreadRead` breaker/onFail shape to
// preserve for its other non-route callers) can opt into the SAME effective-timeout idiom
// instead of a hand-rolled pressure signal.
function _effectiveOffthreadTimeoutMs(baseMs) {
  const base = baseMs || S._RECENT_READPOOL_TIMEOUT_MS;
  const pressureTimeoutMs = Math.round(base * (S._loadPressure.getStatus().timeoutMultiplier || 1));
  return _inRestoreStorm() ? Math.max(pressureTimeoutMs, S._RESTORE_READPOOL_TIMEOUT_MS) : pressureTimeoutMs;
}
async function _offthreadRead({
  breaker,
  op,
  payload,
  timeoutMs,
  onSuccess,
  onFail,
  requestClass,
  bypassOpenBreaker = false,
  strictTimeout = false,
  coalesceKey,
  priority,
  // An optional replacement for the single `pool.request` call below, so a caller that must
  // drive several pooled requests under ONE breaker/timeout/onFail (the paged catalog read) keeps
  // all of that logic here instead of re-implementing it. Default (absent) is today's single call.
  run,
}) {
  const pool = runCtm._getReadPoolClient();
  const breakerOpen = Boolean(breaker && breaker.isOpen(Date.now()));
  const probingOpenBreaker = breakerOpen && bypassOpenBreaker;
  if (!pool || (breakerOpen && !bypassOpenBreaker)) {
    const error = new Error(!pool ? 'Read pool unavailable' : 'Read pool circuit breaker open');
    error.code = !pool ? 'CTM_READ_POOL_UNAVAILABLE' : 'CTM_READ_POOL_BREAKER_OPEN';
    S.errorSink.report(`offthread-read:${op}:unavailable`, error, {
      reason: !pool ? 'pool-unavailable' : 'breaker-open',
    });
    return onFail(error);
  }
  try {
    const base = timeoutMs || S._RECENT_READPOOL_TIMEOUT_MS;
    const effectiveTimeoutMs = strictTimeout ? base : _effectiveOffthreadTimeoutMs(base);
    // An optional per-call class DOWNGRADE (never an escalation above the op's declared
    // class — see resolveReadPoolClass in lib/read-pool-op-registry.js). Passed through as-is;
    // undefined means "use the op's declared class", unchanged from before this parameter existed.
    const routedPayload = runCtm._domainRouteReadPayload(op, payload);
    const requestOptions = { timeoutMs: effectiveTimeoutMs, requestClass, coalesceKey, priority };
    // A paged catalog read passes `run`; every other caller keeps the single pool.request.
    // `run` gets the UNROUTED payload: it reaches the pool through runCtm._runReadPoolOp, which
    // routes once itself.
    const res = run
      ? await run(op, payload, requestOptions)
      : await pool.request(op, routedPayload, requestOptions);
    if (breaker) breaker.recordSuccess();
    // onSuccess mappers run right after the await, where perf-tracker has dropped the op
    // tag — a heavy mapper (row re-shaping, cache priming) logged as `(unknown)`. Name it.
    return S._perfTracker.runSyncProbed(`readPool:onSuccess:${op}`, () => onSuccess(res));
  } catch (e) {
    // A forced stale-refresh probe must not extend the current open window on failure.
    // Success still closes the breaker through recordSuccess above.
    if (breaker && !probingOpenBreaker) breaker.recordFailure(Date.now());
    console.error(`[offthread-read:${op}] failed; using fallback:`, e.message);
    return onFail(e);
  }
}

// The paged catalog `run` every paged dispatch site shares, so the read-pool op binding
// lives in one place and _offthreadRead keeps owning the breaker/timeout/onFail logic.
function _readAllSessionsPagedRun(op, payload, options) {
  return readAllSessionsPaged(runCtm._runReadPoolOp, payload, options);
}

async function _readSessionCatalogOffThread(reason, timeoutMs = S._RECENT_READPOOL_TIMEOUT_MS) {
  // Read the catalog in keyset
  // pages, so no single worker reply carries the whole catalog. _readAllSessionsPagedRun drives
  // runCtm._runReadPoolOp for each page under ONE overall deadline.
  const result = await _readAllSessionsPagedRun('getAllSessionsData', {
    dbPath: S.dbModule.getDbPath(),
    telemetryReason: String(reason || 'catalog-read'),
  }, { timeoutMs });
  return {
    rows: Array.isArray(result?.rows) ? result.rows : [],
    providerChildMappings: Array.isArray(result?.providerChildMappings)
      ? result.providerChildMappings
      : [],
  };
}

async function _sessionCatalogForSearch() {
  const rows = S._recentSessionRowsMapCache.rows;
  const map = S._recentSessionRowsMapCache.map;
  if (Array.isArray(rows) && map) {
    if ((Date.now() - Number(S._recentSessionRowsMapCache.at || 0)) >= S._RECENT_SESSIONS_CACHE_TTL) {
      _scheduleRecentSessionsRebuild();
    }
    return { rows, map };
  }
  const catalog = await _readSessionCatalogOffThread('session-search-cold');
  await _setRecentSessionRowsMapCache(catalog.rows, Date.now(), catalog.providerChildMappings);
  return { rows: catalog.rows, map: S._recentSessionRowsMapCache.map || {} };
}
function _statFilesOffThread(paths, timeoutMs) {
  const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
  if (list.length === 0) return Promise.resolve(new Map());
  return _offthreadRead({
    breaker: S._maintenanceStatBreaker,
    op: 'statFiles',
    payload: { paths: list },
    timeoutMs: Math.max(2000, Number(timeoutMs) || 10000),
    onSuccess: (res) => {
      const m = new Map();
      for (const st of (res && res.stats) || []) m.set(st.path, st);
      return m;
    },
    onFail: () => null,
  });
}

// The session-metadata-sync job's whole read decision moves to the read-pool worker's
// `sessionMetadataBatch` op. Returns the batch result, or null on pool unavailable/timeout — the
// caller then skips the tick rather than reading synchronously on main.
function _readSessionMetadataBatchOffThread(input = {}) {
  return _offthreadRead({
    breaker: S._maintenanceStatBreaker,
    op: 'sessionMetadataBatch',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      liveIds: Array.isArray(input.liveIds) ? input.liveIds : [],
      coldOffset: Number(input.coldOffset) || 0,
      coldLimit: Number(input.coldLimit) || 0,
      homeDir: S.serverConfig.HOME,
    },
    timeoutMs: Math.max(2000, Number(require('../../lib/env-flags').intFlag('CTM_METADATA_SYNC_READPOOL_TIMEOUT_MS', 10000)) || 10000),
    onSuccess: (res) => (res && Array.isArray(res.updates) ? res : null),
    onFail: () => null,
  });
}
function _loadGhostReaperCandidatesOffThread(input) {
  return _offthreadRead({
    breaker: S._ghostReaperBreaker,
    op: 'ghostReaperCandidates',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      input,
      telemetryReason: 'ghost-reaper-candidates',
    },
    timeoutMs: Math.max(2000, Number(process.env.CTM_GHOST_REAPER_TIMEOUT_MS) || 15000),
    onSuccess: (result) => result || null,
    // Maintenance is retryable. A pool outage must not reopen the full SQLite
    // scan and cold filesystem probes on the event loop.
    onFail: () => null,
  });
}
function _loadAgentSessionsCompactOffThread() {
  return _offthreadRead({
    breaker: S._jsonlReconBreaker,
    op: 'loadAgentSessionsCompact',
    payload: { dbPath: S.dbModule.getDbPath() },
    timeoutMs: Math.max(2000, Number(S.serverConfig.CTM_JSONL_RECON_READPOOL_TIMEOUT_MS) || 20000),
    onSuccess: (res) => (res && Array.isArray(res.rows) ? res.rows : null),
    onFail: () => null,
  });
}
function _parseSessionMetaBatchOffThread(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return Promise.resolve([]);
  return _offthreadRead({
    breaker: S._jsonlReconBreaker,
    op: 'parseSessionMetaBatch',
    payload: { items: list.map((it) => ({ filePath: it.filePath, projectPath: it.projectPath, projectEntry: it.projectEntry })),
      ...(options.metadataProfile === 'display' ? { metadataProfile: 'display', dbPath: S.dbModule.getDbPath() } : {}) },
    timeoutMs: Math.max(2000, Number(S.serverConfig.CTM_JSONL_RECON_READPOOL_TIMEOUT_MS) || 20000),
    onSuccess: (res) => (res && Array.isArray(res.results) ? res.results : null),
    onFail: () => null,
  });
}
function _scanStartupTasksOffThread({ limit = 200 } = {}) {
  return _offthreadRead({
    breaker: S._startupTasksScanBreaker,
    op: 'startupTasksScan',
    payload: { dbPath: S.dbModule.getDbPath(), limit },
    timeoutMs: Math.max(1000, Number(process.env.CTM_STARTUP_SCAN_TIMEOUT_MS) || 5000),
    onSuccess: (res) => ({
      rows: Array.isArray(res?.rows) ? res.rows : [],
      cols: Array.isArray(res?.cols) ? res.cols : [],
    }),
    onFail: () => null,
  });
}

// Off-thread batched session-metadata write for session-metadata-sync. Routes the coalesced
// agent_sessions UPDATEs through the db-owner worker (the serial writer) so they stop contending
// with that worker for the SQLite write-lock from the main thread. Best-effort: rejects with
// CTM_DB_OWNER_WORKER_DISABLED when the worker is off (caller falls back to a single on-main txn).
function _flushSessionMetadataUpdatesOffThread(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return Promise.resolve({ updated: 0 });
  return runCtm._runCtmDbWorkerOp('flushSessionMetadataUpdates', { entries: list }, { bestEffort: true });
}
async function _resolveAgentModelsOffThread(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const combined = [];
  for (let offset = 0; offset < list.length; offset += S._MODEL_SYNC_TRANSFER_PAGE_SIZE) {
    const page = list.slice(offset, offset + S._MODEL_SYNC_TRANSFER_PAGE_SIZE);
    const results = await _offthreadRead({
      breaker: S._modelSyncBreaker,
      op: 'resolveAgentModels',
      payload: { homeDir: S.serverConfig.HOME, items: page },
      timeoutMs: Math.max(2000, Number(S.serverConfig.CTM_MODEL_SYNC_READPOOL_TIMEOUT_MS) || 15000),
      onSuccess: (res) => {
        const buffer = res && res.__resultBuffer;
        if (!Buffer.isBuffer(buffer) || buffer.byteLength > S.MAX_MODEL_RESULT_BYTES) return null;
        try {
          const decoded = JSON.parse(buffer.toString('utf8'));
          return Array.isArray(decoded?.results) ? decoded.results : null;
        } catch {
          return null;
        }
      },
      onFail: () => null,
    });
    if (!results) return null;
    combined.push(...results);
  }
  return combined;
} // `${op} ${JSON.stringify(args)}` -> { at, result }
async function _runCtmSessionMemoryOffThread(op, args, computeSync) {
  const key = `${op}\0${JSON.stringify(args || {})}`;
  const now = Date.now();
  const hit = S._ctmSessionMemoryCache.get(key);
  if (hit && (now - hit.at) < S._CTM_SESSION_MEMORY_CACHE_TTL_MS) return hit.result;
  const result = await _offthreadRead({
    breaker: S._ctmSessionMemoryBreaker,
    op,
    payload: { dbPath: S.dbModule.getDbPath(), args },
    timeoutMs: S._CTM_SESSION_MEMORY_TIMEOUT_MS,
    onSuccess: (res) => res,
    // NEVER run the 4-scan + JSON.parse compute on the main loop (calm OR storm) — it can freeze the
    // loop for seconds. Return null on pool failure (a cache miss); Memda routing tolerates it and
    // re-polls once the pool catches up. The ONE exception is the pool being disabled entirely
    // (CTM_READ_POOL=0): there is no worker to defer to and no later retry will succeed, so the
    // caller's main-thread compute is the structural last resort — the same contract
    // lib/session-messages-defer encodes as shouldDefer(poolEnabled).
    onFail: () => (
      S.CTM_READ_POOL_ENABLED || typeof computeSync !== 'function' ? null : computeSync()
    ),
  });
  if (result && typeof result === 'object' && S._CTM_SESSION_MEMORY_CACHE_TTL_MS > 0) {
    S._ctmSessionMemoryCache.delete(key);
    S._ctmSessionMemoryCache.set(key, { at: now, result });
    if (S._ctmSessionMemoryCache.size > S._CTM_SESSION_MEMORY_CACHE_MAX) {
      S._ctmSessionMemoryCache.delete(S._ctmSessionMemoryCache.keys().next().value);
    }
  }
  return result;
}
async function _listPromptExecutionsOffThread(opts = {}) {
  const paired = opts.mode === 'pairs';
  const sessions = opts.mode === 'sessions';
  return _offthreadRead({
    breaker: S._promptExecListBreaker,
    op: sessions
      ? 'listPromptExecutionSessions'
      : (paired ? 'listPromptExecutionPairs' : 'listPromptExecutions'),
    payload: {
      dbPath: S.dbModule.getDbPath(),
      telemetryReason: sessions
        ? 'prompt-execution-sessions-list'
        : (paired ? 'prompt-execution-pairs-list' : 'prompt-executions-list'),
      ...opts,
    },
    onSuccess: (result) => (result && Buffer.isBuffer(result.__resultBuffer)
      ? result.__resultBuffer
      : null),
    onFail: () => null,
  });
}

async function _getPromptExecutionStatsOffThread() {
  const now = Date.now();
  if (
    S._PROMPT_EXEC_STATS_CACHE_MS > 0
    && S._promptExecStatsCache
    && now - S._promptExecStatsCache.at <= S._PROMPT_EXEC_STATS_CACHE_MS
  ) {
    return S._promptExecStatsCache.value;
  }
  if (S._promptExecStatsInFlight) return S._promptExecStatsInFlight;

  const request = _offthreadRead({
    breaker: S._promptExecStatsBreaker,
    op: 'promptExecutionStats',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      telemetryReason: 'prompt-execution-stats',
    },
    timeoutMs: Math.max(5000, Number(process.env.CTM_PROMPT_EXEC_STATS_READPOOL_TIMEOUT_MS) || 30000),
    onSuccess: (result) => (result && result.stats && typeof result.stats === 'object'
      ? result.stats
      : null),
    onFail: () => null,
  });
  S._promptExecStatsInFlight = request;
  try {
    const value = await request;
    if (value && S._PROMPT_EXEC_STATS_CACHE_MS > 0) {
      S._promptExecStatsCache = { at: Date.now(), value };
    }
    return value;
  } finally {
    if (S._promptExecStatsInFlight === request) S._promptExecStatsInFlight = null;
  }
}
async function _getPromptStatsOffThread(kind) {
  const normalized = String(kind || '');
  const op = normalized === 'domain'
    ? 'promptDomainStats'
    : (normalized === 'harvest' ? 'promptHarvestStats' : '');
  if (!op) return null;
  return _offthreadRead({
    breaker: S._promptStatsBreaker,
    op,
    payload: {
      dbPath: S.dbModule.getDbPath(),
      telemetryReason: `prompt-${normalized}-stats`,
    },
    timeoutMs: Math.max(5000, Number(process.env.CTM_PROMPT_STATS_READPOOL_TIMEOUT_MS) || 15000),
    onSuccess: (result) => (result && result.stats && typeof result.stats === 'object'
      ? result.stats
      : null),
    onFail: () => null,
  });
}

function _scheduleListLastGoodProbe(namespace, opts, breaker, loader) {
  if (!breaker.isOpen(Date.now())) return;
  const key = S.canonicalListKey(namespace, opts);
  const probe = S._listLastGoodCache.probeOnce(
    key,
    breaker.getState().openUntil,
    loader,
  );
  if (probe) {
    probe.catch((error) => {
      S.errorSink.report(`list-lastgood:${namespace}:probe`, error);
    });
  }
}

async function _listConversationsOffThread(opts = {}, internal = {}) {
  const rows = await _offthreadRead({
    breaker: S._conversationsListBreaker,
    // Exact-count lists scan every message row and stay heavy-admission gated.
    // Search explicitly skips counts, so keep it on the reserved light lane.
    op: opts.countsFromRows === false ? 'searchSessionConversations' : 'listSessionRowMetadata',
    payload: { dbPath: S.dbModule.getDbPath(), ...opts },
    timeoutMs: Math.max(5000, Number(process.env.CTM_CONVERSATIONS_LIST_READPOOL_TIMEOUT_MS) || 30000),
    onSuccess: (res) => (res && Array.isArray(res.rows) ? res.rows : []),
    onFail: () => null,
    bypassOpenBreaker: internal.probe === true,
  });
  if (Array.isArray(rows)) {
    S._listLastGoodCache.set('conversations', opts, rows);
    return { rows, stale: false };
  }
  if (internal.probe === true) return null;
  const cached = S._listLastGoodCache.get('conversations', opts);
  if (!cached) return null;
  _scheduleListLastGoodProbe(
    'conversations',
    opts,
    S._conversationsListBreaker,
    () => _listConversationsOffThread(opts, { probe: true }),
  );
  return { rows: cached.rows, stale: true };
}
async function _listPromptsOffThread(opts = {}, internal = {}) {
  const rows = await _offthreadRead({
    breaker: S._promptsListBreaker,
    op: 'listPrompts',
    payload: { dbPath: S.dbModule.getDbPath(), ...opts },
    onSuccess: (result) => (result && Array.isArray(result.rows) ? result.rows : []),
    onFail: () => null,
    bypassOpenBreaker: internal.probe === true,
  });
  if (Array.isArray(rows)) {
    S._listLastGoodCache.set('prompts', opts, rows);
    return { rows, stale: false };
  }
  if (internal.probe === true) return null;
  const cached = S._listLastGoodCache.get('prompts', opts);
  if (!cached) return null;
  _scheduleListLastGoodProbe(
    'prompts',
    opts,
    S._promptsListBreaker,
    () => _listPromptsOffThread(opts, { probe: true }),
  );
  return { rows: cached.rows, stale: true };
}
async function _readRequestControlOffThread(action, input = {}) {
  return _offthreadRead({
    breaker: S._requestControlBreaker,
    op: 'requestControlRead',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      action,
      input,
      telemetryReason: `request-control:${String(action || 'unknown')}`,
    },
    timeoutMs: Math.max(1000, Number(process.env.CTM_REQUEST_CONTROL_TIMEOUT_MS) || 5000),
    onSuccess: (result) => result || null,
    onFail: () => null,
  });
}
async function _auditRelinkOffThread() {
  return _offthreadRead({
    breaker: S._relinkAuditBreaker,
    op: 'auditRelink',
    payload: { dbPath: S.dbModule.getDbPath() },
    timeoutMs: Math.max(5000, Number(S.serverConfig.CTM_RELINK_AUDIT_READPOOL_TIMEOUT_MS) || 30000),
    onSuccess: (res) => res || null,
    // Never compute the audit on the main loop. The audit is a restore-time correctness pass
    // (full scan + per-agent cold-JSONL reads); on a pool wedge we return null and the caller
    // DEFERS the relink repair to a later cycle rather than running the ~scan synchronously
    // during the restore storm. (Passing null to repairSafeRelinkSwaps would re-audit on main,
    // so the caller must skip — see _restoreSessionsAsync.)
    onFail: () => null,
  });
}
async function _detectRestoreInterruptionOffThread({ db, task, agentType, jsonlPath, now, homeDir }) {
  const target = S.resolveRestoreInterruptionTarget({ db, task, agentType, jsonlPath, homeDir });
  if (target.skip) return { interrupted: false, reason: target.reason };
  if (process.env.CTM_RESTORE_INTERRUPTION_OFFLOAD === '0') {
    // Legacy on-main fallback, opt-out only.
    return S.detectRestoreInterruption({ db, task, agentType, jsonlPath, now, homeDir });
  }
  return _offthreadRead({
    breaker: S._restoreInterruptionBreaker,
    op: 'restoreInterruptionTail',
    payload: { path: target.filePath },
    timeoutMs: Math.max(3000, Number(process.env.CTM_RESTORE_INTERRUPTION_TIMEOUT_MS) || 15000),
    onSuccess: (tail) => S.detectRestoreInterruptionFromTail(target, tail || {}, now),
    onFail: () => ({ interrupted: false, reason: 'offthread_unavailable', jsonlPath: target.filePath }),
  });
}

async function _buildRecentSessionsOffThread() {
  const catalog = await _offthreadRead({
    breaker: S._recentReadPoolBreaker,
    op: 'getAllSessionsData',
    payload: { dbPath: S.dbModule.getDbPath(), telemetryReason: 'recent-sessions-rebuild' },
    run: _readAllSessionsPagedRun,
    onSuccess: (res) => res || null,
    // Unavailable reads preserve the last-good catalog; never build it on the main loop.
    onFail: () => null,
  });
  if (!catalog || !Array.isArray(catalog.rows)) {
    S._degradedOperations.degradeInsteadOfMain(
      'getAllSessionsData',
      null,
      'worker_failure',
    );
    return {
      sessions: S.offthreadFallback({
        inStorm: _inRestoreStorm(),
        hasCached: Array.isArray(S._recentSessionsCache) && S._recentSessionsCache.length > 0,
        cached: S._recentSessionsCache,
        stormEmpty: [],
        mainCompute: () => (Array.isArray(S._recentSessionsCache) ? S._recentSessionsCache : []),
      }),
      observed: false,
    };
  }
  const now = Date.now();
  await _setRecentSessionRowsMapCache(catalog.rows, now, catalog.providerChildMappings);
  return { sessions: await _mapRecentSessionRows(catalog.rows), observed: true };
}
function _scheduleRecentSessionsRebuild(opts = {}) {
  if (S._recentSessionsRebuildPending || S._recentSessionsRebuildInFlight) return;
  // Read-pool degraded (early-boot / wedged): normally skip the background rebuild rather than
  // fire an off-thread request that times out. BUT when forced with an empty cache (the cold-path
  // caller, which no longer does a main-thread build), we MUST keep probing the pool — otherwise
  // an open breaker would leave the session list empty until the 30s cooldown. The off-thread read
  // never blocks the loop, so probing while degraded is safe; on failure it just stays empty + retries.
  if (!opts.force && S._recentReadPoolBreaker.isOpen(Date.now())) return;
  S._recentSessionsRebuildPending = true;
  const sinceLast = Date.now() - S._recentSessionsLastBuildAt;
  const delay = sinceLast >= S._RECENT_SESSIONS_MIN_REBUILD_MS ? 0 : (S._RECENT_SESSIONS_MIN_REBUILD_MS - sinceLast);
  const run = async () => {
    S._recentSessionsRebuildPending = false;
    S._recentSessionsRebuildInFlight = true;
    try {
      const built = await _buildRecentSessionsOffThread();
      if (built.observed) {
        S._recentSessionsCache = built.sessions;
        S._recentSessionsCacheTime = Date.now();
        _persistRecentSessionsCache(built.sessions); // survive restart → warm cold boots
        _advanceRecentCatalogGeneration();
      }
    } catch (e) {
      console.error('[recent-sessions] background rebuild error:', e.message);
    } finally {
      S._recentSessionsRebuildInFlight = false;
      S._recentSessionsLastBuildAt = Date.now();
    }
  };
  if (delay === 0) setImmediate(run);
  else { const t = setTimeout(run, delay); if (t.unref) t.unref(); }
}
function _scheduleRecentSessionsFullRescan(limit = 500) {
  if (S._recentSessionsFullRescanInFlight) return S._recentSessionsFullRescanInFlight;
  if (!runCtm._getReadPoolClient()?.poolHasCapacity?.('batch')) {
    // A forced rescan is an obligation, not a disposable admission attempt. Keep
    // one bounded retry while preserving the read-pool's pressure throttle.
    S._recentSessionsFullRescanPendingLimit = Math.max(S._recentSessionsFullRescanPendingLimit, limit);
    if (!S._recentSessionsFullRescanRetryTimer) {
      S._recentSessionsFullRescanRetryTimer = setTimeout(() => {
        S._recentSessionsFullRescanRetryTimer = null;
        _scheduleRecentSessionsFullRescan(S._recentSessionsFullRescanPendingLimit);
      }, S._RECENT_CATALOG_RETRY_MS);
      S._recentSessionsFullRescanRetryTimer.unref?.();
    }
    return Promise.resolve({ deferred: true, skipped: 'read_pool_pressure' });
  }
  limit = Math.max(limit, S._recentSessionsFullRescanPendingLimit);
  S._recentSessionsFullRescanPendingLimit = 0;
  if (S._recentSessionsFullRescanRetryTimer) {
    clearTimeout(S._recentSessionsFullRescanRetryTimer);
    S._recentSessionsFullRescanRetryTimer = null;
  }
  S._recentSessionsFullRescanInFlight = (async () => {
    const scan = await runCtm._runReadPoolOp('scanRecentSessions', {
      homeDir: S.serverConfig.HOME || '',
      limit,
    }, {
      timeoutMs: Math.max(30_000, Number(process.env.CTM_RECENT_RESCAN_TIMEOUT_MS) || 5 * 60_000),
    });
    const recentSessions = Array.isArray(scan?.recentSessions) ? scan.recentSessions : [];
    const childSessions = Array.isArray(scan?.childSessions) ? scan.childSessions : [];
    const batchCount = Math.max(1, Math.ceil(Math.max(recentSessions.length, childSessions.length) / 100));
    for (let batch = 0; batch < batchCount; batch += 1) {
      const persisted = await runCtm._runCtmDbWorkerOp('persistRecentSessionIndex', {
        recentSessions: recentSessions.slice(batch * 100, (batch + 1) * 100),
        childSessions: childSessions.slice(batch * 100, (batch + 1) * 100),
        hostname: S.HOSTNAME,
        homeDir: S.serverConfig.HOME || '',
      }, { timeoutMs: 30_000 });
      for (const sourceId of persisted?.removedCursorIds || []) S.rowCursorRegistry.remove(sourceId);
    }
    S._recentSessionsCache = recentSessions;
    S._recentSessionsCacheTime = Date.now();
    _persistRecentSessionsCache(recentSessions);
    _advanceRecentCatalogGeneration();
    _scheduleRecentSessionsRebuild({ force: true });
    return { scanned: recentSessions.length, childSessions: childSessions.length };
  })().catch((error) => {
    console.error('[recent-sessions] off-thread full rescan error:', error.message);
    return { deferred: true, error: error.message };
  }).finally(() => {
    S._recentSessionsFullRescanInFlight = null;
  });
  return S._recentSessionsFullRescanInFlight;
}
// Replaces the old `_recentSessionsCache = null`: keep serving the last good value,
// just mark it stale and queue a background refresh (no synchronous scan on writers).
function _invalidateRecentSessionsCache() {
  S._recentSessionsCacheTime = 0;
  _scheduleRecentSessionsRebuild();
}
exports._recentSessionsPersistPath = _recentSessionsPersistPath;
exports._persistRecentSessionsCache = _persistRecentSessionsCache;
exports._loadPersistedRecentSessionsCache = _loadPersistedRecentSessionsCache;
exports._schedulePersistedRecentSessionsLoad = _schedulePersistedRecentSessionsLoad;
exports._getCachedStarredSessionIds = _getCachedStarredSessionIds;
exports._invalidateStarredIdsCache = _invalidateStarredIdsCache;
exports._setRecentSessionRowsMapCache = _setRecentSessionRowsMapCache;
exports._rememberRecentCatalogLimit = _rememberRecentCatalogLimit;
exports._advanceRecentCatalogGeneration = _advanceRecentCatalogGeneration;
exports._deferRecentCatalogBuild = _deferRecentCatalogBuild;
exports._recordRecentCatalogFailure = _recordRecentCatalogFailure;
exports._scheduleRecentCatalogBuild = _scheduleRecentCatalogBuild;
exports._recentSessionMatchesAnyId = _recentSessionMatchesAnyId;
exports._applyUserTitleToRecentApiSession = _applyUserTitleToRecentApiSession;
exports._patchRecentSessionTitleCaches = _patchRecentSessionTitleCaches;
exports._inRestoreStorm = _inRestoreStorm;
exports._recentlyResumedFromSleep = _recentlyResumedFromSleep;
exports._underTransientLoadSurge = _underTransientLoadSurge;
exports._recoveryHardGate = _recoveryHardGate;
exports._mapRecentSessionRows = _mapRecentSessionRows;
exports._effectiveOffthreadTimeoutMs = _effectiveOffthreadTimeoutMs;
exports._offthreadRead = _offthreadRead;
exports._readAllSessionsPagedRun = _readAllSessionsPagedRun;
exports._readSessionCatalogOffThread = _readSessionCatalogOffThread;
exports._sessionCatalogForSearch = _sessionCatalogForSearch;
exports._statFilesOffThread = _statFilesOffThread;
exports._readSessionMetadataBatchOffThread = _readSessionMetadataBatchOffThread;
exports._loadGhostReaperCandidatesOffThread = _loadGhostReaperCandidatesOffThread;
exports._loadAgentSessionsCompactOffThread = _loadAgentSessionsCompactOffThread;
exports._parseSessionMetaBatchOffThread = _parseSessionMetaBatchOffThread;
exports._scanStartupTasksOffThread = _scanStartupTasksOffThread;
exports._flushSessionMetadataUpdatesOffThread = _flushSessionMetadataUpdatesOffThread;
exports._resolveAgentModelsOffThread = _resolveAgentModelsOffThread;
exports._runCtmSessionMemoryOffThread = _runCtmSessionMemoryOffThread;
exports._listPromptExecutionsOffThread = _listPromptExecutionsOffThread;
exports._getPromptExecutionStatsOffThread = _getPromptExecutionStatsOffThread;
exports._getPromptStatsOffThread = _getPromptStatsOffThread;
exports._scheduleListLastGoodProbe = _scheduleListLastGoodProbe;
exports._listConversationsOffThread = _listConversationsOffThread;
exports._listPromptsOffThread = _listPromptsOffThread;
exports._readRequestControlOffThread = _readRequestControlOffThread;
exports._auditRelinkOffThread = _auditRelinkOffThread;
exports._detectRestoreInterruptionOffThread = _detectRestoreInterruptionOffThread;
exports._buildRecentSessionsOffThread = _buildRecentSessionsOffThread;
exports._scheduleRecentSessionsRebuild = _scheduleRecentSessionsRebuild;
exports._scheduleRecentSessionsFullRescan = _scheduleRecentSessionsFullRescan;
exports._invalidateRecentSessionsCache = _invalidateRecentSessionsCache;
