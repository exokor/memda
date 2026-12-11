'use strict';

// Per-file wall-clock durations
// merge-update into tests/.timings.json (atomic write), and the runner prints the
// slowest files at the end of a run.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { hangGuardMsFor } = require('../../../tools/wait-for');

// The nested `run-test-suite.js` invocation below is a real second runner: it boots the
// CLI, spawns `node --test` for both probe files and writes the timing record. That is
// ~8.6 CPU-seconds of work in total measured on an idle host (5 s wall at load ~21), so a
// 30 s wall-clock deadline decides its verdict the moment the host is oversubscribed --
// which is exactly what the 2026-11-11 flake was (load 38.6, 0.4 idle cores: the guard
// fired, `result.status` came back null with SIGTERM, and the failure text was the
// child's own stderr line). A spawn deadline must only stop a stuck wait, never race the
// child's honest worst case, so it is the repo's own tier hang guard (90% of this file's
// 300 s integration budget) and the failure text names the guard explicitly.
const HANG_GUARD_MS = hangGuardMsFor(__filename) || 135_000;

const {
  loadTimings,
  printSlowestTimings,
  recordGroupTiming,
  writeTimingsAtomic,
} = require('../bin/run-test-suite');

const ROOT = path.resolve(__dirname, '..');

// See runner-timeout.test.js for why this matters: this file runs under
// `node --test`, which stamps NODE_TEST_CONTEXT into its own env; leaking that into
// a grandchild `node --test` spawned by the CLI under test trips node's own recursion
// guard and makes it silently skip running files. Strip it to match a real shell
// invocation.
function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('loadTimings: returns {} for a missing or corrupt file, never throws', () => {
  const missingPath = path.join(os.tmpdir(), `ctm-timings-missing-${process.pid}.json`);
  assert.deepStrictEqual(loadTimings(missingPath), {});

  const corruptPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-timings-corrupt-'));
  const filePath = path.join(corruptPath, '.timings.json');
  try {
    fs.writeFileSync(filePath, 'not json{{{');
    assert.deepStrictEqual(loadTimings(filePath), {});
  } finally {
    fs.rmSync(corruptPath, { recursive: true, force: true });
  }
});

test('recordGroupTiming: attributes one group duration to every file in the group', () => {
  const map = {};
  recordGroupTiming(map, ['tests/a.test.js', 'tests/b.test.js'], 1234);
  assert.strictEqual(map['tests/a.test.js'].durationMs, 1234);
  assert.strictEqual(map['tests/b.test.js'].durationMs, 1234);
  assert.ok(typeof map['tests/a.test.js'].finishedAt === 'string');
});

// writeTimingsAtomic now prunes entries naming a file that no
// longer exists on disk (moved/absent-file pruning) -- these fixtures create the
// named files under a scratch rootDir so a genuinely-present entry still round-trips.
test('writeTimingsAtomic + loadTimings round-trip and leave no .tmp file behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-timings-roundtrip-'));
  const timingsPath = path.join(dir, '.timings.json');
  try {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'a.test.js'), '');
    const map = { 'tests/a.test.js': { durationMs: 42, finishedAt: new Date().toISOString() } };
    writeTimingsAtomic(map, timingsPath, dir);
    assert.deepStrictEqual(loadTimings(timingsPath), map);
    const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(leftoverTmp, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeTimingsAtomic: a second write merges with, not replaces, unrelated prior entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-timings-merge-'));
  const timingsPath = path.join(dir, '.timings.json');
  try {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'old.test.js'), '');
    fs.writeFileSync(path.join(dir, 'tests', 'new.test.js'), '');
    writeTimingsAtomic({ 'tests/old.test.js': { durationMs: 10, finishedAt: 'x' } }, timingsPath, dir);
    const merged = loadTimings(timingsPath);
    recordGroupTiming(merged, ['tests/new.test.js'], 20);
    writeTimingsAtomic(merged, timingsPath, dir);
    const final = loadTimings(timingsPath);
    assert.strictEqual(final['tests/old.test.js'].durationMs, 10);
    assert.strictEqual(final['tests/new.test.js'].durationMs, 20);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeTimingsAtomic: prunes an entry whose file no longer exists on disk (moved/absent)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-timings-prune-'));
  const timingsPath = path.join(dir, '.timings.json');
  try {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'still-here.test.js'), '');
    // 'tests/moved-away.test.js' is deliberately NOT created on disk.
    const map = {
      'tests/still-here.test.js': { durationMs: 5, finishedAt: 'x' },
      'tests/moved-away.test.js': { durationMs: 999, finishedAt: 'stale' },
    };
    writeTimingsAtomic(map, timingsPath, dir);
    const final = loadTimings(timingsPath);
    assert.ok(final['tests/still-here.test.js']);
    assert.equal(final['tests/moved-away.test.js'], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('printSlowestTimings: prints the top N sorted descending, silent when empty', () => {
  const originalLog = console.log;
  const lines = [];
  console.log = (msg) => lines.push(msg);
  try {
    printSlowestTimings({}, 15);
    assert.deepStrictEqual(lines, []);

    printSlowestTimings({
      'tests/slow.test.js': { durationMs: 500, finishedAt: 'x' },
      'tests/fast.test.js': { durationMs: 10, finishedAt: 'x' },
    }, 15);
    assert.ok(lines.some((l) => l.includes('slowest')));
    const slowIdx = lines.findIndex((l) => l.includes('tests/slow.test.js'));
    const fastIdx = lines.findIndex((l) => l.includes('tests/fast.test.js'));
    assert.ok(slowIdx !== -1 && fastIdx !== -1 && slowIdx < fastIdx);
  } finally {
    console.log = originalLog;
  }
});

// The accumulated tests/.timings.json spans every
// past run, not just this one -- loadTimings() reads the whole file, and only files
// THIS invocation actually touched get a fresh recordGroupTiming() entry. Sorting
// the WHOLE map by durationMs (the pre-fix behavior) surfaces a slow entry from a
// completely different, older run as if it were part of the current run. Passing a
// `sinceIso` cutoff (the current run's own suite.startedAt) must exclude any entry
// whose finishedAt predates the run, red against the pre-fix two-arg call.
test('printSlowestTimings: a sinceIso cutoff excludes entries from a PRIOR run, even if they sort slower', () => {
  const originalLog = console.log;
  const lines = [];
  console.log = (msg) => lines.push(msg);
  try {
    printSlowestTimings({
      // A much slower entry, but finished well before this run started.
      'tests/ancient-slow.test.js': { durationMs: 999999, finishedAt: '2020-01-01T00:00:00.000Z' },
      // A fast entry that DID finish during this run.
      'tests/this-run-fast.test.js': { durationMs: 10, finishedAt: '2026-06-01T00:00:05.000Z' },
    }, 15, '2026-06-01T00:00:00.000Z');
    assert.ok(
      !lines.some((l) => l.includes('ancient-slow')),
      'a prior run\'s entry must not appear in this run\'s "slowest" printout no matter how slow it was',
    );
    assert.ok(lines.some((l) => l.includes('this-run-fast')), 'an entry that genuinely finished during this run must still print');
  } finally {
    console.log = originalLog;
  }
});

// Spawn-level: run two quick real files through the actual CLI and confirm
// tests/.timings.json ends up with a positive-duration entry for both.
test('spawn: after running 2 quick files, .timings.json has both with positive durations', () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-timings-spawn-'));
  const timingsPath = path.join(fixtureDir, '.timings.json');
  try {
    const fileA = path.join(fixtureDir, 'quick-a.probe.test.js');
    const fileB = path.join(fixtureDir, 'quick-b.probe.test.js');
    fs.writeFileSync(fileA, `
      'use strict';
      const { test } = require('node:test');
      const assert = require('node:assert');
      test('a passes', () => { assert.ok(true); });
    `);
    fs.writeFileSync(fileB, `
      'use strict';
      const { test } = require('node:test');
      const assert = require('node:assert');
      test('b passes', () => { assert.ok(true); });
    `);

    // --no-broker like every other runner meta-test: the parent file already holds a host
    // slot, so a brokered child queues behind sibling gates and a wall-clock deadline
    // would decide the verdict.
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'bin', 'run-test-suite.js'),
      '--no-broker',
      fileA,
      fileB,
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      env: childEnv({ CTM_TEST_TIMING_PATH: timingsPath }),
      timeout: HANG_GUARD_MS,
    });
    // Keep the pass/fail on the child's own exit status; when the hang guard is what
    // fired (status null + SIGTERM), say so instead of letting the child's output read
    // like a test failure.
    const guardFired = result.status === null && result.error?.code === 'ETIMEDOUT';
    assert.strictEqual(
      result.status,
      0,
      `${guardFired ? `[hang guard ${HANG_GUARD_MS}ms fired: ${result.signal}] ` : ''}${result.stdout}${result.stderr}`,
    );

    const timings = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
    assert.ok(timings[fileA], 'expected an entry for fileA');
    assert.ok(timings[fileB], 'expected an entry for fileB');
    assert.ok(timings[fileA].durationMs > 0);
    assert.ok(timings[fileB].durationMs > 0);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
