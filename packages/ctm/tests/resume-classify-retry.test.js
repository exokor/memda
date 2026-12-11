'use strict';

// Resume classify-retry: no timer starvation.
//
// After any dispatch, a non-terminal resume attempt (phase not READY/BLOCKED/EXITED/
// AWAITING_USER) must hold >= 1 armed deadline or a pending classify. Before this change,
// three dead-ends could leave an attempt with NO armed classify and no timer other than the
// >=150s quiet watchdog:
//   An unknown VIEWPORT_SETTLED classification returned zero effects.
//   A failed/timed-out headless viewport read (the viewportReadGuard bail in classifyNow)
//        bailed with no re-arm.
//   hasRuntimeProgress (CPU >=1%) postponed the QUIET/SAFETY deadlines by another full
//        window every time it fired — unbounded postponement.
//
// This file covers the classify-retry backoff (armClassifyRetry, the shared
// 'classify' timer slot, the CLASSIFY_RETRY_MAX_ATTEMPTS=8 cap) and the postponement cap that
// closes the unbounded postponement.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');

// Classifies as 'unknown' for the claude-code detector (verified against
// lib/resume-viewport-classifier.js: no waiting/busy/ready signal in this text at all).
const UNCLASSIFIED_SCROLLBACK = 'Some genuinely unclassified scrollback content';

const RESUME_MENU = [
  'This session is 6d old and 113.2k tokens.',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm · Esc to cancel',
].join('\n');

// Same clock shape as tests/resume-viewport-read-guard.test.js: `await due[1].fn()` directly
// (rather than a bare Promise.resolve() tick) so a fired classify timer's own await chain
// (readViewport -> dispatch -> applyEffect -> armTimer for the NEXT retry) is fully settled before
// the loop re-scans for the next due timer. `delays` records every scheduled delay, in call order,
// so tests can assert the exact classify-retry backoff sequence without reaching into the
// coordinator's internal timer-slot bookkeeping.
function createClock(start = 100) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const delays = [];
  return {
    now: () => now,
    delays,
    setTimeout(fn, delay) {
      const id = nextId++;
      const normalized = Math.max(0, Number(delay) || 0);
      delays.push(normalized);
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
  const coordinator = createResumeSessionCoordinator({
    env: { CTM_RESUME_EVIDENCE_PROBE: '1' },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    // Deliberately huge so the no-byte/quiet/safety watchdogs cannot fire mid-test and muddy the
    // classify-retry-specific delay sequence these tests assert on.
    noByteMs: 10_000_000,
    quietMs: 10_000_000,
    safetyMs: 10_000_000,
    terminalClearMs: 0,
    settleMs: 40,
    classifyRetryMs: 250,
    classifyRetryMaxMs: 2000,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => UNCLASSIFIED_SCROLLBACK,
    publish: () => {},
    recordDiagnostic: (session, type, detail) => diagnostics.push({ type, detail }),
    terminate: () => {},
    watchdogKillEnabled: false,
    ...options,
  });
  return { clock, sessions, diagnostics, coordinator };
}

function newSession(generation = 7) {
  return { id: 'session-1', _launchPlanGeneration: generation, _providerId: 'claude-code' };
}

test('unknown VIEWPORT_SETTLED retries eight times then escalates to the bounded evidence probe', async () => {
  const probes = [];
  let read = UNCLASSIFIED_SCROLLBACK;
  const h = harness({
    getViewportText: async () => read,
    probeForEvidence: (session, reason) => {
      session._resumeEvidenceProbes = (session._resumeEvidenceProbes || 0) + 1;
      session._resumeLastProbeAt = h.clock.now();
      probes.push(reason);
      return true;
    },
  });
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'chunk', h.clock.now());

  // Drop the begin()/noteOutput bookkeeping arms (no-byte cancel, loading deadlines, the initial
  // settle timer) from the observation log — only classify-retry arms matter from here on.
  h.clock.delays.length = 0;

  // Settle timer fires -> first classifyNow -> still unknown -> retry #1 armed at 250ms
  // (classifyRetryMs * 2^0).
  await h.clock.advance(40);
  assert.deepEqual(h.clock.delays, [250]);
  assert.equal(s._resumeAttemptState.phase, 'loading', 'unknown classification never changes phase');
  assert.equal(s._resumeClassifyRetries, 1);

  await h.clock.advance(250); // retry #1 fires, still unknown -> retry #2 at 500ms (2^1)
  assert.deepEqual(h.clock.delays, [250, 500]);

  await h.clock.advance(500); // retry #2 fires -> retry #3 at 1000ms (2^2)
  assert.deepEqual(h.clock.delays, [250, 500, 1000]);

  await h.clock.advance(1000); // retry #3 fires -> retry #4 at 2000ms (2^3, exactly the cap)
  assert.deepEqual(h.clock.delays, [250, 500, 1000, 2000]);

  // Retries #5-#8 all cap at classifyRetryMaxMs (2000ms) instead of continuing to double.
  for (let i = 0; i < 4; i += 1) await h.clock.advance(2000);
  assert.deepEqual(h.clock.delays, [250, 500, 1000, 2000, 2000, 2000, 2000, 2000]);
  assert.equal(s._resumeClassifyRetries, 8);

  // Retry #8 has now fired (still unknown) — a 9th classify retry is forbidden, but the
  // attempt must not dead-end. It escalates into the same evidence probe used after paint.
  await h.clock.advance(2000);
  assert.deepEqual(
    h.clock.delays,
    [250, 500, 1000, 2000, 2000, 2000, 2000, 2000, 1000, 2000],
    'no 9th classify retry is armed; the probe uses its remaining initial delay then bounded cadence',
  );
  assert.equal(s._resumeClassifyRetries, 8, 'retry counter stays capped');
  assert.deepEqual(probes, ['classify-retries-exhausted']);
});

test('recovery — once a real classification lands, BLOCKING_PROMPT is dispatched, phase '
  + 'becomes awaiting_user, and the retry counter resets to 0', async () => {
  let read = UNCLASSIFIED_SCROLLBACK;
  const h = harness({ getViewportText: async () => read });
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'chunk', h.clock.now());

  await h.clock.advance(40); // settle -> retry #1 armed (250ms), still unknown
  assert.equal(s._resumeClassifyRetries, 1);
  await h.clock.advance(250); // retry #1 fires -> retry #2 armed (500ms), still unknown
  assert.equal(s._resumeClassifyRetries, 2);
  await h.clock.advance(500); // retry #2 fires -> retry #3 armed (1000ms), still unknown
  assert.equal(s._resumeClassifyRetries, 3);

  // The menu genuinely reappears before retry #3 fires.
  read = RESUME_MENU;
  await h.clock.advance(1000); // retry #3 fires -> classifyNow reads the menu -> BLOCKING_PROMPT

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  assert.equal(s._resumeClassifyRetries, 0, 'retry counter resets once a real classification lands');
  const promptTransitions = h.diagnostics.filter(
    (d) => d.type === 'resume-transition' && d.detail.reason === 'BLOCKING_PROMPT',
  );
  assert.ok(promptTransitions.length >= 1, 'BLOCKING_PROMPT was dispatched');
});

test('an unreadable viewport retries, then escalates to evidence probing at the retry cap', async () => {
  const probes = [];
  let read = { ok: false, text: '', reason: 'timeout' };
  const h = harness({
    getViewportText: async () => read,
    probeForEvidence: (session, reason) => {
      session._resumeEvidenceProbes = (session._resumeEvidenceProbes || 0) + 1;
      session._resumeLastProbeAt = h.clock.now();
      probes.push(reason);
      return true;
    },
  });
  const s = newSession();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: h.clock.now() });
  h.coordinator.noteOutput(s, 'chunk', h.clock.now());
  h.clock.delays.length = 0;

  // Settle timer fires -> classifyNow -> viewportReadGuard bail (read.ok === false) -> retry armed.
  await h.clock.advance(40);
  assert.deepEqual(h.clock.delays, [250]);
  assert.equal(s._resumeClassifyRetries, 1);
  assert.ok(h.diagnostics.some((d) => d.type === 'resume-viewport-unreadable'));

  // Simulate having already burned through all 8 retries: the next read-guard bail must not
  // re-arm classification, but it must escalate instead of waiting on nothing.
  s._resumeClassifyRetries = 8;
  h.diagnostics.length = 0;
  h.coordinator.noteOutput(s, 'chunk-2', h.clock.now()); // arms a fresh settle timer (not a retry)
  h.clock.delays.length = 0;
  await h.clock.advance(40); // settle fires -> classifyNow -> still unreadable -> cap reached
  assert.deepEqual(h.clock.delays, [1420], 'the retry cap arms only the remaining initial probe delay');
  assert.equal(s._resumeClassifyRetries, 8, 'retry counter is not bumped past the cap');
  assert.deepEqual(probes, []);
  await h.clock.advance(1420);
  assert.deepEqual(probes, ['classify-retries-exhausted']);
  assert.ok(h.diagnostics.some((d) => d.type === 'resume-viewport-unreadable'));
});

test('hasRuntimeProgress postpones the QUIET deadline at most once per attempt — the '
  + 'second firing proceeds to normal resolution even though runtime progress is still detected',
async () => {
  const diagnostics = [];
  const clock = createClock();
  const sessions = new Map();
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 10_000_000,
    quietMs: 100,
    safetyMs: 10_000_000,
    terminalClearMs: 0,
    // Huge so the settle timer from noteOutput cannot fire mid-test and interfere.
    settleMs: 10_000_000,
    hasRuntimeProgress: () => true,
    watchdogKillEnabled: false,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => ({ ok: true, text: UNCLASSIFIED_SCROLLBACK, reason: '' }),
    publish: () => {},
    recordDiagnostic: (session, type, detail) => diagnostics.push({ type, detail }),
    terminate: () => {},
  });
  const s = newSession();
  sessions.set(s.id, s);
  coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: clock.now() });
  coordinator.noteOutput(s, 'chunk', clock.now());

  const runtimeProgressCount = () => (
    diagnostics.filter((d) => d.type === 'resume-watchdog-runtime-progress').length
  );
  const stalledCount = () => diagnostics.filter((d) => d.type === 'resume-stalled').length;

  // First QUIET_DEADLINE firing: postponement budget is unspent -> record-only postponement,
  // re-arms a full quiet window, no reducer dispatch at all.
  await clock.advance(120);
  assert.equal(runtimeProgressCount(), 1, 'first firing postpones once');
  assert.equal(stalledCount(), 0, 'first firing must not reach the normal resolution path');
  assert.equal(s._resumeAttemptState.phase, 'loading');

  // Second QUIET_DEADLINE firing: postponement budget (1 per attempt) already spent -> falls
  // through to the normal deadline-resolution path (reads the viewport, classifies, dispatches
  // QUIET_DEADLINE to the reducer) even though hasRuntimeProgress still reports true.
  await clock.advance(120);
  assert.equal(runtimeProgressCount(), 1, 'no second postponement — the budget is per-attempt, not per-firing');
  assert.equal(stalledCount(), 1, 'second firing proceeds to the normal resolution path (mark-only stall)');

  // A third firing must not somehow get a fresh postponement budget either.
  await clock.advance(120);
  assert.equal(runtimeProgressCount(), 1, 'never a third full postponement window');
});
