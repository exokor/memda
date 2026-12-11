'use strict';

// The resolver.json RECORD vocabulary, with no imports: the contract number, the history bound and
// the "claimed by a user session" test. lib/storage/session-queue-origin-store.js reads retained
// resolver snapshots during the queue-origin cutover and needs only these; requiring the whole
// lib/fleet-resolver.js pulled the one-off spawn door and ledger into the packages/ctm/db.js
// forward closure (tools/test-reach-lint.js `dbForwardClosure`). lib/fleet-resolver.js re-exports all
// of them, so its callers are unchanged.

const CONTRACT = 1;
// History keeps the last 20 ended records, newest first.
const HISTORY_LIMIT = 20;

// The `owner` prefix that marks a record as claimed by a USER session (the `/fleet-sync`
// skill's own session, via `land resolve <job> --claim`) rather than one CTM started. A CTM-started
// record either has no `owner` at all or carries one without this prefix.
const SESSION_OWNER_PREFIX = 'session:';

/** Does this record belong to a claiming user session (`owner: "session:<id>"`)? */
function claimedBySession(record) {
  return Boolean(record) && typeof record.owner === 'string' && record.owner.startsWith(SESSION_OWNER_PREFIX);
}

module.exports = { CONTRACT, HISTORY_LIMIT, SESSION_OWNER_PREFIX, claimedBySession };
