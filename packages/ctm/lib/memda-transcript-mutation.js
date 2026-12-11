'use strict';

const leases = new WeakMap();

function acquireTranscriptMutation(session, owner) {
  if (!session || typeof session !== 'object' || leases.has(session)) return null;
  const lease = Object.freeze({ owner: String(owner || 'unknown'), nonce: Symbol('memda-transcript-mutation') });
  leases.set(session, lease);
  return lease;
}

function releaseTranscriptMutation(session, lease) {
  if (!session || leases.get(session) !== lease) return false;
  leases.delete(session);
  return true;
}

function transcriptMutationOwner(session) {
  return leases.get(session)?.owner || '';
}

async function withTranscriptMutation(session, owner, operation) {
  const lease = acquireTranscriptMutation(session, owner);
  if (!lease) {
    const error = new Error(`Memda transcript is busy with ${transcriptMutationOwner(session) || 'another mutation'}`);
    error.code = 'source_session_busy';
    error.status = 409;
    error.retryable = true;
    error.owner = transcriptMutationOwner(session);
    throw error;
  }
  try {
    return await operation(lease);
  } finally {
    releaseTranscriptMutation(session, lease);
  }
}

module.exports = {
  acquireTranscriptMutation,
  releaseTranscriptMutation,
  transcriptMutationOwner,
  withTranscriptMutation,
};
