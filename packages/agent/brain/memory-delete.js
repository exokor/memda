'use strict';

// Synchronous delete half of brain.js deleteMemory / dedupeMemorySourceRows.
// Every function takes the open db handle, so the synchronous migration-32 / boot path and
// tests can pass a fixture handle.

const errorSink = require('../lib/error-sink');

function _tableExists(d, table) {
  try {
    return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1").get(String(table));
  } catch { return false; } // expected: a handle that cannot read sqlite_master has no such table
}

// Knowledge follows its evidence: after memories are deleted, drop their ids
// from every citing knowledge row's source_memory_ids; a row whose array becomes empty is
// deleted unless metadata_json carries an `evidence_purged` marker (the legacy-ctm purge
// deliberately empties the array and keeps the row). No index covers the JSON array, so a
// each id (up to 200) pre-filters with LIKE and every candidate is re-checked by JSON.parse;
// larger batches walk the non-empty rows once. Returns the ids of the knowledge rows it deleted so the
// caller can drop their embeddings. Runs inside the caller's transaction.
function detachKnowledgeEvidence(d, memoryIds) {
  const gone = new Set(memoryIds.map(String));
  if (!gone.size || !_tableExists(d, 'knowledge')) return [];
  const cols = 'SELECT id, source_memory_ids, metadata_json FROM knowledge';
  let rows;
  if (gone.size <= 200) {
    // LIKE pre-filter per id (prepared once); candidates merged by knowledge id so each row is
    // visited once with all of its gone ids removed.
    const like = d.prepare(`${cols} WHERE source_memory_ids LIKE ? ESCAPE '\\'`);
    const byId = new Map();
    for (const g of gone) {
      for (const row of like.all(`%"${g.replace(/[\\%_]/g, (c) => `\\${c}`)}"%`)) byId.set(row.id, row);
    }
    rows = [...byId.values()];
  } else {
    rows = d.prepare(`${cols} WHERE source_memory_ids IS NOT NULL AND source_memory_ids NOT IN ('', '[]', 'null')`).all();
  }
  const deletedIds = [];
  for (const row of rows) {
    let ids;
    try { ids = JSON.parse(row.source_memory_ids); } catch { continue; } // expected: a knowledge row with unparseable source_memory_ids is reported by utils/repair.js (knowledge_bad_source_memory_ids); this sweep leaves it alone
    if (!Array.isArray(ids) || !ids.some((x) => gone.has(String(x)))) continue;
    const remaining = ids.filter((x) => !gone.has(String(x)));
    if (remaining.length) {
      d.prepare('UPDATE knowledge SET source_memory_ids = ? WHERE id = ?').run(JSON.stringify(remaining), row.id);
      continue;
    }
    let purged = false;
    try { purged = !!JSON.parse(row.metadata_json || '{}')?.evidence_purged; } catch { /* expected: unparseable metadata_json carries no evidence_purged marker */ }
    if (purged) {
      d.prepare("UPDATE knowledge SET source_memory_ids = '[]' WHERE id = ?").run(row.id);
      continue;
    }
    d.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by = ?').run(row.id); // FK is ON: a successor pointer must not block the delete
    d.prepare('DELETE FROM knowledge WHERE id = ?').run(row.id);
    deletedIds.push(row.id);
  }
  return deletedIds;
}

// Synchronous rows-and-index half of deleteMemory, shared with dedupeMemorySourceRows
// (which runs inside the synchronous migration-32 / boot path and cannot await). When the
// memories_fts_delete trigger is absent the FTS row is removed explicitly; when present the
// trigger owns it (a second manual delete corrupts an external-content index).
function deleteMemoryRowsSync(d, ids) {
  const list = ids.filter(Boolean);
  if (!list.length) return { deleted: 0, knowledgeIds: [] };
  const hasFtsTrigger = !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_delete'").get();
  const manualFts = !hasFtsTrigger && _tableExists(d, 'memories_fts');
  let deleted = 0;
  let knowledgeIds = [];
  d.transaction(() => {
    for (let i = 0; i < list.length; i += 250) {
      const batch = list.slice(i, i + 250);
      const placeholders = batch.map(() => '?').join(',');
      if (manualFts) {
        d.prepare(`DELETE FROM memories_fts WHERE rowid IN (SELECT rowid FROM memories WHERE id IN (${placeholders}))`).run(...batch);
      }
      deleted += d.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...batch).changes || 0;
      if (_tableExists(d, 'memory_index')) {
        d.prepare(`DELETE FROM memory_index WHERE memory_id IN (${placeholders})`).run(...batch);
      }
    }
    knowledgeIds = detachKnowledgeEvidence(d, list);
  })();
  return { deleted, knowledgeIds };
}

// Delete embedding_map rows and their vec rows for entity ids, on `d` itself. Used only by
// the synchronous dedupe path; deleteMemory goes through embeddings.deleteEmbeddingsForEntity.
function deleteEmbeddingsForEntitiesSync(d, entityIds) {
  if (!entityIds.length || !_tableExists(d, 'embedding_map')) return;
  const { EMBEDDING_MODELS } = require('../embeddings');
  for (let i = 0; i < entityIds.length; i += 250) {
    const batch = entityIds.slice(i, i + 250);
    const placeholders = batch.map(() => '?').join(',');
    const rows = d.prepare(`SELECT rowid, model FROM embedding_map WHERE entity_id IN (${placeholders})`).all(...batch);
    for (const r of rows) {
      const cfg = EMBEDDING_MODELS[r.model];
      if (!cfg) continue;
      const vecTable = `embedding_vec_${cfg.key}`;
      if (!_tableExists(d, vecTable)) continue;
      try { d.prepare(`DELETE FROM "${vecTable}" WHERE rowid = ?`).run(BigInt(r.rowid)); } catch (error) { errorSink.report('brain', 'dedup-memories-vec-cleanup', error, { model: r.model }); } // REPORT: sqlite-vec may not be loaded on this connection; the embedding_map row below is still removed
    }
    d.prepare(`DELETE FROM embedding_map WHERE entity_id IN (${placeholders})`).run(...batch);
  }
}

// Storage-owned knowledge-row deletion for projection invalidation. Use strict probes here:
// a failed sqlite_master/PRAGMA read must abort the caller's transaction, never pretend the table
// is absent and leave a readable note behind. No transaction or FTS ownership is introduced.
function deleteKnowledgeRowsSync(d, entityIds) {
  if (!d) throw new TypeError('db is required');
  const ids = Array.isArray(entityIds) ? entityIds : [];
  if (!ids.length) return { deleted: 0 };
  const exists = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge'").get();
  if (!exists) return { deleted: 0 };
  const hasSuccessor = d.prepare('PRAGMA table_info("knowledge")').all()
    .some((row) => String(row.name) === 'superseded_by');
  let deleted = 0;
  for (let i = 0; i < ids.length; i += 250) {
    const batch = ids.slice(i, i + 250);
    const placeholders = batch.map(() => '?').join(',');
    if (hasSuccessor) {
      d.prepare(`UPDATE knowledge SET superseded_by = NULL WHERE superseded_by IN (${placeholders})`).run(...batch);
    }
    deleted += d.prepare(`DELETE FROM knowledge WHERE id IN (${placeholders})`).run(...batch).changes || 0;
  }
  return { deleted };
}

module.exports = { deleteMemoryRowsSync, deleteEmbeddingsForEntitiesSync, deleteKnowledgeRowsSync, detachKnowledgeEvidence };
