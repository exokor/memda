'use strict';

const RUN_STATUSES = Object.freeze(['queued', 'running', 'canceling', 'completed', 'blocked', 'failed', 'canceled']);

function createRunState() {
  return {
    status: 'queued',
    phase: 'created',
    turnIndex: 0,
    activeTurn: null,
    children: new Set(),
    connections: new Set(),
    queuedWrites: 0,
    cancellation: null,
    finalization: null,
    deadline: { verdict: 'pending' },
  };
}

function snapshotRunState(state) {
  return Object.freeze({
    status: state.status,
    phase: state.phase,
    turnIndex: state.turnIndex,
    activeTurnId: state.activeTurn?.turnId || null,
    children: Object.freeze([...state.children]),
    connections: Object.freeze([...state.connections]),
    queuedWrites: state.queuedWrites,
    cancellation: state.cancellation,
    finalization: state.finalization,
    deadline: Object.freeze({ ...state.deadline }),
  });
}

module.exports = { RUN_STATUSES, createRunState, snapshotRunState };
