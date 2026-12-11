'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shellSandbox = require('../coding/shell-sandbox');
const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');
const { structuredGrantGate } = require('../tools/shell-denial');

function assertEnvelope(result, verdictClass, options) {
  assert.equal(result.class, verdictClass);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
  assert.deepEqual(result.approval_options, options);
  assert.equal(typeof result.guidance, 'string');
  assert.ok(result.guidance.length > 0);
}

test.afterEach(() => clearPendingPermissions());

test('floor and rule-deny outcomes carry class-keyed non-allow envelopes', async () => {
  const floor = await new PermissionService().authorize({
    sessionId: 'envelope-floor', tool: 'run_shell', input: { command: 'sudo ls' }, cwd: '/tmp', projectRoot: '/tmp',
  });
  assertEnvelope(floor, 'floor', []);

  const matchedRule = { permission: 'bash', pattern: 'git push *', action: 'deny' };
  const ruleDeny = await new PermissionService({
    evaluatePermission: async () => ({
      decision: 'deny', source: 'rules', class: 'rule_deny', reason: 'explicit deny', matchedRule,
    }),
  }).authorize({
    sessionId: 'envelope-rule', tool: 'run_shell', input: { command: 'git push origin main' }, cwd: '/tmp', projectRoot: '/tmp',
  });
  assertEnvelope(ruleDeny, 'rule_deny', []);
  assert.deepEqual(ruleDeny.matched_rule, matchedRule);
});

test('headless ask classes remain distinct when no sandbox can contain them', async () => {
  const originalAvailable = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => false;
  try {
    const heuristic = await new PermissionService({
      timeoutMs: 0,
      evaluatePermission: async () => ({ decision: 'ask', source: 'heuristic', class: 'heuristic_ask', reason: 'wrapper approval' }),
    }).authorize({
      sessionId: 'envelope-heuristic', tool: 'run_shell', input: { command: `python3 -c 'print(1)'` }, cwd: '/tmp', projectRoot: '/tmp', headless: true,
    });
    assertEnvelope(heuristic, 'heuristic_ask', ['allow_once', 'deny']);

    const unlisted = await new PermissionService({
      timeoutMs: 0,
      evaluatePermission: async () => ({ decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'unknown command' }),
    }).authorize({
      sessionId: 'envelope-unlisted', tool: 'run_shell', input: { command: 'custom-safe-command' }, cwd: '/tmp', projectRoot: '/tmp', headless: true,
    });
    assert.equal(unlisted.class, 'unlisted_ask');
    assert.equal(Array.isArray(unlisted.approval_options), true);
    assert.equal(typeof unlisted.guidance, 'string');
  } finally {
    shellSandbox.sandboxAvailable = originalAvailable;
  }
});

test('destructive and grant-gate envelopes expose their exact class', async () => {
  const destructive = await new PermissionService({ timeoutMs: 0 }).authorize({
    sessionId: 'envelope-destructive', tool: 'run_shell', input: { command: 'rm old.txt' }, cwd: '/tmp', projectRoot: '/tmp', headless: true,
  });
  assertEnvelope(destructive, 'destructive_ask', ['allow_once', 'deny']);
  assertEnvelope(structuredGrantGate({ command: 'custom-safe-command', grantReason: 'no_grant' }), 'grant_gate', ['allow_once', 'deny']);
});

test('permission service contains no prose-regex verdict classification', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'coding', 'permission-service.js'), 'utf8');
  assert.doesNotMatch(source, /\/forbidden\/\.test/);
});
