'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PermissionResolutionCoordinator,
  validateResolutionCommand,
} = require('../lib/permission-resolution-coordinator');

test('resolution command validation rejects incomplete and unknown input', () => {
  assert.throws(() => validateResolutionCommand({}), /sessionId/);
  for (const action of ['', 'yes', 'ALLOW_ONCE', null]) {
    assert.throws(() => validateResolutionCommand({ sessionId: 's', requestId: 'p', resolutionId: 'r', action }), (error) => {
      assert.equal(error.code, 'permission_action_invalid');
      return true;
    });
  }
  assert.throws(() => validateResolutionCommand({
    schemaVersion: 3, sessionId: 's', requestId: 'p', resolutionId: 'r', action: 'allow_once',
  }), (error) => error.field === 'expectedStateRevision');
});

test('coordinator emits every admission stage and returns a canonical receipt', async () => {
  const stages = [];
  const coordinator = new PermissionResolutionCoordinator({
    db: {},
    memdaClient: {},
    resolvePermission: async (input) => {
      assert.equal(input.ctmViewSessionId, 'session-1');
      assert.equal(input.expectedStateRevision, 1);
      return { status: 200, code: 'permission_resolved', persistRefused: false };
    },
    recordStage: (stage, detail) => stages.push([stage, detail]),
  });
  const receipt = await coordinator.resolve({
    sessionId: 'session-1', requestId: 'perm-1', resolutionId: 'resolution-1',
    action: 'allow_once', expectedStateRevision: 1,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.state, 'resolved');
  assert.equal(receipt.requestId, 'perm-1');
  assert.equal(receipt.resolutionId, 'resolution-1');
  assert.deepEqual(stages.map(([stage]) => stage), [
    'permission.server_admitted', 'permission.claim_attempt', 'permission.terminal_committed',
  ]);
});

test('coordinator returns explicit retry state when forwarding is pending', async () => {
  const coordinator = new PermissionResolutionCoordinator({
    db: {}, memdaClient: {},
    resolvePermission: async () => ({ status: 202, code: 'permission_forwarding', retryable: true }),
  });
  const receipt = await coordinator.resolve({
    sessionId: 'session-1', requestId: 'perm-1', resolutionId: 'resolution-1', action: 'deny', expected: {},
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.state, 'forwarding');
  assert.equal(receipt.retryable, true);
});

test('coordinator converts unexpected resolver outages into an explicit retryable receipt', async () => {
  const coordinator = new PermissionResolutionCoordinator({
    resolvePermission: async () => { throw new Error('owner unavailable'); },
  });
  const receipt = await coordinator.resolve({
    sessionId: 'session-1', requestId: 'request-1', resolutionId: 'resolution-1', action: 'allow_once',
  });
  assert.equal(receipt.status, 503);
  assert.equal(receipt.state, 'forwarding');
  assert.equal(receipt.retryable, true);
  assert.equal(receipt.code, 'permission_resolution_unavailable');
});
