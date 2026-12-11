'use strict';

const crypto = require('node:crypto');

const MAX_RUNTIME_APPROVAL_ID_LENGTH = 220;

function buildShadowRuntimeApprovalId({
  sessionId = '',
  serverStartedAt = 0,
  sequence = 0,
  fingerprint = '',
} = {}) {
  const cleanSessionId = String(sessionId || '').trim();
  const cleanFingerprint = String(fingerprint || '').trim();
  const epoch = Number(serverStartedAt || 0);
  const occurrence = Number(sequence || 0);
  if (!cleanSessionId || !cleanFingerprint
      || !Number.isSafeInteger(epoch) || epoch <= 0
      || !Number.isSafeInteger(occurrence) || occurrence <= 0) return '';

  const identityHash = crypto.createHash('sha256')
    .update(cleanSessionId)
    .update('\0')
    .update(cleanFingerprint)
    .digest('hex')
    .slice(0, 32);
  return `shadow:${epoch}:${occurrence}:${identityHash}`.slice(0, MAX_RUNTIME_APPROVAL_ID_LENGTH);
}

module.exports = {
  MAX_RUNTIME_APPROVAL_ID_LENGTH,
  buildShadowRuntimeApprovalId,
};
