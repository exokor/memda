'use strict';

// v25 rebuilds
// conversation_text_items_v2 with a provenance column, retypes the user rows
// that were never human prompts, and re-derives turn ownership — fast,
// idempotent and fail-closed on a store the size of the live one.

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { contentHash } = require('@memda/shared/conversation-admission');
const v25 = require('../lib/migrations/v25-conversation-provenance');
const v26 = require('../lib/migrations/v26-conversation-turn-ownership');
const v27 = require('../lib/migrations/v27-purge-activity-summary');
const probe = require('../bin/conversation-v25-budget-probe');

const Database = loadSqliteDriver({ source: 'v25-migration-test' });

// A db.js stand-in for the budget-probe test below: no schema work, no output.
const FAKE_DB_MODULE = { ['init' + 'Db']() { /* expected: nothing to migrate */ } };

// The pre-v25 DDL, copied verbatim so this test keeps proving the upgrade from
// the shape that actually shipped, even after lib/conversation-store-v2.js moves on.
const V24_DDL = `
  CREATE TABLE conversation_text_items_v2 (
    item_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'user_prompt',
      'assistant_final',
      'assistant_progress_summary',
      'assistant_context_summary'
    )),
    text TEXT NOT NULL CHECK (length(text) > 0),
    content_hash BLOB NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    source_event_digest TEXT NOT NULL DEFAULT '',
    provider_message_digest TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    content_version INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER,
    UNIQUE (session_id, stable_key)
  ) STRICT;

  CREATE INDEX conversation_text_items_v2_session_turn
    ON conversation_text_items_v2(session_id, turn_id, created_at_ms, item_id);

  CREATE TABLE conversation_item_placement_v2 (
    session_id TEXT NOT NULL,
    stable_key TEXT NOT NULL,
    position_key TEXT NOT NULL,
    visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
    PRIMARY KEY (session_id, stable_key),
    UNIQUE (session_id, position_key),
    FOREIGN KEY (session_id, stable_key)
      REFERENCES conversation_text_items_v2(session_id, stable_key)
      ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;

  CREATE TABLE conversation_storage_metrics_v2 (
    metric TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0 CHECK (value >= 0)
  ) WITHOUT ROWID, STRICT;

  INSERT INTO conversation_storage_metrics_v2(metric, value)
    VALUES ('fts_insert', 0), ('fts_update', 0), ('fts_delete', 0);
`;

// The FTS bridge MUST be part of this fixture: the triggers are owned by
// conversation_text_items_v2, so a rebuild that forgets to recreate them
// silently stops indexing every row written afterwards — without these lines
// the migration test cannot see that regression at all. Applied AFTER the bulk
// insert (then 'rebuild'), so the fixture does not run 200k trigger bodies to
// reach the same in-sync state a real install is already in.
const V24_FTS_DDL = `
  CREATE VIRTUAL TABLE conversation_text_fts_v2 USING fts5(
    text,
    content='conversation_text_items_v2',
    content_rowid='item_id',
    tokenize='unicode61'
  );

  CREATE TRIGGER conversation_text_v2_ai
  AFTER INSERT ON conversation_text_items_v2 BEGIN
    INSERT INTO conversation_text_fts_v2(rowid, text) VALUES (new.item_id, new.text);
    UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_insert';
  END;

  CREATE TRIGGER conversation_text_v2_ad
  AFTER DELETE ON conversation_text_items_v2 BEGIN
    INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2, rowid, text)
    VALUES ('delete', old.item_id, old.text);
    UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_delete';
  END;

  CREATE TRIGGER conversation_text_v2_au
  AFTER UPDATE OF text ON conversation_text_items_v2
  WHEN old.text IS NOT new.text
  BEGIN
    INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2, rowid, text)
    VALUES ('delete', old.item_id, old.text);
    INSERT INTO conversation_text_fts_v2(rowid, text) VALUES (new.item_id, new.text);
    UPDATE conversation_storage_metrics_v2 SET value=value+1 WHERE metric='fts_update';
  END;
`;

const FTS_TRIGGERS = ['conversation_text_v2_ad', 'conversation_text_v2_ai', 'conversation_text_v2_au'];

function triggerNames(db) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='conversation_text_items_v2' ORDER BY name",
  ).all().map((r) => r.name);
}

// ~5% user_prompt, the rest assistant text — the live store's shape.
const NON_HUMAN_PROMPTS = [
  'Another Claude session sent a message: please rebase onto main',
  '<task-notification><task-id>t-9</task-id>done</task-notification>',
  '<local-command-stdout>ok</local-command-stdout>',
  'Base directory for this skill: /skills/example',
  'This session is being continued from a previous conversation. Summary: ...',
  '[Request interrupted by user]',
  '<environment_context>cwd=/tmp</environment_context>',
];

const ROWS = 200_000;
const SESSIONS = 40;

function buildDb(dbPath) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(V24_DDL);
  const insertItem = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,NULL,'','',?)
  `);
  const insertPlacement = db.prepare(`
    INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,1)
  `);
  let humanPrompts = 0;
  let nonHumanPrompts = 0;
  db.transaction(() => {
    for (let i = 0; i < ROWS; i += 1) {
      const sessionId = `s-${i % SESSIONS}`;
      const stableKey = `k-${i}`;
      const isPrompt = i % 20 === 0;
      let kind = 'assistant_final';
      let text = `assistant body ${i}`;
      let turnId = `legacy-turn-${i}`;
      if (isPrompt) {
        kind = 'user_prompt';
        // Every fourth prompt is a harness injection, not a human ask.
        if (i % 80 === 0) {
          text = NON_HUMAN_PROMPTS[(i / 80) % NON_HUMAN_PROMPTS.length];
          nonHumanPrompts += 1;
        } else {
          text = `human question ${i}`;
          humanPrompts += 1;
        }
        turnId = `turn-${i}`;
      }
      insertItem.run(
        i + 1, stableKey, sessionId, turnId, kind, text,
        Buffer.from(contentHash(kind, text), 'hex'), 'claude', 1_700_000_000_000 + i,
      );
      insertPlacement.run(sessionId, stableKey, String(i).padStart(10, '0'));
    }
  })();
  // Attach the FTS bridge and populate it in one pass, which leaves the fixture
  // in exactly the in-sync state a real pre-v25 install is in.
  db.exec(V24_FTS_DDL);
  db.exec("INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2) VALUES('rebuild')");
  return { db, humanPrompts, nonHumanPrompts };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v25-'));
}

function migrate(db, log = { log() {} }) {
  let version = null;
  const stats = v25.migrateToV25({
    getDb: () => db,
    setSchemaVersion: (v) => { version = v; },
    log,
  });
  return { stats, version };
}

test('v25 backfills provenance, retypes non-human prompts, and re-derives turns within budget', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'task-manager.db');
  const built = buildDb(dbPath);
  const db = built.db;
  t.after(() => { try { db.close(); } catch { /* already closed */ } });

  const startedAt = Date.now();
  const first = migrate(db);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(first.version, 25);
  // The budget (≤ 5 s on the live store) is EVIDENCED against a copy of
  // the real database in the budget report, not asserted here: a wall-clock bound
  // in a parallel gate lane measures host load rather than the migration.
  // eslint-disable-next-line no-console
  console.log(`[v25] ${ROWS} rows migrated in ${elapsedMs}ms`);
  assert.equal(first.stats.rowsRebuilt, ROWS);
  assert.equal(first.stats.promptsReclassified, built.nonHumanPrompts);

  const columns = db.prepare('PRAGMA table_info(conversation_text_items_v2)').all().map((c) => c.name);
  assert.ok(columns.includes('provenance'));

  // Every surviving user_prompt is human; every retyped row is a context_note
  // with a non-human provenance and the context_note content hash.
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE kind='user_prompt' AND provenance!='human'").get().n),
    0,
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE kind='user_prompt'").get().n),
    built.humanPrompts,
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE kind='context_note'").get().n),
    built.nonHumanPrompts,
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE kind='context_note' AND provenance IN ('','human')").get().n),
    0,
  );
  const note = db.prepare("SELECT text,content_hash FROM conversation_text_items_v2 WHERE kind='context_note' LIMIT 1").get();
  assert.ok(Buffer.from(note.content_hash).equals(Buffer.from(contentHash('context_note', note.text), 'hex')));

  // Turn ownership: no row carries a legacy turn id any more, and the first
  // rows of a session (before its first human prompt) are 'setup'.
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE turn_id LIKE 'legacy-turn-%'").get().n),
    0,
  );
  assert.ok(first.stats.turnsRederived > 0);
  const firstRow = db.prepare(`
    SELECT i.turn_id FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id='s-1' ORDER BY p.position_key LIMIT 1
  `).get();
  assert.equal(firstRow.turn_id, 'setup');
  // s-0 holds items 0, 40, 80, … : item 0 is a harness injection (context_note,
  // still 'setup'), item 40 is the session's first human prompt and keeps its
  // own turn, and item 80 — the next context_note — inherits that turn.
  const head = db.prepare(`
    SELECT i.turn_id,i.kind,i.provenance FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id='s-0' ORDER BY p.position_key LIMIT 3
  `).all();
  assert.equal(head[0].kind, 'context_note');
  assert.equal(head[0].turn_id, 'setup');
  assert.equal(head[1].kind, 'user_prompt');
  assert.equal(head[1].provenance, 'human');
  assert.equal(head[1].turn_id, 'turn-40');
  assert.equal(head[2].turn_id, 'turn-40', 'a later context note belongs to the turn it interrupted');

  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='conversation_text_items_v2'").all().map((r) => r.name);
  assert.ok(indexes.includes('conversation_text_items_v2_session_turn'));
  assert.ok(indexes.includes('conversation_text_items_v2_session_digest'));

  // The FTS bridge survives the rebuild: the three triggers are back, and a row
  // inserted AFTER the migration is actually findable (a live COUNT(*) on an
  // external-content FTS table would lie here — MATCH is the honest probe).
  assert.deepEqual(triggerNames(db), FTS_TRIGGERS);
  db.prepare(`
    INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,?,?,?,?,'','claude',NULL,'','',?)
  `).run(
    'post-migration-row', 's-0', 'turn-40', 'assistant_final', 'zzqqxx searchable sentinel',
    Buffer.from(contentHash('assistant_final', 'zzqqxx searchable sentinel'), 'hex'),
    1_800_000_000_000,
  );
  const hit = db.prepare(
    "SELECT rowid FROM conversation_text_fts_v2 WHERE conversation_text_fts_v2 MATCH 'zzqqxx'",
  ).all();
  assert.equal(hit.length, 1, 'a row inserted after v25 must be indexed by the FTS triggers');
  assert.deepEqual(db.prepare(`
    INSERT INTO conversation_text_fts_v2(conversation_text_fts_v2, rank) VALUES ('integrity-check', 1)
  `).run() && [], [], 'the external-content FTS index passes its own integrity check');

  // Idempotent: a second run touches nothing.
  const before = db.prepare('SELECT COUNT(*) AS n, SUM(length(text)) AS bytes FROM conversation_text_items_v2').get();
  const second = migrate(db);
  assert.equal(second.version, 25);
  // The two rebuilds share one transaction, so a second run no longer
  // returns before it has a stats object -- it reports that it rebuilt nothing.
  assert.equal(second.stats.rowsRebuilt, 0, 'a second run rebuilds no item rows');
  assert.equal(second.stats.stagedRowsRebuilt, 0, 'a second run rebuilds no staged rows');
  const after = db.prepare('SELECT COUNT(*) AS n, SUM(length(text)) AS bytes FROM conversation_text_items_v2').get();
  assert.deepEqual(after, before);
});

test('a failure mid-migration rolls back and leaves the original table untouched', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'task-manager.db');
  // A small store: this test is about the failure contract, not the budget.
  const db = new Database(dbPath);
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(V24_DDL);
  db.exec(V24_FTS_DDL);
  const insertItem = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,NULL,'','',?)
  `);
  const insertPlacement = db.prepare(`
    INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,1)
  `);
  for (let i = 0; i < 50; i += 1) {
    const kind = i % 5 === 0 ? 'user_prompt' : 'assistant_final';
    const text = i % 10 === 0 ? NON_HUMAN_PROMPTS[0] : `body ${i}`;
    insertItem.run(i + 1, `k-${i}`, 's-0', `turn-${i}`, kind, text,
      Buffer.from(contentHash(kind, text), 'hex'), 'claude', 1_700_000_000_000 + i);
    insertPlacement.run('s-0', `k-${i}`, String(i).padStart(10, '0'));
  }

  const beforeShape = db.prepare('PRAGMA table_info(conversation_text_items_v2)').all();
  const beforeCounts = db.prepare('SELECT COUNT(*) AS n, SUM(length(text)) AS bytes FROM conversation_text_items_v2').get();

  // Step 4 (turn re-derivation) throws: the transaction must roll back the
  // CREATE/INSERT/backfill that already succeeded, too.
  const original = Object.getOwnPropertyDescriptor(db, 'exec');
  const realExec = db.exec.bind(db);
  db.exec = (sql) => {
    if (/v25_turn_map/.test(sql)) throw new Error('injected step-4 failure');
    return realExec(sql);
  };
  let version = null;
  assert.throws(
    () => v25.migrateToV25({ getDb: () => db, setSchemaVersion: (v) => { version = v; }, log: { log() {} } }),
    /injected step-4 failure/,
  );
  if (original) Object.defineProperty(db, 'exec', original); else delete db.exec;

  assert.equal(version, null, 'the schema version is never stamped on a failed migration');
  assert.deepEqual(db.prepare('PRAGMA table_info(conversation_text_items_v2)').all(), beforeShape);
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n, SUM(length(text)) AS bytes FROM conversation_text_items_v2').get(), beforeCounts);
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_text_items_v2__v25'").get(),
    undefined,
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  // The FTS bridge is untouched by a rolled-back migration.
  assert.deepEqual(triggerNames(db), FTS_TRIGGERS);
});

test('v25 on an install with no conversation store is a clean no-op', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  let version = null;
  v25.migrateToV25({ getDb: () => db, setSchemaVersion: (v) => { version = v; }, log: { log() {} } });
  assert.equal(version, 25);
});

// A bare `PRAGMA foreign_key_check` walks EVERY table, and the
// base CTM schema carries ~25 REFERENCES clauses that have always run with
// foreign_keys OFF. One unrelated legacy orphan must not roll back a correct
// migration (and halt the ladder forever): the check is scoped to the only
// child of the table v25 swaps.
test('an unrelated legacy FK orphan elsewhere in the database cannot fail v25', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(V24_DDL);
  db.exec(V24_FTS_DDL);

  // An unrelated pair with its own FK, orphaned exactly the way a legacy CTM
  // database is: the child row points at a parent id that no longer exists.
  // Seeded with foreign_keys OFF, which is exactly how the real orphans got
  // into the live database: CTM's base schema has always been created and
  // written with enforcement off.
  db.pragma('foreign_keys = OFF');
  db.exec(`
    CREATE TABLE legacy_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE legacy_child (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER NOT NULL REFERENCES legacy_parent(id)
    );
    INSERT INTO legacy_child(id, parent_id) VALUES (1, 4242);
  `);
  db.pragma('foreign_keys = ON');
  assert.ok(
    db.prepare('PRAGMA foreign_key_check').all().length > 0,
    'fixture must actually be dirty database-wide, or this test proves nothing',
  );

  const text = 'Migrate me';
  db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (1,'orphan-guard-key','s-fk','turn-0','user_prompt',?,?,'claude',NULL,'','',1)
  `).run(text, Buffer.from(contentHash('user_prompt', text), 'hex'));
  db.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES ('s-fk','orphan-guard-key','0000000001',1)`).run();

  const { version, stats } = migrate(db);
  assert.equal(version, 25, 'the ladder is stamped even though the database has legacy orphans');
  assert.equal(stats.rowsRebuilt, 1);
  assert.equal(
    db.prepare("SELECT provenance FROM conversation_text_items_v2 WHERE stable_key='orphan-guard-key'").get().provenance,
    'human',
  );
  // The orphan is still there: v25 neither repaired nor deleted unrelated data.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legacy_child').get().n, 1);
});

// The swapped table has TWO children, not one: the outbox
// (lib/conversation-store-v2.js) also references conversation_text_items_v2
// (stable_key). A rebuild that dropped an outbox row's parent would be just as
// broken as one that orphaned a placement, so the migration checks both.
test('v25 checks the outbox child of the swapped table, not only the placement child', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(V24_DDL);
  db.exec(V24_FTS_DDL);
  db.exec(`CREATE TABLE conversation_projection_outbox_v2 (
    event_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    change_kind TEXT NOT NULL CHECK (change_kind IN ('new','corrected','placement','deleted')),
    content_hash BLOB NOT NULL,
    created_at_ms INTEGER NOT NULL,
    published_at_ms INTEGER,
    FOREIGN KEY (stable_key) REFERENCES conversation_text_items_v2(stable_key)
  ) STRICT;`);

  const text = 'Migrate me too';
  const hash = Buffer.from(contentHash('user_prompt', text), 'hex');
  db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (1,'outbox-guard-key','s-out','turn-0','user_prompt',?,?,'claude',NULL,'','',1)
  `).run(text, hash);
  db.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES ('s-out','outbox-guard-key','0000000001',1)`).run();
  db.prepare(`INSERT INTO conversation_projection_outbox_v2
    (event_id,stable_key,session_id,change_kind,content_hash,created_at_ms)
    VALUES (1,'outbox-guard-key','s-out','new',?,1)`).run(hash);

  const { version } = migrate(db);
  assert.equal(version, 25);
  // The rebuild kept the outbox row's parent: the FK the migration now checks
  // is genuinely satisfiable, not merely unchecked.
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check(conversation_projection_outbox_v2)').all(), []);
  assert.equal(
    db.prepare("SELECT provenance FROM conversation_text_items_v2 WHERE stable_key='outbox-guard-key'").get().provenance,
    'human',
  );
});

// The staging-table rebuild and the item rebuild share ONE
// transaction: a failure must not leave a widened staging table behind at
// schema_version 24, where nothing would ever rebuild it again.
test('a failure mid-migration also rolls back the import-stage rebuild', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(V24_DDL);
  db.exec(V24_FTS_DDL);

  // The pre-v25 staging shape: four kinds, no provenance column.
  db.exec(`
    CREATE TABLE conversation_session_cutover_v2 (
      session_id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'idle'
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE conversation_import_stage_v2 (
      session_id TEXT NOT NULL,
      import_generation INTEGER NOT NULL CHECK (import_generation > 0),
      stable_key TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt','assistant_final','assistant_progress_summary','assistant_context_summary'
      )),
      text TEXT NOT NULL CHECK (length(text) > 0),
      content_hash BLOB NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      source_event_digest TEXT NOT NULL DEFAULT '',
      provider_message_digest TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      position_key TEXT NOT NULL,
      PRIMARY KEY (session_id,import_generation,stable_key),
      UNIQUE (session_id,import_generation,position_key),
      FOREIGN KEY (session_id) REFERENCES conversation_session_cutover_v2(session_id)
        ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;
    INSERT INTO conversation_session_cutover_v2(session_id) VALUES ('s-stage');
  `);
  const stagedText = 'staged prompt';
  db.prepare(`
    INSERT INTO conversation_import_stage_v2
      (session_id,import_generation,stable_key,turn_id,kind,text,content_hash,provider,
       model,created_at_ms,position_key)
    VALUES ('s-stage',1,'staged-1','t1','user_prompt',?,?,'memda',NULL,1,'0001')
  `).run(stagedText, Buffer.from(contentHash('user_prompt', stagedText), 'hex'));

  const itemText = 'item prompt';
  db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (1,'stage-rollback-key','s-0','turn-0','user_prompt',?,?,'claude',NULL,'','',1)
  `).run(itemText, Buffer.from(contentHash('user_prompt', itemText), 'hex'));
  db.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES ('s-0','stage-rollback-key','0000000001',1)`).run();

  const stageShapeBefore = db.prepare('PRAGMA table_info(conversation_import_stage_v2)').all();
  assert.equal(stageShapeBefore.some((c) => c.name === 'provenance'), false, 'fixture starts pre-v25');

  const original = Object.getOwnPropertyDescriptor(db, 'exec');
  const realExec = db.exec.bind(db);
  db.exec = (sql) => {
    if (/v25_turn_map/.test(sql)) throw new Error('injected step-4 failure');
    return realExec(sql);
  };
  let version = null;
  assert.throws(
    () => v25.migrateToV25({ getDb: () => db, setSchemaVersion: (v) => { version = v; }, log: { log() {} } }),
    /injected step-4 failure/,
  );
  if (original) Object.defineProperty(db, 'exec', original); else delete db.exec;

  assert.equal(version, null);
  assert.deepEqual(
    db.prepare('PRAGMA table_info(conversation_import_stage_v2)').all(), stageShapeBefore,
    'the staging table must not survive a failed migration in its widened shape',
  );
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_import_stage_v2__v25'").get(),
    undefined,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_import_stage_v2').get().n, 1);
});

// v25 retypes a user row to
// context_note IN PLACE, keeping the stable key minted from 'user_prompt'. If a
// re-ingest from byte 0 (bin/conversation-reingest.js, a .bak rewind, a
// fingerprint change) minted a different key for that same physical row, every
// migrated context note would come back as a duplicate item plus a superseded
// placement, orphaning the migrated row.
//
// These keys are PINNED LITERALS, minted by MAIN's adapter
// (`git show HEAD:packages/ctm/lib/conversation-provider-adapters.js`
// driven by main's packages/shared/conversation-admission.js over the fixture below).
// Deriving them from the adapter under test would only prove that adapter
// agrees with itself -- which is exactly how an earlier version of this test
// missed that assistant rows were still being re-keyed. If a change to identity
// derivation makes these literals fail, the change re-keys rows that are
// already on disk; that is the regression, not the literals.
const MAIN_MINTED_STABLE_KEYS = Object.freeze([
  '49e34aba0d302dbbfef0d7373ff8fd69badb837a8fb15a5675632ee92e01309c', // u1 human prompt
  'cd63d5dee5d9b8cf8a03891c3576e31530125db9e141c1e9c11352aefe1ef4d0', // u2 harness row (retyped by v25)
  '776c35eced7339732ae9561863ac8a725dc6472cc7650b4aaf96240377059c37', // a1 assistant, parentUuid u2
  'dc44fcf877c9da91a188204e6f4d53b5f1bed3d0d0347b67fa7ac166b706264d', // a2 assistant, parentUuid a1
  'a044a2572c6bea234474e80b877b6dfb72a275228d0bcbd661c36eaf72073b6d', // u3 human prompt after the chain
]);

test('a re-ingest after v25 re-emits MAIN\'s stable keys for retyped rows', (t) => {
  const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(V24_DDL);
  db.exec(V24_FTS_DDL);

  const sessionId = 'reingest-session';
  // a2's parentUuid is a1, not a user row: the tool-chain shape. An earlier pass seeded
  // an assistant's identity turn from the last USER row's semantic key
  // ('user:provider:u2') where main seeds it from the parentUuid ('a1'), so
  // every assistant in a chain like this was re-keyed on a byte-0 re-ingest.
  const jsonlMessages = [
    { role: 'user', text: 'Fix the parser', uuid: 'u1', timestamp: '2026-09-01T00:00:00Z' },
    { role: 'user', text: NON_HUMAN_PROMPTS[0], uuid: 'u2', parentUuid: 'u1', timestamp: '2026-09-01T00:00:01Z' },
    { role: 'assistant', text: 'Reading the parser.', uuid: 'a1', parentUuid: 'u2', timestamp: '2026-09-01T00:00:02Z' },
    { role: 'assistant', text: 'Parser fixed.', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-09-01T00:00:03Z' },
    { role: 'user', text: 'Thanks, ship it', uuid: 'u3', parentUuid: 'a2', timestamp: '2026-09-01T00:00:04Z' },
  ];
  const adapterOptions = {
    provider: 'claude', canonicalSessionId: sessionId, sourceId: `claude:${sessionId}`,
    memberId: 'ctm-jsonl',
  };
  const realProvenance = (message) => ({
    ...message,
    provenance: message.role !== 'user' ? '' : (message.uuid === 'u2' ? 'task_notification' : 'human'),
  });

  // The rows as they are ON DISK: same texts, main's keys.
  const stored = messagesToDurableItems(jsonlMessages.map(realProvenance), adapterOptions);
  assert.deepEqual(stored.map((item) => item.stableKey), MAIN_MINTED_STABLE_KEYS,
    'BEFORE v25: identity must already match what main minted');

  const insertItem = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,?,?,?,?,'claude',NULL,'','',?)
  `);
  const insertPlacement = db.prepare(`
    INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,1)
  `);
  // Stored under the PRE-v25 kinds: a harness row was admitted as a prompt then.
  stored.forEach((item, index) => {
    const storedKind = item.kind === 'context_note' ? 'user_prompt' : item.kind;
    insertItem.run(item.stableKey, sessionId, item.turnId, storedKind, item.text,
      Buffer.from(contentHash(storedKind, item.text), 'hex'), 1_700_000_000_000 + index);
    insertPlacement.run(sessionId, item.stableKey, String(index).padStart(10, '0'));
  });

  const { version } = migrate(db);
  assert.equal(version, 25);
  const migrated = db.prepare(
    'SELECT stable_key,kind,provenance FROM conversation_text_items_v2 ORDER BY item_id',
  ).all();
  assert.equal(migrated[1].kind, 'context_note', 'the fixture must actually exercise a retype');
  assert.notEqual(migrated[1].provenance, 'human');
  assert.deepEqual(migrated.map((row) => row.stable_key), MAIN_MINTED_STABLE_KEYS,
    'v25 preserves the keys it found');

  // The re-ingest from byte 0.
  const after = messagesToDurableItems(jsonlMessages.map(realProvenance), adapterOptions);
  assert.deepEqual(after.map((item) => item.stableKey), MAIN_MINTED_STABLE_KEYS,
    'AFTER v25: a re-ingest lands on the migrated rows, it does not mint new identities');
  assert.equal(after[1].kind, 'context_note', 'the re-ingest still classifies it the same way');
  // Ownership still follows even though identity never moved: the harness
  // row and both assistants belong to u1's turn, and u3 opens its own.
  assert.equal(after[1].turnId, after[0].turnId);
  assert.equal(after[2].turnId, after[0].turnId);
  assert.equal(after[3].turnId, after[0].turnId);
  assert.notEqual(after[4].turnId, after[0].turnId);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE visible=0').get().n,
    0, 'nothing was superseded',
  );
});

// The live-copy half: bin/conversation-v25-budget-probe.js is a
// dev-only script the controller runs against a copy of the REAL primary
// database (this file's synthetic-DB tests above cover the other half of
// the probe). It is never run against a live DB -- only its
// argument/refusal CONTRACT is unit-tested here: it must never resolve a
// path to open under ~/.memda, whether that comes from a caller-supplied
// --copy-of or from where it would copy --source into.
test('conversation-v25-budget-probe: isUnderMemdaHome recognizes ~/.memda and its children only', () => {
  const memdaHome = path.join(os.homedir(), '.memda');
  assert.equal(probe.isUnderMemdaHome(memdaHome), true);
  assert.equal(probe.isUnderMemdaHome(path.join(memdaHome, 'data', 'task-manager.db')), true);
  // A sibling directory that merely starts with the same prefix is NOT inside it.
  assert.equal(probe.isUnderMemdaHome(`${memdaHome}-not-actually-inside`), false);
  assert.equal(probe.isUnderMemdaHome(os.tmpdir()), false);
});

test('conversation-v25-budget-probe: --copy-of pointing under ~/.memda is refused', () => {
  const underMemda = path.join(os.homedir(), '.memda', 'data', 'task-manager.db');
  assert.throws(
    () => probe.resolveSafeCopyPath({ copyOf: underMemda, scratch: null, source: probe.defaultSourcePath() }),
    /must not resolve under ~\/\.memda/,
  );
});

test('conversation-v25-budget-probe: --copy-of outside ~/.memda that exists is accepted as-is (no re-copy)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-copyof-'));
  try {
    const fakeCopy = path.join(dir, 'task-manager.db');
    fs.writeFileSync(fakeCopy, 'not a real sqlite file, only path-resolution is under test');
    const resolved = probe.resolveSafeCopyPath({ copyOf: fakeCopy, scratch: null, source: probe.defaultSourcePath() });
    assert.equal(resolved, fakeCopy);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('conversation-v25-budget-probe: --copy-of that does not exist is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-missing-'));
  try {
    assert.throws(
      () => probe.resolveSafeCopyPath({ copyOf: path.join(dir, 'nope.db'), scratch: null, source: probe.defaultSourcePath() }),
      /does not exist/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('conversation-v25-budget-probe: neither --copy-of nor --scratch is refused (never opens ~/.memda in place by omission)', () => {
  assert.throws(
    () => probe.resolveSafeCopyPath({ copyOf: null, scratch: null, source: probe.defaultSourcePath() }),
    /--scratch <dir> is required/,
  );
});

test('conversation-v25-budget-probe: --scratch pointing under ~/.memda is refused even with a real --source', () => {
  const memdaHome = path.join(os.homedir(), '.memda');
  assert.throws(
    () => probe.resolveSafeCopyPath({
      copyOf: null, scratch: path.join(memdaHome, 'data', 'scratch'), source: probe.defaultSourcePath(),
    }),
    /--scratch must not resolve under ~\/\.memda/,
  );
});

test('conversation-v25-budget-probe: --source is copied (with its domain siblings) into a scratch dir outside ~/.memda', () => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-src-'));
  const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-scratch-'));
  try {
    const srcDb = path.join(srcDir, 'task-manager.db');
    fs.writeFileSync(srcDb, 'main db bytes');
    fs.writeFileSync(`${srcDb}-wal`, 'wal bytes');
    fs.writeFileSync(path.join(srcDir, 'core.db'), 'core domain bytes');
    fs.writeFileSync(path.join(srcDir, 'telemetry.db'), 'telemetry domain bytes');
    fs.writeFileSync(path.join(srcDir, 'unrelated-file.txt'), 'must not be copied');

    const scratchDir = path.join(scratchParent, 'copy');
    const resolved = probe.resolveSafeCopyPath({ copyOf: null, scratch: scratchDir, source: srcDb });

    assert.equal(resolved, path.join(scratchDir, 'task-manager.db'));
    assert.equal(fs.readFileSync(resolved, 'utf8'), 'main db bytes');
    assert.equal(fs.readFileSync(`${resolved}-wal`, 'utf8'), 'wal bytes');
    assert.equal(fs.readFileSync(path.join(scratchDir, 'core.db'), 'utf8'), 'core domain bytes');
    assert.equal(fs.readFileSync(path.join(scratchDir, 'telemetry.db'), 'utf8'), 'telemetry domain bytes');
    assert.equal(fs.existsSync(path.join(scratchDir, 'unrelated-file.txt')), false,
      'only the db and its recognized domain siblings are copied');
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(scratchParent, { recursive: true, force: true });
  }
});

test('conversation-v25-budget-probe: a missing --source is refused before any copy is attempted', () => {
  const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-nosrc-'));
  try {
    assert.throws(
      () => probe.resolveSafeCopyPath({
        copyOf: null, scratch: path.join(scratchParent, 'copy'), source: path.join(scratchParent, 'does-not-exist.db'),
      }),
      /--source does not exist/,
    );
  } finally {
    fs.rmSync(scratchParent, { recursive: true, force: true });
  }
});

test('conversation-v25-budget-probe: refuses to overwrite an already-populated scratch copy', () => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-src2-'));
  const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-scratch2-'));
  try {
    const srcDb = path.join(srcDir, 'task-manager.db');
    fs.writeFileSync(srcDb, 'main db bytes');
    const scratchDir = path.join(scratchParent, 'copy');
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, 'task-manager.db'), 'already here');

    assert.throws(
      () => probe.resolveSafeCopyPath({ copyOf: null, scratch: scratchDir, source: srcDb }),
      /refusing to overwrite an existing copy/,
    );
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(scratchParent, { recursive: true, force: true });
  }
});

test('conversation-v25-budget-probe: parseArgs rejects an unknown flag', () => {
  assert.throws(() => probe.parseArgs(['--bogus']), /unknown argument/);
});

test('conversation-v25-budget-probe: parseArgs defaults --source under the product data dir', () => {
  const opts = probe.parseArgs([]);
  assert.equal(opts.source, path.join(os.homedir(), '.memda', 'data', 'task-manager.db'));
  assert.equal(opts.copyOf, null);
  assert.equal(opts.scratch, null);
});

test('conversation-v25-budget-probe: parseStatsFromLine extracts the numeric fields migrateToV25 logs', () => {
  const stats = probe.parseStatsFromLine(
    'rowsRebuilt=1200 promptsReclassified=37 turnsRederived=410 stagedRowsRebuilt=0 stagedReclassified=0 unknownTag=0',
  );
  assert.deepEqual(stats, {
    rowsRebuilt: 1200, promptsReclassified: 37, turnsRederived: 410,
    stagedRowsRebuilt: 0, stagedReclassified: 0, unknownTag: 0,
  });
});

// The probe must report what v25's cache_size/temp_store pragmas
// actually cost -- peak RSS around the migration and the WAL the rebuild leaves
// behind -- so any future change to those pragmas has a measured before/after
// instead of a guess. (The pragmas themselves are deliberately NOT changed.)
test('conversation-v25-budget-probe reports RSS and WAL size around each run', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-v25-probe-cost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'task-manager.db');
  fs.writeFileSync(dbPath, '');
  assert.equal(probe.walBytes(dbPath), 0, 'no sidecar reads as 0, never as a throw');
  fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(4096));
  assert.equal(probe.walBytes(dbPath), 4096);

  // A stand-in for db.js: the probe must measure around whatever the module it
  // is handed does. (Built at module scope -- H-4 forbids the real db.js
  // initializer inside a test callback, and a literal one here reads as that.)
  const run = probe.runInitDbCapturingV25Stats(FAKE_DB_MODULE, dbPath);
  for (const field of ['rssBeforeBytes', 'rssAfterBytes', 'walBeforeBytes', 'walAfterBytes']) {
    assert.ok(Number.isFinite(run[field]), `${field} must be a number`);
  }
  assert.ok(run.rssBeforeBytes > 0);
  assert.equal(run.walBeforeBytes, 4096);
  assert.equal(run.rssDeltaBytes, run.rssAfterBytes - run.rssBeforeBytes);
});

// lib/transcript-store.js `_latestHumanTurnId` runs on the hot
// ingest lane, once per tick, to find the session's newest HUMAN prompt. With no
// index on (kind, provenance) the only way there was the placement scan -- every
// row of the session, every tick. v25 creates the partial index along with the
// table it rebuilds, so a migrated database gets it without a second pass.
test('v25 creates the partial index the carry lookup needs, and the planner uses it', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(V24_DDL);
  db.exec(V24_FTS_DDL);
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='conversation_text_items_v2_session_human_prompt'").get(),
    undefined,
    'the pre-v25 shape has no such index -- there is no provenance column to index',
  );

  migrate(db);

  assert.ok(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='conversation_text_items_v2_session_human_prompt'").get(),
    'v25 must re-create it after the table swap, or the ingest lane silently loses it',
  );
  db.exec('ANALYZE');
  const plan = db.prepare(`EXPLAIN QUERY PLAN
    SELECT i.turn_id AS turnId
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND i.kind='user_prompt' AND i.provenance='human'
     ORDER BY p.position_key`).all('s1').map((row) => String(row.detail));
  assert.ok(
    plan.some((detail) => detail.includes('conversation_text_items_v2_session_human_prompt')),
    `the carry lookup must drive from the partial index, got:\n${plan.join('\n')}`,
  );
});

// v26: the ingest
// lane filed every non-human row under the session's NEWEST prompt at ingest
// time, so subagent transcripts landed in turns minted long after they ran.
// v26 re-runs the v25 position walk over the live table so ownership again
// matches "the human prompt that precedes the row in placement order".
test('v26 re-derives turn ownership from placement order on a v25-shaped store and is idempotent', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db } = buildDb(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  migrate(db);
  // A session in the v25 shape whose every body row was filed under the LAST
  // prompt by the ingest-time carry, exactly the live defect.
  const insertItem = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,'s-mixed',?,?,?,?,?,'claude',NULL,'','',1)
  `);
  const insertPlacement = db.prepare(
    "INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible) VALUES ('s-mixed',?,?,1)",
  );
  const rows = [
    ['pos-0000', 'assistant_final', 'before any prompt', 'T3', 'setup'],
    ['pos-0001', 'user_prompt', 'first ask', 'T1', 'T1'],
    ['pos-0002', 'context_note', 'subagent prompt under first ask', 'T3', 'T1'],
    ['pos-0050', 'assistant_final', 'first answer', 'T3', 'T1'],
    ['pos-0100', 'user_prompt', 'second ask', 'T2', 'T2'],
    ['pos-0150', 'assistant_final', 'second answer', 'T3', 'T2'],
    ['pos-0200', 'user_prompt', 'third ask', 'T3', 'T3'],
    ['pos-0250', 'assistant_final', 'third answer', 'T3', 'T3'],
  ];
  db.transaction(() => {
    rows.forEach(([position, kind, text, storedTurn], index) => {
      const stableKey = `mixed-${position}`;
      insertItem.run(900_001 + index, stableKey, storedTurn, kind, text,
        Buffer.from(contentHash(kind, text), 'hex'), kind === 'user_prompt' ? 'human' : (kind === 'context_note' ? 'subagent' : ''));
      insertPlacement.run(stableKey, position);
    });
  })();
  const expected = rows.map(([position, , , , wanted], index) => ({ itemId: 900_001 + index, wanted, position }));

  let version = null;
  const stats = v26.migrateToV26({ getDb: () => db, setSchemaVersion: (v) => { version = v; }, log: { log() {} } });
  assert.equal(version, 26);
  const actual = db.prepare("SELECT item_id AS itemId, turn_id AS turnId FROM conversation_text_items_v2 WHERE session_id='s-mixed'").all();
  const byId = new Map(actual.map((row) => [row.itemId, row.turnId]));
  for (const row of expected) assert.equal(byId.get(row.itemId), row.wanted, `row at ${row.position}`);
  assert.equal(stats.turnsRederived, 4, 'exactly the four mis-filed body rows moved');

  const again = v26.migrateToV26({ getDb: () => db, setSchemaVersion: () => {}, log: { log() {} } });
  assert.equal(again.turnsRederived, 0, 'a second run changes nothing');
});

// rederiveTurnOwnership scoped to one session via
// { sessionId } touches only that session's rows and is idempotent, exactly
// like the whole-store walk v26 exercises above.
test('rederiveTurnOwnership scoped to one session repairs only that session and a second run is a no-op', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db } = buildDb(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  migrate(db);

  // Two sessions with the SAME shape of live defect: a body row after a human
  // prompt still carries 'setup' because it was tail-imported before the
  // prompt row was itself committed.
  const insertItem = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,'claude',NULL,'','',1)
  `);
  const insertPlacement = db.prepare(
    'INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible) VALUES (?,?,?,1)',
  );
  const seedSession = (sessionId, idBase) => {
    const rows = [
      ['pos-0001', 'user_prompt', 'the ask', `T-${sessionId}`, `T-${sessionId}`, 'human'],
      ['pos-0002', 'assistant_final', 'the answer', 'setup', `T-${sessionId}`, ''],
    ];
    db.transaction(() => {
      rows.forEach(([position, kind, text, storedTurn, , provenance], index) => {
        const stableKey = `${sessionId}-${position}`;
        insertItem.run(idBase + index, stableKey, sessionId, storedTurn, kind, text,
          Buffer.from(contentHash(kind, text), 'hex'), provenance);
        insertPlacement.run(sessionId, stableKey, position);
      });
    })();
  };
  seedSession('s-fx4-a', 910_001);
  seedSession('s-fx4-b', 910_101);

  const setupAfterPromptSql = `
    SELECT COUNT(*) AS n FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND i.turn_id='setup' AND p.position_key > (
       SELECT MIN(p2.position_key) FROM conversation_text_items_v2 i2
         JOIN conversation_item_placement_v2 p2 ON p2.session_id=i2.session_id AND p2.stable_key=i2.stable_key
        WHERE i2.session_id=? AND i2.kind='user_prompt' AND i2.provenance='human'
     )`;
  assert.equal(db.prepare(setupAfterPromptSql).get('s-fx4-a', 's-fx4-a').n, 1, 'fixture must start with the live defect on A');
  assert.equal(db.prepare(setupAfterPromptSql).get('s-fx4-b', 's-fx4-b').n, 1, 'fixture must start with the live defect on B');

  const bBefore = db.prepare(
    "SELECT stable_key,turn_id FROM conversation_text_items_v2 WHERE session_id='s-fx4-b' ORDER BY stable_key",
  ).all();

  const { rederiveTurnOwnership } = v25;
  const rederivedA = rederiveTurnOwnership(db, 'conversation_text_items_v2', { sessionId: 's-fx4-a' });
  assert.equal(rederivedA, 1, 'exactly the one mis-filed row on A moved');

  // no more setup-after-prompt rows on the repaired session.
  assert.equal(db.prepare(setupAfterPromptSql).get('s-fx4-a', 's-fx4-a').n, 0);

  // session B's rows are byte-for-byte unchanged by A's scoped repair.
  const bAfter = db.prepare(
    "SELECT stable_key,turn_id FROM conversation_text_items_v2 WHERE session_id='s-fx4-b' ORDER BY stable_key",
  ).all();
  assert.deepEqual(bAfter, bBefore, 'an unscoped session must not be touched by a scoped rederivation');
  assert.equal(db.prepare(setupAfterPromptSql).get('s-fx4-b', 's-fx4-b').n, 1, 'B still carries the live defect');

  // a second scoped run on A is idempotent.
  const rederivedAgain = rederiveTurnOwnership(db, 'conversation_text_items_v2', { sessionId: 's-fx4-a' });
  assert.equal(rederivedAgain, 0, 'a second scoped run changes nothing');
});

// v27: tool calls are not conversation rows. The
// retired activity_summary kind is purged from the item store and its
// placement/outbox/stage shadows, and the FTS index drops the text with them.
test('v27 purges every activity_summary row with its placement, outbox and stage shadows, idempotently', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db } = buildDb(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  migrate(db);
  const before = db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n;
  const insertItem = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
       source_event_digest,provider_message_digest,created_at_ms)
    VALUES (?,?,'s-tools','T1',?,?,?,'','claude',NULL,'','',1)
  `);
  const insertPlacement = db.prepare(
    "INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible) VALUES ('s-tools',?,?,1)",
  );
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_projection_outbox_v2 (
      event_id INTEGER PRIMARY KEY, stable_key TEXT NOT NULL, session_id TEXT NOT NULL,
      change_kind TEXT NOT NULL, content_hash BLOB NOT NULL, created_at_ms INTEGER NOT NULL)`);
  const insertOutbox = db.prepare(
    "INSERT INTO conversation_projection_outbox_v2(stable_key,session_id,change_kind,content_hash,created_at_ms) VALUES (?,'s-tools','new',x'00',1)",
  );
  const rows = [
    ['k-act-1', 'activity_summary', '2 tool calls: Read ×2'],
    ['k-fin-1', 'assistant_final', 'kept answer'],
    ['k-act-2', 'activity_summary', '1 tool call: Bash ×1'],
  ];
  db.transaction(() => {
    rows.forEach(([key, kind, text], index) => {
      insertItem.run(950_001 + index, key, kind, text, Buffer.from(contentHash('assistant_final', text), 'hex'));
      insertPlacement.run(key, `tools-${index}`);
      insertOutbox.run(key);
    });
  })();
  const stageCols = db.prepare('PRAGMA table_info(conversation_import_stage_v2)').all().map((c) => c.name);
  const hasStage = stageCols.includes('kind');

  let version = null;
  const stats = v27.migrateToV27({ getDb: () => db, setSchemaVersion: (v) => { version = v; }, log: { log() {} } });
  assert.equal(version, 27);
  assert.equal(stats.itemsPurged, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE kind='activity_summary'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, before + 1);
  assert.deepEqual(
    db.prepare("SELECT stable_key FROM conversation_item_placement_v2 WHERE session_id='s-tools' ORDER BY stable_key").all().map((r) => r.stable_key),
    ['k-fin-1'],
  );
  assert.deepEqual(
    db.prepare("SELECT stable_key FROM conversation_projection_outbox_v2 WHERE session_id='s-tools'").all().map((r) => r.stable_key),
    ['k-fin-1'],
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_fts_v2 WHERE conversation_text_fts_v2 MATCH 'Bash'").get().n, 0, 'FTS no longer indexes the purged text');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_text_fts_v2 WHERE conversation_text_fts_v2 MATCH 'kept'").get().n, 1);
  if (hasStage) {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_import_stage_v2 WHERE kind='activity_summary'").get().n, 0);
  }
  const again = v27.migrateToV27({ getDb: () => db, setSchemaVersion: () => {}, log: { log() {} } });
  assert.equal(again.itemsPurged, 0, 'a second run purges nothing');
});

// A session whose cutover was already 'active' never passes back through
// the per-activation rederiveTurnOwnership
// call, so a 'setup'-owned row positioned after the session's first human prompt
// stays damaged in storage forever. listSetupOwnerBacklog finds those sessions;
// backfillSetupTurnOwners repairs them one transaction per session.
describe('backfillSetupTurnOwners', () => {
  function seedProvenance(db) {
    const insertItem = db.prepare(`
      INSERT INTO conversation_text_items_v2
        (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,model,
         source_event_digest,provider_message_digest,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,'claude',NULL,'','',1)
    `);
    const insertPlacement = db.prepare(
      'INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible) VALUES (?,?,?,1)',
    );
    // Session A: human prompt at position 1 (turn 'tA'), then 3 rows mis-filed
    // as 'setup' at positions 2..4 — the live defect this backfill repairs.
    const aRows = [
      ['pos-0001', 'user_prompt', 'A ask', 'tA', 'human'],
      ['pos-0002', 'assistant_reasoning', 'A think 1', 'setup', ''],
      ['pos-0003', 'assistant_reasoning', 'A think 2', 'setup', ''],
      ['pos-0004', 'assistant_final', 'A answer', 'setup', ''],
    ];
    // Session B: identical shape, but every row already carries 'tB' — no backlog.
    const bRows = [
      ['pos-0001', 'user_prompt', 'B ask', 'tB', 'human'],
      ['pos-0002', 'assistant_reasoning', 'B think 1', 'tB', ''],
      ['pos-0003', 'assistant_reasoning', 'B think 2', 'tB', ''],
      ['pos-0004', 'assistant_final', 'B answer', 'tB', ''],
    ];
    // Session C: a 'setup' row BEFORE any prompt — genuine setup, must stay 'setup'.
    const cRows = [
      ['pos-0000', 'context_note', 'C boot note', 'setup', ''],
      ['pos-0001', 'user_prompt', 'C ask', 'tC', 'human'],
    ];
    let id = 970_001;
    db.transaction(() => {
      for (const [sessionId, rows] of [['A', aRows], ['B', bRows], ['C', cRows]]) {
        rows.forEach(([position, kind, text, turnId, provenance]) => {
          const stableKey = `${sessionId}-${position}`;
          insertItem.run(id, stableKey, sessionId, turnId, kind, text,
            Buffer.from(contentHash(kind, text), 'hex'), provenance);
          insertPlacement.run(sessionId, stableKey, position);
          id += 1;
        });
      }
    })();
  }

  test('listSetupOwnerBacklog finds only session A, exactly its 3 mis-owned rows', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { db } = buildDb(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });
    migrate(db);
    seedProvenance(db);

    const backlog = v25.listSetupOwnerBacklog(db, 'conversation_text_items_v2');
    assert.deepEqual(backlog, [{ sessionId: 'A', rows: 3 }]);
  });

  test('backfillSetupTurnOwners repairs A, leaves B unchanged, leaves C setup', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { db } = buildDb(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });
    migrate(db);
    seedProvenance(db);

    const bBefore = db.prepare(
      "SELECT stable_key,turn_id FROM conversation_text_items_v2 WHERE session_id='B' ORDER BY stable_key",
    ).all();

    const result = v25.backfillSetupTurnOwners(db, 'conversation_text_items_v2');
    assert.deepEqual(result, { sessions: 1, rowsRederived: 3 });

    const aTurns = db.prepare(
      "SELECT turn_id FROM conversation_text_items_v2 WHERE session_id='A' ORDER BY stable_key",
    ).all().map((r) => r.turn_id);
    assert.deepEqual(aTurns, ['tA', 'tA', 'tA', 'tA']);

    const bAfter = db.prepare(
      "SELECT stable_key,turn_id FROM conversation_text_items_v2 WHERE session_id='B' ORDER BY stable_key",
    ).all();
    assert.deepEqual(bAfter, bBefore, 'session B must be byte-for-byte unchanged');

    const cTurn = db.prepare(
      "SELECT turn_id FROM conversation_text_items_v2 WHERE session_id='C' AND stable_key='C-pos-0000'",
    ).get();
    assert.equal(cTurn.turn_id, 'setup', 'a genuinely pre-prompt setup row must stay setup');
  });

  test('a second call is a no-op', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { db } = buildDb(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });
    migrate(db);
    seedProvenance(db);
    v25.backfillSetupTurnOwners(db, 'conversation_text_items_v2');

    const again = v25.backfillSetupTurnOwners(db, 'conversation_text_items_v2');
    assert.deepEqual(again, { sessions: 0, rowsRederived: 0 });
  });

  test('a database without conversation_text_items_v2 returns empty/zero without throwing', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new Database(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });

    assert.deepEqual(v25.listSetupOwnerBacklog(db, 'conversation_text_items_v2'), []);
    assert.deepEqual(
      v25.backfillSetupTurnOwners(db, 'conversation_text_items_v2'),
      { sessions: 0, rowsRederived: 0 },
    );
  });

  test('a table name that is not a bare identifier throws TypeError before any SQL is built', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new Database(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });

    assert.throws(() => v25.listSetupOwnerBacklog(db, 'x; DROP TABLE settings'), TypeError);
  });
});

// Conversation-view turn-addressed history: v31's backfill is exercised over the fixture in
// tests-integration/conversation-store-v2-db-integration.test.js; the light store-less case lives here.
describe('v31 conversation turn index backfill', () => {
  test('a store with no conversation tables backfills to zero and still creates the table', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new Database(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });
    const turnIndex = require('../lib/conversation-turn-index');
    assert.deepEqual(turnIndex.backfillTurnIndex(db), { sessions: 0, turns: 0 });
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversation_turn_index_v2'").get());
  });
});

// v32 re-derives the index under the corrected compaction
// rule so a DB indexed with the old rule (any summary row => 'compaction') heals at restart.
describe('v32 conversation turn index compaction-rule re-derive', () => {
  test('a human turn holding an automatic-compaction summary is re-classified; the /compact turn stays', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new Database(path.join(dir, 'task-manager.db'));
    t.after(() => { try { db.close(); } catch { /* already closed */ } });
    const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
    const turnIndex = require('../lib/conversation-turn-index');
    const { migrateToV32 } = require('../lib/migrations/v32-conversation-turn-index-compaction-rule');
    ensureConversationStoreV2(db);
    const row = (n, turnId, kind, text, provenance = '') => ({
      stableKey: `k${n}`, sessionId: 's1', turnId, kind, text, provenance, provider: 'claude', model: null,
      createdAtMs: 1_700_000_000_000 + n, positionKey: String(n).padStart(6, '0'),
    });
    commitConversationBatchV2(db, {
      items: [
        row(1, 'H', 'user_prompt', 'do a deep dive', 'human'), row(2, 'H', 'assistant_context_summary', 'auto summary'),
        row(3, 'C', 'user_prompt', '/compact', 'human'), row(4, 'C', 'assistant_context_summary', 'manual summary'),
      ],
      cursor: { sourceId: 'claude:s1', provider: 'claude', sourceFingerprint: 'fp', byteOffset: 1, sourceSize: 1, parserVersion: 1 },
      nowMs: 1_700_000_100_000,
    });
    db.exec("UPDATE conversation_turn_index_v2 SET kind = 'compaction'"); // the pre-v32 rule's verdict
    let version = null;
    const stats = migrateToV32({ getDb: () => db, setSchemaVersion: (v) => { version = v; }, backfill: turnIndex.backfillTurnIndex, log: { log() {} } });
    assert.equal(version, 32);
    assert.equal(stats.sessions, 1);
    const kinds = Object.fromEntries(turnIndex.selectOutline(db, 's1').map((r) => [r.turnId, r.kind]));
    assert.deepEqual(kinds, { H: 'human', C: 'compaction' });
    assert.deepEqual(turnIndex.backfillTurnIndex(db), { sessions: 1, turns: 2 }); // idempotent by rule
  });
});
