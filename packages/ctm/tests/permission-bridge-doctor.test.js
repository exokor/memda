'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPermissionBridgeDoctor } = require('../lib/permission-bridge-doctor');
const { getPermissionBridgeStats } = require('../lib/memda-action-plan-policy');
const {
  issueExecutionGrant,
  consumeExecutionGrant,
  resetExecutionGrantStats,
} = require('@memda/agent/coding/execution-grant');

test('permission bridge doctor proves compound coverage rather than asserting configuration', async () => {
  const before = getPermissionBridgeStats();
  const doctor = await buildPermissionBridgeDoctor();
  assert.equal(doctor.ok, true);
  assert.equal(doctor.schemaVersion, 2);
  assert.equal(doctor.checks.find((check) => check.id === 'synthetic_compound_coverage').status, 'ready');
  assert.deepEqual(
    doctor.checks.find((check) => check.id === 'synthetic_compound_coverage').coverage.map((entry) => entry.decision),
    ['allow', 'ask', 'allow'],
  );
  assert.deepEqual(getPermissionBridgeStats(), before, 'synthetic readiness probes must not alter live verdict counters');
  assert.ok(doctor.checks.find((check) => check.id === 'artifact_authority_pairing'));
  assert.equal(doctor.checks.find((check) => check.id === 'permission_reply_identity').status, 'ready');
  assert.equal(doctor.checks.find((check) => check.id === 'permission_wait_watchdog_contract').status, 'ready');
  assert.equal(doctor.checks.find((check) => check.id === 'open_orphan_permissions').status, 'ready');
});

test('permission bridge doctor reports orphan reconciliation debt without claiming an outage', async () => {
  const doctor = await buildPermissionBridgeDoctor({ orphanedPermissions: 3 });
  const check = doctor.checks.find((entry) => entry.id === 'open_orphan_permissions');
  assert.equal(doctor.ok, true);
  assert.equal(check.status, 'warning');
  assert.equal(check.count, 3);
});

test('permission bridge doctor reports runner-bound grant lifecycle counters', async () => {
  resetExecutionGrantStats();
  const scope = { tool: 'run_shell', input: { command: 'printf ok' }, cwd: '/tmp', projectRoot: '/tmp' };
  const grant = issueExecutionGrant(scope, { decisionId: 'decision-doctor', planHash: 'plan-doctor' });
  consumeExecutionGrant(grant, scope, { decisionId: 'decision-doctor', planHash: 'plan-doctor' });

  const doctor = await buildPermissionBridgeDoctor();
  assert.deepEqual(doctor.counters.executionGrants, {
    issued: 1,
    consumed: 1,
    rejected: 0,
    replayRejected: 0,
    runnerDivergence: 0,
  });
});
