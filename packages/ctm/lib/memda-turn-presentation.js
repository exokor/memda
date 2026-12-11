'use strict';

const {
  normalizeReasoningState,
  reasoningAvailabilityForEffort,
} = require('@memda/shared/reasoning-events');

function createWaitingForModelEvent(options = {}) {
  const effort = options.reasoningEffort || null;
  // Request policy proves availability only. Provider visibility starts unknown
  // and can be refined only by typed provider/model-step events.
  const reasoning = normalizeReasoningState({
    availability: reasoningAvailabilityForEffort(effort, { supported: options.reasoningSupported }),
    visibility: 'unknown',
    effort,
    source: 'request_policy',
  });
  return {
    type: 'turn_state',
    state: 'waiting_for_model',
    phase: 'started',
    audience: 'secondary',
    persistence: 'ephemeral',
    label: 'Waiting for the first model event',
    reasoning,
  };
}

function createRoutingTurnStateEvent() {
  return {
    type: 'turn_state',
    state: 'selecting_route',
    phase: 'started',
    audience: 'secondary',
    persistence: 'ephemeral',
    label: 'Selecting a model route',
    reasoning: normalizeReasoningState({
      availability: 'unsupported',
      visibility: 'unknown',
      effort: null,
      source: 'request_policy',
    }),
  };
}

module.exports = { createWaitingForModelEvent, createRoutingTurnStateEvent };
