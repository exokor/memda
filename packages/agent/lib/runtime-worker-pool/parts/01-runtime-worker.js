'use strict';
const S = require('../state');



function _limitError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function _requiresDbProcess(op, jobName) {
  // `jobs.runNow` (the op http/jobs-api.js starts a run with) replaces the four `tasks.*`
  // ops deleted with loops/tasks.js and keeps `tasks.runById`'s admission class: heavy + interactive.
  return op === 'scheduler.runJob' || op === 'jobs.runNow' || S.DB_HEAVY_JOBS.has(jobName);
}
function _requiresToolProcess(op) {
  return op === 'mcp.executeTool' || op === 'mcp.lookupMemdaContext' || op === 'localTool.execute' || op === 'sideGitSnapshot.execute' || op === 'fileTracker.refresh';
}


function runtimeWorkerPoolEnabled(env = process.env) {
  const value = env.MEMDA_RUNTIME_WORKER_POOL;
  if (S._falsey(value)) return false;
  if (S._truthy(value)) return true;
  return true;
}

function runtimeWorkerPoolSize(env = process.env) {
  const n = Number(env.MEMDA_RUNTIME_WORKER_POOL_SIZE);
  if (!Number.isFinite(n) || n <= 0) return 2;
  return Math.min(8, Math.max(1, Math.trunc(n)));
}

function runtimeWorkerLaneSize(lane, env = process.env) {
  const key = String(lane || 'foreground').replace(/[^a-z0-9]/gi, '_').toUpperCase();
  const direct = Number(env[`MEMDA_RUNTIME_WORKER_${key}_SIZE`]);
  if (Number.isFinite(direct) && direct > 0) return Math.min(8, Math.max(1, Math.trunc(direct)));
  return S.DEFAULT_LANE_SIZES[lane] || 1;
}

function runtimeWorkerRequestTimeoutMs(env = process.env) {
  const n = Number(env.MEMDA_RUNTIME_WORKER_TIMEOUT_MS);
  if (!Number.isFinite(n) || n <= 0) return 180 * 1000;
  return Math.max(1000, Math.trunc(n));
}

function _normalizeLane(lane) {
  const value = String(lane || '').trim().toLowerCase();
  if (S.DEFAULT_LANE_SIZES[value]) return value;
  if (value === 'system' || value === 'api' || value === 'mcp') return 'foreground';
  return 'foreground';
}

function _poolNameForRequest(op, payload = {}, options = {}) {
  if (options.poolName) return _normalizeLane(options.poolName);
  if (options.schedulerPool) return _normalizeLane(options.schedulerPool);
  if (payload.schedulerPool) return _normalizeLane(payload.schedulerPool);
  if (op === 'scheduler.runJob') {
    return _normalizeLane(S.SCHEDULER_JOB_LANES[payload.jobName] || payload.pool || payload.schedulerPool);
  }
  if (op === 'jobs.runNow') return 'task'; // Keeps `tasks.runById`'s lane (live: the `jobs` scheduler job uses pool `task`)
  return 'foreground';
}

function _poolHasStarted(pool) {
  try {
    const status = pool.getStatus();
    return Array.isArray(status.workers) && status.workers.some((worker) => (
      worker.ready || worker.running || worker.pendingClientRequests > 0 || worker.pending > 0
    ));
  } catch {
    return false;
  }
}

function getRuntimeWorkerPool(options = {}) {
  if (!runtimeWorkerPoolEnabled(options.env || process.env)) return null;
  if (S._manager) {
    if (typeof options.workerRequestHandler === 'function') {
      S._manager.setWorkerRequestHandler(options.workerRequestHandler);
    }
    return S._manager;
  }
  S._manager = new S.RuntimeWorkerPoolManager(options);
  S._managerOwnership = S._standaloneLeaseCount > 0 ? 'standalone' : 'external';
  return S._manager;
}

function acquireRuntimeWorkerPoolLease(options = {}) {
  const env = options.env || process.env;
  const ownsStandaloneLifecycle = options.ownsStandaloneLifecycle == null
    ? (!env.CTM_PROCESS_ROLE && env.MEMDA_PROCESS_ROLE !== 'memda-daemon')
    : options.ownsStandaloneLifecycle === true;
  if (!ownsStandaloneLifecycle) return async () => {};

  S._standaloneLeaseCount += 1;
  let released = false;
  return async function releaseRuntimeWorkerPoolLease() {
    if (released) return;
    released = true;
    S._standaloneLeaseCount = Math.max(0, S._standaloneLeaseCount - 1);
    if (S._standaloneLeaseCount !== 0 || S._managerOwnership !== 'standalone') return;
    await closeRuntimeWorkerPool();
  };
}

async function closeRuntimeWorkerPool(options = {}) {
  if (!S._manager) return { ok: true, alreadyClosed: true };
  const manager = S._manager;
  S._manager = null;
  S._managerOwnership = null;
  return manager.close(options);
}

function getRuntimeWorkerPoolStatus(options = {}) {
  if (!S._manager) return { enabled: runtimeWorkerPoolEnabled(), started: false, multiLane: true };
  return { enabled: true, started: true, ...S._manager.getStatus(options) };
}

function applyRuntimeMemoryPressure(reason = 'rss-hard') {
  if (!S._manager) return Promise.resolve([]);
  return S._manager.applyMemoryPressure(reason);
}

async function requestRuntimeWorker(op, payload = {}, options = {}) {
  const pool = getRuntimeWorkerPool(options);
  if (!pool) throw new Error('Memda runtime worker pool is disabled');
  return pool.request(op, payload, options);
}

function startRuntimeWorker(op, payload = {}, options = {}) {
  const pool = getRuntimeWorkerPool(options);
  if (!pool) throw new Error('Memda runtime worker pool is disabled');
  return pool.start(op, payload, options);
}

async function broadcastRuntimeWorker(op, payload = {}, options = {}) {
  const pool = getRuntimeWorkerPool(options);
  if (!pool) return [];
  return pool.broadcast(op, payload, options);
}
exports._limitError = _limitError;
exports._requiresDbProcess = _requiresDbProcess;
exports._requiresToolProcess = _requiresToolProcess;
exports.runtimeWorkerPoolEnabled = runtimeWorkerPoolEnabled;
exports.runtimeWorkerPoolSize = runtimeWorkerPoolSize;
exports.runtimeWorkerLaneSize = runtimeWorkerLaneSize;
exports.runtimeWorkerRequestTimeoutMs = runtimeWorkerRequestTimeoutMs;
exports._normalizeLane = _normalizeLane;
exports._poolNameForRequest = _poolNameForRequest;
exports._poolHasStarted = _poolHasStarted;
exports.getRuntimeWorkerPool = getRuntimeWorkerPool;
exports.acquireRuntimeWorkerPoolLease = acquireRuntimeWorkerPoolLease;
exports.closeRuntimeWorkerPool = closeRuntimeWorkerPool;
exports.getRuntimeWorkerPoolStatus = getRuntimeWorkerPoolStatus;
exports.applyRuntimeMemoryPressure = applyRuntimeMemoryPressure;
exports.requestRuntimeWorker = requestRuntimeWorker;
exports.startRuntimeWorker = startRuntimeWorker;
exports.broadcastRuntimeWorker = broadcastRuntimeWorker;
