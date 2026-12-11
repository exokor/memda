'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const Metrics = require('../lib/conversation-range-metrics');

test.beforeEach(() => Metrics.resetForTests());

test('range metrics expose named counters and metadata-only last-page evidence', () => {
  Metrics.recordAuthoritativePage({
    sessionId: 'metrics-session',
    status: 'ready',
    contentEpoch: 9,
    rangeEpoch: 3,
    sourceRowCount: 12,
    visibleRecordCount: 7,
    bytes: 4096,
    latencyMs: 14,
    totalMs: 19,
    queueMs: 5,
    queryMs: 6,
    renderMs: 8,
    requestId: 17,
    proofValid: true,
    lowerBound: { rowUuid: 'lower', orderKey: '0:lower', messageIndex: 1 },
    upperBound: { rowUuid: 'upper', orderKey: '0:upper', messageIndex: 12 },
    gapCount: 1,
  });
  Metrics.recordRangeReset('out-of-order-insert');
  Metrics.recordAnchorRestore('restored');

  const snapshot = Metrics.snapshot('metrics-session');
  assert.equal(snapshot.conversation_range_reset_total['out-of-order-insert'], 1);
  assert.equal(snapshot.conversation_append_reset_violation_total, 0);
  assert.equal(snapshot.conversation_authoritative_page_missing_row_uuid_total, 0);
  assert.equal(snapshot.conversation_silent_slice_attempt_total, 0);
  assert.equal(snapshot.conversation_summary_span_collision_total, 0);
  assert.equal(snapshot.conversation_snapshot_hwm_mismatch_total, 0);
  assert.equal(snapshot.conversation_page_source_rows.total, 12);
  assert.equal(snapshot.conversation_page_visible_records.total, 7);
  assert.equal(snapshot.conversation_page_bytes.max, 4096);
  assert.equal(snapshot.conversation_page_latency_ms.max, 14);
  assert.equal(snapshot.conversation_page_total_ms.max, 19);
  assert.equal(snapshot.conversation_page_queue_ms.max, 5);
  assert.equal(snapshot.conversation_page_query_ms.max, 6);
  assert.equal(snapshot.conversation_page_render_ms.max, 8);
  assert.equal(snapshot.conversation_anchor_restore_total.restored, 1);
  assert.equal(snapshot.lastProvidedPage.proofValid, true);
  assert.equal(snapshot.lastProvidedPage.requestId, 17);
  assert.equal(snapshot.lastProvidedPage.queueMs, 5);
  assert.equal(JSON.stringify(snapshot).includes('prompt text'), false);
});

test('range metrics count proof and invariant failures by cause', () => {
  Metrics.recordAuthoritativePage({
    sessionId: 'bad-page',
    proofValid: false,
    proofCause: 'source-equation',
    missingRowUuidCount: 2,
    summarySpanCollisionCount: 1,
    snapshotHwmMismatchCount: 1,
  });
  Metrics.recordCoverageProofReject('record-identity');
  Metrics.recordAppendResetViolation();
  Metrics.recordSilentSliceAttempt();

  const snapshot = Metrics.snapshot('bad-page');
  assert.equal(snapshot.conversation_coverage_proof_reject_total['source-equation'], 1);
  assert.equal(snapshot.conversation_coverage_proof_reject_total['record-identity'], 1);
  assert.equal(snapshot.conversation_authoritative_page_missing_row_uuid_total, 2);
  assert.equal(snapshot.conversation_summary_span_collision_total, 1);
  assert.equal(snapshot.conversation_snapshot_hwm_mismatch_total, 1);
  assert.equal(snapshot.conversation_append_reset_violation_total, 1);
  assert.equal(snapshot.conversation_silent_slice_attempt_total, 1);
});
