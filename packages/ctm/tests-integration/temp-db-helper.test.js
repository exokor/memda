'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dbModule = require('../db');
const {
  ensureTemplate, cloneDb, withClonedDb, recordClonedDbWitness, reopenClonedDbFromWitness,
} = require('../tests/helpers/temp-db');
const templateCache = require('../../../tools/test-template-cache');

function mkdtemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('cloneDb: two clones open at once stay isolated from each other', () => {
  const dir1 = mkdtemp('ctm-temp-db-helper-a-');
  const dir2 = mkdtemp('ctm-temp-db-helper-b-');
  let db1;
  let db2;
  try {
    // `settings` is BASE_RESIDENT_TABLES (lib/db-domains.js) -- it always lives
    // on the raw base handle cloneDb() returns, unlike a domain-split-routed
    // table (e.g. `sessions`, which a fresh initDb() auto-flips into a sibling
    // file reachable only via dbModule.getDomainDb() against whichever base is
    // CURRENTLY db.js's module-level singleton).
    db1 = cloneDb(dir1);
    db1.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('clone-marker', 'clone-a');

    db2 = cloneDb(dir2);
    db2.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('clone-marker', 'clone-b');

    const valueInA = db1.prepare('SELECT value FROM settings WHERE key = ?').get('clone-marker');
    const valueInB = db2.prepare('SELECT value FROM settings WHERE key = ?').get('clone-marker');

    assert.equal(valueInA.value, 'clone-a', 'clone A must see only its own row');
    assert.equal(valueInB.value, 'clone-b', 'clone B must see only its own row');
  } finally {
    // db2 is db.js's current module-level handle (the most recent initDb()
    // call); db1 is a dangling handle only reachable via this reference, so it
    // must be closed directly rather than through dbModule.closeDb().
    try { if (db1) db1.close(); } catch { /* best-effort */ }
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort */ }
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('cloneDb creates writable independent copies from a warm template', () => {
  const first = mkdtemp('ctm-temp-db-helper-first-');
  const second = mkdtemp('ctm-temp-db-helper-second-');
  try {
    const a = cloneDb(first);
    a.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('clone-writable', 'a');
    dbModule.closeDb({ checkpointMode: 'NONE' });
    const b = cloneDb(second);
    assert.equal(b.prepare('SELECT value FROM settings WHERE key=?').get('clone-writable'), undefined);
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});

test('ensureTemplate rebuilds when the on-disk sidecar key is stale', () => {
  const root = mkdtemp('ctm-temp-db-helper-root-');
  try {
    const templatePath = ensureTemplate({ root });
    const metaPath = path.join(path.dirname(templatePath), 'manifest.json');
    fs.chmodSync(path.dirname(templatePath), 0o755);
    fs.chmodSync(metaPath, 0o644);
    const builtAtFirst = fs.statSync(templatePath).mtimeMs;

    // Fake a stale sidecar key (as if db.js's mtime had been different when
    // this template was built) — this must NOT match ensureTemplate()'s
    // freshly recomputed real key, forcing a rebuild on the next call.
    fs.writeFileSync(metaPath, JSON.stringify({ key: 'stale-fake-key-forces-rebuild' }), 'utf8');

    // Sleep-free rebuild detection: a on-disk mtime tick can be coarser than
    // this test's wall time, so assert on written CONTENT (the sidecar's key
    // is restored to the real key) rather than a strictly-later mtimeMs.
    const templatePathAfter = ensureTemplate({ root });
    assert.equal(templatePathAfter, templatePath);
    const rebuiltMeta = JSON.parse(fs.readFileSync(path.join(path.dirname(templatePathAfter), 'manifest.json'), 'utf8'));
    assert.notEqual(rebuiltMeta.key, 'stale-fake-key-forces-rebuild', 'expected the manifest to be rewritten with the real key on rebuild');
    assert.ok(fs.statSync(templatePath).mtimeMs >= builtAtFirst, 'template file must still exist after rebuild');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureTemplate keeps split-on and explicit split-off topologies in separate cache entries', () => {
  const root = mkdtemp('ctm-temp-db-topology-');
  const saved = process.env.CTM_DB_DOMAIN_SPLIT;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    const on = ensureTemplate({ root });
    const warmOn = ensureTemplate({ root });
    assert.equal(warmOn, on, 'same topology reuses its published template');
    assert.equal(fs.existsSync(path.join(path.dirname(on), 'core.db')), true, 'split-on template owns a core sibling');
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    const off = ensureTemplate({ root });
    assert.notEqual(off, on, 'explicit flag-off must never reuse a flipped immutable template');
    assert.equal(fs.existsSync(path.join(path.dirname(off), 'core.db')), false, 'flag-off template has no domain sibling');
    const clone = mkdtemp('ctm-temp-db-topology-clone-');
    try {
      cloneDb(clone, { name: 'task-manager.db', dbModule });
      assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '0', 'an unflipped clone preserves the explicit flag-off topology');
      assert.equal(dbModule.getDomainDb('core'), dbModule.getDb(), 'flag-off clone routes core to its base schema');
    } finally { try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}; fs.rmSync(clone, { recursive: true, force: true }); }
  } finally {
    if (saved === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = saved;
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureTemplate reuses the shared template for a freshly required canonical db module', () => {
  const root = mkdtemp('ctm-temp-db-helper-fresh-canonical-');
  const dbPath = require.resolve('../db');
  const cached = require.cache[dbPath];
  let fresh;
  try {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[dbPath];
    fresh = require('../db');
    assert.notStrictEqual(fresh, dbModule, 'cache eviction must produce a distinct canonical export');
    const published = ensureTemplate({ root, dbModule: fresh });
    assert.ok(published.startsWith(root + path.sep), 'a fresh canonical export must publish into the shared run root');
    const double = { initDb: fresh.initDb, getDb: fresh.getDb, closeDb: fresh.closeDb };
    const isolated = ensureTemplate({ root, dbModule: double });
    assert.notEqual(path.dirname(isolated), path.dirname(published), 'an injected double must not reuse or poison the shared template');
    assert.equal(ensureTemplate({ root, dbModule: fresh }), published, 'the fresh canonical export reuses its published template');
  } finally {
    try { fresh?.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[dbPath];
    if (cached) require.cache[dbPath] = cached;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureTemplate: custom db modules never publish into the shared cache', () => {
  const root = mkdtemp('ctm-temp-db-helper-shared-root-');
  const customDb = {
    initDb: dbModule.initDb,
    getDb: dbModule.getDb,
    closeDb: dbModule.closeDb,
  };
  try {
    const result = ensureTemplate({ root, dbModule: customDb });
    assert.notEqual(path.dirname(result), root, 'custom module template is never published under the requested shared root');
    assert.ok(fs.statSync(result).size > 0);
    assert.deepEqual(fs.readdirSync(root), [], 'a custom module must not create any shared-cache namespace');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('template cache removes interrupted staging and recovers privately without deleting a dead owner lock', () => {
  const root = mkdtemp('ctm-template-cache-atomic-');
  const namespace = 'atomic-test';
  const inputs = [__filename];
  const key = templateCache.fingerprint({ namespace, inputs });
  const base = path.join(root, namespace);
  try {
    assert.throws(() => templateCache.ensure({ root, namespace, inputs, primary: 'fixture.db', build(stage) {
      fs.writeFileSync(path.join(stage, 'fixture.db'), 'incomplete');
      throw new Error('simulated builder death');
    } }), /simulated builder death/);
    assert.equal(fs.existsSync(path.join(base, key)), false);
    assert.equal(fs.readdirSync(base).some(name => name.includes('.staging-')), false);
    const lock = path.join(base, `.${key}.builder-lock`);
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 99999999, nonce: 'dead-owner-test-nonce', startedAt: 0 }));
    const published = templateCache.ensure({ root, namespace, inputs, primary: 'fixture.db', build(stage) {
      fs.writeFileSync(path.join(stage, 'fixture.db'), 'complete');
    } });
    assert.equal(fs.readFileSync(path.join(published.dir, 'fixture.db'), 'utf8'), 'complete');
    assert.equal(fs.existsSync(lock), true, 'orphaned shared lock is left for run-root cleanup');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('withClonedDb cleans up the clone and its scratch dir', async () => {
  let seenDir;
  let sawRow;
  await withClonedDb((db, dir) => {
    seenDir = dir;
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('with-cloned-db-marker', 'present');
    sawRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('with-cloned-db-marker');
  });
  assert.equal(sawRow.value, 'present');
  assert.equal(fs.existsSync(seenDir), false, 'withClonedDb must remove its scratch dir in the finally');
});

/* ------------------------------------------------------------------------------------------------
 * Cross-process clone reopen: recordClonedDbWitness() / reopenClonedDbFromWitness().
 *
 * The fixture is ONE real clone inside the runner's own scratch root (CTM_TEST_TMP_ROOT) — the same
 * root this file's other cloneDb() calls already publish their template into, so the file still
 * builds exactly ONE schema template. One row is committed and the database is CLOSED before the
 * child runs, so the child can only see that row by reopening the SAME durable bytes through the
 * witness: no handle, no copy and no template stand between the two processes.
 *
 * Every refusal below is asserted against a shape-compatible double whose initDb() records the call
 * (and throws), so "refused before any open" is evidence, not a promise.
 * ---------------------------------------------------------------------------------------------- */

const WITNESS_SETTING_KEY = 'witness-fixture-setting';
const WITNESS_SETTING_VALUE = 'written-before-close';
const CHILD_RESULT_PREFIX = 'WITNESS_RESULT ';

// The child is a FIXED inline literal (never a shell line, never a written file): it is the second
// process, it starts with an EMPTY helper registry, and it prints only the value it read and the path
// it opened. Every input arrives through the environment, so no path is interpolated into code text.
const WITNESS_CHILD_SCRIPT = [
  "'use strict';",
  "const helper = require(process.env.CTM_WITNESS_HELPER_PATH);",
  "const db = require(process.env.CTM_WITNESS_DB_MODULE_PATH);",
  'helper.reopenClonedDbFromWitness(db, process.env.CTM_WITNESS_MARKER_PATH);',
  "const row = db.getDb().prepare('SELECT value FROM settings WHERE key = ?').get(process.env.CTM_WITNESS_SETTING_KEY);",
  "process.stdout.write('" + CHILD_RESULT_PREFIX + "' + JSON.stringify({ value: row ? row.value : null, openedPath: db.getDbPath() }) + '\\n');",
  "db.closeDb({ checkpointMode: 'NONE' });",
].join('\n');

function withDataDir(dataDir, fn) {
  const prior = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  try { return fn(); } finally {
    if (prior === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prior;
  }
}

let witnessFixtureCache = null;

function witnessFixture() {
  if (witnessFixtureCache) return witnessFixtureCache;
  const tempRoot = process.env.CTM_TEST_TMP_ROOT;
  assert.ok(typeof tempRoot === 'string' && tempRoot !== '',
    'the witness fixture needs the brokered runner: CTM_TEST_TMP_ROOT must name its scratch root');
  const root = fs.mkdtempSync(path.join(tempRoot, 'ctm-temp-db-witness-'));
  const dataDir = path.join(root, 'clone');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(homeDir);
  process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ } });
  try {
    withDataDir(dataDir, () => {
      const db = cloneDb(dataDir);
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(WITNESS_SETTING_KEY, WITNESS_SETTING_VALUE);
    });
  } finally {
    dbModule.closeDb({ checkpointMode: 'TRUNCATE' });
  }
  witnessFixtureCache = {
    root,
    dataDir,
    homeDir,
    dbPath: path.join(dataDir, 'task-manager.db'),
    witnessPath: path.join(dataDir, 'clone.witness.json'),
  };
  return witnessFixtureCache;
}

function witnessChildEnv(fixture) {
  return {
    ...process.env,
    HOME: fixture.homeDir,
    CTM_TEST_TMP_ROOT: fixture.root,
    CTM_DATA_DIR: fixture.dataDir,
    // The runner's env-guard (NODE_OPTIONS --require) honours this exact path instead of minting a
    // private data dir of its own, so the child really opens THIS clone.
    CTM_TEST_CHILD_DATA_DIR: fixture.dataDir,
    CTM_WITNESS_HELPER_PATH: require.resolve('../tests/helpers/temp-db'),
    CTM_WITNESS_DB_MODULE_PATH: require.resolve('../db'),
    CTM_WITNESS_MARKER_PATH: fixture.witnessPath,
    CTM_WITNESS_SETTING_KEY: WITNESS_SETTING_KEY,
  };
}

function runWitnessChild(env) {
  const stdout = String(execFileSync(process.execPath, ['-e', WITNESS_CHILD_SCRIPT], { encoding: 'utf8', env }));
  const line = stdout.split('\n').find((entry) => entry.startsWith(CHILD_RESULT_PREFIX));
  assert.ok(line, `the child must emit one ${CHILD_RESULT_PREFIX.trim()} line; saw: ${JSON.stringify(stdout)}`);
  return JSON.parse(line.slice(CHILD_RESULT_PREFIX.length));
}

/** A db module that RECORDS the calls a refused witness must never make. initDb throws on purpose. */
function refusingDbModule() {
  const calls = { initDb: 0, closeDb: 0, getDbPath: 0 };
  return {
    calls,
    initDb() { calls.initDb += 1; throw new Error('a refused witness must never reach initDb'); },
    closeDb() { calls.closeDb += 1; },
    getDbPath() { calls.getDbPath += 1; return null; },
  };
}

function realIdentityOf(target) {
  const stat = fs.statSync(target, { bigint: true });
  return { dbPath: fs.realpathSync(target), device: stat.dev.toString(), inode: stat.ino.toString() };
}

function writeMarkerFile(markerPath, marker) {
  fs.writeFileSync(markerPath, typeof marker === 'string' ? marker : JSON.stringify(marker), { mode: 0o600 });
  return markerPath;
}

test('witness: a SECOND process reopens the same durable clone the first process recorded', () => {
  const fixture = witnessFixture();
  let markerText;
  withDataDir(fixture.dataDir, () => {
    assert.equal(recordClonedDbWitness(fixture.dbPath, fixture.witnessPath), fixture.witnessPath);
    markerText = fs.readFileSync(fixture.witnessPath, 'utf8');
  });
  const marker = JSON.parse(markerText);
  assert.deepEqual(Object.keys(marker).sort(), ['dbPath', 'device', 'inode', 'schemaVersion'],
    'the receipt is exactly the identity template — no payload, no token, no timestamp, no pid');
  assert.equal(marker.schemaVersion, 1);
  assert.deepEqual(
    { dbPath: marker.dbPath, device: marker.device, inode: marker.inode },
    realIdentityOf(fixture.dbPath),
    'the receipt names the REAL clone path and its real device/inode, as strings',
  );
  assert.equal(fs.statSync(fixture.witnessPath).mode & 0o777, 0o600, 'the receipt is mode 0600');
  assert.equal(markerText.includes(WITNESS_SETTING_VALUE), false, 'the receipt carries no row payload');
  for (const value of Object.values(marker)) {
    assert.doesNotMatch(String(value), /^\d{4}-\d{2}-\d{2}T/, 'no recorded value may be a timestamp');
  }
  withDataDir(fixture.dataDir, () => {
    assert.throws(() => recordClonedDbWitness(fixture.dbPath, fixture.witnessPath), /already exists/,
      'a receipt is written once — a second record never overwrites it');
  });

  // The recording process is CLOSED here; the child starts with an empty registry and no handle.
  assert.equal(dbModule.getDbPath(), null, 'the recording process holds no open database while the child runs');
  const reopened = runWitnessChild(witnessChildEnv(fixture));
  assert.equal(reopened.value, WITNESS_SETTING_VALUE, 'the second process read the row committed before the close');
  assert.equal(reopened.openedPath, fs.realpathSync(fixture.dbPath), 'the second process opened the recorded clone');
});

test('witness: recordClonedDbWitness refuses an unregistered, mis-parented or already-taken destination', () => {
  const fixture = witnessFixture();
  const root = process.env.CTM_TEST_TMP_ROOT;
  const unregisteredDir = mkdtemp('ctm-temp-db-witness-unregistered-');
  const otherRoot = mkdtemp('ctm-temp-db-witness-other-root-');
  const occupied = path.join(fixture.dataDir, 'occupied.witness.json');
  const linked = path.join(fixture.dataDir, 'linked.witness.json');
  const elsewhere = path.join(fixture.root, 'not-in-the-clone-dir.witness.json');
  try {
    const unregisteredDb = path.join(unregisteredDir, 'task-manager.db');
    const unregisteredWitness = path.join(unregisteredDir, 'witness.json');
    fs.writeFileSync(unregisteredDb, '');
    withDataDir(unregisteredDir, () => {
      assert.throws(() => recordClonedDbWitness(unregisteredDb, unregisteredWitness), /cloned through cloneDb/,
        'a path this process never cloned has no receipt');
    });
    withDataDir(unregisteredDir, () => {
      assert.throws(() => recordClonedDbWitness(fixture.dbPath, occupied), /CTM_DATA_DIR/,
        'CTM_DATA_DIR must name the clone parent');
    });
    withDataDir(fixture.dataDir, () => {
      assert.throws(() => recordClonedDbWitness(fixture.dbPath, elsewhere), /same clone data dir/,
        'the receipt lives immediately inside the clone data dir');
      delete process.env.CTM_TEST_TMP_ROOT;
      assert.throws(() => recordClonedDbWitness(fixture.dbPath, occupied), /CTM_TEST_TMP_ROOT/,
        'no scratch root means no receipt (never a HOME/tmpdir fallback)');
      process.env.CTM_TEST_TMP_ROOT = otherRoot;
      assert.throws(() => recordClonedDbWitness(fixture.dbPath, occupied), /inside CTM_TEST_TMP_ROOT/,
        'a clone outside the runner root has no receipt');
    });
    writeMarkerFile(occupied, '{}');
    fs.symlinkSync(occupied, linked);
    withDataDir(fixture.dataDir, () => {
      assert.throws(() => recordClonedDbWitness(fixture.dbPath, occupied), /already exists/,
        'an occupied destination is refused, never overwritten');
      assert.throws(() => recordClonedDbWitness(fixture.dbPath, linked), /already exists.*symlink/s,
        'a symlink at the destination is a refusal, never a follow');
    });
    assert.equal(fs.existsSync(unregisteredWitness), false, 'a refusal writes nothing');
    assert.equal(fs.existsSync(elsewhere), false, 'a refusal writes nothing outside the clone dir');
  } finally {
    process.env.CTM_TEST_TMP_ROOT = root;
    fs.rmSync(unregisteredDir, { recursive: true, force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
    fs.rmSync(occupied, { force: true });
    fs.rmSync(linked, { force: true });
    fs.rmSync(elsewhere, { force: true });
  }
});

test('witness: reopenClonedDbFromWitness refuses a malformed or unknown-field marker before any initDb', () => {
  const fixture = witnessFixture();
  const identity = realIdentityOf(fixture.dbPath);
  const forgedDir = path.join(fixture.root, 'forged');
  fs.mkdirSync(forgedDir, { recursive: true });
  const cases = [
    ['not JSON at all', 'witness, not json', /not readable JSON/],
    ['not an object', JSON.stringify(['schemaVersion', 1]), /must be a JSON object/],
    ['missing field', JSON.stringify({ schemaVersion: 1, dbPath: identity.dbPath, device: identity.device }), /carry exactly/],
    ['unknown field', JSON.stringify({ ...identity, schemaVersion: 1, extra: 'not-in-the-template' }), /carry exactly/],
    ['wrong schema version', JSON.stringify({ ...identity, schemaVersion: 2 }), /schemaVersion must be 1/],
    ['numeric device', JSON.stringify({ ...identity, schemaVersion: 1, device: Number(identity.device) }), /decimal strings/],
    ['non-decimal inode', JSON.stringify({ ...identity, schemaVersion: 1, inode: `${identity.inode}x` }), /decimal strings/],
    ['relative dbPath', JSON.stringify({ ...identity, schemaVersion: 1, dbPath: 'task-manager.db' }), /absolute, normalized path/],
    ['unnormalized dbPath', JSON.stringify({ ...identity, schemaVersion: 1, dbPath: `${identity.dbPath}/../task-manager.db` }), /absolute, normalized path/],
  ];
  try {
    withDataDir(fixture.dataDir, () => {
      const db = refusingDbModule();
      cases.forEach(([label, body, expected], index) => {
        const markerPath = writeMarkerFile(path.join(forgedDir, `case-${index}.witness.json`), body);
        assert.throws(() => reopenClonedDbFromWitness(db, markerPath), expected, label);
      });
      assert.equal(db.calls.initDb, 0, 'no forged marker may reach initDb');
      assert.equal(db.calls.closeDb, 0, 'no forged marker may reach closeDb either');
    });
  } finally {
    fs.rmSync(forgedDir, { recursive: true, force: true });
  }
});

test('witness: reopenClonedDbFromWitness refuses a moved, copied or symlinked clone (device/inode is the evidence)', () => {
  const fixture = witnessFixture();
  const identity = realIdentityOf(fixture.dbPath);
  const copyDir = path.join(fixture.root, 'copy');
  const symlinkDir = path.join(fixture.root, 'symlinked');
  fs.mkdirSync(copyDir);
  fs.mkdirSync(symlinkDir);
  const copiedDb = path.join(copyDir, 'task-manager.db');
  const aliasDb = path.join(symlinkDir, 'task-manager.db');
  fs.copyFileSync(fixture.dbPath, copiedDb);
  fs.symlinkSync(fixture.dbPath, aliasDb);
  // The COPY carries the ORIGINAL receipt verbatim: same recorded identity, new inode.
  const copiedMarker = writeMarkerFile(path.join(copyDir, 'clone.witness.json'), {
    schemaVersion: 1, dbPath: copiedDb, device: identity.device, inode: identity.inode,
  });
  const aliasStat = fs.statSync(aliasDb, { bigint: true });
  const aliasMarker = writeMarkerFile(path.join(symlinkDir, 'clone.witness.json'), {
    schemaVersion: 1, dbPath: aliasDb, device: aliasStat.dev.toString(), inode: aliasStat.ino.toString(),
  });
  const realMarker = path.join(fixture.dataDir, 'valid.witness.json');
  const linkedMarker = path.join(fixture.dataDir, 'linked-marker.witness.json');
  writeMarkerFile(realMarker, { ...identity, schemaVersion: 1 });
  fs.symlinkSync(realMarker, linkedMarker);
  try {
    const db = refusingDbModule();
    withDataDir(copyDir, () => {
      assert.throws(() => reopenClonedDbFromWitness(db, copiedMarker), /device\/inode no longer match/,
        'a byte-identical COPY has a new inode and is not the recorded clone');
    });
    withDataDir(symlinkDir, () => {
      assert.throws(() => reopenClonedDbFromWitness(db, aliasMarker), /regular file, never a symlink/,
        'a symlinked database path is refused');
    });
    withDataDir(fixture.dataDir, () => {
      assert.throws(() => reopenClonedDbFromWitness(db, linkedMarker), /regular file, never a symlink/,
        'a symlinked marker is refused before it is read');
      assert.equal(reopenClonedDbFromWitness({ ...db, initDb: () => null }, realMarker), null,
        'the genuine receipt still reaches the open path');
    });
    assert.equal(db.calls.initDb, 0, 'no refused witness may reach initDb');
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
    fs.rmSync(symlinkDir, { recursive: true, force: true });
    fs.rmSync(realMarker, { force: true });
    fs.rmSync(linkedMarker, { force: true });
  }
});

test('witness: reopenClonedDbFromWitness refuses a marker outside the runner root or the declared clone parent', () => {
  const fixture = witnessFixture();
  const root = process.env.CTM_TEST_TMP_ROOT;
  const otherRoot = mkdtemp('ctm-temp-db-witness-reopen-root-');
  const identity = realIdentityOf(fixture.dbPath);
  const markerPath = writeMarkerFile(path.join(fixture.dataDir, 'valid-for-reopen.witness.json'),
    { ...identity, schemaVersion: 1 });
  const missing = path.join(fixture.dataDir, 'absent.witness.json');
  try {
    const db = refusingDbModule();
    withDataDir(fixture.root, () => {
      assert.throws(() => reopenClonedDbFromWitness(db, markerPath), /CTM_DATA_DIR/,
        'CTM_DATA_DIR must be the recorded clone parent');
    });
    withDataDir(fixture.dataDir, () => {
      delete process.env.CTM_TEST_TMP_ROOT;
      assert.throws(() => reopenClonedDbFromWitness(db, markerPath), /CTM_TEST_TMP_ROOT/,
        'no scratch root means no reopen (never a HOME/tmpdir fallback)');
      process.env.CTM_TEST_TMP_ROOT = otherRoot;
      assert.throws(() => reopenClonedDbFromWitness(db, markerPath), /inside CTM_TEST_TMP_ROOT/,
        'a clone outside the runner root is not reopenable');
      assert.throws(() => reopenClonedDbFromWitness(db, missing), /marker is missing/);
    });
    assert.equal(db.calls.initDb, 0, 'no refused witness may reach initDb');
  } finally {
    process.env.CTM_TEST_TMP_ROOT = root;
    fs.rmSync(markerPath, { force: true });
    fs.rmSync(otherRoot, { recursive: true, force: true });
  }
});
