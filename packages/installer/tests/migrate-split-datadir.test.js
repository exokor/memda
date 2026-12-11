'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// THE PINNED DATA DIR (packages/installer/lib/migrate/files.js `pinnedDataDirPlan`).
//
// A legacy service unit may pin its data dir OUTSIDE `<home>/data`
// (`CTM_DATA_DIR=<home>/live-data`, the split layout). The layout
// resolves that directory (layout-source.js `dataDir`) and the CENSUS reads it, so a database the pin
// put there is a database the run must MIGRATE -- but the file plan's own `areas` walk only ever
// looked at `<srcRoot>/data`, so such a database rode the parent `live-data` copy as a byte snapshot:
// it arrived under `<target>/live-data/` with its `jsonl_path` cells still spelling the legacy source
// paths, and the new build (no pin, data dir `<target home>/data`) never opened it.
//
// What this file pins, all of it read off the run's own result object:
//
//   (1) MIGRATED, NOT SNAPSHOTTED. The database the pin put under `live-data/` is planned as its own
//       `db` entry, written to `<target>/data/<mapped name>`, and NO byte snapshot of it exists under
//       `<target>/live-data/`. In both layouts (flat: the pin names `<home>/data`, so nothing changes;
//       split: the pin names `<home>/live-data`) and in both brand pairs.
//   (2) THE CENSUS, THE ENGINE AND VERIFY AGREE. Every database the census reads (`censusDataDir` on
//       the layout's data dir) is named by `result.dbs` -- migrated, never silently snapshotted.
//   (3) TWO COPIES OF ONE DATABASE REFUSE. A name that is a NON-EMPTY database under BOTH
//       `<home>/data` and the pinned dir refuses (exit 1), naming the database and the two DIRECTORY
//       names only and printing no row data.
//   (4) A 0-BYTE LEFTOVER IS NOT A DATABASE. The same name under `<home>/data` with 0 bytes is
//       ARCHIVED (`<target>/legacy-archive/data/<name>`), never handed to the engine, and the pinned
//       file is the one migrated.
//   (5) THE PINNED DATABASE'S LOG RIDES THE DATABASE. A pinned `core.db` whose LAST COMMITTED ROW IS
//       ONLY IN ITS `-wal` arrives complete in `<target>/data/<core db>` (the engine reads the database
//       through a staged copy of the db PLUS its `-wal`, `VACUUM INTO`), and its `-wal`/`-shm`/
//       `-journal` siblings are not byte-copied under `<target>/live-data/` by the parent's copy.
//
// Safety: the fixtures are SYNTHETIC, under `fs.mkdtempSync(os.tmpdir())` and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no ~/.claude, no ~/.codex, no service, no port, no network. Every id is
// INVENTED and every name is DERIVED from brand.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { censusDataDir } = require('../lib/migrate/census');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILE_CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

// The export's brand pair, built the way the other migrate tests build it.
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRANDS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

const PREFIX = LEGACY.identityPrefix;
const LIVE_DATA_DIR_NAME = 'live-data';
const DATA_DIR_NAME = 'data';
const SESSIONS_DIR_NAME = 'sessions';

// INVENTED uuids (never a real session id).
const U = Array.from({ length: 4 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);

function renamedColumns(m) {
  const dbs = {};
  for (const [file, entry] of Object.entries(COLUMNS.dbs)) {
    const tables = {};
    for (const [table, decl] of Object.entries(entry.tables)) {
      if (decl === 'derived') { tables[m.mapName(table)] = decl; continue; }
      const columns = {};
      for (const [column, cls] of Object.entries(decl)) columns[m.mapName(column)] = cls;
      tables[m.mapName(table)] = columns;
    }
    dbs[m.mapName(file)] = { tables };
  }
  return { ...COLUMNS, dbs };
}

function renamedFiles(m) {
  const rename = (names) => Object.fromEntries(Object.entries(names || {}).map(([name, action]) => [m.mapName(name), action]));
  return {
    schema: FILE_CLASSES.schema,
    home: rename(FILE_CLASSES.home),
    data: rename(FILE_CLASSES.data),
    nested: FILE_CLASSES.nested,
    patterns: (FILE_CLASSES.patterns || []).map((pattern) => ({ ...pattern, match: m.mapName(pattern.match) })),
  };
}

const ddlFor = (dbKey, table, pk) => {
  const columns = Object.keys(COLUMNS.dbs[dbKey].tables[table]);
  assert.ok(columns.includes(pk), `${table}.${pk} is not a manifest column`);
  return `CREATE TABLE "${table}" (${columns.map((name) => (name === pk ? `"${name}" TEXT PRIMARY KEY` : `"${name}" TEXT`)).join(', ')})`;
};

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

const transcriptLine = (sessionId) => JSON.stringify({
  type: 'session_meta', provider: LEGACY.stateDirId, version: `${LEGACY.stateDirId}-jsonl-v1`, sessionId,
  agentKind: '', cwd: '', label: '',
}) + '\n';

// The two databases the run has to migrate, with one `jsonl_path` cell each naming the transcript that
// lives under `<home>/sessions` (a directory the consolidation step leaves in place, so this file
// measures the DATA-DIR question and nothing else).
function seedDatabases(dir, transcript, { skip = false } = {}) {
  const core = new DatabaseSync(path.join(dir, 'core.db'));
  core.exec(ddlFor('core.db', 'agent_sessions', 'agent_session_id'));
  core.exec(ddlFor('core.db', 'ctm_sessions', 'id'));
  core.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "ctm_session_id", "jsonl_path") VALUES (?, ?, ?)')
    .run(`${PREFIX}${U[0]}`, U[0], transcript);
  core.prepare('INSERT INTO "ctm_sessions" ("id", "provider", "project_path") VALUES (?, ?, ?)')
    .run(U[1], LEGACY.stateDirId, path.dirname(transcript));
  core.close();
  if (skip) return;
  const tm = new DatabaseSync(path.join(dir, 'task-manager.db'));
  tm.exec(ddlFor('task-manager.db', 'transcript_files', 'jsonl_path'));
  tm.prepare('INSERT INTO "transcript_files" ("jsonl_path", "agent_session_id") VALUES (?, ?)')
    .run(transcript, `${PREFIX}${U[0]}`);
  tm.close();
}

// (5) A WAL database whose extra rows live ONLY in its `-wal`: built by a live writer, with the main
// file and the `-wal` copied out while that writer still holds them and the writer closed LAST -- so the
// fixture keeps a `-wal` that still holds committed rows and no open handle (the shape a stopped or
// killed install is left with; the same construction migrate-wal-source.test.js uses). The `-shm` is
// removed, as a cleanly stopped writer leaves none.
function writeWalDatabase(file, { scratchDir, exec }) {
  const live = path.join(scratchDir, `${path.basename(file)}-live`, path.basename(file));
  fs.mkdirSync(path.dirname(live), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, live);
  const writer = new DatabaseSync(live);
  try {
    writer.exec('PRAGMA journal_mode=WAL');
    writer.exec('PRAGMA wal_autocheckpoint=0');
    exec(writer);
    assert.ok(fs.existsSync(`${live}-wal`), 'the fixture writer left a WAL beside its database');
    for (const suffix of ['', '-wal']) fs.copyFileSync(`${live}${suffix}`, `${file}${suffix}`);
  } finally {
    writer.close();
  }
  fs.rmSync(`${file}-shm`, { force: true });
  return file;
}

// ── the fixture ───────────────────────────────────────────────────────────────────────────────────
//
//   <base>/example-home/<LEGACY home dir>              the legacy home (--from)
//   .../sessions/<id>.jsonl                            the transcript the cells name
//   <base>/example-target                              the new HOME (--home)
//
// `layout` picks where the legacy unit's pin put the data dir:
//   * 'flat'  -- `<home>/data` (the default; the pin names the default, so nothing changes);
//   * 'split' -- `<home>/live-data` (the pinned layout).
// `core` seeds the DEFAULT data dir's own `core.db` beside the pinned one:
//   * 'absent'    -- nothing there (the pinned file is the only database of that name);
//   * 'non-empty' -- a real database (the two-copies refusal);
//   * 'zero'      -- a 0-byte leftover (not a database, so it is archived, not migrated).
function fixture(t, { layout = 'split', core = 'absent' } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-split-datadir-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const machineHome = path.join(base, 'example-home');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const toHome = path.join(base, 'example-target');
  const pinnedDir = layout === 'split' ? path.join(sourceRoot, LIVE_DATA_DIR_NAME) : path.join(sourceRoot, DATA_DIR_NAME);
  const defaultDir = path.join(sourceRoot, DATA_DIR_NAME);
  const sessionsDir = path.join(sourceRoot, SESSIONS_DIR_NAME);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(pinnedDir, { recursive: true });
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  const transcript = write(path.join(sessionsDir, `${PREFIX}${U[0]}.jsonl`), transcriptLine(`${PREFIX}${U[0]}`));

  // The legacy service definition: HOME plus the data-dir pin, and NO sessions-dir key.
  const unitPath = path.join(machineHome, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  write(unitPath, [
    '[Unit]', 'Description=legacy ctm', '', '[Service]',
    `Environment=HOME=${machineHome}`,
    `Environment=CTM_DATA_DIR=${pinnedDir}`,
    `Environment=${LEGACY.brainDataDirEnv}=${pinnedDir}`,
    'Restart=on-failure', '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n'));

  // The pinned data dir: the two databases, the brain and its identity file, and the `.env` an --apply
  // needs (an assumed default refuses).
  seedDatabases(pinnedDir, transcript);
  const brain = new DatabaseSync(path.join(pinnedDir, LEGACY.brainDbFile));
  brain.exec('CREATE TABLE "brain_local_seq" (id TEXT, next_seq INTEGER)');
  brain.prepare('INSERT INTO "brain_local_seq" (id, next_seq) VALUES (?, ?)').run('brain', 7);
  brain.close();
  write(path.join(pinnedDir, LEGACY.brainIdentityFile), `${JSON.stringify({ instanceId: `${PREFIX}example-box-0001`, createdAt: '2026-01-01T00:00:00Z' })}\n`);
  write(path.join(pinnedDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  // The DEFAULT data dir's own `core.db` (the case only the split layout can have).
  if (layout === 'split' && core !== 'absent') {
    if (core === 'zero') write(path.join(defaultDir, 'core.db'), '');
    else seedDatabases(defaultDir, transcript, { skip: true });
  }

  return { base, machineHome, sourceRoot, toHome, pinnedDir, defaultDir, sessionsDir, unitPath, transcript };
}

const targetRoot = (f) => path.join(f.toHome, CURRENT.homeDirName);
const targetSessionsDir = (f) => path.join(targetRoot(f), SESSIONS_DIR_NAME);

function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function applyOptions(f, { brand = BRANDS[0].brand, extra = {} } = {}) {
  const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
  return {
    from: f.sourceRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    brand,
    unitPath: f.unitPath,
    manifests: { columns: renamedColumns(m), files: renamedFiles(m) },
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: supervisorStoppedExec,
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
    ...extra,
  };
}

const readColumn = (dbPath, table, column) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT "${column}" AS v FROM "${table}" ORDER BY rowid`).all().map((row) => row.v);
  } finally {
    db.close();
  }
};

// ── (1)+(2) migrated, and the census agrees ───────────────────────────────────────────────────────

for (const layout of ['flat', 'split']) {
  for (const { label, brand } of BRANDS) {
    test(`the layout's data-dir databases are migrated into <target>/data (${layout} layout, ${label} brand)`, async (t) => {
      const f = fixture(t, { layout });
      const result = await runMigrate(applyOptions(f, { brand }));
      assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
      assert.equal(result.exitCode, 0, result.refusals.join('\n'));
      assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

      // Both databases are MIGRATED into `<target home>/data` and their cells name the target path.
      const core = path.join(targetRoot(f), DATA_DIR_NAME, 'core.db');
      const tm = path.join(targetRoot(f), DATA_DIR_NAME, 'task-manager.db');
      for (const file of [core, tm]) assert.ok(fs.existsSync(file), `the run migrated ${path.basename(file)}`);
      const expected = path.join(targetSessionsDir(f), `${PREFIX}${U[0]}.jsonl`);
      for (const [file, table] of [[core, 'agent_sessions'], [tm, 'transcript_files']]) {
        assert.deepEqual(readColumn(file, table, 'jsonl_path'), [expected], `${path.basename(file)} names the carried transcript`);
      }
      assert.deepEqual(readColumn(core, 'ctm_sessions', 'project_path'), [targetSessionsDir(f)], 'the directory cell is consolidated');

      // (2) the census, the engine and verify agree: every database the CENSUS reads off the layout's
      // data dir is a database `result.dbs` names -- migrated, never silently byte-snapshotted.
      const m = createMaps({ legacy: brand.legacy, current: brand.current, fromHome: f.machineHome, toHome: f.toHome });
      const census = censusDataDir({ dataDir: f.pinnedDir, classes: renamedColumns(m), brand });
      assert.equal(census.ok, true, 'the census is clean');
      const censused = census.dbs.filter((db) => db.tables > 0).map((db) => db.dbFile);
      assert.ok(censused.length > 0, 'the census read at least one database');
      const migrated = new Set(result.dbs.map((item) => item.file));
      for (const name of censused) assert.ok(migrated.has(name), `result.dbs names the censused database ${name}: ${JSON.stringify([...migrated])}`);

      // Nothing of either database is left as a byte snapshot beside the pinned dir.
      if (layout === 'split') {
        for (const name of ['core.db', 'task-manager.db']) {
          assert.equal(fs.existsSync(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, name)), false, `no byte snapshot of ${name} under <target>/${LIVE_DATA_DIR_NAME}`);
        }
      }
    });
  }
}

// ── (3) two non-empty copies of one database: the pinned copy is ACTIVE, the twin is archived ─────

for (const { label, brand } of BRANDS) {
  test(`a database that is non-empty under both data dirs keeps the pinned copy active and archives the twin (${label} brand)`, async (t) => {
    const f = fixture(t, { layout: 'split', core: 'non-empty' });
    const result = await runMigrate(applyOptions(f, { brand }));
    // a divergent pair NEVER refuses. The pinned (live-data) copy is the one the running
    // service wrote, so it is the ACTIVE one; the `<home>/data` twin is archived, never dropped.
    assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));

    // The active copy is the pinned one, migrated as a `db` entry into `<target>/data/`, and it holds
    // the pinned database's own row (its `jsonl_path` cell rewritten to the carried transcript).
    const active = path.join(targetRoot(f), DATA_DIR_NAME, 'core.db');
    assert.ok(fs.existsSync(active), 'the pinned database is migrated into <target>/data');
    assert.ok(fs.statSync(active).size > 0, 'and it is not empty');
    assert.deepEqual(readColumn(active, 'agent_sessions', 'agent_session_id'), [`${PREFIX}${U[0]}`]);
    assert.deepEqual(readColumn(active, 'agent_sessions', 'jsonl_path'), [path.join(targetSessionsDir(f), `${PREFIX}${U[0]}.jsonl`)]);

    // The `<home>/data` twin is ARCHIVED byte for byte under the clash area, and it is still a readable
    // SQLite database holding its own rows (a snapshot, not a rewritten copy).
    const archived = path.join(targetRoot(f), 'legacy-archive', 'data-clash', DATA_DIR_NAME, 'core.db');
    assert.ok(fs.existsSync(archived), `the twin is archived at ${archived}`);
    assert.ok(fs.statSync(archived).size > 0, 'the archive holds the twin byte for byte');
    assert.deepEqual(readColumn(archived, 'agent_sessions', 'agent_session_id'), [`${PREFIX}${U[0]}`], 'the archived twin still opens and holds its rows');

    // No byte snapshot of the pinned database is left beside it under `<target>/live-data/`.
    assert.equal(fs.existsSync(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, 'core.db')), false, 'no byte snapshot beside the pinned dir');

    // The count line records the pair: DIVERGENT, with the twin replaced into the archive. Counts only,
    // never a file name.
    const summary = formatMigrate(result);
    assert.match(summary, /^ {2}live-data core\.db: carried=1 identical=0 prefix=0 divergent=1 archived=1$/m, summary);
    assert.match(summary, /^ {2}live-data adopted: carried=\d+ identical=\d+ prefix=\d+ replaced=1 divergent=1$/m, summary);
    assert.equal(summary.includes(PREFIX + U[0]), false, 'no row data is printed');
    // The source is untouched on both sides.
    assert.ok(fs.statSync(path.join(f.pinnedDir, 'core.db')).size > 0);
    assert.ok(fs.statSync(path.join(f.defaultDir, 'core.db')).size > 0);
  });
}

// ── (4) a 0-byte leftover is archived, not migrated ───────────────────────────────────────────────

for (const { label, brand } of BRANDS) {
  test(`a 0-byte leftover in the default data dir is archived and the pinned database is migrated (${label} brand)`, async (t) => {
    const f = fixture(t, { layout: 'split', core: 'zero' });
    assert.equal(fs.statSync(path.join(f.defaultDir, 'core.db')).size, 0, 'the default side really is a 0-byte leftover');
    const result = await runMigrate(applyOptions(f, { brand }));
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

    // The PINNED file is the one migrated (it is the one that holds bytes), with its cell rewritten.
    const core = path.join(targetRoot(f), DATA_DIR_NAME, 'core.db');
    assert.ok(fs.existsSync(core), 'the pinned database is migrated');
    assert.ok(fs.statSync(core).size > 0, 'the migrated database is not empty');
    assert.deepEqual(readColumn(core, 'agent_sessions', 'jsonl_path'), [path.join(targetSessionsDir(f), `${PREFIX}${U[0]}.jsonl`)]);

    // The leftover is ARCHIVED under the legacy-home-relative path the data dir spells, and is not a
    // database any more (no schema, zero bytes).
    const archived = path.join(targetRoot(f), 'legacy-archive', DATA_DIR_NAME, 'core.db');
    assert.ok(fs.existsSync(archived), `the leftover is archived at ${archived}`);
    assert.equal(fs.statSync(archived).size, 0, 'the archive holds the leftover byte for byte');
    assert.equal(fs.existsSync(path.join(targetRoot(f), LIVE_DATA_DIR_NAME, 'core.db')), false, 'no byte snapshot beside it');
  });
}

// ── (5) a pinned WAL database: its log's committed rows arrive, its log does not ───────────────────

for (const { label, brand } of BRANDS) {
  test(`a pinned database whose last row is only in its -wal is migrated whole and its sidecars are not copied (${label} brand)`, async (t) => {
    const f = fixture(t, { layout: 'split' });
    // The pinned `core.db` again, this time written by a live WAL writer: the ordinary row is in the
    // main file, the EXTRA row is still only in the log when the fixture copies the pair out.
    const walRow = `${PREFIX}${U[2]}`;
    writeWalDatabase(path.join(f.pinnedDir, 'core.db'), {
      scratchDir: path.join(f.base, 'wal-scratch'),
      exec: (writer) => {
        writer.prepare('INSERT INTO "agent_sessions" ("agent_session_id", "ctm_session_id", "jsonl_path") VALUES (?, ?, ?)')
          .run(walRow, U[2], f.transcript);
        writer.prepare('INSERT INTO "ctm_sessions" ("id", "provider", "project_path") VALUES (?, ?, ?)')
          .run(U[3], LEGACY.stateDirId, path.dirname(f.transcript));
      },
    });
    // A stopped install's leftover journal beside the pinned database (its `-shm`, which a clean stop
    // removes, is absent by construction -- the `-wal` is the one that holds the committed row).
    write(path.join(f.pinnedDir, 'core.db-journal'), 'stale rollback journal\n');

    // The fixture really is the shape under test: the row is in the LOG and not yet in the main file.
    assert.ok(fs.existsSync(path.join(f.pinnedDir, 'core.db-wal')), 'the pinned database has a live WAL');
    assert.equal(fs.readFileSync(path.join(f.pinnedDir, 'core.db')).includes(walRow), false, 'the last row is only in the WAL');
    assert.equal(fs.readFileSync(path.join(f.pinnedDir, 'core.db-wal'), 'utf8').includes(walRow), true, 'and the WAL really holds it');

    const result = await runMigrate(applyOptions(f, { brand }));
    assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));

    // The migrated database holds BOTH rows: the engine reads the source through a staged copy of the db
    // plus its `-wal` (`VACUUM INTO`), so the committed page the main file did not yet hold arrives.
    const core = path.join(targetRoot(f), DATA_DIR_NAME, 'core.db');
    const expected = path.join(targetSessionsDir(f), `${PREFIX}${U[0]}.jsonl`);
    assert.deepEqual(readColumn(core, 'agent_sessions', 'agent_session_id'), [`${PREFIX}${U[0]}`, walRow]);
    assert.deepEqual(readColumn(core, 'agent_sessions', 'jsonl_path'), [expected, expected]);
    assert.deepEqual(readColumn(core, 'ctm_sessions', 'id').sort(), [U[1], U[3]].sort());

    // Its `-wal`/`-shm`/`-journal` siblings are NOT byte-copied beside the parent's copy under
    // `<target>/live-data/`: the migrated database under `<target>/data/` is the one consistent file.
    const liveDst = path.join(targetRoot(f), LIVE_DATA_DIR_NAME);
    const strays = fs.existsSync(liveDst) ? fs.readdirSync(liveDst).filter((name) => name.startsWith('core.db')) : [];
    assert.deepEqual(strays, [], `no core.db sidecar or snapshot under <target>/${LIVE_DATA_DIR_NAME}: ${JSON.stringify(strays)}`);
    assert.equal(fs.existsSync(path.join(targetRoot(f), DATA_DIR_NAME, 'core.db-wal')), false, 'no -wal beside the migrated database');
    assert.equal(fs.existsSync(path.join(f.pinnedDir, 'core.db-wal')), true, 'the source WAL is left exactly where it was');
  });
}
