'use strict';
// Every failed attempt has exactly one cause,
// first match wins: infra, starved, exit-hang, timeout, assertion. attemptCause()
// and isStarved() are pure, so the whole table runs without a child process.
const test = require('node:test');
const assert = require('node:assert/strict');

const { attemptCause, isStarved } = require('../tools/test-process-launcher');

const FAILED = { verdict: 'FAIL', exitCode: 1, terminalSummaryComplete: true, timedOut: false, postTestStall: false };

test('a passing attempt has no cause', () => {
  assert.equal(attemptCause({ verdict: 'PASS', exitCode: 0 }), null);
  assert.equal(attemptCause({ verdict: 'SKIPPED', exitCode: 0 }), null);
  assert.equal(attemptCause({ verdict: 'QUARANTINED', exitCode: 0 }), null);
});

test('infra is ONLY a spawn error or a missing run root', () => {
  assert.equal(attemptCause({ ...FAILED, spawnErrorCode: 'ENOENT', rootExists: true }), 'infra');
  assert.equal(attemptCause({ ...FAILED, spawnErrorCode: 'UNKNOWN' }), 'infra');
  assert.equal(attemptCause({ ...FAILED, rootExists: false }), 'infra');
});

test('a signal kill or an output flood is a test-side failure, never infra', () => {
  assert.equal(attemptCause({ ...FAILED, exitCode: null, terminalSummaryComplete: false, signal: 'SIGKILL', rootExists: true }), 'assertion');
  assert.equal(attemptCause({ ...FAILED, outputTruncated: true, rootExists: true }), 'assertion');
});

test('infra wins over every later row, even a starved or timed-out attempt', () => {
  assert.equal(attemptCause({ ...FAILED, spawnErrorCode: 'ENOENT', starved: true, timedOut: true }), 'infra');
  assert.equal(attemptCause({ ...FAILED, rootExists: false, exitHang: true }), 'infra');
});

test('starved, exit-hang, timeout and assertion each come out for their own attempt', () => {
  assert.equal(attemptCause({ ...FAILED, exitCode: null, terminalSummaryComplete: false, timedOut: true, starved: true }), 'starved');
  assert.equal(attemptCause({ ...FAILED, exitCode: null, terminalSummaryComplete: false, postTestStall: true, exitHang: true }), 'exit-hang');
  assert.equal(attemptCause({ ...FAILED, exitCode: null, terminalSummaryComplete: false, timedOut: true }), 'timeout');
  assert.equal(attemptCause({ ...FAILED, exitCode: null, terminalSummaryComplete: false, postTestStall: true }), 'timeout');
  assert.equal(attemptCause({ ...FAILED, exitCode: 1 }), 'assertion');
});

test('exit-hang is never masked by starved (an idle leaked handle always has ~0 CPU)', () => {
  assert.equal(attemptCause({ ...FAILED, exitCode: null, postTestStall: true, exitHang: true, starved: true }), 'exit-hang');
});

test('CPU share 0.03 with load1 130 and 6 idle cores is starved', () => {
  const evidence = {
    killedAtCeiling: true,
    cpuSecondsInBudget: 0.03 * 60,
    killBudgetMs: 60_000,
    idleCoresAtKill: 6,
    loadavg1AtKill: 130,
    availableParallelism: 10,
  };
  assert.equal(isStarved(evidence), true);
  assert.equal(attemptCause({ ...FAILED, exitCode: null, terminalSummaryComplete: false, timedOut: true, starved: isStarved(evidence) }), 'starved');
});

test('isStarved needs a busy host: load below the core count AND idle cores present is a hang, not starvation', () => {
  const quiet = {
    killedAtCeiling: true, cpuSecondsInBudget: 1.8, killBudgetMs: 60_000, idleCoresAtKill: 6, loadavg1AtKill: 2, availableParallelism: 10,
  };
  assert.equal(isStarved(quiet), false);
  assert.equal(isStarved({ ...quiet, idleCoresAtKill: 1 }), true, 'fewer than 2 idle cores is still busy');
  assert.equal(isStarved({ ...quiet, loadavg1AtKill: 10 }), true, 'load1 at the core count is busy');
});

test('isStarved needs a ceiling kill, a sampled CPU reading, and CPU under the share', () => {
  const busy = {
    killedAtCeiling: true, cpuSecondsInBudget: 1.8, killBudgetMs: 60_000, idleCoresAtKill: 0, loadavg1AtKill: 130, availableParallelism: 10,
  };
  assert.equal(isStarved(busy), true);
  assert.equal(isStarved({ ...busy, killedAtCeiling: false }), false);
  assert.equal(isStarved({ ...busy, cpuSecondsInBudget: -1 }), false, '-1 is "never sampled", not zero CPU');
  assert.equal(isStarved({ ...busy, idleCoresAtKill: -1 }), false);
  assert.equal(isStarved({ ...busy, cpuSecondsInBudget: 30 }), false, 'a child that used half its budget was not starved');
  assert.equal(isStarved({ ...busy, killBudgetMs: 0 }), false);
});
