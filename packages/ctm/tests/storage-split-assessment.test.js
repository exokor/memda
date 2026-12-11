'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyStorageObject,
  buildStorageSplitAssessment,
} = require('../lib/storage-split-assessment');

test('storage objects are grouped into control and archive domains deterministically', () => {
  assert.equal(classifyStorageObject('settings'), 'control');
  assert.equal(classifyStorageObject('ctm_sessions'), 'control');
  assert.equal(classifyStorageObject('session_message_rows'), 'archive');
  assert.equal(classifyStorageObject('session_message_rows_fts_data'), 'archive');
  assert.equal(classifyStorageObject('runtime_events'), 'archive');
});

test('storage split remains blocked without refresh-copy replay evidence', () => {
  const result = buildStorageSplitAssessment({
    objects: [
      { name: 'settings', bytes: 100 },
      { name: 'session_message_rows', bytes: 900 },
    ],
    archiveGrowthCorrelation: 0.8,
  });
  assert.equal(result.recommendation, 'wait');
  assert.equal(result.decision.reason, 'prototype_measurements_missing');
  assert.deepEqual(result.bytesByDomain, { control: 100, archive: 900, other: 0 });
});

test('storage split proceeds only for material measured locality improvement', () => {
  const common = {
    objects: [{ name: 'settings', bytes: 100 }, { name: 'runtime_events', bytes: 900 }],
    archiveGrowthCorrelation: 0.72,
    baseline: { hotControlP95Ms: 50, residentPages: 10_000 },
  };
  const weak = buildStorageSplitAssessment({
    ...common,
    prototype: { hotControlP95Ms: 45, residentPages: 9_500 },
  });
  assert.equal(weak.recommendation, 'wait');
  assert.equal(weak.decision.reason, 'material_improvement_not_met');

  const material = buildStorageSplitAssessment({
    ...common,
    prototype: { hotControlP95Ms: 35, residentPages: 7_000 },
    crossDomainTransactions: ['commitConversationDelta'],
  });
  assert.equal(material.recommendation, 'proceed');
  /* timing-keep: not a timing verdict; the p95 is arithmetic over the injected baseline/prototype inputs, no clock is read */
  assert.ok(material.decision.hotControlP95ImprovementPct >= 20);
  assert.ok(material.decision.residentPagesImprovementPct >= 20);
  assert.equal(material.migrationContract, 'journal-outbox-by-generation');
});

test('weak archive-growth correlation blocks a split even when a prototype is faster', () => {
  const result = buildStorageSplitAssessment({
    objects: [],
    archiveGrowthCorrelation: 0.1,
    baseline: { hotControlP95Ms: 100, residentPages: 1000 },
    prototype: { hotControlP95Ms: 50, residentPages: 500 },
  });
  assert.equal(result.recommendation, 'wait');
  assert.equal(result.decision.reason, 'archive_growth_not_causal');
});
