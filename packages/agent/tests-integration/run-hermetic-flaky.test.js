'use strict';

// (gate amendment, mirrors packages/ctm/tests-integration/run-test-suite-
// rerun.test.js): rerun-failed-files-once for packages/agent/tests/run-hermetic.js. Research
// pillar: codex's own .config/nextest.toml sets `retries=1` ("Retry once so one
// transient failure does not fail full-CI outright"). A file that fails then passes
// on retry is FLAKY -- recorded as evidence to the flake store and
// printed loudly, but it no longer fails the run. MEMDA_TEST_FILE_ATTEMPTS=1 restores
// the old strict single-attempt behavior.
//
// Guard-test discipline: pre-change (default attempts=1, FLAKY counted as failure, no
// ledger writer), the first test below fails outright -- the default run never
// retries, so the fixture's first-attempt failure is final and nothing ever writes
// the flake store.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'tests', 'run-hermetic.js');

function mkTmpDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-run-hermetic-flaky-')));
}

// Writes a fixture that fails the first time it runs and passes every time after, using a
// marker file on disk (outside the per-attempt fileDataDir the runner wipes between attempts)
// to count invocations.
function writeFlakyFixture(dir, markerFile) {
  const file = path.join(dir, 'flaky-fixture.test.js');
  const body = `
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const markerFile = ${JSON.stringify(markerFile)};
let count = 0;
try { count = Number(fs.readFileSync(markerFile, 'utf8')); } catch { /* first run */ }
count += 1;
fs.writeFileSync(markerFile, String(count));

test('fails first attempt, passes after', () => {
  assert.ok(count > 1, 'first attempt must fail; got invocation #' + count);
});
`;
  fs.writeFileSync(file, body);
  return file;
}

function writeAlwaysFailFixture(dir) {
  const file = path.join(dir, 'always-fail-fixture.test.js');
  fs.writeFileSync(file, `
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
test('always fails', () => { assert.fail('never passes'); });
`);
  return file;
}

// run-hermetic.js's fail-then-pass retry/FLAKY machinery only runs on the
// `tests.length >= 1` single-concurrency branch (`if (String(concurrency) === '1' &&
// tests.length >= 1)`). A single fixture already takes that path.
function writeAlwaysPassFixture(dir) {
  const file = path.join(dir, 'always-pass-fixture.test.js');
  fs.writeFileSync(file, `
'use strict';
const test = require('node:test');
test('always passes', () => {});
`);
  return file;
}

function runHermetic(files, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT; // see run-test-suite-args.test.js for why
  return spawnSync(process.execPath, [RUNNER, ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
}

test('(a) default (attempts=2): fail-then-pass file exits 0, FLAKY printed, one ledger line', () => {
  const dir = mkTmpDir();
  const marker = path.join(dir, 'invocations.txt');
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const fixture = writeFlakyFixture(dir, marker);
    const passFixture = writeAlwaysPassFixture(dir);
    const env = { ...process.env, MEMDA_TEST_FLAKY_LEDGER_PATH: ledger };
    delete env.MEMDA_TEST_FILE_ATTEMPTS;
    const r = runHermetic([fixture, passFixture], env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr + r.stdout, /FLAKY/, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), '2');
    const ledgerLines = fs.readFileSync(ledger, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(ledgerLines.length, 1, ledgerLines.join('\n'));
    const event = JSON.parse(ledgerLines[0]);
    assert.equal(event.test, 'fails first attempt, passes after');
    // The ledger record shape gained run_id + kind
    // (tools/flaky-ledger-lib.js#buildLedgerRecords) -- host is no longer written.
    assert.ok(event.ts && event.run_id && event.kind === 'flaky', JSON.stringify(event));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(b) fail-twice file: exit 1, no FLAKY, no ledger line', () => {
  const dir = mkTmpDir();
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const fixture = writeAlwaysFailFixture(dir);
    const passFixture = writeAlwaysPassFixture(dir);
    const env = { ...process.env, MEMDA_TEST_FLAKY_LEDGER_PATH: ledger };
    delete env.MEMDA_TEST_FILE_ATTEMPTS;
    const r = runHermetic([fixture, passFixture], env);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr + r.stdout, /FLAKY/, r.stdout + r.stderr);
    assert.equal(fs.existsSync(ledger), false, 'a genuine failure must never write a ledger line');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(c) MEMDA_TEST_FILE_ATTEMPTS=1: the file runs once and fails — no retry, no FLAKY, no ledger', () => {
  const dir = mkTmpDir();
  const marker = path.join(dir, 'invocations.txt');
  const ledger = path.join(dir, 'flaky-ledger.jsonl');
  try {
    const fixture = writeFlakyFixture(dir, marker);
    const passFixture = writeAlwaysPassFixture(dir);
    const r = runHermetic([fixture, passFixture], { MEMDA_TEST_FILE_ATTEMPTS: '1', MEMDA_TEST_FLAKY_LEDGER_PATH: ledger });
    assert.doesNotMatch(r.stdout + r.stderr, /FLAKY/, r.stdout + r.stderr);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), '1');
    assert.equal(fs.existsSync(ledger), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
