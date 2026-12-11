'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyRelinkRepairBatches,
  buildRelinkRepairBatches,
} = require('../lib/relink-repair-batches');

function tab(id, otherId) {
  return {
    ctm_session_id: id,
    verdict: 'cross_linked',
    details: { other_ctm_session_id: otherId },
  };
}

test('relink repair batching keeps symmetric pairs together under the receiver cap', () => {
  const audit = {
    tabs: [tab('a', 'b'), tab('c', 'd'), tab('b', 'a'), tab('d', 'c'), { ctm_session_id: 'clean', verdict: 'clean' }],
    summary: { cross_linked: 4 },
  };
  const batches = buildRelinkRepairBatches(audit, 2);
  assert.deepEqual(batches.map((batch) => batch.tabs.map((row) => row.ctm_session_id)), [
    ['a', 'b'],
    ['c', 'd'],
  ]);
  assert.ok(batches.every((batch) => batch.tabs.length <= 2));
});

test('relink repair batching carries unpaired cross-links forward for explicit skip reporting', () => {
  const batches = buildRelinkRepairBatches({ tabs: [tab('a', 'missing')] }, 100);
  assert.deepEqual(batches[0].tabs.map((row) => row.ctm_session_id), ['a']);
});

test('restore-scale audits are applied in receiver-safe batches and fully aggregated', async () => {
  const tabs = Array.from({ length: 230 }, (_, index) => tab(`tab-${index}`, `tab-${index ^ 1}`));
  const batchSizes = [];
  const result = await applyRelinkRepairBatches({ tabs, summary: { crossLinked: tabs.length } }, {
    maxTabs: 100,
    apply: async (audit) => {
      batchSizes.push(audit.tabs.length);
      return { fixed: audit.tabs.length, skipped: 0, actions: audit.tabs.map((row) => row.ctm_session_id) };
    },
  });

  assert.deepEqual(batchSizes, [100, 100, 30]);
  assert.equal(result.fixed, 230);
  assert.equal(result.actions.length, 230);
});

test('boot restore routes relink repair through the shared batching helper', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _restoreSessionsAsync()');
  const end = source.indexOf('const _startupTasks =', start);
  const restorePrefix = source.slice(start, end);
  assert.match(restorePrefix, /applyRelinkRepairBatches\(_relinkAudit/);
  assert.match(restorePrefix, /maxTabs:\s*DB_OWNER_PAYLOAD_LIMITS\.relinkAuditTabs/);
  assert.doesNotMatch(restorePrefix, /_runCtmDbWorkerOp\('applySafeRelinkRepairs',\s*\{ audit: _relinkAudit \}/);
});
