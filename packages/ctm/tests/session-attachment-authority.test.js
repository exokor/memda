'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionAttachmentAuthority } = require('../lib/session-runtime/attachment-authority');
const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionInputAuthority } = require('../lib/session-runtime/input-authority');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');

function fixture(options = {}) {
  const registry = createSessionRuntimeRegistry();
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  const authority = createSessionAttachmentAuthority({
    attachmentRegistry,
    atomicActivationProtocolFor: options.atomicActivationProtocolFor,
  });
  const input = createSessionInputAuthority({ registry });
  return {
    registry, attachmentRegistry, authority, input,
  };
}

test('aggregate authority owns attach, read, enumerate, detach, and activation options', async () => {
  const { attachmentRegistry, authority } = fixture({
    atomicActivationProtocolFor: (_client, sessionId) => ({
      protocol: sessionId === 'v3' ? 'v3' : 'v2',
      shadow: false,
    }),
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };

  assert.equal(authority.isSubscribed(client, 's1'), false);
  assert.equal(authority.subscribeOnCreate({ id: 's1' }, client), true);
  assert.equal(authority.subscribe(client, 's2', { source: 'test' }), true);
  assert.equal(authority.subscribe(client, 's2', { source: 'duplicate' }), true);
  assert.deepEqual(authority.attachedSessionIds(client), ['s1', 's2']);
  assert.deepEqual(authority.attachedSessionIds(client, { limit: 1 }), ['s1']);
  assert.deepEqual(authority.createSubscriptionOptions(client, 'v3'), {});
  assert.deepEqual(authority.createSubscriptionOptions(null, 'v3'), {});

  authority.observeDisconnected({
    sessionId: 's1', clientId: client.clientId, socketGeneration: client.socketGeneration,
  });
  assert.equal(authority.isSubscribed(client, 's1'), false);
  assert.deepEqual(authority.attachedSessionIds(client), ['s2']);
});

test('attachment authority rejects incomplete aggregate registry contracts', () => {
  assert.throws(() => createSessionAttachmentAuthority({ attachmentRegistry: {} }), /aggregate attachment registry/);
});

// A non-retiring teardown (server.js's `_destroySession`
// with `{ retireRuntime: false }` -- park, auto-restart, deferred-restore relaunch) never
// calls `attachmentRegistry.retireSession`; production instead just re-observes the
// provider lifecycle (`sessionInputAuthority.observeProvider({ status: 'exited' })`, the
// same call every one of those sites already makes). Prove that path keeps every viewer
// attached, unlike a real retire.
test('a non-retiring teardown (provider re-observed as exited) keeps every subscribed viewer attached', () => {
  const {
    attachmentRegistry, authority, input,
  } = fixture();
  const deskA = { clientId: 'desktop-a', socketGeneration: 1 };
  const deskB = { clientId: 'desktop-b', socketGeneration: 1 };

  assert.equal(authority.subscribe(deskA, 's1', { source: 'test' }), true);
  assert.equal(authority.subscribe(deskB, 's1', { source: 'test' }), true);
  assert.deepEqual(authority.attachedSessionIds(deskA), ['s1']);
  assert.deepEqual(authority.attachedSessionIds(deskB), ['s1']);

  // The production non-retiring teardown path: re-observe the provider as exited, but
  // never call attachmentRegistry.retireSession.
  const receipt = input.observeProvider({ sessionId: 's1', status: 'exited' });
  assert.notEqual(receipt.status, 'rejected');

  assert.equal(authority.isSubscribed(deskA, 's1'), true);
  assert.equal(authority.isSubscribed(deskB, 's1'), true);
  assert.deepEqual(authority.attachedSessionIds(deskA), ['s1']);
  assert.deepEqual(authority.attachedSessionIds(deskB), ['s1']);
  assert.equal(attachmentRegistry.status().observedSessions, 1);
});

test('a real retire (attachmentRegistry.retireSession) drops every subscribed viewer -- the bug this guards against', () => {
  const { attachmentRegistry, authority } = fixture();
  const deskA = { clientId: 'desktop-a', socketGeneration: 1 };
  const deskB = { clientId: 'desktop-b', socketGeneration: 1 };
  assert.equal(authority.subscribe(deskA, 's1', { source: 'test' }), true);
  assert.equal(authority.subscribe(deskB, 's1', { source: 'test' }), true);

  attachmentRegistry.retireSession('s1');

  assert.equal(authority.isSubscribed(deskA, 's1'), false);
  assert.equal(authority.isSubscribed(deskB, 's1'), false);
  assert.deepEqual(authority.attachedSessionIds(deskA), []);
  assert.deepEqual(authority.attachedSessionIds(deskB), []);
});

// isSubscribed/isAttached must read the raw aggregate snapshot's viewers map (O(1) by
// clientId) instead of building/sorting the full frozen projection on every lookup. Pins
// result parity against the projection-based answer and a call-count proxy (never touches
// registry.projection(), touches registry.snapshot() exactly once per call) instead of a
// wall-clock budget, which the review flagged as flaky across machines/CI load.
test('isSubscribed reads O(1) and matches the projection-based answer for every viewer state', () => {
  // Wrap the real registry's projection/snapshot up front (registry.js freezes its return
  // object, so it must be wrapped before construction, not monkeypatched after) to get a
  // deterministic call-count proxy for "O(1)" instead of a wall-clock budget.
  const real = createSessionRuntimeRegistry();
  let projectionCalls = 0;
  let snapshotCalls = 0;
  const registry = Object.freeze({
    ...real,
    projection: (...args) => { projectionCalls += 1; return real.projection(...args); },
    snapshot: (...args) => { snapshotCalls += 1; return real.snapshot(...args); },
  });
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  const authority = createSessionAttachmentAuthority({ attachmentRegistry });
  const attached = { clientId: 'attached', socketGeneration: 1 };
  const stale = { clientId: 'stale-gen', socketGeneration: 1 };
  const unattached = { clientId: 'never-attached', socketGeneration: 1 };

  assert.equal(authority.subscribe(attached, 's1', { source: 'test' }), true);
  assert.equal(authority.subscribe(stale, 's1', { source: 'test' }), true);
  // Advance stale's socket generation without a fresh connect so `stale` (gen 1) is a
  // known-stale viewerKey the aggregate no longer recognizes as connected.
  authority.observeDisconnected({ sessionId: 's1', clientId: stale.clientId, socketGeneration: 1 });

  function projectionBasedIsAttached(sessionId, client) {
    const projection = registry.projection(sessionId);
    const targetKey = `${String(client?.clientId || '')}@${Number(client?.socketGeneration) || 0}`;
    return projection?.viewers.some((viewer) => (
      viewer.viewerKey === targetKey && viewer.connected === true
    )) === true;
  }

  for (const client of [attached, stale, unattached]) {
    assert.equal(
      attachmentRegistry.isAttached('s1', client),
      projectionBasedIsAttached('s1', client),
      `parity mismatch for ${client.clientId}`,
    );
  }
  assert.equal(attachmentRegistry.isAttached('s1', attached), true);
  assert.equal(attachmentRegistry.isAttached('s1', stale), false);
  assert.equal(attachmentRegistry.isAttached('s1', unattached), false);

  // Seed 4 viewers total (attached + 3 more) and time 10,000 isAttached calls.
  const viewers = [attached];
  for (let index = 0; index < 3; index += 1) {
    const client = { clientId: `viewer-${index}`, socketGeneration: 1 };
    authority.subscribe(client, 's1', { source: 'test' });
    viewers.push(client);
  }
  // Reset the counters (the parity loop above already touched both) and pin the call shape
  // for 10,000 lookups across 4 viewers.
  projectionCalls = 0;
  snapshotCalls = 0;
  for (let index = 0; index < 10000; index += 1) {
    attachmentRegistry.isAttached('s1', viewers[index % viewers.length]);
  }
  assert.equal(projectionCalls, 0, 'isAttached must never rebuild the full frozen projection');
  assert.equal(snapshotCalls, 10000, 'isAttached must read the raw snapshot exactly once per call');
});
