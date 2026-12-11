'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');
const { getReadPoolOp, getUndeclaredReadPoolOpError } = require('./read-pool-op-registry');
const { hydrateCleanupError } = require('./worker-error-metadata');
const { captureHistoryReaderContext } = require('./read-pool-history-context');
const { isolateAbortedError } = require('./read-pool-isolation');

function _workerError(value, op) {
  const error = new Error(value?.message || `bulk read operation failed: ${op}`);
  if (value?.code) error.code = value.code;
  if (value?.stack) error.stack = value.stack;
  const cleanupError = hydrateCleanupError(value?.cleanupError);
  if (cleanupError) error.cleanupError = cleanupError;
  return error;
}

function _abortError(signal, message = 'bulk read request aborted') {
  const reason = signal?.reason;
  const error = new Error(reason instanceof Error ? reason.message : String(reason || message));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  if (reason instanceof Error) error.cause = reason;
  return error;
}

// A deliberate recycle the
// client caused FOR ONE REQUEST (a per-request timeout, or a worker-observed deadline) must not read
// as a fatal abort to a co-tenant that did nothing wrong. `terminate(reason, { culpritRequestId })`
// records that recycle; `_onExit` rejects every OTHER pending request with this typed, retryable
// error instead of the generic exit error (and, for an isolated op, instead of the
// CTM_READ_POOL_ISOLATE_ABORTED that feeds the pool's memory-death counter). A spontaneous crash and
// a close()/idle/manual terminate keep the earlier rejection unchanged.
function _peerRecycledError(op) {
  return Object.assign(new Error(`bulk read service recycled for a peer request: ${op}`), {
    code: 'CTM_BULK_PEER_RECYCLED',
    retryable: true,
  });
}

function _awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(_abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener?.('abort', onAbort);
      reject(_abortError(signal));
    };
    signal.addEventListener?.('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener?.('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener?.('abort', onAbort); reject(error); },
    );
  });
}

// This client forks a separate process (bulk-read-service-process.js) whose sole job
// is to spawn a resourceLimits-capped Worker for giant-session reads. `options.resourceLimits
// || {}` used to fall through to an EMPTY object — an empty resourceLimits means Node's
// uncapped ~4GB old-gen default, a second uncapped isolate that breaches under the same
// rebuild pressure that kills the 512MB db-owner worker. The real
// caller (read-pool-client.js) always passes its own capped resourceLimits object through, so
// this is belt-and-braces: never let the DEFAULT be uncapped, whatever the caller does.
const DEFAULT_BULK_READ_OLD_MB = 192;
const DEFAULT_BULK_READ_YOUNG_MB = 48;

function _resolveBulkResourceLimits(options = {}) {
  const provided = options.resourceLimits;
  const providedOldGenMb = Number(provided?.maxOldGenerationSizeMb);
  if (provided && typeof provided === 'object' && Number.isFinite(providedOldGenMb) && providedOldGenMb > 0) {
    // Caller supplied a real cap (e.g. CtmReadPoolClient's own capped resourceLimits) — use it
    // as-is, unchanged from before this fix.
    return provided;
  }
  // No caller-supplied cap, or an empty/incomplete object: build an explicit cap. Only the
  // DEFAULT changes here — env/options overrides still work exactly as documented.
  return {
    ...(provided && typeof provided === 'object' ? provided : {}),
    maxOldGenerationSizeMb: Math.max(64, Number(options.maxOldGenerationSizeMb ?? process.env.CTM_BULK_READ_OLD_MB) || DEFAULT_BULK_READ_OLD_MB),
    maxYoungGenerationSizeMb: Math.max(16, Number(options.maxYoungGenerationSizeMb ?? process.env.CTM_BULK_READ_YOUNG_MB) || DEFAULT_BULK_READ_YOUNG_MB),
  };
}

class BulkReadServiceClient {
  // Immutable bootstrap identity for this bulk service, captured ONCE from constructor
  // options (see lib/read-pool-history-context.js). Private: it is forwarded to the child
  // process as a fixed JSON argv element, never exposed as a public field and never read
  // from a request payload. The same captured value covers every child generation,
  // including the respawn after terminate().
  #historyReaderContext;

  constructor(options = {}) {
    this.#historyReaderContext = captureHistoryReaderContext(options.historyReaderContext);
    this.processPath = options.processPath || path.join(__dirname, '..', 'workers', 'bulk-read-service-process.js');
    this.forkFn = options.forkFn || fork;
    // The read-pool pool forwards the breadcrumb dir so the child's inner worker writes
    // under the same directory the parent thread workers use (a test may point it at a tmp dir).
    this.breadcrumbDir = typeof options.breadcrumbDir === 'string' ? options.breadcrumbDir : '';
    this.requestTimeoutMs = Math.max(100, Number(options.requestTimeoutMs) || 30_000);
    // Every refork of this child is a fork() of the
    // 2-3 GB server, which blocks the main thread on Linux. A short refork interval
    // costs a full fork of that server, so an idle child now stays up for 10 min of no reads.
    this.idleMs = Math.max(100, Number(options.idleMs ?? process.env.CTM_BULK_IDLE_MS) || 600_000);
    this.terminateForceMs = Math.max(10, Number(options.terminateForceMs) || 1500);
    this.terminateFailureMs = Math.max(
      this.terminateForceMs + 10,
      Number(options.terminateFailureMs) || 3000,
    );
    this.maxQueue = Math.max(1, Number(options.maxQueue ?? process.env.CTM_BULK_QUEUE_MAX) || 128);
    this.maxQueueBytes = Math.max(
      1,
      Number(options.maxQueueBytes ?? process.env.CTM_BULK_QUEUE_MAX_BYTES) || 64 * 1024 * 1024,
    );
    this.resourceLimits = _resolveBulkResourceLimits(options);
    this.child = null;
    this._readyPromise = null;
    this._readyResolve = null;
    this._readyReject = null;
    this._pending = new Map();
    this._nextRequestId = 1;
    this._admitted = 0;
    this._admittedBytes = 0;
    this._terminatingPromise = null;
    this._idleTimer = null;
    // The recycle the CLIENT deliberately caused, so _onExit can tell a co-tenant from
    // a genuine crash. `{ child, reason, culpritRequestId }`, set by terminate() only when a caller
    // names the request that forced the recycle (a peer timeout / worker deadline).
    this._recycle = null;
    this._closed = false;
    this._status = {
      circuit: 'idle',
      pid: 0,
      memory: { rss: 0, heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 },
      worker: null,
      workerStatus: null,
      responseCount: 0,
      responseBytes: 0,
      peakResponseBytes: 0,
      inputBytes: 0,
      peakInputBytes: 0,
      peakAdmittedBytes: 0,
      queueByteRejects: 0,
      timeoutTerminations: 0,
      restartCount: 0,
      exits: 0,
      terminated: 0,
      terminationFailures: 0,
      lastError: '',
    };
  }

  // True after terminate() failed to end the prior process: the service refuses new work until it exits.
  isQuarantined() {
    return this._status.circuit === 'open';
  }

  async start() {
    if (this._closed) throw new Error('bulk read service is closed');
    if (this._terminatingPromise) {
      const result = await this._terminatingPromise;
      if (!result?.terminated && this.child) {
        const error = new Error('bulk read service could not terminate the prior process');
        error.code = 'CTM_BULK_TERMINATE_FAILED';
        throw error;
      }
      return await this.start();
    }
    if (this.child && this.isQuarantined()) {
      const error = new Error('bulk read service is quarantined until the prior process exits');
      error.code = 'CTM_BULK_TERMINATE_FAILED';
      throw error;
    }
    if (this.child?.connected && this._status.circuit === 'closed') return this;
    if (this._readyPromise) return this._readyPromise;
    this._clearIdleTimer();
    this._readyPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
    // The child's optional bootstrap argument is exactly one element -- a JSON string of the
    // fixed one-field scalar context -- or nothing at all. It carries no caller payload and
    // no credential, and argv/env/IPC/serialization are otherwise untouched.
    const historyReaderArgs = this.#historyReaderContext ? [JSON.stringify(this.#historyReaderContext)] : [];
    // Argv[2] stays the history context; argv[3] is the breadcrumb dir wrapper (the child
    // computes its own pid-based per-worker file). Only emitted when a dir is configured, so with the
    // feature off the child's argv is byte-identical to before.
    const breadcrumbArgs = this.breadcrumbDir
      ? [historyReaderArgs[0] || '', JSON.stringify({ dir: this.breadcrumbDir })]
      : historyReaderArgs;
    const child = this.forkFn(this.processPath, breadcrumbArgs, {
      env: {
        ...process.env,
        CTM_BULK_READ_CHILD: '1',
        CTM_BULK_RESOURCE_LIMITS: JSON.stringify(this.resourceLimits),
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'advanced',
    });
    this.child = child;
    this._status.pid = Number(child.pid) || 0;
    this._status.circuit = 'starting';
    this._status.restartCount += 1;
    child.on('message', (message) => this._onMessage(child, message));
    child.on('error', (error) => this._onError(child, error));
    child.on('exit', (code, signal) => this._onExit(child, code, signal));
    return this._readyPromise;
  }

  async request(op, payload = {}, options = {}) {
    if (options.signal?.aborted) throw _abortError(options.signal);
    const inputBytes = Math.max(0, Number(options.inputBytes) || 0);
    // The queue byte budget counts INPUT bytes only. An isolated
    // op's declared output bound is NOT reserved here -- it is already enforced in the child (the
    // streaming framer throws CTM_READ_POOL_OUTPUT_TOO_LARGE while encoding, and _onMessage checks
    // the pending entry's maxOutputBytes on the reply). Reserving output bytes here would refuse a
    // second concurrent op (or any batch op with input) while one 64 MiB-declared op was in flight.
    if (this._admitted >= this.maxQueue) {
      const error = new Error(`bulk read queue is full: ${op}`);
      error.code = 'QUEUE_FULL';
      throw error;
    }
    if (this._admittedBytes + inputBytes > this.maxQueueBytes) {
      this._status.queueByteRejects += 1;
      const error = new Error(`bulk read queue byte budget exceeded: ${op}`);
      error.code = 'QUEUE_BYTES_FULL';
      throw error;
    }
    this._admitted += 1;
    this._admittedBytes += inputBytes;
    this._status.peakAdmittedBytes = Math.max(this._status.peakAdmittedBytes, this._admittedBytes);
    try {
      return await this._request(op, payload, options);
    } finally {
      this._admitted = Math.max(0, this._admitted - 1);
      this._admittedBytes = Math.max(0, this._admittedBytes - inputBytes);
    }
  }

  async _request(op, payload = {}, options = {}) {
    // An isolated op carries its own declared output bound (the caller has already
    // resolved the op's declaration, incl. the gated test-only op). This bound is used ONLY to size
    // the reply check / child framing -- it is NOT reserved against the queue byte budget (see
    // request()). A batch op has none, so its declaration comes from the registry exactly as before.
    const declaration = getReadPoolOp(op)
      || (Number(options.maxOutputBytes) > 0 ? Object.freeze({ maxOutputBytes: Number(options.maxOutputBytes) }) : null);
    if (!declaration) throw getUndeclaredReadPoolOpError(op);
    await _awaitWithAbort(this.start(), options.signal);
    if (options.signal?.aborted) throw _abortError(options.signal);
    const child = this.child;
    if (!child?.connected) throw new Error('bulk read service unavailable');
    this._clearIdleTimer();
    const requestId = `bulk-${this._nextRequestId++}`;
    const requestedTimeoutMs = Number(options.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
      ? Math.max(1, Math.trunc(requestedTimeoutMs))
      : this.requestTimeoutMs;
    const inputBytes = Math.max(0, Number(options.inputBytes) || 0);
    this._status.inputBytes += inputBytes;
    this._status.peakInputBytes = Math.max(this._status.peakInputBytes, inputBytes);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._takePending(requestId);
        if (!pending) return;
        const error = new Error(`bulk read request timed out: ${op}`);
        error.code = 'CTM_BULK_TIMEOUT';
        this._status.timeoutTerminations += 1;
        // A timed-out native read may ignore cooperative cancellation. The bulk
        // process is the isolation boundary, so recycle it before admitting the
        // next generation instead of trusting a possibly wedged worker.
        // Name this request as the culprit so _onExit can reject any CO-TENANT with the
        // retryable CTM_BULK_PEER_RECYCLED rather than a fatal-abort error it did not earn.
        this.terminate('request-timeout', { culpritRequestId: requestId }).then(
          () => reject(error),
          () => reject(error),
        );
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(requestId, {
        op,
        resolve,
        reject,
        timer,
        maxOutputBytes: declaration.maxOutputBytes,
        // Mark the in-flight op as process-isolated, so a child death rejects it with the
        // typed CTM_READ_POOL_ISOLATE_ABORTED (below) instead of the generic exit error.
        isolated: options.isolation === 'process',
        signal: options.signal,
        abortHandler: null,
      });
      if (options.signal) {
        const abortHandler = () => {
          const pending = this._takePending(requestId);
          if (!pending) return;
          try { child.send({ type: 'cancel', requestId }); } catch { /* expected: child exited concurrently; pending state is already settled */ }
          reject(_abortError(options.signal));
          this._scheduleIdleExit();
        };
        this._pending.get(requestId).abortHandler = abortHandler;
        options.signal.addEventListener?.('abort', abortHandler, { once: true });
        if (options.signal.aborted) {
          abortHandler();
          return;
        }
      }
      try {
        child.send({
          type: 'request', requestId, op, payload,
          deadline: Date.now() + timeoutMs,
          requestClass: 'batch',
          priority: 'low',
          coalesceKey: String(options.coalesceKey || ''),
          maxOutputBytes: declaration.maxOutputBytes,
        });
      } catch (error) {
        this._takePending(requestId);
        reject(error);
      }
    });
  }

  _takePending(requestId) {
    const pending = this._pending.get(requestId);
    if (!pending) return null;
    this._pending.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler);
    return pending;
  }

  _onMessage(child, message) {
    if (child !== this.child) return;
    if (!message || typeof message !== 'object') return;
    this._mergeStatus(message);
    if (message.type === 'ready') {
      this._status.circuit = 'closed';
      const resolve = this._readyResolve;
      this._readyPromise = null;
      this._readyResolve = null;
      this._readyReject = null;
      resolve?.(this);
      // A request can abort while sharing the startup promise. Once the child
      // becomes ready, retire it on the normal idle lifecycle if no surviving
      // caller dispatched work; a concurrent caller clears this timer when it
      // installs its pending request.
      this._scheduleIdleExit();
      return;
    }
    if (message.type !== 'response') return;
    const pending = this._takePending(message.requestId);
    if (!pending) return;
    const buffer = Buffer.isBuffer(message.resultBuffer)
      ? message.resultBuffer
      : message.resultBuffer ? Buffer.from(message.resultBuffer) : null;
    const bytes = buffer ? buffer.length : Math.max(0, Number(message.serializedBytes) || 0);
    this._status.responseCount += 1;
    this._status.responseBytes += bytes;
    this._status.peakResponseBytes = Math.max(this._status.peakResponseBytes, bytes);
    if (bytes > pending.maxOutputBytes) {
      const error = new Error(`bulk read output exceeds declared byte bound: ${pending.op}`);
      error.code = 'CTM_READ_POOL_OUTPUT_TOO_LARGE';
      pending.reject(error);
      this._scheduleIdleExit();
      return;
    }
    if (message.error) {
      const workerError = _workerError(message.error, pending.op);
      if (workerError.code === 'CTM_READ_POOL_REQUEST_EXPIRED') {
        const error = new Error(`bulk read request timed out: ${pending.op}`);
        error.code = 'CTM_BULK_TIMEOUT';
        this._status.timeoutTerminations += 1;
        // The worker and parent share a deadline. IPC latency means the worker
        // can observe expiry just before the parent's timer. Treat both races
        // as the same isolation event and never reuse that process generation.
        // This is the same deliberate, request-caused recycle as the parent-timer path,
        // so a co-tenant pending in this child gets CTM_BULK_PEER_RECYCLED, not a fatal-abort error.
        this.terminate('worker-deadline', { culpritRequestId: message.requestId }).then(
          () => pending.reject(error),
          () => pending.reject(error),
        );
        return;
      }
      pending.reject(workerError);
      this._scheduleIdleExit();
      return;
    }
    if (buffer && message.framedJson) {
      const { decodeFramedJson } = require('./framed-json-codec');
      decodeFramedJson(buffer, (frame) => JSON.parse(frame)).then(pending.resolve, pending.reject)
        .finally(() => this._scheduleIdleExit());
      return;
    }
    // Non-framed byte delivery mirrors the ordinary read-pool worker handle: the worker's
    // existing object metadata rides along under __resultMetadata, and an absent/null metadata
    // keeps today's exact { __resultBuffer } shape.
    pending.resolve(buffer
      ? {
        __resultBuffer: buffer,
        ...(message.resultMetadata && typeof message.resultMetadata === 'object'
          ? { __resultMetadata: message.resultMetadata }
          : {}),
      }
      : message.result);
    this._scheduleIdleExit();
  }

  _mergeStatus(message) {
    if (message.processMemory && typeof message.processMemory === 'object') {
      this._status.memory = { ...this._status.memory, ...message.processMemory };
    }
    if (message.workerTelemetry) this._status.worker = message.workerTelemetry;
    if (message.workerStatus && typeof message.workerStatus === 'object') {
      this._status.workerStatus = { ...message.workerStatus };
    }
  }

  _onError(child, error) {
    if (child !== this.child) return;
    this._status.lastError = error?.message || String(error || 'bulk read service error');
  }

  _onExit(child, code, signal) {
    if (child !== this.child) return;
    this.child = null;
    this._status.pid = 0;
    this._status.circuit = this._closed ? 'closed' : 'idle';
    this._status.exits += 1;
    const error = new Error(`bulk read service exited code=${code ?? ''} signal=${signal ?? ''}`.trim());
    this._status.lastError = this._closed ? '' : error.message;
    this._readyReject?.(error);
    this._readyPromise = null;
    this._readyResolve = null;
    this._readyReject = null;
    // This exit belongs to the child the CLIENT deliberately recycled for a named
    // request (a peer timeout / worker deadline) -- not a crash. Read it once for this generation and
    // clear it, so a later spontaneous exit is never misclassified.
    const recycle = this._recycle && this._recycle.child === child ? this._recycle : null;
    this._recycle = null;
    for (const [requestId, pending] of this._pending) {
      this._takePending(requestId);
      if (recycle) {
        // A deliberate recycle NEVER produces a fatal-abort error. The culprit (already settled by
        // its own timeout path in every current caller) keeps the generic exit error; any co-tenant
        // gets the retryable CTM_BULK_PEER_RECYCLED, which the isolated route retries once.
        pending.reject(requestId === recycle.culpritRequestId ? error : _peerRecycledError(pending.op));
        continue;
      }
      // An IN-FLIGHT isolated op rejects with the typed abort carrying the child's exit
      // code/signal, so the pool can tell a fatal abort (SIGABRT / rc 134) from an ordinary exit and
      // feed its memory-death counter. Every other pending op keeps the generic rejection unchanged.
      pending.reject(pending.isolated
        ? isolateAbortedError({ op: pending.op, exitCode: code, signal })
        : error);
    }
  }

  _clearIdleTimer() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = null;
  }

  _scheduleIdleExit() {
    if (this._pending.size > 0 || !this.child?.connected || this._closed) return;
    this._clearIdleTimer();
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._pending.size === 0) this.terminate('idle').catch(() => {});
    }, this.idleMs);
    this._idleTimer.unref?.();
  }

  async terminate(reason = 'manual', options = {}) {
    if (this._terminatingPromise) return await this._terminatingPromise;
    const child = this.child;
    if (!child) return { terminated: false };
    this._clearIdleTimer();
    this._status.terminated += 1;
    this._status.circuit = 'terminating';
    // A caller that names the request which forced this recycle marks it DELIBERATE and
    // request-caused. Only these two fields decide the _onExit classification; a close()/idle/manual
    // terminate (no `culpritRequestId` key) and a spontaneous crash both leave `_recycle` null.
    if (options && Object.prototype.hasOwnProperty.call(options, 'culpritRequestId')) {
      this._recycle = {
        child,
        reason,
        culpritRequestId: options.culpritRequestId == null ? null : String(options.culpritRequestId),
      };
    }
    this._terminatingPromise = new Promise((resolve) => {
      let settled = false;
      let forceTimer = null;
      let failureTimer = null;
      const finish = (terminated) => {
        if (settled) return;
        settled = true;
        if (forceTimer) clearTimeout(forceTimer);
        if (failureTimer) clearTimeout(failureTimer);
        if (!terminated) {
          this._status.terminationFailures += 1;
          this._status.circuit = 'open';
          // The child never exited, so this generation is not classified by a recycle: drop the
          // record rather than let a later, unrelated exit inherit "deliberate".
          if (this._recycle?.child === child) this._recycle = null;
        }
        resolve({ terminated, reason });
      };
      child.once('exit', () => finish(true));
      forceTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, this.terminateForceMs);
      forceTimer.unref?.();
      failureTimer = setTimeout(() => finish(false), this.terminateFailureMs);
      failureTimer.unref?.();
      try { child.kill('SIGTERM'); } catch { finish(false); }
    });
    try {
      return await this._terminatingPromise;
    } finally {
      this._terminatingPromise = null;
    }
  }

  getStatus() {
    return {
      ...this._status,
      pending: this._pending.size,
      admitted: this._admitted,
      admittedBytes: this._admittedBytes,
      maxQueue: this.maxQueue,
      maxQueueBytes: this.maxQueueBytes,
      idleMs: this.idleMs,
    };
  }

  async close() {
    this._closed = true;
    this._clearIdleTimer();
    await this.terminate('close');
    this._status.circuit = 'closed';
  }
}

function createBulkReadServiceClient(options = {}) {
  return new BulkReadServiceClient(options);
}

module.exports = {
  BulkReadServiceClient,
  createBulkReadServiceClient,
  _resolveBulkResourceLimitsForTests: _resolveBulkResourceLimits,
  _workerErrorForTests: _workerError,
};
