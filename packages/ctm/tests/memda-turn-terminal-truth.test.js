'use strict';

// Failure-truth fields — reason
// (failureKind), failureDetail, finalAnswerAuthor, hasAnswer — must survive
// buildMemdaSuccessTerminalData -> resolveTurnTerminalWrite/normalizeTurnTerminalData
// to the durable turn_terminal part, and the message-selection priority order
// must prefer completion.failureDetail over the generic hasAnswer-gated
// fallback strings.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  needsYouForTerminalStatus,
  resolveTurnTerminalWrite,
  buildMemdaSuccessTerminalData,
} = require('../lib/memda-turn-terminal');

function durablePartFor(result) {
  const terminalData = buildMemdaSuccessTerminalData(result);
  const decision = resolveTurnTerminalWrite({ lastWrittenTurnId: '', turnId: 'turn-1', data: terminalData });
  return decision.part;
}

test('failure truth (reason/failureDetail/hasAnswer/finalAnswerAuthor) survives to the durable part', () => {
  const result = {
    completion: {
      status: 'failed',
      reason: 'provider_deadline',
      failureDetail: 'X-marker',
      hasAnswer: false,
      finalAnswerAuthor: 'model',
    },
  };
  const part = durablePartFor(result);
  assert.equal(part.status, 'failed');
  assert.equal(part.reason, 'provider_deadline');
  assert.ok(part.message.includes('X-marker'), `expected message to contain 'X-marker', got: ${part.message}`);
  assert.equal(part.failureDetail, 'X-marker');
  assert.equal(part.hasAnswer, false);
  assert.equal(part.finalAnswerAuthor, 'model');
});

test('an oversized failureDetail is truncated to <=2048 chars at the durable boundary, not dropped', () => {
  const bigDetail = 'y'.repeat(3000);
  const result = {
    completion: {
      status: 'failed',
      reason: 'internal_error',
      failureDetail: bigDetail,
      hasAnswer: false,
      finalAnswerAuthor: null,
    },
  };
  const part = durablePartFor(result);
  assert.ok(part.failureDetail.length > 0, 'failureDetail must not be dropped');
  assert.ok(part.failureDetail.length <= 2048, `expected <=2048 chars, got ${part.failureDetail.length}`);
});

test('needsYouForTerminalStatus("failed") is still true', () => {
  assert.equal(needsYouForTerminalStatus('failed'), true);
});

test('hasAnswer:true on a failed completion selects the "answered, but did not finish" message when there is no failureDetail', () => {
  const result = {
    completion: {
      status: 'failed',
      reason: 'agent_finished_without_answer',
      failureDetail: '',
      hasAnswer: true,
      finalAnswerAuthor: 'model',
    },
  };
  const part = durablePartFor(result);
  assert.equal(part.message, 'Memda answered, but did not finish the goal. Its answer is above; the goal is still open.');
  assert.equal(part.hasAnswer, true);
});

test('hasAnswer:false on a failed completion with no failureDetail falls back to the generic "no usable answer" message', () => {
  const result = {
    completion: {
      status: 'failed',
      reason: 'agent_runtime_failed',
      failureDetail: '',
      hasAnswer: false,
      finalAnswerAuthor: null,
    },
  };
  const part = durablePartFor(result);
  assert.equal(part.message, 'Memda finished without a usable answer.');
});

test('nominally successful completion without an answer fails closed', () => {
  const part = durablePartFor({
    completion: {
      status: 'completed_with_changes',
      success: true,
      reason: 'changed_unverified',
      changedFiles: ['site/index.html'],
      hasAnswer: false,
      finalAnswerAuthor: null,
    },
    runOutcome: 'delivered_unverified',
  });

  assert.equal(part.status, 'failed');
  assert.equal(part.reason, 'agent_finished_without_answer');
  assert.equal(part.hasAnswer, false);
  assert.equal(part.message, 'Memda finished without a usable answer.');
});

test('message priority: providerError.userMessage still wins over failureDetail', () => {
  const result = {
    completion: {
      status: 'failed',
      reason: 'remote_provider_invalid',
      failureDetail: 'a raw internal detail nobody should see',
      hasAnswer: false,
      finalAnswerAuthor: null,
      providerError: { userMessage: 'The provider rejected this request.' },
    },
  };
  const part = durablePartFor(result);
  assert.equal(part.message, 'The provider rejected this request.');
  // The detail is still persisted even though it lost the message contest.
  assert.equal(part.failureDetail, 'a raw internal detail nobody should see');
});

test('finalAnswerAuthor is normalized to null for unrecognized values', () => {
  const result = {
    completion: {
      status: 'failed',
      reason: 'internal_error',
      failureDetail: 'detail',
      hasAnswer: false,
      finalAnswerAuthor: 'something-unexpected',
    },
  };
  const part = durablePartFor(result);
  assert.equal(part.finalAnswerAuthor, null);
});
