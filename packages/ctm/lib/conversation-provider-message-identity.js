'use strict';

const crypto = require('node:crypto');

// THE formula for `provider_message_digest`. The store never persists a raw
// provider message id, only this digest, so every reader that wants to get back
// from a stored row to the provider's own message (the JSONL line, for example)
// has to hash the same way. One owner, so the two sides cannot drift.
function providerMessageDigestFor(providerMessageId) {
  const id = String(providerMessageId || '');
  return id ? crypto.createHash('sha256').update(id).digest('hex') : '';
}

// The inverse lookup, kept next to the formula: the index of the timeline message
// whose provider message id hashes to `digest`, or -1. `messages` is a parsed
// JSONL timeline (lib/jsonl-conversation-parser.js), whose entries carry `uuid`
// -- the same value the adapters pass as providerMessageId.
// Pure: no database, no I/O, so it is directly testable.
function timelineIndexForProviderMessageDigest(messages, digest) {
  const wanted = String(digest || '');
  if (!wanted || !Array.isArray(messages)) return -1;
  return messages.findIndex((message) => {
    const providerMessageId = String(
      message?.providerMessageId || message?.message_uuid || message?.uuid || message?.id || '',
    );
    return providerMessageId !== '' && providerMessageDigestFor(providerMessageId) === wanted;
  });
}

// REFUSE, NEVER GUESS -- the pure half of the truncation guard, kept beside the
// digest formula above because it exists for the same reason. A v2-served page
// names its rows by stableKey; its ordinals are positions in the STORE's
// timeline, which is not the JSONL's (the store synthesizes rows the JSONL has
// no line for and drops rows it does have). So an index-only truncate request
// for a v2-served session cannot be honoured: acting on it cuts the file at the
// wrong line, destructively. Returns the typed refusal body, or null when the
// request is safe to resolve.
function truncateStableKeyRefusal({ servedFromV2, stableKey } = {}) {
  if (String(stableKey || '')) return null;
  if (!servedFromV2) return null;
  return {
    error: 'truncate_requires_stable_key',
    message: 'This conversation is served from the durable v2 store, whose row positions are not '
      + 'positions in the session JSONL. Send the record\'s stableKey; a message index alone '
      + 'cannot identify the cut point and would truncate at the wrong message.',
  };
}

module.exports = { providerMessageDigestFor, timelineIndexForProviderMessageDigest, truncateStableKeyRefusal };
