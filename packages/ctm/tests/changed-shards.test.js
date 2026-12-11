'use strict';

// Part 2: unit tests for the PURE parts of bin/lib/changed-shards.js -- the CTM_CHANGED_SHARDS
// switch, the duration-balanced partition, its permutation guard, and the receipt merge's
// never-drop-a-file contract. The child-process lane itself is exercised by
// tests-integration/run-test-suite-rerun.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  DEFAULT_SHARDS,
  UNKNOWN_DURATION_MS,
  shardCountFromEnv,
  estimateDurations,
  partitionShards,
  assertShardPermutation,
  mergeShardResults,
  runChangedLane,
} = require('../bin/lib/changed-shards');
// The REAL cache machinery and the repo's own cache-evidence fixture (the same pair
// tests-integration/test-result-cache.test.js drives), so a CACHED row here is the shape the
// launcher publishes, not a hand-drawn imitation.
const resultCache = require('../../../tools/test-result-cache');
const schema = require('../../../tools/test-result-schema');
const { fCacheEWorld, writeSourceReceipt, recordMetadata, consumerOptions } = require('../../../tests/helpers/cache-evidence');

// ---------------------------------------------------------------------------
// CTM_CHANGED_SHARDS switch
// ---------------------------------------------------------------------------

test('shardCountFromEnv: unset -> default 3; 0/1 -> single run; 2..6 -> n; anything else -> 3', () => {
  assert.strictEqual(DEFAULT_SHARDS, 3);
  assert.strictEqual(shardCountFromEnv({}), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: undefined }), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: null }), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '0' }), 1);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '1' }), 1);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '4' }), 4);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '6' }), 6);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '9' }), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: 'x' }), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '' }), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '2.5' }), 3);
  // Unlisted shapes: negative, whitespace-padded integer, and 7 (one past the cap).
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '-3' }), 3);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: ' 4 ' }), 4);
  assert.strictEqual(shardCountFromEnv({ CTM_CHANGED_SHARDS: '7' }), 3);
});

test('estimateDurations: known seconds pass through, unknown files get the median, empty store gets 1s', () => {
  const files = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'];
  const timings = {
    'a.test.js': { durationMs: 4000 },
    'b.test.js': 2000,
  };
  // known = [4000, 2000] -> median 3000 for the two unmeasured files.
  assert.deepStrictEqual(estimateDurations(files, timings), [4000, 2000, 3000, 3000]);
  // Unlisted shape: nothing recorded -> the unknown constant, for every file.
  assert.deepStrictEqual(estimateDurations(files, {}), [UNKNOWN_DURATION_MS, UNKNOWN_DURATION_MS, UNKNOWN_DURATION_MS, UNKNOWN_DURATION_MS]);
  // Unlisted shape: an even count of known times -> the mean of the two middles (5), not a middle value.
  assert.deepStrictEqual(estimateDurations(['a.test.js', 'b.test.js', 'z.test.js'], { 'a.test.js': 1, 'b.test.js': 9 }), [1, 9, 5]);
  // Unlisted shape: a non-finite recorded value is treated as unmeasured.
  assert.deepStrictEqual(estimateDurations(['a.test.js', 'z.test.js'], { 'a.test.js': Number.NaN }), [UNKNOWN_DURATION_MS, UNKNOWN_DURATION_MS]);
});

// ---------------------------------------------------------------------------
// partitionShards: permutation, stability, pinning, balance
// ---------------------------------------------------------------------------

// Deterministic PRNG (mulberry32) -- never Math.random, so a failure is reproducible.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function isStableSubsequence(shard, input) {
  let cursor = -1;
  for (const file of shard) {
    const at = input.indexOf(file, cursor + 1);
    if (at === -1) return false;
    cursor = at;
  }
  return true;
}

test('partitionShards: union is a permutation of the input and every shard is a stable subsequence (seeded, n=1..6)', () => {
  const random = seededRandom(0x5eed01);
  for (let trial = 0; trial < 60; trial += 1) {
    const size = 1 + Math.floor(random() * 24);
    const input = [];
    for (let i = 0; i < size; i += 1) input.push(`tests/f${String(i).padStart(3, '0')}.test.js`);
    const timings = {};
    for (const file of input) timings[file] = Math.floor(random() * 5000);
    for (let n = 1; n <= 6; n += 1) {
      const shards = partitionShards(input, n, { timings });
      assert.strictEqual(shards.length, Math.min(n, Math.max(1, input.length)), `n=${n} size=${size}`);
      const flat = shards.flat();
      assert.strictEqual(flat.length, input.length, `n=${n} size=${size}: no drop/duplicate`);
      assert.deepStrictEqual([...flat].sort(), [...input].sort(), `n=${n} size=${size}: union equals input`);
      for (const shard of shards) assert.ok(isStableSubsequence(shard, input), `n=${n} size=${size}: stable subsequence`);
    }
  }
});

test('partitionShards: n <= 1 returns one shard equal to the input', () => {
  const input = ['a.test.js', 'b.test.js', 'c.test.js'];
  assert.deepStrictEqual(partitionShards(input, 1, {}), [input]);
  assert.deepStrictEqual(partitionShards(input, 0, {}), [input]);
  assert.deepStrictEqual(partitionShards(input, undefined, {}), [input]);
  // Unlisted shape: an empty input still yields one (empty) shard.
  assert.deepStrictEqual(partitionShards([], 3, {}), [[]]);
});

test('partitionShards: pinned (fixed-port / platform-service) files all land in shard 0', () => {
  const input = ['big.test.js', 'slow-soak.test.js', 'fixed-port.test.js', 'small1.test.js', 'small2.test.js'];
  const timings = { 'big.test.js': 9000, 'slow-soak.test.js': 1, 'fixed-port.test.js': 1, 'small1.test.js': 2, 'small2.test.js': 2 };
  const pinned = new Set(['slow-soak.test.js', 'fixed-port.test.js']);
  for (let n = 2; n <= 5; n += 1) {
    const shards = partitionShards(input, n, { timings, pinnedToShard0: pinned });
    for (const file of pinned) {
      assert.ok(shards[0].includes(file), `n=${n}: ${file} must be in shard 0`);
      for (let i = 1; i < shards.length; i += 1) assert.ok(!shards[i].includes(file), `n=${n}: ${file} must not be in shard ${i}`);
    }
  }
});

test('partitionShards: with nothing pinned, max shard estimate <= total/n + longest file', () => {
  const random = seededRandom(0xd00d);
  for (let trial = 0; trial < 40; trial += 1) {
    const size = 6 + Math.floor(random() * 18);
    const input = [];
    const timings = {};
    let total = 0;
    let longest = 0;
    for (let i = 0; i < size; i += 1) {
      const file = `tests/b${String(i).padStart(3, '0')}.test.js`;
      const duration = 1 + Math.floor(random() * 4000);
      input.push(file);
      timings[file] = duration;
      total += duration;
      longest = Math.max(longest, duration);
    }
    for (let n = 2; n <= 6; n += 1) {
      const shards = partitionShards(input, n, { timings });
      const load = shards.map((shard) => shard.reduce((sum, file) => sum + timings[file], 0));
      const bound = total / n + longest;
      assert.ok(Math.max(...load) <= bound, `n=${n} size=${size}: max ${Math.max(...load)} > ${bound}`);
    }
  }
});

test('partitionShards: never leaves a shard empty when every recorded duration is 0', () => {
  // Regression (found by the cache-on integration test): the runner records durationMs 0 for a
  // sub-millisecond test, so an all-zero timing set is real input. Every load then stays 0 and a
  // strict `<` comparison sends every file to shard 0, leaving the rest empty -- runShard throws
  // on an empty files list and the lane publishes no merged receipt at all.
  for (const [size, n] of [[4, 2], [5, 3], [6, 3], [8, 4], [9, 6]]) {
    const input = Array.from({ length: size }, (_, i) => `tests/z${i}.test.js`);
    const timings = Object.fromEntries(input.map((file) => [file, 0]));
    const shards = partitionShards(input, n, { timings });
    assert.strictEqual(shards.length, n, `n=${n} size=${size}`);
    for (const shard of shards) assert.ok(shard.length > 0, `n=${n} size=${size}: every shard must hold a file`);
    assert.deepStrictEqual(shards.flat().sort(), [...input].sort(), `n=${n} size=${size}`);
  }
});

test('partitionShards: run-first files (the head of the input) stay first within every shard', () => {
  // The input is the runner's own orderFilesForRun output; the first two entries are the
  // run-first files. They must still be the first entries of whichever shard holds them.
  const input = ['first-a.test.js', 'first-b.test.js', 'x.test.js', 'y.test.js', 'z.test.js', 'w.test.js'];
  const shards = partitionShards(input, 3, {});
  for (const shard of shards) {
    const rank = (file) => input.indexOf(file);
    for (let i = 1; i < shard.length; i += 1) assert.ok(rank(shard[i - 1]) < rank(shard[i]), shard.join(','));
  }
  // and the two run-first files are never reordered relative to each other
  const owners = shards.map((shard) => shard[0]);
  assert.ok(owners.includes('first-a.test.js'));
});

test('assertShardPermutation: passes a permutation, throws SHARDS_NOT_A_PERMUTATION on a drop and on a duplicate', () => {
  assert.doesNotThrow(() => assertShardPermutation(['a', 'b', 'c'], [['a', 'c'], ['b']]));
  assert.throws(() => assertShardPermutation(['a', 'b'], [['a']]), (error) => error.code === 'SHARDS_NOT_A_PERMUTATION');
  assert.throws(() => assertShardPermutation(['a', 'b'], [['a', 'a']]), (error) => error.code === 'SHARDS_NOT_A_PERMUTATION');
  assert.throws(() => assertShardPermutation(['a', 'b'], [['a', 'b', 'c']]), (error) => error.code === 'SHARDS_NOT_A_PERMUTATION');
});

// ---------------------------------------------------------------------------
// mergeShardResults: the joined receipt is EXACTLY the lane's file set
// ---------------------------------------------------------------------------

function writeReceipt(dir, name, tests) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify({ tests }, null, 2)}\n`);
  return file;
}

const TREE = 'a'.repeat(40);

test('mergeShardResults: a shard with no receipt contributes FAIL rows for every one of its files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'];
    const ok = writeReceipt(dir, 'ok.json', [
      { file: 'tests/a.test.js', verdict: 'PASS', attempts: [{ attempt: 1, verdict: 'PASS', durationMs: 10 }] },
    ]);
    const { result, crashed } = mergeShardResults([
      { files: ['tests/a.test.js'], resultPath: ok },
      { files: ['tests/b.test.js', 'tests/c.test.js'], resultPath: path.join(dir, 'missing.json') },
    ], { tree: TREE, planPath: null, files });
    assert.strictEqual(crashed.length, 1);
    assert.deepStrictEqual(result.tests.map((row) => row.file), files, 'rows are the lane file set, in order');
    assert.deepStrictEqual(result.tests.map((row) => row.verdict), ['PASS', 'FAIL', 'FAIL']);
    assert.strictEqual(result.verdict, 'FAIL');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a receipt that exists but omits one of the shard files synthesizes FAIL, never a silent drop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    // The shard ran both files but only published a row for the first.
    const partial = writeReceipt(dir, 'partial.json', [
      { file: 'tests/a.test.js', verdict: 'PASS', attempts: [{ attempt: 1, verdict: 'PASS', durationMs: 10 }] },
    ]);
    const { result } = mergeShardResults([{ files, resultPath: partial }], { tree: TREE, planPath: null, files });
    assert.deepStrictEqual(result.tests.map((row) => row.file), files);
    const missing = result.tests[1];
    assert.strictEqual(missing.verdict, 'FAIL');
    assert.deepStrictEqual(missing.reasons, ['shard receipt has no row for this file']);
    assert.strictEqual(result.verdict, 'FAIL');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runChangedLane never loads bin/run-test-suite back (the runner requires this module mid-evaluation)', async () => {
  // Regression guard: bin/run-test-suite.js requires this module from inside runCli(), i.e.
  // while its own `module.exports = {...}` has not run yet. A back-require here therefore
  // resolves to an empty exports object -- the live failure on a real `--changed` run was
  // "TypeError: runner.loadTimings is not a function". One file with n=3 stays under the
  // "too small to shard" floor, so this reaches the timing/grouping code without spawning.
  const runnerPath = require.resolve('../bin/run-test-suite');
  delete require.cache[runnerPath];
  const calls = [];
  await runChangedLane(['tests/only.test.js'], {
    parsed: {},
    runFirstFiles: [],
    runExplicitFiles: (...args) => { calls.push(args); },
    env: { CTM_CHANGED_SHARDS: '3' },
  });
  assert.equal(calls.length, 1, 'one too-small-to-shard call goes to the unsharded path');
  assert.strictEqual(require.cache[runnerPath], undefined, 'the lane must not require bin/run-test-suite back');
});

test('mergeShardResults: throws SHARD_MERGE_MISMATCH when the child lists disagree with the lane file set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const receipt = writeReceipt(dir, 'one.json', [
      { file: 'tests/a.test.js', verdict: 'PASS', attempts: [{ attempt: 1, verdict: 'PASS', durationMs: 10 }] },
    ]);
    // The lane claims two files; the children only ever list one -> the assertion must fire.
    assert.throws(
      () => mergeShardResults([{ files: ['tests/a.test.js'], resultPath: receipt }], { tree: TREE, planPath: null, files: ['tests/a.test.js', 'tests/b.test.js'] }),
      (error) => error.code === 'SHARD_MERGE_MISMATCH',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// mergeShardResults: the merged verdict follows the adapter's own precedence
// ---------------------------------------------------------------------------

function writeReceiptObject(dir, name, object) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify(object, null, 2)}\n`);
  return file;
}

function passRow(file) {
  return { file, verdict: 'PASS', exitCode: 0, attempts: [{ attempt: 1, verdict: 'PASS', exitCode: 0, durationMs: 1 }] };
}

// The broker's own cause, as the launcher projects it onto a partial receipt
// (tools/test-process-launcher.js ~3817 `partial.admissionFailure = projection.evidence`).
const ADMISSION_FAILURE = Object.freeze({
  code: 'TEST_RESOURCE_ADMISSION_TIMEOUT',
  message: 'HostSlotBroker: admission exceeded 120000ms',
  details: null,
});

test('mergeShardResults: a child admissionFailure with only PASS rows merges to INCONCLUSIVE, never PASS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js'];
    const receipt = writeReceiptObject(dir, 'aborted.json', {
      tests: [passRow(files[0])], verdict: 'INCONCLUSIVE', admissionFailure: ADMISSION_FAILURE,
    });
    const { result } = mergeShardResults([{ files, resultPath: receipt }], { tree: TREE, planPath: null, files });
    assert.strictEqual(result.verdict, 'INCONCLUSIVE', 'a host that refused a slot judged nothing about the row');
    assert.deepStrictEqual(result.admissionFailure, ADMISSION_FAILURE, 'the child cause is carried, not swallowed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a child infraFailure with only PASS rows merges to INCONCLUSIVE and carries the evidence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    const infraFailure = { code: 'TEST_RUN_ROOT_VANISHED', message: 'run root vanished', details: null };
    const left = writeReceiptObject(dir, 'left.json', {
      tests: [passRow(files[0])], verdict: 'PASS',
      starved: [{ file: files[0], test: 'x' }], quarantineExpired: [{ file: files[0], line: 3 }],
      neverStarted: [files[0]], startedIncomplete: false,
    });
    const right = writeReceiptObject(dir, 'right.json', {
      tests: [passRow(files[1])], verdict: 'PASS',
      starved: [{ file: files[1], test: 'y' }], startedIncomplete: true, infraFailure,
    });
    const { result } = mergeShardResults(
      [{ files: [files[0]], resultPath: left }, { files: [files[1]], resultPath: right }],
      { tree: TREE, planPath: null, files },
    );
    assert.strictEqual(result.verdict, 'INCONCLUSIVE');
    assert.deepStrictEqual(result.infraFailure, infraFailure);
    // lists concat, booleans OR -- one child's observation is never lost in the join.
    assert.deepStrictEqual(result.starved.map((row) => row.file), files);
    assert.strictEqual(result.quarantineExpired.length, 1);
    assert.deepStrictEqual(result.neverStarted, [files[0]]);
    assert.strictEqual(result.startedIncomplete, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: quarantined entries with no FAIL row merge to QUARANTINED', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js'];
    const entry = { file: files[0], test: 'known bad', evidence: 'tests/.deflake/x.log', owner: 'fixture', created: '2026-01-01', expires: '2099-01-01' };
    const receipt = writeReceiptObject(dir, 'quarantined.json', {
      tests: [{ ...passRow(files[0]), verdict: 'QUARANTINED' }], quarantined: [entry], verdict: 'QUARANTINED',
    });
    const { result } = mergeShardResults([{ files, resultPath: receipt }], { tree: TREE, planPath: null, files });
    assert.strictEqual(result.verdict, 'QUARANTINED');
    assert.deepStrictEqual(result.quarantined, [entry]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a FAIL in one child plus an INCONCLUSIVE sibling is FAIL (never the milder verdict)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    const failed = writeReceiptObject(dir, 'failed.json', {
      tests: [{ ...passRow(files[0]), verdict: 'FAIL', exitCode: 1 }], verdict: 'FAIL',
    });
    const inconclusive = writeReceiptObject(dir, 'inconclusive.json', {
      tests: [passRow(files[1])], verdict: 'INCONCLUSIVE', admissionFailure: ADMISSION_FAILURE,
    });
    const { result } = mergeShardResults(
      [{ files: [files[0]], resultPath: failed }, { files: [files[1]], resultPath: inconclusive }],
      { tree: TREE, planPath: null, files },
    );
    assert.strictEqual(result.verdict, 'FAIL');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a CANCELLED child receipt is FAIL-class in the merged verdict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js'];
    // A cancelled child reports PASS rows but a CANCELLED receipt and exits 1 -- the merged
    // verdict is never allowed to be better than that.
    const receipt = writeReceiptObject(dir, 'cancelled.json', { tests: [passRow(files[0])], verdict: 'CANCELLED' });
    const { result } = mergeShardResults([{ files, resultPath: receipt, rc: 1 }], { tree: TREE, planPath: null, files });
    assert.strictEqual(result.verdict, 'FAIL');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// mergeShardResults: a shard's exit code classifies the files it never published
// ---------------------------------------------------------------------------

test('mergeShardResults: a shard that exited 3 contributes INCONCLUSIVE rows for its files, never FAIL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    const { result, crashed, inconclusive } = mergeShardResults(
      [{ files, resultPath: path.join(dir, 'never-written.json'), rc: 3 }],
      { tree: TREE, planPath: null, files },
    );
    assert.deepStrictEqual(crashed, [], 'an admission abort is not a crash');
    assert.strictEqual(inconclusive.length, 1);
    assert.deepStrictEqual(result.tests.map((row) => row.verdict), ['INCONCLUSIVE', 'INCONCLUSIVE']);
    assert.deepStrictEqual(result.tests.map((row) => row.exitCode), [3, 3]);
    assert.strictEqual(result.verdict, 'INCONCLUSIVE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a shard that crashed (rc 1 or a signal, no receipt) stays FAIL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    for (const child of [
      { files, resultPath: path.join(dir, 'gone-1.json'), rc: 1, signal: null },
      { files, resultPath: path.join(dir, 'gone-2.json'), rc: null, signal: 'SIGKILL' },
    ]) {
      const { result, crashed, inconclusive } = mergeShardResults([child], { tree: TREE, planPath: null, files });
      assert.strictEqual(crashed.length, 1);
      assert.deepStrictEqual(inconclusive, []);
      assert.deepStrictEqual(result.tests.map((row) => row.verdict), ['FAIL', 'FAIL']);
      assert.strictEqual(result.verdict, 'FAIL');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: an rc-3 shard that published a partial receipt keeps its rows and marks only the rest INCONCLUSIVE', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/a.test.js', 'tests/b.test.js'];
    const partial = writeReceiptObject(dir, 'partial.json', {
      tests: [passRow(files[0])], verdict: 'INCONCLUSIVE', admissionFailure: ADMISSION_FAILURE,
    });
    const { result, inconclusive } = mergeShardResults([{ files, resultPath: partial, rc: 3 }], { tree: TREE, planPath: null, files });
    assert.strictEqual(inconclusive.length, 0, 'the shard did publish a receipt');
    assert.deepStrictEqual(result.tests.map((row) => row.verdict), ['PASS', 'INCONCLUSIVE']);
    assert.strictEqual(result.verdict, 'INCONCLUSIVE');
    assert.deepStrictEqual(result.admissionFailure, ADMISSION_FAILURE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// mergeShardResults: CACHED rows are re-bound to the MERGED receipt
// ---------------------------------------------------------------------------

function cachedRowFor(world, snapshotPath) {
  return {
    file: world.file,
    verdict: 'CACHED',
    exitCode: 0,
    reasons: ['cache hit: fixture'],
    digest: world.digest,
    cached: true,
    source: snapshotPath,
    // tools/lib-bundle-member-cache.js#serveCacheHit's exact row shape.
    attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, digest: world.digest, source: snapshotPath }],
  };
}

// One child shard that hit the cache: a REAL capsule, materialized by the real cache module
// into the child's own evidence root and bound to the CHILD's receipt path.
function cachedChildShard(dir, index, file) {
  const world = fCacheEWorld({ digest: crypto.createHash('sha256').update(`fixture-${index}`).digest('hex'), tree: TREE });
  world.file = file;
  writeSourceReceipt(world);
  recordMetadata(world);
  const childEvidenceRoot = path.join(dir, 'child-evidence', `shard-${index}`);
  const childReceiptPath = path.join(dir, 'child-receipts', `shard-${index}.result.json`);
  fs.mkdirSync(path.dirname(childReceiptPath), { recursive: true });
  const hit = resultCache.lookupDecision(world.digest, consumerOptions(world, {
    evidenceRoot: childEvidenceRoot, consumerReceiptPath: childReceiptPath,
  }));
  assert.strictEqual(hit.reason, 'hit', `fixture ${index} must own a real cache hit`);
  const snapshotPath = hit.value.receiptPath;
  const receipt = schema.createTestResult({
    tree: TREE,
    artifactDigest: crypto.createHash('sha256').update(file).digest('hex'),
    lane: 'ctm/unit',
    phases: [],
    tests: [cachedRowFor(world, snapshotPath)],
    skips: [],
    flaky: [],
    quarantined: [],
    resources: { leases: [] },
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    verdict: 'PASS',
    planPath: null,
    cachedCount: 1,
  });
  // The launcher's cache-evidence marker: the root THIS run owns.
  receipt.cacheEvidenceRoot = childEvidenceRoot;
  schema.writeTestResultAtomic(receipt, childReceiptPath);
  return { child: { files: [file], resultPath: childReceiptPath }, snapshotPath, childEvidenceRoot, worldRoot: world.root };
}

test('mergeShardResults: CACHED rows from several shards validate at the MERGED receipt path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  const worlds = [];
  try {
    const files = ['tests/cached-a.test.js', 'tests/cached-b.test.js'];
    const shards = files.map((file, index) => {
      const built = cachedChildShard(dir, index, file);
      worlds.push(built.worldRoot);
      return built;
    });
    const parentResultPath = path.join(dir, 'parent', 'result.json');
    const { result } = mergeShardResults(shards.map((built) => built.child), {
      tree: TREE, planPath: null, files, consumerReceiptPath: parentResultPath,
    });
    assert.deepStrictEqual(result.tests.map((row) => row.verdict), ['CACHED', 'CACHED']);
    assert.strictEqual(result.cachedCount, 2, 'cachedCount still equals the CACHED row count');
    assert.ok(result.cacheEvidenceRoot.startsWith(path.join(path.dirname(parentResultPath), '.output')),
      `the merged receipt owns its own evidence root, got ${result.cacheEvidenceRoot}`);
    // The gate's own check, at the path the merged receipt is published to.
    schema.writeTestResultAtomic(result, parentResultPath);
    assert.deepStrictEqual(schema.validateCachedResultEvidence(result, { receiptPath: parentResultPath }), { ok: true, errors: [] });
    // ... and it is a BINDING, not a vacuous pass: the same receipt at another path fails.
    assert.strictEqual(schema.validateCachedResultEvidence(result, { receiptPath: path.join(dir, 'other.json') }).ok, false);
    // The regression this fixes: the children's OWN layout (their root + their consumer path)
    // can never validate at the merged path.
    const unrebound = {
      tests: shards.map((built) => JSON.parse(fs.readFileSync(built.child.resultPath, 'utf8')).tests[0]),
      cacheEvidenceRoot: shards[0].childEvidenceRoot,
    };
    assert.strictEqual(schema.validateCachedResultEvidence(unrebound, { receiptPath: parentResultPath }).ok, false,
      'a carried-through child root does not satisfy the merged receipt');
    // Nothing the merged receipt still references was deleted: every child capsule survives.
    for (const built of shards) assert.ok(fs.existsSync(built.snapshotPath), `${built.snapshotPath} must survive the merge`);
    // Each row owns a distinct capsule under the merged root.
    const sources = result.tests.map((row) => row.source);
    assert.strictEqual(new Set(sources).size, files.length);
    for (const row of result.tests) {
      assert.ok(row.source.startsWith(result.cacheEvidenceRoot), row.source);
      assert.strictEqual(row.attempts[0].source, row.source, 'the attempt binding must move with the row');
    }
  } finally {
    for (const world of worlds) fs.rmSync(world, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a CACHED row with no merged receipt path is refused, never published unbound', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  const worlds = [];
  try {
    const files = ['tests/cached-a.test.js'];
    const built = cachedChildShard(dir, 0, files[0]);
    worlds.push(built.worldRoot);
    assert.throws(
      () => mergeShardResults([built.child], { tree: TREE, planPath: null, files }),
      (error) => error.code === 'SHARDS_CACHE_EVIDENCE_UNBOUND',
    );
  } finally {
    for (const world of worlds) fs.rmSync(world, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// follow-up: a remote-passed file (no local receipt row) must still appear
// exactly once as PASS in the merged receipt -- never synthesized FAIL.
// ---------------------------------------------------------------------------

const gateCoverage = require('../../../tools/test-gate-coverage');

test('mergeShardResults: a remote-pass row fills a file with no local receipt, exactly once as PASS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/local.test.js', 'tests/remote.test.js'];
    const local = writeReceiptObject(dir, 'local.json', { tests: [passRow(files[0])], verdict: 'PASS' });
    const { result } = mergeShardResults(
      [{ files: [files[0]], resultPath: local }],
      {
        tree: TREE,
        planPath: null,
        files,
        remoteRows: [{ file: files[1], verdict: 'pass', attempts: 1, seconds: 0.25, member: 'member-x' }],
      },
    );
    assert.deepStrictEqual(result.tests.map((row) => row.file), files, 'rows are the lane file set, in order');
    assert.strictEqual(new Set(result.tests.map((row) => row.file)).size, files.length, 'no file appears twice');
    const remote = result.tests[1];
    assert.strictEqual(remote.verdict, 'PASS');
    assert.strictEqual(remote.member, 'member-x');
    assert.match(remote.reasons.join(' '), /remote shard member member-x/);
    assert.match(remote.reasons.join(' '), /verified shard receipt/);
    assert.strictEqual(result.verdict, 'PASS');
    // The gate's own structural validator accepts the row (no native-output check on a plain PASS row).
    assert.deepStrictEqual(schema.validateTestResult(result), { ok: true, errors: [] });
    // A remote row that names a file the lane never selected is still a coded mismatch, never a stray row.
    assert.throws(
      () => mergeShardResults([{ files: [files[0]], resultPath: local }], {
        tree: TREE, planPath: null, files,
        remoteRows: [{ file: files[1], verdict: 'pass' }, { file: 'tests/stray.test.js', verdict: 'pass' }],
      }),
      (error) => error.code === 'SHARD_MERGE_MISMATCH',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeShardResults: a file present in BOTH a local receipt and the remote rows keeps the LOCAL verdict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-unit-'));
  try {
    const files = ['tests/overlap.test.js'];
    // The local shard FAILED the file; a remote row for the same file must not launder it to PASS.
    const local = writeReceiptObject(dir, 'local.json', {
      tests: [{ ...passRow(files[0]), verdict: 'FAIL', exitCode: 1 }], verdict: 'FAIL',
    });
    const { result } = mergeShardResults(
      [{ files, resultPath: local }],
      { tree: TREE, planPath: null, files, remoteRows: [{ file: files[0], verdict: 'pass', member: 'member-x' }] },
    );
    assert.strictEqual(result.tests.length, 1, 'the file appears exactly once');
    assert.strictEqual(result.tests[0].verdict, 'FAIL', 'the local verdict decides');
    assert.strictEqual(result.verdict, 'FAIL');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a merged receipt with a remote PASS row completes a gate invocation and passes collectGateCoverage', () => {
  const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '..', '..', '..'));
  const PROJECT_ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
  const tree = 'a'.repeat(40);
  // Real files inside the project, spoken project-relative (the form the gate walk expects).
  const files = ['tests/git-utils-cwd.test.js', 'tests/migration-retry-policy.test.js'];
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-gate-')));
  fs.chmodSync(dir, 0o700);
  const invocationDir = path.join(dir, 'invocation');
  try {
    gateCoverage.prepareGateInvocation(invocationDir, { phase: 'ctm-changed', repoRoot: REPO_ROOT, tree, planPath: null });
    const handle = gateCoverage.startGateInvocation(invocationDir, {
      repoRoot: REPO_ROOT, projectRoot: PROJECT_ROOT, tree, planPath: null, files,
    });
    // One file came from a local shard receipt, the other passed on the remote member.
    const local = writeReceiptObject(dir, 'local.json', { tests: [passRow(files[0])], verdict: 'PASS' });
    const { result } = mergeShardResults([{ files: [files[0]], resultPath: local }], {
      tree, planPath: null, files,
      remoteRows: [{ file: files[1], verdict: 'pass', attempts: 1, seconds: 0.05, member: 'member-x' }],
    });
    const receiptPath = path.join(dir, 'merged.result.json');
    schema.writeTestResultAtomic(result, receiptPath);
    gateCoverage.completeGateInvocation(handle, { receiptPath });
    const coverage = gateCoverage.collectGateCoverage({ invocationDirs: [invocationDir], repoRoot: REPO_ROOT, tree, planPath: null });
    assert.deepStrictEqual(
      [...coverage.coveredFiles].sort(),
      files.map((file) => `packages/ctm/${file}`).sort(),
      'both files are covered (the remote PASS row included)',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// fix: the gate invocation's started record is published BEFORE the shard set-up
// work, so a slow (or throwing) set-up step can no longer starve the gate's declaration
// window -- and a post-start throw still settles the invocation.
// ---------------------------------------------------------------------------

const GATE_START_FILES = [
  'tests/git-utils-cwd.test.js',
  'tests/migration-retry-policy.test.js',
  'tests/viewready-backstop.test.js',
  'tests/stream-part-clamp.test.js',
  'tests/terminal-history-rows.test.js',
  'tests/backup-status.test.js',
];

function gateStartScratch() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'changed-shards-start-')));
  fs.chmodSync(dir, 0o700);
  return dir;
}

test('runChangedLane: a throw in the post-start shard set-up still leaves a COMPLETED invocation, never a dangling start record', async () => {
  const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '..', '..', '..'));
  // runChangedLane resolves the gate tree ITSELF (test-runner-adapter#resolveTree), so the
  // prepared request must carry that same tree, not an arbitrary 40-hex string.
  const tree = require('../../../tools/test-runner-adapter').resolveTree(REPO_ROOT);
  const dir = gateStartScratch();
  const invocationDir = path.join(dir, 'invocation');
  const resultPath = path.join(dir, 'merged.result.json');
  try {
    const request = gateCoverage.prepareGateInvocation(invocationDir, { phase: 'ctm-changed', repoRoot: REPO_ROOT, tree, planPath: null });

    // resolveRemoteShardRunner reads env.CTM_REMOTE_SHARD. In the OLD ordering it ran BEFORE
    // startGateInvocation, so this throw left NO invocation record at all; the fix starts the
    // invocation first, so the same throw must still leave a complete, gate-readable record.
    const env = {
      CTM_CHANGED_SHARDS: '3',
      CTM_TEST_RESULT_PATH: resultPath,
      XDG_CACHE_HOME: path.join(dir, 'cache'),
      get CTM_REMOTE_SHARD() { throw new Error('remote resolution exploded after the start'); },
    };

    await assert.rejects(
      runChangedLane(GATE_START_FILES, {
        parsed: { noBroker: true, noCache: true, plan: undefined, gateInvocation: invocationDir },
        runFirstFiles: GATE_START_FILES,
        runExplicitFiles: () => { throw new Error('the sharded lane must never call runExplicitFiles'); },
        env,
      }),
      /remote resolution exploded after the start/,
      'the set-up throw propagates unchanged',
    );

    // (1) the start record was published before that set-up step ran.
    const started = JSON.parse(fs.readFileSync(path.join(invocationDir, 'started.json'), 'utf8'));
    assert.strictEqual(started.invocationId, request.invocationId, 'the start record binds the prepared request');
    const expectedRepoRelative = GATE_START_FILES.map((file) => `packages/ctm/${file}`).sort();
    assert.deepStrictEqual([...started.requestedFiles].sort(), expectedRepoRelative, 'the start record declares the whole lane');

    // (2) the invocation is SETTLED, not left dangling -- the gate reads completed.json.
    const completed = JSON.parse(fs.readFileSync(path.join(invocationDir, 'completed.json'), 'utf8'));
    assert.strictEqual(completed.state, 'completed');
    assert.strictEqual(completed.invocationId, request.invocationId);
    assert.strictEqual(completed.receiptPath, fs.realpathSync(resultPath));
    // (3) settled EXACTLY as a crashed shard set would: FAIL rows for the whole lane.
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.strictEqual(receipt.verdict, 'FAIL');
    assert.deepStrictEqual(receipt.tests.map((row) => row.file).sort(), [...GATE_START_FILES].sort());
    for (const row of receipt.tests) assert.strictEqual(row.verdict, 'FAIL', `${row.file} must be FAIL, never a silent pass`);
    // (4) the gate's own walk accepts it (a dangling start record would throw here).
    const coverage = gateCoverage.collectGateCoverage({ invocationDirs: [invocationDir], repoRoot: REPO_ROOT, tree, planPath: null });
    assert.deepStrictEqual([...coverage.coveredFiles].sort(), expectedRepoRelative);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runChangedLane: a throw BEFORE the start (a bad plan binding) starts no invocation, so nothing is left dangling', async () => {
  const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '..', '..', '..'));
  const tree = 'a'.repeat(40);
  const dir = gateStartScratch();
  const invocationDir = path.join(dir, 'invocation');
  try {
    gateCoverage.prepareGateInvocation(invocationDir, { phase: 'ctm-changed', repoRoot: REPO_ROOT, tree, planPath: null });
    // resolvePlanPath realpaths a gate-bound plan, so a missing plan file throws BEFORE the start.
    const missingPlan = path.join(dir, 'no-such-plan.json');
    await assert.rejects(
      runChangedLane(GATE_START_FILES, {
        parsed: { noBroker: true, noCache: true, plan: missingPlan, gateInvocation: invocationDir },
        runFirstFiles: GATE_START_FILES,
        runExplicitFiles: () => { throw new Error('the sharded lane must never call runExplicitFiles'); },
        env: { CTM_CHANGED_SHARDS: '3', CTM_TEST_RESULT_PATH: path.join(dir, 'merged.json'), XDG_CACHE_HOME: path.join(dir, 'cache') },
      }),
      (error) => error.code === 'ENOENT',
    );
    assert.strictEqual(fs.existsSync(path.join(invocationDir, 'started.json')), false, 'no start record for an invocation that was never started');
    assert.strictEqual(fs.existsSync(path.join(invocationDir, 'completed.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runChangedLane: a settlement failure never masks the original set-up throw', async () => {
  const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '..', '..', '..'));
  const tree = require('../../../tools/test-runner-adapter').resolveTree(REPO_ROOT);
  const dir = gateStartScratch();
  const invocationDir = path.join(dir, 'invocation');
  try {
    gateCoverage.prepareGateInvocation(invocationDir, { phase: 'ctm-changed', repoRoot: REPO_ROOT, tree, planPath: null });
    // A regular FILE sits where the receipt's parent directory must be, so neither the
    // settlement receipt nor the completion record can be published.
    const blocked = path.join(dir, 'blocked');
    fs.writeFileSync(blocked, 'not a directory\n');
    const env = {
      CTM_CHANGED_SHARDS: '3',
      CTM_TEST_RESULT_PATH: path.join(blocked, 'merged.json'),
      XDG_CACHE_HOME: path.join(dir, 'cache'),
      get CTM_REMOTE_SHARD() { throw new Error('original set-up failure'); },
    };
    await assert.rejects(
      runChangedLane(GATE_START_FILES, {
        parsed: { noBroker: true, noCache: true, plan: undefined, gateInvocation: invocationDir },
        runFirstFiles: GATE_START_FILES,
        runExplicitFiles: () => { throw new Error('the sharded lane must never call runExplicitFiles'); },
        env,
      }),
      /original set-up failure/,
      'the caller sees the original error, never the settlement failure',
    );
    // The start happened; the settlement could not, and it was contained (no completed record,
    // no throw out of the catch).
    assert.strictEqual(fs.existsSync(path.join(invocationDir, 'started.json')), true);
    assert.strictEqual(fs.existsSync(path.join(invocationDir, 'completed.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
