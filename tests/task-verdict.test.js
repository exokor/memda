'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { computeTaskVerdict } = require('../tools/task-verdict');

test('a diagnostic rerun can prove flakiness but can never rewrite it to PASS', () => {
  const result = computeTaskVerdict({
    mode: 'development',
    attempts: [{ verdict: 'FAIL' }, { verdict: 'PASS' }],
  });
  assert.equal(result.verdict, 'FLAKY');
  assert.equal(result.exitCode, 0);
  assert.match(result.reasons.join(' '), /failed before passing/i);
});

test('release mode rejects retries, quarantine acceptance, and unexpected skips', () => {
  assert.equal(computeTaskVerdict({
    mode: 'release', attempts: [{ verdict: 'FAIL' }, { verdict: 'PASS' }],
  }).verdict, 'FAIL');
  assert.equal(computeTaskVerdict({
    mode: 'release', attempts: [{ verdict: 'PASS' }], quarantined: [{ test: 'known-red' }],
  }).verdict, 'FAIL');
  assert.equal(computeTaskVerdict({
    mode: 'release', attempts: [{ verdict: 'PASS' }], skips: [{ id: 'unexpected' }], expectedSkips: [],
  }).verdict, 'FAIL');
  assert.equal(computeTaskVerdict({
    mode: 'release', attempts: [{ verdict: 'PASS' }], skips: [{ id: 'platform-pg' }], expectedSkips: ['platform-pg'],
  }).verdict, 'PASS');
});

test('development quarantine remains visible and non-passing', () => {
  const result = computeTaskVerdict({
    mode: 'development', attempts: [{ verdict: 'QUARANTINED' }], quarantined: [{ test: 'known-red' }],
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.exitCode, 0);
});

test('a terminal failure and zero attempts both fail closed', () => {
  assert.equal(computeTaskVerdict({ mode: 'development', attempts: [{ verdict: 'FAIL' }] }).verdict, 'FAIL');
  assert.equal(computeTaskVerdict({ mode: 'development', attempts: [] }).verdict, 'FAIL');
});
