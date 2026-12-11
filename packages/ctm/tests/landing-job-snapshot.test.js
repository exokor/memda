'use strict';
// The module under test provides the
// read-only, per-file cached job snapshot for the two tick-path readers.
//
// WHY. `listJobs` re-parses every file in `landing/jobs/` on every call; on Box A that is ~4 000
// synchronous reads per watchdog tick through two callers that only READ (`lib/api/fleet.js` one-off
// facts, `lib/lane-trial/guardrail.js#defaultListJobs`). `listJobsSnapshot` is fully ASYNC, caches each
// record keyed by file identity `(ino, mtimeMs, size)`, and returns it deep-frozen.
//
// PURE UNIT TEST: no repository, no runner, no gate, no child process, no port. The corpus is written
// to a scratch landing store under os.tmpdir() (NEVER the live `.git/landing`). Reads are counted with a
// spy on `fs.promises.readFile` — never wall time. The module holds no `*Sync` call, which is what
// lets it stay off CTM's main thread without a main-thread-lint exemption.
//
// @test-inputs: ../lib/landing/job-snapshot.js ../lib/landing/state.js ../lib/landing/queue.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, afterEach, after } = require('node:test');

const state = require('../lib/landing/state');
const queue = require('../lib/landing/queue');
const { listJobsSnapshot, _resetJobSnapshotCache, RACY_MS } = require('../lib/landing/job-snapshot');

const REAL_READ_FILE = fs.promises.readFile;
const roots = [];
let reads = 0;

beforeEach(() => {
  reads = 0;
  fs.promises.readFile = (file, ...rest) => { reads += 1; return REAL_READ_FILE(file, ...rest); };
  _resetJobSnapshotCache();
});

afterEach(() => {
  fs.promises.readFile = REAL_READ_FILE;
  _resetJobSnapshotCache();
});

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-job-snapshot-'));
  roots.push(root);
  return root;
}

function jobsDir(root) {
  return path.join(root, 'jobs');
}

function job(id, extra = {}) {
  return { id, state: 'queued', timestamps: { queued: '2026-12-01T00:00:00.000Z' }, ...extra };
}

/** Write a job the way the queue does — `state.writeJsonAtomic` renames a new tmp file into place, so
 *  every write mints a new inode (the cache key's first component). */
function writeJob(root, record) {
  fs.mkdirSync(jobsDir(root), { recursive: true });
  return state.writeJsonAtomic(path.join(jobsDir(root), `${record.id}.json`), { contract: 1, ...record });
}


test('a second call with no file change reads no job file again', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('b'));
  _resetJobSnapshotCache();

  reads = 0;
  const first = await listJobsSnapshot(root);
  assert.equal(reads, 2, 'the first call reads each job file once');
  assert.deepEqual(first.map((j) => j.id), ['a', 'b']);

  const second = await listJobsSnapshot(root);
  assert.equal(reads, 2, 'the second call re-reads nothing');
  assert.deepEqual(second, first);
});


test('a rewritten job is re-read (and its new content returned); untouched jobs are not', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('b'));
  _resetJobSnapshotCache();
  await listJobsSnapshot(root);

  reads = 0;
  writeJob(root, job('b', { state: 'landed', integrated: { oid: 'cafebabe' } }));
  const after = await listJobsSnapshot(root);

  assert.equal(reads, 1, 'exactly the rewritten file is re-read');
  assert.equal(after.find((j) => j.id === 'b').state, 'landed');
  assert.equal(after.find((j) => j.id === 'b').integrated.oid, 'cafebabe');
  assert.deepEqual(after.map((j) => j.id), ['a', 'b']);
});


test('a deleted file disappears from the result; an added file appears', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('b'));
  _resetJobSnapshotCache();
  assert.deepEqual((await listJobsSnapshot(root)).map((j) => j.id), ['a', 'b']);

  fs.rmSync(path.join(jobsDir(root), 'a.json'));
  writeJob(root, job('c'));

  const after = await listJobsSnapshot(root);
  assert.deepEqual(after.map((j) => j.id), ['b', 'c']);
});


test('returned records are deep-frozen (a mutation throws in strict mode)', async () => {
  const root = makeRoot();
  writeJob(root, job('a', { runner: { pid: 4242 } }));
  _resetJobSnapshotCache();

  const [record] = await listJobsSnapshot(root);
  assert.ok(Object.isFrozen(record), 'the top-level record is frozen');
  assert.ok(Object.isFrozen(record.runner), 'a nested object is frozen');
  assert.ok(Object.isFrozen(record.timestamps), 'a nested timestamps object is frozen');
  assert.throws(() => { record.state = 'landed'; }, TypeError);
  assert.throws(() => { record.runner.pid = 1; }, TypeError);
  assert.throws(() => { delete record.state; }, TypeError);
});


test('a torn file is skipped, and re-tried on the next call (never cached as null)', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  fs.writeFileSync(path.join(jobsDir(root), 'torn.json'), '{ "contract": 1, not json');
  _resetJobSnapshotCache();

  reads = 0;
  const first = await listJobsSnapshot(root);
  assert.deepEqual(first.map((j) => j.id), ['a'], 'the torn file is skipped');
  const readsAfterFirst = reads;
  assert.equal(readsAfterFirst, 2, 'the good file plus one attempt at the torn file');

  const second = await listJobsSnapshot(root);
  assert.deepEqual(second.map((j) => j.id), ['a']);
  assert.equal(reads, readsAfterFirst + 1, 'the torn file is retried on the next call');
});

// --- unlisted shapes -----------------------------------------------------------------------------

test('a missing jobs/ directory returns [] (and drops any cache for that root)', async () => {
  const root = makeRoot();
  _resetJobSnapshotCache();
  assert.deepEqual(await listJobsSnapshot(root), []);
});

test('records match queue.listJobs byte-for-byte; non-.json names are ignored', async () => {
  const root = makeRoot();
  writeJob(root, job('b'));
  writeJob(root, job('a'));
  fs.writeFileSync(path.join(jobsDir(root), 'README.txt'), 'x');
  fs.writeFileSync(path.join(jobsDir(root), 'notes.json.bak'), '{}');
  _resetJobSnapshotCache();

  const snap = await listJobsSnapshot(root);
  const real = queue.listJobs(root);
  assert.deepEqual(snap.map((j) => j.id), ['a', 'b']);
  assert.deepEqual(snap, real);
});

test('the cache is per-root, and _resetJobSnapshotCache forces a full re-read', async () => {
  const rootA = makeRoot();
  const rootB = makeRoot();
  writeJob(rootA, job('a'));
  writeJob(rootB, job('b'));
  _resetJobSnapshotCache();

  reads = 0;
  assert.deepEqual((await listJobsSnapshot(rootA)).map((j) => j.id), ['a']);
  assert.deepEqual((await listJobsSnapshot(rootB)).map((j) => j.id), ['b']);
  assert.equal(reads, 2, 'each root reads only its own file');

  _resetJobSnapshotCache();
  reads = 0;
  await listJobsSnapshot(rootA);
  assert.equal(reads, 1, 'reset drops the cache so the next call re-reads');
});

test('a file that vanishes between the directory listing and the identity stat is skipped', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('gone'));
  _resetJobSnapshotCache();

  const realStat = fs.promises.stat;
  fs.promises.stat = (file, ...rest) => {
    if (String(file).endsWith('gone.json')) {
      const error = new Error('ENOENT');
      error.code = 'ENOENT';
      return Promise.reject(error);
    }
    return realStat(file, ...rest);
  };
  try {
    assert.deepEqual((await listJobsSnapshot(root)).map((j) => j.id), ['a']);
  } finally {
    fs.promises.stat = realStat;
  }
});

test('a wrong-contract file is skipped (and re-tried); other files still load', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  fs.mkdirSync(jobsDir(root), { recursive: true });
  state.writeJsonAtomic(path.join(jobsDir(root), 'bad.json'), { contract: 2, id: 'bad' });
  _resetJobSnapshotCache();

  reads = 0;
  assert.deepEqual((await listJobsSnapshot(root)).map((j) => j.id), ['a']);
  const readsAfterFirst = reads;
  await listJobsSnapshot(root);
  assert.equal(reads, readsAfterFirst + 1, 'the bad-contract file is retried, never cached');
});

test('two concurrent calls both resolve to the same records (async, no shared-mutation hazard)', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('b'));
  _resetJobSnapshotCache();

  const [one, two] = await Promise.all([listJobsSnapshot(root), listJobsSnapshot(root)]);
  assert.deepEqual(one.map((j) => j.id), ['a', 'b']);
  assert.deepEqual(two, one);
});

test('more than one CHUNK (64) of job files all load, in name order', async () => {
  const root = makeRoot();
  fs.mkdirSync(jobsDir(root), { recursive: true });
  const ids = [];
  for (let index = 0; index < 70; index += 1) {
    const id = `job-${String(index).padStart(3, '0')}`;
    ids.push(id);
    writeJob(root, job(id));
  }
  _resetJobSnapshotCache();

  const rows = await listJobsSnapshot(root);
  assert.equal(rows.length, 70);
  assert.deepEqual(rows.map((j) => j.id), ids);
});

// The directory-mtime gate ------
//
// The gate trades a per-file walk for one `stat` of `jobs/` while the directory's `(ino, mtimeMs)` are
// unchanged AND the directory mtime is at least RACY_MS older than the scan start (git's racy-git rule;
// POSIX rename updates the parent mtime, which is how every job writer lands). An incomplete scan — any
// file skipped as torn/unparseable/unsupported-contract or one that vanished mid-scan — is never served
// by the gate. The clock is injected as `now` so none of these assert wall time (the spy counts calls).

// A clock that keeps the gate OFF: `scanStart - dirMtime < RACY_MS`.
function racyClock(dirMtimeMs) {
  return () => dirMtimeMs + Math.floor(RACY_MS / 2);
}

// A clock that satisfies the gate: `scanStart - dirMtime >= RACY_MS`.
function settledClock(dirMtimeMs) {
  return () => dirMtimeMs + RACY_MS + 60_000;
}

/** Wrap `fs.promises.stat`, counting calls whose path is exactly `dir`, and return a restore fn. */
function countDirStats(dir) {
  const realStat = fs.promises.stat;
  let dirStats = 0;
  fs.promises.stat = (file, ...rest) => {
    if (String(file) === dir) dirStats += 1;
    return realStat(file, ...rest);
  };
  return { count: () => dirStats, restore: () => { fs.promises.stat = realStat; } };
}

test('600 files, an unchanged settled directory costs 0 readFile and exactly 1 directory stat', async () => {
  const root = makeRoot();
  fs.mkdirSync(jobsDir(root), { recursive: true });
  for (let index = 0; index < 600; index += 1) writeJob(root, job(`job-${String(index).padStart(3, '0')}`));
  _resetJobSnapshotCache();

  const dirMtime = fs.statSync(jobsDir(root)).mtimeMs;
  const clock = settledClock(dirMtime);

  const first = await listJobsSnapshot(root, { now: clock });
  assert.equal(first.length, 600, 'every one of the 600 files loads on the first walk');

  const spy = countDirStats(jobsDir(root));
  try {
    reads = 0;
    const second = await listJobsSnapshot(root, { now: clock });
    assert.equal(reads, 0, 'no job file is read on the second call');
    assert.equal(spy.count(), 1, 'exactly one stat — on the jobs directory — gates the whole call');
    assert.ok(Object.isFrozen(second), 'the returned array is frozen');
    assert.strictEqual(second, first, 'the SAME frozen array is returned, not a copy');
  } finally {
    spy.restore();
  }
});

test('a job rewritten via state.writeJsonAtomic returns new content; only it is re-read', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('b'));
  _resetJobSnapshotCache();
  // Racy clock: the gate is off, so the walk (and its per-file identity cache) is what answers — the
  // deterministic path for a rewrite, which is how `state.writeJsonAtomic` lands (a rename).
  const dirMtime = fs.statSync(jobsDir(root)).mtimeMs;
  const clock = racyClock(dirMtime);
  await listJobsSnapshot(root, { now: clock });

  reads = 0;
  writeJob(root, job('b', { state: 'landed', integrated: { oid: 'cafebabe' } }));
  const after = await listJobsSnapshot(root, { now: clock });

  assert.equal(reads, 1, 'exactly the rewritten file is re-read');
  assert.equal(after.find((j) => j.id === 'b').state, 'landed');
  assert.equal(after.find((j) => j.id === 'b').integrated.oid, 'cafebabe');
  assert.deepEqual(after.map((j) => j.id), ['a', 'b']);
});

test('a directory mtime within RACY_MS of the scan start is walked, not gated', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  writeJob(root, job('b'));
  writeJob(root, job('c'));
  _resetJobSnapshotCache();

  const dir = jobsDir(root);
  const dirMtime = fs.statSync(dir).mtimeMs;
  const clock = racyClock(dirMtime);
  assert.equal((await listJobsSnapshot(root, { now: clock })).length, 3);

  let fileStats = 0;
  const realStat = fs.promises.stat;
  fs.promises.stat = (file, ...rest) => { if (String(file) !== dir) fileStats += 1; return realStat(file, ...rest); };
  try {
    reads = 0;
    const second = await listJobsSnapshot(root, { now: clock });
    assert.equal(second.length, 3);
    assert.equal(fileStats, 3, 'a full per-file walk ran — the racy guard refused the gate');
    assert.equal(reads, 0, 'yet the per-file identity cache still served the bytes');
  } finally {
    fs.promises.stat = realStat;
  }
});

test('a scan that skipped a torn file is never gated; the file appears once it is valid', async () => {
  const root = makeRoot();
  writeJob(root, job('a'));
  fs.mkdirSync(jobsDir(root), { recursive: true });
  fs.writeFileSync(path.join(jobsDir(root), 'torn.json'), '{ "contract": 1, not json');
  _resetJobSnapshotCache();

  const dirMtime = fs.statSync(jobsDir(root)).mtimeMs;
  const clock = settledClock(dirMtime); // the gate WOULD serve, were the scan complete

  const first = await listJobsSnapshot(root, { now: clock });
  assert.deepEqual(first.map((j) => j.id), ['a'], 'the torn file is skipped, so the scan is incomplete');

  reads = 0;
  const second = await listJobsSnapshot(root, { now: clock });
  assert.deepEqual(second.map((j) => j.id), ['a'], 'the incomplete scan is re-walked, not gated');
  assert.equal(reads, 1, 'and the torn file is retried');

  writeJob(root, job('torn')); // now a valid contract-1 record
  const third = await listJobsSnapshot(root, { now: clock });
  assert.deepEqual(third.map((j) => j.id), ['a', 'torn'], 'the file appears once it is valid');
});
