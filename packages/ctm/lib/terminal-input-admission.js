'use strict';

function decideRawTerminalInput(facts = {}) {
  const { socketOpen, helloAccepted, routeAttached, ptyAlive, readOnly } = facts;
  if (!socketOpen || !helloAccepted) return { allowed: false, reason: 'transport-unavailable' };
  if (!routeAttached || !ptyAlive) return { allowed: false, reason: 'pty-unavailable' };
  if (readOnly) return { allowed: false, reason: 'read-only' };
  return { allowed: true, reason: null };
}

// a raw keystroke to a
// session whose process died under an open tab must take the deferred wake, not the raw-input
// pty_unavailable refusal. Pure predicate so the server's rejected-admission branch and the
// existing deferred-wake branch share ONE rule. It is deliberately narrow: only a genuine
// pty_unavailable rejection on a WRITABLE socket wakes. decideRawTerminalInput reports
// pty-unavailable ahead of read-only (its ptyAlive check precedes readOnly), so a read-only
// viewer's keystroke on a deferred session would otherwise be indistinguishable from the owner's
// -- and a read-only viewer must never respawn a session. Parking keeps its own hold + refusal.
function shouldWakeDeferredOnRawInput({ rawTerminalInput, rejectionReason, readOnly, restoreDeferred, parking }) {
  return rawTerminalInput === true
    && rejectionReason === 'pty_unavailable'
    && readOnly !== true
    && restoreDeferred === true
    && parking !== true;
}

function terminalInputAdmissionFacts(session, msg, getProcessGeneration) {
  const expectedResumeGeneration = Number(session?._launchPlanGeneration || 0);
  const expectedProcessGeneration = typeof getProcessGeneration === 'function'
    ? getProcessGeneration(session)
    : 0;
  return {
    inputChannel: msg?.inputChannel,
    expectedResumeGeneration,
    inputResumeGeneration: msg?.resumeGeneration,
    expectedProcessGeneration,
    inputProcessGeneration: msg?.processGeneration,
  };
}

module.exports = { decideRawTerminalInput, terminalInputAdmissionFacts, shouldWakeDeferredOnRawInput };
