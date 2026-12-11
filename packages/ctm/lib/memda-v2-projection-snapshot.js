'use strict';

// Conversation-view: this used to probe sqlite_master for a live
// `session_message_rows` table and return null when one existed, so a caller could detect
// "legacy table still present, don't trust a v2-only snapshot" and fall back to the (now-deleted)
// manifest/generation revalidation machinery. v23 dropped that table and db.js refuses its DDL,
// so the table can never coexist with a real v2 store in a migrated install -- the null branch
// was dead legacy detection, and every consumer (lib/session-messages-page.js ~:74, :1185,
// :1222, :1238) dereferenced the result unconditionally, so a database that still happened to
// have a stray session_message_rows table (e.g. an old test fixture) would TypeError instead of
// serving the real v2 snapshot. Renamed conceptually to "always the v2 snapshot" -- kept the
// function's exported name (v2ProjectionSnapshotWhenS2Absent) since every call site already
// imports it by that name and the behavior for the only reachable case (no legacy table) is
// unchanged; a rename would be pure churn for the same contract. `db` is no longer read (the
// probe it existed for is gone), so it is dropped from the signature -- see the one call site
// in lib/session-messages-page.js.
function v2ProjectionSnapshotWhenS2Absent(total) {
  return {
    valid: true,
    revalidating: false,
    status: total > 0 ? 'valid' : 'empty',
    version: 2,
    epoch: 0,
    orderingEpoch: 0,
    rowGeneration: 0,
    rowCount: Math.max(0, Number(total) || 0),
    identityDigest: '',
    error: '',
    staleReason: '',
    diagnostics: null,
  };
}

module.exports = { v2ProjectionSnapshotWhenS2Absent };
