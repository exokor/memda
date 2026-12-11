'use strict';
// Infrastructure failure is never a test
// verdict. With the run root deleted mid-suite the launcher stops scheduling at
// once and returns an INCONCLUSIVE receipt with one infraFailure; no row is FAIL
// because of a spawn error. An infra failure whose root still exists reports that
// file INCONCLUSIVE (never rerun) while the other files keep running.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn: realSpawn } = require('node:child_process');

const { TestProcessLauncher, ChildProcessRegistry } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { validateTestResult } = require('../tools/test-result-schema');

const FILE_COUNT = 40;
const DELETE_AFTER = 5;
const CONCURRENCY = 2;

function makeFixtureRoot(prefix, { failing = [] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = path.join(base, 'root');
  const runRoot = path.join(base, 'run');
  fs.mkdirSync(root);
  fs.mkdirSync(runRoot);
  const files = [];
  for (let i = 0; i < FILE_COUNT; i += 1) {
    const name = `tiny-${String(i).padStart(2, '0')}.test.js`;
    fs.writeFileSync(path.join(root, name), failing.includes(i)
      ? `require('node:test')('real failure ${i}', () => { throw new Error('genuine failure'); });\n`
      : `require('node:test')('ok ${i}', () => {});\n`);
    files.push({ file: path.join(root, name), resources: ['pure'] });
  }
  return { base, root, runRoot, files };
}

function makeLauncher(runRoot, extra = {}) {
  return new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: CONCURRENCY }),
    registry: new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') }),
    // The starved decision is not under test; keep it off the real host.
    sampleIdleCoresImpl: async () => 8,
    loadavgImpl: () => [0, 0, 0],
    ...extra,
  });
}

function suiteOptions({ root, runRoot, files }) {
  return {
    project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development', files,
    baseEnv: { PATH: process.env.PATH },
    tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
  };
}

test('the run root deleted after file 5 -> INCONCLUSIVE, one infraFailure, zero FAIL rows, scheduling stops at once', async () => {
  const fixture = makeFixtureRoot('launcher-infra-abort-');
  let completed = 0;
  let spawnCount = 0;
  let spawnsIntoMissingRoot = 0;
  const launcher = makeLauncher(fixture.runRoot, {
    spawnImpl: (command, args, options) => {
      spawnCount += 1;
      if (!fs.existsSync(options.cwd)) spawnsIntoMissingRoot += 1;
      return realSpawn(command, args, options);
    },
    onFileComplete() {
      completed += 1;
      if (completed === DELETE_AFTER) fs.rmSync(fixture.root, { recursive: true, force: true });
    },
  });
  try {
    const result = await launcher.runSuite(suiteOptions(fixture));

    assert.equal(result.verdict, 'INCONCLUSIVE');
    assert.equal(validateTestResult(result).ok, true, JSON.stringify(validateTestResult(result).errors));
    assert.ok(result.infraFailure, 'the receipt carries one infraFailure');
    assert.equal(result.infraFailure.path, fixture.root, 'it names the missing path');
    assert.match(result.infraFailure.code, /^[A-Z_]+$/, 'and the spawn error code');
    assert.ok(result.infraFailure.file && result.infraFailure.at);
    assert.equal(result.tests.filter((row) => row.verdict === 'FAIL').length, 0, 'no row is FAIL because of a spawn error');
    assert.equal(result.tests.filter((row) => row.attempts.some((a) => a.cause === 'infra' && !a.cancelled)).length, 0, 'infra rows were dropped, not reported as results');
    assert.ok(result.neverStarted.length >= FILE_COUNT - DELETE_AFTER - 2 * CONCURRENCY, `neverStarted names the unscheduled files (${result.neverStarted.length})`);
    assert.ok(spawnsIntoMissingRoot >= 1 && spawnsIntoMissingRoot <= CONCURRENCY, `only files already in flight spawned into the missing root (${spawnsIntoMissingRoot})`);
    assert.ok(result.tests.filter((row) => row.attempts.some((a) => a.spawnErrorCode)).length <= CONCURRENCY);
    assert.ok(result.tests.length >= DELETE_AFTER && result.tests.length < FILE_COUNT);
    assert.ok(spawnCount < FILE_COUNT, `scheduling stopped: ${spawnCount} of ${FILE_COUNT} files were spawned`);
  } finally {
    fs.rmSync(fixture.base, { recursive: true, force: true });
  }
});

// A failed spawn is modelled on Node's own contract, not on "an error is enough"
// (v25 lib/internal/child_process.js `onexit`: a negative exitCode is assigned,
// the negative code is reported as `error`, and the stdio flush/close path then
// emits ONE `close` carrying that same exitCode). A child that never got an OS
// process therefore still reports `error` AND `close`; the launcher joins on the
// real `close` alone (tools/test-process-launcher.js's nativeClose fence), so a mock
// that emits only `error` never releases the attempt and does not model Node.
function makeSpawnErrorChild(code) {
  const child = new EventEmitter();
  // No OS process was ever created: no pid, and the terminal facts stay native.
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  process.nextTick(() => {
    child.exitCode = -os.constants.errno[code];
    const error = new Error(`spawn ${code}`);
    error.code = code;
    child.emit('error', error);
    process.nextTick(() => child.emit('close', child.exitCode, null));
  });
  return child;
}

test('a spawn error with the root present records spawnErrorCode and rootExists, is not rerun, and keeps the other files running', async () => {
  const fixture = makeFixtureRoot('launcher-infra-present-');
  const poisoned = fixture.files[3].file;
  const spawnedFiles = [];
  // Lifecycle witness: record this fake child's own emissions, in order, so
  // the fixture is proved to follow Node's failed-spawn contract (one `error`,
  // then exactly one `close`) instead of merely avoiding a hanging join. The
  // listeners are attached BEFORE the mocked spawnImpl returns, i.e. before the
  // launcher installs its own error/close fence.
  const poisonedEvents = [];
  let poisonedCloseCode;
  const launcher = makeLauncher(fixture.runRoot, {
    spawnImpl: (command, args, options) => {
      const target = args[args.length - 1];
      spawnedFiles.push(target);
      if (target !== poisoned) return realSpawn(command, args, options);
      const child = makeSpawnErrorChild('EACCES');
      child.on('error', () => poisonedEvents.push('error'));
      child.on('close', (code) => { poisonedEvents.push('close'); poisonedCloseCode = code; });
      return child;
    },
  });
  try {
    const result = await launcher.runSuite(suiteOptions(fixture));

    assert.equal(result.verdict, 'INCONCLUSIVE');
    assert.equal(result.infraFailure, undefined, 'the root exists, so this is not a stop-everything abort');
    const row = result.tests.find((r) => r.file === 'tiny-03.test.js');
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.attempts.length, 1, 'an infra attempt is never rerun');
    assert.equal(row.attempts[0].cause, 'infra');
    assert.equal(row.attempts[0].spawnErrorCode, 'EACCES');
    assert.equal(row.attempts[0].rootExists, true);
    assert.deepEqual(poisonedEvents, ['error', 'close'], 'the fake child reports one error, then one close');
    assert.equal(poisonedCloseCode, -os.constants.errno.EACCES, 'close carries the native negative errno exit code');
    assert.equal(row.attempts[0].exitCode, poisonedCloseCode, 'the joined close code is the code the launcher records');
    assert.equal(spawnedFiles.filter((f) => f === poisoned).length, 1);
    assert.equal(result.tests.length, FILE_COUNT, 'every other file still ran');
    assert.equal(result.tests.filter((r) => r.verdict === 'PASS').length, FILE_COUNT - 1);
    assert.equal(result.tests.filter((r) => r.verdict === 'FAIL').length, 0);
  } finally {
    fs.rmSync(fixture.base, { recursive: true, force: true });
  }
});

test('a real FAIL completed before the root vanished keeps the receipt FAIL, with infraFailure still present', async () => {
  const fixture = makeFixtureRoot('launcher-infra-abort-fail-', { failing: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
  let completed = 0;
  const launcher = makeLauncher(fixture.runRoot, {
    onFileComplete() {
      completed += 1;
      if (completed === DELETE_AFTER) fs.rmSync(fixture.root, { recursive: true, force: true });
    },
  });
  try {
    const result = await launcher.runSuite(suiteOptions(fixture));

    assert.ok(result.tests.some((row) => row.verdict === 'FAIL'), 'a genuine failing file completed before the abort');
    assert.equal(result.verdict, 'FAIL');
    assert.ok(result.infraFailure, 'the infra evidence is still on the receipt');
    assert.equal(validateTestResult(result).ok, true);
  } finally {
    fs.rmSync(fixture.base, { recursive: true, force: true });
  }
});
