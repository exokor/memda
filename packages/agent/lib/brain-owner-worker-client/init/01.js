'use strict';
const S = require('../state');
const unwrapBrain = require('../parts/01-unwrap-brain');
const path = require('node:path');
const DEFAULT_DEGRADE_AFTER_TIMEOUTS = 3;




{ const __split_t = require('node:child_process'); S.fork = __split_t.fork; }
{ const __split_t = require('node:worker_threads'); S.Worker = __split_t.Worker; }
{ const __split_t = require('../../status-projection'); S.compactHeap = __split_t.compactHeap; S.compactMemoryInventory = __split_t.compactMemoryInventory; S.compactSerialization = __split_t.compactSerialization; }
{ const __split_t = require('../../ipc-result-codec'); S.decodeIpcResult = __split_t.decodeIpcResult; }
{ const __split_t = require('../../brain-owner-env'); S.buildOwnerEnv = __split_t.buildOwnerEnv; }
{ const __split_t = require('../../brain-owner-work-queue'); S.DEFAULT_MAX_PENDING_REQUESTS = __split_t.DEFAULT_MAX_PENDING_REQUESTS; S.DEFAULT_MAX_PENDING_BYTES = __split_t.DEFAULT_MAX_PENDING_BYTES; S.compactOwnerWorkStatus = __split_t.compactOwnerWorkStatus; }
{ const __split_t = require('../../brain-owner-request'); S.requestOwnerWork = __split_t.requestOwnerWork; }
{ const __split_t = require('../../brain-owner-signal-drain'); S.createOwnerShutdownHandler = __split_t.createOwnerShutdownHandler; }

S.DEFAULT_OWNER_PATH = path.resolve(S.__dirname, '..', 'workers', 'brain-owner-worker.js');
S.DEFAULT_REQUEST_TIMEOUT_MS = 30 * 1000;
S.DEFAULT_STARTUP_TIMEOUT_MS = 60 * 1000;
S.DEFAULT_CLOSE_TIMEOUT_MS = 5 * 1000;

S.DEFAULT_DEGRADE_COOLDOWN_MS = 5 * 1000;
S.DEFAULT_MAX_IPC_BYTES = 8 * 1024 * 1024;

// How many bytes of a forked worker's stderr the parent keeps. A worker that dies before its first
// message (a `MODULE_NOT_FOUND` at load, say) reports nothing over IPC, so without this the parent
// logs only `exited with code 1` and the reason is invisible.


S.BrainOwnerWorkerClient = class BrainOwnerWorkerClient {
  constructor(options = {}) {
    if (!options.dbPath) throw new Error('BrainOwnerWorkerClient requires dbPath');
    this.dbPath = options.dbPath;
    this.readClient = options.readClient || null;
    this.workerPath = options.workerPath || S.DEFAULT_OWNER_PATH;
    this.transport = options.transport
      || (path.resolve(this.workerPath) === S.DEFAULT_OWNER_PATH ? 'process' : 'worker');
    this.initDb = options.initDb !== false;
    this.maxIpcBytes = unwrapBrain._durationMs(options.maxIpcBytes, S.DEFAULT_MAX_IPC_BYTES, 1024);
    this.maxPendingRequests = unwrapBrain._durationMs(options.maxPendingRequests, S.DEFAULT_MAX_PENDING_REQUESTS, 1);
    this.maxPendingBytes = unwrapBrain._durationMs(options.maxPendingBytes, S.DEFAULT_MAX_PENDING_BYTES, 1024);
    this.requestTimeoutMs = unwrapBrain._durationMs(options.requestTimeoutMs, S.DEFAULT_REQUEST_TIMEOUT_MS);
    this.startupTimeoutMs = unwrapBrain._durationMs(
      options.startupTimeoutMs ?? process.env.MEMDA_BRAIN_OWNER_START_TIMEOUT_MS,
      S.DEFAULT_STARTUP_TIMEOUT_MS,
      100,
    );
    this.closeTimeoutMs = unwrapBrain._durationMs(options.closeTimeoutMs, S.DEFAULT_CLOSE_TIMEOUT_MS);
    this.logger = options.logger || console;
    // The daemon-side hook for the owner worker's 'schema-moved' message —
    // agent.js wires this to its exempt self-restart exit (see packages/agent/agent.js).
    this.onSchemaMoved = typeof options.onSchemaMoved === 'function' ? options.onSchemaMoved : null;
    this.onShutdownRequest = typeof options.onShutdownRequest === 'function' ? options.onShutdownRequest : null; // see brain-owner-signal-drain.js
    this._degradeAfter = Math.max(1, unwrapBrain._durationMs(
      options.degradeAfterTimeouts ?? process.env.MEMDA_BRAIN_OWNER_WORKER_DEGRADE_AFTER,
      DEFAULT_DEGRADE_AFTER_TIMEOUTS,
      1
    ));
    this._degradeCooldownMs = unwrapBrain._durationMs(
      options.degradeCooldownMs ?? process.env.MEMDA_BRAIN_OWNER_WORKER_DEGRADE_COOLDOWN_MS,
      S.DEFAULT_DEGRADE_COOLDOWN_MS
    );

    this._worker = null;
    this._startPromise = null;
    this._ready = false;
    this._closed = false;
    this._nextRequestId = 1;
    this._ownerGeneration = 0;
    this._pending = new Map();
    this._pendingBytes = 0;
    this._consecutiveTimeouts = 0;
    this._degradedUntil = 0;
    this._closeAck = null;
    this._closeResult = null;
    this._status = {
      ready: false,
      pendingClientRequests: 0,
      workerPending: 0,
      workerActive: null,
      completed: 0,
      failed: 0,
    };
  }

  start() {
    if (this._closed) return Promise.reject(new Error('Brain owner worker client is closed'));
    if (this._ready) return Promise.resolve(this);
    if (this._startPromise) return this._startPromise;

    this._startPromise = new Promise((resolve, reject) => {
      const workerEnv = S.buildOwnerEnv(this.dbPath, this.initDb);
      workerEnv.MEMDA_BRAIN_OWNER_MAX_RESULT_BYTES = String(this.maxIpcBytes);
      const worker = this.transport === 'process'
        ? unwrapBrain._spawnOwnerProcess(this.workerPath, workerEnv, this.logger)
        : new S.Worker(this.workerPath, {
          workerData: {
            dbPath: this.dbPath,
            initDb: this.initDb,
          },
          env: workerEnv,
        });
      this._worker = worker;
      this._ownerGeneration += 1;
      const ownerGeneration = this._ownerGeneration;
      const ownsWorker = () => this._worker === worker && this._ownerGeneration === ownerGeneration;
      const handleOwnerShutdownRequest = S.createOwnerShutdownHandler(this);
      let startupSettled = false;
      let startupTimer = null;

      const failStart = (err) => {
        if (startupSettled) return;
        startupSettled = true;
        if (startupTimer) clearTimeout(startupTimer);
        if (ownsWorker()) {
          this._startPromise = null;
          this._worker = null;
          this._status.ready = false;
          this._status.lastErrorCode = err?.code || 'MEMDA_BRAIN_OWNER_WORKER_START_FAILED';
        }
        try { worker.terminate(); } catch {}
        reject(err instanceof Error ? err : new Error(String(err || 'Brain owner worker failed to start')));
      };

      worker.on('message', (msg) => {
        if (!ownsWorker()) return;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (startupSettled) return;
          startupSettled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this._ready = true;
          this._status = {
            ...this._status,
            ...(msg.status || {}),
            ready: true,
            lastErrorCode: '',
            pendingClientRequests: this._pending.size,
          };
          // This bootstrap is sent before any request can leave start(); it keeps
          // test-tunable bounds out of the production environment surface.
          worker.postMessage({ type: 'bootstrap', ownerGeneration, limits: {
            maxPendingRequests: this.maxPendingRequests,
            maxPendingBytes: this.maxPendingBytes,
          } });
          resolve(this);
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
          if (msg.ownerGeneration != null && msg.ownerGeneration !== ownerGeneration) return;
          if (msg.error) {
            this._finishRequest(msg.requestId, msg.error);
          } else {
            try {
              const decoded = S.decodeIpcResult(msg, { maxBytes: this.maxIpcBytes });
              this._finishRequest(msg.requestId, null, decoded.result, decoded.metrics);
            } catch (error) {
              error.code = 'MEMDA_BRAIN_OWNER_IPC_TOO_LARGE';
              this._finishRequest(msg.requestId, error);
            }
          }
          return;
        }
        if (msg.type === 'closed') {
          this._ready = false;
          this._closed = true;
          this._status.ready = false;
          this._closeAck = msg;
          return;
        }
        if (msg.type === 'fatal') {
          const err = new Error(msg.message || msg.error || 'Brain owner worker fatal error');
          err.code = msg.code || 'MEMDA_BRAIN_OWNER_WORKER_FATAL';
          if (!this._ready) failStart(err);
          this._rejectAllPending(err);
          return;
        }
        if (msg.type === 'shutdown-request') {
          handleOwnerShutdownRequest(msg.signal);
          return;
        }
        if (msg.type === 'log' && this.logger && typeof this.logger[msg.level || 'log'] === 'function') {
          this.logger[msg.level || 'log'](`[memda-brain-worker] ${msg.message || ''}`);
        }
        if (msg.type === 'schema-moved') {
          // The owner already de-dupes per nowVersion before sending — this is
          // strictly one 'schema-moved' per nowVersion, forwarded as-is.
          if (this.logger && typeof this.logger.error === 'function') {
            this.logger.error(`[memda-brain-worker] brain schema moved under running code: boot=${msg.bootVersion} now=${msg.nowVersion}`);
          }
          if (this.onSchemaMoved) {
            try { this.onSchemaMoved({ bootVersion: msg.bootVersion, nowVersion: msg.nowVersion }); } catch { /* expected: the daemon's own exempt-exit hook throwing must not crash the worker's message pump — the process is already on its way out via that hook's own exit call */ }
          }
        }
      });

      worker.on('error', (err) => {
        if (!ownsWorker()) return;
        if (!this._ready) failStart(err);
        this._rejectAllPending(err);
      });
      worker.on('exit', (code, signal) => {
        if (!ownsWorker()) return;
        const wasReady = this._ready;
        this._ready = false;
        this._worker = null;
        this._startPromise = null;
        this._status = {
          ...this._status,
          ready: false,
          pendingClientRequests: this._pending.size,
          lastExitCode: code,
          // The real signal, never invented — worker_threads passes
          // no signal, so that transport reports null.
          lastExitSignal: signal ?? null,
        };
        if (!this._closed) {
          const suffix = signal ? ` on ${signal}` : (code === 0 ? ' unexpectedly' : ` with code ${code}`);
          const err = new Error(`Brain owner worker exited${suffix}`);
          err.code = 'MEMDA_BRAIN_OWNER_WORKER_EXITED';
          err.exitCode = code;
          err.exitSignal = signal ?? null;
          if (!wasReady) failStart(err);
          this._rejectAllPending(err);
        }
      });

      startupTimer = setTimeout(() => {
        const err = new Error(`Brain owner worker did not become ready within ${this.startupTimeoutMs}ms`);
        err.code = 'MEMDA_BRAIN_OWNER_WORKER_START_TIMEOUT';
        failStart(err);
      }, this.startupTimeoutMs);
      startupTimer.unref?.();
    });

    return this._startPromise;
  }

  isDegraded() {
    return Date.now() < this._degradedUntil;
  }

  request(op, payload = {}, options = {}) {
    if (!op) return Promise.reject(new Error('Brain owner worker request requires op'));
    if (options.bestEffort && this.isDegraded()) {
      const err = new Error(`Brain owner worker degraded; skipped best-effort op: ${op}`);
      err.code = 'MEMDA_BRAIN_OWNER_WORKER_DEGRADED';
      return Promise.reject(err);
    }
    return S.requestOwnerWork(this, op, payload, options);
  }

  insertChatMessage(payload, options) {
    return this.request('insertChatMessage', payload, options);
  }
  insertMemory(payload, options) {
    return this.request('insertMemory', payload, options);
  }
  persistCodingJournal(entry, options) {
    return this.request('persistCodingJournal', { entry: entry || {} }, options);
  }
  getProjectJournalMemories(repoKey, { recentLimit = 5 } = {}, options) {
    return this.request('getProjectJournalMemories', { repoKey, recentLimit }, options);
  }
  markMemoriesRecalled(ids, { recallId } = {}, options) {
    return this.request('markMemoriesRecalled', {
      ids: [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))].slice(0, 100),
      recallId: String(recallId || ''),
    }, options);
  }
  prepareCodingSessionWorkingSet(payload, options) {
    return this.request('prepareCodingSessionWorkingSet', payload || {}, options);
  }
  updateCodingSessionWorkingSet(sessionKey, mutation, options) {
    return this.request('updateCodingSessionWorkingSet', {
      sessionKey: String(sessionKey || ''),
      mutation: mutation && typeof mutation === 'object' ? mutation : {},
    }, options);
  }
  insertMemoryBatch(memories, options) {
    return this.request('insertMemoryBatch', { memories: Array.isArray(memories) ? memories : [] }, options);
  }
  insertMemoryIndexBatch(entries, options) {
    return this.request('insertMemoryIndexBatch', { entries: Array.isArray(entries) ? entries : [] }, options);
  }
  setKv(key, value, options) {
    return this.request('setKv', { key, value }, options);
  }
  setKvBatch(entries, options) {
    return this.request('setKvBatch', { entries: Array.isArray(entries) ? entries : [] }, options);
  }
  upsertCheckpoint(loopName, data, options) {
    return this.request('upsertCheckpoint', { loopName, data: data || {} }, options);
  }
  upsertSession(payload, options) {
    return this.request('upsertSession', payload, options);
  }
  upsertSchedulerJobState(payload, options) {
    return this.request('upsertSchedulerJobState', payload, options);
  }
  upsertSchedulerJobStates(states, options) {
    return this.request('upsertSchedulerJobStates', { states: Array.isArray(states) ? states : [] }, options);
  }
  getBrainStats(options) {
    return this.request('getBrainStats', {}, options);
  }

  checkpointWal(mode = 'PASSIVE', options) {
    return this.request('checkpointWal', {
      mode,
      verifiedQuiet: options?.verifiedQuiet === true,
    }, options);
  }

  optimizePlanner(options = {}) {
    return this.request('optimizePlanner', { full: options.full === true }, options);
  }

  brainCall(method, args = [], options) {
    const argList = Array.isArray(args) ? args : [args];
    return this.request('brainCall', { method, args: argList }, options);
  }
  async appendTurnLedgerEvent(event, options) { return unwrapBrain.unwrapBrainCallResult(await this.brainCall('appendTurnLedgerEvent', [event], options)); }
  async acknowledgeTurnLedgerOutboxThrough(sessionId, turnId, seq, destination = 'transport', options) { return unwrapBrain.unwrapBrainCallResult(await this.brainCall('acknowledgeTurnLedgerOutboxThrough', [sessionId, turnId, seq, destination], options)); }
  async markTurnLedgerOutboxDelivered(eventId, destination = 'transport', options) { return unwrapBrain.unwrapBrainCallResult(await this.brainCall('markTurnLedgerOutboxDelivered', [eventId, destination], options)); }
  async recordTurnLedgerOutboxFailure(eventId, destination, error, options) {
    const message = error?.message || String(error || 'unknown delivery failure');
    return unwrapBrain.unwrapBrainCallResult(await this.brainCall('recordTurnLedgerOutboxFailure', [eventId, destination, message], options));
  }

  upsertPersonaForPerson(persona, options) {
    return this.request('upsertPersonaForPerson', { persona }, options);
  }

  startTrainingRun(payload, options) {
    return this.request('startTrainingRun', payload || {}, options);
  }

  setBrainMetadata(key, value, options) {
    return this.request('setBrainMetadata', { key, value }, options);
  }

  setFallbackPrimary(selection, options) {
    return this.request('setFallbackPrimary', selection || {}, options);
  }

  rebuildModelIdentity(payload, options) {
    return this.request('rebuildModelIdentity', payload || {}, options);
  }

  createBackup(label, options) {
    return this.request('createBackup', { label }, options);
  }

  drain(options) {
    return this.request('drain', {}, options);
  }

  applyMemoryPressure(reason = 'rss-hard', options = {}) {
    if (!this.getStatus().ready) return Promise.resolve({ skipped: true, reason: 'not-started' });
    return this.request('memory.applyPressure', { reason }, { timeoutMs: 5000, ...options });
  }

  // The op currently holding the single owner, from the last posted worker status.
  getActiveHolder() {
    const s = this._status;
    if (!s || s.running !== true) return null;
    const method = s.activeMethod || s.activeOp;
    if (!method || s.activeStartedAt == null) return null;
    return { method, startedAt: s.activeStartedAt };
  }

  getStatus(options = {}) {
    const status = {
      ...this._status,
      activeAgeMs: this._status.activeStartedAt == null ? null : Math.max(0, Date.now() - this._status.activeStartedAt),
      ready: this._ready,
      closed: this._closed,
      pendingClientRequests: this._pending.size,
      pendingClientBytes: this._pendingBytes,
      degraded: this.isDegraded(),
      consecutiveTimeouts: this._consecutiveTimeouts,
      dbPath: this.dbPath,
      transport: this.transport,
    };
    if (options.compact !== true) return status;
    return {
      ready: status.ready,
      closed: status.closed,
      degraded: status.degraded,
      pendingClientRequests: status.pendingClientRequests,
      pendingClientBytes: Math.max(0, Number(status.pendingClientBytes) || 0),
      workerPending: Math.max(0, Number(status.workerPending) || 0),
      workerActive: status.running === true || status.workerActive === true,
      ...S.compactOwnerWorkStatus(status),
      activeAgeMs: status.activeAgeMs,
      pending: Math.max(0, Number(status.pending) || 0),
      maxDepth: Math.max(1, Number(status.maxDepth) || 1),
      completed: Math.max(0, Number(status.completed) || 0),
      failed: Math.max(0, Number(status.failed) || 0),
      consecutiveTimeouts: status.consecutiveTimeouts,
      rss_bytes: Math.max(0, Number(status.rssBytes) || 0),
      heap: S.compactHeap(status.heap || status),
      memoryInventory: S.compactMemoryInventory(status.memoryInventory),
      lastSerialization: S.compactSerialization(status.lastSerialization),
      transport: status.transport,
    };
  }

  async close(options = {}) {
    if (this._closed) {
      if (S._sharedClient === this) S._sharedClient = null;
      return this._closeResult || {
        ok: true, alreadyClosed: true, forced: false, dropped: 0, drained: 0, succeeded: 0, failed: 0,
      };
    }
    const worker = this._worker;
    this._closed = true;
    if (!worker) {
      const dropped = this._pending.size;
      this._rejectAllPending(new Error('Brain owner worker closed'));
      if (S._sharedClient === this) S._sharedClient = null;
      this._closeResult = {
        ok: true, alreadyClosed: true, forced: false, dropped, drained: 0, succeeded: 0, failed: 0,
      };
      return this._closeResult;
    }
    for (const [requestId, request] of this._pending) {
      if (!request.sent) {
        this._finishRequest(requestId, new Error('Brain owner worker closed before request start'));
      }
    }
    const timeoutMs = unwrapBrain._durationMs(options.timeoutMs, this.closeTimeoutMs);
    const pendingAtClose = this._pending.size;
    let forced = false;
    let dropped = 0;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('exit', onExit);
        resolve();
      };
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          forced = true;
          dropped = this._pending.size;
          worker.terminate().finally(finish);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      const onMessage = (msg) => {
        if (msg?.type !== 'closed') return;
        this._closeAck = msg;
        // The worker closes its DB before this acknowledgement, then closes its
        // message port on the next turn. Wait for `exit` so callers can remove
        // temp directories or let a test child process finish deterministically.
      };
      const onExit = () => {
        if (!this._closeAck && this._pending.size) {
          forced = true;
          dropped = this._pending.size;
        }
        finish();
      };
      worker.on('message', onMessage);
      worker.once('exit', onExit);
      try { worker.postMessage({ type: 'close' }); }
      catch {
        forced = true;
        dropped = this._pending.size;
        worker.terminate().finally(finish);
      }
    });
    this._ready = false;
    this._worker = null;
    this._rejectAllPending(new Error('Brain owner worker closed'));
    if (S._sharedClient === this) S._sharedClient = null;
    const totalDropped = Math.max(dropped, Number(this._closeAck?.dropped) || 0);
    const fallbackDrained = Math.max(0, pendingAtClose - totalDropped);
    const ackSucceeded = Number(this._closeAck?.succeeded);
    const ackFailed = Number(this._closeAck?.failed);
    const succeeded = Number.isFinite(ackSucceeded) ? Math.max(0, ackSucceeded) : fallbackDrained;
    const failedDuringClose = Number.isFinite(ackFailed) ? Math.max(0, ackFailed) : 0;
    this._closeResult = {
      ok: true,
      forced,
      dropped: totalDropped,
      drained: Number.isFinite(Number(this._closeAck?.drained))
        ? Math.max(0, Number(this._closeAck.drained))
        : succeeded + failedDuringClose,
      succeeded,
      failed: failedDuringClose,
      lifetimeSucceeded: Number(this._closeAck?.status?.completed) || 0,
      lifetimeFailed: Number(this._closeAck?.status?.failed) || 0,
      rejectedAfterClose: Number(this._closeAck?.rejectedAfterClose) || 0,
    };
    return this._closeResult;
  }

  _recordTimeout(name, holder = null) {
    this._consecutiveTimeouts += 1;
    if (this._consecutiveTimeouts < this._degradeAfter) return;
    const wasDegraded = this.isDegraded();
    this._degradedUntil = Date.now() + this._degradeCooldownMs;
    if (!wasDegraded && this.logger && typeof this.logger.warn === 'function') {
      this.logger.warn(
        `[memda-brain-worker] degraded after ${this._consecutiveTimeouts} consecutive timeouts ` +
        `(last: ${name}${holder ? `; owner busy with ${holder.method} ${Date.now() - holder.startedAt}ms` : ''}); ` +
        `best-effort ops will be skipped for ${this._degradeCooldownMs}ms`
      );
    }
  }

  _recordSuccess() {
    if (this._consecutiveTimeouts === 0 && this._degradedUntil === 0) return;
    const wasDegraded = this.isDegraded();
    this._consecutiveTimeouts = 0;
    this._degradedUntil = 0;
    if (wasDegraded && this.logger && typeof this.logger.log === 'function') {
      this.logger.log('[memda-brain-worker] recovered; resuming best-effort ops');
    }
  }

  _finishRequest(requestId, error, result, metrics = null) {
    const pending = this._pending.get(requestId);
    if (!pending) return;
    this._pending.delete(requestId);
    this._pendingBytes = Math.max(0, this._pendingBytes - pending.wireBytes);
    this._status.pendingClientRequests = this._pending.size;
    this._status.pendingClientBytes = this._pendingBytes;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener('abort', pending.abortListener);
    pending.payload = null;
    pending.signal = null;
    pending.abortListener = null;
    if (error) {
      const err = error instanceof Error ? error : new Error(String(error.message || error || 'Brain owner worker request failed'));
      if (error.code) err.code = error.code;
      if (error.retryAfterMs != null) err.retryAfterMs = error.retryAfterMs;
      if (error.outcome) err.outcome = error.outcome;
      pending.reject(err);
    } else {
      this._recordSuccess();
      this._status.lastSerialization = metrics;
      pending.resolve(result);
    }
  }

  _rejectAllPending(err) {
    const pending = Array.from(this._pending.values());
    this._pending.clear();
    this._pendingBytes = 0;
    this._status.pendingClientRequests = 0;
    this._status.pendingClientBytes = 0;
    for (const req of pending) {
      if (req.timer) clearTimeout(req.timer);
      if (req.signal && req.abortListener) req.signal.removeEventListener('abort', req.abortListener);
      req.payload = null;
      req.signal = null;
      req.abortListener = null;
      req.reject(err);
    }
  }
};

// Daemon-wide shared client so HTTP handlers (api-memda brain-op endpoint) can
// reach the owner worker the agent boot created, without threading the
// instance through every module. agent.js registers it right after creation.
S._sharedClient = null;

S.__module.exports = {
  BrainOwnerWorkerClient: S.BrainOwnerWorkerClient,
  createBrainOwnerWorkerClient: unwrapBrain.createBrainOwnerWorkerClient,
  setSharedBrainOwnerClient: unwrapBrain.setSharedBrainOwnerClient,
  getSharedBrainOwnerClient: unwrapBrain.getSharedBrainOwnerClient,
  unwrapBrainCallResult: unwrapBrain.unwrapBrainCallResult,
};