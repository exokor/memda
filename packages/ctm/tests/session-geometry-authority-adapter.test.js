'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionGeometryAuthority } = require('../lib/session-runtime/geometry-authority');
const {
  createSessionGeometryAuthorityAdapter,
} = require('../lib/session-runtime/geometry-authority-adapter');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { mayHoldGeometryFocus } = require('../lib/terminal-grid-provenance');

function socket(clientId, socketGeneration = 1) {
  return { clientId, socketGeneration, readyState: 1 };
}

async function fixture() {
  let now = 100;
  const registry = createSessionRuntimeRegistry();
  const attachment = createSessionAttachmentRegistry({ registry });
  const desktop = socket('desktop');
  const phone = socket('phone');
  await attachment.observeConnected({ sessionId: 's1', clientId: 'desktop', socketGeneration: 1 });
  await attachment.observeConnected({ sessionId: 's1', clientId: 'phone', socketGeneration: 1 });
  const authority = createSessionGeometryAuthority({ registry, now: () => now });
  const geometry = createSessionGeometryAuthorityAdapter({ authority, now: () => now });
  const session = { clients: [desktop, phone], _ptyCols: 80, _ptyRows: 24 };
  return { authority, geometry, session, desktop, phone, setNow: value => { now = value; } };
}

test('adapter writes dimensions, interaction, primary, and lease only through the aggregate', async () => {
  const { authority, geometry, session, desktop, phone } = await fixture();
  assert.equal(geometry.recordDimensions(desktop, 's1', 120, 40, 'measured').status, 'applied');
  assert.equal(geometry.recordDimensions(phone, 's1', 60, 24, 'measured').status, 'applied');
  assert.equal(geometry.noteInteraction(phone, 's1').status, 'applied');
  assert.equal(geometry.selectPrimary('s1', desktop, 100).status, 'applied');

  const nextLease = Object.freeze({
    protocolVersion: 2,
    clientId: 'desktop',
    socketGeneration: 1,
    ownerGeneration: 1,
    measurementId: 7,
    layoutEpoch: 3,
    cols: 120,
    rows: 40,
    claimedAtMs: 100,
    lastInteractionAtMs: 90,
  });
  assert.equal(geometry.commitLease(session, 's1', nextLease).status, 'applied');
  assert.deepEqual(geometry.lease(session, 's1'), nextLease);
  assert.equal(geometry.ownerClient(session, 's1'), desktop);
  assert.equal(geometry.findClient(session, 's1', 'phone', 1), phone);
  assert.equal(Object.hasOwn(session, '_geometryOwnerLeaseV2'), false);
  assert.equal(Object.hasOwn(session, '_geometryFocusWs'), false);
  assert.equal(Object.hasOwn(desktop, '_sessionDims'), false);
  assert.equal(Object.hasOwn(phone, '_sessionInteractAt'), false);
  assert.equal(authority.viewer('s1', phone).lastInteractionAtMs, 100);
});

test('adapter keeps departure grace private and exposes only a derived primary cache', async () => {
  const { geometry, session, desktop, phone, setNow } = await fixture();
  geometry.recordDimensions(desktop, 's1', 120, 40, 'measured');
  geometry.recordDimensions(phone, 's1', 60, 24, 'measured');
  geometry.selectPrimary('s1', desktop, 100);
  let arb = geometry.arbitrate(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: true,
    gridProvenance: false,
    mayHoldFocus: () => true,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  });
  assert.equal(arb.primaryWs, desktop);
  assert.equal(session._primaryWs, desktop);

  geometry.clearPrimary('s1');
  geometry.setDepartGraceUntil(session, 200);
  session._primaryWs = null;
  setNow(150);
  assert.equal(geometry.departGraceUntil(session), 200);
  assert.equal(geometry.electPrimary(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: true,
    gridProvenance: false,
    mayHoldFocus: () => true,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  }), null);
  assert.equal(Object.hasOwn(session, '_geometryOwnerDepartGraceUntil'), false);

  setNow(201);
  arb = geometry.arbitrate(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: true,
    gridProvenance: false,
    mayHoldFocus: () => true,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  });
  assert.ok(arb.primaryWs);
});

test('arbitration cannot erase an active owner when clear-primary is rejected', async () => {
  const { geometry, session, desktop } = await fixture();
  geometry.recordDimensions(desktop, 's1', 120, 40, 'measured');
  assert.equal(geometry.commitLease(session, 's1', {
    clientId: 'desktop', socketGeneration: 1, ownerGeneration: 1,
    measurementId: 1, layoutEpoch: 1, cols: 120, rows: 40,
    claimedAtMs: 100, lastInteractionAtMs: 100,
  }).status, 'applied');

  const arb = geometry.arbitrate(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: false,
    gridProvenance: true,
    mayHoldFocus: () => false,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  });
  assert.equal(arb.primaryWs, desktop);
  assert.equal(session._primaryWs, desktop);
  assert.equal(geometry.ownerClient(session, 's1'), desktop);
});

// Only a viewer with a
// MEASURED grid is a secondary (same predicate as election). A hidden tab sitting at its 80x24
// default terminal must not flip `_hasSecondaryViewers` and schedule a push per flush.
test('(A) gridProvenance drops a hidden default-grid viewer from secondaries', async () => {
  const { geometry, session, desktop, phone } = await fixture();
  geometry.recordDimensions(desktop, 's1', 120, 40, 'measured');
  geometry.recordDimensions(phone, 's1', 80, 24, 'default');
  geometry.selectPrimary('s1', desktop, 100);
  const arb = geometry.arbitrate(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: false,
    gridProvenance: true,
    mayHoldFocus: mayHoldGeometryFocus,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  });
  assert.equal(arb.primaryWs, desktop);
  assert.equal(arb.secondaries.length, 0);
  assert.equal(session._hasSecondaryViewers, false);
  assert.equal(arb.viewerCount, 2);
});

test('(B) gridProvenance keeps a measured phone as a secondary', async () => {
  const { geometry, session, desktop, phone } = await fixture();
  geometry.recordDimensions(desktop, 's1', 120, 40, 'measured');
  geometry.recordDimensions(phone, 's1', 80, 40, 'measured');
  geometry.selectPrimary('s1', desktop, 100);
  const arb = geometry.arbitrate(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: false,
    gridProvenance: true,
    mayHoldFocus: mayHoldGeometryFocus,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  });
  assert.equal(arb.secondaries.length, 1);
  assert.equal(session._hasSecondaryViewers, true);
  assert.equal(arb.viewerCount, 2);
});

test('(C) legacy gridProvenance:false still counts the default-grid phone (no regression)', async () => {
  const { geometry, session, desktop, phone } = await fixture();
  geometry.recordDimensions(desktop, 's1', 120, 40, 'measured');
  geometry.recordDimensions(phone, 's1', 80, 24, 'default');
  geometry.selectPrimary('s1', desktop, 100);
  const arb = geometry.arbitrate(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: false,
    gridProvenance: false,
    mayHoldFocus: () => true,
    staleOwnerDecision: () => ({ reason: 'eligible' }),
  });
  assert.equal(arb.secondaries.length, 1);
  assert.equal(session._hasSecondaryViewers, true);
});
