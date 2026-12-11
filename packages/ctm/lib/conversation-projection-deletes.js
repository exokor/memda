'use strict';

// Hard deletes (session
// delete saga, prompt purge) remove outbox rows via the FK to items, so the
// subscriber would never learn the rows are gone. This appends to
// conversation_projection_deletes_v2 IN THE CALLER'S transaction, BEFORE the
// items are deleted. No transaction of its own — the caller owns it.

function recordProjectionDeletes(db, { sessionId, stableKeys = null, nowMs = Date.now() } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId is required');
  const insert = db.prepare(`
    INSERT INTO conversation_projection_deletes_v2(session_id, stable_key, deleted_at_ms)
    VALUES (?, ?, ?)
  `);
  if (stableKeys === null) {
    // NULL stable_key = every row of the session (whole-session delete).
    return insert.run(sessionId, null, nowMs).changes;
  }
  if (!Array.isArray(stableKeys)) throw new TypeError('stableKeys must be null or an array');
  let changes = 0;
  for (const stableKey of stableKeys) {
    changes += insert.run(sessionId, String(stableKey), nowMs).changes;
  }
  return changes;
}

module.exports = { recordProjectionDeletes };
