'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  MAX_SESSION_VIEWERS,
  createSessionAggregateState,
  rehydrateSessionAggregateState,
} = require('../lib/session-runtime/aggregate-state');
const { reduceSessionAggregate } = require('../lib/session-runtime/aggregate-reducer');
const { deriveAggregateObligations } = require('../lib/session-runtime/aggregate-obligations');
const { offerToken } = require('../lib/session-runtime/baseline-authority');

function event(type, fields = {}) {
  return { type, sessionId: 's1', ...fields };
}

function apply(state, nextEvent) {
  return reduceSessionAggregate(state, nextEvent);
}

function accepted(state, nextEvent) {
  const result = apply(state, nextEvent);
  assert.deepEqual(result.violations, [], JSON.stringify(result.violations));
  return result.state;
}

function baselineOffer(state, fields = {}) {
  const viewer = state.viewers[fields.clientId];
  const identityChanged = state.history.identity?.transcriptHwm !== `test:${fields.historyGeneration}`;
  const offer = event('baseline-offered', {
    clientId: fields.clientId,
    socketGeneration: fields.socketGeneration,
    ownerGeneration: fields.ownerGeneration,
    epoch: fields.epoch,
    previousHistoryGeneration: state.history.generation,
    historyGeneration: identityChanged ? state.history.generation + 1 : state.history.generation,
    processGeneration: 1,
    transcriptHwm: `test:${fields.historyGeneration}`,
    lineage: 'test-lineage',
    seedId: `seed-${fields.historyGeneration}-${fields.clientId}`,
    prefixFp: `prefix-${fields.historyGeneration}-${fields.clientId}`,
    cols: viewer?.dimensions?.cols || 80,
    rowHwm: fields.historyGeneration,
    sourceRowHwm: fields.historyGeneration,
    disposition: 'seed',
    receiptToken: '',
  });
  offer.receiptToken = offerToken(offer);
  return offer;
}

function acceptedBaseline(state, fields) {
  const offer = baselineOffer(state, fields);
  state = accepted(state, offer);
  return accepted(state, event('baseline-accepted', {
    clientId: fields.clientId,
    socketGeneration: fields.socketGeneration,
    ownerGeneration: fields.ownerGeneration,
    epoch: fields.epoch,
    receiptToken: offer.receiptToken,
    decision: 'seed',
  }));
}

function twoViewers() {
  let state = createSessionAggregateState({ sessionId: 's1' });
  state = accepted(state, event('viewer-connected', { clientId: 'desktop', socketGeneration: 1 }));
  state = accepted(state, event('viewer-connected', { clientId: 'phone', socketGeneration: 1 }));
  state = accepted(state, event('viewer-dimensions-observed', {
    clientId: 'desktop', socketGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-dimensions-observed', {
    clientId: 'phone', socketGeneration: 1, rows: 24, cols: 60,
  }));
  return state;
}

test('geometry and input ownership hand off atomically without overwriting viewer dimensions', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  assert.equal(state.geometryOwner.viewerKey, 'desktop@1');
  assert.equal(state.inputOwner.viewerKey, 'desktop@1');

  state = accepted(state, event('geometry-claimed', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 2, rows: 24, cols: 60,
  }));
  assert.deepEqual(state.geometryOwner, state.inputOwner);
  assert.equal(state.geometryOwner.viewerKey, 'phone@1');
  assert.deepEqual(state.viewers.desktop.dimensions, { rows: 40, cols: 120 });
  assert.deepEqual(state.viewers.phone.dimensions, { rows: 24, cols: 60 });
  assert.equal(state.viewers.desktop.role, 'secondary');
  assert.equal(state.viewers.phone.role, 'primary');
});

test('a provisional primary clear is socket-fenced and cannot clear an active geometry owner', () => {
  let state = twoViewers();
  state = accepted(state, event('primary-viewer-selected', {
    clientId: 'desktop', socketGeneration: 1, claimedAtMs: 10,
  }));
  const stale = apply(state, event('primary-viewer-cleared', {
    clientId: 'desktop', socketGeneration: 2,
  }));
  assert.equal(stale.state, state);
  assert.equal(stale.violations[0].code, 'stale-socket-generation');

  state = accepted(state, event('primary-viewer-cleared', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  assert.equal(state.primaryViewerKey, null);
  assert.equal(state.viewers.desktop.role, 'secondary');

  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  const activeOwner = apply(state, event('primary-viewer-cleared', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  assert.equal(activeOwner.state, state);
  assert.equal(activeOwner.violations[0].code, 'geometry-owner-active');
});

test('same-client socket replacement clears the old primary and authority atomically', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 2,
  }));
  assert.equal(state.geometryOwner, null);
  assert.equal(state.inputOwner, null);
  assert.equal(state.primaryViewerKey, null);
  assert.equal(state.primaryClaimedAtMs, 0);
  assert.equal(state.viewers.desktop.socketGeneration, 2);
  assert.equal(state.viewers.desktop.role, 'secondary');
});

test('geometry-owner-revoked advances the fence and clears composed authority', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-visibility-changed', {
    clientId: 'desktop', socketGeneration: 1, visibility: 'visible',
  }));
  state = accepted(state, event('viewer-visibility-changed', {
    clientId: 'desktop', socketGeneration: 1, visibility: 'hidden',
  }));

  state = accepted(state, event('geometry-owner-revoked', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 2,
  }));
  assert.equal(state.ownerGeneration, 2);
  assert.equal(state.geometryOwner, null);
  assert.equal(state.inputOwner, null);
  assert.equal(state.viewers.desktop.role, 'secondary');

  const duplicate = apply(state, event('geometry-owner-revoked', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 2,
  }));
  assert.equal(duplicate.state, state);
  assert.deepEqual(duplicate.violations, []);
});

test('geometry-owner-revoked accepts detach-before-revoke ordering but fences stale and foreign viewers', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-disconnected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  state = accepted(state, event('geometry-owner-revoked', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 2,
  }));
  assert.equal(state.ownerGeneration, 2);

  const staleSocket = apply(state, event('geometry-owner-revoked', {
    clientId: 'desktop', socketGeneration: 2, ownerGeneration: 3,
  }));
  assert.equal(staleSocket.state, state);
  assert.equal(staleSocket.violations[0].code, 'stale-socket-generation');

  state = accepted(state, event('geometry-claimed', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 3, rows: 24, cols: 60,
  }));
  const foreign = apply(state, event('geometry-owner-revoked', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 4,
  }));
  assert.equal(foreign.state, state);
  assert.equal(foreign.violations[0].code, 'not-geometry-owner');

  const staleGeneration = apply(state, event('geometry-owner-revoked', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 2,
  }));
  assert.equal(staleGeneration.state, state);
  assert.equal(staleGeneration.violations[0].code, 'stale-owner-generation');
});

test('visibility and paint are viewer-scoped; one hidden viewer cannot overwrite another', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-visibility-changed', {
    clientId: 'desktop', socketGeneration: 1, visibility: 'visible',
  }));
  state = accepted(state, event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 7,
  }));
  state = acceptedBaseline(state, {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 7, historyGeneration: 3,
  });
  state = accepted(state, event('paint-observed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 7,
  }));

  assert.equal(state.viewers.desktop.activation.phase, 'ready');
  assert.equal(state.viewers.desktop.visibility, 'visible');
  assert.equal(state.viewers.desktop.visibilityGeneration, 1);
  assert.equal(state.viewers.phone.activation.phase, 'detached');
  assert.equal(state.viewers.phone.visibility, 'hidden');
});

test('stale socket and owner-generation events are rejected without state mutation', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-connected', { clientId: 'desktop', socketGeneration: 2 }));
  const before = state;

  const staleSocket = apply(state, event('paint-observed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  assert.equal(staleSocket.state, before);
  assert.equal(staleSocket.violations[0].code, 'stale-socket-generation');

  const staleOwner = apply(state, event('geometry-claimed', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 1, rows: 24, cols: 60,
  }));
  assert.equal(staleOwner.state, before);
  assert.equal(staleOwner.violations[0].code, 'stale-owner-generation');
});

test('unknown events and cross-session events fail closed', () => {
  const state = createSessionAggregateState({ sessionId: 's1' });
  assert.equal(apply(state, { type: 'viewer-connected', sessionId: 'other', clientId: 'd', socketGeneration: 1 }).violations[0].code, 'session-mismatch');
  assert.equal(apply(state, event('not-real')).violations[0].code, 'unknown-event');
  const extra = apply(state, event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1, prompt: 'private',
  }));
  assert.equal(extra.state, state);
  assert.equal(extra.violations[0].code, 'unknown-event-field');

  for (const clientId of ['__proto__', 'constructor', 'bad/client']) {
    const invalid = apply(state, event('viewer-connected', { clientId, socketGeneration: 1 }));
    assert.equal(invalid.state, state);
    assert.equal(invalid.violations[0].code, 'invalid-viewer-identity');
  }
});


test('a prior owner receipt is fenced after atomic handoff to another viewer', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 9,
  }));
  state = accepted(state, event('geometry-claimed', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 2, rows: 24, cols: 60,
  }));
  const before = state;
  const stale = apply(state, baselineOffer(state, {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 9, historyGeneration: 4,
  }));
  assert.equal(stale.state, before);
  assert.equal(stale.violations[0].code, 'stale-owner-generation');
});


test('typed viewer events reject numeric-string coercion and duplicate detach is idempotent', () => {
  const initial = createSessionAggregateState({ sessionId: 's1' });
  const stringSocket = apply(initial, event('viewer-connected', {
    clientId: 'desktop', socketGeneration: '1',
  }));
  assert.equal(stringSocket.state, initial);
  assert.equal(stringSocket.violations[0].code, 'invalid-viewer-identity');

  let state = accepted(initial, event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  const stringDimensions = apply(state, event('viewer-dimensions-observed', {
    clientId: 'desktop', socketGeneration: 1, rows: '40', cols: 120,
  }));
  assert.equal(stringDimensions.state, state);
  assert.equal(stringDimensions.violations[0].code, 'invalid-dimensions');

  state = accepted(state, event('viewer-disconnected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  const duplicateDisconnect = apply(state, event('viewer-disconnected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  assert.equal(duplicateDisconnect.state, state);
  assert.deepEqual(duplicateDisconnect.violations, []);

  state = accepted(state, event('session-detached'));
  const duplicateDetach = apply(state, event('session-detached'));
  assert.equal(duplicateDetach.state, state);
  assert.deepEqual(duplicateDetach.violations, []);
});


test('cross-viewer baseline history cannot move backward', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  state = acceptedBaseline(state, {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1, historyGeneration: 10,
  });
  state = accepted(state, event('activation-started', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 1, epoch: 2,
  }));
  const before = state;
  const staleOffer = baselineOffer(state, {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 1, epoch: 2, historyGeneration: 1,
  });
  staleOffer.previousHistoryGeneration = 0;
  staleOffer.historyGeneration = 1;
  staleOffer.receiptToken = offerToken(staleOffer);
  const stale = apply(state, staleOffer);
  assert.equal(stale.state, before);
  assert.equal(stale.violations[0].code, 'stale-history-generation');
});

test('a delayed ready event cannot resurrect an exited provider generation', () => {
  let state = createSessionAggregateState({ sessionId: 's1' });
  state = accepted(state, event('provider-observed', {
    processGeneration: 5, status: 'ready',
  }));
  state = accepted(state, event('provider-observed', {
    processGeneration: 5, status: 'exited',
  }));
  const before = state;
  const delayed = apply(state, event('provider-observed', {
    processGeneration: 5, status: 'ready',
  }));
  assert.equal(delayed.state, before);
  assert.equal(delayed.violations[0].code, 'stale-provider-status');
});


test('paint is fenced when another viewer advances the session history baseline', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  for (const clientId of ['desktop', 'phone']) {
    state = accepted(state, event('viewer-visibility-changed', {
      clientId, socketGeneration: 1, visibility: 'visible',
    }));
  }
  state = accepted(state, event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  state = acceptedBaseline(state, {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1, historyGeneration: 10,
  });
  state = accepted(state, event('activation-started', {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  state = acceptedBaseline(state, {
    clientId: 'phone', socketGeneration: 1, ownerGeneration: 1, epoch: 1, historyGeneration: 20,
  });

  const before = state;
  const stale = apply(state, event('paint-observed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  assert.equal(stale.state, before);
  assert.equal(stale.violations[0].code, 'stale-history-generation');
});

test('a new geometry generation invalidates paint proven under the prior authority', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  state = accepted(state, event('viewer-visibility-changed', {
    clientId: 'desktop', socketGeneration: 1, visibility: 'visible',
  }));
  state = accepted(state, event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  state = acceptedBaseline(state, {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1, historyGeneration: 10,
  });
  state = accepted(state, event('paint-observed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  assert.equal(state.viewers.desktop.activation.phase, 'ready');

  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 2, rows: 40, cols: 120,
  }));
  assert.equal(state.viewers.desktop.activation.phase, 'detached');
  const input = deriveAggregateObligations(state).find(row => (
    row.type === 'set-input-authority' && row.clientId === 'desktop'
  ));
  assert.equal(input.desired, 'held');
});


test('every authority fence rejects numeric-string coercion', () => {
  let state = twoViewers();
  state = accepted(state, event('geometry-claimed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, rows: 40, cols: 120,
  }));
  const rejected = (candidate, code) => {
    const before = state;
    const outcome = apply(state, candidate);
    assert.equal(outcome.state, before);
    assert.equal(outcome.violations[0].code, code);
  };
  rejected(event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: '1', epoch: 1,
  }), 'invalid-owner-generation');
  rejected(event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: '1',
  }), 'invalid-activation-epoch');
  state = accepted(state, event('activation-started', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
  }));
  const validOffer = baselineOffer(state, {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1, historyGeneration: 1,
  });
  rejected({ ...validOffer, ownerGeneration: '1' }, 'invalid-owner-generation');
  rejected({ ...validOffer, epoch: '1' }, 'invalid-activation-epoch');
  rejected({ ...validOffer, historyGeneration: '1' }, 'invalid-history-generation');
  state = accepted(state, validOffer);
  state = accepted(state, event('baseline-accepted', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: 1,
    receiptToken: validOffer.receiptToken, decision: 'seed',
  }));
  rejected(event('paint-observed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: '1', epoch: 1,
  }), 'invalid-owner-generation');
  rejected(event('paint-observed', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1, epoch: '1',
  }), 'invalid-activation-epoch');
});


test('disconnected viewer churn is pruned before admission and remains rehydratable', () => {
  let state = createSessionAggregateState({ sessionId: 's1' });
  for (let index = 1; index <= MAX_SESSION_VIEWERS + 44; index += 1) {
    const clientId = `viewer-${index}`;
    state = accepted(state, event('viewer-connected', { clientId, socketGeneration: 1 }));
    state = accepted(state, event('viewer-disconnected', { clientId, socketGeneration: 1 }));
    assert.ok(Object.keys(state.viewers).length <= MAX_SESSION_VIEWERS);
  }
  assert.doesNotThrow(() => rehydrateSessionAggregateState(JSON.parse(JSON.stringify(state))));
});

test('a 257th simultaneously connected viewer is rejected without mutation', () => {
  let state = createSessionAggregateState({ sessionId: 's1' });
  for (let index = 1; index <= MAX_SESSION_VIEWERS; index += 1) {
    state = accepted(state, event('viewer-connected', {
      clientId: `viewer-${index}`, socketGeneration: 1,
    }));
  }
  const before = state;
  const overflow = apply(state, event('viewer-connected', {
    clientId: 'viewer-overflow', socketGeneration: 1,
  }));
  assert.equal(overflow.state, before);
  assert.equal(overflow.violations[0].code, 'viewer-capacity-exhausted');
});
