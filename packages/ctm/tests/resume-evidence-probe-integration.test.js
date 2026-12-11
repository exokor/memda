'use strict';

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

function harness({ dialog = false, respondToProbe = true } = {}) {
  const clock = createClock();
  const sessions = new Map();
  const probes = [];
  let viewport = {
    ok: true,
    text: 'startup output',
    readinessText: '',
    seedProvenance: 'seeded',
    liveBytesSinceSeed: 0,
  };
  let coordinator;
  coordinator = createResumeSessionCoordinator({
    env: { CTM_RESUME_EVIDENCE_PROBE: '1' },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 100_000,
    quietMs: 100_000,
    safetyMs: 100_000,
    settleMs: 40,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => viewport,
    publish: () => {},
    recordDiagnostic: () => {},
    terminate: () => {},
    // This is deliberately a reducer/wiring stub. The real PTY resize seam is covered by
    // resume-pty-nudge-control.test.js and resume-evidence-probe-server.test.js.
    probeForEvidence(session, reason) {
      probes.push({ at: clock.now(), reason });
      session._resumeEvidenceProbes = (session._resumeEvidenceProbes || 0) + 1;
      session._resumeLastProbeAt = clock.now();
      if (!respondToProbe) return true;
      const composer = [
        '— Worked for 2m 10s —',
        '',
        '› Use /skills to list available skills',
        '',
        'gpt-example xhigh · ~/repo',
      ].join('\n');
      viewport = {
        ok: true,
        text: composer,
        readinessText: composer,
        seedProvenance: 'live',
        liveBytesSinceSeed: 3,
      };
      coordinator.noteOutput(session, '\x1b[2J> ', clock.now());
      return true;
    },
  });
  const session = {
    id: 'probe-session',
    _launchPlanGeneration: 2,
    _providerId: 'codex',
    _resumeLoadingFileSize: 128 * 1024 * 1024,
  };
  sessions.set(session.id, session);
  coordinator.begin(session, { generation: 2, provider: 'codex', startedAt: clock.now() });
  coordinator.noteOutput(session, 'startup output', clock.now());
  coordinator.dispatch(session, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 2,
    at: clock.now(),
  });
  if (dialog) {
    coordinator.dispatch(session, {
      type: RESUME_EVENT.BLOCKING_PROMPT,
      generation: 2,
      at: clock.now(),
      prompt: { kind: 'choice', fingerprint: 'prompt-1', title: 'Choose', options: [] },
    });
  }
  return { clock, coordinator, probes, session };
}

test('stubbed probe response reaches input-ready through coordinator wiring', async () => {
  const h = harness();
  await h.clock.advance(1499);
  assert.equal(h.probes.length, 0);
  await h.clock.advance(1);
  assert.deepEqual(h.probes, [{ at: 1600, reason: 'painted-surface' }]);
  await h.clock.advance(40);
  assert.equal(h.session._resumeProbeResponseAt, 1600);
  assert.equal(h.session._resumeLiveComposerSeenAt, 1640);
  assert.equal(h.session._resumeAttemptState.phase, 'ready');
});

test('an awaiting-user dialog suppresses every scheduled evidence probe', async () => {
  const h = harness({ dialog: true });
  await h.clock.advance(10_000);
  assert.equal(h.probes.length, 0);
  assert.equal(h.session._resumeAttemptState.phase, 'awaiting_user');
});

test('an unresolvable viewport remains bounded over ten minutes', async () => {
  const h = harness({ respondToProbe: false });
  await h.clock.advance(600_000);
  assert.equal(h.probes.length, 12);
  assert.ok(h.session._resumeClassifyRetries <= 8);
});
