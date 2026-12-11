'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createSamplingResult,
  createSamplingResultFromLegacy,
} = require('../runtime/sampling-result');

test('SamplingResult requires explicit follow-up and closed response item kinds', () => {
  assert.throws(() => createSamplingResult({
    stepId: 'step-1',
    responseItems: [],
    providerFacts: {},
    usage: {},
  }), /needsFollowUp is required/);
  assert.throws(() => createSamplingResult({
    responseItems: [],
    providerFacts: {},
    usage: {},
    needsFollowUp: { value: false, reason: 'terminal', budgetSnapshot: { revision: 1 } },
  }), /stepId is required/);
  assert.throws(() => createSamplingResult({
    stepId: 'step-1',
    responseItems: [{ kind: 'mystery' }],
    providerFacts: {},
    usage: {},
    needsFollowUp: { value: false, reason: 'terminal', budgetSnapshot: { revision: 1 } },
  }), /unknown SamplingResult response item kind: mystery/);
});

test('legacy turn normalization makes tool-result continuation explicit', () => {
  const result = createSamplingResultFromLegacy({
    messageId: 'assistant-1',
    text: 'Working.',
    reasoning: 'Need a file.',
    toolCalls: [{ id: 'call-1', name: 'read_file', input: { file_path: 'README.md' } }],
    toolResults: [{ toolCallId: 'call-1', result: { ok: true } }],
    usage: { input: 10, output: 4 },
    provider: 'fake',
    model: 'fake-1',
    stopReason: 'tool_use',
    status: 'finished',
    next: 'continue',
  }, {
    stepId: 'step-1',
    budgetSnapshot: { revision: 2, turnsRemaining: 1 },
  });
  assert.equal(result.needsFollowUp.value, true);
  assert.equal(result.needsFollowUp.reason, 'tool_results');
  assert.deepEqual(result.responseItems.map((item) => item.kind), [
    'reasoning', 'text', 'tool_request', 'status',
  ]);
  assert.equal(Object.isFrozen(result.responseItems), true);
});
