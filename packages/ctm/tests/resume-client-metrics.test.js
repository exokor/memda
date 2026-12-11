'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  ResumeClientMetricRollup,
  sanitizeResumeClientMetric,
  classifyGeometryAudit,
} = require('../lib/resume-client-metrics');

test('resume metric sanitizer retains bounded outcome and switch attribution', () => {
  assert.deepEqual(sanitizeResumeClientMetric({
    metric: 'ctm_switch_time_to_paint',
    sessionId: 'session-1',
    ms: 17.8,
    l0Outcome: 'hit',
    switchPath: 'delta',
    hotRejectReason: 'truncated',
  }), {
    metric: 'ctm_switch_time_to_paint',
    sessionId: 'session-1',
    ms: 18,
    l0Outcome: 'hit',
    switchPath: 'delta',
    hotRejectReason: 'truncated',
    kind: '',
    gates: [],
  });
});

test('resume metric sanitizer rejects unknown metrics and enum values', () => {
  assert.equal(sanitizeResumeClientMetric({ metric: 'arbitrary', sessionId: 's', ms: 1 }), null);
  const row = sanitizeResumeClientMetric({
    metric: 'ctm_resume_time_to_pixels', sessionId: 's', ms: 1,
    l0Outcome: 'surprise', switchPath: 'surprise', hotRejectReason: '<unsafe>',
  });
  assert.equal(row.l0Outcome, 'unreported');
  assert.equal(row.switchPath, 'unreported');
  assert.equal(row.hotRejectReason, 'unreported');
});

test('input and prompt metrics preserve truthful unlock dimensions', () => {
  assert.deepEqual(sanitizeResumeClientMetric({
    metric: 'ctm_resume_time_to_prompt',
    sessionId: 'resume-prompt',
    ms: 1523,
    l0Outcome: 'miss',
    switchPath: 'deferred',
    hotRejectReason: 'parked',
    busyOnArrival: false,
    cold: true,
    unlockSource: 'prompt',
    awaitingUserMs: 417,
  }), {
    metric: 'ctm_resume_time_to_prompt',
    sessionId: 'resume-prompt',
    ms: 1523,
    l0Outcome: 'miss',
    switchPath: 'deferred',
    hotRejectReason: 'parked',
    kind: '',
    gates: [],
    busyOnArrival: false,
    cold: true,
    unlockSource: 'prompt',
    awaitingUserMs: 417,
  });
});

test('coalesced switches and refusal/deadline diagnostics are accepted', () => {
  const coalesced = sanitizeResumeClientMetric({
    metric: 'ctm_switch_time_to_paint',
    sessionId: 'switch-1',
    ms: 24,
    l0Outcome: 'hit',
    switchPath: 'coalesced',
    hotRejectReason: 'unrecorded',
    cold: false,
  });
  assert.equal(coalesced.switchPath, 'coalesced');
  assert.equal(coalesced.hotRejectReason, 'unrecorded');
  assert.equal(coalesced.cold, false);

  assert.equal(sanitizeResumeClientMetric({
    metric: 'resume-input-refused',
    sessionId: 'switch-1',
    ms: 0,
    kind: 'escape',
    count: 7,
    inputKinds: ['key', 'paste', '<unsafe>'],
    firstAt: 100,
    lastAt: 160,
  }).kind, 'escape');
  assert.deepEqual(sanitizeResumeClientMetric({
    metric: 'resume-input-refused',
    sessionId: 'switch-1',
    ms: 60,
    count: 7,
    inputKinds: ['key', 'paste', '<unsafe>'],
    firstAt: 100,
    lastAt: 160,
  }), {
    metric: 'resume-input-refused', sessionId: 'switch-1', ms: 60,
    l0Outcome: 'unreported', switchPath: 'unreported', hotRejectReason: 'unreported',
    kind: '', gates: [], count: 7, inputKinds: ['key', 'paste', 'unsafe'], firstAt: 100, lastAt: 160,
  });
  assert.equal(sanitizeResumeClientMetric({
    metric: 'activation-deadline-cause',
    sessionId: 'switch-1',
    ms: 8100,
    kind: 'server-ack-pending',
  }).kind, 'server-ack-pending');
});

test('geometry audit flags a premature fallback commit that the fit had to correct (the big-font transient)', () => {
  // Committed 120x30 via the 250ms fallback (low confidence), fit corrected to 185x50, and the
  // WebGL canvas backing was 65% narrower than its CSS box → up-scaled ("big font").
  const g = classifyGeometryAudit({
    committedCols: 120, committedRows: 30, correctedCols: 185, correctedRows: 50,
    stretchPct: 54, stableCount: 1, fallbackUsed: true, renderer: 'canvas',
    containerW: 1480, containerH: 900,
  });
  assert.equal(g.deltaCols, 65);
  assert.equal(g.deltaRows, 20);
  assert.equal(g.corrected, true);
  assert.equal(g.stretched, true);
  assert.equal(g.premature, true);
  assert.equal(g.renderer, 'canvas');
});

test('geometry audit stays quiet for a healthy, stable, unstretched commit', () => {
  const g = classifyGeometryAudit({
    committedCols: 185, committedRows: 50, correctedCols: 185, correctedRows: 50,
    stretchPct: 0, stableCount: 2, fallbackUsed: false, renderer: 'dom',
  });
  assert.equal(g.corrected, false);
  assert.equal(g.stretched, false);
  assert.equal(g.premature, false);
});

test('geometry audit: a single-sample commit corrected by the fit is premature even without the fallback flag', () => {
  const g = classifyGeometryAudit({
    committedCols: 90, committedRows: 24, correctedCols: 185, correctedRows: 50,
    stretchPct: 0, stableCount: 1, fallbackUsed: false, renderer: 'dom',
  });
  assert.equal(g.corrected, true);
  assert.equal(g.premature, true); // stableCount < 2
});

test('geometry audit: stretch alone (no grid delta) is reported without being labelled premature', () => {
  const g = classifyGeometryAudit({
    committedCols: 185, committedRows: 50, correctedCols: 185, correctedRows: 50,
    stretchPct: 40, stableCount: 2, fallbackUsed: false, renderer: 'canvas',
  });
  assert.equal(g.corrected, false);
  assert.equal(g.stretched, true);
  assert.equal(g.premature, false);
});

test('geometry audit preserves the metrics-gate evidence (fractional cellH + metricsReady)', () => {
  // The unready-metrics commit renders cells at 19.04px where the settled value is 18.28px —
  // the classifier must keep the fraction and the gate verdict or the incident is invisible.
  const g = classifyGeometryAudit({
    committedCols: 185, committedRows: 48, correctedCols: 185, correctedRows: 50,
    stretchPct: 0, stableCount: 2, fallbackUsed: false, renderer: 'dom',
    containerW: 1464, containerH: 914, cellH: 19.04, metricsReady: false,
  });
  assert.equal(g.cellH, 19.04);
  assert.equal(g.metricsReady, false);
  assert.equal(g.corrected, true);
});

test('geometry audit cellH: absent, non-numeric, and out-of-range values collapse to 0; only strict-true metricsReady counts', () => {
  assert.equal(classifyGeometryAudit({}).cellH, 0);
  assert.equal(classifyGeometryAudit({}).metricsReady, false);
  assert.equal(classifyGeometryAudit({ cellH: 'tall', metricsReady: 'yes' }).cellH, 0);
  assert.equal(classifyGeometryAudit({ cellH: 'tall', metricsReady: 'yes' }).metricsReady, false);
  assert.equal(classifyGeometryAudit({ cellH: -3 }).cellH, 0);
  assert.equal(classifyGeometryAudit({ cellH: 5000 }).cellH, 0);
  assert.equal(classifyGeometryAudit({ cellH: 18.2812, metricsReady: true }).cellH, 18.28);
  assert.equal(classifyGeometryAudit({ cellH: 18.2812, metricsReady: true }).metricsReady, true);
});

test('geometry audit clamps hostile input and never throws', () => {
  const g = classifyGeometryAudit({
    committedCols: -5, committedRows: 'x', correctedCols: 1e9, correctedRows: null,
    stretchPct: -100, stableCount: NaN, fallbackUsed: 'yes', renderer: '<script>bad',
  });
  assert.equal(g.committedCols, 0);
  assert.equal(g.stretchPct, 0);
  assert.equal(g.fallbackUsed, false); // only strict true counts
  assert.equal(g.renderer, 'scriptbad'); // cleaned of unsafe chars
  assert.ok(Number.isFinite(g.correctedCols));
});

test('sanitizeResumeClientMetric accepts the geometry-audit metric and attaches a classified geometry block', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'terminal-activation-geometry-audit',
    sessionId: 'sess-9', ms: 0, switchPath: 'deferred',
    geometry: { committedCols: 120, committedRows: 30, correctedCols: 185, correctedRows: 50, stretchPct: 50, stableCount: 1, fallbackUsed: true },
  });
  assert.equal(row.metric, 'terminal-activation-geometry-audit');
  assert.ok(row.geometry, 'geometry block attached');
  assert.equal(row.geometry.premature, true);
  assert.equal(row.geometry.deltaCols, 65);
});

test('sanitizeResumeClientMetric accepts the dead-wheel-snapshot-request metric and still rejects unknown metrics', () => {
  const row = sanitizeResumeClientMetric({ metric: 'dead-wheel-snapshot-request', sessionId: 's1', ms: 0 });
  assert.ok(row, 'metric accepted');
  assert.equal(row.metric, 'dead-wheel-snapshot-request');
  assert.equal(sanitizeResumeClientMetric({ metric: 'unknown-metric', sessionId: 's1', ms: 0 }), null);
});


// The client posts readiness-violation beacons
// with predicate/obligation/oweAgeMs/paintAnchorAgeMs/appliedSeq/parked/atBottom, but the
// sanitizer silently dropped them, blinding the diagnostic. These fields must
// survive, additively and allowlisted, alongside the existing fixed-field shape.
test('readiness-violation diagnostic fields survive sanitization with correct types', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'readiness-violation',
    sessionId: 'session-1',
    ms: 12,
    predicate: 'viewport-empty',
    obligation: 'apply-unrendered',
    oweAgeMs: 15000,
    paintAnchorAgeMs: 12000,
    appliedSeq: 42,
    parked: true,
    atBottom: false,
  });
  assert.ok(row, 'readiness-violation must be a registered metric');
  assert.equal(row.predicate, 'viewport-empty');
  assert.equal(row.obligation, 'apply-unrendered');
  assert.equal(row.oweAgeMs, 15000);
  assert.equal(row.paintAnchorAgeMs, 12000);
  assert.equal(row.appliedSeq, 42);
  assert.equal(row.parked, true);
  assert.equal(row.atBottom, false);
  assert.equal(typeof row.predicate, 'string');
  assert.equal(typeof row.obligation, 'string');
  assert.equal(typeof row.oweAgeMs, 'number');
  assert.equal(typeof row.paintAnchorAgeMs, 'number');
  assert.equal(typeof row.appliedSeq, 'number');
  assert.equal(typeof row.parked, 'boolean');
  assert.equal(typeof row.atBottom, 'boolean');
});

test('unknown enums fall back to unreported, numeric fields clamp, non-boolean flags are omitted', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'readiness-violation',
    sessionId: 'session-1',
    ms: 1,
    predicate: 'zzz',
    obligation: 'zzz',
    oweAgeMs: -5,
    paintAnchorAgeMs: 999999999,
    appliedSeq: -3,
    parked: 'yes',
    atBottom: 1,
  });
  assert.ok(row);
  assert.equal(row.predicate, 'unreported');
  assert.equal(row.obligation, 'unreported');
  assert.equal(row.oweAgeMs, 0);
  assert.equal(row.paintAnchorAgeMs, 86400000);
  assert.equal(row.appliedSeq, 0);
  assert.equal('parked' in row, false, 'non-boolean parked is omitted, not coerced');
  assert.equal('atBottom' in row, false, 'non-boolean atBottom is omitted, not coerced');

  const appliedSeqHigh = sanitizeResumeClientMetric({
    metric: 'readiness-violation', sessionId: 'session-1', ms: 1, appliedSeq: 5e9,
  });
  assert.equal(appliedSeqHigh.appliedSeq, 1e9);

  // A metric without any of these fields must be byte-identical to today's shape —
  // no new keys appear unless present in the input.
  assert.deepEqual(sanitizeResumeClientMetric({
    metric: 'readiness-violation',
    sessionId: 'session-1',
    ms: 5,
  }), {
    metric: 'readiness-violation',
    sessionId: 'session-1',
    ms: 5,
    l0Outcome: 'unreported',
    switchPath: 'unreported',
    hotRejectReason: 'unreported',
    kind: '',
    gates: [],
  });
});

// The dominant hot-path veto — geometry authority
// lost on hide — was invisible because 'geometry-authority-pending' was not an accepted
// hotRejectReason, so it collapsed to 'unreported'. RED against base: today this
// normalizes away instead of round-tripping.
test('sanitizeResumeClientMetric accepts hotRejectReason:geometry-authority-pending', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'ctm_switch_time_to_paint',
    sessionId: 'session-1',
    ms: 12,
    switchPath: 'seed',
    hotRejectReason: 'geometry-authority-pending',
  });
  assert.ok(row);
  assert.equal(row.hotRejectReason, 'geometry-authority-pending');
});

// The age-expired activation transaction beacon. Caught by a live replay: the client emitted it
// but it was never registered here, so
// every expiry beacon 400'd at /api/diagnostics/client-health.
test('sanitizeResumeClientMetric accepts the activation-transaction-expired metric', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'activation-transaction-expired',
    sessionId: 'session-1',
    ms: 5000,
    kind: 'ready-ack-gap',
  });
  assert.ok(row, 'activation-transaction-expired must be a registered metric');
  assert.equal(row.metric, 'activation-transaction-expired');
  assert.equal(row.kind, 'ready-ack-gap');
});

// The grid-correction-preparing TTL failsafe.
// RED against base: before the failsafe this metric name is rejected outright (null).
test('sanitizeResumeClientMetric accepts the grid-correction-ttl-expired metric', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'grid-correction-ttl-expired',
    sessionId: 'session-1',
    ms: 1500,
    kind: '7',
  });
  assert.ok(row, 'grid-correction-ttl-expired must be a registered metric');
  assert.equal(row.metric, 'grid-correction-ttl-expired');
  assert.equal(row.kind, '7');
});

// The claim<->sample loop terminator.
// RED against base: before the terminator this metric name is rejected outright (null).
test('sanitizeResumeClientMetric accepts the sample-reclaim-exhausted metric', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'sample-reclaim-exhausted',
    sessionId: 'session-1',
    ms: 0,
    kind: 'remint',
  });
  assert.ok(row, 'sample-reclaim-exhausted must be a registered metric');
  assert.equal(row.metric, 'sample-reclaim-exhausted');
  assert.equal(row.kind, 'remint');
});

test('sanitizeResumeClientMetric accepts the sample-reclaim-exhausted metric with kind degraded', () => {
  const row = sanitizeResumeClientMetric({
    metric: 'sample-reclaim-exhausted',
    sessionId: 'session-1',
    ms: 0,
    kind: 'degraded',
  });
  assert.ok(row, 'sample-reclaim-exhausted must be a registered metric');
  assert.equal(row.kind, 'degraded');
});

test('rollup reports p50/p95 and path/outcome counts over the requested window', () => {
  const rollup = new ResumeClientMetricRollup({ limit: 10 });
  rollup.add({ metric: 'ctm_switch_time_to_paint', sessionId: 'a', ms: 10, switchPath: 'hot' }, 1000);
  rollup.add({ metric: 'ctm_switch_time_to_paint', sessionId: 'b', ms: 30, switchPath: 'delta' }, 2000);
  rollup.add({ metric: 'ctm_switch_time_to_paint', sessionId: 'c', ms: 50, switchPath: 'hot' }, 3000);
  const summary = rollup.summary({ sinceMs: 2500, now: 4000 });
  const metric = summary.metrics.ctm_switch_time_to_paint;
  assert.equal(metric.count, 2);
  assert.equal(metric.p50Ms, 30);
  assert.equal(metric.p95Ms, 50);
  assert.deepEqual(metric.switchPaths, { delta: 1, hot: 1 });
});
