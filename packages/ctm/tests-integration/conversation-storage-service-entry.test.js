'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const {
  buildConversationStorageServiceLog,
  runConversationStorageServiceEntry,
  resolveAutomaticConversationMigrationOptions,
} = require('../bin/conversation-storage-service-entry-lib');
const {
  readAutomaticConversationMigrationStatus,
} = require('../bin/conversation-storage-auto-migration-lib');
const {
  databaseGenerations,
  inspectCompletedMarkerSpec,
} = require('../bin/conversation-storage-generation-evidence');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const {
  VERIFIED_BOOT_AUTHORITY_ENV,
  VERIFIED_BOOT_AUTHORITY_VALUE,
  CTM_RETIRED_HISTORY_TABLES,
  inspectionErrorClass,
  sanitizeInspectionViolations,
} = require('@memda/shared/conversation-storage-v2-contract');
const {
  requestProjectionReconcile,
  clearProjectionReconcile,
  verifyProjectionAndRequest,
} = require('../bin/conversation-storage-reconcile');
const migration = require('../../../tools/conversation-storage-v2-migration');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');

const {
  CONVERSATION_PROVENANCE_LADDER_VERSION,
} = require('../bin/conversation-storage-auto-migration-lib');

// db.js's schema initialization both creates the store and stamps the ladder
// version; these fixtures stand in for it, so they must stamp it too -- the
// migration service on the NEXT boot is gated on that stamp. The real settings
// table carries updated_at (setSchemaVersion writes it), and the ladder keeps
// growing past the provenance gate (v26, v27), so the fixture carries it too.
function stampLadderProvenanceVersionOn(db) {
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);');
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('schema_version', String(CONVERSATION_PROVENANCE_LADDER_VERSION));
}

function makeLegacyCtm(dbPath, ladderVersion = CONVERSATION_PROVENANCE_LADDER_VERSION) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  // db.js's ladder owns the provenance column, and this service runs BEFORE the
  // ladder does (bin/ctm-service-entry.js requires ../server only from its
  // startServer callback), so it is gated on the version the ladder stamps here.
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);');
  db.prepare("INSERT INTO settings (key,value) VALUES ('schema_version',?)").run(String(ladderVersion));
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,
      ctm_session_id TEXT,
      role TEXT,
      text TEXT,
      timestamp TEXT,
      meta TEXT,
      source_path TEXT,
      message_index INTEGER,
      message_uuid TEXT,
      order_key TEXT
    );
  `);
  db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    1, 'legacy', 'user', 'Keep this prompt', '2026-08-12T00:00:00Z', '{}',
    '/tmp/.cursor/session.jsonl', 0, 'message-1', '0001',
  );
  db.close();
}

test('service entry migrates an existing database before starting CTM', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-existing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');
  makeLegacyCtm(ctmPath);

  let started = false;
  const result = runConversationStorageServiceEntry({
    env: { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir },
    homedir: root,
    startServer() {
      const db = new Database(ctmPath, { readonly: true });
      try {
        assert.equal(db.prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='session_message_rows'",
        ).get().n, 0, 'S2 must be absent before server initialization');
        assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM conversation_text_items_v2
          WHERE session_id='legacy' AND kind='user_prompt' AND text='Keep this prompt'`).get().n, 1,
        'eligible legacy history must be preserved in v2 before S2 is dropped');
      } finally {
        db.close();
      }
      started = true;
    },
  });

  assert.equal(started, true);
  assert.equal(result.state, 'complete');
});

test('v42 schema init skips store creation and backfill when CTM identity authority is absent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-no-model-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data'); const ctmPath = path.join(dataDir, 'task-manager.db');
  makeLegacyCtm(ctmPath);
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };
  const result = runConversationStorageServiceEntry({ env, homedir: root, startServer() {
    const child = spawnSync(process.execPath, ['-e', `
      const db = require(${JSON.stringify(path.join(__dirname, '..', 'db.js'))});
      db.initDb(${JSON.stringify(ctmPath)}); db.closeDb({ checkpointMode: 'NONE' });
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
  } });
  assert.equal(result.state, 'complete');
  const inspect = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    const names = new Set(inspect.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    assert.equal(names.has('coding_session_model_state'), false, 'a store FK is not created without its ctm_sessions parent');
    assert.equal(names.has('agent_sessions'), false, 'migration does not recreate an absent legacy identity source');
    assert.equal(names.has('ctm_sessions'), false, 'migration does not recreate an absent CTM identity source');
  } finally { inspect.close(); }
});

test('v42 creates an empty store from ctm_sessions when agent_sessions is absent, without recreating that source', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);');
  db.prepare('INSERT INTO ctm_sessions VALUES (?)').run('kept-identity');
  let version = 0;
  require('../lib/migrations/v42-coding-session-model-state').migrateToV42({ getDb: () => db, setSchemaVersion: (next) => { version = next; } });
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
  assert.equal(version, 42);
  assert.equal(tables.has('coding_session_model_state'), true);
  assert.equal(tables.has('agent_sessions'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM coding_session_model_state').get().n, 0);
  db.close();
});

test('service entry marks a genuinely fresh first boot complete after schema initialization', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-fresh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');

  const result = runConversationStorageServiceEntry({
    env: { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir },
    homedir: root,
    startServer() {
      fs.mkdirSync(dataDir, { recursive: true });
      const db = new Database(ctmPath);
      ensureConversationStoreV2(db);
      stampLadderProvenanceVersionOn(db);
      db.close();
    },
  });

  assert.equal(result.state, 'complete');
  assert.equal(result.skipped, 'fresh_install');
  const status = readAutomaticConversationMigrationStatus({
    controlDir: path.join(dataDir, '.conversation-storage-v2'),
  });
  assert.equal(status.state, 'complete');
  assert.equal(status.phase, 'complete');

  const journalPath = path.join(dataDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json');
  const journalMtime = fs.statSync(journalPath).mtimeMs;
  const second = runConversationStorageServiceEntry({
    env: { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir },
    homedir: root,
    startServer() {},
  });
  assert.equal(second.skipped, 'already_complete');
  assert.equal(fs.statSync(journalPath).mtimeMs, journalMtime);
});

// Ordinary schema initialization
// legitimately writes to both databases seconds after the migration journal is read on the
// already_complete path -- the exact write that forced a re-migration on every restart.
// The already_complete path must re-stamp the journal's databaseGenerations
// after startServer() runs, so they describe the databases as schema init actually leaves
// them, not the value captured moments earlier during preflight.
test('an already_complete boot re-stamps databaseGenerations to match post-schema-init reality', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-rebind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };

  runConversationStorageServiceEntry({
    env,
    homedir: root,
    startServer() {
      fs.mkdirSync(dataDir, { recursive: true });
      const ctm = new Database(ctmPath);
      ensureConversationStoreV2(ctm);
      stampLadderProvenanceVersionOn(ctm);
      ctm.close();
    },
  });

  const controlDir = path.join(dataDir, '.conversation-storage-v2');
  const journalPath = path.join(controlDir, 'conversation-storage-v2-migration.json');

  const second = runConversationStorageServiceEntry({
    env,
    homedir: root,
    startServer() {
      // Ordinary schema initialization legitimately writes to the database seconds after
      // the migration journal was read on this already_complete boot -- the exact write
      // that forced a re-migration on every restart before this correction.
      const ctm = new Database(ctmPath);
      ctm.exec('CREATE TABLE boot_marker (id INTEGER PRIMARY KEY);');
      ctm.close();
    },
  });
  assert.equal(second.skipped, 'already_complete');

  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.deepEqual(journal.databaseGenerations, databaseGenerations([
    { id: 'ctm', path: ctmPath },
  ]));
});

test('verified service boot does not recreate retired retained-history FTS storage', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-retired-fts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');
  makeLegacyCtm(ctmPath);
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };

  const first = runConversationStorageServiceEntry({
    env,
    homedir: root,
    startServer() {
      assert.equal(env[VERIFIED_BOOT_AUTHORITY_ENV], VERIFIED_BOOT_AUTHORITY_VALUE);
      const child = spawnSync(process.execPath, ['-e', `
        const db = require(${JSON.stringify(path.resolve(__dirname, '..', 'db.js'))});
        db.initDb(${JSON.stringify(ctmPath)});
        db.closeDb({ checkpointMode: 'NONE' });
      `], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, ...env },
        encoding: 'utf8',
      });
      assert.equal(child.status, 0, child.stderr || child.stdout);
    },
  });
  assert.equal(first.state, 'complete');

  const inspect = new Database(ctmPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(inspect.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
      WHERE type='table' AND name='session_message_rows_fts'`).get().n, 0);
    assert.equal(inspect.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
      WHERE type='trigger' AND tbl_name='session_message_rows'
        AND instr(lower(COALESCE(sql,'')),'session_message_rows_fts')>0`).get().n, 0);
  } finally { inspect.close(); }

  const stableMtime = fs.statSync(ctmPath).mtimeMs;
  const second = runConversationStorageServiceEntry({
    env,
    homedir: root,
    startServer() {},
  });
  assert.equal(second.skipped, 'already_complete');
  assert.equal(fs.statSync(ctmPath).mtimeMs, stableMtime);
});

test('the legacy auto-migration opt-out cannot bypass a required npx upgrade', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-required-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    CTM_CONVERSATION_V2_AUTO_MIGRATION: '0',
    CTM_DATA_DIR: path.join(root, 'data'),
    MEMDA_DATA_DIR: path.join(root, 'data'),
    [VERIFIED_BOOT_AUTHORITY_ENV]: VERIFIED_BOOT_AUTHORITY_VALUE,
  };
  let started = false;
  const result = runConversationStorageServiceEntry({
    env,
    homedir: root,
    startServer() {
      started = true;
      assert.equal(env[VERIFIED_BOOT_AUTHORITY_ENV], VERIFIED_BOOT_AUTHORITY_VALUE);
    },
  });
  assert.equal(started, true);
  assert.equal(result.state, 'complete');
  assert.notEqual(result.skipped, 'disabled');
});

test('service entry never starts CTM when migration fails', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  makeLegacyCtm(path.join(dataDir, 'task-manager.db'));

  let started = false;
  assert.throws(() => runConversationStorageServiceEntry({
    env: { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir },
    homedir: root,
    migrationOptions: { faultAfterPhase: 'inventory' },
    startServer() { started = true; },
  }), /injected migration fault/);
  assert.equal(started, false);
});

// RESTART_PREFLIGHT_REASON_CODES filters out the
// codes the marker-inspection path actually produces, and projectionMismatch is dropped
// entirely. This drives the real service-entry log-building path with a stubbed migration
// result (the smallest seam -- the real inspector does not yet produce these codes) to
// prove the log now carries the reason code and the projection-mismatch counters honestly.
test('reason codes and projectionMismatch reach the service log honestly', (t) => {
  const autoMigrationLibPath = require.resolve('../bin/conversation-storage-auto-migration-lib');
  const serviceEntryLibPath = require.resolve('../bin/conversation-storage-service-entry-lib');
  delete require.cache[autoMigrationLibPath];
  delete require.cache[serviceEntryLibPath];
  const autoMigrationLib = require('../bin/conversation-storage-auto-migration-lib');
  const originalRun = autoMigrationLib.runAutomaticConversationMigration;
  const stubbedResult = {
    state: 'complete',
    phase: 'complete',
    active: false,
    skipped: null,
    migrationId: 'ac-0a-migration',
    databases: {},
    restartPreflight: {
      schemaVersion: 1,
      reason: 'completed_marker_invalid',
      plannedDatabaseIds: ['memda'],
      databases: {
        memda: {
          clean: false,
          reasonCodes: ['canonical_projection_mismatch'],
          violations: [],
          projectionMismatch: { missing: 1, changed: 2, staleCtmOrigin: 3 },
        },
      },
    },
  };
  autoMigrationLib.runAutomaticConversationMigration = () => stubbedResult;
  t.after(() => {
    autoMigrationLib.runAutomaticConversationMigration = originalRun;
    delete require.cache[autoMigrationLibPath];
    delete require.cache[serviceEntryLibPath];
  });
  const {
    runConversationStorageServiceEntry: freshEntry,
    buildConversationStorageServiceLog: freshBuildLog,
  } = require('../bin/conversation-storage-service-entry-lib');

  let started = false;
  const result = freshEntry({
    env: { CTM_DATA_DIR: '/does-not-matter', MEMDA_DATA_DIR: '/does-not-matter' },
    homedir: '/does-not-matter-home',
    startServer() { started = true; },
  });
  assert.equal(started, true);
  const log = freshBuildLog(result);
  assert.deepEqual(log.restartPreflight.databases.memda.reasonCodes, ['canonical_projection_mismatch']);
  assert.deepEqual(log.restartPreflight.databases.memda.projectionMismatch, { missing: 1, changed: 2, staleCtmOrigin: 3 });
});

// restartPreflight describes a migration a boot PLANNED and ran.
// An already_complete / generation_rebound boot only re-reads the journal, so re-emitting
// the recorded object printed a stale re-run plan for a boot that ran nothing -- the exact
// object that misled an earlier census. The log-building seam is the smallest one (the same
// shape above stubs).
test('a skipped boot carrying a stale restartPreflight produces a log without restartPreflight', () => {
  const staleRestartPreflight = {
    schemaVersion: 1,
    reason: 'completed_marker_invalid',
    plannedDatabaseIds: ['memda'],
    databases: {
      memda: { clean: false, reasonCodes: ['canonical_projection_mismatch'], violations: [] },
    },
  };
  const base = {
    state: 'complete',
    phase: 'complete',
    active: false,
    migrationId: 'r6-migration',
    databases: {},
    restartPreflight: staleRestartPreflight,
  };
  for (const skipped of ['already_complete', 'generation_rebound']) {
    const log = buildConversationStorageServiceLog({ ...base, skipped });
    assert.equal(log.skipped, skipped);
    assert.equal(Object.prototype.hasOwnProperty.call(log, 'restartPreflight'), false,
      `a ${skipped} boot ran no migration and must not re-emit restartPreflight`);
  }
  // A boot that RAN the migration (skipped == null) still reports it.
  const ran = buildConversationStorageServiceLog({ ...base, skipped: null });
  assert.equal(ran.restartPreflight.reason, 'completed_marker_invalid');
  assert.deepEqual(ran.restartPreflight.databases.memda.reasonCodes, ['canonical_projection_mismatch']);
});

// a completed marker unclean only
// for a reconcile-class reason (bin/conversation-storage-auto-migration-lib.js's RERUN_CLASS
// partition) must request a background reconcile instead of re-running the retirement
// pipeline, and must never discard the completed marker (no `previous = null`; migrationId
// and irreversibleAt unchanged). The real marker-inspection path does not yet produce a
// reconcile-class code (deleted the boot-path shadow that would have), so this drives
// the partition itself by patching inspectCompletedMarker -- the same smallest-seam
// technique above uses one layer up.
test('a reconcile-class-only mismatch requests a background reconcile, never a re-run', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-reconcile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');
  makeLegacyCtm(ctmPath);
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };

  const first = runConversationStorageServiceEntry({ env, homedir: root, startServer() {} });
  assert.equal(first.state, 'complete');
  assert.ok(first.irreversibleAt);

  const completedMarkerModulePath = require.resolve('../bin/conversation-storage-completed-marker');
  const autoMigrationLibPath2 = require.resolve('../bin/conversation-storage-auto-migration-lib');
  const serviceEntryLibPath2 = require.resolve('../bin/conversation-storage-service-entry-lib');
  delete require.cache[autoMigrationLibPath2];
  const completedMarker = require('../bin/conversation-storage-completed-marker');
  const originalInspect = completedMarker.inspectCompletedMarker;
  completedMarker.inspectCompletedMarker = ({ specs }) => ({
    clean: false,
    databases: Object.fromEntries(specs.map((spec) => [
      spec.id, { clean: false, reasonCodes: ['canonical_projection_mismatch'], violations: [] },
    ])),
  });
  delete require.cache[serviceEntryLibPath2];
  t.after(() => {
    completedMarker.inspectCompletedMarker = originalInspect;
    delete require.cache[completedMarkerModulePath];
    delete require.cache[autoMigrationLibPath2];
    delete require.cache[serviceEntryLibPath2];
  });
  const { runConversationStorageServiceEntry: freshEntry } = require('../bin/conversation-storage-service-entry-lib');

  let started = false;
  const second = freshEntry({ env, homedir: root, startServer() { started = true; } });
  assert.equal(started, true, 'boot must still serve HTTP on a reconcile-only mismatch');
  assert.equal(second.skipped, 'already_complete');
  assert.equal(second.migrationId, first.migrationId, 'a reconcile-only mismatch must never discard the completed marker');
  assert.equal(second.irreversibleAt, first.irreversibleAt);
  assert.equal(second.restartPreflight, null, 'must never plan a re-run for a reconcile-only mismatch');

  const journalPath = path.join(dataDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.equal(journal.pendingReconcile.reason, 'canonical_projection_mismatch');
  assert.equal(journal.pendingReconcile.attempts, 0);
  assert.equal(journal.migrationId, first.migrationId);
});

// the boot log must carry one honest phase-timing line for the migration entry
// point, written before startServer -- server.js's first line is
// `[storage] effective backends` (server.js:383), so anything printed after startServer is
// interleaved with server output and useless for attributing boot time.
test('exactly one phases-summary line is written before startServer is invoked', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-phases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');

  const order = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    if (String(chunk).startsWith('[conversation-storage-migration] phases total=')) order.push('phase-write');
    return originalWrite.call(process.stdout, chunk, ...rest);
  };
  t.after(() => { process.stdout.write = originalWrite; });

  runConversationStorageServiceEntry({
    env: { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir },
    homedir: root,
    startServer() {
      order.push('startServer');
      fs.mkdirSync(dataDir, { recursive: true });
      const db = new Database(path.join(dataDir, 'task-manager.db'));
      ensureConversationStoreV2(db);
      stampLadderProvenanceVersionOn(db);
      db.close();
    },
  });

  const phaseWriteCount = order.filter((entry) => entry === 'phase-write').length;
  assert.equal(phaseWriteCount, 1, `expected exactly one phases-summary write, got order:\n${order.join(',')}`);
  assert.deepEqual(order, ['phase-write', 'startServer'], 'the phases summary must precede startServer');
});

test('service entry log summary excludes paths, inventories, and recovery payloads', () => {
  const summary = buildConversationStorageServiceLog({
    state: 'complete',
    phase: 'complete',
    migrationId: 'migration-1',
    databases: {
      ctm: {
        path: '/private/user/task-manager.db',
        beforeBytes: 10,
        afterBytes: 7,
        accepted: 2,
        rejected: 1,
        ambiguous: 0,
        inventory: { secret_table: { exactBytes: 99 } },
        verification: { ok: true, canaries: ['PRIVATE_TOOL_OUTPUT'] },
      },
    },
    recoveryArtifacts: [{ path: '/private/recovery.jsonl', eventCount: 3, payload: 'PRIVATE_TOOL_OUTPUT' }],
    cleanupPending: [{ path: '/private/retired.db' }],
    restartPreflight: {
      schemaVersion: 9,
      reason: 'completed_marker_invalid',
      plannedDatabaseIds: ['ctm', 'unknown-private-db', 'ctm'],
      databases: {
        ctm: {
          clean: false,
          reasonCodes: ['prohibited_rows', 'prohibited_schema', 'PRIVATE_TOOL_OUTPUT', 'prohibited_rows'],
          violations: [
            { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 2 },
            { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 3 },
            { code: 'prohibited_rows', objectId: '/private/user/task-manager.db', count: 4 },
            { code: 'prohibited_columns', objectId: 'ctm_runtime_events.payload_json', count: 1e12 },
            { code: 'PRIVATE_TOOL_OUTPUT', objectId: 'conversation_projection_staging', count: 99 },
          ],
          path: '/private/user/task-manager.db',
        },
        'unknown-private-db': { clean: false, reasonCodes: ['prohibited_rows'] },
      },
      payload: 'PRIVATE_TOOL_OUTPUT',
    },
  });

  assert.deepEqual(summary, {
    state: 'complete',
    phase: 'complete',
    active: false,
    skipped: null,
    migrationId: 'migration-1',
    databases: {
      ctm: {
        beforeBytes: 10,
        afterBytes: 7,
        reclaimedBytes: 3,
        accepted: 2,
        rejected: 1,
        ambiguous: 0,
        verified: true,
      },
    },
    recoveryArtifactCount: 1,
    cleanupPendingCount: 1,
    restartPreflight: {
      schemaVersion: 1,
      reason: 'completed_marker_invalid',
      plannedDatabaseIds: ['ctm'],
      databases: {
        ctm: {
          clean: false,
          reasonCodes: ['prohibited_rows', 'prohibited_schema'],
          violations: [
            { code: 'prohibited_columns', objectId: 'ctm_runtime_events.payload_json', count: 1_000_000 },
            { code: 'prohibited_rows', objectId: 'conversation_projection_staging', count: 5 },
            { code: 'prohibited_rows', objectId: 'unknown_schema_object', count: 4 },
          ],
        },
      },
    },
  });
  const serialized = JSON.stringify(summary);
  assert.doesNotMatch(serialized, /private|inventory|canar|tool_output/i);
});

// the detector -- verifyProjectionAndRequest is the
// unit-testable body the worker's verifyMemdaProjection case calls with real paths. These
// tests build a real completed migration (via the same service entry above drives)
// and then, for the mismatch cases, diverge it exactly the way (tests-integration/conversation-storage-auto-migration.test.js) does: commit an extra CTM
// row, rebuild Memda's projection from it, then restore CTM to the pre-commit snapshot --
// CTM identity stays intact (no re-run is triggered) while Memda's projection still carries
// the now-stale CTM-origin row.
function _buildVerifiedFixture(root) {
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');
  makeLegacyCtm(ctmPath);
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };
  const first = runConversationStorageServiceEntry({ env, homedir: root, startServer() {} });
  assert.equal(first.state, 'complete');
  const options = resolveAutomaticConversationMigrationOptions(env, root);
  const journalPath = path.join(options.controlDir, 'conversation-storage-v2-migration.json');

  // The service entry only migrates CTM's own database in-place; Memda's projection is
  // ordinarily built by the running server on its next real boot, which this harness's
  // no-op startServer() never reaches. Build it here so the fixture starts as a genuinely
  // synced pair, the same baseline a real completed migration leaves behind.
  const ctmRead = new Database(options.ctmDbPath, { readonly: true, fileMustExist: true });
  const memda = new Database(options.memdaDbPath);
  try {
    migration.rebuildMemdaFromCtm(ctmRead, memda);
  } finally {
    ctmRead.close();
    memda.close();
  }
  return { options, journalPath, env, root, ctmPath };
}

// The stale Memda row this leaves behind is, by default, a DUPLICATE of content CTM still
// holds (same session + kind + text, new key): a real divergence the rebuild may prune because
// an equal-content row survives. With `uniqueContent` the stale row's content exists nowhere
// else, so the no-loss prune keeps it: never divergence, never deleted.
function _divergeFixtureProjection(fixture, { uniqueContent = false } = {}) {
  const { options, ctmPath } = fixture;
  const cleanCtmSnapshot = `${ctmPath}.clean-snapshot`;
  fs.copyFileSync(ctmPath, cleanCtmSnapshot);

  const ctm = new Database(ctmPath);
  const existing = ctm.prepare("SELECT session_id,text FROM conversation_text_items_v2 WHERE kind='user_prompt' ORDER BY stable_key LIMIT 1").get();
  assert.ok(existing, 'the verified fixture holds a CTM user prompt');
  const sessionId = uniqueContent ? 'verify-stale-session' : existing.session_id;
  const items = messagesToDurableItems([{
    role: 'user',
    // admission needs the ingest verdict; this fixture prompt is a human's.
    provenance: 'human',
    text: uniqueContent ? 'now-stale extra prompt' : existing.text,
    uuid: 'verify-stale-extra',
    timestamp: '2026-09-14T00:00:00Z',
  }], {
    provider: 'claude',
    canonicalSessionId: sessionId,
    sourceId: `claude:${sessionId}`,
  });
  commitConversationBatchV2(ctm, {
    items,
    cursor: {
      sourceId: 'claude:verify-stale-session',
      provider: 'claude',
      sourceFingerprint: 'verify-stale-b',
      byteOffset: 1,
      sourceSize: 1,
      parserVersion: 1,
    },
  });
  ctm.close();

  const ctmRead = new Database(ctmPath, { readonly: true });
  const memda = new Database(options.memdaDbPath);
  try {
    migration.rebuildMemdaFromCtm(ctmRead, memda);
  } finally {
    ctmRead.close();
    memda.close();
  }

  // Restore CTM over its own inode (identity-preserving) so the completed marker stays
  // "identity intact" -- the divergence lives only in Memda's now-stale projection row.
  fs.copyFileSync(cleanCtmSnapshot, ctmPath);
}

test('a diverged projection writes pendingReconcile with a non-zero staleCtmOrigin count; a clean pair writes nothing', (t) => {
  const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-clean-'));
  t.after(() => fs.rmSync(cleanRoot, { recursive: true, force: true }));
  const cleanFixture = _buildVerifiedFixture(cleanRoot);
  const cleanResult = verifyProjectionAndRequest({
    ctmDbPath: cleanFixture.options.ctmDbPath,
    memdaDbPath: cleanFixture.options.memdaDbPath,
    journalPath: cleanFixture.journalPath,
  });
  assert.equal(cleanResult.ok, true);
  const cleanJournal = JSON.parse(fs.readFileSync(cleanFixture.journalPath, 'utf8'));
  assert.equal(cleanJournal.pendingReconcile, undefined);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-mismatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = _buildVerifiedFixture(root);
  _divergeFixtureProjection(fixture);

  const result = verifyProjectionAndRequest({
    ctmDbPath: fixture.options.ctmDbPath,
    memdaDbPath: fixture.options.memdaDbPath,
    journalPath: fixture.journalPath,
  });
  assert.equal(result.ok, false);
  assert.equal(result.requested, true);
  const journal = JSON.parse(fs.readFileSync(fixture.journalPath, 'utf8'));
  assert.equal(journal.pendingReconcile.reason, 'canonical_projection_mismatch');
  assert.ok(journal.pendingReconcile.mismatch.staleCtmOrigin > 0,
    `expected a non-zero staleCtmOrigin count, got ${JSON.stringify(journal.pendingReconcile.mismatch)}`);
});

test('a restore that loses content held nowhere else preserves the Memda row; verify requests nothing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-preserved-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = _buildVerifiedFixture(root);
  _divergeFixtureProjection(fixture, { uniqueContent: true });

  const result = verifyProjectionAndRequest({
    ctmDbPath: fixture.options.ctmDbPath,
    memdaDbPath: fixture.options.memdaDbPath,
    journalPath: fixture.journalPath,
  });
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(fixture.journalPath, 'utf8')).pendingReconcile, undefined);

  const ctmDb = new Database(fixture.options.ctmDbPath, { readonly: true, fileMustExist: true });
  const memdaDb = new Database(fixture.options.memdaDbPath, { fileMustExist: true });
  try {
    const rebuilt = migration.rebuildMemdaFromCtm(ctmDb, memdaDb);
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.preservedCtmCount, 1);
    assert.equal(rebuilt.prunedCtmCount, 0);
    const kept = memdaDb.prepare("SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE session_id='verify-stale-session' AND text='now-stale extra prompt'").get();
    assert.equal(kept.n, 1);
    const shadow = migration.shadowCtmToMemda(ctmDb, memdaDb, { allowCtmLag: true });
    assert.equal(shadow.ok, true);
    assert.equal(shadow.preservedCtmCount, 1);
  } finally {
    ctmDb.close();
    memdaDb.close();
  }
});

test('shouldCancel returning true mid-shadow returns cancelled and writes nothing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = _buildVerifiedFixture(root);
  _divergeFixtureProjection(fixture);

  const result = verifyProjectionAndRequest({
    ctmDbPath: fixture.options.ctmDbPath,
    memdaDbPath: fixture.options.memdaDbPath,
    journalPath: fixture.journalPath,
    shouldCancel: () => true,
  });
  assert.deepEqual(result, { ok: false, cancelled: true });
  const journal = JSON.parse(fs.readFileSync(fixture.journalPath, 'utf8'));
  assert.equal(journal.pendingReconcile, undefined);
});

test('verify is a no-op when pendingReconcile is already set', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-already-pending-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = _buildVerifiedFixture(root);
  _divergeFixtureProjection(fixture);

  const seeded = requestProjectionReconcile(fixture.journalPath, {
    reason: 'canonical_projection_inspection_failed',
    mismatch: { missing: 0, changed: 0, staleCtmOrigin: 0 },
  });
  assert.equal(seeded.attempts, 0);

  const result = verifyProjectionAndRequest({
    ctmDbPath: fixture.options.ctmDbPath,
    memdaDbPath: fixture.options.memdaDbPath,
    journalPath: fixture.journalPath,
  });
  assert.deepEqual(result, { ok: true, skipped: true });

  const journal = JSON.parse(fs.readFileSync(fixture.journalPath, 'utf8'));
  assert.equal(journal.pendingReconcile.reason, 'canonical_projection_inspection_failed');
  assert.equal(journal.pendingReconcile.attempts, 0, 'the verifier must never reset or bump attempts');
});

// composing the detector with the redrive op on the same fixture -- the verifier
// requests a reconcile, then a rebuildMemdaProjection-shaped pass (rebuild + re-verify +
// clear, exactly what the worker's rebuildMemdaProjection case does) clears it.
test('verifyProjectionAndRequest requests, then a rebuild pass clears the same pendingReconcile', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-verify-then-rebuild-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = _buildVerifiedFixture(root);
  _divergeFixtureProjection(fixture);

  const requested = verifyProjectionAndRequest({
    ctmDbPath: fixture.options.ctmDbPath,
    memdaDbPath: fixture.options.memdaDbPath,
    journalPath: fixture.journalPath,
  });
  assert.equal(requested.requested, true);
  const pendingJournal = JSON.parse(fs.readFileSync(fixture.journalPath, 'utf8'));
  assert.equal(pendingJournal.pendingReconcile.reason, 'canonical_projection_mismatch');

  const ctmDb = new Database(fixture.options.ctmDbPath, { readonly: true, fileMustExist: true });
  const memdaDb = new Database(fixture.options.memdaDbPath, { fileMustExist: true });
  let rebuilt;
  let shadow;
  try {
    rebuilt = migration.rebuildMemdaFromCtm(ctmDb, memdaDb);
    shadow = migration.shadowCtmToMemda(ctmDb, memdaDb, { allowCtmLag: true });
  } finally {
    ctmDb.close();
    memdaDb.close();
  }
  assert.equal(rebuilt.ok, true);
  assert.equal(shadow.ok, true);
  clearProjectionReconcile(fixture.journalPath);

  const clearedJournal = JSON.parse(fs.readFileSync(fixture.journalPath, 'utf8'));
  assert.equal(clearedJournal.pendingReconcile, null);
});

// committed version of the fixture probe. found that db.js's
// unconditional ensureTableSchema('session_message_exclusions', ...) calls (db.js:5639
// and :5696, both now removed) recreated the table on the SECOND real schema init after
// v23 dropped it, and the next marker inspection then reported prohibited_schema and
// re-ran the whole migration. This asserts the two-boot cycle that reproduced that bug
// now stays clean: no CTM_RETIRED_HISTORY_TABLES entry is ever recreated by a real db.js
// schema init, and a third entry call reports already_complete, never prohibited_schema.
test('a second real schema init never resurrects a retired table, so a third entry stays already_complete', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-no-resurrection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const ctmPath = path.join(dataDir, 'task-manager.db');
  makeLegacyCtm(ctmPath);
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };
  const dbJsPath = path.join(__dirname, '..', 'db.js');

  function runRealCtmSchemaInit() {
    const child = spawnSync(process.execPath, ['-e', `
      const db = require(${JSON.stringify(dbJsPath)});
      db.initDb(${JSON.stringify(ctmPath)});
      db.closeDb({ checkpointMode: 'NONE' });
    `], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    if (child.status !== 0) {
      throw new Error(`db.js init failed: ${child.stderr || child.stdout}`);
    }
  }

  // Boot 1: real service entry drives the migration to completion via a real db.js
  // schema init (the same startServer() shape the other tests in this file use).
  const first = runConversationStorageServiceEntry({ env, homedir: root, startServer: runRealCtmSchemaInit });
  assert.equal(first.state, 'complete');

  // Boot 2: an ORDINARY restart calls db.js's real schema init again, directly (no
  // migration entry point in between) -- exactly what boot 2 did.
  runRealCtmSchemaInit();
  const inspect = new Database(ctmPath, { readonly: true, fileMustExist: true });
  let retiredTablesPresent;
  try {
    retiredTablesPresent = CTM_RETIRED_HISTORY_TABLES.filter((table) => !!inspect.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    ).get(table));
  } finally {
    inspect.close();
  }
  assert.deepEqual(retiredTablesPresent, [], 'no retired table may be recreated by a second real schema init');

  // Boot 3: the next marker inspection must see the DB unchanged and stay already_complete
  // never prohibited_schema, which is what forced the full re-run caught.
  const third = runConversationStorageServiceEntry({ env, homedir: root, startServer() {} });
  assert.equal(third.skipped, 'already_complete');
});

// db.js's ensureTableSchema() writer-lane seam refuses any
// CTM_RETIRED_HISTORY_TABLES name (throwing under NODE_ENV==='test', matching every
// other test-env fail-loud convention in this file's db.js), while a non-retired,
// already-classified table name still executes its DDL. Runs db.js's real initDb() in a
// child process, both to get NODE_ENV set before the module is required (the check reads
// process.env at call time, so setting it in-process after require would also work, but a
// child process keeps this test from touching this process's db.js require-cache
// singleton, same as above) and to prove the refusal survives a real boot, not just
// a mocked one.
test('ensureTableSchema refuses a retired table under test env, but a non-retired table still executes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ensure-table-schema-e4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'task-manager.db');
  const dbJsPath = path.join(__dirname, '..', 'db.js');

  // Assertions run INSIDE the child process, on the handle db.js's own dbFor() resolves
  // ('runtime_tasks' is core-domain and may physically live in core.db, not the base
  // task-manager.db, once the domain split has flipped -- see db.js's dbFor() comment) --
  // reading it back through a separate, routing-naive connection would be checking the
  // wrong file.
  const child = spawnSync(process.execPath, ['-e', `
    process.env.NODE_ENV = 'test';
    const assert = require('node:assert/strict');
    const db = require(${JSON.stringify(dbJsPath)});
    db.initDb(${JSON.stringify(dbPath)});
    assert.throws(
      () => db.ensureTableSchema('session_message_rows', 'CREATE TABLE IF NOT EXISTS session_message_rows (id INTEGER)'),
      (error) => error.message === 'retired table DDL refused: session_message_rows',
    );
    // v23: the retired table has no domain classification any more (lib/db-domains.js),
    // so probe the base firehose handle, where the S2 store used to live.
    assert.equal(
      db.getDb().prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'",
      ).get(),
      undefined,
      'the refused DDL must never create the table',
    );
    db.ensureTableSchema('runtime_tasks', 'CREATE INDEX IF NOT EXISTS e4_probe_idx ON runtime_tasks(task_id)');
    assert.ok(
      db.dbFor('runtime_tasks').prepare(
        "SELECT 1 FROM sqlite_master WHERE type='index' AND name='e4_probe_idx'",
      ).get(),
      'a non-retired table name must still execute its DDL',
    );
    db.closeDb({ checkpointMode: 'NONE' });
  `], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test('service entry bootstraps raw legacy storage before the ladder reaches provenance version', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-ladder-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  // A database the ladder has not yet taken to the provenance shape -- exactly what
  // a /ctm-dev instance copied from the live primary looks like on its first boot.
  makeLegacyCtm(path.join(dataDir, 'task-manager.db'), CONVERSATION_PROVENANCE_LADDER_VERSION - 1);
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };
  let started = false;

  // Before the gate this threw `SQLITE_ERROR: no such column: t.provenance` out of
  // rebuildMemdaFromCtm and the boot died before startServer() was ever reached.
  const result = runConversationStorageServiceEntry({
    env, homedir: root, startServer() { started = true; },
  });

  assert.equal(result.state, 'complete');
  assert.equal(started, true, 'the server must still boot so db.js can run the ladder');
  assert.equal(env[VERIFIED_BOOT_AUTHORITY_ENV], 'verified',
    'a completed migration grants verified-boot authority');
  assert.equal(fs.existsSync(path.join(dataDir, '.conversation-storage-v2',
    'conversation-storage-v2-migration.json')), true);
});

test('rows in an unregistered conversation table fail the boot closed before any purge, backup, journal write or lock', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-unregistered-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = _buildVerifiedFixture(root);
  const options = resolveAutomaticConversationMigrationOptions(fixture.env, root);
  const db = new Database(fixture.ctmPath);
  try {
    db.exec(`CREATE TABLE conversation_zzz_v9 (id INTEGER PRIMARY KEY, v TEXT);
      INSERT INTO conversation_zzz_v9(v) VALUES ('x')`);
  } finally { db.close(); }
  const { runAutomaticConversationMigration, LOCK_FILE } = require('../bin/conversation-storage-auto-migration-lib');
  const before = fs.readFileSync(fixture.journalPath);
  const controlDir = path.dirname(fixture.journalPath);
  const backupDir = require('../bin/conversation-storage-rollback-retention')
    .resolveBackupDir({ controlDir, backupDir: options.backupDir });
  const listBackups = () => (fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [])
    .filter((name) => name.endsWith('.legacy-rollback.db')).sort();
  const backupsBefore = listBackups(); // the legitimate first migration's backup
  assert.throws(() => runAutomaticConversationMigration(options), (error) => {
    assert.equal(error.code, 'conversation_storage_unregistered_table');
    assert.deepEqual(error.tables, ['ctm.conversation_zzz_v9']);
    assert.match(error.message, /conversation_zzz_v9/);
    return true;
  });
  assert.ok(before.equals(fs.readFileSync(fixture.journalPath)), 'journal bytes must be untouched');
  assert.equal(fs.existsSync(path.join(controlDir, LOCK_FILE)), false, 'no lock file');
  assert.deepEqual(listBackups(), backupsBefore, 'no new rollback backup');
});

test('a purge verification failure names its sanitized violations', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-service-entry-purge-named-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  makeLegacyCtm(path.join(dataDir, 'task-manager.db'));
  const env = { CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir };
  const options = resolveAutomaticConversationMigrationOptions(env, root);
  const original = migration.verifyDatabase;
  migration.verifyDatabase = (db, opts) => {
    const real = original(db, opts);
    return { ...real, ok: false, violations: [{ code: 'prohibited_rows', objectId: 'permission_log', count: 2 }] };
  };
  t.after(() => { migration.verifyDatabase = original; });
  const { runAutomaticConversationMigration } = require('../bin/conversation-storage-auto-migration-lib');
  assert.throws(() => runAutomaticConversationMigration(options), (error) => {
    assert.equal(error.code, 'conversation_migration_purge_failed');
    assert.match(error.message, /"code":"prohibited_rows"/);
    return true;
  });
});

// An inspection that THROWS still plans a rerun
// (RERUN_CLASS is unchanged), but the boot log must name the error class rather
// than collapse to an empty violation list.
test('inspectionErrorClass names the driver/errno class of a thrown inspection error', () => {
  const cases = [
    [{ code: 'SQLITE_BUSY' }, 'SQLITE_BUSY'],
    [{ code: 'SQLITE_CORRUPT' }, 'SQLITE_CORRUPT'],
    [{ code: 'ENOENT' }, 'ENOENT'],
    [{ code: '/Users/example-x' }, 'unknown_error'],
    [new Error('x'), 'unknown_error'],
    [null, 'unknown_error'],
  ];
  for (const [error, expected] of cases) {
    assert.equal(inspectionErrorClass(error), expected,
      `inspectionErrorClass(${JSON.stringify(error)})`);
  }
  assert.equal(inspectionErrorClass(undefined), 'unknown_error');
  assert.equal(inspectionErrorClass({}), 'unknown_error');
  assert.equal(inspectionErrorClass({ code: 42 }), 'unknown_error');
});

test('sanitizeInspectionViolations keeps a named inspection_failed class and scrubs the rest', () => {
  assert.deepEqual(
    sanitizeInspectionViolations([{ code: 'inspection_failed', objectId: 'SQLITE_BUSY', count: 1 }]),
    [{ code: 'inspection_failed', objectId: 'SQLITE_BUSY', count: 1 }],
  );
  assert.deepEqual(
    sanitizeInspectionViolations([{ code: 'inspection_failed', objectId: 'ENOENT', count: 1 }]),
    [{ code: 'inspection_failed', objectId: 'ENOENT', count: 1 }],
  );
  assert.deepEqual(
    sanitizeInspectionViolations([{ code: 'inspection_failed', objectId: 'unknown_error', count: 1 }]),
    [{ code: 'inspection_failed', objectId: 'unknown_error', count: 1 }],
  );
  // A path-shaped objectId is NOT a schema object: it scrubs to unknown_error, never
  // unknown_schema_object (which is reserved for the schema-object codes).
  assert.deepEqual(
    sanitizeInspectionViolations([{ code: 'inspection_failed', objectId: '../etc', count: 1 }]),
    [{ code: 'inspection_failed', objectId: 'unknown_error', count: 1 }],
  );
  // Other codes behave exactly as before.
  assert.deepEqual(
    sanitizeInspectionViolations([{ code: 'prohibited_rows', objectId: '../etc', count: 1 }]),
    [{ code: 'prohibited_rows', objectId: 'unknown_schema_object', count: 1 }],
  );
});

// a REAL failure, no mocked throw -- a marker-inspection input whose DB file
// is not SQLite makes better-sqlite3 throw SQLITE_NOTADB, and the production
// inspection entry (inspectCompletedMarkerSpec, the inspectSpec seam
// inspectCompletedMarker uses) must report that class into the service log.
test('a non-SQLite marker DB reports its SQLITE_* class through the service log', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-inspection-failed-class-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'task-manager.db');
  fs.writeFileSync(dbPath, Buffer.alloc(4096, 0x41)); // 4 KiB of 'A', not a SQLite file

  const inspection = inspectCompletedMarkerSpec(
    { id: 'ctm', path: dbPath, kind: 'ctm' }, undefined, false,
  );
  assert.deepEqual(inspection.reasonCodes, ['inspection_failed']);
  assert.equal(inspection.clean, false);
  assert.equal(inspection.violations.length, 1);
  assert.equal(inspection.violations[0].code, 'inspection_failed');
  assert.equal(inspection.violations[0].count, 1);
  // better-sqlite3 names a non-SQLite file SQLITE_NOTADB; assert the shape, record observed.
  assert.match(inspection.violations[0].objectId, /^SQLITE_[A-Z_]+$/);

  const log = buildConversationStorageServiceLog({
    state: 'complete',
    phase: 'complete',
    active: false,
    skipped: null,
    migrationId: 'ac-3c-migration',
    databases: {},
    restartPreflight: {
      schemaVersion: 1,
      reason: 'completed_marker_invalid',
      plannedDatabaseIds: ['ctm'],
      databases: { ctm: inspection },
    },
  });
  assert.equal(log.restartPreflight.reason, 'completed_marker_invalid');
  assert.ok(log.restartPreflight.databases.ctm.reasonCodes.includes('inspection_failed'));
  assert.deepEqual(log.restartPreflight.databases.ctm.violations, [
    { code: 'inspection_failed', objectId: inspection.violations[0].objectId, count: 1 },
  ]);
});
