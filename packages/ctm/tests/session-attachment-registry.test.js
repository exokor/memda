'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const {
  createSessionAttachmentRegistry,
  includeAttachmentDiagnosticRow,
} = require('../lib/session-runtime/attachment-registry');

function attached(bridge, clientId, socketGeneration, source = 'test') {
  return bridge.observeConnected({ sessionId: 's1', clientId, socketGeneration, source });
}

function detached(bridge, clientId, socketGeneration, source = 'test') {
  return bridge.observeDisconnected({ sessionId: 's1', clientId, socketGeneration, source });
}

test('attachment registry projects multiple viewers through the aggregate', async () => {
  const registry = createSessionRuntimeRegistry();
  const bridge = createSessionAttachmentRegistry({ registry });

  const first = attached(bridge, 'desktop', 1, 'attach');
  assert.equal(bridge.isAttached('s1', { clientId: 'desktop', socketGeneration: 1 }), true);
  await Promise.all([
    first,
    attached(bridge, 'phone', 1, 'explicit-subscribe'),
  ]);

  const projection = registry.projection('s1');
  assert.deepEqual(projection.viewers.map(row => [row.viewerKey, row.connected]), [
    ['desktop@1', true],
    ['phone@1', true],
  ]);
  assert.deepEqual(bridge.status(), {
    schemaVersion: 1,
    authority: 'aggregate',
    observations: 2,
    connected: 2,
    disconnected: 0,
    duplicates: 0,
    fenced: 0,
    rejected: 0,
    failures: 0,
    observedSessions: 1,
  });
});

test('stale old-socket disconnect is fenced without disconnecting its replacement', async () => {
  const registry = createSessionRuntimeRegistry();
  const bridge = createSessionAttachmentRegistry({ registry });
  await attached(bridge, 'desktop', 1);
  await attached(bridge, 'desktop', 2);
  await detached(bridge, 'desktop', 1, 'socket-close');

  const viewer = registry.projection('s1').viewers[0];
  assert.equal(viewer.viewerKey, 'desktop@2');
  assert.equal(viewer.connected, true);
  assert.equal(bridge.status().fenced, 1);
});

test('duplicate detach is a no-op and session retirement removes aggregate state', async () => {
  const registry = createSessionRuntimeRegistry();
  const bridge = createSessionAttachmentRegistry({ registry });
  const connect = attached(bridge, 'desktop', 1);
  const disconnect = detached(bridge, 'desktop', 1);
  await Promise.all([connect, disconnect]);
  await detached(bridge, 'desktop', 1);
  assert.equal(bridge.status().duplicates, 0);
  assert.equal(registry.projection('s1').viewers[0].connected, false);

  await bridge.retireSession('s1');
  assert.equal(registry.projection('s1'), null);
});

test('rejected and failed connects release empty per-session observation state', async () => {
  let outcome = 'rejected';
  const registry = {
    diagnostics: () => ({ registry: {}, projection: null }),
    remove: () => false,
    preview: () => ({ status: 'applied' }),
    projection: () => null,
    snapshot: () => null,
    dispatchSync(sessionId) {
      if (outcome === 'failed') throw new Error('fixture dispatch failure');
      return {
        status: 'rejected',
        violations: [{ code: 'fixture-reject' }],
        state: { sessionId, viewers: {} },
      };
    },
  };
  const bridge = createSessionAttachmentRegistry({ registry });

  await bridge.observeConnected({ sessionId: 'rejected', clientId: 'desktop', socketGeneration: 1 });
  assert.equal(bridge.status().observedSessions, 0);
  assert.deepEqual(bridge.attachedSessionIds({ clientId: 'desktop', socketGeneration: 1 }), []);

  outcome = 'failed';
  await bridge.observeConnected({ sessionId: 'failed', clientId: 'desktop', socketGeneration: 1 });
  assert.equal(bridge.status().observedSessions, 0);
  assert.equal(bridge.status().rejected, 1);
  assert.equal(bridge.status().failures, 1);
});

test('runtime-only attachment drift remains visible in diagnostics', () => {
  assert.equal(includeAttachmentDiagnosticRow({
    viewerCount: 0, legacySubscriberCount: 0, runtimeSubscriberCount: 1,
  }), true);
  assert.equal(includeAttachmentDiagnosticRow({
    viewerCount: 0, legacySubscriberCount: 0, runtimeSubscriberCount: 0,
  }), false);
});
