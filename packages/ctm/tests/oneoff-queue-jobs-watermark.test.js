'use strict';
// @test-inputs: ../lib/oneoff/payload.js ../lib/landing/job-snapshot.js

// `readQueueJobs` USED to re-read every `<root>/jobs/*.json`
// and `JSON.parse` each one on every refresh (5 s TTL, ~5 sessions frames/second), behind a private
// 512-entry per-file watermark cache. A busy store holds thousands of job files, so the cap thrashed —
// a 0% hit rate, meaning every refresh stat'd, read and parsed all of them. The shared job snapshot
// (`lib/landing/job-snapshot.js#listJobsSnapshot`) replaces the private cache, its directory-mtime gate
// turning an unchanged directory into a single `stat`. This file pins the reader's BEHAVIOUR through
// that snapshot:
//
//   - two consecutive reads of an unchanged 20-file directory cost 20 `fs.promises.readFile`
//     calls in total, not 40 — the second read is served by the snapshot (directory gate and/or
//     per-file identity), never re-read.
//   - rewriting ONE file via the atomic-rename writer makes the next read read exactly that file
//     and return its new content.
//   - a deleted file leaves the result, an added file joins it, and a malformed JSON file is
//     skipped exactly as before AND is not cached (the next read tries it again).
//   - the result equals the shared snapshot reader over the same directory (same order, same
//     records), and non-object / non-contract JSON records are skipped.
//   - the snapshot is UNCAPPED: 130 roots (520 files, past the deleted 512-entry cap) stay
//     resident across a second pass, which reads nothing.
//
// Tier: unit. A scratch landing root under `os.tmpdir()` (H-7 — never in-tree); `fs.promises.readFile`
// is wrapped in `before()` and restored in `after()`. No wall clock, no port, no git.
//
// Jobs are written the way the queue writes them (`state.writeJsonAtomic`: a tmp file renamed into
// place), so every write also bumps the parent directory's mtime — the invariant the snapshot's
// directory gate relies on. A writer that changed a file WITHOUT renaming it is not a production shape.

const { test, describe, after, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readQueueJobs } = require('../lib/oneoff/payload');
const state = require('../lib/landing/state');
const { listJobsSnapshot, _resetJobSnapshotCache } = require('../lib/landing/job-snapshot');

const JOB_COUNT = 20;

// Counts the reads of files under `countedDir` only: `readQueueJobs` is the code under test, and the
// `main-red/` directory (read by `readQueueMainRed`) must not be able to satisfy the unchanged-directory count by accident.
let countedDir = null;
let reads = 0;
const realReadFile = fs.promises.readFile;
const roots = [];

/** The wrapper `before()` installs (and `after()` restores). */
function countingReadFile(target, ...rest) {
  if (countedDir && String(target).startsWith(countedDir + path.sep)) reads += 1;
  return realReadFile.call(fs.promises, target, ...rest);
}

/** One job record in the shape `land submit` writes (the reader's own contract). */
function jobRecord(id, state_, policySource = 'refs/heads/main') {
  return {
    contract: 1,
    id,
    state: state_,
    policySource,
    branch: `fix/${id}`,
    tip: '0a1b2c3d4e5f6071',
    timestamps: { queued: '2026-11-15T00:00:00.000Z' },
  };
}

/** A fresh scratch landing root with a `jobs/` subdirectory; the read counter is scoped to it. */
function freshRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-'));
  const jobs = path.join(root, 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  roots.push(root);
  countedDir = jobs;
  return { root, jobs };
}

/** Write a job the way the queue does — `state.writeJsonAtomic` renames a new tmp file into place. */
function writeJob(jobs, id, state_, policySource) {
  return state.writeJsonAtomic(path.join(jobs, `${id}.json`), jobRecord(id, state_, policySource));
}

/** Write raw bytes through the same tmp+rename shape, so the directory mtime updates (for a torn file). */
function writeRaw(jobs, name, text) {
  const file = path.join(jobs, name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

before(() => {
  fs.promises.readFile = countingReadFile;
});

after(() => {
  fs.promises.readFile = realReadFile;
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('oneoff queue jobs reader (snapshot-backed)', () => {
  test('an unchanged directory is read once: 20 files, 20 readFile calls over two reads', async () => {
    const { root, jobs } = freshRoot();
    for (let i = 0; i < JOB_COUNT; i += 1) writeJob(jobs, `job-${String(i).padStart(3, '0')}`, i % 2 ? 'queued' : 'in_progress');
    _resetJobSnapshotCache();

    const before = reads;
    const first = await readQueueJobs(root);
    assert.equal(first.length, JOB_COUNT, 'every job file is read');
    assert.equal(reads - before, JOB_COUNT, 'the first read reads each file once');
    const afterFirst = reads;
    const second = await readQueueJobs(root);
    assert.equal(reads - afterFirst, 0, 'the second read reads no file: the snapshot served them');
    assert.deepStrictEqual(second, first, 'and it returns the same records');
  });

  test('rewriting one file re-reads exactly that file and returns its new content', async () => {
    const { root, jobs } = freshRoot();
    writeJob(jobs, 'job-000', 'queued');
    writeJob(jobs, 'job-001', 'queued');
    _resetJobSnapshotCache();
    await readQueueJobs(root); // warm the snapshot

    const before = reads;
    writeJob(jobs, 'job-000', 'parked_conflict', 'refs/heads/release');
    const jobs$ = await readQueueJobs(root);
    assert.equal(reads - before, 1, 'only the rewritten file is read');
    const updated = jobs$.find((job) => job.id === 'job-000');
    assert.equal(updated.state, 'parked_conflict', 'the new content is returned, not the cached one');
    assert.equal(updated.policySource, 'refs/heads/release', 'including every changed field');
    assert.deepStrictEqual(jobs$.map((job) => job.id), ['job-000', 'job-001']);
  });

  test('a deleted file leaves, an added file joins, and a malformed file is skipped and not cached', async () => {
    const { root, jobs } = freshRoot();
    for (let i = 0; i < JOB_COUNT; i += 1) writeJob(jobs, `job-${String(i).padStart(3, '0')}`, 'queued');
    _resetJobSnapshotCache();
    await readQueueJobs(root); // warm every file

    writeRaw(jobs, 'job-malformed.json', '{ this is not json');
    const beforeMalformed = reads;
    const withMalformed = await readQueueJobs(root);
    assert.equal(reads - beforeMalformed, 1, 'the malformed file is attempted');
    assert.equal(withMalformed.some((job) => job && job.id === 'job-malformed'), false,
      'it is skipped, exactly as the un-cached reader skipped it');
    const beforeRetry = reads;
    await readQueueJobs(root);
    assert.equal(reads - beforeRetry, 1, 'and it is not cached: the next read tries it again');

    fs.rmSync(path.join(jobs, 'job-005.json'));
    const withoutDeleted = await readQueueJobs(root);
    assert.equal(withoutDeleted.some((job) => job && job.id === 'job-005'), false, 'a deleted job leaves the result');
    assert.equal(withoutDeleted.length, JOB_COUNT - 1, 'and only it left');

    const beforeAdded = reads;
    writeJob(jobs, 'job-new', 'queued');
    const withAdded = await readQueueJobs(root);
    assert.equal(withAdded.some((job) => job && job.id === 'job-new'), true, 'an added job joins the result');
    assert.equal(reads - beforeAdded, 2,
      'only the new file and the still-uncached malformed one are read — the other 18 stay cached');
  });

  test('a jobs directory that vanishes answers empty and drops its cached entries', async () => {
    // The other half of "files that vanish from the listing": the whole directory goes. The observable
    // is that a directory re-created with the SAME names, bytes and mtimes is read again — pinning the
    // mtime to a whole-millisecond value makes the identity comparison exact, so a surviving entry
    // would show up as 0 reads.
    const { root, jobs } = freshRoot();
    const pinnedSec = 1_700_000_000.123;
    writeJob(jobs, 'job-one', 'queued');
    writeJob(jobs, 'job-two', 'in_progress');
    const files = ['job-one', 'job-two'].map((id) => {
      const file = path.join(jobs, `${id}.json`);
      fs.utimesSync(file, pinnedSec, pinnedSec);
      // The same seconds value re-applied produces the same nanoseconds, so the mtime captured here is
      // exactly what the snapshot's identity comparator will see after the re-creation below.
      return { file, body: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs };
    });
    _resetJobSnapshotCache();
    assert.equal((await readQueueJobs(root)).length, 2, 'both records are read');

    fs.rmSync(jobs, { recursive: true, force: true });
    assert.deepStrictEqual(await readQueueJobs(root), [], 'a directory that is not there answers empty');

    fs.mkdirSync(jobs, { recursive: true });
    for (const { file, body, mtimeMs } of files) {
      fs.writeFileSync(file, body);
      fs.utimesSync(file, pinnedSec, pinnedSec);
      assert.equal(fs.statSync(file).mtimeMs, mtimeMs, 'the re-created file has the identical mtime');
    }
    const before = reads;
    assert.equal((await readQueueJobs(root)).length, 2, 'the re-created directory is read again');
    assert.equal(reads - before, 2, 'the vanished directory left no stale entries behind');
  });

  test('the result equals the shared snapshot reader (same order, same records)', async () => {
    // Names sort differently from insertion order, so the comparison pins the readdir sort too. The
    // snapshot speaks one contract (`contract: 1`): a scalar, JSON `null`, a JSON array and an object
    // without a `contract` are all skipped, exactly as a torn file is — the one behavioural difference
    // from the deleted watermark reader, whose `JSON.parse`-and-keep returned an array record as-is.
    const { root, jobs } = freshRoot();
    writeJob(jobs, 'b', 'queued');
    writeJob(jobs, 'a', 'in_progress');
    writeRaw(jobs, 'scalar.json', '7');
    writeRaw(jobs, 'null.json', 'null');
    writeRaw(jobs, 'array.json', JSON.stringify([{ id: 'array-item' }]));
    writeRaw(jobs, 'nocontract.json', JSON.stringify({ id: 'nocontract' }));
    writeRaw(jobs, 'torn.json', '{"id": "torn"');
    _resetJobSnapshotCache();

    const jobs$ = await readQueueJobs(root);
    assert.deepStrictEqual(jobs$.map((job) => job.id), ['a', 'b'],
      'only contract-1 object records survive, in name order');
    assert.deepStrictEqual(jobs$, await listJobsSnapshot(root),
      'and the one-off reader is exactly the shared snapshot over the same directory');
  });

  test('the snapshot is uncapped: 130 roots stay resident across a second pass', async () => {
    // The deleted per-file cache was capped at 512 files; 130 roots x 4 files = 520 is past it, so
    // that cache evicted the first roots between passes. The shared snapshot is uncapped (the whole
    // point of the cache), so the second pass over every root reads nothing.
    const ROOTS = 130;
    const PER_ROOT = 4;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oneoff-cap-'));
    roots.push(base);
    const perRoot = [];
    for (let r = 0; r < ROOTS; r += 1) {
      const one = path.join(base, `root-${String(r).padStart(3, '0')}`);
      const many = path.join(one, 'jobs');
      fs.mkdirSync(many, { recursive: true });
      for (let i = 0; i < PER_ROOT; i += 1) {
        fs.writeFileSync(path.join(many, `job-${String(i).padStart(2, '0')}.json`),
          JSON.stringify(jobRecord(`job-${r}-${i}`, 'queued')));
      }
      perRoot.push(one);
    }
    countedDir = base; // every `<base>/root-NNN/jobs/*.json` read below is counted against this scratch root
    _resetJobSnapshotCache();

    const firstBefore = reads;
    for (const one of perRoot) assert.equal((await readQueueJobs(one)).length, PER_ROOT, 'every root is read');
    assert.equal(reads - firstBefore, ROOTS * PER_ROOT, 'the first pass reads every file');

    const secondBefore = reads;
    for (const one of perRoot) assert.equal((await readQueueJobs(one)).length, PER_ROOT, 'every root still answers');
    assert.equal(reads - secondBefore, 0, 'the snapshot is uncapped: the second pass re-reads nothing');
  });
});
