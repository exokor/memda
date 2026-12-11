'use strict';

// After a RETRYABLE deferred-restore prepare
// failure, nothing previously retried it -- the catch block in _startDeferredRestoreSessionNow
// recorded rows, sent the wire payload, and returned false; the auto-resume drain's in-pass
// retry only covers ids selected into the one-shot boot pass; the client only re-narrates. This
// module is the pure/injectable core of the server-owned retry timer: server.js keeps only a
// thin binding (`_scheduleDeferredRestoreRetry`) that supplies the real singletons.
//
// Extracted to lib/ (rather than left inline in server.js) so server.js stays under its
// file-size ratchet, and so the delay math / no-op guards / one-timer-per-session behavior can
// be exercised directly with mock timers instead of through the whole WS/session machinery.

const crypto = require('node:crypto');

// Deterministic per-session jitter so N sessions failing at once don't all re-fire their
// retry timer on the same tick; hash-derived (not Math.random()) so tests assert exact delays.
function prepareRetryJitterMs(sessionId) {
  return parseInt(crypto.createHash('sha1').update(String(sessionId || '')).digest('hex').slice(0, 4), 16) % 500;
}

// The coalescing "start a deferred restore on the next tick" scheduler, extracted verbatim from
// server.js (`_scheduleDeferredRestoreStart`) so server.js stays under its file-size ratchet;
// the retry timer below is one more caller of it (with source:'prepare-retry').
//
// The bails report through the injected `onSkip(reason, id, session)` dep (default
// no-op) and change no return value -- `RetryAlreadyStarting` in particular still returns TRUE: an
// attempt is already in flight, which is a success-shaped bail, not a skip of the session.
function createScheduleDeferredRestoreStart({ getSession, startDeferredRestoreSession, log = console.error, onSkip = () => {} }) {
  return function scheduleDeferredRestoreStart(session, opts = {}) {
    if (!session?._restoreDeferred) { onSkip('RetryNotDeferred', session?.id, session); return false; }
    if (!session._deferredInputGeneration) {
      session._deferredInputGeneration = Math.max(1, Number(session._terminalLifecycleCounter || 0) + 1);
    }
    session._restoreStartOpts = {
      ...(session._restoreStartOpts || {}),
      ...(opts || {}),
    };
    if (session._restoreStarting || session._restoreStartTimer) { onSkip('RetryAlreadyStarting', session.id, session); return true; }
    session._restoreStartTimer = setTimeout(() => {
      session._restoreStartTimer = null;
      const latest = getSession(session.id);
      if (!latest?._restoreDeferred) return;
      // Fire-and-forget the async restore; nothing here awaits it.
      Promise.resolve(startDeferredRestoreSession(latest, latest._restoreStartOpts || {}))
        .catch((e) => log('[ctm] scheduled restore start error:', e.message));
    }, 0);
    if (session._restoreStartTimer && typeof session._restoreStartTimer.unref === 'function') {
      session._restoreStartTimer.unref();
    }
    return true;
  };
}

function scheduleDeferredRestoreRetry(session, params, deps) {
  const { opts = {}, retryAfterMs = 0, attempt = 0, code = '' } = params || {};
  const {
    getSession, recordSessionDiagnostic, scheduleStart,
    setTimer = setTimeout, clearTimer = clearTimeout, jitterMs = prepareRetryJitterMs,
    onSkip = () => {},
  } = deps;
  if (!session?._restoreDeferred || session._closing || session._exited) { onSkip('RetryNotDeferred', session?.id, session); return false; }
  const source = String(opts.source || '');
  const openClients = (session.clients || []).filter((client) => client?.readyState === 1).length;
  // No open client and a background origin: nothing is waiting to see the retry, and a
  // background drain will pick this session up again on its own cadence -- don't arm a timer
  // that will just fire into an empty room. An 'attach'-sourced failure (or any other
  // user-initiated source) still schedules: the client may reconnect before the timer fires.
  if (openClients === 0 && /auto-resume|prewarm/.test(source)) { onSkip('RetryNoClients', session.id, session); return false; }
  const delayMs = Math.max(1500, Number(retryAfterMs) || 0) + jitterMs(session.id);
  if (session._prepareRetryTimer) clearTimer(session._prepareRetryTimer);
  session._prepareRetryTimer = setTimer(() => {
    session._prepareRetryTimer = null;
    // The fire-time guard records NOTHING -- it is an idempotent re-arm guard
    // (something else already started / this session is gone), not a skip predicate.
    const latest = getSession(session.id);
    if (!latest?._restoreDeferred || latest._restoreStarting || latest._closing || latest._exited) return;
    scheduleStart(latest, { ...opts, source: 'prepare-retry' });
  }, delayMs);
  session._prepareRetryTimer?.unref?.();
  recordSessionDiagnostic(session.id, 'deferred-restore-retry-scheduled', { attempt, code, delayMs, source, openClients });
  return true;
}

// Factory binding, same shape as lib/restore-backoff-gate.js's createAwaitRestoreBackoffOutsideGate:
// server.js supplies the singleton deps once and gets back a (session, params) => bool call.
function createScheduleDeferredRestoreRetry(deps) {
  return (session, params) => scheduleDeferredRestoreRetry(session, params, deps);
}

module.exports = {
  prepareRetryJitterMs,
  createScheduleDeferredRestoreStart,
  scheduleDeferredRestoreRetry,
  createScheduleDeferredRestoreRetry,
};
