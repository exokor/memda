'use strict';

// Knowledge graph DDL: knowledge_fts (external-content FTS5 over subject/predicate/object,
// kept in sync by triggers) and the knowledge_recall usage log. One source for createTables()
// (fresh DBs) and migration 81 (existing DBs).
const KNOWLEDGE_SEARCH_DDL = `
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      subject, predicate, object, content='knowledge', content_rowid='rowid', tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS knowledge_ai AFTER INSERT ON knowledge BEGIN
      INSERT INTO knowledge_fts(rowid, subject, predicate, object) VALUES (new.rowid, new.subject, new.predicate, new.object);
    END;
    CREATE TRIGGER IF NOT EXISTS knowledge_ad AFTER DELETE ON knowledge BEGIN
      INSERT INTO knowledge_fts(knowledge_fts, rowid, subject, predicate, object) VALUES ('delete', old.rowid, old.subject, old.predicate, old.object);
    END;
    CREATE TRIGGER IF NOT EXISTS knowledge_au AFTER UPDATE OF subject, predicate, object ON knowledge BEGIN
      INSERT INTO knowledge_fts(knowledge_fts, rowid, subject, predicate, object) VALUES ('delete', old.rowid, old.subject, old.predicate, old.object);
      INSERT INTO knowledge_fts(rowid, subject, predicate, object) VALUES (new.rowid, new.subject, new.predicate, new.object);
    END;
    CREATE TABLE IF NOT EXISTS knowledge_recall (
      id INTEGER PRIMARY KEY, knowledge_id TEXT NOT NULL, surface TEXT NOT NULL,
      session_id TEXT, used INTEGER DEFAULT 0, ts TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_recall_ts ON knowledge_recall(ts);
    CREATE INDEX IF NOT EXISTS idx_knowledge_recall_kid ON knowledge_recall(knowledge_id);
`;

// Migration 81 body: idempotent DDL, then a one-time rebuild that indexes pre-existing rows.
function ensureKnowledgeSearchSchema(d) {
  d.exec(`${KNOWLEDGE_SEARCH_DDL}
    INSERT INTO knowledge_fts(knowledge_fts) VALUES ('rebuild');
  `);
}

module.exports = { KNOWLEDGE_SEARCH_DDL, ensureKnowledgeSearchSchema };
