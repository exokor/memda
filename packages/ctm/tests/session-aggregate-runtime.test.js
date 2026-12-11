'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionAggregateRuntime } = require('../lib/session-runtime/aggregate-runtime');
const { deriveAggregateObligations } = require('../lib/session-runtime/aggregate-obligations');
const { rehydrateSessionAggregateState } = require('../lib/session-runtime/aggregate-state');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');

function event(type, fields = {}) {
  return { type, sessionId: 's1', ...fields };
}

test('aggregate runtime applies every synchronous transition through one monotonic reducer', () => {
  const runtime = createSessionAggregateRuntime({ sessionId: 's1' });
  const first = runtime.dispatchSync(event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  const second = runtime.dispatchSync(event('viewer-connected', {
    clientId: 'phone', socketGeneration: 1,
  }));

  assert.equal(first.revision, 1);
  assert.equal(second.revision, 2);
  assert.equal(runtime.snapshot().viewers.desktop.socketGeneration, 1);
  assert.equal(runtime.snapshot().viewers.phone.socketGeneration, 1);
});

test('restart rehydration preserves the same level-triggered desired obligations', () => {
  const first = createSessionAggregateRuntime({ sessionId: 's1' });
  first.dispatchSync(event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 3,
  }));
  const state = first.snapshot();
  const before = deriveAggregateObligations(state).map(row => row.key);

  const rehydrated = rehydrateSessionAggregateState(JSON.parse(JSON.stringify(state)));
  const second = createSessionAggregateRuntime({ initialState: rehydrated });
  assert.deepEqual(
    deriveAggregateObligations(second.snapshot()).map(row => row.key),
    before,
  );
  assert.equal(second.diagnostics().desiredObligations, before.length);
});

test('registry owns one permanent aggregate per session and exposes its projection', () => {
  const registry = createSessionRuntimeRegistry();
  registry.dispatchSync('s1', {
    type: 'viewer-connected', clientId: 'desktop', socketGeneration: 1,
  });
  const same = registry.getOrCreate('s1');
  assert.equal(same, registry.getOrCreate('s1'));
  assert.equal(registry.projection('s1').sessionId, 's1');
  assert.equal(registry.status().runtimeCount, 1);
});

test('aggregate runtime rejects invalid identity and mismatched rehydration', () => {
  assert.throws(() => createSessionAggregateRuntime({ sessionId: '' }), /sessionId/);
  const other = rehydrateSessionAggregateState(JSON.parse(JSON.stringify(
    createSessionAggregateRuntime({ sessionId: 'other' }).snapshot(),
  )));
  assert.throws(
    () => createSessionAggregateRuntime({ sessionId: 's1', initialState: other }),
    /session mismatch/,
  );
});

test('rehydration rejects malformed and incoherent viewer/provider facts', () => {
  const runtime = createSessionAggregateRuntime({ sessionId: 's1' });
  runtime.dispatchSync(event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1,
  }));

  const unknown = JSON.parse(JSON.stringify(runtime.snapshot()));
  unknown.viewers.desktop.privatePayload = { prompt: 'secret' };
  assert.throws(() => rehydrateSessionAggregateState(unknown), /fields/);

  const incoherent = JSON.parse(JSON.stringify(runtime.snapshot()));
  incoherent.viewers.desktop.activation.phase = 'ready';
  assert.throws(() => rehydrateSessionAggregateState(incoherent), /activation/);

  const provider = JSON.parse(JSON.stringify(runtime.snapshot()));
  provider.provider = { alive: true, status: 'exited', processGeneration: 1 };
  assert.throws(() => rehydrateSessionAggregateState(provider), /provider/);

  const forged = JSON.parse(JSON.stringify(runtime.snapshot()));
  forged.viewers.desktop.visibility = 'sideways';
  assert.throws(() => rehydrateSessionAggregateState(forged), /visibility/);
});

test('a visible viewer awaiting dimensions exposes the complete desired projection', () => {
  const runtime = createSessionAggregateRuntime({ sessionId: 's1' });
  runtime.dispatchSync(event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  const receipt = runtime.dispatchSync(event('viewer-visibility-changed', {
    clientId: 'desktop', socketGeneration: 1, visibility: 'visible',
  }));
  assert.deepEqual(
    [...new Set(receipt.desiredObligations.map(row => row.type))].sort(),
    ['request-dimensions', 'set-cover', 'set-input-authority'],
  );
});

test('synchronous transitions commit authority state before frame fan-out', () => {
  const runtime = createSessionAggregateRuntime({ sessionId: 's1' });
  const receipt = runtime.dispatchSync(event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  assert.equal(receipt.status, 'applied');
  assert.equal(runtime.snapshot().viewers.desktop.connected, true);
});

test('preview reports the next transition without mutating aggregate state', () => {
  const runtime = createSessionAggregateRuntime({ sessionId: 's1' });
  const before = runtime.snapshot();
  const preview = runtime.preview(event('viewer-connected', {
    clientId: 'desktop', socketGeneration: 1,
  }));
  assert.equal(preview.status, 'applied');
  assert.equal(preview.state.viewers.desktop.connected, true);
  assert.deepEqual(runtime.snapshot(), before);
});

test('permanent runtime diagnostics expose state truth without transition controls', () => {
  const diagnostic = createSessionAggregateRuntime({ sessionId: 's1' }).diagnostics();
  assert.deepEqual(diagnostic, {
    schemaVersion: 2,
    sessionId: 's1',
    revision: 0,
    receiptSequence: 0,
    desiredObligations: 0,
  });
});
