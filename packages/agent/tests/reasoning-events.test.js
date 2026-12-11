'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createReasoningDelta,
  createReasoningStateEvent,
  normalizeReasoningState,
  reasoningAvailabilityForEffort,
} = require('@memda/shared/reasoning-events');
const { normalizeResponse } = require('../coding/provider-transform');
const { responseFromOpenAI } = require('../llm/tool-adapter');

test('reasoning state keeps availability and visibility independent', () => {
  assert.deepEqual(normalizeReasoningState({
    availability: 'enabled',
    visibility: 'raw',
    effort: 'high',
    source: 'provider',
    messageId: 'message-1',
    sectionId: 'section-1',
  }), {
    availability: 'enabled',
    visibility: 'raw',
    effort: 'high',
    source: 'provider',
    messageId: 'message-1',
    sectionId: 'section-1',
  });
  assert.equal(normalizeReasoningState({ visibility: 'invented' }).visibility, 'unknown');
  assert.equal(normalizeReasoningState({ visibility: 'invented' }).availability, 'unknown');
});

test('reasoning deltas require producer provenance and stable identities', () => {
  assert.deepEqual(createReasoningDelta({
    text: 'inspect the dependency graph',
    visibility: 'raw',
    messageId: 'message-1',
    sectionId: 'section-1',
  }), {
    type: 'reasoning_delta',
    text: 'inspect the dependency graph',
    visibility: 'raw',
    messageId: 'message-1',
    sectionId: 'section-1',
    data: {
      text: 'inspect the dependency graph',
      visibility: 'raw',
      messageId: 'message-1',
      sectionId: 'section-1',
    },
  });
  assert.throws(() => createReasoningDelta({ text: 'unknown provenance' }), /visibility/i);
});

test('reasoning boundaries validate evidence without inventing a summary', () => {
  const event = createReasoningStateEvent({
    availability: 'enabled',
    visibility: 'omitted',
    evidence: 'model_step_finished',
    effort: 'medium',
    source: 'provider',
    messageId: 'message-1',
  });
  assert.equal(event.type, 'reasoning_state');
  assert.equal(event.visibility, 'omitted');
  assert.equal(event.data.visibility, 'omitted');
  assert.equal(event.sectionId, null);
  assert.throws(() => createReasoningStateEvent({
    availability: 'enabled', visibility: 'omitted', evidence: 'tool_call',
  }), /evidence/i);
});

test('request effort proves only availability', () => {
  assert.equal(reasoningAvailabilityForEffort('off'), 'disabled');
  assert.equal(reasoningAvailabilityForEffort('medium'), 'enabled');
  assert.equal(reasoningAvailabilityForEffort(null), 'unknown');
});

test('OpenAI-compatible reasoning_content is classified as raw provider reasoning', () => {
  const response = responseFromOpenAI({
    choices: [{ message: { content: 'done', reasoning_content: 'provider chain' }, finish_reason: 'stop' }],
  });
  assert.equal(response.reasoningContent, 'provider chain');
  assert.equal(response.reasoningVisibility, 'raw');
});

test('response normalization preserves explicit summary and leaves legacy provenance unknown', () => {
  assert.equal(normalizeResponse({
    reasoningContent: 'provider-authored summary',
    reasoningVisibility: 'summary',
  }).reasoningVisibility, 'summary');
  assert.equal(normalizeResponse({ reasoningContent: 'legacy reasoning' }).reasoningVisibility, 'unknown');
});
