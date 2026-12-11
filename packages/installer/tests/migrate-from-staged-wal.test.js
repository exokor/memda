'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The final pass reads a STOPPED source whose committed rows live in its `-wal` (Memda
// incremental sync). SQLite's `immutable=1` (the mode every read of the stopped source uses)
// IGNORES a `-wal` beside the file, so a source left with a non-empty `-wal` hands the switch a stale
// main file and the rows the `-wal` carries are silently dropped. `dbSourceOverride` snapshots such a
// source (main + `-wal`, never the `-shm`) into a private single file and hands THAT path to every
// reader. These cases prove the switch migrates the `-wal` rows, keeps today's behaviour for a source
// with no `-wal`, and tears the private tree down on success and on a refusal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { prepareFromStaged } = require('../lib/migrate/sync/from-staged');
const { CURRENT } = require('../lib/brand');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { tmpDir, stoppedCheckout } = require('./helpers');

// A recursive `relpath:size:mtimeMs` fingerprint of a tree, so a case can prove the STOPPED source was
// never opened by SQLite: no `-shm` appears beside it and every file's bytes and mtime are unchanged.
function treeFingerprint(dir) {
  const out = [];
  const visit = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      const abs = path.join(current, name);
      const st = fs.statSync(abs);
      const relPath = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) visit(abs, relPath);
      else out.push(`${relPath}:${st.size}:${st.mtimeMs}`);
    }
  };
  visit(dir, '');
  return out;
}

// A writer left OPEN on a source database with `wal_autocheckpoint=0`, so the rows it commits stay in
// the `-wal` (the main file does not move). The caller keeps it open across the run and closes it in a
// `finally`.
function openWalSource(corePath, ids) {
  const db = new DatabaseSync(corePath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA wal_autocheckpoint=0');
  for (const id of ids) db.exec(`INSERT INTO ctm_sessions (id, cwd, project_path, title, provider) VALUES (${id}, '/wal-${id}', '/wal-${id}', 'wal-${id}', 'example')`);
  return db;
}

// An fs whose `readFileSync` reports NO lock on the stage's first read (the preflight) and a LIVE holder
// on the next (promote's re-check), so the switch refuses at the very end, after every database has
// migrated and verify has run. Every other call is the real fs.
function lockAppearsFs(realFs, lockPath) {
  let reads = 0;
  return new Proxy(realFs, {
    get(obj, prop) {
      if (prop === 'readFileSync') {
        return (p, ...rest) => {
          if (path.resolve(String(p)) === path.resolve(lockPath)) {
            reads += 1;
            if (reads >= 2) return `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`;
            const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error;
          }
          return obj.readFileSync(p, ...rest);
        };
      }
      const value = obj[prop];
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
}

function writeCoreDb(dataDir, rows) {
  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id INTEGER PRIMARY KEY, cwd TEXT, project_path TEXT, title TEXT, provider TEXT)');
    db.exec('DELETE FROM ctm_sessions');
    const ins = db.prepare('INSERT INTO ctm_sessions (id, cwd, project_path, title, provider) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.id, r.cwd, r.cwd, r.title, 'example');
  } finally {
    db.close();
  }
}

function readCore(pathToDb) {
  const db = new DatabaseSync(pathToDb, { readOnly: true });
  try {
    return db.prepare('SELECT id, cwd, title FROM ctm_sessions ORDER BY id').all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

// minFreeGb: 0 -- the sync's low-disk floor (run.js, default 150 GiB) reads the live statfs; these cases
// test the switch's refusals, not the floor, so a host near 150 GB free must not red them.
function syncOpts(f, stage, extra = {}) {
  return { verb: 'sync', from: f.srcRoot, stage, homedir: f.toHome, platform: 'linux', sandbox: true, minFreeGb: 0, log: () => {}, ...extra };
}

function applyOptions(f, stage, extra = {}) {
  return {
    from: f.srcRoot,
    home: f.toHome,
    verb: 'apply',
    homedir: f.toHome,
    fromStaged: stage,
    platform: 'linux',
    sandbox: true,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(path.dirname(f.toHome)),
    ...extra,
  };
}

const realTarget = (f) => path.join(f.toHome, CURRENT.homeDirName);
const stagedTarget = (stage) => path.join(stage, 'target', CURRENT.homeDirName);

// A stage with one good sync run behind it: state.json, base/ and target/ all present.
async function setupStage(t, prefix) {
  const root = tmpDir(t, prefix);
  const f = buildRealShapedHome({ base: root });
  const stage = path.join(root, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const r = await runMigrate(syncOpts(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(fs.existsSync(stagedTarget(stage)), true, 'the sync run staged a target');
  assert.equal(fs.existsSync(realTarget(f)), false, 'a sync run never writes to the real home');
  return { root, f, stage };
}

test('a staged switch migrates rows committed only in the stopped source -wal', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-wal-');
  const corePath = path.join(f.dataDir, 'core.db');
  const writer = openWalSource(corePath, [2, 3]);
  assert.ok(fs.statSync(`${corePath}-wal`).size > 0, 'the fixture source really has a non-empty -wal');
  const before = treeFingerprint(f.dataDir);
  let r;
  let after;
  try {
    r = await runMigrate(applyOptions(f, stage));
    after = treeFingerprint(f.dataDir); // captured with the writer still open, before the close checkpoints
  } finally {
    writer.close();
  }
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(r.ok, true);
  assert.equal(r.verify.ok, true, JSON.stringify(r.verify));
  const rows = readCore(path.join(realTarget(f), 'data', 'core.db'));
  assert.deepEqual(rows.map((row) => row.id), [1, 2, 3], 'the target holds the rows only the -wal carried');
  // The window verify's count for the table (the count proof's source side) saw every committed row.
  const core = r.dbs.find((db) => db.file === 'core.db');
  assert.ok(core && core.page, 'the database was migrated through the page path');
  assert.equal(core.page.sourceCounts.ctm_sessions, 3, 'the window verify counted the committed -wal rows');
  // The source was never opened by SQLite: no -shm was created and every file's bytes/mtime are unchanged.
  assert.deepEqual(after, before, 'the stopped source is untouched (no -shm, -wal size/mtime unchanged)');
});

test('a source with no -wal keeps today\'s behaviour (the raw path, no sourceWal)', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-nowal-');
  const corePath = path.join(f.dataDir, 'core.db');
  assert.equal(fs.existsSync(`${corePath}-wal`), false, 'the fixture source has no -wal in this case');

  // The override seam itself: no -wal => the raw source path, and no private tree is created.
  const prep = prepareFromStaged({ stage, brand: { current: CURRENT }, fsImpl: fs, homedir: f.toHome, toHome: f.toHome });
  assert.equal(prep.ok, true);
  assert.equal(prep.dbSourceOverride({ name: 'core.db', src: corePath }), corePath, 'the override returns the raw source');
  assert.equal(fs.existsSync(path.join(stage, 'work', 'final-src')), false, 'no snapshot tree for a -wal-less source');

  const r = await runMigrate(applyOptions(f, stage));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(r.verify.ok, true);
  // The receipt row carries no sourceWal (the common case is byte-identical to today).
  const receipt = JSON.parse(fs.readFileSync(path.join(realTarget(f), 'migrated-from.json'), 'utf8'));
  const row = receipt.dbs.find((db) => db.file === 'core.db');
  assert.ok(row, 'the receipt names the database');
  assert.equal('sourceWal' in row, false, 'a database with no -wal records no sourceWal');
});

test('the private final-source tree is removed after the run, on success and on a refusal', async (t) => {
  // Success.
  const ok = await setupStage(t, 'from-staged-finalsrc-ok-');
  const okWriter = openWalSource(path.join(ok.f.dataDir, 'core.db'), [2]);
  let okRun;
  try {
    okRun = await runMigrate(applyOptions(ok.f, ok.stage));
  } finally {
    okWriter.close();
  }
  assert.equal(okRun.exitCode, 0, JSON.stringify(okRun.refusals));
  assert.equal(fs.existsSync(path.join(ok.stage, 'work', 'final-src')), false, 'final-src is gone after a successful switch');

  // A refusal at the very end (a sync lock appears between preflight and promote), after every database
  // migrated and verify ran.
  const refused = await setupStage(t, 'from-staged-finalsrc-refuse-');
  const refusedWriter = openWalSource(path.join(refused.f.dataDir, 'core.db'), [2]);
  let r;
  try {
    const injected = lockAppearsFs(fs, path.join(refused.stage, 'sync.lock'));
    r = await runMigrate(applyOptions(refused.f, refused.stage, { fs: injected }));
  } finally {
    refusedWriter.close();
  }
  assert.equal(r.exitCode, 1);
  assert.match(r.refusals.join(' '), /a sync started/);
  assert.equal(fs.existsSync(path.join(refused.stage, 'work', 'final-src')), false, 'final-src is gone after a refused switch');
});

test('a -wal source is snapshotted into one sidecar-free file, memoised, and the source is never opened', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-finalsrc-unit-');
  const corePath = path.join(f.dataDir, 'core.db');
  const writer = openWalSource(corePath, [2]);
  const before = treeFingerprint(f.dataDir);
  let first;
  let second;
  let snapshotWat;
  let snapshotIds;
  try {
    const prep = prepareFromStaged({ stage, brand: { current: CURRENT }, fsImpl: fs, homedir: f.toHome, toHome: f.toHome });
    assert.equal(prep.ok, true);
    first = prep.dbSourceOverride({ name: 'core.db', src: corePath });
    second = prep.dbSourceOverride({ name: 'core.db', src: corePath });
    assert.notEqual(first, corePath, 'a -wal source is not returned raw');
    assert.equal(fs.existsSync(`${first}-wal`), false, 'the snapshot has no -wal beside it');
    // Read the snapshot the way the run does (mode=ro&immutable=1): every committed row is there.
    snapshotWat = new DatabaseSync(`file:${first}?mode=ro&immutable=1`, { readOnly: true });
    snapshotIds = snapshotWat.prepare('SELECT id FROM ctm_sessions ORDER BY id').all().map((row) => row.id);
  } finally {
    if (snapshotWat) snapshotWat.close();
  }
  assert.equal(second, first, 'the snapshot is taken once per source');
  assert.deepEqual(snapshotIds, [1, 2], 'the snapshot carries the committed -wal row');
  // Taking the snapshot opened nothing under the source dir: no -shm was created, the -wal is unchanged.
  assert.deepEqual(treeFingerprint(f.dataDir), before);
  writer.close();
});

test('a snapshot failure removes the private final-source tree and rethrows', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-finalsrc-throw-');
  const corePath = path.join(f.dataDir, 'core.db');
  const writer = openWalSource(corePath, [2]);
  try {
    const throwingFs = new Proxy(fs, {
      get(obj, prop) {
        if (prop === 'copyFileSync') return () => { throw new Error('copy denied'); };
        const value = obj[prop];
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
    const prep = prepareFromStaged({ stage, brand: { current: CURRENT }, fsImpl: throwingFs, homedir: f.toHome, toHome: f.toHome });
    assert.equal(prep.ok, true);
    assert.throws(() => prep.dbSourceOverride({ name: 'core.db', src: corePath }), /copy denied/);
    assert.equal(fs.existsSync(path.join(stage, 'work', 'final-src')), false, 'the scratch goes with the failed snapshot');
  } finally {
    writer.close();
  }
});

test('a zero-length -wal, or a -shm with no -wal, is not snapshotted', async (t) => {
  const { f, stage } = await setupStage(t, 'from-staged-finalsrc-empty-');
  const corePath = path.join(f.dataDir, 'core.db');
  // An empty -wal beside the source: SQLite never committed anything into it, so the raw path is used.
  fs.writeFileSync(`${corePath}-wal`, '');
  const prep = prepareFromStaged({ stage, brand: { current: CURRENT }, fsImpl: fs, homedir: f.toHome, toHome: f.toHome });
  assert.equal(prep.ok, true);
  assert.equal(prep.dbSourceOverride({ name: 'core.db', src: corePath }), corePath, 'an empty -wal is not a snapshot case');
  // A -shm with no -wal: rebuildable state, never a source of committed rows.
  fs.rmSync(`${corePath}-wal`, { force: true });
  fs.writeFileSync(`${corePath}-shm`, '');
  assert.equal(prep.dbSourceOverride({ name: 'core.db', src: corePath }), corePath, 'a -shm alone is not a snapshot case');
  assert.equal(fs.existsSync(path.join(stage, 'work', 'final-src')), false, 'nothing was staged');
});
