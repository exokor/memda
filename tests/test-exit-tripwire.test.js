'use strict';

// Unit coverage for tools/test-exit-tripwire.js -- the
// instrumentation preload that must leave EXACTLY one line naming the process,
// its exit code and any uncaught exception when a `node --test` parent or one of
// its `*.test.js` file children exits non-zero, and must stay completely silent
// everywhere else (a test's own `node` grandchildren inherit NODE_OPTIONS and
// often assert their stderr exactly).
//
// Every case spawns a real node process: the role decision is made from
// process.execArgv / NODE_TEST_CONTEXT / process.argv[1], none of which can be
// faked in-process without also faking the thing under test.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..');
const TRIPWIRE_PATH = path.join(REPO_ROOT, 'tools', 'test-exit-tripwire.js');

// A clean child env: NODE_OPTIONS carries only the tripwire, and the runner's own
// NODE_TEST_CONTEXT marker is REMOVED so a spawned `node --test` is a real parent
// rather than a recursive invocation Node would skip.
function tripwireEnv() {
  const env = { ...process.env, NODE_OPTIONS: `--require=${TRIPWIRE_PATH}` };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// The same clean child env WITHOUT the tripwire, so a fixture can be compared
// against its own uninstrumented behaviour. NODE_TEST_CONTEXT is deleted for the
// same reason as above (an inherited marker makes Node skip the nested run).
function plainEnv() {
  const env = { ...process.env, NODE_OPTIONS: '' };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runNode(args, { env = tripwireEnv(), cwd } = {}) {
  const result = spawnSync(process.execPath, args, {
    env, cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    combined: `${result.stdout || ''}${result.stderr || ''}`,
  };
}

function writeFixture(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

function tripwireLines(combined) {
  return combined.split('\n').filter((line) => line.includes('[exit-tripwire]'));
}

test('tripwire: a top-level process.exit(3) in a test file names the file child exactly once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-tripwire-exit3-'));
  try {
    const file = writeFixture(dir, 'exit3.test.js', 'process.exit(3);\n');
    const run = runNode(['--test', file]);
    assert.notEqual(run.status, 0, 'a top-level process.exit(3) is still a non-zero exit');
    const exit3 = run.combined.split('\n').filter((line) => line.includes('[exit-tripwire] exit code=3'));
    assert.equal(exit3.length, 1, `exactly one exit code=3 line, got: ${JSON.stringify(exit3)}`);
    assert.match(exit3[0], /role=test-file/);
    assert.match(exit3[0], /pid=\d+ ppid=\d+/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tripwire: a top-level throw is reported and Node\'s own crash behaviour is unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-tripwire-throw-'));
  try {
    const source = "throw new Error('tripwire-fixture-boom');\n";
    const file = writeFixture(dir, 'throws.test.js', source);
    const withTripwire = runNode(['--test', file]);
    // The SAME fixture without the preload: Node's own status and stack must be
    // identical, proving uncaughtExceptionMonitor observes and never replaces the
    // real crash.
    const withoutTripwire = runNode(['--test', file], { env: plainEnv() });

    assert.match(withTripwire.combined, /\[exit-tripwire\] uncaught origin=uncaughtException/);
    assert.match(withTripwire.combined, /tripwire-fixture-boom/);
    assert.match(withTripwire.combined, /role=test-file/);
    // Node's native render of the throw is still printed verbatim (the TAP
    // reporter forwards the crashed child's diagnostic on the runner's stdout).
    assert.match(withTripwire.combined, /throw new Error\('tripwire-fixture-boom'\)/);
    assert.match(withTripwire.combined, /Error: tripwire-fixture-boom/);
    assert.notEqual(withTripwire.status, 0, 'the original non-zero exit survives the monitor');
    assert.equal(
      withTripwire.status, withoutTripwire.status,
      'the tripwire must not change the exit code Node chooses for the same throw',
    );
    assert.match(withoutTripwire.combined, /Error: tripwire-fixture-boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tripwire: a clean passing test file prints no tripwire text and exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-tripwire-clean-'));
  try {
    const file = writeFixture(dir, 'clean.test.js', "require('node:test')('passes', () => {});\n");
    const run = runNode(['--test', file]);
    assert.equal(run.status, 0, run.combined);
    assert.equal(tripwireLines(run.combined).length, 0, `no tripwire text on a clean run: ${JSON.stringify(tripwireLines(run.combined))}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tripwire: a plain node -e grandchild is silent even though it inherits NODE_OPTIONS', () => {
  const run = runNode(['-e', 'process.exit(2)']);
  assert.equal(run.status, 2);
  assert.equal(run.stderr, '', 'a role-less process must not write anything');
  assert.equal(tripwireLines(run.combined).length, 0);
});

test('tripwire: NODE_TEST_CONTEXT alone is not enough -- argv[1] must be a test file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-tripwire-nonfile-'));
  try {
    // A test's own grandchild: Node's file-child marker is present (the scenario
    // the role guard exists for), but argv[1] is not a *.test.js file.
    const file = writeFixture(dir, 'plain.js', 'process.exit(2);\n');
    const run = runNode([file], { env: { ...tripwireEnv(), NODE_TEST_CONTEXT: 'child-v8' } });
    assert.equal(run.status, 2);
    assert.equal(run.stderr, '', 'a non-test file child must stay silent');
    assert.equal(tripwireLines(run.combined).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tripwire: the node --test parent reports its own non-zero exit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-tripwire-parent-'));
  try {
    const file = writeFixture(dir, 'failing.test.js', "require('node:test')('fails', () => { throw new Error('nope'); });\n");
    const run = runNode(['--test', file]);
    assert.notEqual(run.status, 0);
    const parentLines = run.combined.split('\n').filter((line) => line.includes('[exit-tripwire]') && line.includes('role=node-test-parent'));
    assert.equal(parentLines.length, 1, `exactly one parent line, got: ${JSON.stringify(parentLines)}`);
    assert.match(parentLines[0], /\[exit-tripwire\] exit code=1\b/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
