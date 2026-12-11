'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { PermissionService, clearPendingPermissions, WAIT_FOR_REPLY } = require('../coding/permission-service');
const permissionChecker = require('../tools/permission-checker');
const { expectedPermissionIntent } = require('@memda/shared/permission-intent');
const { waitFor } = require('../../../tools/wait-for');

test.afterEach(() => {
  clearPendingPermissions();
  permissionChecker.configure({ ctmUrl: '', ctmToken: '' });
  delete process.env.MEMDA_PERMISSION_TELEMETRY;
  delete process.env.MEMDA_UNLISTED_SANDBOX_FIRST;
});

test('service records each evaluated and terminal permission verdict once', async () => {
  const events = [];
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    registrationRequired: () => false,
    evaluatePermission: async () => ({
      decision: 'ask', source: 'heuristic', class: 'heuristic_ask', reason: 'wrapper',
      matchedRule: { permission: 'bash', pattern: 'python3 *', action: 'ask', source: 'test' },
    }),
    recordPermissionEvent: async (event) => { events.push(event); },
  });
  const pendingResult = service.authorize({
    sessionId: 'telemetry-ask',
    tool: 'run_shell',
    input: { command: `python3 -c 'print(1)'` },
    cwd: '/tmp',
    projectRoot: '/tmp',
  });
  // No deadline: the wait ends on the parked request the assertions below read, and the tier
  // hang guard bounds a request that never parks.
  const pending = await waitFor(
    () => service.list({ sessionId: 'telemetry-ask' })[0],
    { intervalMs: 5, label: 'telemetry-ask permission to park' },
  ).catch(() => undefined); /* expected: assert.ok below reports the park failure */
  assert.ok(pending);
  service.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: 'telemetry-resolution',
    expected: expectedPermissionIntent(pending.intent),
    decision: 'allow',
    mode: 'once',
  });
  await pendingResult;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(events.filter((event) => event.decision === 'ask').length, 1);
  assert.equal(events.filter((event) => event.decision === 'approved').length, 1);
  assert.equal(events.find((event) => event.decision === 'approved').requestId, pending.id);
});

test('telemetry flag off restores the legacy no-observer behavior', async () => {
  process.env.MEMDA_PERMISSION_TELEMETRY = '0';
  const events = [];
  const service = new PermissionService({
    evaluatePermission: async () => ({ decision: 'deny', source: 'rules', class: 'rule_deny', reason: 'policy rule' }),
    recordPermissionEvent: async (event) => { events.push(event); },
  });
  const result = await service.authorize({
    sessionId: 'telemetry-off', tool: 'run_shell', input: { command: 'git push origin main' }, cwd: '/tmp', projectRoot: '/tmp',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.decision, 'deny');
  assert.deepEqual(events, []);
});

test('telemetry failure never changes the permission verdict', async () => {
  const service = new PermissionService({
    evaluatePermission: async () => ({ decision: 'deny', source: 'rules', class: 'rule_deny', reason: 'policy rule' }),
    recordPermissionEvent: async () => { throw new Error('telemetry unavailable'); },
  });
  const result = await service.authorize({
    sessionId: 'telemetry-failure', tool: 'run_shell', input: { command: 'git push origin main' }, cwd: '/tmp', projectRoot: '/tmp',
  });
  assert.equal(result.decision, 'deny');
  assert.equal(result.class, 'rule_deny');
});

test('records the terminal headless verdict after an evaluated ask', async () => {
  process.env.MEMDA_UNLISTED_SANDBOX_FIRST = '0';
  const events = [];
  const service = new PermissionService({
    headlessPolicy: 'reject',
    evaluatePermission: async () => ({
      decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'approval required',
    }),
    recordPermissionEvent: async (event) => { events.push(event); },
  });
  const result = await service.authorize({
    sessionId: 'telemetry-headless',
    tool: 'run_shell',
    input: { command: 'custom-headless-command' },
    cwd: '/tmp',
    projectRoot: '/tmp',
    headless: true,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(result.decision, 'deny');
  assert.deepEqual(events.map((event) => event.decision), ['ask', 'deny']);
  assert.equal(events[1].source, 'headless');
  assert.equal(events[1].class, 'unlisted_ask');
});

test('records binding rejection as the terminal verdict', async () => {
  const events = [];
  const service = new PermissionService({
    evaluatePermission: async () => ({
      decision: 'allow', source: 'rules', class: 'allow', reason: 'allowed', actionHash: 'wrong-action',
    }),
    recordPermissionEvent: async (event) => { events.push(event); },
  });
  const result = await service.authorize({
    sessionId: 'telemetry-binding',
    tool: 'run_shell',
    input: { command: 'echo ok' },
    cwd: '/tmp',
    projectRoot: '/tmp',
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(result.decision, 'deny');
  assert.equal(result.class, 'grant_gate');
  assert.deepEqual(events.map((event) => event.decision), ['allow', 'deny']);
  assert.equal(events[1].source, 'binding');
  assert.equal(events[1].class, 'grant_gate');
});

test('HTTP telemetry reports non-success status as a failed write', async () => {
  const originalFetch = global.fetch;
  permissionChecker.configure({ ctmUrl: 'http://127.0.0.1:59999', ctmToken: '' });
  global.fetch = async () => ({ ok: false, status: 500 });
  try {
    const recorded = await permissionChecker.recordPermissionEvent({
      tool: 'run_shell', command: 'echo ok', decision: 'allow', sessionId: 'telemetry-http-error',
    });
    assert.equal(recorded, false);
  } finally {
    global.fetch = originalFetch;
  }
});
