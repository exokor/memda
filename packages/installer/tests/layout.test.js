'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../lib/layout');
const { CURRENT, homeDirCandidates } = require('../lib/brand');
const { tmpDir } = require('./helpers');

const HOME = '/Users/example';

test('the default layout is ~/<current brand home>, with the data inside it', () => {
  const l = L.resolveLayout({ flags: {}, env: {}, home: HOME, cwd: '/x' });
  assert.equal(l.root, path.join(HOME, CURRENT.homeDirName));
  assert.equal(l.source, path.join(l.root, 'source'));
  assert.equal(l.dataDir, path.join(l.root, 'data'));
  assert.equal(l.dataIsDefault, true);
});

test('precedence: flag over env over default; ~ and relative paths expand', () => {
  const env = { MEMDA_INSTALL_DIR: '~/from-env', MEMDA_INSTALL_DATA_DIR: '/env/data' };
  assert.equal(L.resolveLayout({ flags: {}, env, home: HOME, cwd: '/x' }).root, '/Users/example/from-env');
  assert.equal(L.resolveLayout({ flags: { dir: 'rel' }, env, home: HOME, cwd: '/work' }).root, '/work/rel');
  const l = L.resolveLayout({ flags: { dataDir: '~/mydata' }, env, home: HOME, cwd: '/x' });
  assert.equal(l.dataDir, '/Users/example/mydata');
  assert.equal(l.dataIsDefault, false);
  assert.equal(L.resolveLayout({ flags: {}, env, home: HOME, cwd: '/x' }).dataDir, '/env/data');
});

test('the current brand home is allowed, a directory inside any brand home is not, nor a data dir inside one', () => {
  const at = (flags) => L.resolveLayout({ flags, env: {}, home: HOME, cwd: '/x' });
  const own = path.join(HOME, CURRENT.homeDirName);
  // The default root is the current brand's home itself, so naming it is not a refusal any more.
  assert.doesNotThrow(() => L.assertSafeLayout(at({ dir: own })));
  assert.doesNotThrow(() => L.assertSafeLayout(at({})));
  // A directory INSIDE a brand home (the previous installer's location) still is.
  assert.throws(() => L.assertSafeLayout(at({ dir: path.join(own, 'new') })), /previous installer/);
  // An explicit --data-dir under a brand home is the sharing this guards against; the default
  // <root>/data is not.
  assert.throws(() => L.assertSafeLayout(at({ dataDir: path.join(own, 'data') })), /may hold an existing install/);
  assert.doesNotThrow(() => L.assertSafeLayout(at({ dataDir: path.join(own, 'data') }), { allowPrimaryData: true }));
  assert.throws(() => L.assertSafeLayout(at({ dir: '~' })), /dedicated directory/);
  assert.throws(() => L.assertSafeLayout(at({ dir: '/' })), /dedicated directory/);
});

test('refuses a directory inside EVERY home dir the brand has used, current and legacy', () => {
  const at = (flags) => L.resolveLayout({ flags, env: {}, home: HOME, cwd: '/x' });
  const candidates = homeDirCandidates(HOME);
  assert.ok(candidates.length >= 1, 'at least the current home directory');
  for (const homeDir of candidates) {
    assert.throws(() => L.assertSafeLayout(at({ dir: path.join(homeDir, 'x') })), /previous installer/, homeDir);
    assert.throws(() => L.assertSafeLayout(at({ dataDir: path.join(homeDir, 'data') })), /may hold an existing install/, homeDir);
  }
});

test('classifyRoot: absent / empty / installer / foreign', (t) => {
  const dir = tmpDir(t);
  const l = L.resolveLayout({ flags: { dir: path.join(dir, 'r') }, env: {}, home: HOME, cwd: dir });
  assert.equal(L.classifyRoot(l), 'absent');
  fs.mkdirSync(l.root);
  assert.equal(L.classifyRoot(l), 'empty');
  fs.writeFileSync(path.join(l.root, 'notes.txt'), 'x');
  assert.equal(L.classifyRoot(l), 'foreign');
  fs.rmSync(path.join(l.root, 'notes.txt'));
  L.writeMarker(l, { port: 1 });
  assert.equal(L.classifyRoot(l), 'installer');
  assert.equal(L.readMarker(l).tool, 'create-memda');
});

test('readMarker rejects files this installer did not write', (t) => {
  const dir = tmpDir(t);
  const l = L.resolveLayout({ flags: { dir }, env: {}, home: HOME, cwd: dir });
  assert.equal(L.readMarker(l), null);
  fs.writeFileSync(l.marker, '{"schema":99}');
  assert.throws(() => L.readMarker(l), /not written by this installer/);
  fs.writeFileSync(l.marker, 'not json');
  assert.throws(() => L.readMarker(l), /not valid JSON/);
});

test('compareVersions', () => {
  assert.equal(L.compareVersions('24.22.0', '24.22.0'), 0);
  assert.equal(L.compareVersions('v24.21.9', '24.22.0'), -1);
  assert.equal(L.compareVersions('25.0.0', '24.22.0'), 1);
  assert.equal(L.compareVersions('24.100.0', '24.22.0'), 1);
});
