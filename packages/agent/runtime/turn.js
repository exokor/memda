'use strict';

const crypto = require('node:crypto');

const TURN_PHASES = Object.freeze(['created', 'model-calling', 'tool-dispatch', 'reviewing', 'persisting', 'completed', 'blocked', 'failed', 'canceled']);
const TURN_EDGES = Object.freeze({
  created: Object.freeze(['model-calling', 'canceled']),
  'model-calling': Object.freeze(['tool-dispatch', 'reviewing', 'persisting', 'blocked', 'failed', 'canceled']),
  'tool-dispatch': Object.freeze(['model-calling', 'reviewing', 'persisting', 'blocked', 'failed', 'canceled']),
  reviewing: Object.freeze(['persisting', 'blocked', 'failed', 'canceled']),
  persisting: Object.freeze(['completed', 'blocked', 'failed', 'canceled']),
  completed: Object.freeze([]),
  blocked: Object.freeze([]),
  failed: Object.freeze([]),
  canceled: Object.freeze([]),
});

function freezeTurn(turn) {
  Object.freeze(turn.modelDecision || {});
  Object.freeze(turn.toolCalls);
  Object.freeze(turn.errors);
  return Object.freeze(turn);
}

function createTurn({ runId, turnId = crypto.randomUUID(), index, promptEnvelopeId = '', phase = 'created' } = {}) {
  if (!runId) throw new Error('Turn runId is required');
  if (!Number.isSafeInteger(index) || index < 1) throw new Error('Turn index must be a positive integer');
  if (!TURN_PHASES.includes(phase)) throw new Error(`invalid Turn phase: ${phase}`);
  return freezeTurn({
    schemaVersion: 1,
    runId: String(runId),
    turnId: String(turnId),
    index,
    promptEnvelopeId: String(promptEnvelopeId || ''),
    phase,
    modelDecision: null,
    toolCalls: [],
    output: '',
    errors: [],
  });
}

function advanceTurn(turn, phase, patch = {}) {
  if (!TURN_PHASES.includes(phase)) throw new Error(`invalid Turn phase: ${phase}`);
  if (!(TURN_EDGES[turn.phase] || []).includes(phase)) throw new Error(`illegal Turn transition: ${turn.phase} -> ${phase}`);
  return freezeTurn({
    ...turn,
    ...patch,
    phase,
    modelDecision: patch.modelDecision ? { ...patch.modelDecision } : turn.modelDecision,
    toolCalls: patch.toolCalls ? [...patch.toolCalls] : [...turn.toolCalls],
    errors: patch.errors ? [...patch.errors] : [...turn.errors],
  });
}

module.exports = { TURN_EDGES, TURN_PHASES, advanceTurn, createTurn };
