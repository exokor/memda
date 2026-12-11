'use strict';
// Image
// delivery readiness reads the status ledger. providerWorking is deps.hasOpenTurn(session, now)
// and nothing else. This module never reads session._working, lastActivity or any
// session.status broadcast. The single session._activeTurnOpen read below is DIAGNOSTIC ONLY
// (carried on the age alarm so a stale legacy flag is visible); it never influences readiness.
function buildImageDeliveryReadinessSignals(session, deps, now = Date.now()) {
  if (!session) {
    return { approvalActive: false, choiceActive: false, restoreActive: false, resuming: false,
             providerWorking: false, ledgerStatus: '', legacyActiveTurnOpen: false };
  }
  const reason = String(session._waitingForInputReason || '').toLowerCase();
  const resuming = session._restoreDeferred === true;
  return {
    approvalActive: reason === 'approval',
    choiceActive: ['choice', 'question', 'plan'].includes(reason),
    restoreActive: resuming || deps.restoreStartingActive(session) === true,
    resuming,
    providerWorking: deps.hasOpenTurn(session, now) === true,
    ledgerStatus: String(deps.ledgerStatus(session, now) || ''),
    legacyActiveTurnOpen: session._activeTurnOpen === true,
  };
}
module.exports = { buildImageDeliveryReadinessSignals };
