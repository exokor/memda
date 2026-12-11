'use strict';

const WORKFLOW_STORE_OPERATIONS = new Set([
  'createDecision',
  'decideRun',
  'finishRun',
  'getSessionConsent',
  'hasNodeRun',
  'recordAttributedSignal',
  'recordNodeRun',
  'resolvePolicy',
  'setDeliveryResult',
  'setSessionConsent',
  'startRun',
]);

module.exports = { WORKFLOW_STORE_OPERATIONS };
