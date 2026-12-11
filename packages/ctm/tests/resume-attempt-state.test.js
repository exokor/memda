'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  legacyResumeFieldsForAttempt,
  releaseResumeAutoAnswerAttempt,
  reduceResumeAttempt,
  resolveResumeGeneration,
  resumePolicyForAttempt,
  serializeResumeAttempt,
} = require('../lib/resume-attempt-state');
const { PROMPT_REASK_WINDOW_MS } = require('../lib/prompt-instance-key');

test('a transient resume auto-answer miss releases the generation for retry', () => {
  const pending = Promise.resolve(false);
  const session = {
    _resumeAutoAnswerKey: '7:prompt-1',
    _resumeAutoAnswerGeneration: 7,
    _resumeAutoAnswerPromise: pending,
  };

  assert.equal(releaseResumeAutoAnswerAttempt(session, {
    key: '7:prompt-1', generation: 7, pending, applied: false,
  }), true);
  assert.equal(session._resumeAutoAnswerKey, '');
  assert.equal(session._resumeAutoAnswerGeneration, 0);
  assert.equal(session._resumeAutoAnswerPromise, null);
});

test('a completed or superseded resume auto-answer keeps its generation fence', () => {
  const pending = Promise.resolve(true);
  const completed = {
    _resumeAutoAnswerKey: '7:prompt-1',
    _resumeAutoAnswerGeneration: 7,
    _resumeAutoAnswerPromise: pending,
  };
  assert.equal(releaseResumeAutoAnswerAttempt(completed, {
    key: '7:prompt-1', generation: 7, pending, applied: true,
  }), false);
  assert.equal(completed._resumeAutoAnswerGeneration, 7);
  assert.equal(completed._resumeAutoAnswerPromise, null);

  const superseded = {
    _resumeAutoAnswerKey: '8:prompt-2',
    _resumeAutoAnswerGeneration: 8,
    _resumeAutoAnswerPromise: Promise.resolve(false),
  };
  assert.equal(releaseResumeAutoAnswerAttempt(superseded, {
    key: '7:prompt-1', generation: 7, pending, applied: false,
  }), false);
  assert.equal(superseded._resumeAutoAnswerGeneration, 8);
});

function beginLoading(overrides = {}) {
  const created = createResumeAttempt({
    sessionId: 'session-1',
    generation: 7,
    provider: 'claude',
    startedAt: 100,
    ...overrides,
  });
  const spawned = reduceResumeAttempt(created, {
    type: RESUME_EVENT.SPAWNED,
    generation: 7,
    at: 110,
  }).attempt;
  return reduceResumeAttempt(spawned, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 120,
    byteCount: 64,
  }).attempt;
}

test('normal and deferred launch generation candidates resolve with strict precedence', () => {
  assert.equal(resolveResumeGeneration(17), 17);
  assert.equal(resolveResumeGeneration(undefined, 23, 9), 23);
  assert.equal(resolveResumeGeneration(0, -1, 4), 4);
  assert.equal(resolveResumeGeneration('not-a-generation'), 1);
});

test('resume attempt moves from preparing through spawning to loading', () => {
  const created = createResumeAttempt({
    sessionId: 'session-1',
    generation: 7,
    provider: 'claude',
    startedAt: 100,
  });
  assert.equal(created.phase, RESUME_PHASE.PREPARING);

  const spawned = reduceResumeAttempt(created, {
    type: RESUME_EVENT.SPAWNED,
    generation: 7,
    at: 110,
  });
  assert.equal(spawned.attempt.phase, RESUME_PHASE.SPAWNING);
  assert.deepEqual(spawned.effects.map((effect) => effect.type), [
    'arm_no_byte_deadline',
    'publish_resume_state',
  ]);

  const loading = reduceResumeAttempt(spawned.attempt, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 120,
    byteCount: 64,
  });
  assert.equal(loading.attempt.phase, RESUME_PHASE.LOADING);
  assert.equal(loading.attempt.firstByteAt, 120);
  assert.equal(loading.attempt.lastOutputAt, 120);
  assert.equal(loading.attempt.outputBytes, 64);
  assert.deepEqual(loading.effects.map((effect) => effect.type), [
    'cancel_no_byte_deadline',
    'arm_terminal_clear_deadline',
    'arm_loading_deadlines',
    'classify_after_settle',
    'publish_resume_state',
  ]);
});

test('serialized resume detail carries the server-owned ETA from spawn onward', () => {
  const created = createResumeAttempt({
    sessionId: 'session-eta',
    generation: 9,
    provider: 'codex',
    startedAt: 100,
    etaMs: 11_500,
    etaP90Ms: 15_000,
    etaSource: 'history',
  });
  const spawned = reduceResumeAttempt(created, {
    type: RESUME_EVENT.SPAWNED,
    generation: 9,
    at: 110,
  }).attempt;

  assert.deepEqual(serializeResumeAttempt(spawned).detail, {
    etaMs: 11_500,
    etaP90Ms: 15_000,
    etaSource: 'history',
  });
});

test('stale generation events cannot mutate the active attempt', () => {
  const loading = beginLoading();
  const result = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 6,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'old', options: [] },
  });
  assert.equal(result.attempt, loading);
  assert.equal(result.changed, false);
  assert.equal(result.stale, true);
  assert.deepEqual(result.effects, [{ type: 'record_stale_event', source: RESUME_EVENT.BLOCKING_PROMPT }]);
});

test('every stale event type is effect-free except for its bounded drop diagnostic', () => {
  const loading = beginLoading();
  for (const type of Object.values(RESUME_EVENT)) {
    const result = reduceResumeAttempt(loading, {
      type,
      generation: 6,
      at: 130,
      byteCount: 10,
      prompt: { kind: 'choice', fingerprint: 'stale', options: [] },
      fingerprint: 'stale',
      classification: 'ready',
      exitCode: 1,
    });
    assert.equal(result.attempt, loading, type);
    assert.equal(result.changed, false, type);
    assert.equal(result.stale, true, type);
    assert.deepEqual(result.effects, [{ type: 'record_stale_event', source: type }], type);
  }
});

test('a blocking prompt enters awaiting_user and suspends kill deadlines', () => {
  const loading = beginLoading();
  const result = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: {
      kind: 'choice',
      fingerprint: 'prompt-1',
      title: 'Choose how to resume',
      options: [{ value: '1', label: 'Resume from summary', selected: true }],
      canSelectStructurally: true,
    },
  });

  assert.equal(result.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.equal(result.attempt.enteredAwaitingUser, true);
  assert.equal(result.attempt.awaitingUserStartedAt, 130);
  assert.equal(result.attempt.prompt.fingerprint, 'prompt-1');
  assert.deepEqual(result.effects.map((effect) => effect.type), [
    'cancel_kill_deadlines',
    'publish_resume_state',
  ]);
  assert.deepEqual(resumePolicyForAttempt(result.attempt), {
    inputChannel: 'prompt-navigation',
    watchdog: 'suspended-awaiting-user',
  });
});

test('a changed prompt in the same generation refreshes without resuming watchdogs', () => {
  const awaiting = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'first', title: 'First', options: [] },
  }).attempt;

  const refreshed = reduceResumeAttempt(awaiting, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 140,
    prompt: { kind: 'choice', fingerprint: 'second', title: 'A new question', options: [] },
  });

  assert.equal(refreshed.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.equal(refreshed.attempt.prompt.fingerprint, 'second');
  assert.equal(refreshed.attempt.awaitingUserStartedAt, 130);
  assert.deepEqual(refreshed.effects, [{ type: 'publish_resume_state' }]);
});

test('kill deadlines are ignored while awaiting user', () => {
  const loading = beginLoading();
  const waiting = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'prompt-1', options: [] },
  }).attempt;

  for (const type of [RESUME_EVENT.QUIET_DEADLINE, RESUME_EVENT.SAFETY_DEADLINE]) {
    const result = reduceResumeAttempt(waiting, { type, generation: 7, at: 600_000 });
    assert.equal(result.attempt, waiting);
    assert.equal(result.changed, false);
    assert.deepEqual(result.effects, [{ type: 'record_suspended_deadline', source: type }]);
  }
});

test('terminal-clear deadline promotes loading but never overrides an awaiting-user prompt', () => {
  const loading = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.TERMINAL_CLEAR_DEADLINE,
    generation: 7,
    at: 230,
    evidence: { viewport: 'provider output' },
  });
  assert.equal(loading.attempt.phase, RESUME_PHASE.STREAMING);
  assert.equal(loading.attempt.streamedAt, 230);
  assert.deepEqual(loading.effects.map((effect) => effect.type), [
    'cancel_terminal_clear_deadline',
    'clear_resume_loading',
    'record_resume_detector_miss',
    'arm_evidence_probe',
    'publish_resume_state',
  ]);
  assert.deepEqual(
    loading.effects.find((effect) => effect.type === 'arm_evidence_probe'),
    { type: 'arm_evidence_probe', reason: 'terminal-clear-deadline' },
  );

  const waiting = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'prompt-1', options: [] },
  }).attempt;
  const awaiting = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.TERMINAL_CLEAR_DEADLINE,
    generation: 7,
    at: 230,
  });
  assert.equal(awaiting.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.equal(awaiting.changed, false);
  assert.deepEqual(awaiting.effects, [{
    type: 'record_suspended_deadline',
    source: RESUME_EVENT.TERMINAL_CLEAR_DEADLINE,
  }]);
});

test('answering a prompt returns to loading and excludes human wait from active time', () => {
  const loading = beginLoading();
  const waiting = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'prompt-1', options: [] },
  }).attempt;

  const answered = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 330,
    fingerprint: 'prompt-1',
  });
  assert.equal(answered.attempt.phase, RESUME_PHASE.LOADING);
  assert.equal(answered.attempt.prompt, null);
  assert.equal(answered.attempt.awaitingUserMs, 200);
  assert.equal(answered.attempt.awaitingUserStartedAt, 0);
  assert.deepEqual(answered.effects.map((effect) => effect.type), [
    'arm_loading_deadlines',
    'arm_terminal_clear_deadline',
    'classify_after_settle',
    'publish_resume_state',
  ]);
});

test('a frame painted while awaiting user survives the prompt answer and unlocks streaming', () => {
  const waiting = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'prompt-frame', options: [] },
  }).attempt;
  const painted = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 7,
    at: 145,
  });
  assert.equal(painted.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.equal(painted.attempt.renderedFrameAt, 145);

  const answered = reduceResumeAttempt(painted.attempt, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 330,
    fingerprint: 'prompt-frame',
  });
  assert.equal(answered.attempt.phase, RESUME_PHASE.STREAMING);
  assert.equal(answered.attempt.renderedFrameAt, 145);
  assert.equal(serializeResumeAttempt(answered.attempt).detail.unlockSource, 'server-streaming');
});

test('terminal clear is serialized as a detector backstop unlock', () => {
  const result = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.TERMINAL_CLEAR_DEADLINE,
    generation: 7,
    at: 240,
    evidence: { sample: 'composer not classified' },
  });
  const wire = serializeResumeAttempt(result.attempt);
  assert.equal(result.attempt.renderedFrameAt, 0);
  assert.equal(wire.detail.unlockSource, 'backstop');
  assert.equal(wire.detail.detectorMissReason, 'terminal-clear-deadline');
});

test('an input-ready event ends resume and enables composer input', () => {
  const loading = beginLoading();
  const result = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.INPUT_READY,
    generation: 7,
    at: 150,
    evidence: { fingerprint: 'ready-screen' },
  });

  assert.equal(result.attempt.phase, RESUME_PHASE.READY);
  assert.equal(result.attempt.readyAt, 150);
  assert.equal(result.attempt.inputReadyAt, 150);
  assert.deepEqual(result.effects.map((effect) => effect.type), [
    'cancel_all_timers',
    'publish_resume_state',
  ]);
  assert.deepEqual(resumePolicyForAttempt(result.attempt), {
    inputChannel: 'composer',
    watchdog: 'off',
  });
});

test('surface streaming is distinct from input readiness', () => {
  const streaming = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 7,
    at: 140,
  }).attempt;
  assert.equal(streaming.phase, RESUME_PHASE.STREAMING);
  assert.equal(streaming.inputReadyAt, 0);
  assert.deepEqual(resumePolicyForAttempt(streaming), {
    inputChannel: 'blocked',
    watchdog: 'quiet-no-ready',
  });
  const wire = serializeResumeAttempt(streaming);
  assert.equal(wire.inputReady, false);
  assert.equal(wire.inputReadyAt, 0);
});

test('READY_SCREEN never grants input readiness', () => {
  const attempt = createResumeAttempt({
    generation: 7,
    provider: 'codex',
    startedAt: 100,
  });
  const spawned = reduceResumeAttempt(attempt, {
    type: RESUME_EVENT.SPAWNED,
    generation: 7,
    at: 105,
  }).attempt;
  const loading = reduceResumeAttempt(spawned, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 110,
    byteCount: 8,
  }).attempt;
  const surface = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.READY_SCREEN,
    generation: 7,
    at: 115,
  }).attempt;

  assert.equal(surface.phase, RESUME_PHASE.STREAMING);
  assert.equal(surface.inputReadyAt, 0);
  assert.equal(resumePolicyForAttempt(surface).inputChannel, 'blocked');
});

test('INPUT_READY cannot clear an awaiting-user prompt', () => {
  const attempt = {
    ...createResumeAttempt({
      generation: 7,
      provider: 'codex',
      startedAt: 100,
    }),
    phase: RESUME_PHASE.AWAITING_USER,
    prompt: {
      kind: 'startup-trust',
      fingerprint: 'trust-1',
      title: 'Trust this workspace?',
      options: [],
      canSelectStructurally: false,
    },
    awaitingUserStartedAt: 120,
  };

  const result = reduceResumeAttempt(attempt, {
    type: RESUME_EVENT.INPUT_READY,
    generation: 7,
    at: 130,
  });
  assert.equal(result.changed, false);
  assert.equal(result.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.equal(result.attempt.prompt.fingerprint, 'trust-1');
});

test('quiet loading failure owns one terminal reason and preserves later exit evidence', () => {
  // Bytes have flowed (beginLoading), so the default (no forceKill) behavior is now a
  // downgrade, not a kill — force the legacy kill path explicitly to pin it still works when an
  // operator restores it via CTM_RESUME_WATCHDOG_KILL=1.
  const loading = beginLoading();
  const blocked = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.QUIET_DEADLINE,
    generation: 7,
    at: 500,
    evidence: { viewport: 'Restoring session...' },
    forceKill: true,
  });

  assert.equal(blocked.attempt.phase, RESUME_PHASE.BLOCKED);
  assert.equal(blocked.attempt.failure.reason, 'quiet_before_composer');
  assert.equal(blocked.attempt.failure.evidence.viewport, 'Restoring session...');
  assert.deepEqual(blocked.effects.map((effect) => effect.type), [
    'cancel_all_timers',
    'capture_final_viewport',
    'terminate_pty',
    'publish_resume_state',
  ]);

  const exited = reduceResumeAttempt(blocked.attempt, {
    type: RESUME_EVENT.PTY_EXIT,
    generation: 7,
    at: 510,
    exitCode: 1,
    signal: 'SIGTERM',
  });
  assert.equal(exited.attempt.phase, RESUME_PHASE.BLOCKED);
  assert.equal(exited.attempt.failure.reason, 'quiet_before_composer');
  assert.equal(exited.attempt.exitCode, 1);
  assert.equal(exited.attempt.exitSignal, 'SIGTERM');
  assert.deepEqual(exited.effects, []);
});

// A quiet-deadline on a session that has produced output (outputBytes > 0) downgrades to a
// non-terminal `stalled` marker instead of killing — this is the DEFAULT (CTM_RESUME_WATCHDOG_KILL
// unset/'0') behavior. The wire projection reports phase='slow' with {stalled:true, code, quietMs}
// while the internal phase stays exactly where it was (still evaluated by PTY_BYTES/classifier).
test('quiet-deadline with bytes flowed downgrades to a slow/stalled marker and never kills', () => {
  const loading = beginLoading();
  const result = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.QUIET_DEADLINE,
    generation: 7,
    at: 500,
    evidence: { viewport: 'Restoring session...' },
  });

  assert.equal(result.attempt.phase, RESUME_PHASE.LOADING, 'internal phase must not become blocked');
  assert.equal(result.attempt.failure, null, 'no kill-failure recorded');
  assert.ok(result.attempt.stalled, 'a stalled marker must be set');
  assert.equal(result.attempt.stalled.reason, 'quiet_before_composer');
  assert.deepEqual(result.effects.map((effect) => effect.type), [
    'arm_loading_deadlines',
    'record_resume_stalled',
    'publish_resume_state',
  ]);

  const wire = serializeResumeAttempt(result.attempt);
  assert.equal(wire.phase, 'slow');
  assert.deepEqual(wire.detail, {
    stalled: true,
    code: 'quiet_before_composer',
    quietMs: result.attempt.stalled.quietMs,
    unlockSource: 'stalled',
  });

  // More bytes arriving clears the stall (recovery) without needing a kill/respawn.
  const recovered = reduceResumeAttempt(result.attempt, {
    type: RESUME_EVENT.PTY_BYTES, generation: 7, at: 510, byteCount: 8,
  });
  assert.equal(recovered.attempt.stalled, null);
  assert.equal(serializeResumeAttempt(recovered.attempt).phase, 'loading');
});

test('safety-deadline while still spawning (zero bytes) is a true no-byte stall and still kills', () => {
  const created = createResumeAttempt({ sessionId: 's', generation: 7, provider: 'claude', startedAt: 100 });
  const spawning = reduceResumeAttempt(created, { type: RESUME_EVENT.SPAWNED, generation: 7, at: 110 }).attempt;
  assert.equal(spawning.outputBytes, 0);
  const result = reduceResumeAttempt(spawning, { type: RESUME_EVENT.SAFETY_DEADLINE, generation: 7, at: 600_000 });
  assert.equal(result.attempt.phase, RESUME_PHASE.BLOCKED);
  assert.equal(result.attempt.failure.reason, 'resume_active_budget_exceeded');
});

test('wire evidence is allowlisted and bounded before diagnostics reach clients', () => {
  const blocked = reduceResumeAttempt(beginLoading(), {
    type: RESUME_EVENT.QUIET_DEADLINE,
    generation: 7,
    at: 500,
    forceKill: true,
    evidence: {
      viewport: 'v'.repeat(5000),
      sample: 's'.repeat(2000),
      fingerprint: 'f'.repeat(200),
      secretField: 'must not survive',
    },
  }).attempt;
  const evidence = serializeResumeAttempt(blocked).failure.evidence;
  assert.equal(evidence.viewport.length, 4096);
  assert.equal(evidence.sample.length, 1200);
  assert.equal(evidence.fingerprint.length, 128);
  assert.equal(Object.hasOwn(evidence, 'secretField'), false);
});

test('provider-controlled prompt fields are bounded before lifecycle publication', () => {
  const loading = beginLoading();
  const result = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: {
      kind: 'k'.repeat(100),
      fingerprint: 'f'.repeat(300),
      title: 't'.repeat(500),
      canSelectStructurally: true,
      options: Array.from({ length: 40 }, (_, index) => ({
        value: `${index}-` + 'v'.repeat(100),
        label: 'l'.repeat(700),
      })),
    },
  });
  const prompt = serializeResumeAttempt(result.attempt).prompt;
  assert.equal(prompt.kind.length, 32);
  assert.equal(prompt.fingerprint.length, 128);
  assert.equal(prompt.title.length, 240);
  assert.equal(prompt.options.length, 32);
  assert.equal(prompt.options[0].value.length, 64);
  assert.equal(prompt.options[0].label.length, 512);
});

test('schema v2 serialization exposes prompt state without mutable internals', () => {
  const loading = beginLoading();
  const waiting = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: {
      kind: 'choice',
      fingerprint: 'prompt-1',
      title: 'Choose how to resume',
      options: [{ value: '1', label: 'Resume from summary', selected: true }],
      canSelectStructurally: true,
    },
  }).attempt;

  const wire = serializeResumeAttempt(waiting);
  assert.deepEqual(wire, {
    schemaVersion: 2,
    generation: 7,
    revision: 0,
    phase: 'awaiting_user',
    inputReady: false,
    inputReadyAt: 0,
    // Lease fields retired -- resume-input-lease-retirement.
    startedAt: 100,
    lastOutputAt: 120,
    enteredAwaitingUser: true,
    awaitingUserMs: 0,
    prompt: {
      kind: 'choice',
      fingerprint: 'prompt-1',
      promptKey: '7:1:prompt-1',
      title: 'Choose how to resume',
      options: [{ value: '1', label: 'Resume from summary', selected: true }],
      canSelectStructurally: true,
      stale: false,
    },
    detail: null,
    failure: null,
  });
  assert.notEqual(wire.prompt, waiting.prompt);
  assert.notEqual(wire.prompt.options, waiting.prompt.options);
});

test('every v2 phase has one conservative legacy compatibility projection', () => {
  const preparing = createResumeAttempt({ sessionId: 'session-1', generation: 7, startedAt: 100 });
  const spawning = reduceResumeAttempt(preparing, {
    type: RESUME_EVENT.SPAWNED, generation: 7, at: 110,
  }).attempt;
  const loading = reduceResumeAttempt(spawning, {
    type: RESUME_EVENT.PTY_BYTES, generation: 7, at: 120, byteCount: 1,
  }).attempt;
  const awaiting = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint: 'prompt', options: [] },
  }).attempt;
  const attempts = {
    preparing,
    spawning,
    loading,
    awaiting_user: awaiting,
    ready: reduceResumeAttempt(loading, {
      type: RESUME_EVENT.INPUT_READY, generation: 7, at: 140,
    }).attempt,
    // Bytes already flowed (PTY_BYTES above), so this must force the legacy kill path to
    // still reach `blocked` — the default behavior downgrades instead (covered separately).
    blocked: reduceResumeAttempt(loading, {
      type: RESUME_EVENT.QUIET_DEADLINE, generation: 7, at: 140, forceKill: true,
    }).attempt,
    exited: reduceResumeAttempt(loading, {
      type: RESUME_EVENT.PTY_EXIT, generation: 7, at: 140, exitCode: 1,
    }).attempt,
    cancelled: reduceResumeAttempt(loading, {
      type: RESUME_EVENT.CANCEL, generation: 7, at: 140,
    }).attempt,
  };

  for (const [phase, attempt] of Object.entries(attempts)) {
    assert.equal(attempt.phase, phase);
    const wire = serializeResumeAttempt(attempt);
    const legacy = legacyResumeFieldsForAttempt(attempt);
    assert.equal(wire.phase, phase);
    assert.equal(legacy.resumeLoading, ['preparing', 'spawning', 'loading', 'awaiting_user'].includes(phase));
    assert.equal(legacy.resumeBlocked, phase === 'blocked');
    assert.equal(legacy.resumeLoadingStartedAt, legacy.resumeLoading ? 100 : 0);
  }
  assert.equal(legacyResumeFieldsForAttempt(attempts.blocked).resumeBlockedCode, 'quiet_before_composer');
  assert.deepEqual(
    legacyResumeFieldsForAttempt(attempts.exited, { code: 'resume_exit_loop' }),
    {
      resumeLoading: false,
      resumeLoadingStartedAt: 0,
      resumeBlocked: true,
      resumeBlockedCode: 'resume_exit_loop',
    },
  );
});

test('terminal cleanup effects are emitted once even when deadline and cancel events repeat', () => {
  const loading = beginLoading();
  for (const terminalEvent of [
    { type: RESUME_EVENT.INPUT_READY, generation: 7, at: 200 },
    // Force the legacy kill path here — this loop is specifically about terminal
    // (kill-producing) transitions, and the default for a byte-flowed QUIET_DEADLINE is now a
    // non-terminal downgrade (covered by its own test above).
    { type: RESUME_EVENT.QUIET_DEADLINE, generation: 7, at: 200, forceKill: true },
    { type: RESUME_EVENT.PTY_EXIT, generation: 7, at: 200, exitCode: 1 },
    { type: RESUME_EVENT.CANCEL, generation: 7, at: 200 },
  ]) {
    const first = reduceResumeAttempt(loading, terminalEvent);
    assert.ok(first.effects.some((effect) => effect.type === 'cancel_all_timers'));
    const duplicate = reduceResumeAttempt(first.attempt, {
      type: RESUME_EVENT.CANCEL,
      generation: 7,
      at: 210,
    });
    assert.equal(duplicate.changed, false);
    assert.deepEqual(duplicate.effects, []);
  }
});

// Record-only diagnostic for sustained PTY output while awaiting_user. Must never
// change phase or any existing effect — this is why it
// stops short of the original PROMPT_VACATED auto-exit.
function beginAwaitingUser(overrides = {}) {
  const loading = beginLoading(overrides);
  return reduceResumeAttempt(loading, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 200,
    prompt: { kind: 'choice', fingerprint: 'prompt-1', options: [] },
  }).attempt;
}

test('sustained output while awaiting_user emits exactly one suspect effect and leaves phase untouched', () => {
  const waiting = beginAwaitingUser();
  assert.equal(waiting.phase, RESUME_PHASE.AWAITING_USER);

  // First chunk: crosses the byte threshold but not the time threshold yet.
  const first = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 1_000,
    byteCount: 2_048,
  });
  assert.equal(first.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.deepEqual(first.effects.map((effect) => effect.type), ['classify_after_settle']);

  // Second chunk: now spans >= 3000ms since the prompt started (at 200) with >= 2048 bytes total.
  const second = reduceResumeAttempt(first.attempt, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 3_500,
    byteCount: 16,
  });
  assert.equal(second.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.deepEqual(second.effects.map((effect) => effect.type), [
    'record_awaiting_user_suspect',
    'classify_after_settle',
  ]);
  const suspectEffect = second.effects.find((effect) => effect.type === 'record_awaiting_user_suspect');
  assert.equal(suspectEffect.bytes, 2_064);
  assert.equal(suspectEffect.elapsedMs, 3_300);
});

test('a quiet unanswered prompt never emits the suspect effect', () => {
  const waiting = beginAwaitingUser();

  // Few bytes, well past both thresholds in time.
  const fewBytes = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 60_200,
    byteCount: 40,
  });
  assert.equal(fewBytes.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.deepEqual(fewBytes.effects.map((effect) => effect.type), ['classify_after_settle']);

  // Plenty of bytes, but all inside the time threshold.
  const fastBytes = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 201,
    byteCount: 4_096,
  });
  assert.equal(fastBytes.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.deepEqual(fastBytes.effects.map((effect) => effect.type), ['classify_after_settle']);
});

test('the suspect effect is latched at most once per attempt', () => {
  let waiting = beginAwaitingUser();
  const tripped = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 5_000,
    byteCount: 4_096,
  });
  assert.deepEqual(tripped.effects.map((effect) => effect.type), [
    'record_awaiting_user_suspect',
    'classify_after_settle',
  ]);
  waiting = tripped.attempt;
  assert.equal(waiting.awaitingUserSuspectReported, true);

  for (let i = 0; i < 5; i += 1) {
    const again = reduceResumeAttempt(waiting, {
      type: RESUME_EVENT.PTY_BYTES,
      generation: 7,
      at: 5_000 + (i + 1) * 1_000,
      byteCount: 4_096,
    });
    assert.deepEqual(again.effects.map((effect) => effect.type), ['classify_after_settle']);
    waiting = again.attempt;
  }
});

// Regression proof. For every RESUME_EVENT, drive the reducer from every reachable phase and
// assert the resulting phase and effect-type list are exactly what they were before, plus the
// separately specified terminal-clear probe trigger. The awaiting-user
// diagnostic remains covered separately above.
test('every RESUME_EVENT keeps its prior phase transitions and effect lists', () => {
  const baseline = {
    [RESUME_PHASE.PREPARING]: () => createResumeAttempt({
      sessionId: 'session-1', generation: 7, provider: 'claude', startedAt: 100,
    }),
    [RESUME_PHASE.SPAWNING]: () => reduceResumeAttempt(baseline[RESUME_PHASE.PREPARING](), {
      type: RESUME_EVENT.SPAWNED, generation: 7, at: 110,
    }).attempt,
    [RESUME_PHASE.LOADING]: () => beginLoading(),
    [RESUME_PHASE.STREAMING]: () => reduceResumeAttempt(beginLoading(), {
      type: RESUME_EVENT.READY_SCREEN, generation: 7, at: 150,
    }).attempt,
    [RESUME_PHASE.AWAITING_USER]: () => beginAwaitingUser(),
  };

  const eventFor = (type) => {
    switch (type) {
      case RESUME_EVENT.SPAWNED: return { type, generation: 7, at: 500 };
      case RESUME_EVENT.PTY_BYTES: return { type, generation: 7, at: 500, byteCount: 8 };
      case RESUME_EVENT.RENDERED_FRAME: return { type, generation: 7, at: 500 };
      case RESUME_EVENT.TERMINAL_CLEAR_DEADLINE: return { type, generation: 7, at: 500 };
      case RESUME_EVENT.VIEWPORT_SETTLED:
        return { type, generation: 7, at: 500, classification: 'other' };
      case RESUME_EVENT.BLOCKING_PROMPT:
        return {
          type, generation: 7, at: 500,
          prompt: { kind: 'choice', fingerprint: 'prompt-2', options: [] },
        };
      case RESUME_EVENT.PROMPT_ANSWERED:
        return { type, generation: 7, at: 500, fingerprint: 'prompt-1' };
      case RESUME_EVENT.READY_SCREEN: return { type, generation: 7, at: 500 };
      case RESUME_EVENT.INPUT_READY: return { type, generation: 7, at: 500 };
      case RESUME_EVENT.NO_BYTE_DEADLINE: return { type, generation: 7, at: 500 };
      case RESUME_EVENT.QUIET_DEADLINE: return { type, generation: 7, at: 500, forceKill: true };
      case RESUME_EVENT.SAFETY_DEADLINE: return { type, generation: 7, at: 500, forceKill: true };
      case RESUME_EVENT.PTY_EXIT: return { type, generation: 7, at: 500, exitCode: 0 };
      case RESUME_EVENT.CANCEL: return { type, generation: 7, at: 500 };
      default: throw new Error(`unhandled event type ${type}`);
    }
  };

  // { [eventType]: { [startPhase]: { phase, effects } } } captured against the previous reducer
  // behaviour (verified by hand against the effect/phase tables already asserted individually
  // elsewhere in this file).
  const expected = {
    [RESUME_EVENT.SPAWNED]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.SPAWNING, effects: ['arm_no_byte_deadline', 'publish_resume_state'] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.SPAWNING, effects: [] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.LOADING, effects: [] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: [] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: [] },
    },
    [RESUME_EVENT.PTY_BYTES]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.LOADING, effects: ['cancel_no_byte_deadline', 'arm_terminal_clear_deadline', 'arm_loading_deadlines', 'classify_after_settle', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.LOADING, effects: ['arm_loading_deadlines', 'classify_after_settle'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: ['arm_loading_deadlines', 'classify_after_settle'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['classify_after_settle'] },
    },
    [RESUME_EVENT.RENDERED_FRAME]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_no_byte_deadline', 'cancel_terminal_clear_deadline', 'arm_loading_deadlines', 'arm_evidence_probe', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_no_byte_deadline', 'cancel_terminal_clear_deadline', 'arm_loading_deadlines', 'arm_evidence_probe', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: [] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['publish_resume_state'] },
    },
    [RESUME_EVENT.TERMINAL_CLEAR_DEADLINE]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_terminal_clear_deadline', 'clear_resume_loading', 'record_resume_detector_miss', 'arm_evidence_probe', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_terminal_clear_deadline', 'clear_resume_loading', 'record_resume_detector_miss', 'arm_evidence_probe', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: [] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['record_suspended_deadline'] },
    },
    // An unknown VIEWPORT_SETTLED (classification: 'other', neither 'ready' nor
    // 'waiting') used to return zero effects, leaving the attempt with no armed classify and no
    // timer but the >=150s quiet watchdog. It now arms a classify retry for every phase that can
    // reach this branch EXCEPT awaiting_user (a latched prompt is dismissed by the user answering
    // it, not by polling the viewport again) — see lib/resume-attempt-state.js's VIEWPORT_SETTLED
    // case and lib/resume-session-coordinator.js's armClassifyRetry.
    [RESUME_EVENT.VIEWPORT_SETTLED]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: ['arm_classify_retry'] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.SPAWNING, effects: ['arm_classify_retry'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.LOADING, effects: ['arm_classify_retry'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: ['arm_classify_retry'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: [] },
    },
    [RESUME_EVENT.BLOCKING_PROMPT]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['cancel_kill_deadlines', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['cancel_kill_deadlines', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['cancel_kill_deadlines', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['publish_resume_state'] },
    },
    [RESUME_EVENT.PROMPT_ANSWERED]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.SPAWNING, effects: [] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.LOADING, effects: [] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: [] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.LOADING, effects: ['arm_loading_deadlines', 'arm_terminal_clear_deadline', 'classify_after_settle', 'publish_resume_state'] },
    },
    [RESUME_EVENT.READY_SCREEN]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_no_byte_deadline', 'cancel_terminal_clear_deadline', 'arm_loading_deadlines', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_no_byte_deadline', 'cancel_terminal_clear_deadline', 'arm_loading_deadlines', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: ['cancel_no_byte_deadline', 'cancel_terminal_clear_deadline', 'arm_loading_deadlines', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: [] },
    },
    [RESUME_EVENT.INPUT_READY]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.READY, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.READY, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.READY, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: [] },
    },
    [RESUME_EVENT.NO_BYTE_DEADLINE]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.BLOCKED, effects: ['cancel_all_timers', 'capture_final_viewport', 'terminate_pty', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.LOADING, effects: [] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.STREAMING, effects: [] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: [] },
    },
    [RESUME_EVENT.QUIET_DEADLINE]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.SPAWNING, effects: [] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.BLOCKED, effects: ['cancel_all_timers', 'capture_final_viewport', 'terminate_pty', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.BLOCKED, effects: ['cancel_all_timers', 'capture_final_viewport', 'terminate_pty', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['record_suspended_deadline'] },
    },
    [RESUME_EVENT.SAFETY_DEADLINE]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.PREPARING, effects: [] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.BLOCKED, effects: ['cancel_all_timers', 'capture_final_viewport', 'terminate_pty', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.BLOCKED, effects: ['cancel_all_timers', 'capture_final_viewport', 'terminate_pty', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.BLOCKED, effects: ['cancel_all_timers', 'capture_final_viewport', 'terminate_pty', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.AWAITING_USER, effects: ['record_suspended_deadline'] },
    },
    [RESUME_EVENT.PTY_EXIT]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.EXITED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.EXITED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.EXITED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.EXITED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.EXITED, effects: ['cancel_all_timers', 'publish_resume_state'] },
    },
    [RESUME_EVENT.CANCEL]: {
      [RESUME_PHASE.PREPARING]: { phase: RESUME_PHASE.CANCELLED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.SPAWNING]: { phase: RESUME_PHASE.CANCELLED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.LOADING]: { phase: RESUME_PHASE.CANCELLED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.STREAMING]: { phase: RESUME_PHASE.CANCELLED, effects: ['cancel_all_timers', 'publish_resume_state'] },
      [RESUME_PHASE.AWAITING_USER]: { phase: RESUME_PHASE.CANCELLED, effects: ['cancel_all_timers', 'publish_resume_state'] },
    },
  };

  for (const [eventType, byPhase] of Object.entries(expected)) {
    for (const [startPhase, want] of Object.entries(byPhase)) {
      const attempt = baseline[startPhase]();
      const event = eventFor(eventType);
      const result = reduceResumeAttempt(attempt, event);
      assert.equal(result.attempt.phase, want.phase, `${eventType} from ${startPhase}: phase`);
      assert.deepEqual(
        result.effects.map((effect) => effect.type),
        want.effects,
        `${eventType} from ${startPhase}: effects`,
      );
    }
  }
});

// Answered-set + re-raise suppression. A resumed session's startup menu was
// answered, then re-raised ~1s later because classify_after_settle reclassified a viewport that
// answered, then re-raised ~1s later because classify_after_settle reclassified a viewport that
// still showed the menu for one render, and PROMPT_ANSWERED kept no record of what had already
// been answered. Every subsequent click was then rejected (choice_prompt_not_found).

// Reaches STREAMING (not LOADING) after the prompt is answered, matching the real telemetry
// (awaiting_user -> streaming -> awaiting_user): a RENDERED_FRAME before the prompt interrupts it
// means PROMPT_ANSWERED's rendered-frame branch returns to STREAMING instead of regressing to LOADING.
function beginStreamingAwaitingUser(fingerprint, overrides = {}) {
  const loading = beginLoading(overrides);
  const streaming = reduceResumeAttempt(loading, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 7,
    at: 125,
  }).attempt;
  return reduceResumeAttempt(streaming, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 130,
    prompt: { kind: 'choice', fingerprint, options: [{ value: '1', label: 'Resume from summary' }] },
  }).attempt;
}

test('an immediate re-raise of the just-answered prompt is suppressed, not re-raised', () => {
  const waiting = beginStreamingAwaitingUser('bddffe68');
  assert.equal(waiting.phase, RESUME_PHASE.AWAITING_USER);
  const answeredPromptKey = waiting.prompt.promptKey;

  const answered = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 140,
    fingerprint: 'bddffe68',
  }).attempt;
  assert.equal(answered.phase, RESUME_PHASE.STREAMING);
  assert.deepEqual(answered.answeredPromptKeys, [answeredPromptKey]);
  assert.equal(answered.prompt, null);

  // classify_after_settle reclassifies a viewport that still shows the SAME menu (no intervening
  // non-waiting frame, well inside the 30s re-ask window) and re-raises BLOCKING_PROMPT.
  const reraised = reduceResumeAttempt(answered, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 141,
    prompt: { kind: 'choice', fingerprint: 'bddffe68', options: [{ value: '1', label: 'Resume from summary' }] },
  });

  assert.equal(reraised.attempt.phase, RESUME_PHASE.STREAMING, 'must NOT re-enter awaiting_user');
  assert.equal(reraised.attempt, answered, 'attempt reference must be untouched (unchanged)');
  assert.equal(reraised.changed, false);
  assert.deepEqual(reraised.effects, [{
    type: 'record_prompt_reraise_suppressed',
    promptKey: answeredPromptKey,
    contentFp: 'bddffe68',
  }]);
});

test('a genuine re-ask with an intervening non-waiting frame DOES raise', () => {
  const waiting = beginStreamingAwaitingUser('bddffe68');
  const answeredPromptKey = waiting.prompt.promptKey;
  const answered = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 140,
    fingerprint: 'bddffe68',
  }).attempt;

  // The menu genuinely left the screen: a settled frame that is neither ready nor waiting.
  const settled = reduceResumeAttempt(answered, {
    type: RESUME_EVENT.VIEWPORT_SETTLED,
    generation: 7,
    at: 150,
    classification: 'other',
  }).attempt;
  assert.equal(settled.sawNonWaitingFrameSinceRaise, true);

  const reraised = reduceResumeAttempt(settled, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 160,
    prompt: { kind: 'choice', fingerprint: 'bddffe68', options: [{ value: '1', label: 'Resume from summary' }] },
  });

  assert.equal(reraised.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.notEqual(reraised.attempt.prompt.promptKey, answeredPromptKey);
  assert.equal(reraised.effects.some((e) => e.type === 'record_prompt_reraise_suppressed'), false);
});

test('a genuine re-ask past the re-ask window (no intervening frame) DOES raise', () => {
  const waiting = beginStreamingAwaitingUser('bddffe68');
  const answeredPromptKey = waiting.prompt.promptKey;
  const answered = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 140,
    fingerprint: 'bddffe68',
  }).attempt;
  assert.equal(answered.sawNonWaitingFrameSinceRaise, false);

  const reraised = reduceResumeAttempt(answered, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    // lastRaiseAt was 130 (when the prompt first raised); this is >= PROMPT_REASK_WINDOW_MS later.
    at: 130 + PROMPT_REASK_WINDOW_MS,
    prompt: { kind: 'choice', fingerprint: 'bddffe68', options: [{ value: '1', label: 'Resume from summary' }] },
  });

  assert.equal(reraised.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.notEqual(reraised.attempt.prompt.promptKey, answeredPromptKey);
  assert.equal(reraised.effects.some((e) => e.type === 'record_prompt_reraise_suppressed'), false);
});

test('the answered-set ring is bounded to 16, holding the 16 most recent keys in order', () => {
  let attempt = beginLoading();
  const answeredKeys = [];
  for (let i = 0; i < 100; i += 1) {
    const waiting = reduceResumeAttempt(attempt, {
      type: RESUME_EVENT.BLOCKING_PROMPT,
      generation: 7,
      at: 1000 + i * 100,
      prompt: { kind: 'choice', fingerprint: `content-${i}`, options: [] },
    }).attempt;
    const key = waiting.prompt.promptKey;
    const answered = reduceResumeAttempt(waiting, {
      type: RESUME_EVENT.PROMPT_ANSWERED,
      generation: 7,
      at: 1000 + i * 100 + 10,
      fingerprint: `content-${i}`,
    }).attempt;
    answeredKeys.push(key);
    attempt = answered;
  }

  assert.equal(attempt.answeredPromptKeys.length, 16);
  assert.deepEqual(attempt.answeredPromptKeys, answeredKeys.slice(-16));
});

// Reviewer addition: the answered-set is consulted with .includes(promptKey), so a falsy
// entry would match any prompt whose key failed to mint and SUPPRESS it — silently hiding a real
// prompt, the one failure direction this code refuses. Pin the ring's no-falsy invariant at its
// only insertion point, and pin that a later genuine prompt still raises.
test('a falsy promptKey never enters the answered ring, and never suppresses a raise', () => {
  const waiting = beginStreamingAwaitingUser('bddffe68');
  const answered = reduceResumeAttempt(waiting, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 140,
    fingerprint: 'bddffe68',
  }).attempt;
  assert.deepEqual(answered.answeredPromptKeys, ['7:1:bddffe68']);

  // Answer again from a prompt whose key failed to mint: the falsy key must be DROPPED, not stored.
  const withKeylessPrompt = {
    ...answered,
    phase: RESUME_PHASE.AWAITING_USER,
    awaitingUserStartedAt: 150,
    prompt: { kind: 'choice', fingerprint: 'keyless', promptKey: '', options: [] },
  };
  const answeredTwice = reduceResumeAttempt(withKeylessPrompt, {
    type: RESUME_EVENT.PROMPT_ANSWERED,
    generation: 7,
    at: 160,
    fingerprint: 'keyless',
  }).attempt;
  assert.deepEqual(answeredTwice.answeredPromptKeys, ['7:1:bddffe68'],
    'a falsy key must be dropped, not stored');
  assert.ok(answeredTwice.answeredPromptKeys.every(Boolean), 'ring holds no falsy entries');

  // A subsequent genuine prompt must still raise, not collide with a stored falsy key.
  const raisedAgain = reduceResumeAttempt(answeredTwice, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: 170,
    prompt: { kind: 'choice', fingerprint: 'different', options: [] },
  });
  assert.equal(raisedAgain.attempt.phase, RESUME_PHASE.AWAITING_USER);
  assert.ok(!raisedAgain.effects.some((e) => e.type === 'record_prompt_reraise_suppressed'));
});

// ---------------------------------------------------------------- Interstitial prediction
test('interstitialLikely set at createResumeAttempt surfaces on the wire and never bumps revision', () => {
  const created = createResumeAttempt({
    sessionId: 'session-1',
    generation: 7,
    provider: 'claude',
    startedAt: 100,
    interstitialLikely: true,
  });
  assert.equal(created.interstitialLikely, true);
  assert.equal(serializeResumeAttempt(created).detail.interstitialLikely, true);

  // PTY_BYTES-class dispatches must not treat interstitialLikely as a semantic edge — it never
  // changes after creation, so no reducer path re-derives it, and revision must stay untouched
  // by its (constant) presence.
  const spawned = reduceResumeAttempt(created, {
    type: RESUME_EVENT.SPAWNED,
    generation: 7,
    at: 110,
  }).attempt;
  const streamed = reduceResumeAttempt(spawned, {
    type: RESUME_EVENT.PTY_BYTES,
    generation: 7,
    at: 120,
    byteCount: 64,
  }).attempt;
  assert.equal(streamed.interstitialLikely, true);
  assert.equal(serializeResumeAttempt(streamed).detail.interstitialLikely, true);
});

test('interstitialLikely absent from the wire detail when not predicted', () => {
  const created = createResumeAttempt({
    sessionId: 'session-1',
    generation: 7,
    provider: 'claude',
    startedAt: 100,
  });
  assert.equal(created.interstitialLikely, false);
  const wire = serializeResumeAttempt(created);
  assert.equal(wire.detail, null);
});
