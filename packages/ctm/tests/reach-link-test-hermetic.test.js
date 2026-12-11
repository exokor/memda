'use strict';

// A test process may only persist a reach-link store UNDER `os.tmpdir()`.
//
// The leak this file pins: `createLinkStore`'s `_dir()` resolves its data dir LAZILY at write time
// (an explicit `dataDir` wins, else `CTM_DATA_DIR`, else `MEMDA_DATA_DIR`, else the user's real data
// home). `tests/reach-link-name-refresh.test.js` sets `CTM_DATA_DIR` in `before()` and restores it in
// `after()`, so a write still queued at restore time re-resolved onto the REAL data home: the
// fixture's `g1` / "Local CTM" link landed in the install's `reach/links.json`, and the hub
// audited 143 `relay.population.member_read` / `machine_unknown` refusals against `g1` (188 against
// `ctm-unknown-host-3456` from the box).
//
// With `NODE_TEST_CONTEXT` set (node's own `--test` runner stamps it into every test child), a
// store whose resolved data dir is NOT under `os.tmpdir()` (both realpath'd, so a symlinked tmp still
// matches) refuses to persist and throws `test_data_dir_refused` at the call. A non-test process (the
// daemon) is never constrained, and a store inside `os.tmpdir()` persists exactly as before.
//
// Tier: UNIT. The "outside os.tmpdir()" path is a NON-EXISTENT sibling of the filesystem root, so the
// refusal is proven by the guard itself and nothing is created anywhere; every dir this file does
// write to is a `fs.mkdtempSync` under `os.tmpdir()`. No port, no clock, no data dir of the owner's.

// @test-inputs: ../lib/reach-links.js ../lib/data-dir.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const links = require('../lib/reach-links');

const REFUSED = 'test_data_dir_refused';
// A path OUTSIDE os.tmpdir() that is never created: the guard refuses the write BEFORE any mkdir, so
// the test proves the rule without writing a byte outside tmp. Built off the filesystem root so it
// holds whether TMPDIR is the host's or a runner's run root.
const OUTSIDE = path.join(path.parse(fs.realpathSync(os.tmpdir())).root, 'ctm-reach-hermetic-outside', String(process.pid));
let savedDataDir = null;
let savedMemdaDataDir = null;

before(() => {
  savedDataDir = typeof process.env.CTM_DATA_DIR === 'string' ? process.env.CTM_DATA_DIR : null;
  savedMemdaDataDir = typeof process.env.MEMDA_DATA_DIR === 'string' ? process.env.MEMDA_DATA_DIR : null;
});

after(() => {
  links._resetLinkStoreForTests();
  if (savedDataDir === null) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (savedMemdaDataDir === null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = savedMemdaDataDir;
});

/** The refusal a store write raises, or `null` when it did not raise one. */
function refusalOf(work) {
  try {
    work();
  } catch (error) {
    return error;
  }
  return null;
}

test('a store rooted outside os.tmpdir() refuses to persist, with code test_data_dir_refused', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'this file is a node --test child, so the guard is armed');

  const store = links.createLinkStore({ dataDir: OUTSIDE });
  const refusal = refusalOf(() => store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' }));

  assert.ok(refusal, 'create() refused instead of persisting');
  assert.equal(refusal.code, REFUSED);
  assert.equal(refusal.code, links.TEST_DATA_DIR_REFUSED, 'the published code is what a caller compares');
  assert.match(refusal.message, /os\.tmpdir\(\)/, 'the message names the rule it enforced');
  assert.equal(fs.existsSync(OUTSIDE), false, 'nothing was created, in tmp or out of it');

  // The other two write entry points a leaked fixture reaches for refuse the same way.
  assert.equal(refusalOf(() => store.setGrantorName('g1', 'gpu-box-1')).code, REFUSED);

  // The store itself is still usable as an object: only PERSISTING is refused.
  assert.equal(store.list().length, 1, 'the in-memory record exists; only the write was refused');
  await store.flush();
  assert.equal(store.lastWriteError(), null, 'no write was ever queued');
  assert.equal(fs.existsSync(OUTSIDE), false);
});

test('the process SINGLETON is refused too — CTM_DATA_DIR outside os.tmpdir()', () => {
  process.env.CTM_DATA_DIR = OUTSIDE;
  links._resetLinkStoreForTests();
  const store = links.getLinkStore();

  const refusal = refusalOf(() => store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' }));
  assert.ok(refusal, 'the singleton is refused exactly like an explicit store');
  assert.equal(refusal.code, REFUSED);
  assert.equal(fs.existsSync(OUTSIDE), false);
});

test('the leaked-fixture shape — a write queued BEFORE the data dir moves is refused late', async () => {
  // What actually happened: create() while CTM_DATA_DIR is a temp dir, then the dir is restored
  // mid-flight (the fixture's after()) and the queued write re-resolves onto the fallback home.
  const scoped = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-hermetic-scoped-'));
  process.env.CTM_DATA_DIR = scoped;
  links._resetLinkStoreForTests();
  const store = links.getLinkStore();
  try {
    store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' }); // allowed: still inside tmp
    delete process.env.CTM_DATA_DIR;
    process.env.MEMDA_DATA_DIR = OUTSIDE; // the fallback data home the write would re-resolve onto
    await store.flush();

    const late = store.lastWriteError();
    assert.ok(late, 'the late write was refused, not performed');
    assert.equal(late.code, REFUSED);
    assert.equal(fs.existsSync(OUTSIDE), false, 'the fallback (real) data home is untouched');
  } finally {
    fs.rmSync(scoped, { recursive: true, force: true });
  }
});

test('the HARDENED fixture flushes inside tmp, so nothing re-resolves onto the fallback', async () => {
  // The `withLinkStoreSingleton` fixture in `tests/reach-links-known-peer.test.js`
  // flushes the process singleton WHILE `CTM_DATA_DIR` still names its temp dir, so no queued write
  // survives to re-resolve onto the fallback data home when the fixture restores the env (the escape
  // this hardening closes). The test pins the hardened path by asserting the write's TARGET rather than
  // relying on the refusal to catch a late write.
  const scoped = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-hermetic-hardened-'));
  process.env.CTM_DATA_DIR = scoped;
  links._resetLinkStoreForTests();
  try {
    const store = links.getLinkStore(); // the process singleton: no explicit dataDir
    store.create({ grantorInstanceId: 'member-one', grantorName: 'Box Alpha' });
    await store.flush(); // the hardening: every queued write resolves while the dir is still tmp
    assert.equal(store.lastWriteError(), null, 'the write landed under os.tmpdir()');
    const file = path.join(scoped, 'reach', 'links.json');
    assert.equal(fs.existsSync(file), true, 'the record is on disk under the temp dir');

    // Now move the env exactly as the fixture's `finally` does — `CTM_DATA_DIR` restored, the fallback
    // pointed OUTSIDE os.tmpdir(). Nothing is queued, so nothing re-resolves onto the fallback.
    delete process.env.CTM_DATA_DIR;
    process.env.MEMDA_DATA_DIR = OUTSIDE;
    await store.flush();
    assert.equal(store.lastWriteError(), null, 'no late write was queued, so none was refused');
    assert.equal(fs.existsSync(OUTSIDE), false, 'the fallback (real) data home was never touched');
  } finally {
    links._resetLinkStoreForTests();
    if (savedMemdaDataDir === null) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = savedMemdaDataDir;
    fs.rmSync(scoped, { recursive: true, force: true });
  }
});

test('a store under os.tmpdir() persists exactly as before (the guard is not a blanket refusal)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-hermetic-ok-'));
  process.env.CTM_DATA_DIR = dir;
  links._resetLinkStoreForTests();
  try {
    const store = links.getLinkStore();
    const made = store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' });
    assert.ok(made.linkId, 'create() succeeded');
    await store.flush();
    assert.equal(store.lastWriteError(), null, 'the write landed');

    const file = path.join(dir, 'reach', 'links.json');
    assert.equal(fs.existsSync(file), true);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(onDisk.links.map((link) => [link.grantorInstanceId, link.grantorName]), [['g1', 'Local CTM']]);

    // A fresh store over the same dir reads it back, so nothing else about persistence changed.
    const fresh = links.createLinkStore({ dataDir: dir });
    await fresh.load();
    assert.deepEqual(fresh.list().map((link) => link.grantorInstanceId), ['g1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a test file run WITHOUT node\'s --test runner (no NODE_TEST_CONTEXT) is still refused', async () => {
  // A fixture row created by a reach test file can escape its temp dir. The escape is the
  // test-data-dir guard's own detector: node's `--test` runner is what stamps `NODE_TEST_CONTEXT`, so a test FILE
  // executed directly (`node tests/<file>.test.js` — what an ad-hoc run does) never gets it, the
  // refusal returned null, and the fixture's queued write re-resolved onto the fallback data home.
  //
  // This process IS such a test file (`process.argv[1]`/`require.main` end in `.test.js`), so with
  // NODE_TEST_CONTEXT removed the refusal must still fire on the entry-point signal alone. On the
  // unpatched detector this writes (here: fails on the filesystem, since OUTSIDE is unwritable) and
  // never carries the refusal code — the test fails.
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const store = links.createLinkStore({ dataDir: OUTSIDE });
    const refusal = refusalOf(() => store.create({ grantorInstanceId: 'member-one', grantorName: 'Box Alpha' }));
    await store.flush();
    // Refused either at the call (synchronously) or at the queued write — never persisted.
    const error = refusal || store.lastWriteError();
    assert.ok(error, 'the write outside os.tmpdir() was refused, not performed');
    assert.equal(error.code, REFUSED, `expected ${REFUSED}, got ${error && error.code}`);
    assert.equal(fs.existsSync(OUTSIDE), false, 'nothing was created outside tmp');
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = saved;
  }
});

test('an explicit dataDir under os.tmpdir() persists (the realpath comparison, not a string prefix)', async () => {
  // TMPDIR on macOS is reached through a symlink (`/var` -> `/private/var`), and a runner re-points it
  // at its own run root: a store rooted at the LITERAL os.tmpdir() string must still be recognised as
  // inside it, which is why both sides are realpath'd.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-hermetic-alias-'));
  try {
    const store = links.createLinkStore({ dataDir: dir });
    store.create({ grantorInstanceId: 'g2', grantorName: 'box-a' });
    await store.flush();
    assert.equal(store.lastWriteError(), null);
    assert.equal(fs.existsSync(path.join(dir, 'reach', 'links.json')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
