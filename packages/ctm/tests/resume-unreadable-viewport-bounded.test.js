'use strict';

// A resume viewport can report `resume-viewport-unreadable {reason:"timeout"}`. `resolveQuietDeadline`
// re-armed the quiet deadline on EVERY unreadable read with no cap, so the viewport was never
// classified and no evidence probe ever fired, leaving every resume to wait out the hard ceiling —
// the user's "The agent did not respond while resuming." — even though the agent had already painted.
// An unreadable mirror says nothing about the agent, so it must not KILL; but it must also not mean
// "wait the full ceiling".

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');
const { RESUME_EVENT } = require('../lib/resume-attempt-state');

function createClock(start = 100) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    pending() { return timers.size; },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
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

function harness(viewportResult) {
  const clock = createClock();
  const sessions = new Map();
  const diagnostics = [];
  const publications = [];
  const terminations = [];
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 50,
    quietMs: 100,
    safetyMs: 100000,
    terminalClearMs: 0,
    settleMs: 10,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => viewportResult(),
    publish: (session, resume, transition) => publications.push({ session, resume, transition }),
    recordDiagnostic: (session, type, detail) => diagnostics.push({ type, detail }),
    terminate: (session, failure) => terminations.push({ failure }),
    // The live quiet interval is 120s; the bound is a TIME budget, so tests shrink the window
    // rather than the poll count (a count-based bound meant 12 minutes live — see the module).
    unreadableViewportMaxMs: 400,
  });
  return { clock, coordinator, sessions, diagnostics, publications, terminations };
}

function startedSession(h) {
  const s = { id: 'session-1', _launchPlanGeneration: 7, _providerId: 'claude-code' };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  // The live shape: bytes arrived and the screen painted, then the mirror went unreadable.
  h.coordinator.noteOutput(s, 'hello from the agent', 110);
  h.coordinator.dispatch(s, { type: RESUME_EVENT.RENDERED_FRAME, generation: 7, at: 111 });
  return s;
}

test('an always-unreadable viewport stops deferring and admits instead of retrying forever', async () => {
  const h = harness(() => ({ ok: false, text: '', reason: 'timeout' }));
  const s = startedSession(h);

  await h.clock.advance(5000);

  const unreadable = h.diagnostics.filter((d) => d.type === 'resume-viewport-unreadable');
  assert.ok(unreadable.length > 0, 'the unreadable mirror must still be recorded');
  const exhausted = h.diagnostics.filter((d) => d.type === 'resume-viewport-unreadable-exhausted');
  assert.equal(exhausted.length, 1, 'exhaustion must be recorded exactly once, not re-armed forever');
  assert.ok(
    exhausted[0].detail.unsettledMs >= 400,
    'exhaustion must be decided by elapsed unsettled TIME, not a poll count',
  );
  assert.equal(s._resumeAttemptState.phase, 'ready', 'the session must become usable');
  assert.equal(s._resumeAttemptState.evidenceSource, 'ceiling');
  assert.deepEqual(
    s._resumeAttemptState.degraded,
    { reason: 'readiness_unverified', at: s._resumeAttemptState.readyAt },
    'admitting on an unreadable mirror must stay honestly marked unverified',
  );
  assert.equal(h.terminations.length, 0, 'an unreadable mirror is not evidence against the agent');
});

test('a readable viewport is unaffected — the counter resets and classification still runs', async () => {
  let readable = false;
  const h = harness(() => (readable
    ? { ok: true, text: 'ready\n> ', reason: '', seedProvenance: 'live', liveBytesSinceSeed: 12 }
    : { ok: false, text: '', reason: 'timeout' }));
  const s = startedSession(h);

  await h.clock.advance(250);
  readable = true;
  await h.clock.advance(250);

  assert.equal(
    h.diagnostics.filter((d) => d.type === 'resume-viewport-unreadable-exhausted').length,
    0,
    'a mirror that recovers must never reach exhaustion',
  );
  assert.equal(h.terminations.length, 0);
});

test('a readable but MID-WRITE screen is never used as kill evidence, and is still bounded', async () => {
  // The seed/output burst has not finished painting: the screen is real but half-drawn. Reading it
  // as "no composer" is exactly the false-failure this must not commit.
  const h = harness(() => ({
    ok: true, writesPending: true, text: 'partially painted', reason: '',
    seedProvenance: 'seed-only', liveBytesSinceSeed: 0,
  }));
  const s = startedSession(h);

  await h.clock.advance(5000);

  assert.equal(h.terminations.length, 0, 'a mid-write screen must never terminate the attempt');
  const unsettled = h.diagnostics.filter((d) => d.type === 'resume-viewport-unsettled');
  assert.ok(unsettled.length > 0, 'the unsettled read must be recorded as such, not as unreadable');
  assert.equal(unsettled[0].detail.reason, 'writes-pending');
  assert.equal(
    h.diagnostics.filter((d) => d.type === 'resume-viewport-unreadable-exhausted').length, 1,
    'and it must share the same bound so it cannot defer forever',
  );
  assert.equal(s._resumeAttemptState.phase, 'ready');
});
