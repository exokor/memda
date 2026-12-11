'use strict';

// Bounded project-row reads: the shared single-flight/TTL reader (lib/project-rows-flight.js) and
// the two decode memos (lib/decode-project-entry.js).
//
// Why this exists: every producer of the `/api/projects` rows used to issue its OWN worktree-worker
// request, and each of those requests holds a full copy of the `~/.claude/projects` entry list
// while it waits on the worker's single serial lane. Concurrent callers therefore grew the worker's
// queue and heap without bound until its fixed heap cap killed the lane. These tests pin the two
// bounds that fix relied on -- one worker read per TTL window however many callers arrive, and a
// size cap on the process-lifetime decode memos -- with no worker and no git.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createProjectRowsFlight, resolveTtlMs, DEFAULT_TTL_MS, MAX_TTL_MS,
} = require('../lib/project-rows-flight');
const {
  decodeProjectEntry, resetDecodeProjectEntryMemo, _decodeMemoSizes,
} = require('../lib/decode-project-entry');

// --- the shared reader -------------------------------------------------------------------------

function makeReader({ rowsFor = (entry) => [{ id: entry, path: entry, exists: true }], onRun } = {}) {
  const calls = [];
  const run = (payload, options) => {
    calls.push({ payload, options });
    if (onRun) return onRun(payload, options, calls.length);
    return Promise.resolve({ rows: rowsFor(payload.entries?.[0] ?? '') });
  };
  const readEntries = (dir) => [`${dir}/a`];
  return { calls, run, readEntries };
}

test('concurrent callers share ONE worker read', async () => {
  const reader = makeReader();
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 1000 });
  const results = await Promise.all(Array.from({ length: 25 }, () => flight.projectRows('/home/example/.claude/projects')));
  assert.equal(reader.calls.length, 1, '25 concurrent readers must issue one worker request');
  assert.equal(results.length, 25);
  for (const result of results) {
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].path, '/home/example/.claude/projects/a');
  }
  assert.equal(flight.stats().runs, 1);
  assert.equal(flight.stats().joins, 24, 'every concurrent caller joined the in-flight read');
});

test('callers inside the TTL window are served from the cache; the next window re-reads', async () => {
  const reader = makeReader();
  let clock = 1_000_000;
  const flight = createProjectRowsFlight({
    run: reader.run, readEntries: reader.readEntries, ttlMs: 5000, now: () => clock,
  });
  await flight.projectRows('/p');
  await flight.projectRows('/p');
  assert.equal(reader.calls.length, 1, 'a second call inside the TTL is a cache hit');

  clock += 5001;
  await flight.projectRows('/p');
  assert.equal(reader.calls.length, 2, 'past the TTL the reader is asked again');
});

test('each caller gets its own rows array', async () => {
  const reader = makeReader();
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 5000 });
  const first = await flight.projectRows('/p');
  const second = await flight.projectRows('/p');
  first.rows.push({ id: 'added-by-a-caller', path: '/x', exists: true });
  assert.equal(second.rows.length, 1, 'one caller cannot grow another caller\'s list');
  const third = await flight.projectRows('/p');
  assert.equal(third.rows.length, 1, 'nor the cached list');
});

test('ttlMs 0 disables the cache but still coalesces concurrent callers', async () => {
  const reader = makeReader();
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 0 });
  await flight.projectRows('/p');
  await flight.projectRows('/p');
  assert.equal(reader.calls.length, 2, 'no cache: every call reads');
  await Promise.all([flight.projectRows('/p'), flight.projectRows('/p'), flight.projectRows('/p')]);
  assert.equal(reader.calls.length, 3, 'the three concurrent callers still share one read');
});

test('a failed read is never cached, and is retried by the next caller', async () => {
  let attempts = 0;
  const reader = makeReader({
    onRun: () => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(Object.assign(new Error('worker exited'), { code: 'CTM_WORKTREE_WORKER_EXIT' }));
      return Promise.resolve({ rows: [{ id: 'ok', path: '/ok', exists: true }] });
    },
  });
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 5000 });
  await assert.rejects(() => flight.projectRows('/p'), /worker exited/);
  const recovered = await flight.projectRows('/p');
  assert.equal(recovered.rows.length, 1, 'the failure was not pinned for the TTL window');
  assert.equal(attempts, 2);
});

test('concurrent callers of a failing read all see the failure and the single-flight map drains', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const reader = makeReader({ onRun: () => gate.then(() => Promise.reject(new Error('nope'))) });
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 5000 });
  const all = Promise.all([flight.projectRows('/p'), flight.projectRows('/p'), flight.projectRows('/p')].map(p => p.catch(e => e.message)));
  release();
  assert.deepEqual(await all, ['nope', 'nope', 'nope']);
  assert.equal(reader.calls.length, 1);
  assert.equal(flight.stats().inFlight, 0, 'the in-flight entry is released even when the read rejects');
});

test('projectPaths maps the rows to their paths, dropping blank ones', async () => {
  const reader = makeReader({
    onRun: () => Promise.resolve({ rows: [{ path: '/a' }, { path: '' }, null, { path: '/b' }] }),
  });
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 5000 });
  assert.deepEqual(await flight.projectPaths('/p'), ['/a', '/b']);
});

test('the cache stays bounded when many distinct directories are read', async () => {
  const reader = makeReader();
  const flight = createProjectRowsFlight({ run: reader.run, readEntries: reader.readEntries, ttlMs: 60_000 });
  for (let index = 0; index < 2100; index += 1) await flight.projectRows(`/p/${index}`);
  const stats = flight.stats();
  assert.ok(stats.recent <= 1024, `cached directories must be capped, saw ${stats.recent}`);
  assert.equal(stats.inFlight, 0);
});

test('a missing dep is a load-time error, not a silent no-op', () => {
  assert.throws(() => createProjectRowsFlight({ readEntries: () => [] }), /run must be a function/);
  assert.throws(() => createProjectRowsFlight({ run: () => Promise.resolve({ rows: [] }) }), /readEntries must be a function/);
});

test('the TTL is clamped, and 0 or garbage disables the cache', () => {
  assert.equal(resolveTtlMs(0), 0);
  assert.equal(resolveTtlMs(-5), 0);
  assert.equal(resolveTtlMs('nonsense'), 0);
  assert.equal(resolveTtlMs(1234.9), 1234);
  assert.equal(resolveTtlMs(MAX_TTL_MS * 10), MAX_TTL_MS);
  assert.ok(DEFAULT_TTL_MS > 0 && DEFAULT_TTL_MS === resolveTtlMs(undefined));
});

// --- the decode memos --------------------------------------------------------------------------

const MEMO_FLAG = 'CTM_DECODE_PROJECT_ENTRY_MEMO_MAX';
let savedMemoFlag;
let scratchRoot;

beforeEach(() => {
  savedMemoFlag = process.env[MEMO_FLAG];
  resetDecodeProjectEntryMemo();
});

afterEach(() => {
  if (savedMemoFlag === undefined) delete process.env[MEMO_FLAG];
  else process.env[MEMO_FLAG] = savedMemoFlag;
  resetDecodeProjectEntryMemo();
  if (scratchRoot) fs.rmSync(scratchRoot, { recursive: true, force: true });
  scratchRoot = null;
});

// A directory tree whose paths decode back through the real backtracking search. Everything is
// visibly synthetic: no real project, person or machine appears in these names.
function syntheticDirs(count, prefix = 'ctmprobe') {
  scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const dirs = [];
  for (let index = 0; index < count; index += 1) {
    const dir = path.join(scratchRoot, `${prefix}${index}`, 'root');
    fs.mkdirSync(dir, { recursive: true });
    dirs.push(dir);
  }
  return dirs;
}

// Claude's lossy project-directory encoding: every non-alphanumeric becomes '-'.
const encode = (target) => target.replace(/[^A-Za-z0-9]/g, '-');

test('the verified decode memo is size-capped, evicting the oldest entry', () => {
  process.env[MEMO_FLAG] = '8';
  const dirs = syntheticDirs(20);
  for (const dir of dirs) {
    const decoded = decodeProjectEntry(encode(dir));
    assert.equal(decoded, dir, 'the real decoder resolves the synthetic path');
  }
  const sizes = _decodeMemoSizes();
  assert.equal(sizes.max, 8, 'the test flag is the cap');
  assert.ok(sizes.success <= 8, `the success memo grew to ${sizes.success} (cap 8)`);

  // The cap is an eviction, not a refusal to answer: a re-read of an evicted entry still resolves.
  assert.equal(decodeProjectEntry(encode(dirs[0])), dirs[0]);
});

test('the fallback decode memo is size-capped too', () => {
  process.env[MEMO_FLAG] = '4';
  scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctmprobe-missing-'));
  const missing = [];
  for (let index = 0; index < 10; index += 1) {
    missing.push(encode(path.join(scratchRoot, `gone${index}`, 'root')));
  }
  for (const entry of missing) decodeProjectEntry(entry);
  const sizes = _decodeMemoSizes();
  assert.ok(sizes.fallback <= 4, `the fallback memo grew to ${sizes.fallback} (cap 4)`);
});

test('a cap of 0 keeps every entry (the pre-cap behaviour)', () => {
  process.env[MEMO_FLAG] = '0';
  const dirs = syntheticDirs(30);
  for (const dir of dirs) decodeProjectEntry(encode(dir));
  const sizes = _decodeMemoSizes();
  assert.equal(sizes.max, 0);
  assert.equal(sizes.success, 30, 'with no cap every distinct entry is kept');
});
