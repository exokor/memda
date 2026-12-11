'use strict';

//
// The primary CTM's stdout/stderr are launchd StandardOutPath/StandardErrorPath files, opened
// O_APPEND once for the life of the process (tools/install-service.sh). Nothing rotated them:
// ctm.err and ctm.log grew into the gigabytes. Rename-based rotation cannot help — the
// writer holds the inode — so the only in-process rotation is copy-then-ftruncate through the fd we
// already have. These tests pin that contract against a REAL O_APPEND fd, including the two
// properties that make it safe to run unattended: a non-matching inode (a dev instance, a TTY, a
// shell redirect) and a non-file fd (a pipe) must be untouched no-ops.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const {
  STDIO_ROTATE_KEEP,
  STDIO_ROTATE_MAX_BYTES,
  rotateInheritedStdio,
} = require('../lib/memda-log-rotation');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stdio-rotation-'));
}

function archivesIn(dir, base) {
  return fs.readdirSync(dir).filter((name) => name.startsWith(`${base}.`) && name.endsWith('.gz')).sort();
}

test('constants: the shipped defaults are 64 MiB and 3 archives', () => {
  assert.equal(STDIO_ROTATE_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(STDIO_ROTATE_KEEP, 3);
});

test('rotating an O_APPEND fd empties the live file, archives the bytes, and the next write lands at offset 0', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'ctm.log');
  // 'a' is O_APPEND — exactly how launchd opens StandardOutPath.
  const fd = fs.openSync(logPath, 'a');
  try {
    const before = Buffer.from('x'.repeat(9000));
    fs.writeSync(fd, before);
    assert.equal(fs.statSync(logPath).size, before.length);

    const result = await rotateInheritedStdio({ fd, logPath, maxBytes: 4096 });
    assert.equal(result.rotated, true);
    assert.equal(result.reason, 'rotated');
    assert.equal(typeof result.archive, 'string');
    assert.equal(path.dirname(result.archive), dir, 'the archive sits beside the log');
    assert.match(path.basename(result.archive), /^ctm\.log\.\d{8}-\d{6}\.gz$/);

    // The live file is the one rotation notice and nothing else.
    const notice = fs.readFileSync(logPath, 'utf8');
    assert.equal(notice, `[log-rotation] rotated ctm.log at 9000 bytes -> ${result.archive}\n`);
    assert.equal(notice.split('\n').length, 2, 'exactly one line plus the trailing newline');

    // The archive is the pre-rotation bytes, byte for byte.
    assert.deepEqual(zlib.gunzipSync(fs.readFileSync(result.archive)), before);
    assert.equal(fs.existsSync(result.archive.slice(0, -3)), false, 'the uncompressed clone is removed');

    // The next write through the SAME fd follows the notice (no sparse hole at the old offset).
    fs.writeSync(fd, 'next-line\n');
    assert.equal(fs.readFileSync(logPath, 'utf8'), `${notice}next-line\n`);
    assert.equal(fs.statSync(logPath).size, Buffer.byteLength(notice) + 'next-line\n'.length);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keep=2 across three rotations leaves exactly the newest two archives', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'ctm.err');
  const fd = fs.openSync(logPath, 'a');
  const base = new Date(Date.UTC(2026, 8, 28, 17, 45, 17));
  const expectedByArchive = new Map();
  try {
    for (let index = 0; index < 3; index += 1) {
      fs.writeSync(fd, 'y'.repeat(5000));
      const pre = fs.readFileSync(logPath);
      // A fixed 1s-apart clock: the stamp has second resolution, so three distinct archives need
      // three distinct seconds.
      const result = await rotateInheritedStdio({
        fd,
        logPath,
        maxBytes: 4096,
        keep: 2,
        now: () => new Date(base.getTime() + index * 1000),
      });
      assert.equal(result.reason, 'rotated');
      expectedByArchive.set(path.basename(result.archive), pre);
    }

    const archives = archivesIn(dir, 'ctm.err');
    // The pre-existing manual archives use the same `<name>.<stamp>.gz` shape, so they are pruned
    // by the same rule and counted by the same keep.
    assert.deepEqual(archives, ['ctm.err.20260928-174518.gz', 'ctm.err.20260928-174519.gz']);
    for (const name of archives) {
      assert.deepEqual(zlib.gunzipSync(fs.readFileSync(path.join(dir, name))), expectedByArchive.get(name));
    }
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an fd whose inode does not match logPath is inode-mismatch and touches nothing', async () => {
  const dir = tempDir();
  const fdPath = path.join(dir, 'ctm.log');
  const otherPath = path.join(dir, 'other.log');
  fs.writeFileSync(fdPath, 'a'.repeat(8192));
  fs.writeFileSync(otherPath, 'b'.repeat(8192));
  const fd = fs.openSync(fdPath, 'a');
  try {
    const before = fs.readdirSync(dir).sort();
    const result = await rotateInheritedStdio({ fd, logPath: otherPath, maxBytes: 4096 });
    assert.deepEqual(result, { rotated: false, reason: 'inode-mismatch' });
    assert.equal(fs.readFileSync(fdPath, 'utf8'), 'a'.repeat(8192), 'the fd target is untouched');
    assert.equal(fs.readFileSync(otherPath, 'utf8'), 'b'.repeat(8192), 'logPath is untouched');
    assert.deepEqual(fs.readdirSync(dir).sort(), before, 'no clone/archive was created');
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing logPath is inode-mismatch, never a create', async () => {
  const dir = tempDir();
  const fdPath = path.join(dir, 'ctm.log');
  fs.writeFileSync(fdPath, 'a'.repeat(8192));
  const fd = fs.openSync(fdPath, 'a');
  try {
    const result = await rotateInheritedStdio({ fd, logPath: path.join(dir, 'nope.log'), maxBytes: 4096 });
    assert.deepEqual(result, { rotated: false, reason: 'inode-mismatch' });
    assert.deepEqual(fs.readdirSync(dir), ['ctm.log']);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pipe fd is not-file and touches nothing', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'ctm.log');
  fs.writeFileSync(logPath, 'c'.repeat(8192));
  // A real OS pipe: the child's stdout read end, which libuv exposes through the stream handle.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const pipeFd = child.stdout?._handle?.fd;
    assert.ok(Number.isInteger(pipeFd), 'the spawned stdio pipe must expose an fd for this check');
    assert.equal(fs.fstatSync(pipeFd).isFile(), false, 'a pipe is not a regular file');

    const before = fs.readdirSync(dir).sort();
    const result = await rotateInheritedStdio({ fd: pipeFd, logPath, maxBytes: 4096 });
    assert.deepEqual(result, { rotated: false, reason: 'not-file' });
    assert.equal(fs.readFileSync(logPath, 'utf8'), 'c'.repeat(8192));
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a character device fd is not-file and touches nothing', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'ctm.log');
  fs.writeFileSync(logPath, 'd'.repeat(8192));
  const fd = fs.openSync('/dev/null', 'w');
  try {
    const result = await rotateInheritedStdio({ fd, logPath, maxBytes: 4096 });
    assert.deepEqual(result, { rotated: false, reason: 'not-file' });
    assert.equal(fs.readFileSync(logPath, 'utf8'), 'd'.repeat(8192));
    assert.deepEqual(fs.readdirSync(dir), ['ctm.log']);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a log under the threshold is below-threshold and untouched', async () => {
  const dir = tempDir();
  const logPath = path.join(dir, 'ctm.log');
  const fd = fs.openSync(logPath, 'a');
  try {
    fs.writeSync(fd, 'small\n');
    const result = await rotateInheritedStdio({ fd, logPath, maxBytes: 4096 });
    assert.deepEqual(result, { rotated: false, reason: 'below-threshold' });
    assert.equal(fs.readFileSync(logPath, 'utf8'), 'small\n');
    assert.deepEqual(fs.readdirSync(dir), ['ctm.log']);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
