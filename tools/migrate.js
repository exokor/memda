#!/usr/bin/env node
'use strict';

// One status/apply/dry-run/backup CLI for every SQLite
// database the products boot with — memda-brain (packages/agent/brain.js), memda-telemetry
// (packages/agent/api-memda.js via packages/agent/lib/telemetry-db-schema.js), and ctm
// (packages/ctm/db.js) — plus read-only visibility into the data-campaign state
// machines (domain-split, conversation-migration, conversation-storage-v2 journal, memda
// kv markers). This file contains NO migration logic of its own: every schema decision
// (what a fresh install looks like, what step N does, halt-on-failure semantics) is made
// by the exact runner/boot-path instances the products already use.
//
// Usage:
//   node tools/migrate.js --status [--json] [--data-dir <dir>]
//   node tools/migrate.js --apply [--db memda-brain|ctm|memda-telemetry] [--no-backup] [--data-dir <dir>]
//   node tools/migrate.js --dry-run [--db ...] [--data-dir <dir>]
//   node tools/migrate.js --backup [--db ...] [--data-dir <dir>]

const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO_ROOT = path.join(__dirname, '..');
const ALL_DBS = ['memda-brain', 'memda-telemetry', 'ctm'];

// --- better-sqlite3 resolution (root has no copy of its own) ---
function resolveBetterSqlite3() {
  const candidates = [
    { dir: path.join(REPO_ROOT, 'node_modules', 'better-sqlite3'), source: 'packages/agent/node_modules' },
    { dir: path.join(REPO_ROOT, 'node_modules', 'better-sqlite3'), source: 'packages/ctm/node_modules' },
  ];
  const tried = [];
  for (const c of candidates) {
    try {
      return { Database: require(c.dir), source: c.source };
    } catch (err) {
      tried.push(`${c.source} (${err.message})`);
    }
  }
  throw new Error(`better-sqlite3 not found. Tried:\n  ${tried.join('\n  ')}`);
}

// --- argv parsing ---
function parseArgs(argv) {
  const out = { command: null, json: false, db: null, noBackup: false, dataDir: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--status' || a === '--apply' || a === '--dry-run' || a === '--backup') {
      if (out.command) throw usageError(`only one of --status/--apply/--dry-run/--backup may be given (got --${out.command} and ${a})`);
      out.command = a.slice(2);
    } else if (a === '--json') out.json = true;
    else if (a === '--no-backup') out.noBackup = true;
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else throw usageError(`unrecognized argument: ${a}`);
  }
  return out;
}

function usageError(message) {
  const err = new Error(message);
  err.usage = true;
  return err;
}

function printUsage() {
  process.stderr.write([
    'Usage:',
    '  node tools/migrate.js --status [--json] [--data-dir <dir>]',
    '  node tools/migrate.js --apply [--db memda-brain|ctm|memda-telemetry] [--no-backup] [--data-dir <dir>]',
    '  node tools/migrate.js --dry-run [--db ...] [--data-dir <dir>]',
    '  node tools/migrate.js --backup [--db ...] [--data-dir <dir>]',
    '',
  ].join('\n'));
}

// --- data dir resolution — same precedence packages/ctm/lib/data-dir.js and
// packages/agent/brain.js's DATA_DIR const use (CTM_DATA_DIR / MEMDA_DATA_DIR / ~/.memda/data);
// --data-dir overrides both, which is what makes it safe to point this at a fixture.
function resolveDataDir(cli) {
  if (cli.dataDir) return path.resolve(cli.dataDir);
  const override = process.env.CTM_DATA_DIR || process.env.MEMDA_DATA_DIR;
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.memda', 'data');
}

function pad2(n) { return String(n).padStart(2, '0'); }
function timestampStamp(d) {
  return String(d.getFullYear()) + pad2(d.getMonth() + 1) + pad2(d.getDate())
    + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

// Belt-not-gate VACUUM INTO copy — same technique packages/shared/db-migration-runner.js's private
// attemptBackup() uses for memda-brain, exposed here so ctm/memda-telemetry (neither wires
// backup into their own runner instance today) and the standalone --backup command get the
// same guarantee. Not "migration logic" — just a file copy.
function vacuumBackupFile(Database, srcFile, backupDir, label) {
  fs.mkdirSync(backupDir, { recursive: true });
  const file = `${label}-cli-${timestampStamp(new Date())}.db`;
  const fullPath = path.join(backupDir, file);
  const src = new Database(srcFile, { readonly: true, fileMustExist: true });
  try {
    src.exec(`VACUUM INTO '${fullPath.replace(/'/g, "''")}'`);
  } finally {
    src.close();
  }
  return fullPath;
}

function main() {
  let cli;
  try {
    cli = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    printUsage();
    process.exit(1);
    return;
  }
  if (cli.help || !cli.command) {
    printUsage();
    process.exit(cli.help ? 0 : 1);
    return;
  }
  if (cli.db && !ALL_DBS.includes(cli.db)) {
    process.stderr.write(`Unknown --db ${cli.db} (expected one of ${ALL_DBS.join(', ')})\n`);
    process.exit(1);
    return;
  }

  const dataDir = resolveDataDir(cli);
  // Set BEFORE requiring brain.js/db.js so their own module-level DATA_DIR constants (read
  // once at require time) match — this is what makes --data-dir also govern the campaign
  // reads and every internal helper (backup dir defaults, domain-split paths, etc.) inside
  // those modules, not just the paths this file computes itself.
  process.env.CTM_DATA_DIR = dataDir;
  process.env.MEMDA_DATA_DIR = dataDir;

  const { Database, source: betterSqlite3Source } = resolveBetterSqlite3();
  const brain = require(path.join(REPO_ROOT, 'packages', 'agent', 'brain.js'));
  const telemetrySchema = require(path.join(REPO_ROOT, 'packages', 'agent', 'lib', 'telemetry-db-schema.js'));
  const ctm = require(path.join(REPO_ROOT, 'packages', 'ctm', 'db.js'));
  const ctmMigrationLib = require(path.join(REPO_ROOT, 'packages', 'ctm', 'bin', 'conversation-storage-auto-migration-lib.js'));
  const { createMigrationRunner, settingsRowVersionStore } = require(path.join(REPO_ROOT, 'packages', 'shared', 'db-migration-runner.js'));

  const selected = cli.db ? [cli.db] : ALL_DBS;

  const brainFile = (dir) => path.join(dir, brain.BRAIN_DB_FILENAME);
  const telemetryFile = (dir) => path.join(dir, telemetrySchema.TELEMETRY_DB_FILENAME);
  const ctmFile = (dir) => path.join(dir, ctm.CTM_DB_FILENAME);

  function brainStatus(dir) {
    const file = brainFile(dir);
    const runner = brain.__migrationRunnerForCli(dir);
    if (!fs.existsSync(file)) {
      return { name: 'memda-brain', file, exists: false, version: 0, targetVersion: runner.targetVersion, pending: [], invariantIssues: [], fresh: true };
    }
    const d = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const s = runner.status(d);
      return { name: 'memda-brain', file, exists: true, ...s };
    } finally {
      d.close();
    }
  }

  function telemetryStatus(dir) {
    const file = telemetryFile(dir);
    const runner = telemetrySchema.createTelemetryMigrationRunner();
    if (!fs.existsSync(file)) {
      return { name: 'memda-telemetry', file, exists: false, version: 0, targetVersion: runner.targetVersion, pending: [], invariantIssues: [], fresh: true };
    }
    const d = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const s = runner.status(d);
      return { name: 'memda-telemetry', file, exists: true, ...s };
    } finally {
      d.close();
    }
  }

  // Runner-access choice for ctm: db.js's ladder is tightly coupled
  // to its own module-level `db` singleton (getDb()/getSchemaVersion()/setSchemaVersion()),
  // so status/dry-run build a READ-ONLY status-shaped runner from the shared primitive,
  // fed by db.js's own exported version-number list (_getMigrationLadderInfo — pure, no
  // I/O) and the exact settings-row version-store shape db.js uses
  // (settingsRowVersionStore, documented in packages/shared/db-migration-runner.js to match
  // db.js's _getSchemaVersionOnHandle/setSchemaVersion exactly). status() never calls a
  // step's `up()`, so stubbing the step bodies here does not change status semantics —
  // the pending/version/targetVersion computation IS the shared runner's, not a
  // reimplementation. --apply instead calls db.initDb() directly (see ctmApply below) —
  // the real production boot path, not this status-only runner.
  function ctmStatusRunner() {
    const ladder = ctm._getMigrationLadderInfo();
    const versions = [...ladder.ladderVersions, ladder.targetVersion].filter((v, i, a) => a.indexOf(v) === i);
    const migrations = {};
    for (const v of versions) migrations[v] = { up: () => {}, label: `v${v}` };
    return createMigrationRunner({
      name: 'ctm',
      migrations,
      baseline: () => {},
      versionStore: settingsRowVersionStore({}),
    });
  }

  function ctmStatus(dir) {
    const file = ctmFile(dir);
    const runner = ctmStatusRunner();
    if (!fs.existsSync(file)) {
      return { name: 'ctm', file, exists: false, version: 0, targetVersion: runner.targetVersion, pending: [], invariantIssues: [], fresh: true };
    }
    const d = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const s = runner.status(d);
      return { name: 'ctm', file, exists: true, ...s };
    } finally {
      d.close();
    }
  }

  function statusFor(name, dir) {
    if (name === 'memda-brain') return brainStatus(dir);
    if (name === 'memda-telemetry') return telemetryStatus(dir);
    return ctmStatus(dir);
  }

  function collectFiles(names, dir) {
    return names.map((name) => ({
      name,
      file: name === 'memda-brain' ? brainFile(dir) : name === 'memda-telemetry' ? telemetryFile(dir) : ctmFile(dir),
    }));
  }

  // Safety: --apply/--backup refuse (exit 3) unless every
  // targeted, existing db passes the SAME offline probe
  // conversation-storage-auto-migration-lib.js's automatic migration uses before touching
  // a database — no second heuristic.
  function assertOffline(files) {
    const specs = files.filter((f) => fs.existsSync(f.file)).map((f) => ({ id: f.name, path: f.file }));
    if (specs.length === 0) return;
    try {
      ctmMigrationLib._assertDatabasesOffline(specs);
    } catch (cause) {
      const err = new Error('services hold the database(s); stop them or use --data-dir on a copy');
      err.exitCode = 3;
      err.cause = cause;
      throw err;
    }
  }

  function brainApply(dir, { backup }) {
    const file = brainFile(dir);
    if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file), { recursive: true });
    const d = new Database(file);
    try {
      const runner = brain.__migrationRunnerForCli(dir);
      const isFresh = d.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;
      const prevFlag = process.env.CTM_MIGRATE_BACKUP;
      if (!backup) process.env.CTM_MIGRATE_BACKUP = '0';
      let result;
      try {
        if (isFresh) {
          result = runner.apply(d, { isFresh: true });
        } else {
          // Mirrors initDb()'s non-fresh branch: createTables() unconditionally first,
          // then the runner's forward-migration walk. See __migrationRunnerForCli's doc
          // comment in packages/agent/brain.js.
          runner.ensureBaselineTables(d);
          result = runner.apply(d, { isFresh: false });
        }
      } finally {
        if (!backup) {
          if (prevFlag === undefined) delete process.env.CTM_MIGRATE_BACKUP;
          else process.env.CTM_MIGRATE_BACKUP = prevFlag;
        }
      }
      return { name: 'memda-brain', file, ...result };
    } finally {
      d.close();
    }
  }

  function telemetryApply(dir, { backup }) {
    const file = telemetryFile(dir);
    const existedBefore = fs.existsSync(file);
    let backupPath = null;
    if (backup && existedBefore) backupPath = vacuumBackupFile(Database, file, path.join(dir, 'backups'), 'memda-telemetry');
    if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file), { recursive: true });
    const d = new Database(file);
    try {
      const isFresh = d.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;
      const runner = telemetrySchema.createTelemetryMigrationRunner();
      const result = runner.apply(d, { isFresh });
      return { name: 'memda-telemetry', file, backupPath, ...result };
    } finally {
      d.close();
    }
  }

  function readRawSchemaVersion(file) {
    const d = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const row = d.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
      return row ? parseInt(row.value, 10) : 0;
    } catch {
      return 0; /* expected: fresh/pre-settings-table db reads as 0 */
    } finally {
      d.close();
    }
  }

  // Runner-access choice for ctm --apply: calls db.js's OWN initDb() — the exact
  // function the CTM server boots with (createTables + runMigrations ->
  // migrateSchemaIfNeeded(), same halt-on-first-failure MigrationFailedError contract
  // tests/migration-ladder-halt.test.js drives) — not a reconstruction. CTM_DATA_DIR was
  // set above, before db.js was required, so DEFAULT_DB_PATH/backups/domain-split paths
  // inside db.js all resolve under the same --data-dir.
  function ctmApply(dir, { backup }) {
    const file = ctmFile(dir);
    const existedBefore = fs.existsSync(file);
    let backupPath = null;
    if (backup && existedBefore) backupPath = vacuumBackupFile(Database, file, path.join(dir, 'backups'), 'ctm');
    const beforeVersion = existedBefore ? readRawSchemaVersion(file) : 0;
    let thrown = null;
    try {
      ctm.initDb(file);
    } catch (err) {
      thrown = err;
    }
    let afterVersion = beforeVersion;
    try {
      if (ctm.getDbPath && ctm.getDbPath()) afterVersion = ctm._getSchemaVersionOnHandle(ctm.getDb());
    } catch {
      /* expected: leave afterVersion at beforeVersion if the handle is unusable post-failure */
    }
    try {
      if (ctm.getDbPath && ctm.getDbPath()) ctm.closeDb({ checkpointMode: 'NONE' });
    } catch {
      /* expected: best-effort close, CLI is exiting regardless */
    }
    if (thrown) {
      const err = new Error(`ctm apply failed: ${thrown.message}`);
      err.cause = thrown;
      throw err;
    }
    return { name: 'ctm', file, backupPath, from: beforeVersion, to: afterVersion };
  }

  // --- Campaigns (read-only) ---
  function readCampaigns(dir) {
    const campaigns = {};
    const ctmDbFile = ctmFile(dir);
    if (fs.existsSync(ctmDbFile)) {
      const d = new Database(ctmDbFile, { readonly: true, fileMustExist: true });
      try {
        const hasSplitTable = d.prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_domain_split_state'"
        ).get();
        campaigns.ctmDomainSplit = hasSplitTable
          ? d.prepare('SELECT domain, phase FROM ctm_domain_split_state').all()
          : { note: 'ctm_domain_split_state table absent (domain split not reached)' };

        const hasMigState = d.prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_migration_state'"
        ).get();
        campaigns.conversationMigrationState = hasMigState
          ? d.prepare(
            'SELECT provider, phase, cursor, compared_count, accepted_count, error_count, last_error, completed_at, updated_at FROM conversation_migration_state'
          ).all()
          : { note: 'conversation_migration_state table absent' };
      } finally {
        d.close();
      }
    } else {
      campaigns.ctmDomainSplit = { note: 'ctm db absent' };
      campaigns.conversationMigrationState = { note: 'ctm db absent' };
    }

    try {
      campaigns.conversationStorageV2Journal = ctmMigrationLib.readAutomaticConversationMigrationStatus({
        ctmDbPath: ctmDbFile,
        controlDir: path.join(dir, '.conversation-storage-v2'),
      });
    } catch (err) {
      campaigns.conversationStorageV2Journal = { note: `unavailable: ${err.message}` };
    }

    const brainDbFile = brainFile(dir);
    if (fs.existsSync(brainDbFile)) {
      const d = new Database(brainDbFile, { readonly: true, fileMustExist: true });
      try {
        const hasKv = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_store'").get();
        campaigns.memdaKvMarkers = hasKv
          ? Object.fromEntries(
            d.prepare("SELECT key, value FROM kv_store WHERE key IN ('uuid_migrate_applied','db_optimize_fts_shape')").all()
              .map((r) => [r.key, r.value])
          )
          : { note: 'kv_store table absent' };
      } finally {
        d.close();
      }
    } else {
      campaigns.memdaKvMarkers = { note: 'memda brain db absent' };
    }

    return campaigns;
  }

  function emit(obj, json) {
    if (json) {
      process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${formatText(obj)}\n`);
  }

  function formatText(value, indent = '') {
    if (Array.isArray(value)) {
      if (value.length === 0) return '(none)';
      return value.map((v) => `${indent}- ${formatText(v, `${indent}  `).trimStart()}`).join('\n');
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value);
      if (entries.length === 0) return '{}';
      return entries
        .map(([k, v]) => {
          const rendered = formatText(v, `${indent}  `);
          const multiline = rendered.includes('\n');
          return `${indent}${k}: ${multiline ? `\n${rendered}` : rendered}`;
        })
        .join('\n');
    }
    return String(value);
  }

  try {
    if (cli.command === 'status') {
      const databases = {};
      for (const name of selected) databases[name] = statusFor(name, dataDir);
      const campaigns = readCampaigns(dataDir);
      emit({ dataDir, betterSqlite3Source, databases, campaigns }, cli.json);
      const anyPending = Object.values(databases).some((s) => (s.pending || []).length > 0);
      process.exit(anyPending ? 2 : 0);
      return;
    }

    if (cli.command === 'dry-run') {
      const databases = {};
      for (const name of selected) {
        const st = statusFor(name, dataDir);
        databases[name] = {
          ...st,
          plan: (st.pending || []).map((v) => ({ version: v, label: `v${v}` })),
          backupPlan: st.exists ? { dir: path.join(dataDir, 'backups') } : null,
        };
      }
      emit({ dataDir, databases }, cli.json);
      process.exit(0);
      return;
    }

    if (cli.command === 'backup') {
      const files = collectFiles(selected, dataDir);
      assertOffline(files);
      const results = {};
      for (const f of files) {
        if (!fs.existsSync(f.file)) {
          results[f.name] = { file: f.file, exists: false, backupPath: null };
          continue;
        }
        results[f.name] = { file: f.file, exists: true, backupPath: vacuumBackupFile(Database, f.file, path.join(dataDir, 'backups'), f.name) };
      }
      emit({ dataDir, backups: results }, cli.json);
      process.exit(0);
      return;
    }

    if (cli.command === 'apply') {
      const files = collectFiles(selected, dataDir);
      assertOffline(files);
      const backup = !cli.noBackup;
      const results = {};
      for (const name of selected) {
        if (name === 'memda-brain') results[name] = brainApply(dataDir, { backup });
        else if (name === 'memda-telemetry') results[name] = telemetryApply(dataDir, { backup });
        else results[name] = ctmApply(dataDir, { backup });
      }
      emit({ dataDir, results }, cli.json);
      process.exit(0);
      return;
    }

    printUsage();
    process.exit(1);
  } catch (err) {
    if (err && err.exitCode === 3) {
      process.stderr.write(`${err.message}\n`);
      process.exit(3);
      return;
    }
    process.stderr.write(`Error: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  }
}

main();
