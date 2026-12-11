'use strict';

function clampInt(value, fallback, min, max) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(n, max));
}

function timeoutError(label, ms) {
  const e = new Error(`${label || 'shadow task'} timed out after ${ms}ms`);
  e.code = 'SHADOW_TASK_TIMEOUT';
  return e;
}

async function withTimeout(fn, ms, label) {
  if (!ms || ms <= 0) return fn();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError(label, ms)), ms);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/*
 * ShadowExecutor bounds asynchronous shadow work. It keeps caller-facing storage
 * operations fail-open while preventing a Postgres slowdown from creating an
 * unlimited in-memory promise fan-out. `key` serializes work for a logical record
 * (for example getKv/setKv on the same key) so read comparisons do not run ahead
 * of earlier mirror writes.
 */
class ShadowExecutor {
  constructor({
    maxConcurrent = 16,
    maxPending = 5000,
    timeoutMs = 30000,
    onDrop = null,
    onError = null,
  } = {}) {
    this.maxConcurrent = clampInt(maxConcurrent, 16, 1, 1024);
    this.maxPending = clampInt(maxPending, 5000, 1, 1000000);
    this.timeoutMs = clampInt(timeoutMs, 30000, 0, 24 * 60 * 60 * 1000);
    this.onDrop = typeof onDrop === 'function' ? onDrop : null;
    this.onError = typeof onError === 'function' ? onError : null;
    this._queue = [];
    this._running = 0;
    this._pending = new Set();
    this._waiting = new Set();
    this._tails = new Map();
    this.stats = {
      scheduled: 0,
      completed: 0,
      failed: 0,
      dropped: 0,
      timedOut: 0,
      maxDepth: 0,
    };
  }

  get pendingCount() {
    return this._pending.size;
  }

  get queuedCount() {
    return this._queue.length + this._waiting.size;
  }

  get runningCount() {
    return this._running;
  }

  get depth() {
    return this.pendingCount + this._waiting.size;
  }

  schedule(task, opts = {}) {
    if (typeof task !== 'function') throw new TypeError('ShadowExecutor.schedule requires a task function');
    if (this.depth >= this.maxPending) {
      this.stats.dropped += 1;
      const rec = {
        dropped: true,
        reason: 'max_pending',
        depth: this.depth,
        key: opts.key || null,
        label: opts.label || null,
        timeoutMs: opts.timeoutMs == null ? this.timeoutMs : opts.timeoutMs,
      };
      if (this.onDrop) {
        try { this.onDrop(rec, opts); } catch { /* expected: onDrop observer callback — a throwing observer must not abort schedule(); stats.dropped was already incremented and the drop record is still returned to the caller */ }
      }
      return Promise.resolve(rec);
    }

    const keys = [...new Set(
      (Array.isArray(opts.keys) ? opts.keys : [opts.key]).filter(Boolean),
    )];
    const run = () => this._enqueue(task, opts);
    if (!keys.length) return run();

    const previous = keys.map((key) => this._tails.get(key) || Promise.resolve());
    const next = Promise.all(previous.map((promise) => promise.catch(() => { /* expected: prior same-key tail — its rejection was already delivered to that task's own caller (and onError); this schedule only needs its ordering */ }))).then(() => {
      this._waiting.delete(next);
      return run();
    });
    this._waiting.add(next);
    const tail = next.finally(() => {
      this._waiting.delete(next);
      for (const key of keys) {
        if (this._tails.get(key) === tail) this._tails.delete(key);
      }
    });
    // `tail` inherits `next`'s rejection (e.g. SHADOW_TASK_TIMEOUT). It is only
    // consumed by the *next* same-key schedule() via prev.catch(), or by drain().
    // A rarely-repeated key (e.g. getSettingsByPrefix:compare) may never get a
    // follow-up, leaving tail's rejection unhandled -> process-level
    // unhandledRejection -> fatal exit. Swallow it here: ordering still chains
    // through prev.catch() and the caller-facing promise is `next`, handled
    // separately by _track(). This changes no behavior, only stops the leak.
    tail.catch(() => { /* expected: caller-facing next promise owns the keyed task rejection */ });
    for (const key of keys) this._tails.set(key, tail);
    return next;
  }

  chainAfterKey(key, task, opts = {}) {
    if (!key) return this.schedule(task, opts);
    const prev = this._tails.get(key) || Promise.resolve();
    return prev.catch(() => { /* expected: prior same-key tail — its rejection was already delivered to that task's own caller (and onError); chainAfterKey only needs its ordering */ }).then(() => this.schedule(task, { ...opts, key: opts.key || key }));
  }

  async drain({ timeoutMs = 5000 } = {}) {
    const pending = Promise.allSettled([...this._pending, ...this._waiting, ...this._tails.values()]);
    if (!timeoutMs) return pending;
    let timer;
    try {
      await Promise.race([
        pending,
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _enqueue(task, opts) {
    this.stats.scheduled += 1;
    this.stats.maxDepth = Math.max(this.stats.maxDepth, this.depth + 1);
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const item = { task, opts, resolve, reject };
    this._pending.add(promise);
    promise.finally(() => this._pending.delete(promise)).catch(() => { /* expected: pending-set cleanup tail — the task rejection is delivered to the caller through `promise` itself (returned below) and counted in stats.failed by _pump; this derived tail must not become a second unhandledRejection */ });
    this._queue.push(item);
    this._pump();
    return promise;
  }

  _pump() {
    while (this._running < this.maxConcurrent && this._queue.length) {
      const item = this._queue.shift();
      const timeoutMs = item.opts.timeoutMs == null ? this.timeoutMs : item.opts.timeoutMs;
      const startedAt = Date.now();
      this._running += 1;
      Promise.resolve()
        .then(() => withTimeout(item.task, timeoutMs, item.opts.label))
        .then((result) => {
          this.stats.completed += 1;
          item.resolve(result);
        })
        .catch((e) => {
          this.stats.failed += 1;
          const timedOut = e && e.code === 'SHADOW_TASK_TIMEOUT';
          if (timedOut) this.stats.timedOut += 1;
          if (this.onError) {
            try {
              this.onError(e, item.opts, {
                durationMs: Math.max(0, Date.now() - startedAt),
                key: item.opts.key || null,
                label: item.opts.label || null,
                timedOut,
                timeoutMs,
              });
            } catch { /* expected: onError observer callback — a throwing observer must not mask the task error; stats.failed was already counted and item.reject(e) below still delivers it to the caller */ }
          }
          item.reject(e);
        })
        .finally(() => {
          this._running -= 1;
          this._pump();
        });
    }
  }
}

module.exports = { ShadowExecutor, withTimeout };
