'use strict';

// Pure helpers for
// db-owner-worker-client.js's close() timeout evidence -- kept out of that
// class body so the file-size ratchet doesn't force a choice between this
// instrumentation and other work (the class already sat at its ceiling).

const { opNameForId } = require('./db-owner-heartbeat');

function dbOwnerClosedError(closed) {
  return Object.assign(new Error('DB owner worker closed'), { code: 'CTM_DB_OWNER_CLOSED', closed });
}

// What the worker posts in place of enqueueing a request once close() has
// already been requested.
function closingRequestError(op) {
  return Object.assign(new Error(`DB owner worker is closing: ${op || 'unknown'}`), { code: 'CTM_DB_OWNER_CLOSING' });
}

// Best-effort match of a head-op name to the pending request it belongs to
// (the oldest still-executing one, if several share the op name).
function findActivePendingByOp(pendingMap, opName) {
  let found = null;
  for (const [requestId, pending] of pendingMap) {
    if (pending.startedAt > 0 && pending.op === opName && (!found || pending.startedAt < found.startedAt)) {
      found = { requestId, startedAt: pending.startedAt };
    }
  }
  return found ? { requestId: found.requestId } : null;
}

// Structured sibling of the client's _describeWorkerActive() sentence:
// heartbeat evidence first, the out-of-band {type:'status'} reply as fallback.
function describeWorkerActiveStructured({ heartbeat, status, pending }) {
  const hb = heartbeat?.read();
  if (hb && hb.beat > 0 && hb.opId !== 0) {
    const opName = opNameForId(hb.opId) || `op#${hb.opId}`;
    return { op: opName, requestId: findActivePendingByOp(pending, opName)?.requestId ?? null, ageMs: hb.activeMs };
  }
  const s = status || {};
  if (!s.workerActive) return null;
  const ageMs = s.workerActiveSince ? Math.max(0, Date.now() - s.workerActiveSince) : 0;
  return { op: s.workerActive, requestId: findActivePendingByOp(pending, s.workerActive)?.requestId ?? null, ageMs };
}

function formatCloseTimeoutLine({ timeoutMs, active, pending, queueDepths }) {
  return `[ctm-db-worker] close timed out after ${timeoutMs}ms; `
    + `active=${active ? active.op : 'none'} ageMs=${active ? active.ageMs : 0} `
    + `pending=${pending} queue=u${queueDepths ? queueDepths.urgent : '?'}`
    + `/h${queueDepths ? queueDepths.high : '?'}/l${queueDepths ? queueDepths.low : '?'}`;
}

// Races the worker's
// `{type:'closed'}` ack against `timeoutMs`, resolving (never rejecting) with the client's
// close() contract. `snapshotActive()` is called only on timeout, so it stays cheap
// (heartbeat read + pending scan) on the far more common clean-close path. NEVER calls
// worker.terminate() -- a thread holding a live better-sqlite3 handle is outside SQLite's
// crash-safety promise (that covers whole-process death, not in-address-space teardown), so
// a timed-out or postMessage-failed close leaves the worker thread running; the caller (the
// process-exit contract) is what decides whether the whole process needs a SIGKILL.
function raceWorkerClose(worker, { timeoutMs, snapshotActive }) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome) => { if (!done) { done = true; resolve(outcome); } };
    let timer = null;
    const onMessage = (msg) => {
      if (msg?.type !== 'closed') return;
      if (timer) clearTimeout(timer);
      worker.off('message', onMessage);
      // The worker's own `closed` message carries `cancelled`/`closeError` for anyone
      // listening on the worker directly; close()'s resolved shape stays the pinned
      // {ok, closed, durationMs} contract rather than growing with it.
      finish({ ok: true, closed: 'clean', durationMs: Date.now() - startedAt });
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const { active, pending, queueDepths } = snapshotActive();
        console.error(formatCloseTimeoutLine({ timeoutMs, active, pending, queueDepths }));
        worker.off('message', onMessage);
        finish({
          ok: false, closed: 'timed_out', durationMs: Date.now() - startedAt, timeoutMs, active, pending, queueDepths,
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    worker.on('message', onMessage);
    try { worker.postMessage({ type: 'close' }); }
    catch (error) {
      if (timer) clearTimeout(timer);
      worker.off('message', onMessage);
      const message = error?.message || String(error);
      console.error(`[ctm-db-worker] close postMessage failed: ${message}`);
      finish({ ok: false, closed: 'post_failed', durationMs: Date.now() - startedAt, error: message });
    }
  });
}

module.exports = {
  dbOwnerClosedError,
  closingRequestError,
  findActivePendingByOp,
  describeWorkerActiveStructured,
  formatCloseTimeoutLine,
  raceWorkerClose,
};
