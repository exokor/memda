'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');
const { decodeIpcResult } = require('./ipc-result-codec');
const { defaultArtifactAuthority } = require('./artifact-authority');
const { ParentOwnerRequestBridge } = require('./parent-owner-request-bridge');
const runtimeExecutionContext = require('./runtime-execution-context');
const { getMemoryProfile } = require('@memda/shared/memory-profile');
const { forkExecArgv } = require('@memda/shared/worker-heap-options');

const DEFAULT_MAX_PENDING = 8;
const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 1000;
const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024;
const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;

function bytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
  catch { return Number.POSITIVE_INFINITY; }
}

function errorWithCode(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function deserialize(error) {
  return errorWithCode(error?.code || 'MEMDA_RUNTIME_PROCESS_FAILED', error?.message || String(error), {
    outcome: error?.outcome,
    retryAfterMs: error?.retryAfterMs,
  });
}

class RuntimeProcessPool {
  constructor(options = {}) {
    this.workerPath = path.resolve(options.workerPath || path.join(__dirname, '..', 'workers', 'runtime-worker.js'));
    this.env = options.env || process.env;
    this.requestTimeoutMs = Math.max(1000, Number(options.requestTimeoutMs) || 180000);
    this.startupTimeoutMs = Math.max(100, Number(
      options.startupTimeoutMs ?? this.env.MEMDA_RUNTIME_PROCESS_START_TIMEOUT_MS,
    ) || DEFAULT_STARTUP_TIMEOUT_MS);
    this.idleTimeoutMs = Math.max(50, Number(options.idleTimeoutMs) || 5 * 60 * 1000);
    // Optional per-arm idle window (a scheduler pool's cadence-derived one, see
    // runtime-worker-policy.js schedulerChildIdleTimeoutMs); read each time the child goes idle.
    this.idleTimeoutFn = typeof options.idleTimeoutFn === 'function' ? options.idleTimeoutFn : null;
    this.maxPending = Math.max(1, Number(options.maxPending) || DEFAULT_MAX_PENDING);
    this.maxQueuedBytes = Math.max(1024, Number(options.maxQueuedBytes) || DEFAULT_MAX_QUEUED_BYTES);
    this.maxRequestBytes = Math.max(1024, Number(options.maxRequestBytes) || DEFAULT_MAX_REQUEST_BYTES);
    this.maxResultBytes = Math.max(1024, Number(options.maxResultBytes) || DEFAULT_MAX_RESULT_BYTES);
    this.workerRequestHandler = typeof options.workerRequestHandler === 'function' ? options.workerRequestHandler : null;
    this.testOps = options.testOps === true;
    this.role = String(options.role || 'memda-runtime-process');
    this.poolName = String(options.poolName || 'memda-runtime:db-process');
    this.maxOldSpaceMb = Math.max(64, Number(options.maxOldSpaceMb) || 384);
    this.artifactAuthorityBootstrap = options.artifactAuthorityBootstrap || defaultArtifactAuthority.workerBootstrap();
    this.child = null;
    this.ownerRequests = new ParentOwnerRequestBridge();
    this.retiringChildren = new Set();
    this.startPromise = null;
    this.startGeneration = null;
    this.nextRequestId = 1;
    this.pending = new Map();
    this.pendingBytes = 0;
    this.startingCount = 0;
    this.startingBytes = 0;
    this.startingRequests = new Set();
    this.idleTimer = null;
    this.cancelGraceMs = Math.max(1, Number(options.cancelGraceMs) || 5000);
    this.setTimeoutFn = options.setTimeoutFn || setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
    this.closed = false;
    this.status = { ready: false, pid: null, completed: 0, failed: 0, timedOut: 0, retiredIdle: 0 };
  }

  async start() {
    if (this.closed) throw errorWithCode('MEMDA_RUNTIME_PROCESS_CLOSED', 'Runtime process pool is closed');
    if (this.status.ready && this.child?.connected) return this;
    if (this.startPromise) return this.startPromise;
    const generation = Symbol('runtime-process-start');
    this.startGeneration = generation;
    this.startPromise = new Promise((resolve, reject) => {
      const data = {
        role: this.role,
        poolName: this.poolName,
        slot: 0,
        maxResultBytes: this.maxResultBytes,
        maxPending: this.maxPending,
        maxQueuedBytes: this.maxQueuedBytes,
        maxRequestBytes: this.maxRequestBytes,
        testOps: this.testOps,
      };
      const childEnv = {
        ...this.env,
        MEMDA_PROCESS_ROLE: this.role,
        MEMDA_BRAIN_OPEN: 'readonly',
        MEMDA_RUNTIME_WORKER_DATA: JSON.stringify(data),
        MEMDA_DB_SHADOW_SAMPLE: '0',
      };
      delete childEnv.CTM_PROCESS_ROLE;
      const forkedAt = Date.now();
      // (memda.dbProcess / memda.toolProcess): the profile's heap flag is merged into the
      // execArgv this pool already passes; an existing --max-old-space-size is never duplicated.
      const heapRole = String(this.poolName).includes('tool-process') ? 'memda.toolProcess' : 'memda.dbProcess';
      const child = fork(this.workerPath, [], {
        cwd: path.resolve(__dirname, '..'),
        env: childEnv,
        execArgv: forkExecArgv(heapRole, [`--max-old-space-size=${this.maxOldSpaceMb}`], getMemoryProfile({ env: this.env })),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
      });
      this.child = child;
      this.status.pid = child.pid || null;
      let startupSettled = false;
      let startupTimer = null;
      const isCurrentGeneration = () => this.child === child && this.startGeneration === generation;
      const failStart = (error) => {
        if (startupSettled) return;
        startupSettled = true;
        if (startupTimer) this.clearTimeoutFn(startupTimer);
        if (isCurrentGeneration()) {
          this.startPromise = null;
          this.startGeneration = null;
          this.child = null;
          this.status.ready = false;
          this.status.pid = null;
          this.status.dbConnectionOpen = false;
          this.status.lastErrorCode = error?.code || 'MEMDA_RUNTIME_PROCESS_START_FAILED';
        }
        this.ownerRequests.cancelSource(child);
        try {
          child.kill('SIGKILL');
        } catch {
          /* expected: ChildProcess.kill() throws (EPERM/ESRCH) when the child already exited —
             the usual route into failStart is its own 'error'/'exit' event; the child is gone
             either way and the caller still gets the rejection below */
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      child.on('message', (message) => this._onMessage(child, message, (value) => {
        if (startupSettled || !isCurrentGeneration()) return;
        startupSettled = true;
        if (startupTimer) this.clearTimeoutFn(startupTimer);
        this.status.lastErrorCode = '';
        resolve(value);
      }, failStart, generation));
      child.on('error', (error) => {
        if (!isCurrentGeneration()) {
          failStart(error);
          return;
        }
        this.ownerRequests.cancelSource(child);
        failStart(error);
        this.status.dbConnectionOpen = false;
        this._failAll(error);
      });
      child.on('exit', (code, signal) => {
        this.retiringChildren.delete(child);
        this.ownerRequests.cancelSource(child);
        const error = errorWithCode('MEMDA_RUNTIME_PROCESS_EXITED', `${this.poolName} exited (${code ?? signal ?? 'unknown'})`);
        // Carry the exit cause so the job breaker can tell a self-inflicted
        // signal crash (SIGABRT/SIGSEGV/…) from an external kill (SIGKILL/SIGTERM).
        error.signal = signal || null;
        error.exitCode = code ?? null;
        error.childUptimeMs = Math.max(0, Date.now() - forkedAt); // boot_job_incomplete child_uptime_ms
        if (!isCurrentGeneration()) {
          failStart(error);
          return;
        }
        if (startupSettled) {
          this.child = null;
          this.startPromise = null;
          this.startGeneration = null;
          this.status.ready = false;
          this.status.pid = null;
          this.status.lastErrorCode = error.code;
        } else {
          failStart(error);
        }
        this.status.dbConnectionOpen = false;
        this._failAll(error);
      });
      startupTimer = this.setTimeoutFn(() => failStart(errorWithCode(
        'MEMDA_RUNTIME_PROCESS_START_TIMEOUT',
        `${this.poolName} did not become ready within ${this.startupTimeoutMs}ms`,
      )), this.startupTimeoutMs);
      startupTimer.unref?.();
      try {
        child.send({ type: 'permission-authority-init', authority: this.artifactAuthorityBootstrap });
      } catch (error) {
        failStart(error);
      }
    });
    return this.startPromise;
  }

  request(op, payload = {}, options = {}) {
    const context = runtimeExecutionContext.current();
    const signals = [...new Set([options.signal, context?.signal].filter((signal) => signal && typeof signal.addEventListener === 'function'))];
    const signal = signals.length > 1 && typeof AbortSignal?.any === 'function' ? AbortSignal.any(signals) : signals[0] || null;
    if (signal?.aborted) return Promise.reject(errorWithCode('ABORT_ERR', `${this.poolName} request aborted: ${op}`));
    const requestBytes = bytes({ op, payload });
    if (requestBytes > this.maxRequestBytes) return Promise.reject(errorWithCode('MEMDA_RUNTIME_PROCESS_REQUEST_TOO_LARGE', 'Runtime process request is too large'));
    if (this.pending.size + this.startingCount >= this.maxPending || this.pendingBytes + this.startingBytes + requestBytes > this.maxQueuedBytes) {
      return Promise.reject(errorWithCode('MEMDA_RUNTIME_PROCESS_QUEUE_FULL', `${this.poolName} queue is full`, { retryAfterMs: 500 }));
    }
    this.startingCount += 1;
    this.startingBytes += requestBytes;
    return new Promise((resolve, reject) => {
      const enqueuedAt = Date.now();
      const timeoutMs = Math.max(1, Number(options.timeoutMs) || this.requestTimeoutMs);
      const candidateDeadlines = [enqueuedAt + timeoutMs, options.deadlineAt, context?.deadlineAt]
        .filter((deadlineAt) => deadlineAt !== undefined && deadlineAt !== null)
        .map(Number);
      if (candidateDeadlines.some((deadlineAt) => !Number.isFinite(deadlineAt))) {
        this.startingCount -= 1;
        this.startingBytes -= requestBytes;
        reject(errorWithCode('MEMDA_RUNTIME_PROCESS_DEADLINE_INVALID', 'Runtime process deadline must be finite'));
        return;
      }
      const deadlineAt = Math.min(...candidateDeadlines);
      if (deadlineAt <= enqueuedAt) {
        this.startingCount -= 1;
        this.startingBytes -= requestBytes;
        const error = errorWithCode('MEMDA_RUNTIME_PROCESS_TIMEOUT', `${this.poolName} deadline expired: ${op}`);
        error.outcome = 'cancelled_before_start';
        reject(error);
        return;
      }
      const record = {
        requestId: null, op, payload, requestBytes, resolve, reject, signals,
        onAbort: null, timer: null, onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
        phase: 'starting', child: null, settled: false, deadlineAt, enqueuedAt, dispatchedAt: null,
      };
      payload = null;
      record.onAbort = () => {
        const error = errorWithCode('ABORT_ERR', `${this.poolName} request aborted: ${record.op || op}`);
        this._cancelRequest(record, error);
      };
      for (const source of signals) source.addEventListener('abort', record.onAbort, { once: true });
      this.startingRequests.add(record);
      this._clearIdle();
      if (signals.some((source) => source.aborted)) {
        record.onAbort();
        return;
      }
      record.timer = this.setTimeoutFn(() => {
        this.status.timedOut += 1;
        const error = errorWithCode('MEMDA_RUNTIME_PROCESS_TIMEOUT', `${this.poolName} timed out: ${record.op || op}`);
        error.outcome = record.phase === 'starting' ? 'cancelled_before_start' : 'commit_unknown';
        this._attachTimeoutContext(record, error);
        this._cancelRequest(record, error);
      }, Math.max(0, deadlineAt - enqueuedAt));
      record.timer.unref?.();
      let startup;
      try {
        startup = this.start();
      } catch (error) {
        this._failStarting(record, error);
        return;
      }
      Promise.resolve(startup).then(
        () => this._dispatchStarting(record),
        (error) => this._failStarting(record, error),
      );
    });
  }

  // A timeout carries where the time
  // went, read from the request record — queued (enqueue -> dispatch) vs running in the
  // child (dispatch -> timeout) — so the fleet can tell a hang from a long job. The
  // scheduler keeps it (lib/scheduler.js _attachSchedulerTelemetryContext spreads any
  // existing telemetryContext) and telemetry.trackError copies it into the row meta.
  _attachTimeoutContext(record, error) {
    const at = Date.now();
    const dispatchedAt = record.dispatchedAt ?? null;
    error.telemetryContext = {
      ...(error.telemetryContext && typeof error.telemetryContext === 'object' ? error.telemetryContext : {}),
      outcome: error.outcome,
      phase: record.phase,
      queue_ms: Math.max(0, (dispatchedAt ?? at) - record.enqueuedAt),
      run_ms: dispatchedAt == null ? 0 : Math.max(0, at - dispatchedAt),
      child_started: record.child != null || this.status.ready === true,
    };
    return error;
  }

  _releaseStarting(record) {
    if (!this.startingRequests.delete(record)) return false;
    this.startingCount = Math.max(0, this.startingCount - 1);
    this.startingBytes = Math.max(0, this.startingBytes - record.requestBytes);
    return true;
  }

  _clearRequestCaller(record) {
    if (record.timer) this.clearTimeoutFn(record.timer);
    record.timer = null;
    for (const signal of record.signals || []) signal.removeEventListener('abort', record.onAbort);
    record.signals = [];
    record.onAbort = null;
    record.onProgress = null;
  }

  _cancelRequest(record, error) {
    if (record.settled) return;
    if (record.phase === 'starting') {
      this._releaseStarting(record);
      this._clearRequestCaller(record);
      record.op = null;
      record.payload = null;
      record.settled = true;
      if (!error.outcome) error.outcome = 'cancelled_before_start';
      record.reject(error);
      record.reject = null;
      record.resolve = null;
      if (this.startingRequests.size === 0 && this.pending.size === 0) this._armIdle();
      return;
    }
    const requestId = record.requestId;
    const pending = this.pending.get(requestId);
    if (!pending || pending !== record) return;
    if (!error.outcome) error.outcome = 'commit_unknown';
    this._settleCaller(requestId, error, undefined, undefined, pending);
    try { record.child?.send({ type: 'cancel', requestId }); } catch { /* expected: an already-retired child cannot receive its cooperative cancel frame */ }
  }

  _failStarting(record, error) {
    if (record.phase !== 'starting' || record.settled) return;
    if (!(error instanceof Error)) error = errorWithCode('MEMDA_RUNTIME_PROCESS_START_FAILED', String(error));
    this._releaseStarting(record);
    this._clearRequestCaller(record);
    record.op = null;
    record.payload = null;
    record.settled = true;
    error.outcome = 'failed_before_start';
    record.reject(error);
    record.reject = null;
    record.resolve = null;
    if (this.startingRequests.size === 0 && this.pending.size === 0) this._armIdle();
  }

  _dispatchStarting(record) {
    if (record.phase !== 'starting' || record.settled) return;
    if (record.signals.some((signal) => signal.aborted)) {
      this._cancelRequest(record, errorWithCode('ABORT_ERR', `${this.poolName} request aborted before dispatch: ${record.op || 'request'}`));
      return;
    }
    if (Date.now() >= record.deadlineAt) {
      this.status.timedOut += 1;
      const error = errorWithCode('MEMDA_RUNTIME_PROCESS_TIMEOUT', `${this.poolName} deadline expired before dispatch`);
      error.outcome = 'cancelled_before_start';
      this._attachTimeoutContext(record, error);
      this._cancelRequest(record, error);
      return;
    }
    const child = this.child;
    if (this.closed || !child || !this.status.ready || !child.connected) {
      this._failStarting(record, errorWithCode('MEMDA_RUNTIME_PROCESS_START_FAILED', `${this.poolName} is not ready`));
      return;
    }
    this._releaseStarting(record);
    const requestId = this.nextRequestId++;
    record.requestId = requestId;
    record.child = child;
    record.phase = 'sent';
    record.dispatchedAt = Date.now();
    this.pending.set(requestId, record);
    this.pendingBytes += record.requestBytes;
    this._clearIdle();
    const op = record.op;
    const payload = record.payload;
    record.op = null;
    record.payload = null;
    try {
      if (child !== this.child || !child.connected || !this.status.ready || this.pending.get(requestId) !== record || record.settled) {
        this._finish(requestId, errorWithCode('MEMDA_RUNTIME_PROCESS_START_FAILED', `${this.poolName} child changed before dispatch`));
        return;
      }
      child.send({ type: 'request', requestId, op, payload, requestBytes: record.requestBytes, deadlineAt: record.deadlineAt });
    } catch (error) {
      this._finish(requestId, error);
    }
  }

  _onMessage(child, message, resolveStart, rejectStart, generation = this.startGeneration) {
    if (child !== this.child || generation !== this.startGeneration || !message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      this.status = { ...this.status, ...(message.status || {}), ready: true, pid: child.pid || null };
      resolveStart(this);
    } else if (message.type === 'status') {
      this.status = { ...this.status, ...(message.status || {}), ready: this.status.ready, pid: child.pid || null };
    } else if (message.type === 'response') {
      if (message.error) {
        this._finish(message.requestId, deserialize(message.error));
      } else {
        try {
          const decoded = decodeIpcResult(message, { maxBytes: this.maxResultBytes });
          this._finish(message.requestId, null, decoded.result, decoded.metrics);
        } catch (error) {
          this._finish(message.requestId, errorWithCode(
            'MEMDA_RUNTIME_PROCESS_RESULT_TOO_LARGE', error.message,
            { resultBytes: error.resultBytes, maxResultBytes: this.maxResultBytes },
          ));
        }
      }
    } else if (message.type === 'progress') {
      const pending = this.pending.get(message.requestId);
      if (pending?.onProgress && !pending.settled) {
        try {
          pending.onProgress(message.item);
        } catch {
          /* expected: the caller-supplied onProgress callback throws; a progress item is
             advisory, so it is dropped and the request still settles on its own
             'result'/'error' message rather than the whole IPC handler unwinding */
        }
      }
    } else if (message.type === 'brainOwnerRequest') {
      this._handleOwnerRequest(child, message);
    } else if (message.type === 'brainOwnerCancel') {
      this.ownerRequests.cancel(child, message.requestId);
    } else if (message.type === 'fatal') {
      this.ownerRequests.cancelSource(child);
      const error = deserialize(message);
      rejectStart(error);
      this._failAll(error);
    } else if (message.type === 'closed') {
      this.status.ready = false;
    }
  }

  async _handleOwnerRequest(child, message) {
    const reply = (payload) => {
      try {
        if (child === this.child) child.send({ type: 'brainOwnerResponse', requestId: message.requestId, ...payload });
      } catch {
        /* expected: ChildProcess.send() throws ERR_IPC_CHANNEL_CLOSED when the child's IPC
           channel closed while its owner request was being served; the child-side request
           never gets a reply and fails on its own deadline */
      }
    };
    if (!this.workerRequestHandler) return reply({ error: { code: 'MEMDA_WORKER_PARENT_REQUEST_UNSUPPORTED', message: 'Owner bridge unavailable' } });
    reply(await this.ownerRequests.invoke(child, message, (signal) => this.workerRequestHandler({
        type: message.type,
        op: message.op,
        payload: message.payload || {},
        options: { ...(message.options || {}), signal },
        workerName: this.poolName,
        workerSlot: 0,
      })));
  }

  _finish(requestId, error, result, metrics) {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    if (pending.graceTimer) this.clearTimeoutFn(pending.graceTimer);
    this.pendingBytes = Math.max(0, this.pendingBytes - pending.requestBytes);
    this._settleCaller(requestId, error, result, metrics, pending);
    if (this.pending.size === 0) this._armIdle();
  }

  _settleCaller(requestId, error, result, metrics, suppliedPending = null) {
    const pending = suppliedPending || this.pending.get(requestId);
    if (!pending || pending.settled) return;
    pending.settled = true;
    this._clearRequestCaller(pending);
    if (error) {
      this.status.failed += 1;
      pending.reject(error);
    } else {
      this.status.completed += 1;
      this.status.lastMetrics = metrics || null;
      pending.resolve(result);
    }
    pending.reject = null;
    pending.resolve = null;
    if (error && pending.child && !pending.graceTimer && !this.closed && this.pending.get(requestId) === pending) {
      const capturedChild = pending.child;
      pending.graceTimer = this.setTimeoutFn(() => {
        if (this.child !== capturedChild || !this.pending.has(requestId)) return;
        const unknown = errorWithCode('MEMDA_RUNTIME_PROCESS_CANCEL_GRACE_EXPIRED', `${this.poolName} cancellation grace expired`);
        unknown.outcome = 'commit_unknown';
        this._retire(unknown);
      }, this.cancelGraceMs);
      pending.graceTimer.unref?.();
    }
  }

  _failAll(error) {
    for (const requestId of Array.from(this.pending.keys())) this._finish(requestId, error);
  }

  _armIdle() {
    this._clearIdle();
    if (this.closed || !this.child || !this.status.ready || this.pending.size > 0 || this.startingRequests.size > 0) return;
    const idleChild = this.child;
    const idleGeneration = this.startGeneration;
    const idleMs = this._idleWindowMs();
    this.status.idleTimeoutMs = idleMs;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.child !== idleChild || this.startGeneration !== idleGeneration
        || this.pending.size > 0 || this.startingRequests.size > 0) return;
      this.status.retiredIdle += 1;
      this._retire();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  _idleWindowMs() {
    if (!this.idleTimeoutFn) return this.idleTimeoutMs;
    const value = Number(this.idleTimeoutFn());
    // A non-positive or non-numeric answer falls back to the static timeout (pre-cadence behaviour).
    return Number.isFinite(value) && value > 0 ? Math.max(50, Math.min(this.idleTimeoutMs, value)) : this.idleTimeoutMs;
  }

  _clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  _retire(error = null) {
    const child = this.child;
    if (child) this.retiringChildren.add(child);
    if (child) this.ownerRequests.cancelSource(child);
    this.child = null;
    this.startPromise = null;
    this.startGeneration = null;
    this.status.ready = false;
    this.status.pid = null;
    this.status.dbConnectionOpen = false;
    this._failStartingRequests(error || errorWithCode('MEMDA_RUNTIME_PROCESS_START_FAILED', `${this.poolName} retired during startup`));
    if (error) this._failAll(error);
    if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* expected: kill() throws ESRCH when the child already exited — retirement is often
           triggered by that exit; the pool slot is cleared and every pending request was
           already rejected by _failAll above */
      }
    }
  }

  getStatus() {
    return {
      ...this.status,
      role: this.role,
      poolName: this.poolName,
      processIsolated: true,
      pendingClientRequests: this.pending.size,
      pendingClientBytes: this.pendingBytes,
      startingCount: this.startingCount,
      startingBytes: this.startingBytes,
      startupConnectionReserved: this.child && !this.status.ready && this.startingCount > 0 ? 1 : 0,
      retiringConnections: this.retiringChildren.size,
      limits: { maxPending: this.maxPending, maxQueuedBytes: this.maxQueuedBytes, maxRequestBytes: this.maxRequestBytes, maxResultBytes: this.maxResultBytes },
    };
  }

  async close() {
    this.closed = true;
    this._clearIdle();
    this._failAll(errorWithCode('MEMDA_RUNTIME_PROCESS_CLOSED', 'Runtime process pool closed'));
    this._failStartingRequests(errorWithCode('MEMDA_RUNTIME_PROCESS_CLOSED', 'Runtime process pool closed'));
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.startGeneration = null;
    this.status.ready = false;
    this.status.pid = null;
    if (!child) return { ok: true };
    this.ownerRequests.cancelSource(child);
    this.child = null;
    try {
      child.send({ type: 'close' });
    } catch {
      /* expected: send() throws ERR_IPC_CHANNEL_CLOSED when the child already exited; the
         graceful-close request is moot and the wait below resolves immediately on 'exit' */
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* expected: kill() throws ESRCH if the child died in the 1s window without the
             'exit' listener having fired yet; resolve() below ends close() either way */
        }
        resolve();
      }, 1000);
      timer.unref?.();
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    return { ok: true };
  }

  _failStartingRequests(error) {
    for (const record of Array.from(this.startingRequests)) this._failStarting(record, errorWithCode(
      error.code || 'MEMDA_RUNTIME_PROCESS_START_FAILED', error.message,
    ));
  }
}

module.exports = { RuntimeProcessPool };
