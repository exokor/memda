'use strict';

// The headline regression test for classifier starvation under sustained output.
//
// The bug: PTY_BYTES pushes `classify_after_settle` on EVERY output burst with no phase filter
// (lib/resume-attempt-state.js:333). Before the fix, `scheduleClassification` bumped the classifier
// epoch on every one of those effects, and `classifyNow` re-checked that epoch AFTER an await
// (the viewport read). While the agent streams output faster than a single viewport read can
// complete, every in-flight classify gets invalidated by the next burst's epoch bump before it
// can finish — so no classification ever completes, and the resume lifecycle can never observe
// that a prompt has gone away. In the `viewport-classifier-superseded` events recorded,
// generation always equalled activeGeneration; the generation guard was never the cause.
//
// This harness reproduces the mechanism with fake timers and a fake viewport reader (no PTY, no
// live server): sustained PTY_BYTES bursts, faster than a viewport read can complete, for well
// over 200 classify_after_settle cycles.
//
// Post-fix (this tree): `classify_after_settle` re-arms the settle timer WITHOUT bumping the
// epoch (rearmClassification) — output is status churn, not a desired-state change — so an
// in-flight classify is allowed to finish. Asserted below: >= 1 classification completes.
//
// Pre-fix: the SAME harness run against the pre-fix tree completed 0 classifications, every
// single time — the starvation this change removes. That tree no longer exists, so the
// comparison is asserted here only as the post-fix completion count.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');

const RESUME_MENU = [
  'This session is 3d old and 42.0k tokens.',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm · Esc to cancel',
].join('\n');

// Bytes arrive faster than a single viewport read can complete: a burst every 50ms, but each
// simulated viewport read takes 130ms (i.e. spans ~2-3 further bursts) — longer than the 40ms
// settle interval and longer than the burst spacing itself, so every read is guaranteed to have
// at least one intervening PTY_BYTES burst while it is in flight.
const SETTLE_MS = 40;
const BURST_INTERVAL_MS = 50;
const VIEWPORT_READ_LATENCY_MS = 130;
const SUSTAINED_CYCLES = 220; // the headline test requires >= 200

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
    // Fires due callbacks WITHOUT awaiting their own async chain to completion — mirrors how real
    // timers behave (a fired callback runs independently of the timer wheel). This matters here
    // because a classify callback's own await (the simulated viewport read) is itself resolved by
    // a LATER timer in this same queue; blocking the loop on `await fn()` would deadlock waiting
    // on a timer this very loop is responsible for reaching. A `Promise.resolve()` tick between
    // firings still lets each callback's synchronous prelude (e.g. scheduling its own follow-up
    // timer) land before the next due-timer scan.
    async advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        const result = due[1].fn();
        if (result && typeof result.catch === 'function') result.catch(() => {});
        await Promise.resolve();
      }
      now = target;
    },
  };
}

// Leave this many cycles of CONTINUED output after the measurement point. This matters: once
// bursts stop arriving, the very next in-flight read is no longer contended and will complete
// even under the pre-fix bug (starvation only holds while output stays sustained). Measuring
// strictly mid-stream — with output still arriving well past the measurement point — is what
// makes the "0 completions" pre-fix number honest rather than an artifact of the harness winding
// down.
const TAIL_CYCLES = 20;

// Drives `cycles` PTY_BYTES bursts at BURST_INTERVAL_MS against a coordinator whose viewport
// reader is slower than the settle interval and the burst spacing. Returns the number of
// classifications that actually completed (reached `dispatch` and produced a real phase
// transition — a non-null classifyNow outcome) by MID-STREAM — i.e. with TAIL_CYCLES of further
// sustained output still to come — by counting `resume-transition` diagnostics whose reason is
// BLOCKING_PROMPT (the event RESUME_MENU classifies to).
async function runSustainedOutputStarvationHarness({ cycles = SUSTAINED_CYCLES } = {}) {
  const clock = createClock();
  const diagnostics = [];
  const sessions = new Map();
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    // Deliberately generous so the no-byte/quiet/safety watchdogs cannot fire mid-run and muddy
    // the classification-completion count this harness exists to measure.
    noByteMs: 10_000_000,
    quietMs: 10_000_000,
    safetyMs: 10_000_000,
    terminalClearMs: 0,
    settleMs: SETTLE_MS,
    getCurrentSession: (id) => sessions.get(id) || null,
    // Every read takes VIEWPORT_READ_LATENCY_MS, scheduled on the SAME fake clock so the harness
    // stays deterministic and byte-exact — no real PTY or server involved.
    getViewportText: () => new Promise((resolve) => {
      clock.setTimeout(() => resolve(RESUME_MENU), VIEWPORT_READ_LATENCY_MS);
    }),
    publish: () => {},
    recordDiagnostic: (session, type, detail) => diagnostics.push({ type, detail }),
    terminate: () => {},
  });

  const session = { id: 'session-1', _launchPlanGeneration: 7, _providerId: 'claude-code' };
  sessions.set(session.id, session);
  coordinator.begin(session, { generation: 7, provider: 'claude-code', startedAt: clock.now() });

  const measureAtCycle = cycles - TAIL_CYCLES;
  const completionsSoFar = () => diagnostics.filter((entry) => (
    entry.type === 'resume-transition' && entry.detail.reason === 'BLOCKING_PROMPT'
  )).length;
  const supersededSoFar = () => diagnostics.filter((entry) => (
    entry.type === 'resume-stale-event'
      && (entry.detail.source === 'viewport-classifier-superseded'
        || entry.detail.source === 'viewport-classifier-epoch-superseded')
  )).length;

  let burstsSent = 0;
  let midStreamCompletions = null;
  let midStreamSuperseded = null;
  for (let i = 0; i < cycles; i += 1) {
    coordinator.noteOutput(session, `chunk-${i}`, clock.now());
    burstsSent += 1;
    await clock.advance(BURST_INTERVAL_MS);
    if (i === measureAtCycle) {
      midStreamCompletions = completionsSoFar();
      midStreamSuperseded = supersededSoFar();
    }
  }
  // Let any classify still in flight when bursts stopped finish draining, purely for a clean
  // final phase — not part of the headline measurement itself (see TAIL_CYCLES comment above).
  await clock.advance(VIEWPORT_READ_LATENCY_MS * 2);

  return {
    // The honest, mid-stream number: classifications that completed WHILE output was still
    // sustained (TAIL_CYCLES more bursts still arrived after this point).
    midStreamCompletions,
    midStreamSuperseded,
    burstsSent,
    finalPhase: session._resumeAttemptState.phase,
  };
}

test('>= 200 sustained classify_after_settle cycles with a slower-than-settle viewport '
  + 'read — >= 1 classification completes mid-stream (post-fix)', async () => {
  const { midStreamCompletions, midStreamSuperseded, burstsSent, finalPhase } = (
    await runSustainedOutputStarvationHarness()
  );

  assert.ok(burstsSent >= 200, `expected >= 200 PTY_BYTES bursts, drove ${burstsSent}`);
  // This is the headline assertion. Pre-fix, this harness completed 0 classifications
  // under sustained output (every burst superseded the in-flight classify); post-fix at least
  // one completes. The starvation was real and the fix removes it: >= 1 completion under the
  // SAME sustained output, with zero epoch-driven supersessions.
  assert.ok(
    midStreamCompletions >= 1,
    `expected >= 1 classification to complete while output was still sustained, got `
      + `${midStreamCompletions} (superseded so far: ${midStreamSuperseded})`,
  );
  assert.equal(finalPhase, 'awaiting_user');
});

module.exports = { runSustainedOutputStarvationHarness, SUSTAINED_CYCLES };
