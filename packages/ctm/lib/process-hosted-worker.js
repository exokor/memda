'use strict';

// A Worker-like handle that owns the REAL worker_threads Worker inside a forked HOST process. A V8
// fatal OOM inside a capped worker thread aborts the WHOLE process and no 'error'/'exit' handler can
// run; only a process boundary contains it. This adapter gives the two
// small-heap clients (lib/usage-ledger/client.js, lib/transcript-archive-client.js) the SAME surface
// they already use -- postMessage / on('online'|'message'|'error'|'exit') / terminate() / ref() /
// unref() -- so their existing error/exit/respawn paths run unchanged when the host dies.
//
// The child side is workers/process-worker-host.js: the FIRST IPC message carries
// { workerPath, workerData, resourceLimits, name }; the host spawns `new Worker(...)` with those
// options and relays both directions. On host death by SIGABRT / rc 134 this emits an 'error' whose
// code is ERR_WORKER_OUT_OF_MEMORY, then an 'exit' with a non-zero code, exactly the shape each
// client already reacts to.

const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');
const envFlags = require('./env-flags');

const HOST_PATH = path.join(__dirname, '..', 'workers', 'process-worker-host.js');
// How long terminate() waits for the host to exit after the graceful terminate message before it
// SIGKILLs it. The host itself exits as soon as its inner worker exits.
const TERMINATE_FORCE_MS = 1500;

// Default ON in source (`!== '0'`), read through lib/env-flags.js so tools/flag-lint.js keeps one
// owner for CTM_WORKER_PROCESS_HOST (`lib/read-pool-isolation.js` is the precedent).
function workerProcessHostEnabled() {
  return envFlags.readPoolClientEnv.workerProcessHost() !== '0';
}

function _deserializeError(value) {
  const error = new Error(value?.message || 'process-hosted worker failed');
  if (value?.name) error.name = value.name;
  if (value?.code) error.code = value.code;
  if (typeof value?.stack === 'string' && value.stack) error.stack = value.stack;
  return error;
}

class ProcessHostedWorker extends EventEmitter {
  /**
   * @param {string} workerPath the real worker_threads entrypoint the host will spawn
   * @param {{workerData?: object, resourceLimits?: object, name?: string, env?: object,
   *          logger?: object, forkFn?: Function}} [options]
   */
  constructor(workerPath, options = {}) {
    super();
    this.workerPath = workerPath;
    this.workerData = options.workerData;
    this.resourceLimits = options.resourceLimits;
    this.name = options.name || path.basename(String(workerPath || 'worker'));
    this.logger = options.logger || console;
    // Worker-parity fields a client might read. `threadId` is the inner worker thread's id, relayed
    // by the host once it has spawned; `pid` is the host process.
    this.threadId = null;
    this.pid = 0;
    this.child = null;
    this._ready = false;
    this._outbox = [];
    this._online = false;
    this._spawnLogged = false;
    this._exited = false;
    this._exitCode = null;
    this._terminating = false;
    this._terminatePromise = null;
    this._settleTerminate = null;

    const forkFn = typeof options.forkFn === 'function' ? options.forkFn : fork;
    const child = forkFn(HOST_PATH, [], {
      serialization: 'advanced',
      // The child's stdout/stderr are inherited (its own diagnostics reach ctm.err); stdin is unused.
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      ...(options.env ? { env: options.env } : {}),
    });
    this.child = child;
    this.pid = Number(child.pid) || 0;
    // The init message MUST be the first thing the host receives, so every postMessage before the
    // fork's 'spawn' is queued and flushed behind it.
    this._initMessage = {
      type: '__init',
      workerPath: this.workerPath,
      workerData: this.workerData,
      resourceLimits: this.resourceLimits,
      name: this.name,
    };
    child.on('spawn', () => this._flushInit());
    child.on('message', (message) => this._onMessage(message));
    child.on('error', (error) => this.emit('error', error));
    child.on('exit', (code, signal) => this._onExit(code, signal));
  }

  _flushInit() {
    if (this._ready || this._exited) return;
    this._ready = true;
    try {
      this.child.send(this._initMessage);
      for (const message of this._outbox.splice(0)) this.child.send(message);
    } catch (error) {
      // HANDLE: the channel died before init; the 'error'/'exit' events drive the client's respawn.
      this.emit('error', error);
    }
  }

  _post(payload) {
    if (this._exited) return;
    if (!this._ready) { this._outbox.push(payload); return; }
    try {
      this.child.send(payload);
    } catch (error) {
      this.emit('error', error);
    }
  }

  // Worker-compatible surface ------------------------------------------------------------------

  postMessage(message) {
    this._post({ __procHost: 'post', message });
  }

  ref() {
    try { this.child?.ref(); } catch { /* expected: a ref on an already-exited handle is a no-op */ }
  }

  unref() {
    try { this.child?.unref(); } catch { /* expected: an unref on an already-exited handle is a no-op */ }
  }

  terminate() {
    if (this._terminatePromise) return this._terminatePromise;
    this._terminating = true;
    this._terminatePromise = new Promise((resolve) => {
      let settled = false;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(force);
        resolve(code);
      };
      this._settleTerminate = finish;
      const force = setTimeout(() => {
        try { this.child?.kill('SIGKILL'); } catch { /* expected: the host already exited */ }
      }, TERMINATE_FORCE_MS);
      force.unref?.();
      if (this._exited) { finish(this._resolvedExitCode()); return; }
      // Ask the host to terminate its inner worker gracefully and exit; the SIGTERM backstop covers a
      // wedged inner worker, and the force timer SIGKILLs a truly stuck host.
      this._post({ __procHost: 'terminate' });
      if (this._ready) { try { this.child?.kill('SIGTERM'); } catch { /* expected: the host already exited */ } }
    });
    return this._terminatePromise;
  }

  // Internals ---------------------------------------------------------------------------------

  _logSpawn(heapSizeLimitMb) {
    if (this._spawnLogged) return;
    this._spawnLogged = true;
    const mb = Number.isFinite(Number(heapSizeLimitMb)) && Number(heapSizeLimitMb) > 0
      ? Number(heapSizeLimitMb).toFixed(1)
      : 'unknown';
    const line = `[process-host] ${this.name} spawned pid=${this.pid} heap_size_limit_mb=${mb} kind=process-host`;
    try {
      if (typeof this.logger?.info === 'function') this.logger.info(line);
      else this.logger?.log?.(line);
    } catch { /* expected: a broken logger must not fail the spawn it describes */ }
  }

  _onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.__procHost === 'spawned') {
      if (Number.isInteger(message.threadId)) this.threadId = message.threadId;
      this._logSpawn(message.heapSizeLimitMb);
      return;
    }
    if (message.__procHost === 'online') {
      this._online = true;
      this.emit('online');
      return;
    }
    if (message.__procHost === 'message') {
      this.emit('message', message.message);
      return;
    }
    if (message.__procHost === 'error') {
      this.emit('error', _deserializeError(message.error));
      return;
    }
    // '__procHost' === 'exit': the host relays the inner worker's code, then exits itself; the single
    // real 'exit' emission comes from the child process 'exit' handler below.
  }

  _resolvedExitCode() {
    // A client-requested terminate() always resolves 0 — the caller asked for the retirement, so the
    // code the inner worker happened to exit with (or the host's SIGTERM) is not the caller's answer.
    if (this._terminating) return 0;
    if (Number.isInteger(this._exitCode) && this._exitCode !== 0) return this._exitCode;
    if (this._oom) return 134;
    return Number.isInteger(this._exitCode) ? this._exitCode : 0;
  }

  _onExit(code, signal) {
    if (this._exited) return;
    this._exited = true;
    this._exitCode = Number.isInteger(code) ? code : null;
    // A V8 fatal OOM aborts the host with SIGABRT / rc 134 and runs no handler of its own, so the
    // parent synthesizes the typed OOM error the client's existing respawn path reacts to.
    this._oom = !this._terminating && (signal === 'SIGABRT' || this._exitCode === 134);
    if (this._oom) {
      this.emit('error', Object.assign(
        new Error(`process-hosted worker ${this.name} aborted (${signal || this._exitCode})`),
        { code: 'ERR_WORKER_OUT_OF_MEMORY' },
      ));
    } else if (!this._terminating && this._exitCode !== null && this._exitCode !== 0) {
      this.emit('error', Object.assign(
        new Error(`process-hosted worker ${this.name} host exited code=${this._exitCode}`),
        { code: 'CTM_PROCESS_HOST_EXITED' },
      ));
    }
    const exitCode = this._terminating ? 0 : (this._oom ? 134 : (this._exitCode === null ? 1 : this._exitCode));
    this.emit('exit', exitCode);
    this._settleTerminate?.(exitCode);
  }
}

function createProcessHostedWorker(workerPath, options = {}) {
  return new ProcessHostedWorker(workerPath, options);
}

module.exports = { createProcessHostedWorker, ProcessHostedWorker, workerProcessHostEnabled, HOST_PATH };
