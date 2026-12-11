'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createControlSnapshot } = require('../lib/control-snapshot');

test('control snapshot publishes immutable settings and permission rules by generation', () => {
  const store = createControlSnapshot();
  const source = {
    settings: { ui_pinned_sessions: ['a'], feature_enabled: true },
    permissionRules: [{ id: 1, tool_name: 'Bash', pattern: 'git', action: 'allow' }],
    permRules: [{ id: 2, rule: 'Bash(git:*)', list_type: 'allow', project: '__global__' }],
  };
  const published = store.publish(source, { source: 'read-service' });
  source.settings.ui_pinned_sessions.push('mutated');
  source.permissionRules[0].action = 'deny';
  source.permRules[0].rule = 'Bash(rm:*)';

  assert.equal(published.generation, 1);
  assert.deepEqual(store.getSetting('ui_pinned_sessions', []), ['a']);
  assert.equal(store.getPermissionRules()[0].action, 'allow');
  assert.equal(store.getPermRules({ listType: 'allow' })[0].rule, 'Bash(git:*)');
  assert.throws(() => store.getPermissionRules().push({}));
});

test('control snapshot applies db-owner acknowledgements without mutating prior generations', () => {
  const store = createControlSnapshot();
  const first = store.publish({
    settings: { ui_pinned_sessions: ['a'] },
    permissionRules: [{ id: 1, tool_name: '*', pattern: '*', action: 'ask' }],
  });

  store.applyCommittedMutation('setSetting', ['ui_pinned_sessions', ['a', 'b']]);
  assert.deepEqual(first.settings.ui_pinned_sessions, ['a']);
  assert.deepEqual(store.getSetting('ui_pinned_sessions', []), ['a', 'b']);
  assert.equal(store.status().generation, 2);

  const refresh = store.applyCommittedMutation('upsertPermissionRule', [{
    tool_name: 'Bash', pattern: 'npm test', action: 'allow', project_path: '*',
  }]);
  assert.equal(refresh.needsRefresh, true);
  assert.equal(store.status().dirty, true);
});

test('control snapshot returns cloned mutable settings to request handlers', () => {
  const store = createControlSnapshot();
  store.publish({
    settings: { ui_pinned_sessions: ['a'], queue_draft_one: { items: ['x'] } },
    permissionRules: [],
    permRules: [],
  });
  const value = store.getSetting('ui_pinned_sessions', []);
  value.push('b');
  assert.deepEqual(store.getSetting('ui_pinned_sessions', []), ['a']);

  const rows = store.getSettingsByPrefix('queue_draft_');
  rows[0].value.items.push('mutated');
  assert.deepEqual(store.getSetting('queue_draft_one', null), { items: ['x'] });
});

test('publishIfCurrent fences stale reads behind owner acknowledgements', () => {
  const store = createControlSnapshot();
  store.publish({ settings: { policy: 'old' } });
  const expectedGeneration = store.snapshot().generation;
  store.applyCommittedMutation('upsertPermissionRule', [{}]);
  const rejected = store.publishIfCurrent({ settings: { policy: 'stale' } }, { expectedGeneration });
  assert.equal(rejected.published, false);
  assert.equal(store.status().dirty, true);
  assert.equal(store.snapshot().generation, expectedGeneration + 1);
  const accepted = store.publishIfCurrent({ settings: { policy: 'current' } }, { expectedGeneration: store.snapshot().generation });
  assert.equal(accepted.published, true);
  assert.equal(store.getSetting('policy', ''), 'current');
  const staleAgain = store.publishIfCurrent({ settings: { policy: 'regressed' } }, { expectedGeneration });
  assert.equal(staleAgain.published, false);
  assert.equal(store.getSetting('policy', ''), 'current');
});
