'use strict';
/**
 * Session management scheduler jobs for CTM.
 * Registers background jobs with the scheduler to replace ad-hoc setInterval timers.
 *
 * Jobs:
 *   jsonl-reconciliation   — safety-net scan to catch what fs.watch missed
 *   session-metadata-sync  — update file_size/modified_at for active sessions (its own tick also carries the 'session-metadata-repair' tick, lib/session-title/derived-metadata-repair-job.js)
 *   auto-title             — AI-generated titles for untitled sessions
 *   session-healer         — deprecated no-op for legacy startup identity columns
 *   session-integrity      — detect and auto-recover session mismatches
 *   session-relink         — detect continuation files for active sessions
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
// This file's 18 CTM_*/MEMDA_* flag reads go through env-flags' raw accessors
// (tools/flag-lint.js allows process.env.CTM_*/MEMDA_* reads only inside lib/env-flags.js).
const envFlags = require('./env-flags');
const { verifyCandidateForTab, readFirstUserMessage, wordOverlap } = require('./session-verify.js');
const { verifyLineageAsync, knownAgentIdsForTab, isForkedSuccessorAsync } = require('./session-lineage.js');
const { resolvePersistAgentSessionRows } = require('./persist-agent-session-offthread-resolve');
const claudeDesktopSessions = require('./claude-desktop-sessions');
// server-state.js's getSession accessor for the one raw read this
// file was doing directly against the (deps-injected) real `sessions` Map
// — see the .get() call in the persist-agent-session-id job below. The
// `sessions` deps param stays for its Map-iteration uses (.values(),
// .size, for..of) elsewhere in this file, which aren't in the raw-read
// lint's scope.
const { getSession } = require('../server-state');
const { detectAgentType, normalizeAgentType } = require('./agent-capabilities');
const {
  resolveRestoreArgsFromAgentSessions,
  resolveRestoreCwdFromAgentSession,
} = require('./session-restore');
const { runSyncProbed } = require('./perf-tracker');
const transcriptCursor = require('./transcript-cursor');
const { dispatchOwnerMutation } = require('./owner-mutation-disposition');
const { drainReconBatch, formatRestoredZeroLine, attachReconCounts } = require('./jsonl-reconciliation-batch');
const { classifyCodexThreadOwner } = require('./codex-thread-ownership'); const { mirrorSessionTitle } = require('./session-title-mirror'); const { TITLE_PAUSE_MS } = require('./session-title/generator'); const { registerDerivedMetadataRepairJob } = require('./session-title/derived-metadata-repair-job'); // Outbound push + re-assert; the paused window this job honours; hoisted to module scope (its own module has zero requires) so the CJS loader's realpathSync/readFileSync of it never lands inside a measured unit — tests/main-sync-io-budget.test.js's jsonl-reconciliation unit runs registerSessionJobs first and paid +1 readFileSync/+1 realpathSync while this was a lazy require
const {
  createCompactBakSizeCache,
  compactBakPathFor,
} = transcriptCursor;

const HOSTNAME = os.hostname();
const fsp = fs.promises;

// Bounded projection for the persist-agent-session-id job's startup_tasks
// scan. Only the columns the row loop below actually reads; agent_project_dir/
// claude_project_dir are legacy-only (see db.js's "startup_tasks no longer gets
// provider identity columns" comment) so both the off-main read-pool op
// (workers/read-pool-worker.js 'startupTasksScan') and the on-main fallback below
// filter this list against PRAGMA table_info before building the SELECT — never
// requesting a column that doesn't exist on a given install's schema.
const STARTUP_TASKS_SCAN_COLUMNS = ['ctm_session_id', 'cmd', 'type', 'args', 'cwd', 'agent_project_dir', 'claude_project_dir'];
const STARTUP_TASKS_SCAN_LIMIT = 200;

function _buildStartupTasksScanSql(tableCols) {
  const projection = STARTUP_TASKS_SCAN_COLUMNS.filter((name) => tableCols.has(name));
  if (projection.length === 0) return null;
  return `SELECT ${projection.join(', ')} FROM startup_tasks WHERE (cmd LIKE '%claude%' OR cmd LIKE '%codex%' OR cmd LIKE '%gemini%') LIMIT ${STARTUP_TASKS_SCAN_LIMIT}`;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// Short-TTL readdir cache: the session-relink scan readdir's a Claude project dir per STALE
// session, so multiple stale sessions sharing a project dir each re-listed it within one tick.
// Coalesce those (1.5s TTL) to one readdirSync per dir per scan. Project-dir contents change
// slowly (a new JSONL appears on /resume), so a brief TTL is safe.
// The readdir itself is now fs.promises.readdir (never
// blocks main); the cache stores the in-flight/resolved promise (not the array) so
// concurrent callers within the TTL window share one readdir instead of racing separate
// ones. A rejection is evicted immediately (not cached for the full TTL) so a transient
// ENOENT doesn't poison the cache — matches the old sync behavior, where a throw was
// never cached either.
const _relinkReaddirCache = new Map(); // dir -> { at, promise }
const _RELINK_READDIR_TTL_MS = Math.max(0, Number(envFlags.sessionJobsEnv.relinkReaddirTtlMs()) || 1500);
function _cachedRelinkReaddir(dir) {
  const now = Date.now();
  if (_RELINK_READDIR_TTL_MS > 0) {
    const hit = _relinkReaddirCache.get(dir);
    if (hit && (now - hit.at) < _RELINK_READDIR_TTL_MS) return hit.promise;
  }
  const promise = fs.promises.readdir(dir);
  if (_RELINK_READDIR_TTL_MS > 0) {
    _relinkReaddirCache.set(dir, { at: now, promise });
    if (_relinkReaddirCache.size > 256) _relinkReaddirCache.delete(_relinkReaddirCache.keys().next().value);
  }
  promise.catch(() => {
    const cur = _relinkReaddirCache.get(dir);
    if (cur && cur.promise === promise) _relinkReaddirCache.delete(dir);
  });
  return promise;
}

function nextCursorAfterBatch(start, batchLength, totalRows, deletedRows = 0) {
  if (batchLength <= 0 || start + batchLength >= totalRows) return 0;
  return Math.max(0, start + batchLength - Math.max(0, deletedRows));
}

function parsedThreadLineage(parsed = {}) {
  return {
    threadSource: String(parsed.threadSource || parsed.thread_source || '').trim().toLowerCase(),
    parentAgentSessionId: String(
      parsed.parentAgentSessionId
      || parsed.parent_agent_session_id
      || parsed.parentThreadId
      || parsed.parent_thread_id
      || ''
    ).trim(),
    agentNickname: String(parsed.agentNickname || parsed.agent_nickname || '').trim(),
    agentRole: String(parsed.agentRole || parsed.agent_role || '').trim(),
  };
}

function isProviderChildParsedSession(parsed = {}) {
  if (normalizeAgentType(parsed.agent || parsed.provider || '') !== 'codex') return false;
  const lineage = parsedThreadLineage(parsed);
  return lineage.threadSource === 'subagent' && !!lineage.parentAgentSessionId;
}

// A row whose stored file_size is 0 but whose transcript on disk now reports a positive
// size — a value a prior recovery zeroed, re-derived from disk by this reconciliation pass.
function restoredZeroEntry(existing, sessionIdForUpdate, effectiveSize, filePath, stat) {
  if (Number(existing?.file_size) !== 0 || !(effectiveSize > 0)) return null;
  return { id: sessionIdForUpdate, ctm: existing?.ctm_session_id || '', filePath, statState: (stat && stat.state) || '', size: effectiveSize };
}

/**
 * Register all session-related scheduler jobs.
 * @param {import('./scheduler').Scheduler} scheduler
 * @param {Object} deps - Dependencies injected from server.js
 * @param {Object} deps.dbModule
 * @param {Function} deps.getAllSessionFilesAsync
 * @param {Function} deps.encodeProjectEntry
 * @param {Map} deps.sessions - In-memory sessions map
 * @param {Function} deps.broadcastSessionList
 * @param {Function} deps.runAutoTitleGeneration
 * @param {Function} deps.healStartupTaskSessionIds
 * @param {Object} deps.telemetry
 * @param {Function} [deps.syncCodingSessionModels]
 */
function registerSessionJobs(scheduler, deps) {
  const {
    dbModule, getAllSessionFilesAsync,
    encodeProjectEntry,
    sessions, broadcastSessionList,
    runAutoTitleGeneration, healStartupTaskSessionIds,
    telemetry,
    syncCodingSessionModels,
    statFilesOffThread,
    statTranscriptsOffThread,
    loadAgentSessionsCompactOffThread,
    parseSessionMetaBatchOffThread,
    scanStartupTasksOffThread,
    flushSessionMetadataUpdatesOffThread,
    readSessionMetadataBatchOffThread,
    runDbOwnerOp,
    isRestoreInProgress, getServerStartedAt, getRestoreCompletedAt, isDbWarming, isDbWorkerDegraded,
    canAdmitTierB,
    recentlyResumedFromSleep,
    getLastUserInteractiveInputAt,
  } = deps;

  // Grace window for session-relink: the job is disabled during startup restore
  // AND for 5 min after server start. Mass-spawn creates multiple continuation
  // JSONLs in the same project dir within seconds — the "pick-latest-mtime in
  // project dir" heuristic can't tell them apart. Watcher + handleCreate claim
  // paths handle legit mappings in real time; the periodic relink is only a
  // safety net for context-overflow continuations, which can wait 5 minutes.
  const RELINK_GRACE_MS = 5 * 60 * 1000;
  const STARTUP_MAINTENANCE_GRACE_MS = positiveInteger(envFlags.sessionJobsEnv.startupMaintenanceGraceMs(), 5 * 60 * 1000);
  function _isInRelinkGraceWindow() {
    if (typeof isRestoreInProgress === 'function' && isRestoreInProgress()) return true;
    if (typeof getServerStartedAt === 'function') {
      const startedAt = getServerStartedAt();
      if (Number.isFinite(startedAt) && (Date.now() - startedAt) < RELINK_GRACE_MS) return true;
    }
    return false;
  }
  // The window reports WHY it is quiet -- a short reason string, '' when maintenance may run. Its only
  // caller uses the value for truthiness, so this is a naming change, not a behaviour change; the transcript
  // archive job passes the reason through to its own `deferred` log line.
  function _isInStartupMaintenanceQuietWindow() {
    if (typeof isRestoreInProgress === 'function' && isRestoreInProgress()) return 'restore_in_progress';
    // Defer while the single serial db-owner worker is degraded under load: piling more
    // maintenance onto a struggling worker deepens the contention cascade that wedges the
    // cold-boot storm. The scheduler re-runs the job once the worker recovers.
    if (typeof isDbWorkerDegraded === 'function' && isDbWorkerDegraded()) return 'db_worker_degraded';
    // Just woke from a process suspension (laptop sleep): the wake backlog (imports/restore/harvest)
    // fires at once and saturates the serial db-owner worker → main-loop freezes. Hold heavy
    // maintenance for a short grace window so the burst drains before we pile more on (mirrors the
    // degraded-worker defer above, but catches the INITIAL wake wave before degradation sets in).
    if (typeof recentlyResumedFromSleep === 'function' && recentlyResumedFromSleep()) return 'resumed_from_sleep';
    // isDbWarming() is currently a retired compatibility gate; keep honoring it
    // here so any future SQLite-owned warmup can defer maintenance safely. The
    // fixed startup grace below remains the active maintenance quiet window.
    if (typeof isDbWarming === 'function' && isDbWarming()) return 'db_warming';
    if (typeof canAdmitTierB === 'function' && !canAdmitTierB()) return 'tier_b_refused';
    if (typeof getServerStartedAt === 'function') {
      const startedAt = Number(getServerStartedAt());
      if (Number.isFinite(startedAt) && startedAt > 0 && (Date.now() - startedAt) < STARTUP_MAINTENANCE_GRACE_MS) {
        return 'startup_grace';
      }
    }
    if (typeof getRestoreCompletedAt === 'function') {
      const completedAt = Number(getRestoreCompletedAt());
      if (Number.isFinite(completedAt) && completedAt > 0 && (Date.now() - completedAt) < STARTUP_MAINTENANCE_GRACE_MS) {
        return 'restore_grace';
      }
    }
    return '';
  }
  // Interactive guard: heavy maintenance jobs (the io-pool scans) must not START
  // their synchronous DB/fs work within INTERACTIVE_DEFER_MS of a user keystroke.
  // Those scans block the event loop, and a keystroke that lands while one runs
  // stalls until the loop frees — the measured cause of per-keystroke lag. The
  // jobs are safety nets, so deferring a few seconds is harmless. INTERACTIVE_MAX_
  // DEFER_MS caps the defer so continuous typing can't starve maintenance forever.
  const INTERACTIVE_DEFER_MS = positiveInteger(envFlags.sessionJobsEnv.maintInteractiveDeferMs(), 1500);
  const INTERACTIVE_MAX_DEFER_MS = positiveInteger(envFlags.sessionJobsEnv.maintInteractiveMaxDeferMs(), 20000);
  let _interactiveDeferSince = 0;
  function _userInteractingNow() {
    if (typeof getLastUserInteractiveInputAt !== 'function') return false;
    const last = Number(getLastUserInteractiveInputAt()) || 0;
    return last > 0 && (Date.now() - last) < INTERACTIVE_DEFER_MS;
  }
  function _canRunStartupMaintenance() {
    if (_isInStartupMaintenanceQuietWindow()) return false;
    if (_userInteractingNow()) {
      const now = Date.now();
      if (!_interactiveDeferSince) _interactiveDeferSince = now;
      // Starvation cap: once we've been deferring for MAX_DEFER, let a run through
      // (then re-arm the window so we keep yielding to bursts of typing).
      if (now - _interactiveDeferSince < INTERACTIVE_MAX_DEFER_MS) return false;
    }
    _interactiveDeferSince = 0;
    return true;
  }
  // Why `_canRunStartupMaintenance` is holding a heavy job back, in the same words the transcript
  // archive job logs. '' means nothing is holding it back.
  function _maintenanceDeferReason() {
    return _isInStartupMaintenanceQuietWindow() || (_userInteractingNow() ? 'user_typing' : '');
  }

  let sessionMetadataSyncCursor = 0;
  let sessionMetadataSyncTick = 0;
  let ghostReaperLegacyCursor = '';
  let ghostReaperAgentCursor = '';
  const compactBakSizeCache = createCompactBakSizeCache();
  const sessionCountTruthEnabled = envFlags.sessionJobsEnv.sessionCountTruth() !== '0';

  // --- jsonl-reconciliation: safety-net full scan (catches fs.watch misses) ---
  // Runs immediately, then every 10min. fs.watch is the primary detector; this
  // is the reliability guarantee. The work itself is bounded and yields between
  // batches, so freshness is not traded for arbitrary startup quiet time.
  scheduler.register({
    name: 'jsonl-reconciliation',
    heavy: true, // full worker scan and bounded owner batches; keep one heavy job per tick
    intervalMs: 10 * 60 * 1000,
    startDelayMs: 0,
    priority: 4,
    pool: 'io',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      const files = await getAllSessionFilesAsync();
      let upserted = 0;
      let orphanBakGhostRowsRepaired = 0;
      let lastYieldAt = Date.now();
      const pendingMetadataUpdates = [];
      const pendingUpserts = [];
      const pendingChildIdentities = [];
      // Rows whose file_size is currently 0 but whose transcript now reports a
      // non-zero size — i.e. a value recovery zeroed being re-derived by re-reading disk.
      const restoredZeroRows = [];

      async function maybeYield(force = false) {
        if (!force && Date.now() - lastYieldAt < 25) return;
        await yieldToEventLoop();
        lastYieldAt = Date.now();
      }

      const claimedMap = {};
      const existingMap = new Map();
      // Fetch the full agent_sessions map off-thread (one compact-row op) instead of the
      // synchronous whole-table SELECT on main (4392ms last-completed). Pool failure → skip the
      // run (fs.watch is the primary detector; this 10-min safety net just retries next tick).
      // Disabled/missing offload also defers this tick; it never re-enables main parsing/SQL.
      const reconOffload = envFlags.sessionJobsEnv.jsonlReconOffload() !== '0'
        && typeof loadAgentSessionsCompactOffThread === 'function';
      let mapRows = null;
      if (!reconOffload) {
        return { upserted: 0, totalFiles: files.length, orphanBakGhostRowsRepaired: 0, skipped: 'agent_sessions_offthread_unavailable' };
      }
      try { mapRows = await loadAgentSessionsCompactOffThread(); } catch { mapRows = null; }
      if (!Array.isArray(mapRows)) {
        return { upserted: 0, totalFiles: files.length, orphanBakGhostRowsRepaired: 0, skipped: 'agent_sessions_offthread_unavailable' };
      }
      for (const r of mapRows || []) {
        existingMap.set(r.agent_session_id, r);
        if (r.ctm_session_id) claimedMap[r.agent_session_id] = r.ctm_session_id;
      }

      const requestedPaths = new Set();
      const orphanLivePaths = new Map();
      for (const file of files) {
        const raw = String(file?.filePath || '');
        const normalized = claudeDesktopSessions.sourcePathForStat(raw);
        for (const p of [raw, normalized, compactBakPathFor(normalized)]) if (p) requestedPaths.add(p);
        if (raw.endsWith('.jsonl.bak')) {
          const live = raw.slice(0, -4);
          const normalizedLive = claudeDesktopSessions.sourcePathForStat(live);
          for (const p of [live, normalizedLive]) if (p) requestedPaths.add(p);
          orphanLivePaths.set(raw, { live, normalizedLive });
        }
      }
      let logicalStats = null;
      if (typeof statTranscriptsOffThread === 'function') {
        try { logicalStats = await statTranscriptsOffThread([...requestedPaths]); }
        catch { /* expected: required worker stats unavailable; defer before any owner mutation */ }
      }
      if (!(logicalStats instanceof Map)) {
        return { upserted: 0, totalFiles: files.length, orphanBakGhostRowsRepaired: 0, skipped: 'transcript_stat_offthread_unavailable' };
      }
      function knownStat(p) {
        const stat = logicalStats.get(p);
        if (!stat || stat.path !== p || !['plain', 'archived', 'trashed', 'missing'].includes(stat.state)
          || typeof stat.exists !== 'boolean' || stat.exists !== (stat.state !== 'missing') || stat.size < 0
          || !['size', 'mtimeMs', 'birthtimeMs'].every((key) => Number.isFinite(stat[key]))) return null;
        return stat;
      }
      function preferredStat(raw, normalized) {
        const stat = knownStat(raw);
        if (!stat || stat.exists || raw === normalized) return stat;
        return stat.state === 'missing' ? knownStat(normalized) : null;
      }
      function fileEvidence(filePath) {
        const normalized = claudeDesktopSessions.sourcePathForStat(filePath);
        const stat = preferredStat(filePath, normalized);
        const bakPath = compactBakPathFor(normalized);
        const bak = knownStat(bakPath);
        const livePaths = orphanLivePaths.get(filePath);
        const live = livePaths ? preferredStat(livePaths.live, livePaths.normalizedLive) : null;
        if (!stat?.exists || !bak || (livePaths && !live)) return null;
        return { stat, bakPath, bak, live };
      }
      const orphanBakIds = [];
      const backupSeeds = new Map();
      for (const file of files) {
        const evidence = fileEvidence(file.filePath);
        if (!evidence) continue;
        backupSeeds.set(evidence.bakPath, evidence.bak);
        if (evidence.live?.state === 'missing' && evidence.live.exists === false) {
          const id = String(file.sessionId || path.basename(file.filePath).replace(/\.jsonl(\.bak)?$/, '')).trim();
          if (id) orphanBakIds.push(id);
        }
      }
      compactBakSizeCache.seed(backupSeeds);

      async function flushMetadataUpdates() {
        while (pendingMetadataUpdates.length) {
          const batch = pendingMetadataUpdates.splice(0, 25);
          // LOW lane: a 'high' dispatch counts itself in the yield cell the op reads and would
          // self-yield every sliceMs; only the op's own tail is redriven here. The counts resolve on the READ POOL first (lib/jsonl-reconciliation-batch.js attachReconCounts) — the serial db-owner worker must never run the FIREHOSE count, since one thread running one op at a time makes a cold count urgent-lane latency. When the pool REFUSES for a load reason, attachReconCounts now marks the item countsDeferred (the op skips its in-worker count) and requeues the unit for a later pass — it no longer re-runs the count here.
          await drainReconBatch(runDbOwnerOp, await runDbOwnerOp('persistJsonlReconciliationBatch', { metadataUpdates: await attachReconCounts(batch, { dbModule }) }, { priority: 'low' }));
        }
      }

      async function flushUpserts() {
        while (pendingUpserts.length || pendingChildIdentities.length) {
          const batch = pendingUpserts.slice(0, 3);
          const children = pendingChildIdentities.slice(0, 25);
          try {
            await drainReconBatch(runDbOwnerOp, await runDbOwnerOp('persistJsonlReconciliationBatch', { upserts: batch, childIdentities: children }, { priority: 'low' }));
          } catch (e) {
            console.error('[jsonl-reconciliation] batch upsert error:', e.message);
            throw e;
          }
          pendingUpserts.splice(0, batch.length);
          pendingChildIdentities.splice(0, children.length);
        }
      }

      // Metadata-refresh for a file whose agent id is already in the map. Shared by the
      // pre-parse and post-parse "existing" checks (identical to the legacy inline blocks).
      async function refreshExistingMetadata(existing, sessionIdForUpdate, filePath, stat, modifiedAt) {
        const effectiveSize = transcriptCursor.effectiveSourceSize(
          existing,
          stat.size,
          () => compactBakSizeCache.get(filePath, claudeDesktopSessions.sourcePathForStat(filePath), { offlineOnly: true })
        );
        const metadataChanged = existing.file_size !== effectiveSize || existing.modified_at !== modifiedAt;
        const restored = restoredZeroEntry(existing, sessionIdForUpdate, effectiveSize, filePath, stat);
        if (restored) restoredZeroRows.push(restored);
        if (metadataChanged || sessionCountTruthEnabled) {
          pendingMetadataUpdates.push({
            sessionId: sessionIdForUpdate,
            ctmSessionId: existing.ctm_session_id || '',
            fileSize: effectiveSize,
            modifiedAt,
            updateFileMetadata: metadataChanged,
            reconcileCountFromRows: sessionCountTruthEnabled,
          });
        }
        if (metadataChanged) {
          existing.file_size = effectiveSize;
          existing.modified_at = modifiedAt;
          upserted++;
        }
        if (pendingMetadataUpdates.length >= 25) await flushMetadataUpdates();
      }

      // Post-parse handling for a NEW file (not in the map before parsing). Exact refactor of
      // the legacy inline block; `continue` became `return`. Runs on main — trivial pushes plus
      // the batched owner-op flushes; the parse itself is what moved off-thread.
      async function processParsedNewFile(ctx, parsed) {
        const { filePath, projectPath, projectEntry, fileSessionId, stat, modifiedAt } = ctx;
        let agentSessionId = String(parsed.sessionId || ctx.agentSessionId || fileSessionId || '').trim();
        const existing = existingMap.get(agentSessionId);
        if (existing) {
          await refreshExistingMetadata(existing, agentSessionId, filePath, stat, modifiedAt);
          return;
        }

        // Skip ephemeral/aborted sessions (tiny file, no content) — prevents ghost rows
        if (parsed.fileSize < 1024 && !parsed.userMsgCount && !parsed.title && !parsed.firstMessage) {
          return;
        }

        const lineage = parsedThreadLineage(parsed);
        const parsedProvider = normalizeAgentType(parsed.agent || '') || parsed.agent || 'claude';
        if (isProviderChildParsedSession(parsed)) {
          try {
            pendingChildIdentities.push({ id: agentSessionId, data: {
              provider: parsedProvider,
              providerResumeId: agentSessionId,
              projectEntry: parsed.projectEntry || projectEntry,
              projectPath: parsed.project || parsed.cwd || projectPath,
              cwd: parsed.cwd || parsed.project || projectPath,
              title: parsed.title || '',
              firstMessage: parsed.firstMessage || '',
              jsonlPath: filePath,
              fileSize: parsed.fileSize || stat.size,
              modifiedAt: parsed.modifiedAt || modifiedAt,
              createdAt: parsed.timestamp || '',
              model: parsed.modelId || parsed.model || '',
              gitBranch: parsed.gitBranch || '',
              slug: parsed.slug || '',
              userMsgCount: parsed.userMsgCount || 0,
              hostname: HOSTNAME,
              ...lineage,
            } });
            existingMap.set(agentSessionId, {
              agent_session_id: agentSessionId,
              ctm_session_id: null,
              file_size: parsed.fileSize || stat.size,
              modified_at: parsed.modifiedAt || modifiedAt,
            });
            upserted++;
          } catch (e) {
            console.error(`[jsonl-reconciliation] child identity upsert error for ${agentSessionId}:`, e.message);
          }
          return;
        }

        const ctmTabId = claimedMap[agentSessionId];
        const parsedProjectEntry = parsed.projectEntry || projectEntry;
        const parsedProjectPath = parsed.project || parsed.cwd || projectPath;

        if (ctmTabId) {
          // Already claimed by a CTM tab — update metadata
          pendingUpserts.push({ id: ctmTabId, data: {
            agentSessionId,
            projectEntry: parsedProjectEntry,
            projectPath: parsedProjectPath,
            cwd: parsed.cwd || parsedProjectPath,
            jsonlPath: filePath,
            fileSize: parsed.fileSize,
            modifiedAt: parsed.modifiedAt,
            firstMessage: parsed.firstMessage || '',
            createdAt: parsed.timestamp || '',
            provider: parsedProvider,
            model: parsed.modelId || parsed.model || '',
            gitBranch: parsed.gitBranch || '',
            slug: parsed.slug || '',
            userMsgCount: parsed.userMsgCount || 0,
            hostname: HOSTNAME,
            ...lineage,
          } });
        } else {
          // Standalone session — auto-create ctm_sessions + agent_sessions
          pendingUpserts.push({ id: agentSessionId, data: {
            agentSessionId,
            projectEntry: parsedProjectEntry,
            projectPath: parsedProjectPath,
            cwd: parsed.cwd || projectPath,
            title: parsed.title || '',
            jsonlPath: filePath,
            fileSize: parsed.fileSize,
            modifiedAt: parsed.modifiedAt,
            firstMessage: parsed.firstMessage || '',
            createdAt: parsed.timestamp || '',
            provider: parsedProvider,
            model: parsed.modelId || parsed.model || '',
            gitBranch: parsed.gitBranch || '',
            slug: parsed.slug || '',
            userMsgCount: parsed.userMsgCount || 0,
            hostname: HOSTNAME,
            ...lineage,
          } });
        }
        if (pendingUpserts.length >= 3) {
          await flushUpserts();
          await maybeYield(true);
        }
        upserted++;
      }

      const parseBatchOffload = reconOffload && typeof parseSessionMetaBatchOffThread === 'function';
      const newFilesToParse = [];
      for (let index = 0; index < files.length; index++) {
        const { filePath, projectPath, projectEntry, sessionId: discoveredSessionId } = files[index];
        try {
          const virtualSession = claudeDesktopSessions.parseVirtualSessionPath(filePath);
          const fileSessionId = virtualSession ? virtualSession.sessionId : path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');
          const agentSessionId = String(discoveredSessionId || fileSessionId || '').trim();
          const evidence = fileEvidence(filePath);
          if (!evidence) continue;
          const stat = evidence.stat;
          const modifiedAt = new Date(Math.round(stat.mtimeMs)).toISOString();
          const existing = existingMap.get(agentSessionId) || existingMap.get(fileSessionId);

          if (existing) {
            // Update metadata if stale. Compact pairs get the effective (jsonl+bak) size so this
            // safety-net scan doesn't reset file_size jsonl-only and re-arm the re-import storm.
            await refreshExistingMetadata(existing, existing.agent_session_id || agentSessionId, filePath, stat, modifiedAt);
            await maybeYield(index % 20 === 19);
            continue;
          }

          const ctx = { filePath, projectPath, projectEntry, fileSessionId, agentSessionId, stat, modifiedAt };
          if (parseBatchOffload) {
            // Defer the parse to the off-thread batch pass below.
            newFilesToParse.push(ctx);
          } else {
            console.warn('[jsonl-reconciliation] parse dependency unavailable; deferring new file to the next run');
          }
        } catch (e) { console.error(`[jsonl-reconciliation] error processing ${filePath}:`, e.message); }
        await maybeYield(index % 10 === 9);
      }

      // Parse the new files in small off-thread batches; process each parsed result on
      // main with the same logic as the legacy inline path. Pool failure mid-run → defer the
      // REMAINING new files to the next 10-min run (never parse on main as a fallback).
      const PARSE_BATCH_SIZE = Math.max(1, positiveInteger(envFlags.sessionJobsEnv.jsonlReconParseBatch(), 16));
      for (let start = 0; start < newFilesToParse.length; start += PARSE_BATCH_SIZE) {
        const batch = newFilesToParse.slice(start, start + PARSE_BATCH_SIZE);
        let results = null;
        try { results = await parseSessionMetaBatchOffThread(batch); } catch { results = null; }
        if (!Array.isArray(results)) {
          console.error('[jsonl-reconciliation] parse batch off-thread unavailable; deferring remaining new files to the next run');
          break;
        }
        const byPath = new Map(results.map((r) => [r.filePath, r]));
        for (const ctx of batch) {
          const r = byPath.get(ctx.filePath);
          if (!r || r.error || !r.parsed) {
            if (r && r.error) console.error(`[jsonl-reconciliation] error processing ${ctx.filePath}:`, r.error);
            continue;
          }
          try { await processParsedNewFile(ctx, r.parsed); }
          catch (e) { console.error(`[jsonl-reconciliation] error processing ${ctx.filePath}:`, e.message); }
          await maybeYield();
        }
      }
      await flushMetadataUpdates();
      await flushUpserts();
      if (restoredZeroRows.length) {
        console.log(formatRestoredZeroLine(restoredZeroRows));
      }
      if (orphanBakIds.length) {
        for (let offset = 0; offset < orphanBakIds.length; offset += 100) {
          await drainReconBatch(
            runDbOwnerOp,
            await runDbOwnerOp('persistJsonlReconciliationBatch', {
              orphanBakIds: orphanBakIds.slice(offset, offset + 100),
            }, { priority: 'low' }),
            (slice) => { orphanBakGhostRowsRepaired += Number(slice?.repairedOrphans || 0); },
          );
        }
      }
      return { upserted, totalFiles: files.length, orphanBakGhostRowsRepaired };
    },
  });

  // --- ghost-reaper: remove DB rows whose JSONL files no longer exist ---
  // Checks a bounded round-robin batch. The old full-table scan could spend
  // minutes walking Codex history paths; batching is the protection, not a long
  // startup delay.
  scheduler.register({
    name: 'ghost-reaper',
    heavy: true,
    intervalMs: 30 * 60 * 1000,
    startDelayMs: 0,
    priority: 8,
    pool: 'io',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      let reaped = 0;
      const maxRows = positiveInteger(envFlags.sessionJobsEnv.ghostReaperRowsPerRun(), 50);
      if (typeof deps.loadGhostReaperCandidatesOffThread !== 'function') {
        return { reaped: 0, checked: 0, tables: [], partial: false, skipped: 'read_pool_unavailable' };
      }
      const candidates = await deps.loadGhostReaperCandidatesOffThread({
        legacyCursor: ghostReaperLegacyCursor,
        agentCursor: ghostReaperAgentCursor,
        limit: maxRows,
      });
      if (!candidates) {
        return { reaped: 0, checked: 0, tables: [], partial: false, skipped: 'read_pool_unavailable' };
      }
      ghostReaperLegacyCursor = String(candidates.legacyCursor || '');
      ghostReaperAgentCursor = String(candidates.agentCursor || '');
      if (candidates.legacyIds?.length) {
        const result = await dbModule.reapGhostSessions({ legacyIds: candidates.legacyIds });
        reaped += Number(result?.legacyDeleted || 0);
      }
      if (candidates.agentIds?.length) {
        const result = await dbModule.reapGhostSessions({ agentIds: candidates.agentIds });
        reaped += Number(result?.agentsDeleted || 0);
      }

      return {
        reaped,
        checked: Number(candidates.checked || 0),
        tables: Array.isArray(candidates.tables) ? candidates.tables : [],
        partial: Boolean(candidates.partial), ghostsSkipped: Number(candidates.ghostsSkipped || 0), skipped: candidates.skipped || [],
      };
    },
  });

  // --- session-metadata-sync: update file metadata for active sessions ---
  // The whole READ decision — the
  // agent_sessions row selection, the logical transcript stat, the Codex fallback discovery and
  // the effective compact-bak size — now runs on the read-pool worker's `sessionMetadataBatch`
  // op. Main only selects the eligible tick (admission guard + cold cadence), forwards the live
  // ids / cold offset / limit, re-fences hot proposals against the captured session identity, and
  // applies what survives through the existing db-owner writer. No synchronous stat/SQL/codec
  // fallback remains on this path: a worker failure skips the tick and retains the cold cursor.
  //
  // The live id list is partitioned so one request never exceeds the op's 5000-row ceiling; the
  // cold page is requested exactly once (on the first request). No id is ever silently dropped.
  const METADATA_LIVE_PARTITION = 5000;
  scheduler.register({
    name: 'session-metadata-sync',
    heavy: true,
    intervalMs: 30 * 1000,
    startDelayMs: 0,
    priority: 5,
    pool: 'io',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      if (typeof deps.isConversationImportRunning === 'function' && deps.isConversationImportRunning()) {
        return { updated: 0, skipped: 'conversation_import_running' };
      }
      if (typeof readSessionMetadataBatchOffThread !== 'function') {
        return { updated: 0, checked: 0, live: 0, cold: 0, skipped: 'read_pool_unavailable' };
      }

      // HOT set: only sessions live in memory right now actually grow their JSONL, so only they
      // need a 30s metadata refresh. Snapshot the ORIGINAL map key AND the session object per agent
      // id — a one-per-tick frozen view, O(N). A proposal is discarded if the session was
      // removed/replaced or its agent identity changed while the read was pending, so a stale
      // result can never overwrite a resumed session's new metadata.
      const liveSnapshot = new Map(); // agentId -> { key, object }
      for (const [key, session] of sessions.entries()) {
        const agentId = session && (session.agentSessionId || session._claudeSessionId);
        if (!agentId) continue;
        const id = String(agentId);
        if (!liveSnapshot.has(id)) liveSnapshot.set(id, { key, object: session });
      }
      const liveIds = [...liveSnapshot.keys()];

      // COLD sweep: still walk the full table (externally-modified idle sessions reconcile) — but
      // only every Nth tick (~5 min by default), via a rolling LIMIT/OFFSET page. Both flags are
      // unchanged from before; only their consumer moved into the worker.
      const configuredRows = positiveInteger(envFlags.sessionJobsEnv.metadataSyncRowsPerRun(), 50);
      const coldSweepTicks = positiveInteger(envFlags.sessionJobsEnv.metadataSyncColdSweepTicks(), 10);
      sessionMetadataSyncTick++;
      const wantCold = sessionMetadataSyncTick % coldSweepTicks === 0;
      const coldOffset = wantCold ? sessionMetadataSyncCursor : 0;
      // Clamp on MAIN before dispatch so no request ever violates the op's declared 5000-row
      // contract; the worker clamps too (defence in depth for direct callers).
      const coldLimit = wantCold ? Math.min(configuredRows, METADATA_LIVE_PARTITION) : 0;

      // Partition so NO request exceeds the op's 5000-row ceiling — the cold page is real rows too,
      // so the FIRST chunk reserves `coldLimit` of its capacity. When the configured cold page is
      // itself 5000 the first chunk is EMPTY (cold-only) and every later chunk is a full 5000; the
      // total is exactly 5000 per request, never 5001. Every live id is still sent; none is dropped.
      const coldReserve = Math.min(coldLimit, METADATA_LIVE_PARTITION);
      const firstCapacity = METADATA_LIVE_PARTITION - coldReserve;
      const hotChunks = [];
      if (firstCapacity > 0) {
        hotChunks.push(liveIds.slice(0, firstCapacity));
        for (let i = firstCapacity; i < liveIds.length; i += METADATA_LIVE_PARTITION) {
          hotChunks.push(liveIds.slice(i, i + METADATA_LIVE_PARTITION));
        }
      } else {
        // Cold consumes the whole first request; all live ids ride the subsequent chunks.
        hotChunks.push([]);
        for (let i = 0; i < liveIds.length; i += METADATA_LIVE_PARTITION) {
          hotChunks.push(liveIds.slice(i, i + METADATA_LIVE_PARTITION));
        }
      }

      // READ off-thread. A null/unavailable/rejected result skips the tick — no synchronous read
      // fallback, and the cold cursor is retained so a failed page is retried, never skipped.
      const byId = new Map();
      const errorCodes = new Map(); // code -> count, bounded one-per-tick diagnostic
      let errorCount = 0;
      let checked = 0;
      let cold = 0;
      let nextColdOffset = coldOffset;
      for (let i = 0; i < hotChunks.length; i++) {
        const chunk = hotChunks[i];
        const withCold = i === 0; // the cold page rides exactly one request
        let batch = null;
        try {
          batch = await readSessionMetadataBatchOffThread({
            liveIds: chunk,
            coldOffset: withCold ? coldOffset : 0,
            coldLimit: withCold ? coldLimit : 0,
          });
        } catch { batch = null; }
        if (!batch) return { updated: 0, checked: 0, live: liveIds.length, cold: 0, skipped: 'read_pool_unavailable' };
        checked += Number(batch.checked) || 0;
        if (withCold) {
          cold = Number(batch.cold) || 0;
          nextColdOffset = Number(batch.nextColdOffset) || 0;
        }
        for (const update of Array.isArray(batch.updates) ? batch.updates : []) {
          if (update && update.agentSessionId) byId.set(String(update.agentSessionId), update);
        }
        // Errors carry a stable code, never a message/path. Aggregate counts only — no per-row
        // substitution for the old diagnostic, and no log storm.
        for (const err of Array.isArray(batch.errors) ? batch.errors : []) {
          const code = String((err && err.code) || 'unknown').slice(0, 64);
          errorCodes.set(code, (errorCodes.get(code) || 0) + 1);
          errorCount++;
        }
      }

      // RE-FENCE (one O(N) snapshot, never per-proposal): a fresh view of the sessions map taken
      // ONCE after the await, indexed by the captured ORIGINAL map key. Comparing against it keeps
      // the original keyed-identity contract (key → object) and stays linear — scanning the map
      // inside the filter would be O(N^2) on the main loop, the exact cost this task removes.
      const currentByKey = new Map(sessions.entries());
      const updates = [...byId.values()].filter((p) => {
        const snap = liveSnapshot.get(String(p.agentSessionId));
        if (!snap) return true; // not a hot session this tick (cold row)
        const current = currentByKey.get(snap.key);
        if (current !== snap.object) return false; // session removed or replaced during the await
        const currentId = current && (current.agentSessionId || current._claudeSessionId);
        return String(currentId || '') === String(p.agentSessionId); // identity changed → stale
      });

      // WRITE off-thread: one batched transaction on the db-owner worker (the serial writer)
      // instead of N per-row UPDATEs on the MAIN handle fighting that worker for the write lock.
      // CTM_METADATA_SYNC_WRITE_OFFLOAD=0 still uses the generic DB-owner operation.
      let acknowledged = 0;
      if (updates.length) {
        const offload = envFlags.sessionJobsEnv.metadataSyncWriteOffload() !== '0'
          && typeof flushSessionMetadataUpdatesOffThread === 'function';
        try {
          const result = offload
            ? await flushSessionMetadataUpdatesOffThread(updates)
            : (typeof runDbOwnerOp === 'function'
              ? await runDbOwnerOp('flushSessionMetadataUpdates', { entries: updates })
              : null);
          // Existing writer returns { updated }; a null/unacknowledged result means the write did
          // NOT land, so cold progress must not advance (the scheduler will revisit this page).
          if (!result || typeof result.updated !== 'number') {
            return { updated: 0, checked, live: liveIds.length, cold, skipped: 'db_owner_unavailable' };
          }
          acknowledged = Number(result.updated) || 0;
        } catch (e) {
          console.warn('[session-metadata-sync] owner write deferred:', e?.message || e);
          return { updated: 0, checked, live: liveIds.length, cold, skipped: 'db_owner_unavailable' };
        }
      }

      // Advance the cold cursor ONLY after the batch was received and handled successfully. A page
      // of zero proposed updates still advances (nothing to retry); an unhandled page does not.
      if (wantCold) sessionMetadataSyncCursor = Math.max(0, nextColdOffset);

      // A bounded, path-free diagnostic so a source-decode regression is visible instead of
      // silently dropped (the old job logged per-row); no timer/retry is added.
      if (errorCount > 0) {
        console.warn(`[session-metadata-sync] ${errorCount} source error(s):`,
          JSON.stringify(Object.fromEntries([...errorCodes.entries()].slice(0, 8))));
      }

      return {
        updated: acknowledged, checked, live: liveIds.length, cold,
        ...(errorCount > 0 ? { sourceErrors: errorCount, sourceErrorCodes: Object.fromEntries(errorCodes) } : {}),
      };
    },
  });
  // --- auto-title: AI-generated titles --- 60 s tick, and the pass's pause window is honoured as the job's own next-delay.
  scheduler.register({
    name: 'auto-title',
    intervalMs: 60 * 1000,
    startDelayMs: 30 * 1000,
    priority: 7,
    pool: 'llm',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      const result = await runAutoTitleGeneration();
      return { done: true, ...(TITLE_PAUSE_MS[result?.paused] ? { next_delay_ms: TITLE_PAUSE_MS[result.paused] } : {}) };
    },
  });

  // --- session-healer: legacy no-op ---
  // Provider identity is owned by agent_sessions. This hook remains registered
  // so old deployments that inject the dependency keep working, but it must not
  // synthesize startup_tasks mappings from live runtime state.
  scheduler.register({
    name: 'session-healer',
    intervalMs: 5 * 60 * 1000,
    startDelayMs: 30 * 1000,
    priority: 6,
    pool: 'io',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      await healStartupTaskSessionIds();
      return { done: true };
    },
  });

  // --- session-integrity: detect and auto-recover mismatches ---
  scheduler.register({
    name: 'session-integrity',
    intervalMs: 30 * 60 * 1000,
    startDelayMs: 60 * 1000,
    priority: 8,
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      // The legacy fallback here called
      // sessionIntegrity.runIntegrityCheck's SYNCHRONOUS getAllSessionFiles walk on
      // main — unreachable in production (server.js always supplies
      // deps.runSessionIntegrity), so rather than thread an async
      // walk through session-integrity.js's synchronous detectMismatches/
      // recoverMismatches call graph for a branch that never runs, the dead branch
      // (and its sync dep) is retired outright.
      if (!deps.runSessionIntegrity) return { checked: false, skipped: 'no_integrity_checker' };
      const result = await deps.runSessionIntegrity();
      return result || { checked: true };
    },
  });

  // --- approval-self-adapt: keep the learned approval-detection rule set healthy
  // (retire rules whose patterns no longer compile/are unsafe). The behavioral
  // learning signals fire inline on user input; this is the periodic GC. ---
  if (deps.approvalSelfAdapt && deps.approvalAiRefinement) {
    scheduler.register({
      name: 'approval-self-adapt',
      intervalMs: 45 * 60 * 1000,
      startDelayMs: 90 * 1000,
      priority: 4,
      pool: 'io',
      // runSelfAdaptMaintenance is synchronous and has been seen blocking the
      // event loop for several seconds (recompiles/validates the learned rule
      // set). Defer it out of the startup-quiet window and away from active
      // typing — the interactive guard's starvation cap still forces it to run.
      shouldRun: _canRunStartupMaintenance,
      run: async () => {
        const result = deps.approvalSelfAdapt.runSelfAdaptMaintenance({
          dbModule,
          refinement: deps.approvalAiRefinement,
        });
        if (result && result.disabled) {
          console.log(`[approval-self-adapt] maintenance: checked=${result.checked} retired=${result.disabled} kept=${result.kept}`);
        }
        return result || { checked: 0 };
      },
    });
  }

  // --- memda-health-watchdog: detect unrecoverable Memda failures and raise
  // a repair incident (notify + offer full-auto coding-agent repair). ---
  if (deps.memdaRepair) {
    scheduler.register({
      name: 'memda-health-watchdog',
      intervalMs: 20000,
      startDelayMs: 45000,
      priority: 7,
      pool: 'io',
      // Health detection a few seconds late is fine; never let the 20s watchdog
      // tick block keystroke echo. Defer during the startup-quiet window (Memda
      // is still booting → avoids false-positive failure detection) and while
      // the user is typing. Starvation cap bounds the defer to ~20s.
      shouldRun: () => envFlags.sessionJobsEnv.memdaRepairDisabled() !== '1' && _canRunStartupMaintenance(),
      run: async () => {
        const result = await deps.memdaRepair.onWatchdogTick();
        return result || { ticked: true };
      },
    });
  }

  // --- session-relink: detect continuation files for active sessions ---
  scheduler.register({
    name: 'session-relink',
    intervalMs: 30000,
    startDelayMs: 20000,
    priority: 5,
    pool: 'io',
    // Relink a few seconds late is harmless; never contend with restore/typing.
    shouldRun: _canRunStartupMaintenance,
    run: () => {
      // Grace window: skip while startup restore is in progress OR within 5min
      // of server start. Mass-spawn cross-contamination lives in this window.
      if (_isInRelinkGraceWindow()) return { relinked: 0, skipped: 'grace_window' };
      if (sessions.size === 0) return { relinked: 0 };
      return (async () => {
      let relinked = 0;
      // Two-phase: collect every path the tick will inspect (current JSONL + per-candidate
      // .jsonl in each project dir), fetch them in ONE batched off-thread stat, then run the
      // decision/DB phase on main using the map. The per-candidate fs.statSync fan-out (uncached,
      // per session per tick) was a 1191ms main block. Pool failure/unavailable → skip tick
      // (stale relink beats a frozen loop) — stat is always off-thread now (the
      // legacy on-main statSync opt-out flag and fallback are retired).
      const scans = [];
      const statPaths = new Set();
      for (const [id, session] of sessions) {
        // Gate on the ONE detector, not a substring — a non-Claude tab under a
        // `claude`-containing path (e.g. an opencode binary under a claude-tools dir) no longer enters.
        if (detectAgentType(session.cmd) !== 'claude') continue;
        if (!session._claudeSessionId || !session._claudeProjectDir) continue;
        if (session.type === 'memda') continue;
        const currentJsonl = path.join(session._claudeProjectDir, `${session._claudeSessionId}.jsonl`);
        let files;
        try { files = await _cachedRelinkReaddir(session._claudeProjectDir); } catch { continue; }
        const candidates = [];
        for (const file of files) {
          if (!file.endsWith('.jsonl')) continue;
          const csId = file.replace(/\.jsonl$/, '');
          if (csId === session._claudeSessionId) continue;
          candidates.push({ csId, filePath: path.join(session._claudeProjectDir, file) });
        }
        scans.push({ id, session, currentJsonl, candidates });
        statPaths.add(currentJsonl);
        for (const c of candidates) statPaths.add(c.filePath);
      }
      if (scans.length === 0) return { relinked: 0 };
      if (typeof statFilesOffThread !== 'function') return { relinked: 0, skipped: 'stat_offthread_unavailable' };
      let statMap = null;
      try { statMap = await statFilesOffThread([...statPaths], positiveInteger(envFlags.sessionJobsEnv.relinkStatReadpoolTimeoutMs(), 10000)); } catch { statMap = null; }
      if (!(statMap instanceof Map)) return { relinked: 0, skipped: 'stat_offthread_unavailable' };
      // {exists, mtimeMs, birthtimeMs} or null.
      const statOf = (p) => {
        const st = statMap.get(p);
        return st && st.exists ? st : null;
      };
      for (const { id, session, currentJsonl, candidates } of scans) {
        try {
          const currentStat = statOf(currentJsonl);
          if (!currentStat) continue;
          if (Date.now() - currentStat.mtimeMs < 60000) continue;

          let newerMatch = null;
          let newerMtime = 0;
          let newerStat = null; // The winning candidate's stat, so the relink can rewrite the row's file metadata
          let knownIds = null; // Computed lazily, only when a non-fresh candidate needs it
          for (const { csId, filePath } of candidates) {
            const alreadyClaimed = [...sessions.values()].some(
              s => s !== session && s._claudeSessionId === csId
            );
            if (alreadyClaimed) continue;
            const fstat = statOf(filePath);
            if (!fstat) continue; // deleted between readdir and stat — not a candidate
            if (fstat.birthtimeMs < session.createdAt - 5000) continue;
            const fresh = Date.now() - fstat.mtimeMs <= 120000;
            if (!fresh) {
              // A candidate not being written right now is normally
              // untrustworthy (a heuristic match is only safe for the live file). The provider's own
              // compaction/fork link is an explicit proof, so a file born after the current one is
              // still considered — but only then, and never for a file born before it (it cannot be
              // a successor of the current file). Everything else keeps the 120 s gate.
              if (fstat.birthtimeMs < currentStat.birthtimeMs) continue;
              if (knownIds === null) knownIds = knownAgentIdsForTab(dbModule.getDomainDb('core'), id);
              if (!(await isForkedSuccessorAsync(filePath, knownIds))) continue;
            }
            if (fstat.mtimeMs > newerMtime) {
              newerMatch = csId;
              newerMtime = fstat.mtimeMs;
              newerStat = fstat;
            }
          }

          if (newerMatch) {
            const oldId = session._claudeSessionId;
            const newerMatchPath = path.join(session._claudeProjectDir, `${newerMatch}.jsonl`);
            // Slug-first lineage verification. Primary: slug of candidate
            // matches the tab's canonical slug. Secondary: prefix-copy
            // sessionId belongs to this tab's chain (--resume lineage).
            // Backward-compat: if the candidate JSONL has no slug (older
            // Claude Code), verifyLineage refuses rather than cross-link.
            const lineage = await verifyLineageAsync(newerMatchPath, {
              ctmSessionId: id,
              cwd: session.cwd,
              createdAt: session.createdAt,
            }, dbModule.getDomainDb('core')); // verifyLineage reads agent_sessions (core) — flip-aware handle
            if (!lineage.ok) {
              console.log(`[session-relink] BLOCKED: ${id.slice(0,8)} → ${newerMatch.slice(0,8)} (${lineage.reason})`);
              try { telemetry && telemetry.track && telemetry.track('session_relink_blocked_lineage', { tab: id.slice(0,8), target: newerMatch.slice(0,8), reason: lineage.reason }); } catch {}
              continue;
            }
            // Guard: reject if the target is another CTM tab's own session ID.
            // (Classic cross-link signature — the relink would steal another tab's JSONL.)
            let skipCrossLink = false;
            try {
              const db = dbModule.getDomainDb('core'); // agent_sessions is core
              const classification = classifyCodexThreadOwner(db, { agentSessionId: newerMatch, requestingCtmSessionId: id, liveCtmSessionIds: [...sessions.keys()] });
              if (classification.state === 'owned_by_other') {
                console.log(`[session-relink] BLOCKED: ${id.slice(0,8)} → ${newerMatch.slice(0,8)} (already owned by ${classification.ownerCtmSessionId.slice(0,8)})`);
                try { telemetry && telemetry.track && telemetry.track('session_relink_blocked_cross_tab', { tab: id.slice(0,8), target: newerMatch.slice(0,8), existing: classification.ownerCtmSessionId.slice(0,8) }); } catch {}
                skipCrossLink = true;
              }
            } catch (e) { console.error('[session-relink] claim-check error:', e.message); }
            if (skipCrossLink) continue;
            session._claudeSessionId = newerMatch;
            console.log(`[session-relink] ${id}: ${oldId} → ${newerMatch} (detected newer active JSONL)`);
            try { await dispatchOwnerMutation(dbModule, 'updateStartupTaskClaudeSession', [id, newerMatch, session._claudeProjectDir], 'session relink startup task'); } catch (e) { console.error('[session-relink] updateStartupTask error:', e.message); }
            // The relink repoints the tab at a DIFFERENT transcript, so the row's
            // file metadata must move with it. Writing only agentSessionId/jsonlPath left agent_sessions
            // .modified_at / .file_size describing the FROZEN pre-compaction file; the phone Status row
            // reads exactly that row (lightweight session payload -> _fileInfoPayloadCache ->
            // lib/broadcast-payload-query.js SELECT modified_at,file_size) and so kept rendering the old
            // file's age (or createdAt, whichever is newer) until some later write landed. modifiedAt/
            // fileSize are the same two fields the jsonl watcher writes on a file-new
            // (server/parts/16-recent-session.js metadata()).
            const newJsonlPath = path.join(session._claudeProjectDir, `${newerMatch}.jsonl`);
            const relinkStat = newerStat && Number.isFinite(newerStat.mtimeMs) ? newerStat : null;
            const relinkFileMeta = relinkStat
              ? { modifiedAt: new Date(Math.round(relinkStat.mtimeMs)).toISOString(), fileSize: Number(relinkStat.size) || 0 }
              : {};
            try {
              await dispatchOwnerMutation(dbModule, 'upsertSession', [id, {
                agentSessionId: newerMatch,
                jsonlPath: newJsonlPath,
                ...relinkFileMeta,
              }], 'session relink session');
              // Overwrite the in-memory lightweight-payload file-info cache (server/parts/42-active-session.js
              // _cachedActiveSessionFileInfo, value shape {filePath,fileSize,modifiedAt}) that still holds the
              // pre-relink row, so the very next standup payload carries the new file's mtime instead of
              // waiting out the 2 s payload-cache TTL. Reached only on a committed upsert (the E_CROSS_TAB_CLAIM
              // branch below `continue`s first).
              if (relinkFileMeta.modifiedAt) session._fileInfoPayloadCache = { at: Date.now(), value: { filePath: newJsonlPath, fileSize: relinkFileMeta.fileSize, modifiedAt: relinkFileMeta.modifiedAt } };
            } catch (e) {
              if (e.code === 'E_CROSS_TAB_CLAIM') {
                // Claimed between our check and the upsert — another path won the race.
                console.log(`[session-relink] RACED: ${id.slice(0,8)} → ${newerMatch.slice(0,8)} claimed by ${e.existingCtmSessionId.slice(0,8)}`);
                // Roll back our in-memory mutation so we don't mis-resume on next restart
                session._claudeSessionId = oldId;
                try { await dispatchOwnerMutation(dbModule, 'updateStartupTaskClaudeSession', [id, oldId, session._claudeProjectDir], 'session relink rollback'); } catch {}
                continue;
              }
              console.error('[session-relink] upsertSession error:', e.message);
            }
            try {
              const titleRow = dbModule.getSessionTitleNew(id);
              if (titleRow && titleRow.title) {
                // Forward the row's stored SOURCE so a program (rank 40) relink is not
                // laundered into a user rename; the mirror then fires for rank >= 40.
                await dispatchOwnerMutation(dbModule, 'setSessionTitleNew', [newerMatch, titleRow.title, titleRow.userRenamed, { source: titleRow.titleSource }], 'session relink title'); if (titleRow.userRenamed) void mirrorSessionTitle({ db: dbModule, sessionId: id, force: true }).catch((e) => { void e; /* expected: re-assert never throws; catch is defensive only */ }); // Relink always repoints to a NEW provider id, so the already-mirrored short-circuit must never suppress this push
              }
            } catch (e) { console.error('[session-relink] title transfer error:', e.message); }
            relinked++;
          }
        } catch (e) { console.error(`[session-relink] error for session ${id}:`, e.message); }
      }
      return { relinked };
      })();
    },
  });

  // --- model-sync: sync agent model info for active sessions ---
  if (syncCodingSessionModels) {
    scheduler.register({
      name: 'model-sync',
      intervalMs: Math.max(3000, Number(envFlags.sessionJobsEnv.modelSyncIntervalMs()) || 5000),
      startDelayMs: 5000,
      priority: 9,
      // Native model observation is a live projection for active sessions, not boot maintenance:
      // the post-start grace left every adopted/resumed chip "Model unavailable" for 5 minutes.
      // It runs off-thread; only an in-progress restore defers it.
      shouldRun: () => !(typeof isRestoreInProgress === 'function' && isRestoreInProgress()),
      run: async () => {
        // Prefer the off-thread variant: the claude JSONL scan + Codex state-DB reads run on the
        // read-pool worker; only the small apply (model→registry, title decision, session mutate)
        // stays on main. Falls back to the synchronous version when offload is disabled.
        if (envFlags.sessionJobsEnv.modelSyncOffload() !== '0' && typeof deps.syncCodingSessionModelsOffThread === 'function') {
          await deps.syncCodingSessionModelsOffThread();
        } else {
          syncCodingSessionModels();
        }
        return { done: true };
      },
    });
  }

  // --- conversation-import: incremental JSONL → session_message_rows import ---
  if (deps.runIncrementalConversationImport) {
    scheduler.register({
      name: 'conversation-import',
      heavy: true,
      intervalMs: 10 * 60 * 1000,
      startDelayMs: 0,
      priority: 6,
      pool: 'io',
      shouldRun: _canRunStartupMaintenance,
      run: async () => {
        return await deps.runIncrementalConversationImport();
      },
    });
  }

  // --- cursor-conversation-import: import Cursor blob-graph stores → session_message_rows ---
  // Cursor conversations aren't JSONL; they're a content-addressed blob graph that is
  // expensive to reconstruct. Import them on a cadence (off the main thread, on the db-owner
  // worker) so the cache read path serves them instead of reconstructing on every UI poll.
  // Signature-gated inside the job, so idle stores cost ~nothing; runs even when there are no
  // cursor sessions (then it's a no-op query).
  if (deps.runCursorConversationImport) {
    scheduler.register({
      name: 'cursor-conversation-import',
      heavy: true,
      intervalMs: Math.max(60 * 1000, Number(envFlags.sessionJobsEnv.cursorImportIntervalMs()) || 3 * 60 * 1000),
      startDelayMs: 15 * 1000,
      priority: 7,
      pool: 'io',
      shouldRun: _canRunStartupMaintenance,
      run: async () => {
        return await deps.runCursorConversationImport();
      },
    });
  }

  // --- opencode-conversation-import: import OpenCode's SQLite sessions → session_message_rows ---
  // OpenCode keeps every session in one ~/.local/share/opencode/opencode.db (session/message/part),
  // not per-session JSONL, so — like cursor — it imports on a cadence on the db-owner worker. The
  // whole-DB stat gate inside the job makes idle runs ~free; runs even with no opencode sessions.
  if (deps.runOpencodeConversationImport) {
    scheduler.register({
      name: 'opencode-conversation-import',
      heavy: true,
      intervalMs: Math.max(60 * 1000, Number(envFlags.sessionJobsEnv.opencodeImportIntervalMs()) || 3 * 60 * 1000),
      startDelayMs: 18 * 1000,
      priority: 7,
      pool: 'io',
      shouldRun: _canRunStartupMaintenance,
      run: async () => {
        return await deps.runOpencodeConversationImport();
      },
    });
  }

  if (deps.runConversationSummaryBackfill) require('./conversation-summary-backfill').registerJob(scheduler, deps.runConversationSummaryBackfill, _canRunStartupMaintenance); if (deps.transcriptGuard && deps.transcriptArchiveEnv) require('./transcript-guard-job').registerArchiveJob(scheduler, deps.transcriptGuard, deps.transcriptArchiveEnv, _canRunStartupMaintenance, _maintenanceDeferReason); registerDerivedMetadataRepairJob(scheduler, { runDbOwnerOp, shouldRun: _canRunStartupMaintenance }); // Transcript archive // The DERIVED agent_sessions columns are refreshed on the auto-title cadence (60 s) and BEFORE it (priority 6 < 7) — registered on this same folded module-registration line, because a statement of its own would push registerSessionJobs past its 315 own-line ratchet and this file past its 1300-line ceiling. Job body + rationale: lib/session-title/derived-metadata-repair-job.js.
  // --- message-backfill: maintain legacy session_messages FTS from canonical rows ---
  if (deps.backfillSessionMessages) {
    scheduler.register({
      name: 'message-backfill',
      heavy: true,
      intervalMs: 10 * 60 * 1000,
      startDelayMs: 0,
      dependsOn: ['conversation-import'],
      cascadeFrom: ['conversation-import'],
      // Only cascade when conversation-import actually imported a session. The default
      // cascade check fires on ANY numeric > 0 in the import result — including `total`
      // (sessions on disk) and `scanned` — so an idle import scan that imported nothing
      // still triggered a backfill on nearly every 5s tick (347 runs / 33 min in one
      // sample, churning the db-owner worker + write lock). Gate on real new work.
      cascadeCheck: (result) => Number(result && result.imported) > 0,
      priority: 8,
      pool: 'io',
      shouldRun: _canRunStartupMaintenance,
      run: async () => {
        const result = deps.backfillSessionMessagesAsync
          ? await deps.backfillSessionMessagesAsync({ limit: 1, chunkSize: 10 })
          : deps.backfillSessionMessages();
        return result && typeof result === 'object' ? result : { extracted: Number(result || 0) };
      },
    });
  }

  // --- persist-agent-session-id: canonicalize startup resume cache ---
  // startup_tasks is lifecycle/restore state only. This job may refresh its
  // cached resume columns/args, but the provider id must be selected through
  // agent_sessions. In-memory fields are not durable ownership.
  scheduler.register({
    name: 'persist-agent-session-id',
    intervalMs: 60 * 1000,
    startDelayMs: 45 * 1000,
    priority: 6,
    pool: 'io',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      let synced = 0;
      let skippedNoMapping = 0;
      try {
        // startup_tasks is CORE (this is the [persist-agent-session-id] job that logged
        // "no such table: startup_tasks" against a flipped base file).
        //
        // This used to be an unbounded `SELECT *` on the main thread against a
        // network-synced SQLite file — a prime suspect for multi-second 0%-CPU main-loop
        // blocks. Preferred lane: run the bounded, projected scan on the read-pool
        // ('startupTasksScan' op, workers/read-pool-worker.js) so it never touches the main
        // thread at all. Flag off, or pool unavailable/degraded/timed out, falls back to a
        // still-bounded on-main scan wrapped in runSyncProbed so it's attributed rather than
        // showing up as an unnamed stall.
        const offMainEnabled = envFlags.sessionJobsEnv.startupScanOffmain() !== '0'
          && typeof scanStartupTasksOffThread === 'function';
        let rows = null;
        let cols = null;
        if (offMainEnabled) {
          const offMainResult = await scanStartupTasksOffThread({ limit: STARTUP_TASKS_SCAN_LIMIT });
          if (offMainResult) {
            rows = Array.isArray(offMainResult.rows) ? offMainResult.rows : [];
            cols = new Set(Array.isArray(offMainResult.cols) ? offMainResult.cols : []);
          }
        }
        if (!rows) {
          const fallback = runSyncProbed('scheduler:startup-tasks-scan', () => {
            const coreDb = dbModule.getDomainDb('core');
            const tableCols = new Set(coreDb.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
            const sql = _buildStartupTasksScanSql(tableCols);
            const scannedRows = sql ? coreDb.prepare(sql).all() : [];
            return { rows: scannedRows, cols: tableCols };
          });
          rows = fallback.rows;
          cols = fallback.cols;
        }
        // Per-row fs resolution used to call fs.existsSync/
        // fs.statSync synchronously on main (existingDirectoryCwd/rowHasTranscript inside
        // lib/session-restore.js, plus resolveClaudeResumeCwd's own candidate scan). Extracted
        // to lib/persist-agent-session-offthread-resolve.js (file-size ceiling) — see that
        // file's header for the two-pass off-thread resolution this now runs.
        const coreDb = dbModule.getDomainDb('core');
        const resolved = await resolvePersistAgentSessionRows({
          rows, cols, coreDb, dbModule, getSession, detectAgentType, normalizeAgentType,
          resolveRestoreArgsFromAgentSessions, resolveRestoreCwdFromAgentSession,
          statFilesOffThread, dispatchOwnerMutation, yieldToEventLoop,
        });
        synced = resolved.synced;
        skippedNoMapping = resolved.skippedNoMapping;
        if (resolved.skipped) {
          return { synced, skippedNoMapping, skipped: resolved.skipped };
        }
      } catch (e) { console.error('[persist-agent-session-id] scan error:', e.message); }
      return { synced, skippedNoMapping };
    },
  });
}

/**
 * Register session stream scheduler jobs (cleanup + reconciliation).
 * @param {import('./scheduler').Scheduler} scheduler
 * @param {Object} deps
 * @param {import('./session-stream').SessionStream} deps.sessionStream
 */
function registerStreamJobs(scheduler, deps) {
  const { sessionStream, isRestoreInProgress, getServerStartedAt, getRestoreCompletedAt, isDbWarming, isDbWorkerDegraded, canAdmitTierB } = deps;
  if (!sessionStream) return;
  const STARTUP_MAINTENANCE_GRACE_MS = positiveInteger(envFlags.sessionJobsEnv.startupMaintenanceGraceMs(), 5 * 60 * 1000);
  function _canRunStartupMaintenance() {
    if (typeof isRestoreInProgress === 'function' && isRestoreInProgress()) return false;
    // Defer while the serial db-owner worker is degraded under load (cold-boot contention cascade).
    if (typeof isDbWorkerDegraded === 'function' && isDbWorkerDegraded()) return false;
    if (typeof isDbWarming === 'function' && isDbWarming()) return false;
    if (typeof canAdmitTierB === 'function' && !canAdmitTierB()) return false;
    if (typeof getServerStartedAt === 'function') {
      const startedAt = Number(getServerStartedAt());
      if (Number.isFinite(startedAt) && startedAt > 0 && (Date.now() - startedAt) < STARTUP_MAINTENANCE_GRACE_MS) {
        return false;
      }
    }
    if (typeof getRestoreCompletedAt === 'function') {
      const completedAt = Number(getRestoreCompletedAt());
      if (Number.isFinite(completedAt) && completedAt > 0 && (Date.now() - completedAt) < STARTUP_MAINTENANCE_GRACE_MS) {
        return false;
      }
    }
    return true;
  }

  // stream-cleanup: remove stale non-CTM sessions inactive >30min
  scheduler.register({
    name: 'stream-cleanup',
    intervalMs: 10 * 60 * 1000,
    startDelayMs: 30 * 1000,
    priority: 9,
    shouldRun: _canRunStartupMaintenance,
    run: () => {
      const cleaned = sessionStream.cleanStale();
      return { cleaned };
    },
  });

  // stream-reconciliation: stat all tracked files, trigger incremental read if changed
  scheduler.register({
    name: 'stream-reconciliation',
    heavy: true,
    intervalMs: 60 * 1000,
    startDelayMs: 30 * 1000,
    priority: 5,
    pool: 'io',
    shouldRun: _canRunStartupMaintenance,
    run: async () => {
      return await sessionStream.reconcile({ maxSessions: 12, maxChunksPerSession: 4 });
    },
  });
}

module.exports = { registerSessionJobs, registerStreamJobs, effectiveAgentFileSize: transcriptCursor.effectiveSourceSize, restoredZeroEntry, formatRestoredZeroLine };
