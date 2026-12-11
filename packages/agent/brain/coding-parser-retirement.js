'use strict';

// Migration 79: the Memda transcript parsers are gone, so
// the scan-ctm-sessions skill row that drove one of them goes too, and the two consolidation
// indexes drop the `*-jsonl` source disjunct that no memory row can match any more. Rerun-safe:
// the DELETEs match nothing the second time and the indexes are dropped before they are created.
// Kept out of brain/migrations.js so the frozen file only gains one entry.

function ensureCodingParserRetirement(d) {
  d.exec(`
    DELETE FROM skill_executions
     WHERE skill_id IN (SELECT id FROM skills WHERE name = 'scan-ctm-sessions');
    DELETE FROM skills WHERE name = 'scan-ctm-sessions';
    DROP INDEX IF EXISTS idx_memories_consolidation_cursor;
    CREATE INDEX idx_memories_consolidation_cursor ON memories(timestamp ASC, id ASC)
      WHERE archived_at IS NULL
        AND (source = 'memda-coding' AND memory_type = 'coding_journal');
    DROP INDEX IF EXISTS idx_memories_consolidation_pending;
    CREATE INDEX idx_memories_consolidation_pending ON memories(ingested_at ASC, id ASC)
      WHERE archived_at IS NULL AND consolidated_at IS NULL
        AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
          OR (source = 'memda-diary' AND memory_type = 'agent_diary'));
  `);
}

module.exports = { ensureCodingParserRetirement };
