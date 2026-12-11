'use strict';

// The server-side owner of the
// spawn-broker child process. It forks the broker once, keeps the IPC channel open, and turns
// one `request()` per execFile-style call into an `exec` message. The broker runs the child
// from its own small address space, so the server's main thread never forks.
//
// Modelled on lib/bulk-read-service-client.js: same start/ready/exit/terminate shape, same
// "one generation at a time, a new one on the next call" failure policy. Differences:
//   * the broker is a shared, long-lived helper -- it is NEVER re-forked per request;
//   * results are buffered (maxBuffer bounds each call) instead of streamed, and a caller that wants
//     the child's output LIVE opts in with `onChunk(fd, data)` -- the broker then also sends
//     `{ type:'chunk', id, fd, data }` messages while the child runs;
//     `bufferResult:false` drops the buffering entirely: chunks are streamed only, maxBuffer is
//     ignored, and the final result carries empty stdout/stderr (the streaming primitive
//     spawnStreaming, lib/process-launch.js);
//   * the child and its IPC channel are both unref'd, so a broker that is idle never keeps
//     the server process alive.

const path = require('node:path');
const childProcess = require('node:child_process');
const { forkExecArgv } = require('@memda/shared/worker-heap-options');

const DEFAULT_READY_WAIT_MS = 5000;
const CLOSE_KILL_MS = 1500;

class SpawnBrokerClient {
  constructor({
    processPath = path.join(__dirname, '..', 'workers', 'spawn-broker-process.js'),
    forkFn = childProcess.fork,
    readyWaitMs = DEFAULT_READY_WAIT_MS,
  } = {}) {
    this.processPath = processPath;
    this.forkFn = forkFn;
    this.readyWaitMs = Math.max(1, Number(readyWaitMs) || DEFAULT_READY_WAIT_MS);
    this.child = null;
    this._ready = false;
    this._startPromise = null;
    this._readyResolve = null;
    this._readyReject = null;
    this._readyTimer = null;
    this._forks = 0;
    this._pending = new Map();
    this._nextId = 1;
    this._closed = false;
    this._status = { pid: 0, restarts: 0, exited: 0, lastError: '' };
  }

  get ready() {
    return Boolean(this._ready && this.child && this.child.connected);
  }

  // Resolves once the broker has announced itself; rejects after readyWaitMs, or as soon as the
  // broker dies. A broker that already exited is simply re-forked on the next call.
  async start() {
    if (this._closed) throw new Error('spawn broker client is closed');
    if (this.ready) return;
    if (this._startPromise) return await this._startPromise;
    this._startPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
      this._fork();
    });
    try {
      await this._startPromise;
    } finally {
      this._startPromise = null;
      this._readyResolve = null;
      this._readyReject = null;
    }
  }

  _fork() {
    let child;
    try {
      child = this.forkFn(this.processPath, [], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        serialization: 'advanced',
        execArgv: forkExecArgv('ctm.spawnBroker', []),
      });
    } catch (error) {
      this._status.lastError = error?.message || String(error);
      this._rejectReady(error);
      return;
    }
    if (this._forks > 0) this._status.restarts += 1;
    this._forks += 1;
    this.child = child;
    this._ready = false;
    this._status.pid = Number(child.pid) || 0;
    // An IDLE broker (and its quiet IPC channel) must never hold the server's event loop open.
    // Requests re-ref while they are in flight -- see _holdOpen -- so a caller that only awaits
    // a brokered call still keeps the process alive until the result lands.
    this._holdOpen(false);

    child.on('message', (message) => this._onMessage(child, message));
    child.on('error', (error) => {
      if (child !== this.child) return;
      this._status.lastError = error?.message || String(error);
      this._rejectReady(error);
    });
    child.on('exit', (code, signal) => this._onExit(child, code, signal));

    this._readyTimer = setTimeout(() => {
      const error = new Error(`spawn broker did not become ready within ${this.readyWaitMs} ms`);
      error.code = 'CTM_SPAWN_BROKER_TIMEOUT';
      this._status.lastError = error.message;
      // A broker that never announced itself is wedged, not slow: retire it so it cannot sit
      // there holding the ready timer's process alive, and so the next call forks a fresh one.
      this._retire(child, 'SIGKILL');
      this._rejectReady(error);
    }, this.readyWaitMs);
  }

  // ref()/unref() the process handle AND the IPC channel (two separate libuv handles): a broker
  // with no request in flight holds nothing open, a broker with one does.
  _holdOpen(hold, child = this.child) {
    if (!child) return;
    try {
      if (hold) child.channel?.ref?.(); else child.channel?.unref?.();
    } catch {
      /* expected: the channel is gone, or an injected fixture child exposes none */
    }
    try {
      if (hold) child.ref?.(); else child.unref?.();
    } catch {
      /* expected: an injected fixture child may not be a real ChildProcess */
    }
  }

  _rejectReady(error) {
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
    const reject = this._readyReject;
    this._readyResolve = null;
    this._readyReject = null;
    reject?.(error);
  }

  _resolveReady() {
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
    const resolve = this._readyResolve;
    this._readyResolve = null;
    this._readyReject = null;
    resolve?.();
  }

  _onMessage(child, message) {
    if (child !== this.child) return;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      this._ready = true;
      this._resolveReady();
      return;
    }
    if (message.type === 'spawned') {
      this._pending.get(message.id)?.onSpawned?.(message.pid);
      return;
    }
    // A live chunk for a streaming request. `data` is a Buffer (advanced IPC); the
    // chunk carries no result, so a missing/ended pending entry is simply dropped.
    if (message.type === 'chunk') {
      try {
        this._pending.get(message.id)?.onChunk?.(message.fd, message.data);
      } catch {
        /* expected: a caller's onChunk must never break the request it belongs to */
      }
      return;
    }
    if (message.type !== 'result') return;
    const pending = this._pending.get(message.id);
    if (!pending) return;
    this._pending.delete(message.id);
    pending.resolve(message);
    if (this._pending.size === 0) this._holdOpen(false);
  }

  _onExit(child, code, signal) {
    if (child !== this.child) return;
    this.child = null;
    this._ready = false;
    this._status.pid = 0;
    this._status.exited += 1;
    const error = exitedError(`spawn broker exited code=${code ?? ''} signal=${signal ?? ''}`.trim());
    this._status.lastError = error.message;
    const reject = this._readyReject;
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
    this._readyResolve = null;
    this._readyReject = null;
    reject?.(error);
    // Broker death fails every in-flight call rather than silently retrying it.
    for (const [id, pending] of this._pending) {
      this._pending.delete(id);
      pending.reject(error);
    }
  }

  _retire(child, signal) {
    if (child === this.child) {
      this.child = null;
      this._ready = false;
      this._status.pid = 0;
    }
    try { child.kill(signal); } catch { /* expected: the process is already gone */ }
  }

  // request(req) -> Promise<result message>. `req.onId(id)`, `req.onSpawned(pid)` and
  // `req.onChunk(fd, data)` are server-side hooks only; they are stripped from the wire message.
  // With `onChunk` the message carries `stream:true`, so the broker also emits `chunk` messages.
  // `req.bufferResult === false` rides along only when
  // the caller set it: the broker then streams ONLY (nothing buffered, maxBuffer ignored, result
  // stdout/stderr empty). Absent/true stays byte-identical to today's execFile calls.
  request(req = {}) {
    if (this._closed) return Promise.reject(new Error('spawn broker client is closed'));
    const child = this.child;
    if (!child?.connected) return Promise.reject(exitedError('spawn broker is not running'));
    const id = this._nextId;
    this._nextId += 1;
    try { req.onId?.(id); } catch { /* expected: a caller hook must never break the request */ }
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject, onSpawned: req.onSpawned, onChunk: req.onChunk });
      this._holdOpen(true);
      try {
        child.send({
          type: 'exec',
          id,
          file: req.file,
          args: req.args,
          cwd: req.cwd,
          env: req.env,
          timeout: req.timeout,
          killSignal: req.killSignal,
          maxBuffer: req.maxBuffer,
          input: req.input === undefined ? null : req.input,
          // A streaming-only exec is streamed (its only channel for output). Otherwise the
          // rule is unchanged: chunks only when the caller supplied an onChunk sink.
          stream: typeof req.onChunk === 'function' || req.bufferResult === false,
          // Only present when the caller asked for it, so every existing (execFile) message is
          // byte-for-byte what it was before this field existed.
          ...(req.bufferResult === undefined ? {} : { bufferResult: req.bufferResult }),
        }, (error) => {
          if (!error) return;
          const pending = this._pending.get(id);
          if (!pending) return;
          this._pending.delete(id);
          if (this._pending.size === 0) this._holdOpen(false);
          pending.reject(error);
        });
      } catch (error) {
        this._pending.delete(id);
        if (this._pending.size === 0) this._holdOpen(false);
        reject(error);
      }
    });
  }

  cancel(id, signal = 'SIGTERM') {
    const child = this.child;
    if (!child?.connected) return;
    try {
      child.send({ type: 'cancel', id, signal });
    } catch {
      /* expected: the broker exited between the connected check and the send */
    }
  }

  async close() {
    this._closed = true;
    const child = this.child;
    this.child = null;
    this._ready = false;
    this._status.pid = 0;
    this._rejectReady(exitedError('spawn broker client is closed'));
    for (const [id, pending] of this._pending) {
      this._pending.delete(id);
      pending.reject(exitedError('spawn broker client is closed'));
    }
    if (!child) return;
    // close() is awaited, so hold the loop open until the broker is really gone: otherwise an
    // unref'd handle would let the process exit before the SIGKILL guard even arms.
    this._holdOpen(true, child);
    try { child.disconnect(); } catch { /* expected: the IPC channel is already closed */ }
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* expected: already exited; the exit event still resolves */ }
        done();
      }, CLOSE_KILL_MS);
      child.once('exit', done);
    });
  }

  status() {
    return {
      pid: this._status.pid,
      ready: this.ready,
      restarts: this._status.restarts,
      exited: this._status.exited,
      inFlight: this._pending.size,
      lastError: this._status.lastError,
    };
  }
}

function exitedError(message = 'spawn broker exited') {
  const error = new Error(message);
  error.code = 'CTM_SPAWN_BROKER_EXITED';
  return error;
}

module.exports = { SpawnBrokerClient };
