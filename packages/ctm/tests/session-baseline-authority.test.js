'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { createSessionBaselineAuthority } = require('../lib/session-runtime/baseline-authority');
const { deriveAggregateObligations } = require('../lib/session-runtime/aggregate-obligations');
const { rehydrateSessionAggregateState } = require('../lib/session-runtime/aggregate-state');

function createFixture() {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionBaselineAuthority({ registry });
  const sessionId = 'session-1';
  const viewers = {
    desktop: { clientId: 'desktop', socketGeneration: 1 },
    phone: { clientId: 'phone', socketGeneration: 1 },
  };
  for (const [clientId, dims] of [['desktop', [120, 40]], ['phone', [60, 24]]]) {
    registry.dispatchSync(sessionId, {
      type: 'viewer-connected', clientId, socketGeneration: 1,
    });
    registry.dispatchSync(sessionId, {
      type: 'viewer-dimensions-observed', clientId, socketGeneration: 1,
      cols: dims[0], rows: dims[1], source: 'measured', observedAtMs: 1,
    });
  }
  registry.dispatchSync(sessionId, {
    type: 'geometry-claimed',
    clientId: 'desktop',
    socketGeneration: 1,
    ownerGeneration: 1,
    cols: 120,
    rows: 40,
    measurementId: 1,
    layoutEpoch: 1,
    claimedAtMs: 1,
    lastInteractionAtMs: 1,
    forcedConvergenceEpoch: 0,
  });
  authority.begin({
    sessionId, client: viewers.desktop, ownerGeneration: 1, epoch: 11,
  });
  authority.begin({
    sessionId, client: viewers.phone, ownerGeneration: 1, epoch: 22,
  });
  return { registry, authority, sessionId, viewers };
}

function offerInput(fixture, clientId, overrides = {}) {
  const { sessionId, viewers } = fixture;
  return {
    sessionId,
    client: viewers[clientId],
    ownerGeneration: 1,
    epoch: clientId === 'desktop' ? 11 : 22,
    disposition: 'seed',
    processGeneration: 7,
    transcriptHwm: 'rows:thread-1:9',
    lineage: 'lineage-1',
    seedId: `seed-${clientId}`,
    prefixFp: `prefix-${clientId}`,
    cols: clientId === 'desktop' ? 120 : 60,
    rowHwm: clientId === 'desktop' ? 900 : 480,
    sourceRowHwm: 91,
    ...overrides,
  };
}

test('grid-specific viewer baselines share canonical history without cross-overwrite', () => {
  const fixture = createFixture();
  const desktop = fixture.authority.offer(offerInput(fixture, 'desktop'));
  const phone = fixture.authority.offer(offerInput(fixture, 'phone'));

  assert.equal(desktop.status, 'applied');
  assert.equal(phone.status, 'applied');
  assert.notEqual(desktop.offer.receiptToken, phone.offer.receiptToken);

  let state = fixture.registry.snapshot(fixture.sessionId);
  assert.equal(state.history.generation, 1);
  assert.deepEqual(state.history.identity, {
    transcriptHwm: 'rows:thread-1:9',
    lineage: 'lineage-1',
  });
  assert.equal(state.viewers.desktop.activation.baseline.seedId, 'seed-desktop');
  assert.equal(state.viewers.desktop.activation.baseline.cols, 120);
  assert.equal(state.viewers.phone.activation.baseline.seedId, 'seed-phone');
  assert.equal(state.viewers.phone.activation.baseline.cols, 60);

  assert.equal(fixture.authority.accept({
    sessionId: fixture.sessionId,
    client: fixture.viewers.desktop,
    ownerGeneration: 1,
    epoch: 11,
    receiptToken: desktop.offer.receiptToken,
    decision: 'seed',
  }).status, 'applied');

  state = fixture.registry.snapshot(fixture.sessionId);
  assert.equal(state.viewers.desktop.activation.baseline.status, 'accepted');
  assert.equal(state.viewers.phone.activation.baseline.status, 'offered');
  assert.equal(state.viewers.phone.activation.baseline.receiptToken, phone.offer.receiptToken);

  assert.equal(fixture.authority.accept({
    sessionId: fixture.sessionId,
    client: fixture.viewers.phone,
    ownerGeneration: 1,
    epoch: 22,
    receiptToken: phone.offer.receiptToken,
    decision: 'seed',
  }).status, 'applied');
  state = fixture.registry.snapshot(fixture.sessionId);
  assert.equal(state.viewers.desktop.activation.baseline.status, 'accepted');
  assert.equal(state.viewers.phone.activation.baseline.status, 'accepted');
});

test('only canonical history advancement invalidates an accepted peer baseline', () => {
  const fixture = createFixture();
  const desktop = fixture.authority.offer(offerInput(fixture, 'desktop'));
  fixture.authority.accept({
    sessionId: fixture.sessionId,
    client: fixture.viewers.desktop,
    ownerGeneration: 1,
    epoch: 11,
    receiptToken: desktop.offer.receiptToken,
    decision: 'seed',
  });

  const sameHistoryDifferentGrid = fixture.authority.offer(offerInput(fixture, 'phone'));
  assert.equal(sameHistoryDifferentGrid.offer.historyGeneration, 1);
  let desktopRequest = deriveAggregateObligations(fixture.registry.snapshot(fixture.sessionId))
    .find(row => row.type === 'request-baseline' && row.clientId === 'desktop');
  assert.equal(desktopRequest, undefined);

  const newer = fixture.authority.offer(offerInput(fixture, 'phone', {
    transcriptHwm: 'rows:thread-1:10',
    seedId: 'seed-phone-new',
    sourceRowHwm: 92,
  }));
  assert.equal(newer.offer.historyGeneration, 2);
  desktopRequest = deriveAggregateObligations(fixture.registry.snapshot(fixture.sessionId))
    .find(row => row.type === 'request-baseline' && row.clientId === 'desktop');
  assert.equal(desktopRequest.minimumHistoryGeneration, 2);
});

test('receipt token, socket generation, owner generation, and activation epoch all fence acceptance', () => {
  const fixture = createFixture();
  const offered = fixture.authority.offer(offerInput(fixture, 'desktop')).offer;
  const before = fixture.registry.snapshot(fixture.sessionId);
  for (const [patch, code] of [
    [{ receiptToken: 'wrong' }, 'baseline-receipt-token-mismatch'],
    [{ epoch: 12 }, 'stale-activation-epoch'],
    [{ ownerGeneration: 2 }, 'stale-owner-generation'],
    [{ client: { clientId: 'desktop', socketGeneration: 2 } }, 'stale-socket-generation'],
  ]) {
    const receipt = fixture.authority.accept({
      sessionId: fixture.sessionId,
      client: fixture.viewers.desktop,
      ownerGeneration: 1,
      epoch: 11,
      receiptToken: offered.receiptToken,
      decision: 'seed',
      ...patch,
    });
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.violations[0].code, code);
    assert.equal(fixture.registry.snapshot(fixture.sessionId), before);
  }
});

test('accepted decisions are compatible with the exact offered disposition', () => {
  const cases = [
    ['seed', 'seed'],
    ['seed', 'seed-skip-fp'],
    ['delta', 'seed'],
    ['unchanged', 'unchanged'],
    ['unavailable', 'unavailable'],
  ];
  for (const [disposition, decision] of cases) {
    const fixture = createFixture();
    const offered = fixture.authority.offer(offerInput(fixture, 'desktop', {
      disposition,
      seedId: disposition === 'unavailable' ? '' : `seed-${disposition}`,
    })).offer;
    const receipt = fixture.authority.accept({
      sessionId: fixture.sessionId,
      client: fixture.viewers.desktop,
      ownerGeneration: 1,
      epoch: 11,
      receiptToken: offered.receiptToken,
      decision,
    });
    assert.equal(receipt.status, 'applied', `${disposition} -> ${decision}`);
  }

  const fixture = createFixture();
  const offered = fixture.authority.offer(offerInput(fixture, 'desktop', {
    disposition: 'unchanged',
  })).offer;
  const rejected = fixture.authority.accept({
    sessionId: fixture.sessionId,
    client: fixture.viewers.desktop,
    ownerGeneration: 1,
    epoch: 11,
    receiptToken: offered.receiptToken,
    decision: 'seed',
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.violations[0].code, 'baseline-decision-mismatch');
});

test('retry resets only the exact offered viewer baseline and stale retry is fenced', () => {
  const fixture = createFixture();
  const desktop = fixture.authority.offer(offerInput(fixture, 'desktop', {
    disposition: 'delta',
  })).offer;
  const phone = fixture.authority.offer(offerInput(fixture, 'phone')).offer;

  const stale = fixture.authority.requestRetry({
    sessionId: fixture.sessionId,
    client: fixture.viewers.desktop,
    ownerGeneration: 1,
    epoch: 11,
    receiptToken: 'wrong',
    reason: 'append-refused',
  });
  assert.equal(stale.status, 'rejected');
  assert.equal(stale.violations[0].code, 'baseline-receipt-token-mismatch');

  const reset = fixture.authority.requestRetry({
    sessionId: fixture.sessionId,
    client: fixture.viewers.desktop,
    ownerGeneration: 1,
    epoch: 11,
    receiptToken: desktop.receiptToken,
    reason: 'append-refused',
  });
  assert.equal(reset.status, 'applied');
  const state = fixture.registry.snapshot(fixture.sessionId);
  assert.equal(state.viewers.desktop.activation.phase, 'baseline-pending');
  assert.equal(state.viewers.desktop.activation.baseline, null);
  assert.equal(state.viewers.phone.activation.baseline.receiptToken, phone.receiptToken);
});

test('semantic offer tokens are deterministic, viewer-scoped, and snapshot-safe', () => {
  const fixture = createFixture();
  const preparedA = fixture.authority.prepareOffer(offerInput(fixture, 'desktop'));
  const preparedB = fixture.authority.prepareOffer(offerInput(fixture, 'desktop'));
  assert.deepEqual(preparedA, preparedB);

  const applied = fixture.authority.commitOffer(preparedA);
  assert.equal(applied.status, 'applied');
  const duplicate = fixture.authority.commitOffer(preparedB);
  assert.equal(duplicate.status, 'noop');
  assert.equal(fixture.authority.receiptToken(
    fixture.sessionId, fixture.viewers.desktop,
  ), preparedA.receiptToken);

  const snapshot = JSON.parse(JSON.stringify(fixture.registry.snapshot(fixture.sessionId)));
  assert.doesNotThrow(() => rehydrateSessionAggregateState(snapshot));
  snapshot.viewers.desktop.activation.baseline.receiptToken = '';
  assert.throws(() => rehydrateSessionAggregateState(snapshot), /activation/);
});
