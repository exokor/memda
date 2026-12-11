'use strict';

const { reduceSessionAggregate } = require('./aggregate-reducer');
const { deriveAggregateObligations } = require('./aggregate-obligations');
const { createSessionAggregateState, deepFreeze, rehydrateSessionAggregateState } = require('./aggregate-state');

function createSessionAggregateRuntime({
  sessionId = '',
  initialState = null,
} = {}) {
  const requestedSessionId = String(sessionId || '');
  let state;
  if (initialState) {
    state = rehydrateSessionAggregateState(initialState);
    if (requestedSessionId && state.sessionId !== requestedSessionId) {
      throw new Error('SessionAggregate session mismatch');
    }
  } else {
    if (!requestedSessionId || requestedSessionId.length > 256) {
      throw new Error('SessionAggregate requires a bounded sessionId');
    }
    state = createSessionAggregateState({ sessionId: requestedSessionId });
  }

  let receiptSequence = 0;

  function desiredObligations() {
    return deriveAggregateObligations(state);
  }

  function buildReceipt(eventType, reduced) {
    receiptSequence += 1;
    return deepFreeze({
      receiptVersion: 2,
      kind: 'transition',
      sequence: receiptSequence,
      sessionId: state.sessionId,
      eventType,
      status: reduced.violations.length ? 'rejected' : reduced.changed ? 'applied' : 'noop',
      revision: state.revision,
      state,
      violations: [...reduced.violations],
      desiredObligations: reduced.violations.length ? [] : [...desiredObligations()],
    });
  }

  function transition(event) {
    const eventType = String(event?.type || '');
    const reduced = reduceSessionAggregate(state, event);
    if (reduced.changed) state = reduced.state;
    return buildReceipt(eventType, reduced);
  }

  function preview(event) {
    const reduced = reduceSessionAggregate(state, event);
    return deepFreeze({
      status: reduced.violations.length ? 'rejected' : reduced.changed ? 'applied' : 'noop',
      state: reduced.state,
      violations: [...reduced.violations],
    });
  }

  function dispatchSync(event) {
    return transition(event);
  }

  function diagnostics() {
    return deepFreeze({
      schemaVersion: 2,
      sessionId: state.sessionId,
      revision: state.revision,
      receiptSequence,
      desiredObligations: desiredObligations().length,
    });
  }

  return Object.freeze({
    dispatchSync,
    preview,
    snapshot: () => state,
    diagnostics,
  });
}

module.exports = { createSessionAggregateRuntime };
