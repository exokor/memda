'use strict';
// @test-inputs: ../lib/landing/json-dir-cache.js ../lib/landing/fix-request.js ../lib/program/conflict-escalate.js ../lib/landing/state.js

// Acceptance: the shared per-directory JSON cache behind
// `hasPendingResolve` (`lib/program/conflict-escalate.js`) and `readFixRequests`
// (`lib/landing/fix-request.js`). A second read of an unchanged directory performs ZERO
// `readFile` calls; a rewrite (atomic tmp-then-rename), a delete, an add and a torn file are all seen on
// the next call, with each caller keeping its own disposition for the torn one.
//
// Tier: unit. No server, no DB, no repository — temp directories only.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hasPendingResolve } = require('../lib/program/conflict-escalate');
const fixRequest = require('../lib/landing/fix-request');
const state = require('../lib/landing/state');
const { createJsonDirCache } = require('../lib/landing/json-dir-cache');

const made = [];
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'json-dir-cache-'));
  made.push(dir);
  return dir;
}

after(() => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a test dir already gone is nothing to clean */
    }
  }
});

// Count `fs.promises.readFile`/`fs.promises.stat` calls inside `fn`, restoring the real functions
// after. `stat` counts PER-FILE stats only: the directory gate adds one `stat` of the directory
// itself (its ino/mtimeNs/ctimeNs), which is not a per-file validation, so it is not counted here.
async function countFs(fn, { read = true, stat = false } = {}) {
  const counts = { read: 0, stat: 0 };
  const realRead = fs.promises.readFile;
  const realStat = fs.promises.stat;
  if (read) fs.promises.readFile = (...args) => { counts.read += 1; return realRead(...args); };
  if (stat) fs.promises.stat = (...args) => { if (String(args[0]).endsWith('.json')) counts.stat += 1; return realStat(...args); };
  try {
    const value = await fn();
    return { counts, value };
  } finally {
    fs.promises.readFile = realRead;
    fs.promises.stat = realStat;
  }
}

// Write a job record with an atomic tmp-then-rename, exactly as the landing writers do.
function writeAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function jobDir(root) {
  const dir = path.join(root, 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('json-dir-cache: the helper contract', () => {
  test('returns every *.json sorted by name and ignores non-json entries', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ n: 2 }));
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ n: 1 }));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
    const cache = createJsonDirCache();
    const rows = await cache.read(dir);
    assert.deepStrictEqual(rows.map((row) => row.name), ['a.json', 'b.json']);
    assert.deepStrictEqual(rows.map((row) => row.record.n), [1, 2]);
  });

  test('a missing directory is an empty list, never a throw', async () => {
    const cache = createJsonDirCache();
    assert.deepStrictEqual(await cache.read(path.join(tmpDir(), 'nope')), []);
  });

  test('a second read of an unchanged non-final directory reads nothing', async () => {
    const dir = tmpDir();
    for (let i = 0; i < 50; i += 1) writeAtomic(path.join(dir, `j${i}.json`), { i, state: 'landed' });
    const cache = createJsonDirCache();
    await cache.read(dir, { isFinal: () => false });
    const { counts, value } = await countFs(() => cache.read(dir, { isFinal: () => false }), { read: true, stat: true });
    assert.strictEqual(counts.read, 0, 'no readFile on an unchanged directory');
    assert.strictEqual(counts.stat, 50, 'every cached name is stat-validated');
    assert.strictEqual(value.length, 50);
  });

  test('a tmp-then-rename rewrite is re-read on the next call', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'j.json');
    writeAtomic(file, { state: 'queued', v: 1 });
    const cache = createJsonDirCache();
    assert.strictEqual((await cache.read(dir, { isFinal: () => false }))[0].record.v, 1);
    writeAtomic(file, { state: 'queued', v: 2 });
    assert.strictEqual((await cache.read(dir, { isFinal: () => false }))[0].record.v, 2);
  });

  test('a deleted name disappears and a new name appears', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ n: 1 }));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ n: 2 }));
    const cache = createJsonDirCache();
    assert.deepStrictEqual((await cache.read(dir, { isFinal: () => false })).map((r) => r.name), ['a.json', 'b.json']);
    fs.rmSync(path.join(dir, 'a.json'));
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ n: 3 }));
    assert.deepStrictEqual((await cache.read(dir, { isFinal: () => false })).map((r) => r.name), ['b.json', 'c.json']);
  });

  test('a torn file is skipped via onSkip and re-read once it is whole', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'torn.json'), '{"kind":');
    fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify({ id: 'good' }));
    const skipped = [];
    const cache = createJsonDirCache();
    const first = await cache.read(dir, { isFinal: () => false, onSkip: (file, error) => skipped.push([file, error]) });
    assert.deepStrictEqual(first.map((r) => r.name), ['good.json']);
    assert.strictEqual(skipped.length, 1);
    assert.ok(skipped[0][0].endsWith('torn.json'));
    // Whole now: the next call retries it (a skip is never cached).
    fs.writeFileSync(path.join(dir, 'torn.json'), JSON.stringify({ id: 'torn' }));
    const second = await cache.read(dir, { isFinal: () => false, onSkip: (file, error) => skipped.push([file, error]) });
    assert.deepStrictEqual(second.map((r) => r.name), ['good.json', 'torn.json']);
  });

  test('a final entry is returned with NO stat and NO read on the next call', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'f.json'), JSON.stringify({ state: 'landed' }));
    const cache = createJsonDirCache();
    await cache.read(dir, { isFinal: (record) => record.state === 'landed' });
    const { counts, value } = await countFs(() => cache.read(dir, { isFinal: (record) => record.state === 'landed' }), { read: true, stat: true });
    assert.strictEqual(counts.read, 0);
    assert.strictEqual(counts.stat, 0, 'a final entry is not even stat-ed');
    assert.strictEqual(value[0].record.state, 'landed');
  });
});

describe('hasPendingResolve uses the shared cache', () => {
  test('200 terminal + 2 non-terminal jobs — the second call reads no file and answers the same', async () => {
    const root = tmpDir();
    const dir = jobDir(root);
    for (let i = 0; i < 200; i += 1) writeAtomic(path.join(dir, `done-${i}.json`), { id: `done-${i}`, state: 'landed', resolves: 'other' });
    writeAtomic(path.join(dir, 'open.json'), { id: 'open', state: 'queued', resolves: 'target-x' });
    writeAtomic(path.join(dir, 'blocked.json'), { id: 'blocked', state: 'blocked', resolves: 'other' });

    const first = { pending: await hasPendingResolve(root, 'target-x'), none: await hasPendingResolve(root, 'nobody') };
    const { counts, value } = await countFs(async () => ({
      pending: await hasPendingResolve(root, 'target-x'),
      none: await hasPendingResolve(root, 'nobody'),
    }));
    assert.strictEqual(counts.read, 0, 'no job file is re-read when nothing changed');
    assert.deepStrictEqual(value, first, 'the booleans are identical across calls');
    assert.deepStrictEqual(first, { pending: true, none: false });
  });

  test('a job flipped tmp-then-rename is seen on the next call', async () => {
    const root = tmpDir();
    const dir = jobDir(root);
    const file = path.join(dir, 'r.json');
    writeAtomic(file, { id: 'r', state: 'landed', resolves: 'target-x' });
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), false, 'a landed resolve job is not pending');
    writeAtomic(file, { id: 'r', state: 'queued', resolves: 'target-x' });
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), true, 'a queued resolve job IS pending');
  });

  test('a deleted job disappears and a new one appears', async () => {
    const root = tmpDir();
    const dir = jobDir(root);
    writeAtomic(path.join(dir, 'a.json'), { id: 'a', state: 'queued', resolves: 'target-x' });
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), true);
    fs.rmSync(path.join(dir, 'a.json'));
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), false);
    writeAtomic(path.join(dir, 'b.json'), { id: 'b', state: 'queued', resolves: 'target-x' });
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), true);
  });

  test('a torn job file is skipped silently and retried next call', async () => {
    const root = tmpDir();
    const dir = jobDir(root);
    fs.writeFileSync(path.join(dir, 'torn.json'), '{"resolves":');
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), false);
    fs.writeFileSync(path.join(dir, 'torn.json'), JSON.stringify({ id: 'torn', state: 'queued', resolves: 'target-x' }));
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), true, 'the next call retries the torn file');
  });

  test('an injected deps.hasPendingResolve still wins', async () => {
    assert.strictEqual(await hasPendingResolve('/nowhere', 'x', { hasPendingResolve: async () => true }), true);
  });
});

describe('readFixRequests uses the shared cache', () => {
  test('a second read of an unchanged directory reads no file and returns equal records', async () => {
    const root = tmpDir();
    const dir = fixRequest.fixRequestsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 200; i += 1) writeAtomic(path.join(dir, `r${i}.json`), { id: `r${i}`, kind: 'main_red' });
    const first = await fixRequest.readFixRequests(root);
    const { counts, value } = await countFs(() => fixRequest.readFixRequests(root));
    assert.strictEqual(counts.read, 0, 'no request file is re-read when nothing changed');
    assert.deepStrictEqual(value, first);
    assert.strictEqual(first.length, 200);
  });

  test('a tmp-then-rename rewrite is seen on the next call', async () => {
    const root = tmpDir();
    const dir = fixRequest.fixRequestsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'r.json');
    writeAtomic(file, { id: 'r', kind: 'main_red', advisory: null });
    assert.strictEqual((await fixRequest.readFixRequests(root))[0].advisory, null);
    writeAtomic(file, { id: 'r', kind: 'main_red', advisory: { culprit: 'abc' } });
    assert.strictEqual((await fixRequest.readFixRequests(root))[0].advisory.culprit, 'abc');
  });

  test('a deleted request disappears and a new one appears', async () => {
    const root = tmpDir();
    const dir = fixRequest.fixRequestsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ id: 'a' }));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ id: 'b' }));
    assert.deepStrictEqual((await fixRequest.readFixRequests(root)).map((r) => r.id), ['a', 'b']);
    fs.rmSync(path.join(dir, 'a.json'));
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ id: 'c' }));
    assert.deepStrictEqual((await fixRequest.readFixRequests(root)).map((r) => r.id), ['b', 'c']);
  });

  test('a torn request is named via reportSkip and retried next call', async () => {
    const root = tmpDir();
    const dir = fixRequest.fixRequestsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify({ id: 'good' }));
    fs.writeFileSync(path.join(dir, 'torn.json'), '{"kind":');
    const original = process.stderr.write;
    const seen = [];
    process.stderr.write = (chunk, ...rest) => { seen.push(String(chunk)); return original.call(process.stderr, chunk, ...rest); };
    let records;
    try {
      records = await fixRequest.readFixRequests(root);
    } finally {
      process.stderr.write = original;
    }
    assert.deepStrictEqual(records.map((r) => r.id), ['good']);
    assert.ok(seen.join('').includes('torn.json'), `the skip names the file: ${seen.join('')}`);
    fs.writeFileSync(path.join(dir, 'torn.json'), JSON.stringify({ id: 'torn' }));
    assert.deepStrictEqual((await fixRequest.readFixRequests(root)).map((r) => r.id), ['good', 'torn']);
  });

  test('returns fresh shallow copies so a caller mutation cannot corrupt the cache', async () => {
    const root = tmpDir();
    const dir = fixRequest.fixRequestsDir(root);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ id: 'a', kind: 'code_red' }));
    const [record] = await fixRequest.readFixRequests(root);
    record.closed = true;
    const [again] = await fixRequest.readFixRequests(root);
    assert.strictEqual(again.closed, undefined, 'the cached record is untouched by a caller mutation');
    assert.notStrictEqual(record, again);
  });
});

// A probe of the terminal→non-terminal path the job cache must not shortcut. `blocked` and
// `parked_conflict` are in `TERMINAL_STATES` yet `recovery.js#recoverJob` moves them back to `queued`;
// this pins that `hasPendingResolve` sees the resurrected record (it never treats a job as final).
describe('a terminal job that is resurrected is still seen (no final shortcut for jobs)', () => {
  test('blocked -> queued via tmp-then-rename is reflected on the next call', async () => {
    const root = tmpDir();
    const dir = jobDir(root);
    const file = path.join(dir, 'p.json');
    writeAtomic(file, { id: 'p', state: 'blocked', resolves: 'target-x' });
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), false);
    // recoverJob's write: a fresh record (atomic rename) with state queued.
    writeAtomic(file, { id: 'p', state: 'queued', resolves: 'target-x', recoveredBy: { reason: 'branch-still-exists' } });
    assert.strictEqual(await hasPendingResolve(root, 'target-x'), true, 'the resurrected job is pending');
  });
});

// The directory-mtime gate in front of the per-file walk. A single
// `stat` of the DIRECTORY itself (its ino/mtimeNs/ctimeNs) proves the listing is unchanged, because
// every landing writer replaces files by a same-directory tmp-then-rename that bumps the PARENT
// directory's mtime. A COMPLETE, non-racy scan (mtime at least 1 s older than the scan start) therefore
// lets the next call return the cached entries with NO `readdir` and NO per-file `stat`. `now` is
// injected so the racy window is deterministic: a default `Date.now` scan right after a fresh write is
// always racy, which is what keeps the existing cache tests exercising the per-file walk.
describe('json-dir-cache: the directory-mtime gate', () => {
  // The directory mtime in MILLISECONDS, read at bigint precision.
  function dirMtimeMs(dir) {
    return Number(fs.statSync(dir, { bigint: true }).mtimeNs / 1000000n);
  }
  // A cache whose injected clock sits `offsetMs` after the directory's mtime: `offsetMs >= 1000` makes a
  // scan non-racy (mtime well outside the 1 s window); `offsetMs < 1000` makes it racy.
  function cacheAt(dir, offsetMs) {
    return createJsonDirCache({ now: () => dirMtimeMs(dir) + offsetMs });
  }
  // Count the fs calls `fn` makes, keeping every stat PATH so a directory stat can be told apart from a
  // per-file stat.
  async function countDirFs(fn) {
    const seen = { read: 0, readdir: 0, statPaths: [] };
    const real = { read: fs.promises.readFile, stat: fs.promises.stat, readdir: fs.promises.readdir };
    fs.promises.readFile = (...args) => { seen.read += 1; return real.read(...args); };
    fs.promises.stat = (...args) => { seen.statPaths.push(String(args[0])); return real.stat(...args); };
    fs.promises.readdir = (...args) => { seen.readdir += 1; return real.readdir(...args); };
    try {
      const value = await fn();
      return { seen, value };
    } finally {
      fs.promises.readFile = real.read;
      fs.promises.stat = real.stat;
      fs.promises.readdir = real.readdir;
    }
  }
  const fileStats = (seen) => seen.statPaths.filter((p) => p.endsWith('.json')).length;

  test('a non-racy full scan lets the next read skip every per-file stat and the readdir', async () => {
    const dir = tmpDir();
    for (let i = 0; i < 40; i += 1) writeAtomic(path.join(dir, `j${i}.json`), { i, state: 'landed' });
    const cache = cacheAt(dir, 2000);
    const first = await cache.read(dir, { isFinal: () => false });
    assert.strictEqual(first.length, 40);
    const { seen, value } = await countDirFs(() => cache.read(dir, { isFinal: () => false }));
    assert.strictEqual(seen.readdir, 0, 'no readdir when the directory identity is unchanged');
    assert.strictEqual(fileStats(seen), 0, 'no per-file stat when the directory identity is unchanged');
    assert.strictEqual(seen.read, 0, 'no file is re-read');
    assert.deepStrictEqual(value, first, 'the same records, in the same order');
  });

  test('the gate returns a FRESH array — a caller mutation cannot disturb the cache', async () => {
    const dir = tmpDir();
    writeAtomic(path.join(dir, 'a.json'), { id: 'a' });
    writeAtomic(path.join(dir, 'b.json'), { id: 'b' });
    const cache = cacheAt(dir, 2000);
    await cache.read(dir, { isFinal: () => false });
    const one = await cache.read(dir, { isFinal: () => false });
    one.length = 0;
    const two = await cache.read(dir, { isFinal: () => false });
    assert.strictEqual(two.length, 2, 'the cache array survived the caller emptying its copy');
  });

  test('a new file written tmp-then-rename is seen on the next read (the gate is invalidated)', async () => {
    const dir = tmpDir();
    writeAtomic(path.join(dir, 'a.json'), { id: 'a' });
    const cache = cacheAt(dir, 2000);
    assert.deepStrictEqual((await cache.read(dir, { isFinal: () => false })).map((r) => r.name), ['a.json']);
    // The unchanged directory gates (proof the gate is live before the write)...
    const gated = await countDirFs(() => cache.read(dir, { isFinal: () => false }));
    assert.strictEqual(gated.seen.readdir, 0);
    // ...and the REAL landing writer's tmp-then-rename bumps the directory mtime, so it is seen.
    state.writeJsonAtomic(path.join(dir, 'b.json'), { id: 'b' });
    const { seen, value } = await countDirFs(() => cache.read(dir, { isFinal: () => false }));
    assert.strictEqual(seen.readdir, 1, 'the directory moved, so a full scan ran');
    assert.deepStrictEqual(value.map((r) => r.name), ['a.json', 'b.json']);
  });

  test('replacing an existing file by rename with new content is seen', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'a.json');
    writeAtomic(file, { v: 1 });
    const cache = cacheAt(dir, 2000);
    assert.strictEqual((await cache.read(dir, { isFinal: () => false }))[0].record.v, 1);
    const gated = await countDirFs(() => cache.read(dir, { isFinal: () => false }));
    assert.strictEqual(gated.seen.readdir, 0, 'the unchanged directory gates');
    writeAtomic(file, { v: 2 });
    const { seen, value } = await countDirFs(() => cache.read(dir, { isFinal: () => false }));
    assert.strictEqual(seen.readdir, 1, 'the rename moved the directory, so a full scan ran');
    assert.strictEqual(value[0].record.v, 2);
  });

  test('a racy scan (mtime within the 1 s window) never gates — the next read re-stats', async () => {
    const dir = tmpDir();
    writeAtomic(path.join(dir, 'a.json'), { id: 'a' });
    writeAtomic(path.join(dir, 'b.json'), { id: 'b' });
    const cache = cacheAt(dir, 500); // within RACY_WINDOW_NS (1 s) of the directory mtime
    await cache.read(dir, { isFinal: () => false });
    const { seen, value } = await countDirFs(() => cache.read(dir, { isFinal: () => false }));
    assert.strictEqual(seen.readdir, 1, 'a racy scan never gates — the next call does a full scan');
    assert.strictEqual(fileStats(seen), 2, 'every file is stat-validated on the full scan');
    assert.strictEqual(value.length, 2);
  });

  test('a scan with a torn file never gates; fixing it IN PLACE is seen', async () => {
    const dir = tmpDir();
    writeAtomic(path.join(dir, 'good.json'), { id: 'good' });
    const torn = path.join(dir, 'torn.json');
    fs.writeFileSync(torn, '{"kind":');
    const cache = cacheAt(dir, 2000);
    const skipped = [];
    const first = await cache.read(dir, { isFinal: () => false, onSkip: (f) => skipped.push(f) });
    assert.deepStrictEqual(first.map((r) => r.name), ['good.json']);
    assert.strictEqual(skipped.length, 1);
    // An INCOMPLETE scan must not gate, even though the directory identity is unchanged...
    const gated = await countDirFs(() => cache.read(dir, { isFinal: () => false, onSkip: (f) => skipped.push(f) }));
    assert.strictEqual(gated.seen.readdir, 1, 'an incomplete scan never gates — the next call re-reads');
    // ...so a fix written IN PLACE (same inode, no directory-mtime change) is retried and seen.
    const dirMtimeBefore = fs.statSync(dir).mtimeMs;
    fs.writeFileSync(torn, JSON.stringify({ id: 'torn' }));
    assert.strictEqual(fs.statSync(dir).mtimeMs, dirMtimeBefore, 'an in-place rewrite does not move the directory mtime');
    const second = await cache.read(dir, { isFinal: () => false, onSkip: (f) => skipped.push(f) });
    assert.deepStrictEqual(second.map((r) => r.name), ['good.json', 'torn.json']);
  });
});
