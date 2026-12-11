const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const notifyConversation = require('./09-notify-conversation');
const checkpointWal = require('./10-checkpoint-wal');
const scheduleRecent = require('./17-schedule-recent');
const terminalTail = require('./28-terminal-tail');
const resolveMemda = require('./31-resolve-memda');
const fs = require('fs');
const path = require('path');
const CTM_DB_MAINTENANCE_WORKER_IDLE_CLOSE_MS = 30_000;



function _idleMemdaConversationSources() {
  return Array.from(S.sessions.values()).filter((session) => session?.type === 'memda'
    && session.jsonlPath && !session.abortController);
}

async function _auditMemdaCanonicalCoverage(limit = 10) {
  const results = [];
  const sources = _idleMemdaConversationSources().slice(0, Math.max(1, Math.min(100, Number(limit) || 10)));
  for (const source of sources) {
    const conversationSessionId = String(source.chatSessionId || source.agentSessionId || '');
    if (!conversationSessionId) continue;
    try {
      const audit = await S.auditConversationSource({
        source,
        conversationSessionId,
        loadHistory: resolveMemda._loadMemdaHistoryOffThread,
        requestJson: (requestPath, options) => S.memdaClient.requestJson(requestPath, options),
      });
      results.push({
        session_id: conversationSessionId,
        status: audit.status,
        source_row_count: Number(audit.envelope?.source?.row_count || 0),
        source_prompt_count: Number(audit.envelope?.source?.prompt_count || 0),
        ...(audit.error?.code ? { error_code: audit.error.code } : {}),
      });
    } catch (error) {
      S.canonicalMaterializationMetrics.recordCoverage('conflict');
      S.canonicalMaterializationMetrics.recordConflict(error.code || 'canonical_audit_failed');
      results.push({
        session_id: conversationSessionId,
        status: 'conflict',
        error_code: error.code || 'canonical_audit_failed',
      });
    }
  }
  return results;
}

async function handleMemdaCanonicalRolloutApi(req, res, url) {
  const json = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  };
  if (url.pathname.endsWith('/metrics') && req.method === 'GET') {
    return json(200, { data: S.canonicalMaterializationMetrics.snapshot() });
  }
  if (url.pathname.endsWith('/audit') && req.method === 'GET') {
    const results = await _auditMemdaCanonicalCoverage(url.searchParams.get('limit'));
    return json(200, { data: { sampled: results.length, results } });
  }
  return json(405, { error: 'Method not allowed' });
}

function isSqliteBusyError(err) {
  return err && (
    err.code === 'SQLITE_BUSY'
    || err.code === 'SQLITE_WRITE_LOCK_BUSY'
    || /database is locked/i.test(err.message || '')
    || /SQLite write lock busy/i.test(err.message || '')
  );
}

// Broaden the
// create-session retry loop beyond plain lock contention. Besides SQLITE_BUSY's file-level
// lock, a few other SQLite error classes are equally "try again shortly, nothing is
// structurally wrong" signals: SQLITE_LOCKED (a different connection holds a table-level
// lock — distinct mechanism, same transience), SQLITE_IOERR (a momentary OS/FS hiccup, not a
// schema problem), and SQLITE_PROTOCOL (a WAL-mode multi-process race). Deliberately NOT
// included: E_CROSS_TAB_CLAIM (a real conflict a retry cannot resolve), INVALID_MIGRATION_PACK,
// or a bare "no such table" (a genuine domain-routing/schema mismatch — the known
// live cause of that for this exact call path; a NEW one needs the loud-failure path below,
// not a silent retry loop that would just repeat the same failure forever).
function isTransientDbError(err) {
  if (isSqliteBusyError(err)) return true;
  const code = String((err && err.code) || '');
  return code === 'SQLITE_LOCKED' || code === 'SQLITE_IOERR' || code === 'SQLITE_PROTOCOL';
}

function isSessionClosingForStartupPersistence(session) {
  return !!(session && (session._closing || session._intentionalKill || session._exited));
}

// Best-effort projections must never create an unhandled owner-worker rejection.
// Callers that need a result or ordering await the bridged method directly.
// Route through the
// existing errorSink instead of an unrated console.error — it is already
// rate-limited (first + every 100th per fingerprint, min 5s between log lines).
function _runOwnerMutation(label, operation) {
  try {
    const pending = operation();
    return Promise.resolve(pending).catch((error) => {
      S.errorSink.report(`[ctm-db-worker] ${label} deferred mutation`, error);
      throw error;
    });
  } catch (error) {
    S.errorSink.report(`[ctm-db-worker] ${label} deferred mutation`, error);
    return Promise.reject(error);
  }
}

function _detachOwnerMutation(label, operation) {
  const pending = _runOwnerMutation(label, operation);
  pending.catch(() => {});
  return pending;
}

function _observeStartupTaskDiagnostic(pending, sessionId, report = S.errorSink.report) {
  const details = sessionId ? { sessionId } : {};
  try {
    return Promise.resolve(pending).catch((error) => {
      try { report('startup-task-write-failed:diagnostic', error, details); } catch {}
    });
  } catch (error) {
    try { report('startup-task-write-failed:diagnostic', error, details); } catch {}
    return Promise.resolve();
  }
}

// Loud-failure helper: a startup_tasks write that fails for good (not merely retried) means
// this session now has NO durable restore record and will silently vanish from the tab list on
// the next restart unless the reconciliation sweep below recreates the row first.
// Record a durable diagnostic (survives even if the sweep never gets to it before a crash),
// toast the owning tab if one is connected, and flag the in-memory session so any other code
// (the sweep itself, a future "why did my tab almost vanish" surface) can see it happened.
function _reportStartupTaskWriteFailed(sessionId, error, context = {}) {
  const id = String(sessionId || '').trim();
  console.error(`[ctm] startup-task write failed permanently for ${id ? id.slice(0, 8) : '(no id)'}:`, error && error.message);
  const diagnosticDetails = {
    error: String((error && error.message) || error || ''),
    code: String((error && error.code) || ''),
    ...context,
  };
  // Same feedback-edge
  // cut — a startup-task write already failed because the owner worker is
  // degraded/wedged; dispatching ANOTHER owner mutation (dbModule.addSessionDiagnostic)
  // to record that would feed the very queue this is diagnosing. While degraded,
  // record straight into the in-memory ring (+ already-damped durable batcher) via
  // the public recordSessionDiagnostic path instead of dispatching.
  if (typeof checkpointWal._isDbWorkerDegraded === 'function' && checkpointWal._isDbWorkerDegraded()) {
    try {
      wsOutbound.recordSessionDiagnostic(id || 'unknown', 'session-startup-task-write-failed', diagnosticDetails);
    } catch (diagnosticError) {
      S.errorSink.report('startup-task-write-failed:diagnostic', diagnosticError, id ? { sessionId: id } : {});
    }
  } else {
    try {
      const pending = S.dbModule.addSessionDiagnostic?.(id || 'unknown', 'session-startup-task-write-failed', diagnosticDetails);
      void _observeStartupTaskDiagnostic(pending, id);
    } catch (diagnosticError) {
      S.errorSink.report('startup-task-write-failed:diagnostic', diagnosticError, id ? { sessionId: id } : {});
    }
  }
  if (!id) return;
  const liveSession = S.sessions.get(id);
  if (!liveSession) return;
  liveSession._startupPersistenceFailed = true;
  try {
    terminalTail.broadcastToSession(id, liveSession, {
      type: 'toast', sessionId: id,
      level: 'warning',
      message: 'This tab’s restart record failed to save — it may not survive a restart. It will be repaired automatically shortly.',
    });
  } catch (broadcastError) {
    S.errorSink.report('startup-task-write-failed:toast', broadcastError, { sessionId: id });
  }
}

async function addStartupTaskWithRetry(label, args, attempt = 0) {
  const sessionId = args && args[0];
  try {
    await _detachOwnerMutation('add-startup-task', () => S.dbModule.addStartupTask(...args));
    return true;
  } catch (e) {
    if (isTransientDbError(e) && attempt < 8 && !S._isShuttingDown) {
      const delay = Math.min(250 * (attempt + 1), 2000);
      const timer = setTimeout(() => {
        const liveSession = sessionId ? S.sessions.get(sessionId) : null;
        if (S._isShuttingDown || (sessionId && (!liveSession || isSessionClosingForStartupPersistence(liveSession)))) return;
        void addStartupTaskWithRetry(label, args, attempt + 1);
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    _reportStartupTaskWriteFailed(sessionId, e, { label, attempt, via: 'addStartupTask' });
  }
}

async function createSessionWithStartupTaskWithRetry(payload, attempt = 0, onSuccess = null) {
  const sessionId = payload && payload.sessionId;
  try {
    await _detachOwnerMutation('create-session-with-startup-task', () => S.dbModule.createSessionWithStartupTask(payload));
    if (typeof onSuccess === 'function') onSuccess();
    _scheduleStartupTaskReconcilePostCreate();
    return true;
  } catch (e) {
    if (isTransientDbError(e) && attempt < 8 && !S._isShuttingDown) {
      const delay = Math.min(250 * (attempt + 1), 2000);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
        const liveSession = sessionId ? S.sessions.get(sessionId) : null;
        if (S._isShuttingDown || (sessionId && (!liveSession || isSessionClosingForStartupPersistence(liveSession)))) {
          resolve(false);
          return;
        }
        createSessionWithStartupTaskWithRetry(payload, attempt + 1, onSuccess).then(resolve);
        }, delay);
        if (typeof timer.unref === 'function') timer.unref();
      });
    }
    _reportStartupTaskWriteFailed(sessionId, e, { attempt, via: 'createSessionWithStartupTask' });
    _scheduleStartupTaskReconcilePostCreate();
    return false;
  }
}

// The DECISION (which sessions need a row recreated) is pure and lives in
// lib/startup-task-reconciliation.js — unit-tested there without a live server or a real
// sqlite file (see tests/startup-task-reconciliation.test.js). This function is the thin,
// side-effecting wrapper: it supplies the live sessions map + a startup_tasks existence check,
// then performs the actual write + diagnostic + log for whatever the decision returns.
async function reconcileMissingStartupTasks(reason = 'periodic') {
  if (!S.CTM_STARTUP_TASK_REPAIR_ENABLED) return { recreated: 0, checked: 0, skipped: 0 };
  const plan = S.planStartupTaskReconciliation(S.sessions, {
    hasStartupTask: (id) => {
      try { return !!S.dbModule.getStartupTask(id); } catch (e) {
        console.error(`[startup-task-repair] getStartupTask(${String(id).slice(0, 8)}) check failed:`, e.message);
        // A failed check must never manufacture a spurious recreate attempt — treat it as
        // "has a row" for this tick; the next sweep simply checks again.
        return true;
      }
    },
    isClosing: isSessionClosingForStartupPersistence,
  });
  let recreated = 0;
  for (const item of plan.toRecreate) {
    try {
      await _detachOwnerMutation('startup-task-repair', () => S.dbModule.addStartupTask(
        item.id, item.label, item.cmd, item.args, item.cwd, item.modelId, 'pty', null,
      ));
      recreated += 1;
      const liveSession = S.sessions.get(item.id);
      if (liveSession) liveSession._startupPersistenceFailed = false;
      try { S.dbModule.addSessionDiagnostic?.(item.id, 'startup-task-repaired', { reason }); } catch {}
    } catch (e) {
      console.error(`[startup-task-repair] recreate failed for ${String(item.id).slice(0, 8)}:`, e.message);
    }
  }
  if (recreated > 0) {
    console.log(`[startup-task-repair] recreated ${recreated} (checked ${plan.checked}, skipped ${plan.skippedClosing}, reason=${reason})`);
  }
  return { recreated, checked: plan.checked, skipped: plan.skippedClosing };
}
function _scheduleStartupTaskReconcilePostCreate() {
  if (!S.CTM_STARTUP_TASK_REPAIR_ENABLED || S._startupTaskReconcilePostCreateTimer) return;
  S._startupTaskReconcilePostCreateTimer = setTimeout(() => {
    S._startupTaskReconcilePostCreateTimer = null;
    reconcileMissingStartupTasks('post-create').catch((e) => console.error('[startup-task-repair] post-create sweep error:', e.message));
  }, 2000);
  if (typeof S._startupTaskReconcilePostCreateTimer.unref === 'function') S._startupTaskReconcilePostCreateTimer.unref();
}
// The module-scope `_currentHostedInstanceIdSnapshot` / `_ownerLineageComponentSnapshot`
// consts that used to live here are gone — they were derived before dbModule.initDb() ran (see
// "--- Initialize SQLite Database ---" below) and so silently captured a wrong, hostname-derived
// default for the whole process lifetime. All former readers now call
// `_instanceIdentityAccess.getInstanceIdentity()` at point of use instead (lazy, memoized once
// the DB is actually open — see lib/instance-identity-access.js).
//
// Synchronous, dbModule-free lineage-aware ownership check for _sessionOwnerDecision's hot path
// (tests/runtime-db-isolation.test.js statically scans that function's own source for the
// literal `dbModule.` and fails the build if it appears — this helper stays a separate function
// precisely so that scan never has to look inside it). `required: false` because this can be
// reached before the DB is open; with no real identity yet there is nothing to compare against,
// so it falls through to the raw-equality check above rather than throwing.
function _isSameOwnerLineageSnapshot(candidateId, currentId) {
  const candidate = String(candidateId || '').trim();
  const current = String(currentId || '').trim();
  if (!candidate || !current) return false;
  if (candidate === current) return true;
  const identity = S._instanceIdentityAccess.getInstanceIdentity({ required: false });
  if (!identity || current !== identity.instanceId) return false;
  return identity.lineage.has(candidate);
}
function _refreshLaunchReadiness() {
  if (S._launchReadinessRefreshPromise) return S._launchReadinessRefreshPromise;
  S._launchReadinessRefreshPromise = S._launchPlanPool.prepare({
    cmd: 'codex',
    args: [],
    cwd: S.serverConfig.HOME || process.cwd(),
    env: { ...process.env },
    homeDir: S.serverConfig.HOME,
    cliCacheFile: S.AGENT_CLI_CACHE_FILE,
    codexHome: S.codexPaths.codexHome(),
    codexTransportGuard: S.serverConfig.CTM_CODEX_MCP_TRANSPORT_GUARD !== '0',
    memdaPort: S.MEMDA_PORT,
    skipProjectConfig: true,
    skipSkillRepair: false,
    maintenanceOnly: true,
  }, { lane: 'background' }).finally(() => { S._launchReadinessRefreshPromise = null; });
  return S._launchReadinessRefreshPromise;
}

// Gathers the four warm-plan invalidation inputs (see
// lib/launch-plan-warm-cache.js) for one activation. transcript freshness comes
// straight off the already-fetched launchMetadata DB row (file-watcher-maintained
// file_size/modified_at — no new fs work); the codex config.toml mtime is the one
// new fs call, and it's `fs.promises.stat` (async, off the main thread's synchronous
// path — never a sync stat in a per-activation code path) and codex-only.
async function _launchPlanWarmInputs({ agentType, cwd, launchMetadata, mcpProfile = '' }) {
  if (!S.LAUNCH_PLAN_CACHE_ENABLED) return null;
  const resumeAgent = launchMetadata?.resumeAgent || launchMetadata?.resolved || null;
  let codexConfigMtimeMs = 0;
  if (agentType === 'codex') {
    try {
      const stat = await fs.promises.stat(path.join(S.codexPaths.codexHome(), 'config.toml'));
      codexConfigMtimeMs = Number(stat.mtimeMs || 0);
    } catch { /* missing config.toml is a valid, stable state — key stays 0 */ }
  }
  return {
    transcriptMtimeMs: resumeAgent?.modified_at ? (Date.parse(resumeAgent.modified_at) || 0) : 0,
    transcriptSize: Number(resumeAgent?.file_size || 0),
    cwd: String(cwd || ''),
    codexConfigMtimeMs,
    cliVersionStamp: String(S._lastKnownLaunchReadinessGeneration || 0),
    // The resolved profile changes the argv, so it must invalidate the warm plan.
    mcpProfile: String(mcpProfile || ''),
  };
}

// Called after every non-warm launch-plan prepare() result — keeps the monotonic
// readiness-generation proxy (see above) current for the NEXT activation's warm-plan key.
function _noteLaunchPlanReadinessGeneration(plan) {
  const generation = Number(plan?.readinessGeneration) || 0;
  if (generation > S._lastKnownLaunchReadinessGeneration) S._lastKnownLaunchReadinessGeneration = generation;
}

// All path existence/identity preparation stays in the existing model-sync worker operation.
async function _resolveClaudeJsonlPathsBatchOffThread(items) {
  const list = Array.isArray(items) ? items.filter((it) => it && it.id) : [];
  if (list.length === 0) return new Map();
  const paths = await scheduleRecent._offthreadRead({
    breaker: S._modelSyncBreaker,
    op: 'getSessionIdentitiesCompact',
    payload: { dbPath: S.dbModule.getDbPath(), items: list, homeDir: S.serverConfig.HOME },
    timeoutMs: Math.max(2000, Number(S.serverConfig.CTM_MODEL_SYNC_READPOOL_TIMEOUT_MS) || 15000),
    onSuccess: (res) => (res && res.paths && typeof res.paths === 'object' && !Array.isArray(res.paths) ? res.paths : null),
    onFail: () => null,
  });
  return paths ? new Map(list.map((it) => [String(it.id), String(paths[String(it.id)] || '')])) : null;
}
function isMemdaSupervisorDisabled() {
  return S.shouldDisableAutonomousServices(process.env);
}

function _legacyRowStoreUpgradeNumber(name, fallback, min, max) {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function scheduleLegacyRowStoreUpgrade(delayMs = 2500) {
  if (!S.LEGACY_ROW_STORE_AUTO_UPGRADE || S._legacyRowStoreUpgradeDone || S._legacyRowStoreUpgradeTimer) return;
  S._legacyRowStoreUpgradeTimer = setTimeout(runLegacyRowStoreUpgradeOnce, Math.max(0, Number(delayMs) || 0));
  if (typeof S._legacyRowStoreUpgradeTimer.unref === 'function') S._legacyRowStoreUpgradeTimer.unref();
}

function _nextLegacyRowStoreUpgradeDelay(result) {
  const status = result?.status || {};
  if (status.remaining > 0 && status.migratable === 0) {
    return _legacyRowStoreUpgradeNumber('CTM_LEGACY_ROW_STORE_UPGRADE_BLOCKED_RETRY_MS', 5 * 60 * 1000, 10 * 1000, 60 * 60 * 1000);
  }
  return _legacyRowStoreUpgradeNumber('CTM_LEGACY_ROW_STORE_UPGRADE_INTERVAL_MS', 2500, 250, 60 * 1000);
}

async function runLegacyRowStoreUpgradeOnce() {
  S._legacyRowStoreUpgradeTimer = null;
  if (!S.LEGACY_ROW_STORE_AUTO_UPGRADE || S._legacyRowStoreUpgradeDone || S._legacyRowStoreUpgradeRunning) return;

  let status;
  try {
    status = await runCtm._runCtmDbWorkerOp('getLegacyRowStoreUpgradeStatus');
  } catch (err) {
    console.warn('[legacy-row-store-upgrade] status check failed:', err.message);
    return scheduleLegacyRowStoreUpgrade(30 * 1000);
  }
  if (!status?.tableExists || (status.retired && Number(status.remaining || 0) === 0)) {
    S._legacyRowStoreUpgradeDone = true;
    return;
  }

  const dbPath = S.dbModule.getDbPath && S.dbModule.getDbPath();
  if (!dbPath) return scheduleLegacyRowStoreUpgrade(30 * 1000);

  const script = path.join(S.__dirname, 'bin', 'run-row-store-upgrade.js');
  const batchSize = _legacyRowStoreUpgradeNumber('CTM_LEGACY_ROW_STORE_UPGRADE_BATCH_SIZE', 20, 1, 500);
  const maxBatches = _legacyRowStoreUpgradeNumber('CTM_LEGACY_ROW_STORE_UPGRADE_MAX_BATCHES', 2, 1, 50);
  const args = [script, '--db', dbPath, '--drop', '--batch-size', String(batchSize), '--max-batches', String(maxBatches)];
  const { spawn } = require('child_process');

  S._legacyRowStoreUpgradeRunning = true;
  let stdout = '';
  let stderr = '';
  let proc;
  try {
    proc = spawn(S.resolveRealNode(), args, {
      cwd: S.__dirname,
      env: { ...process.env, CTM_PROCESS_ROLE: 'ctm-legacy-row-store-upgrade' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    S._legacyRowStoreUpgradeRunning = false;
    console.warn('[legacy-row-store-upgrade] spawn failed:', err.message);
    return scheduleLegacyRowStoreUpgrade(60 * 1000);
  }

  proc.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString()).slice(-128 * 1024); });
  proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-64 * 1024); });
  proc.on('error', (err) => {
    console.warn('[legacy-row-store-upgrade] worker error:', err.message);
  });
  proc.on('close', (code) => {
    S._legacyRowStoreUpgradeRunning = false;
    let result = null;
    try { result = JSON.parse(stdout || '{}'); } catch {}
    if (code !== 0 || !result?.ok) {
      console.warn('[legacy-row-store-upgrade] worker failed:', (stderr || stdout || `exit ${code}`).slice(0, 500));
      return scheduleLegacyRowStoreUpgrade(60 * 1000);
    }
    const remaining = Number(result.status?.remaining ?? result.migrated?.remaining ?? 0);
    const migratable = Number(result.status?.migratable ?? result.migrated?.migratable ?? 0);
    if (result.retired?.retired || !result.status?.tableExists || remaining === 0) {
      S._legacyRowStoreUpgradeDone = true;
      console.log('[legacy-row-store-upgrade] complete');
      return;
    }
    if (migratable === 0) {
      console.warn(`[legacy-row-store-upgrade] blocked with ${remaining} record(s) still quarantined`);
    } else {
      console.log(`[legacy-row-store-upgrade] migrated=${result.migrated?.inserted || 0}, remaining=${remaining}`);
    }
    scheduleLegacyRowStoreUpgrade(_nextLegacyRowStoreUpgradeDelay(result));
  });
}
function _armDomainSplitReclaimWakeTimer(pendingUntil) {
  if (S._domainSplitReclaimWakeTimer) clearTimeout(S._domainSplitReclaimWakeTimer);
  const delayMs = S._domainSplitReclaimTimerDelayMs(pendingUntil, Date.now());
  S._domainSplitReclaimWakeTimer = setTimeout(() => {
    S._domainSplitReclaimWakeTimer = null;
    S._domainSplitAutoMigrationFinished = false;
  }, delayMs);
  if (S._domainSplitReclaimWakeTimer && typeof S._domainSplitReclaimWakeTimer.unref === 'function') {
    S._domainSplitReclaimWakeTimer.unref();
  }
}
function isSubscribed(client, sessionId) {
  return S.sessionAttachmentAuthority.isSubscribed(client, sessionId);
}
function attachedSessionIds(client, options) {
  return S.sessionAttachmentAuthority.attachedSessionIds(client, options);
}
function subscribeOnCreate(session, creatorWs) {
  return S.sessionAttachmentAuthority.subscribeOnCreate(session, creatorWs);
}

async function _refreshRuntimeGoalProjectionForSession(sessionId, {
  goalId = '',
  broadcast = false,
  reason = 'goal-refresh',
} = {}) {
  const cleanSessionId = String(sessionId || '').trim();
  if (!cleanSessionId) return null;
  const projection = await S.loadRuntimeGoalProjectionForSession(S.runtimeGoalStore, cleanSessionId, {
    goalId,
    onDivergence: ({ surface }) => S.managedBrowserLifecycleTelemetry.increment(
      'ui_api_state_divergence', 1, { surface },
    ),
  });
  if (!projection) return null;
  S.managedBrowserLifecycleTelemetry.emit({ type: 'outcome.projected',
    goalStatus: projection.status, goalPhase: projection.phase,
    verificationStatus: projection.verification?.status || 'not_run',
    verificationReason: projection.verification?.reason || '',
    interactionStatus: projection.interaction?.status || '',
    uiLabel: projection.status,
  });
  const changed = S.runtimeWorkRegistry.setGoalProjection(cleanSessionId, projection);
  if (broadcast && changed) {
    terminalTail._broadcastRuntimeWorkState(cleanSessionId, reason, { hydrate: false });
  }
  return projection;
}
async function expireRuntimeInteractionsAndCleanup() {
  const expired = await S.runtimeGoalStore.expireExternalInteractions(Date.now(), { limit: 100 });
  for (const interaction of expired) {
    await S.managedBrowserBroker.cleanupInteraction(interaction, { reason: 'expired' });
  }
  await S.managedBrowserBroker.reconcileTerminalInteractions();
}

// Parked entries stay in the map (they show up in the diagnostics snapshot) but must not
// keep the drain timer alive, or parking would just trade a 5 s re-dispatch for a 1 s no-op loop.
function _conversationFreshnessDebtPendingCount() {
  return Array.from(S._conversationFreshnessDebt.values()).filter((entry) => entry?.parked !== true).length;
}

function _markConversationFreshnessDebt(sourceId, payload = {}, cause = '') {
  const id = String(sourceId || '').trim();
  if (!id) return;
  const prev = S._conversationFreshnessDebt.get(id) || {};
  const effectiveCause = String(cause || prev.cause || '');
  const { attempts, park, classification } = S.decideFreshnessDebtRetry({
    prevAttempts: Math.max(
      Number(prev.attempts || 0),
      Number(S._conversationFreshnessDebtAttempts.get(id) || 0),
    ),
    cause: effectiveCause,
    ceiling: S.DEBT_ATTEMPT_CEILING,
    // The explicit `cause` ARGUMENT, never `effectiveCause`: a later real failure re-marked without a
    // cause must not inherit an earlier refusal's exemption through prev.cause.
    refused: S.isAdmissionRefusal(cause),
  });
  S._conversationFreshnessDebtAttempts.set(id, attempts);
  S._conversationFreshnessDebt.set(id, {
    ...prev,
    ...payload,
    sourceId: id,
    reason: payload.reason || prev.reason || 'conversation-freshness-debt',
    cause: effectiveCause.slice(0, 200),
    attempts,
    ...(park ? { parked: true, parkedAt: Number(prev.parkedAt || 0) || Date.now() } : {}),
    updatedAt: Date.now(),
  });
  if (!park) {
    _scheduleConversationFreshnessDebtDrain('debt-recorded', 5000);
    return;
  }
  // Parked once per source: the entry stays in the map (visible in the snapshot) but is never
  // dispatched again; only a completed import clears it.
  if (prev.parked !== true) {
    console.log(`[targeted-import] parked source=${id.slice(0, 8)} attempts=${attempts} `
      + `cause=${classification || effectiveCause.slice(0, 64) || 'debt-attempt-ceiling'}`);
  }
}

function _clearConversationFreshnessDebt(sourceId) {
  const id = String(sourceId || '').trim();
  if (!id) return;
  S._conversationFreshnessDebt.delete(id);
  S._conversationFreshnessDebtAttempts.delete(id);
}

function _conversationFreshnessDebtSnapshot() {
  return Array.from(S._conversationFreshnessDebt.values())
    .sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0))
    .slice(0, 100)
    .map((x) => ({
      sourceId: x.sourceId,
      reason: x.reason || '',
      cause: x.cause || '',
      attempts: Number(x.attempts || 0),
      remarks: Number(x.remarks || 0),
      firstRefusedAt: Number(x.firstRefusedAt || 0),
      runningTurn: x.runningTurn === true,
      focusedViewer: x.focusedViewer === true,
      notBefore: Number(x.notBefore || 0),
      lowProgress: x.lowProgress === true,
      backoffMs: Number(x.backoffMs || 0),
      parked: x.parked === true,
      updatedAt: Number(x.updatedAt || 0),
    }));
}

function _scheduleConversationFreshnessDebtDrain(reason = 'scheduled', delayMs = 0) {
  if (S._conversationFreshnessDebtDrainTimer || _conversationFreshnessDebtPendingCount() === 0) return;
  const delay = Math.max(0, Number(delayMs || 0));
  S._conversationFreshnessDebtDrainTimer = setTimeout(() => {
    S._conversationFreshnessDebtDrainTimer = null;
    _drainConversationFreshnessDebt(reason).catch((error) => {
      console.error('[conversation-freshness] debt drain failed:', error.message);
      _scheduleConversationFreshnessDebtDrain('drain-failed', 5000);
    });
  }, delay);
  S._conversationFreshnessDebtDrainTimer.unref?.();
}

async function _drainConversationFreshnessDebt(reason = 'worker-recovered') {
  if (_conversationFreshnessDebtPendingCount() === 0) return;
  const worker = S._ctmDbWorker;
  if (worker && typeof worker.isDegraded === 'function' && worker.isDegraded()) {
    let retryIn = 5000;
    try {
      const status = worker.getStatus?.();
      const until = Number(status?.degradedUntil || 0);
      if (until > Date.now()) retryIn = Math.min(60000, Math.max(1000, until - Date.now() + 250));
    } catch {}
    _scheduleConversationFreshnessDebtDrain('worker-still-degraded', retryIn);
    return;
  }
  // Filter parked entries before the 50-entry slice so they cannot starve live ones.
  const entries = Array.from(S._conversationFreshnessDebt.entries())
    .filter(([, entry]) => entry?.parked !== true)
    .slice(0, 50);
  const now = Date.now();
  let nextDelayMs = Infinity;
  for (const [sourceId, payload] of entries) {
    const notBefore = Number(payload.notBefore || 0);
    if (notBefore > now) {
      nextDelayMs = Math.min(nextDelayMs, notBefore - now);
      continue;
    }
    // Increment BEFORE the delete: an in-flight re-mark reads this map, not the deleted entry.
    const attempts = Number(payload.attempts || 0) + 1;
    S._conversationFreshnessDebtAttempts.set(sourceId, attempts);
    S._conversationFreshnessDebt.delete(sourceId);
    try {
      const result = await notifyConversation.requestTargetedConversationImport(
        sourceId,
        S.conversationFreshnessRetryReason(payload.reason, reason),
        {
          ...(payload.cursorOnly === false ? { cursorOnly: false } : {}),
          firstRefusedAt: Number(payload.firstRefusedAt || 0),
          runningTurn: payload.runningTurn === true,
          focusedViewer: payload.focusedViewer === true,
          ...(Number.isFinite(Number(payload.maxBytesPerFile)) && Number(payload.maxBytesPerFile) > 0
            ? { maxBytesPerFile: Number(payload.maxBytesPerFile) }
            : {}),
        },
      );
      if (!result?.accepted || result.completed === false) {
        const latest = S._conversationFreshnessDebt.get(sourceId) || {};
        // A refusal at admission ran no import, so it is not an attempt: give back the count this
        // drain incremented before dispatch and retry it on the normal 5 s notBefore spacing.
        const refusedAtAdmission = result?.accepted === false && S.isAdmissionRefusal(result.skipped);
        if (refusedAtAdmission) S._conversationFreshnessDebtAttempts.set(sourceId, attempts - 1);
        S._conversationFreshnessDebt.set(sourceId, {
          ...payload,
          ...latest,
          attempts: refusedAtAdmission ? attempts - 1 : Math.max(attempts, Number(latest.attempts || 0)),
          notBefore: Date.now() + 5000,
          updatedAt: Date.now(),
        });
        nextDelayMs = Math.min(nextDelayMs, 5000);
        continue;
      }
      console.log(`[conversation-freshness] requeued ${String(sourceId).slice(0, 8)} reason=${reason} attempts=${attempts}`);
    } catch (e) {
      // Re-read: an in-flight mark may already own the parked verdict; `payload` would re-arm it.
      const latest = S._conversationFreshnessDebt.get(sourceId) || {};
      S._conversationFreshnessDebt.set(sourceId, {
        ...payload,
        ...latest,
        attempts: Math.max(attempts, Number(latest.attempts || 0)),
        cause: e.message || String(e),
        updatedAt: Date.now(),
      });
    }
  }
  if (_conversationFreshnessDebtPendingCount() > 0) {
    _scheduleConversationFreshnessDebtDrain(
      'debt-tail', Number.isFinite(nextDelayMs) ? Math.max(100, nextDelayMs) : 1000,
    );
  }
}

function _getCtmDbWorkerClient() {
  if (!S.CTM_DB_OWNER_WORKER_ENABLED) return null;
  // Don't stand up the worker until domain-split infra has settled
  // (see lib/domain-split-boot-gate.js) — every caller of this function
  // already treats a null return as "transiently unavailable, retry later"
  // (see the getDbPath()-null case just below), so gating here needs no
  // new caller-side handling.
  if (!S._domainSplitBootGate.isOpen()) return null;
  if (!S._ctmDbWorker) {
    // getDbPath() is briefly null during a DB close/reset/checkpoint window (db.js sets
    // currentDbPath=null around re-init). Constructing the worker then throws
    // 'CtmDbOwnerWorkerClient requires dbPath'; returning null instead makes
    // _runCtmDbWorkerOp reject with CTM_DB_OWNER_WORKER_DISABLED, which every (background)
    // caller already .catch()es — so a transient window degrades to a skipped op rather
    // than an uncaught exception that crashes the whole process. (This getter is reached
    // from unref'd setTimeout/setInterval callbacks — prune, WAL checkpoint — so an
    // uncaught throw here would crash-loop the process, which is what made queued Memda
    // messages look broken.)
    const dbPath = S.dbModule.getDbPath();
    if (!dbPath) return null;
    S._ctmDbWorker = S.createDbOwnerWorkerClient({
      dbPath,
      logger: console,
      errorSink: S.errorSink,
      cooperativeCapability: S._conversationImportCooperativeCapability,
      onRecovered: () => {
        S._dbWorkerOomBackoff.recordSuccess();
        _scheduleConversationFreshnessDebtDrain('worker-recovered', 0);
      },
      onOomDeath: () => S._dbWorkerOomBackoff.recordDeath(),
      onRequestStarted: ({ priority, queueMs }) => {
        if (priority === 'urgent') S._uploadMetrics.recordUrgentYield(queueMs);
      },
      onCursorInvalidated: (sourceIds) => {
        const invalidatedSourceIds = Array.isArray(sourceIds) ? sourceIds : [];
        setImmediate(() => {
          runCtm._seedRowCursorRegistryOffMain(invalidatedSourceIds, {
            requestClass: 'db-owner-recovery',
            coalesceKey: invalidatedSourceIds.length
              ? `row-cursor-reseed:${invalidatedSourceIds.slice().sort().join(',')}`
              : 'row-cursor-reseed:all',
          }).catch((error) => {
            console.warn(`[row-cursor-registry] recovery seed failed: ${error.message}`);
          });
        });
      },
    });
  }
  return S._ctmDbWorker;
}

// Cancels a pending idle-close so an in-flight/about-to-dispatch request never
// races the timer that would tear the worker down out from under it.
function _cancelCtmDbMaintenanceWorkerIdleClose() {
  if (S._ctmDbMaintenanceWorkerIdleTimer) {
    clearTimeout(S._ctmDbMaintenanceWorkerIdleTimer);
    S._ctmDbMaintenanceWorkerIdleTimer = null;
  }
}

// After a maintenance-worker request settles, close the thread once its own
// pending-request count reaches zero (re-arming if another request slipped in) —
// keeping the extra SQLite handle's RSS resident only while actually needed.
function _scheduleCtmDbMaintenanceWorkerIdleClose() {
  _cancelCtmDbMaintenanceWorkerIdleClose();
  S._ctmDbMaintenanceWorkerIdleTimer = setTimeout(() => {
    S._ctmDbMaintenanceWorkerIdleTimer = null;
    const worker = S._ctmDbMaintenanceWorker;
    if (!worker) return;
    const status = worker.getStatus?.() || {};
    if (Number(status.pendingClientRequests || 0) > 0) {
      _scheduleCtmDbMaintenanceWorkerIdleClose();
      return;
    }
    S._ctmDbMaintenanceWorker = null;
    // close() never terminate()s, so a non-clean idle close leaves this thread alive
    // until its own active op finishes -- ATTRIBUTED here, not healed (a real wedge is a separate concern).
    worker.close({ timeoutMs: 5000 }).then((result) => {
      if (result?.closed !== 'clean') console.warn(`[ctm-db-maintenance-worker] idle close ${result?.closed}; active=${result?.active?.op || 'none'} — thread exits after its active op completes`);
    }).catch((err) => { console.warn(`[ctm-db-maintenance-worker] idle close failed: ${err.message}`); });
  }, CTM_DB_MAINTENANCE_WORKER_IDLE_CLOSE_MS);
  S._ctmDbMaintenanceWorkerIdleTimer.unref?.();
}

function _getCtmDbMaintenanceWorkerClient() {
  if (!S.CTM_DB_OWNER_WORKER_ENABLED) return null;
  _cancelCtmDbMaintenanceWorkerIdleClose();
  if (!S._ctmDbMaintenanceWorker) {
    const dbPath = S.dbModule.getDbPath();
    if (!dbPath) return null;
    S._ctmDbMaintenanceWorker = S.createDbOwnerWorkerClient({
      dbPath,
      // This client drives the SAME dbPath as the interactive client. Role it 'maintenance'
      // so it never becomes the target requestOnActiveDbOwner() dispatches to (lib/db-owner-worker-client.js).
      role: 'maintenance',
      logger: console,
      errorSink: S.errorSink,
    });
  }
  return S._ctmDbMaintenanceWorker;
}
function _dbOwnerPoolHasCapacity(requestClass = 'interactive') {
  try {
    if (!S.canRunDbOwnerProducer(requestClass, S._loadPressure.getStatus())) return false;
    const worker = _getCtmDbWorkerClient();
    return !!worker?.poolHasCapacity?.(requestClass);
  } catch {
    return false;
  }
}
function _dbOwnerIngestParked() {
  try {
    return _getCtmDbWorkerClient()?.getIngestAdmissionStatus?.().tier === 'hard';
  } catch {
    return false;
  }
}
// Guards best-effort harvest ticks (runIncrementalLifecycleRefresh) from piling more V8 heap
// onto a db-owner worker that is already deep in a transcript-ingest backlog: harvest's own
// parseFullSession (fs.readFileSync + JSON.parse per line, tens of MB) landing on top of an
// active giant import is exactly what pushes the worker's heap over its OOM ceiling.
// _dbOwnerIngestParked() already blocks new WORK once the
// ingest admission tier is 'hard'; this fires a bit earlier (also on 'soft' tier, or high RSS)
// since harvest is purely best-effort and safe to skip a tick — the next scheduled tick retries.
function _dbOwnerUnderIngestPressure() {
  try {
    const client = _getCtmDbWorkerClient();
    if (!client) return false;
    const tier = client.getIngestAdmissionStatus?.()?.tier;
    if (tier && tier !== 'normal') return true;
    const status = typeof client.getStatus === 'function' ? client.getStatus() : null;
    const rss = Number(status?.memory?.rss || 0);
    if (rss <= 0) return false;
    const limitMb = Math.max(64, Number(client.resourceLimits?.maxOldGenerationSizeMb) || 512);
    const fraction = Math.max(0.1, Math.min(0.99, Number(process.env.CTM_HARVEST_RSS_GUARD_FRACTION) || 0.8));
    return rss >= limitMb * 1024 * 1024 * fraction;
  } catch {
    return false;
  }
}
exports._idleMemdaConversationSources = _idleMemdaConversationSources;
exports._auditMemdaCanonicalCoverage = _auditMemdaCanonicalCoverage;
exports.handleMemdaCanonicalRolloutApi = handleMemdaCanonicalRolloutApi;
exports.isSqliteBusyError = isSqliteBusyError;
exports.isTransientDbError = isTransientDbError;
exports.isSessionClosingForStartupPersistence = isSessionClosingForStartupPersistence;
exports._runOwnerMutation = _runOwnerMutation;
exports._detachOwnerMutation = _detachOwnerMutation;
exports._observeStartupTaskDiagnostic = _observeStartupTaskDiagnostic;
exports._reportStartupTaskWriteFailed = _reportStartupTaskWriteFailed;
exports.addStartupTaskWithRetry = addStartupTaskWithRetry;
exports.createSessionWithStartupTaskWithRetry = createSessionWithStartupTaskWithRetry;
exports.reconcileMissingStartupTasks = reconcileMissingStartupTasks;
exports._scheduleStartupTaskReconcilePostCreate = _scheduleStartupTaskReconcilePostCreate;
exports._isSameOwnerLineageSnapshot = _isSameOwnerLineageSnapshot;
exports._refreshLaunchReadiness = _refreshLaunchReadiness;
exports._launchPlanWarmInputs = _launchPlanWarmInputs;
exports._noteLaunchPlanReadinessGeneration = _noteLaunchPlanReadinessGeneration;
exports._resolveClaudeJsonlPathsBatchOffThread = _resolveClaudeJsonlPathsBatchOffThread;
exports.isMemdaSupervisorDisabled = isMemdaSupervisorDisabled;
exports._legacyRowStoreUpgradeNumber = _legacyRowStoreUpgradeNumber;
exports.scheduleLegacyRowStoreUpgrade = scheduleLegacyRowStoreUpgrade;
exports._nextLegacyRowStoreUpgradeDelay = _nextLegacyRowStoreUpgradeDelay;
exports.runLegacyRowStoreUpgradeOnce = runLegacyRowStoreUpgradeOnce;
exports._armDomainSplitReclaimWakeTimer = _armDomainSplitReclaimWakeTimer;
exports.isSubscribed = isSubscribed;
exports.attachedSessionIds = attachedSessionIds;
exports.subscribeOnCreate = subscribeOnCreate;
exports._refreshRuntimeGoalProjectionForSession = _refreshRuntimeGoalProjectionForSession;
exports.expireRuntimeInteractionsAndCleanup = expireRuntimeInteractionsAndCleanup;
exports._conversationFreshnessDebtPendingCount = _conversationFreshnessDebtPendingCount;
exports._markConversationFreshnessDebt = _markConversationFreshnessDebt;
exports._clearConversationFreshnessDebt = _clearConversationFreshnessDebt;
exports._conversationFreshnessDebtSnapshot = _conversationFreshnessDebtSnapshot;
exports._scheduleConversationFreshnessDebtDrain = _scheduleConversationFreshnessDebtDrain;
exports._drainConversationFreshnessDebt = _drainConversationFreshnessDebt;
exports._getCtmDbWorkerClient = _getCtmDbWorkerClient;
exports._cancelCtmDbMaintenanceWorkerIdleClose = _cancelCtmDbMaintenanceWorkerIdleClose;
exports._scheduleCtmDbMaintenanceWorkerIdleClose = _scheduleCtmDbMaintenanceWorkerIdleClose;
exports._getCtmDbMaintenanceWorkerClient = _getCtmDbMaintenanceWorkerClient;
exports._dbOwnerPoolHasCapacity = _dbOwnerPoolHasCapacity;
exports._dbOwnerIngestParked = _dbOwnerIngestParked;
exports._dbOwnerUnderIngestPressure = _dbOwnerUnderIngestPressure;
