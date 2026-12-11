'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApprovalPolicyRevision } = require('../lib/approval-policy-revision');

test('configured control snapshot makes current revision zero-I/O and fails closed while dirty', async () => {
  let dbReads = 0;
  const policy = createApprovalPolicyRevision({
    dbModule: {
      getSetting: () => { dbReads += 1; throw new Error('synchronous setting DB read forbidden'); },
      listPermRules: () => { dbReads += 1; throw new Error('synchronous rule DB read forbidden'); },
    },
  });
  let snapshot = {
    dirty: false,
    settings: { approval_blocklist_enabled: true, approval_blocklist_config: null },
    permRules: [{ rule: 'Bash(ls:*)', list_type: 'allow', scope: 'global', project: '__global__' }],
  };
  policy.setSnapshotReader(() => snapshot);
  assert.match(policy.current(), /^[a-f0-9]{64}$/);
  assert.match((await policy.hardFloor({ command: 'ls /tmp' }, {}, {})).revision, /^[a-f0-9]{64}$/);
  assert.equal(dbReads, 0);
  snapshot = { ...snapshot, dirty: true };
  assert.equal(policy.current(), '');
});

test('permission revision preserves matcher-significant row order and ignores counters', () => {
  const policy = createApprovalPolicyRevision({ dbModule: { getSetting: (key, fallback) => fallback, listPermRules: () => [] } });
  const left = { rule: 'Bash(ls:*)', list_type: 'allow', scope: 'global', project: '__global__', id: 1, created_at: 'old' };
  const right = { rule: 'Bash(ls:*)', list_type: 'deny', scope: 'global', project: '__global__', id: 2, created_at: 'new' };
  let snapshot = { dirty: false, settings: {}, permRules: [left, right] };
  policy.setSnapshotReader(() => snapshot);
  const ordered = policy.current();
  snapshot = { ...snapshot, permRules: [{ ...left, id: 99, created_at: 'changed' }, right] };
  assert.equal(policy.current(), ordered);
  snapshot = { ...snapshot, permRules: [right, left] };
  assert.notEqual(policy.current(), ordered);
});
