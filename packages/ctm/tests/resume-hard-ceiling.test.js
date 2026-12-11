'use strict';

// Root cause, reproduced against the REAL reducer (not a mock): once a resuming PTY has
// produced any output byte, lib/resume-attempt-state.js's SAFETY_DEADLINE handler downgrades to a
// `stalled` mark (shouldKillOnWatchdog) instead of terminating the attempt — and keeps doing
// so on every subsequent firing, forever, because stalledMark() re-arms the same deadlines. This
// is exactly what let a session run ~42 minutes, over 4x the nominal 10-minute budget, before
// exiting on its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  reduceResumeAttempt,
} = require('../lib/resume-attempt-state');
const {
  DEFAULT_RESUME_HARD_CEILING_MS,
  resumeHardCeilingEnabled,
  resumeHardCeilingMs,
  resumeHardCeilingDecision,
} = require('../lib/resume-admission');

// --- The existing ceiling is mark-only by design, reproduced on the real reducer -------------

test('a byte-producing attempt downgrades SAFETY_DEADLINE to a mark, never BLOCKED', () => {
  let attempt = createResumeAttempt({ sessionId: 's1', generation: 1, startedAt: 0 });
  attempt = reduceResumeAttempt(attempt, { type: RESUME_EVENT.SPAWNED, generation: 1, at: 0 }).attempt;
  // One byte flows — the TUI paints.
  attempt = reduceResumeAttempt(attempt, {
    type: RESUME_EVENT.PTY_BYTES, generation: 1, at: 1577, byteCount: 4096,
  }).attempt;
  assert.ok(attempt.outputBytes > 0, 'precondition: attempt has produced output');

  // The safety deadline fires repeatedly (as it did for well over the 10-minute budget)
  // with forceKill left at its production default (false — CTM_RESUME_WATCHDOG_KILL unset).
  for (let i = 0; i < 20; i += 1) {
    const result = reduceResumeAttempt(attempt, {
      type: RESUME_EVENT.SAFETY_DEADLINE,
      generation: 1,
      at: 1577 + (i + 1) * 600_000,
      forceKill: false,
    });
    attempt = result.attempt;
    assert.notEqual(attempt.phase, RESUME_PHASE.BLOCKED,
      `firing #${i + 1} must not terminate a byte-producing attempt (mark-only by design)`);
    assert.ok(attempt.stalled, `firing #${i + 1} must leave a stalled mark`);
    assert.ok(
      result.effects.some((e) => e.type === 'arm_loading_deadlines'),
      `firing #${i + 1} must re-arm loading deadlines instead of terminating`,
    );
  }
  // 20 firings x 10 minutes = 200 minutes past the nominal budget and STILL not terminal — this is
  // the unbounded loop this reproduces (the PTY just happened to exit at some point).
  assert.notEqual(attempt.phase, RESUME_PHASE.BLOCKED);
});

test('with CTM_RESUME_WATCHDOG_KILL=1 (forceKill) the same sequence DOES terminate', () => {
  let attempt = createResumeAttempt({ sessionId: 's1', generation: 1, startedAt: 0 });
  attempt = reduceResumeAttempt(attempt, { type: RESUME_EVENT.SPAWNED, generation: 1, at: 0 }).attempt;
  attempt = reduceResumeAttempt(attempt, {
    type: RESUME_EVENT.PTY_BYTES, generation: 1, at: 1577, byteCount: 4096,
  }).attempt;
  const result = reduceResumeAttempt(attempt, {
    type: RESUME_EVENT.SAFETY_DEADLINE, generation: 1, at: 601_577, forceKill: true,
  });
  assert.equal(result.attempt.phase, RESUME_PHASE.BLOCKED);
  // Confirms the mark-only behavior above is a real design switch, not a fixed bug in the
  // reducer itself — which is exactly why this fix is a second, independent mechanism rather
  // than "repair" the first one.
});

// --- Default-ON in source ---------------------------------------------------------------------

test('enabled by default (no env var set)', () => {
  assert.equal(resumeHardCeilingEnabled({}), true);
});

test('only an explicit "0" disables it', () => {
  assert.equal(resumeHardCeilingEnabled({ CTM_RESUME_HARD_CEILING: '0' }), false);
  assert.equal(resumeHardCeilingEnabled({ CTM_RESUME_HARD_CEILING: '1' }), true);
  assert.equal(resumeHardCeilingEnabled({ CTM_RESUME_HARD_CEILING: '' }), true);
});

test('default budget is 10 minutes, overridable via env', () => {
  assert.equal(resumeHardCeilingMs({}), DEFAULT_RESUME_HARD_CEILING_MS);
  assert.equal(resumeHardCeilingMs({ CTM_RESUME_HARD_CEILING_MS: '30000' }), 30_000);
  assert.equal(resumeHardCeilingMs({ CTM_RESUME_HARD_CEILING_MS: 'not-a-number' }), DEFAULT_RESUME_HARD_CEILING_MS);
});

// --- The decision itself fires within ceiling x 1.1, using an injected (short) ceiling ---------

test('fires once elapsed reaches the ceiling, using a short injected budget', () => {
  const anchor = 1_000_000;
  const ceilingMs = 5_000; // short, injected — no 10-minute sleep in this test
  const before = resumeHardCeilingDecision({
    active: true, activationRequestedAt: anchor, now: anchor + ceilingMs - 1, ceilingMs,
  });
  assert.equal(before.action, 'arm');
  assert.equal(before.remainingMs, 1);

  // The exhausted case no longer returns a separate 'fire' action (the sole caller in
  // server.js only ever handled 'arm' and silently dropped 'fire' — see lib/resume-hard-ceiling.js
  // for the production repro). It now folds into 'arm' with remainingMs: 0, so the SAME unedited
  // caller schedules an immediate (next-tick) timer instead of doing nothing.
  const atBoundary = resumeHardCeilingDecision({
    active: true, activationRequestedAt: anchor, now: anchor + ceilingMs, ceilingMs,
  });
  assert.equal(atBoundary.action, 'arm');
  assert.equal(atBoundary.remainingMs, 0);

  // Within ceiling x 1.1 — the stated tolerance.
  const withinTolerance = resumeHardCeilingDecision({
    active: true, activationRequestedAt: anchor, now: anchor + Math.round(ceilingMs * 1.05), ceilingMs,
  });
  assert.equal(withinTolerance.action, 'arm');
  assert.equal(withinTolerance.remainingMs, 0);
});

test('this fires REGARDLESS of PTY output/byte/mark state — the decision takes none as input', () => {
  // The whole point: unlike the reducer's SAFETY_DEADLINE handling above, this decision has no
  // outputBytes/lastOutputAt/stalled parameter at all, so a byte-producing (mark-only-forever)
  // attempt cannot starve it.
  const decision = resumeHardCeilingDecision({
    active: true, activationRequestedAt: 1, now: 700_001, ceilingMs: 600_000,
  });
  assert.equal(decision.action, 'arm');
  assert.equal(decision.remainingMs, 0);
});

// Production repro. A resume that ran ~10% past the
// 600000ms budget was logged `outcome=ready`, never `resume_ceiling_exceeded`: the
// late-(re-)arm call for the generation current when the budget ran out happened AFTER
// the elapsed time already exceeded ceilingMs (e.g. a retry/generation bump far into the
// wait), so no timer was armed for that generation. This models that race.
// Pre-fix this returned 'fire' and the caller's `if (decision.action !== 'arm') return;` dropped it
// on the floor — no timer, so _fireResumeHardCeiling never ran for that generation.
test('a late arm call (already past budget, as in the observed repro) still arms an immediate fire', () => {
  const activationRequestedAt = 1_750_000_000_000; // a round epoch, ms
  const lateArmAt = activationRequestedAt + 658_654; // when the retry that actually got resumed spawned
  const decision = resumeHardCeilingDecision({
    active: true,
    activationRequestedAt,
    now: lateArmAt,
    ceilingMs: 600_000,
  });
  assert.equal(decision.action, 'arm', 'must still arm — action stays actionable by the unedited caller');
  assert.equal(decision.remainingMs, 0, 'schedules on the next tick instead of being silently dropped');
});

test('an inactive attempt is skipped, never fires', () => {
  const decision = resumeHardCeilingDecision({
    active: false, activationRequestedAt: 0, now: 10_000_000, ceilingMs: 600_000,
  });
  assert.equal(decision.action, 'skip');
});

test('a missing anchor arms the full budget rather than firing immediately on bad data', () => {
  const decision = resumeHardCeilingDecision({
    active: true, activationRequestedAt: 0, now: 1_000, ceilingMs: 600_000,
  });
  assert.equal(decision.action, 'arm');
  assert.equal(decision.remainingMs, 600_000);
});
