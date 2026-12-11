'use strict';

// Transcript
// replication writes a peer's items into the CTM conversation tables under a
// synthetic ingest cursor `peer-sync:<origin instance id>:<session id>`
// (packages/ctm/lib/conversation-sync.js:45, :262-263). The prefix is re-typed here rather than
// required, because that module pulls the whole CTM store graph into Memda. A session whose cursors
// are ONLY such rows is a REPLICA of another machine's session: memory/ctm-session-context.js labels
// it `replica_origin` and the pool serves it only when its owner is unreachable
// (packages/ctm/lib/session-context-locator.js). Kept out of ctm-session-context.js, which sits
// at its file-size ceiling.
const REPLICA_CURSOR_PREFIX = 'peer-sync:';
const REPLICA_CURSOR_TABLE = 'conversation_ingest_cursor_v2';

/**
 * The machine a replicated session came from, or '' when this machine ingested the session
 * itself. ONE query per call (`conversation_ingest_cursor_v2` holds one row per source — thousands,
 * not millions), then both checks in JS: the origin named by its `peer-sync:<origin>:<session>` rows,
 * and whether ANY non-peer cursor ends in `:<session>` (which proves local ingestion, whatever else is
 * present). '' for an unknown id, for a session with no cursor at all, and when the table is absent —
 * the answer is then '' and byte-identical to pre-replication behaviour.
 */
function createReplicaOriginLookup(db, hasTable) {
  let sources = null;
  const load = () => {
    if (sources) return sources;
    if (!hasTable(db, REPLICA_CURSOR_TABLE)) return null;
    try {
      sources = db.prepare(`SELECT source_id FROM ${REPLICA_CURSOR_TABLE}`).all() || [];
    } catch {
      /* expected: the cursor table is CTM-owned schema this module only reads — a renamed column
         throws SQLITE_ERROR past the hasTable() guard; the session then reads as non-replica */
      sources = [];
    }
    return sources;
  };
  return function replicaOriginOf(ids) {
    const wanted = (Array.isArray(ids) ? ids : [ids])
      .map((id) => String(id == null ? '' : id).trim())
      .filter(Boolean);
    const rows = wanted.length ? load() : null;
    if (!rows) return '';
    let origin = '';
    for (const row of rows) {
      const sourceId = String((row && row.source_id) || '');
      const split = sourceId.lastIndexOf(':');
      if (split <= 0) continue;
      if (!wanted.includes(sourceId.slice(split + 1))) continue;
      if (!sourceId.startsWith(REPLICA_CURSOR_PREFIX)) return ''; // a cursor of ours: not a replica
      origin = sourceId.slice(REPLICA_CURSOR_PREFIX.length, split);
    }
    return origin;
  };
}

module.exports = { createReplicaOriginLookup, REPLICA_CURSOR_PREFIX, REPLICA_CURSOR_TABLE };
