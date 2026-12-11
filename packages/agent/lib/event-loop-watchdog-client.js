'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const errorSink = require('./error-sink');
const { boolFlag } = require('./env-flags');
const { livenessFilePath } = require('./mcp-daemon-liveness');

// Run the watchdog as a `worker_threads` Worker instead
// of a `child_process.fork` OS process (−~40MB fixed platform RSS for a
// worker that holds no DB handle, one setInterval, three scalars). A worker
// thread is still OUTSIDE the observed event loop (it has its own loop) and
// dies with the process automatically, so no parent-death poll is needed —
// see workers/runtime-worker.js:37-47 for the same reasoning. Fork mode is
// kept byte-compatible for MEMDA_WATCHDOG_THREAD='0' (rollback escape hatch).
class EventLoopWatchdogClient {
  constructor(options = {}) {
    this.heartbeatMs = Math.max(10, Number(options.heartbeatMs) || 50);
    this.thresholdMs = Math.max(this.heartbeatMs * 2, Number(options.thresholdMs) || 200);
    this.startupTimeoutMs = Math.max(100, Number(
      options.startupTimeoutMs ?? process.env.MEMDA_WATCHDOG_START_TIMEOUT_MS,
    ) || 10_000);
    this.workerPath = options.workerPath || path.resolve(__dirname, '..', 'workers', 'event-loop-watchdog.js');
    this.onIncident = typeof options.onIncident === 'function' ? options.onIncident : null;
    this.logger = options.logger || console;
    // Main-thread wedge capture
    // options handed to the worker. Left undefined where the caller did not set them, so the
    // worker falls back to its own env-derived config (`MEMDA_WEDGE_CAPTURE`, numbers, …).
    this.wedgeCapture = options.wedgeCapture;
    this.wedgeCaptureMs = options.wedgeCaptureMs;
    this.wedgeStackTimeoutMs = options.wedgeStackTimeoutMs;
    this.wedgeLogPath = options.wedgeLogPath;
    this.repoRoot = options.repoRoot;
    // The watchdog worker writes a
    // once-a-second liveness file the stdio proxy reads to name a timeout's cause. Resolve its path
    // exactly as the wedge log path is resolved (same data dir + instance tag) and pass it to the
    // worker; an explicit option wins so a test can point it at a temp dir.
    this.livenessPath = options.livenessPath || livenessFilePath();
    this.threadMode = options.threadMode !== undefined
      ? !!options.threadMode
      : boolFlag('MEMDA_WATCHDOG_THREAD', true);
    this._child = null;
    this._timer = null;
    this._ready = false;
    this._closed = false;
    this._sequence = 0;
    this._heartbeatCompletionSequence = 0;
    this._lastIncident = null;
    this._probeErrors = {};
  }

  // Cross-transport helpers so the rest of the class (start/stop/backoff)
  // does not need to branch on fork vs thread mode.
  // Fork mode keeps the original callback-completion semantics (child.send's
  // async completion callback); thread mode's postMessage is synchronous, so
  // the callback fires immediately (success unless postMessage throws, e.g.
  // an unserializable payload).
  _postToChild(child, message, callback) {
    if (this.threadMode) {
      try {
        child.postMessage(message);
        callback?.(null);
      } catch (error) {
        callback?.(error);
      }
      return;
    }
    child.send(message, callback);
  }

  _forceKillChild(child) {
    try {
      if (this.threadMode) child.terminate();
      else child.kill('SIGKILL');
    } catch { /* expected: best-effort teardown of an already-dying/dead child; nothing left to react to a failure here */ }
  }

  _gracefulKillChild(child) {
    try {
      if (this.threadMode) child.terminate();
      else child.kill('SIGTERM');
    } catch { /* expected: best-effort teardown when the child may have already exited on its own */ }
  }

  _childId(child) {
    if (!child) return null;
    return this.threadMode ? (child.threadId ?? null) : (child.pid ?? null);
  }

  _spawnChild() {
    if (this.threadMode) {
      const worker = new Worker(this.workerPath, {
        workerData: {
          role: 'event-loop-watchdog',
          heartbeatMs: this.heartbeatMs,
          thresholdMs: this.thresholdMs,
          // Wedge capture options in thread mode. `undefined` values are omitted by
          // structured clone semantics only for keys that are absent, so add them explicitly.
          ...(this.wedgeCapture !== undefined ? { wedgeCapture: this.wedgeCapture } : {}),
          ...(this.wedgeCaptureMs !== undefined ? { wedgeCaptureMs: this.wedgeCaptureMs } : {}),
          ...(this.wedgeStackTimeoutMs !== undefined ? { wedgeStackTimeoutMs: this.wedgeStackTimeoutMs } : {}),
          ...(this.wedgeLogPath !== undefined ? { wedgeLogPath: this.wedgeLogPath } : {}),
          ...(this.repoRoot !== undefined ? { repoRoot: this.repoRoot } : {}),
          livenessPath: this.livenessPath,
        },
      });
      return worker;
    }
    const childEnv = {
      ...process.env,
      MEMDA_PROCESS_ROLE: 'event-loop-watchdog',
      MEMDA_BRAIN_OPEN: 'readonly',
      MEMDA_WATCHDOG_HEARTBEAT_MS: String(this.heartbeatMs),
      MEMDA_WATCHDOG_THRESHOLD_MS: String(this.thresholdMs),
    };
    // The same wedge options as env in fork mode (the worker reads workerData first, env
    // second). Only set the ones the caller supplied so the worker's own env/defaults apply.
    if (this.wedgeCapture !== undefined) childEnv.MEMDA_WEDGE_CAPTURE = this.wedgeCapture ? '1' : '0';
    if (this.wedgeCaptureMs !== undefined) childEnv.MEMDA_WEDGE_CAPTURE_MS = String(this.wedgeCaptureMs);
    if (this.wedgeStackTimeoutMs !== undefined) childEnv.MEMDA_WEDGE_STACK_TIMEOUT_MS = String(this.wedgeStackTimeoutMs);
    if (this.wedgeLogPath) childEnv.MEMDA_WEDGE_LOG_PATH = String(this.wedgeLogPath);
    if (this.repoRoot) childEnv.MEMDA_WEDGE_REPO_ROOT = String(this.repoRoot);
    if (this.livenessPath) childEnv.MEMDA_LIVENESS_PATH = String(this.livenessPath);
    delete childEnv.CTM_PROCESS_ROLE;
    return fork(this.workerPath, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: childEnv,
    });
  }

  start() {
    if (this._closed) return Promise.reject(new Error('Event-loop watchdog is closed'));
    if (this._ready) return Promise.resolve(this);
    if (this._startPromise) return this._startPromise;
    this._startPromise = new Promise((resolve, reject) => {
      const child = this._spawnChild();
      this._child = child;
      let startupSettled = false;
      let startupTimer = null;
      const fail = (error) => {
        if (startupSettled) return;
        startupSettled = true;
        if (startupTimer) clearTimeout(startupTimer);
        this._startPromise = null;
        if (this._child === child) this._child = null;
        this._forceKillChild(child);
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      child.on('error', fail);
      child.on('exit', (code) => {
        this._ready = false;
        this._child = null;
        this._startPromise = null;
        if (this._timer) clearInterval(this._timer);
        this._timer = null;
        if (!this._closed && code !== 0) fail(new Error(`Event-loop watchdog exited with code ${code}`));
      });
      child.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'ready') {
          if (startupSettled) return;
          startupSettled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this._ready = true;
          // A worker_thread cannot outlive its owning process (see
          // workers/runtime-worker.js:37-47), so unlike the fork path it needs
          // no parent-death poll — and once running it must not keep this
          // process's event loop alive on its own. Stay referenced until here
          // so a pending start() is not abandoned, and unref only AFTER the
          // 'message' listener exists: attaching a 'message' listener to a
          // Worker re-refs its MessagePort (Node 25), silently undoing an
          // earlier unref() and leaving run-hermetic in EXIT-HANG.
          if (this.threadMode) child.unref?.();
          this._sendHeartbeat();
          this._timer = setInterval(() => this._sendHeartbeat(), this.heartbeatMs);
          this._timer.unref?.();
          resolve(this);
          return;
        }
        if (message.type === 'incident') {
          this._lastIncident = { ...message };
          try { this.onIncident?.(this._lastIncident); } catch (error) {
            this.logger.warn?.(`[memda] watchdog incident callback failed: ${error.message}`);
          }
        }
      });
      startupTimer = setTimeout(() => {
        const error = new Error(`Event-loop watchdog did not become ready within ${this.startupTimeoutMs}ms`);
        error.code = 'MEMDA_WATCHDOG_START_TIMEOUT';
        fail(error);
      }, this.startupTimeoutMs);
      startupTimer.unref?.();
    });
    return this._startPromise;
  }

  _sendHeartbeat() {
    const child = this._child;
    if (!child) return;
    if (!this.threadMode && !child.connected) return;
    const sequence = ++this._sequence;
    let completed = false;
    const complete = (error) => {
      if (completed) return;
      completed = true;
      if (sequence < this._heartbeatCompletionSequence) return;
      this._heartbeatCompletionSequence = sequence;
      if (!error) {
        delete this._probeErrors.heartbeat_send;
        return;
      }
      this._probeErrors.heartbeat_send = {
        code: String(error?.code || 'MEMDA_WATCHDOG_HEARTBEAT_FAILED').slice(0, 80),
        message: String(error?.message || error).slice(0, 160),
      };
      errorSink.report('event-loop-watchdog', 'heartbeat-send', error);
    };
    try {
      this._postToChild(child, { type: 'heartbeat', sequence, sent_at: Date.now() }, complete);
    } catch (error) {
      complete(error);
    }
  }

  getStatus() {
    return {
      ready: this._ready,
      closed: this._closed,
      pid: this._child ? (this.threadMode ? (this._child.threadId ?? null) : (this._child.pid || null)) : null,
      heartbeat_ms: this.heartbeatMs,
      threshold_ms: this.thresholdMs,
      sequence: this._sequence,
      last_incident: this._lastIncident,
      probe_errors: { ...this._probeErrors },
    };
  }

  async close() {
    if (this._closed) return { ok: true, alreadyClosed: true };
    this._closed = true;
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    const child = this._child;
    if (!child) return { ok: true, alreadyClosed: true };
    // Re-ref for the duration of the close handshake (start() unref'd it once
    // running) so the process cannot exit mid-close; the worker exits on
    // 'close' (or is terminated by the timeout below), releasing the ref.
    if (this.threadMode) child.ref?.();
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        this._gracefulKillChild(child);
        finish();
      }, 1000);
      timeout.unref?.();
      child.once('exit', finish);
      child.once('message', (message) => {
        if (message?.type === 'closed') finish();
      });
      try {
        this._postToChild(child, { type: 'close' }, (error) => { if (error) finish(); });
      } catch {
        finish();
      }
    });
    this._ready = false;
    this._child = null;
    return { ok: true };
  }
}

module.exports = { EventLoopWatchdogClient };
