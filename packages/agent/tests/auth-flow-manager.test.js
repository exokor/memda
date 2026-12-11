'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const flows = require('../auth/flow-manager');

beforeEach(() => {
  flows.resetAuthFlowsForTests();
});

test('auth flow manager exposes a provider-neutral pending/complete contract', () => {
  const flow = flows.createAuthFlow({
    provider: 'google',
    principal: 'user@example.com',
    profileId: 'system',
    metadata: { email: 'user@example.com' },
  });

  assert.strictEqual(flow.status, 'pending');
  assert.match(flow.flowId, /^google-[a-z0-9]+-[a-f0-9]{32}$/);
  let poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.provider, 'google');
  assert.strictEqual(poll.email, 'user@example.com');
  assert.strictEqual(poll.profileId, 'system');

  flows.completeAuthFlow(flow.flowId, {
    metadata: { apisReady: true },
  });
  poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.status, 'complete');
  assert.strictEqual(poll.error, null);
  assert.strictEqual(poll.metadata.apisReady, true);
});

test('auth flow manager reports provider-specific aliases without changing the base shape', () => {
  const flow = flows.createAuthFlow({
    provider: 'slack',
    principal: 'U123',
    metadata: { team: 'Example Team', teamId: 'T123' },
  });

  flows.failAuthFlow(flow.flowId, 'owner identity missing');
  const poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.status, 'error');
  assert.strictEqual(poll.provider, 'slack');
  assert.strictEqual(poll.principal, 'U123');
  assert.strictEqual(poll.user, 'U123');
  assert.strictEqual(poll.team, 'Example Team');
  assert.strictEqual(poll.teamId, 'T123');
  assert.match(poll.error, /owner identity/);
});

// (GitHub accounts design): `listAuthFlows(provider)` is the ONE read a boot
// reconciler uses. It must return CLONES (never a mutable global reference) and only the requested
// provider's flows — the same contract the frozen `getAuthFlow` already has.
test('listAuthFlows returns clones of ONE provider only, keeping other providers untouched', () => {
  const github = flows.createAuthFlow({ provider: 'github', metadata: { machineId: 'M1' } });
  flows.createAuthFlow({ provider: 'google', metadata: { machineId: 'M1' } });
  flows.createAuthFlow({ provider: 'slack' });

  const listed = flows.listAuthFlows('github');
  assert.strictEqual(listed.length, 1);
  assert.strictEqual(listed[0].flowId, github.flowId);

  // A clone: mutating what the caller was handed cannot touch the live flow.
  listed[0].status = 'mutated';
  listed[0].metadata.machineId = 'MUTATED';
  assert.strictEqual(flows.getAuthFlow(github.flowId).status, 'pending');
  assert.strictEqual(flows.getAuthFlow(github.flowId).metadata.machineId, 'M1');

  assert.strictEqual(flows.listAuthFlows('google').length, 1);
  assert.strictEqual(flows.listAuthFlows('github').length, 1);
  assert.deepStrictEqual(flows.listAuthFlows('unknown-provider'), []);
  assert.deepStrictEqual(flows.listAuthFlows(''), []);
});
