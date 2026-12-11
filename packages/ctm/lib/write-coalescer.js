'use strict';

// Generic write-coalescer. Buffers individual enqueued items and flushes them as ONE batch, so a
// high-frequency per-event durable write (e.g. per-approval observation rows) collapses into a
// few batched DB ops instead of one worker round-trip + transaction + write-lock acquire per event.
//
// This is the storage-agnostic generalization of lib/session-diagnostics-batch.js (which keeps its
// own diagnostic-shaped enqueue signature): here enqueue takes an arbitrary item and flush receives
// the array of items. Pure + dependency-injected (timers, degraded probe, sync escape hatch) so it
// is unit-testable without booting the server or touching a DB.
//
//   - flush(batch)        persist a coalesced array (ideally ONE transaction / worker op)
//   - flushExit(batch)    last-chance write at shutdown; ignores the degraded gate (defaults to flush)
//   - isDegraded()        true while the writer is saturated → keep buffering, don't pile on
//   - writeSync(item)     synchronous per-item write for the sync kill switch
//   - onDrop(n)/onError   bounded-buffer drop + flush-failure callbacks
//   - setTimer/clearTimer injectable timers (real ones unref in server.js)
//
// Returns { enqueue, flushNow, flushForExit, pendingCount }.
function createWriteCoalescer(opts = {}) {
  const flush = typeof opts.flush === 'function' ? opts.flush : () => {};
  const flushExit = typeof opts.flushExit === 'function' ? opts.flushExit : flush;
  const isDegraded = typeof opts.isDegraded === 'function' ? opts.isDegraded : () => false;
  const writeSync = typeof opts.writeSync === 'function' ? opts.writeSync : null;
  const onDrop = typeof opts.onDrop === 'function' ? opts.onDrop : () => {};
  const onError = typeof opts.onError === 'function' ? opts.onError : () => {};
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : ((h) => clearTimeout(h));
  const flushMs = Math.max(1, Number(opts.flushMs) || 1500);
  const batchMax = Math.max(1, Number(opts.batchMax) || 500);
  const maxBuffer = Math.max(batchMax, Number(opts.maxBuffer) || 2000);
  const sync = !!opts.sync;

  let pending = [];
  let timer = null;

  function arm() {
    if (timer) return;
    timer = setTimer(() => { timer = null; flushNow(); }, flushMs);
  }
  function disarm() {
    if (timer) { clearTimer(timer); timer = null; }
  }

  function enqueue(item) {
    if (sync) {
      if (writeSync) writeSync(item);
      return;
    }
    pending.push(item);
    if (pending.length > maxBuffer) {
      // Bound memory during a long degradation: drop oldest durable items.
      const overflow = pending.length - maxBuffer;
      pending.splice(0, overflow);
      onDrop(overflow);
    }
    if (pending.length >= batchMax) flushNow();
    else arm();
  }

  function flushNow() {
    disarm();
    if (!pending.length) return;
    if (isDegraded()) { arm(); return; } // shed load while the writer is saturated
    const batch = pending;
    pending = [];
    try { flush(batch); } catch (e) { onError(e, batch.length); }
  }

  // Best-effort flush for graceful/fatal shutdown: persist while the DB is still open,
  // ignoring the degraded gate (last chance before close).
  function flushForExit() {
    disarm();
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    try { flushExit(batch); } catch (e) { onError(e, batch.length); }
  }

  return { enqueue, flushNow, flushForExit, pendingCount: () => pending.length };
}

module.exports = { createWriteCoalescer };
