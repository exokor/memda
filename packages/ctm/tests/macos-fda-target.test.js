// — unit coverage for packages/shared/macos-fda-target.js.
//
// macOS keys a Full Disk Access grant to the RESPONSIBLE process (the exec launchd started), so
// every FDA hint/reveal must be computed from the RUNNING exec path. On the measured box that is
// `~/.memda/notarized-node/bin/node` — no `.app` bundle exists there, so a fixed bundle path
// pointed the user at a file that is not on the disk (and a granted Homebrew `node`, which
// System Settings also lists as "node", never matched the running binary).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { fdaTargetForExec, fdaStaleGrantPaths } = require('@memda/shared/macos-fda-target');

test('an .app exec maps to the app bundle directory and its display name', () => {
  const target = fdaTargetForExec('/x/Memda.app/Contents/MacOS/Memda', {
    existsSync: () => true,
  });
  assert.deepEqual(target, {
    kind: 'app',
    path: '/x/Memda.app',
    displayName: 'Memda',
    exists: true,
  });
});

test('a plain binary maps to its realpath, and displayName is the resolved basename', () => {
  const calls = [];
  const target = fdaTargetForExec('/a/bin/node', {
    realpathSync: (p) => { calls.push(p); return '/b/node'; },
    existsSync: (p) => p === '/b/node',
  });
  assert.deepEqual(calls, ['/a/bin/node']);
  assert.deepEqual(target, {
    kind: 'binary',
    path: '/b/node',
    displayName: 'node',
    exists: true,
  });
});

test('a realpath failure falls back to the unresolved exec path', () => {
  const target = fdaTargetForExec('/a/bin/node', {
    realpathSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    existsSync: () => true,
  });
  assert.equal(target.kind, 'binary');
  assert.equal(target.path, '/a/bin/node');
  assert.equal(target.displayName, 'node');
  assert.equal(target.exists, true);
});

test('an empty / non-string execPath is null', () => {
  assert.equal(fdaTargetForExec(''), null);
  assert.equal(fdaTargetForExec(undefined), null);
  assert.equal(fdaTargetForExec(null), null);
  assert.equal(fdaTargetForExec(42), null);
});

test('exists follows the injected existsSync, and a throw reads as false', () => {
  assert.equal(fdaTargetForExec('/a/bin/node', { realpathSync: (p) => p, existsSync: () => false }).exists, false);
  assert.equal(fdaTargetForExec('/a/bin/node', { realpathSync: (p) => p, existsSync: () => true }).exists, true);
  assert.equal(
    fdaTargetForExec('/a/bin/node', { realpathSync: (p) => p, existsSync: () => { throw new Error('EACCES'); } }).exists,
    false,
  );
});

test('the default (real) deps resolve this process without throwing', () => {
  const target = fdaTargetForExec(process.execPath);
  assert.ok(target);
  assert.ok(path.isAbsolute(target.path));
  assert.equal(typeof target.displayName, 'string');
  assert.equal(target.exists, require('fs').existsSync(target.path));
});

// ---- fdaStaleGrantPaths --------------------------------------------------------
//
// macOS keys a bare executable's FDA grant to its PATH, so a migration from `~/.ctm` to `~/.memda`
// leaves the owner's grant on a path that no longer runs. The helper returns each live target's
// counterpart under the OLD home, but only when that old file still exists.

const HOME = '/h/.memda';
const OLD_HOME = '/h/.ctm';
const LIVE_TARGET = { kind: 'binary', path: '/h/.memda/notarized-node/bin/node', displayName: 'node', exists: true };

test('a live target under home yields its old-home counterpart when that path exists', () => {
  const exists = [];
  const stale = fdaStaleGrantPaths({
    targets: [LIVE_TARGET],
    home: HOME,
    migratedFrom: OLD_HOME,
    existsSync: (p) => { exists.push(p); return p === '/h/.ctm/notarized-node/bin/node'; },
  });
  assert.deepEqual(stale, [{ path: '/h/.ctm/notarized-node/bin/node', reason: 'migrated-home', target: '/h/.memda/notarized-node/bin/node' }]);
  assert.deepEqual(exists, ['/h/.ctm/notarized-node/bin/node'], 'the WHOLE relative path is what is probed');
});

test('an absent / empty stamp yields nothing', () => {
  const deps = { targets: [LIVE_TARGET], home: HOME, existsSync: () => true };
  assert.deepEqual(fdaStaleGrantPaths(deps), [], 'no migratedFrom');
  assert.deepEqual(fdaStaleGrantPaths({ ...deps, migratedFrom: '' }), [], 'empty migratedFrom');
  assert.deepEqual(fdaStaleGrantPaths({ ...deps, migratedFrom: undefined }), [], 'undefined migratedFrom');
  assert.deepEqual(fdaStaleGrantPaths({ ...deps, migratedFrom: 42 }), [], 'non-string migratedFrom');
});

test('an old file that is gone is dropped', () => {
  assert.deepEqual(fdaStaleGrantPaths({
    targets: [LIVE_TARGET], home: HOME, migratedFrom: OLD_HOME, existsSync: () => false,
  }), []);
});

test('a candidate equal to the live path (migratedFrom === home) is excluded', () => {
  assert.deepEqual(fdaStaleGrantPaths({
    targets: [LIVE_TARGET], home: HOME, migratedFrom: HOME, existsSync: () => true,
  }), []);
});

test('an existsSync throw reads as false (never name a path we cannot confirm)', () => {
  assert.deepEqual(fdaStaleGrantPaths({
    targets: [LIVE_TARGET], home: HOME, migratedFrom: OLD_HOME,
    existsSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
  }), []);
});

test('targets outside the current home, or with no path, are ignored', () => {
  assert.deepEqual(fdaStaleGrantPaths({
    targets: [{ path: '/elsewhere/node' }, { path: '' }, {}, null, LIVE_TARGET],
    home: HOME, migratedFrom: OLD_HOME, existsSync: (p) => p.startsWith('/h/.ctm/'),
  }), [{ path: '/h/.ctm/notarized-node/bin/node', reason: 'migrated-home', target: '/h/.memda/notarized-node/bin/node' }]);
});

test('a bare home prefix that is not a path boundary does not match (…/.memdaX)', () => {
  assert.deepEqual(fdaStaleGrantPaths({
    targets: [{ path: '/h/.memdaX/notarized-node/bin/node' }],
    home: HOME, migratedFrom: OLD_HOME, existsSync: () => true,
  }), [], 'home + "/" is the boundary, so a sibling sharing the prefix is not under home');
});

test('results are de-duplicated by path', () => {
  const stale = fdaStaleGrantPaths({
    targets: [LIVE_TARGET, { ...LIVE_TARGET }],
    home: HOME, migratedFrom: OLD_HOME, existsSync: () => true,
  });
  assert.deepEqual(stale, [{ path: '/h/.ctm/notarized-node/bin/node', reason: 'migrated-home', target: '/h/.memda/notarized-node/bin/node' }]);
});

test('a missing deps object is [] (never throws)', () => {
  assert.deepEqual(fdaStaleGrantPaths(), []);
  assert.deepEqual(fdaStaleGrantPaths({}), []);
  assert.deepEqual(fdaStaleGrantPaths({ targets: [LIVE_TARGET], home: '', migratedFrom: OLD_HOME }), []);
});
