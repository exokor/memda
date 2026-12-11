'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildShadowRuntimeApprovalId,
} = require('../lib/shadow-runtime-approval');
const runtimeApprovals = require('../lib/runtime-approval-recorder');
const db = require('../db');

test('shadow approval identity is unique per process epoch and prompt occurrence', () => {
  const base = {
    sessionId: 'session-1',
    serverStartedAt: 1000,
    fingerprint: 'same-provider-prompt',
  };
  const first = buildShadowRuntimeApprovalId({ ...base, sequence: 1 });
  const repeated = buildShadowRuntimeApprovalId({ ...base, sequence: 2 });
  const afterRestart = buildShadowRuntimeApprovalId({ ...base, serverStartedAt: 2000, sequence: 1 });

  assert.match(first, /^shadow:/);
  assert.notEqual(first, repeated, 'a later identical provider prompt is a new approval occurrence');
  assert.notEqual(first, afterRestart, 'a surviving prompt redetected after restart gets a fresh identity');
  assert.equal(first, buildShadowRuntimeApprovalId({ ...base, sequence: 1 }), 'one occurrence is deterministic');
});

test('shadow approval identity is bounded and rejects incomplete identity inputs', () => {
  assert.equal(buildShadowRuntimeApprovalId({ sessionId: '', serverStartedAt: 1, sequence: 1, fingerprint: 'fp' }), '');
  assert.equal(buildShadowRuntimeApprovalId({ sessionId: 's', serverStartedAt: 0, sequence: 1, fingerprint: 'fp' }), '');
  assert.equal(buildShadowRuntimeApprovalId({ sessionId: 's', serverStartedAt: 1, sequence: 0, fingerprint: 'fp' }), '');
  assert.equal(buildShadowRuntimeApprovalId({ sessionId: 's', serverStartedAt: 1, sequence: 1, fingerprint: '' }), '');
  assert.ok(buildShadowRuntimeApprovalId({
    sessionId: 's'.repeat(500),
    serverStartedAt: 1,
    sequence: 1,
    fingerprint: 'f'.repeat(1000),
  }).length <= 220);
});

test('boot expires abandoned shadow approvals after the owner worker starts and before mutation bridges arm', () => {
  assert.equal(typeof db.DB_OWNER_MUTATION_ACTIONS.expirePendingShadowRuntimeApprovalsBefore, 'function');

  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('function _prepareDbOwnerAndArm()');
  const end = source.indexOf('\nfunction ', start + 1);
  assert.ok(start >= 0 && end > start, 'boot owner setup function must exist');

  const body = source.slice(start, end);
  const workerStart = body.indexOf('await worker.start()');
  const expireAction = body.indexOf('expireAbandonedShadowApprovals(');
  const configureBridge = body.indexOf('dbModule.configureOwnerMutations(');
  assert.ok(workerStart >= 0, 'owner worker must start during boot');
  assert.ok(expireAction > workerStart, 'reconciliation must run on the started owner worker');
  assert.ok(configureBridge > expireAction, 'reconciliation must finish before live mutation bridges are armed');
});

test('process-wide allocator feeds one session episode registry instead of disposable buffer counters', () => {
  const first = runtimeApprovals.nextShadowRuntimeApprovalId('session', 1000, 'prompt');
  const second = runtimeApprovals.nextShadowRuntimeApprovalId('session', 1000, 'prompt');
  assert.notEqual(first, second);

  const approvals = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals.js'), 'utf8');
  const registry = fs.readFileSync(path.join(__dirname, '..', 'lib', 'shadow-approval-episode-registry.js'), 'utf8');
  assert.match(approvals, /createShadowApprovalEpisodeRegistry/);
  assert.match(approvals, /nextShadowRuntimeApprovalId\([\s\S]{0,120}sessionId, getServerStartedAt\(\), fingerprint/);
  assert.match(registry, /prior\.fingerprint === fingerprint/);
  assert.doesNotMatch(approvals, /buf\.runtimeApprovalSequence/);
});

test('startup reconciliation uses the owner worker and degrades without failing boot', async () => {
  const calls = [];
  const logs = [];
  const worker = {
    async request(...args) {
      calls.push(args);
      return { expired: 2 };
    },
  };
  assert.deepEqual(await runtimeApprovals.expireAbandonedShadowApprovals(worker, 1234, {
    log: (message) => logs.push(message),
    warn: (message) => logs.push(message),
  }), { expired: 2 });
  assert.deepEqual(calls, [[
    'runDbMutation',
    { action: 'expirePendingShadowRuntimeApprovalsBefore', args: [1234, 1234] },
    { timeoutMs: 10_000, priority: 'high' },
  ]]);
  assert.match(logs[0], /expired 2 abandoned shadow approval/);

  const warnings = [];
  const deferred = await runtimeApprovals.expireAbandonedShadowApprovals({
    request: async () => { throw new Error('owner unavailable'); },
  }, 1234, { log() {}, warn: (message) => warnings.push(message) });
  assert.deepEqual(deferred, { expired: 0, deferred: true });
  assert.match(warnings[0], /owner unavailable/);
});
