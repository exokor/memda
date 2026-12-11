'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrator never writes a byte under `--from`, and a WAL-mode legacy home is the
// shape EVERY real install has (`PRAGMA journal_mode = WAL` is persistent in the database file header,
// `packages/ctm/db/parts/03-write-lock.js`:219,818).
//
// The defect this file pins: verify.js's `verifyDb()` opened the REAL source database read-only
// (index.js hands it `item.srcPath || <fromDataDir>/<file>`), and a read-only open of a WAL database
// CREATES `<db>-wal`/`<db>-shm` beside it -- so the run wrote into the home it was only supposed to
// read, and its own file accounting (a walk of the source at the end of the run, files-manifest.js)
// then refused the run it had just corrupted: the walk reported source files the copy never reached
// (the newly-created `-shm`/`-wal` sidecars beside each database) and refused the run.
//
// The same home in `journal_mode=DELETE` applies cleanly, which is what isolates the journal mode as
// the cause. `census.js` and `engine.js` already stage a private copy of every source database before
// opening it; `verifyDb` and provider-keys.js's plan-stage read did not.
//
// What is pinned here: (a) a WAL home applies; (b) the source tree is byte-identical afterwards (same
// file set, same sha256 AND mtime for every file); (c) rows that lived ONLY in a `-wal` reach the
// target; (d) both layouts layout-source.js resolves (flat and split); (e) a sidecar beside a file that
// is NOT a migrated database is still unaccounted, so the sidecar rule is not a blanket exemption.
//
// Safety: every fixture is SYNTHETIC and built under `fs.mkdtempSync(os.tmpdir())`, asserted before the
// first write; nothing here opens, lists or writes a real data home or state/cache dir, no port is
// bound, no service is started and no network call is made (the run's own service/exec/integration seams are injected). Fixture names are
// invented, and every brand-spelled expectation comes from ../lib/brand.js -- never a literal -- because
// this file is published and the oss export renames the CURRENT brand.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const mapsModule = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');

const DATA_DIR_NAME = 'data';
// layout-source.js resolves the real installs' brain dir (`MEMDA_DATA_DIR=<home>/live-data`) from this
// one candidate name beside the data dir; it spells no brand, so it is safe in the exported tree.
const LIVE_DATA_DIR_NAME = 'live-data';
// A manifest-named database beside the brain, so a run has more than one database to verify (and so a
// sidecar rule can be shown not to be a blanket exemption).
const OTHER_DB = 'usage.db';
const OTHER_DB_TABLE = 'usage_calls';
// The two settings a real `--apply` needs stated (pinned-defaults.js refuses an assumed default):
// TEST-NET hosts only; nothing resolves or connects.
const ENV_PINS = 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n';
// A data-level file no manifest treats as a database, for the "not a planned database" case.
const PLAIN_FILE = 'machine-pool.json';
const WAL_ONLY_NOTE = 'a note that was still only in the WAL';
const WAL_ONLY_CALL = 'wal-only-call';

// --- the source tree's own signature: names, modes, sizes, mtimes and bytes ------------------------

function listing(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${relPath}/ ${stat.mode & 0o777} ${stat.mtimeMs}`);
        walk(full, relPath);
      } else {
        out.push(`${relPath} ${stat.mode & 0o777} ${stat.size} ${stat.mtimeMs} `
          + crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
      }
    }
  };
  walk(root, '');
  return out;
}

// A WAL database whose rows live ONLY in its `-wal`: it is built by a live writer, the main file and
// the `-wal` are copied out while that writer still holds them (exactly what a reader of a WAL database
// does), and the writer is closed LAST -- so the fixture keeps a `-wal` that still holds committed rows
// and no open handle, the shape a stopped (or killed) install is left with.
function writeWalDatabase(file, { scratchDir, ddl = null, rows = [] } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const live = path.join(scratchDir, `${path.basename(file)}-live`, path.basename(file));
  fs.mkdirSync(path.dirname(live), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, live);
  const writer = new DatabaseSync(live);
  try {
    writer.exec('PRAGMA journal_mode=WAL');
    writer.exec('PRAGMA wal_autocheckpoint=0');
    if (ddl) writer.exec(ddl);
    for (const row of rows) writer.prepare(row.sql).run(...row.args);
    assert.ok(fs.existsSync(`${live}-wal`), 'the fixture writer left a WAL beside its database');
    for (const suffix of ['', '-wal']) fs.copyFileSync(`${live}${suffix}`, `${file}${suffix}`);
  } finally {
    writer.close();
  }
  fs.rmSync(`${file}-shm`, { force: true });
  return file;
}

function readAll(file, sql) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

/**
 * A synthetic legacy install whose databases are WAL, in one of the two layouts layout-source.js
 * resolves. Everything here is built by tests/fixtures/synthetic-home.js (a home the manifests
 * classify completely), with the journal mode and the WAL-only rows added on top.
 *
 *   flat   <src home>/data/<brain>        the real brain (WAL)
 *   split  <src home>/live-data/<brain>   the real brain (WAL), with a 0-byte <data>/<brain> leftover
 */
function fixture(t, { layout = 'flat' } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-wal-')));
  assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()), 'the fixture root is under os.tmpdir()');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const home = buildRealShapedHome({ base });
  const scratchDir = path.join(base, 'wal-scratch');
  fs.mkdirSync(scratchDir, { recursive: true });

  const liveDataDir = path.join(home.srcRoot, LIVE_DATA_DIR_NAME);
  let brainPath = home.brainPath;
  if (layout === 'split') {
    fs.mkdirSync(liveDataDir, { recursive: true });
    brainPath = path.join(liveDataDir, LEGACY.brainDbFile);
    fs.renameSync(home.brainPath, brainPath);
    // The legacy install's data-dir leftover: a 0-byte file is not a brain, so it is carried.
    fs.writeFileSync(home.brainPath, '');
  }

  // The WAL-only rows: one in the brain, one in the other manifest database.
  writeWalDatabase(brainPath, {
    scratchDir,
    rows: [{ sql: 'INSERT INTO memories (source, subject, content, importance) VALUES (?, ?, ?, ?)', args: ['example-source', 'a WAL note', WAL_ONLY_NOTE, 3] }],
  });
  writeWalDatabase(path.join(home.dataDir, OTHER_DB), {
    scratchDir,
    ddl: `CREATE TABLE ${OTHER_DB_TABLE} (call_key TEXT, session_id TEXT, ts TEXT, model TEXT, cost_micros INTEGER)`,
    rows: [{ sql: `INSERT INTO ${OTHER_DB_TABLE} (call_key, session_id, ts, model, cost_micros) VALUES (?, ?, ?, ?, ?)`, args: [WAL_ONLY_CALL, 'wal-only-session', '2026-01-01T00:00:00Z', 'example-model', 1] }],
  });

  fs.writeFileSync(path.join(home.dataDir, '.env'), ENV_PINS);
  // The legacy checkout the pinned defaults are read from (their telemetry/feedback default comes out of
  // it): the product directory name is the brand map's own spelling, never a literal.
  const productDir = path.join(home.legacySource, LEGACY.spellings[8]);
  fs.mkdirSync(productDir, { recursive: true });
  fs.writeFileSync(path.join(productDir, 'package.json'), '{ "name": "legacy" }\n');

  fs.rmSync(scratchDir, { recursive: true, force: true });
  return { ...home, base, brainPath, layout };
}

// A real `--apply` with every seam that leaves this process injected: no service is started, no
// client config is written, no system command runs. `homedir` is the fixture HOME, so the run does not
// consider itself the owner of this machine's service.
function applyOptions(f, extra = {}) {
  return {
    from: f.srcRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    platform: 'linux',
    port: 4599,
    legacySource: f.legacySource,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(f.base),
    ...extra,
  };
}

const targetMaps = (f) => mapsModule.createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.fromHome, toHome: f.toHome });
const targetDataDir = (f) => path.join(f.toHome, CURRENT.homeDirName, DATA_DIR_NAME);
const targetDb = (f, name) => path.join(targetDataDir(f), targetMaps(f).mapName(name));

// ------------------------------------------------------------------------------------------------
// (a) + (b) + (c) + (d): a WAL home applies, the source is untouched, the WAL-only rows arrive
// ------------------------------------------------------------------------------------------------

for (const layout of ['flat', 'split']) {
  test(`${layout}: a WAL home applies, the source is byte-identical, and WAL-only rows reach the target`, async (t) => {
    const f = fixture(t, { layout });
    const before = listing(f.srcRoot);
    // The fixture really is the shape under test: the databases are WAL and a `-wal` holds rows the
    // main file does not.
    assert.ok(fs.existsSync(`${f.brainPath}-wal`), 'the brain is a WAL database with a live log');
    assert.ok(fs.existsSync(path.join(f.dataDir, `${OTHER_DB}-wal`)), 'the other database is WAL too');

    const result = await runMigrate(applyOptions(f));

    assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
    assert.equal(result.ok, true);
    assert.equal(result.verify.ok, true, JSON.stringify(result.verify));
    assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));

    // (b) the source tree is byte-identical: same file set (no `-wal`/`-shm` added under --from), same
    // mode, size, mtime and sha256 for every file, and no directory mtime moved with them.
    assert.deepEqual(listing(f.srcRoot), before, 'not one byte, name, mode or mtime of the source changed');

    // (c) the rows that lived only in the `-wal` are in the migrated copy.
    const migratedBrain = readAll(targetDb(f, LEGACY.brainDbFile), 'SELECT content FROM memories');
    assert.ok(migratedBrain.some((row) => row.content === WAL_ONLY_NOTE), JSON.stringify(migratedBrain));
    const migratedCalls = readAll(targetDb(f, OTHER_DB), `SELECT call_key FROM ${OTHER_DB_TABLE}`);
    assert.ok(migratedCalls.some((row) => row.call_key === WAL_ONLY_CALL), JSON.stringify(migratedCalls));
  });
}

// ------------------------------------------------------------------------------------------------
// Sidecars a stopped install left behind are accounted, not refused
// ------------------------------------------------------------------------------------------------

test('sidecars an install left beside its databases are accounted (a stopped install refuses nothing)', async (t) => {
  const f = fixture(t);
  // A read-only open of a WAL database is what leaves these behind; the install is now stopped, so they
  // sit beside the databases when the run starts.
  for (const file of [f.brainPath, path.join(f.dataDir, OTHER_DB)]) {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      reader.prepare('PRAGMA schema_version').get();
    } finally {
      reader.close();
    }
    assert.ok(fs.existsSync(`${file}-wal`) && fs.existsSync(`${file}-shm`), `the fixture left sidecars beside ${file}`);
  }

  const before = listing(f.srcRoot);
  const result = await runMigrate(applyOptions(f));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify));
  assert.deepEqual(listing(f.srcRoot), before, 'the source is byte-identical');
});

// ------------------------------------------------------------------------------------------------
// (e) the rule is not a blanket exemption: a sidecar beside a plain file is still unaccounted
// ------------------------------------------------------------------------------------------------

test('a sidecar beside a file that is NOT a migrated database is still unaccounted', async (t) => {
  const f = fixture(t);
  const decoy = path.join(f.dataDir, `${PLAIN_FILE}-wal`);
  assert.equal(fs.existsSync(path.join(f.dataDir, PLAIN_FILE)), true, 'the plain file the decoy sits beside');
  assert.equal(fs.existsSync(decoy), false, 'the decoy does not exist when the plan is walked');
  // Stands in for anything that appears under the source after the plan was walked: the decoy is
  // dropped the moment the run creates its own target data dir (the transform-dbs step), which is long
  // after the census/plan walk and well before the copy's accounting walk at the end of the file step.
  let dropped = false;
  const racing = {
    ...fs,
    mkdirSync: (dir, ...rest) => {
      const made = fs.mkdirSync(dir, ...rest);
      if (!dropped && path.resolve(dir) === targetDataDir(f)) {
        dropped = true;
        fs.writeFileSync(decoy, 'not a database\n');
      }
      return made;
    },
  };

  const result = await runMigrate(applyOptions(f, { fs: racing }));

  assert.equal(dropped, true, 'the decoy was dropped during the run');
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const refusal = result.refusals.find((line) => line.includes('unaccounted'));
  assert.ok(refusal, JSON.stringify(result.refusals));
  assert.ok(refusal.includes(`${DATA_DIR_NAME}/${PLAIN_FILE}-wal`), refusal);
});
