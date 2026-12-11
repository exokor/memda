const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const completeRestore = require('../parts/03-complete-restore');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const remoteTerminal = require('../parts/13-remote-terminal');
const recentSession = require('../parts/16-recent-session');
const scheduleRecent = require('../parts/17-schedule-recent');
const psmartRouting = require('../parts/18-smart-routing');
const markServer = require('../parts/19-mark-server');
const loadMessages = require('../parts/23-load-messages');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const waitState = require('../parts/30-wait-state');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const heartbeatToken = require('../parts/46-heartbeat-token');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const RECONCILE_QUIET_MS = 1200;



// Jsonl-reconciliation offloads. The full agent_sessions map load and the per-new-file
// metadata parse both ran synchronously on main inside the 10-min safety-net scan. Failure
// fallback for both = null → the job skips the affected work this tick (fs.watch remains the
// primary detector; the next run retries) — never the on-main compute.
S._jsonlReconBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_JSONL_RECON_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_JSONL_RECON_COOLDOWN_MS) || 30000),
});

{ const __split_t = S.createMainThreadSessionWalk({
  offthreadRead: scheduleRecent._offthreadRead,
  createReadPoolBreaker: S.createReadPoolBreaker,
  getAllSessionFilesAsync: S.getAllSessionFilesAsyncFromUtils,
  prepareProjectEntries: (items) => S._mainTranscriptReads.prepareProjectEntries(items),
  onDegraded: () => console.warn('[session-files] codex rollout metadata unavailable off-thread; using filename ids this pass'),
}); S.getAllSessionFilesAsyncOnMain = __split_t.getAllSessionFilesAsyncOnMain; S._codexRolloutMetadataBatchOffThread = __split_t.codexRolloutMetadataBatchOffThread; }

S.classifyAndLogBootRoots([
  { name: 'codex', configuredPath: S.codexPaths.resolveCodexSessionsRoot().configuredPath },
  { name: 'claude', configuredPath: path.join(S.serverConfig.HOME, '.claude', 'projects') },
  { name: 'memda', configuredPath: S.memdaTranscript.defaultSessionsDir(process.env) }, { name: 'dsh', configuredPath: path.join(require('../../lib/data-dir').getDataDir(), 'dsh-transcripts') },
]).then((list) => {
  S._transcriptRoots = list;
}).catch((error) => S.errorSink.report('transcript-roots:classify', error));
// Off-main + bounded startup_tasks scan for the scheduler's
// 'persist-agent-session-id' job (lib/session-jobs.js). Resolves to {rows, cols} on
// success, or null when the pool is unavailable/degraded/times out so the caller can
// fall back to a bounded on-main scan (never the previous unbounded SELECT *).
S._startupTasksScanBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_STARTUP_SCAN_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_STARTUP_SCAN_COOLDOWN_MS) || 30000),
});

// session-metadata-sync's read/write worker boundary. Grouped so `_runBootSequence`
// spreads ONE property and stays at its frozen-function baseline. Read = new `sessionMetadataBatch`
// op; write = the pre-existing db-owner flush.
S._sessionMetadataOffThreadDeps = {
  flushSessionMetadataUpdatesOffThread: scheduleRecent._flushSessionMetadataUpdatesOffThread,
  readSessionMetadataBatchOffThread: scheduleRecent._readSessionMetadataBatchOffThread,
  statTranscriptsOffThread: (paths) => S._mainTranscriptReads.statPaths(paths),
};

// Off-thread model/title resolution for syncCodingSessionModels (the model-sync job ran the
// claude JSONL scan + Codex state-DB reads on the main loop every 30s). Resolves to the worker's
// results array on success, or null when the pool is unavailable/times out so the caller can skip
// the tick. Hoisted function declaration — referenced at module load by createCodingAgentModelSync.
S._modelSyncBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_MODEL_SYNC_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_MODEL_SYNC_COOLDOWN_MS) || 30000),
});
S._MODEL_SYNC_TRANSFER_PAGE_SIZE = S.MODEL_RESULT_PAGE_SIZE;

// Off-thread runner for the Memda session-memory endpoint (/api/ctm/session-memory/*).
// That endpoint is polled by Memda MCP routing (memda_context_hint / lookup_context /
// context_pack / search_sessions) from EVERY active agent session; its search/context/
// context-pack handlers run FTS + LIKE scans over 220k+ message rows and a tens-of-MB
// conversation-blob column plus a full JSON.parse of matched conversations. A single search
// was measured blocking the CTM main loop for seconds. Collapse the repeated identical polls with
// a short TTL cache, then run the scan on the read-pool worker (its own read-only WAL
// connection). On pool failure/timeout fall back to the caller's main-thread compute (rare;
// preserves correctness) and open the breaker so a wedged pool isn't hammered until cooldown.
S._CTM_SESSION_MEMORY_CACHE_TTL_MS = Math.max(0, Number(process.env.CTM_SESSION_MEMORY_CACHE_TTL_MS) || 5000);
S._CTM_SESSION_MEMORY_CACHE_MAX = Math.max(16, Number(process.env.CTM_SESSION_MEMORY_CACHE_MAX) || 200);
S._CTM_SESSION_MEMORY_TIMEOUT_MS = Math.max(2000, Number(process.env.CTM_SESSION_MEMORY_TIMEOUT_MS) || 20000);
S._ctmSessionMemoryBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_SESSION_MEMORY_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_SESSION_MEMORY_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});
S._ctmSessionMemoryCache = new Map();

// /api/prompt-executions list — run the heavy `SELECT * ... LIMIT ?` (up to 10000 large rows)
// on the read pool instead of the request path, where a CPU profile showed it blocking the loop
// seconds. The worker returns final JSON bytes, which are forwarded without rebuilding a potentially
// huge object graph on main. Pool failure returns null; the handler serves a deferred empty page.
S._promptExecListBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_PROMPT_EXEC_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_PROMPT_EXEC_READPOOL_COOLDOWN_MS) || 30000),
});

// The stats endpoint scans the whole prompt-execution corpus and performs an indexed
// self-join. On a large live database those three synchronous reads blocked the event
// loop for seconds. Keep the aggregate on the heavy lane, coalesce concurrent dashboard
// requests, and reuse the informational result briefly instead of repeating the scan.
S._promptExecStatsBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_PROMPT_EXEC_STATS_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_PROMPT_EXEC_STATS_READPOOL_COOLDOWN_MS) || 30000),
});
S._PROMPT_EXEC_STATS_CACHE_MS = Math.max(
  0,
  Number(process.env.CTM_PROMPT_EXEC_STATS_CACHE_MS ?? 60000),
);
S._promptExecStatsCache = null;
S._promptExecStatsInFlight = null;

S._promptStatsBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_PROMPT_STATS_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_PROMPT_STATS_READPOOL_COOLDOWN_MS) || 30000),
});

// /api/conversations list. A pool failure serves marked last-good rows when available,
// otherwise 503; this path must never retry the same query synchronously on the event loop.
S._conversationsListBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_CONVERSATIONS_LIST_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_CONVERSATIONS_LIST_READPOOL_COOLDOWN_MS) || 30000),
});
{ const __split_t = require('../../lib/list-lastgood-cache'); S.canonicalListKey = __split_t.canonicalListKey; S.createListLastGoodCache = __split_t.createListLastGoodCache; }
S._listLastGoodCache = S.createListLastGoodCache({
  enabled: process.env.CTM_LIST_LASTGOOD_CACHE !== '0',
  maxEntries: 32,
});

S._promptsListBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_PROMPTS_LIST_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_PROMPTS_LIST_READPOOL_COOLDOWN_MS) || 30000),
});

S._requestControlBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_REQUEST_CONTROL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_REQUEST_CONTROL_COOLDOWN_MS) || 30000),
});

// Restore-path relink audit. repairSafeRelinkSwaps runs auditRelink synchronously at the TOP
// of restore — a full agent_sessions scan PLUS a per-agent cold-JSONL
// header/first-message read (N×M fs reads). On a cold synced filesystem that froze the loop for tens of
// seconds before the restore loop even started. Run the (read-only) audit on the read pool and
// hand the result to repairSafeRelinkSwaps (only the rare repair WRITES stay on main). NOT
// storm-degraded: the repair is a correctness fix (mis-linked Codex sessions), so always
// produce an audit — off-thread when possible, synchronous main-thread audit as the fallback.
S._relinkAuditBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_RELINK_AUDIT_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_RELINK_AUDIT_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});

// Off-thread wrapper around detectRestoreInterruption. The path resolution
// (resolveRestoreInterruptionTarget — one indexed agent_sessions SELECT) stays on main; only the
// 2MB tail read + up to 400 JSON.parse calls dispatches to the read-pool worker. Pool
// failure/timeout → "no interruption detected" (skip), matching the global fallback invariant —
// NEVER falls back to reading the tail synchronously on main.
S._restoreInterruptionBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_RESTORE_INTERRUPTION_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_RESTORE_INTERRUPTION_COOLDOWN_MS) || 30000),
});

S._recentSessionsFullRescanInFlight = null;
S._recentSessionsFullRescanPendingLimit = 0;
S._recentSessionsFullRescanRetryTimer = null;

S._smartRoutingSummaryRefreshQueued = new Set();
S._smartRoutingSummaryRefreshQueue = [];
S._smartRoutingSummaryRefreshRunning = 0;
S._smartRoutingSummaryRefreshTimer = null;

S._SMART_ROUTING_SUMMARY_STALE_MS = Number(process.env.CTM_SMART_ROUTING_SUMMARY_STALE_MS || 10 * 60 * 1000);

// Per-session timeline-summary cache. The materialized standup snapshot refreshes every
// STANDUP_MATERIALIZED_REFRESH_AFTER_MS (1.5s) and re-projects EVERY active session — each projection
// is a full-conversation merge (conversation-tail-merge dedupText) + summarize. With many mostly-idle
// sessions, that re-derived the whole history of every session ~every 1.5s on the main loop (the
// CPU-profiler's top `dedupText` freeze frame). Cache the per-session summary keyed on a CHEAP
// content-version — the published durable row count plus the live
// stream summary's latest-activity ms — so an UNCHANGED session returns its cached summary instantly
// and only sessions with new durable rows or new stream output pay the projection. A generous max-age
// is a safety net against any version signal a change slips past. Disable with
// CTM_TIMELINE_SUMMARY_CACHE=0; tune staleness with CTM_TIMELINE_SUMMARY_CACHE_MAX_AGE_MS.
S._timelineStandupSummaryCache = new Map(); // ctmId → { version, summary, at }
S._TIMELINE_SUMMARY_CACHE_MAX_AGE_MS = Number(process.env.CTM_TIMELINE_SUMMARY_CACHE_MAX_AGE_MS ?? 300000);

S.STANDUP_TIMELINE_SUMMARY_CONCURRENCY = Math.max(1, Number(process.env.CTM_STANDUP_TIMELINE_CONCURRENCY) || 4);
// Distinct from CTM_STANDUP_TIMELINE_TIMEOUT_MS (the offthread read's own internal timeout,
// used inside _timelineSummaryForStandup above) — this is the outer per-session degrade-to-
// rawSummary timeout around the whole cached lookup, including any inline (non-read-pool) path.
S.STANDUP_TIMELINE_SUMMARY_TIMEOUT_MS = Math.max(500, Number(process.env.CTM_STANDUP_TIMELINE_SUMMARY_TIMEOUT_MS) || 4000);

S._standupAttentionCache = new Map();
S._standupIncrementalCache = S.createStandupIncrementalCache({ maxEntries: 24 });


S._standupMaterialized = {
  snapshot: null,
  updatedAt: 0,
  source: '',
  dirty: true,
  dirtyReason: 'startup',
  refreshPromise: null,
  rerunAfterRefresh: false,
  refreshTimer: null,
  lastError: null,
};







S._futureActivityTimestampDiagnostics = new Map();
S.FUTURE_ACTIVITY_DIAGNOSTIC_INTERVAL_MS = 5 * 60 * 1000;








S._statusBindings = S.statusRuntime.createBindings({
  // An open owner question
  // reads "Needs You" while the session works. The store is the programs API's (configured in server/init/14.js);
  // a missing store reads 0, and liveStatus's overlay fails open on a throw.
  // Resolve lib/api/programs ONCE
  // (cached on the shared `S`, the same cache server/parts/44-session-payload.js's two spreads read) —
  // never a per-call require() on this live-status path.
  ownerQuestionOpenCount: (id) => { const oq = (S._programsApi || (S._programsApi = require('../../lib/api/programs'))).ownerQuestions; return oq ? oq.openCount(id) : 0; },
  // An EM waiting on the owner's
  // grant click reads "waiting on owner" exactly as an open question does — the store's OWN in-memory
  // count (lib/program/pending-grant-summary.js, never a SQLite read on this hot path). A missing store
  // reads 0, and liveStatus's overlay fails open on a throw, exactly like the reader above.
  pendingGrantCount: (id) => { const pg = require('../../lib/api/programs').pendingGrantSummary; return pg ? pg.count(id) : 0; },
  providerIdForSession: markServer._providerIdForSession,
  recordDiagnostic: (id, kind, detail) => wsOutbound.recordSessionDiagnostic(id, kind, detail),
  markHeartbeatDirty: (session) => heartbeatToken._markHeartbeatDirty(session),
  wakeQueue: (id, reason) => { try { S.queueEngine.wake(id, reason); } catch { /* expected: queue engine may be absent during teardown */ } },
  detectorFor: (session) => { try { return S.getStateDetector(markServer._providerIdForSession(session)); } catch { return null; /* expected: unknown provider classifies by text shape */ } },
  mouseProvoked: (session, now) => markServer._mouseProvokedNow(session, now),
  markTurnClosed: (session, now, source, opts) => markServer._markServerSessionTurnClosed(session, now, source, opts),
  broadcastList: () => heartbeatToken.broadcastSessionList({ lightweight: true }, { reason: 'turn-broadcast-list' }),
  onVerdictStatus: (id, status) => {
    try { S.statusHooks.onLedgerTransition(id, status); } catch (err) {
      wsOutbound.recordSessionDiagnostic(id, 'status-bus-fanout-failed', { status, error: err && err.message ? err.message : String(err || '') });
    }
    // A verdict transition makes the materialized standup stale; the next request rebuilds.
    psmartRouting._markStandupMaterializedDirty(`verdict:${String(status || '')}`);
  },
  maybeAutoNudge: (session, now) => markServer._maybeAutoNudgeStalledTurn(session, now),
  scheduleBackstop: (session, ms) => markServer._scheduleTurnOutputQuietBackstop(session, ms),
  stallDefaultMs: () => S.TURN_OUTPUT_QUIET_BACKSTOP_MS,
  restoreStarting: (session, now) => S.restoreRuntime.restoreStartingActive(session, now) || (S._restoreInProgress && session._restoredFromStartup),
  isLiveTerminal: (session) => remoteTerminal._isLiveTerminalSession(session),
  hasPendingWake: (session, now) => completeRestore._sessionHasPendingScheduledWake(session, now),
  taskOutputPathFor: (s, id) => S.statusRuntime.claudeTaskOutputPathFor(s, id, { uid: process.getuid(), encodeClaudeProjectEntry: recentSession.encodeClaudeProjectEntry }),
  fsp: fs.promises, backgroundStore: require('../../lib/status-background-store').createStore({ dir: path.join(require('../../lib/data-dir').getDataDir(), 'status-background') }), isAdopted: (s) => s.ptyProcess?._adopted === true, pidOf: (s) => s.pid,
  processEvidence: require('../../lib/env-flags').boolFlag('CTM_STATUS_PROCESS_EVIDENCE', true), sampler: S._sessionResourceSampler, resourceRoots: stateSync._lifecycleResourceRoots, liveSessions: recordLifecycle._liveLifecycleSessions, getSession: (id) => S.sessions.get(id), baselineMs: () => S._lifecycleConfig.resourceSampleMs,
  dropWaitFingerprint: (s) => waitState._waitStateDelete(s.id, s), probeIdle: (s) => S.idleNotify.checkIdleNotify(s.id, s, '', 250), clearWaitFields: (s) => completeRestore._clearServerWaitingForInput(s.id, s), isBlockingWaitReason: (r) => markServer._standupIsBlockingWaitingReason(r), evaluateWait: (id, opts) => waitState.reconcileSessionWaitState(id, opts).catch((error) => { S.errorSink.report('wait-reconcile:evaluate', error, { sessionId: id }); return { read: 'failed', kind: '', raised: false, cleared: false }; }), reconcileQuietMs: () => RECONCILE_QUIET_MS, pressureLevel: () => S._lifecyclePressure.level, broadcastPressure: () => recordLifecycle._broadcastLifecyclePressureStatus(),
});
{ const __split_t = S._statusBindings; S._statusLedgerFor = __split_t.ledgerFor; S._statusLedgerVerdict = __split_t.verdictFor; S._recordStatusEvidence = __split_t.recordEvidence; S._recordPtyChunkStatus = __split_t.recordPtyChunk; S._fireLedgerStallBackstop = __split_t.fireStallBackstop; S._maybeObserveTranscriptBoundary = __split_t.observeTranscriptBoundary; S._observeTranscriptGrowth = __split_t.observeTranscriptGrowth; S._observeCodexRollout = __split_t.observeCodexRollout; S._ledgerLiveStatus = __split_t.liveStatus; S._statusLedgerTick = __split_t.tick; S._recordWaitCleared = __split_t.recordWaitCleared; S._syncWaitFields = __split_t.syncWaitFields; S._composerMayClose = __split_t.composerMayClose; }

// The process's ONE
// host-stats sampler. It is constructed HERE rather than beside _sessionResourceSampler because its
// two injected readers close over the status bindings directly above and over _liveLifecycleSessions
// (the accessor that owns the raw session map — session-access lint), so building it after them
// removes any TDZ window rather than relying on record() only ever running post-boot.
//   countTasks: the SAME wire status the sidebar shows (liveStatus/verdictFor), never a new
//   heuristic — running ∪ stalled ∪ resuming → running, waiting_input → needsYou, idle → idle; plus
//   the worker count. A session with no status row ('' — non-live PTY, nothing running) lands in no
//   bucket, matching the pill it renders.
//   lastCreateAt: the newest create among LIVE sessions, 0 when none. Live-only is deliberate:
//   "use" is a session the machine is actually holding, so an exited tab cannot make the row
//   look freshly used.
S._hostStats = S.createHostStats({
  db: S.dbModule,
  countTasks: () => {
    const now = Date.now();
    const tasks = { running: 0, needsYou: 0, idle: 0, workers: 0 };
    for (const session of recordLifecycle._liveLifecycleSessions()) {
      if (S.isWorkerSessionObj(session)) tasks.workers += 1;
      let status = '';
      try {
        status = (S._ledgerLiveStatus(session, S._statusLedgerVerdict(session, now), now) || {}).status || '';
      } catch {
        status = ''; // REPORT-lite: a session mid-teardown has no status row; it counts in no bucket
      }
      if (status === 'running' || status === 'stalled' || status === 'resuming') tasks.running += 1;
      else if (status === 'waiting_input') tasks.needsYou += 1;
      else if (status === 'idle') tasks.idle += 1;
    }
    return tasks;
  },
  lastCreateAt: () => {
    let newest = 0;
    for (const session of recordLifecycle._liveLifecycleSessions()) {
      const createdAt = Number(session.createdAt) || 0;
      if (createdAt > newest) newest = createdAt;
    }
    return newest;
  },
});

// Output-quiet watchdog: surface a live process with no progress as stalled. Flag-off and
// vanished-process paths retain the legacy turn-close behavior.
S.TURN_OUTPUT_QUIET_BACKSTOP_ENABLED = process.env.CTM_TURN_OUTPUT_QUIET_BACKSTOP !== '0';
S.TURN_OUTPUT_QUIET_BACKSTOP_MS = Math.max(
  60 * 1000,
  Number(process.env.CTM_TURN_OUTPUT_QUIET_BACKSTOP_MS) || S.TURN_OUTPUT_QUIET_BACKSTOP_DEFAULT_MS,
);
S.STALL_AUTO_INTERRUPT = process.env.CTM_STALL_AUTO_INTERRUPT !== '0';

S.LEDGER_WAITING_INPUT_GRACE_MS = 15 * 1000;

S.CTM_BACKGROUND_AGENTS_RUNNING = process.env.CTM_BACKGROUND_AGENTS_RUNNING !== '0';
S.BACKGROUND_PARITY_INTERVAL_MS = 10 * 60 * 1000;
S.BACKGROUND_AGENTS_HOLD_MS = Math.max(1000, Number(process.env.BACKGROUND_AGENTS_HOLD_MS || 15000) || 15000);

// Light in-memory counters
// for the deep-search adapter — deliberately not persisted/DB-backed ("keep this light").
// Surfaced through /api/sessions/search-status (see _apiSessionSearchStatus) as `standupSearch`.
S._standupSearchMetrics = {
  deepSearches: 0,
  degradedEvents: 0,
  disabledResponses: 0,
  latencyMsTotal: 0,
  latencyCount: 0,
  lastFtsLagAlert: false,
  record(durationMs, response) {
    this.deepSearches += 1;
    if (Number.isFinite(durationMs)) {
      this.latencyMsTotal += Math.max(0, durationMs);
      this.latencyCount += 1;
    }
    if (response?.degraded) this.degradedEvents += 1;
    this.lastFtsLagAlert = !!response?.ftsLagAlert;
  },
  snapshot() {
    return {
      deepSearches: this.deepSearches,
      degradedEvents: this.degradedEvents,
      disabledResponses: this.disabledResponses,
      avgLatencyMs: this.latencyCount ? Math.round(this.latencyMsTotal / this.latencyCount) : 0,
      lastFtsLagAlert: this.lastFtsLagAlert,
    };
  },
};


// Session IDs are UUIDs; project entries are encoded paths (no slashes or ..)


S.STALE_CACHE_FAST_PATH_BYTES = 64 * 1024 * 1024;
S.LARGE_SESSION_TAIL_THRESHOLD_BYTES = 50 * 1024 * 1024;
S.LARGE_SESSION_TAIL_READ_BYTES = 10 * 1024 * 1024;
S.LATENCY_SENSITIVE_SYNC_BUDGET_BYTES = 12 * 1024 * 1024;

{ const __split_t = require('../../lib/message-pagination'); S._paginateMessages = __split_t.paginateMessages; S._paginateMessageTurns = __split_t.paginateMessageTurns; }

// Durable transcript messages are materialized only in the read pool. Unavailable callers retain
// their existing cached response and freshness evidence; no disabled-pool SQL fallback runs on main.
S._transcriptBoundedBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_TRANSCRIPT_BOUNDED_DEGRADE_AFTER) || 3),
  cooldownMs: Math.max(1000, Number(process.env.CTM_TRANSCRIPT_BOUNDED_COOLDOWN_MS) || 30000),
});

// Sessions with a transcript catch-up ingest currently running on the db-owner worker.
// The message UI polls every few seconds; without this guard a cold large session would
// enqueue a fresh catch-up on every poll while the first is still ingesting.
S._transcriptCatchUpInFlight = new Set();

// Page cap: a page above this is not an error -- it is silently clamped to this many
// rows and the effective/requested counts are both reported back so the client can tell.
S.ARCHIVE_READ_MAX_ROWS = Math.max(1, Number(process.env.CTM_ARCHIVE_READ_MAX_ROWS) || 2000);

// Legacy v1 cache remains TTL-bounded; v2 uses signed snapshot/keyset cursors instead.

S._TRANSCRIPT_HISTORY_CURSOR_SECRET = crypto.randomBytes(32);
S._historyWindowCache = new Map();
S._historyWindowBudget = S.createTerminalSnapshotBudget({
  maxBytes: 8 * 1024 * 1024,
  maxEntryBytes: 2 * 1024 * 1024,
  onEvict: (id) => { S._historyWindowCache.delete(id); },
});

S._historyV3RetiredLogAt = 0;

// Build the Conversation/Review message page OFF the main loop. The page fetch
// (COUNT(*) over ALL rows + candidate-turn scan + bounded SELECT) faults in cold pages
// synchronously — measured blocking the primary loop for seconds (apiSessionMessages perf-lag);
// the compute is trivial warm, so it is pure cold-page I/O. The read-pool worker absorbs the
// fault via lib/session-messages-page (same logic + the same built-in turn-start predicate as
// _isSessionMessagesTurnStart). On pool timeout/failure/degrade callers serve stale or retry;
// this request path must never execute the same cold query on the event loop.
S._sessionMessagesPageBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_SESSION_MESSAGES_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_SESSION_MESSAGES_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});
// The standup timeline summary had no breaker of its own, so eight standup
// fallbacks opened the SHARED conversation-page breaker and blacked out every conversation
// page for its 30 s cooldown. Same two options; the four conversation-page reads keep the one
// above, and a standup storm can no longer degrade them.
S._sessionTimelineSummaryBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_SESSION_MESSAGES_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_SESSION_MESSAGES_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});
// The foreground apiSessionMessages page op (HWM reads + the
// row-page builder both of which are ONLY ever called from that route) gets its own
// breaker so a background/batch caller tripping the shared breaker can never make the
// pixel a human is staring at open too -- and vice versa, a foreground storm can't degrade
// background timeline-summary/array callers, which keep `_sessionMessagesPageBreaker`.
S._sessionMessagesForegroundBreaker = S.createReadPoolBreaker({ degradeAfter: 3, cooldownMs: 15000 });
S._rolloutRenderBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_ROLLOUT_RENDER_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_ROLLOUT_RENDER_COOLDOWN_MS) || 30000),
});
S._memdaHistoryMetaBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_MEMDA_HISTORY_META_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_MEMDA_HISTORY_META_COOLDOWN_MS) || 30000),
});
S._memdaHistoryWindowBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_MEMDA_HISTORY_WINDOW_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_MEMDA_HISTORY_WINDOW_COOLDOWN_MS) || 30000),
});
S._historyBreakerRegistry = Object.freeze({
  rolloutRender: S._rolloutRenderBreaker,
  memdaHistoryMeta: S._memdaHistoryMetaBreaker,
  memdaHistoryWindow: S._memdaHistoryWindowBreaker,
});
S._memdaHistoryReadMissCounters = {
  queueFull: { paused: 0, full: 0 },
  breakerOpen: 0,
  timeout: 0,
  unavailable: 0,
};
S._SESSION_MESSAGES_READPOOL_TIMEOUT_MS = Math.max(2000, Number(process.env.CTM_SESSION_MESSAGES_READPOOL_TIMEOUT_MS) || 15000);

// Deferred-response store: never project/serialize a conversation on the main loop. When
// the read pool can't build a fresh response we serve a slightly-stale last-good full buffer or a
// 503-retry instead. Pure/DI module so the guarantee is unit-testable (tests/session-messages-defer).
S._msgDefer = require('../../lib/session-messages-defer').createMessagesDeferStore({
  max: Math.max(16, Number(process.env.CTM_LAST_GOOD_FULL_MSG_MAX) || 200),
});
// Run the apiSessionMessages PROJECTION (stream-tail merge + exclusions + image-refs)
// OFF the main loop — the last multi-second main-loop block on large conversations (it runs on a
// response-cache miss / active streaming). The stream-event snapshot, exclusion rows, and codex
// flag are resolved on main; image manifests are loaded asynchronously in the worker. Pool failure
// serves last-good bytes or a retry response rather than rebuilding the response on main.
S._RESPONSE_SETTLED = Symbol('responseSettled');
S._RESPONSE_CONTRACT_STATUS = Symbol('responseContractStatus');
S._RESPONSE_CONTRACT_REASON = Symbol('responseContractReason');
S._RESPONSE_CONTRACT_RANGE_METRICS = Symbol('responseContractRangeMetrics');
S._RESPONSE_HISTORY_TIMING = Symbol('responseHistoryTiming');

// Opt-out kill
// switch for the foreground conv-read fail-soft behavior below (exclusions/HWM failures no
// longer force a pending envelope). Default ON in source; CTM_CONV_FAILSOFT=0 restores
// today's fail-hard-to-pending semantics byte-for-byte.
require('../../lib/env-flags').registerFlag('CTM_CONV_FAILSOFT', {
  kind: 'bool',
  default: true,
  desc: 'Foreground conversation read fail-soft: degraded exclusions/HWM serve the page instead of a pending envelope. Opt-out kill switch.',
  expires: null,
});

S._promptVersionSummaryCache = new Map();


// Prompt routing is a request-plane pointer read. Published row cursors and live
// runtime aliases are authoritative; an unknown ID remains a one-ID route until
// background seed/import publishes its links. Never discover links with SQL.
S._promptSourceIdsCache = new Map(); // sessionId -> { at, ids }
S._PROMPT_SOURCE_IDS_TTL_MS = Math.max(1000, Number(process.env.CTM_PROMPT_SOURCE_IDS_TTL_MS) || 10000);


// Prompt-preview result cache. Even via the message-index source, computing the
// summary reads hundreds of prompt rows + runs exclusions + sha1-fingerprints
// every prompt — ~1s of synchronous CPU for a long session. The frontend re-polls
// apiSessionPrompts repeatedly (scanPromptLines fires from onSnapshot and several
// render paths), and with many sessions the SQLite read lock stacks these into
// the multi-second freezes the [freeze-probe] log proved. Cache the result keyed on a
// CHEAP freshness signal — the durable message-index (maxIndex+rows, a covering-
// index probe) — so repeated polls of an unchanged session return instantly
// instead of recomputing. A short TTL bounds stream-tail staleness (live prompts
// not yet flushed to the index appear within TTL). Bypassed by ?refresh=1.
S._promptPreviewCache = new Map(); // sessionId -> { key, at, result }
// In-flight dedup: the Queue Builder poll + the UI prompt-preview poll + a
// session-activity refresh can all miss the cache for the SAME session within
// the same tick. Share one off-thread compute per session through the shared
// single-flight registry so other heavy per-session work uses the same contract.
S._promptComputeFlight = S.createSingleFlight({ name: 'prompt-index' });
// 10s default: the freshness key (maxIndex:rows) already busts the cache the instant a
// new message is flushed to the index, so a longer TTL only delays picking up live
// stream-tail prompts not yet in the index — which the client's own 30s prompt-scan
// cache already tolerates. The old 1500ms forced a full recompute (hundreds of rows +
// sha fingerprints) on nearly every poll of a busy session.
S.PROMPT_PREVIEW_CACHE_TTL_MS = Math.max(0, Number(process.env.CTM_PROMPT_PREVIEW_CACHE_TTL_MS) || 10000);


// The freshness key runs on EVERY /api/session/prompts poll. Its version now comes
// from the published row registry, so seeded polls do not prepare SQL; the short TTL
// still collapses repeated summary-key assembly. null is never cached so a cold miss
// retries after the one-shot registry backfill.
S.PROMPT_FRESHNESS_KEY_TTL_MS = Math.max(0, Number(process.env.CTM_PROMPT_FRESHNESS_KEY_TTL_MS) || 750);
S._promptFreshnessKeyMemo = S.createTtlMemo({ ttlMs: S.PROMPT_FRESHNESS_KEY_TTL_MS, max: 512 });

// Run the prompt-index compute (SELECT + sort + exclusions + sha1 summary) on the
// read-pool worker, off the main loop. Same shared module on both sides (no divergence);
// own circuit breaker so an early-boot read-only-WAL failure falls back to main and then
// skips the off-thread attempt for a cooldown instead of timing out every call.
S._promptIndexBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_PROMPT_INDEX_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_PROMPT_INDEX_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});
// The prompt-index compute is a bounded indexed read (fast even at many prompts), but it is kept
// off the loop because cold pages can inflate the SELECT and because the fallback must NEVER
// recompute on main: a read-pool timeout/failure serves a briefly-stale cached list or a _deferred
// placeholder (see _promptIndexFallback), never a main-thread build (the OLD timeline-projection
// fallback was the multi-second input-box freeze). It is LIGHT-classified in the
// read pool (see HEAVY_OPS) so it dispatches immediately instead of queuing behind the heavy
// parses. Generous off-thread timeout: a slightly slow first-load response beats a deferred miss.
S._PROMPT_INDEX_READPOOL_TIMEOUT_MS = Math.max(2000, Number(process.env.CTM_PROMPT_INDEX_READPOOL_TIMEOUT_MS) || 15000);
// Last good off-thread index result per session, so a pool timeout/failure can serve a
// BRIEFLY-STALE list instead of running the heavy compute on the main thread — that
// main-thread fallback was a multi-second input-box freeze when the pool was contended
// (the budget showed apiSessionPrompts → session-prompts:index-compute blocking for seconds).
S._promptIndexResultCache = new Map(); // sessionId -> { messages, summary }
S._PROMPT_INDEX_RESULT_CACHE_MAX = Math.max(8, Number(process.env.CTM_PROMPT_INDEX_RESULT_CACHE_MAX) || 200);

// Persist the last-good prompt indexes to disk so a cold RESTART serves a warm prompt
// list instead of stormEmpty/_deferred. apiSessionPrompts' cold compute was a boot freeze;
// the in-memory _promptIndexResultCache is evicted on restart, so every post-restart first-load
// paid it. Mirrors the recent-sessions-cache.json SWR precedent: throttled top-N best-effort
// write; load once at cold boot to seed the cache; the off-thread compute then refreshes (SWR).
S._promptIndexDiskCache = require('../../lib/prompt-index-disk-cache');
S._PROMPT_INDEX_PERSIST_ENABLED = process.env.CTM_PROMPT_INDEX_PERSIST !== '0';
S._PROMPT_INDEX_PERSIST_MAX = Math.max(1, Number(process.env.CTM_PROMPT_INDEX_PERSIST_MAX) || 40);
S._PROMPT_INDEX_PERSIST_MIN_INTERVAL_MS = Math.max(5000, Number(process.env.CTM_PROMPT_INDEX_PERSIST_INTERVAL_MS) || 30000);
S._PROMPT_INDEX_PERSIST_MAX_PROMPTS = Math.max(50, Number(process.env.CTM_PROMPT_INDEX_PERSIST_MAX_PROMPTS) || 2000);
S._promptIndexPersistAt = 0;
S._promptIndexPersistLoaded = false;
// Resolve the prompt-index inputs (sourceIds/exclusions/codex-source) ON the read-pool worker
// instead of the main loop. Default ON — the cold per-session resolution stacking across a
// restore storm is the apiSessionPrompts freeze (see [perf-lag] (unknown)/apiSessionMessages
// blocks). Set CTM_PROMPT_INDEX_RESOLVE_IN_WORKER=0 to fall back to resolving the 3 inputs on main.
S.CTM_PROMPT_INDEX_RESOLVE_IN_WORKER = process.env.CTM_PROMPT_INDEX_RESOLVE_IN_WORKER !== '0';


// [slow-load] below only fires above
// 1500ms AND through a sampler (lib/perf-tracker.js shouldLogPerf), so it has no denominator and
// can never yield a rate. This is a cheap, always-on counter alongside it — total count plus a
// duration histogram — so "how often is apiSessionPrompts:load slow" is answerable at all. Kept
// as a tiny module-level object (not a new subsystem) and exposed on the existing
// GET /api/diagnostics/resume-metrics endpoint (the closest existing home for a resume/activation-
// adjacent latency counter) as `apiSessionPromptsLoad`.
S._API_SESSION_PROMPTS_LOAD_BUCKETS_MS = [100, 250, 500, 1000, 2500, 5000, 10000, 30000];
S._apiSessionPromptsLoadHistogram = S._createDurationHistogram(S._API_SESSION_PROMPTS_LOAD_BUCKETS_MS);


/**
 * GET /api/session/export?id=<sessionId>&format=<md|markdown|json|html>
 *
 * Returns the session conversation as a downloadable attachment in one of
 * three formats. The provider/bulk child returns finished bytes; the request
 * process only routes the ID and writes the response.
 */
S._msgExport = require('../../lib/message-export');

S._cursorReadPoolBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_CURSOR_READPOOL_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_CURSOR_READPOOL_DEGRADE_COOLDOWN_MS) || 30000),
});
S._compactSessionIdentityFlight = S.createSingleFlight({
  name: 'compact-session-identity',
  ttlMs: 1000,
});

// Per-process short-TTL memoization for the exclusion read. apiSessionMessages
// pays this read at LEAST twice on every Conversation/Review fetch (once via
// _applySessionMessageExclusions on the merged list, once via the base list),
// and apiSessionPrompts pays it on every prompt-preview compute. Exclusions
// only change when the user toggles "exclude this message", so a 2 s TTL is
// safe and collapses the duplicates without a request-scoped plumbing pass.
S._SESSION_MESSAGE_EXCLUSIONS_TTL_MS = Math.max(0, Number(process.env.CTM_EXCLUSIONS_CACHE_TTL_MS) || 2000);
S._sessionMessageExclusionsCache = new Map(); // sessionId -> { at, rows }
// FIFO entry cap between the ≥30s pressure-timer clears (_trimMemoryPressureCaches
// calls .clear() outright, but that only fires when capacityConstrained/warn-tier pressure is
// observed -- between clears this Map was unbounded). Same idiom as _memdaTokenSummaryCache's
// MEMDA_TOKEN_SUMMARY_MAX_CACHE below: a Map preserves insertion order, so `.keys().next()`
// is the oldest entry.


// --- Serialized-response cache for /api/session/messages (default ON) ---
// The parse is already memoized/offloaded, but every poll still re-runs the
// per-poll projection on the main loop: stream-tail merge -> exclusions (per-msg
// regex + sha1) -> image-ref attach -> sort -> JSON.stringify of the full array
// (perf op apiSessionMessages:serializeResponse, observed multi-second with many live
// sessions and large base sizes). The endpoint is POLLED and most sessions are idle
// between turns, so caching the finished response BYTES — keyed on a cheap pure
// function of the output and served only when the live stream tail adds nothing
// (merge.added === 0) — turns a steady-state poll into a Map lookup + res.end().
S.CTM_MSG_RESPONSE_CACHE_ENABLED = process.env.CTM_MSG_RESPONSE_CACHE !== '0';
S.CTM_REVIEW_SETTLED_CONTRACT = process.env.CTM_REVIEW_SETTLED_CONTRACT !== '0';
S.CTM_MSG_CACHE_SESSION_INVALIDATE = process.env.CTM_MSG_CACHE_SESSION_INVALIDATE !== '0';
S._msgResponseCache = S.createResponseCache({
  maxEntries: Math.max(16, Number(process.env.CTM_MSG_RESPONSE_CACHE_MAX) || 256),
  maxBytes: Math.max(1024 * 1024, Number(process.env.CTM_MSG_RESPONSE_CACHE_MAX_BYTES) || 64 * 1024 * 1024),
  maxEntryBytes: Math.max(64 * 1024, Number(process.env.CTM_MSG_RESPONSE_CACHE_MAX_ENTRY_BYTES) || 8 * 1024 * 1024),
  ttlMs: Math.max(1000, Number(process.env.CTM_MSG_RESPONSE_CACHE_TTL_MS) || 15 * 60 * 1000),
});
S._terminalSnapshotBudget = S.createTerminalSnapshotBudget({
  maxBytes: Math.max(1024 * 1024, Number(process.env.CTM_TERMINAL_SNAPSHOT_MAX_BYTES) || 48 * 1024 * 1024),
  maxEntryBytes: Math.max(64 * 1024, Number(process.env.CTM_TERMINAL_SNAPSHOT_MAX_ENTRY_BYTES) || 2 * 1024 * 1024),
  onEvict: (sessionId, reason) => {
    const session = S.sessions.get(sessionId);
    if (session) cachedSnapshot._clearCachedSnapshot(session, `terminal-snapshot-${reason}`);
  },
});

// A session's codex-ness is effectively immutable (set when its agent row is linked), yet
// this ran an UNCACHED agent_sessions lookup on every prompt cache-miss and every exclusion
// projection. Cache it over a short TTL: a late-linked codex row is still picked up within
// the TTL, and _shouldFilterCodexSyntheticMessages ORs this with the live message-provider
// check, so a brief stale `false` cannot hide real codex filtering.
S.SESSION_CODEX_SOURCE_TTL_MS = Math.max(0, Number(process.env.CTM_SESSION_CODEX_SOURCE_TTL_MS) || 30000);
S._sessionCodexSourceMemo = S.createTtlMemo({ ttlMs: S.SESSION_CODEX_SOURCE_TTL_MS, max: 512 });

// Debounce the serve-driven re-queue.
// _queueConversationCatchUpIfNeeded fires on every stale conversation/review serve; with the
// row-backfill cursor decoupled from byte-ingest, a source could stay
// fresh:false forever, so EVERY serve re-queued a fresh import — multiplied by the whole-corpus
// wake read burst. The root cause is fixed; this is the safety net that caps the RATE per
// source regardless of *why* it stays non-fresh, now or for any future non-converging source.
// Pure helpers (explicit map/clock, no closures) so they unit-test in isolation — see
// tests/catchup-requeue-debounce.test.js, which mirrors this exact contract.

S._catchupRequeueLastQueuedAtMs = new Map();

// Moved to lib/session-timeline-fallback-stat.js and made
// async (fs.promises.stat, mapLimit-bounded) -- this was a synchronous per-file statSync loop
// on the main thread, reached from the standup timeline-summary rebuild's read-pool-unavailable
// degrade path (see _loadConversationTimelineProjection's only caller of this function).

S._sessionFileResolveBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_SESSION_FILE_RESOLVE_DEGRADE_AFTER) || 2),
  cooldownMs: Math.max(1000, Number(process.env.CTM_SESSION_FILE_RESOLVE_COOLDOWN_MS) || 30000),
});

S.CODEX_ROLLOUT_MATERIALIZE_DELAYS_MS = [5000, 15000, 30000, 60000, 120000, 300000];

// The
// selected-target classification, the two pure gates and the ensure-link orchestration now live in
// lib/codex-restore-linker.js. They were lifted out of this file (frozen size ceiling) with every
// dependency declared, so the focused tests require the REAL module instead of slicing private
// helpers out of the monolithic server. The ordering they encode is unchanged: malformed selection
// refused before any RPC, live conflict refused before preparation, exact source proven before the
// owner write, and both raw-task fences observed before pointer/stream publication.
{ const __split_t = require('../../lib/codex-restore-linker'); S.createCodexRestoreLinker = __split_t.createCodexRestoreLinker; S._liveSessionConflictsWithSelectedCodexIdentity = __split_t.liveSessionConflictsWithSelectedCodexIdentity; S._codexLinkMatchesSelectedIdentity = __split_t.codexLinkMatchesSelectedIdentity; }

// Constructed once, after the constants it closes over (MEMDA_SESSIONS_DIR, memdaTranscript,
// serverConfig) are initialized. Every entry is a call or a getter rather than a captured value:
// the session map, the startup-task table, the read pool, the DB handle and the session stream all
// legitimately change under a boot/deferred restore, and a captured object would freeze a lifetime
// the linker's own fences exist to observe changing.
S._codexRestoreLinker = S.createCodexRestoreLinker({
  getReadPoolClient: () => runCtm._getReadPoolClient(),
  getSession: (id) => S.getSession(id),
  getStartupTask: (id) => loadMessages._taskForSession(id),
  getLiveSessionIds: () => [...S.sessions.keys()],
  runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
  getMainTranscriptReads: () => S._mainTranscriptReads,
  getDbPath: () => S.dbModule.getDbPath(),
  upsertSession: (...args) => S.dbModule.upsertSession(...args),
  getHomeDir: () => S.serverConfig.HOME,
  memdaSessionsDir: S.MEMDA_SESSIONS_DIR,
  memdaProjectEntry: S.memdaTranscript.MEMDA_PROJECT_ENTRY,
  getResolveTimeoutMs: () => Math.max(5_000,
    Number(S.serverConfig.CTM_SESSION_FILE_RESOLVE_TIMEOUT_MS) || 30_000),
  existingAgentOwner: (agentSessionId) => loadMessages._existingAgentOwner(agentSessionId),
  shouldReclaimStandaloneAgentOwner: (agentSessionId, ctmSessionId) => loadMessages._shouldReclaimStandaloneAgentOwner(agentSessionId, ctmSessionId),
  recordIdentityMismatch: (ctmSessionId, details) => loadMessages._recordCodexAgentIdentityMismatch(ctmSessionId, details),
  runOwnerMutation: (name, operation) => pdbOwner._detachOwnerMutation(name, operation),
  persistStartupTaskResume: (ctmSessionId, fields) => loadMessages._persistStartupTaskAgentResume(ctmSessionId, fields),
  getSessionStream: () => S._sessionStream,
  threadTitle: (thread) => loadMessages._codexThreadTitle(thread),
});

/**
 * Parse JSONL content and append messages to the provided array.
 * Handles user, assistant, and system messages with deduplication.
 *
 * Moved VERBATIM to lib/jsonl-conversation-parser.js so the read-pool worker
 * (workers/read-pool-worker.js) parses transcripts with the exact same logic —
 * Conversation/Review render parity depends on a single source of truth. These
 * remain server-local names via the alias below; behavior is unchanged.
 */
{ const __split_t = require('../../lib/jsonl-conversation-parser'); S._jsonlContentText = __split_t._jsonlContentText; S._isClaudeSubagentJsonlPath = __split_t._isClaudeSubagentJsonlPath; S._parseJsonlIntoMessages = __split_t._parseJsonlIntoMessages; S._parseJsonlTailIntoMessages = __split_t._parseJsonlTailIntoMessages; }

S.SESSION_SEARCH_STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her',
  'was', 'one', 'our', 'out', 'has', 'his', 'how', 'its', 'may', 'new', 'now',
  'old', 'see', 'way', 'who', 'did', 'get', 'let', 'say', 'she', 'too', 'use',
  'what', 'when', 'where', 'which', 'with', 'would', 'could', 'should', 'about',
  'after', 'before', 'between', 'does', 'each', 'from', 'have', 'just', 'like',
  'make', 'many', 'more', 'most', 'much', 'must', 'only', 'over', 'such', 'take',
  'than', 'them', 'then', 'they', 'this', 'very', 'well', 'were', 'will', 'your',
  'tell', 'know', 'think', 'some', 'want', 'been', 'into', 'that', 'there',
  'session', 'sessions', 'thing', 'work', 'working', 'worked',
]);

S.CTM_SEARCH_SEMANTIC_TIMEOUT_MS = Math.max(250, Number(process.env.CTM_SEARCH_SEMANTIC_TIMEOUT_MS || 2500));
S.CTM_SEARCH_SEMANTIC_COOLDOWN_MS = Math.max(5000, Number(process.env.CTM_SEARCH_SEMANTIC_COOLDOWN_MS || 60000));
S.CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS = Math.max(0, Number(process.env.CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS || 5));
// Default-on rollback switch for the tier-first ordering contract.
S.CTM_SEARCH_TIERED_RANKING = process.env.CTM_SEARCH_TIERED_RANKING !== '0';
S._ctmSemanticSearchInFlight = false;
S._ctmSemanticSearchDisabledUntil = 0;

S._SESSION_SEARCH_FTS_CACHE_TTL_MS = Math.max(
  250,
  Number(process.env.CTM_SESSION_SEARCH_FTS_CACHE_TTL_MS) || 1500,
);
S._SESSION_SEARCH_FTS_CACHE_MAX = Math.max(
  1,
  Number(process.env.CTM_SESSION_SEARCH_FTS_CACHE_MAX) || 8,
);
S._sessionSearchFtsCache = new Map();
S._sessionSearchFtsInFlight = new Map();

S._sessionSearchStatusLastGood = null;

// Analysis state — runs in background, broadcasts progress via WebSocket
S.analysisRunning = false;
S.analysisProgress = [];
S._analysisWorkerV2Enabled = process.env.CTM_ANALYSIS_WORKER_V2 !== '0';
S._analysisWorkerShadowEnabled = process.env.CTM_ANALYSIS_WORKER_SHADOW === '1';
S._analysisInventoryArtifactDir = path.join(require('../../lib/data-dir').getDataDir(), 'session-analysis-inventory');
S._analysisWorkerCoordinator = S.createSessionAnalysisWorkerCoordinator({
  enabled: S._analysisWorkerV2Enabled,
  shadowEnabled: S._analysisWorkerShadowEnabled,
  runWorker: (payload, options) => runCtm._runReadPoolOp(
    'buildSessionAnalysisCandidates', payload, options,
  ),
  reportError: (error, context) => S.errorSink.report('session-analysis-candidates', error, context),
  onEvent: (event) => {
    if (event?.type !== 'shadow-comparison') return;
    const summary = S.summarizeSessionAnalysisShadowComparison(event.comparison);
    const line = `[session-analysis] worker shadow ${summary.status} `
      + `primary=${summary.primaryCount} reference=${summary.referenceCount} `
      + `missingFromPrimaryCount=${summary.missingFromPrimaryCount} `
      + `unexpectedInPrimaryCount=${summary.unexpectedInPrimaryCount} `
      + `referenceParseErrors=${summary.referenceParseErrors}`;
    if (summary.status === 'mismatch') console.warn(line);
    else console.info(line);
  },
});

S._journalOutcomeReadBreaker = S.createReadPoolBreaker({
  degradeAfter: 2,
  cooldownMs: 30_000,
});

S._analysisAdmissionV2Enabled = process.env.CTM_ANALYSIS_ADMISSION_V2 !== '0';
S._recentlyIdleAnalysisScheduler = S.createRecentlyIdleAnalysisScheduler({
  intervalMs: Math.max(60_000, Number(process.env.CTM_SESSION_ANALYSIS_INTERVAL_MS) || 15 * 60_000),
  getAdmission: () => {
    if (!S._analysisAdmissionV2Enabled) {
      return S.analysisRunning || scheduleRecent._inRestoreStorm()
        ? { allowed: false, reason: 'under_load' }
        : { allowed: true, reason: 'ready' };
    }
    return S.decideRecentlyIdleAnalysisAdmission({
      analysisRunning: S.analysisRunning,
      restoreStorm: scheduleRecent._inRestoreStorm(),
      loadPressure: S._loadPressure.getStatus(),
      lastUserInteractiveInputAt: S._lastUserInteractiveInputAt,
      now: Date.now(),
      quietWindowMs: 2_000,
    });
  },
  onError: (error) => S.errorSink.report('session-analysis-scheduler', error),
  run: async () => {
    S.analysisRunning = true;
    S.analysisProgress = [];
    try {
      await broadcastAnalysis.runAnalysisBackground({ recentlyIdleOnly: true });
    } finally {
      S.analysisRunning = false;
    }
  },
});

// --- WebSocket Server (Terminal) ---
S.wss = new S.WebSocketServer({ noServer: true, perMessageDeflate: { ...S.TUNNEL_WS_PER_MESSAGE_DEFLATE } });
if (S.orphanedRemoteSubmissionsAtBoot.length) {
  setImmediate(() => {
    for (const row of S.orphanedRemoteSubmissionsAtBoot) {
      remoteTerminal._storeRemoteSubmissionStatus(row.session_id, row.message_id, 'needs_attention', {
        reason: 'orphaned_restart',
        message: 'CTM restarted before it could confirm this prompt submission.',
        source: row.result?.source || 'unknown',
        evidenceSource: 'boot-sweep',
      }).catch((error) => {
        wsOutbound.recordSessionDiagnostic(row.session_id, 'remote-submission-boot-sweep-error', {
          messageId: row.message_id, error: error.message,
        });
      });
    }
  });
}

// A LANE BRIEF whose
// acknowledgement a restart cut short re-enters its delivery watch (lib/program/lane-brief-ack.js)
// instead of sitting at `orphaned_restart` forever — the row above only flips the status, which is how
// most lane rows in the census ended up invisible. The selection is lib/program/lane-brief-ack.js
// #selectLaneBriefReentryRows: `lane-brief-%` rows created within the last 30 min (the late window)
// whose status is `launched_with_prompt`/`observing`, or `needs_attention`/`orphaned_restart`.
//
// Deferred one tick, for the same reason the sweep above is: this module LOADS before init/14 wires the
// production deps, and the boot sweep's own needs_attention write must land first so a re-entered watch
// and the sweep cannot disagree about the row it is watching.
//
// The watch comes from lib/program/lane-brief-ack.js#laneBriefDeliveryFor(S, deps) — the SAME factory
// init/14 calls, with the same production inputs, cached ONCE on `S` rather than in a module-level
// singleton (init/07 loads first, so a singleton would make wiring depend on load order). Both sites
// pass their deps, so the bundle is complete whichever one created it.
setImmediate(() => {
  const laneBriefAck = require('../../lib/program/lane-brief-ack');
  const bundle = laneBriefAck.laneBriefDeliveryFor(S, {
    storeStatus: remoteTerminal._storeRemoteSubmissionStatus,
    recordDiagnostic: (...args) => wsOutbound.recordSessionDiagnostic(...args),
  });
  if (!bundle || typeof bundle.watchBriefDelivery !== 'function') return;
  const handle = S.dbModule.getDb();
  laneBriefAck.resumeLaneBriefWatches({
    listRows: () => S.remoteRelayStore.listRemoteSubmissions(handle, {
      sinceMs: Date.now() - laneBriefAck.LANE_BRIEF_ACK_LATE_WINDOW_MS, limit: 200,
    }),
    readText: (messageId) => S.remoteRelayStore.getSubmissionText(handle, messageId),
    watchBriefDelivery: bundle.watchBriefDelivery,
    recordDiagnostic: (...args) => wsOutbound.recordSessionDiagnostic(...args),
    nowMs: Date.now(),
  }).catch((error) => {
    S.errorSink.report('lane-brief-reentry', error);
  });
});