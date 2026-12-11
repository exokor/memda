'use strict';

const crypto = require('node:crypto');

function resolveMemdaRuntimeTurnId({
  permissionContinuation = false,
  continuationTurnId = '',
  clientMessageId = '',
  turnAnchorId = '',
  retryResend = false,
  randomUUID = crypto.randomUUID,
} = {}) {
  const continuation = String(continuationTurnId || '').trim();
  const client = String(clientMessageId || '').trim();
  const anchor = String(turnAnchorId || '').trim();
  if (permissionContinuation) return continuation || anchor || randomUUID();
  // A retry points at the original prompt for conversation projection, but it is
  // a new model run. Modern CTM clients provide a fresh, transport-replay-stable
  // clientMessageId for each attempt. Never reuse the original prompt UUID as the
  // run/journal identity when that client id is absent.
  if (client) return client;
  if (retryResend) return randomUUID();
  return anchor || randomUUID();
}

module.exports = { resolveMemdaRuntimeTurnId };
