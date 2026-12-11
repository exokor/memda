'use strict';
const S = require('../state');
const durationMs = require('../parts/01-duration-ms');
const path = require('node:path');
const DEFAULT_POOL_SIZE = 2;
const DEFAULT_MAX_PENDING = 32;




{ const __split_t = require('node:worker_threads'); S.Worker = __split_t.Worker; }
{ const __split_t = require('../../ipc-result-codec'); S.decodeIpcResult = __split_t.decodeIpcResult; }
{ const __split_t = require('../../parent-owner-request-bridge'); S.ParentOwnerRequestBridge = __split_t.ParentOwnerRequestBridge; }

S.DEFAULT_REQUEST_TIMEOUT_MS = 120 * 1000;
S.DEFAULT_STARTUP_TIMEOUT_MS = 30 * 1000;
S.DEFAULT_CLOSE_TIMEOUT_MS = 5 * 1000;


S.DEFAULT_MAX_QUEUED_BYTES = 8 * 1024 * 1024;
S.DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
S.DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;
S.DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

S.WorkerThreadSlot = class WorkerThreadSlot {
  constructor(options = {}) {
    if (!options.workerPath) throw new Error('WorkerThreadSlot requires workerPath');
    this.name = options.name || 'worker';
    this.index = options.index || 0;
    this.workerPath = path.resolve(options.workerPath);
    this.requestTimeoutMs = durationMs._durationMs(options.requestTimeoutMs, S.DEFAULT_REQUEST_TIMEOUT_MS);
    this.startupTimeoutMs = durationMs._durationMs(options.startupTimeoutMs, S.DEFAULT_STARTUP_TIMEOUT_MS, 100);
    this.closeTimeoutMs = durationMs._durationMs(options.closeTimeoutMs, S.DEFAULT_CLOSE_TIMEOUT_MS);
    this.workerData = options.workerData || {};
    this.env = options.env || process.env;
    this.logger = options.logger || console;
    this.maxPending = durationMs._durationMs(options.maxPending, DEFAULT_MAX_PENDING, 1);
    this.maxQueuedBytes = durationMs._durationMs(options.maxQueuedBytes, S.DEFAULT_MAX_QUEUED_BYTES, 1024);
    this.maxRequestBytes = durationMs._durationMs(options.maxRequestBytes, S.DEFAULT_MAX_REQUEST_BYTES, 1024);
    this.maxResultBytes = durationMs._durationMs(options.maxResultBytes, S.DEFAULT_MAX_RESULT_BYTES, 1024);
    this.idleTimeoutMs = durationMs._durationMs(options.idleTimeoutMs, S.DEFAULT_IDLE_TIMEOUT_MS, 0);
    this.resourceLimits = options.resourceLimits || {
      maxOldGenerationSizeMb: 256,
      maxYoungGenerationSizeMb: 32,
      stackSizeMb: 4,
    };
    this.workerRequestHandler = typeof options.workerRequestHandler === 'function'
      ? options.workerRequestHandler
      : null;
    this._worker = null;
    this._startPromise = null;
    this._ready = false;
    this._closed = false;
    this._nextRequestId = 1;
    this._pending = new Map();
    this._pendingBytes = 0; this._ownerRequests = new S.ParentOwnerRequestBridge();
    this._resourceTimer = null;
    this._idleTimer = null;
    this._previousWorkerCpu = null;
    this._status = {
      ready: false,
      pendingClientRequests: 0,
      completed: 0,
      failed: 0,
      active: null,
      pending: 0,
      pendingByLane: {},
      timedOut: 0,
      lastTimeoutAt: null,
      lastTimeoutOp: null,
      rejected: 0,
      retiredIdle: 0,
    };
  }

  start() {
    if (this._closed) return Promise.reject(new Error(`${this.name} worker is closed`));
    if (this._ready) return Promise.resolve(this);
    if (this._startPromise) return this._startPromise;

    this._startPromise = new Promise((resolve, reject) => {
      const worker = new S.Worker(this.workerPath, {
        workerData: {
          ...(this.workerData || {}),
          poolName: this.name,
          slot: this.index,
          maxResultBytes: this.maxResultBytes,
        },
        env: {
          ...this.env,
          MEMDA_PROCESS_ROLE: this.env.MEMDA_PROCESS_ROLE || `${this.name}-worker`,
          MEMDA_BRAIN_OPEN: 'readonly',
        },
        resourceLimits: this.resourceLimits,
      });
      this._worker = worker;
      let startupSettled = false;
      let startupTimer = null;

      const failStart = (err) => {
        if (startupSettled) return;
        startupSettled = true;
        if (startupTimer) clearTimeout(startupTimer); this._ownerRequests.cancelSource(worker);
        this._startPromise = null;
        this._worker = null;
        this._clearSampling();
        this._status.ready = false;
        this._status.lastErrorCode = err?.code || 'MEMDA_WORKER_START_FAILED';
        try {
          worker.terminate();
        } catch {
          /* expected: Worker.terminate() throws when the thread already exited — which is the
             common way we get here (the 'error'/'exit' handler called failStart); the worker is
             gone either way and the caller still gets the rejection below */
        }
        reject(err instanceof Error ? err : durationMs._deserializeError(err, `${this.name} worker failed to start`));
      };

      worker.on('message', (msg) => {
        if (worker !== this._worker) return;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (startupSettled) return;
          startupSettled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this._ready = true;
          this._status = { ...this._status, ...(msg.status || {}), ready: true, lastErrorCode: '' };
          resolve(this);
          this._startResourceSampling(worker);
          return;
        }
        if (msg.type === 'status') {
          this._status = {
            ...this._status,
            ...(msg.status || {}),
            ready: this._ready,
            pendingClientRequests: this._pending.size,
          };
          return;
        }
        if (msg.type === 'response') {
          if (msg.error) {
            this._finishRequest(msg.requestId, msg.error, undefined, { fromWorkerResponse: true });
          } else {
            try {
              const decoded = S.decodeIpcResult(msg, { maxBytes: this.maxResultBytes });
              this._finishRequest(msg.requestId, null, decoded.result, {
                fromWorkerResponse: true,
                metrics: decoded.metrics,
              });
            } catch (error) {
              this._finishRequest(msg.requestId, durationMs._serializeError(error), undefined, { fromWorkerResponse: true });
            }
          }
          return;
        }
        if (msg.type === 'brainOwnerRequest') {
          this._handleWorkerRequest(worker, msg);
          return;
        }
        if (msg.type === 'brainOwnerCancel') { this._ownerRequests.cancel(worker, msg.requestId); return; }
        if (msg.type === 'log') {
          const level = ['debug', 'info', 'warn', 'error'].includes(msg.level) ? msg.level : 'log';
          const text = `[${this.name}#${this.index}] ${msg.message || ''}`;
          const fn = this.logger[level] || this.logger.log || console.log;
          try {
            fn.call(this.logger, text);
          } catch {
            /* expected: an injected logger's own method throws (a test spy, or a stream that
               closed during teardown); the forwarded worker log line is dropped rather than
               tearing down the message handler that also carries task results */
          }
          return;
        }
        if (msg.type === 'closed') {
          this._ownerRequests.cancelSource(worker); this._ready = false;
          this._closed = true;
          this._status.ready = false;
          this._rejectAllPending(new Error(`${this.name} worker closed`));
          return;
        }
        if (msg.type === 'fatal') {
          this._ownerRequests.cancelSource(worker); const err = durationMs._deserializeError(msg, `${this.name} worker fatal error`);
          if (!this._ready) failStart(err);
          this._rejectAllPending(err);
        }
      });

      worker.on('error', (err) => {
        if (worker !== this._worker) return;
        this._ownerRequests.cancelSource(worker);
        if (!this._ready) failStart(err);
        this._clearSampling();
        this._status.dbConnectionOpen = false;
        this._rejectAllPending(err);
      });
      worker.on('exit', (code) => {
        if (worker !== this._worker) return;
        this._ownerRequests.cancelSource(worker); const wasReady = this._ready;
        this._ready = false;
        this._worker = null;
        this._startPromise = null;
        this._clearSampling();
        this._status.ready = false;
        this._status.dbConnectionOpen = false;
        if (!this._closed) {
          const err = new Error(`${this.name} worker exited${code == null ? '' : ` with code ${code}`}`);
          err.code = 'MEMDA_WORKER_EXITED';
          if (!wasReady) failStart(err);
          this._rejectAllPending(err);
        }
      });

      startupTimer = setTimeout(() => failStart(durationMs._limitError(
        'MEMDA_WORKER_START_TIMEOUT',
        `${this.name} worker #${this.index} did not become ready within ${this.startupTimeoutMs}ms`,
        { workerSlot: this.index, timeoutMs: this.startupTimeoutMs },
      )), this.startupTimeoutMs);
      startupTimer.unref?.();
    });

    return this._startPromise;
  }

  async request(op, payload = {}, options = {}) {
    if (!op) throw new Error(`${this.name} worker request requires op`);
    const requestBytes = durationMs._serializedBytes({ op, payload });
    if (requestBytes > this.maxRequestBytes) {
      this._status.rejected += 1;
      throw durationMs._limitError('MEMDA_WORKER_REQUEST_TOO_LARGE', `${this.name} request exceeds ${this.maxRequestBytes} bytes`, {
        requestBytes,
        maxRequestBytes: this.maxRequestBytes,
      });
    }
    const assertCapacity = () => {
      if (this._pending.size < this.maxPending && this._pendingBytes + requestBytes <= this.maxQueuedBytes) return;
      this._status.rejected += 1;
      throw durationMs._limitError('MEMDA_WORKER_QUEUE_FULL', `${this.name} queue is full`, {
        retryAfterMs: 250,
        pending: this._pending.size,
        queuedBytes: this._pendingBytes,
      });
    };
    assertCapacity();
    await this.start();
    assertCapacity();
    if (!this._worker) throw new Error(`${this.name} worker is not running`);
    this._clearIdleTimer();
    const requestId = this._nextRequestId++;
    const timeoutMs = durationMs._durationMs(options.timeoutMs, this.requestTimeoutMs);
    return await new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const requestLabel = durationMs._requestLabel(op, payload);
          const rawJobName = payload && (payload.jobName || payload.job_name);
          const jobName = rawJobName ? String(rawJobName).slice(0, 120) : '';
          const err = new Error(`${this.name} worker request timed out: ${requestLabel} after ${timeoutMs}ms`);
          err.code = 'MEMDA_WORKER_REQUEST_TIMEOUT';
          err.timeoutMs = timeoutMs;
          err.op = op;
          if (jobName) err.jobName = jobName;
          err.workerSlot = this.index;
          err.pendingClientRequests = this._pending.size;
          err.details = {
            op: String(op || ''),
            jobName: rawJobName || null,
            lane: options.lane ?? null,
            priority: options.priority ?? null,
            timeoutMs,
          };
          this._status.timedOut = (this._status.timedOut || 0) + 1;
          this._status.lastTimeoutAt = new Date().toISOString();
          this._status.lastTimeoutOp = requestLabel.slice(0, 120);
          this._finishRequest(requestId, durationMs._serializeError(err));
          if (options.terminateOnTimeout === true) {
            this._retireWorker(err);
          }
        }, timeoutMs);
        timer.unref?.();
      }
      this._pending.set(requestId, { op, resolve, reject, timer, requestBytes });
      this._pendingBytes += requestBytes;
      this._status.pendingClientRequests = this._pending.size;
      this._status.pendingClientBytes = this._pendingBytes;
      try {
        this._worker.postMessage({
          type: 'request',
          requestId,
          op,
          payload,
          lane: options.lane,
          priority: options.priority,
          requestBytes,
        });
      } catch (err) {
        this._finishRequest(requestId, durationMs._serializeError(err));
      }
    });
  }

  getStatus() {
    return {
      ...this._status,
      ready: this._ready,
      closed: this._closed,
      pendingClientRequests: this._pending.size,
      pendingClientBytes: this._pendingBytes,
      index: this.index,
      name: this.name,
      limits: {
        maxPending: this.maxPending,
        maxQueuedBytes: this.maxQueuedBytes,
        maxRequestBytes: this.maxRequestBytes,
        maxResultBytes: this.maxResultBytes,
        idleTimeoutMs: this.idleTimeoutMs,
        resourceLimits: { ...this.resourceLimits },
      },
    };
  }

  setWorkerRequestHandler(handler) {
    this.workerRequestHandler = typeof handler === 'function' ? handler : null;
  }

  async close(options = {}) {
    if (this._closed) return { ok: true, alreadyClosed: true };
    const worker = this._worker;
    this._closed = true; if (worker) this._ownerRequests.cancelSource(worker);
    if (!worker) {
      this._rejectAllPending(new Error(`${this.name} worker closed`));
      return { ok: true, alreadyClosed: true };
    }
    const timeoutMs = durationMs._durationMs(options.timeoutMs, this.closeTimeoutMs);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => worker.terminate().finally(finish), timeoutMs);
        timer.unref?.();
      }
      const onMessage = (msg) => {
        if (msg?.type !== 'closed') return;
        if (timer) clearTimeout(timer);
        worker.off('message', onMessage);
        finish();
      };
      worker.on('message', onMessage);
      try { worker.postMessage({ type: 'close' }); }
      catch {
        if (timer) clearTimeout(timer);
        worker.off('message', onMessage);
        worker.terminate().finally(finish);
      }
    });
    this._ready = false;
    this._worker = null;
    this._clearSampling();
    this._clearIdleTimer();
    this._rejectAllPending(new Error(`${this.name} worker closed`));
    return { ok: true };
  }

  _finishRequest(requestId, error, result, options = {}) {
    const pending = this._pending.get(requestId);
    if (!pending) return;
    this._pending.delete(requestId);
    this._pendingBytes = Math.max(0, this._pendingBytes - (pending.requestBytes || 0));
    this._status.pendingClientRequests = this._pending.size;
    this._status.pendingClientBytes = this._pendingBytes;
    if (pending.timer) clearTimeout(pending.timer);
    if (error) {
      pending.reject(durationMs._deserializeError(error, 'Worker request failed', options));
    } else {
      const resultBytes = Number(options.metrics?.resultBytes) || durationMs._serializedBytes(result);
      if (resultBytes > this.maxResultBytes) {
        this._status.rejected += 1;
        pending.reject(durationMs._limitError('MEMDA_WORKER_RESULT_TOO_LARGE', `${this.name} result exceeds ${this.maxResultBytes} bytes`, {
          resultBytes,
          maxResultBytes: this.maxResultBytes,
        }));
      } else {
        this._status.lastResultBytes = resultBytes;
        this._status.lastSerialization = options.metrics || null;
        pending.resolve(result);
      }
    }
    if (this._pending.size === 0) this._scheduleIdleRetirement();
  }

  _rejectAllPending(err) {
    const pending = Array.from(this._pending.values());
    this._pending.clear();
    this._pendingBytes = 0;
    this._status.pendingClientRequests = 0;
    this._status.pendingClientBytes = 0;
    for (const req of pending) {
      if (req.timer) clearTimeout(req.timer);
      req.reject(err);
    }
  }

  _retireWorker(err) {
    const worker = this._worker;
    if (!worker || this._closed) return;
    this._ownerRequests.cancelSource(worker); this._ready = false;
    this._worker = null;
    this._startPromise = null;
    this._status.ready = false;
    this._status.active = null;
    this._status.pending = 0;
    this._status.running = false;
    this._status.dbConnectionOpen = false;
    this._clearSampling();
    this._clearIdleTimer();
    this._rejectAllPending(err);
    try {
      const terminated = worker.terminate();
      if (terminated && typeof terminated.catch === 'function') {
        terminated.catch(() => {
          /* expected: the terminate() promise rejects when the thread had already exited on
             its own (the usual cause of retirement); every pending task was already rejected
             above, so there is nothing left for the caller to observe */
        });
      }
    } catch {
      /* expected: Worker.terminate() throws synchronously on an already-destroyed thread;
         the worker slot is cleared regardless and callers see the retirement error */
    }
  }

  _startResourceSampling(worker) {
    this._clearSampling();
    const sample = async () => {
      if (worker !== this._worker) return;
      try {
        const [cpu, heap] = await Promise.all([
          typeof worker.cpuUsage === 'function' ? worker.cpuUsage(this._previousWorkerCpu || undefined) : null,
          typeof worker.getHeapStatistics === 'function' ? worker.getHeapStatistics() : null,
        ]);
        if (worker !== this._worker) return;
        if (cpu) {
          this._status.cpuDeltaMicros = (Number(cpu.user) || 0) + (Number(cpu.system) || 0);
          this._previousWorkerCpu = await worker.cpuUsage().catch(() => {
            /* expected: cpuUsage() rejects once the thread exits between the two reads; the
               null baseline makes the next sample an absolute (not delta) reading rather
               than reporting a bogus negative cpuDeltaMicros */
            return null;
          });
        }
        if (heap) {
          this._status.heapUsedBytes = Number(heap.used_heap_size) || 0;
          this._status.heapTotalBytes = Number(heap.total_heap_size) || 0;
          this._status.externalBytes = Number(heap.external_memory) || 0;
        }
      } catch {
        /* expected: worker.cpuUsage()/getHeapStatistics() reject once the thread exits, and
           this sampler runs on a 1s interval that can outlive it by a tick; the previous
           cpuDeltaMicros/heap*Bytes values stay in _status until _clearSampling() drops them */
      }
    };
    sample();
    this._resourceTimer = setInterval(sample, 1000);
    this._resourceTimer.unref?.();
  }

  _clearSampling() {
    if (this._resourceTimer) clearInterval(this._resourceTimer);
    this._resourceTimer = null;
    this._previousWorkerCpu = null;
  }

  _scheduleIdleRetirement() {
    this._clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || !this._worker || this._closed) return;
    this._idleTimer = setTimeout(() => {
      if (this._pending.size > 0 || !this._worker) return;
      this._status.retiredIdle += 1;
      const error = durationMs._limitError('MEMDA_WORKER_IDLE_RETIRED', `${this.name} worker retired after idle timeout`);
      this._retireWorker(error);
    }, this.idleTimeoutMs);
    this._idleTimer.unref?.();
  }

  _clearIdleTimer() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = null;
  }

  async _handleWorkerRequest(worker, msg) {
    const requestId = msg.requestId;
    const reply = (payload) => {
      try {
        if (worker === this._worker) worker.postMessage({ requestId, ...payload });
      } catch {
        /* expected: postMessage() throws when the worker's port closed while its parent
           request was being served, or when the payload is not structured-cloneable; the
           worker-side request simply never gets a reply and times out on its own deadline */
      }
    };
    const handler = this.workerRequestHandler;
    if (!handler) {
      const err = new Error(`${this.name} worker parent request is unsupported`);
      err.code = 'MEMDA_WORKER_PARENT_REQUEST_UNSUPPORTED';
      reply({ type: 'brainOwnerResponse', error: durationMs._serializeError(err) });
      return;
    }
    const response = await this._ownerRequests.invoke(worker, msg, (signal) => handler({
        type: msg.type,
        op: msg.op,
        payload: msg.payload || {},
        options: { ...(msg.options || {}), signal },
        workerName: this.name,
        workerSlot: this.index,
      }), durationMs._serializeError);
    reply({ type: 'brainOwnerResponse', ...response });
  }
};

S.WorkerThreadPool = class WorkerThreadPool {
  constructor(options = {}) {
    if (!options.workerPath) throw new Error('WorkerThreadPool requires workerPath');
    this.name = options.name || 'worker';
    this.workerPath = path.resolve(options.workerPath);
    this.size = durationMs._poolSize(options.size, options.defaultSize || DEFAULT_POOL_SIZE);
    this.requestTimeoutMs = durationMs._durationMs(options.requestTimeoutMs, S.DEFAULT_REQUEST_TIMEOUT_MS);
    this.startupTimeoutMs = durationMs._durationMs(
      options.startupTimeoutMs ?? (options.env || process.env).MEMDA_WORKER_START_TIMEOUT_MS,
      S.DEFAULT_STARTUP_TIMEOUT_MS,
      100,
    );
    this.closeTimeoutMs = durationMs._durationMs(options.closeTimeoutMs, S.DEFAULT_CLOSE_TIMEOUT_MS);
    this.workerData = options.workerData || {};
    this.env = options.env || process.env;
    this.logger = options.logger || console;
    this.maxPending = options.maxPending;
    this.maxQueuedBytes = options.maxQueuedBytes;
    this.maxRequestBytes = options.maxRequestBytes;
    this.maxResultBytes = options.maxResultBytes;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.resourceLimits = options.resourceLimits;
    this.workerRequestHandler = typeof options.workerRequestHandler === 'function'
      ? options.workerRequestHandler
      : null;
    this._roundRobin = 0;
    this._workers = Array.from({ length: this.size }, (_, index) => new S.WorkerThreadSlot({
      name: this.name,
      index,
      workerPath: this.workerPath,
      requestTimeoutMs: this.requestTimeoutMs,
      startupTimeoutMs: this.startupTimeoutMs,
      closeTimeoutMs: this.closeTimeoutMs,
      workerData: this.workerData,
      env: this.env,
      logger: this.logger,
      workerRequestHandler: this.workerRequestHandler,
      maxPending: this.maxPending,
      maxQueuedBytes: this.maxQueuedBytes,
      maxRequestBytes: this.maxRequestBytes,
      maxResultBytes: this.maxResultBytes,
      idleTimeoutMs: this.idleTimeoutMs,
      resourceLimits: this.resourceLimits,
    }));
  }

  async start() {
    const results = await Promise.allSettled(this._workers.map((worker) => worker.start()));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      const error = failure.reason instanceof Error
        ? failure.reason
        : durationMs._limitError('MEMDA_WORKER_START_FAILED', String(failure.reason || `${this.name} pool failed to start`));
      for (const worker of this._workers) worker._retireWorker(error);
      throw error;
    }
    return this;
  }

  async request(op, payload = {}, options = {}) {
    const worker = this._pickWorker(options.heavy);
    return worker.request(op, payload, options);
  }

  async broadcast(op, payload = {}, options = {}) {
    const results = await Promise.allSettled(
      this._workers.map((worker) => worker.request(op, payload, options))
    );
    return results.map((entry, index) => {
      if (entry.status === 'fulfilled') return { index, ok: true, result: entry.value };
      return { index, ok: false, error: entry.reason?.message || String(entry.reason) };
    });
  }

  getStatus(options = {}) {
    const workerLoads = this._workers.map((worker) => this._workerLoadStatus(worker));
    const loads = workerLoads.map((worker) => worker.load);
    const queuedOrRunning = loads.reduce((sum, n) => sum + n, 0);
    const compact = options.compact === true;
    return {
      name: this.name,
      started: this._workers.length > 0,
      size: this.size,
      busy: loads.filter((n) => n > 0).length,
      queuedOrRunning,
      available: Math.max(0, this.size - queuedOrRunning),
      staleStatusCount: workerLoads.filter((worker) => worker.staleRunning).length,
      workers: compact ? [] : this._workers.map((worker, index) => ({
        ...worker.getStatus(),
        load: workerLoads[index].load,
        staleRunning: workerLoads[index].staleRunning,
      })),
    };
  }

  async close(options = {}) {
    await Promise.allSettled(this._workers.map((worker) => worker.close(options)));
    return { ok: true };
  }

  /**
   * zombie-heal ladder rung 1: terminate every IDLE worker in this
   * lane (pendingClientRequests === 0), leaving workers with in-flight
   * requests untouched so those promises still resolve/reject normally.
   * Retired workers restart lazily on their next request() via
   * WorkerThreadSlot.start() — this is a recycle, not a permanent close.
   */
  retireIdleWorkers() {
    let retired = 0;
    let skippedBusy = 0;
    for (const worker of this._workers) {
      const status = worker.getStatus();
      if (!status.ready) continue; // never started / already down — nothing to recycle
      if ((status.pendingClientRequests || 0) > 0) { skippedBusy += 1; continue; }
      worker._retireWorker(durationMs._limitError('MEMDA_WORKER_ZOMBIE_RECYCLED', `${this.name} worker recycled (zombie-heal)`));
      retired += 1;
    }
    return { retired, skippedBusy };
  }

  setWorkerRequestHandler(handler) {
    this.workerRequestHandler = typeof handler === 'function' ? handler : null;
    for (const worker of this._workers) worker.setWorkerRequestHandler(this.workerRequestHandler);
  }

  _pickWorker(heavy) {
    if (heavy) {
      return this._workers
        .slice()
        .sort((a, b) => this._workerLoadScore(a) - this._workerLoadScore(b) || a.index - b.index)[0];
    }
    const worker = this._workers[this._roundRobin % this._workers.length];
    this._roundRobin += 1;
    return worker;
  }

  _workerLoadScore(worker) {
    return this._workerLoadStatus(worker).load;
  }

  _workerLoadStatus(worker) {
    const status = worker.getStatus();
    const clientPending = Number(status.pendingClientRequests) || 0;
    if (clientPending > 0) {
      return { load: clientPending, staleRunning: false };
    }

    const workerPending = Number(status.pending) || 0;
    const workerActive = status.active ? 1 : 0;
    const staleRunning = Boolean(status.running && !status.active && workerPending === 0);
    return {
      load: workerActive + workerPending,
      staleRunning,
    };
  }
};

S.__module.exports = {
  WorkerThreadPool: S.WorkerThreadPool,
  WorkerThreadSlot: S.WorkerThreadSlot,
  _durationMs: durationMs._durationMs,
  _poolSize: durationMs._poolSize,
  _deserializeError: durationMs._deserializeError,
};