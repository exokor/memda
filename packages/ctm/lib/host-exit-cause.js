'use strict';

// A session whose session
// HOST CTM took down -- or whose host process simply died -- learns that fact on its own exit
// event, so downstream never has to read a hangup (`{exitCode:1, signal:0}`) as "your command
// failed". Before this, only the `host-closed` frame carried it; a PTY `exit` frame arriving
// during a deliberate `shutdown-all` and the pool-death loop
// said nothing at all.
//
// Deliberately pure and require-free: lib/session-host-manager.js is frozen at a size ceiling
// (lint/file-size-freeze.json), and every exit site there must be able to state the fact in one
// call without pulling a dependency into the exit path of a hosted PTY.
function withHostExitCause(event, { hostClosed, reason } = {}) {
  // No host loss to report: hand back the caller's own object, identical reference and all.
  if (hostClosed !== true) return event;
  const base = event && typeof event === 'object' ? event : {};
  // A NEW object, never a mutation: the event may already be frozen/shared by a caller, and
  // fields the producing site already put on it (its own `hostClosed`, a more specific `reason`)
  // win over these defaults.
  return {
    ...base,
    hostClosed: base.hostClosed ?? true,
    reason: base.reason ?? reason,
  };
}

module.exports = { withHostExitCause };
