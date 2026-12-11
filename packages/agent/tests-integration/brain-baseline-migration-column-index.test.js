'use strict';

// Regression for a Memda boot crash-loop:
//   SqliteError: no such column: occurred_at_ms   (brain/schema.js createTables())
//
// initDb() runs createTables() on EVERY non-fresh boot BEFORE ensureSchema()
// applies pending migrations. Migration 89 ALTERs
// memories.occurred_at_ms onto the pre-existing memories table, but its index
// had been added to the plain baseline DDL — so on any brain still at
// user_version 88 the index statement ran before the column existed and the
// boot threw. The fix moves the index into createTables()'s column-guarded
// `[table, column, sql]` list; migration 89 then creates column + index and
// backfills every row.
//
// The fixture is an honest v88 brain: a real current brain whose
// occurred_at_ms column and index are dropped and whose user_version is set
// back to 88. The brain's migration runner (packages/shared/db-migration-runner.js,
// VersionStore = PRAGMA user_version) keys "what is pending" off user_version
// alone, so 89..SCHEMA_VERSION run on the next boot exactly as on a real v88
// brain. The static class guard for the same bug is
// tests/brain-baseline-index-columns.test.js.
//
// Integration tier: boots the real module via require('../brain.js'). Temp dirs
// only; never ~/.memda/data, never a port. H-4: env set in before(), restored
// in after(); initDb() lives in the module-scope initBrain() helper.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const MEMORY_TIMESTAMP = '2026-04-22T10:00:00.000Z';

let brain;
let rootDir;
let previousEnv;

test.before(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-baseline-col-index-'));
  previousEnv = {
    MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  };
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_DATA_DIR = rootDir;
  brain = require('../brain.js');
});

test.after(() => {
  try { brain?.closeDb(true); } catch { /* expected: best-effort teardown */ }
  for (const [key, value] of Object.entries(previousEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function initBrain(dbPath) {
  brain.initDb(dbPath);
}

function hasColumn(d, table, column) {
  return d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function hasIndex(d, name) {
  return Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name));
}

test('a v88 brain (memories without occurred_at_ms) boots through createTables() and migrates to the tail', () => {
  const dbPath = path.join(rootDir, 'brain.db');

  // 1. A real brain at the current SCHEMA_VERSION.
  initBrain(dbPath);
  assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  brain.closeDb(true);

  // 2. Rewind it to the shape every brain at user_version 88 has: no
  //    occurred_at_ms column, no index on it, one memory row to backfill.
  const raw = new Database(dbPath);
  try {
    raw.exec('DROP INDEX idx_memories_occurred');
    raw.exec('ALTER TABLE memories DROP COLUMN occurred_at_ms');
    raw.prepare(`
      INSERT INTO memories (id, source, memory_type, content, timestamp)
      VALUES ('mem-v88', 'test', 'note', 'written before migration 89', ?)
    `).run(MEMORY_TIMESTAMP);
    raw.pragma('user_version = 88');
    assert.equal(hasColumn(raw, 'memories', 'occurred_at_ms'), false, 'fixture must lack the column');
    assert.equal(hasIndex(raw, 'idx_memories_occurred'), false, 'fixture must lack the index');
  } finally {
    raw.close();
  }

  // 3. The boot that crash-looped.
  assert.doesNotThrow(() => initBrain(dbPath));

  const d = brain.getDb();
  assert.equal(d.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.ok(hasColumn(d, 'memories', 'occurred_at_ms'), 'migration 89 adds memories.occurred_at_ms');
  assert.ok(hasIndex(d, 'idx_memories_occurred'), 'idx_memories_occurred exists after the upgrade');
  // Migration 89's backfill (brain/migrations.js _occurredAtMs) stores
  // Date.parse(timestamp) for every parseable timestamp.
  const row = d.prepare("SELECT occurred_at_ms FROM memories WHERE id = 'mem-v88'").get();
  assert.ok(row, 'the pre-migration memory row survives the upgrade');
  assert.notEqual(row.occurred_at_ms, null);
  assert.equal(row.occurred_at_ms, Date.parse(MEMORY_TIMESTAMP));
  brain.closeDb(true);
});

// The eight older baseline indexes of the
// same class, now in the column-guarded list. Each case rewinds a current
// brain to the version just before the migration that ALTERs the column(s)
// on: drop the index(es) first (SQLite refuses DROP COLUMN on an indexed
// column), then the column(s), then set user_version. Every owning migration
// creates the same index right after its ALTER, so the upgraded brain must
// carry each index again.
const REWOUND_BRAINS = [
  {
    userVersion: 9, // migration 10 adds dataset_version + trusted
    drops: [
      ['eval_benchmark_runs', 'dataset_version', ['idx_eval_bench_dataset']],
      ['eval_benchmark_runs', 'trusted', ['idx_eval_bench_trusted']],
    ],
  },
  {
    userVersion: 15, // migration 16 adds digest_delivered_at
    drops: [
      ['pending_questions', 'digest_delivered_at', ['idx_questions_digest']],
    ],
  },
  {
    userVersion: 35, // migration 36 adds parent_turn_id + source_message_id
    drops: [
      ['conversation_turns', 'parent_turn_id', ['idx_conversation_turns_parent']],
      ['conversation_turns', 'source_message_id', ['idx_conversation_turns_source']],
      ['conversation_attempts', 'source_message_id', ['idx_conversation_attempts_source']],
    ],
  },
  {
    userVersion: 39, // migration 40 adds origin_turn_id + origin_attempt_id
    drops: [
      ['conversation_turns', 'origin_turn_id', ['idx_conversation_turns_origin']],
      ['conversation_attempts', 'origin_attempt_id', ['idx_conversation_attempts_origin']],
    ],
  },
];

for (const { userVersion, drops } of REWOUND_BRAINS) {
  const label = drops.map(([t, c]) => `${t}.${c}`).join(', ');
  test(`a v${userVersion} brain (without ${label}) boots through createTables() and migrates to the tail`, () => {
    const dbPath = path.join(rootDir, `brain-v${userVersion}.db`);

    initBrain(dbPath);
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    brain.closeDb(true);

    const raw = new Database(dbPath);
    try {
      for (const [, , indexes] of drops) for (const ix of indexes) raw.exec(`DROP INDEX ${ix}`);
      for (const [table, column] of drops) raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      raw.pragma(`user_version = ${userVersion}`);
      for (const [table, column, indexes] of drops) {
        assert.equal(hasColumn(raw, table, column), false, `fixture must lack ${table}.${column}`);
        for (const ix of indexes) assert.equal(hasIndex(raw, ix), false, `fixture must lack ${ix}`);
      }
    } finally {
      raw.close();
    }

    assert.doesNotThrow(() => initBrain(dbPath));

    const d = brain.getDb();
    assert.equal(d.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    for (const [table, column, indexes] of drops) {
      assert.ok(hasColumn(d, table, column), `the owning migration re-adds ${table}.${column}`);
      for (const ix of indexes) assert.ok(hasIndex(d, ix), `${ix} exists after the upgrade`);
    }
    brain.closeDb(true);
  });
}
