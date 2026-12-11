'use strict';

// Regression: Dropbox-style sync conflict where PRAGMA user_version reaches
// the latest schema but a single ALTER TABLE result is lost in the merge.
// Without the matching SCHEMA_INVARIANT entry, ensureSchema would trust the
// pragma and never re-run the migration, causing INSERTs to fail at runtime
// with "table X has no column named Y".

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
// The canonical ladder top, read from packages/shared/release-schema.json through its adapter, so a later
// bump does not have to touch this file (the pin below is about the released CURRENT target).
const { releaseSchemaContract } = require('@memda/shared/release-contract');

function makeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-schema-inv-'));
  // The shared migration runner's
  // pre-migration backup (VACUUM INTO) is keyed off MEMDA_DATA_DIR at
  // brain.js require-time, not off dbPath — every test here forces a
  // genuinely pending migration, so without this override the backup would
  // land in the user's real ~/.memda/data/backups. Never touch that dir.
  process.env.MEMDA_DATA_DIR = dir;
  return dir;
}

test.after(() => {
  delete process.env.MEMDA_DATA_DIR;
});

function corruptByDroppingColumn(dbPath, table, column) {
  // SQLite 3.35+ supports ALTER TABLE ... DROP COLUMN. better-sqlite3 ships a
  // recent SQLite, so this is safe across our supported platforms.
  const d = new Database(dbPath);
  d.prepare(`ALTER TABLE ${table} DROP COLUMN ${column}`).run();
  d.close();
}

function corruptByDroppingTable(dbPath, table) {
  const d = new Database(dbPath);
  d.prepare(`DROP TABLE ${table}`).run();
  d.close();
}

// chat_messages.attachments (migration 7) is no longer a valid regression probe: it used to
// have no SCHEMA_INVARIANTS entry because migration 52 dropped it again on every freshly-
// initialized database. Migration 52's fresh-only
// drop branch is gone — baseline (createTables()) unifies on the upgraded/additive shape — so
// this column now persists like any other, but it still carries no invariant entry and stays
// an invalid probe for this test's purposes.
// chat_messages.parent_uuid (migration 20) has always carried a live SCHEMA_INVARIANTS entry,
// so it exercises the force-rerun mechanism validly.
test('ensureSchema force-reruns migration 20 when chat_messages.parent_uuid is lost post-pragma', () => {
  const dataDir = makeDataDir();
  const dbPath = path.join(dataDir, 'memda-brain.db');

  // Step 1: clean init — gets pragma=SCHEMA_VERSION + every column.
  delete require.cache[require.resolve('../brain.js')];
  let brain = require('../brain.js');
  brain.initDb(dbPath);
  brain.closeDb();

  // Sanity: full schema landed.
  const after1 = new Database(dbPath, { readonly: true });
  const v1 = after1.pragma('user_version', { simple: true });
  assert.ok(v1 >= 20, `expected pragma >= 20 after fresh init, got ${v1}`);
  const cols1 = after1.prepare("PRAGMA table_info(chat_messages)").all().map((r) => r.name);
  assert.ok(cols1.includes('parent_uuid'), 'parent_uuid missing after fresh init');
  after1.close();

  // Step 2: simulate the Dropbox-conflict — drop the column, leave pragma alone.
  corruptByDroppingColumn(dbPath, 'chat_messages', 'parent_uuid');
  const after2 = new Database(dbPath, { readonly: true });
  assert.strictEqual(after2.pragma('user_version', { simple: true }), v1);
  assert.throws(
    () => after2.prepare('SELECT parent_uuid FROM chat_messages LIMIT 0').run(),
    /no such column: parent_uuid/
  );
  after2.close();

  // Step 3: re-init. ensureSchema must detect via SCHEMA_INVARIANTS and recover.
  delete require.cache[require.resolve('../brain.js')];
  brain = require('../brain.js');
  brain.initDb(dbPath);

  const post = new Database(dbPath, { readonly: true });
  const cols2 = post.prepare("PRAGMA table_info(chat_messages)").all().map((r) => r.name);
  assert.ok(cols2.includes('parent_uuid'), `parent_uuid missing after re-init: ${cols2.join(',')}`);
  post.close();

  // Round-trip: insertChatMessage with an explicit parent_uuid should succeed end-to-end.
  brain.insertChatMessage({
    id: 'inv-test-1',
    role: 'user',
    content: 'hi',
    channel: 'test',
    session_id: 's1',
    parent_uuid: 'inv-test-0',
  });
  const row = brain.getDb()
    .prepare('SELECT id, parent_uuid FROM chat_messages WHERE id = ?')
    .get('inv-test-1');
  assert.strictEqual(row.parent_uuid, 'inv-test-0');

  brain.closeDb();
});

test('ensureSchema force-reruns migration 24 when chat_message_parts is lost post-pragma', () => {
  const dataDir = makeDataDir();
  const dbPath = path.join(dataDir, 'memda-brain.db');

  delete require.cache[require.resolve('../brain.js')];
  let brain = require('../brain.js');
  brain.initDb(dbPath);
  brain.closeDb();

  const after1 = new Database(dbPath, { readonly: true });
  const v1 = after1.pragma('user_version', { simple: true });
  assert.ok(v1 >= 24, `expected pragma >= 24 after fresh init, got ${v1}`);
  assert.ok(after1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_message_parts'").get());
  after1.close();

  corruptByDroppingTable(dbPath, 'chat_message_parts');
  const after2 = new Database(dbPath, { readonly: true });
  assert.strictEqual(after2.pragma('user_version', { simple: true }), v1);
  assert.strictEqual(after2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_message_parts'").get(), undefined);
  after2.close();

  delete require.cache[require.resolve('../brain.js')];
  brain = require('../brain.js');
  brain.initDb(dbPath);

  const post = new Database(dbPath, { readonly: true });
  assert.ok(post.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_message_parts'").get());
  const cols = post.prepare("PRAGMA table_info(chat_message_parts)").all().map((r) => r.name);
  assert.ok(cols.includes('part_type'), `part_type missing after re-init: ${cols.join(',')}`);
  post.close();

  brain.closeDb();
});

test('schema bootstrap reaches migration 47 when consolidated_at is missing post-pragma', () => {
  const dataDir = makeDataDir();
  const dbPath = path.join(dataDir, 'memda-brain.db');

  delete require.cache[require.resolve('../brain.js')];
  let brain = require('../brain.js');
  brain.initDb(dbPath);
  brain.closeDb();

  const damaged = new Database(dbPath);
  const schemaVersion = damaged.pragma('user_version', { simple: true });
  damaged.exec('DROP INDEX IF EXISTS idx_memories_consolidation_pending');
  damaged.exec('ALTER TABLE memories DROP COLUMN consolidated_at');
  assert.strictEqual(damaged.pragma('user_version', { simple: true }), schemaVersion);
  damaged.close();

  delete require.cache[require.resolve('../brain.js')];
  brain = require('../brain.js');
  brain.initDb(dbPath);

  const recovered = new Database(dbPath, { readonly: true });
  const columns = recovered.prepare('PRAGMA table_info(memories)').all().map((row) => row.name);
  assert.ok(columns.includes('consolidated_at'), `consolidated_at missing after re-init: ${columns.join(',')}`);
  assert.ok(recovered.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_consolidation_pending'"
  ).get(), 'consolidation pending index missing after re-init');
  recovered.close();
  brain.closeDb();
});

// Integration merge: main landed migration 109 for the GitHub `connections.kind` rebuild while the
// memory-integrity projection columns were renumbered 109 -> 110. The two features compose in ONE
// ladder (brain/migrations.js spreads both owning modules) and both invariant families compose in
// brain/migration-invariants.js — this pins both registry entries by IDENTITY, so a spread that
// silently drops one (the `{...memory, ...github}[109]` collision that loses whichever comes first)
// fails here rather than at runtime.
test('the composed ladder keeps BOTH owning modules: github 109 and agent-memory integrity 110', () => {
  const createMigrationsModule = require('../brain/migrations');
  const { ensureGithubConnectionSchema } = require('../brain/github-connection-schema');
  const { ensureAgentMemoryIntegritySchema } = require('../brain/agent-memory-integrity-schema');

  const mod = createMigrationsModule({});
  assert.strictEqual(mod.MIGRATIONS[109], ensureGithubConnectionSchema,
    'migration 109 must stay the github connections rebuild');
  assert.strictEqual(mod.MIGRATIONS[110], ensureAgentMemoryIntegritySchema,
    'migration 110 must be the agent-memory integrity step');
  assert.equal(mod.SCHEMA_VERSION, releaseSchemaContract().targets.memda, 'the released memda target must be the canonical ladder top');
  for (const column of ['provenance', 'authority_json']) {
    assert.ok(mod.SCHEMA_INVARIANTS.some((row) => row.migration === 110
      && row.table === 'conversation_projection_v2' && row.column === column),
    `migration 110's ${column} invariant must be composed in`);
  }
  for (const column of ['kind', 'state']) {
    assert.ok(mod.SCHEMA_INVARIANTS.some((row) => row.migration === 109
      && row.table === 'connections' && row.column === column),
    `migration 109's connections.${column} invariant must survive the composition`);
  }
});

// Migration 110's
// projection provenance columns carry SCHEMA_INVARIANTS rows, so a lost ALTER is detected from the
// actual schema and repaired even when PRAGMA user_version already says 110.
test('ensureSchema force-reruns migration 110 when the projection provenance column is lost post-pragma', () => {
  const dataDir = makeDataDir();
  const dbPath = path.join(dataDir, 'memda-brain.db');

  delete require.cache[require.resolve('../brain.js')];
  let brain = require('../brain.js');
  brain.initDb(dbPath);
  brain.closeDb();

  const after1 = new Database(dbPath, { readonly: true });
  const v1 = after1.pragma('user_version', { simple: true });
  assert.ok(v1 >= 110, `expected pragma >= 110 after fresh init, got ${v1}`);
  for (const column of ['provenance', 'authority_json']) {
    assert.ok(after1.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((r) => r.name).includes(column),
      `${column} missing after fresh init`);
  }
  assert.ok(after1.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='knowledge_agent_assertion'").get(),
    'the non-unique assertion-fingerprint index must exist after a fresh init');
  after1.close();

  // Simulate the sync/restore conflict: the ALTER's effect is gone, the pragma stayed.
  corruptByDroppingColumn(dbPath, 'conversation_projection_v2', 'provenance');

  delete require.cache[require.resolve('../brain.js')];
  brain = require('../brain.js');
  brain.initDb(dbPath);

  const post = new Database(dbPath, { readonly: true });
  assert.ok(post.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((r) => r.name).includes('provenance'),
    'provenance was not recovered by the invariant re-run');
  post.close();
  brain.closeDb();
});
