'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { fork } = require('node:child_process');
const { boolFlag, registerFlag } = require('./env-flags');
const { workerOptions, forkExecArgv } = require('@memda/shared/worker-heap-options');

// On Linux a fork() made from ANY thread
// of the 2-3 GB CTM server copies its page tables while holding the mmap lock, which stalls the
// main thread (measured: 49-68 ms event-loop p99 while a worker_thread ran execFile('git') in a
// loop). The worker is therefore started as its own (small) process by default, so its git
// children fork from that process. CTM_WORKTREE_WORKER_PROCESS=0 keeps today's worker_thread.
registerFlag('CTM_WORKTREE_WORKER_PROCESS', {
  kind: 'bool',
  default: true,
  desc: 'run workers/worktree-worker.js as its own forked process (default) instead of a '
    + 'worker_thread, so its git children fork from a small process rather than the server. Set 0 '
    + 'to keep the in-server worker_thread.',
  expires: null,
});

// worker_threads' Worker surface as this file and its callers use it: postMessage / on / off /
// terminate. A forked child_process exposes send / on / off / kill instead, so this adapter maps
// one onto the other and every other line of this class stays unchanged.
class WorkerProcessAdapter {
  constructor(child) {
    this.child = child;
    this.pid = child.pid;
    this.exited = false;
    this.exitCode = null;
    this._listeners = { message: new Set(), error: new Set(), exit: new Set() };
    this._exitWaiters = [];
    child.on('message', (message) => this._emit('message', message));
    child.on('error', (error) => this._emit('error', error));
    child.on('exit', (code, signal) => {
      // A worker_thread reports one numeric code; a child_process reports the signal separately
      // with code === null. Fold them here so the client's exit handling is transport-agnostic.
      this.exited = true;
      this.exitCode = code === null || code === undefined ? signal : code;
      for (const waiter of this._exitWaiters.splice(0)) waiter(this.exitCode);
      this._emit('exit', this.exitCode);
    });
  }

  _emit(event, payload) {
    for (const listener of [...this._listeners[event]]) listener(payload);
  }

  postMessage(message) {
    // child.send throws synchronously once the channel is closed (the caller's try/catch covers
    // that, exactly as it covers a closed MessagePort). A callback error is the async spelling of
    // the same failure, so it is surfaced as the 'error' event the client already handles.
    return this.child.send(message, undefined, (error) => {
      if (error) this._emit('error', error);
    });
  }

  // Hold or release the server's event loop. The client refs the process only while a start, a
  // request or a close is outstanding, so an awaited result can never be lost to an empty loop,
  // and an idle worker never keeps the server alive.
  ref() {
    this.child.ref();
    this.child.channel?.ref?.();
  }

  unref() {
    this.child.unref();
    this.child.channel?.unref?.();
  }

  on(event, handler) {
    this._listeners[event]?.add(handler);
    return this;
  }

  once(event, handler) {
    const wrapped = (payload) => { this.off(event, wrapped); handler(payload); };
    return this.on(event, wrapped);
  }

  off(event, handler) {
    this._listeners[event]?.delete(handler);
    return this;
  }

  // Same contract as worker_threads' terminate(): SIGTERM now, SIGKILL if the process is still
  // alive 1 000 ms later, resolving with the exit code once it is gone.
  terminate() {
    if (this.exited) return Promise.resolve(this.exitCode);
    return new Promise((resolve) => {
      this._exitWaiters.push(resolve);
      /* deadline-exempt: the one-shot TERM-then-KILL escalation grace of a terminate() the caller already decided to run (the caller's own closeTimeoutMs bounds the wait for it) — not a recovery or resume deadline; cleared by the exit event and unref'd, and there is at most one per client */
      const killer = setTimeout(() => {
        if (!this.exited) this.child.kill('SIGKILL');
      }, 1000);
      killer.unref?.();
      this.child.kill('SIGTERM');
    });
  }
}

class WorktreeWorkerClient {
  constructor(options = {}) {
    this.workerPath = options.workerPath || path.resolve(__dirname, '..', 'workers', 'worktree-worker.js');
    this.requestTimeoutMs = Math.max(1000, Number(options.requestTimeoutMs) || 60_000);
    this.closeTimeoutMs = Math.max(100, Number(options.closeTimeoutMs) || 5_000);
    this.worker = null;
    this.startPromise = null;
    this.ready = false;
    this.closed = false;
    this._closing = false;
    this.nextRequestId = 1;
    this.pending = new Map();
    // Workers that announced `recycling` are detached from `this.worker` but kept referenced until
    // they exit, so their 'exit' can only reject the requests that were sent to THEM.
    this._recycledWorkers = new Set();
    this.recycles = 0;
    this.lastExit = null;
    this.lastStatus = { active: '', queued: 0, activeGitProbes: 0, pendingGitProbes: 0, peakGitProbes: 0 };
  }

  start() {
    if (this.closed) return Promise.reject(Object.assign(new Error('worktree worker is closed'), { code: 'CTM_WORKTREE_WORKER_CLOSED' }));
    if (this.ready) return Promise.resolve(this);
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const worker = this._spawnWorker();
      this.worker = worker;
      const failStart = (error) => {
        // Only the client's CURRENT worker may fail the start; a detached generation's exit is
        // handled by the exit listener below and must never clear a newer worker's handshake.
        if (this.worker !== worker) return;
        if (this.ready) return;
        this.worker = null;
        this.startPromise = null;
        reject(error);
      };
      worker.on('message', (message) => {
        const isCurrent = this.worker === worker;
        if (isCurrent && message?.status) this.lastStatus = message.status;
        if (message?.type === 'recycling') {
          this._detachRecycled(worker, message.status);
          return;
        }
        if (message?.type === 'ready') {
          if (!isCurrent) return;
          this.ready = true;
          this._syncLoopRef();
          resolve(this);
          return;
        }
        if (message?.type === 'progress') {
          const pending = this.pending.get(message.requestId);
          if (!pending || typeof pending.onProgress !== 'function') return;
          try { pending.onProgress(message.event || {}); } catch (_) {}
          return;
        }
        if (message?.type === 'response') {
          const pending = this.pending.get(message.requestId);
          if (!pending) return;
          this.pending.delete(message.requestId);
          this._cleanupPending(pending);
          this._syncLoopRef();
          if (message.error) {
            const error = new Error(message.error.message || 'worktree worker request failed');
            Object.assign(error, message.error);
            pending.reject(error);
          } else {
            pending.resolve(message.result);
          }
          return;
        }
        if (message?.type === 'closed' && isCurrent) this.ready = false;
      });
      worker.on('error', (error) => {
        failStart(error);
        this._rejectAll(error, worker);
      });
      worker.on('exit', (code) => {
        // A child_process reports a signal with code === null; WorkerProcessAdapter folds the signal
        // into `code`, so a string is the signal and there is no numeric code.
        const signal = typeof code === 'string' ? code : null;
        const exitCode = typeof code === 'string' ? null : code;
        const error = Object.assign(new Error(`worktree worker exited with code ${code}`), { code: 'CTM_WORKTREE_WORKER_EXIT' });
        // A worker_thread that dies before 'ready' emits 'error' first (failStart above); a forked
        // process emits only 'exit', so an exit before ready must fail the start here too, or a
        // caller awaiting start() waits forever. (No-op once ready or already failed.)
        failStart(error);
        // Only clear the client's worker if THIS generation still owns it: a recycled worker's exit
        // must not tear down the fresh worker a racing request already started.
        if (this.worker === worker) {
          this.ready = false;
          this.worker = null;
          this.startPromise = null;
        }
        // Record the exit (its inflight line names the requests still pending on THIS worker) before
        // rejecting them, and only then drop the recycle marker.
        this._recordExit(worker, exitCode, signal);
        // Scope the rejection to the requests sent to THIS worker, so a clean recycle's exit never
        // fails a request that went to the new generation.
        this._rejectAll(error, worker);
        this._recycledWorkers.delete(worker);
      });
    });
    return this.startPromise;
  }

  // `recycling`: the worker decided its idle heap was too big and is exiting cleanly. Detach it
  // (ready=false, worker=null, startPromise=null) so the next request() forks a fresh worker; the
  // old worker is left referenced until its 'exit' (its pending requests — none in the normal idle
  // case — are rejected by that exit, never the new worker's).
  _detachRecycled(worker, status) {
    if (!this._recycledWorkers.has(worker)) {
      this._recycledWorkers.add(worker);
      this.recycles += 1;
      const heap = status?.heap || {};
      // eslint-disable-next-line no-console
      console.error(`[worktree-worker] recycling reason=heap used=${heap.usedMb ?? '?'} limit=${heap.limitMb ?? '?'} pct=${heap.recycleAtPct ?? '?'} recycles=${this.recycles}`);
    }
    if (this.worker === worker) {
      this.worker = null;
      this.ready = false;
      this.startPromise = null;
    }
    this._syncLoopRef();
  }

  // One line per exit that was NOT announced by `recycling`, naming the ops still in flight on that
  // worker. `lastExit` is recorded for every exit (a clean recycle records code 0).
  _recordExit(worker, code, signal) {
    const inflight = this._inflightSummary(worker);
    this.lastExit = { code, signal, inflight, at: Date.now() };
    const recycled = this._recycledWorkers.has(worker);
    const crashed = signal != null || (typeof code === 'number' && code !== 0);
    if (!recycled && !this._closing && crashed) {
      const shownCode = code === null || code === undefined ? 'null' : code;
      // eslint-disable-next-line no-console
      console.error(`[worktree-worker] exited code=${shownCode} signal=${signal || 'null'} inflight=${inflight}`);
    }
  }

  // `opxN,...` for the pending requests sent to `worker` (or every pending request when `worker` is
  // null), in insertion order.
  _inflightSummary(worker) {
    const counts = new Map();
    for (const pending of this.pending.values()) {
      if (worker && pending.worker !== worker) continue;
      counts.set(pending.op, (counts.get(pending.op) || 0) + 1);
    }
    return [...counts.entries()].map(([op, count]) => `${op}x${count}`).join(',');
  }

  // The one place the transport is chosen. Default: fork the worker as its own process.
  // CTM_WORKTREE_WORKER_PROCESS=0 keeps the worker_thread, byte-for-byte as before.
  _spawnWorker() {
    if (!boolFlag('CTM_WORKTREE_WORKER_PROCESS', true)) {
      // A worker_thread cannot take `--expose-gc` through execArgv (ERR_WORKER_INVALID_EXEC_ARGV);
      // the thread transport therefore recycles on the raw heap ratio, and the fork below is the
      // transport that gets the gc() re-measure.
      return new Worker(this.workerPath, workerOptions('worktreeWorker', { env: { ...process.env } }));
    }
    const child = fork(this.workerPath, [], {
      env: { ...process.env },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
      // `--expose-gc` is what makes the idle recycle measure a post-gc heap: a heap that is merely
      // uncollected garbage is reclaimed rather than recycled away from under the next caller.
      execArgv: forkExecArgv('ctm.worktreeWorker', ['--expose-gc']),
    });
    // The child starts ref'd: until it reports ready the start handshake is outstanding.
    // _syncLoopRef() releases it once the worker is idle, so an idle worker never holds the
    // server's event loop open, while an awaited start/request/close always does.
    return new WorkerProcessAdapter(child);
  }

  async request(op, payload = {}, options = {}) {
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || this.requestTimeoutMs);
    // One deadline covers both the retry and the original, so a recycle that lands on the wire never
    // extends the caller's budget.
    const deadline = Date.now() + timeoutMs;
    return await this._requestWithRetry(op, payload, options, deadline, false);
  }

  // A request the worker refused because it was recycling is safe to send once more; the retry runs
  // on whatever worker the client has by then (a fresh one, since `recycling` detached the old one).
  async _requestWithRetry(op, payload, options, deadline, retried) {
    try {
      return await this._sendOnce(op, payload, options, deadline);
    } catch (error) {
      if (!retried && error && error.code === 'CTM_WORKTREE_WORKER_RECYCLING') {
        return await this._requestWithRetry(op, payload, options, deadline, true);
      }
      throw error;
    }
  }

  async _sendOnce(op, payload, options, deadline) {
    const startRemainingMs = Math.max(1, deadline - Date.now());
    let startTimer;
    try {
      await Promise.race([
        this.start(),
        new Promise((_, reject) => {
          startTimer = setTimeout(() => reject(Object.assign(
            new Error(`worktree worker request timed out during startup: ${op}`),
            { code: 'CTM_WORKTREE_WORKER_TIMEOUT' },
          )), startRemainingMs);
          startTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(startTimer);
    }
    if (!this.worker) throw Object.assign(new Error('worktree worker is unavailable'), { code: 'CTM_WORKTREE_WORKER_UNAVAILABLE' });
    // Bind this request to the worker that exists right now, so its exit can be scoped to it.
    const worker = this.worker;
    const requestId = this.nextRequestId++;
    const remainingMs = Math.max(1, deadline - Date.now());
    return await new Promise((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        timer: null,
        op,
        worker,
        onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
        signal: options.signal || null,
        abortListener: null,
      };
      const forget = () => {
        this.pending.delete(requestId);
        this._cleanupPending(pending);
        this._syncLoopRef();
      };
      pending.timer = setTimeout(() => {
        try { worker.postMessage({ type: 'cancel', requestId }); } catch (_) {}
        forget();
        reject(Object.assign(new Error(`worktree worker request timed out: ${op}`), { code: 'CTM_WORKTREE_WORKER_TIMEOUT' }));
      }, remainingMs);
      pending.timer.unref?.();
      if (pending.signal) {
        pending.abortListener = () => {
          try { worker.postMessage({ type: 'cancel', requestId }); } catch (_) {}
        };
        try { pending.signal.addEventListener('abort', pending.abortListener, { once: true }); } catch (_) {}
      }
      this.pending.set(requestId, pending);
      this._syncLoopRef();
      try {
        // `deadlineMs` is the same instant this client's own timer fires at, and it is what lets the
        // worker drop the task at dequeue if the timeout's `cancel` never reaches it (worker
        // restart, lost message): a queued request nobody is waiting for must not hold its payload
        // or cost the lane. The worker applies a grace on top, so this normal path still reports
        // CTM_WORKTREE_WORKER_TIMEOUT here, never CTM_WORKTREE_WORKER_EXPIRED.
        worker.postMessage({ type: 'request', requestId, op, payload, deadlineMs: Date.now() + remainingMs });
        if (pending.signal?.aborted) pending.abortListener();
      } catch (error) {
        forget();
        reject(error);
      }
    });
  }

  // A forked worker holds the event loop only while something is awaited on it: the start
  // handshake, a pending request, or a close. Unref'ing it unconditionally let the loop empty
  // while a caller awaited (the awaited promise was then dropped unresolved). The worker_thread
  // path is left exactly as before.
  _syncLoopRef() {
    const worker = this.worker;
    if (!(worker instanceof WorkerProcessAdapter) || worker.exited) return;
    if (!this.ready || this.pending.size > 0 || this._closing) worker.ref();
    else worker.unref();
  }

  getStatus() {
    return {
      ready: this.ready,
      closed: this.closed,
      pending: this.pending.size,
      recycles: this.recycles,
      lastExit: this.lastExit,
      ...this.lastStatus,
    };
  }

  _cleanupPending(pending) {
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) {
      try { pending.signal.removeEventListener('abort', pending.abortListener); } catch (_) {}
    }
  }

  // Reject the pending requests sent to `worker` — or every pending request when `worker` is null
  // (a deliberate close). Scoping by worker is what keeps a recycled generation's exit from failing
  // requests that were sent to the fresh worker.
  _rejectAll(error, worker = null) {
    for (const [requestId, pending] of this.pending) {
      if (worker && pending.worker !== worker) continue;
      this._cleanupPending(pending);
      this.pending.delete(requestId);
      pending.reject(error);
    }
    this._syncLoopRef();
  }

  async close() {
    if (this.closed) return { ok: true, alreadyClosed: true };
    this.closed = true;
    this._closing = true;
    const worker = this.worker;
    if (!worker) {
      this._rejectAll(new Error('worktree worker closed'));
      await this._terminateRecycled();
      return { ok: true };
    }
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => worker.terminate().finally(finish), this.closeTimeoutMs);
      timer.unref?.();
      const onMessage = (message) => {
        if (message?.type !== 'closed') return;
        clearTimeout(timer);
        worker.off('message', onMessage);
        finish();
      };
      worker.on('message', onMessage);
      this._syncLoopRef();
      try { worker.postMessage({ type: 'close' }); }
      catch { clearTimeout(timer); worker.terminate().finally(finish); }
    });
    this.ready = false;
    this._closing = false;
    if (worker instanceof WorkerProcessAdapter && !worker.exited) worker.unref();
    this.worker = null;
    this._rejectAll(new Error('worktree worker closed'));
    await this._terminateRecycled();
    return { ok: true };
  }

  // A worker detached by `recycling` normally exits on its own within its flush grace; closing the
  // client must not leave one behind if the caller gets there first.
  async _terminateRecycled() {
    for (const worker of [...this._recycledWorkers]) {
      this._recycledWorkers.delete(worker);
      // expected: a recycled worker that already exited rejects nothing here; termination is best-effort
      if (worker && typeof worker.terminate === 'function') await worker.terminate().catch(() => { /* expected: already exited */ });
    }
  }
}

function createWorktreeWorkerClient(options) {
  return new WorktreeWorkerClient(options);
}

module.exports = { WorktreeWorkerClient, createWorktreeWorkerClient };
