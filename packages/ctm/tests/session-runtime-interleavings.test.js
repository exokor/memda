'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionAggregateState } = require('../lib/session-runtime/aggregate-state');
const { reduceSessionAggregate } = require('../lib/session-runtime/aggregate-reducer');

function ev(type, fields = {}) {
  return { type, sessionId: 's1', ...fields };
}

function step(state, event) {
  return reduceSessionAggregate(state, event).state;
}

function rng(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value;
  };
}

test('1,000 deterministic multi-viewer interleavings preserve socket and ownership invariants', () => {
  for (let seed = 1; seed <= 1000; seed += 1) {
    const next = rng(seed);
    let state = createSessionAggregateState({ sessionId: 's1' });
    state = step(state, ev('viewer-connected', { clientId: 'desktop', socketGeneration: 1 }));
    state = step(state, ev('viewer-connected', { clientId: 'phone', socketGeneration: 1 }));
    let ownerGeneration = 0;

    for (let index = 0; index < 24; index += 1) {
      const clientId = next() % 2 ? 'desktop' : 'phone';
      const viewer = state.viewers[clientId];
      const choice = next() % 5;
      const otherId = clientId === 'desktop' ? 'phone' : 'desktop';
      const otherBefore = state.viewers[otherId]?.dimensions;
      if (choice === 0) {
        state = step(state, ev('viewer-visibility-changed', {
          clientId,
          socketGeneration: viewer.socketGeneration,
          visibility: next() % 2 ? 'visible' : 'hidden',
        }));
      } else if (choice === 1) {
        const rows = clientId === 'desktop' ? 40 : 24;
        const cols = clientId === 'desktop' ? 120 : 60;
        state = step(state, ev('viewer-dimensions-observed', {
          clientId, socketGeneration: viewer.socketGeneration, rows, cols,
        }));
        assert.deepEqual(state.viewers[otherId]?.dimensions, otherBefore);
      } else if (choice === 2) {
        const rows = clientId === 'desktop' ? 40 : 24;
        const cols = clientId === 'desktop' ? 120 : 60;
        ownerGeneration += 1;
        state = step(state, ev('geometry-claimed', {
          clientId, socketGeneration: viewer.socketGeneration,
          ownerGeneration, rows, cols,
        }));
      } else if (choice === 3) {
        const before = state;
        state = step(state, ev('paint-observed', {
          clientId, socketGeneration: Math.max(0, viewer.socketGeneration - 1),
          ownerGeneration, epoch: 1,
        }));
        assert.equal(state, before);
      } else {
        state = step(state, ev('viewer-connected', {
          clientId, socketGeneration: viewer.socketGeneration + 1,
        }));
      }

      if (state.geometryOwner || state.inputOwner) {
        assert.deepEqual(state.geometryOwner, state.inputOwner);
        const owner = state.viewers[state.geometryOwner.clientId];
        assert.equal(owner.socketGeneration, state.geometryOwner.socketGeneration);
        assert.equal(owner.connected, true);
      }
      for (const [id, row] of Object.entries(state.viewers)) {
        assert.equal(row.clientId, id);
        assert.ok(Number.isSafeInteger(row.socketGeneration) && row.socketGeneration > 0);
      }
    }
  }
});
