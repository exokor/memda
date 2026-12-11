'use strict';

const crypto = require('node:crypto');
const {
  refreshActiveMemdaHistoryProofAfterDeletion,
} = require('./memda-history-cutover-v2');
const { rebuildTurnIndexForSessions } = require('./conversation-turn-index');
const { recordProjectionDeletes } = require('./conversation-projection-deletes');

function _marks(values) {
  return values.map(() => '?').join(',');
}

function _sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function _tableExists(db, table) {
  return !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
  ).get(table);
}

function purgeConversationV2(db, sessionId, sourceIds, eventKeys, nowMs = Date.now()) {
  if (!_tableExists(db, 'conversation_text_items_v2')) return 0;
  const messageDigests = sourceIds.map(_sha256);
  const eventDigests = eventKeys.map(_sha256);
  if (!messageDigests.length && !eventDigests.length) return 0;
  const clauses = [];
  const params = [sessionId];
  if (messageDigests.length) {
    clauses.push(`provider_message_digest IN (${_marks(messageDigests)})`);
    params.push(...messageDigests);
  }
  if (eventDigests.length) {
    clauses.push(`source_event_digest IN (${_marks(eventDigests)})`);
    params.push(...eventDigests);
  }
  const stableKeys = db.prepare(`SELECT stable_key FROM conversation_text_items_v2
    WHERE session_id=? AND (${clauses.join(' OR ')})`).all(...params)
    .map((row) => row.stable_key);
  let deleted = 0;
  let canonicalChanges = 0;
  // A purge must stay addressable on the wire —
  // stamp a tombstone (deleted=1, fresh local seq) for every purged key BEFORE the row goes, so
  // the conversation clock feed can tell a peer to delete it too. No outbox row: the delete feed
  // (conversation_projection_deletes_v2, below) is the local Memda subscriber's channel.
  if (stableKeys.length && _tableExists(db, 'conversation_item_clock')) {
    require('./conversation-item-clock').stampConversationTombstonesV2(db, { sessionId, stableKeys, nowMs });
  }
  // The deletes below remove the purged
  // keys' outbox rows, so the change feed must FIRST learn exactly which stable
  // keys are going away — same transaction, before the deletes, best-effort when
  // the table is absent (pre-v36 fixture).
  if (stableKeys.length && _tableExists(db, 'conversation_projection_deletes_v2')) {
    recordProjectionDeletes(db, { sessionId, stableKeys });
  }
  if (stableKeys.length && _tableExists(db, 'conversation_projection_outbox_v2')) {
    deleted += Number(db.prepare(`DELETE FROM conversation_projection_outbox_v2
      WHERE session_id=? AND stable_key IN (${_marks(stableKeys)})`)
      .run(sessionId, ...stableKeys).changes || 0);
  }
  if (stableKeys.length && _tableExists(db, 'conversation_item_placement_v2')) {
    deleted += Number(db.prepare(`DELETE FROM conversation_item_placement_v2
      WHERE session_id=? AND stable_key IN (${_marks(stableKeys)})`)
      .run(sessionId, ...stableKeys).changes || 0);
  }
  if (stableKeys.length) {
    const changes = Number(db.prepare(`DELETE FROM conversation_text_items_v2
      WHERE session_id=? AND stable_key IN (${_marks(stableKeys)})`)
      .run(sessionId, ...stableKeys).changes || 0);
    deleted += changes;
    canonicalChanges += changes;
  }
  if (_tableExists(db, 'conversation_import_stage_v2')) {
    const stageParams = [sessionId];
    const stageClauses = [];
    if (messageDigests.length) {
      stageClauses.push(`provider_message_digest IN (${_marks(messageDigests)})`);
      stageParams.push(...messageDigests);
    }
    if (eventDigests.length) {
      stageClauses.push(`source_event_digest IN (${_marks(eventDigests)})`);
      stageParams.push(...eventDigests);
    }
    const changes = Number(db.prepare(`DELETE FROM conversation_import_stage_v2
      WHERE session_id=? AND (${stageClauses.join(' OR ')})`)
      .run(...stageParams).changes || 0);
    deleted += changes;
    canonicalChanges += changes;
  }
  if (stableKeys.length) rebuildTurnIndexForSessions(db, [sessionId], { nowMs });
  if (canonicalChanges > 0 && _tableExists(db, 'conversation_session_generation_v2')) {
    db.prepare(`INSERT INTO conversation_session_generation_v2
      (session_id,generation,source_id,source_fingerprint,parser_version,updated_at_ms,history_lifetime_id)
      VALUES (?,2,'privacy-purge','privacy-purge',0,?,lower(hex(randomblob(16))))
      ON CONFLICT(session_id) DO UPDATE SET
        generation=generation+1,
        source_id='privacy-purge',
        source_fingerprint='privacy-purge',
        updated_at_ms=excluded.updated_at_ms`).run(sessionId, nowMs);
  }
  if (_tableExists(db, 'conversation_session_cutover_v2')) {
    refreshActiveMemdaHistoryProofAfterDeletion(db, { sessionId, nowMs });
  }
  return deleted;
}

// The replica RECEIVER's delete —
// the same work purgeConversationV2 does per key, but scoped to an explicit stable-key list the sync
// feed handed over (a peer's tombstone). One transaction, and the caller (`db.transaction` around it)
// may already be inside one, so this uses `.immediate()` like the purge path. It lives here rather
// than in lib/conversation-item-clock.js because it IS a writer of the conversation item tables, and
// this module is already the pinned writer (tests/conversation-store-v2.test.js's writer gate).
function deleteConversationItemsByStableKeyV2(db, { sessionId, stableKeys = [], nowMs = Date.now() } = {}) {
  const requested = [...new Set((Array.isArray(stableKeys) ? stableKeys : []).map((k) => String(k)).filter(Boolean))];
  if (!requested.length) return 0;
  return db.transaction(() => {
    // Only keys this store actually still holds count: a re-offered tombstone (or one for an item
    // this node never had) must leave NO second projection-delete row — the subscriber's delete feed
    // is a log, and replaying a delete into it would grow it without bound.
    const marks = _marks(requested);
    const present = new Set(db.prepare(`SELECT stable_key FROM conversation_text_items_v2
      WHERE session_id=? AND stable_key IN (${marks})`).all(sessionId, ...requested).map((r) => r.stable_key));
    if (_tableExists(db, 'conversation_item_placement_v2')) {
      for (const row of db.prepare(`SELECT stable_key FROM conversation_item_placement_v2
        WHERE session_id=? AND stable_key IN (${marks})`).all(sessionId, ...requested)) {
        present.add(row.stable_key);
      }
    }
    const keys = requested.filter((key) => present.has(key));
    if (!keys.length) return 0;
    const mark = _marks(keys);
    let deleted = 0;
    if (_tableExists(db, 'conversation_projection_deletes_v2')) {
      recordProjectionDeletes(db, { sessionId, stableKeys: keys, nowMs });
    }
    if (_tableExists(db, 'conversation_projection_outbox_v2')) {
      deleted += Number(db.prepare(`DELETE FROM conversation_projection_outbox_v2
        WHERE session_id=? AND stable_key IN (${mark})`).run(sessionId, ...keys).changes || 0);
    }
    if (_tableExists(db, 'conversation_item_placement_v2')) {
      deleted += Number(db.prepare(`DELETE FROM conversation_item_placement_v2
        WHERE session_id=? AND stable_key IN (${mark})`).run(sessionId, ...keys).changes || 0);
    }
    deleted += Number(db.prepare(`DELETE FROM conversation_text_items_v2
      WHERE session_id=? AND stable_key IN (${mark})`).run(sessionId, ...keys).changes || 0);
    rebuildTurnIndexForSessions(db, [sessionId], { nowMs });
    return deleted;
  }).immediate();
}

module.exports = { purgeConversationV2, deleteConversationItemsByStableKeyV2 };
