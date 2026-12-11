'use strict';

// Migration 43 owns `memories.trigger_hint` backfill plus the recall-hint FTS index
// and its three sync triggers.
//
// WHY THE DROP IS HERE: initDb() runs brain/schema.js createTables() on EVERY
// non-fresh boot BEFORE the ladder, and createTables() declares
// memories_recall_hints_fts and memories_recall_hints_ai/ad/au with IF NOT EXISTS.
// On a legacy database the content table has no trigger_hint column yet and that
// external-content index has never been enrolled, so the backfill UPDATE below
// fires memories_recall_hints_au, whose 'delete' command names index rows that do
// not exist; SQLite answers SQLITE_CORRUPT_VTAB ("database disk image is
// malformed") and the step aborts. Dropping the UPDATE trigger for the duration of
// the backfill (and rebuilding from the content table afterwards) removes the
// unenrolled deletes without changing the trigger's definition.
//
// The column probe is `PRAGMA table_info` rather than a swallowed probe, so a
// missing table or column is a real error and propagates. Every statement runs in
// the caller's transaction, so a failure rolls back the drop, the column and the
// backfill together.
//
// This DDL runs only from MIGRATIONS[43]; no runtime read or write path performs
// schema changes.

function migrateRecallHints(d) {
  const columns = new Set(d.prepare('PRAGMA table_info(memories)').all().map((row) => row.name));
  if (!columns.has('trigger_hint')) {
    d.prepare("ALTER TABLE memories ADD COLUMN trigger_hint TEXT DEFAULT ''").run();
  }
  d.exec(`
    DROP TRIGGER IF EXISTS memories_recall_hints_au;
    UPDATE memories
       SET trigger_hint = CASE
         WHEN json_valid(COALESCE(metadata, '{}'))
           THEN COALESCE(json_extract(metadata, '$.trigger_hint'), '')
         ELSE ''
       END;
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_recall_hints_fts USING fts5(
      trigger_hint, content='memories', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS memories_recall_hints_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (new.rowid, new.trigger_hint);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_recall_hints_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rowid, trigger_hint)
      VALUES ('delete', old.rowid, old.trigger_hint);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_recall_hints_au AFTER UPDATE OF trigger_hint ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rowid, trigger_hint)
      VALUES ('delete', old.rowid, old.trigger_hint);
      INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (new.rowid, new.trigger_hint);
    END;
    INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts) VALUES ('rebuild');
  `);
}

module.exports = { migrateRecallHints };
