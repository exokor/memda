'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_PROBE_DELAY_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_MAX_ATTEMPTS,
  DEFAULT_PROBE_T2_INTERVAL_MS,
  DEFAULT_PROBE_T2_MAX_ATTEMPTS,
  evidenceProbeDecision,
  resumeEvidenceProbeEnabled,
  resumeProbeEscalationEnabled,
  resumeProbeTelemetryEnabled,
} = require('../lib/resume-evidence-probe');

test('evidence probe is production opt-in', () => {
  assert.equal(resumeEvidenceProbeEnabled({}), false);
  assert.equal(resumeEvidenceProbeEnabled({ CTM_RESUME_EVIDENCE_PROBE: '1' }), true);
  assert.equal(resumeEvidenceProbeEnabled({ CTM_RESUME_EVIDENCE_PROBE: '0' }), false);
});

test('probe telemetry and escalation are default-on and only explicit zero disables them', () => {
  assert.equal(resumeProbeTelemetryEnabled({}), true);
  assert.equal(resumeProbeTelemetryEnabled({ CTM_RESUME_PROBE_TELEMETRY: '0' }), false);
  assert.equal(resumeProbeEscalationEnabled({}), true);
  assert.equal(resumeProbeEscalationEnabled({ CTM_RESUME_PROBE_ESCALATION: '0' }), false);
});

test('evidence probe decision covers every suppression branch', () => {
  const base = {
    phase: 'streaming',
    paintedAt: 1000,
    liveComposerSeenAt: null,
    now: 3000,
    probesSoFar: 0,
    lastProbeAt: 0,
  };
  assert.deepEqual(evidenceProbeDecision({ ...base, dialogOpen: true }), {
    probe: false, reason: 'dialog-open', nextCheckMs: null,
  });
  assert.deepEqual(evidenceProbeDecision({ ...base, liveComposerSeenAt: 2500 }), {
    probe: false, reason: 'have-evidence', nextCheckMs: null,
  });
  // No first-draw evidence yet — the child's event loop is not running, so a
  // probe would be discarded by the kernel. Suppressed, but NOT a permanent dead end: recheck at
  // the tier-1 cadence.
  assert.deepEqual(evidenceProbeDecision({ ...base, paintedAt: null }), {
    probe: false, reason: 'child-not-listening', nextCheckMs: DEFAULT_PROBE_DELAY_MS,
  });
  assert.deepEqual(evidenceProbeDecision({ ...base, now: 2000 }), {
    probe: false,
    reason: 'too-early',
    nextCheckMs: DEFAULT_PROBE_DELAY_MS - 1000,
  });
  assert.deepEqual(evidenceProbeDecision({
    ...base, probesSoFar: DEFAULT_PROBE_MAX_ATTEMPTS,
  }), {
    probe: false,
    reason: 'probe-budget-spent',
    nextCheckMs: DEFAULT_PROBE_T2_INTERVAL_MS,
    tier: 2,
  });
  assert.deepEqual(evidenceProbeDecision({
    ...base, probesSoFar: 1, lastProbeAt: 2500,
  }), {
    probe: false,
    reason: 'debounced',
    nextCheckMs: DEFAULT_PROBE_INTERVAL_MS - 500,
  });
  assert.deepEqual(evidenceProbeDecision(base), {
    probe: true, reason: 'probe-for-evidence', nextCheckMs: DEFAULT_PROBE_INTERVAL_MS,
  });
});

test('probe budget is bounded and the sixth decision never probes', () => {
  for (let attempts = 0; attempts < DEFAULT_PROBE_MAX_ATTEMPTS; attempts += 1) {
    assert.equal(evidenceProbeDecision({
      phase: 'streaming', paintedAt: 1, now: 10_000,
      probesSoFar: attempts, lastProbeAt: 0,
    }).probe, true);
  }
  assert.equal(evidenceProbeDecision({
    phase: 'streaming', paintedAt: 1, now: 10_000,
    probesSoFar: DEFAULT_PROBE_MAX_ATTEMPTS, lastProbeAt: 0,
  }).reason, 'probe-budget-spent');
});

test('spent tier-one budget re-arms slowly until the hard total cap', () => {
  assert.deepEqual(evidenceProbeDecision({
    phase: 'streaming', paintedAt: 1, now: 10_000,
    probesSoFar: DEFAULT_PROBE_MAX_ATTEMPTS, lastProbeAt: 9_500,
  }), {
    probe: false,
    reason: 'probe-budget-spent',
    nextCheckMs: DEFAULT_PROBE_T2_INTERVAL_MS,
    tier: 2,
  });

  assert.deepEqual(evidenceProbeDecision({
    phase: 'streaming', paintedAt: 1, now: 30_000,
    probesSoFar: DEFAULT_PROBE_MAX_ATTEMPTS, lastProbeAt: 10_000,
  }), {
    probe: true,
    reason: 'probe-for-evidence-t2',
    nextCheckMs: DEFAULT_PROBE_T2_INTERVAL_MS,
    tier: 2,
  });

  // The total 12-probe cap still stops issuing probes forever, but must not return
  // nextCheckMs:null while the attempt is live — a passively-observed 'have-evidence' resolution
  // must stay reachable.
  const cap = DEFAULT_PROBE_MAX_ATTEMPTS + DEFAULT_PROBE_T2_MAX_ATTEMPTS;
  assert.deepEqual(evidenceProbeDecision({
    phase: 'streaming', paintedAt: 1, now: 60_000,
    probesSoFar: cap, lastProbeAt: 40_000,
  }), {
    probe: false,
    reason: 'probe-cap-reached',
    nextCheckMs: DEFAULT_PROBE_T2_INTERVAL_MS,
    tier: 2,
  });
});

test('tier-two escalation can be disabled without changing tier-one behavior', () => {
  // (lib/resume-evidence-probe.js:57, pre-fix): this used to return nextCheckMs:null — a
  // permanent dead end. No further probes are issued (escalation stays off), but rechecking
  // must still happen.
  assert.deepEqual(evidenceProbeDecision({
    phase: 'streaming', paintedAt: 1, now: 10_000,
    probesSoFar: DEFAULT_PROBE_MAX_ATTEMPTS,
    escalationEnabled: false,
  }), {
    probe: false, reason: 'probe-budget-spent', nextCheckMs: DEFAULT_PROBE_T2_INTERVAL_MS,
  });
});

// No probe is written to the pty before
// first-draw evidence exists; probeUndeliv (via the 'child-not-listening' reason) increments
// instead, and this never happens while a probe is already applied — it can only fire while
// paintedAt is still null.
test('no-probe-before-listening — child-not-listening is suppressed at every retry until painted, never consumes the probe budget', () => {
  let decision = evidenceProbeDecision({
    phase: 'loading', paintedAt: null, now: 0, probesSoFar: 0, lastProbeAt: 0,
  });
  assert.equal(decision.probe, false);
  assert.equal(decision.reason, 'child-not-listening');
  assert.ok(decision.nextCheckMs > 0, 'must recheck later, never a dead end');

  // Rechecking repeatedly before paint never turns into a probe and never touches probesSoFar —
  // the caller (coordinator) never calls probeForEvidence for this decision at all.
  for (let i = 0; i < 20; i += 1) {
    decision = evidenceProbeDecision({
      phase: 'loading', paintedAt: null, now: i * DEFAULT_PROBE_DELAY_MS,
      probesSoFar: 0, lastProbeAt: 0,
    });
    assert.equal(decision.probe, false);
    assert.equal(decision.reason, 'child-not-listening');
  }

  // The instant paintedAt arrives, the SAME budget (0 probes spent) governs — proving suppression
  // truly never spent budget.
  const afterPaint = evidenceProbeDecision({
    phase: 'streaming', paintedAt: 5000, now: 5000 + DEFAULT_PROBE_DELAY_MS,
    probesSoFar: 0, lastProbeAt: 0,
  });
  assert.equal(afterPaint.probe, true);
  assert.equal(afterPaint.reason, 'probe-for-evidence');
});
