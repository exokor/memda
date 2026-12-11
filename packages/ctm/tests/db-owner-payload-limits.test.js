'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  DB_OWNER_PAYLOAD_LIMITS,
  boundedPayloadArray,
} = require('../lib/db-owner-payload-limits');

test('DB-owner receiver accepts payloads at the cap', () => {
  const rows = Array.from({ length: DB_OWNER_PAYLOAD_LIMITS.restoreIdentities }, (_, i) => i);
  assert.equal(boundedPayloadArray({ rows }, 'rows', rows.length), rows);
});

test('DB-owner receiver rejects oversized payloads with a typed error', () => {
  assert.throws(
    () => boundedPayloadArray({ rows: [1, 2, 3, 4] }, 'rows', 3),
    (error) => error.code === 'CTM_DB_OWNER_PAYLOAD_TOO_LARGE'
      && error.key === 'rows'
      && error.max === 3,
  );
});

test('bulk producers chunk to the receiver limits and integrity never full-scans on the writer', () => {
  const root = path.join(__dirname, '..');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const jobs = fs.readFileSync(path.join(root, 'lib', 'session-jobs.js'), 'utf8');
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');

  assert.match(server, /ids\.slice\(offset, offset \+ 64\)/);
  assert.match(server, /recentSessions\.slice\(batch \* 100, \(batch \+ 1\) \* 100\)/);
  assert.match(server, /recoverable\.slice\(offset, offset \+ 100\)/);
  assert.doesNotMatch(server, /_runCtmDbWorkerOp\('runSessionIntegrity'/);
  assert.match(jobs, /pendingMetadataUpdates\.splice\(0, 25\)/);
  assert.match(jobs, /pendingUpserts\.slice\(0, 3\)/);
  assert.match(jobs, /pendingUpserts\.splice\(0, batch\.length\)/);
  assert.ok(
    jobs.indexOf("await runDbOwnerOp('persistJsonlReconciliationBatch', { upserts: batch")
      < jobs.indexOf('pendingUpserts.splice(0, batch.length)'),
    'reconciliation must retain the batch until the owner confirms persistence',
  );
  assert.match(jobs, /orphanBakIds\.slice\(offset, offset \+ 100\)/);
  assert.match(worker, /boundedPayloadArray\(payload, 'sourceIds', 1\)/);
  assert.match(worker, /'transcripts',\s*DB_OWNER_PAYLOAD_LIMITS\.memdaTranscripts/);
});

test('bounded maintenance redrives only after releasing the writer slice', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /if \(result\?\.hasMore\) scheduleContinuation\(1000\)/);
  assert.match(server, /priority: 'low'/);
  assert.match(server, /coalesceKey: `bounded-prune:\$\{op\}`/);
  assert.match(server, /if \(_underTransientLoadSurge\(\)\)/);
});
