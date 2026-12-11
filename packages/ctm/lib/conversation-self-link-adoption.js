'use strict';

// Self-link adoption primitive. A Codex rollout can be imported before agent_sessions maps
// its thread id to the owning CTM session; the v2 rows are then written with
// session_id = <thread id> (the "self-link partition"). Adopting removes that partition and
// the source's byte cursors in ONE firehose transaction, so the next ingest replays the file
// from byte 0 under the owner key. This module reads no file and never touches owner rows.

const { statTranscriptSync } = require('./transcript-source');
const { FIREHOSE_V2_SESSION_TABLES } = require('./delete-ctm-session-saga');
const { recordProjectionDeletes } = require('./conversation-projection-deletes');
const { cursorSourceIdsFor } = require('./transcript-source-identity');

const TABLE_KEYS = Object.freeze({
  conversation_projection_outbox_v2: 'outbox',
  conversation_turn_index_v2: 'turnIndex',
  conversation_item_placement_v2: 'placements',
  conversation_text_items_v2: 'textItems',
  conversation_session_generation_v2: 'generation',
  conversation_import_stage_v2: 'stage',
  conversation_session_cutover_v2: 'cutover',
});
const PRESENCE_TABLES = Object.freeze([
  'conversation_item_placement_v2',
  'conversation_text_items_v2',
  'conversation_session_generation_v2',
  'conversation_turn_index_v2',
  'conversation_projection_outbox_v2',
]);

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
}

function _deleteWhere(db, table, column, value) {
  if (!_tableExists(db, table)) return 0;
  return db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(value).changes;
}

function _countWhere(db, table, value, extra = '') {
  if (!_tableExists(db, table)) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?${extra}`).get(value)?.n || 0);
}

// Plain, archived and trashed-but-restorable rollouts all replay; only a missing one cannot.
function _sourcePresent(jsonlPath) {
  if (!jsonlPath) return false;
  try {
    return statTranscriptSync(jsonlPath).exists !== false;
  } catch (err) {
    // HANDLE: an unstattable path is "not present"; the candidate is skipped, never deleted.
    void err;
    return false;
  }
}

function hasSelfLinkedConversationPartition(db, agentSessionId) {
  const id = String(agentSessionId || '');
  if (!id) return false;
  for (const table of PRESENCE_TABLES) {
    if (!_tableExists(db, table)) continue;
    if (db.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? LIMIT 1`).get(id)) return true;
  }
  return false;
}

function listSelfLinkedConversationPartitions(db, coreDb, { limit = 1000 } = {}) {
  if (!db || !coreDb || !_tableExists(coreDb, 'agent_sessions')) return [];
  if (!_tableExists(db, 'conversation_item_placement_v2') && !_tableExists(db, 'conversation_text_items_v2')
    && !_tableExists(db, 'conversation_session_generation_v2')) return [];
  // A core without agent_sessions.jsonl_path treats every candidate's source as unknown ('').
  const hasJsonlPath = coreDb.prepare('PRAGMA table_info(agent_sessions)').all().some((c) => c.name === 'jsonl_path');
  const candidates = coreDb.prepare(`
    SELECT agent_session_id AS agentSessionId, ctm_session_id AS ownerCtmSessionId, provider,
           ${hasJsonlPath ? "COALESCE(jsonl_path, '')" : "''"} AS jsonlPath
      FROM agent_sessions
     WHERE ctm_session_id IS NOT NULL
       AND ctm_session_id != ''
       AND ctm_session_id != agent_session_id
  `).all();
  const out = [];
  for (const c of candidates) {
    const placements = _countWhere(db, 'conversation_item_placement_v2', c.agentSessionId, ' AND visible=1');
    const textItems = _countWhere(db, 'conversation_text_items_v2', c.agentSessionId);
    const hasGeneration = _countWhere(db, 'conversation_session_generation_v2', c.agentSessionId) > 0;
    if (placements > 0 || textItems > 0 || hasGeneration) {
      out.push({
        agentSessionId: c.agentSessionId,
        ownerCtmSessionId: c.ownerCtmSessionId,
        provider: c.provider || '',
        jsonlPath: c.jsonlPath || '',
        // The boot import replays from the rollout; without the file, adopting would lose the rows.
        sourcePresent: _sourcePresent(c.jsonlPath),
        placements, textItems, hasGeneration,
      });
    }
  }
  out.sort((a, b) => (b.placements - a.placements)
    || String(a.agentSessionId).localeCompare(String(b.agentSessionId)));
  return out.slice(0, Math.max(0, Number(limit) || 0));
}

function _emptyDeleted() {
  return { outbox: 0, turnIndex: 0, placements: 0, textItems: 0, generation: 0, stage: 0,
    cutover: 0, backfillRanges: 0, reindexDebt: 0 };
}

function adoptSelfLinkedConversationPartition(db, {
  agentSessionId, ownerCtmSessionId, provider, nowMs = Date.now(), reason = 'ingest', log = console.log,
} = {}) {
  const agentId = String(agentSessionId || '');
  const owner = String(ownerCtmSessionId || '');
  const result = (adopted, why, extra = {}) => ({
    adopted, reason: why, deleted: _emptyDeleted(), cursorsDeleted: 0, projectionDeleteRecorded: false, ...extra,
  });
  if (!owner || owner === agentId) return result(false, 'owner-is-self');
  if (!agentId || !hasSelfLinkedConversationPartition(db, agentId)) return result(false, 'no-partition');

  const run = db.transaction(() => {
    const deleted = _emptyDeleted();
    let projectionDeleteRecorded = false;
    if (_tableExists(db, 'conversation_projection_deletes_v2')) {
      recordProjectionDeletes(db, { sessionId: agentId, stableKeys: null, nowMs });
      projectionDeleteRecorded = true;
    }
    for (const [table, column] of FIREHOSE_V2_SESSION_TABLES) {
      deleted[TABLE_KEYS[table]] += _deleteWhere(db, table, column, agentId);
    }
    deleted.backfillRanges = _deleteWhere(db, 'transcript_byte_backfill_ranges', 'ctm_session_id', agentId);
    deleted.reindexDebt = _deleteWhere(db, 'conversation_reindex_debt', 'ctm_session_id', agentId);
    let cursorsDeleted = 0;
    for (const sourceId of cursorSourceIdsFor(provider || '', agentId)) {
      cursorsDeleted += _deleteWhere(db, 'conversation_ingest_cursor_v2', 'source_id', sourceId);
    }
    return { deleted, cursorsDeleted, projectionDeleteRecorded };
  });
  // RETHROW: a SQLite error rolls the transaction back and propagates to the caller.
  const { deleted, cursorsDeleted, projectionDeleteRecorded } = run();
  const rows = Object.values(deleted).reduce((a, b) => a + b, 0);
  log(`[conversation-adopt] agent=${agentId.slice(0, 8)} owner=${owner.slice(0, 8)} rows=${rows} cursors=${cursorsDeleted} reason=${reason}`);
  return { adopted: true, reason: 'adopted', deleted, cursorsDeleted, projectionDeleteRecorded };
}

function sweepSelfLinkedConversationPartitions(db, {
  coreDb, limit = 1000, apply = false, nowMs = Date.now(), log = console.log,
} = {}) {
  const partitions = listSelfLinkedConversationPartitions(db, coreDb, { limit });
  const out = { candidates: partitions.length, adopted: 0, skipped: [], partitions, dryRun: !apply };
  if (!apply) return out;
  for (const p of partitions) {
    if (!p.sourcePresent) {
      out.skipped.push({ agentSessionId: p.agentSessionId, reason: 'source-missing' });
      continue;
    }
    try {
      const r = adoptSelfLinkedConversationPartition(db, {
        agentSessionId: p.agentSessionId, ownerCtmSessionId: p.ownerCtmSessionId,
        provider: p.provider, nowMs, reason: 'sweep', log,
      });
      if (r.adopted) out.adopted += 1;
      else out.skipped.push({ agentSessionId: p.agentSessionId, reason: r.reason });
    } catch (err) {
      // REPORT: one partition's failure is recorded in `skipped`; the sweep continues.
      out.skipped.push({ agentSessionId: p.agentSessionId, reason: err.message });
    }
  }
  return out;
}

module.exports = {
  listSelfLinkedConversationPartitions,
  hasSelfLinkedConversationPartition,
  adoptSelfLinkedConversationPartition,
  sweepSelfLinkedConversationPartitions,
};
