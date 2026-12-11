'use strict';

// CTM's durable, pageable change
// feed over the conversation store. Pure functions over a `db` handle — the two
// reads run in the read-pool worker on a read-only WAL connection; the ACK runs
// on the DB-owner worker through db.js's closed `ackConversationChanges` action.
// Deletes are listed before events and, when the pending-delete backlog is
// larger than one page, the response carries NO events (an event is never
// applied ahead of an older delete).

const FEED_MAX_LIMIT = 500;
const FEED_DEFAULT_BYTE_LIMIT = 512 * 1024;
const FEED_MAX_DELETES = 5000;
const FEED_MIN_BYTE_LIMIT = 64 * 1024;
const FEED_MAX_BYTE_LIMIT = 768 * 1024;

// The local authenticated feed carries the stored canonical SOURCE CUSTODY alongside the
// row it belongs to. The column is read only when this handle has it (migration v63); a pre-v63
// handle reports `origin_schema: 0` and an empty custody rather than claiming one. The custody is a
// STORED STRING, never a parse result: a legacy/corrupt value reads as unknown (''), and nothing here
// classifies an actor. The page's existing `authority: 'ctm'` field is NOT upgraded into an
// auth proof — a subscriber must only accept this page from its already-trusted CTM transport.
const { conversationChangeFeedCustody, boundedStoredCustody } = require('./conversation-origin-custody');

function _clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || Math.trunc(n) !== n) return fallback;
  return Math.min(max, Math.max(min, n));
}

function _epoch(db) {
  const row = db.prepare('SELECT epoch FROM conversation_store_epoch_v2 WHERE id = 1').get();
  return row ? row.epoch : null;
}

function _maxEventId(db) {
  const row = db.prepare('SELECT MAX(event_id) AS max_event_id FROM conversation_projection_outbox_v2').get();
  return row && row.max_event_id != null ? Number(row.max_event_id) : 0;
}

function _maxDeleteId(db) {
  const row = db.prepare('SELECT MAX(delete_id) AS max_delete_id FROM conversation_projection_deletes_v2').get();
  return row && row.max_delete_id != null ? Number(row.max_delete_id) : 0;
}

// Both feed queries feed this mapper: the changes query selects the outbox's
// `stable_key`/`session_id` columns verbatim, the snapshot query aliases them
// (`AS stableKey`/`AS sessionId`) per SQL — accept either.
function _itemFromRow(row) {
  const item = {
    stableKey: row.stable_key != null ? row.stable_key : row.stableKey,
    sessionId: row.session_id != null ? row.session_id : row.sessionId,
    turnId: row.turnId,
    kind: row.kind,
    text: row.text,
    provenance: row.provenance,
    provider: row.provider,
    model: row.model,
    createdAtMs: row.createdAtMs != null ? Number(row.createdAtMs) : null,
    positionKey: row.positionKey != null ? row.positionKey : null,
  };
  // Present only when this row actually carries custody: the item contract of a legacy/empty row is
  // unchanged, so existing consumers keep parsing every existing page.
  const authority = boundedStoredCustody(row.authorityJson);
  if (authority) item.authority = authority;
  return item;
}

function readConversationChanges(db, { afterEventId = 0, afterDeleteId = 0, limit = 200, byteLimit = FEED_DEFAULT_BYTE_LIMIT } = {}) {
  const clampedLimit = _clampInt(limit, 200, 1, FEED_MAX_LIMIT);
  const clampedByteLimit = _clampInt(byteLimit, FEED_DEFAULT_BYTE_LIMIT, FEED_MIN_BYTE_LIMIT, FEED_MAX_BYTE_LIMIT);
  const clampedAfterEventId = Math.max(0, _clampInt(afterEventId, 0, 0, Number.MAX_SAFE_INTEGER));
  const clampedAfterDeleteId = Math.max(0, _clampInt(afterDeleteId, 0, 0, Number.MAX_SAFE_INTEGER));
  const custody = conversationChangeFeedCustody(db);

  const run = db.transaction(() => {
    const epoch = _epoch(db);
    const maxEventId = _maxEventId(db);
    const maxDeleteId = _maxDeleteId(db);

    const deleteRows = db.prepare(`
      SELECT delete_id, session_id, stable_key FROM conversation_projection_deletes_v2
       WHERE delete_id > ?
       ORDER BY delete_id
       LIMIT ?
    `).all(clampedAfterDeleteId, FEED_MAX_DELETES + 1);
    const moreDeletes = deleteRows.length > FEED_MAX_DELETES;
    const deletes = (moreDeletes ? deleteRows.slice(0, FEED_MAX_DELETES) : deleteRows).map((row) => ({
      delete_id: Number(row.delete_id),
      session_id: row.session_id,
      stable_key: row.stable_key,
    }));

    if (moreDeletes) {
      // Never deliver events while older deletes are still pending — the
      // caller acks this delete page and retries before it sees any events.
      return {
        ok: true, source: 'ctm-api', authority: 'ctm',
        origin_schema: custody.originSchema,
        epoch, max_event_id: maxEventId, max_delete_id: maxDeleteId,
        deletes, more_deletes: true,
        events: [],
        next_event_id: clampedAfterEventId,
        next_delete_id: deletes.length ? deletes[deletes.length - 1].delete_id : clampedAfterDeleteId,
        has_more: true,
      };
    }

    const eventRows = db.prepare(`
      SELECT o.event_id, o.change_kind, o.stable_key, o.session_id,
             COALESCE(p.visible, 0) AS visible, p.position_key AS positionKey,
             t.turn_id AS turnId, t.kind, t.provenance, t.text, t.provider, t.model,
             t.created_at_ms AS createdAtMs, ${custody.columnSql}
        FROM conversation_projection_outbox_v2 o
        JOIN conversation_text_items_v2 t ON t.stable_key = o.stable_key
        LEFT JOIN conversation_item_placement_v2 p ON p.session_id = t.session_id AND p.stable_key = t.stable_key
       WHERE o.event_id > ?
         AND t.kind IN ('user_prompt','assistant_final','assistant_progress_summary','assistant_context_summary')
       ORDER BY o.event_id
       LIMIT ?
    `).all(clampedAfterEventId, clampedLimit);

    const events = [];
    let bytes = 0;
    for (const row of eventRows) {
      const item = (Number(row.visible) === 0 || row.change_kind === 'deleted')
        ? null
        : _itemFromRow(row);
      const event = {
        event_id: Number(row.event_id),
        change_kind: row.change_kind,
        stable_key: row.stable_key,
        session_id: row.session_id,
        visible: Number(row.visible) === 0 ? 0 : 1,
        item,
      };
      const size = Buffer.byteLength(JSON.stringify(event));
      if (events.length > 0 && bytes + size > clampedByteLimit) break;
      events.push(event);
      bytes += size;
    }

    // Non-projectable outbox rows are filtered out by the kind predicate, so a short
    // page means the cursor must still advance PAST them — a full drain jumps to
    // max_event_id rather than sitting on the last returned row forever.
    const byteStopped = events.length < eventRows.length;
    let nextEventId;
    let hasMore;
    if (events.length < clampedLimit && !byteStopped) {
      nextEventId = maxEventId;
      hasMore = false;
    } else {
      nextEventId = events.length ? events[events.length - 1].event_id : clampedAfterEventId;
      hasMore = true;
    }

    return {
      ok: true, source: 'ctm-api', authority: 'ctm',
      origin_schema: custody.originSchema,
      epoch, max_event_id: maxEventId, max_delete_id: maxDeleteId,
      deletes, more_deletes: false,
      events,
      next_event_id: nextEventId,
      next_delete_id: deletes.length ? deletes[deletes.length - 1].delete_id : clampedAfterDeleteId,
      has_more: hasMore,
    };
  });
  return run();
}

function readConversationItemsSnapshot(db, { afterKey = '', limit = 200, byteLimit = FEED_DEFAULT_BYTE_LIMIT } = {}) {
  const clampedLimit = _clampInt(limit, 200, 1, FEED_MAX_LIMIT);
  const clampedByteLimit = _clampInt(byteLimit, FEED_DEFAULT_BYTE_LIMIT, FEED_MIN_BYTE_LIMIT, FEED_MAX_BYTE_LIMIT);
  const clampedAfterKey = String(afterKey == null ? '' : afterKey);
  const custody = conversationChangeFeedCustody(db);

  const run = db.transaction(() => {
    const epoch = _epoch(db);
    const maxEventId = _maxEventId(db);
    const maxDeleteId = _maxDeleteId(db);

    const rows = db.prepare(`
      SELECT t.stable_key AS stableKey, t.session_id AS sessionId, t.turn_id AS turnId, t.kind,
             t.provenance, t.text, t.provider, t.model, t.created_at_ms AS createdAtMs,
             p.position_key AS positionKey, ${custody.columnSql}
        FROM conversation_text_items_v2 t
        JOIN conversation_item_placement_v2 p ON p.session_id = t.session_id AND p.stable_key = t.stable_key
       WHERE t.kind IN ('user_prompt','assistant_final','assistant_progress_summary','assistant_context_summary')
         AND p.visible = 1 AND t.stable_key > ?
       ORDER BY t.stable_key
       LIMIT ?
    `).all(clampedAfterKey, clampedLimit);

    const items = [];
    let bytes = 0;
    for (const row of rows) {
      const item = _itemFromRow(row);
      const size = Buffer.byteLength(JSON.stringify(item));
      if (items.length > 0 && bytes + size > clampedByteLimit) break;
      items.push(item);
      bytes += size;
    }

    const byteStopped = items.length < rows.length;
    const hasMore = byteStopped || rows.length === clampedLimit;
    const nextAfterKey = items.length ? items[items.length - 1].stableKey : clampedAfterKey;

    return {
      ok: true, source: 'ctm-api', authority: 'ctm',
      origin_schema: custody.originSchema,
      epoch, max_event_id: maxEventId, max_delete_id: maxDeleteId,
      items,
      next_after_key: nextAfterKey,
      has_more: hasMore,
    };
  });
  return run();
}

function ackConversationChanges(db, { eventId = 0, deleteId = 0, nowMs = Date.now(), retainMs = 7 * 24 * 3600 * 1000 } = {}) {
  const clampedEventId = Math.max(0, _clampInt(eventId, 0, 0, Number.MAX_SAFE_INTEGER));
  const clampedDeleteId = Math.max(0, _clampInt(deleteId, 0, 0, Number.MAX_SAFE_INTEGER));
  const run = db.transaction(() => {
    const publishedEvents = db.prepare(`
      UPDATE conversation_projection_outbox_v2
         SET published_at_ms = ?
       WHERE event_id <= ? AND published_at_ms IS NULL
    `).run(nowMs, clampedEventId).changes;
    const publishedDeletes = db.prepare(`
      UPDATE conversation_projection_deletes_v2
         SET published_at_ms = ?
       WHERE delete_id <= ? AND published_at_ms IS NULL
    `).run(nowMs, clampedDeleteId).changes;

    const cutoff = nowMs - Math.max(0, retainMs);
    // Never prune the row holding MAX(event_id): a subscriber that just read it must
    // still be able to ack it, and max_event_id doubles as the "store drained" marker.
    const prunedEvents = db.prepare(`
      DELETE FROM conversation_projection_outbox_v2
       WHERE published_at_ms IS NOT NULL
         AND published_at_ms < ?
         AND event_id < (SELECT MAX(event_id) FROM conversation_projection_outbox_v2)
    `).run(cutoff).changes;
    const prunedDeletes = db.prepare(`
      DELETE FROM conversation_projection_deletes_v2
       WHERE published_at_ms IS NOT NULL
         AND published_at_ms < ?
    `).run(cutoff).changes;

    return {
      ok: true,
      published_events: publishedEvents,
      pruned_events: prunedEvents,
      published_deletes: publishedDeletes,
      pruned_deletes: prunedDeletes,
    };
  });
  return run();
}

module.exports = {
  FEED_MAX_LIMIT,
  FEED_DEFAULT_BYTE_LIMIT,
  FEED_MAX_DELETES,
  readConversationChanges,
  readConversationItemsSnapshot,
  ackConversationChanges,
};
