'use strict';

// Typed failureKind + failureDetail +
// hasAnswer symmetry on deriveCodingOutcome.
//
// Scope note: this file unit-tests deriveCodingOutcome directly with
// {success:false, exitCode:-1, failureKind:<k>, ...} result shapes — the same
// shape coding-orchestrator.js's stopForTurnError→turn-result build now
// produces (streamFailureKind -> result.failureKind). Exercising the
// orchestrator's own stopForTurnError/streaming path end-to-end would require
// spinning a provider stream; that seam is covered separately by
// coding-orchestrator.test.js. This file is the controller half of the
// propagation contract.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { deriveCodingOutcome } = require('../coding/coding-run-controller');
const { FAILURE_KINDS } = require('../coding/failure-kinds');

const CLASSIFIED_REASONS = [
  'internal_error',
  'retry_budget_exhausted',
  'response_validation_failed',
  'request_validation_failed',
  'remote_provider_invalid',
  'provider_deadline',
  'overflow_after_compaction',
  'overflow_compaction_failed',
  'cancellation',
  'fatal_config',
];

test('each classified failureKind survives deriveCodingOutcome as outcome.reason', () => {
  for (const kind of CLASSIFIED_REASONS) {
    assert.ok(FAILURE_KINDS.has(kind), `${kind} must be a member of the closed enum`);
    const outcome = deriveCodingOutcome({
      success: false,
      exitCode: -1,
      failureKind: kind,
      stderr: `boom: ${kind}`,
    });
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.success, false);
    assert.equal(outcome.reason, kind, `expected reason ${kind}, got ${outcome.reason}`);
  }
});

test('absent failureKind falls back to agent_runtime_failed', () => {
  const outcome = deriveCodingOutcome({ success: false, exitCode: -1, stderr: 'no kind here' });
  assert.equal(outcome.reason, 'agent_runtime_failed');
});

test('unknown/unrecognized failureKind falls back to agent_runtime_failed (never throws)', () => {
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'totally_made_up_kind',
    stderr: 'boom',
  });
  assert.equal(outcome.reason, 'agent_runtime_failed');
});

test('provider_deadline propagates through deriveCodingOutcome (regression guard)', () => {
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'provider_deadline',
    stderr: 'deadline exceeded',
  });
  assert.equal(outcome.reason, 'provider_deadline');
});

test('failed result with non-empty model text has hasAnswer:true, finalAnswerAuthor:harness has hasAnswer:false, empty has hasAnswer:false', () => {
  const withModelText = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    output: 'Here is what I found before the failure.',
  });
  assert.equal(withModelText.hasAnswer, true);

  const harnessAuthored = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    output: 'Memda finished without a usable answer.',
    finalAnswerAuthor: 'harness',
  });
  assert.equal(harnessAuthored.hasAnswer, false);

  const empty = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    output: '',
  });
  assert.equal(empty.hasAnswer, false);
});

test('hasAnswer is present on non-failed return paths too (success symmetry)', () => {
  const readOnly = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'The answer is 42.',
    changedFiles: [],
  });
  assert.equal(readOnly.status, 'read_only_answer');
  assert.equal(readOnly.hasAnswer, true);

  const withChanges = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Fixed it.',
    changedFiles: ['a.js'],
  });
  assert.equal(withChanges.status, 'completed_with_changes');
  assert.equal(withChanges.hasAnswer, true);
});

test('finalAnswerAuthor is forwarded on the failed branch', () => {
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    output: 'partial',
    finalAnswerAuthor: 'model',
  });
  assert.equal(outcome.finalAnswerAuthor, 'model');

  const withoutAuthor = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    output: 'partial',
  });
  assert.equal(withoutAuthor.finalAnswerAuthor, null);
});

test('failureDetail: >2048-byte input is truncated to <=2048 bytes, not dropped', () => {
  const bigAscii = 'x'.repeat(5000);
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    failureDetail: bigAscii,
  });
  assert.ok(outcome.failureDetail.length > 0, 'failureDetail must not be dropped');
  assert.ok(Buffer.byteLength(outcome.failureDetail, 'utf8') <= 2048);
  assert.equal(outcome.failureDetail, 'x'.repeat(2048));
});

test('failureDetail: multi-byte UTF-8 input truncates on a clean codepoint boundary', () => {
  // Each '€' is 3 bytes in UTF-8; 700 of them = 2100 bytes, past the 2048 cap,
  // so the cut lands mid-codepoint and must be trimmed back to a valid string.
  const multiByte = '€'.repeat(700);
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    failureDetail: multiByte,
  });
  assert.ok(Buffer.byteLength(outcome.failureDetail, 'utf8') <= 2048);
  // Must not contain the UTF-8 replacement character from a split codepoint.
  assert.ok(!outcome.failureDetail.includes('�'));
});

test('failureDetail falls back to stderr when result.failureDetail is absent', () => {
  const outcome = deriveCodingOutcome({
    success: false,
    exitCode: -1,
    failureKind: 'internal_error',
    stderr: 'raw stderr text',
  });
  assert.equal(outcome.failureDetail, 'raw stderr text');
});

test('security follow-up: redactFailureDetail scrubs credential shapes, keeps prose', () => {
  const { redactFailureDetail } = require('../coding/failure-kinds');
  const input = 'provider 401: x-api-key: sk-ant1234567890abcdefgh rejected; '
    + 'Authorization: Bearer abcdefghijklmnop.qrstuvwx retry later; '
    + 'slack xoxb-1234567890-abcdefghijk dead; plain text stays';
  const out = redactFailureDetail(input);
  assert.ok(!out.includes('sk-ant1234567890abcdefgh'), 'sk- key scrubbed');
  assert.ok(!/Bearer\s+abcdefghijklmnop/.test(out), 'bearer token scrubbed');
  assert.ok(!out.includes('xoxb-1234567890-abcdefghijk'), 'slack token scrubbed');
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(out.includes('plain text stays'));
  assert.ok(out.includes('retry later'));
  assert.equal(redactFailureDetail('no secrets here'), 'no secrets here');
});
