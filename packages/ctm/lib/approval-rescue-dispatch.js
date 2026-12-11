'use strict';

const approvalAgent = require('../approval-agent');

async function dispatchApprovalRescue(args = {}) {
  const text = String(args.rawText || '');
  const providerId = String(args.providerId || '');
  const admitted = approvalAgent.classifyProviderInteraction(text, providerId);
  if (!admitted.valid || !admitted.context) {
    return {
      handled: false,
      reason: 'provider-not-approved',
      reasonCode: admitted.reasonCode || 'provider_unknown',
      interactionKind: admitted.interaction?.kind || 'invalid',
    };
  }
  return approvalAgent.handleApprovalRescueCandidate(
    args.sessionId,
    args.session,
    text,
    args.broadcastFn,
    providerId,
    args.headlessWorker,
    args.meta || {},
    args.options || {},
  );
}

module.exports = { dispatchApprovalRescue };
