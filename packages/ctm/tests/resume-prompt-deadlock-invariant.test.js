'use strict';

// Property test for the resume-prompt deadlock fix (resume-prompt-identity-deadlock).
// The invariant this suite drives at random: it must never be true that the
// reducer settles into AWAITING_USER while the prompt on screen is one whose promptKey is already
// in the attempt's answeredPromptKeys ring — that state IS the deadlock (an unanswerable card).
//
// Uses a tiny seeded LCG, not Math.random(), so any failure reproduces exactly from its seed.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  reduceResumeAttempt,
} = require('../lib/resume-attempt-state');

function makeRng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

// A small, deliberately-collision-prone set: reusing the same handful of content fingerprints is
// what actually exercises repaint-vs-new-instance classification (a real menu's option-set FNV is
// a global constant per menu shape, per the module comment — it is NOT unique per instance).
const CONTENT_FPS = ['bddffe68', 'aaaa1111', 'bbbb2222'];
const VIEWPORT_CLASSIFICATIONS = ['ready', 'waiting', 'other'];

const EVENT_KINDS = [
  'SPAWNED', 'PTY_BYTES', 'RENDERED_FRAME', 'TERMINAL_CLEAR_DEADLINE',
  'VIEWPORT_SETTLED', 'BLOCKING_PROMPT', 'PROMPT_ANSWERED', 'READY_SCREEN',
  'INPUT_READY', 'NO_BYTE_DEADLINE', 'QUIET_DEADLINE', 'SAFETY_DEADLINE',
  'PTY_EXIT', 'CANCEL',
];

function randomEvent(rng, attempt, generation, at) {
  const kind = pick(rng, EVENT_KINDS);
  const contentFp = pick(rng, CONTENT_FPS);
  switch (kind) {
    case 'SPAWNED':
      return { type: RESUME_EVENT.SPAWNED, generation, at };
    case 'PTY_BYTES':
      return { type: RESUME_EVENT.PTY_BYTES, generation, at, byteCount: Math.floor(rng() * 4096) };
    case 'RENDERED_FRAME':
      return { type: RESUME_EVENT.RENDERED_FRAME, generation, at };
    case 'TERMINAL_CLEAR_DEADLINE':
      return { type: RESUME_EVENT.TERMINAL_CLEAR_DEADLINE, generation, at };
    case 'VIEWPORT_SETTLED':
      return {
        type: RESUME_EVENT.VIEWPORT_SETTLED,
        generation,
        at,
        classification: pick(rng, VIEWPORT_CLASSIFICATIONS),
        prompt: rng() < 0.5 ? { kind: 'choice', fingerprint: contentFp, options: [] } : null,
      };
    case 'BLOCKING_PROMPT':
      return {
        type: RESUME_EVENT.BLOCKING_PROMPT,
        generation,
        at,
        prompt: { kind: 'choice', fingerprint: contentFp, options: [] },
      };
    case 'PROMPT_ANSWERED':
      return {
        type: RESUME_EVENT.PROMPT_ANSWERED,
        generation,
        at,
        fingerprint: rng() < 0.5 && attempt.prompt ? attempt.prompt.fingerprint : undefined,
      };
    case 'READY_SCREEN':
      return { type: RESUME_EVENT.READY_SCREEN, generation, at };
    case 'INPUT_READY':
      return { type: RESUME_EVENT.INPUT_READY, generation, at };
    case 'NO_BYTE_DEADLINE':
      return { type: RESUME_EVENT.NO_BYTE_DEADLINE, generation, at };
    case 'QUIET_DEADLINE':
      return { type: RESUME_EVENT.QUIET_DEADLINE, generation, at };
    case 'SAFETY_DEADLINE':
      return { type: RESUME_EVENT.SAFETY_DEADLINE, generation, at };
    case 'PTY_EXIT':
      return { type: RESUME_EVENT.PTY_EXIT, generation, at, exitCode: 0 };
    case 'CANCEL':
      return { type: RESUME_EVENT.CANCEL, generation, at };
    default:
      throw new Error(`unreachable event kind: ${kind}`);
  }
}

function assertInvariant(attempt, seed, step) {
  const promptKey = attempt.prompt && attempt.prompt.promptKey;
  const alreadyAnswered = !!promptKey && attempt.answeredPromptKeys.includes(promptKey);
  assert.ok(
    !(attempt.phase === RESUME_PHASE.AWAITING_USER && alreadyAnswered),
    `seed=${seed} step=${step}: phase=AWAITING_USER with already-answered promptKey ${promptKey} `
    + `(ring=${JSON.stringify(attempt.answeredPromptKeys)})`,
  );
}

test('an already-answered promptKey never coexists with phase AWAITING_USER (>=500 random sequences)', () => {
  const SEQUENCE_COUNT = 500;
  const STEPS_PER_SEQUENCE = 24;

  for (let seed = 1; seed <= SEQUENCE_COUNT; seed += 1) {
    const rng = makeRng(seed * 2654435761);
    let attempt = createResumeAttempt({
      sessionId: `seed-${seed}`,
      generation: 1,
      provider: 'claude',
      startedAt: 0,
    });
    let at = 0;
    assertInvariant(attempt, seed, 0);
    for (let step = 1; step <= STEPS_PER_SEQUENCE; step += 1) {
      at += 1 + Math.floor(rng() * 5000);
      const event = randomEvent(rng, attempt, 1, at);
      const result = reduceResumeAttempt(attempt, event);
      attempt = result.attempt;
      assertInvariant(attempt, seed, step);
    }
  }
});
