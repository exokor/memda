'use strict';

// The four shared test helpers refuse a MARKED live data dir with
// MEMDA_LIVE_DATA_PROTECTED, test-isolation.assertIsolatedPath answers false for one, every
// project's hermetic child env preloads the shield, and tempDataDir(t) owns a tagged,
// self-removing data dir.
//
// Nothing here touches a real ~/.memda path: the marked tree lives in a mkdtemp dir under
// os.tmpdir(), and no test writes through an inherited CTM_DATA_DIR/MEMDA_DATA_DIR.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LIVE_MARKER } = require('@memda/shared/live-data-guard');
const { buildHermeticTestEnv, LIVE_DATA_SHIELD_PATH } = require('../../../tools/lib-test-env');
const { tempDataDir, DISPOSABLE_TAG } = require('../../../tools/lib-test-home');
// The project directory names come from the ONE layout table, never from a literal: the
// OSS export re-spells this tree's directories (tools/layout-literal-lint.js).
const { NAME_TO_PROJECT, projectDirs } = require('../../../tools/lib-repo-layout');
const { cloneDb } = require('../tests/helpers/temp-db');
const { startServer } = require('../tests/helpers/server-fixture');
const { assertIsolatedPath } = require('../lib/test-isolation');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const AGENT_DIR = NAME_TO_PROJECT.get('@memda/agent');

/** A mkdtemp dir carrying the live marker writes into the primary's data dirs. */
function markedTempDir(t, prefix = 'live-data-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.writeFileSync(path.join(dir, LIVE_MARKER), '{"version":1,"instanceId":"probe","role":"ctm-data"}\n');
  t.after(() => {
    // The marker file comes out FIRST: a plain file inside a marked dir is deliberately not
    // protected (rule d covers database-family files only), while the marked tree itself is --
    // and the CTM test child runs under the shield, which would refuse the recursive delete.
    try { fs.unlinkSync(path.join(dir, LIVE_MARKER)); } catch { /* expected: already gone */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** A plain mkdtemp dir with no marker anywhere on its chain. */
function unmarkedTempDir(t, prefix = 'unmarked-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isProtectedError(error) {
  return !!error && error.code === 'MEMDA_LIVE_DATA_PROTECTED';
}

// ---------------------------------------------------------------------------------------------
// One case per helper.
// ---------------------------------------------------------------------------------------------

test('CTM temp-db.cloneDb refuses a marked live data dir before writing anything', (t) => {
  const dir = markedTempDir(t);
  assert.throws(() => cloneDb(dir, { name: 'never-written.db' }), isProtectedError);
  assert.equal(fs.existsSync(path.join(dir, 'never-written.db')), false, 'no clone may be written');
});

test('server-fixture.startServer refuses a marked positional dataDir before spawning', async (t) => {
  const dir = markedTempDir(t);
  await assert.rejects(
    () => startServer({ dataDir: dir }),
    (error) => isProtectedError(error),
    'startServer must refuse a marked dataDir',
  );
});

test('server-fixture.startServer refuses a marked env.CTM_DATA_DIR', async (t) => {
  const marked = markedTempDir(t);
  const dataDir = unmarkedTempDir(t);
  await assert.rejects(
    () => startServer({ dataDir, env: { CTM_DATA_DIR: marked } }),
    (error) => isProtectedError(error),
    'startServer must refuse a marked env.CTM_DATA_DIR',
  );
});

// The Memda twin (assertDisposableDataDir on a marked dir) lives in the agent package's own
// tests/temp-brain-db-guard.test.js: the OSS export ships no cross-package test helpers.

test('test-isolation.assertIsolatedPath is false for a marked tmp dir, true for a plain one', (t) => {
  const marked = markedTempDir(t);
  const plain = unmarkedTempDir(t);
  // Both children exist: the guard's rule (c) covers an EXISTING directory inside a marked dir,
  // and this test is about the marker rule, not about path existence.
  fs.mkdirSync(path.join(marked, 'child'));
  fs.mkdirSync(path.join(plain, 'child'));
  assert.equal(assertIsolatedPath(marked), false, 'a marked dir is not isolated');
  assert.equal(assertIsolatedPath(path.join(marked, 'child')), false, 'nor is a dir inside it');
  assert.equal(assertIsolatedPath(plain), true, 'an unmarked tmp dir stays isolated');
  assert.equal(assertIsolatedPath(path.join(plain, 'child')), true);
});

// ---------------------------------------------------------------------------------------------
// Every project's hermetic child env carries the shield preload, exactly once.
// ---------------------------------------------------------------------------------------------

test('every project\'s hermetic child env preloads the repo live-data shield exactly once', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermetic-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // The REPO copy, not the installed ~/.memda/bin one (the gate must exercise the tree
  // under test), and the same file the layout table says lives in the shared directory.
  assert.equal(LIVE_DATA_SHIELD_PATH, path.join(REPO_ROOT, projectDirs()['shared-storage'], 'live-data-shield.cjs'));
  assert.equal(fs.existsSync(LIVE_DATA_SHIELD_PATH), true, LIVE_DATA_SHIELD_PATH);

  const token = `--require=${LIVE_DATA_SHIELD_PATH}`;
  for (const project of ['ctm', AGENT_DIR, 'root']) {
    const env = buildHermeticTestEnv({ project, tmpRoot, baseEnv: { HOME: '/Users/example-x' } });
    const flags = String(env.NODE_OPTIONS || '').split(/\s+/).filter(Boolean);
    assert.equal(flags.filter((flag) => flag === token).length, 1, `${project}: ${env.NODE_OPTIONS}`);
  }
});

// ---------------------------------------------------------------------------------------------
// tempDataDir(t) -- node:test's missing t.TempDir().
// ---------------------------------------------------------------------------------------------

let _tempDataDirFromFirstTest = null;

test('tempDataDir returns an existing, tagged dir directly under realpath(os.tmpdir())', (t) => {
  const dir = tempDataDir(t);
  _tempDataDirFromFirstTest = dir;
  assert.equal(fs.existsSync(dir), true);
  assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir()));
  assert.equal(path.basename(dir).startsWith('memda-test-data-'), true, path.basename(dir));
  const tag = JSON.parse(fs.readFileSync(path.join(dir, DISPOSABLE_TAG), 'utf8'));
  assert.equal(tag.pid, process.pid);
  assert.equal(Number.isNaN(Date.parse(tag.createdAt)), false, tag.createdAt);
});

test('tempDataDir takes a custom prefix and needs no inherited data dir', (t) => {
  const dir = tempDataDir(t, 'custom-');
  assert.equal(path.basename(dir).startsWith('custom-'), true, path.basename(dir));
  assert.equal(fs.existsSync(dir), true);
});

test('the dir from the first test is gone (its t.after removed it)', () => {
  assert.ok(_tempDataDirFromFirstTest, 'the first test must have run');
  assert.equal(fs.existsSync(_tempDataDirFromFirstTest), false);
});

test('tempDataDir throws a TypeError without a node:test context exposing after()', () => {
  for (const bad of [undefined, null, {}, { after: 'nope' }]) {
    assert.throws(() => tempDataDir(bad), TypeError, JSON.stringify(bad));
  }
});
