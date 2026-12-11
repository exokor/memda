'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');
const {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  reduceResumeAttempt,
  resumePolicyForAttempt,
  serializeResumeAttempt,
} = require('../lib/resume-attempt-state');
const ResumeState = require('../public/js/resume-state');

function activeAttempt(phase) {
  let attempt = createResumeAttempt({ sessionId: 's1', generation: 1, provider: 'codex', startedAt: 1 });
  attempt = { ...attempt, phase, spawnedAt: 2, firstByteAt: 3, renderedFrameAt: 4 };
  return attempt;
}


test('hard ceiling terminalizes every non-dialog active phase as ready-but-degraded', () => {
  for (const phase of [RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING]) {
    const result = reduceResumeAttempt(activeAttempt(phase), {
      type: RESUME_EVENT.HARD_CEILING,
      generation: 1,
      at: 600_001,
    });
    assert.equal(result.attempt.phase, RESUME_PHASE.READY);
    assert.equal(result.attempt.inputReadyAt, 600_001);
    assert.equal(result.attempt.degraded?.reason, 'readiness_unverified');
    assert.deepEqual(result.effects.map((effect) => effect.type), [
      'cancel_all_timers', 'publish_resume_state',
    ]);
    const wire = serializeResumeAttempt(result.attempt);
    assert.equal(wire.inputReady, true);
    assert.equal(wire.detail.degraded, true);
    assert.equal(wire.detail.evidenceSrc, 'ceiling');
  }
});

test('hard ceiling expires a latched awaiting-user prompt: ready-but-degraded, composer input channel', () => {
  const attempt = {
    ...activeAttempt(RESUME_PHASE.AWAITING_USER),
    awaitingUserStartedAt: 100,
    awaitingUserMs: 0,
    prompt: { kind: 'choice', fingerprint: 'p1', promptKey: '1:1:p1', options: [] },
  };
  const result = reduceResumeAttempt(attempt, {
    type: RESUME_EVENT.HARD_CEILING,
    generation: 1,
    at: 600_001,
  });
  assert.equal(result.changed, true);
  assert.equal(result.attempt.phase, RESUME_PHASE.READY);
  assert.equal(result.attempt.degraded?.reason, 'readiness_unverified');
  assert.equal(result.attempt.prompt, null);
  assert.equal(result.attempt.awaitingUserMs, 599_901);
  assert.equal(resumePolicyForAttempt(result.attempt).inputChannel, 'composer');
});

test('degraded ready state keeps input enabled and displays honest chip copy', () => {
  const state = ResumeState.deriveResumeState({
    resuming: true,
    hasHistorySnapshot: true,
    meaningfulContent: true,
    resume: {
      schemaVersion: 2,
      generation: 1,
      revision: 2,
      phase: 'ready',
      inputReady: true,
      detail: { degraded: true, evidenceSrc: 'ceiling' },
    },
  });
  assert.equal(state.state, ResumeState.STATES.DEGRADED);
  assert.equal(state.inputEnabled, true);
  assert.equal(state.chipVisible, true);
  assert.equal(state.chipText, 'Ready — restoring history');
});

test('server ceiling executor never kills or blocks the PTY', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    // Marks every emitted-file seam with `// @@part …`; this slice needs the emitter's
    // statements contiguous, so drop the markers (they carry no assertion weight).
    .replace(/^\/\/ @@part .*\n/gm, '');
  const start = source.indexOf('function _fireResumeHardCeiling(');
  const end = source.indexOf('\n}\n\nconst _resumeLifecycleCoordinator', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /ptyProcess\?\.kill|markSessionResumeBlocked|type: 'resume-blocked'/);
  assert.match(body, /RESUME_EVENT\.HARD_CEILING/);
});

test('server ceiling anchor uses attempt time and reports the impossible fallback', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(source, '_armResumeHardCeiling', { kind: 'function' }).text;
  assert.match(body, /_resumeAttemptState\?\.startedAt/);
  assert.match(body, /resume-hard-ceiling-anchor-fallback/);
});

test('hard ceiling terminal outcome cannot re-arm over a 30-minute clock', () => {
  let attempt = activeAttempt(RESUME_PHASE.STREAMING);
  let rearmCount = 0;
  for (let minute = 10; minute <= 30; minute += 1) {
    const result = reduceResumeAttempt(attempt, {
      type: RESUME_EVENT.HARD_CEILING,
      generation: 1,
      at: minute * 60_000,
    });
    rearmCount += result.effects.filter((effect) => effect.type.startsWith('arm_')).length;
    attempt = result.attempt;
  }
  assert.equal(attempt.phase, RESUME_PHASE.READY);
  assert.equal(rearmCount, 0);
});
