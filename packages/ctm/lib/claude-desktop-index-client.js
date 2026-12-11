'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
// Shared designated exit code so a lost {type:'idle-exit'} IPC
// message (channel torn down before it flushed) still gets recognized as a
// deliberate idle-exit via the child's exit code, not a crash.
const { IDLE_EXIT_CODE } = require('../workers/claude-desktop-index-process');

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 1000;
const DEFAULT_RESTART_MIN_MS = 1000;
const DEFAULT_RESTART_MAX_MS = 30 * 1000;
const DEFAULT_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_EXPORT_BYTES = 64 * 1024 * 1024;

function cloneRoute(route) {
  return route ? { ...route } : null;
}

function compactRoute(route) {
  if (!route || !route.uuid) return null;
  const compact = { ...route };
  delete compact.messages;
  return compact;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class ClaudeDesktopIndexClient {
  constructor(options = {}) {
    this.processPath = options.processPath || path.join(__dirname, '..', 'workers', 'claude-desktop-index-process.js');
    this.snapshotPath = options.snapshotPath || process.env.CTM_PROVIDER_INDEX_SNAPSHOT || '';
    this.childEnv = options.childEnv && typeof options.childEnv === 'object'
      ? { ...options.childEnv }
      : {};
    this.forkFn = options.forkFn || fork;
    this.logger = options.logger || console;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.autoRestart = options.autoRestart !== false;
    this.loadSnapshot = options.loadSnapshot !== false;
    this.requestTimeoutMs = Math.max(10, Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxMessageBytes = Math.max(1024, Number(options.maxMessageBytes) || DEFAULT_MAX_MESSAGE_BYTES);
    this.maxExportBytes = Math.max(this.maxMessageBytes, Number(options.maxExportBytes) || DEFAULT_MAX_EXPORT_BYTES);
    this.restartMinMs = Math.max(10, Number(options.restartMinMs) || DEFAULT_RESTART_MIN_MS);
    this.restartMaxMs = Math.max(this.restartMinMs, Number(options.restartMaxMs) || DEFAULT_RESTART_MAX_MS);
    this.onSnapshot = typeof options.onSnapshot === 'function' ? options.onSnapshot : null;
    this.child = null;
    this._routes = new Map();
    this._generation = 0;
    this._publishedAt = 0;
    this._requestSeq = 0;
    this._pending = new Map();
    this._startDeferred = null;
    this._restartTimer = null;
    this._restartAttempts = 0;
    this._stopping = false;
    this._loadedSnapshot = false;
    // Set when the child announces a deliberate idle-exit before it
    // exits. Consumed (and reset) by _onExit so that path -- and ONLY that
    // path -- skips autoRestart; every other exit (crash, OOM, SIGKILL) keeps
    // today's restart behavior unchanged.
    this._idleExit = false;
    this._status = {
      circuit: 'closed',
      pid: 0,
      lastReadyAt: 0,
      lastExitAt: 0,
      restartCount: 0,
      lastError: '',
      scans: 0,
      files: 0,
      stats: 0,
      bytesRead: 0,
      lastScanMs: 0,
      requestTriggeredScans: 0,
      requestedIdHits: 0,
      requestedIdMisses: 0,
      oversizedMessageResults: 0,
      memory: null,
    };
  }

  start() {
    if (this.child?.connected && this._status.circuit === 'closed') return Promise.resolve(this);
    if (this._startDeferred) return this._startDeferred.promise;
    this._stopping = false;
    this._startDeferred = createDeferred();
    const startChild = () => {
      if (this._stopping) return;
      try {
        this._spawn();
      } catch (error) {
        this._failStart(error);
      }
    };
    if (this.loadSnapshot && !this._loadedSnapshot) {
      this._loadLastGood().catch((error) => {
        this._status.lastError = `snapshot-load: ${error?.message || error}`;
      }).finally(startChild);
    } else {
      startChild();
    }
    return this._startDeferred.promise;
  }

  _spawn() {
    if (this._status.lastExitAt > 0) this._status.restartCount += 1;
    const child = this.forkFn(this.processPath, [], {
      env: {
        ...process.env,
        ...this.childEnv,
        CTM_PROVIDER_INDEX_CHILD: '1',
        CTM_PROVIDER_INDEX_SNAPSHOT: this.snapshotPath,
        CTM_PROVIDER_INDEX_MAX_MESSAGE_BYTES: String(this.maxMessageBytes),
        CTM_PROVIDER_INDEX_MAX_EXPORT_BYTES: String(this.maxExportBytes),
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'advanced',
    });
    this.child = child;
    this._status.pid = Number(child.pid) || 0;
    this._status.circuit = 'starting';
    this._idleExit = false;
    child.on('message', (message) => {
      if (this.child === child) this._onMessage(message);
    });
    child.on('error', (error) => {
      if (this.child === child) this._onError(error);
    });
    child.on('exit', (code, signal) => this._onExit(child, code, signal));
  }

  _onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      this._applySnapshot(message);
      this._status.circuit = message.stale ? 'stale' : 'closed';
      this._status.lastReadyAt = this.now();
      this._restartAttempts = 0;
      const deferred = this._startDeferred;
      this._startDeferred = null;
      deferred?.resolve(this);
      return;
    }
    if (message.type === 'delta') {
      this._applyDelta(message);
      this._status.circuit = 'closed';
      return;
    }
    if (message.type === 'messages') {
      this._resolveMessageRequest(message);
      return;
    }
    if (message.type === 'responseBuffer') {
      this._resolveResponseBufferRequest(message);
      return;
    }
    if (message.type === 'status') {
      this._mergeMetrics(message);
      return;
    }
    if (message.type === 'idle-exit') {
      this._idleExit = true;
      return;
    }
    if (message.type === 'error' && message.requestId) {
      const pending = this._pending.get(message.requestId);
      if (!pending) return;
      this._pending.delete(message.requestId);
      clearTimeout(pending.timer);
      const error = new Error(message.error || 'provider index request failed');
      error.code = message.code || 'PROVIDER_INDEX_ERROR';
      pending.reject(error);
    }
  }

  _applySnapshot(message) {
    const generation = Math.max(0, Math.trunc(Number(message.generation) || 0));
    if (generation < this._generation) return false;
    const routes = new Map();
    for (const route of Array.isArray(message.sessions) ? message.sessions : []) {
      const compact = compactRoute(route);
      if (compact) routes.set(compact.uuid, compact);
    }
    this._routes = routes;
    this._generation = generation;
    this._publishedAt = Math.max(0, Number(message.publishedAt) || this.now());
    this._mergeMetrics(message.metrics || message);
    this._publish();
    return true;
  }

  _applyDelta(message) {
    const generation = Math.max(0, Math.trunc(Number(message.generation) || 0));
    if (generation <= this._generation) return false;
    const next = new Map(this._routes);
    for (const id of Array.isArray(message.removals) ? message.removals : []) next.delete(String(id));
    for (const route of Array.isArray(message.upserts) ? message.upserts : []) {
      const compact = compactRoute(route);
      if (compact) next.set(compact.uuid, compact);
    }
    this._routes = next;
    this._generation = generation;
    this._publishedAt = Math.max(0, Number(message.publishedAt) || this.now());
    this._mergeMetrics(message.metrics || message);
    this._publish();
    return true;
  }

  _publish() {
    const snapshot = this.snapshot();
    try { this.onSnapshot?.(snapshot); } catch (error) {
      this.logger.warn?.('[provider-index] snapshot callback failed:', error?.message || error);
    }
  }

  _mergeMetrics(metrics) {
    if (!metrics || typeof metrics !== 'object') return;
    for (const key of [
      'scans',
      'files',
      'stats',
      'bytesRead',
      'lastScanMs',
      'requestTriggeredScans',
      'watcherEvents',
      'watcherErrors',
    ]) {
      if (Number.isFinite(Number(metrics[key]))) this._status[key] = Number(metrics[key]);
    }
    if (metrics.memory && typeof metrics.memory === 'object') this._status.memory = { ...metrics.memory };
  }

  _resolveMessageRequest(message) {
    const pending = this._pending.get(message.requestId);
    if (!pending) return;
    this._pending.delete(message.requestId);
    clearTimeout(pending.timer);
    const messages = Array.isArray(message.messages) ? message.messages : null;
    const bytes = Number(message.bytes) || Buffer.byteLength(JSON.stringify(messages || []));
    if (bytes > this.maxMessageBytes) {
      this._status.oversizedMessageResults++;
      const error = new Error(`provider message result exceeds ${this.maxMessageBytes} bytes`);
      error.code = 'PROVIDER_RESULT_TOO_LARGE';
      pending.reject(error);
      return;
    }
    pending.resolve(messages);
  }

  _resolveResponseBufferRequest(message) {
    const pending = this._pending.get(message.requestId);
    if (!pending) return;
    this._pending.delete(message.requestId);
    clearTimeout(pending.timer);
    const buffer = Buffer.isBuffer(message.buffer)
      ? message.buffer
      : message.buffer ? Buffer.from(message.buffer) : null;
    const bytes = Number(message.bytes) || buffer?.length || 0;
    const maxBytes = Math.max(1024, Number(pending.maxBytes) || this.maxMessageBytes);
    if (!buffer || bytes > maxBytes || buffer.length > maxBytes) {
      this._status.oversizedMessageResults++;
      const error = new Error(`provider response exceeds ${maxBytes} bytes`);
      error.code = buffer ? 'PROVIDER_RESULT_TOO_LARGE' : 'PROVIDER_RESULT_INVALID';
      pending.reject(error);
      return;
    }
    pending.resolve(buffer);
  }

  _onError(error) {
    this._status.lastError = error?.message || String(error || 'provider index process error');
    this.logger.warn?.('[provider-index] child error:', this._status.lastError);
  }

  _onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this._status.pid = 0;
    this._status.lastExitAt = this.now();
    // A deliberate idle-exit (message OR the designated exit code,
    // belt-and-suspenders for a lost message) is NOT a crash -- it must not
    // spam lastError or feed the exponential restart backoff. `open` stays the
    // "unexpectedly down" signal; `idle` means "down on purpose, will re-fork
    // lazily on the next request."
    const wasIdleExit = this._idleExit || code === IDLE_EXIT_CODE;
    this._idleExit = false;
    if (this._stopping) {
      this._status.circuit = 'closed';
      this._status.lastError = '';
    } else if (wasIdleExit) {
      this._status.circuit = 'idle';
      this._status.lastError = '';
    } else {
      this._status.circuit = 'open';
      this._status.lastError = `exit code=${code ?? ''} signal=${signal ?? ''}`.trim();
    }
    for (const [requestId, pending] of this._pending) {
      clearTimeout(pending.timer);
      const error = new Error('provider index process unavailable');
      error.code = 'PROVIDER_UNAVAILABLE';
      pending.reject(error);
      this._pending.delete(requestId);
    }
    if (this._startDeferred) this._failStart(new Error(this._status.lastError || 'provider index process exited'));
    // Idle-exit deliberately skips scheduleRestart: nothing is asking for the
    // process right now, so nothing should respawn it until a real request
    // arrives at one of the ensure-started entry points below.
    if (!this._stopping && !wasIdleExit && this.autoRestart) this._scheduleRestart();
  }

  _failStart(error) {
    const deferred = this._startDeferred;
    this._startDeferred = null;
    deferred?.reject(error);
  }

  _scheduleRestart() {
    if (this._restartTimer) return;
    const delay = Math.min(this.restartMaxMs, this.restartMinMs * (2 ** this._restartAttempts));
    this._restartAttempts++;
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      this.start().catch((error) => this._onError(error));
    }, delay);
    this._restartTimer.unref?.();
  }

  async _loadLastGood() {
    this._loadedSnapshot = true;
    if (!this.snapshotPath) return;
    const raw = await fs.promises.readFile(this.snapshotPath, 'utf8');
    const parsed = JSON.parse(raw);
    this._applySnapshot({ ...parsed, type: 'ready' });
    this._status.circuit = 'stale';
  }

  snapshot() {
    return {
      generation: this._generation,
      publishedAt: this._publishedAt,
      sessions: [...this._routes.values()].map(cloneRoute),
    };
  }

  listSessions() {
    return [...this._routes.values()].map(cloneRoute);
  }

  getSession(sessionId) {
    const route = this._routes.get(String(sessionId || ''));
    if (route) this._status.requestedIdHits++;
    else this._status.requestedIdMisses++;
    return cloneRoute(route);
  }

  async getMessages(sessionId, options = {}) {
    // Ensure-started: after an idle-exit the child is gone on
    // purpose and autoRestart will NOT bring it back (see _onExit) -- a real
    // request is what's supposed to re-fork it, lazily, right here.
    if (!this.child?.connected) {
      try { await this.start(); } catch (error) { return Promise.reject(error); }
    }
    const child = this.child;
    if (!child?.connected) {
      const error = new Error('provider index process unavailable');
      error.code = 'PROVIDER_UNAVAILABLE';
      return Promise.reject(error);
    }
    const requestId = `desktop-messages-${++this._requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId);
        const error = new Error('provider index message request timed out');
        error.code = 'PROVIDER_TIMEOUT';
        reject(error);
      }, this.requestTimeoutMs);
      timer.unref?.();
      this._pending.set(requestId, { resolve, reject, timer });
      try {
        child.send({ type: 'getMessages', requestId, sessionId, options });
      } catch (error) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(error);
      }
    });
  }

  getResponseBuffer(sessionId, options = {}) {
    return this._requestResponseBuffer('getResponseBuffer', 'desktop-response', sessionId, options, this.maxMessageBytes);
  }

  getExportBuffer(sessionId, options = {}) {
    return this._requestResponseBuffer('getExportBuffer', 'desktop-export', sessionId, options, this.maxExportBytes);
  }

  async _requestResponseBuffer(type, prefix, sessionId, options, maxBytes) {
    if (!this.child?.connected) {
      try { await this.start(); } catch (error) { return Promise.reject(error); }
    }
    const child = this.child;
    if (!child?.connected) {
      const error = new Error('provider index process unavailable');
      error.code = 'PROVIDER_UNAVAILABLE';
      return Promise.reject(error);
    }
    const requestId = `${prefix}-${++this._requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId);
        const error = new Error('provider index response request timed out');
        error.code = 'PROVIDER_TIMEOUT';
        reject(error);
      }, this.requestTimeoutMs);
      timer.unref?.();
      this._pending.set(requestId, { resolve, reject, timer, maxBytes });
      try {
        child.send({ type, requestId, sessionId, options });
      } catch (error) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(error);
      }
    });
  }

  rescan(reason = 'explicit') {
    if (!this.child?.connected) return false;
    this.child.send({ type: 'rescan', reason });
    return true;
  }

  status() {
    return {
      ...this._status,
      generation: this._generation,
      publishedAt: this._publishedAt,
      generationAgeMs: this._publishedAt ? Math.max(0, this.now() - this._publishedAt) : null,
      sessions: this._routes.size,
      pendingRequests: this._pending.size,
      restartAttempts: this._restartAttempts,
    };
  }

  async stop() {
    this._stopping = true;
    if (this._restartTimer) clearTimeout(this._restartTimer);
    this._restartTimer = null;
    const child = this.child;
    this.child = null;
    this._status.pid = 0;
    this._status.circuit = 'closed';
    if (this._startDeferred) {
      const deferred = this._startDeferred;
      this._startDeferred = null;
      const error = new Error('provider index client stopped');
      error.code = 'PROVIDER_STOPPED';
      deferred.reject(error);
    }
    if (child?.connected) {
      try { child.send({ type: 'shutdown' }); } catch {}
      try { child.kill(); } catch {}
    }
    for (const [requestId, pending] of this._pending) {
      clearTimeout(pending.timer);
      const error = new Error('provider index client stopped');
      error.code = 'PROVIDER_STOPPED';
      pending.reject(error);
      this._pending.delete(requestId);
    }
  }
}

function createClaudeDesktopIndexClient(options = {}) {
  return new ClaudeDesktopIndexClient(options);
}

module.exports = {
  ClaudeDesktopIndexClient,
  createClaudeDesktopIndexClient,
  compactRoute,
};
