'use strict';
const S = require('../state');
const durationMs = require('../parts/01-duration-ms');
const path = require('node:path');
const { forkExecArgv } = require('@memda/shared/worker-heap-options');
const DEFAULT_MAX_PENDING_PER_WORKER = 32;
const START_BACKOFF_BASE_MS = 500;
const START_BACKOFF_CAP_MS = 30_000;
const MODEL_ADMIN_METRIC_OTHER = 'modelAdminRequest (other)';
const MAX_METRIC_OPS = 256;




{ const __split_t = require('node:child_process'); S.fork = __split_t.fork; }
{ const __split_t = require('../../status-projection'); S.compactHeap = __split_t.compactHeap; S.compactMemoryInventory = __split_t.compactMemoryInventory; S.compactSerialization = __split_t.compactSerialization; }
{ const __split_t = require('../../ipc-result-codec'); S.decodeIpcResult = __split_t.decodeIpcResult; }

S.DEFAULT_REQUEST_TIMEOUT_MS = 20 * 1000;
S.DEFAULT_STARTUP_TIMEOUT_MS = 30 * 1000;
S.DEFAULT_CLOSE_TIMEOUT_MS = 5 * 1000;


S.DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
S.DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
S.DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;
// A failed start leaves a half-open breaker, not a re-fork per request.
// Full jitter (AWS "Exponential Backoff and Jitter"): delay = random(0, ceiling).

// Equals DEFAULT_STARTUP_TIMEOUT_MS so one backoff window is never longer than
// a single startup attempt would have taken.


S.BrainReadWorkerSlot = class BrainReadWorkerSlot {
  constructor(options = {}) {
    if (!options.dbPath) throw new Error('BrainReadWorkerSlot requires dbPath');
    this.dbPath = path.resolve(options.dbPath);
    this.workerPath = path.resolve(options.workerPath);
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.startupTimeoutMs = durationMs._durationMs(options.startupTimeoutMs, S.DEFAULT_STARTUP_TIMEOUT_MS, 100);
    this.closeTimeoutMs = options.closeTimeoutMs;
    this.logger = options.logger || console;
    this.index = options.index || 0;
    this.latencyClass = options.latencyClass || (this.index === 0 ? 'interactive' : 'bulk');
    this.maxPending = durationMs._durationMs(options.maxPending, DEFAULT_MAX_PENDING_PER_WORKER, 1);
    this.maxQueuedBytes = durationMs._durationMs(options.maxQueuedBytes, S.DEFAULT_MAX_QUEUED_BYTES, 1024);
    this.maxRequestBytes = durationMs._durationMs(
      process.env.MEMDA_BRAIN_READ_MAX_REQUEST_BYTES ?? options.maxRequestBytes,
      S.DEFAULT_MAX_REQUEST_BYTES,
      1024,
    );
    this.maxResultBytes = durationMs._durationMs(
      process.env.MEMDA_BRAIN_READ_MAX_RESULT_BYTES ?? options.maxResultBytes,
      S.DEFAULT_MAX_RESULT_BYTES,
      1024,
    );
    this.onResultMetric = typeof options.onResultMetric === 'function' ? options.onResultMetric : null;
    this.testOps = options.testOps === true;
    this._worker = null;
    this._startPromise = null;
    this._ready = false;
    this._closed = false;
    this._startFailures = 0;     // consecutive failed starts; reset on 'ready'
    this._backoffUntil = 0;      // epoch ms; 0 = not backing off
    this._lastStartError = null; // { code, message, at } | null
    this._nextRequestId = 1;
    this._pending = new Map();
    this._pendingBytes = 0;
    this._status = {
      ready: false,
      pendingClientRequests: 0,
      pendingClientBytes: 0,
      completed: 0,
      failed: 0,
      rejected: 0,
      timedOut: 0,
      active: null,
      pending: 0,
    };
  }

  start() {
    if (this._closed) return Promise.reject(durationMs._queryError('MEMDA_QUERY_SERVICE_CLOSED', 'Brain query service is closed'));
    if (this._ready) return Promise.resolve(this);
    if (this._startPromise) return this._startPromise;
    // Inside the backoff window a start is refused, not re-forked. The
    // first start() after the window is the trial and forks normally.
    const waitMs = this._backoffUntil - Date.now();
    if (waitMs > 0) {
      return Promise.reject(durationMs._queryError(
        'MEMDA_QUERY_SERVICE_UNAVAILABLE',
        `Brain query service restarting (retry in ${waitMs}ms)`,
        { retryAfterMs: waitMs },
      ));
    }

    this._startPromise = new Promise((resolve, reject) => {
      const worker = S.fork(this.workerPath, [], {
        cwd: path.resolve(S.__dirname, '..'),
        env: {
          ...process.env,
          CTM_PROCESS_ROLE: '',
          MEMDA_PROCESS_ROLE: 'brain-query-service',
          MEMDA_BRAIN_OPEN: 'readonly',
          MEMDA_BRAIN_READ_DB_PATH: this.dbPath,
          MEMDA_BRAIN_READ_SLOT: String(this.index),
          MEMDA_BRAIN_READ_CLASS: this.latencyClass,
          MEMDA_BRAIN_READ_WORKER_MAX_RESULT_BYTES: String(this.maxResultBytes),
          ...(this.testOps ? { MEMDA_QUERY_TEST_OPS: '1' } : {}),
          MEMDA_DB_SHADOW_SAMPLE: '0',
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
        execArgv: forkExecArgv('memda.brainRead', []),
      });
      this._worker = worker;
      let startupSettled = false;
      let startupTimer = null;

      const failStart = (err) => {
        if (startupSettled) return;
        startupSettled = true;
        this._startFailures += 1;
        // Full jitter over the exponential ceiling, capped at START_BACKOFF_CAP_MS.
        // The exponent is clamped so 2 ** n cannot reach Infinity.
        const ceiling = Math.min(START_BACKOFF_CAP_MS, START_BACKOFF_BASE_MS * 2 ** Math.min(this._startFailures - 1, 16));
        this._backoffUntil = Date.now() + Math.floor(Math.random() * ceiling);
        this._lastStartError = {
          code: err?.code || 'MEMDA_QUERY_SERVICE_START_FAILED',
          message: String(err?.message || err).slice(0, 200),
          at: new Date().toISOString(),
        };
        if (startupTimer) clearTimeout(startupTimer);
        this._startPromise = null;
        this._worker = null;
        this._status.ready = false;
        this._status.lastErrorCode = err?.code || 'MEMDA_QUERY_SERVICE_START_FAILED';
        durationMs._terminateChild(worker).catch(() => {});
        reject(err instanceof Error ? err : new Error(String(err || 'Brain query service failed to start')));
      };

      worker.on('message', (msg) => {
        if (worker !== this._worker || !msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (startupSettled) return;
          startupSettled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this._ready = true;
          // A ready slot is healthy again: clear the breaker. _lastStartError
          // stays as informational history.
          this._startFailures = 0;
          this._backoffUntil = 0;
          this._status = { ...this._status, ...(msg.status || {}), ready: true, lastErrorCode: '' };
          resolve(this);
          return;
        }
        if (msg.type === 'status') {
          this._status = {
            ...this._status,
            ...(msg.status || {}),
            ready: this._ready,
            pendingClientRequests: this._pending.size,
            pendingClientBytes: this._pendingBytes,
          };
          return;
        }
        if (msg.type === 'response') {
          if (msg.error) {
            this._finishRequest(msg.requestId, msg.error, undefined, msg.metrics);
          } else {
            try {
              const decoded = S.decodeIpcResult(msg, { maxBytes: this.maxResultBytes });
              this._finishRequest(msg.requestId, null, decoded.result, decoded.metrics);
            } catch (error) {
              this._finishRequest(msg.requestId, durationMs._queryError(
                'MEMDA_QUERY_RESULT_TOO_LARGE', error.message,
                {
                  op: this._pending.get(msg.requestId)?.metricOp || null,
                  resultBytes: error.resultBytes,
                  maxResultBytes: this.maxResultBytes,
                },
              ));
            }
          }
          return;
        }
        if (msg.type === 'closed') {
          this._ready = false;
          this._status.ready = false;
          this._rejectAllPending(durationMs._queryError('MEMDA_QUERY_SERVICE_CLOSED', 'Brain query service closed'));
          return;
        }
        if (msg.type === 'fatal') {
          const err = durationMs._queryError(
            msg.code || 'MEMDA_QUERY_SERVICE_FATAL',
            msg.message || msg.error || 'Brain query service fatal error',
          );
          if (!this._ready) failStart(err);
          this._rejectAllPending(err);
        }
      });

      worker.on('error', (err) => {
        if (worker !== this._worker) return;
        if (!this._ready) failStart(err);
        this._rejectAllPending(err);
      });
      worker.on('exit', (code) => {
        if (worker !== this._worker) return;
        const wasReady = this._ready;
        this._ready = false;
        this._worker = null;
        this._startPromise = null;
        this._status.ready = false;
        if (!this._closed) {
          const err = durationMs._queryError('MEMDA_QUERY_SERVICE_EXITED', `Brain query service exited with code ${code}`);
          if (!wasReady) failStart(err);
          this._rejectAllPending(err);
        }
      });

      startupTimer = setTimeout(() => failStart(durationMs._queryError(
        'MEMDA_QUERY_SERVICE_START_TIMEOUT',
        `Brain query service did not become ready within ${this.startupTimeoutMs}ms`,
      )), this.startupTimeoutMs);
      startupTimer.unref?.();
    });

    return this._startPromise;
  }

  async request(op, payload = {}, options = {}) {
    const requestBytes = durationMs._serializedBytes({ op, payload });
    if (requestBytes > this.maxRequestBytes) {
      this._status.rejected += 1;
      throw durationMs._queryError('MEMDA_QUERY_REQUEST_TOO_LARGE', `Brain query request exceeds ${this.maxRequestBytes} bytes`, {
        requestBytes,
        maxRequestBytes: this.maxRequestBytes,
      });
    }
    const assertCapacity = () => {
      if (this._pending.size < this.maxPending && this._pendingBytes + requestBytes <= this.maxQueuedBytes) return;
      this._status.rejected += 1;
      throw durationMs._queryError('MEMDA_QUERY_QUEUE_FULL', `Brain ${this.latencyClass} query queue is full`, {
        retryAfterMs: 250,
        pending: this._pending.size,
        queuedBytes: this._pendingBytes,
      });
    };
    assertCapacity();
    await this.start();
    assertCapacity();
    if (!this._worker || !this._ready) {
      throw durationMs._queryError('MEMDA_QUERY_SERVICE_UNAVAILABLE', 'Brain query service is unavailable', { retryAfterMs: 500 });
    }

    const requestId = this._nextRequestId++;
    const metricOp = op === 'brainCall'
      ? String(payload?.method || op)
      : (op === 'apiRead' ? durationMs._apiReadMetricOp(payload) : op);
    const timeoutMs = durationMs._durationMs(options.timeoutMs, this.requestTimeoutMs, 1);
    const deadlineAt = Date.now() + timeoutMs;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._status.timedOut += 1;
        const err = durationMs._queryError('MEMDA_QUERY_TIMEOUT', `Brain query timed out: ${op}`, {
          retryAfterMs: 500,
          timeoutMs,
          op,
        });
        this._finishRequest(requestId, err);
        if (this._status.activeRequestId === requestId) this._retire(durationMs._queryError('MEMDA_QUERY_WORKER_RETIRED', `Brain query worker retired: ${op} exceeded ${timeoutMs}ms`, { retryAfterMs: 500, causeOp: op })); // Retire only when the timed-out request is the one executing; a queued one costs nothing
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(requestId, { op, metricOp, resolve, reject, timer, requestBytes });
      this._pendingBytes += requestBytes;
      this._status.pendingClientRequests = this._pending.size;
      this._status.pendingClientBytes = this._pendingBytes;
      const message = { type: 'request', requestId, op, payload, deadlineAt, requestBytes };
      try {
        this._worker.send(message, (error) => {
          if (error) this._finishRequest(requestId, error);
        });
      } catch (err) {
        this._finishRequest(requestId, err);
      }
    });
  }

  getStatus(options = {}) {
    const status = {
      ...this._status,
      ready: this._ready,
      closed: this._closed,
      pendingClientRequests: this._pending.size,
      pendingClientBytes: this._pendingBytes,
      index: this.index,
      pid: this._worker?.pid || null,
      latencyClass: this.latencyClass,
      start_failures: this._startFailures,
      backoff_until: this._backoffUntil > Date.now() ? new Date(this._backoffUntil).toISOString() : null,
      last_start_error: this._lastStartError,
      limits: {
        maxPending: this.maxPending,
        maxQueuedBytes: this.maxQueuedBytes,
        maxRequestBytes: this.maxRequestBytes,
        maxResultBytes: this.maxResultBytes,
      },
    };
    if (options.compact !== true) return status;
    return {
      ready: status.ready,
      closed: status.closed,
      pendingClientRequests: status.pendingClientRequests,
      pendingClientBytes: status.pendingClientBytes,
      index: status.index,
      pid: status.pid,
      latencyClass: status.latencyClass,
      start_failures: status.start_failures,
      backoff_until: status.backoff_until,
      last_start_error: status.last_start_error,
      completed: Math.max(0, Number(status.completed) || 0),
      failed: Math.max(0, Number(status.failed) || 0),
      timedOut: Math.max(0, Number(status.timedOut) || 0),
      rss_bytes: Math.max(0, Number(status.rssBytes) || 0),
      heap: S.compactHeap(status.heap || status),
      memoryInventory: S.compactMemoryInventory(status.memoryInventory),
      lastSerialization: S.compactSerialization(status.lastSerialization),
    };
  }

  async close(options = {}) {
    if (this._closed) return { ok: true, alreadyClosed: true };
    this._closed = true;
    const worker = this._worker;
    if (!worker) {
      this._rejectAllPending(durationMs._queryError('MEMDA_QUERY_SERVICE_CLOSED', 'Brain query service closed'));
      return { ok: true, alreadyClosed: true };
    }
    const timeoutMs = durationMs._durationMs(options.timeoutMs, this.closeTimeoutMs, 1);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(() => durationMs._terminateChild(worker).finally(finish), timeoutMs);
      timer.unref?.();
      const onMessage = (msg) => {
        if (msg?.type !== 'closed') return;
        clearTimeout(timer);
        worker.off('message', onMessage);
        finish();
      };
      worker.on('message', onMessage);
      try { worker.send({ type: 'close' }); }
      catch {
        clearTimeout(timer);
        worker.off('message', onMessage);
        durationMs._terminateChild(worker).finally(finish);
      }
    });
    this._ready = false;
    this._worker = null;
    this._rejectAllPending(durationMs._queryError('MEMDA_QUERY_SERVICE_CLOSED', 'Brain query service closed'));
    return { ok: true };
  }

  _finishRequest(requestId, error, result, metrics = null) {
    const pending = this._pending.get(requestId);
    if (!pending) return;
    this._pending.delete(requestId);
    this._pendingBytes = Math.max(0, this._pendingBytes - pending.requestBytes);
    this._status.pendingClientRequests = this._pending.size;
    this._status.pendingClientBytes = this._pendingBytes;
    clearTimeout(pending.timer);
    if (error) {
      const err = error instanceof Error
        ? error
        : durationMs._queryError(error.code || 'MEMDA_QUERY_FAILED', error.message || String(error || 'Brain query failed'), {
          op: error.op || pending.metricOp,
          resultBytes: Number.isFinite(error.resultBytes)
            ? error.resultBytes
            : (Number.isFinite(metrics?.resultBytes) ? metrics.resultBytes : undefined),
          maxResultBytes: Number.isFinite(error.maxResultBytes) ? error.maxResultBytes : this.maxResultBytes,
        });
      if (error.retryAfterMs) err.retryAfterMs = error.retryAfterMs;
      const errorResultBytes = Number(err.resultBytes);
      if (Number.isFinite(errorResultBytes) && errorResultBytes > 0) {
        this.onResultMetric?.(pending.metricOp, errorResultBytes, this.maxResultBytes);
      }
      this._status.failed += 1;
      pending.reject(err);
      return;
    }
    const resultBytes = Number(metrics?.resultBytes) || durationMs._serializedBytes(result);
    this.onResultMetric?.(pending.metricOp, resultBytes, this.maxResultBytes);
    if (resultBytes > this.maxResultBytes) {
      this._status.rejected += 1;
      pending.reject(durationMs._queryError('MEMDA_QUERY_RESULT_TOO_LARGE', `Brain query result exceeds ${this.maxResultBytes} bytes`, {
        op: pending.metricOp,
        resultBytes,
        maxResultBytes: this.maxResultBytes,
      }));
      return;
    }
    this._status.completed += 1;
    this._status.lastResultBytes = resultBytes;
    this._status.lastMetrics = metrics || null;
    pending.resolve(result);
  }

  _rejectAllPending(err) {
    const pending = Array.from(this._pending.values());
    this._pending.clear();
    this._pendingBytes = 0;
    this._status.pendingClientRequests = 0;
    this._status.pendingClientBytes = 0;
    for (const req of pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
  }

  _retire(err) {
    const worker = this._worker;
    if (!worker || this._closed) return;
    this._ready = false;
    this._worker = null;
    this._startPromise = null;
    this._status.ready = false;
    this._rejectAllPending(err);
    durationMs._terminateChild(worker).catch(() => {});
  }
};

// Metric key for an apiRead. Every model-admin HTTP read shares the transport op
// `modelAdminRequest`, so its high-water mark and headroom incident carry the
// request route to say which route filled the envelope: the pathname without the
// query string, keeping the first four segments (/api/models/<a>/<b>) and
// collapsing anything deeper (ids) to `/*`.




S.BrainReadPoolClient = class BrainReadPoolClient {
  constructor(options = {}) {
    if (!options.dbPath) throw new Error('BrainReadPoolClient requires dbPath');
    this.dbPath = options.dbPath;
    this.workerPath = options.workerPath || path.resolve(S.__dirname, '..', 'workers', 'brain-read-worker.js');
    this.requestTimeoutMs = durationMs._durationMs(options.requestTimeoutMs, S.DEFAULT_REQUEST_TIMEOUT_MS, 1);
    this.startupTimeoutMs = durationMs._durationMs(
      options.startupTimeoutMs ?? process.env.MEMDA_BRAIN_READ_START_TIMEOUT_MS,
      S.DEFAULT_STARTUP_TIMEOUT_MS,
      100,
    );
    this.closeTimeoutMs = durationMs._durationMs(options.closeTimeoutMs, S.DEFAULT_CLOSE_TIMEOUT_MS, 1);
    this.size = durationMs._poolSize(options.size ?? process.env.MEMDA_BRAIN_READ_POOL_SIZE);
    this.logger = options.logger || console;
    this.recordIncident = typeof options.recordIncident === 'function' ? options.recordIncident : null;
    this._highWaterByOp = {};
    this._warnedOps = new Set();
    this._workers = Array.from({ length: this.size }, (_, index) => new S.BrainReadWorkerSlot({
      dbPath: this.dbPath,
      workerPath: this.workerPath,
      requestTimeoutMs: this.requestTimeoutMs,
      startupTimeoutMs: this.startupTimeoutMs,
      closeTimeoutMs: this.closeTimeoutMs,
      maxPending: options.maxPendingPerWorker,
      maxQueuedBytes: options.maxQueuedBytesPerWorker,
      maxRequestBytes: options.maxRequestBytes,
      maxResultBytes: options.maxResultBytes,
      testOps: options.testOps,
      onResultMetric: (op, resultBytes, maxResultBytes) => {
        this._recordResultMetric(op, resultBytes, maxResultBytes);
      },
      logger: this.logger,
      index,
      latencyClass: index === 0 ? 'interactive' : 'bulk',
    }));
    this._bulkRoundRobin = 0;
  }

  async start() {
    const results = await Promise.allSettled(this._workers.map((worker) => worker.start()));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      const error = failure.reason instanceof Error
        ? failure.reason
        : durationMs._queryError('MEMDA_QUERY_SERVICE_START_FAILED', String(failure.reason || 'Brain query pool failed to start'));
      // Slots that started stay ready; slots that failed are already in
      // backoff via failStart. Do not retire healthy siblings on one failure.
      throw error;
    }
    return this;
  }

  async request(op, payload = {}, options = {}) {
    if (!op) throw new Error('Brain read pool request requires op');
    return this._pickWorker(options.heavy).request(op, payload, options);
  }

  getBrainStats(options) { return this.request('getBrainStats', {}, options); }
  getApiStatusSnapshot(options) { return this.request('getApiStatusSnapshot', {}, options); }
  listMemories(payload = {}, options) { return this.request('listMemories', payload, options); }
  listChatMessages(payload = {}, options) { return this.request('listChatMessages', payload, options); }
  listSessions(payload = {}, options) { return this.request('listSessions', payload, options); }
  listRuntimeEvents(payload = {}, options) { return this.request('listRuntimeEvents', payload, options); }
  searchMemories(payload = {}, options) {
    return this.request('searchMemories', payload, { ...(options || {}), heavy: true });
  }
  apiRead(operation, payload = {}, options) {
    return this.request('apiRead', { operation, payload }, options);
  }
  brainCall(method, args = [], options) {
    return this.request('brainCall', { method, args: Array.isArray(args) ? args : [args] }, options);
  }

  async applyMemoryPressure(reason = 'rss-hard') {
    return Promise.allSettled(this._workers
      .filter(worker => worker.getStatus().ready)
      .map(worker => worker.request('memory.applyPressure', { reason }, { timeoutMs: 5000 })));
  }

  getStatus(options = {}) {
    const workers = this._workers.map((worker) => worker.getStatus(options));
    const highWaterByOp = Object.fromEntries(
      Object.entries(this._highWaterByOp)
        .sort((a, b) => b[1].resultBytes - a[1].resultBytes)
        .slice(0, 5),
    );
    return {
      size: this.size,
      processIsolated: true,
      interactiveReserved: 1,
      queuedItems: workers.reduce((sum, worker) => sum + worker.pendingClientRequests, 0),
      queuedBytes: workers.reduce((sum, worker) => sum + worker.pendingClientBytes, 0),
      highWaterByOp,
      workers,
    };
  }

  async close(options = {}) {
    await Promise.allSettled(this._workers.map((worker) => worker.close(options)));
    if (S._sharedClient === this) S._sharedClient = null;
    return { ok: true };
  }

  _pickWorker(heavy) {
    if (!heavy) return this._workers[0];
    const bulkWorkers = this._workers.slice(1);
    const ordered = bulkWorkers.slice().sort((a, b) => {
      const loadDelta = a.getStatus().pendingClientRequests - b.getStatus().pendingClientRequests;
      return loadDelta || a.index - b.index;
    });
    const leastLoad = ordered[0]?.getStatus().pendingClientRequests || 0;
    const candidates = ordered.filter((worker) => worker.getStatus().pendingClientRequests === leastLoad);
    const worker = candidates[this._bulkRoundRobin % candidates.length];
    this._bulkRoundRobin += 1;
    return worker;
  }

  _recordResultMetric(op, resultBytes, maxResultBytes) {
    if (!op || !Number.isFinite(resultBytes) || !Number.isFinite(maxResultBytes)) return;
    if (!this._highWaterByOp[op] && op.startsWith('modelAdminRequest ') && Object.keys(this._highWaterByOp).length >= MAX_METRIC_OPS) {
      op = MODEL_ADMIN_METRIC_OTHER; // bound the long-lived per-op maps
    }
    const previous = this._highWaterByOp[op];
    if (!previous || resultBytes > previous.resultBytes) {
      this._highWaterByOp[op] = { resultBytes, maxResultBytes };
    }
    if (resultBytes < maxResultBytes * 0.75 || this._warnedOps.has(op)) return;
    this._warnedOps.add(op);
    try {
      this.recordIncident?.('brain_read_result_headroom', { op, resultBytes, maxResultBytes });
    } catch (error) {
      this.logger.warn?.('[brain-read-pool] Failed to record result headroom incident:', error.message);
    }
  }
};

S._sharedClient = null;

S.__module.exports = {
  BrainReadPoolClient: S.BrainReadPoolClient,
  BrainReadWorkerSlot: S.BrainReadWorkerSlot,
  createBrainReadPoolClient: durationMs.createBrainReadPoolClient,
  setSharedBrainReadPoolClient: durationMs.setSharedBrainReadPoolClient,
  getSharedBrainReadPoolClient: durationMs.getSharedBrainReadPoolClient,
};