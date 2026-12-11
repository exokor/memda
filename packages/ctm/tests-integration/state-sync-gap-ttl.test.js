'use strict';

const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');

// The state-sync gap-TTL keyframe heal is RETIRED.
// It inferred "the server must be behind" from a client-side apply-pending timeout and asked for a keyframe
// unprompted -- exactly the heal-loop class this change deletes. A genuinely stalled apply
// pipeline is still surfaced, report-only, by runtime-14.js's
// `_terminalApplyPipelineStallSweep` (unchanged by this change). This file used to pin the
// gap-TTL machinery's behavior (RED-FIRST); it now pins that the machinery is
// gone and nothing replaced it with another self-directed keyframe request.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const indexHtmlSrc = readDashboardClientSource(path.join(__dirname, '..'));

test('_stateSyncGapTtlDecision no longer exists', () => {
  assert.doesNotMatch(indexHtmlSrc, /function\s+_stateSyncGapTtlDecision\s*\(/);
});

test('_evaluateStateSyncGapTtl no longer exists, and nothing calls it', () => {
  assert.doesNotMatch(indexHtmlSrc, /function\s+_evaluateStateSyncGapTtl\s*\(/);
  assert.doesNotMatch(indexHtmlSrc, /_evaluateStateSyncGapTtl\s*\(/);
});

test('STATE_SYNC_GAP_TTL_MS constant is gone (survives only as a retirement comment)', () => {
  assert.doesNotMatch(indexHtmlSrc, /const\s+STATE_SYNC_GAP_TTL_MS\s*=/);
});

test('the 1s readiness monitor no longer requests a keyframe with reason state-sync-gap-ttl', () => {
  const monitorStart = indexHtmlSrc.indexOf('function _sweepVisibleSessionReadinessAndPaint');
  const monitorEnd = indexHtmlSrc.indexOf('\nfunction ', monitorStart + 40);
  const monitorBody = indexHtmlSrc.slice(monitorStart, monitorEnd);
  assert.doesNotMatch(monitorBody, /state-sync-gap-ttl/);
  // The sibling infinite-wait deadline (geometry claim ack) is untouched by this change.
  assert.match(monitorBody, /if \(_evaluateGeometryClaimAckDeadline\(s, now\)\) keepRunning = true;/);
});

test('onRendered delegates pending settlement to the sequence owner', () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const rendered = extractFunctionSource(indexHtmlSrc, '_stateSyncFrameOnRendered', { kind: 'function' }).text;
  assert.match(rendered, /_settleStateSyncFrameApplyPending\(s, msg\);/);
});

test('server allowlist still has state-sync-gap-ttl-expired (a harmless leftover -- nothing sends it any more)', () => {
  const { METRICS, sanitizeResumeClientMetric } = require('../lib/resume-client-metrics');
  assert.ok(METRICS.has('state-sync-gap-ttl-expired'));
  const row = sanitizeResumeClientMetric({
    metric: 'state-sync-gap-ttl-expired', sessionId: 'sess-1', ms: 0, pendingMs: 10432,
  });
  assert.ok(row, 'metric must still be accepted if an old client build ever sent it');
  assert.equal(row.pendingMs, 10432);
});
