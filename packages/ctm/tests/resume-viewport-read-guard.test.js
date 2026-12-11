'use strict';

// Regression cover for the false "Codex stopped before reaching an interactive
// composer" banner. The resume lifecycle decided readiness from the headless terminal mirror, but
// every read failure (worker timeout, missing mirror, 0x0 mirror) collapsed to '' — which is
// indistinguishable from a genuinely blank, composer-less screen. Under host overload the mirror
// stayed unreadable for minutes while the agent was alive and streaming, so the quiet deadline
// killed a healthy resume and blamed the agent.
//
// The guard's contract: absence of evidence is never evidence of failure.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');

const READY_COMPOSER = '> \n? for shortcuts';
const BUSY_SCREEN = '✻ Thinking… (esc to interrupt)';
const RESTORING = 'Still restoring session state...';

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

// `read` is whatever getViewportText should resolve to — a {ok,text,reason} object or a bare
// string (the legacy form, which must keep being trusted as a real observation).
function harness(options = {}) {
  const clock = createClock();
  const sessions = new Map();
  const diagnostics = [];
  const terminations = [];
  let read = { ok: true, text: '' };
  let reads = 0;
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 50,
    quietMs: 100,
    safetyMs: 100_000,
    settleMs: 10,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => { reads += 1; return read; },
    publish: () => {},
    recordDiagnostic: (session, type, detail) => diagnostics.push({ type, detail }),
    terminate: (session, failure) => terminations.push({ failure }),
    // This file tests the read-guard's kill-vs-defer discrimination, so hold the kill policy
    // constant regardless of the server default (an earlier change flipped
    // CTM_RESUME_WATCHDOG_KILL to default-ON; CTM_RESUME_WATCHDOG_KILL=0 restores the old
    // mark-only-forever downgrade).
    watchdogKillEnabled: true,
    ...options,
  });
  return {
    clock,
    coordinator,
    sessions,
    diagnostics,
    terminations,
    readCount: () => reads,
    setRead(value) { read = value; },
  };
}

function session(generation = 7) {
  return { id: 'session-1', _launchPlanGeneration: generation, _providerId: 'claude-code' };
}

// Drives a session to LOADING, then lets the quiet deadline elapse.
async function loadUntilQuiet(h, s) {
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'startup', h.clock.now());
  await h.clock.advance(120);
}

test('unreadable mirror does not block the resume at the quiet deadline', async () => {
  const h = harness();
  const s = session();
  h.setRead({ ok: false, text: '', reason: 'timeout' });
  await loadUntilQuiet(h, s);

  assert.equal(s._resumeAttemptState.phase, 'loading', 'must stay loading, not blocked');
  assert.equal(h.terminations.length, 0, 'must not kill the agent');
  const unreadable = h.diagnostics.filter((d) => d.type === 'resume-viewport-unreadable');
  assert.ok(unreadable.length >= 1, 'records why it deferred');
  assert.equal(unreadable[0].detail.reason, 'timeout');
});

test('every unreadable reason defers rather than blocks', async () => {
  for (const reason of ['timeout', 'no-mirror', 'zero-dim-mirror', 'post-failed', 'threw']) {
    const h = harness();
    const s = session();
    h.setRead({ ok: false, text: '', reason });
    await loadUntilQuiet(h, s);
    assert.equal(s._resumeAttemptState.phase, 'loading', `${reason} must not block`);
    assert.equal(h.terminations.length, 0, `${reason} must not terminate`);
  }
});

test('a mirror that becomes readable and shows a composer resolves to ready', async () => {
  const h = harness();
  const s = session();
  h.setRead({ ok: false, text: '', reason: 'zero-dim-mirror' });
  await loadUntilQuiet(h, s);
  assert.equal(s._resumeAttemptState.phase, 'loading');

  // Mirror recovers. The re-armed quiet deadline re-reads and must notice the composer that was
  // there all along instead of blocking on stale phase alone.
  h.setRead({ ok: true, text: READY_COMPOSER, reason: '' });
  await h.clock.advance(120);

  assert.equal(s._resumeAttemptState.phase, 'ready');
  assert.equal(h.terminations.length, 0);
});

test('a readable, genuinely composer-less screen still blocks (no regression)', async () => {
  const h = harness();
  const s = session();
  h.setRead({ ok: true, text: RESTORING, reason: '' });
  await loadUntilQuiet(h, s);

  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'quiet_before_composer');
  assert.equal(h.terminations.length, 1);
});

test('a busy screen at the quiet deadline defers instead of blocking', async () => {
  const h = harness();
  const s = session();
  h.setRead({ ok: true, text: BUSY_SCREEN, reason: '' });
  await loadUntilQuiet(h, s);

  assert.equal(s._resumeAttemptState.phase, 'loading', 'actively generating is the opposite of quiet');
  assert.equal(h.terminations.length, 0);
  assert.ok(h.diagnostics.some((d) => d.type === 'resume-quiet-deadline-busy'));
});

test('legacy bare-string viewports are still trusted as real observations', async () => {
  const h = harness({ getViewportText: async () => RESTORING });
  const s = session();
  await loadUntilQuiet(h, s);

  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'quiet_before_composer');
});

test('a thrown viewport read is treated as unreadable, not as a blank screen', async () => {
  const h = harness({ getViewportText: async () => { throw new Error('worker gone'); } });
  const s = session();
  await loadUntilQuiet(h, s);

  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(h.terminations.length, 0);
});

test('viewportReadGuard:false restores the old blocking behavior', async () => {
  const h = harness({ viewportReadGuard: false });
  const s = session();
  h.setRead({ ok: false, text: '', reason: 'timeout' });
  await loadUntilQuiet(h, s);

  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'quiet_before_composer');
});

test('a permanently unreadable mirror is still bounded by the safety deadline', async () => {
  const h = harness({ quietMs: 50, safetyMs: 300 });
  const s = session();
  h.setRead({ ok: false, text: '', reason: 'no-mirror' });
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'startup', h.clock.now());

  await h.clock.advance(1_000);

  assert.equal(s._resumeAttemptState.phase, 'blocked', 'deferring must not mean forever');
  assert.equal(s._resumeAttemptState.failure.reason, 'resume_active_budget_exceeded');
  // The unreadable reason is retained so the terminal verdict can name the mirror, not the agent.
  assert.equal(s._resumeViewportUnreadableReason, 'no-mirror');
});

test('unreadable reason is cleared once a read succeeds', async () => {
  const h = harness();
  const s = session();
  h.setRead({ ok: false, text: '', reason: 'timeout' });
  await loadUntilQuiet(h, s);
  assert.equal(s._resumeViewportUnreadableReason, 'timeout');

  h.setRead({ ok: true, text: READY_COMPOSER, reason: '' });
  await h.clock.advance(120);
  assert.equal(s._resumeViewportUnreadableReason, '');
});

test('classification does not publish a viewport it never read', async () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setRead({ ok: true, text: RESTORING, reason: '' });
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'first', h.clock.now());
  await h.clock.advance(10);
  const goodEvidence = s._resumeAttemptState.evidence;
  assert.ok(goodEvidence, 'baseline evidence captured from a successful read');

  // A failed read must not overwrite that evidence with a false blank.
  h.setRead({ ok: false, text: '', reason: 'timeout' });
  h.coordinator.noteOutput(s, 'second', h.clock.now());
  await h.clock.advance(10);

  assert.deepEqual(s._resumeAttemptState.evidence, goodEvidence);
  assert.ok(h.diagnostics.some(
    (d) => d.type === 'resume-viewport-unreadable' && d.detail.source === 'viewport-classifier',
  ));
});
