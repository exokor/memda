'use strict';
const S = require('../state');
const pfiniteInt = require('../parts/01-finite-int');
const path = require('node:path');
const DEFAULT_MAX_PENDING = 256;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;





{ const __split_t = require('node:child_process'); S.fork = __split_t.fork; }
{ const __split_t = require('../../../coding/action-memory-store'); S.defaultActionMemoryArtifactsDir = __split_t.defaultActionMemoryArtifactsDir; S.defaultActionMemoryDbPath = __split_t.defaultActionMemoryDbPath; }
{ const __split_t = require('../../secret-redaction'); S.redactPositionalSecretArray = __split_t.redactPositionalSecretArray; S.redactSecretText = __split_t.redactSecretText; }

S.DEFAULT_WORKER_PATH = path.resolve(S.__dirname, '..', 'workers', 'action-memory-writer.js');

S.DEFAULT_MAX_IPC_BYTES = 24 * 1024;



S.MAX_LIVE_ENTRY_BYTES = 16 * 1024;
S.MAX_STRING_BYTES = 2 * 1024;
S.MAX_PATCH_BYTES = 8 * 1024;



S.OWNER_ENV_KEYS = [
  'HOME', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'NODE_ENV', 'SQLITE_TMPDIR',
];
S.SAFE_INPUT_KEYS = new Set([
  'command', 'cmd', 'file_path', 'path', 'target_file', 'targetFile', 'old_string',
  'new_string', 'patch_text', 'patch', 'content', 'query', 'pattern', 'url', 'method',
  'line_start', 'line_end', 'offset', 'limit', 'timeout_ms', 'recursive', 'force',
  'description', 'language', 'encoding', 'glob', 'include', 'exclude', 'name', 'id',
  'args', 'arguments', 'input', 'options', 'files', 'paths', 'edits', 'replacements',
  // Retain the fact that a credential-shaped argument existed without its
  // value. This makes the training row structurally honest while the value is
  // always replaced by sanitizeValue's redaction gate.
  'password', 'passwd', 'secret', 'token', 'api_key', 'apiKey', 'authorization', 'cookie',
]);
S.SAFE_CONTEXT_KEYS = new Set([
  'familyId', 'workflowFamilyId', 'repoKey', 'repo', 'intent', 'intendedTool',
  'taskText', 'task', 'taskPreview', 'sequence', 'stateSequence', 'lastTool',
  'toolCatalogId', 'sessionId', 'cwd',
  'conversationSessionId', 'sourceMessageId', 'sourceTurnId', 'sourceAttemptId',
  'contentGeneration',
]);
S.SAFE_CONTEXT_METADATA_KEYS = new Set(['mode', 'runtimeMode', 'projectType']);

S.sharedActionMemoryWriterClient = null;
S.sharedActionMemoryWriterClosePromise = null;

S.ActionMemoryWriterClient = class ActionMemoryWriterClient {
  constructor(options = {}) {
    this.dbPath = path.resolve(options.dbPath || S.defaultActionMemoryDbPath(options.env));
    this.artifactsDir = path.resolve(options.artifactsDir || S.defaultActionMemoryArtifactsDir(options.env));
    this.workerPath = path.resolve(options.workerPath || S.DEFAULT_WORKER_PATH);
    this.maxPending = pfiniteInt.finiteInt(options.maxPending, DEFAULT_MAX_PENDING, 1);
    this.maxWorkerQueue = pfiniteInt.finiteInt(options.maxWorkerQueue, this.maxPending, 1);
    this.maxIpcBytes = pfiniteInt.finiteInt(options.maxIpcBytes, S.DEFAULT_MAX_IPC_BYTES, 1024);
    this.startupTimeoutMs = pfiniteInt.finiteInt(
      options.startupTimeoutMs ?? (options.env || process.env).MEMDA_ACTION_MEMORY_WRITER_START_TIMEOUT_MS,
      DEFAULT_STARTUP_TIMEOUT_MS,
      1,
    );
    this.requestTimeoutMs = pfiniteInt.finiteInt(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.closeTimeoutMs = pfiniteInt.finiteInt(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 1);
    this.logger = options.logger || console;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this._sourceEnv = options.env || process.env;
    this._child = null;
    this._startPromise = null;
    this._ready = false;
    this._closed = false;
    this._closing = false;
    this._nextRequestId = 1;
    this._pending = new Map();
    this._drainWaiters = new Set();
    this._closeWaiter = null;
    this._status = {
      ready: false,
      pendingClientRequests: 0,
      accepted: 0,
      completed: 0,
      failed: 0,
      droppedBackpressure: 0,
      droppedNotReady: 0,
      restarts: 0,
      lastError: '',
      lastErrorCode: '',
      lastStartedPid: null,
    };
  }

  _event(event) {
    try { this.onEvent?.(event); } catch {}
    if (event.type === 'action_memory_writer_error' || event.type === 'action_memory_writer_backpressure') {
      this.logger?.warn?.(`[action-memory-writer] ${event.message || event.type}`);
    }
  }

  start() {
    if (this._closed) return Promise.reject(new Error('Action-memory writer is closed'));
    if (this._ready) return Promise.resolve(this);
    if (this._startPromise) return this._startPromise;
    const restarting = this._status.lastError !== '';
    this._startPromise = new Promise((resolve, reject) => {
      const child = S.fork(this.workerPath, [], {
        cwd: path.resolve(S.__dirname, '..'),
        env: pfiniteInt.buildWorkerEnv({
          dbPath: this.dbPath,
          artifactsDir: this.artifactsDir,
          maxWorkerQueue: this.maxWorkerQueue,
        }, this._sourceEnv),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
      });
      this._child = child;
      this._status.lastStartedPid = child.pid || null;
      this._status.workerPid = child.pid || null;
      let settled = false;
      let startupFailed = false;
      let startupTimer = null;
      const failStart = (error, { terminate = false } = {}) => {
        if (settled) return;
        settled = true;
        startupFailed = true;
        if (startupTimer) clearTimeout(startupTimer);
        const normalized = error instanceof Error ? error : new Error(String(error));
        this._ready = false;
        this._status.ready = false;
        this._status.lastErrorCode = normalized.code || '';
        this._handleCrash(normalized);
        Promise.resolve(terminate ? pfiniteInt.killAndWaitForExit(child) : null).finally(() => {
          if (this._child === child) this._child = null;
          this._startPromise = null;
          reject(normalized);
        });
      };
      startupTimer = setTimeout(() => {
        const error = Object.assign(
          new Error(`Action-memory writer start timed out after ${this.startupTimeoutMs}ms`),
          { code: 'ACTION_MEMORY_WRITER_START_TIMEOUT' },
        );
        failStart(error, { terminate: true });
      }, this.startupTimeoutMs);
      startupTimer.unref?.();
      child.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'ready') {
          if (settled) return;
          settled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this._ready = true;
          this._status.ready = true;
          this._status.worker = { ...(message.status || {}) };
          this._status.workerPid = message.status?.pid || null;
          if (restarting) this._status.restarts += 1;
          this._status.lastError = '';
          this._status.lastErrorCode = '';
          this._startPromise = null;
          resolve(this);
          return;
        }
        if (message.type === 'response') {
          this._finishRequest(message.requestId, message.error, message.result);
          return;
        }
        if (message.type === 'status') {
          this._status.worker = { ...(message.status || {}) };
          return;
        }
        if (message.type === 'closed') {
          this._ready = false;
          this._status.ready = false;
          this._closeWaiter?.resolve(message);
          return;
        }
        if (message.type === 'fatal') {
          const error = Object.assign(new Error(message.error?.message || message.message || 'Action-memory writer fatal'), {
            code: message.error?.code || message.code,
          });
          failStart(error, { terminate: true });
        }
      });
      child.on('error', (error) => {
        if (!settled) failStart(error, { terminate: true });
        else this._handleCrash(error);
      });
      child.on('exit', (code, signal) => {
        const expected = this._closing || this._closed || startupFailed;
        this._ready = false;
        this._status.ready = false;
        if (this._child === child) this._child = null;
        if (!expected) {
          const error = Object.assign(new Error(`Action-memory writer exited (${signal || code})`), {
            code: 'MEMDA_ACTION_MEMORY_WRITER_EXITED',
          });
          if (!settled) failStart(error);
          else this._handleCrash(error);
        }
      });
    });
    return this._startPromise;
  }

  _handleCrash(error) {
    this._status.lastError = String(error?.message || error || 'writer crashed');
    this._event({ type: 'action_memory_writer_error', code: error?.code || '', message: this._status.lastError });
    this._failAll(error);
  }

  _failAll(error) {
    for (const [requestId] of this._pending) this._finishRequest(requestId, error);
  }

  _finishRequest(requestId, wireError, result) {
    const pending = this._pending.get(requestId);
    if (!pending) return;
    this._pending.delete(requestId);
    if (pending.timer) clearTimeout(pending.timer);
    this._status.pendingClientRequests = this._pending.size;
    if (wireError) {
      const error = wireError instanceof Error
        ? wireError
        : Object.assign(new Error(wireError.message || String(wireError)), { code: wireError.code });
      this._status.failed += 1;
      this._status.lastError = error.message;
      pending.reject?.(error);
      this._event({ type: 'action_memory_writer_error', code: error.code || '', op: pending.op, message: error.message });
    } else {
      this._status.completed += 1;
      pending.resolve?.(result);
    }
    if (this._pending.size === 0) {
      for (const resolve of this._drainWaiters) resolve(this.getStatus());
      this._drainWaiters.clear();
    }
  }

  _send(op, payload, { awaitResult = false, bypassLimit = false } = {}) {
    if (!this._ready || !this._child?.connected || this._closing || this._closed) {
      this._status.droppedNotReady += 1;
      this._event({ type: 'action_memory_writer_unavailable', op, message: 'writer is not ready' });
      if (!this._closed && !this._closing) this.start().catch(() => {});
      return awaitResult ? Promise.reject(new Error('Action-memory writer is not ready')) : false;
    }
    if (!bypassLimit && this._pending.size >= this.maxPending) {
      this._status.droppedBackpressure += 1;
      this._event({
        type: 'action_memory_writer_backpressure',
        op,
        pending: this._pending.size,
        maxPending: this.maxPending,
        message: `queue full (${this._pending.size}/${this.maxPending})`,
      });
      return awaitResult ? Promise.reject(new Error('Action-memory writer queue is full')) : false;
    }
    const wire = { type: 'request', requestId: this._nextRequestId++, op, payload };
    let bytes;
    try { bytes = Buffer.byteLength(JSON.stringify(wire), 'utf8'); }
    catch { bytes = Number.POSITIVE_INFINITY; }
    if (bytes > this.maxIpcBytes) {
      this._status.droppedBackpressure += 1;
      this._event({ type: 'action_memory_writer_backpressure', op, bytes, maxIpcBytes: this.maxIpcBytes, message: 'IPC payload too large' });
      return awaitResult ? Promise.reject(new Error('Action-memory writer IPC payload too large')) : false;
    }
    let resolve;
    let reject;
    let promise = null;
    if (awaitResult) promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    let timer = null;
    if (this.requestTimeoutMs > 0) {
      timer = setTimeout(() => {
        this._finishRequest(wire.requestId, Object.assign(new Error(`Action-memory writer request timed out: ${op}`), {
          code: 'MEMDA_ACTION_MEMORY_WRITER_TIMEOUT',
        }));
      }, this.requestTimeoutMs);
      timer.unref?.();
    }
    this._pending.set(wire.requestId, { op, resolve, reject, timer });
    this._status.pendingClientRequests = this._pending.size;
    this._status.accepted += 1;
    try {
      this._child.send(wire, (error) => {
        if (error) this._finishRequest(wire.requestId, error);
      });
    } catch (error) {
      this._finishRequest(wire.requestId, error);
      return awaitResult ? promise : false;
    }
    return awaitResult ? promise : true;
  }

  enqueueToolOutcome(raw) {
    const entry = pfiniteInt.buildLiveActionMemoryEntry(raw);
    if (!entry.action.toolName || !entry.source.sessionId || !entry.source.toolCallId) {
      this._event({ type: 'action_memory_writer_invalid', message: 'tool, sessionId, and toolCallId are required' });
      return false;
    }
    return this._send('recordActionMemoryEntry', { entry });
  }

  searchActionMemoryCandidates(args) {
    return this._send('searchActionMemoryCandidates', { args: args || {} }, { awaitResult: true });
  }

  selectActionMemoryCandidate(args) {
    return this._send('selectActionMemoryCandidate', { args: args || {} }, { awaitResult: true });
  }

  promptPurgeReadiness(closure) {
    return this._send('promptPurgeReadiness', { closure: closure || {} }, { awaitResult: true, bypassLimit: true });
  }

  purgePromptFamily(closure) {
    return this._send('purgePromptFamily', { closure: closure || {} }, { awaitResult: true, bypassLimit: true });
  }

  verifyPromptFamilyAbsent(closure) {
    return this._send('verifyPromptFamilyAbsent', { closure: closure || {} }, { awaitResult: true, bypassLimit: true });
  }

  sanitizePromptPurgeStorage() {
    return this._send('sanitizePromptPurgeStorage', {}, { awaitResult: true, bypassLimit: true });
  }

  enqueueSelectionAudit(row) {
    if (!Array.isArray(row?.candidates) || row.candidates.length === 0) return false;
    return this._send('recordSelectionAudit', { row: pfiniteInt.sanitizeValue(row) });
  }

  async drain({ timeoutMs = this.requestTimeoutMs } = {}) {
    if (this._pending.size === 0) return this.getStatus();
    return await new Promise((resolve, reject) => {
      let timer = null;
      const done = (status) => {
        if (timer) clearTimeout(timer);
        resolve(status);
      };
      this._drainWaiters.add(done);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this._drainWaiters.delete(done);
          reject(new Error(`Action-memory writer drain timed out with ${this._pending.size} pending`));
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  getStatus() {
    return { ...this._status, ready: this._ready, closed: this._closed, pendingClientRequests: this._pending.size };
  }

  async close() {
    if (this._closed) return this.getStatus();
    this._closing = true;
    try { await this.drain({ timeoutMs: this.closeTimeoutMs }); } catch (error) {
      this._event({ type: 'action_memory_writer_error', code: 'DRAIN_TIMEOUT', message: error.message });
    }
    const child = this._child;
    if (child?.connected) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pfiniteInt.killChild(child);
          resolve();
        }, this.closeTimeoutMs);
        timer.unref?.();
        this._closeWaiter = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        try { child.send({ type: 'close' }); }
        catch { clearTimeout(timer); resolve(); }
      });
    }
    this._closed = true;
    this._ready = false;
    this._status.ready = false;
    this._child = null;
    return this.getStatus();
  }
};

S.ActionMemoryOwnerStore = class ActionMemoryOwnerStore {
  constructor(client) {
    this.client = client;
  }

  searchActionMemoryCandidates(args) {
    return this.client.searchActionMemoryCandidates(args);
  }

  selectActionMemoryCandidate(args) {
    return this.client.selectActionMemoryCandidate(args);
  }

  recordSelectionAudit(row) {
    return this.client.enqueueSelectionAudit(row);
  }
};

S.__module.exports = {
  ActionMemoryOwnerStore: S.ActionMemoryOwnerStore,
  ActionMemoryWriterClient: S.ActionMemoryWriterClient,
  MAX_LIVE_ENTRY_BYTES: S.MAX_LIVE_ENTRY_BYTES,
  buildLiveActionMemoryEntry: pfiniteInt.buildLiveActionMemoryEntry,
  closeSharedActionMemoryWriterClient: pfiniteInt.closeSharedActionMemoryWriterClient,
  getSharedActionMemoryWriterClient: pfiniteInt.getSharedActionMemoryWriterClient,
  redactString: pfiniteInt.redactString,
  setSharedActionMemoryWriterClient: pfiniteInt.setSharedActionMemoryWriterClient,
};