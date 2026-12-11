'use strict';
// The unit owner for prune()'s stat pre-filter,
// shard cursor and unreadable accounting, and for pruneRunDirs()'s match/protect
// options. Every path here is a fresh fixture under os.tmpdir(); the real cache
// (~/.cache/ctm-memda-test-results) is never named, let alone read or written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prune, pruneRunDirs } = require('../tools/test-result-cache');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-14T00:00:00Z');

function fixtureDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

// A cache row as record() writes it, with an mtime equal to its recordedAt -- which
// is what a real row always has (it is written when it is recorded), and what makes
// the stat pre-filter a safe stand-in for parsing it.
function writeRow(dir, shard, digest, recordedAtMs, { body } = {}) {
  const shardDir = path.join(dir, shard);
  fs.mkdirSync(shardDir, { recursive: true });
  const target = path.join(shardDir, `${digest}.json`);
  fs.writeFileSync(target, body === undefined
    ? JSON.stringify({ version: 2, inputDigest: digest, recordedAt: new Date(recordedAtMs).toISOString() })
    : body);
  const when = new Date(recordedAtMs);
  fs.utimesSync(target, when, when);
  return target;
}

test('prune removes rows older than 30 d, keeps newer ones, and reports no cursor when the walk completes', (t) => {
  const dir = fixtureDir('prune-full');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staleA = writeRow(dir, 'aa', 'a'.repeat(64), NOW.getTime() - 40 * DAY);
  const staleB = writeRow(dir, 'bb', 'b'.repeat(64), NOW.getTime() - 31 * DAY);
  const freshA = writeRow(dir, 'aa', 'c'.repeat(64), NOW.getTime() - 29 * DAY);
  const freshB = writeRow(dir, 'bb', 'd'.repeat(64), NOW.getTime() - 1 * DAY);

  const result = prune({ maxAgeDays: 30, dir, now: NOW });

  assert.deepEqual(result, { removed: 2, unreadable: 0, nextShard: '' });
  assert.equal(fs.existsSync(staleA), false, 'a 40-day-old row is gone');
  assert.equal(fs.existsSync(staleB), false, 'a 31-day-old row is gone');
  assert.equal(fs.existsSync(freshA), true, 'a 29-day-old row is kept');
  assert.equal(fs.existsSync(freshB), true, 'a 1-day-old row is kept');
});

// An injected clock that advances `stepMs` on every read, handing the test an exact
// tick budget for the deadline checks prune() makes: one per shard, one per row.
function withTicks(stepMs, fn) {
  const base = 1_000_000;
  let ticks = 0;
  const realNow = Date.now;
  Date.now = () => base + (ticks++ * stepMs);
  try {
    return fn(base);
  } finally {
    Date.now = realNow;
  }
}

test('a deadline that expires between shards returns a cursor, and the next call resumes from it', (t) => {
  const dir = fixtureDir('prune-deadline');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staleAa = writeRow(dir, 'aa', 'e'.repeat(64), NOW.getTime() - 40 * DAY);
  const staleBb = writeRow(dir, 'bb', 'f'.repeat(64), NOW.getTime() - 40 * DAY);
  const freshAa = writeRow(dir, 'aa', '1'.repeat(64), NOW.getTime() - 1 * DAY);
  const freshBb = writeRow(dir, 'bb', '2'.repeat(64), NOW.getTime() - 1 * DAY);

 // Ticks: shard 'aa' (base+0), its stale row (base+10), its fresh row (base+20),
 // then shard 'bb' (base+30) -- over a base+25 deadline, so exactly one shard runs.
  const first = withTicks(10, (base) => prune({ maxAgeDays: 30, dir, now: NOW, deadlineMs: base + 25, startShard: '' }));

  assert.deepEqual(first, { removed: 1, unreadable: 0, nextShard: 'bb' });
  assert.equal(fs.existsSync(staleAa), false, 'the first shard was walked');
  assert.equal(fs.existsSync(staleBb), true, 'the second shard was not walked');

  const second = prune({ maxAgeDays: 30, dir, now: NOW, deadlineMs: Infinity, startShard: first.nextShard });
  assert.deepEqual(second, { removed: 1, unreadable: 0, nextShard: '' });
  for (const kept of [freshAa, freshBb]) assert.equal(fs.existsSync(kept), true, kept);
  assert.equal(fs.existsSync(staleBb), false, 'the resumed walk finished the cache');
});

test('the deadline is checked INSIDE a shard too -- the cursor names the shard the walk stopped in', (t) => {
  const dir = fixtureDir('prune-deadline-in-shard');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // One shard holding more rows than a spent budget can walk: a per-shard-only check
 // would run this whole directory (and the recursive work after it) past the caller's
 // ceiling, which is exactly what a synchronous gate call must never do.
  const first = writeRow(dir, 'aa', 'a'.repeat(64), NOW.getTime() - 40 * DAY);
  const second = writeRow(dir, 'aa', 'b'.repeat(64), NOW.getTime() - 40 * DAY);

 // Ticks: shard 'aa' (base+0), row 1 (base+10) -- over a base+5 deadline.
  const stopped = withTicks(10, (base) => prune({ maxAgeDays: 30, dir, now: NOW, deadlineMs: base + 5, startShard: '' }));

  assert.deepEqual(stopped, { removed: 0, unreadable: 0, nextShard: 'aa' }, 'the stop is reported as the shard it stopped in');
  assert.equal(fs.existsSync(first), true, 'nothing was removed after the budget was spent');

  const resumed = prune({ maxAgeDays: 30, dir, now: NOW, deadlineMs: Infinity, startShard: stopped.nextShard });
  assert.deepEqual(resumed, { removed: 2, unreadable: 0, nextShard: '' });
  for (const gone of [first, second]) assert.equal(fs.existsSync(gone), false, gone);
});

test('a missing cache dir and a shard-direction cursor are both harmless', (t) => {
  const dir = fixtureDir('prune-absent');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(prune({ dir: path.join(dir, 'nope'), now: NOW }), { removed: 0, unreadable: 0, nextShard: '' });
  const stale = writeRow(dir, 'aa', '3'.repeat(64), NOW.getTime() - 40 * DAY);
 // A cursor past every shard walks nothing and reports completion.
  assert.deepEqual(prune({ dir, now: NOW, startShard: 'zz' }), { removed: 0, unreadable: 0, nextShard: '' });
  assert.equal(fs.existsSync(stale), true, 'a cursor after the last shard deleted nothing');
});

test('a row whose mtime is at/after the cutoff is never read, and an unparseable row is counted, not deleted', (t) => {
  const dir = fixtureDir('prune-stat');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // Fresh mtime with a stale recordedAt: a real row cannot look like this (a row is
 // written at its recordedAt), and the pre-filter must skip it WITHOUT reading it.
  const misleading = writeRow(dir, 'aa', '4'.repeat(64), NOW.getTime() - 1 * DAY,
    { body: JSON.stringify({ recordedAt: new Date(NOW.getTime() - 90 * DAY).toISOString() }) });
  const stale = writeRow(dir, 'aa', '5'.repeat(64), NOW.getTime() - 40 * DAY);
  const corrupt = writeRow(dir, 'bb', '6'.repeat(64), NOW.getTime() - 40 * DAY, { body: '{not json' });

  const reads = [];
  const original = fs.readFileSync;
  fs.readFileSync = function spied(file, ...rest) {
    reads.push(String(file));
    return original.call(this, file, ...rest);
  };
  let result;
  try {
    result = prune({ maxAgeDays: 30, dir, now: NOW });
  } finally {
    fs.readFileSync = original;
  }

  assert.equal(result.removed, 1);
  assert.equal(result.unreadable, 1);
  assert.equal(result.nextShard, '');
  assert.equal(reads.includes(misleading), false, 'the fresh-mtime row was never read');
  assert.equal(reads.includes(stale), true, 'the stale-mtime row was read');
  assert.equal(reads.includes(corrupt), true, 'the corrupt row was read');
  assert.equal(fs.existsSync(misleading), true, 'a fresh-mtime row is kept');
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(corrupt), true, 'an unparseable row is left for a future prune');
});

test('pruneRunDirs match/protect narrow the candidates and never remove a protected dir or count it toward keep', (t) => {
  const parent = fixtureDir('prune-run-match');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const make = (name, ageDays) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir);
    const when = new Date(NOW.getTime() - ageDays * DAY);
    fs.utimesSync(dir, when, when);
    return dir;
  };
  const run1 = make('run-1', 50);
  const run2 = make('run-2', 40);
  const run3 = make('run-3', 30);
  const run4 = make('run-4', 2);
  const run5 = make('run-5', 1);
  const receipts = make('receipts', 90);
  fs.writeFileSync(path.join(receipts, 'keep.json'), '{}');
  fs.writeFileSync(path.join(parent, 'last-run.json'), '{}');

  const result = pruneRunDirs(parent, { keep: 3, match: /^run-/, protect: [run1], now: NOW });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.removed, [run2], 'only the run dir beyond keep that is old enough went');
  for (const kept of [run1, run3, run4, run5, receipts]) assert.equal(fs.existsSync(kept), true, kept);
  assert.equal(fs.existsSync(path.join(parent, 'last-run.json')), true, 'a non-matching file is never touched');
  assert.equal(fs.existsSync(path.join(receipts, 'keep.json')), true, 'a non-matching directory is never touched');
});

test('pruneRunDirs keeps today\'s behaviour when match and protect are omitted (every dir a candidate, keep-N by mtime)', (t) => {
  const parent = fixtureDir('prune-run-default');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const make = (name, ageDays) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir);
    const when = new Date(NOW.getTime() - ageDays * DAY);
    fs.utimesSync(dir, when, when);
    return dir;
  };
  const oldest = make('op-old', 40);
  const kept = make('op-mid', 30);
  const newest = make('op-new', 1);

  const result = pruneRunDirs(parent, { keep: 2, now: NOW });

  assert.deepEqual(result.removed, [oldest]);
  for (const dir of [kept, newest]) assert.equal(fs.existsSync(dir), true, dir);
 // The shape every existing caller destructures (tests-integration/test-result-cache.test.js).
  assert.deepEqual(pruneRunDirs(path.join(parent, 'absent')), { removed: [], errors: [] });
});

test('pruneRunDirs stops removing once deadlineMs is spent, and reports the removals it did make', (t) => {
  const parent = fixtureDir('prune-run-deadline');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const make = (name, ageDays) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir);
    const when = new Date(NOW.getTime() - ageDays * DAY);
    fs.utimesSync(dir, when, when);
    return dir;
  };
 // Three surplus dirs, newest first in the walk (rows are sorted by mtime desc).
  const surplusNewest = make('run-a', 20);
  const surplusMiddle = make('run-b', 25);
  const surplusOldest = make('run-c', 30);
  const keptNew = make('run-d', 1);
  const keptOlder = make('run-e', 2);

 // A deadline already spent on entry removes nothing; one that survives the first
 // removal (the checks are base+0 and base+10) stops before the second.
  const none = withTicks(10, (base) => pruneRunDirs(parent, { keep: 2, now: NOW, deadlineMs: base - 1 }));
  assert.deepEqual(none.removed, []);
  assert.equal(fs.existsSync(surplusNewest), true, 'a spent budget removes nothing');

  const one = withTicks(10, (base) => pruneRunDirs(parent, { keep: 2, now: NOW, deadlineMs: base + 5 }));
  assert.deepEqual(one.removed, [surplusNewest], 'the walk stopped after the removal the budget allowed');
  assert.equal(fs.existsSync(surplusNewest), false);
  for (const dir of [surplusMiddle, surplusOldest, keptNew, keptOlder]) assert.equal(fs.existsSync(dir), true, dir);

 // Unbudgeted (the default): the rest of the surplus goes.
  const rest = pruneRunDirs(parent, { keep: 2, now: NOW });
  assert.deepEqual(rest.removed, [surplusMiddle, surplusOldest]);
  for (const dir of [keptNew, keptOlder]) assert.equal(fs.existsSync(dir), true, dir);
});
