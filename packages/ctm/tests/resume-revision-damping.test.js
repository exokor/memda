'use strict';

// Semantic-only resume projection revision bumps.
//
// Context (measured): while the Claude resume interstitial animates its token counter, PTY_BYTES
// reducer dispatches mark the attempt `changed` at the output rate, and (before this change)
// lib/resume-session-coordinator.js bumped `revision` on EVERY changed dispatch — measured
// +15.9/s, 11k revisions on one parked session, each a candidate broadcast during the
// post-restart storm.
//
// Revision bumps ONLY when semantic state changes: phase, prompt identity (promptKey),
// inputReady, failure presence, stalled presence. Output bookkeeping (lastOutputAt, byte
// counters, evidence refresh) keeps `changed` for internal state but must not bump revision and
// must not reach the wire as a new projection.
//
// This file covers: a parked AWAITING_USER attempt taking 1000 PTY_BYTES dispatches with
// zero revision bumps and zero publishes after the initial awaiting_user publish, and a
// prompt-identity change bumps + publishes exactly once, phase transitions (each bump + publish
// exactly once), and an inputReady flip (bumps + publishes).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');
const { RESUME_EVENT, RESUME_PHASE } = require('../lib/resume-attempt-state');

// Same clock shape as tests/resume-classify-retry.test.js.
function createClock(start = 100) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = nextId++;
      const normalized = Math.max(0, Number(delay) || 0);
      timers.set(id, { at: now + normalized, fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        await due[1].fn();
      }
      now = target;
    },
  };
}

function harness(options = {}) {
  const clock = createClock();
  const sessions = new Map();
  const diagnostics = [];
  const publishes = [];
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    // Huge so no watchdog can fire mid-test and muddy the revision/publish counts these tests
    // assert on exactly.
    noByteMs: 10_000_000,
    quietMs: 10_000_000,
    safetyMs: 10_000_000,
    terminalClearMs: 0,
    settleMs: 40,
    classifyRetryMs: 250,
    classifyRetryMaxMs: 2000,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => '',
    publish: (session, resume, transition) => publishes.push({
      sessionId: session.id, phase: resume.phase, revision: resume.revision, transition,
    }),
    recordDiagnostic: (session, type, detail) => diagnostics.push({ type, detail }),
    terminate: () => {},
    watchdogKillEnabled: false,
    ...options,
  });
  return { clock, sessions, diagnostics, publishes, coordinator };
}

function newSession(generation = 7) {
  return { id: 'session-1', _launchPlanGeneration: generation, _providerId: 'claude-code' };
}

function fixture(prompt = {}) {
  return {
    kind: 'select',
    fingerprint: 'fp-1',
    promptKey: '',
    title: 'Resume from summary?',
    options: [],
    canSelectStructurally: false,
    ...prompt,
  };
}

test('1000 PTY_BYTES dispatches against a parked AWAITING_USER attempt bump revision zero '
  + 'times and publish zero times after the initial awaiting_user publish', async () => {
  const h = harness();
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: h.clock.now(),
    prompt: fixture(),
  });
  assert.equal(s._resumeAttemptState.phase, RESUME_PHASE.AWAITING_USER);

  const revisionAfterPrompt = s._resumeAttemptState.revision;
  const publishesAfterPrompt = h.publishes.length;
  assert.ok(publishesAfterPrompt >= 1, 'the transition into awaiting_user itself published once');

  for (let i = 0; i < 1000; i += 1) {
    h.coordinator.dispatch(s, {
      type: RESUME_EVENT.PTY_BYTES,
      generation: 7,
      at: h.clock.now() + i,
      byteCount: 32,
    });
  }

  assert.equal(
    s._resumeAttemptState.revision, revisionAfterPrompt,
    'PTY_BYTES-class output bookkeeping must not bump revision while parked in awaiting_user',
  );
  assert.equal(
    h.publishes.length, publishesAfterPrompt,
    'no new wire publish for 1000 output-only dispatches while parked',
  );
});

test('a prompt-identity change (new promptKey via BLOCKING_PROMPT with a different '
  + 'fingerprint) bumps revision exactly once and publishes exactly once', async () => {
  const h = harness();
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: h.clock.now(),
    prompt: fixture({ fingerprint: 'fp-1' }),
  });
  const firstPromptKey = s._resumeAttemptState.prompt.promptKey;
  const revisionBefore = s._resumeAttemptState.revision;
  const publishesBefore = h.publishes.length;

  // Genuinely different content fingerprint -> classifyPromptOccurrence's rule 2 ('new-instance'),
  // per lib/prompt-instance-key.js -> a new promptKey is minted.
  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: h.clock.now() + 1,
    prompt: fixture({ fingerprint: 'fp-2' }),
  });

  assert.notEqual(s._resumeAttemptState.prompt.promptKey, firstPromptKey, 'a new promptKey was minted');
  assert.equal(s._resumeAttemptState.revision, revisionBefore + 1, 'prompt-identity change bumps revision exactly once');
  assert.equal(h.publishes.length, publishesBefore + 1, 'prompt-identity change publishes exactly once');
});

test('phase transitions each bump revision and publish exactly once: loading -> awaiting_user, '
  + 'awaiting_user -> ready (via PROMPT_ANSWERED-driven re-entry to loading/streaming)', async () => {
  const h = harness();
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  // SPAWNED -> spawning; get a byte in to reach 'loading'.
  h.coordinator.noteOutput(s, 'x', h.clock.now());
  assert.equal(s._resumeAttemptState.phase, RESUME_PHASE.LOADING);
  const revisionLoading = s._resumeAttemptState.revision;
  const publishesLoading = h.publishes.length;

  // loading -> awaiting_user.
  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.BLOCKING_PROMPT,
    generation: 7,
    at: h.clock.now(),
    prompt: fixture({ fingerprint: 'fp-1' }),
  });
  assert.equal(s._resumeAttemptState.phase, RESUME_PHASE.AWAITING_USER);
  assert.equal(s._resumeAttemptState.revision, revisionLoading + 1, 'loading->awaiting_user bumps revision exactly once');
  assert.equal(h.publishes.length, publishesLoading + 1, 'loading->awaiting_user publishes exactly once');

  const revisionAwaiting = s._resumeAttemptState.revision;
  const publishesAwaiting = h.publishes.length;

  // awaiting_user -> ready, straight from PROMPT_ANSWERED's own reducer branch (no rendered frame
  // seen yet -> lands back in 'loading', which is itself a phase transition), then INPUT_READY
  // takes it the rest of the way to 'ready'.
  const answered = h.coordinator.promptAnswered(s, { generation: 7, fingerprint: 'fp-1', at: h.clock.now() });
  assert.equal(answered.ok, true);
  assert.equal(s._resumeAttemptState.phase, RESUME_PHASE.LOADING);
  assert.equal(s._resumeAttemptState.revision, revisionAwaiting + 1, 'awaiting_user->loading (PROMPT_ANSWERED) bumps revision exactly once');
  assert.equal(h.publishes.length, publishesAwaiting + 1, 'awaiting_user->loading (PROMPT_ANSWERED) publishes exactly once');

  const revisionAnswered = s._resumeAttemptState.revision;
  const publishesAnswered = h.publishes.length;

  h.coordinator.dispatch(s, { type: RESUME_EVENT.INPUT_READY, generation: 7, at: h.clock.now() });
  assert.equal(s._resumeAttemptState.phase, RESUME_PHASE.READY);
  assert.equal(s._resumeAttemptState.revision, revisionAnswered + 1, 'loading->ready (INPUT_READY) bumps revision exactly once');
  assert.equal(h.publishes.length, publishesAnswered + 1, 'loading->ready (INPUT_READY) publishes exactly once');
});

test('inputReady flip (INPUT_READY event) bumps revision and publishes', async () => {
  const h = harness();
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'x', h.clock.now());
  assert.equal(s._resumeAttemptState.inputReadyAt, 0, 'inputReadyAt starts unset');

  const revisionBefore = s._resumeAttemptState.revision;
  const publishesBefore = h.publishes.length;

  h.coordinator.dispatch(s, { type: RESUME_EVENT.INPUT_READY, generation: 7, at: h.clock.now() });

  assert.ok(s._resumeAttemptState.inputReadyAt > 0, 'inputReadyAt flipped set');
  assert.equal(s._resumeAttemptState.revision, revisionBefore + 1, 'inputReady flip bumps revision');
  assert.equal(h.publishes.length, publishesBefore + 1, 'inputReady flip publishes');
});
