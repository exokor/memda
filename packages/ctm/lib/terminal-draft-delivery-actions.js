'use strict';

const ledger = require('./terminal-draft-delivery-ledger');

function createTerminalDraftDeliveryActions({ assertLocalOwnerSync, enqueueOwnerWrite }) {
  const action = (label, decide) => (sessionId, attachmentId, attemptId, options = {}) =>
    enqueueOwnerWrite(label, d => d.transaction(() => {
      assertLocalOwnerSync(sessionId);
      return decide(d, { ...options, sessionId, attachmentId, attemptId, nowMs: Date.now() });
    }).immediate());
  return Object.freeze({
    admitTerminalDraftImageDelivery: action('admitTerminalDraftImageDelivery', ledger.grantDispatchOnHandle),
    recordTerminalDraftImageDispatch: action('recordTerminalDraftImageDispatch', ledger.markDraftDeliveryPostedOnHandle),
    recordTerminalDraftImageWriteAck: action('recordTerminalDraftImageWriteAck', ledger.recordDraftDeliveryAckOnHandle),
    withdrawTerminalDraftImageDelivery: action('withdrawTerminalDraftImageDelivery', ledger.withdrawDraftDeliveryOnHandle),
  });
}

module.exports = { createTerminalDraftDeliveryActions };
