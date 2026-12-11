'use strict';

// Conversation-source-registry hazard burn-down.
//
// `ensured.add(db)` used to sit inside `if (hasCanonicalRows)` — on a DB without
//   session_message_rows the marker was never set, so the entire ensureConversationKernelTables
//   body re-ran on every call.
// `_addColumn(db, 'ctm_sessions', ...)` used the raw base handle — post-domain-flip the
//   real ctm_sessions lives elsewhere and the ALTER silently never lands.
// 5 session_message_rows indexes used to be declared in both the registry and
//   lib/schema-indexes.js; single-sourced to schema-indexes.js here.
// The artifact-provenance PK rebuild used to be an unversioned, non-transactional
//   RENAME->CREATE->INSERT->DROP; now a keyed one-shot guarded by a
//   conversation_migration_state marker row, wrapped in one transaction.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  ensureConversationKernelTables,
} = require('../lib/conversation-source-registry');

function tempFile(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, 'registry-hazards.db') };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function execCounter(db) {
  let count = 0;
  const original = db.exec.bind(db);
  db.exec = (...args) => { count += 1; return original(...args); };
  return { restore: () => { db.exec = original; }, get: () => count };
}

// --- Durable marker regardless of session_message_rows presence --------------------

test('marker is set even without session_message_rows, so a second call executes zero DDL', () => {
  const { dir, dbPath } = tempFile('ctm-s16-marker-');
  try {
    const db = new Database(dbPath);
    try {
      assert.equal(
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get(),
        false,
        'fixture must not have session_message_rows',
      );

      ensureConversationKernelTables(db);
      assert.ok(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_sources'").get(),
        'first call must have run the DDL',
      );

      const counter = execCounter(db);
      try {
        ensureConversationKernelTables(db);
      } finally {
        counter.restore();
      }
      assert.equal(counter.get(), 0, 'second call on the same handle must run zero exec() statements');
    } finally {
      db.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('(control): with session_message_rows present, marker also sticks after one call', () => {
  const { dir, dbPath } = tempFile('ctm-s16-control-');
  try {
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE session_message_rows (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ctm_session_id TEXT NOT NULL,
          message_index INTEGER NOT NULL,
          role TEXT NOT NULL DEFAULT '',
          text TEXT NOT NULL DEFAULT '',
          timestamp TEXT NOT NULL DEFAULT '',
          meta TEXT,
          source_id TEXT NOT NULL DEFAULT '',
          source_provider TEXT NOT NULL DEFAULT '',
          source_seq INTEGER NOT NULL DEFAULT 0,
          message_uuid TEXT NOT NULL DEFAULT '',
          event_hash TEXT NOT NULL DEFAULT ''
        );
      `);
      ensureConversationKernelTables(db);
      const counter = execCounter(db);
      try {
        ensureConversationKernelTables(db);
      } finally {
        counter.restore();
      }
      assert.equal(counter.get(), 0);
    } finally {
      db.close();
    }
  } finally {
    cleanup(dir);
  }
});

// --- Routed handle for ctm_sessions post-flip -------------------------------------

test('post-flip fixture — content_generation column lands on the CORE handle, not base', () => {
  const { dir, dbPath: basePath } = tempFile('ctm-s17-base-');
  const coreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-s17-core-'));
  const corePath = path.join(coreDir, 'core.db');
  try {
    const baseDb = new Database(basePath);
    const coreDb = new Database(corePath);
    try {
      // Simulate the post-flip shape: base only holds the retired shadow, core holds the live table.
      baseDb.exec(`CREATE TABLE _retired_split__ctm_sessions (id TEXT PRIMARY KEY);`);
      coreDb.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);`);

      const resolveTableDb = (handle, table) => (table === 'ctm_sessions' ? coreDb : handle);

      ensureConversationKernelTables(baseDb, { resolveTableDb });

      const coreCols = coreDb.prepare('PRAGMA table_info(ctm_sessions)').all().map((c) => c.name);
      assert.ok(coreCols.includes('content_generation'), 'column must land on the core handle');

      const baseCols = baseDb.prepare('PRAGMA table_info(_retired_split__ctm_sessions)').all().map((c) => c.name);
      assert.ok(!baseCols.includes('content_generation'), 'the retired base shadow must be untouched');
    } finally {
      baseDb.close();
      coreDb.close();
    }
  } finally {
    cleanup(dir);
    cleanup(coreDir);
  }
});

test('(control): identity default (no resolveTableDb) still lands the column pre-flip', () => {
  const { dir, dbPath } = tempFile('ctm-s17-identity-');
  try {
    const db = new Database(dbPath);
    try {
      db.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);`);
      ensureConversationKernelTables(db);
      const cols = db.prepare('PRAGMA table_info(ctm_sessions)').all().map((c) => c.name);
      assert.ok(cols.includes('content_generation'));
    } finally {
      db.close();
    }
  } finally {
    cleanup(dir);
  }
});

// --- Late table / routed owner creation after the base kernel memo ----------------

function assertContentGenerationColumn(db) {
  const column = db.prepare('PRAGMA table_info(ctm_sessions)').all()
    .find((row) => row.name === 'content_generation');
  assert.ok(column, 'the actual live table must gain content_generation');
  assert.equal(column.type, 'INTEGER');
  assert.equal(column.notnull, 1);
  assert.equal(column.dflt_value, '1');
}

function assertEnsureExecCounts(handles, run, expected) {
  const counters = handles.map(execCounter);
  try {
    run();
    assert.deepEqual(counters.map((counter) => counter.get()), expected);
  } finally {
    for (const counter of counters) counter.restore();
  }
}

test('late CORE creation is ensured independently of the memoized base kernel', () => {
  const { dir, dbPath } = tempFile('ctm-s17-late-core-');
  const base = new Database(dbPath);
  const core = new Database(path.join(dir, 'core.db'));
  try {
    ensureConversationKernelTables(base);
    base.exec('CREATE TABLE _retired_split__ctm_sessions (id TEXT PRIMARY KEY)');
    core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    const options = { resolveTableDb: (handle, table) => table === 'ctm_sessions' ? core : handle };
    assertEnsureExecCounts([base, core], () => ensureConversationKernelTables(base, options), [0, 1]);
    assertContentGenerationColumn(core);
    assert.deepEqual(base.prepare('PRAGMA table_info(_retired_split__ctm_sessions)').all()
      .map((row) => row.name), ['id'], 'retired base shadow is untouched');
    assertEnsureExecCounts([base, core], () => ensureConversationKernelTables(base, options), [0, 0]);
  } finally {
    try { core.close(); } finally { base.close(); cleanup(dir); }
  }
});

test('late local table creation gains the column through the identity default', () => {
  const { dir, dbPath } = tempFile('ctm-s17-late-local-');
  const base = new Database(dbPath);
  try {
    ensureConversationKernelTables(base);
    base.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    assertEnsureExecCounts([base], () => ensureConversationKernelTables(base), [1]);
    assertContentGenerationColumn(base);
    assertEnsureExecCounts([base], () => ensureConversationKernelTables(base), [0]);
  } finally {
    try { base.close(); } finally { cleanup(dir); }
  }
});

test('missing routed table is checked again after creation on the same CORE handle', () => {
  const { dir, dbPath } = tempFile('ctm-s17-late-table-');
  const base = new Database(dbPath);
  const core = new Database(path.join(dir, 'core.db'));
  try {
    const options = { resolveTableDb: (handle, table) => table === 'ctm_sessions' ? core : handle };
    ensureConversationKernelTables(base, options);
    core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    assertEnsureExecCounts([base, core], () => ensureConversationKernelTables(base, options), [0, 1]);
    assertContentGenerationColumn(core);
    assertEnsureExecCounts([base, core], () => ensureConversationKernelTables(base, options), [0, 0]);
  } finally {
    try { core.close(); } finally { base.close(); cleanup(dir); }
  }
});

test('a changed physical CORE owner is ensured without changing the old generation', () => {
  const { dir, dbPath } = tempFile('ctm-s17-owner-change-');
  const base = new Database(dbPath);
  const core1 = new Database(path.join(dir, 'core1.db'));
  const core2 = new Database(path.join(dir, 'core2.db'));
  try {
    core1.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    let owner = core1;
    const options = { resolveTableDb: (handle, table) => table === 'ctm_sessions' ? owner : handle };
    ensureConversationKernelTables(base, options);
    assertContentGenerationColumn(core1);
    core1.prepare('INSERT INTO ctm_sessions (id,content_generation) VALUES (?,?)').run('old-owner', 7);
    owner = core2;
    ensureConversationKernelTables(base, options);
    core2.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    assertEnsureExecCounts([base, core1, core2],
      () => ensureConversationKernelTables(base, options), [0, 0, 1]);
    assertContentGenerationColumn(core2);
    assert.equal(core1.prepare('SELECT content_generation FROM ctm_sessions WHERE id=?')
      .get('old-owner').content_generation, 7);
    assertEnsureExecCounts([base, core1, core2],
      () => ensureConversationKernelTables(base, options), [0, 0, 0]);
    owner = core1;
    assertEnsureExecCounts([base, core1, core2],
      () => ensureConversationKernelTables(base, options), [0, 0, 0]);
  } finally {
    try { core2.close(); } finally {
      try { core1.close(); } finally { base.close(); cleanup(dir); }
    }
  }
});

test('canonical bootstrap and same-file reopen keep the routed column for sync writes', () => {
  const { dir } = tempFile('ctm-s17-bootstrap-');
  const envKeys = ['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT'];
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  let db;
  try {
    const cloneDir = path.join(dir, 'clone');
    fs.mkdirSync(cloneDir);
    process.env.CTM_DATA_DIR = cloneDir;
    process.env.CTM_INSTANCE_ID = 'ctm-s17-bootstrap-local';
    process.env.CTM_TEST_TEMPLATE_ROOT = path.join(dir, 'template');
    db = require('../db');
    const { cloneDb } = require('../tests/helpers/temp-db');
    cloneDb(cloneDir, { dbModule: db });
    const assertOwnedDomains = () => {
      for (const domain of ['firehose', 'core', 'telemetry']) {
        for (const entry of db.getDomainDb(domain).prepare('PRAGMA database_list').all()) {
          if (entry.file) assert.ok(fs.realpathSync(entry.file)
            .startsWith(`${fs.realpathSync(dir)}${path.sep}`));
        }
      }
    };
    assertOwnedDomains();
    assertContentGenerationColumn(db.dbFor('ctm_sessions'));
    const basePath = db.getDbPath();
    db.closeDb({ checkpointMode: 'TRUNCATE' });
    db.connectDb(basePath);
    assertOwnedDomains();
    assertContentGenerationColumn(db.dbFor('ctm_sessions'));
    db.upsertSession('ctm-s17-bootstrap-session', {
      provider: 'memda', title: 'Bootstrap generation replica',
    });
    assert.equal(db.dbFor('conversation_content_generations').prepare(
      'SELECT content_generation FROM conversation_content_generations WHERE ctm_session_id=?',
    ).get('ctm-s17-bootstrap-session'), undefined);
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => {
      errors.push(args.map(String).join(' '));
      Reflect.apply(originalError, console, args);
    };
    let result;
    try {
      result = db.applySyncEntries({ sourceInstanceId: 'ctm-s17-bootstrap-peer', entries: [{
        seq: 1, operationId: 'ctm-s17-bootstrap-sync-1', entityType: 'ctm_session',
        entityId: 'ctm-s17-bootstrap-session', op: 'upsert', contentGeneration: 1,
        payload: { sessionId: 'ctm-s17-bootstrap-session', contentGeneration: 1,
          task: { label: 'Bootstrap generation replica', status: 'parked' } },
        originInstanceId: 'ctm-s17-bootstrap-peer', currentOwnerInstanceId: 'ctm-s17-bootstrap-peer',
      }] });
    } finally {
      console.error = originalError;
    }
    assert.equal(result.ok, true);
    assert.equal(result.applied, 1);
    assert.equal(db.dbFor('conversation_content_generations').prepare(
      'SELECT content_generation FROM conversation_content_generations WHERE ctm_session_id=?',
    ).get('ctm-s17-bootstrap-session').content_generation, 1);
    assert.equal(db.dbFor('startup_tasks').prepare(
      'SELECT content_generation FROM startup_tasks WHERE ctm_session_id=?',
    ).get('ctm-s17-bootstrap-session').content_generation, 1);
    assert.equal(db.dbFor('ctm_sessions').prepare(
      'SELECT content_generation FROM ctm_sessions WHERE id=?',
    ).get('ctm-s17-bootstrap-session').content_generation, 1);
    assert.deepEqual(errors.filter((error) => /content-generation:ctm_sessions|no such column: content_generation/.test(error)),
      [], 'the actual sync operation must emit no missing-column diagnostic');
  } finally {
    try {
      if (db) db.closeDb({ checkpointMode: 'TRUNCATE' });
    } finally {
      try {
        for (const key of envKeys) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      } finally { cleanup(dir); }
    }
  }
});

// --- single-sourced indexes -------------------------------------------------------

test('registry source no longer declares its own copies of the 5 shared indexes', () => {
  const src = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'conversation-source-registry.js')));
  for (const name of [
    'idx_session_message_rows_source_event',
    'idx_session_message_rows_order_key',
    'idx_session_message_rows_order_v2',
    'idx_session_message_rows_source_position',
    'idx_session_message_rows_chrono',
  ]) {
    assert.ok(
      !src.includes(`CREATE UNIQUE INDEX IF NOT EXISTS ${name}`)
        && !src.includes(`CREATE INDEX IF NOT EXISTS ${name}`),
      `registry must not declare ${name} — single-sourced in lib/schema-indexes.js`,
    );
  }
});

// A former test here asserted that schema-indexes.js declares the 5
// session_message_rows indexes. The table was retired (v23) and the declarations were
// dropped, so that assertion pinned retired data; the registry-side test above
// still guards the single-source rule.

// --- Keyed one-shot artifact-provenance PK rebuild --------------------------------

function legacyProvenanceFixture(db) {
  db.exec(`
    CREATE TABLE conversation_artifact_provenance (
      artifact_store TEXT NOT NULL,
      artifact_type TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      ctm_session_id TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL DEFAULT '',
      origin_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (artifact_store, artifact_type, artifact_id)
    );
  `);
  db.prepare(`
    INSERT INTO conversation_artifact_provenance
      (artifact_store, artifact_type, artifact_id, ctm_session_id, origin_turn_id,
       origin_attempt_id, source_message_id, content_generation)
    VALUES ('screenshots', 'image', 'artifact-1', 'ctm-1', 'turn-1', 'attempt-1', 'msg-1', 1)
  `).run();
}

test('3-col PK fixture rebuilds once, preserves rows, writes the marker; second call is a no-op', () => {
  const { dir, dbPath } = tempFile('ctm-s19-rebuild-');
  try {
    const dbA = new Database(dbPath);
    try {
      legacyProvenanceFixture(dbA);
      ensureConversationKernelTables(dbA);

      const pk = dbA.prepare('PRAGMA table_info(conversation_artifact_provenance)').all()
        .filter((r) => Number(r.pk) > 0);
      assert.equal(pk.length, 7, 'PK arity must be rebuilt to 7');

      const row = dbA.prepare(
        'SELECT ctm_session_id, origin_turn_id, source_message_id FROM conversation_artifact_provenance',
      ).get();
      assert.deepEqual(row, {
        ctm_session_id: 'ctm-1', origin_turn_id: 'turn-1', source_message_id: 'msg-1',
      });

      const marker = dbA.prepare(
        "SELECT phase FROM conversation_migration_state WHERE provider='artifact-provenance-pk-v2'",
      ).get();
      assert.equal(marker?.phase, 'complete');

      assert.equal(
        !!dbA.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_artifact_provenance_v1'").get(),
        false,
        'no stranded _v1 shadow table',
      );
    } finally {
      dbA.close();
    }

    // Fresh JS handle onto the same physical file: the outer ensured-WeakSet marker does
    // NOT carry over (new object), so the whole ensureConversationKernelTables body re-runs —
    // proving the OWN marker (a DB row, not a WeakSet entry) is what stops the rebuild DDL.
    const dbB = new Database(dbPath);
    try {
      // The outer DDL block's idempotent CREATE TABLE IF NOT EXISTS statements still run once
      // (a single exec() call with the whole block), but the destructive provenance rebuild
      // itself (RENAME->CREATE->INSERT->DROP) must NOT re-run — that's what the own marker
      // row (not the WeakSet) is responsible for stopping.
      const originalExec = dbB.exec.bind(dbB);
      let sawRename = false;
      dbB.exec = (sql, ...args) => {
        if (/RENAME TO conversation_artifact_provenance_v1/.test(String(sql))) sawRename = true;
        return originalExec(sql, ...args);
      };
      try {
        ensureConversationKernelTables(dbB);
      } finally {
        dbB.exec = originalExec;
      }
      assert.equal(sawRename, false, 'second physical pass must not re-run the destructive rebuild');
      const pk = dbB.prepare('PRAGMA table_info(conversation_artifact_provenance)').all()
        .filter((r) => Number(r.pk) > 0);
      assert.equal(pk.length, 7, 'PK arity stays rebuilt');
    } finally {
      dbB.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('a throw injected between RENAME and DROP rolls the whole rebuild back atomically', () => {
  const { dir, dbPath } = tempFile('ctm-s19-rollback-');
  try {
    const db = new Database(dbPath);
    try {
      legacyProvenanceFixture(db);

      const originalExec = db.exec.bind(db);
      let sawDrop = false;
      db.exec = (sql, ...args) => {
        if (/DROP TABLE conversation_artifact_provenance_v1/.test(String(sql))) {
          sawDrop = true;
          throw new Error('injected failure between RENAME and DROP');
        }
        return originalExec(sql, ...args);
      };
      try {
        assert.throws(() => ensureConversationKernelTables(db), /injected failure/);
      } finally {
        db.exec = originalExec;
      }
      assert.ok(sawDrop, 'the injected throw site must actually have been reached');

      // Rolled back: original 3-col table intact, no marker written, no stranded _v1.
      const pk = db.prepare('PRAGMA table_info(conversation_artifact_provenance)').all()
        .filter((r) => Number(r.pk) > 0);
      assert.equal(pk.length, 3, 'rollback must restore the original 3-col PK table');
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM conversation_artifact_provenance').get().n,
        1,
        'the original row must still be present',
      );
      assert.equal(
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_artifact_provenance_v1'").get(),
        false,
        'no stranded _v1 shadow table after rollback',
      );
      const hasMigrationTable = !!db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_migration_state'",
      ).get();
      if (hasMigrationTable) {
        const marker = db.prepare(
          "SELECT 1 FROM conversation_migration_state WHERE provider='artifact-provenance-pk-v2'",
        ).get();
        assert.ok(!marker, 'marker must not be written on a rolled-back rebuild');
      }
    } finally {
      db.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('PK already 7 but the marker row is gone (simulated pre-v14/marker-loss) — writes the marker, does not rebuild', () => {
  const { dir, dbPath } = tempFile('ctm-s19-arity7-remark-');
  try {
    const dbA = new Database(dbPath);
    try {
      legacyProvenanceFixture(dbA);
      ensureConversationKernelTables(dbA); // rebuilds 3-col -> 7-col, writes the marker
    } finally {
      dbA.close();
    }

    const dbB = new Database(dbPath);
    try {
      // Simulate a DB that reaches this function with PK arity already 7 but no marker row yet
      // (e.g. conversation_migration_state came back empty/pre-v14) — the fixture's own
      // CREATE TABLE IF NOT EXISTS conversation_migration_state will re-create it (still empty)
      // since we drop it here first.
      dbB.exec('DROP TABLE conversation_migration_state;');

      const originalExec = dbB.exec.bind(dbB);
      let sawRename = false;
      dbB.exec = (sql, ...args) => {
        if (/RENAME TO conversation_artifact_provenance_v1/.test(String(sql))) sawRename = true;
        return originalExec(sql, ...args);
      };
      try {
        ensureConversationKernelTables(dbB);
      } finally {
        dbB.exec = originalExec;
      }
      assert.equal(sawRename, false, 'arity already 7 — must not re-run the destructive rebuild');

      const marker = dbB.prepare(
        "SELECT phase FROM conversation_migration_state WHERE provider='artifact-provenance-pk-v2'",
      ).get();
      assert.equal(marker?.phase, 'complete', 'marker must be (re)written once arity is confirmed at 7');
    } finally {
      dbB.close();
    }
  } finally {
    cleanup(dir);
  }
});
