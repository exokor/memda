'use strict';

// packages/shared/platform/fs-replace.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const fsReplace = require('../../packages/shared/platform/fs-replace.js');

function failingRenameSync(failures, code = 'EPERM') {
  const calls = [];
  return {
    calls,
    fs: {
      renameSync: (src, dst) => {
        calls.push([src, dst]);
        if (calls.length <= failures) {
          const error = new Error(`rename denied (attempt ${calls.length})`);
          error.code = code;
          throw error;
        }
      },
    },
  };
}

test('renameReplaceSync retries the Git for Windows schedule on win32 and rethrows the first error', () => {
  const retries = [];
  const twoFailures = failingRenameSync(2);
  fsReplace.renameReplaceSync('a', 'b', { platform: 'win32', fs: twoFailures.fs, onRetry: (event) => retries.push(event) });
  assert.equal(twoFailures.calls.length, 3);
  assert.deepEqual(retries, [
    { attempt: 1, code: 'EPERM', dst: 'b' },
    { attempt: 2, code: 'EPERM', dst: 'b' },
  ]);
});

test('renameReplaceSync rethrows the first error after the last delay', () => {
  const retries = [];
  const alwaysFails = failingRenameSync(6);
  let thrown = null;
  try {
    fsReplace.renameReplaceSync('a', 'b', { platform: 'win32', fs: alwaysFails.fs, onRetry: (event) => retries.push(event) });
  } catch (error) {
    thrown = error;
  }
  assert.equal(alwaysFails.calls.length, fsReplace.WIN32_REPLACE_DELAYS_MS.length);
  assert.equal(retries.length, fsReplace.WIN32_REPLACE_DELAYS_MS.length - 1);
  assert.match(thrown.message, /attempt 1\)/);
  assert.equal(thrown.code, 'EPERM');
});

test('renameReplaceSync renames exactly once on linux', () => {
  const retries = [];
  const linux = failingRenameSync(0);
  fsReplace.renameReplaceSync('a', 'b', { platform: 'linux', fs: linux.fs, onRetry: (event) => retries.push(event) });
  assert.equal(linux.calls.length, 1);
  assert.deepEqual(retries, []);
});

test('renameReplaceSync renames a real file inside a temporary directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-platform-replace-'));
  try {
    fs.writeFileSync(path.join(dir, 'from.txt'), 'x');
    fsReplace.renameReplaceSync(path.join(dir, 'from.txt'), path.join(dir, 'to.txt'), { platform: 'linux' });
    assert.equal(fs.readFileSync(path.join(dir, 'to.txt'), 'utf8'), 'x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renameReplace retries on win32 and performs one rename on linux', async () => {
  const retries = [];
  let calls = 0;
  const fsApi = {
    rename: (src, dst, callback) => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('sharing violation');
        error.code = 'EBUSY';
        callback(error);
        return;
      }
      callback(null);
    },
  };
  await fsReplace.renameReplace('a', 'b', { platform: 'win32', fs: fsApi, onRetry: (event) => retries.push(event) });
  assert.equal(calls, 2);
  assert.deepEqual(retries, [{ attempt: 1, code: 'EBUSY', dst: 'b' }]);

  let linuxCalls = 0;
  await fsReplace.renameReplace('a', 'b', {
    platform: 'linux',
    fs: { rename: (src, dst, callback) => { linuxCalls += 1; callback(null); } },
  });
  assert.equal(linuxCalls, 1);
});

test('renameReplace does not retry a code that is not a sharing violation', async () => {
  let calls = 0;
  await assert.rejects(
    fsReplace.renameReplace('a', 'b', {
      platform: 'win32',
      fs: { rename: (src, dst, callback) => { calls += 1; const error = new Error('nope'); error.code = 'ENOENT'; callback(error); } },
    }),
    (error) => error.code === 'ENOENT',
  );
  assert.equal(calls, 1);
});

test('syncDir fsyncs the directory on linux and is a no-op on win32', async () => {
  const calls = [];
  const fsApi = {
    open: (dir, flag, callback) => { calls.push(['open', dir, flag]); callback(null, 7); },
    fsync: (handle, callback) => { calls.push(['fsync', handle]); callback(null); },
    close: (handle, callback) => { calls.push(['close', handle]); callback(null); },
  };
  assert.equal(await fsReplace.syncDir('/some/dir', { platform: 'linux', fs: fsApi }), true);
  assert.deepEqual(calls, [['open', '/some/dir', 'r'], ['fsync', 7], ['close', 7]]);
  assert.equal(await fsReplace.syncDir('/some/dir', { platform: 'win32', fs: fsApi }), false);
  assert.equal(calls.length, 3);
});

// --- The one atomic write, writeFileAtomic / writeFileAtomicSync -----------

function makeDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `memda-atomic-${tag}-`));
}

test('writeFileAtomic writes the content and leaves no temp file behind', async () => {
  const dir = makeDir('async');
  try {
    const target = path.join(dir, 'out.txt');
    await fsReplace.writeFileAtomic(target, 'hello');
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
    assert.deepEqual(fs.readdirSync(dir), ['out.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomicSync writes the content and leaves no temp file behind', () => {
  const dir = makeDir('sync');
  try {
    const target = path.join(dir, 'out.txt');
    fsReplace.writeFileAtomicSync(target, 'hello');
    assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
    assert.deepEqual(fs.readdirSync(dir), ['out.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomic applies the mode on POSIX', async () => {
  const dir = makeDir('mode');
  try {
    const target = path.join(dir, 'key.pem');
    await fsReplace.writeFileAtomic(target, 'x', { mode: 0o600 });
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomic removes the temp file when the rename fails', async () => {
  const dir = makeDir('async-fail');
  try {
    const target = path.join(dir, 'out.txt');
    const failing = Object.assign({}, fs, {
      rename: (src, dst, callback) => {
        const error = new Error('sharing violation');
        error.code = 'EBUSY';
        callback(error);
      },
    });
    await assert.rejects(
      fsReplace.writeFileAtomic(target, 'x', { platform: 'linux', fs: failing }),
      (error) => error.code === 'EBUSY',
    );
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomicSync removes the temp file when the rename fails', () => {
  const dir = makeDir('sync-fail');
  try {
    const target = path.join(dir, 'out.txt');
    const failing = Object.assign({}, fs, {
      renameSync: () => {
        const error = new Error('sharing violation');
        error.code = 'EBUSY';
        throw error;
      },
    });
    assert.throws(
      () => fsReplace.writeFileAtomicSync(target, 'x', { platform: 'linux', fs: failing }),
      (error) => error.code === 'EBUSY',
    );
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomic retries EBUSY twice on win32 on the Git for Windows schedule (mock timers)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const target = path.join(os.tmpdir(), 'memda-atomic-win32-retry.txt');
    const delays = [];
    let calls = 0;
    // A pure in-memory fs: the write half is promise microtasks only, so the mock clock alone drives
    // the retry delays (no real sleep, no real I/O).
    const fakeFs = {
      promises: {
        open: async () => ({ writeFile: async () => {}, sync: async () => {}, close: async () => {} }),
        unlink: async () => {},
      },
      open: (dir, flag, callback) => callback(null, 1),
      fsync: (handle, callback) => callback(null),
      close: (handle, callback) => callback(null),
      rename: (src, dst, callback) => {
        calls += 1;
        if (calls <= 2) {
          const error = new Error('sharing violation');
          error.code = 'EBUSY';
          callback(error);
          return;
        }
        callback(null);
      },
    };
    const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
    const pending = fsReplace.writeFileAtomic(target, 'payload', {
      platform: 'win32',
      fs: fakeFs,
      onRetry: (event) => delays.push(event),
    });
    await settle();
    assert.equal(calls, 1, 'the first attempt happens with no delay');
    t.mock.timers.tick(fsReplace.WIN32_REPLACE_DELAYS_MS[1]);
    await settle();
    assert.equal(calls, 2, 'the first delay was honoured');
    t.mock.timers.tick(fsReplace.WIN32_REPLACE_DELAYS_MS[2]);
    await settle();
    await pending;
    assert.equal(calls, 3, 'two EBUSY failures then a success');
    assert.deepEqual(fsReplace.WIN32_REPLACE_DELAYS_MS.slice(1, 3), [1, 10], 'Git for Windows schedule');
    assert.deepEqual(delays, [
      { attempt: 1, code: 'EBUSY', dst: target },
      { attempt: 2, code: 'EBUSY', dst: target },
    ]);
  } finally {
    t.mock.timers.reset();
  }
});


test('syncDirSync fsyncs the directory on linux and is a no-op on win32', () => {
  const calls = [];
  const fsApi = {
    openSync: (dir, flag) => { calls.push(['open', dir, flag]); return 7; },
    fsyncSync: (handle) => { calls.push(['fsync', handle]); },
    closeSync: (handle) => { calls.push(['close', handle]); },
  };
  assert.equal(fsReplace.syncDirSync('/some/dir', { platform: 'linux', fs: fsApi }), true);
  assert.deepEqual(calls, [['open', '/some/dir', 'r'], ['fsync', 7], ['close', 7]]);
  assert.equal(fsReplace.syncDirSync('/some/dir', { platform: 'win32', fs: fsApi }), false);
  assert.equal(calls.length, 3);
});

test('writeFileAtomicSync on win32 writes the file and skips the directory fsync', () => {
  const dir = makeDir('sync-win32');
  try {
    const target = path.join(dir, 'out.txt');
    let dirOpens = 0;
    const counting = Object.assign({}, fs, {
      openSync: (file, ...rest) => {
        if (file === dir) dirOpens += 1;
        return fs.openSync(file, ...rest);
      },
    });
    fsReplace.writeFileAtomicSync(target, 'win', { platform: 'win32', fs: counting });
    assert.equal(fs.readFileSync(target, 'utf8'), 'win');
    assert.equal(dirOpens, 0, 'win32 never opens the directory for fsync');
    assert.deepEqual(fs.readdirSync(dir), ['out.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
