'use strict';
const S = require('../state');
const runtimeWorker = require('../parts/01-runtime-worker');
const path = require('node:path');
const { getMemoryProfile } = require('@memda/shared/memory-profile');




{ const __split_t = require('../../worker-thread-pool'); S.WorkerThreadPool = __split_t.WorkerThreadPool; }
{ const __split_t = require('../../runtime-process-pool'); S.RuntimeProcessPool = __split_t.RuntimeProcessPool; }
{ const __split_t = require('../../resource-governor'); S.getResourceGovernor = __split_t.getResourceGovernor; }
{ const __split_t = require('../../runtime-worker-env'); S.runtimeWorkerEnv = __split_t.runtimeWorkerEnv; }
S.memoryInventory = require('../../memory-inventory');
S.sqliteConnectionBudget = require('../../sqlite-connection-budget');
{ const __split_t = require('../../artifact-authority'); S.defaultArtifactAuthority = __split_t.defaultArtifactAuthority; }
{ const __split_t = require('../../runtime-worker-policy'); S.compactProcessStatus = __split_t.compactProcessStatus; S._dbProcessKey = __split_t.dbProcessKey; S._processCapacity = __split_t.processCapacity; S._truthy = __split_t.truthy; S._falsey = __split_t.falsey; S.DB_PROCESS_DEFAULT_KEY = __split_t.DB_PROCESS_DEFAULT_KEY; S._schedulerChildIdleTimeoutMs = __split_t.schedulerChildIdleTimeoutMs; }

S._manager = null;
S._standaloneLeaseCount = 0;
S._managerOwnership = null;

S.DEFAULT_LANE_SIZES = Object.freeze({
  foreground: 1,
  llm: 2,
  llm_background: 1,
  ollama: 1,
  embedding: 1,
  io: 2,
  task: 1,
  maintenance: 1,
});

S.SCHEDULER_JOB_LANES = Object.freeze({
  ingest: 'io',
  think: 'llm',
  tasks: 'task',
  skills: 'llm_background',
  reflect: 'llm_background',
  backfill: 'embedding',
  'daily-backup': 'maintenance',
  'brain-retention': 'maintenance',
  connections: 'maintenance', // Provider probe + one short owner record write per kind
  'model-facts-sync': 'maintenance',
  'telemetry:cleanup': 'maintenance',
  'agent-benchmark': 'llm_background',
  'weekly-eval-loop': 'llm_background',
  'helper-rules-probe': 'maintenance', // Brain-write-only daily tick (same class as brain-retention)
  'deferred:embeddings-init': 'embedding',
  'deferred:temporal-backfill': 'maintenance',
  'deferred:skill-reference-sync': 'io',
});

S.DB_HEAVY_JOBS = new Set([
  ...Object.keys(S.SCHEDULER_JOB_LANES),
  'conversation-subscriber',
  'memory-consolidation',
]);

S.RuntimeWorkerPoolManager = class RuntimeWorkerPoolManager {
  constructor(options = {}) {
    this.options = options;
    this.env = options.env || process.env;
    this.workerPath = options.workerPath || path.resolve(S.__dirname, '..', 'workers', 'runtime-worker.js');
    this.requestTimeoutMs = options.requestTimeoutMs || runtimeWorker.runtimeWorkerRequestTimeoutMs(this.env);
    this.closeTimeoutMs = options.closeTimeoutMs || 5000;
    this.logger = options.logger || console;
    this.workerData = options.workerData || {};
    this.artifactAuthorityBootstrap = options.artifactAuthorityBootstrap
      || S.defaultArtifactAuthority.workerBootstrap();
    this.workerRequestHandler = typeof options.workerRequestHandler === 'function'
      ? options.workerRequestHandler
      : null;
    this.resourceGovernor = options.resourceGovernor || S.getResourceGovernor();
    this.resourceGovernor.setRuntimeStatusProvider?.(() => (
      this.getStatus({ compact: true, includeGovernor: false })
    ));
    this._pools = new Map();
    this._computePool = null;
    this._dbProcessPools = new Map();
    this._toolProcessPool = null;
    // Per scheduler pool: when its last scheduler job arrived and the gap before it. It sets
    // only how long that pool's idle child stays resident; the one-child-per-pool rule is unchanged.
    this._schedulerCadence = new Map();
    this._now = typeof options.now === 'function' ? options.now : Date.now;
    this.schedulerChildIdle = { ...(options.schedulerChildIdle || {}) };
    // The small profile collapses the per-pool children
    // into two classes ('llm', 'light'); the standard profile keeps one child per
    // pool key. The profile is resolved from this manager's env, so a caller can
    // inject it (options.env) without touching process.env.
    this._schedulerPoolKeys = getMemoryProfile({ env: this.env }).sizes.memdaSchedulerPoolKeys;
  }

  // Turn a raw pool/lane name into the key of the physical child that will run it.
  // Standard ('per-pool'): the normalized key is the child key (one child per pool).
  // Small ('two-class'): llm and llm_background share the 'llm' child; everything
  // else (io, task, embedding, maintenance, checkpoint, default, unknown) shares
  // the 'light' child. The scheduler's cadence is tracked per MAPPED key, so an io
  // and a task job both advance the same 'light' window.
  _dbPoolKey(value) {
    const key = S._dbProcessKey(value);
    if (this._schedulerPoolKeys !== 'two-class') return key;
    return key === 'llm' || key === 'llm_background' ? 'llm' : 'light';
  }

  _noteSchedulerArrival(poolKey) {
    const now = this._now();
    const previous = this._schedulerCadence.get(poolKey);
    this._schedulerCadence.set(poolKey, {
      lastAt: now,
      lastGapMs: previous ? Math.max(0, now - previous.lastAt) : null,
    });
  }

  _schedulerChildIdleMs(poolKey, defaultIdleMs) {
    return S._schedulerChildIdleTimeoutMs(this._schedulerCadence.get(poolKey)?.lastGapMs ?? null, {
      ...this.schedulerChildIdle,
      defaultIdleMs,
    });
  }

  getPool(name) {
    const lane = runtimeWorker._normalizeLane(name);
    if (this._computePool) {
      this._pools.set(lane, this._computePool);
      return this._computePool;
    }
    this._computePool = new S.WorkerThreadPool({
      name: 'memda-runtime:compute',
      workerPath: this.workerPath,
      size: runtimeWorker.runtimeWorkerPoolSize(this.env),
      requestTimeoutMs: this.requestTimeoutMs,
      closeTimeoutMs: this.closeTimeoutMs,
      env: S.runtimeWorkerEnv(this.env),
      workerData: {
        role: 'memda-runtime-worker',
        lane: 'compute',
        permissionAuthority: this.artifactAuthorityBootstrap,
        ...(this.workerData || {}),
      },
      logger: this.logger,
      workerRequestHandler: this.workerRequestHandler,
    });
    this._pools.set(lane, this._computePool);
    return this._computePool;
  }

  setWorkerRequestHandler(handler) {
    this.workerRequestHandler = typeof handler === 'function' ? handler : null;
    for (const pool of new Set(this._pools.values())) pool.setWorkerRequestHandler(this.workerRequestHandler);
    for (const pool of this._dbProcessPools.values()) pool.workerRequestHandler = this.workerRequestHandler;
    if (this._toolProcessPool) this._toolProcessPool.workerRequestHandler = this.workerRequestHandler;
  }

  getDbProcessPool(key = S.DB_PROCESS_DEFAULT_KEY) {
    const poolKey = this._dbPoolKey(key);
    let pool = this._dbProcessPools.get(poolKey);
    if (!pool) {
      pool = new S.RuntimeProcessPool({
        workerPath: this.workerPath,
        env: S.runtimeWorkerEnv(this.env),
        poolName: `memda-runtime:db-process:${poolKey}`,
        requestTimeoutMs: this.requestTimeoutMs,
        artifactAuthorityBootstrap: this.artifactAuthorityBootstrap,
        workerRequestHandler: this.workerRequestHandler,
        ...(this.options.dbProcessTestOps === true ? { testOps: true } : {}),
        // A scheduler pool's child idles out on its own cadence; the default child (interactive
        // db work, boot jobs) keeps the static idle timeout.
        ...(poolKey !== S.DB_PROCESS_DEFAULT_KEY
          ? { idleTimeoutFn: () => this._schedulerChildIdleMs(poolKey, pool.idleTimeoutMs) }
          : {}),
      });
      this._dbProcessPools.set(poolKey, pool);
    }
    return pool;
  }

  getToolProcessPool() {
    if (!this._toolProcessPool) {
      this._toolProcessPool = new S.RuntimeProcessPool({
        workerPath: this.workerPath,
        env: S.runtimeWorkerEnv(this.env),
        role: 'memda-tool-process',
        poolName: 'memda-runtime:tool-process',
        requestTimeoutMs: this.requestTimeoutMs,
        idleTimeoutMs: 5 * 60 * 1000,
        maxPending: 4,
        maxQueuedBytes: 8 * 1024 * 1024,
        maxRequestBytes: 2 * 1024 * 1024,
        maxResultBytes: 1024 * 1024,
        maxOldSpaceMb: 384,
        artifactAuthorityBootstrap: this.artifactAuthorityBootstrap,
        workerRequestHandler: this.workerRequestHandler,
      });
    }
    return this._toolProcessPool;
  }

  start(op, payload = {}, options = {}) {
    const lane = runtimeWorker._poolNameForRequest(op, payload, options);
    const jobName = String(payload?.jobName || payload?.job_name || op || 'runtime-worker');
    const heavy = options.heavy === true;
    const schedulerProcess = op === 'scheduler.runJob';
    const remoteModelAdminProcess = op === 'modelAdmin.remoteRequest';
    // No blanket `op.startsWith('tasks.')` hatch — `_requiresDbProcess` classifies `jobs.runNow` (heavy + interactive).
    const dbProcess = schedulerProcess || remoteModelAdminProcess || (heavy && runtimeWorker._requiresDbProcess(op, jobName));
    const toolProcess = runtimeWorker._requiresToolProcess(op);
    // A scheduler job runs in its scheduler pool's own child; other db-process work shares the default child.
    const dbProcessPool = dbProcess
      ? this.getDbProcessPool(schedulerProcess ? (options.schedulerPool || payload?.schedulerPool) : undefined)
      : null;
    if (dbProcess) {
      // A db-process child is already counted in the budget once it is live and
      // reporting an open handle. Requesting +1 on top of that would
      // double-count the very connection this request is about to reuse — and
      // permanently deadlock once the budget is full, since every subsequent
      // db-heavy request would demand capacity that was never actually being
      // consumed. Only ask for +1 when the TARGET child doesn't exist yet and
      // this request is what will create it.
      const dbProcessStatus = dbProcessPool.getStatus();
      const alreadyCounted = !!(dbProcessStatus.ready && dbProcessStatus.dbConnectionOpen);
      S.sqliteConnectionBudget.assertRuntimeCapacity(alreadyCounted ? 0 : 1);
    }
    if (toolProcess) {
      const status = this.getToolProcessPool().getStatus();
      S.sqliteConnectionBudget.assertRuntimeCapacity(status.ready && status.dbConnectionOpen ? 0 : 1);
    }
    const lease = this.resourceGovernor.acquire({
      name: jobName,
      criticality: options.criticality,
      heavy: (schedulerProcess || remoteModelAdminProcess) ? false : heavy,
      // A scheduler job may wait on a provider: its physical process queue is
      // the bound, so it must not monopolize the writer/DB-heavy lease.
      dbHeavy: dbProcess && !schedulerProcess && !remoteModelAdminProcess,
      lane,
    });
    if (schedulerProcess) this._noteSchedulerArrival(this._dbPoolKey(options.schedulerPool || payload?.schedulerPool));
    let completion;
    try {
      completion = Promise.resolve(toolProcess
        ? this.getToolProcessPool().request(op, payload, options)
        : dbProcess
        ? dbProcessPool.request(op, payload, options)
        : this.getPool(lane).request(op, payload, {
            ...options,
            poolName: lane,
          }));
    } catch (error) {
      lease.release();
      throw error;
    }
    completion = completion.finally(() => lease.release());
    return { started: true, completion };
  }

  async request(op, payload = {}, options = {}) {
    return this.start(op, payload, options).completion;
  }

  async broadcast(op, payload = {}, options = {}) {
    const pool = this._computePool;
    if (!pool || !runtimeWorker._poolHasStarted(pool)) return [];
    const started = [[ 'compute', pool ]];
    const results = await Promise.allSettled(
      started.map(async ([lane, pool]) => ({ lane, results: await pool.broadcast(op, payload, options) })),
    );
    const out = [];
    for (const entry of results) {
      if (entry.status === 'fulfilled') {
        for (const item of entry.value.results || []) out.push({ lane: entry.value.lane, ...item });
      } else {
        out.push({ ok: false, error: entry.reason?.message || String(entry.reason) });
      }
    }
    return out;
  }

  async applyMemoryPressure(reason = 'rss-hard') {
    const operations = [];
    for (const pool of new Set(this._pools.values())) {
      if (runtimeWorker._poolHasStarted(pool)) operations.push(pool.broadcast('memory.applyPressure', { reason }, { timeoutMs: 5000 }));
    }
    for (const pool of this._dbProcessPools.values()) {
      if (pool.getStatus().ready) operations.push(pool.request('memory.applyPressure', { reason }, { timeoutMs: 5000 }));
    }
    if (this._toolProcessPool?.getStatus().ready) {
      operations.push(this._toolProcessPool.request('memory.applyPressure', { reason }, { timeoutMs: 5000 }));
    }
    return Promise.allSettled(operations);
  }

  getCapacityFor(name) {
    const rawName = String(name || '').trim().toLowerCase();
    if (rawName === 'scheduler' || Object.hasOwn(S.SCHEDULER_JOB_LANES, rawName)
      || Object.values(S.SCHEDULER_JOB_LANES).includes(rawName)) {
      // A job or lane name selects one scheduler pool child; 'scheduler' is the tightest child.
      if (rawName === 'scheduler') {
        return Math.min(2, ...[...this._dbProcessPools.values()].map((pool) => S._processCapacity(pool.getStatus())));
      }
      const pool = this._dbProcessPools.get(this._dbPoolKey(S.SCHEDULER_JOB_LANES[rawName] || rawName));
      return S._processCapacity(pool?.getStatus());
    }
    const pool = this._computePool;
    if (!pool) return runtimeWorker.runtimeWorkerPoolSize(this.env);
    const status = pool.getStatus();
    const size = Number(status?.size) || 0;
    const queuedOrRunning = Number(status?.queuedOrRunning) || 0;
    return Math.max(0, size - queuedOrRunning);
  }

  getStatus(options = {}) {
    const compact = options.compact === true;
    const includeGovernor = options.includeGovernor !== false;
    const lanes = {};
    const compute = this._computePool
      ? this._computePool.getStatus({ compact })
      : { name: 'memda-runtime:compute', size: runtimeWorker.runtimeWorkerPoolSize(this.env), busy: 0, queuedOrRunning: 0, available: runtimeWorker.runtimeWorkerPoolSize(this.env), started: false, workers: [] };
    const size = Number(compute.size) || 0;
    const busy = Number(compute.busy) || 0;
    const queuedOrRunning = Number(compute.queuedOrRunning) || 0;
    const available = Number(compute.available) || 0;
    const cpuDeltaMicros = (compute.workers || []).reduce((sum, worker) => sum + (Number(worker.cpuDeltaMicros) || 0), 0);
    const started = !!compute.started || (Array.isArray(compute.workers) && compute.workers.length > 0);
    for (const lane of Object.keys(S.DEFAULT_LANE_SIZES)) {
      lanes[lane] = { ...compute, lane };
    }
    if (compact) {
      return {
        name: 'memda-runtime',
        multiLane: true,
        started,
        size,
        busy,
        queuedOrRunning,
        available,
        compute,
        lanes,
        workers: [],
        dbProcesses: Object.fromEntries([...this._dbProcessPools].map(([key, pool]) => [key, S.compactProcessStatus(pool.getStatus())])),
        toolProcess: S.compactProcessStatus(this._toolProcessPool?.getStatus()),
        governor: includeGovernor ? this.resourceGovernor.getStatus() : null,
      };
    }
    return {
      name: 'memda-runtime',
      multiLane: true,
      started,
      size,
      busy,
      queuedOrRunning,
      available,
      compute,
      cpu_delta_micros: cpuDeltaMicros,
      lanes,
      workers: compute.workers || [],
      dbProcesses: Object.fromEntries([...this._dbProcessPools].map(([key, pool]) => [key, pool.getStatus()])),
      toolProcess: this._toolProcessPool?.getStatus() || { processIsolated: true, ready: false, pid: null },
      governor: includeGovernor ? this.resourceGovernor.getStatus() : null,
    };
  }

  async close(options = {}) {
    await Promise.allSettled([
      this._computePool?.close(options),
      ...[...this._dbProcessPools.values()].map((pool) => pool.close(options)),
      this._toolProcessPool?.close(options),
    ].filter(Boolean));
    this._dbProcessPools.clear();
    this._toolProcessPool = null;
    this._pools.clear();
    this._computePool = null;
    return { ok: true };
  }

  /**
   * Zombie-heal ladder rung 1. Called by the scheduler when its
   * systemic zombie detector fires (every db-heavy dispatch has been
   * rejected at the admission layer for MEMDA_ZOMBIE_HEAL_AFTER_MS
   * straight). Frees whatever might be wedging db-heavy admission:
   *
   *   - retires every db-process child (one per scheduler pool plus the
   *     default) via its `_retire()` path, which kills the child and releases
   *     the SQLite-connection-budget slot it holds if live. Each restarts
   *     lazily on the next db-heavy request.
   *   - retires IDLE worker-thread-pool workers in every lane (busy workers
   *     — those with an in-flight client request — are left alone so
   *     whatever they're doing still completes normally).
   *
   * Deliberately does NOT touch resource-governor active-heavy /
   * active-db-heavy counters: they're incremented in acquire() and
   * decremented in the lease's release(), which resource-governor.run()
   * always calls in a `finally` regardless of success/failure — they can't
   * leak independently of actual in-flight work, so resetting them here
   * would risk creating a phantom negative rather than fixing a real one.
   */
  recycleDbCapacity() {
    const result = { dbProcessRetired: false, workerThreadsRetired: 0, workerThreadsSkippedBusy: 0 };
    for (const [key, dbPool] of this._dbProcessPools) {
      if (typeof dbPool._retire !== 'function') continue;
      try {
        // Pass an error so any in-flight request fails fast instead of
        // hanging until its own request timeout — mirrors the lane-worker
        // rung below, which retires idle-only but still fails fast via
        // WorkerThreadSlot._retireWorker(err).
        dbPool._retire(runtimeWorker._limitError(
          'MEMDA_DB_PROCESS_ZOMBIE_RECYCLED',
          'db-process recycled by zombie-heal',
        ));
        result.dbProcessRetired = true;
      } catch (e) {
        try { this.logger?.warn?.(`[memda-runtime-pool] recycleDbCapacity: db-process ${key} retire failed: ${e.message}`); } catch { /* expected: this is the fallback warn for an already-caught retire failure; result.dbProcessRetired stays as it was either way, so a logger failure here changes nothing the caller observes */ }
      }
    }
    for (const pool of new Set(this._pools.values())) {
      if (typeof pool.retireIdleWorkers !== 'function') continue;
      try {
        const { retired, skippedBusy } = pool.retireIdleWorkers();
        result.workerThreadsRetired += retired;
        result.workerThreadsSkippedBusy += skippedBusy;
      } catch (e) {
        try { this.logger?.warn?.(`[memda-runtime-pool] recycleDbCapacity: lane retire failed: ${e.message}`); } catch { /* expected: this is the fallback warn for an already-caught lane retire failure; the loop continues to the next pool either way, so a logger failure here changes nothing the caller observes */ }
      }
    }
    return result;
  }
};

S.sqliteConnectionBudget.configureRuntimeStatusProvider(runtimeWorker.getRuntimeWorkerPoolStatus);
S.memoryInventory.configureRuntimeWorkerPoolBridge({
  getStatus: runtimeWorker.getRuntimeWorkerPoolStatus,
  applyPressure: runtimeWorker.applyRuntimeMemoryPressure,
});

S.__module.exports = {
  getRuntimeWorkerPool: runtimeWorker.getRuntimeWorkerPool,
  acquireRuntimeWorkerPoolLease: runtimeWorker.acquireRuntimeWorkerPoolLease,
  closeRuntimeWorkerPool: runtimeWorker.closeRuntimeWorkerPool,
  getRuntimeWorkerPoolStatus: runtimeWorker.getRuntimeWorkerPoolStatus,
  requestRuntimeWorker: runtimeWorker.requestRuntimeWorker,
  startRuntimeWorker: runtimeWorker.startRuntimeWorker,
  broadcastRuntimeWorker: runtimeWorker.broadcastRuntimeWorker,
  runtimeWorkerPoolEnabled: runtimeWorker.runtimeWorkerPoolEnabled,
  runtimeWorkerPoolSize: runtimeWorker.runtimeWorkerPoolSize,
  runtimeWorkerLaneSize: runtimeWorker.runtimeWorkerLaneSize,
  runtimeWorkerRequestTimeoutMs: runtimeWorker.runtimeWorkerRequestTimeoutMs,
  runtimeWorkerEnv: S.runtimeWorkerEnv,
  applyRuntimeMemoryPressure: runtimeWorker.applyRuntimeMemoryPressure,
  _requiresDbProcess: runtimeWorker._requiresDbProcess,
  RuntimeWorkerPoolManager: S.RuntimeWorkerPoolManager,
};