'use strict';

// The HTTP delivery-completion request projection for the api-prompts.js delivery branch.
// It lives with the other image-protocol owners so the API branch stays a thin call, and so the exact
// field presence/absence the store's durable completion depends on is defined (and tested) in ONE
// place. Field semantics are preserved verbatim from the previous inline construction:
//   * attemptId / outcome / reason are always present (value may be undefined, exactly as before);
//   * ackSource / elapsedMs / providerOrdinal / providerLabel are only added when the body supplies
//     them, so an unknown observation (e.g. no scanner label) stays ABSENT rather than becoming ''.

const OPTIONAL_BODY_FIELDS = Object.freeze(['ackSource', 'elapsedMs', 'providerOrdinal', 'providerLabel']);

function buildDraftDeliveryCompletionRequest({ sessionId, attachmentId, expectedRevision, body } = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const request = {
    sessionId,
    attachmentId,
    expectedRevision,
    attemptId: source.attemptId,
    outcome: source.outcome,
    reason: source.reason,
  };
  for (const field of OPTIONAL_BODY_FIELDS) {
    if (source[field] === undefined) continue;
    request[field] = source[field];
  }
  return request;
}

module.exports = { buildDraftDeliveryCompletionRequest, OPTIONAL_BODY_FIELDS };
