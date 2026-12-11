'use strict';

// The migration-version ladder in migrateSchemaIfNeeded()
// used to log-and-swallow a failing migrateToVN and press on to v(N+1) against a
// half-migrated schema. This tests the REAL ladder control flow (not a reimplementation):
// it drives the actual migrateSchemaIfNeeded()/runMigrations()/initDb() path against a
// temp-dir fixture DB, using the _setMigrationStepForTests/_resetMigrationStepsForTests
// seam to stub exactly one step so the rest of the ladder runs unmodified.
//
// Never touches ~/.memda/data or ports 3456/3457 — every DB here is a fresh temp-dir file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');

function freshDbModule(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readSchemaVersionDirect(dbPath) {
  const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = raw.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
    return row ? Number(row.value) : 0;
  } finally {
    raw.close();
  }
}

function tableExistsDirect(dbPath, name) {
  const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return !!raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
  } finally {
    raw.close();
  }
}

test('v44 upgrades actual v43 rows on the authoritative split-on and flag-off handles', t => {
  const keys = ['CTM_DATA_DIR', 'CTM_DB_DOMAIN_SPLIT', 'CTM_TEST_TEMPLATE_ROOT'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const root = tmpDir('ctm-lifetime-upgrade-');
  let db;
  try {
    for (const split of ['1', '0']) {
      const dir = path.join(root, `split-${split}`);
      fs.mkdirSync(dir);
      process.env.CTM_DB_DOMAIN_SPLIT = split;
      process.env.CTM_TEST_TEMPLATE_ROOT = path.join(root, `template-${split}`);
      db = freshDbModule(dir);
      tempDb.cloneDb(dir, { dbModule: db });
      const firehose = db.dbFor('conversation_session_generation_v2');
      const databaseFile = firehose.prepare('PRAGMA database_list').all()[0].file;
      assert.ok(fs.realpathSync(databaseFile).startsWith(fs.realpathSync(root) + path.sep));
      assert.equal(path.basename(databaseFile), 'task-manager.db', 'FIREHOSE remains the base file in both modes');
      assert.equal(db.getDomainDb('core') === firehose, split === '0');
      const storage = require('../lib/conversation-store-v2');
      for (const sid of ['upgrade-a', 'upgrade-b']) {
        storage.commitConversationBatchV2(firehose, { items: [{ sessionId: sid, stableKey: sid + ':item',
          turnId: sid + ':turn', kind: 'user_prompt', provenance: 'human', text: 'Preserved upgrade text.',
          provider: 'claude', model: null, createdAtMs: 1000, positionKey: '0001' }],
        cursor: { sourceId: 'claude:' + sid, provider: 'claude', sourceFingerprint: 'upgrade-source',
          byteOffset: 1, sourceSize: 1, parserVersion: 2 }, nowMs: 2000 });
      }
      firehose.exec('ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id');
      db.getDb().prepare("UPDATE settings SET value='43' WHERE key='schema_version'").run();
      const rowsBefore = firehose.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all();
      const textBefore = firehose.prepare('SELECT * FROM conversation_text_items_v2 ORDER BY item_id').all();
      const cursorBefore = firehose.prepare('SELECT * FROM conversation_ingest_cursor_v2 ORDER BY source_id').all();
      const outboxBefore = firehose.prepare('SELECT * FROM conversation_projection_outbox_v2 ORDER BY event_id').all();
      // Census's connection Proxy delegates dynamically. Inject on the statement's
      // native handle so the saved method cannot call back through the same mock.
      const native = firehose.prepare('SELECT 1').database;
      const exec = native.exec.bind(native);
      t.mock.method(native, 'exec', sql => {
        if (sql.includes('ADD COLUMN history_lifetime_id')) throw new Error('injected lifetime ALTER failure');
        return exec(sql);
      });
      assert.throws(() => db.migrateSchemaIfNeeded(), error => error.code === 'MIGRATION_FAILED' && error.version === 44);
      assert.equal(db.getSchemaVersion(), 43);
      assert.equal(firehose.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
      t.mock.restoreAll();
      const prepare = native.prepare.bind(native);
      t.mock.method(native, 'prepare', sql => {
        const statement = prepare(sql);
        if (/SELECT 1/.test(sql) && /history_lifetime_id\s*=\s*''/.test(sql)) {
          t.mock.method(statement, 'get', () => {
            assert.equal(prepare("SELECT count(*) AS n FROM conversation_session_generation_v2 WHERE length(history_lifetime_id)=32").get().n, 2);
            throw new Error('injected post-backfill failure');
          });
        }
        return statement;
      });
      assert.throws(() => db.migrateSchemaIfNeeded(), error => error.code === 'MIGRATION_FAILED' && error.version === 44);
      assert.equal(db.getSchemaVersion(), 43);
      assert.equal(prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
      t.mock.restoreAll();
      // The FIREHOSE commit precedes BASE's version stamp. Fail precisely the real stamp.
      t.mock.method(native, 'prepare', sql => {
        const statement = prepare(sql);
        if (/INSERT INTO settings/i.test(sql) && /schema_version/.test(sql)) {
          t.mock.method(statement, 'run', () => { throw new Error('injected BASE v44 stamp failure'); });
        }
        return statement;
      });
      assert.throws(() => db.migrateSchemaIfNeeded(), error => error.code === 'MIGRATION_FAILED' && error.version === 44);
      assert.equal(db.getSchemaVersion(), 43);
      const durable = prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all();
      for (const row of durable) assert.match(row.history_lifetime_id, /^[0-9a-f]{32}$/);
      assert.equal(new Set(durable.map(row => row.history_lifetime_id)).size, 2);
      assert.deepEqual(durable.map(({ history_lifetime_id, ...row }) => row), rowsBefore);
      t.mock.restoreAll();
      db.migrateSchemaIfNeeded();
      assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
      assert.deepEqual(firehose.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all(), durable);
      storage.ensureConversationStoreV2(firehose);
      db.getDb().prepare("UPDATE settings SET value='43' WHERE key='schema_version'").run();
      db.migrateSchemaIfNeeded();
      assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
      assert.deepEqual(firehose.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all(), durable);
      assert.deepEqual(firehose.prepare('SELECT * FROM conversation_text_items_v2 ORDER BY item_id').all(), textBefore);
      assert.deepEqual(firehose.prepare('SELECT * FROM conversation_ingest_cursor_v2 ORDER BY source_id').all(), cursorBefore);
      assert.deepEqual(firehose.prepare('SELECT * FROM conversation_projection_outbox_v2 ORDER BY event_id').all(), outboxBefore);
      const fresh = new Database(':memory:');
      try {
        storage.ensureConversationStoreV2(fresh);
        assert.deepEqual(firehose.prepare('PRAGMA table_info(conversation_session_generation_v2)').all(), fresh.prepare('PRAGMA table_info(conversation_session_generation_v2)').all());
        const update = firehose.prepare('UPDATE conversation_session_generation_v2 SET history_lifetime_id=? WHERE session_id=?');
        for (const invalid of ['a'.repeat(32) + '\0suffix', 'a'.repeat(31) + '\0', 'a'.repeat(31) + 'é', 'A'.repeat(32), 'g'.repeat(32), 'a'.repeat(31)]) {
          assert.throws(() => update.run(invalid, 'upgrade-a'), /CHECK constraint/);
        }
        assert.deepEqual(firehose.prepare('SELECT * FROM conversation_session_generation_v2 ORDER BY session_id').all(), durable);
      } finally { fresh.close(); }
      db.closeDb({ checkpointMode: 'NONE' });
      db = null;
    }
  } finally {
    t.mock.restoreAll();
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); }
    finally {
      delete require.cache[require.resolve('../db')];
      for (const key of keys) { if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key]; }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('v44 rejects malformed present lifetime metadata instead of qualifying or replacing it', t => {
  const { migrateToV44 } = require('../lib/migrations/v44-conversation-history-lifetime');
  assert.throws(() => migrateToV44(), /getDb is required/);
  assert.throws(() => migrateToV44({ getDb: () => null }), /setSchemaVersion is required/);
  // A deliberately partial legacy schema permits bad inputs without bypassing a production CHECK.
  const partial = () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE conversation_session_generation_v2 (
      session_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 2,
      source_id TEXT NOT NULL, source_fingerprint TEXT NOT NULL,
      parser_version INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      history_lifetime_id
    );`);
    return raw;
  };
  for (const invalid of [null, 12, Buffer.from('a'.repeat(32)), 'a'.repeat(32) + '\0suffix',
    'a'.repeat(31) + '\0', 'a'.repeat(31) + 'é', 'A'.repeat(32), 'g'.repeat(32), 'a'.repeat(31), 'a'.repeat(33)]) {
    const raw = partial();
    try {
      const insert = raw.prepare('INSERT INTO conversation_session_generation_v2 VALUES (?,2,?,?,2,1000,?)');
      insert.run('empty', 'source', 'fingerprint', '');
      insert.run('bad', 'source', 'fingerprint', invalid);
      let stamped = false;
      assert.throws(() => migrateToV44({ getDb: () => raw, setSchemaVersion: () => { stamped = true; } }), /malformed history lifetime/i);
      assert.equal(stamped, false);
      assert.equal(raw.prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?').get('empty').history_lifetime_id, '');
      assert.deepEqual(raw.prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?').get('bad').history_lifetime_id, invalid);
    } finally { raw.close(); }
  }
  const raw = partial();
  t.after(() => raw.close());
  raw.prepare('INSERT INTO conversation_session_generation_v2 VALUES (?,2,?,?,2,1000,?)').run('empty', 'source', 'fingerprint', '');
  let stamped = false;
  migrateToV44({ getDb: () => raw, setSchemaVersion: version => { assert.equal(version, 44); stamped = true; } });
  assert.equal(stamped, true);
  assert.match(raw.prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2').get().history_lifetime_id, /^[0-9a-f]{32}$/);
});

test('v43 cancellation schema is strict core authority and a failed DDL cannot advance its ladder version', t => {
  const dir = tmpDir('ctm-migration-cancel-v43-');
  const prior = process.env.CTM_DATA_DIR;
  let db;
  try {
    db = freshDbModule(dir);
    tempDb.cloneDb(dir, { dbModule: db });
    const core = db.getDomainDb('core');
    assert.ok(db._getMigrationLadderInfo().targetVersion >= 43, 'the ladder includes the v43 cancellation step');
    assert.equal(core.prepare("SELECT strict FROM pragma_table_list WHERE name='terminal_draft_request_cancellations'").get().strict, 1);
    const fk = core.prepare('PRAGMA foreign_key_list(terminal_draft_request_cancellations)').get();
    assert.equal(fk.table, 'ctm_sessions');
    assert.equal(fk.on_delete, 'CASCADE');
    core.prepare('INSERT INTO ctm_sessions (id, provider) VALUES (?, ?)').run('migration-cancel', 'codex');
    assert.throws(() => core.prepare('INSERT INTO terminal_draft_request_cancellations VALUES (?, ?, ?)').run('migration-cancel', 'negative', -1), /CHECK constraint/);
    assert.throws(() => core.prepare('INSERT INTO terminal_draft_request_cancellations VALUES (?, ?, ?)').run('missing-session', 'fk', 1), /FOREIGN KEY constraint/);
    core.exec('DROP TABLE terminal_draft_request_cancellations');
    db.getDb().prepare("UPDATE settings SET value='42' WHERE key='schema_version'").run();
    // Census's connection Proxy delegates dynamically (the same reason the v44 test above stubs the
    // statement's native handle): mocking a method ON the domain Proxy installs through
    // Object.defineProperty, which the Proxy's `set` interception never sees, so the saved original
    // re-enters the mock and the two recurse until the stack overflows. Inject on the raw handle.
    const nativeCore = core.prepare('SELECT 1').database;
    const realExec = nativeCore.exec.bind(nativeCore);
    t.mock.method(nativeCore, 'exec', sql => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS terminal_draft_request_cancellations')) throw new Error('injected v43 DDL failure');
      return realExec(sql);
    });
    assert.throws(() => db.migrateSchemaIfNeeded(), error => error.code === 'MIGRATION_FAILED' && error.version === 43);
    assert.equal(db.getSchemaVersion(), 42);
    assert.equal(core.prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_request_cancellations'").get(), undefined);
    t.mock.restoreAll();
    core.exec('ALTER TABLE media_journal_applied DROP COLUMN request_session_id');
    core.exec('ALTER TABLE media_journal_applied DROP COLUMN request_id');
    t.mock.method(nativeCore, 'exec', sql => {
      if (sql.includes('ADD COLUMN request_id ')) throw new Error('injected late v43 ALTER failure');
      return realExec(sql);
    });
    assert.throws(() => db.migrateSchemaIfNeeded(), error => error.code === 'MIGRATION_FAILED' && error.version === 43);
    assert.equal(db.getSchemaVersion(), 42);
    assert.equal(core.prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_request_cancellations'").get(), undefined);
    const failedColumns = core.prepare('PRAGMA table_info(media_journal_applied)').all();
    assert.equal(failedColumns.some(column => column.name === 'request_session_id'), false);
    assert.equal(failedColumns.some(column => column.name === 'request_id'), false);
    t.mock.restoreAll();
    db.migrateSchemaIfNeeded();
    assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
    assert.ok(core.prepare("SELECT 1 FROM sqlite_master WHERE name='terminal_draft_request_cancellations'").get());
    const appliedColumns = core.prepare('PRAGMA table_info(media_journal_applied)').all();
    for (const name of ['request_session_id', 'request_id']) {
      const column = appliedColumns.find(item => item.name === name);
      assert.equal(column.type, 'TEXT');
      assert.equal(column.notnull, 1);
      assert.equal(column.dflt_value, "''");
    }
    db.getDb().prepare("UPDATE settings SET value='42' WHERE key='schema_version'").run();
    db.migrateSchemaIfNeeded();
    assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
    assert.deepEqual(core.prepare('PRAGMA table_info(media_journal_applied)').all(), appliedColumns);
  } finally {
    t.mock.restoreAll();
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); }
    finally {
      delete require.cache[require.resolve('../db')];
      if (prior === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prior;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('halt-on-failure: a stubbed v5 failure stops the ladder before v6 and throws MigrationFailedError', () => {
  const dir = tmpDir('ctm-migration-halt-');
  const prev = process.env.CTM_DATA_DIR;
  const dbPath = path.join(dir, 'task-manager.db');
  let db = null;
  try {
    db = freshDbModule(dir);
    db._setMigrationStepForTests(5, () => { throw new Error('injected v5 failure (guard test)'); });

    let thrown = null;
    try {
      db.initDb(dbPath);
    } catch (e) {
      thrown = e;
    }

    assert.ok(thrown, 'initDb() must throw when a ladder step fails');
    assert.ok(thrown instanceof db.MigrationFailedError, `expected MigrationFailedError, got ${thrown && thrown.constructor && thrown.constructor.name}`);
    assert.equal(thrown.code, 'MIGRATION_FAILED');
    assert.equal(thrown.version, 5, 'MigrationFailedError.version must name the FIRST failed step');

    // Schema version must reflect the LAST successful step (v4) — v5's setSchemaVersion(5)
    // never ran because the stub threw before reaching it.
    assert.equal(readSchemaVersionDirect(dbPath), 4, 'schema_version must stay at the last successful version');

    // v6 (session_model_preferences table) must NOT have run — that is the whole point of
    // halting: v(N+1) never sees a half-migrated schema.
    assert.equal(tableExistsDirect(dbPath, 'session_model_preferences'), false, 'v6 must not have run past the v5 halt');
  } finally {
    if (db) db._resetMigrationStepsForTests();
    try { if (db && db.getDbPath && db.getDbPath()) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('happy path: a clean fixture migrates to the current max version with no regression', () => {
  const dir = tmpDir('ctm-migration-happy-');
  const prev = process.env.CTM_DATA_DIR;
  const dbPath = path.join(dir, 'task-manager.db');
  let db = null;
  try {
    db = freshDbModule(dir);
    db.initDb(dbPath);
    assert.ok(db.getSchemaVersion() >= 17, `expected the ladder to reach >= v17, got ${db.getSchemaVersion()}`);

    const telemetry = db.getDomainDb('telemetry');
    const stampV28 = () => db.getDb().prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', '28', datetime('now')) "
      + "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    ).run();

    // Main's v28 shape: review_repos already exists with data, but this branch's
    // formerly-v28 usage tables do not. The real v29 ladder must add usage without
    // rewriting the admitted review row.
    telemetry.prepare(`INSERT INTO review_repos (path, kind, repo_root, git_dir, source)
      VALUES ('/tmp/v28-review', 'repo', '/tmp/v28-review', '/tmp/v28-review/.git', 'migration-test')`).run();
    telemetry.exec(`
      DROP TABLE usage_observations;
      DROP TABLE usage_purge_fences;
      DROP TABLE usage_source_checkpoints;
      DROP TABLE usage_owner_revisions;
    `);
    stampV28();
    db.migrateSchemaIfNeeded();
    assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
    assert.equal(telemetry.prepare('SELECT source FROM review_repos WHERE path=?').get('/tmp/v28-review').source, 'migration-test');
    for (const table of ['usage_observations', 'usage_purge_fences', 'usage_source_checkpoints', 'usage_owner_revisions']) {
      assert.ok(telemetry.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `v29 must create ${table}`);
    }

    // The pre-reconciliation branch's v28 shape is the inverse: usage evidence
    // exists but review_repos does not. v29 must retain that usage row while
    // restoring the review registry.
    const recorded = db.runDbOwnerMutationAction('recordUsageObservations', [[{
      id: 'legacy-v28-observation',
      source: 'legacy-v28',
      source_record_id: 'legacy-v28-observation',
      observation_type: 'attempt',
      attempt_id: 'legacy-v28-attempt',
      session_id: 'legacy-v28-session',
      occurred_at: '2026-09-27T00:00:00.000Z',
      observed_at: '2026-09-27T00:00:00.000Z',
      usage_shape: 'canonical',
      usage: { input_total: 13, output_total: 5, cache_read_input: 2, cache_write_input: 3 },
    }]]);
    assert.equal(recorded.inserted, 1);
    const usageBeforeUpgrade = telemetry.prepare('SELECT usage_json FROM usage_observations WHERE owner=? AND observation_id=?').get('ctm', 'legacy-v28-observation');
    assert.ok(usageBeforeUpgrade, 'the legacy usage observation must exist before v29');
    telemetry.prepare('UPDATE usage_owner_revisions SET revision=? WHERE owner=?').run(7, 'ctm');
    telemetry.exec('DROP TABLE review_repos');
    stampV28();
    db.migrateSchemaIfNeeded();
    assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
    assert.equal(telemetry.prepare('SELECT revision FROM usage_owner_revisions WHERE owner=?').get('ctm').revision, 7);
    const preservedUsage = telemetry.prepare('SELECT usage_json FROM usage_observations WHERE owner=? AND observation_id=?').get('ctm', 'legacy-v28-observation');
    assert.ok(preservedUsage, 'v29 must retain the legacy usage observation');
    assert.equal(preservedUsage.usage_json, usageBeforeUpgrade.usage_json);
    const payload = JSON.parse(preservedUsage.usage_json);
    assert.equal(payload.input_total, 13);
    assert.equal(payload.output_total, 5);
    assert.equal(payload.cache_read_input, 2);
    assert.equal(payload.cache_write_input, 3);
    assert.ok(telemetry.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_repos'").get());
    // A durable v29 database lacks the reporting tables and metadata column.
    // v30 must restore both without rewriting historical usage or its revision.
    for (const table of ['usage_tariff_snapshots', 'usage_price_evidence', 'usage_budget_targets', 'usage_billing_reports', 'usage_reporting_jobs']) {
      telemetry.exec(`DROP TABLE ${table}`);
    }
    telemetry.exec('ALTER TABLE usage_observations DROP COLUMN accounting_metadata_json');
    db.getDb().prepare("UPDATE settings SET value='29' WHERE key='schema_version'").run();
    db.migrateSchemaIfNeeded();
    assert.equal(db.getSchemaVersion(), db._getMigrationLadderInfo().targetVersion);
    for (const table of ['usage_tariff_snapshots', 'usage_price_evidence', 'usage_budget_targets', 'usage_billing_reports', 'usage_reporting_jobs']) {
      assert.ok(telemetry.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    }
    assert.ok(telemetry.prepare('PRAGMA table_info(usage_observations)').all().some((column) => column.name === 'accounting_metadata_json'));
    assert.equal(telemetry.prepare('SELECT usage_json FROM usage_observations WHERE owner=? AND observation_id=?').get('ctm', 'legacy-v28-observation').usage_json, usageBeforeUpgrade.usage_json);
    assert.equal(telemetry.prepare('SELECT revision FROM usage_owner_revisions WHERE owner=?').get('ctm').revision, 7);

  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('owner startup upgrades the legacy split telemetry attribution shape', async () => {
  const dir = tmpDir('ctm-usage-startup-schema-');
  const dbPath = path.join(dir, 'task-manager.db');
  const priorDataDir = process.env.CTM_DATA_DIR;
  const priorSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  let db = null;
  const sessionId = 'legacy-usage-startup-session'; const turnId = 'legacy-usage-startup-turn';
  const promptKey = 'legacy-usage-startup-prompt-key'; const epoch = 'legacy-usage-startup-epoch';
  const source = 'claude_transcript'; const sourceRecordId = 'legacy-usage-startup-record';
  const receivedAt = '2026-10-11T00:00:00.000Z';
  const legacyAttributionColumns = [
    'owner','source','source_record_id','attribution_revision','source_revision','session_id','content_generation','state',
    'turn_id','prompt_stable_key','proof_kind','proof_digest','decision_digest','reason','source_stream_id','source_fence',
    'root_agent_session_id','member_source_id','first_byte_start','first_record_at','source_position_key','conversation_epoch',
    'algorithm_version','decided_at_ms',
  ];
  const toLegacyAttributionShape = (telemetry) => {
    telemetry.exec(`ALTER TABLE usage_turn_attributions RENAME TO usage_turn_attributions_modern_fixture;
      CREATE TABLE usage_turn_attributions (
        owner TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
        attribution_revision INTEGER NOT NULL, source_revision INTEGER NOT NULL CHECK(source_revision>=1), session_id TEXT NOT NULL,
        content_generation INTEGER,
        state TEXT NOT NULL CHECK(state IN ('resolved','pending','unresolved','revoked')),
        turn_id TEXT, prompt_stable_key TEXT,
        proof_kind TEXT NOT NULL CHECK(proof_kind IN ('prompt_digest','provider_turn','spawn_chain','source_position','none')),
        proof_digest TEXT, decision_digest TEXT NOT NULL, reason TEXT,
        source_stream_id TEXT, source_fence TEXT, root_agent_session_id TEXT,
        member_source_id TEXT, first_byte_start INTEGER, first_record_at TEXT,
        source_position_key TEXT, conversation_epoch TEXT, algorithm_version INTEGER NOT NULL,
        decided_at_ms INTEGER NOT NULL,
        PRIMARY KEY(owner,source,source_record_id,attribution_revision),
        CHECK((state='resolved' AND proof_kind!='none' AND content_generation IS NOT NULL AND turn_id IS NOT NULL
            AND proof_digest IS NOT NULL AND (proof_kind='source_position' OR prompt_stable_key IS NOT NULL))
          OR (state!='resolved' AND turn_id IS NULL AND prompt_stable_key IS NULL AND proof_kind='none')),
        CHECK(proof_kind!='source_position' OR (source_stream_id IS NOT NULL AND source_fence IS NOT NULL
          AND root_agent_session_id IS NOT NULL AND member_source_id IS NOT NULL AND first_byte_start>=0
          AND first_record_at IS NOT NULL AND source_position_key IS NOT NULL))
      ) STRICT;
      INSERT INTO usage_turn_attributions (${legacyAttributionColumns.join(',')})
        SELECT ${legacyAttributionColumns.join(',')} FROM usage_turn_attributions_modern_fixture;
      DROP TABLE usage_turn_attributions_modern_fixture;`);
  };
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    db = freshDbModule(dir);
    tempDb.cloneDb(dir, { dbModule: db });
    assert.equal(db.isDomainFlipped('telemetry'), true, 'the fixture must exercise the authoritative split telemetry file');
    const openClonePath = db.getDbPath();
    assert.throws(() => tempDb.restartClonedDb(db, path.join(dir, 'unregistered.db')), /only accepts an existing path registered by cloneDb/);
    assert.throws(() => tempDb.restartClonedDb(db, path.join(os.homedir(), '.memda', 'data', 'task-manager.db')),
      /only accepts an existing path registered by cloneDb/);
    const savedDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = path.join(dir, 'wrong-owner-dir');
    assert.throws(() => tempDb.restartClonedDb(db, openClonePath), /CTM_DATA_DIR to match the registered clone parent/);
    process.env.CTM_DATA_DIR = savedDataDir;
    assert.equal(db.getDbPath(), openClonePath, 'rejected restart requests leave the active clone open');
    const telemetryPath = require('../lib/domain-db-paths').resolveDomainDbPath('telemetry', dbPath, { splitEnabled: true, flipped: true });
    const telemetry = db.getDomainDb('telemetry');
    const firehose = db.getDomainDb('firehose');
    const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
    ensureConversationStoreV2(firehose);
    firehose.exec('CREATE TABLE IF NOT EXISTS conversation_store_epoch_v2 (id INTEGER PRIMARY KEY, epoch TEXT NOT NULL)');
    firehose.prepare('INSERT OR REPLACE INTO conversation_store_epoch_v2(id,epoch) VALUES (1,?)').run(epoch);
    firehose.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provenance,provider,source_event_digest,created_at_ms)
      VALUES (?,?,?,'user_prompt','Startup migration detail fixture',zeroblob(32),'human','claude','',1)`)
      .run(promptKey, sessionId, turnId);
    firehose.prepare(`INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
      VALUES (?,?,?,1)`).run(sessionId, promptKey, 'position-1');
    firehose.prepare(`INSERT INTO conversation_turn_index_v2
      (session_id,turn_id,kind,first_position_key,last_position_key,prompt_stable_key,started_at_ms)
      VALUES (?,?,'human','position-1','z',?,1)`).run(sessionId, turnId, promptKey);
    db.recordUsageObservations([{
      source, source_record_id: sourceRecordId, revision: 1, source_revision: 1, event_kind: 'source_usage',
      observation_type: 'attempt', attempt_id: 'legacy-usage-startup-attempt', session_id: sessionId,
      origin_prompt_id: 'legacy-usage-startup-prompt', content_generation: 1, provider: 'anthropic', served_model: 'model-x',
      usage: { input_total: 2, output_total: 1 }, occurred_at: receivedAt, observed_at: receivedAt,
    }]);
    // The old lib/usage-turn-attribution chain is retired, so the fixture row is written
    // directly in the modern store shape that migrateUsageTurnAttributions must repair in place.
    telemetry.prepare(`INSERT INTO usage_turn_attributions
      (owner,source,source_record_id,attribution_revision,source_revision,session_id,target_session_id,invocation_id,invocation_generation,
       content_generation,state,turn_id,prompt_stable_key,proof_kind,proof_digest,decision_digest,conversation_epoch,algorithm_version,decided_at_ms)
      VALUES ('ctm',?,?,1,1,?,?,NULL,NULL,1,'resolved',?,?,'prompt_digest',?,'decision',?,1,1)`)
      .run(source, sourceRecordId, sessionId, sessionId, turnId, promptKey, 'a'.repeat(64), epoch);
    const observationId = telemetry.prepare('SELECT observation_id FROM usage_observations WHERE owner=? AND source=? AND source_record_id=?')
      .get('ctm', source, sourceRecordId).observation_id;
    const tariffSnapshotId = 'legacy-startup-tariff';
    const tariffPayload = JSON.stringify({ tariff_snapshot_id: tariffSnapshotId, provider: 'anthropic', served_model: 'model-x',
      route: 'default', currency: 'USD', billing_basis: 'list_estimate' });
    telemetry.prepare('INSERT INTO usage_tariff_snapshots(owner,id,payload_json,created_at) VALUES(?,?,?,?)')
      .run('ctm', tariffSnapshotId, tariffPayload, receivedAt);
    const pricePayload = JSON.stringify({ tariff_snapshot_id: tariffSnapshotId, currency: 'USD', view: 'original_estimate',
      known_estimate_decimal: '0.25', complete: true, components: [], missing_components: [], diagnostics: [], billing_basis: 'list_estimate' });
    telemetry.prepare(`INSERT INTO usage_price_evidence
      (owner,observation_id,attempt_id,view,tariff_snapshot_id,payload_json,created_at,canonical_call_id,currency,complete,known_estimate_decimal,evidence_schema_version)
      VALUES (?,?,?,'original_estimate',?,?,?,NULL,'USD',1,'0.25',2)`)
      .run('ctm', observationId, 'legacy-usage-startup-attempt', tariffSnapshotId, pricePayload, receivedAt);
    const proofBefore = telemetry.prepare(`SELECT ${legacyAttributionColumns.join(',')} FROM usage_turn_attributions
      WHERE owner='ctm' AND source=? AND source_record_id=?`).get(source, sourceRecordId);
    const priceBefore = telemetry.prepare(`SELECT tariff_snapshot_id,payload_json FROM usage_price_evidence
      WHERE owner='ctm' AND observation_id=? AND view='original_estimate'`).get(observationId);
    toLegacyAttributionShape(telemetry);
    const oldColumns = new Set(telemetry.prepare('PRAGMA table_info(usage_turn_attributions)').all().map((row) => row.name));
    assert.equal(oldColumns.has('target_session_id'), false);

    db.closeDb({ checkpointMode: 'TRUNCATE' });
    db = freshDbModule(dir);
    tempDb.restartClonedDb(db, dbPath); // Normal database owner startup must repair the old telemetry shape.
    const upgraded = db.getDomainDb('telemetry');
    let columns = new Set(upgraded.prepare('PRAGMA table_info(usage_turn_attributions)').all().map((row) => row.name));
    assert.equal(columns.has('target_session_id'), true);
    assert.equal(columns.has('invocation_id'), true);
    assert.equal(columns.has('invocation_generation'), true);
    const proofAfter = upgraded.prepare(`SELECT ${legacyAttributionColumns.join(',')},target_session_id,invocation_id,invocation_generation
      FROM usage_turn_attributions WHERE owner='ctm' AND source=? AND source_record_id=?`).get(source, sourceRecordId);
    assert.deepEqual(Object.fromEntries(legacyAttributionColumns.map((column) => [column, proofAfter[column]])), proofBefore);
    assert.equal(proofAfter.target_session_id, sessionId, 'legacy target defaults to its original physical source session');
    assert.equal(proofAfter.invocation_id, null);
    assert.equal(proofAfter.invocation_generation, null);
    assert.deepEqual(upgraded.prepare(`SELECT tariff_snapshot_id,payload_json FROM usage_price_evidence
      WHERE owner='ctm' AND observation_id=? AND view='original_estimate'`).get(observationId), priceBefore);

    const revisionAfterFirstStart = upgraded.prepare('SELECT revision FROM usage_owner_revisions WHERE owner=?').get('ctm')?.revision || 0;
    db.closeDb({ checkpointMode: 'TRUNCATE' });
    db = freshDbModule(dir);
    tempDb.restartClonedDb(db, dbPath); // Repeating owner startup must be idempotent.
    const repeated = db.getDomainDb('telemetry');
    columns = new Set(repeated.prepare('PRAGMA table_info(usage_turn_attributions)').all().map((row) => row.name));
    assert.equal(columns.has('target_session_id'), true);
    assert.deepEqual(repeated.prepare(`SELECT ${legacyAttributionColumns.join(',')},target_session_id,invocation_id,invocation_generation
      FROM usage_turn_attributions WHERE owner='ctm' AND source=? AND source_record_id=?`).get(source, sourceRecordId), proofAfter);
    assert.deepEqual(repeated.prepare(`SELECT tariff_snapshot_id,payload_json FROM usage_price_evidence
      WHERE owner='ctm' AND observation_id=? AND view='original_estimate'`).get(observationId), priceBefore);
    assert.equal(repeated.prepare('SELECT revision FROM usage_owner_revisions WHERE owner=?').get('ctm')?.revision || 0, revisionAfterFirstStart);

    // Keep the pre-existing ahead-of-code guard ahead of the new post-ladder ensure.
    toLegacyAttributionShape(repeated);
    const targetVersion = db._getMigrationLadderInfo().targetVersion;
    db.getDb().prepare("UPDATE settings SET value=? WHERE key='schema_version'").run(String(targetVersion + 1));
    db.closeDb({ checkpointMode: 'TRUNCATE' });
    db = freshDbModule(dir);
    assert.throws(() => tempDb.restartClonedDb(db, dbPath), (error) => error.code === 'BRAIN_SCHEMA_AHEAD');
    const afterGuard = new Database(telemetryPath, { readonly: true });
    try {
      const guardColumns = new Set(afterGuard.prepare('PRAGMA table_info(usage_turn_attributions)').all().map((row) => row.name));
      assert.equal(guardColumns.has('target_session_id'), false, 'the post-ladder ensure does not bypass the ahead-of-code guard');
    } finally { afterGuard.close(); }
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = priorDataDir;
    if (priorSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = priorSplit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
