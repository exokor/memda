'use strict';
// Option B state-sync — restore frame-hold lifecycle (pure data shape + backstop arming).
//
// While a session hydrates on restore/resume, the server drops every state-sync render frame
// (the drop gate keys on `session._stateSyncRestoreHold`). The hold is released by an
// output-driven settle timer that is re-armed by each post-restore PTY chunk — fine for a
// session that repaints, but a session resumed IDLE at its prompt emits no output, so without
// a set-time backstop the hold would never release and the terminal/input box stays frozen
// until a tab switch repaints via the attach/snapshot path.
//
// This module owns the two pieces that benefit from isolated, deterministic tests: the hold's
// data shape and the absolute-release backstop arming (idempotent, fired by an INJECTED timer
// so the side-effectful release path can stay in server.js). The settle timer is intentionally
// NOT modeled here — it must remain output-driven in the caller.

function createRestoreHold(reason, nowMs) {
  return {
    reason: reason || 'restore-hydration',
    at: Number(nowMs) || 0,
    dropped: 0,
  };
}

// Arm ONLY the absolute-release cap on a hold, exactly once. `opts.setTimeoutFn(cb, ms)` is
// injected (real `setTimeout` in production, a fake in tests). On fire, invokes
// `opts.onRelease(reason)` with `<hold.reason>-backstop`. Returns true if it armed a timer,
// false if the hold is missing or already has a backstop armed (idempotent).
function armRestoreHoldBackstop(hold, opts) {
  if (!hold || hold._maxTimer) return false;
  const maxMs = Number(opts && opts.maxMs) || 0;
  const setTimeoutFn = (opts && opts.setTimeoutFn) || setTimeout;
  const onRelease = (opts && opts.onRelease) || (() => {});
  const reason = (hold.reason || 'restore') + '-backstop';
  hold._maxTimer = setTimeoutFn(() => { onRelease(reason); }, maxMs);
  if (hold._maxTimer && typeof hold._maxTimer.unref === 'function') hold._maxTimer.unref();
  return true;
}

module.exports = { createRestoreHold, armRestoreHoldBackstop };
