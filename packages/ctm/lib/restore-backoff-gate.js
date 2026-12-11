'use strict';

// The restore-backoff admission gate that runs BEFORE a deferred-restore attempt is admitted
// (server.js _startDeferredRestoreSessionAttempt). Extracted verbatim from server.js
// (`_awaitRestoreBackoffOutsideGate`) so server.js stays under its file-size ratchet when the
// restart-codex-launch-gate design adds the MCP wait and the server-owned retry.
//
// Semantics (unchanged):
//   - disabled backoff -> always allow;
//   - `source` matching /auto-resume/ is background: it never waits, it is skipped when the
//     ledger says so, and it counts against the auto-attempt ceiling;
//   - every other source is user-initiated (attach, input, queued-input, prewarm, and
//     'prepare-retry' of the restart-codex-launch-gate design — which continues a user's
//     activation): allowed past the auto ceiling, but a cooldown is waited out (bounded by
//     maxCooldownMs) unless this is an unclaimed prewarm;
//   - after a wait the session must still be the live, deferred, non-closing one.
//
// The two silent bails below are pure skips of THIS attempt -- they change no
// return value, they only report through the injected `onSkip(reason, id, session)` dep (default
// no-op, so this module stays server-free and its unit tests need no lifecycle singleton).

function createAwaitRestoreBackoffOutsideGate({
  enabled,
  restoreBackoff,
  recordSessionDiagnostic,
  getSession,
  maxCooldownMs,
  now = Date.now,
  setTimer = setTimeout,
  onSkip = () => {},
}) {
  return async function awaitRestoreBackoffOutsideGate(session, opts = {}) {
    if (!enabled) return true;
    const task = session?._restoreTask || {};
    if (!task.session_id) { onSkip('BackoffTaskMissingSessionId', task.session_id, session); return false; }
    const source = String(opts.source || '');
    const background = /auto-resume/.test(source);
    const decision = restoreBackoff.shouldAttempt(task.session_id, now(), { userInitiated: !background });
    if (!decision.allow) {
      const canWait = !background
        && decision.retryAfterMs > 0
        && (opts.prewarm !== true || !!session._prewarmClaimedSource);
      recordSessionDiagnostic(task.session_id, canWait ? 'restore-backoff-wait' : 'restore-backoff-skip', {
        source,
        reason: decision.reason,
        retryAfterMs: decision.retryAfterMs,
        attempts: restoreBackoff.peek(task.session_id)?.count || 0,
      });
      if (!canWait) return false;
      await new Promise((resolve) => {
        const timer = setTimer(resolve, Math.min(decision.retryAfterMs, maxCooldownMs));
        timer?.unref?.();
      });
      const latest = getSession(task.session_id);
      if (latest !== session || !session._restoreDeferred || session._closing || session._exited) {
        onSkip('BackoffSessionReplaced', task.session_id, session);
        return false;
      }
    }
    return true;
  };
}

module.exports = { createAwaitRestoreBackoffOutsideGate };
