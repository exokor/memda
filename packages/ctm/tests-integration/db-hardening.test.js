'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');

const repoRoot = path.resolve(__dirname, '..');
// The dynamic-require burn-down: the two module paths below were
// variables (dbModulePath/sqliteDriverPath), invisible to the static require
// graph -- literal specifiers below resolve to the exact same files (repoRoot
// === packages/ctm/) with no behaviour change; require.resolve() keeps
// resolving to the identical absolute cache key either way.

let cleanupFns = [];

function mkDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-hardening-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadFreshDb(dataDir) {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  process.env.CTM_DATA_DIR = dataDir;
  return require('../db.js');
}

function quickCheck(dbPath) {
  const d = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = d.pragma('quick_check');
    return String(Object.values(rows[0] || {})[0] || '');
  } finally {
    d.close();
  }
}

function createLegacyScrollbackLog(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS scrollback_log (
      ctm_session_id TEXT NOT NULL,
      chunk_seq INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (ctm_session_id, chunk_seq)
    )
  `);
}

afterEach(() => {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  try { require('../lib/sqlite-driver.js').resetSqliteDriverForTests(); } catch {}
  delete process.env.CTM_DATA_DIR;
  delete process.env.CTM_SQLITE_AUTO_REPAIR;
  delete process.env.CTM_SQLITE_STARTUP_FULL_CHECK;
  for (const fn of cleanupFns.splice(0)) fn();
});

describe('CTM DB hardening', () => {
  it('uses a bounded schema quick_check during ordinary startup', () => {
    const dataDir = mkDataDir();
    const dbPath = path.join(dataDir, 'task-manager.db');

    const originalPragma = Database.prototype.pragma;
    const checks = [];
    Database.prototype.pragma = function trackedStartupCheck(source, ...args) {
      const statement = String(source || '');
      const checksStartupFile = this.name === dbPath && statement.startsWith('quick_check');
      if (checksStartupFile) checks.push(statement);
      if (this.name === dbPath && statement === 'quick_check') {
        throw new Error('ordinary startup invoked the unbounded full quick_check');
      }
      return originalPragma.call(this, source, ...args);
    };

    try {
      const db = loadFreshDb(dataDir);
      tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
      assert.deepEqual(checks, ['quick_check("sqlite_schema")']);
    } finally {
      Database.prototype.pragma = originalPragma;
    }
  });

  it('classifies native SQLite driver failures separately from corrupt databases', () => {
    const sqliteDriver = require('../lib/sqlite-driver.js');
    assert.equal(
      sqliteDriver.classifySqliteError(new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 147. This version requires NODE_MODULE_VERSION 141.')),
      'driver_native_load_error'
    );
    assert.equal(
      sqliteDriver.classifySqliteError(Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })),
      'sqlite_structural_corruption'
    );
    assert.equal(
      sqliteDriver.classifySqliteError(Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' })),
      'permission_or_path_error'
    );
  });

  it('attempts an automatic better-sqlite3 rebuild/upgrade path after a native ABI failure', () => {
    const dataDir = mkDataDir();
    process.env.CTM_DATA_DIR = dataDir;
    const sqliteDriver = require('../lib/sqlite-driver.js');
    sqliteDriver.resetSqliteDriverForTests();

    let requireCount = 0;
    let repairCount = 0;
    const nativeError = Object.assign(
      new Error('better_sqlite3.node was compiled using NODE_MODULE_VERSION 147; this Node requires NODE_MODULE_VERSION 141'),
      { code: 'ERR_DLOPEN_FAILED' }
    );
    class FakeDatabase {
      pragma(name) {
        assert.equal(name, 'quick_check');
        return [{ quick_check: 'ok' }];
      }
      close() {}
    }

    const driver = sqliteDriver.loadSqliteDriver({
      forceReload: true,
      source: 'test',
      requireFn() {
        requireCount += 1;
        if (requireCount === 1) throw nativeError;
        return FakeDatabase;
      },
      repairRunner() {
        repairCount += 1;
        return {
          ok: true,
          action: 'test npm rebuild better-sqlite3',
          attempts: [{ label: 'npm rebuild better-sqlite3', ok: true }],
        };
      },
    });

    assert.equal(driver, FakeDatabase);
    assert.equal(repairCount, 1);
    assert.equal(requireCount, 2);
    assert.equal(sqliteDriver.getSqliteDriverStatus().repaired, true);
  });

  it('does not quarantine the CTM DB when the SQLite native driver cannot load', () => {
    const dataDir = mkDataDir();
    const dbPath = path.join(dataDir, 'task-manager.db');
    const realDb = new Database(dbPath);
    realDb.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO t (value) VALUES ('safe');");
    realDb.close();

    const sqliteDriver = require('../lib/sqlite-driver.js');
    const originalEnsure = sqliteDriver.ensureSqliteDriverReady;
    const originalLoad = sqliteDriver.loadSqliteDriver;
    const nativeError = Object.assign(
      new Error('better-sqlite3 native ABI load failed: NODE_MODULE_VERSION mismatch'),
      { code: 'CTM_SQLITE_DRIVER_UNAVAILABLE', classification: 'driver_native_load_error' }
    );
    sqliteDriver.ensureSqliteDriverReady = () => { throw nativeError; };
    sqliteDriver.loadSqliteDriver = () => { throw nativeError; };

    try {
      const db = loadFreshDb(dataDir);
      // keep: asserts initDb refusal/permit
      assert.throws(() => db.initDb(dbPath), /NODE_MODULE_VERSION|driver|SQLite/i);
      const archived = fs.readdirSync(dataDir).filter(name => name.includes('corrupt'));
      assert.deepEqual(archived, [], 'driver failures must not archive user DB files');
      assert.equal(fs.existsSync(dbPath), true, 'original DB stays in place');
      assert.equal(quickCheck(dbPath), 'ok');
    } finally {
      sqliteDriver.ensureSqliteDriverReady = originalEnsure;
      sqliteDriver.loadSqliteDriver = originalLoad;
    }
  });

  it('creates backups through an async SQLite snapshot path and verifies the backup', async () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    db.setSetting('backup-test', 'ok');

    const backupPromise = db.createBackup('manual');
    assert.equal(typeof backupPromise?.then, 'function', 'createBackup should be async so callers can gate writers');
    const result = await backupPromise;
    assert.ok(result.backupPath, 'backup path returned');

    const rawPath = result.backupPath.endsWith('.gz')
      ? path.join(dataDir, 'backup-unzipped.db')
      : result.backupPath;
    if (result.backupPath.endsWith('.gz')) {
      fs.writeFileSync(rawPath, zlib.gunzipSync(fs.readFileSync(result.backupPath)));
    }
    assert.equal(quickCheck(rawPath), 'ok');
  });

  it('stores new CTM backups in the configured backup folder and restores it on restart', async () => {
    const dataDir = mkDataDir();
    const backupDir = path.join(dataDir, 'custom-backups');
    let db = loadFreshDb(dataDir);
    const dbPath = path.join(dataDir, 'task-manager.db');
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });

    const info = db.setBackupDir(backupDir, { persist: true });
    assert.equal(info.backup_dir, backupDir);
    assert.equal(db.getBackupDir(), backupDir);
    assert.equal(db.getBackupDirInfo().configured_backup_dir, backupDir);

    db.setSetting('backup-test', 'custom-dir');
    const result = await db.createBackup('custom-dir');
    assert.equal(path.dirname(result.backupPath), backupDir);
    assert.ok(fs.existsSync(result.backupPath), 'backup file created under configured folder');
    assert.ok(db.listBackups().some(b => b.path === result.backupPath), 'configured-folder backup appears in inventory');

    db.closeDb({ checkpointMode: 'NONE' });
    db = loadFreshDb(dataDir);
    tempDb.restartClonedDb(db, dbPath);
    assert.equal(db.getBackupDir(), backupDir);
    assert.equal(db.getBackupDirInfo().source, 'settings');
  });

  it('cleans recovered scrollback rows with non-integer chunk_seq and computes the next numeric sequence', () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const d = db.getDb();
    createLegacyScrollbackLog(d);
    d.prepare('INSERT INTO scrollback_log (ctm_session_id, chunk_seq, data) VALUES (?, ?, ?)').run('s1', 7, 'valid');
    d.prepare('INSERT INTO scrollback_log (ctm_session_id, chunk_seq, data) VALUES (?, ?, ?)').run('s1', 'bug1', 'recovered title row');

    assert.equal(typeof db.cleanupScrollbackChunkSeqIntegrity, 'function');
    assert.equal(typeof db.getNextScrollbackSeq, 'function');
    const result = db.cleanupScrollbackChunkSeqIntegrity();
    assert.equal(result.removed, 1);
    assert.equal(db.getNextScrollbackSeq('s1'), 8);
    assert.deepStrictEqual(d.prepare('SELECT chunk_seq, typeof(chunk_seq) as type FROM scrollback_log WHERE ctm_session_id = ?').all('s1'), [
      { chunk_seq: 7, type: 'integer' },
    ]);
  });

  it('clears unsafe Codex scrollback when the persisted identity is missing or mismatched', () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const d = db.getDb();
    createLegacyScrollbackLog(d);

    d.prepare('INSERT INTO scrollback_log (ctm_session_id, chunk_seq, data) VALUES (?, ?, ?)').run('codex-tab', 1, 'stale opencode terminal bytes');
    assert.equal(typeof db.prepareScrollbackForSession, 'function');

    const first = db.prepareScrollbackForSession('codex-tab', {
      agentType: 'codex',
      agentSessionId: '5e552d24-5e55-7740-8094-3570630a69cf',
      providerResumeId: '5e552d24-5e55-7740-8094-3570630a69cf',
      cwd: '/repo/codex-evaluation',
      cmd: '/opt/homebrew/bin/codex',
      args: ['resume', '5e552d24-5e55-7740-8094-3570630a69cf'],
    });
    assert.equal(first.cleared, true);
    assert.equal(first.restoreAllowed, false);
    assert.equal(first.reason, 'missing_identity');
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM scrollback_log WHERE ctm_session_id = ?').get('codex-tab').c, 0);

    db.appendScrollbackBatch('codex-tab', [{ seq: 1, data: 'valid current bytes' }]);
    const second = db.prepareScrollbackForSession('codex-tab', {
      agentType: 'codex',
      agentSessionId: '5e552d24-5e55-7740-8094-3570630a69cf',
      providerResumeId: '5e552d24-5e55-7740-8094-3570630a69cf',
      cwd: '/repo/codex-evaluation',
      cmd: '/opt/homebrew/bin/codex',
      args: ['resume', '5e552d24-5e55-7740-8094-3570630a69cf'],
    });
    assert.equal(second.cleared, false);
    assert.equal(second.restoreAllowed, true);
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM scrollback_log WHERE ctm_session_id = ?').get('codex-tab').c, 1);

    const third = db.prepareScrollbackForSession('codex-tab', {
      agentType: 'codex',
      agentSessionId: '5e5533dc-5e55-70d8-8db4-874d4dbe089b',
      providerResumeId: '5e5533dc-5e55-70d8-8db4-874d4dbe089b',
      cwd: '/repo/opencode',
      cmd: '/opt/homebrew/bin/codex',
      args: ['resume', '5e5533dc-5e55-70d8-8db4-874d4dbe089b'],
    });
    assert.equal(third.cleared, true);
    assert.equal(third.restoreAllowed, false);
    assert.equal(third.reason, 'identity_mismatch');
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM scrollback_log WHERE ctm_session_id = ?').get('codex-tab').c, 0);
  });

  it('can defer unsafe Codex scrollback cleanup for latency-sensitive restore attach', () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const d = db.getDb();
    createLegacyScrollbackLog(d);

    d.prepare('INSERT INTO scrollback_log (ctm_session_id, chunk_seq, data) VALUES (?, ?, ?)').run('codex-tab', 1, 'stale bytes');

    const result = db.prepareScrollbackForSession('codex-tab', {
      agentType: 'codex',
      agentSessionId: '5e552d24-5e55-7740-8094-3570630a69cf',
      providerResumeId: '5e552d24-5e55-7740-8094-3570630a69cf',
      cwd: '/repo/codex-evaluation',
      cmd: '/opt/homebrew/bin/codex',
      args: ['resume', '5e552d24-5e55-7740-8094-3570630a69cf'],
    }, { deferClear: true });

    assert.equal(result.clearDeferred, true);
    assert.equal(result.cleared, false);
    assert.equal(result.restoreAllowed, false);
    assert.equal(result.reason, 'missing_identity');
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM scrollback_log WHERE ctm_session_id = ?').get('codex-tab').c, 1);
    assert.equal(db.getScrollbackIdentity('codex-tab').agent_session_id, '5e552d24-5e55-7740-8094-3570630a69cf');
  });

  it('removes deprecated DB worker entrypoints after callers moved to the owner worker', () => {
    for (const file of [
      'harvest-worker.js',
      'conversation-import-worker.js',
      'session-integrity-worker.js',
      'scrollback-worker.js',
    ]) {
      assert.equal(fs.existsSync(path.join(repoRoot, 'workers', file)), false, `${file} must stay deleted`);
    }
  });

  it('runs manual CTM backups through the maintenance gate', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'api-prompts.js'), 'utf8');
    const match = source.match(/async function handleCreateBackup[\s\S]*?async function handleRestoreBackup/);
    assert.ok(match, 'handleCreateBackup block found');
    assert.match(match[0], /dbMaintenanceRunner/, 'manual backup should pause scheduler/workers before snapshotting');
  });

  it('canonicalizes Codex agent_session_id to the rollout filename and preserves resume id separately', () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });

    const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
    const rolloutFileId = '5e552c6d-5e55-75de-8241-c386b08366a5';
    const jsonlPath = path.join(dataDir, `rollout-2026-04-28T06-54-17-${rolloutFileId}.jsonl`);
    fs.writeFileSync(jsonlPath, '{}\n');

    db.upsertSession('ctm-codex-alias', {
      agentSessionId: resumeThreadId,
      provider: 'codex',
      cwd: dataDir,
      projectPath: dataDir,
      jsonlPath,
      fileSize: fs.statSync(jsonlPath).size,
    });

    const rows = db.dbFor('agent_sessions').prepare(`
      SELECT agent_session_id, ctm_session_id, provider_resume_id, jsonl_path
      FROM agent_sessions
      ORDER BY agent_session_id
    `).all();
    assert.deepStrictEqual(rows, [{
      agent_session_id: rolloutFileId,
      ctm_session_id: 'ctm-codex-alias',
      provider_resume_id: resumeThreadId,
      jsonl_path: jsonlPath,
    }]);
  });

  // -------------------------------------------------------------------------
  // The boot integrity
  // probe of the SPLIT files, and the retirement of the WAL-deleting open recovery.
  // -------------------------------------------------------------------------

  function integrityLogSink() {
    const sink = { logged: [], errors: [] };
    sink.log = (m) => sink.logged.push(String(m));
    sink.error = (m) => sink.errors.push(String(m));
    return sink;
  }

  // Stands in for server.js's _runCtmDbWorkerOp. The registry contract that puts this op on
  // the MAINTENANCE worker is asserted in tests/db-owner-op-registry.test.js and the
  // live two-thread routing in tests-integration/db-owner-maintenance-worker-isolation.test.js
  // here we exercise the real db.quickCheckDomainFile() body the worker calls.
  function directMaintenanceOp(db) {
    // the probe now also publishes its long-reader snapshot through this same dispatcher
    // (`setLongReaders`), exactly as server.js's `_runCtmDbWorkerOp` accepts any declared op. Handle
    // it here so the quick_check assertions below keep asserting the quick_check dispatch alone.
    return (op, payload) => {
      if (op === 'setLongReaders') return Promise.resolve({ count: (payload?.entries || []).length });
      assert.equal(op, 'quickCheckDomainFile');
      return db.quickCheckDomainFile(payload.domain);
    };
  }

  function integrityEventRows(db) {
    return db.dbFor('ctm_runtime_events').prepare(
      `SELECT event_type, provider, fidelity, source FROM ctm_runtime_events
         WHERE event_type = 'db_integrity_check' ORDER BY provider`
    ).all();
  }

  function dirFingerprint(dir) {
    return fs.readdirSync(dir).sort().join(',');
  }

  function sha256(file) {
    return require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }

  it('probes both split files on boot, logs result=ok, and records one db_integrity_check event per domain', async () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    assert.ok(fs.existsSync(path.join(dataDir, 'core.db')), 'fixture data dir must have the split flipped');
    assert.ok(fs.existsSync(path.join(dataDir, 'telemetry.db')), 'fixture data dir must have the split flipped');

    const sink = integrityLogSink();
    const results = await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: directMaintenanceOp(db),
      appendRuntimeEvent: (event) => db.appendRuntimeEvent(event),
      baseDbPath: db.getDbPath(),
      prevDbClose: 'clean',
      log: sink,
    });

    assert.equal(sink.errors.length, 0, `probe must log nothing at error level on a healthy pair: ${sink.errors.join(' | ')}`);
    // telemetry is probed FIRST, and each probed domain emits a `start` line carrying its
    // size-derived budget.
    assert.equal(sink.logged.length, 4);
    assert.match(sink.logged[0], /^\[db-integrity\] file=telemetry\.db start bytes=\d+ budgetMs=\d+$/);
    assert.match(sink.logged[1], /^\[db-integrity\] file=telemetry\.db result=ok durationMs=\d+$/);
    assert.match(sink.logged[2], /^\[db-integrity\] file=core\.db start bytes=\d+ budgetMs=\d+$/);
    assert.match(sink.logged[3], /^\[db-integrity\] file=core\.db result=ok durationMs=\d+$/);
    assert.deepEqual(results.map((r) => [r.domain, r.ok]), [['telemetry', true], ['core', true]]);

    // The verdict is queryable, not just logged. ctm_runtime_events has no payload column
    // (payload_json was retired), so db.js projects the payload's three load-bearing facts onto
    // provider/fidelity/source -- see _minimizedDbIntegrityPayload.
    assert.deepEqual(integrityEventRows(db), [
      { event_type: 'db_integrity_check', provider: 'core', fidelity: 'ok', source: 'clean' },
      { event_type: 'db_integrity_check', provider: 'telemetry', fidelity: 'ok', source: 'clean' },
    ]);
  });

  it('(budget): probeBudgetMs scales with file size between a 60s floor and a 4h ceiling', () => {
    const {
      probeBudgetMs, PROBE_MIN_BUDGET_MS, PROBE_MAX_BUDGET_MS, PROBE_MIN_BYTES_PER_MS,
    } = require(path.join(repoRoot, 'lib', 'db-integrity-probe'));
    assert.equal(PROBE_MIN_BUDGET_MS, 60000);
    assert.equal(PROBE_MAX_BUDGET_MS, 14400000);
    assert.equal(PROBE_MIN_BYTES_PER_MS, 10000);
    // Expected values are computed from the implementation's own formula,
    // min(14400000, max(60000, ceil(bytes / 10000))), rather than copied from a table.
    const table = [
      [0, 60000], // not > 0 -> floor
      [NaN, 60000], // not finite -> floor
      [-5, 60000], // <= 0 -> floor
      [1e9, 100000], // ceil(1e9 / 1e4) = 100000
      [4_000_000_000, 400000], // ceil(4e9 / 1e4) = 400000
      [70_000_000_000, 7000000], // ceil(7e10 / 1e4) = 7000000
      [1e13, 14400000], // ceil(1e9) clamped to the 4h ceiling
    ];
    for (const [bytes, expected] of table) {
      assert.equal(probeBudgetMs(bytes), expected, `probeBudgetMs(${bytes})`);
    }
  });

  it('each probed domain is dispatched with its own size-derived timeoutMs, telemetry first', async () => {
    const { probeBudgetMs } = require(path.join(repoRoot, 'lib', 'db-integrity-probe'));
    const dataDir = mkDataDir();
    const baseDbPath = path.join(dataDir, 'task-manager.db');
    // Sparse files: only the SIZE matters (the fake runMaintenanceOp never opens them), and
    // 2 GB / 5 GB put both budgets ABOVE the 60s floor so the pass-through is actually exercised.
    fs.writeFileSync(path.join(dataDir, 'telemetry.db'), '');
    fs.truncateSync(path.join(dataDir, 'telemetry.db'), 2_000_000_000);
    fs.writeFileSync(path.join(dataDir, 'core.db'), '');
    fs.truncateSync(path.join(dataDir, 'core.db'), 5_000_000_000);
    const calls = [];
    const sink = integrityLogSink();
    const results = await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: (op, payload, options) => {
        // ignore the long-reader publish (it carries no quick_check dispatch) so `calls` still
        // records only the quick_check dispatch this test is about.
        if (op === 'setLongReaders') return Promise.resolve({ count: (payload?.entries || []).length });
        calls.push({ op, domain: payload.domain, timeoutMs: options.timeoutMs, priority: options.priority, bestEffort: options.bestEffort });
        return { ok: true, lines: [], durationMs: 1 };
      },
      baseDbPath,
      prevDbClose: 'clean',
      log: sink,
    });

    assert.deepEqual(calls.map((c) => c.op), ['quickCheckDomainFile', 'quickCheckDomainFile']);
    // the call ORDER is telemetry then core.
    assert.deepEqual(calls.map((c) => c.domain), ['telemetry', 'core']);
    assert.deepEqual(results.map((r) => r.domain), ['telemetry', 'core']);
    // each dispatch's timeoutMs is exactly probeBudgetMs(that domain's own file size).
    for (const call of calls) {
      const file = path.join(dataDir, `${call.domain}.db`);
      assert.equal(call.timeoutMs, probeBudgetMs(fs.statSync(file).size), `${call.domain}.db dispatch budget`);
      assert.equal(call.priority, 'low');
      assert.equal(call.bestEffort, true);
    }
    assert.equal(calls[0].timeoutMs, 200000, '2e9 bytes / 1e4 = 200000 ms');
    assert.equal(calls[1].timeoutMs, 500000, '5e9 bytes / 1e4 = 500000 ms');
  });

  it('(skip): a data dir with no sibling files reports skipped/not_split and dispatches nothing', async () => {
    const dataDir = mkDataDir();
    const sink = integrityLogSink();
    const results = await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: () => { throw new Error('must not dispatch for an absent split file'); },
      appendRuntimeEvent: () => { throw new Error('must not append an event for an absent split file'); },
      baseDbPath: path.join(dataDir, 'task-manager.db'),
      log: sink,
    });
    assert.deepEqual(sink.logged, [
      '[db-integrity] file=telemetry.db result=skipped reason=not_split',
      '[db-integrity] file=core.db result=skipped reason=not_split',
    ]);
    assert.equal(sink.errors.length, 0);
    assert.deepEqual(results.map((r) => r.skipped), [true, true]);
    assert.deepEqual(results.map((r) => r.reason), ['not_split', 'not_split']);
  });

  // During enroll -> copy -> verify -> flip the sibling file EXISTS but
  // is NOT authoritative (the base task-manager.db still is), so a verdict on it is a verdict on
  // a half-written copy -- a FAILED line an operator is told to act on. An unflipped domain is
  // reported skipped and never probed; db.js's quickCheckDomainFile is flip-aware for the same
  // reason, so a direct call cannot report on a file nothing reads either.
  it('(skip): a sibling file that has not flipped reports skipped/not_flipped and dispatches nothing', async () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const sink = integrityLogSink();
    const results = await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: () => { throw new Error('must not dispatch for an unflipped domain'); },
      appendRuntimeEvent: () => { throw new Error('must not append an event for an unflipped domain'); },
      baseDbPath: db.getDbPath(),
      isDomainFlipped: () => false,
      log: sink,
    });
    assert.deepEqual(sink.logged, [
      '[db-integrity] file=telemetry.db result=skipped reason=not_flipped',
      '[db-integrity] file=core.db result=skipped reason=not_flipped',
    ]);
    assert.equal(sink.errors.length, 0);
    assert.deepEqual(results.map((r) => r.reason), ['not_flipped', 'not_flipped']);
    assert.equal(integrityEventRows(db).length, 0);
  });

  it('a torn telemetry.db is REPORTED and left byte-identical -- no archive, no restore, no unlink', async () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const telemetryPath = path.join(dataDir, 'telemetry.db');

    // Give telemetry.db real rows so an interior page belongs to a btree quick_check walks,
    // then TRUNCATE-checkpoint so the torn page is the one a fresh reader actually sees.
    for (let i = 0; i < 400; i += 1) {
      db.appendRuntimeEvent({
        eventId: `seed-${i}`, idempotencyKey: `seed-${i}`, ctmSessionId: 'ctm-seed',
        adapter: 'unknown', type: 'context_token_usage', payload: { totalTokens: i, source: 'x'.repeat(120) },
      });
    }
    const telemetryHandle = db.getDomainDb('telemetry');
    telemetryHandle.pragma('wal_checkpoint(TRUNCATE)');
    const pageSize = Number(Object.values(telemetryHandle.pragma('page_size')[0])[0]) || 4096;
    const pageCount = Number(Object.values(telemetryHandle.pragma('page_count')[0])[0]) || 0;
    assert.ok(pageCount > 8, `fixture needs enough pages to tear one interior page (got ${pageCount})`);

    // Overwrite ONE interior page with zeros -- a synthetic torn interior page.
    const fd = fs.openSync(telemetryPath, 'r+');
    try { fs.writeSync(fd, Buffer.alloc(pageSize, 0), 0, pageSize, pageSize * 3); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }

    const beforeDigest = sha256(telemetryPath);
    const beforeListing = dirFingerprint(dataDir);

    const sink = integrityLogSink();
    const results = await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: directMaintenanceOp(db),
      appendRuntimeEvent: (event) => db.appendRuntimeEvent(event),
      baseDbPath: db.getDbPath(),
      domains: ['telemetry'],
      prevDbClose: 'timed_out',
      log: sink,
    });

    assert.equal(results[0].ok, false, 'quick_check must report the torn page');
    // the `start` line (log level) is now the only non-error line; a FAILED verdict is
    // still an error-level line, never an ok line.
    assert.equal(sink.logged.length, 1, 'the only log-level line is the start line');
    assert.match(sink.logged[0], /^\[db-integrity\] file=telemetry\.db start bytes=\d+ budgetMs=\d+$/);
    assert.equal(sink.errors.length, 1);
    assert.match(sink.errors[0], /^\[db-integrity\] file=telemetry\.db result=FAILED lines=[1-9]\d* first=".+"$/);
    assert.ok(results[0].lines.length >= 1 && results[0].lines.length <= 20, 'lines are reported and capped at 20');

    // whole point: a FAILED verdict changes NOTHING else.
    assert.equal(sha256(telemetryPath), beforeDigest, 'the probe must not rewrite, repair or restore the torn file');
    assert.equal(dirFingerprint(dataDir), beforeListing, 'the probe must not archive, back up or unlink anything');

    assert.deepEqual(integrityEventRows(db), [
      { event_type: 'db_integrity_check', provider: 'telemetry', fidelity: 'failed', source: 'timed_out' },
    ]);
  });

  it('(no-exit): a probe whose dispatch fails is reported and never propagates into the boot path', async () => {
    const dataDir = mkDataDir();
    const db = loadFreshDb(dataDir);
    tempDb.cloneDb(dataDir, { name: 'task-manager.db', dbModule: db });
    const sink = integrityLogSink();
    const results = await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: () => Promise.reject(Object.assign(new Error('CTM DB maintenance worker disabled'), { code: 'CTM_DB_OWNER_WORKER_DISABLED' })),
      appendRuntimeEvent: () => { throw new Error('no event without a verdict'); },
      baseDbPath: db.getDbPath(),
      log: sink,
    });
    assert.deepEqual(sink.errors, [
      '[db-integrity] probe failed: CTM DB maintenance worker disabled',
      '[db-integrity] probe failed: CTM DB maintenance worker disabled',
    ]);
    assert.equal(results.length, 2);
    assert.equal(integrityEventRows(db).length, 0);
  });

  it('a failed open logs the WAL/SHM sizes and RETHROWS -- the sidecar files are never deleted', () => {
    const dataDir = mkDataDir();
    const dbPath = path.join(dataDir, 'task-manager.db');
    const seed = new Database(dbPath);
    seed.pragma('journal_mode = WAL');
    seed.exec("CREATE TABLE seed (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO seed (value) VALUES ('safe');");
    seed.pragma('wal_checkpoint(TRUNCATE)');
    seed.close();

    // A WAL holding committed-but-uncheckpointed transactions, plus its shm. An earlier
    // recovery unlinked BOTH of these on SQLITE_IOERR and retried the open, which
    // silently discarded every transaction that had not been checkpointed yet.
    fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(32768, 0xab));
    fs.writeFileSync(`${dbPath}-shm`, Buffer.alloc(32768, 0xcd));
    const walDigest = sha256(`${dbPath}-wal`);
    const shmDigest = sha256(`${dbPath}-shm`);

    const ioError = Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_READ' });
    const originalPragma = Database.prototype.pragma;
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => { logged.push(args.map(String).join(' ')); };
    Database.prototype.pragma = function failingOpenPragma(source, ...args) {
      if (this.name === dbPath && String(source || '').startsWith('journal_mode')) throw ioError;
      return originalPragma.call(this, source, ...args);
    };
    try {
      const db = loadFreshDb(dataDir);
      assert.throws(() => db.connectDb(dbPath), (err) => err === ioError, 'the open error must propagate, not be swallowed by a retry');
    } finally {
      Database.prototype.pragma = originalPragma;
      console.error = originalError;
    }

    assert.ok(fs.existsSync(`${dbPath}-wal`), 'the WAL must still be on disk after a failed open');
    assert.ok(fs.existsSync(`${dbPath}-shm`), 'the SHM must still be on disk after a failed open');
    assert.equal(sha256(`${dbPath}-wal`), walDigest, 'the WAL must be byte-identical -- nothing recovered it away');
    assert.equal(sha256(`${dbPath}-shm`), shmDigest);
    assert.ok(
      logged.some((line) => line === `[db] open failed code=SQLITE_IOERR_READ file=${dbPath} wal=32768 shm=32768; WAL is NOT deleted`),
      `expected the refusal line, got: ${logged.join(' | ')}`
    );

    // Source lint for the removed branch: no unlink, and exactly ONE open attempt (no retry).
    const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(repoRoot, 'db.js')));
    const body = source.slice(
      source.indexOf('function _openDbWithWalRecovery('),
      source.indexOf('function legacyStartupTaskUsesClaudeStyleJsonl('),
    );
    assert.ok(body.length > 0, 'test assumption broke: _openDbWithWalRecovery not found');
    assert.doesNotMatch(body, /unlink/, 'the open path must never unlink a WAL/SHM file');
    assert.equal((body.match(/_openDbConnection\(/g) || []).length, 1, 'the retry-after-cleanup open is gone');
    assert.match(body, /throw err;/);
  });

  // -------------------------------------------------------------------------
  // a busy TRUNCATE checkpoint names the long reader pinning the WAL, via lib/long-reader-registry.
  // The boot probe registers on the MAIN thread, but the checkpoint runs on the db-owner worker
  // (a different isolate), so the probe publishes its snapshot through the `setLongReaders` op —
  // hence both a probe-publish case and a worker-handler case below.
  // -------------------------------------------------------------------------

  const longReaderRegistry = require(path.join(repoRoot, 'lib', 'long-reader-registry'));
  const { checkpointWalOrThrow } = require(path.join(repoRoot, 'db', 'parts', '16-create-backup'));
  const dbState = require(path.join(repoRoot, 'db', 'state'));

  // A writer in WAL mode whose WAL is pinned by a second connection holding an open read snapshot:
  // `wal_checkpoint(TRUNCATE)` then returns busy=1 -- a pinned-reader busy checkpoint
  // (busy=1, log=N, checkpointed=M).
  function withBusyWal(fn) {
    const dir = mkDataDir();
    const dbPath = path.join(dir, 'wal-reader.db');
    const prevDb = dbState.db;
    const prevModes = dbState._VALID_CHECKPOINT_MODES;
    const writer = new Database(dbPath);
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE t (x INTEGER)');
    const ins = writer.prepare('INSERT INTO t (x) VALUES (?)');
    for (let i = 0; i < 200; i += 1) ins.run(i);
    const reader = new Database(dbPath, { readonly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) AS n FROM t').get();
    for (let i = 0; i < 200; i += 1) ins.run(1000 + i);
    dbState._VALID_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
    dbState.db = writer;
    try {
      return fn();
    } finally {
      try { reader.exec('ROLLBACK'); } catch { /* expected: the read txn may already be closed */ }
      try { reader.close(); } catch { /* expected: reader teardown is best-effort */ }
      try { writer.close(); } catch { /* expected: writer teardown is best-effort */ }
      dbState.db = prevDb;
      dbState._VALID_CHECKPOINT_MODES = prevModes;
    }
  }

  it('a busy TRUNCATE checkpoint names a registered integrity-probe reader', () => {
    longReaderRegistry.reset();
    withBusyWal(() => {
      const token = longReaderRegistry.register({
        kind: 'integrity-probe', file: 'core.db', domain: 'core', startedAt: 1234, budgetMs: 60000,
      });
      try {
        assert.throws(() => checkpointWalOrThrow('TRUNCATE'), (err) => {
          assert.match(err.message, /^WAL checkpoint TRUNCATE could not complete: busy=1, log=\d+, checkpointed=\d+ readers=\[\{"kind":"integrity-probe"/, err.message);
          assert.match(err.message, /"file":"core\.db"/);
          assert.doesNotMatch(err.message, /\//, 'the busy message must never leak a path (basenames only)');
          return true;
        });
      } finally {
        longReaderRegistry.unregister(token);
      }
    });
    assert.deepEqual(longReaderRegistry.snapshot(), [], 'the finally unregistered the probe');
  });

  it('with no reader registered the busy message ends exactly with readers=[] and is otherwise unchanged', () => {
    longReaderRegistry.reset();
    withBusyWal(() => {
      assert.throws(() => checkpointWalOrThrow('TRUNCATE'), (err) => {
        assert.match(err.message, /^WAL checkpoint TRUNCATE could not complete: busy=1, log=\d+, checkpointed=\d+ readers=\[\]$/, err.message);
        return true;
      });
    });
    longReaderRegistry.reset();
  });

  it('the probe publishes its register and unregister snapshots through the injected dispatch dep', async () => {
    longReaderRegistry.reset();
    const dataDir = mkDataDir();
    fs.writeFileSync(path.join(dataDir, 'telemetry.db'), '');
    fs.writeFileSync(path.join(dataDir, 'core.db'), '');
    const published = [];
    const sink = integrityLogSink();
    await require(path.join(repoRoot, 'lib', 'db-integrity-probe')).probeDomainFileIntegrity({
      runMaintenanceOp: () => ({ ok: true, lines: [], durationMs: 1 }),
      dispatchOwnerOp: (op, payload) => {
        published.push({ op, entries: payload.entries });
        return Promise.resolve({ count: payload.entries.length });
      },
      baseDbPath: path.join(dataDir, 'task-manager.db'),
      prevDbClose: 'clean',
      log: sink,
    });
    // One publish per probe (telemetry first, then core), each before and after its registration.
    assert.deepEqual(published.map((p) => p.op), ['setLongReaders', 'setLongReaders', 'setLongReaders', 'setLongReaders']);
    assert.deepEqual(published.map((p) => p.entries.length), [1, 0, 1, 0], 'register then unregister, per domain');
    assert.deepEqual(published[0].entries[0], {
      kind: 'integrity-probe', file: 'telemetry.db', domain: 'telemetry', startedAt: published[0].entries[0].startedAt, budgetMs: 60000,
    });
    assert.equal(typeof published[0].entries[0].startedAt, 'number');
    assert.deepEqual(published[2].entries[0].domain, 'core');
    assert.equal(sink.errors.length, 0, `a rejected publish must never surface: ${sink.errors.join(' | ')}`);
    assert.deepEqual(longReaderRegistry.snapshot(), [], 'the main-thread registry is left empty after the pass');
  });

  it('the setLongReaders owner op replaces the worker thread registry contents', async () => {
    const workerState = require(path.join(repoRoot, 'workers', 'db-owner-worker', 'state'));
    const { _runOp } = require(path.join(repoRoot, 'workers', 'db-owner-worker', 'parts', '02-run-op'));
    const { getDbOwnerOpDeclaration } = require(path.join(repoRoot, 'lib', 'db-owner-op-registry'));
    longReaderRegistry.reset();
    const prevDb = workerState.db;
    const prevReady = workerState.ready;
    const prevDecl = workerState.getDbOwnerOpDeclaration;
    // The op body touches no DB handle; only the bare `_runOp` harness guards must be satisfied.
    workerState.db = null;
    workerState.ready = true;
    workerState.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;
    try {
      const entry = { kind: 'integrity-probe', file: 'core.db', domain: 'core', startedAt: 7, budgetMs: 60 };
      const applied = await _runOp('setLongReaders', { entries: [entry] }, null);
      assert.deepEqual(applied, { count: 1 });
      assert.deepEqual(longReaderRegistry.snapshot(), [entry]);
      // A later publish (the probe's own unregister) clears the worker copy.
      const cleared = await _runOp('setLongReaders', { entries: [] }, null);
      assert.deepEqual(cleared, { count: 0 });
      assert.deepEqual(longReaderRegistry.snapshot(), []);
      // And the op is declared so the registry/worker case parity test sees it.
      const declaration = getDbOwnerOpDeclaration('setLongReaders');
      assert.equal(declaration.opClass, 'interactive');
      assert.equal(declaration.blocking, undefined, 'a publish must never be a blocking (maintenance) op');
    } finally {
      workerState.db = prevDb;
      workerState.ready = prevReady;
      workerState.getDbOwnerOpDeclaration = prevDecl;
      longReaderRegistry.reset();
    }
  });
});
