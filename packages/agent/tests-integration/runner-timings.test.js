'use strict';

// Harness repair, memda side: per-file wall-clock
// durations merge-update into tests/.timings.json (atomic write); slowest files print
// at the end of a run. run-hermetic.js already runs one spawnSync per file in its
// default (concurrency=1) loop, so each entry here is an exact, single-file duration.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  loadTimings,
  printSlowestTimings,
  recordFileTiming,
  writeTimingsAtomic,
} = require('../tests/run-hermetic-lib');

const ROOT = path.resolve(__dirname, '..');

// This file runs under `node --test`, which stamps NODE_TEST_CONTEXT into its own
// env; leaking that into a grandchild `node --test` spawned by run-hermetic.js trips
// node's own recursion guard and makes it silently skip running files. Strip it to
// match a real shell invocation (plain shell -> npm test never has this set).
function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('loadTimings: returns {} for a missing or corrupt file, never throws', () => {
  const missingPath = path.join(os.tmpdir(), `memda-timings-missing-${process.pid}.json`);
  assert.deepStrictEqual(loadTimings(missingPath), {});

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-timings-corrupt-'));
  try {
    const filePath = path.join(dir, '.timings.json');
    fs.writeFileSync(filePath, 'not json{{{');
    assert.deepStrictEqual(loadTimings(filePath), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordFileTiming: records an exact single-file duration', () => {
  const map = {};
  recordFileTiming(map, 'tests/foo.test.js', 555);
  assert.strictEqual(map['tests/foo.test.js'].durationMs, 555);
  assert.ok(typeof map['tests/foo.test.js'].finishedAt === 'string');
});

test('writeTimingsAtomic + loadTimings round-trip and leave no .tmp file behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-timings-roundtrip-'));
  const timingsPath = path.join(dir, '.timings.json');
  try {
    const map = { 'tests/foo.test.js': { durationMs: 42, finishedAt: new Date().toISOString() } };
    writeTimingsAtomic(map, timingsPath);
    assert.deepStrictEqual(loadTimings(timingsPath), map);
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('printSlowestTimings: prints top N sorted descending, silent when empty', () => {
  const original = process.stdout.write;
  const lines = [];
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    printSlowestTimings({}, 15);
    assert.deepStrictEqual(lines, []);
    printSlowestTimings({
      'tests/slow.test.js': { durationMs: 500, finishedAt: 'x' },
      'tests/fast.test.js': { durationMs: 10, finishedAt: 'x' },
    }, 15);
    const joined = lines.join('');
    assert.match(joined, /slowest/);
    assert.ok(joined.indexOf('tests/slow.test.js') < joined.indexOf('tests/fast.test.js'));
  } finally {
    process.stdout.write = original;
  }
});

// Spawn-level: run 2 quick real files through the actual run-hermetic.js CLI and
// confirm an explicitly isolated timings artifact has a positive entry for both.
test('spawn: after running 2 quick files, .timings.json has both with positive durations', () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-timings-spawn-'));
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

    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'tests', 'run-hermetic.js'),
      fileA,
      fileB,
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      env: childEnv({ MEMDA_TEST_TIMING_PATH: timingsPath }),
      timeout: 60_000,
    });
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);

    const timings = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
    const relA = path.relative(ROOT, fileA);
    const relB = path.relative(ROOT, fileB);
    assert.ok(timings[relA], 'expected an entry for fileA');
    assert.ok(timings[relB], 'expected an entry for fileB');
    assert.ok(timings[relA].durationMs > 0);
    assert.ok(timings[relB].durationMs > 0);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
