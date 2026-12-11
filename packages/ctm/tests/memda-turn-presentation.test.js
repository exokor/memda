'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createWaitingForModelEvent,
  createRoutingTurnStateEvent,
} = require('../lib/memda-turn-presentation');

test('describes model startup as transport state rather than model cognition', () => {
  assert.deepEqual(createWaitingForModelEvent({ reasoningEffort: 'medium' }), {
    type: 'turn_state',
    state: 'waiting_for_model',
    phase: 'started',
    audience: 'secondary',
    persistence: 'ephemeral',
    label: 'Waiting for the first model event',
    reasoning: {
      availability: 'enabled',
      visibility: 'unknown',
      effort: 'medium',
      source: 'request_policy',
      messageId: null,
      sectionId: null,
    },
  });
});

test('classifies explicit off without inferring visibility from effort configurability', () => {
  assert.equal(createWaitingForModelEvent({ reasoningEffort: 'off' }).reasoning.availability, 'disabled');
  assert.equal(createWaitingForModelEvent({ reasoningEffort: 'off' }).reasoning.visibility, 'unknown');
  assert.equal(createWaitingForModelEvent({ reasoningSupported: false }).reasoning.availability, 'unsupported');
});

test('routing startup truthfully identifies route selection', () => {
  assert.deepEqual(createRoutingTurnStateEvent(), {
    type: 'turn_state',
    state: 'selecting_route',
    phase: 'started',
    audience: 'secondary',
    persistence: 'ephemeral',
    label: 'Selecting a model route',
    reasoning: {
      availability: 'unsupported',
      visibility: 'unknown',
      effort: null,
      source: 'request_policy',
      messageId: null,
      sectionId: null,
    },
  });
});
