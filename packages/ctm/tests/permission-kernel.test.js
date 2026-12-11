'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createActionEnvelope,
  createDecisionPlan,
  mergeDecision,
  validateActionEnvelope,
  validateDecisionBinding,
} = require('@memda/shared/permission-kernel');

test('action envelopes are canonical, immutable, and do not retain environment secrets', () => {
  const first = createActionEnvelope({
    provider: 'Memda',
    tool: 'run_shell',
    command: 'npm test',
    cwd: '/workspace/project',
    projectRoot: '/workspace/project',
    env: { TOKEN: 'secret-value', PATH: '/usr/bin' },
    sessionId: 'session-1',
    callId: 'call-1',
    input: { command: 'npm test', cwd: '/workspace/project' },
  });
  const second = createActionEnvelope({
    callId: 'call-1',
    sessionId: 'session-1',
    env: { PATH: '/usr/bin', TOKEN: 'secret-value' },
    projectRoot: '/workspace/project',
    cwd: '/workspace/project',
    command: 'npm test',
    tool: 'run_shell',
    provider: 'memda',
    input: { cwd: '/workspace/project', command: 'npm test' },
  });

  assert.equal(first.actionHash, second.actionHash);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.environment), true);
  assert.equal(JSON.stringify(first).includes('secret-value'), false);
  assert.deepEqual(first.environment.map((entry) => entry.name), ['PATH', 'TOKEN']);
});

test('action envelope integrity detects tampering', () => {
  const envelope = createActionEnvelope({ provider: 'memda', tool: 'run_shell', command: 'git status' });
  assert.equal(validateActionEnvelope(envelope).valid, true);
  assert.deepEqual(validateActionEnvelope({ ...envelope, command: 'git push' }), {
    valid: false,
    reason: 'hash_mismatch',
  });
});

test('decision merging is monotonic and most restrictive wins', () => {
  assert.equal(mergeDecision('allow', 'ask'), 'ask');
  assert.equal(mergeDecision('ask', 'allow'), 'ask');
  assert.equal(mergeDecision('deny', 'allow'), 'deny');
  assert.equal(mergeDecision('ask', 'deny'), 'deny');
});

test('decision plans preserve trace and bind to the exact action', () => {
  const envelope = createActionEnvelope({
    provider: 'claude',
    tool: 'Bash',
    command: 'git status',
    cwd: '/workspace/project',
    projectRoot: '/workspace/project',
    sessionId: 'session-1',
  });
  const plan = createDecisionPlan({
    envelope,
    decision: 'allow',
    decidedBy: 'explicit-allow',
    reason: 'Matched project rule',
    trace: [{ gate: 'explicit-policy', outcome: 'allow', source: 'project-rule' }],
    scope: 'once',
  });

  assert.equal(Object.isFrozen(plan), true);
  assert.equal(plan.actionHash, envelope.actionHash);
  assert.deepEqual(plan.trace.map((entry) => entry.gate), ['explicit-policy']);
  assert.deepEqual(validateDecisionBinding(plan, envelope), { valid: true, reason: 'match' });

  const changed = createActionEnvelope({
    provider: 'claude',
    tool: 'Bash',
    command: 'git push',
    cwd: '/workspace/project',
    projectRoot: '/workspace/project',
    sessionId: 'session-1',
  });
  assert.deepEqual(validateDecisionBinding(plan, changed), {
    valid: false,
    reason: 'action_changed',
  });
});

test('expired and non-allow plans cannot authorize execution', () => {
  const envelope = createActionEnvelope({ provider: 'memda', tool: 'read_file', input: { path: '/tmp/a' } });
  const expired = createDecisionPlan({
    envelope,
    decision: 'allow',
    expiresAt: 100,
  });
  const ask = createDecisionPlan({ envelope, decision: 'ask' });

  assert.deepEqual(validateDecisionBinding(expired, envelope, { now: 101 }), {
    valid: false,
    reason: 'expired',
  });
  assert.deepEqual(validateDecisionBinding(ask, envelope), {
    valid: false,
    reason: 'not_allowed',
  });
});

test('decision metadata cannot override reserved authorization fields', () => {
  const envelope = createActionEnvelope({ provider: 'memda', tool: 'run_shell', command: 'git status' });
  const plan = createDecisionPlan({
    envelope,
    decision: 'allow',
    scope: 'once',
    actionHash: 'forged-hash',
    schemaVersion: 99,
  });

  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.actionHash, envelope.actionHash);
  assert.equal(plan.decision, 'allow');
  assert.equal(plan.scope, 'once');
});
