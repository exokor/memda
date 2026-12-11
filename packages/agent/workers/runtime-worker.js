'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();
// This process executes plugin tools too (`_executePluginTool`), but loads neither
// plugin-jobs.js nor plugin-search-fanout.js, so without this the plugin-host remote caller is
// uninstalled here and every `api.remote.call` would answer `remote_unavailable`.
require('../lib/plugin-remote').install();

const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const parentBrainOwner = require('../lib/parent-brain-owner-client');
const { encodeIpcResult } = require('../lib/ipc-result-codec');
const errorSink = require('../lib/error-sink');
const { installParentDeathWatch } = require('../lib/parent-death');
const { RuntimeExecutionQueue, bytesOf } = require('../lib/runtime-execution-queue');
const runtimeData = workerData || (() => {
  try { return JSON.parse(process.env.MEMDA_RUNTIME_WORKER_DATA || '{}'); }
  catch { return {}; }
})();
const transport = parentPort || {
  postMessage(message) { if (process.send) process.send(message); },
  on(event, handler) { if (event === 'message') process.on('message', handler); },
  close() { try { process.disconnect(); } catch { /* expected: process.disconnect() throws ERR_IPC_DISCONNECTED when the parent already tore the channel down; the channel we would report on is the one that is gone, and the worker exits either way */ } },
};
let ready = false;
let closing = false;
let enqueued = 0;
let completed = 0;
let failed = 0;
let closePromise = null;
const maxResultBytes = Math.max(1024, Number(runtimeData?.maxResultBytes) || 1024 * 1024);
const maxConcurrent = runtimeData?.role === 'memda-runtime-process' ? 2 : 1;
const queue = new RuntimeExecutionQueue({
  maxPending: _positiveInteger(runtimeData?.maxPending, 8), maxBytes: _positiveInteger(runtimeData?.maxQueuedBytes, 1024 * 1024),
  maxMessageBytes: _positiveInteger(runtimeData?.maxRequestBytes, 256 * 1024), maxActive: maxConcurrent, maxControl: runtimeData?.role === 'memda-runtime-process' ? 1 : 0,
  run: _executeTask, onReject: _rejectTask, onError: _failTask, onResult: _completeTask, onCallbackError: (error) => errorSink.report('runtime-worker', 'execution-queue-callback', error),
});
let memoryInventory = null;
let memoryInventoryAt = 0;
let permissionAuthority = null;
let runtimeUsageDelivery = null;
// Parent-death backstop: only wired for the forked (child_process) transport
// — `runtime-worker.js` also runs as a worker_threads Worker in some pools,
// which dies with its owning process automatically and has no
// `process.send` IPC channel for the poll to key off anyway.
const parentDeathWatch = !parentPort
  ? installParentDeathWatch({
    label: `runtime-worker:${runtimeData?.role || 'default'}`,
    onShutdown: () => {
      if (runtimeData?.role !== 'memda-tool-process') {
        try { require('../brain').closeDb?.(true); } catch { /* expected: parent-death backstop — require('../brain') or closeDb can throw when the brain was never opened or is already closed; the parent is gone so there is nobody to report to, and the process exits immediately after, which releases the fd regardless */ }
      }
    },
  })
  : { installed: false, stop() {} };

function _priorityValue(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function _positiveInteger(value, fallback) { const number = Number(value); return Number.isSafeInteger(number) && number > 0 ? number : fallback; }

function _serializeError(err) {
  const out = { message: err && err.message ? err.message : String(err || 'unknown error'), code: err && err.code ? err.code : undefined, stack: err && err.stack ? String(err.stack) : undefined };
  for (const key of ['askReason', 'command_head', 'approval_options', 'needs_attention']) {
    if (err && err[key] !== undefined) out[key] = err[key];
  }
  return out;
}

function _status() {
  const heap = process.memoryUsage();
  const executionQueue = queue.status();
  let dbConnectionOpen = false;
  const probeErrors = {};
  try {
    dbConnectionOpen = require('../brain').isDbOpen?.() === true;
  } catch (error) {
    probeErrors.db_connection_open = {
      code: String(error?.code || 'MEMDA_RUNTIME_STATUS_PROBE_FAILED').slice(0, 80),
      message: String(error?.message || error).slice(0, 160),
    };
    errorSink.report('runtime-worker', 'db-connection-open-probe', error);
  }
  if (!memoryInventory || Date.now() - memoryInventoryAt >= 30_000) {
    try { memoryInventory = require('../lib/memory-inventory').snapshot(); }
    catch (error) { errorSink.report('runtime-worker', 'memory-inventory-snapshot', error); }
    memoryInventoryAt = Date.now();
  }
  return {
    ready,
    active: executionQueue.active > 0,
    activeCount: executionQueue.active,
    running: executionQueue.active > 0,
    pending: executionQueue.pending,
    pendingByLane: executionQueue.pendingByLane,
    executionQueue,
    enqueued,
    completed,
    failed,
    slot: runtimeData?.slot || 0,
    role: runtimeData?.role || 'memda-runtime-worker',
    heap,
    rssBytes: heap.rss,
    memoryInventory,
    dbConnectionOpen,
    probe_errors: probeErrors,
    permissionAuthority: permissionAuthority ? {
      kid: permissionAuthority.kid,
      authorityEpoch: permissionAuthority.authorityEpoch,
    } : null,
  };
}

function _postStatus() {
  _postMessage({ type: 'status', status: _status() }, 'status-post');
}

function _postMessage(message, operation) {
  try {
    transport.postMessage(message);
    return true;
  } catch (error) {
    // The parent can close its transport while the helper releases an accepted task.
    errorSink.report('runtime-worker', operation, error);
  }
  return false;
}

function _ensureReady() {
  if (!ready) throw new Error('Memda runtime worker is not ready');
}

async function _runOp(op, payload = {}, task = {}) {
  _ensureReady();
  switch (op) {
    case 'scheduler.runJob':
      if (runtimeData?.testOps === true && payload.jobName === '__testSchedulerJob') { if (payload.blockMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10000, +payload.blockMs)); return { pid: process.pid, pool: String(payload.schedulerPool || '') }; } // test-only: blockMs stalls the event loop
      return await require('../lib/scheduler-worker-jobs').runSchedulerJob(payload.jobName, payload);
    case 'mcp.executeTool':
      return await require('../mcp-server').executeTool(payload.name, payload.args || {}, require('../lib/runtime-execution-context').current() || {});
    case 'mcp.lookupMemdaContext':
      return await require('../mcp-server').lookupMemdaContext(payload.args || {});
    // A MEASURED delegate-prefs
    // GET is network-bound (its rule resolves against CTM's route listing), so it runs off the brain read
    // pool through this process's OWN brain (http/model-admin-isolated.js), never a second resolver; the
    // two network-bound POSTs keep their narrower remote handler.
    case 'modelAdmin.remoteRequest': {
      const remote = require('../http/model-admin-remote');
      return remote.isRemoteModelAdminRequest(payload?.method, new URL(String(payload?.path || '/'), 'http://localhost').pathname)
        ? await remote.runModelAdminRemoteRequest(payload) : await require('../http/model-admin-isolated').runModelAdminRequest(payload);
    }
    // POST /api/memda/jobs/:id/run executes out of
    // band (trigger 'run_now') through the same runner, but NOT from inside the
    // `jobs` scheduler tick — the scheduler tick must not be blocked behind an
    // interactive run.
    case 'jobs.runNow': {
      const run = await require('../jobs/job-runner').runJobNow(String(payload.jobId || ''), {
        runId: payload.runId ? String(payload.runId) : null,
      });
      if (!run) {
        const error = new Error(`Job not found: ${payload.jobId}`);
        error.code = 'not_found';
        throw error;
      }
      return { run_id: run.id, run };
    }
    case 'localTool.execute':
      if (runtimeData?.role !== 'memda-tool-process') {
        const error = new Error('Local tools require the dedicated tool process');
        error.code = 'MEMDA_LOCAL_TOOL_PROCESS_REQUIRED';
        throw error;
      }
      return await require('../tools/local-tools').executeLocalTool(
        String(payload.name || ''),
        payload.input || {},
        {
          ...(payload.context || {}), signal: require('../lib/runtime-execution-context').current()?.signal,
          onProgress(item) {
            transport.postMessage({ type: 'progress', requestId: task.requestId, item });
          },
        },
      );
    case 'sideGitSnapshot.execute': {
      if (runtimeData?.role !== 'memda-tool-process') {
        const error = new Error('Side-git snapshots require the dedicated tool process');
        error.code = 'MEMDA_LOCAL_TOOL_PROCESS_REQUIRED';
        throw error;
      }
      const allowed = new Set([
        'capture', 'captureWorktree', 'restoreWorktree', 'diffWorktree',
        'captureTurnDiff', 'listChangedPaths', 'prune', 'restore',
      ]);
      const method = String(payload.method || '');
      if (!allowed.has(method)) {
        const error = new Error(`Unsupported side-git snapshot operation: ${method}`);
        error.code = 'MEMDA_SIDE_GIT_UNSUPPORTED_OP';
        throw error;
      }
      const { SideGitSnapshotStore } = require('../coding/side-git-snapshot');
      return await Promise.resolve(new SideGitSnapshotStore()[method](payload.options || {}));
    }
    case 'fileTracker.refresh': {
      if (runtimeData?.role !== 'memda-tool-process') {
        const error = new Error('File tracker refresh requires the dedicated tool process');
        error.code = 'MEMDA_LOCAL_TOOL_PROCESS_REQUIRED';
        throw error;
      }
      const fsp = require('node:fs/promises');
      const tracker = require('../tools/file-tracker');
      const sessionId = String(payload.sessionId || '');
      const refreshed = [];
      const forgotten = [];
      for (const filePath of (Array.isArray(payload.filePaths) ? payload.filePaths : []).slice(0, 256)) {
        try {
          await fsp.access(filePath);
          await tracker.recordCurrent(filePath, sessionId);
          refreshed.push(filePath);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
          tracker.forgetFile(filePath, sessionId);
          forgotten.push(filePath);
        }
      }
      return { refreshed, forgotten };
    }
    case 'memory.applyPressure': {
      const result = require('../lib/memory-inventory').applyPressure(payload.reason || 'rss-hard');
      memoryInventory = result;
      memoryInventoryAt = Date.now();
      return result;
    }
    case '__testLargeResult':
      if (runtimeData?.testOps === true) {
        return { value: 'x'.repeat(Math.max(0, Math.min(64 * 1024 * 1024, Number(payload.bytes) || 0))) };
      }
      {
        const err = new Error(`Unsupported Memda runtime worker op: ${op}`);
        err.code = 'MEMDA_RUNTIME_WORKER_UNSUPPORTED_OP';
        throw err;
      }
    case '__testProcessEnv':
      if (runtimeData?.testOps === true) {
        return {
          memdaRole: process.env.MEMDA_PROCESS_ROLE || '',
          ctmRole: process.env.CTM_PROCESS_ROLE || '',
          usageDelivery: require('../llm/usage-delivery').usageDeliveryHealth(),
        };
      }
      {
        const err = new Error(`Unsupported Memda runtime worker op: ${op}`);
        err.code = 'MEMDA_RUNTIME_WORKER_UNSUPPORTED_OP';
        throw err;
      }
    case '__testArtifactCapability':
      if (runtimeData?.testOps === true) {
        const fs = require('node:fs');
        const path = require('node:path');
        const root = path.resolve(String(payload.root || ''));
        const target = path.join(root, String(payload.fileName || 'runtime-artifact.txt'));
        fs.writeFileSync(target, String(payload.content || 'created by runtime worker'));
        const registry = new (require('../coding/run-artifact-registry').RunArtifactRegistry)();
        const capability = registry.registerCreatedFile({
          path: target,
          existedBefore: false,
          sessionId: String(payload.sessionId || 'session-e2e'),
          turnId: String(payload.turnId || 'turn-e2e'),
          projectRoot: root,
        });
        return { target, capability };
      }
      {
        const err = new Error(`Unsupported Memda runtime worker op: ${op}`);
        err.code = 'MEMDA_RUNTIME_WORKER_UNSUPPORTED_OP';
        throw err;
      }
    default: {
      const err = new Error(`Unsupported Memda runtime worker op: ${op}`);
      err.code = 'MEMDA_RUNTIME_WORKER_UNSUPPORTED_OP';
      throw err;
    }
  }
}

async function _executeTask(task, signal) {
  const startedAt = performance.now();
  const startedWallAt = Date.now();
  const queueMs = Math.max(0, startedWallAt - (Number(task.enqueuedAt) || startedWallAt));
  const payload = {
    ...(task.payload || {}),
    _workerQueueMs: queueMs, _workerSlot: runtimeData?.slot || 0, _workerPoolName: runtimeData?.poolName || 'memda-runtime',
  };
  task.execution = { startedAt, queueMs };
  _postStatus();
  if (task.deadlineAt && Date.now() >= task.deadlineAt) {
    const error = new Error(`Memda worker deadline expired before execution: ${task.op}`);
    error.code = 'MEMDA_RUNTIME_WORKER_TIMEOUT';
    throw error;
  }
  const context = { requestId: task.requestId, jobName: payload.jobName || null, deadlineAt: task.deadlineAt || null, signal };
  return require('../lib/runtime-execution-context').run(context, () => _runOp(task.op, payload, task));
}

function _enqueue(msg) {
  const accepted = queue.enqueue({
    requestId: msg.requestId, op: msg.op, payload: msg.payload || {},
    lane: _priorityValue(msg.lane, 2),
    priority: _priorityValue(msg.priority, 5),
    // No control ops remain: the legacy `tasks.*` group owned the only ones
    // (it was deleted). `jobs.runNow` is deliberately NOT a control op — it is
    // an interactive admission, not a cancellation of work already in flight.
    isControl: false,
    jobName: msg.op === 'scheduler.runJob' ? String(msg.payload?.jobName || '') : '',
    enqueuedAt: Date.now(), requestBytes: _positiveInteger(msg.requestBytes, bytesOf({ op: msg.op, payload: msg.payload })),
    deadlineAt: Math.max(0, Number(msg.deadlineAt) || 0),
  });
  if (accepted) enqueued += 1;
  _postStatus();
}

function _rejectTask(task, error) {
  _postMessage({ type: 'response', requestId: task?.requestId, error: _serializeError(error) }, 'queue-reject-post');
  _postStatus();
}

function _completeTask(task, result) {
  const execution = task.execution || {};
  const encoded = encodeIpcResult(result, {
    maxBytes: maxResultBytes,
    metrics: {
      requestBytes: task.requestBytes, queueMs: execution.queueMs || 0,
      handlerMs: performance.now() - (execution.startedAt || performance.now()),
    },
  });
  memoryInventoryAt = 0;
  if (encoded.overLimit) {
    failed += 1;
    const error = new Error(`Memda worker result exceeds ${maxResultBytes} bytes`);
    error.code = 'MEMDA_WORKER_RESULT_TOO_LARGE';
    _postMessage({ type: 'response', requestId: task.requestId, error: _serializeError(error), metrics: encoded.metrics }, 'result-too-large-post');
  } else {
    completed += 1;
    _postMessage({ type: 'response', requestId: task.requestId, encodedResult: encoded.encodedResult, metrics: encoded.metrics }, 'result-post');
  }
  _postStatus();
}

function _failTask(error, task) {
  failed += 1;
  memoryInventoryAt = 0;
  _postMessage({ type: 'response', requestId: task?.requestId, error: _serializeError(error) }, 'error-post');
  _postStatus();
}

function _close() {
  if (closePromise) return closePromise;
  closing = true;
  queue.close();
  closePromise = _finishClose();
  return closePromise;
}

async function _finishClose() {
  parentDeathWatch.stop();
  await queue.waitForIdle();
  try { await require('../lib/runtime-usage-delivery').closeRuntimeUsageDelivery(require('../llm/usage-delivery').closeDefaultUsageDelivery); }
  catch (error) { errorSink.report('runtime-worker', 'usage-delivery-close', error); }
  if (runtimeData?.role !== 'memda-tool-process') {
    try { require('../brain').closeDb?.(true); } catch { /* expected: closeDb throws when the brain was never opened in this worker or is already closed; _close() must still post 'closed' and tear the transport down, and process exit releases the handle anyway */ }
  }
  ready = false;
  _postMessage({ type: 'closed' }, 'closed-post');
  setImmediate(() => {
    try { transport.close(); } catch { /* expected: close() throws if the port was already closed from the parent side — the desired end state (no open port) is what we asked for */ }
  });
}

function _boot() {
  try {
    if (!permissionAuthority) throw new Error('Memda runtime worker permission authority is not initialized');
    if ((runtimeData?.role === 'memda-runtime-process' || runtimeData?.role === 'memda-tool-process') && parentBrainOwner.isAvailable()) {
      runtimeUsageDelivery = require('../lib/runtime-usage-delivery').startRuntimeUsageDelivery({
        parentBrainOwner,
        dbPath: require('../brain').getDbPath(),
        startDefaultUsageDelivery: require('../llm/usage-delivery').startDefaultUsageDelivery,
      });
    }
    ready = true;
    transport.postMessage({ type: 'ready', status: _status() });
  } catch (err) {
    transport.postMessage({ type: 'fatal', ..._serializeError(err) });
  }
}

transport.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (parentBrainOwner.handleMessage(msg)) return;
  if (msg.type === 'permission-authority-init') {
    if (ready || permissionAuthority) return;
    try {
      permissionAuthority = require('../lib/artifact-authority')
        .installDefaultArtifactAuthorityFromBootstrap(msg.authority);
      _boot();
    } catch (error) {
      transport.postMessage({ type: 'fatal', ..._serializeError(error) });
    }
    return;
  }
  if (msg.type === 'request') {
    _enqueue(msg);
    return;
  }
  if (msg.type === 'cancel') {
    queue.cancel(msg.requestId);
    _postStatus();
    return;
  }
  if (msg.type === 'status') {
    _postStatus();
    return;
  }
  if (msg.type === 'close') {
    void _close();
  }
});

if (parentPort) {
  try {
    const artifactAuthority = require('../lib/artifact-authority');
    permissionAuthority = runtimeData.permissionAuthority
      ? artifactAuthority.installDefaultArtifactAuthorityFromBootstrap(runtimeData.permissionAuthority)
      : (runtimeData.testOps === true ? artifactAuthority.defaultArtifactAuthority : null);
    if (!permissionAuthority) throw new TypeError('artifact authority bootstrap required');
    _boot();
  } catch (error) {
    transport.postMessage({ type: 'fatal', ..._serializeError(error) });
  }
}
