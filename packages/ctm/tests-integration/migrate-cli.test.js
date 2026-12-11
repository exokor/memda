'use strict';

// tools/migrate.js is the one status/apply/dry-run/backup
// CLI wrapping the SAME runner instances the products boot with (packages/agent/brain.js,
// packages/agent/api-memda.js's telemetry runner, packages/ctm/db.js's ladder) — no second
// implementation of any migration logic. Spawns the CLI as a real child process against
// --data-dir fixtures under a temp dir; NEVER touches ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI = path.join(REPO_ROOT, 'tools', 'migrate.js');
// A bare specifier: it resolves from this package's own install in tools and from the hoisted
// workspace install in the export (a computed path could not be declared there).
const Database = require('better-sqlite3');

function tmpDataDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return path.join(dir, 'data');
}

function run(args, opts = {}) {
  const env = { ...process.env, ...opts.env };
  delete env.CTM_DATA_DIR;
  delete env.MEMDA_DATA_DIR;
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
}

function parseJsonStdout(result) {
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(`CLI stdout was not JSON: ${err.message}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`);
  }
}

function schemaDumpHash(dbPath) {
  const crypto = require('node:crypto');
  const d = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
    return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } finally {
    d.close();
  }
}

test('(a) --status --json on a fresh --data-dir reports memda-brain fully migrated and ctm at its settings-row version', () => {
  const dataDir = tmpDataDir('migrate-cli-status-fresh-');
  try {
    const applyResult = run(['--apply', '--json', '--data-dir', dataDir]);
    assert.equal(applyResult.status, 0, `apply on fresh dir should succeed: ${applyResult.stderr}`);

    const statusResult = run(['--status', '--json', '--data-dir', dataDir]);
    assert.equal(statusResult.status, 0, `status should exit 0 with no pending: ${statusResult.stderr}`);
    const out = parseJsonStdout(statusResult);

    // Derived, never pinned. This used to assert the literal 58 and broke the moment migration
    // 59 landed -- a literal here only proves someone edited the test, not that the CLI told the
    // truth. The real invariant after a fresh --apply is: version === targetVersion, nothing
    // pending, and a sane ladder height.
    const brainStatus = out.databases['memda-brain'];
    assert.ok(Number.isInteger(brainStatus.targetVersion) && brainStatus.targetVersion > 0,
      `memda-brain targetVersion must be a positive integer, got ${brainStatus.targetVersion}`);
    assert.equal(brainStatus.version, brainStatus.targetVersion,
      'a fresh --apply must leave memda-brain at its target version');
    assert.deepEqual(brainStatus.pending, []);

    assert.equal(out.databases.ctm.version, out.databases.ctm.targetVersion, 'ctm settings-row version must equal its target after a fresh apply');
    assert.deepEqual(out.databases.ctm.pending, []);

    assert.ok(out.databases['memda-telemetry'], 'memda-telemetry must be reported too');
    assert.ok(out.campaigns, 'campaigns section must be present');
    assert.ok(out.campaigns.conversationStorageV2Journal, 'conversation-storage-v2 journal must be reported (even if pending)');
  } finally {
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  }
});

test('status reads the same hidden conversation-storage journal as service entry', () => {
  const dataDir = tmpDataDir('migrate-cli-conversation-journal-');
  try {
    const controlDir = path.join(dataDir, '.conversation-storage-v2');
    fs.mkdirSync(controlDir, { recursive: true });
    fs.writeFileSync(path.join(controlDir, 'conversation-storage-v2-migration.json'), JSON.stringify({
      schemaVersion: 1, migrationId: 'fixture', state: 'complete',
      phase: 'complete', active: false, databases: {}, cleanBackups: {},
    }));
    const result = run(['--status', '--json', '--data-dir', dataDir]);
    assert.equal(result.status, 0, result.stderr);
    const out = parseJsonStdout(result);
    assert.equal(out.campaigns.conversationStorageV2Journal.state, 'complete');
    assert.equal(out.campaigns.conversationStorageV2Journal.journalPath,
      path.join(controlDir, 'conversation-storage-v2-migration.json'));
  } finally {
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  }
});

test('(b) --apply on a rolled-back memda-brain fixture migrates forward and leaves a backup; --no-backup skips it', () => {
  const dataDir = tmpDataDir('migrate-cli-apply-rollback-');
  try {
    let r = run(['--apply', '--json', '--data-dir', dataDir]);
    assert.equal(r.status, 0, r.stderr);

    const brainDbPath = path.join(dataDir, 'memda-brain.db');
    const d = new Database(brainDbPath);
    // Roll back exactly one migration from whatever the current head is, instead of pinning the
    // literal pair (57, 58) that goes stale on every new migration.
    const headOut = parseJsonStdout(run(['--status', '--db', 'memda-brain', '--json', '--data-dir', dataDir]));
    const LATEST = headOut.databases['memda-brain'].targetVersion;
    const PREVIOUS = LATEST - 1;
    d.pragma(`user_version = ${PREVIOUS}`);
    d.close();

    const statusResult = run(['--status', '--db', 'memda-brain', '--json', '--data-dir', dataDir]);
    assert.equal(statusResult.status, 2, 'status must exit 2 when a pending migration exists');
    const statusOut = parseJsonStdout(statusResult);
    assert.deepEqual(statusOut.databases['memda-brain'].pending, [LATEST]);

    const applyResult = run(['--apply', '--db', 'memda-brain', '--json', '--data-dir', dataDir]);
    assert.equal(applyResult.status, 0, applyResult.stderr);
    const applyOut = parseJsonStdout(applyResult);
    const brainResult = applyOut.results['memda-brain'];
    assert.equal(brainResult.from, PREVIOUS);
    assert.equal(brainResult.to, LATEST);
    assert.deepEqual(brainResult.applied, [LATEST]);
    assert.ok(brainResult.backupPath, 'apply with backup enabled (default) must report a backupPath');
    assert.ok(fs.existsSync(brainResult.backupPath), 'the reported backup file must actually exist');

    // Roll back again and re-apply with --no-backup: no backup file must be produced.
    const d2 = new Database(brainDbPath);
    d2.pragma('user_version = 57');
    d2.close();
    fs.rmSync(path.join(dataDir, 'backups'), { recursive: true, force: true });

    const noBackupResult = run(['--apply', '--db', 'memda-brain', '--no-backup', '--json', '--data-dir', dataDir]);
    assert.equal(noBackupResult.status, 0, noBackupResult.stderr);
    const noBackupOut = parseJsonStdout(noBackupResult);
    assert.equal(noBackupOut.results['memda-brain'].backupPath, null);
    assert.ok(!fs.existsSync(path.join(dataDir, 'backups')), '--no-backup must not create a backups dir');
  } finally {
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  }
});

test('(c) --dry-run changes nothing (schema dump hash equal before/after) even with pending migrations', () => {
  const dataDir = tmpDataDir('migrate-cli-dry-run-');
  try {
    let r = run(['--apply', '--json', '--data-dir', dataDir]);
    assert.equal(r.status, 0, r.stderr);

    const brainDbPath = path.join(dataDir, 'memda-brain.db');
    const ctmDbPath = path.join(dataDir, 'task-manager.db');

    const d = new Database(brainDbPath);
    // Roll back exactly one migration from whatever the current head is, instead of pinning the
    // literal pair (57, 58) that goes stale on every new migration.
    const headOut = parseJsonStdout(run(['--status', '--db', 'memda-brain', '--json', '--data-dir', dataDir]));
    const LATEST = headOut.databases['memda-brain'].targetVersion;
    const PREVIOUS = LATEST - 1;
    d.pragma(`user_version = ${PREVIOUS}`);
    d.close();
    const cd = new Database(ctmDbPath);
    cd.prepare("UPDATE settings SET value='16' WHERE key='schema_version'").run();
    cd.close();

    const brainHashBefore = schemaDumpHash(brainDbPath);
    const ctmHashBefore = schemaDumpHash(ctmDbPath);

    const dryRunResult = run(['--dry-run', '--json', '--data-dir', dataDir]);
    assert.equal(dryRunResult.status, 0, dryRunResult.stderr);
    const out = parseJsonStdout(dryRunResult);
    assert.deepEqual(out.databases['memda-brain'].plan.map((s) => s.version), [LATEST]);
    assert.deepEqual(
      out.databases.ctm.plan.map((s) => s.version),
      // registered ladder versions above 16 (the ladder may have gaps: v18 is the split boundary, and a
      // branch can carry a number main has not landed yet)
      require('../db')._getMigrationLadderInfo().ladderVersions.filter((version) => version > 16),
    );

    assert.equal(schemaDumpHash(brainDbPath), brainHashBefore, 'dry-run must not touch memda-brain.db');
    assert.equal(schemaDumpHash(ctmDbPath), ctmHashBefore, 'dry-run must not touch task-manager.db');
  } finally {
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  }
});

test('(d) online refusal: a held write lock on any targeted db makes --apply/--backup exit 3, mutating nothing', () => {
  const dataDir = tmpDataDir('migrate-cli-online-refusal-');
  try {
    let r = run(['--apply', '--json', '--data-dir', dataDir]);
    assert.equal(r.status, 0, r.stderr);

    const brainDbPath = path.join(dataDir, 'memda-brain.db');
    const d = new Database(brainDbPath);
    d.pragma('user_version = 57'); // create a pending migration so apply would otherwise do work
    d.exec('BEGIN IMMEDIATE'); // hold the write lock open
    try {
      const hashBefore = schemaDumpHash(brainDbPath);
      const applyResult = run(['--apply', '--db', 'memda-brain', '--json', '--data-dir', dataDir]);
      assert.equal(applyResult.status, 3, `expected exit 3 (refused-online), got ${applyResult.status}: ${applyResult.stderr}`);
      assert.match(applyResult.stderr, /services hold the database\(s\)/);

      const backupResult = run(['--backup', '--db', 'memda-brain', '--json', '--data-dir', dataDir]);
      assert.equal(backupResult.status, 3, `--backup must also refuse while online: ${backupResult.stderr}`);
    } finally {
      d.exec('ROLLBACK');
      d.close();
    }
  } finally {
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  }
});

test('(e) --db filter applies only the named db, leaving the others untouched', () => {
  const dataDir = tmpDataDir('migrate-cli-db-filter-');
  try {
    let r = run(['--apply', '--json', '--data-dir', dataDir]);
    assert.equal(r.status, 0, r.stderr);

    const brainDbPath = path.join(dataDir, 'memda-brain.db');
    const ctmDbPath = path.join(dataDir, 'task-manager.db');
    const d = new Database(brainDbPath);
    // Roll back exactly one migration from whatever the current head is, instead of pinning the
    // literal pair (57, 58) that goes stale on every new migration.
    const headOut = parseJsonStdout(run(['--status', '--db', 'memda-brain', '--json', '--data-dir', dataDir]));
    const LATEST = headOut.databases['memda-brain'].targetVersion;
    const PREVIOUS = LATEST - 1;
    d.pragma(`user_version = ${PREVIOUS}`);
    d.close();
    const cd = new Database(ctmDbPath);
    cd.prepare("UPDATE settings SET value='16' WHERE key='schema_version'").run();
    cd.close();

    const ctmHashBefore = schemaDumpHash(ctmDbPath);

    const applyResult = run(['--apply', '--db', 'memda-brain', '--json', '--data-dir', dataDir]);
    assert.equal(applyResult.status, 0, applyResult.stderr);
    const applyOut = parseJsonStdout(applyResult);
    assert.ok(applyOut.results['memda-brain'], 'only memda-brain should be in the results');
    assert.equal(applyOut.results.ctm, undefined, 'ctm must not be touched by a --db memda-brain apply');
    assert.equal(applyOut.results['memda-telemetry'], undefined);

    assert.equal(schemaDumpHash(ctmDbPath), ctmHashBefore, 'ctm db must be byte-for-byte untouched');

    const statusResult = run(['--status', '--db', 'memda-brain', '--json', '--data-dir', dataDir]);
    const statusOut = parseJsonStdout(statusResult);
    assert.equal(statusOut.databases['memda-brain'].version, LATEST);
    assert.equal(statusOut.databases.ctm, undefined);
  } finally {
    fs.rmSync(path.dirname(dataDir), { recursive: true, force: true });
  }
});

test('requiring packages/agent/brain.js and packages/ctm/db.js does not create any file/dir (no side effects at require time)', () => {
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-cli-require-side-effects-'));
  try {
    const probe = spawnSync(process.execPath, ['-e', `
      require(${JSON.stringify(path.join(REPO_ROOT, 'packages', 'agent', 'brain.js'))});
      require(${JSON.stringify(path.join(REPO_ROOT, 'packages', 'ctm', 'db.js'))});
      console.log('ok');
    `], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: path.join(scratchHome, 'home'),
        CTM_DATA_DIR: path.join(scratchHome, 'ctm-data'),
        MEMDA_DATA_DIR: path.join(scratchHome, 'memda-data'),
        // tests/env-guard.js rides NODE_OPTIONS into this subprocess and strips/
        // re-notes CTM_DATA_DIR/MEMDA_DATA_DIR, which would print a stdout line
        // this probe's exact-match assertion doesn't expect. This probe wants the
        // literal env it set, not the guard's substitution — quiet the announcement.
        CTM_TEST_ENV_GUARD_QUIET: '1',
      },
    });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), 'ok');
    assert.deepEqual(fs.readdirSync(scratchHome), [], 'requiring brain.js/db.js must not create any file or directory');
  } finally {
    fs.rmSync(scratchHome, { recursive: true, force: true });
  }
});
