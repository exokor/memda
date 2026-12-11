'use strict';

// Per-session TURN INDEX (conversation-view turn-addressed history).
//
// conversation_turn_index_v2 holds one row per (session_id, turn_id) over the VISIBLE
// placements of the conversation store. It is the addressing authority for turn-paged
// reads: a turn's ordinal is COUNT(*) of index rows with a smaller first_position_key
// (never stored). It is written ONLY here: rebuildTurnIndexForSessions is called inside
// the store writer's transaction (lib/conversation-store-v2.js commitConversationBatchV2)
// and by every other path that changes item ownership/membership (purge, turn-ownership
// re-derivation, session delete). Ordinals are 0-based.

// The table's DDL lives in the versioned migration (the one place DDL may live).
const { TURN_INDEX_DDL, ensureTurnIndexSchema } = require('./migrations/v31-conversation-turn-index');
// The outline preview is a prompt surface, so
// a turn whose prompt row rates `session` must say so instead of repeating the delivery text.
const { messageOrigin } = require('../public/js/core/message-origin');

const TURN_INDEX_TABLE = 'conversation_turn_index_v2';

const _WS = "' '||char(9)||char(10)||char(13)";

// kind='compaction' ONLY when the turn's prompt IS the compact command (a user_prompt that is
// `/compact` alone or `/compact` followed by whitespace and arguments, e.g. `/compact focus on X`
// -- but not `/compacting`; or no user_prompt at all plus a local_command note naming /compact). A human turn
// that merely contains automatic-compaction summaries stays 'human'.
// One set-based statement per session over the items x placement join. Positional
// parameters: (nowMs, sessionId). Only visible=1 placements count.
// kind='clear' applies the same two tests to /clear (usage task grouping).
const _rebuildSql = (turnFilter = '') => `
INSERT INTO conversation_turn_index_v2
  (session_id, turn_id, kind, first_position_key, last_position_key, prompt_stable_key,
   row_count, byte_count, started_at_ms, ended_at_ms, updated_at_ms)
SELECT i.session_id, i.turn_id,
       CASE
         WHEN i.turn_id = 'setup' THEN 'setup'
         WHEN max(CASE WHEN i.kind = 'user_prompt'
                        AND (lower(trim(i.text, ${_WS})) = '/compact'
                             OR substr(lower(trim(i.text, ${_WS})), 1, 9) IN
                                ('/compact ', '/compact'||char(9), '/compact'||char(10), '/compact'||char(13))
                            ) THEN 1 ELSE 0 END) = 1 THEN 'compaction'
         WHEN max(CASE WHEN i.kind = 'user_prompt' THEN 1 ELSE 0 END) = 0
              AND max(CASE WHEN i.provenance = 'local_command'
                        AND lower(i.text) LIKE '%/compact%' THEN 1 ELSE 0 END) = 1 THEN 'compaction'
         WHEN max(CASE WHEN i.kind = 'user_prompt'
                        AND (lower(trim(i.text, ${_WS})) = '/clear'
                             OR substr(lower(trim(i.text, ${_WS})), 1, 7) IN
                                ('/clear ', '/clear'||char(9), '/clear'||char(10), '/clear'||char(13))
                            ) THEN 1 ELSE 0 END) = 1 THEN 'clear'
         WHEN max(CASE WHEN i.kind = 'user_prompt' THEN 1 ELSE 0 END) = 0
              AND max(CASE WHEN i.provenance = 'local_command'
                        AND lower(i.text) LIKE '%/clear%' THEN 1 ELSE 0 END) = 1 THEN 'clear'
         ELSE 'human'
       END,
       min(p.position_key), max(p.position_key),
       substr(min(CASE WHEN i.kind = 'user_prompt' THEN p.position_key || char(2) || i.stable_key END),
              instr(min(CASE WHEN i.kind = 'user_prompt' THEN p.position_key || char(2) || i.stable_key END), char(2)) + 1),
       count(*), coalesce(sum(length(i.text)), 0),
       min(i.created_at_ms), max(i.created_at_ms), ?
  FROM conversation_text_items_v2 i
  JOIN conversation_item_placement_v2 p
    ON p.session_id = i.session_id AND p.stable_key = i.stable_key
 WHERE i.session_id = ? AND p.visible = 1${turnFilter}
 GROUP BY i.turn_id
`;
const _REBUILD_SQL = _rebuildSql();

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// DELETE the sessions' rows, then re-derive them. Runs inside the caller's transaction.
function rebuildTurnIndexForSessions(db, sessionIds, { nowMs = Date.now() } = {}) {
  if (!db) throw new TypeError('db is required');
  const ids = [...new Set((sessionIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return { sessions: 0, turns: 0 };
  if (!_tableExists(db, TURN_INDEX_TABLE)) ensureTurnIndexSchema(db);
  const del = db.prepare('DELETE FROM conversation_turn_index_v2 WHERE session_id = ?');
  const ins = db.prepare(_REBUILD_SQL);
  let turns = 0;
  for (const id of ids) {
    del.run(id);
    turns += Number(ins.run(nowMs, id).changes || 0);
  }
  return { sessions: ids.length, turns };
}

// Scoped variant for a batch that only INSERTED rows: re-derive just `turnIds` of
// one session instead of every turn. Sound because a turn's row is a pure function of that
// turn's visible rows, and an insert-only batch neither re-owns, re-keys, hides nor deletes any.
// Falls back to the whole-session rebuild when the session has no index rows yet (a partial
// index would defeat ensureTurnIndex's heal). Runs inside the caller's transaction.
const _TURN_CHUNK = 400;
function rebuildTurnIndexForTurns(db, sessionId, turnIds, { nowMs = Date.now() } = {}) {
  const id = String(sessionId || '').trim();
  const turns = [...new Set((turnIds || []).map((t) => String(t)))];
  if (!id || !turns.length) return { sessions: 0, turns: 0 };
  if (!_tableExists(db, TURN_INDEX_TABLE)
      || !db.prepare('SELECT 1 FROM conversation_turn_index_v2 WHERE session_id = ? LIMIT 1').get(id)) {
    return rebuildTurnIndexForSessions(db, [id], { nowMs });
  }
  let rebuilt = 0;
  for (let at = 0; at < turns.length; at += _TURN_CHUNK) {
    const chunk = turns.slice(at, at + _TURN_CHUNK);
    const marks = chunk.map(() => '?').join(',');
    db.prepare(`DELETE FROM conversation_turn_index_v2 WHERE session_id = ? AND turn_id IN (${marks})`).run(id, ...chunk);
    rebuilt += Number(db.prepare(_rebuildSql(` AND i.turn_id IN (${marks})`)).run(nowMs, id, ...chunk).changes || 0);
  }
  return { sessions: 1, turns: rebuilt };
}

// The store writer's post-batch refresh. An insert-only batch (no removal / snapshot / re-own /
// re-key / correction / supersede: every change is a 'new' or 'placement' with no session
// invalidated) can only have touched the turns of the rows it inserted: rebuild just those.
// Anything else rebuilds every affected session whole.
function refreshTurnIndexAfterBatch(db, { items, changed, invalidatedSessionIds, snapshotComplete, removals, nowMs }) {
  const insertOnly = !snapshotComplete && removals.length === 0 && invalidatedSessionIds.size === 0
    && [...changed.values()].every((c) => c.kind === 'new' || c.kind === 'placement');
  if (!insertOnly) {
    return rebuildTurnIndexForSessions(db, [...invalidatedSessionIds, ...[...changed.values()].map((c) => c.sessionId)], { nowMs });
  }
  const touched = new Map();
  for (const { item: durable } of items) {
    if (!changed.has(durable.stableKey)) continue;
    if (!touched.has(durable.sessionId)) touched.set(durable.sessionId, new Set());
    touched.get(durable.sessionId).add(durable.turnId);
  }
  for (const [sessionId, turnIds] of touched) rebuildTurnIndexForTurns(db, sessionId, [...turnIds], { nowMs });
  return { sessions: touched.size };
}

// Lazy fallback: a session with visible items but no index rows is rebuilt.
function ensureTurnIndex(db, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return { rebuilt: false, turns: 0 };
  if (!_tableExists(db, TURN_INDEX_TABLE)) ensureTurnIndexSchema(db);
  if (db.prepare('SELECT 1 FROM conversation_turn_index_v2 WHERE session_id = ? LIMIT 1').get(id)) {
    return { rebuilt: false, turns: 0 };
  }
  const hasItems = db.prepare(
    'SELECT 1 FROM conversation_item_placement_v2 WHERE session_id = ? AND visible = 1 LIMIT 1',
  ).get(id);
  if (!hasItems) return { rebuilt: false, turns: 0 };
  const run = db.transaction(() => rebuildTurnIndexForSessions(db, [id]));
  const result = typeof run.immediate === 'function' ? run.immediate() : run();
  return { rebuilt: true, turns: result.turns };
}

function _rowToTurn(row) {
  return {
    sessionId: row.session_id,
    turnId: row.turn_id,
    kind: row.kind,
    firstPositionKey: row.first_position_key,
    lastPositionKey: row.last_position_key,
    promptStableKey: row.prompt_stable_key == null ? null : row.prompt_stable_key,
    rowCount: Number(row.row_count),
    byteCount: Number(row.byte_count),
    startedAtMs: Number(row.started_at_ms),
    endedAtMs: Number(row.ended_at_ms),
  };
}

function _limit(limit) {
  const n = Math.floor(Number(limit));
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function _edge(edge) {
  if (edge == null) return null;
  if (typeof edge.positionKey !== 'string' || typeof edge.turnId !== 'string') {
    throw new TypeError('edge must be {positionKey, turnId}');
  }
  return edge;
}

// 0-based ordinal (count of turns with a smaller (first_position_key, turn_id)), or null.
function turnOrdinal(db, sessionId, turnId) {
  const row = db.prepare(
    'SELECT first_position_key FROM conversation_turn_index_v2 WHERE session_id = ? AND turn_id = ?',
  ).get(sessionId, turnId);
  if (!row) return null;
  return Number(db.prepare(`
    SELECT count(*) AS n FROM conversation_turn_index_v2
     WHERE session_id = ? AND (first_position_key < ? OR (first_position_key = ? AND turn_id < ?))
  `).get(sessionId, row.first_position_key, row.first_position_key, turnId).n);
}

function turnCount(db, sessionId) {
  return Number(db.prepare(
    'SELECT count(*) AS n FROM conversation_turn_index_v2 WHERE session_id = ?',
  ).get(sessionId).n);
}

// Up to `limit` turns strictly older than `edge` (edge null = from the newest), returned
// oldest first. Keyset on (first_position_key, turn_id).
function selectTurnsBefore(db, sessionId, edge, limit) {
  const e = _edge(edge);
  const rows = e
    ? db.prepare(`
        SELECT * FROM conversation_turn_index_v2
         WHERE session_id = ? AND (first_position_key < ? OR (first_position_key = ? AND turn_id < ?))
         ORDER BY first_position_key DESC, turn_id DESC LIMIT ?
      `).all(sessionId, e.positionKey, e.positionKey, e.turnId, _limit(limit))
    : db.prepare(`
        SELECT * FROM conversation_turn_index_v2 WHERE session_id = ?
         ORDER BY first_position_key DESC, turn_id DESC LIMIT ?
      `).all(sessionId, _limit(limit));
  return rows.reverse().map(_rowToTurn);
}

// Up to `limit` turns strictly newer than `edge` (edge null = from the oldest), oldest first.
function selectTurnsAfter(db, sessionId, edge, limit) {
  const e = _edge(edge);
  const rows = e
    ? db.prepare(`
        SELECT * FROM conversation_turn_index_v2
         WHERE session_id = ? AND (first_position_key > ? OR (first_position_key = ? AND turn_id > ?))
         ORDER BY first_position_key ASC, turn_id ASC LIMIT ?
      `).all(sessionId, e.positionKey, e.positionKey, e.turnId, _limit(limit))
    : db.prepare(`
        SELECT * FROM conversation_turn_index_v2 WHERE session_id = ?
         ORDER BY first_position_key ASC, turn_id ASC LIMIT ?
      `).all(sessionId, _limit(limit));
  return rows.map(_rowToTurn);
}

// The referenced turn ({turnId} or 0-based {ordinal}) with `half` turns on each side,
// oldest first. Unknown reference -> [].
function selectTurnsAround(db, sessionId, ref, half) {
  const span = Math.max(0, Math.floor(Number(half)) || 0);
  let center = null;
  if (ref && typeof ref.turnId === 'string') {
    center = db.prepare(
      'SELECT * FROM conversation_turn_index_v2 WHERE session_id = ? AND turn_id = ?',
    ).get(sessionId, ref.turnId);
  } else if (ref && Number.isInteger(ref.ordinal) && ref.ordinal >= 0) {
    center = db.prepare(`
      SELECT * FROM conversation_turn_index_v2 WHERE session_id = ?
       ORDER BY first_position_key ASC, turn_id ASC LIMIT 1 OFFSET ?
    `).get(sessionId, ref.ordinal);
  }
  if (!center) return [];
  const edge = { positionKey: center.first_position_key, turnId: center.turn_id };
  const before = span ? selectTurnsBefore(db, sessionId, edge, span) : [];
  const after = span ? selectTurnsAfter(db, sessionId, edge, span) : [];
  return [...before, _rowToTurn(center), ...after];
}

// Every turn, oldest first, with a <=120-char whitespace-collapsed prompt preview. A turn whose prompt
// row rates `session` (a CTM delivery / peer relay stored as a plain user_prompt, or a
// context_note prompt) is labelled `Session update · <sender>` — the outline is a "your prompts" surface
// and the raw delivery text is not the owner's.
function selectOutline(db, sessionId) {
  const rows = db.prepare(`
    SELECT t.turn_id, t.kind, t.started_at_ms, substr(i.text, 1, 480) AS prompt_text,
           i.kind AS prompt_kind, i.provenance AS prompt_provenance
      FROM conversation_turn_index_v2 t
      LEFT JOIN conversation_text_items_v2 i
        ON i.session_id = t.session_id AND i.stable_key = t.prompt_stable_key
     WHERE t.session_id = ?
     ORDER BY t.first_position_key ASC, t.turn_id ASC
  `).all(sessionId);
  return rows.map((row, ordinal) => {
    const origin = messageOrigin({
      kind: row.prompt_kind, provenance: row.prompt_provenance, text: row.prompt_text || '',
    });
    return {
      ordinal,
      turnId: row.turn_id,
      kind: row.kind,
      promptPreview: origin.origin === 'session'
        ? `Session update · ${origin.sender}`.trim()
        : String(row.prompt_text || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      startedAtMs: Number(row.started_at_ms),
    };
  });
}

// v31's one-pass backfill: every session with visible items, FK OFF around the transaction and a
// scoped foreign_key_check afterwards (the v26/v27 shape).
function backfillTurnIndex(db, { nowMs = Date.now() } = {}) {
  ensureTurnIndexSchema(db);
  const stats = { sessions: 0, turns: 0 };
  if (!_tableExists(db, 'conversation_text_items_v2') || !_tableExists(db, 'conversation_item_placement_v2')) {
    return stats;
  }
  const ids = db.prepare(
    'SELECT DISTINCT session_id FROM conversation_item_placement_v2 WHERE visible = 1',
  ).all().map((row) => row.session_id);
  const foreignKeysWereOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  if (foreignKeysWereOn) db.pragma('foreign_keys = OFF');
  try {
    const run = db.transaction(() => {
      Object.assign(stats, rebuildTurnIndexForSessions(db, ids, { nowMs }));
      const violations = db.prepare('PRAGMA foreign_key_check(conversation_turn_index_v2)').all();
      if (violations.length) throw new Error(`v31 turn index left ${violations.length} foreign-key violation(s)`);
    });
    if (typeof run.immediate === 'function') run.immediate(); else run();
  } finally {
    if (foreignKeysWereOn) db.pragma('foreign_keys = ON');
  }
  return stats;
}

module.exports = {
  TURN_INDEX_TABLE,
  TURN_INDEX_DDL,
  ensureTurnIndexSchema,
  backfillTurnIndex,
  rebuildTurnIndexForSessions,
  rebuildTurnIndexForTurns,
  refreshTurnIndexAfterBatch,
  ensureTurnIndex,
  turnOrdinal,
  turnCount,
  selectTurnsBefore,
  selectTurnsAfter,
  selectTurnsAround,
  selectOutline,
};
