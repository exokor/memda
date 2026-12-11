'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { validateDurableVerificationFact } = require('../lib/runtime-goal-verification-contract');

const check = (overrides = {}) => ({
  checkId: 'tests', requirementIds: ['req-tests'], projectRoot: '/workspace/example',
  command: 'npm test', resultRef: 'verification-result:tests', status: 'failed',
  exitCode: 1, outputDigest: 'a'.repeat(64), timestamp: '2026-08-14T00:00:00.000Z',
  signal: null, timedOut: false, truncated: false, ...overrides,
});

test('durable verification facts reject the old compact/untyped result', () => {
  assert.throws(() => validateDurableVerificationFact({ verificationId: 'legacy', attemptNo: 1,
    workspaceRevision: 2, status: 'failed', reason: 'command_failed', plan: {}, result: { exitCode: 1 } }),
  /verification\.required/);
});

test('durable verification facts require matching typed result and executed-check truth', () => {
  const fact = validateDurableVerificationFact({ verificationId: 'strict', attemptNo: 1,
    workspaceRevision: 2, status: 'failed', reason: 'command_failed', plan: { planId: 'plan-1' },
    result: { required: true, status: 'failed', reason: 'command_failed', planId: 'plan-1',
      workspaceRevision: 2, checks: [check()] } });
  assert.equal(fact.result.checks[0].exitCode, 1);
  assert.throws(() => validateDurableVerificationFact({ ...fact, status: 'not_run' }), /status must match/);
  assert.throws(() => validateDurableVerificationFact({ ...fact, workspaceRevision: 3 }), /revision must match/);
});

test('not-required and unavailable strict facts remain distinct', () => {
  assert.equal(validateDurableVerificationFact({ verificationId: 'neutral', attemptNo: 1,
    workspaceRevision: 2, status: 'not_run', reason: 'not_required', plan: {},
    result: { required: false, status: 'not_run', reason: 'not_required',
      planId: 'plan-neutral', workspaceRevision: 2, checks: [] } }).result.required, false);
  assert.equal(validateDurableVerificationFact({ verificationId: 'unavailable', attemptNo: 1,
    workspaceRevision: 2, status: 'not_run', reason: 'no_safe_verifier', plan: {},
    result: { required: true, status: 'not_run', reason: 'no_safe_verifier',
      planId: 'plan-source', workspaceRevision: 2, checks: [] } }).result.required, true);
});
