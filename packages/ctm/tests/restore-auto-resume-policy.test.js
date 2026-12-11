'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveAutoResumeDeferredPolicy,
  selectAutoResumeDeferredIds,
} = require('../lib/resume-admission');

describe('restore auto-resume policy', () => {
  it('defaults to one priority session so restart does not wake idle hidden agents', () => {
    assert.deepEqual(resolveAutoResumeDeferredPolicy({}), {
      enabled: true,
      mode: 'priority',
      limit: 1,
      legacyAll: false,
    });
  });

  it('default drain selects only the most-recently-active priority id', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const policy = resolveAutoResumeDeferredPolicy({});
    // priorityIds simulates activation-first / recency ordering (server.js's
    // _restoreTaskPriorityIds): most-recently-active id first.
    const selected = selectAutoResumeDeferredIds(ids, ['d', 'b'], policy);
    assert.deepEqual(selected, ['d']);
  });

  it('CTM_AUTO_RESUME_DEFERRED_LIMIT still bounds the default exactly as before', () => {
    assert.deepEqual(resolveAutoResumeDeferredPolicy({ CTM_AUTO_RESUME_DEFERRED_LIMIT: '2' }), {
      enabled: true,
      mode: 'priority',
      limit: 2,
      legacyAll: false,
    });
    assert.deepEqual(resolveAutoResumeDeferredPolicy({ CTM_AUTO_RESUME_DEFERRED_LIMIT: '0' }), {
      enabled: false,
      mode: 'off',
      limit: 0,
      legacyAll: false,
    });
  });

  it('explicit-close exclusion is preserved (never re-enters the deferred id list)', () => {
    // Exclusion happens upstream (server.js's _sessionEligibleForAutoResumeDrain /
    // isSessionResumeBlocked filter) before deferredIds ever reaches the policy — the
    // policy contract here is that it never re-adds an id that isn't in deferredIds.
    const deferredIds = ['a', 'c']; // 'b' was explicitly closed and excluded upstream
    const policy = resolveAutoResumeDeferredPolicy({});
    const selected = selectAutoResumeDeferredIds(deferredIds, ['b', 'a'], policy);
    assert.deepEqual(selected, ['a']);
    assert.ok(!selected.includes('b'));
  });

  it('supports explicit off and legacy all modes', () => {
    assert.deepEqual(resolveAutoResumeDeferredPolicy({ CTM_AUTO_RESUME_DEFERRED: '0' }), {
      enabled: false,
      mode: 'off',
      limit: 0,
      legacyAll: false,
    });
    assert.deepEqual(resolveAutoResumeDeferredPolicy({ CTM_AUTO_RESUME_DEFERRED: 'all' }), {
      enabled: true,
      mode: 'all',
      limit: Infinity,
      legacyAll: true,
    });
  });

  it('supports bounded numeric and limit-based priority modes', () => {
    assert.deepEqual(resolveAutoResumeDeferredPolicy({ CTM_AUTO_RESUME_DEFERRED: '3' }), {
      enabled: true,
      mode: 'priority',
      limit: 3,
      legacyAll: false,
    });
    assert.deepEqual(resolveAutoResumeDeferredPolicy({
      CTM_AUTO_RESUME_DEFERRED: 'active',
      CTM_AUTO_RESUME_DEFERRED_LIMIT: '2',
    }), {
      enabled: true,
      mode: 'priority',
      limit: 2,
      legacyAll: false,
    });
  });

  it('selects prioritized ids first and preserves restore order for the rest', () => {
    const selected = selectAutoResumeDeferredIds(
      ['a', 'b', 'c', 'd'],
      ['c', 'a'],
      { enabled: true, mode: 'priority', limit: 3 }
    );
    assert.deepEqual(selected, ['c', 'a', 'b']);
  });

  it('returns every id in legacy all mode and none when disabled', () => {
    const ids = ['a', 'b', 'c'];
    assert.deepEqual(
      selectAutoResumeDeferredIds(ids, ['c'], { enabled: true, mode: 'all', limit: Infinity }),
      ['c', 'a', 'b']
    );
    assert.deepEqual(
      selectAutoResumeDeferredIds(ids, ['c'], { enabled: false, mode: 'off', limit: 0 }),
      []
    );
  });
});
