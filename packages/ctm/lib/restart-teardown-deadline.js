'use strict';

// Restart/resume design: the API-restart teardown (apiRestartCtm steps 2-13) had no overall
// deadline, so one hung step wedged the restart forever. This wraps the whole teardown in
// one deadline; on expiry it ledgers WHICH step was running and takes the same exit-42 door the normal path takes.
// Pure of server state: the ledger, the exit door, the clock and the "current step" reader are all injected.

const RESTART_TEARDOWN_DEADLINE_MS = 30_000;

// run:         async () => teardown steps; resolves when the teardown (including its own exit call) is done.
// onExpire:    ({ step, deadlineMs }) => void|Promise -- ledger row + exit-42; production wires both (see server.js).
// currentStep: () => name of the phase in flight (restart-profile current()), or null.
function withTeardownDeadline(run, {
  deadlineMs = RESTART_TEARDOWN_DEADLINE_MS, onExpire, currentStep = () => null,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  let timer = null;
  const expired = new Promise((resolve) => {
    timer = setTimer(() => {
      let step = null;
      try { step = currentStep(); } catch { /* expected: step naming is best-effort; the deadline must still fire */ }
      resolve({ step: step || 'unknown', deadlineMs });
    }, deadlineMs);
  });
  const done = Promise.resolve().then(run).then(() => null);
  return Promise.race([done, expired]).then(async (hit) => {
    clearTimer(timer);
    if (!hit) return { expired: false };
    await onExpire(hit);
    return { expired: true, ...hit };
  }, (err) => {
    clearTimer(timer);
    throw err; // a throwing step keeps today's behavior: the rejection reaches the caller's handler
  });
}

// The production onExpire: one ledger stage naming the stuck step, then the shared exit-42 door.
// dbClose is 'post_failed' because the teardown never finished closing the DB: exit door SIGKILLs, never exits past it.
function createTeardownExpiry({ ledger, receipt, build, exitForRestart, log = console.error }) {
  return async ({ step, deadlineMs }) => {
    try {
      ledger.appendRestartReceiptStage(receipt?.restartId, 'old_process_exiting', {
        oldPid: process.pid, build, exitCause: 'teardown-deadline', step, deadlineMs, trace: receipt?.request?.trace || null,
      });
    } catch (e) { try { log('[restart] teardown-deadline ledger append failed: ' + e.message); } catch { /* expected: logging must not block the exit */ } }
    try { log(`[restart] teardown deadline ${deadlineMs}ms expired in step "${step}" -- forcing exit-42`); } catch { /* expected: logging must not block the exit */ }
    await exitForRestart('api-restart-teardown-deadline', receipt, { dbClose: 'post_failed' });
  };
}

module.exports = { RESTART_TEARDOWN_DEADLINE_MS, withTeardownDeadline, createTeardownExpiry };
