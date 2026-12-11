'use strict';

// The guard's rule table, the marker writer and the primary test, exercised on a
// disposable temp tree.
//
// Nothing here touches a real ~/.memda path: every fixture is a mkdtemp under
// os.tmpdir(), and the only marked directory is <tmp>/live inside it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LIVE_MARKER,
  DB_FAMILY_RE,
  resolveTarget,
  liveRootOf,
  defaultLiveRoots,
  isProtected,
  assertNotLiveData,
  writeLiveMarker,
  isPrimaryProcess,
  _resetLiveDataGuardCache,
} = require('@memda/shared/live-data-guard.js');

// The default-root facts are memoised per process (for performance); start every
// run from a clean memo so this file never observes another file's state.
test.before(() => _resetLiveDataGuardCache());

// --- fixtures ---------------------------------------------------------------

/** <tmp>/live carries the marker; <tmp>/other is a plain unmarked sibling. */
function buildMarkedTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-guard-'));
  fs.mkdirSync(path.join(tmp, 'live', 'backups'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'other'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'live', LIVE_MARKER), '{"version":1,"instanceId":"fixture","role":"memda-data"}\n');
  fs.writeFileSync(path.join(tmp, 'live', 'state.json'), '{}\n');
  fs.writeFileSync(path.join(tmp, 'live', 'memda-brain.db'), 'fixture\n');
  fs.writeFileSync(path.join(tmp, 'other', 'x.db'), 'fixture\n');
  return tmp;
}

/**
 * Remove a tree that may contain markers. The marker files come out first: rule (b)
 * refuses a recursive delete of a directory whose child is a marked dir, so a
 * shielded runner (loads the preload into the hermetic env) can still clean up.

 */
function removeMarkedTree(dir) {
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === LIVE_MARKER) fs.unlinkSync(full);
    }
  };
  try {
    walk(dir);
  } catch { /* expected: the tree is already gone (a refusal test did not create it, or a control run removed it) */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The MEMDA_LIVE_DATA_PROTECTED error a refused op throws, or an assertion failure. */
function refusal(target) {
  try {
    assertNotLiveData(target);
  } catch (error) {
    return error;
  }
  throw new Error(`assertNotLiveData did not refuse ${target}`);
}

function assertProtected(target, rule) {
  const error = refusal(target);
  assert.equal(error.code, 'MEMDA_LIVE_DATA_PROTECTED');
  assert.equal(error.rule, rule);
  assert.equal(error.op, 'delete');
  assert.equal(error.target, resolveTarget(target));
  assert.match(error.message, /^live-data guard: refusing delete of /);
  assert.match(error.message, new RegExp(`rule ${rule}\\)`));
  return error;
}

function isAncestor(ancestor, descendant) {
  const rel = path.relative(ancestor, descendant);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// --- rule table -------------------------------------------------------

test('rule a: a marked directory is refused', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  assert.equal(isProtected(path.join(tmp, 'live')).rule, 'a');
  const error = assertProtected(path.join(tmp, 'live'), 'a');
  assert.equal(error.root, fs.realpathSync(path.join(tmp, 'live')));
});

test('rule b: a strict ancestor of a marked directory is refused', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  const error = assertProtected(tmp, 'b');
  assert.equal(error.root, fs.realpathSync(path.join(tmp, 'live')));
  // The same rule refuses the real install's ancestors: `/` is a strict ancestor of an
  // existing default live root, which is what makes `rm -rf ~` / `rm -rf ~/.memda` fail.
  if (defaultLiveRoots().some((root) => fs.existsSync(root))) assert.equal(isProtected('/').rule, 'b');
});

test('rule c: a directory inside a marked directory is refused', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  const error = assertProtected(path.join(tmp, 'live', 'backups'), 'c');
  assert.equal(error.root, fs.realpathSync(path.join(tmp, 'live')));
});

test('rule d: database-family files inside a marked directory are refused', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  for (const name of ['memda-brain.db', 'memda-brain.db-wal', 'memda-brain.db-shm']) {
    assertProtected(path.join(tmp, 'live', name), 'd');
  }
});

test('a plain file inside a marked directory is allowed, and so is an unmarked db', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  const stateFile = path.join(tmp, 'live', 'state.json');
  assert.equal(isProtected(stateFile).protected, false);
  assert.equal(assertNotLiveData(stateFile), fs.realpathSync(stateFile));
  assert.equal(isProtected(path.join(tmp, 'other', 'x.db')).protected, false);
  assert.equal(assertNotLiveData(path.join(tmp, 'other', 'x.db')), fs.realpathSync(path.join(tmp, 'other', 'x.db')));
});

test('rule b does not flag an unrelated ancestor such as os.tmpdir()', () => {
  const tmpRoot = resolveTarget(os.tmpdir());
  // Only the default live roots (and a marked dir directly inside the target) can make
  // an ancestor protected; /tmp is an ancestor of a fixture tree, not of a live root.
  const holdsDefaultRoot = defaultLiveRoots().some((root) => isAncestor(tmpRoot, root));
  assert.notEqual(isProtected(tmpRoot).rule, 'b');
  if (!holdsDefaultRoot) assert.equal(isProtected(tmpRoot).protected, false);
});

test('a marker written mid-process is seen immediately (no negative caching)', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-guard-fresh-'));
  t.after(() => removeMarkedTree(tmp));
  const dir = path.join(tmp, 'plain');
  fs.mkdirSync(dir);
  assert.equal(isProtected(dir).protected, false);
  fs.writeFileSync(path.join(dir, LIVE_MARKER), '{"version":1,"instanceId":"late","role":"ctm-data"}\n');
  assert.equal(isProtected(dir).rule, 'a');
  const child = path.join(tmp, 'newchild');
  fs.mkdirSync(child);
  assert.equal(isProtected(child).protected, false);
  fs.writeFileSync(path.join(child, LIVE_MARKER), '{}\n');
  // rule b on the parent comes from the per-call child scan, not a cached fact.
  assert.equal(isProtected(tmp).rule, 'b');
  assert.equal(isProtected(path.join(child, 'x.db')).rule, 'd');
});

test('rule d recognises the db family names and nothing else', () => {
  for (const name of ['a.db', 'a.sqlite', 'a.sqlite3', 'a.db-wal', 'a.db-shm', 'a.db-journal', 'A.DB']) {
    assert.equal(DB_FAMILY_RE.test(name), true, name);
  }
  for (const name of ['a.json', 'a.db.txt', 'a.dbx', 'db']) {
    assert.equal(DB_FAMILY_RE.test(name), false, name);
  }
});

// --- path resolution --------------------------------------------------------

test('resolveTarget never throws and resolves through the nearest existing ancestor', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  assert.equal(resolveTarget(path.join(tmp, 'live', 'state.json')), fs.realpathSync(path.join(tmp, 'live', 'state.json')));
  assert.equal(resolveTarget(path.join(tmp, 'nope', 'deep', 'x.db')), path.join(fs.realpathSync(tmp), 'nope', 'deep', 'x.db'));
  assert.equal(resolveTarget('/'), '/');
  assert.equal(typeof resolveTarget(''), 'string');
});

test('liveRootOf returns the nearest marked directory, or null', (t) => {
  const tmp = buildMarkedTree();
  t.after(() => removeMarkedTree(tmp));
  assert.equal(liveRootOf(path.join(tmp, 'live', 'state.json')), fs.realpathSync(path.join(tmp, 'live')));
  assert.equal(liveRootOf(path.join(tmp, 'other', 'x.db')), null);
});

// --- marker writer ----------------------------------------------------

test('writeLiveMarker writes valid JSON, skips an identical marker and rewrites a changed one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-marker-'));
  t.after(() => removeMarkedTree(dir));
  assert.equal(writeLiveMarker(dir, { instanceId: 'inst-1', role: 'ctm-data' }), true);
  const written = JSON.parse(fs.readFileSync(path.join(dir, LIVE_MARKER), 'utf8'));
  assert.equal(written.version, 1);
  assert.equal(written.instanceId, 'inst-1');
  assert.equal(written.role, 'ctm-data');
  assert.equal(Number.isNaN(Date.parse(written.writtenAt)), false);
  assert.equal(writeLiveMarker(dir, { instanceId: 'inst-1', role: 'ctm-data' }), false);
  assert.equal(writeLiveMarker(dir, { instanceId: 'inst-2', role: 'ctm-data' }), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LIVE_MARKER), 'utf8')).instanceId, 'inst-2');
  // The atomic tmp file is renamed onto the marker, never left behind.
  assert.deepEqual(fs.readdirSync(dir), [LIVE_MARKER]);
});

// --- primary detection ------------------------------------------------

test('isPrimaryProcess is true for a plain checkout and false for every non-primary marker', (t) => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-checkout-'));
  t.after(() => removeMarkedTree(checkout));
  // A plain clone's .git is a directory; a linked worktree's is a file. Creating the
  // directory keeps this deterministic wherever os.tmpdir() sits.
  fs.mkdirSync(path.join(checkout, '.git'));
  assert.equal(isPrimaryProcess({ env: {}, checkoutDir: checkout }), true);
  for (const env of [
    { CTM_DEV_INSTANCE: '1' },
    { DEV_CTM_PORT: '4000' },
    { CTM_TEST_CHILD_DATA_DIR: '/tmp/somewhere' },
    { NODE_TEST_CONTEXT: 'child' },
  ]) {
    assert.equal(isPrimaryProcess({ env, checkoutDir: checkout }), false, JSON.stringify(env));
  }
});
