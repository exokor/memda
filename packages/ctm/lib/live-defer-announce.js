'use strict';

// A LIVE defer
// (the process died under an open tab) used to announce nothing to the attached clients -- only
// `broadcastSessionList(true)`. The tab therefore kept its "current route proof" for the same
// socket generation, so selecting it never sent a `terminal-bootstrap` and the server's deferred
// wake never ran. The idle-park path already does it right (server.js park loop: iterate the
// session's clients, readyState 1, sendDeferredRestoreStatus). These are the PURE helpers for
// that announcement -- no server state, no requires, so both the adopted exit handler and the
// session-create exit handler can share one implementation.

// Which defer this exit is. The dead-host path stamps `hostClosed: true` on the exit event it
// synthesizes (lib/adopted-host-redial.js `_emitExitOnce`), so the evidence is the event itself --
// never a process-liveness probe reconstructed at the defer site.
function liveDeferSource(exitEvent) {
  return exitEvent?.hostClosed === true ? 'host-death' : 'crash-defer';
}

// Announce the live defer to every client still attached. Returns the number of frames the caller's
// `send` accepted; a client that has gone away (readyState !== 1) is skipped, and a `send` that
// throws for one client must never stop the loop for the rest.
function announceLiveDefer({ clients, send } = {}) {
  const list = clients || [];
  let sent = 0;
  for (const ws of list) {
    if (ws?.readyState !== 1) continue;
    try {
      send(ws);
      sent += 1;
    } catch { /* expected: client disconnected during lifecycle broadcast */ }
  }
  return sent;
}

// The evidence a host death carries on its exit event, normalized for the diagnostic
// row. Booleans are strict, so an absent/undefined field reads as `false` -- never truthy garbage.
function hostDeathEvidence(exitEvent) {
  return {
    reason: String(exitEvent?.reason || ''),
    hostRetired: exitEvent?.hostRetired === true,
    hostPidAliveAtDeclare: exitEvent?.hostPidAliveAtDeclare === true,
  };
}

module.exports = { liveDeferSource, announceLiveDefer, hostDeathEvidence };
