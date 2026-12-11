const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const getMemda = require('./02-get-memda');
const runCtm = require('./06-run-ctm');
const markServer = require('./19-mark-server');
const broadcastAnalysis = require('./25-broadcast-analysis');
const terminalTail = require('./28-terminal-tail');
const resolveMemda = require('./31-resolve-memda');
const apiResume = require('./34-api-resume');
const phandleKill = require('./39-handle-kill');
const heartbeatToken = require('./46-heartbeat-token');
const papiCapabilities = require('./50-api-capabilities');
const fs = require('fs');
const crypto = require('crypto');
const agentCliPrefs = require('../../lib/agent-cli-prefs');
const CODEX_COMPOSER_REDRAW_WINDOW_MS = 8000;
const CODEX_COMPOSER_INPUT_MAX_CHARS = 4096;



function _codexComposerBulkInputData(data) {
  const raw = String(data || '');
  if (!S.isCodexBulkInput(raw, S.CODEX_BULK_INPUT_MIN_BYTES)) return false;
  if (raw.includes('\r') || raw.includes('\n') || raw.includes('\x03') || raw.includes('\x04')) return false;
  let printable = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\x1b') {
      const seq = raw.slice(i).match(/^\x1b\[[0-9;?]*[~A-Za-z]/);
      if (seq) {
        i += seq[0].length - 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch >= ' ' && ch !== '\x7f') printable += 1;
    if (printable >= S.CODEX_BULK_INPUT_MIN_BYTES) return true;
  }
  return false;
}

function _updateCodexComposerInputState(session, data, now = Date.now()) {
  if (!session || S.detectAgentType(session.cmd || '') !== 'codex') return;
  const raw = String(data || '');
  if (!raw) return;

  let line = String(session._codexComposerInputLine || '');
  let touchedComposer = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\u0003' || ch === '\u0004') {
      line = '';
      session._codexComposerInputHasDollar = false;
      session._codexComposerRedrawUntil = 0;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      line = '';
      session._codexComposerInputHasDollar = false;
      session._codexComposerRedrawUntil = 0;
      continue;
    }
    if (ch === '\u007f' || ch === '\b') {
      line = line.slice(0, -1);
      touchedComposer = true;
      continue;
    }
    if (ch === '\u0017') {
      line = line.replace(/\s*\S+\s*$/, '');
      touchedComposer = true;
      continue;
    }
    if (ch === '\u0015') {
      line = '';
      touchedComposer = true;
      continue;
    }
    if (ch === '\u001b') {
      const seq = raw.slice(i).match(/^\u001b\[[0-9;?]*[~A-Za-z]/);
      if (seq) {
        if (seq[0] === '\u001b[3~') touchedComposer = true; // Forward delete.
        i += seq[0].length - 1;
        continue;
      }
      // Escape usually closes a picker/menu. Keep the current line, but stop
      // treating later TUI repaints as composer input echo until the user types
      // another printable character.
      session._codexComposerRedrawUntil = 0;
      continue;
    }
    if (ch === '\t') {
      touchedComposer = true;
      continue;
    }
    if (ch >= ' ') {
      line += ch;
      touchedComposer = true;
      if (line.length > CODEX_COMPOSER_INPUT_MAX_CHARS) {
        line = line.slice(-CODEX_COMPOSER_INPUT_MAX_CHARS);
      }
    }
  }
  session._codexComposerInputLine = line;
  session._codexComposerInputHasDollar = line.includes('$');
  if (touchedComposer) {
    session._codexComposerRedrawUntil = now + CODEX_COMPOSER_REDRAW_WINDOW_MS;
  }
}

function resolveAgentCliCommand(cmd) {
  return S.agentCliCache.resolveCliCommand(cmd, { cacheFile: S.AGENT_CLI_CACHE_FILE });
}

function handleAvailableAgentsApi(res) {
  const body = JSON.stringify(S.agentCliCache.getAvailableAgents({ cacheFile: S.AGENT_CLI_CACHE_FILE }));
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// The WRITE side of the per-agent on/off switch, registered by
// lib/api/models.js right after the read above (default 'api' router phase => dispatched strictly
// after _authorizeHttpRequest, the same CTM credential wall; no new guard, none removed). Body:
// `{ agent, enabled }`. `agent` must be one of the known agent ids (an unknown name is a 400, never
// a silent new entry in the prefs file) and `enabled` must be a real boolean. On success it returns
// the FRESH available-agents payload -- byte-for-byte what the GET above serves -- so the caller can
// replace its cached state with this response instead of re-fetching.
//
// The write itself is ASYNC and lands in `<dataDir>/agent-cli-prefs.json` (lib/agent-cli-prefs.js),
// beside the detection cache: the launch-plan WORKER thread has to read the same preference, and it
// cannot reach the main thread's sqlite settings store. A write that could not be persisted is a 500,
// never a 200 with the switch silently unchanged.
async function handleAvailableAgentsEnabledApi(req, res) {
  let body;
  try {
    body = await readJsonRequestBody(req, { limitBytes: 16 * 1024 });
  } catch (e) {
    return sendJsonResponse(res, 400, { ok: false, error: 'invalid_json_body', message: e && e.message ? e.message : String(e) });
  }
  const agent = String((body && body.agent) || '').trim().toLowerCase();
  if (!S.agentCliCache.DEFAULT_AGENTS.includes(agent)) {
    return sendJsonResponse(res, 400, {
      ok: false,
      error: 'unknown_agent',
      agent,
      known: [...S.agentCliCache.DEFAULT_AGENTS],
    });
  }
  const enabled = body ? body.enabled : undefined;
  if (typeof enabled !== 'boolean') {
    return sendJsonResponse(res, 400, { ok: false, error: 'enabled_must_be_boolean', agent });
  }
  try {
    await agentCliPrefs.setAgentEnabled(agent, enabled, { cacheFile: S.AGENT_CLI_CACHE_FILE });
  } catch (e) {
    return sendJsonResponse(res, 500, {
      ok: false,
      error: 'agent_prefs_write_failed',
      agent,
      message: e && e.message ? e.message : String(e),
    });
  }
  return sendJsonResponse(res, 200, S.agentCliCache.getAvailableAgents({ cacheFile: S.AGENT_CLI_CACHE_FILE }));
}
async function handleAgentVersionsApi(req, res, url) {
  const baseOptions = {
    cacheFile: S.AGENT_VERSION_CACHE_FILE,
    cliCacheFile: S.AGENT_CLI_CACHE_FILE,
  };
  try {
    if (url.pathname === '/api/models/agent-versions' && req.method === 'GET') {
      const force = url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
      return sendJsonResponse(res, 200, await S.agentVersionService.getAgentVersionStatus({ ...baseOptions, force }));
    }
    if (url.pathname === '/api/models/agent-versions/check' && req.method === 'POST') {
      return sendJsonResponse(res, 200, await S.agentVersionService.getAgentVersionStatus({ ...baseOptions, force: true }));
    }
    if (url.pathname === '/api/models/agent-versions/plan' && req.method === 'GET') {
      const agent = url.searchParams.get('agent') || '';
      const status = await S.agentVersionService.getAgentVersionStatus(baseOptions);
      return sendJsonResponse(res, 200, { ok: true, plan: S.agentVersionService.buildUpgradePlan(agent, status) });
    }
    if (url.pathname === '/api/models/agent-versions/upgrade-jobs' && req.method === 'GET') {
      return sendJsonResponse(res, 200, S.agentVersionService.listUpgradeJobs());
    }
    if (url.pathname === '/api/models/agent-versions/upgrade-job' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const job = S.agentVersionService.getUpgradeJob(id);
      if (!job) return sendJsonResponse(res, 404, { ok: false, error: 'job_not_found' });
      return sendJsonResponse(res, 200, { ok: true, job });
    }
    if (url.pathname === '/api/models/agent-versions/auto-update') {
      return S._agentAutoUpdate.handleRoute(req, res, { readJsonRequestBody, sendJsonResponse });
    }
    if (url.pathname === '/api/models/agent-versions/upgrade' && req.method === 'POST') {
      const body = await readJsonRequestBody(req, { limitBytes: 16 * 1024 }).catch(() => ({}));
      const agent = String((body && body.agent) || url.searchParams.get('agent') || '');
      const wait = body && body.wait === true;
      const confirmLive = body && body.confirmLive === true;
      const result = wait
        ? await S.agentVersionService.upgradeAgentVersion(agent, { ...baseOptions, confirmLive })
        : await S.agentVersionService.startUpgradeJob(agent, baseOptions, { confirmLive });
      if (result && result.error === 'upgrade_live_sessions') return sendJsonResponse(res, 409, result);
      return sendJsonResponse(res, 200, result);
    }
    return sendJsonResponse(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (e) {
    const { result = null, plan = null, manual } = e || {};
    return sendJsonResponse(res, 400, {
      ok: false,
      error: e && e.message ? e.message : String(e),
      result,
      plan,
      manual,
    });
  }
}

function sendJsonResponse(res, status, payload) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function _storagePoolStats(pool) {
  if (!pool) return null;
  return {
    total: Number(pool.totalCount) || 0,
    idle: Number(pool.idleCount) || 0,
    waiting: Number(pool.waitingCount) || 0,
  };
}

function _storageExecutorStats(executor) {
  if (!executor) return null;
  return {
    pending: Number(executor.pendingCount) || 0,
    queued: Number(executor.queuedCount) || 0,
    running: Number(executor.runningCount) || 0,
    depth: Number(executor.depth) || 0,
    maxConcurrent: Number(executor.maxConcurrent) || 0,
    maxPending: Number(executor.maxPending) || 0,
    timeoutMs: Number(executor.timeoutMs) || 0,
    stats: { ...(executor.stats || {}) },
  };
}

function _defaultMemdaBrainPath() {
  const path = require('path');
  const os = require('os');
  return process.env.MEMDA_DB_PATH
    // one spelling per name: the retired alias read is gone; this line keeps the split plan's ranges
    || path.join(os.homedir(), '.memda', 'live-data', 'memda-brain.db');
}

function _sqliteCount(db, sql) {
  const row = db.prepare(sql).get();
  return Number(row && row.n) || 0;
}

async function _storageRowDrift(pgPool) {
  if (!pgPool || typeof pgPool.query !== 'function') return null;
  const now = Date.now();
  if (S._storageRowDriftCache.rows && now - S._storageRowDriftCache.ts < 15 * 60 * 1000) {
    return S._storageRowDriftCache.rows;
  }
  const fs = require('fs');
  const BetterSqlite3 = require('better-sqlite3');
  const specs = [
    { name: 'ctm.settings', sqlite: 'ctm', sqliteSql: 'SELECT count(*) AS n FROM settings', pgSql: 'SELECT count(*)::bigint AS n FROM ctm.settings' },
    { name: 'ctm.agent_session_tokens', sqlite: 'ctm', sqliteSql: 'SELECT count(*) AS n FROM agent_sessions WHERE tokens_total IS NOT NULL', pgSql: 'SELECT count(*)::bigint AS n FROM ctm.agent_sessions WHERE tokens_total IS NOT NULL' },
    { name: 'ctm.session_model_preferences', sqlite: 'ctm', sqliteSql: 'SELECT count(*) AS n FROM session_model_preferences', pgSql: 'SELECT count(*)::bigint AS n FROM ctm.session_model_preferences' },
    { name: 'ctm.smart_routing_summaries', sqlite: 'ctm', sqliteSql: 'SELECT count(*) AS n FROM smart_routing_summaries', pgSql: 'SELECT count(*)::bigint AS n FROM ctm.smart_routing_summaries' },
    { name: 'memda.kv_store', sqlite: 'memda', sqliteSql: 'SELECT count(*) AS n FROM kv_store', pgSql: 'SELECT count(*)::bigint AS n FROM memda.kv_store' },
    { name: 'memda.memories.active', sqlite: 'memda', sqliteSql: 'SELECT count(*) AS n FROM memories WHERE archived_at IS NULL', pgSql: 'SELECT count(*)::bigint AS n FROM memda.memories WHERE archived_at IS NULL' },
    { name: 'memda.knowledge', sqlite: 'memda', sqliteSql: 'SELECT count(*) AS n FROM knowledge', pgSql: 'SELECT count(*)::bigint AS n FROM memda.knowledge' },
  ];
  let memdaDb = null;
  const out = [];
  try {
    const memdaPath = _defaultMemdaBrainPath();
    if (memdaPath && fs.existsSync(memdaPath)) memdaDb = new BetterSqlite3(memdaPath, { readonly: true, fileMustExist: true });
    for (const spec of specs) {
      try {
        // Route each CTM spec to its table's flip-aware handle (post-flip agent_sessions/…
        // live in core.db, smart_routing_summaries in telemetry.db — a base getDb() would count 0).
        const _ctmHandleForSpec = () => {
          if (!S.dbModule || typeof S.dbModule.getDb !== 'function') return null;
          if (typeof S.dbModule.dbFor === 'function') {
            const m = String(spec.sqliteSql).match(/FROM\s+["'`[]?([A-Za-z_][A-Za-z0-9_]*)/i);
            if (m) { try { return S.dbModule.dbFor(m[1]); } catch { /* unknown → base */ } }
          }
          return S.dbModule.getDb();
        };
        const sqliteDb = spec.sqlite === 'ctm' ? _ctmHandleForSpec() : memdaDb;
        if (!sqliteDb) {
          out.push({ table: spec.name, error: `${spec.sqlite} sqlite unavailable` });
          continue;
        }
        const sqlite = _sqliteCount(sqliteDb, spec.sqliteSql);
        const pgRow = (await pgPool.query(spec.pgSql)).rows[0] || {};
        const pg = Number(pgRow.n) || 0;
        out.push({ table: spec.name, sqlite, pg, delta: pg - sqlite });
      } catch (e) {
        out.push({ table: spec.name, error: e && e.message ? e.message : String(e) });
      }
    }
  } finally {
    if (memdaDb) {
      try { memdaDb.close(); } catch {}
    }
  }
  S._storageRowDriftCache = { ts: now, rows: out };
  return out;
}

async function getStorageShadowStatsPayload() {
  const runtime = S._storageShadowRuntime;
  const storage = require('@memda/shared/storage');
  const env = runtime && runtime.env;
  const parity = runtime && runtime.parity;
  const pg = runtime && runtime.pg;
  const backend = runtime && runtime.backend;
  const since = new Date(Date.now() - 60 * 60 * 1000);
  let parityStats = null;
  let metrics = [];
  let coverage = [];
  let outboxDepth = null;
  let rowDrift = null;
  if (parity && typeof parity.stats === 'function') {
    try { parityStats = await parity.stats(); } catch (e) { parityStats = { error: e.message }; }
  }
  if (parity && typeof parity.metrics === 'function') {
    try { metrics = await parity.metrics({ since, limit: 500 }); } catch { metrics = []; }
  }
  if (parity && typeof parity.coverage === 'function') {
    try { coverage = await parity.coverage({ limit: 500 }); } catch { coverage = []; }
  }
  if (parity && typeof parity.outboxDepth === 'function') {
    try { outboxDepth = await parity.outboxDepth(); } catch { outboxDepth = null; }
  }
  try { rowDrift = await _storageRowDrift(pg && pg.pool); } catch { rowDrift = null; }
  const gateStats = parityStats && !parityStats.error ? parityStats : (backend && backend.stats) || {};
  const recheckEfficacy = (stats) => {
    const transient = Number(stats && stats.transientMismatches) || 0;
    const mismatches = Number(stats && stats.mismatches) || 0;
    const hot = Number(stats && stats.hotKeyMismatches) || 0;
    return { transientMismatches: transient, mismatches, hotKeyMismatches: hot, rescued: Math.max(0, transient - mismatches - hot) };
  };
  const verdictBySource = {};
  const recheckBySource = {};
  if (gateStats && gateStats.perSource) {
    for (const [source, stats] of Object.entries(gateStats.perSource)) {
      verdictBySource[source] = storage.promotionVerdict(stats, { rowDrift });
      recheckBySource[source] = recheckEfficacy(stats);
    }
  }
  const direct = S.dbModule && typeof S.dbModule.getDirectShadowStats === 'function'
    ? S.dbModule.getDirectShadowStats()
    : null;
  return {
    ok: true,
    ts: new Date().toISOString(),
    active: S._shadowActive,
    config: env ? {
      backend: env.backend,
      sampleRate: env.sampleRate,
      allow: env.allow,
      wildcardRequested: env.wildcardRequested,
      wildcardBlocked: env.wildcardBlocked,
      recheckMs: env.recheckMs,
      parityDetailMode: env.parityDetailMode,
      compareSelf: env.compareSelf,
      divergenceLogRateLimitMs: env.divergenceLogRateLimitMs,
      opsCount: runtime.opsCount,
      allowedCount: runtime.allowedCount,
      pgPoolOptions: env.pgPoolOptions,
      pgTelemetryPoolOptions: env.pgTelemetryPoolOptions,
    } : null,
    backend: {
      stats: backend && backend.stats ? { ...backend.stats } : null,
      executor: backend ? _storageExecutorStats(backend._executor) : null,
    },
    direct,
    pools: {
      handler: pg ? _storagePoolStats(pg.pool) : null,
      telemetry: parity ? _storagePoolStats(parity._pool) : null,
    },
    parity: {
      stats: parityStats,
      verdict: storage.promotionVerdict(gateStats, { rowDrift }),
      verdictBySource,
      recheck: recheckEfficacy(gateStats),
      recheckBySource,
      outboxDepth,
      rowDrift,
      metricsSince: since.toISOString(),
      metrics: S._storageMetricRollup(metrics),
      coverage,
    },
  };
}

function readJsonRequestBody(req, { limitBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    // Collect BYTES, decode ONCE at `end`: `raw += chunk` decodes each chunk separately and turns a
    // multi-byte character split across two `data` events into two U+FFFD (see
    // tests/request-body-utf8-split.test.js).
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        return; // keep draining: a 413 sent with body bytes unread closes with RST and the client sees EPIPE, not the 413
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('request_body_too_large'));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function _bestOfAttemptTitle(source, index, count) {
  const base = String(source?.title || source?.label || 'Coding agent').trim().slice(0, 90);
  return `${base} · attempt ${index}/${count}`;
}

function _bestOfQueuePrompt(sessionId, spec) {
  const clientMessageId = `best-of:${spec.attemptId}`;
  S.queueEngine.createQueue(sessionId, {
    mode: 'auto',
    idleTimeoutMs: 15000,
    items: [{
      title: String(spec.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 88),
      text: spec.prompt,
      clientMessageId,
    }],
  });
  const timer = setTimeout(() => {
    try {
      if (S.sessions.has(sessionId)) S.queueEngine.start(sessionId);
    } catch (error) {
      console.error('[best-of] queue start failed:', error.message);
    }
  }, Number(process.env.CTM_BEST_OF_BOOT_DELAY_MS || 5000));
  if (typeof timer.unref === 'function') timer.unref();
}

async function _launchBestOfAttempt(spec) {
  const source = broadcastAnalysis.findLiveSessionByAnyId(spec.sourceSessionId);
  if (!source) {
    const error = new Error('The source session must be live to launch parallel attempts');
    error.code = 'BEST_OF_SOURCE_NOT_LIVE';
    throw error;
  }
  const agentType = S.detectAgentType(source.cmd || '') || S.normalizeAgentType(source.type || source.agentType || '');
  if (!agentType || agentType === 'shell') {
    const error = new Error('Best-of attempts require a recognized coding-agent session');
    error.code = 'BEST_OF_AGENT_UNSUPPORTED';
    throw error;
  }
  // Decide the launch shape BEFORE any worktree exists, so a
  // refusal (no launch operand, or an unsafe prompt) leaves no orphan worktree and no half session.
  // 'positional' => the prompt is the CLI's own operand, LAST, and no queue is created for the
  // attempt; 'queue' (memda) keeps the `_bestOfQueuePrompt` lane below.
  const launchPlan = S.bestOfLaunchPlan({
    agentType,
    sourceArgs: source.args,
    prompt: spec.prompt,
    approvalHookToken: source._approvalHookToken || '',
  });
  const sessionId = crypto.randomUUID();
  const title = _bestOfAttemptTitle(source, spec.index, spec.count);
  let workspace = null;
  try {
    workspace = await papiCapabilities._prepareCreatedSessionWorkspace(
      { id: sessionId, cwd: source.cwd, title, type: source.type },
      {
        cwd: source.cwd,
        baseRef: spec.baseSha || spec.baseRef,
        worktreeName: `best-of-${String(spec.groupId).replace(/[^a-zA-Z0-9]/g, '').slice(-8)}-${spec.index}`,
        namespace: agentType === 'memda' ? 'memda' : 'claude',
      },
    );
    if (!workspace.created) {
      const error = new Error('A fresh worktree is required for every best-of attempt');
      error.code = 'BEST_OF_WORKTREE_NOT_FRESH';
      throw error;
    }
    const created = await apiResume.handleCreatePrepared(null, {
      id: sessionId,
      title,
      label: title, titleIntent: 'default', // `_bestOfAttemptTitle` is CTM-composed, never a user name
      cmd: source.cmd || agentType,
      args: launchPlan.args,
      cwd: workspace.cwd,
      model_id: source.model_id || source.modelId || '',
      model_provider: source.model_provider || source.modelProvider || '',
      agentType,
      agentMode: source.agentMode,
      agentKind: source.agentKind,
      taskType: source.taskType,
    });
    if (!created || !S.sessions.has(sessionId)) {
      const error = new Error('Best-of coding session failed to start');
      error.code = 'BEST_OF_SESSION_START_FAILED';
      throw error;
    }
    // Only an agent with no launch operand ('queue') needs the queue lane; a 'positional'
    // agent was started working by its own argv.
    if (launchPlan.mode === 'queue') _bestOfQueuePrompt(sessionId, spec);
    wsOutbound.recordSessionDiagnostic(sessionId, 'best-of-attempt-launched', {
      group_id: spec.groupId, attempt_id: spec.attemptId, attempt_index: spec.index,
      source_session_id: source.id, base_sha: spec.baseSha || '',
    });
    return {
      sessionId,
      cwd: workspace.cwd,
      repoRoot: workspace.repoRoot,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      baseSha: spec.baseSha,
      modelId: source.model_id || source.modelId || '',
      agentType,
      title,
    };
  } catch (error) {
    if (S.sessions.has(sessionId)) {
      // The third argument names this pass in the accepted-close record (a failed launch
      // cleaning up after itself, not a user close).
      await phandleKill.handleKillAsync(null, { id: sessionId }, { source: 'best-of-partial-cleanup' }).catch((cleanupError) => {
        console.error('[best-of] failed to stop partial attempt:', cleanupError.message);
      });
    }
    await _waitForBestOfSessionExit(sessionId).catch((cleanupError) => {
      console.error('[best-of] failed while waiting for partial attempt exit:', cleanupError.message);
    });
    if (workspace?.created && workspace.worktreePath) {
      await runCtm._runWorktreeWorkerOp('removeWorktree', {
        cwd: workspace.repoRoot || source.cwd,
        worktreePath: workspace.worktreePath,
        deleteBranch: true,
      }, { timeoutMs: 120_000 }).catch((cleanupError) => {
        console.error('[best-of] failed to remove partial attempt worktree:', cleanupError.message);
      });
    }
    throw error;
  }
}

async function _waitForBestOfSessionExit(sessionId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (S.sessions.has(sessionId) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function _removeBestOfAttempt(attempt) {
  if (attempt.sessionId && S.sessions.has(attempt.sessionId)) {
    // This pass's own static source label (see the partial-cleanup close above).
    await phandleKill.handleKillAsync(null, { id: attempt.sessionId }, { source: 'best-of-stop' });
    await _waitForBestOfSessionExit(attempt.sessionId);
  }
  if (attempt.worktreePath) {
    await runCtm._runWorktreeWorkerOp('removeWorktree', {
      cwd: attempt.repoRoot || attempt.cwd,
      worktreePath: attempt.worktreePath,
      deleteBranch: true,
    }, { timeoutMs: 120_000 });
  }
}

async function _inspectBestOfAttempt(attempt, limits) {
  const comparison = await runCtm._runWorktreeWorkerOp('bestOfDiff', {
    cwd: attempt.worktreePath || attempt.cwd,
    ref: limits.baseSha || limits.baseRef || 'HEAD',
  }, { timeoutMs: 60_000 });
  const live = attempt.sessionId ? broadcastAnalysis.findLiveSessionByAnyId(attempt.sessionId) : null;
  const runtime = S.classifyBestOfAttemptRuntime({
    live: !!live,
    hasOpenTurn: live ? markServer._sessionHasOpenTurn(live) : false,
    // A prompt-operand launch has no queue lane, so the first turn is the only proof the agent started.
    // Memda tabs keep their queue lane (undefined == never observed, so their behaviour is unchanged).
    everTurn: live && live.type !== 'memda' ? !!live._activeTurnStartedAt : undefined,
    queue: attempt.sessionId ? S.queueEngine.getState(attempt.sessionId) : null,
  });
  return { ...runtime, diff: comparison?.diff || '', files: comparison?.files || [] };
}

function _bestOfApiError(res, error) {
  const status = Number(error?.statusCode) || (/not found/i.test(error?.message || '') ? 404 : 500);
  return sendJsonResponse(res, status, {
    ok: false,
    error: error?.message || 'Best-of request failed',
    code: error?.code || 'BEST_OF_FAILED',
    details: error?.details || undefined,
  });
}

async function apiBestOfLaunch(req, res, sourceSessionId) {
  try {
    const source = broadcastAnalysis.findLiveSessionByAnyId(sourceSessionId);
    if (!source) return sendJsonResponse(res, 404, { ok: false, error: 'Source session not found', code: 'BEST_OF_SOURCE_NOT_FOUND' });
    const body = await readJsonRequestBody(req, { limitBytes: 160 * 1024 });
    const validated = S.validateBestOfLaunch({
      sourceSessionId: source.id,
      prompt: body.prompt,
      count: body.count,
      baseRef: body.base_ref || body.baseRef || 'HEAD',
      requestId: body.request_id || body.requestId || '',
    });
    const resolved = await runCtm._runWorktreeWorkerOp('resolveRef', {
      cwd: source.cwd,
      ref: validated.baseRef,
    }, { timeoutMs: 60_000 });
    if (!resolved?.sha) return sendJsonResponse(res, 400, { ok: false, error: 'Git base ref could not be resolved', code: 'BEST_OF_BASE_INVALID' });
    const group = await S.bestOfAttempts.launch({
      sourceSessionId: source.id,
      prompt: validated.prompt,
      count: validated.count,
      baseRef: validated.baseRef,
      baseSha: resolved.sha,
      requestId: validated.requestId,
    });
    return sendJsonResponse(res, 201, { ok: true, group });
  } catch (error) {
    return _bestOfApiError(res, error);
  }
}

async function apiBestOfList(_req, res, sourceSessionId) {
  try {
    const source = broadcastAnalysis.findLiveSessionByAnyId(sourceSessionId);
    const groups = await S.bestOfAttempts.list({ sourceSessionId: source?.id || sourceSessionId });
    return sendJsonResponse(res, 200, { ok: true, groups });
  } catch (error) {
    return _bestOfApiError(res, error);
  }
}

async function apiBestOfGroup(req, res, groupId, action) {
  try {
    let group;
    if (!action && req.method === 'GET') group = await S.bestOfAttempts.get(groupId);
    else if (action === 'refresh' && req.method === 'POST') group = await S.bestOfAttempts.refresh(groupId);
    else if (action === 'pick' && req.method === 'POST') {
      const body = await readJsonRequestBody(req, { limitBytes: 16 * 1024 });
      group = await S.bestOfAttempts.pick(groupId, body.attempt_id || body.attemptId);
    } else return sendJsonResponse(res, 405, { ok: false, error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
    const selected = group.attempts.find(attempt => attempt.id === group.selectedAttemptId) || null;
    return sendJsonResponse(res, 200, { ok: true, group, selectedSessionId: selected?.sessionId || '' });
  } catch (error) {
    return _bestOfApiError(res, error);
  }
}

async function handleMemdaOrphansApi(_req, res) {
  const json = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  try {
    const query = new URLSearchParams();
    for (const session of S.sessions.values()) {
      if (session?.type !== 'memda') continue;
      const conversationId = session.chatSessionId || session.agentSessionId;
      if (conversationId) query.append('live_session_id', String(conversationId));
    }
    const suffix = query.size ? `?${query.toString()}` : '';
    const upstream = await S.memdaClient.requestJson(`/api/memda/conversations/orphans${suffix}`);
    return json(upstream.status || 502, upstream.json || { error: 'Memda orphan diagnostics unavailable' });
  } catch (error) {
    return json(500, { error: error.message || 'Memda orphan diagnostics failed' });
  }
}

async function handleMemdaConversationForkApi(req, res, conversationSessionId) {
  const json = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  let workspace = null;
  let childConversationId = '';
  let completed = false;
  let sourceSession = null;
  try {
    const body = await readJsonRequestBody(req, { limitBytes: 64 * 1024 });
    const forkMode = body.fork_mode || 'conversation_only';
    if (!['conversation_only', 'snapshot', 'worktree'].includes(forkMode)) {
      return json(400, { error: `Unsupported fork mode ${forkMode}`, code: 'unsupported_fork_mode' });
    }
    const sourceMessageId = String(body.source_message_id || '').trim();
    if (!sourceMessageId) return json(400, { error: 'source_message_id is required' });
    const source = Array.from(S.sessions.values()).find((session) => session?.type === 'memda'
      && String(session.chatSessionId || session.agentSessionId || '') === String(conversationSessionId));
    sourceSession = source || null;
    if (!source) {
      return json(409, {
        error: 'The source Memda session must be live before it can be branched',
        code: 'source_session_not_live',
      });
    }
    const history = await resolveMemda._loadMemdaHistoryOffThread(source.jsonlPath);
    if (!Array.isArray(history)) {
      return json(503, { error: 'The source transcript is temporarily unavailable', code: 'source_transcript_unavailable' });
    }
    const replacementPrompt = body.replacement_prompt == null ? null : String(body.replacement_prompt);
    const replacementSourceMessageId = replacementPrompt == null
      ? ''
      : String(body.replacement_source_message_id || crypto.randomUUID());
    const projectedSeedMessages = S.projectMemdaForkSeedMessages(history, { sourceMessageId });
    const seedMessages = S.seedEditedForkPrompt(projectedSeedMessages, {
      sourceMessageId,
      replacementPrompt,
      replacementSourceMessageId,
    })
      .filter((message) => message && (message.role === 'user' || message.role === 'assistant'));
    const boundary = projectedSeedMessages.find((message) => String(message.uuid || '') === sourceMessageId);
    if (!boundary || boundary.role !== 'user') {
      return json(404, { error: 'The selected prompt was not found on the active transcript path' });
    }
    const childCtmSessionId = crypto.randomUUID();
    const title = body.title || `${source.title || source.label || 'Memda'} branch`;
    let childCwd = source.cwd;
    if (forkMode !== 'conversation_only') {
      const boundaryMessage = [...seedMessages].reverse().find((message) => message.role === 'assistant' && message.uuid);
      const boundaryMessageId = String(boundaryMessage?.uuid || sourceMessageId);
      const candidateSessionIds = Array.from(new Set([
        conversationSessionId, source.id, source.agentSessionId, source.chatSessionId,
      ].map((value) => String(value || '').trim()).filter(Boolean)));
      let snapshotBoundary = null;
      for (const sessionId of candidateSessionIds) {
        const listed = await S.memdaClient.requestJson(`/api/memda/coding/boundaries?session_id=${encodeURIComponent(sessionId)}`);
        const boundaries = listed.json?.boundaries || listed.json?.data || [];
        snapshotBoundary = (Array.isArray(boundaries) ? boundaries : [])
          .find((entry) => String(entry.messageId || '') === boundaryMessageId && entry.worktree?.commit);
        if (snapshotBoundary) break;
      }
      if (!snapshotBoundary) {
        return json(409, { error: 'No workspace snapshot exists at the selected turn', code: 'workspace_snapshot_unavailable' });
      }
      const materializer = require('../../lib/memda-snapshot-materializer');
      if (forkMode === 'snapshot') {
        const targetPath = materializer.snapshotForkPath(childCtmSessionId);
        // Register ownership before extraction so the finally block also removes a partially
        // created directory when archive creation or extraction fails.
        workspace = { mode: forkMode, cwd: targetPath, created: true };
        await materializer.materializeBoundarySnapshot({ boundary: snapshotBoundary, targetPath });
      } else {
        workspace = await papiCapabilities._prepareCreatedSessionWorkspace(
          { id: childCtmSessionId, cwd: source.cwd, title },
          { cwd: source.cwd, worktreeName: `memda-fork-${childCtmSessionId.slice(0, 8)}`, namespace: 'memda' },
        );
        if (!workspace.created) {
          const error = new Error('A fresh worktree is required for a workspace fork');
          error.code = 'workspace_materialization_failed';
          throw error;
        }
        await materializer.materializeBoundarySnapshot({
          boundary: snapshotBoundary, targetPath: workspace.cwd, preserveGit: true,
        });
      }
      childCwd = workspace.cwd;
    }
    const upstream = await S.memdaClient.requestJson(
      `/api/memda/conversations/${encodeURIComponent(conversationSessionId)}/fork`,
      {
        method: 'POST',
        body: {
          source_message_id: sourceMessageId,
          replacement_prompt: replacementPrompt == null ? undefined : replacementPrompt,
          replacement_source_message_id: replacementSourceMessageId || undefined,
          fork_mode: forkMode,
          materializer: 'ctm',
          title,
          worktree_path: forkMode === 'worktree' ? childCwd : undefined,
        },
      },
    );
    const childConversation = upstream.json?.data;
    if (upstream.status < 200 || upstream.status >= 300 || !childConversation?.id) {
      return json(upstream.status || 502, upstream.json || { error: 'Memda could not create the child conversation' });
    }
    childConversationId = childConversation.id;

    const childTitle = childConversation.title || title;
    await apiResume.handleCreatePrepared(null, {
      id: childCtmSessionId,
      cmd: 'memda',
      agentType: 'memda',
      chatSessionId: childConversation.id,
      cwd: childCwd,
      title: childTitle,
      model_id: source.model_id || '',
      model_provider: source.model_provider || '',
      agentMode: source.agentMode,
      agentKind: source.agentKind,
      taskType: source.taskType,
      seedMessages,
    });
    if (!S.sessions.has(childCtmSessionId)) {
      throw new Error('The child conversation was created but its live session could not be materialized');
    }
    completed = true;
    return json(201, {
      data: {
        ...childConversation,
        ctmSessionId: childCtmSessionId,
        chatSessionId: childConversation.id,
        cwd: childCwd,
        title: childTitle,
        replacementSourceMessageId: replacementSourceMessageId || undefined,
      },
    });
  } catch (error) {
    return json(/JSON|body|source_message_id/.test(error.message || '') ? 400 : 500, {
      error: error.message || 'Memda session fork failed',
      code: error.code,
    });
  } finally {
    if (!completed && childConversationId) {
      await S.memdaClient.requestJson(`/api/memda/conversations/${encodeURIComponent(childConversationId)}/discard`, {
        method: 'POST', body: { materializer: 'ctm' },
      }).catch(() => {});
    }
    if (!completed && workspace?.created) {
      if (workspace.mode === 'snapshot') {
        await fs.promises.rm(workspace.cwd, { recursive: true, force: true }).catch(() => {});
      } else if (workspace.worktreePath) {
        await runCtm._runWorktreeWorkerOp('removeWorktree', {
          cwd: workspace.repoRoot || sourceSession?.cwd,
          worktreePath: workspace.worktreePath,
          deleteBranch: true,
        }, { timeoutMs: 120_000 }).catch(() => {});
      }
    }
  }
}
function _getPromptPurgeRuntime() {
  if (S._promptPurgeRuntime) return S._promptPurgeRuntime;
  const { createPromptPurgeRuntime } = require('../../lib/prompt-purge-runtime');
  S._promptPurgeRuntime = createPromptPurgeRuntime({
    env: process.env,
    dbWorker: runCtm._runCtmDbWorkerOp,
    memdaRequest: (requestPath, options) => getMemda.requestMemdaJsonWithTimeout(requestPath, options, 15000),
    listSessions: () => S.sessions.values(),
    ctmStorage: require('../../lib/env-flags').strFlag('CTM_DB_BACKEND', 'sqlite'),
    memdaStorage: process.env.MEMDA_DB_BACKEND || 'sqlite',
    backupStatus: S.dbModule.getHostedBackupStatus?.() || {},
    broadcast: async ({ sessionIds, generations }) => {
      for (const sessionId of sessionIds || []) {
        const session = S.sessions.get(sessionId);
        if (!session) continue;
        terminalTail.broadcastToSession(sessionId, session, {
          type: 'conversation-content-generation',
          sessionId,
          contentGeneration: Number(generations?.[sessionId] || 0),
          reason: 'prompt-purged',
        });
      }
      heartbeatToken.broadcastSessionList(true, { reason: 'prompt-purged' });
    },
  });
  return S._promptPurgeRuntime;
}

function _schedulePromptPurgeRecovery(delayMs = 5_000) {
  if (S._promptPurgeRecoveryTimer) return;
  S._promptPurgeRecoveryTimer = setTimeout(async () => {
    S._promptPurgeRecoveryTimer = null;
    let retrySoon = false;
    try {
      const results = await _getPromptPurgeRuntime().resumePending();
      const blocked = results.filter((result) => result.complete !== true);
      if (results.length) {
        console.log(`[prompt-purge] recovery jobs=${results.length} complete=${results.length - blocked.length} blocked=${blocked.length}`);
      }
      if (blocked.length) {
        retrySoon = true;
        console.warn(`[prompt-purge] recovery deferred codes=${Array.from(new Set(blocked.map((result) => result.error))).join(',')}`);
      }
    } catch (error) {
      retrySoon = true;
      console.warn(`[prompt-purge] recovery scan deferred code=${error?.code || 'purge_recovery_failed'}`);
    }
    _schedulePromptPurgeRecovery(retrySoon ? 15_000 : 60_000);
  }, Math.max(0, Number(delayMs) || 0));
  S._promptPurgeRecoveryTimer.unref?.();
}

async function handleMemdaPromptPurgePreflightApi(req, res, conversationSessionId, sourceMessageId) {
  const { handlePromptPurgePreflight } = require('../../lib/prompt-purge-http');
  return handlePromptPurgePreflight(req, res, _getPromptPurgeRuntime(), {
    conversationSessionId,
    sourceMessageId,
  });
}

async function handleMemdaPromptPurgeReadinessApi(req, res, conversationSessionId, sourceMessageId) {
  const { handlePromptPurgeReadiness } = require('../../lib/prompt-purge-http');
  return handlePromptPurgeReadiness(req, res, _getPromptPurgeRuntime(), {
    conversationSessionId,
    sourceMessageId,
  });
}

async function handleMemdaPromptPurgeDeleteApi(req, res, conversationSessionId, sourceMessageId) {
  const { handlePromptPurgeDelete } = require('../../lib/prompt-purge-http');
  return handlePromptPurgeDelete(req, res, _getPromptPurgeRuntime(), {
    conversationSessionId,
    sourceMessageId,
  });
}

async function handleLegacyPromptPurgeMigrationApi(req, res, operation) {
  const handlers = require('../../lib/prompt-purge-http');
  if (operation === 'status') {
    return handlers.handleLegacyPurgeMigrationStatus(req, res, _getPromptPurgeRuntime());
  }
  if (operation === 'preflight') {
    return handlers.handleLegacyPurgeMigrationPreflight(req, res, _getPromptPurgeRuntime());
  }
  return handlers.handleLegacyPurgeMigrationExecute(req, res, _getPromptPurgeRuntime());
}

function handleObsoleteMemdaPromptDeleteApi(_req, res) {
  return sendJsonResponse(res, 410, {
    error: 'prompt_delete_contract_replaced',
    code: 'prompt_delete_contract_replaced',
    replacement: 'Delete prompt',
  });
}
exports._codexComposerBulkInputData = _codexComposerBulkInputData;
exports._updateCodexComposerInputState = _updateCodexComposerInputState;
exports.resolveAgentCliCommand = resolveAgentCliCommand;
exports.handleAvailableAgentsApi = handleAvailableAgentsApi;
exports.handleAvailableAgentsEnabledApi = handleAvailableAgentsEnabledApi;
exports.handleAgentVersionsApi = handleAgentVersionsApi;
exports.sendJsonResponse = sendJsonResponse;
exports._storagePoolStats = _storagePoolStats;
exports._storageExecutorStats = _storageExecutorStats;
exports._defaultMemdaBrainPath = _defaultMemdaBrainPath;
exports._sqliteCount = _sqliteCount;
exports._storageRowDrift = _storageRowDrift;
exports.getStorageShadowStatsPayload = getStorageShadowStatsPayload;
exports.readJsonRequestBody = readJsonRequestBody;
exports._bestOfAttemptTitle = _bestOfAttemptTitle;
exports._bestOfQueuePrompt = _bestOfQueuePrompt;
exports._launchBestOfAttempt = _launchBestOfAttempt;
exports._waitForBestOfSessionExit = _waitForBestOfSessionExit;
exports._removeBestOfAttempt = _removeBestOfAttempt;
exports._inspectBestOfAttempt = _inspectBestOfAttempt;
exports._bestOfApiError = _bestOfApiError;
exports.apiBestOfLaunch = apiBestOfLaunch;
exports.apiBestOfList = apiBestOfList;
exports.apiBestOfGroup = apiBestOfGroup;
exports.handleMemdaOrphansApi = handleMemdaOrphansApi;
exports.handleMemdaConversationForkApi = handleMemdaConversationForkApi;
exports._getPromptPurgeRuntime = _getPromptPurgeRuntime;
exports._schedulePromptPurgeRecovery = _schedulePromptPurgeRecovery;
exports.handleMemdaPromptPurgePreflightApi = handleMemdaPromptPurgePreflightApi;
exports.handleMemdaPromptPurgeReadinessApi = handleMemdaPromptPurgeReadinessApi;
exports.handleMemdaPromptPurgeDeleteApi = handleMemdaPromptPurgeDeleteApi;
exports.handleLegacyPromptPurgeMigrationApi = handleLegacyPromptPurgeMigrationApi;
exports.handleObsoleteMemdaPromptDeleteApi = handleObsoleteMemdaPromptDeleteApi;
