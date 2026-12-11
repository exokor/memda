'use strict';

// A failing lint command must not
// prevent the test command from running. Exercises the wrapper's LOGIC with stubbed
// commands -- this must never actually invoke the repo's real lint chain.
//
// Lint and tests now run CONCURRENTLY
// (Promise.all over two spawn()s), so runLintThenTests is async -- every call below
// is awaited.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runLintThenTests } = require('../../../tools/lint-then-test');
const { HostSlotBroker } = require('../../../tools/test-slot-broker');

const NODE = process.execPath;

// The private broker's beyond-floor admission must not depend on the host's
// instantaneous CPU-idle sample. Each cpus() read advances an all-idle tick,
// matching the deterministic helper used by tests/test-slot-broker.test.js.
function alwaysIdleCpus() {
  let idle = 0;
  return () => {
    idle += 1000;
    return [{ times: { user: 0, nice: 0, sys: 0, idle, irq: 0 } }];
  };
}

function privateBroker(t, capacity = 4) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runner-lint-decouple-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new HostSlotBroker({
    dir: path.join(root, 'slots'), capacity,
    cpus: alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: process.pid, ppid: process.ppid, worktree: root, phase: 'runner-lint-decouple' },
  });
}

function stub(exitCode, stdoutMarker) {
  return [NODE, '-e', `process.stdout.write(${JSON.stringify(stdoutMarker)}); process.exitCode = ${exitCode};`];
}

test('a failing lint command does not prevent the test command from running', async (t) => {
  const result = await runLintThenTests({
    lintCommand: stub(1, 'LINT_RAN\n'),
    testCommand: stub(0, 'TESTS_RAN\n'),
    stdio: 'pipe',
    broker: privateBroker(t),
  });
  assert.strictEqual(result.lintFailed, true);
  assert.strictEqual(result.testsFailed, false);
  assert.strictEqual(result.exitCode, 1, 'overall must still be red when lint is red');
});

test('both failures are reported: exitCode is nonzero when both lint and tests fail', async (t) => {
  const result = await runLintThenTests({
    lintCommand: stub(1, ''),
    testCommand: stub(1, ''),
    stdio: 'pipe',
    broker: privateBroker(t),
  });
  assert.strictEqual(result.lintFailed, true);
  assert.strictEqual(result.testsFailed, true);
  assert.strictEqual(result.exitCode, 1);
});

test('green lint and green tests: exitCode is 0', async (t) => {
  const result = await runLintThenTests({
    lintCommand: stub(0, ''),
    testCommand: stub(0, ''),
    stdio: 'pipe',
    broker: privateBroker(t),
  });
  assert.strictEqual(result.lintFailed, false);
  assert.strictEqual(result.testsFailed, false);
  assert.strictEqual(result.exitCode, 0);
});

test('the test command actually executes (not skipped) even when lint is red', async (t) => {
  const fs = require('node:fs');
  const tmpMarker = path.join(require('node:os').tmpdir(), `ctm-test-and-lint-marker-${process.pid}-${Date.now()}.txt`);
  try {
    await runLintThenTests({
      lintCommand: stub(1, ''),
      testCommand: [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(tmpMarker)}, 'ran')`],
      stdio: 'pipe',
      broker: privateBroker(t),
    });
    assert.strictEqual(fs.readFileSync(tmpMarker, 'utf8'), 'ran');
  } finally {
    fs.rmSync(tmpMarker, { force: true });
  }
});

test('runLintThenTests validates its arguments', async () => {
  await assert.rejects(runLintThenTests({ testCommand: [NODE] }), /lintCommand/);
  await assert.rejects(runLintThenTests({ lintCommand: [NODE] }), /testCommand/);
});

// Mechanism proof (no wall-clock): the lint child POLLS for the test child's
// marker and only exits once it has seen it. If the two ran sequentially (lint
// first), the marker could never appear during lint's lifetime and lint would exit
// with 'timeout' instead of 'saw-test'. The private broker above controls CPU
// admission; the 400-poll deadline remains an 8s ceiling for marker readiness.
test('both children run concurrently even when lint fails after seeing the test child', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const stamp = `${process.pid}-${Date.now()}`;
  const lintMarker = path.join(os.tmpdir(), `ctm-concurrent-lint-marker-${stamp}.txt`);
  const testMarker = path.join(os.tmpdir(), `ctm-concurrent-test-marker-${stamp}.txt`);
  const MAX_POLLS = 400; // x 20ms = 8s ceiling before lint gives up and reports 'timeout'
  try {
    const result = await runLintThenTests({
      lintCommand: [NODE, '-e', `
        const fs = require('node:fs'); let polls = 0;
        const tick = () => {
          if (fs.existsSync(${JSON.stringify(testMarker)})) { fs.writeFileSync(${JSON.stringify(lintMarker)}, 'saw-test'); process.exitCode = 1; return; }
          if (++polls >= ${MAX_POLLS}) { fs.writeFileSync(${JSON.stringify(lintMarker)}, 'timeout'); process.exitCode = 1; return; }
          setTimeout(tick, 20);
        };
        tick();`],
      testCommand: [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(testMarker)}, 'ran');`],
      stdio: 'pipe',
      broker: privateBroker(t),
    });
    assert.strictEqual(result.lintFailed, true);
    assert.strictEqual(result.testsFailed, false);
    assert.ok(fs.existsSync(testMarker), 'test command must have run even though lint is slow and fails');
    assert.strictEqual(fs.readFileSync(lintMarker, 'utf8'), 'saw-test', 'lint child must observe the test child running concurrently (sequential execution would report timeout)');
  } finally {
    fs.rmSync(lintMarker, { force: true });
    fs.rmSync(testMarker, { force: true });
  }
});
