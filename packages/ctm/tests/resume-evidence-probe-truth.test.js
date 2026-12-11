'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');
const { RESUME_EVENT } = require('../lib/resume-attempt-state');

function createClock(start = 100) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        current = due[1].at;
        await due[1].fn();
      }
      current = target;
    },
  };
}

test('a mute child reports applied probes and zero responses without readiness evidence', async () => {
  const clock = createClock();
  const diagnostics = [];
  const sessions = new Map();
  const coordinator = createResumeSessionCoordinator({
    env: { CTM_RESUME_EVIDENCE_PROBE: '1' },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 1_000_000,
    quietMs: 1_000_000,
    safetyMs: 1_000_000,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => ({ ok: true, text: '', readinessText: '' }),
    publish: () => {},
    recordDiagnostic: (_session, event, detail) => diagnostics.push({ event, detail }),
    terminate: () => {},
    probeForEvidence(session) {
      const at = clock.now();
      session._resumeEvidenceProbes = (session._resumeEvidenceProbes || 0) + 1;
      session._resumeLastProbeAt = at;
      return { applied: true, at, cols: 119, rows: 30, reason: 'ok' };
    },
  });
  const session = {
    id: 'mute-probe-session',
    _launchPlanGeneration: 1,
    _providerId: 'codex',
  };
  sessions.set(session.id, session);
  coordinator.begin(session, { generation: 1, provider: 'codex', startedAt: clock.now() });
  coordinator.noteOutput(session, 'startup', clock.now());
  coordinator.dispatch(session, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 1,
    at: clock.now(),
  });

  await clock.advance(11_500);

  const probeRows = diagnostics.filter((row) => row.event === 'resume-evidence-probe');
  assert.equal(probeRows.length, 5);
  assert.deepEqual(probeRows.map((row) => row.detail.applied), [true, true, true, true, true]);
  assert.deepEqual(probeRows.map((row) => row.detail.responded), [false, false, false, false, false]);
  assert.deepEqual(probeRows.map((row) => row.detail.respondedMs), [-1, -1, -1, -1, -1]);
  assert.equal(session._resumeProbeAppliedCount, 5);
  assert.equal(session._resumeProbeResponseCount, 0);
  assert.equal(session._resumeProbeFirstResponseMs, -1);
});

// The primary 'child-not-listening'
// gate now lives in evidenceProbeDecision itself (paintedAt == null), so scheduleEvidenceProbe never
// calls probeForEvidence at all in that state — see the dedicated coordinator test below. This test
// keeps exercising the SECONDARY path: a probeForEvidence implementation that decides
// child-not-listening by its own means even though the decision gate said probe:true (defensive —
// e.g. a future app-server/process-state signal). Previously this path was a dead end (no
// re-arm on any non-applied result); the fix re-arms on decision.nextCheckMs regardless of
// `applied`, so probing resumes instead of stopping after the first suppressed probe.
test('probeUndeliv: session._resumeProbeUndelivCount increments only for a suppressed (child-not-listening) probe, never for an applied one', async () => {
  const clock = createClock();
  const diagnostics = [];
  const sessions = new Map();
  let call = 0;
  const coordinator = createResumeSessionCoordinator({
    env: { CTM_RESUME_EVIDENCE_PROBE: '1' },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 1_000_000,
    quietMs: 1_000_000,
    safetyMs: 1_000_000,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => ({ ok: true, text: '', readinessText: '' }),
    publish: () => {},
    recordDiagnostic: (_session, event, detail) => diagnostics.push({ event, detail }),
    terminate: () => {},
    probeForEvidence(session) {
      call += 1;
      const at = clock.now();
      // First probe: suppressed, as if probeForEvidence itself determined child-not-listening (the
      // defensive fallback path — see the comment above). Later probes: genuinely applied.
      if (call === 1) return { applied: false, at, cols: 0, rows: 0, reason: 'child-not-listening' };
      session._resumeEvidenceProbes = (session._resumeEvidenceProbes || 0) + 1;
      session._resumeLastProbeAt = at;
      return { applied: true, at, cols: 119, rows: 30, reason: 'ok' };
    },
  });
  const session = { id: 'undeliv-probe-session', _launchPlanGeneration: 1, _providerId: 'codex' };
  sessions.set(session.id, session);
  coordinator.begin(session, { generation: 1, provider: 'codex', startedAt: clock.now() });
  coordinator.noteOutput(session, 'startup', clock.now());
  coordinator.dispatch(session, { type: RESUME_EVENT.RENDERED_FRAME, generation: 1, at: clock.now() });

  // Small window: just enough for the suppressed first probe (fires after the 1500ms post-paint
  // delay) and one re-armed follow-up (2000ms tier-1 interval later) to prove the fix — a
  // suppressed, non-applied result still re-arms instead of ending the probe loop for the run.
  await clock.advance(5_000);

  assert.ok(call >= 2, 'fix: a suppressed probe must still re-arm — the loop must not die after call 1');
  assert.equal(session._resumeProbeUndelivCount, 1, 'exactly one suppressed probe incremented the counter');
  assert.ok(session._resumeProbeAppliedCount >= 1, 'a later, genuinely applied probe fired once evidence existed');
});

// "no probe is written to the pty before
// first-draw evidence exists". This drives the REAL production path that reaches
// scheduleEvidenceProbe before any RENDERED_FRAME/first-byte event ever fires: repeated
// classify passes that settle on an 'unknown' viewport (lib/resume-attempt-state.js
// VIEWPORT_SETTLED handler) re-arm a classify retry, and once CLASSIFY_RETRY_MAX_ATTEMPTS (8) is
// exceeded, armClassifyRetry falls through to scheduleEvidenceProbe('classify-retries-exhausted').
// Never once in this run does the attempt reach RENDERED_FRAME/firstByteAt, so paintedAt stays
// null throughout — the gate must hold: probeForEvidence must never be called, and probeUndeliv
// must increment instead, budget-free.
test('repeated classify-retry exhaustion before any paint never calls probeForEvidence, only counts probeUndeliv', () => {
  const clock = createClock();
  const sessions = new Map();
  let probeForEvidenceCalls = 0;
  const coordinator = createResumeSessionCoordinator({
    env: { CTM_RESUME_EVIDENCE_PROBE: '1' },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 1_000_000,
    quietMs: 1_000_000,
    safetyMs: 1_000_000,
    viewportReadiness: true,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => ({ ok: true, text: '', readinessText: '' }),
    publish: () => {},
    recordDiagnostic: () => {},
    terminate: () => {},
    probeForEvidence() {
      probeForEvidenceCalls += 1;
      return { applied: true, at: clock.now(), cols: 119, rows: 30, reason: 'ok' };
    },
  });
  const session = { id: 'no-paint-session', _launchPlanGeneration: 1, _providerId: 'codex' };
  sessions.set(session.id, session);
  coordinator.begin(session, { generation: 1, provider: 'codex', startedAt: clock.now() });

  // Drive VIEWPORT_SETTLED('unknown') enough times to exceed CLASSIFY_RETRY_MAX_ATTEMPTS (8) —
  // each dispatch re-arms the shared classify-retry backoff; the (9th) call past the cap is what
  // reaches scheduleEvidenceProbe('classify-retries-exhausted') directly, with the attempt still
  // never having painted (no RENDERED_FRAME/firstByteAt event dispatched anywhere in this test).
  for (let i = 0; i < 10; i += 1) {
    coordinator.dispatch(session, {
      type: RESUME_EVENT.VIEWPORT_SETTLED,
      generation: 1,
      at: clock.now(),
      classification: 'unknown',
    });
  }

  assert.equal(probeForEvidenceCalls, 0, 'no probe may ever be written to the pty before first-draw evidence');
  assert.ok(
    Number(session._resumeProbeUndelivCount) > 0,
    'suppressed pre-paint attempts must be counted as probeUndeliv',
  );
  assert.equal(session._resumeEvidenceProbes || 0, 0, 'suppressed probes must never consume the probe budget');
});
