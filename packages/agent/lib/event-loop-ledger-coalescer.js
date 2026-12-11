'use strict';

// The
// `runtime_event:event_loop` ledger write is coalesced to at most ONE write per window
// (30 s) per process. A stall storm used to enqueue one owner write per 1 s monitor
// window — on a busy host each one contended the brain write lock and was itself a
// `sqlite_write_retry` source. Within a window the coalescer keeps the warning with the
// largest block and a count of every stall it absorbed; the pending summary is written
// when the next window opens. The first stall after a quiet window is written at once.

const DEFAULT_WINDOW_MS = 30_000;

function createEventLoopLedgerCoalescer({
  write,
  windowMs = DEFAULT_WINDOW_MS,
  now = Date.now,
  schedule = (fn, ms) => setTimeout(fn, ms), /* deadline-exempt: a coalescing window flush, not a wait on any operation */
  cancel = (handle) => clearTimeout(handle),
} = {}) {
  if (typeof write !== 'function') throw new TypeError('createEventLoopLedgerCoalescer requires write(summary)');
  const window = Math.max(1, Number(windowMs) || DEFAULT_WINDOW_MS);
  let lastWriteAt = null;
  let pending = null;
  let timer = null;
  let closed = false;

  function flush() {
    timer = null;
    if (!pending || closed) return;
    const summary = pending;
    pending = null;
    lastWriteAt = now();
    write(summary);
  }

  function offer(warning = {}) {
    if (closed) return;
    const maxMs = Number(warning.maxMs) || 0;
    const count = Math.max(1, Number(warning.count) || 1);
    if (!pending) pending = { ...warning, maxMs, count };
    else {
      const total = pending.count + count;
      if (maxMs > pending.maxMs) pending = { ...warning, maxMs, count: total };
      else pending.count = total;
    }
    if (timer) return;
    const elapsed = lastWriteAt == null ? Infinity : now() - lastWriteAt;
    if (elapsed >= window) { flush(); return; }
    timer = schedule(flush, window - elapsed);
    timer?.unref?.();
  }

  function close() {
    closed = true;
    pending = null;
    if (timer) { cancel(timer); timer = null; }
  }

  return { offer, flush, close, pending: () => (pending ? { ...pending } : null) };
}

module.exports = { createEventLoopLedgerCoalescer, DEFAULT_WINDOW_MS };
