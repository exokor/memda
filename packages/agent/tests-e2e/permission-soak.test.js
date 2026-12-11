'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');
const { PermissionRulesStore, clearMemoryRules } = require('../coding/permission-rules-store');

test('200 mixed permission replies stay scoped and drain every pending request', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const kv = new Map();
  const store = new PermissionRulesStore({
    brain: {
      getKv(key) { return kv.get(key) || ''; },
      setKv(key, value) { kv.set(key, value); },
    },
  });
  const service = new PermissionService({ rulesStore: store, timeoutMs: -1 });
  const roots = ['/tmp/soak-a', '/tmp/soak-b', '/tmp/soak-c'];
  const pending = [];
  for (let i = 0; i < 200; i += 1) {
    const sessionId = `soak-${i}`;
    const root = roots[i % roots.length];
    const promise = service.ask({
      sessionId,
      permission: 'bash',
      pattern: `soak-cmd-${i} *`,
      tool: 'run_shell',
      metadata: { projectRoot: root, command: `soak-cmd-${i} --value ${i}`, commandTokens: [`soak-cmd-${i}`, '--value', String(i)] },
    });
    const request = service.list({ sessionId })[0];
    pending.push({ i, root, request, promise });
  }
  for (const item of pending) {
    const choice = item.i % 4;
    const reply = choice === 0 ? 'allow_once'
      : (choice === 1 ? 'allow_always_project' : (choice === 2 ? 'allow_always_user' : 'reject'));
    assert.equal(service.reply({ requestId: item.request.id, reply }), true);
  }
  const results = await Promise.all(pending.map((item) => item.promise));
  assert.equal(results.filter((result) => result.decision === 'allow').length, 150);
  assert.equal(service.list().length, 0);

  const projectRule = pending.find((item) => item.i % 4 === 1);
  assert.ok(store.findAlways({ projectRoot: projectRule.root, permission: 'bash', pattern: `soak-cmd-${projectRule.i} *`, tool: 'run_shell' }));
  const otherRoot = roots.find((root) => root !== projectRule.root);
  assert.equal(store.findAlways({ projectRoot: otherRoot, permission: 'bash', pattern: `soak-cmd-${projectRule.i} *`, tool: 'run_shell' }), null);

  const userRule = pending.find((item) => item.i % 4 === 2);
  assert.ok(store.findAlways({ projectRoot: otherRoot, permission: 'bash', pattern: `soak-cmd-${userRule.i} *`, tool: 'run_shell' }));
});
