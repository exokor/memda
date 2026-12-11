'use strict';
const S = require('../state');
const fs = require('fs');



// Tear down all persistent MLX workers. Long-running hosts rely on the
// process-exit handler, but short-lived CLIs (the eval harness) must call this
// explicitly — idle worker stdio pipes keep node's event loop alive, so without
// it the process hangs after the run completes.
function shutdownMlxWorkers() {
  try {
    S.sharedPool().shutdownAll();
  } catch {
    /* expected: sharedPool()/shutdownAll throws when no MLX worker was ever spawned (no pool to
       build) or a worker's stdio pipe is already destroyed — both mean the thing this function
       exists to release is already released. The caller's only requirement is that no live
       worker pipe keeps node's event loop alive afterwards, which holds in either case. */
  }
}

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    S.execFile(cmd, args, { timeout: 300000, maxBuffer: 10 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(String(value || ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function cacheFresh(entry, ttlMs, key) {
  return !!entry && entry.key === key && Date.now() - entry.at < ttlMs;
}

async function checkMlxAvailable(mlxPython, force = false) {
  const cacheKey = mlxPython;
  if (!force && cacheFresh(S._availabilityCache, S.MLX_AVAILABILITY_TTL_MS, cacheKey)) {
    return S._availabilityCache.value;
  }
  if (S._availabilityInFlight && S._availabilityInFlight.key === cacheKey) {
    return S._availabilityInFlight.promise;
  }

  const promise = (async () => {
    if (!fs.existsSync(mlxPython)) return false;
    try {
      const { stdout } = await execAsync(mlxPython, ['-c', 'import mlx_lm; print("ok")'], { timeout: 10000 });
      return stdout.trim() === 'ok';
    } catch {
      return false;
    }
  })();

  S._availabilityInFlight = { key: cacheKey, promise };
  try {
    const value = await promise;
    S._availabilityCache = { key: cacheKey, at: Date.now(), value };
    return value;
  } finally {
    if (S._availabilityInFlight?.promise === promise) S._availabilityInFlight = null;
  }
}

function resolveInferenceTimeoutMs(config = {}) {
  const raw = config.inferenceTimeoutMs ?? process.env.MLX_INFERENCE_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') return 300000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 300000;
}

// Whether to route inference through the persistent warm-worker pool. Default
// OFF so the primary Memda runtime keeps the conservative one-shot subprocess
// behavior; opt in via config.persistentWorker or MLX_PERSISTENT_WORKER=1
// (used by the eval harness to avoid reloading the model every turn).
function resolveUsePersistentWorker(config = {}) {
  if (config.persistentWorker !== undefined) return !!config.persistentWorker;
  return process.env.MLX_PERSISTENT_WORKER === '1';
}

function buildInferenceExecOptions(config = {}, signal) {
  return {
    timeout: resolveInferenceTimeoutMs(config),
    killSignal: 'SIGTERM',
    signal,
    env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' },
  };
}

function normalizeRegistryEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return { repo: entry, adapterPath: null, metadataPath: null };
  if (typeof entry === 'object' && entry.repo) {
    return {
      repo: entry.repo,
      adapterPath: entry.adapterPath || null,
      metadataPath: entry.metadataPath || null,
    };
  }
  return null;
}
exports.shutdownMlxWorkers = shutdownMlxWorkers;
exports.execAsync = execAsync;
exports.parsePositiveInt = parsePositiveInt;
exports.cacheFresh = cacheFresh;
exports.checkMlxAvailable = checkMlxAvailable;
exports.resolveInferenceTimeoutMs = resolveInferenceTimeoutMs;
exports.resolveUsePersistentWorker = resolveUsePersistentWorker;
exports.buildInferenceExecOptions = buildInferenceExecOptions;
exports.normalizeRegistryEntry = normalizeRegistryEntry;
