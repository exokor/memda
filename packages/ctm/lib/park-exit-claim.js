'use strict';

// Settles a pending park exit-waiter for this PTY exit. Returns true when the exit belongs to an
// in-flight park (session._parking), so the caller must stop: parkSession owns teardown and the
// startup_tasks row. Mirrors lib/session-create/response.js's create-path handling.
function claimParkExit(session, exit = {}) {
  if (!session) return false;
  if (typeof session._parkExitResolve === 'function') {
    session._parkExitedAt = Date.now();
    session._parkExitResolve({ exitCode: exit.exitCode, signal: exit.signal });
  }
  return session._parking === true;
}

module.exports = { claimParkExit };
