'use strict';

// The work a
// closed turn kicks off — branch recheck, queue wake, blocked-submission auto-drive, smart-routing
// summary refresh — is fire-and-forget. No caller waits on it and nothing here feeds a response,
// so it must not inherit the closing request's AsyncLocalStorage zone. Left in the zone, its own
// main-DB reads (the auto-drive's submission feed, the smart-routing table probes) trip the
// request-zone guard in `throw` mode and the old silent catches swallowed them
// (observed behind POST /api/sessions/delegate and worker-resume).
//
// Moved out of server.js `_markServerSessionTurnClosed` so the frozen file shrinks instead of
// growing. Each step is isolated: one step's failure never stops the
// next, and is REPORTED as a session diagnostic instead of being swallowed.

function runTurnClosedFanout(session, source, deps) {
  const sessionId = session && session.id;
  if (!sessionId) return;
  const why = source || 'turn-closed';
  const step = (name, fn) => {
    try {
      fn();
    } catch (err) {
      // REPORT: a failed step is recorded and the remaining steps still run.
      deps.recordSessionDiagnostic(sessionId, name, {
        trigger: 'turn-closed', error: err && err.message ? err.message : String(err || ''),
      });
    }
  };
  deps.runOutsideRequestZone(() => {
    step('turn-closed-branch-recheck-error', () => deps.scheduleBranchRecheck(sessionId));
    step('turn-closed-queue-wake-error', () => deps.wakeQueue(sessionId, why));
    step('queue-autosend-trigger-error', () => { void deps.autoDriveBlockedSubmissions(sessionId, 'turn-closed'); });
    step('turn-closed-smart-routing-error', () => deps.scheduleSmartRoutingSummaryRefresh(session, why));
  });
}

module.exports = { runTurnClosedFanout };
