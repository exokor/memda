'use strict';

// packages/shared/platform/links.js.
//
// Junctions and hard links cannot be created on the Linux gate, so the win32 branch is driven
// through an injected fs spy; the POSIX branch runs against a real temporary directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const links = require('../../packages/shared/platform/links.js');

function recordingFs(overrides = {}) {
  const calls = [];
  const record = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...{
      symlinkSync: record('symlinkSync'),
      linkSync: record('linkSync'),
      copyFileSync: record('copyFileSync'),
      unlinkSync: record('unlinkSync'),
      rmdirSync: record('rmdirSync'),
      renameSync: record('renameSync'),
      writeFileSync: record('writeFileSync'),
    },
    ...overrides,
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-platform-links-'));
}

test('linkDir is a directory symlink on posix and a junction on win32', () => {
  const posix = recordingFs();
  links.linkDir('C:\\src\\app', 'C:\\link', { platform: 'linux', fs: posix });
  assert.deepEqual(posix.calls, [['symlinkSync', 'C:\\src\\app', 'C:\\link', 'dir']]);
  const win = recordingFs();
  links.linkDir('C:\\src\\app', 'C:\\link', { platform: 'win32', fs: win });
  assert.deepEqual(win.calls, [['symlinkSync', path.resolve('C:\\src\\app'), 'C:\\link', 'junction']]);
});

test('isLink reports a real symlink and a plain file, and is platform-free', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'file'), 'x');
    fs.symlinkSync('file', path.join(dir, 'link'));
    assert.equal(links.isLink(path.join(dir, 'link')), true);
    assert.equal(links.isLink(path.join(dir, 'file')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unlinkDir unlinks on posix and rmdirs on win32', () => {
  const posix = recordingFs();
  links.unlinkDir('/tmp/link', { platform: 'linux', fs: posix });
  assert.deepEqual(posix.calls, [['unlinkSync', '/tmp/link']]);
  const win = recordingFs();
  links.unlinkDir('C:\\link', { platform: 'win32', fs: win });
  assert.deepEqual(win.calls, [['rmdirSync', 'C:\\link']]);
});

test('linkFile symlinks on posix, hard-links on win32, and copies when the volume refuses', () => {
  const posix = recordingFs();
  assert.equal(links.linkFile('a', 'b', { platform: 'linux', fs: posix }), 'symlink');
  assert.deepEqual(posix.calls, [['symlinkSync', 'a', 'b']]);

  const win = recordingFs();
  assert.equal(links.linkFile('a', 'b', { platform: 'win32', fs: win }), 'hardlink');
  assert.deepEqual(win.calls, [['linkSync', 'a', 'b']]);

  const crossDrive = recordingFs({
    linkSync: () => { const error = new Error('cross-device'); error.code = 'EXDEV'; throw error; },
  });
  assert.equal(links.linkFile('a', 'b', { platform: 'win32', fs: crossDrive }), 'copy');
  assert.deepEqual(crossDrive.calls, [['copyFileSync', 'a', 'b']]);
});

test('readPointers reads symlinks on posix and pointers.json on win32', () => {
  const posix = recordingFs({ readlinkSync: (p) => (p.endsWith('current') ? 'releases/2' : 'releases/1') });
  assert.deepEqual(links.readPointers('/app', { platform: 'linux', fs: posix }), { current: 'releases/2', previous: 'releases/1' });

  const missing = recordingFs({ readlinkSync: () => { throw new Error('ENOENT'); } });
  assert.deepEqual(links.readPointers('/app', { platform: 'linux', fs: missing }), { current: null, previous: null });

  const win = recordingFs({
    readFileSync: () => JSON.stringify({ schema: 1, current: 'releases/2', previous: null }),
  });
  assert.deepEqual(links.readPointers('C:\\app', { platform: 'win32', fs: win }), { current: 'releases/2', previous: null });

  const noFile = recordingFs({ readFileSync: () => { throw new Error('ENOENT'); } });
  assert.deepEqual(links.readPointers('C:\\app', { platform: 'win32', fs: noFile }), { current: null, previous: null });
});

test('writePointer writes a symlink plus rename on posix', () => {
  const posix = recordingFs();
  links.writePointer('/app', 'current', 'releases/3', { platform: 'linux', fs: posix });
  assert.deepEqual(posix.calls, [
    ['unlinkSync', path.join('/app', '.current.tmp')],
    ['symlinkSync', 'releases/3', path.join('/app', '.current.tmp')],
    ['renameSync', path.join('/app', '.current.tmp'), path.join('/app', 'current')],
  ]);
});

test('writePointer rewrites pointers.json and recreates the junction on win32', () => {
  const written = [];
  const win = recordingFs({
    readFileSync: () => JSON.stringify({ schema: 1, current: 'releases/2', previous: null }),
  });
  win.writeFileSync = (file, data) => {
    written.push([file, JSON.parse(data)]);
    win.calls.push(['writeFileSync', file, data]);
  };
  links.writePointer('C:\\app', 'current', 'releases/3', { platform: 'win32', fs: win });
  assert.equal(written.length, 1);
  assert.deepEqual(written[0][1], { schema: 1, current: 'releases/3', previous: 'releases/2' });
  const names = win.calls.map((call) => call[0]);
  assert.deepEqual(names, ['writeFileSync', 'renameSync', 'rmdirSync', 'symlinkSync']);
  assert.match(win.calls[3][1], /releases[\\/]3$/);
  assert.equal(win.calls[3][3], 'junction');
});

test('writePointer refuses an unknown pointer name', () => {
  assert.throws(() => links.writePointer('/app', 'sideways', 'releases/1', { platform: 'linux', fs: recordingFs() }), /unknown pointer name/);
});
