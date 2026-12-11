'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const { performance } = require('node:perf_hooks');
const { intFlag } = require('../lib/env-flags');
const { encodeIpcResult } = require('../lib/ipc-result-codec');
const { installParentDeathWatch } = require('../lib/parent-death');
const { BRAIN_READ_CALL_WHITELIST } = require('../lib/brain-read-op-risk-table');

let brain = null;
let ready = false;
let closing = false;
let active = null;
let enqueued = 0;
let completed = 0;
let failed = 0;
let rejected = 0;
let queueBytes = 0;
const queue = [];
let memoryInventory = null;
let memoryInventoryAt = 0;
const slot = Number(process.env.MEMDA_BRAIN_READ_SLOT || 0);
const latencyClass = process.env.MEMDA_BRAIN_READ_CLASS || (slot === 0 ? 'interactive' : 'bulk');
// Parsed through lib/env-flags.js (the one truthiness/number seam) instead of a
// raw process.env read. `intFlag(name, 0)` returns its `0` fallback for unset,
// '' and non-numeric input, so the `|| 1024 * 1024` below still resolves to
// 1 MiB in every one of those cases exactly as `Number(raw) || 1024 * 1024` did,
// and anything below 1024 still clamps up.
const maxResultBytes = Math.max(1024, intFlag('MEMDA_BRAIN_READ_WORKER_MAX_RESULT_BYTES', 0) || 1024 * 1024);
const BRAIN_READ_CALLS = new Set(BRAIN_READ_CALL_WHITELIST);
// `listBriefingItems` and `listTasks` left this set with
// their brain ops (migration 97 dropped both tables); the meta-view callers that
// remain are unchanged.
const BASIC_VIEW_CALLS = new Set([
  'getBenchmarkResults',
  'getShadowResults',
  'listExchanges',
  'listSkillExecutions',
]);

function _brainReadCall(payload = {}) {
  const method = String(payload.method || '');
  if (!BRAIN_READ_CALLS.has(method) || typeof brain[method] !== 'function') {
    const error = new Error(`Brain read method not whitelisted: ${method}`);
    error.code = 'MEMDA_BRAIN_READ_FORBIDDEN';
    throw error;
  }
  const args = Array.isArray(payload.args) ? payload.args.slice() : [];
  if (BASIC_VIEW_CALLS.has(method)) {
    args[0] = { ...(args[0] || {}), view: 'meta' };
  }
  return brain[method](...args) ?? null;
}

function _serializeError(err) {
  return {
    message: err && err.message ? err.message : String(err || 'unknown error'),
    code: err && err.code ? err.code : undefined,
    retryAfterMs: err && err.retryAfterMs ? err.retryAfterMs : undefined,
    op: err && err.op ? err.op : undefined,
    resultBytes: Number.isFinite(err?.resultBytes) ? err.resultBytes : undefined,
    maxResultBytes: Number.isFinite(err?.maxResultBytes) ? err.maxResultBytes : undefined,
  };
}

function _jsonBytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function _send(message) {
  if (!process.connected) return;
  try { process.send(message); } catch { /* expected: IPC channel can close between the connected check and the send call; there is no other channel left to report the failure on */ }
}

function _status() {
  const memory = process.memoryUsage();
  if (!memoryInventory || Date.now() - memoryInventoryAt >= 30_000) {
    try { memoryInventory = require('../lib/memory-inventory').snapshot(); } catch { /* expected: memory-inventory.snapshot() walks optional runtime probes that can throw; memoryInventory keeps its previous value (null before the first success) and _status() reports that verbatim — it is diagnostics only and never gates a query */ }
    memoryInventoryAt = Date.now();
  }
  return {
    ready,
    active: active?.op || null,
    activeRequestId: active ? active.requestId : null,
    running: !!active,
    pending: queue.length,
    queueBytes,
    enqueued,
    completed,
    failed,
    rejected,
    slot,
    latencyClass,
    pid: process.pid,
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    externalBytes: memory.external,
    memoryInventory,
    dbConnectionOpen: ready && !!brain,
  };
}

function _postStatus() {
  _send({ type: 'status', status: _status() });
}

function _ensureReady() {
  if (!ready || !brain) {
    const error = new Error('Brain query service is not ready');
    error.code = 'MEMDA_QUERY_SERVICE_UNAVAILABLE';
    throw error;
  }
}

function _apiStatusSnapshot() {
  const db = brain.getDb();
  const count = (table, where = '') => db.prepare(`SELECT count(*) AS c FROM ${table}${where}`).get()?.c || 0;
  const kv = (key) => db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key)?.value || null;
  const ownerRow = db.prepare('SELECT value FROM owner WHERE key = ?').get('name');
  const checkpoints = {};
  try {
    for (const row of db.prepare('SELECT loop_name, last_run_at, updated_at FROM loop_checkpoints').all()) {
      checkpoints[row.loop_name] = { last_run_at: row.last_run_at, updated_at: row.updated_at };
    }
  } catch { /* expected: the loop_checkpoints table is absent on brain DBs created before the loop-checkpoint migration, so prepare() throws SQLITE_ERROR "no such table"; the caller receives an empty `checkpoints` map, which is exactly what "no loop has checkpointed" means */ }
  const configuredProvider = kv('memda_provider');
  const configuredModel = kv('memda_model');
  const authMethods = {
    anthropic: brain.getProviderAuthMethod?.('anthropic') || null,
    openai: brain.getProviderAuthMethod?.('openai') || null,
  };
  const projection = require('../http/runtime-status-projection').projectRuntimeStatus({
    brain,
    configuredProvider,
    configuredModel,
    authMethods,
  });
  return {
    owner: ownerRow?.value || null,
    stats: {
      memory_count: count('memories'),
      knowledge_count: count('knowledge'),
      people_count: count('people'),
      pattern_count: count('patterns'),
      pending_question_count: count('pending_questions', " WHERE status = 'pending'"),
    },
    checkpoints,
    mempalace: {
      entity_count: count('entities'),
      indexed_memories: count('memory_index'),
    },
    activity_unread: count('activity_log', ' WHERE read = 0'),
    brain_identity: brain.getBrainIdentityState?.() || null,
    responder: brain.getResponderMode?.() || null,
    source_sync_ledger: brain.getSourceSyncLedger?.() || [],
    configured_provider: configuredProvider,
    configured_model: configuredModel,
    provider: {
      has_encrypted_key: !!db.prepare(
        'SELECT 1 FROM model_providers WHERE type = ? AND enabled = 1 AND api_key_encrypted IS NOT NULL LIMIT 1',
      ).get(configuredProvider || 'anthropic'),
      auth_methods: authMethods,
    },
    ...projection,
  };
}

function _runOp(op, payload = {}) {
  _ensureReady();
  switch (op) {
    case 'getBrainStats': return brain.getBrainStats();
    case 'getApiStatusSnapshot': return _apiStatusSnapshot();
    case 'listMemories': return brain.listMemories(payload || {});
    case 'listChatMessages': return brain.listChatMessages(payload || {});
    case 'listSessions': return brain.listSessions(payload || {});
    case 'listRuntimeEvents': return brain.listRuntimeEvents(payload || {});
    case 'searchMemories': return brain.searchMemories(payload || {});
    case 'apiRead': return require('../lib/api-read-operations').runApiReadOperation(
      brain.getDb(),
      String(payload.operation || ''),
      payload.payload || {},
      brain,
      { modelAdminRequest: require('../http/model-admin-isolated').runModelAdminRequest },
    );
    case 'brainCall': return _brainReadCall(payload);
    case 'memory.applyPressure': {
      const result = require('../lib/memory-inventory').applyPressure(payload.reason || 'rss-hard');
      memoryInventory = result;
      memoryInventoryAt = Date.now();
      return result;
    }
    case '__testLargeResult':
      if (process.env.MEMDA_QUERY_TEST_OPS !== '1') break;
      return { value: 'x'.repeat(Math.max(0, Math.min(64 * 1024 * 1024, Number(payload.bytes) || 0))) };
    default:
      break;
  }
  const err = new Error(`Unsupported Brain query service op: ${op}`);
  err.code = 'MEMDA_BRAIN_READ_UNSUPPORTED_OP';
  throw err;
}

function _respond(task, result, startedAt) {
  const encoded = encodeIpcResult(result, {
    maxBytes: maxResultBytes,
    metrics: {
      requestBytes: task.requestBytes,
      handlerMs: performance.now() - startedAt,
      queueMs: Math.max(0, Date.now() - task.enqueuedAt),
    },
  });
  if (encoded.overLimit) {
    rejected += 1;
    const error = new Error(`Brain query result exceeds ${maxResultBytes} bytes`);
    error.code = 'MEMDA_QUERY_RESULT_TOO_LARGE';
    error.op = task.op === 'brainCall'
      ? String(task.payload?.method || task.op)
      : (task.op === 'apiRead' ? String(task.payload?.operation || task.op) : task.op);
    error.resultBytes = encoded.metrics.resultBytes;
    error.maxResultBytes = maxResultBytes;
    _send({
      type: 'response',
      requestId: task.requestId,
      error: _serializeError(error),
      metrics: encoded.metrics,
    });
    return;
  }
  completed += 1;
  _send({
    type: 'response',
    requestId: task.requestId,
    encodedResult: encoded.encodedResult,
    metrics: encoded.metrics,
  });
}

function _pump() {
  if (active || closing) return;
  const task = queue.shift();
  if (!task) {
    _postStatus();
    return;
  }
  queueBytes = Math.max(0, queueBytes - task.requestBytes);
  active = task;
  _postStatus();
  const startedAt = performance.now();
  Promise.resolve()
    .then(() => {
      if (task.deadlineAt && Date.now() >= task.deadlineAt) {
        const error = new Error(`Brain query deadline expired before execution: ${task.op}`);
        error.code = 'MEMDA_QUERY_TIMEOUT';
        error.retryAfterMs = 500;
        throw error;
      }
      return _runOp(task.op, task.payload);
    })
    .then((result) => _respond(task, result, startedAt), (err) => {
      failed += 1;
      _send({
        type: 'response',
        requestId: task.requestId,
        error: _serializeError(err),
        metrics: { requestBytes: task.requestBytes, resultBytes: 0, handlerMs: performance.now() - startedAt },
      });
    })
    .finally(() => {
      active = null;
      _pump();
    });
}

function _enqueue(msg) {
  enqueued += 1;
  const requestBytes = Math.max(0, Number(msg.requestBytes) || _jsonBytes({ op: msg.op, payload: msg.payload }));
  queueBytes += requestBytes;
  queue.push({
    requestId: msg.requestId,
    op: msg.op,
    payload: msg.payload || {},
    deadlineAt: Number(msg.deadlineAt) || 0,
    enqueuedAt: Date.now(),
    requestBytes,
  });
  _pump();
}

function _close() {
  closing = true;
  parentDeathWatch.stop();
  queue.length = 0;
  queueBytes = 0;
  try { brain?.closeDb?.(true); } catch { /* expected: closeDb throws when the readonly handle was never opened (boot failed) or is already closed; _close() must still send 'closed' so the parent stops waiting, and process exit releases the fd regardless */ }
  ready = false;
  _send({ type: 'closed' });
  setImmediate(() => {
    try { process.disconnect(); } catch { /* expected: process.disconnect() throws ERR_IPC_DISCONNECTED if the parent already dropped the channel after receiving 'closed' — that is the state we are asking for */ }
  });
}

function _boot() {
  try {
    const dbPath = process.env.MEMDA_BRAIN_READ_DB_PATH;
    if (!dbPath) throw new Error('Brain query service requires MEMDA_BRAIN_READ_DB_PATH');
    brain = require('../brain');
    brain.initReadonlyDb(dbPath);
    ready = true;
    _send({ type: 'ready', status: _status() });
  } catch (err) {
    _send({ type: 'fatal', ..._serializeError(err) });
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'request') {
    _enqueue(msg);
    return;
  }
  if (msg.type === 'status') {
    _postStatus();
    return;
  }
  if (msg.type === 'close') {
    if (active) {
      const interval = setInterval(() => {
        if (active) return;
        clearInterval(interval);
        _close();
      }, 10);
      interval.unref?.();
    } else {
      _close();
    }
  }
});

// Parent-death backstop: this worker holds a readonly sqlite handle on the
// live brain DB. If the daemon is hard-killed without sending 'close', don't
// leave that handle open indefinitely.
const parentDeathWatch = installParentDeathWatch({
  label: 'brain-read-worker',
  onShutdown: () => { try { brain?.closeDb?.(true); } catch { /* expected: parent-death backstop — closeDb throws if the readonly handle never opened or is already closed; the daemon that would receive a report is the process that just died, and the exit below drops the handle anyway */ } },
});

_boot();
