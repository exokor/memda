'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  reduceResumeAttempt,
  resumePolicyForAttempt,
} = require('../lib/resume-attempt-state');
const {
  DEFAULT_PROBE_MAX_ATTEMPTS,
  DEFAULT_PROBE_T2_MAX_ATTEMPTS,
  evidenceProbeDecision,
} = require('../lib/resume-evidence-probe');

function attemptIn(phase) {
  const base = createResumeAttempt({
    sessionId: `phase-${phase}`,
    generation: 1,
    provider: 'codex',
    startedAt: 1,
  });
  return {
    ...base,
    phase,
    spawnedAt: phase === RESUME_PHASE.PREPARING ? 0 : 2,
    firstByteAt: [RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING, RESUME_PHASE.AWAITING_USER].includes(phase) ? 3 : 0,
    renderedFrameAt: [RESUME_PHASE.STREAMING, RESUME_PHASE.AWAITING_USER].includes(phase) ? 4 : 0,
    prompt: phase === RESUME_PHASE.AWAITING_USER
      ? { kind: 'choice', fingerprint: 'p1', promptKey: '1:1:p1', options: [] }
      : null,
  };
}

test('every active resume phase has a bounded progress source', () => {
  const events = {
    [RESUME_PHASE.PREPARING]: { type: RESUME_EVENT.SPAWNED, generation: 1, at: 10 },
    [RESUME_PHASE.SPAWNING]: { type: RESUME_EVENT.PTY_BYTES, generation: 1, at: 10, byteCount: 1 },
    [RESUME_PHASE.LOADING]: {
      type: RESUME_EVENT.VIEWPORT_SETTLED, generation: 1, at: 10, classification: 'unknown',
    },
    [RESUME_PHASE.STREAMING]: {
      type: RESUME_EVENT.VIEWPORT_SETTLED, generation: 1, at: 10, classification: 'unknown',
    },
  };
  for (const [phase, event] of Object.entries(events)) {
    const result = reduceResumeAttempt(attemptIn(phase), event);
    assert.ok(
      result.effects.some((effect) => effect.type.startsWith('arm_') || effect.type === 'probe_for_evidence'),
      `${phase} must retain an armed future action`,
    );
  }

  assert.equal(
    resumePolicyForAttempt(attemptIn(RESUME_PHASE.AWAITING_USER)).inputChannel,
    'prompt-navigation',
    'awaiting_user progresses through explicit human input and must not arm a repaint probe',
  );
});

test('probe scheduling retains a bounded progress source after tier one is spent', () => {
  const totalCap = DEFAULT_PROBE_MAX_ATTEMPTS + DEFAULT_PROBE_T2_MAX_ATTEMPTS;
  for (const phase of [RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING]) {
    const decision = evidenceProbeDecision({
      phase,
      paintedAt: 1,
      now: 10_000,
      probesSoFar: DEFAULT_PROBE_MAX_ATTEMPTS,
      lastProbeAt: 9_000,
    });
    assert.equal(Number.isFinite(decision.nextCheckMs), true, `${phase} must re-arm tier two`);
  }
  const capped = evidenceProbeDecision({
    phase: RESUME_PHASE.STREAMING,
    paintedAt: 1,
    now: 20_000,
    probesSoFar: totalCap,
    lastProbeAt: 1,
  });
  assert.equal(capped.reason, 'probe-cap-reached');
  assert.equal(Number.isFinite(capped.nextCheckMs), true, 'passive evidence remains observable after the probe cap');
});
