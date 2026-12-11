'use strict';

// One-transcript-ingestor, migration 79: a brain at schema 78 upgrades to 79, the
// scan-ctm-sessions skill row (and its executions) is gone, both consolidation indexes exist
// without the `*-jsonl` source disjunct, a fresh install has the same shape, and a rerun is harmless.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const OLD_PENDING = `CREATE INDEX idx_memories_consolidation_pending ON memories(ingested_at ASC, id ASC)
  WHERE archived_at IS NULL AND consolidated_at IS NULL
    AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
      OR (source = 'memda-diary' AND memory_type = 'agent_diary')
      OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
        AND memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')))`;
const OLD_CURSOR = `CREATE INDEX idx_memories_consolidation_cursor ON memories(timestamp ASC, id ASC)
  WHERE archived_at IS NULL
    AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
      OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
        AND memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')))`;

let dataDir;
let brain;

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parser-retirement-'));
  process.env.MEMDA_DATA_DIR = dataDir; // the migration runner's backup dir; never ~/.memda
});

test.after(() => {
  try { brain?.closeDb(); } catch (err) { console.warn(`closeDb: ${err.message}`); }
  delete process.env.MEMDA_DATA_DIR;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function freshBrain(dbPath) {
  if (brain) brain.closeDb();
  delete require.cache[require.resolve('../brain.js')];
  brain = require('../brain.js');
  brain.initDb(dbPath);
  return brain;
}

function indexSql(dbPath, name) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)?.sql || '';
  } finally {
    db.close();
  }
}

function assertRetired(dbPath) {
  for (const name of ['idx_memories_consolidation_cursor', 'idx_memories_consolidation_pending']) {
    const sql = indexSql(dbPath, name);
    assert.ok(sql, `${name} exists`);
    assert.doesNotMatch(sql, /jsonl/, `${name} keeps no *-jsonl disjunct`);
    assert.match(sql, /memda-coding/);
  }
  assert.match(indexSql(dbPath, 'idx_memories_consolidation_pending'), /memda-diary/);
}

test('a fresh install has no scan-ctm-sessions skill and the disjunct-free indexes', () => {
  const dbPath = path.join(dataDir, 'fresh', 'memda-brain.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  freshBrain(dbPath);
  assert.equal(brain.getSkillByName('scan-ctm-sessions'), null);
  brain.closeDb();
  assertRetired(dbPath);
});

test('a brain at schema 78 upgrades to the current schema: skill row gone, indexes rebuilt, rerun harmless', () => {
  const dbPath = path.join(dataDir, 'upgrade', 'memda-brain.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  freshBrain(dbPath);
  brain.closeDb();

  const legacy = new Database(dbPath);
  legacy.pragma('foreign_keys = ON');
  legacy.exec('DROP INDEX idx_memories_consolidation_cursor; DROP INDEX idx_memories_consolidation_pending;');
  legacy.exec(OLD_CURSOR);
  legacy.exec(OLD_PENDING);
  legacy.prepare("INSERT INTO skills (id, name, description, trigger_type, trigger_config, prompt_template, execution) VALUES ('legacy-scan', 'scan-ctm-sessions', 'd', 'interval', '{}', 'INTERNAL_SKILL:scan-ctm-sessions', 'script')").run();
  legacy.prepare("INSERT INTO skill_executions (id, skill_id, status) VALUES ('legacy-exec', 'legacy-scan', 'success')").run();
  legacy.pragma('user_version = 78');
  assert.match(legacy.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_memories_consolidation_pending'").get().sql, /claude-code-jsonl/);
  legacy.close();

  freshBrain(dbPath);
  assert.equal(brain.getSkillByName('scan-ctm-sessions'), null);
  assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS n FROM skill_executions WHERE skill_id = 'legacy-scan'").get().n, 0);
  brain.closeDb();
  assertRetired(dbPath);

  freshBrain(dbPath); // rerun: a brain already at the current schema boots unchanged
  assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  brain.closeDb();
  assertRetired(dbPath);
});
