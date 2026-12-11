'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const os = require('node:os');
const path = require('node:path');
const { resolveIsolatedDataDir, assertIsolatedPath, isolatedHomeFor } = require('../lib/test-isolation');

test('ignores an inherited CTM_DATA_DIR and always derives a tmpdir path', () => {
  const dir = resolveIsolatedDataDir({ env: { CTM_DATA_DIR: path.join(os.homedir(), '.memda', 'data') }, tag: 'x-1' });
  assert.ok(dir.startsWith(os.tmpdir()), dir);
  assert.ok(dir.endsWith('ctm-x-1'));
});

test('refuses the canonical data dir and any path outside tmpdir', () => {
  assert.equal(assertIsolatedPath(path.join(os.homedir(), '.memda', 'data')), false);
  assert.equal(assertIsolatedPath('/Users/example-nobody/.memda/data'), false);
  assert.equal(assertIsolatedPath(path.join(os.tmpdir(), 'ctm-x')), true);
  assert.throws(() => resolveIsolatedDataDir({ tmpdir: '/Users/example-nobody/.memda', tag: 'x' }), /must live under os\.tmpdir/);
});

test('isolated HOME lives inside the data dir', () => {
  assert.equal(isolatedHomeFor('/tmp/ctm-x'), '/tmp/ctm-x/home');
});

// Item C: an empty/non-string candidate must never resolve to process.cwd() and then be
// judged isolated (or not) by whatever directory the test runner happens to be invoked
// from -- it must always fail outright.
test('empty or non-string candidates never resolve to cwd -- always rejected', () => {
  assert.equal(assertIsolatedPath(''), false);
  assert.equal(assertIsolatedPath(null), false);
  assert.equal(assertIsolatedPath(undefined), false);
  assert.equal(assertIsolatedPath(0), false);
  assert.equal(assertIsolatedPath({}), false);
  // Even when cwd itself happens to live under tmpdir, an empty candidate must still fail --
  // proving the rejection is not incidentally passing this specific tmpdir/cwd combination.
  assert.equal(assertIsolatedPath('', { tmpdir: process.cwd() }), false);
});

// Item C: a path that IS the `.memda` directory itself (no child component after it) must
// be rejected exactly like one with a real subpath underneath -- the prior regex only
// matched when a separator followed `.memda`.
test('a bare .memda directory with no child is rejected, not just .memda/<child>', () => {
  const tmp = os.tmpdir();
  assert.equal(assertIsolatedPath(path.join(tmp, '.memda')), false);
  assert.equal(assertIsolatedPath(path.join(tmp, '.memda', 'data')), false);
  assert.equal(assertIsolatedPath(path.join(tmp, 'ctm-x', '.memda')), false);
  assert.equal(assertIsolatedPath(path.join(tmp, 'ctm-x')), true, 'a real isolated path is unaffected');
});
