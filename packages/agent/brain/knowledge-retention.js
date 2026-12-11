'use strict';

// Age-gated retention for the two knowledge tables that grow without bound.
//   pruneSupersededKnowledge — superseded rows whose validity ended more than `days` ago, with their
//                              embedding_map row and vector (same delete path as deleteMemory).
//   pruneKnowledgeRecall     — the knowledge_recall usage ledger, by ts.
// Both are batched so each statement holds the write lock briefly (same discipline as brain.js
// _pruneRowsByAge). Raw `FROM knowledge` SQL stays in the storage layer (brain/).

const errorSink = require('../lib/error-sink');

const BACKSTOP = 5000;

function _clamp(value, dflt, max) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(max, n) : dflt;
}

function createKnowledgeRetentionModule({ getDb, getEmbeddings = () => require('../embeddings') }) {
  async function pruneSupersededKnowledge({ days = 90, batch = 2000 } = {}) {
    const d = getDb();
    const cutoff = `-${_clamp(days, 90, 36500)} days`;
    const size = _clamp(batch, 2000, 5000);
    const pick = d.prepare(
      "SELECT id FROM knowledge WHERE status = 'superseded' AND valid_to IS NOT NULL AND valid_to < datetime('now', ?) LIMIT ?"
    );
    let deleted = 0;
    for (let i = 0; i < BACKSTOP; i += 1) {
      const ids = pick.all(cutoff, size).map((r) => r.id);
      if (!ids.length) break;
      const marks = ids.map(() => '?').join(',');
      // A superseded chain A -> B -> C: A's pointer at a row about to go is cleared first (foreign keys are ON).
      d.prepare(`UPDATE knowledge SET superseded_by = NULL WHERE superseded_by IN (${marks})`).run(...ids);
      deleted += d.prepare(`DELETE FROM knowledge WHERE id IN (${marks})`).run(...ids).changes || 0;
      // Rows first, vectors second (deleteMemory order): a failure leaves a vector the orphan sweep removes.
      for (const id of ids) {
        try {
          const r = await getEmbeddings().deleteEmbeddingsForEntity(id);
          if (r && r.error) throw new Error(r.error);
        } catch (error) {
          errorSink.report('brain', 'prune-superseded-knowledge-embedding', error, { entity_id: id }); // REPORT: the orphan-embedding sweep retries it
        }
      }
      if (ids.length < size) break;
    }
    return { deleted };
  }

  function pruneKnowledgeRecall({ days = 30, batch = 5000 } = {}) {
    const d = getDb();
    const cutoff = `-${_clamp(days, 30, 36500)} days`;
    const size = _clamp(batch, 5000, 5000);
    const stmt = d.prepare(
      "DELETE FROM knowledge_recall WHERE id IN (SELECT id FROM knowledge_recall WHERE ts < datetime('now', ?) LIMIT ?)"
    );
    let deleted = 0;
    for (let i = 0; i < BACKSTOP; i += 1) {
      const res = stmt.run(cutoff, size);
      deleted += res.changes || 0;
      if (!res.changes || res.changes < size) break;
    }
    return { deleted };
  }

  return { pruneSupersededKnowledge, pruneKnowledgeRecall };
}

module.exports = createKnowledgeRetentionModule;
