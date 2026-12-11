'use strict';

// telemetry.db gets its own shared-runner
// instance (api-memda.js: _telemetryBaseline + TELEMETRY_MIGRATIONS[1] + a
// 'memda-telemetry' runner) instead of a bare CREATE-tables exec followed by seven
// independent try/catch-swallowed ALTERs run on every connection open. This drives
// the runner directly (via the exported _getTelemetryMigrationRunner()) against
// isolated in-memory/temp db handles — never through the real getTelemetryDb()
// singleton (which is gated on MEMDA_TELEMETRY_SERVER and caches one connection per
// process) and never against ~/.memda/data.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let api;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  api = require('../api-memda');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

const MIGRATED_COLUMNS = [
  ['telemetry_events', 'ip'],
  ['telemetry_installs', 'ip'],
  ['telemetry_installs', 'machine_bucket'],
  ['telemetry_installs', 'owner_name_hash'],
  ['telemetry_installs', 'owner_name'],
  ['feedback_reports', 'ip_trusted'],
  ['feedback_reports', 'ip_first_seen'],
  ['telemetry_installs', 'profile'], // migration 3
];

// Migration 2 is a reserved no-op (its tables moved to a plugin); migration 3 adds
// telemetry_installs.profile, so the
// ladder's target — and therefore the stamped user_version — is 3.
// Pinned deliberately (not derived from TELEMETRY_MIGRATIONS): a silent ladder
// change must break this file.
const TELEMETRY_SCHEMA_VERSION = 3;

// Core's schema owns only its own telemetry/feedback tables; a plugin creates its own.
// `memda_db_identity` is the every-file per-DB identity row (the open path ensures it), not core schema.
function coreOnlyTables(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  return names.filter((name) => !/^(telemetry|feedback)_/.test(name) && name !== 'memda_db_identity');
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

test('fresh temp telemetry db: baseline()+stamp lands at user_version=3 with every migrated column present', () => {
  const db = new Database(':memory:');
  try {
    const runner = api._getTelemetryMigrationRunner();
    const isFresh = db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;
    assert.equal(isFresh, true);
    runner.apply(db, { isFresh });

    assert.equal(db.pragma('user_version', { simple: true }), TELEMETRY_SCHEMA_VERSION);
    assert.equal(runner.targetVersion, TELEMETRY_SCHEMA_VERSION);
    for (const [table, column] of MIGRATED_COLUMNS) {
      assert.ok(hasColumn(db, table, column), `expected ${table}.${column} to exist after baseline`);
    }
    // Core tables exist too.
    for (const table of ['telemetry_events', 'telemetry_installs', 'feedback_reports', 'telemetry_cleanup_runs']) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `expected table ${table}`);
    }
    assert.deepEqual(coreOnlyTables(db), [], 'the core baseline creates no table outside telemetry_/feedback_');
  } finally {
    db.close();
  }
});

test('legacy fixture (tables without the seven columns, user_version=0) upgrades to 3 with columns added', () => {
  const db = new Database(':memory:');
  try {
    // Pre-evolution shape: the three tables migration 1 targets, minus the seven
    // columns, and none of the OTHER baseline tables — proves migration 1 runs
    // against a genuinely legacy shape, not just a fresh one.
    db.exec(`
      CREATE TABLE telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, install_id TEXT NOT NULL, version TEXT, os TEXT,
        node_version TEXT, event TEXT NOT NULL, meta TEXT, client_ts INTEGER,
        received_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE telemetry_installs (
        install_id TEXT PRIMARY KEY, first_seen TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now')), version TEXT, os TEXT, node_version TEXT,
        event_count INTEGER DEFAULT 0
      );
      CREATE TABLE feedback_reports (
        feedback_id TEXT PRIMARY KEY, install_id TEXT, version TEXT, os TEXT,
        received_at TEXT DEFAULT (datetime('now'))
      );
    `);
    assert.equal(db.pragma('user_version', { simple: true }), 0);
    for (const [table, column] of MIGRATED_COLUMNS) {
      assert.equal(hasColumn(db, table, column), false, `fixture sanity: ${table}.${column} must not exist yet`);
    }

    const runner = api._getTelemetryMigrationRunner();
    const isFresh = db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;
    assert.equal(isFresh, false, 'fixture already has tables, so this is NOT the fresh-install path');
    runner.apply(db, { isFresh });

    assert.equal(db.pragma('user_version', { simple: true }), TELEMETRY_SCHEMA_VERSION);
    for (const [table, column] of MIGRATED_COLUMNS) {
      assert.ok(hasColumn(db, table, column), `expected migration 1 to add ${table}.${column}`);
    }

    // Idempotent: applying again is a no-op (nothing pending, columns already probed-present).
    assert.doesNotThrow(() => runner.apply(db, { isFresh: false }));
    assert.equal(db.pragma('user_version', { simple: true }), TELEMETRY_SCHEMA_VERSION);
  } finally {
    db.close();
  }
});

// The deployed collector's database sits at user_version 2 with data in it. Migration 3 adds
// the nullable profile column; every existing install row reads null (unknown), nothing else moves.
test('a populated user_version=2 telemetry db upgrades to 3: profile is added and existing rows are null', () => {
  const db = new Database(':memory:');
  try {
    const runner = api._getTelemetryMigrationRunner();
    runner.apply(db, { isFresh: true });
    db.exec('ALTER TABLE telemetry_installs DROP COLUMN profile');
    db.pragma('user_version = 2');
    db.prepare("INSERT INTO telemetry_installs (install_id, version, machine_bucket) VALUES ('install-before-profile', '0.10.5', 'abc123abc123abcd')").run();
    runner.apply(db, { isFresh: false });
    assert.equal(db.pragma('user_version', { simple: true }), TELEMETRY_SCHEMA_VERSION);
    assert.deepEqual(db.prepare('SELECT install_id, version, profile FROM telemetry_installs').all(),
      [{ install_id: 'install-before-profile', version: '0.10.5', profile: null }]);
  } finally {
    db.close();
  }
});

// A pre-feedback-era vintage installs
// only had telemetry_events + telemetry_installs — feedback_reports (and everything
// after it) didn't exist yet, and user_version was never bumped past 0. Before the
// fix, getTelemetryDb()/_openTelemetryDb() skipped the baseline for non-fresh DBs
// entirely, so TELEMETRY_MIGRATIONS[1]'s ALTER TABLE feedback_reports ADD COLUMN
// ip_trusted threw "no such table: feedback_reports" — this vintage never converges.
test('pre-feedback-era vintage db (only telemetry_events + telemetry_installs, user_version=0) converges to the full current table set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-vintage-'));
  const dbPath = path.join(dir, 'telemetry.db');
  try {
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, install_id TEXT NOT NULL, version TEXT, os TEXT,
        node_version TEXT, event TEXT NOT NULL, meta TEXT, client_ts INTEGER,
        received_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE telemetry_installs (
        install_id TEXT PRIMARY KEY, first_seen TEXT DEFAULT (datetime('now')),
        last_seen TEXT DEFAULT (datetime('now')), version TEXT, os TEXT, node_version TEXT,
        event_count INTEGER DEFAULT 0
      );
    `);
    assert.equal(seed.pragma('user_version', { simple: true }), 0);
    assert.equal(
      seed.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feedback_reports'").get(),
      undefined,
      'fixture sanity: feedback_reports must not exist yet — this is the pre-feedback-era vintage'
    );
    seed.close();

    const db = api._openTelemetryDb(dbPath);
    try {
      assert.equal(db.pragma('user_version', { simple: true }), TELEMETRY_SCHEMA_VERSION);
      for (const table of [
        'telemetry_events', 'telemetry_installs', 'feedback_reports',
        'telemetry_event_daily_rollups', 'telemetry_feedback_daily_rollups',
        'telemetry_cleanup_runs', 'feedback_ip_identities', 'feedback_rate_limits',
        'feedback_report_dedupe',
      ]) {
        assert.ok(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
          `expected baseline to have created ${table} on this vintage db`
        );
      }
      for (const [table, column] of MIGRATED_COLUMNS) {
        assert.ok(hasColumn(db, table, column), `expected migration 1 to add ${table}.${column}`);
      }
      assert.deepEqual(coreOnlyTables(db), [], 'the convergence path creates no table outside telemetry_/feedback_');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A failure inside runner.apply() (migration body throws) must never leave
// getTelemetryDb()'s module-scoped cache pointing at a half-initialized handle —
// the assignment happens before apply() runs, so the catch must close+null it,
// or every subsequent call returns the poisoned handle forever instead of retrying.
test('getTelemetryDb(): a migration failure leaves no cached handle — next call retries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-poison-'));
  const repoRoot = path.join(__dirname, '..');
  const script = `
    process.env.MEMDA_DATA_DIR = ${JSON.stringify(dir)};
    process.env.MEMDA_TELEMETRY_SERVER = '1';
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    const schema = require(${JSON.stringify(path.join(repoRoot, 'lib', 'telemetry-db-schema.js'))});
    // The fake runner object is memoized by api-memda's _getTelemetryMigrationRunner()
    // (a single object, created once), so toggling this closure flag — rather than
    // swapping the factory function — is what the SECOND call actually observes.
    let shouldFail = true;
    schema.createTelemetryMigrationRunner = () => ({
      apply: (db) => {
        if (shouldFail) throw new Error('injected migration failure');
        db.pragma('user_version = 1');
      },
    });
    const api = require(${JSON.stringify(path.join(repoRoot, 'api-memda.js'))});

    const first = api.getTelemetryDb();
    if (first !== null) { console.error('expected getTelemetryDb() to return null on migration failure'); process.exit(1); }
    const cached = api._peekTelemetryDbForTests();
    if (cached !== null) { console.error('expected no cached handle after a migration failure, got: ' + cached); process.exit(1); }

    // Flip the same memoized runner's behavior and confirm the NEXT call actually
    // retries (reopens + re-migrates) instead of being wedged on the poisoned cache.
    shouldFail = false;
    const second = api.getTelemetryDb();
    if (second === null) { console.error('expected getTelemetryDb() to succeed on retry after restoring a working runner'); process.exit(1); }
    if (second.pragma('user_version', { simple: true }) !== 1) { console.error('expected retry to converge to user_version=1'); process.exit(1); }
    process.exit(0);
  `;
  try {
    const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, `child assertion script failed: ${result.stderr}\n${result.stdout}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
