'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createClientDiagHandler } = require('../lib/client-diag-handler');
const { planFrameFanout } = require('../lib/state-sync/frame-fanout');
const { createSessionAttachmentAuthority } = require('../lib/session-runtime/attachment-authority');
const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');

function fixture() {
  const registry = createSessionRuntimeRegistry();
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  return {
    registry,
    attachmentRegistry,
    authority: createSessionAttachmentAuthority({ attachmentRegistry }),
  };
}

test('same-ID replacement can reattach immediately after aggregate retirement', () => {
  const sessionId = 'replacement-session';
  const { attachmentRegistry, authority } = fixture();
  const carried = { clientId: 'carried-viewer', socketGeneration: 7, readyState: 1 };
  assert.equal(authority.subscribe(carried, sessionId, { source: 'initial' }), true);
  const retired = attachmentRegistry.retireSession(sessionId);
  assert.equal(authority.isSubscribed(carried, sessionId), false);
  assert.equal(authority.subscribe(carried, sessionId, { source: 'session-replacement' }), true);
  assert.equal(retired, true);
  assert.equal(authority.isSubscribed(carried, sessionId), true);
});

test('viewer-capacity rejection cannot act through downstream consumer indexes', async () => {
  const sessionId = 'bounded-session';
  const { attachmentRegistry, authority } = fixture();
  for (let index = 0; index < 256; index += 1) {
    const viewer = { clientId: `viewer-${index}`, socketGeneration: 1, readyState: 1 };
    assert.equal(authority.subscribe(viewer, sessionId, { source: 'capacity-fixture' }), true);
  }
  const overflow = { clientId: 'viewer-overflow', socketGeneration: 1, readyState: 1 };
  assert.equal(authority.subscribe(overflow, sessionId, { source: 'capacity-fixture' }), false);
  const fanout = planFrameFanout([overflow], {
    sessionId,
    isSubscribed: authority.isSubscribed,
  });
  assert.deepEqual(fanout.deliverTo, []);
  assert.equal(fanout.dropReason, 'subscribed-miss');

  // (resolveAckStallHealClient assertion removed: the ack-stall heal ladder it belonged to was
  // deleted by the delivery-path reset.)

  const diagnostics = [];
  const handleDiag = createClientDiagHandler({
    getSession: (id) => (id === sessionId ? {} : null),
    recordDiagnostic: (...args) => diagnostics.push(args),
    isSubscribed: authority.isSubscribed,
  });
  handleDiag(overflow, {
    id: sessionId,
    event: 'reconnect-overlay-stuck',
    details: { heldMs: 12000 },
  });
  assert.equal(diagnostics.length, 1);
});
