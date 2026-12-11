'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createSessionRuntimeComposition,
} = require('../lib/session-runtime/composition');

test('one composition root shares one permanent aggregate across all authorities', async () => {
  const composition = createSessionRuntimeComposition({
    getSession: () => null,
    recordDiagnostic() {},
  });
  const statuses = composition.status();

  assert.equal(statuses.runtime.schemaVersion, 2);
  assert.equal(statuses.runtime.runtimeCount, 0);
  assert.equal(statuses.attachment.authority, 'aggregate');
  assert.equal(statuses.geometry.authority, 'aggregate');
  assert.equal(statuses.baseline.authority, 'aggregate');
  assert.equal(statuses.paint.authority, 'aggregate');
  assert.equal(statuses.input.authority, 'aggregate');
  assert.equal(composition.input.divergence, undefined);
  assert.equal(composition.attachmentCandidate, undefined);
  assert.ok(composition.attachmentRegistry);

  const client = { clientId: 'desktop', socketGeneration: 1, subscribedSessions: new Set() };
  assert.equal(composition.attachment.subscribe(client, 'session-1'), true);
  assert.equal(composition.registry.status().runtimeCount, 1);
  await composition.retireSession('session-1');
  assert.equal(composition.registry.status().runtimeCount, 0);
});
