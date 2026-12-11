'use strict';

// Newest-first, time-bounded read of one
// session's visible conversation-store-v2 items, for the owner-words evidence in lib/api/programs.js.
// lib/conversation-store-v2.js#readConversationItemsV2 is oldest-first with a backward cursor, so it
// cannot reach a long EM session's recent rows; that file is size-frozen, so this reader lives here.
// Read-only; the row shape matches readConversationItemsV2's.

const MAX_LIMIT = 2_000; // lib/conversation-store-v2.js MAX_READ_LIMIT

function readRecentConversationItems(db, { sessionId, sinceMs = 0, limit = 500 } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) throw new TypeError('sessionId is required');
  const since = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : 0;
  const cap = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(limit) || 500)));
  return db.prepare(`
    SELECT i.stable_key,i.kind,i.text,i.provenance,i.created_at_ms,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1 AND i.created_at_ms>=?
     ORDER BY p.position_key DESC
     LIMIT ?
  `).all(id, since, cap).map((row) => ({
    stableKey: row.stable_key,
    kind: row.kind,
    text: row.text,
    provenance: row.provenance == null ? '' : row.provenance,
    createdAtMs: Number(row.created_at_ms),
    positionKey: row.position_key,
  }));
}

module.exports = { readRecentConversationItems };
