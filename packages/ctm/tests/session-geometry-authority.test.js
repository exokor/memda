'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionGeometryAuthority } = require('../lib/session-runtime/geometry-authority');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');

function socket(clientId, socketGeneration = 1) {
  return { clientId, socketGeneration, readyState: 1 };
}

function lease(ws, overrides = {}) {
  return Object.freeze({
    protocolVersion: 2,
    clientId: ws.clientId,
    socketGeneration: ws.socketGeneration,
    ownerGeneration: 1,
    measurementId: 7,
    layoutEpoch: 3,
    cols: 120,
    rows: 40,
    claimedAtMs: 100,
    lastInteractionAtMs: 90,
    ...overrides,
  });
}

async function fixture() {
  const registry = createSessionRuntimeRegistry();
  const attachment = createSessionAttachmentRegistry({ registry });
  const desktop = socket('desktop');
  const phone = socket('phone');
  await attachment.observeConnected({
    sessionId: 's1', clientId: desktop.clientId, socketGeneration: desktop.socketGeneration,
  });
  await attachment.observeConnected({
    sessionId: 's1', clientId: phone.clientId, socketGeneration: phone.socketGeneration,
  });
  const authority = createSessionGeometryAuthority({ registry, now: () => 500 });
  return {
    registry, attachment, authority, desktop, phone,
  };
}

test('aggregate geometry authority owns distinct viewer dimensions and source precedence', async () => {
  const { authority, desktop, phone } = await fixture();
  assert.equal(authority.recordDimensions({
    sessionId: 's1', client: desktop, cols: 120, rows: 40, source: 'measured',
  }).status, 'applied');
  assert.equal(authority.recordDimensions({
    sessionId: 's1', client: phone, cols: 60, rows: 24, source: 'measured',
  }).status, 'applied');
  assert.equal(authority.recordDimensions({
    sessionId: 's1', client: desktop, cols: 80, rows: 25, source: 'receipt',
  }).status, 'noop');

  assert.deepEqual(authority.dimensions('s1', desktop), {
    cols: 120, rows: 40, source: 'measured', observedAtMs: 500,
  });
  assert.deepEqual(authority.viewers('s1', [desktop, phone]).map(row => ({
    clientId: row.ws.clientId,
    cols: row.cols,
    rows: row.rows,
    source: row.source,
  })), [
    { clientId: 'desktop', cols: 120, rows: 40, source: 'measured' },
    { clientId: 'phone', cols: 60, rows: 24, source: 'measured' },
  ]);
});

test('aggregate geometry authority preserves the full v2 lease fence across refresh and handoff', async () => {
  const { authority, desktop, phone } = await fixture();
  authority.recordDimensions({ sessionId: 's1', client: desktop, cols: 120, rows: 40, source: 'measured' });
  authority.recordDimensions({ sessionId: 's1', client: phone, cols: 60, rows: 24, source: 'measured' });

  assert.equal(authority.commitLease('s1', lease(desktop)).status, 'applied');
  assert.deepEqual(authority.lease('s1'), lease(desktop));
  assert.equal(authority.ownerClient('s1', [desktop, phone]), desktop);
  assert.equal(authority.isOwner('s1', desktop), true);

  const refreshed = lease(desktop, {
    measurementId: 8,
    layoutEpoch: 4,
    cols: 121,
    rows: 41,
    claimedAtMs: 200,
  });
  assert.equal(authority.commitLease('s1', refreshed).status, 'applied');
  assert.deepEqual(authority.lease('s1'), refreshed);

  const handoff = lease(phone, {
    ownerGeneration: 2,
    measurementId: 9,
    layoutEpoch: 5,
    cols: 60,
    rows: 24,
    claimedAtMs: 300,
    lastInteractionAtMs: 300,
  });
  assert.equal(authority.commitLease('s1', handoff).status, 'applied');
  assert.deepEqual(authority.lease('s1'), handoff);
  assert.equal(authority.ownerClient('s1', [desktop, phone]), phone);

  const stale = authority.commitLease('s1', lease(desktop));
  assert.equal(stale.status, 'rejected');
  assert.equal(stale.violations[0].code, 'stale-owner-generation');
  assert.deepEqual(authority.lease('s1'), handoff);
});

test('interaction and revocation are fenced aggregate transitions with a revoked lease DTO', async () => {
  const { authority, desktop } = await fixture();
  authority.recordDimensions({ sessionId: 's1', client: desktop, cols: 120, rows: 40, source: 'measured' });
  authority.commitLease('s1', lease(desktop));

  assert.equal(authority.noteInteraction({ sessionId: 's1', client: desktop, atMs: 600 }).status, 'applied');
  assert.equal(authority.viewer('s1', desktop).lastInteractionAtMs, 600);
  assert.equal(authority.lease('s1').lastInteractionAtMs, 600);

  const revoked = authority.revokeLease('s1', {
    clientId: desktop.clientId,
    socketGeneration: desktop.socketGeneration,
    ownerGeneration: 2,
  });
  assert.equal(revoked.status, 'applied');
  assert.deepEqual(authority.lease('s1'), {
    protocolVersion: 2,
    clientId: '',
    socketGeneration: 0,
    ownerGeneration: 2,
    measurementId: 0,
    layoutEpoch: 0,
    cols: 0,
    rows: 0,
    claimedAtMs: 0,
    lastInteractionAtMs: 0,
  });
  assert.equal(authority.ownerClient('s1', [desktop]), null);
});

test('forced-convergence epoch remains aggregate-owned but private from public projection', async () => {
  const { registry, authority, desktop } = await fixture();
  authority.recordDimensions({ sessionId: 's1', client: desktop, cols: 120, rows: 40, source: 'measured' });
  const forced = lease(desktop, { forcedConvergenceEpoch: 11 });
  assert.equal(authority.commitLease('s1', forced).status, 'applied');
  assert.equal(authority.lease('s1')._forcedConvergenceEpoch, 11);
  assert.equal(JSON.stringify(registry.projection('s1')).includes('forcedConvergenceEpoch'), false);
  assert.equal(JSON.stringify(authority.publicProjection('s1')).includes('clientId'), false);
});

// (docs referenced by session-attachment-authority.test.js's non-retiring-teardown guard):
// a non-retiring teardown (`_destroySession(..., { retireRuntime:
// false })` -- park, auto-restart, deferred-restore relaunch) never calls
// attachmentRegistry.retireSession, so the underlying runtime object (and its committed
// geometry lease) survives a "session replacement" under the same sessionId. But surviving in
// the aggregate is not the same as being usable: ownerClient only resolves the lease onto a
// client object that is actually live (readyState 1) with the exact clientId+socketGeneration
// the lease was claimed under -- a stale socket reference for the same owner never resolves,
// even though the aggregate itself still calls it the owner.
// Fix: the original version of this test never invoked ANY teardown
// primitive on the "non-retiring" branch -- it dispatched a no-op viewer-connected and then
// asserted the lease was unchanged, which cannot fail for the regression the test claims to
// guard (nothing ever touched the lease in the first place). The discriminating contrast
// below drives the ACTUAL retiring teardown primitive (attachmentRegistry.retireSession,
// lib/session-runtime/attachment-registry.js:142 -- production's `_destroySessionWithAtomic
// ActivationCancel(..., { retireRuntime: true })` path) on a sibling session and proves the
// lease is GONE, so the "survives" assertion on the non-retiring session is now a measured
// difference between the two teardown shapes, not a tautology.
test('contrast: attachmentRegistry.retireSession (the retiring teardown) wipes a committed geometry lease', async () => {
  const { registry, attachment, authority, desktop } = await fixture();
  registry.dispatchSync('s-retired', {
    type: 'viewer-connected', clientId: desktop.clientId, socketGeneration: desktop.socketGeneration,
  });
  authority.recordDimensions({
    sessionId: 's-retired', client: desktop, cols: 120, rows: 40, source: 'measured',
  });
  assert.equal(authority.commitLease('s-retired', lease(desktop)).status, 'applied');
  assert.equal(authority.isOwner('s-retired', desktop), true, 'sanity: the lease is actually committed before retiring');

  attachment.retireSession('s-retired');

  assert.deepEqual(authority.lease('s-retired'), {
    protocolVersion: 2,
    clientId: '',
    socketGeneration: 0,
    ownerGeneration: 0,
    measurementId: 0,
    layoutEpoch: 0,
    cols: 0,
    rows: 0,
    claimedAtMs: 0,
    lastInteractionAtMs: 0,
  }, 'a retiring teardown must wipe the committed lease -- this is what the non-retiring case below must NOT do');
  assert.equal(authority.isOwner('s-retired', desktop), false);
});

test('a live exact owner\'s geometry lease survives a non-retiring session replacement; a stale-socket owner\'s does not', async () => {
  const { registry, authority, desktop, phone } = await fixture();
  authority.recordDimensions({ sessionId: 's1', client: desktop, cols: 120, rows: 40, source: 'measured' });
  const claimed = lease(desktop);
  assert.equal(authority.commitLease('s1', claimed).status, 'applied');
  assert.equal(authority.isOwner('s1', desktop), true);

  // Non-retiring teardown: production never calls attachmentRegistry.retireSession /
  // registry.remove for retireRuntime:false (pinned separately by
  // tests/terminal-lifecycle-park-wiring.test.js's source-text sites and
  // tests/session-attachment-authority.test.js's "a non-retiring teardown ... keeps every
  // subscribed viewer attached" behavioral test), so nothing here touches the registry at
  // all -- that omission IS the fix. The sibling contrast test above proves retireSession
  // (the retiring path this session deliberately never calls) WOULD wipe this same lease, so
  // this test's survival assertion below is now a measured difference between the two
  // teardown shapes, not a tautology. Simulate "re-attach same sessionId" (session
  // replacement) by reconnecting a viewer under the exact same clientId+socketGeneration the
  // lease names.
  const liveExactOwner = socket(desktop.clientId, desktop.socketGeneration);
  registry.dispatchSync('s1', {
    type: 'viewer-connected', clientId: liveExactOwner.clientId, socketGeneration: liveExactOwner.socketGeneration,
  });
  assert.deepEqual(authority.lease('s1'), claimed, 'the committed lease must still be present after a non-retiring replacement');
  assert.equal(authority.isOwner('s1', liveExactOwner), true);
  assert.equal(authority.ownerClient('s1', [liveExactOwner, phone]), liveExactOwner,
    'a live client with the exact owner identity must resolve as the owner');

  // A stale-socket owner: same clientId+socketGeneration (so isOwner still matches by
  // viewerKey), but the actual socket object is no longer live -- ownerClient's readyState
  // gate must exclude it, so the caller never hands input/geometry authority to a dead ref.
  const staleSocketOwner = { clientId: desktop.clientId, socketGeneration: desktop.socketGeneration, readyState: 3 };
  assert.equal(authority.isOwner('s1', staleSocketOwner), true, 'the aggregate still calls it the owner by identity');
  assert.equal(authority.ownerClient('s1', [staleSocketOwner, phone]), null,
    'a stale (non-OPEN) socket reference for the owner must not resolve as a usable owner client');
});

test('provisional primary is aggregate-owned without minting lease authority', async () => {
  const { registry, authority, desktop, phone } = await fixture();
  authority.recordDimensions({ sessionId: 's1', client: desktop, cols: 120, rows: 40, source: 'measured' });
  authority.recordDimensions({ sessionId: 's1', client: phone, cols: 60, rows: 24, source: 'measured' });

  assert.equal(authority.selectPrimary('s1', desktop).status, 'applied');
  assert.equal(authority.primaryClient('s1', [desktop, phone]), desktop);
  assert.equal(authority.primaryClaimedAtMs('s1'), 500);
  assert.equal(authority.lease('s1').ownerGeneration, 0);
  assert.equal(authority.lease('s1').clientId, '');
  assert.deepEqual(registry.projection('s1').viewers.map(row => [row.viewerKey, row.role]), [
    ['desktop@1', 'primary'],
    ['phone@1', 'secondary'],
  ]);

  assert.equal(authority.selectPrimary('s1', phone).status, 'applied');
  assert.equal(authority.primaryClient('s1', [desktop, phone]), phone);
  assert.equal(authority.primaryClaimedAtMs('s1'), 500);
  assert.equal(authority.lease('s1').ownerGeneration, 0);

  registry.dispatchSync('s1', {
    type: 'viewer-disconnected', clientId: 'phone', socketGeneration: 1,
  });
  assert.equal(authority.primaryClient('s1', [desktop, phone]), null);
  assert.equal(authority.primaryClaimedAtMs('s1'), 0);
});
