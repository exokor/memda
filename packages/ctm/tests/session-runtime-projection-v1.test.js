'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionAggregateState } = require('../lib/session-runtime/aggregate-state');
const { reduceSessionAggregate } = require('../lib/session-runtime/aggregate-reducer');
const { projectSessionRuntimeProjectionV1 } = require('../lib/session-runtime/projection');

function apply(state, type, fields = {}) {
  return reduceSessionAggregate(state, { type, sessionId: 's1', ...fields }).state;
}

test('projection separates session authority from sorted viewer authority', () => {
  let state = createSessionAggregateState({ sessionId: 's1' });
  state = apply(state, 'viewer-connected', { clientId: 'phone', socketGeneration: 1 });
  state = apply(state, 'viewer-connected', { clientId: 'desktop', socketGeneration: 2 });
  state = apply(state, 'viewer-dimensions-observed', { clientId: 'phone', socketGeneration: 1, rows: 24, cols: 60 });
  state = apply(state, 'viewer-dimensions-observed', { clientId: 'desktop', socketGeneration: 2, rows: 40, cols: 120 });
  state = apply(state, 'geometry-claimed', { clientId: 'desktop', socketGeneration: 2, ownerGeneration: 4, rows: 40, cols: 120 });

  const projection = projectSessionRuntimeProjectionV1(state);
  assert.equal(projection.schemaVersion, 1);
  assert.equal(projection.session.geometryOwner.viewerKey, 'desktop@2');
  assert.deepEqual(projection.viewers.map(row => row.viewerKey), ['desktop@2', 'phone@1']);
  assert.deepEqual(projection.viewers[0].dimensions, { rows: 40, cols: 120 });
  assert.deepEqual(projection.viewers[1].dimensions, { rows: 24, cols: 60 });
  assert.equal(Object.isFrozen(projection), true);
});
