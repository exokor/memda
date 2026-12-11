'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  conversationFreshnessRetryReason,
} = require('../lib/conversation-freshness-retry');

test('freshness retry reasons stay bounded instead of recursively embedding scheduler labels', () => {
  let reason = 'memda-history-migration';
  for (let index = 0; index < 100; index += 1) {
    reason = conversationFreshnessRetryReason(reason, 'debt-recorded');
  }
  assert.equal(reason, 'memda-history-migration:debt-recorded');
  assert.ok(Buffer.byteLength(reason, 'utf8') < 128);
});

test('freshness retry reasons sanitize arbitrary diagnostic text to stable codes', () => {
  assert.equal(
    conversationFreshnessRetryReason(
      ' migration failed:PRIVATE transcript text that must not become a scheduler key ',
      'drain failed',
    ),
    'migration-failed:drain-failed',
  );
});

test('a permanent missing-file result is not outstanding freshness work and logs once per process', () => {
  const {
    isOutstandingImportResult,
    logPermanentImportSkips,
  } = require('../lib/conversation-freshness-retry');
  const permanent = { sourceId: '66aa2a9a-0000', imported: false, reason: 'missing-file', permanent: true };
  assert.equal(isOutstandingImportResult(permanent), false);
  assert.equal(isOutstandingImportResult({ ...permanent, permanent: undefined }), true);
  assert.equal(isOutstandingImportResult({ sourceId: 'x', imported: false, error: 'boom' }), true);
  assert.equal(isOutstandingImportResult({ sourceId: 'x', imported: true }), false);
  const lines = [];
  logPermanentImportSkips([permanent], 'conversation-focus-source-seed', (l) => lines.push(l));
  logPermanentImportSkips([permanent], 'conversation-focus-source-seed', (l) => lines.push(l));
  assert.deepEqual(lines, [
    '[targeted-import] conversation-focus-source-seed: 66aa2a9a: missing-file (permanent; debt cleared)',
  ]);
});

test('server.js debt bookkeeping and the completed verdict both use the permanent-aware predicate', () => {
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.equal((src.match(/some\(isOutstandingImportResult\)/g) || []).length, 1);
  assert.match(src, /const importFailed = importResultOwesRetry\(r\)/);
  assert.match(src, /filter\(isOutstandingImportResult\)/);
  assert.match(src, /skipped: 'missing-file'/);
});

test('verdict: a permanent missing-file result owes no retry (no debt, no drain); a real failure does', () => {
  const { importResultOwesRetry } = require('../lib/conversation-freshness-retry');
  const base = { imported: 0, failed: 0, missing: 0, hasMore: false };
  const gone = { ...base, permanent: 1, completed: true, skipped: 'missing-file',
    results: [{ sourceId: 's', imported: false, reason: 'missing-file', permanent: true }] };
  assert.equal(importResultOwesRetry(gone), false);
  assert.equal(importResultOwesRetry({ ...base, failed: 1, results: [{ sourceId: 's', error: 'boom' }] }), true);
  assert.equal(importResultOwesRetry({ ...base, missing: 1, results: [{ sourceId: 's', reason: 'no-agent-session' }] }), true);
  assert.equal(importResultOwesRetry({ ...base, results: [{ sourceId: 's', reason: 'missing-file' }] }), true);
});

test('classifyPermanentFault treats ENOENT and ENOTDIR as missing-file', () => {
  const { classifyPermanentFault } = require('../lib/conversation-source-registry');
  assert.equal(classifyPermanentFault({ code: 'ENOENT' }), 'missing-file');
  assert.equal(classifyPermanentFault({ code: 'ENOTDIR' }), 'missing-file');
  assert.equal(classifyPermanentFault({ code: 'EACCES' }), null);
});

test('the superseded-source skip counts as outstanding (owes a freshness retry): non-permanent, not imported, has a reason', () => {
  const { supersededResult } = require('../lib/memda-import-source-authority');
  const { isOutstandingImportResult, importResultOwesRetry } = require('../lib/conversation-freshness-retry');
  const skipped = supersededResult();
  assert.equal(isOutstandingImportResult(skipped), true);
  assert.equal(importResultOwesRetry({ failed: 0, missing: 0, results: [skipped] }), true);
});
