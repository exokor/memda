'use strict';

// The
// storage-layer read behind embeddings/vector-store.js gcUnreferenced — the content-addressed
// refs whose memory or knowledge row no longer exists. It lives under brain/ because raw
// knowledge SQL stays in the storage layer (tests/knowledge-read-bounds.test.js).

function listOrphanEmbeddingRefs(db, { refsTable = 'embedding_refs', modelKey, limit = 1000 } = {}) {
  return db.prepare(`
    SELECT r.entity_type AS entityType, r.entity_id AS entityId
    FROM ${refsTable} r
    WHERE r.model_key = ?
      AND NOT EXISTS (SELECT 1 FROM memories m WHERE r.entity_type = 'memory' AND m.id = r.entity_id)
      AND NOT EXISTS (SELECT 1 FROM knowledge kn WHERE r.entity_type = 'knowledge' AND kn.id = r.entity_id)
    LIMIT ?
  `).all(modelKey, limit);
}

module.exports = { listOrphanEmbeddingRefs };
