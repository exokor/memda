'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator } = require('../lib/resume-session-coordinator');
const { RESUME_EVENT } = require('../lib/resume-attempt-state');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');

const RESUME_MENU = [
  'This session is 6d old and 113.2k tokens.',
  '\u276f 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm \u00b7 Esc to cancel',
].join('\n');

const CODEX_NETWORK_APPROVAL = [
  'Do you want to approve network access to "blocked-egress.example.invalid"?',
  '1. Yes, just this once (y)',
  '2. Yes, and allow this host for this conversation (a)',
  '3. Yes, and allow this host in the future (p)',
  '4. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel or o to open thread',
].join('\n');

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
      while (true) {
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
  const publications = [];
  const diagnostics = [];
  const terminations = [];
  let viewport = '';
  const coordinator = createResumeSessionCoordinator({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    noByteMs: 50,
    quietMs: 100,
    safetyMs: 500,
    terminalClearMs: 0,
    settleMs: 10,
    getCurrentSession: (id) => sessions.get(id) || null,
    getViewportText: async () => viewport,
    publish: (session, resume, transition) => publications.push({ session, resume, transition }),
    recordDiagnostic: (session, type, detail) => diagnostics.push({ session, type, detail }),
    terminate: (session, failure) => terminations.push({ session, failure }),
    ...options,
  });
  return {
    clock,
    coordinator,
    sessions,
    publications,
    diagnostics,
    terminations,
    setViewport(value) { viewport = value; },
  };
}

function session(generation = 7) {
  return { id: 'session-1', _launchPlanGeneration: generation, _providerId: 'claude-code' };
}

test('begin and first output arm phase-specific timers', () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  assert.equal(s._resumeAttemptState.phase, 'spawning');
  assert.equal(s._resumeAttemptState.revision, 1);
  assert.equal(h.clock.pending(), 1);

  h.coordinator.noteOutput(s, 'startup', 110);
  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(s._resumeAttemptState.revision, 2);
  assert.equal(s._resumeAttemptState.firstByteAt, 110);
  assert.equal(h.clock.pending(), 3);
});

// A rendered-frame chunk detected on the raw PTY stream (server.js dispatches this directly,
// independent of the viewport classifier) transitions loading -> streaming and clears the wire-
// facing _resumeLoading equivalent (the publish callback's `loading` computation), while leaving
// the coordinator's own tracking (quiet/safety watchdogs, classifier scheduling) fully alive.
test('RENDERED_FRAME transitions loading -> streaming and clears the loading projection', () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'startup', 110);
  assert.equal(s._resumeAttemptState.phase, 'loading');

  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 7,
    at: 111,
    evidence: { source: 'raw-frame-chunk' },
  });

  assert.equal(s._resumeAttemptState.phase, 'streaming');
  const lastPublish = h.publications[h.publications.length - 1];
  assert.equal(lastPublish.resume.phase, 'streaming');
  // The `loading` set the publish callback computes from (preparing/spawning/loading/
  // awaiting_user) must exclude 'streaming' — this is the actual _resumeLoading clear in server.js.
  assert.ok(!['preparing', 'spawning', 'loading', 'awaiting_user'].includes(lastPublish.resume.phase));

  // Watchdogs and classifier scheduling keep running past streaming (not torn down early) — a
  // subsequent quiet stall still produces a stalled marker instead of silently doing nothing.
  h.setViewport('Still restoring session state...');
  return h.clock.advance(120).then(() => {
    assert.ok(s._resumeAttemptState.stalled, 'quiet watchdog must still be armed after streaming');
    assert.equal(h.terminations.length, 0);
  });
});

test('RENDERED_FRAME is a no-op once a session is already streaming (idempotent re-detection)', () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'startup', 110);
  h.coordinator.dispatch(s, { type: RESUME_EVENT.RENDERED_FRAME, generation: 7, at: 111 });
  const revisionAfterFirst = s._resumeAttemptState.revision;
  h.coordinator.dispatch(s, { type: RESUME_EVENT.RENDERED_FRAME, generation: 7, at: 112 });
  assert.equal(s._resumeAttemptState.revision, revisionAfterFirst, 'a second frame chunk must not re-transition');
  assert.equal(s._resumeAttemptState.phase, 'streaming');
});

test('first byte arms one fixed terminal-clear deadline that streaming cancels', async () => {
  const h = harness({ terminalClearMs: 30 });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());
  await h.clock.advance(20);
  h.coordinator.noteOutput(s, 'more', h.clock.now());
  await h.clock.advance(9);
  assert.equal(s._resumeAttemptState.phase, 'loading');

  await h.clock.advance(1);
  assert.equal(s._resumeAttemptState.phase, 'streaming');
  assert.equal(s._resumeAttemptState.streamedAt, 130);
  assert.ok(h.diagnostics.some((entry) => entry.type === 'resume-detector-miss'));

  const detectorMissesBefore = h.diagnostics.filter((entry) => entry.type === 'resume-detector-miss').length;
  await h.clock.advance(100);
  assert.equal(
    h.diagnostics.filter((entry) => entry.type === 'resume-detector-miss').length,
    detectorMissesBefore,
    'deadline must fire once',
  );
});

test('rendered frame cancels the terminal-clear backstop', async () => {
  const h = harness({ terminalClearMs: 30 });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', 110);
  h.coordinator.dispatch(s, { type: RESUME_EVENT.RENDERED_FRAME, generation: 7, at: 115 });
  await h.clock.advance(100);
  assert.equal(s._resumeAttemptState.phase, 'streaming');
  assert.equal(h.diagnostics.some((entry) => entry.type === 'resume-detector-miss'), false);
});

test('no-byte deadline blocks and terminates the owning process once', async () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });

  await h.clock.advance(50);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'no_provider_output');
  assert.equal(h.terminations.length, 1);
  await h.clock.advance(500);
  assert.equal(h.terminations.length, 1);
});

test('no-byte startup deadline is independent of transcript size', async () => {
  const h = harness();
  const s = {
    ...session(),
    _resumeLoadingFileSize: 600 * 1024 * 1024,
  };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  await h.clock.advance(50);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(h.terminations.length, 1);
  await h.clock.advance(20_000);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'no_provider_output');
});

test('output bursts coalesce into one settled viewport classification', async () => {
  let viewportReads = 0;
  const h = harness({
    getViewportText: async () => {
      viewportReads += 1;
      return RESUME_MENU;
    },
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', 110);
  h.coordinator.noteOutput(s, 'second', 111);
  h.coordinator.noteOutput(s, 'third', 112);
  await h.clock.advance(9);
  assert.equal(viewportReads, 0);
  await h.clock.advance(1);
  assert.equal(viewportReads, 1);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
});

test('seed-only composer waits for a live surface independently of transcript size', async () => {
  let read = {
    ok: true,
    text: '> \ngpt-5.6-sol xhigh - ~/repo',
    seedProvenance: 'seed-only',
    liveBytesSinceSeed: 0,
  };
  const h = harness({
    getViewportText: async () => read,
  });
  const s = {
    ...session(),
    _providerId: 'codex',
    _resumeLoadingFileSize: 600 * 1024 * 1024,
  };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'seed redraw', 110);
  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 7,
    at: 111,
  });
  await h.clock.advance(10);
  await h.coordinator.classifyNow(s, 7, s._resumeLifecycleClassifierEpoch);
  assert.equal(s._resumeAttemptState.phase, 'streaming');
  assert.equal(s._resumeAttemptState.inputReadyAt, 0);

  read = { ...read, readinessText: read.text, seedProvenance: 'live', liveBytesSinceSeed: 32 };
  await h.coordinator.classifyNow(s, 7, s._resumeLifecycleClassifierEpoch);
  assert.equal(s._resumeAttemptState.phase, 'ready');
  assert.ok(s._resumeAttemptState.inputReadyAt > 0);
  assert.equal(s._resumeAttemptState.evidenceSource, 'natural');
});

test('seed-only approval nominates a recovered candidate without latching awaiting_user', async () => {
  const candidates = [];
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: CODEX_NETWORK_APPROVAL,
      readinessText: '',
      seedProvenance: 'seed-only',
      liveBytesSinceSeed: 0,
    }),
    onRecoveredPromptCandidate: async (event) => candidates.push(event),
  });
  const s = { ...session(), _providerId: 'codex' };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'seed redraw', 110);

  await h.clock.advance(10);

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].candidate.authority, 'candidate_only');
  assert.equal(candidates[0].read.seedProvenance, 'seed-only');
  assert.notEqual(s._resumeAttemptState.phase, 'awaiting_user');
});

test('explicit recovered-prompt retry revalidates the current candidate without authorizing input', async () => {
  const candidates = [];
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: CODEX_NETWORK_APPROVAL,
      readinessText: '',
      seedProvenance: 'seed-only',
      liveBytesSinceSeed: 0,
    }),
    onRecoveredPromptCandidate: async (event) => candidates.push(event),
  });
  const s = { ...session(), _providerId: 'codex' };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  await h.coordinator.classifyNow(s, 7, s._resumeLifecycleClassifierEpoch);
  await h.coordinator.classifyNow(s, 7, s._resumeLifecycleClassifierEpoch);
  assert.equal(candidates.length, 1);

  const result = await h.coordinator.revalidateRecoveredPrompt(s);
  assert.equal(result.ok, true);
  assert.equal(candidates.length, 2);
  assert.notEqual(s._resumeAttemptState.phase, 'awaiting_user');
});

test('seeded composer plus unrelated live output is not readiness evidence', async () => {
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: '> seeded composer\ngpt-5.6-sol xhigh - ~/repo',
      readinessText: 'background progress tick',
      seedProvenance: 'live',
      liveBytesSinceSeed: 24,
    }),
  });
  const s = {
    ...session(),
    _providerId: 'codex',
    _resumeLoadingFileSize: 600 * 1024 * 1024,
  };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'background progress tick', 110);
  await h.clock.advance(10);

  assert.notEqual(s._resumeAttemptState.phase, 'ready');
  assert.equal(s._resumeAttemptState.inputReadyAt, 0);
});

test('live codex trust dialog stays awaiting user despite rendered-frame evidence', async () => {
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: '> stale composer\ngpt-5.6-sol xhigh - ~/repo',
      readinessText: 'Do you trust the contents of this directory?',
      seedProvenance: 'live',
      liveBytesSinceSeed: 54,
    }),
  });
  const s = {
    ...session(),
    _providerId: 'codex',
    _resumeLoadingFileSize: 600 * 1024 * 1024,
  };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'dialog frame', 110);
  h.coordinator.dispatch(s, {
    type: RESUME_EVENT.RENDERED_FRAME,
    generation: 7,
    at: 111,
  });
  await h.clock.advance(10);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  assert.equal(s._resumeAttemptState.prompt.kind, 'startup-trust');
  assert.equal(s._resumeAttemptState.inputReadyAt, 0);
});

test('fresh CPU progress postpones a no-byte kill without declaring readiness', async () => {
  let cpuActive = true;
  const h = harness({
    hasRuntimeProgress: () => cpuActive,
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });

  await h.clock.advance(50);
  assert.equal(s._resumeAttemptState.phase, 'spawning');
  assert.equal(h.terminations.length, 0);
  assert.ok(h.diagnostics.some((entry) => entry.type === 'resume-watchdog-runtime-progress'));

  cpuActive = false;
  await h.clock.advance(50);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(h.terminations.length, 1);
});

// Retarget: this case used to assert that same-generation output ("newer output" arriving
// while a classify was in flight) invalidated the in-flight read via an epoch bump. That epoch
// bump on mere output churn WAS the starvation bug (the `viewport-classifier-superseded`
// telemetry rows all had generation === activeGeneration — the generation guard was never the cause).
// Output re-arms the settle timer but does not invalidate in-flight work, so the first
// classify is now allowed to finish and publish once its viewport read resolves. Renamed and
// re-asserted accordingly; no existing expectation is silently left contradicted.
test('same-generation output while a classify is in flight no longer starves it — the read completes', async () => {
  let resolveFirstViewport;
  let reads = 0;
  const h = harness({
    getViewportText: () => {
      reads += 1;
      if (reads === 1) {
        return new Promise((resolve) => { resolveFirstViewport = resolve; });
      }
      return Promise.resolve('Still restoring session state...');
    },
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  const firstSettle = h.clock.advance(10);
  await Promise.resolve();
  h.coordinator.noteOutput(s, 'newer output', h.clock.now());
  resolveFirstViewport(RESUME_MENU);
  await firstSettle;

  // The in-flight classify (started by 'first') was allowed to finish and publish the prompt it
  // actually read, despite 'newer output' arriving mid-flight.
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  assert.ok(s._resumeAttemptState.prompt);
  assert.ok(!h.diagnostics.some((entry) => (
    entry.type === 'resume-stale-event'
      && (entry.detail.source === 'viewport-classifier-superseded'
        || entry.detail.source === 'viewport-classifier-epoch-superseded')
  )));
});

// A GENUINE desired-state change — the resume attempt being disposed — must still be able
// to supersede a classify that was already in flight before the dispose happened. dispose() is
// the only non-begin() epoch-bump site (lib/resume-session-coordinator.js:730); it deliberately
// does not touch the caller-owned session registry (`getCurrentSession`), so a classify started
// just before dispose can still pass the generation check (isCurrent) yet must be caught by the
// epoch check — that is exactly what 'viewport-classifier-epoch-superseded' is for.
test('dispose() (a genuine invalidation) still supersedes a classify already in flight', async () => {
  let resolveViewport;
  const h = harness({
    getViewportText: () => new Promise((resolve) => { resolveViewport = resolve; }),
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  const settle = h.clock.advance(10);
  await Promise.resolve();
  const expectedEpoch = s._resumeLifecycleClassifierEpoch;

  // Genuine desired-state change while the read above is still pending.
  h.coordinator.dispose(s, 7);

  resolveViewport(RESUME_MENU);
  await settle;

  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(s._resumeAttemptState.prompt, null);
  const staleEntry = h.diagnostics.find((entry) => (
    entry.type === 'resume-stale-event' && entry.detail.source === 'viewport-classifier-epoch-superseded'
  ));
  assert.ok(staleEntry, 'expected a viewport-classifier-epoch-superseded stale event');
  assert.equal(staleEntry.detail.expectedEpoch, expectedEpoch);
  assert.equal(staleEntry.detail.activeEpoch, expectedEpoch + 1);
});

// With the generation held constant and no genuine invalidation, the OLD source name must
// never appear — proving the starvation mechanism (output bumping the epoch) is gone.
test('no viewport-classifier-superseded event fires across repeated same-generation output', async () => {
  let reads = 0;
  const h = harness({
    getViewportText: () => {
      reads += 1;
      return Promise.resolve(reads < 5 ? 'Still restoring session state...' : RESUME_MENU);
    },
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });

  for (let i = 0; i < 5; i += 1) {
    h.coordinator.noteOutput(s, `chunk-${i}`, h.clock.now());
    await h.clock.advance(10);
  }

  assert.ok(!h.diagnostics.some((entry) => (
    entry.type === 'resume-stale-event' && entry.detail.source === 'viewport-classifier-superseded'
  )));
  assert.equal(reads, 5);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
});

test('continued output slides the quiet deadline (legacy kill path, watchdogKillEnabled)', async () => {
  // Bytes have flowed, so the DEFAULT outcome here is now a downgrade, not a kill (see the
  // dedicated 'quiet deadline with bytes flowed downgrades...' test below). This test pins that
  // the deadline-sliding TIMING logic is unchanged when an operator restores the old kill behavior
  // via CTM_RESUME_WATCHDOG_KILL=1 (watchdogKillEnabled here).
  const h = harness({ quietMs: 100, safetyMs: 500, watchdogKillEnabled: true });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('Still restoring session state...');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  await h.clock.advance(90);
  h.coordinator.noteOutput(s, 'more output', h.clock.now());
  await h.clock.advance(20);
  assert.equal(s._resumeAttemptState.phase, 'loading');

  await h.clock.advance(80);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'quiet_before_composer');
  assert.equal(h.terminations.length, 1);
});

test('quiet deadline with bytes flowed downgrades (default): slides forward, never kills', async () => {
  const h = harness({ quietMs: 100, safetyMs: 500 });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('Still restoring session state...');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  await h.clock.advance(90);
  h.coordinator.noteOutput(s, 'more output', h.clock.now());
  await h.clock.advance(20);
  assert.equal(s._resumeAttemptState.phase, 'loading');

  await h.clock.advance(80);
  // Internal phase stays 'loading' (still evaluated normally); the wire projection is 'slow'.
  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.ok(s._resumeAttemptState.stalled);
  assert.equal(s._resumeAttemptState.stalled.reason, 'quiet_before_composer');
  assert.equal(h.terminations.length, 0, 'a byte-producing quiet deadline must never terminate the PTY');
  const lastPublish = h.publications[h.publications.length - 1];
  assert.equal(lastPublish.resume.phase, 'slow');
  assert.equal(lastPublish.resume.detail.stalled, true);
  assert.equal(lastPublish.resume.detail.code, 'quiet_before_composer');
});

test('continued output never extends the active safety budget (legacy kill path, watchdogKillEnabled)', async () => {
  const h = harness({ quietMs: 1_000, safetyMs: 200, watchdogKillEnabled: true });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('Still restoring session state...');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  await h.clock.advance(150);
  h.coordinator.noteOutput(s, 'more output', h.clock.now());
  await h.clock.advance(49);
  assert.equal(s._resumeAttemptState.phase, 'loading');

  await h.clock.advance(1);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'resume_active_budget_exceeded');
  assert.equal(h.terminations.length, 1);
});

test('safety budget exceeded with bytes flowed downgrades (default) and stops re-arming safety', async () => {
  const h = harness({ quietMs: 1_000, safetyMs: 200 });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('Still restoring session state...');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  await h.clock.advance(150);
  h.coordinator.noteOutput(s, 'more output', h.clock.now());
  await h.clock.advance(50);
  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.ok(s._resumeAttemptState.stalled);
  assert.equal(s._resumeAttemptState.stalled.reason, 'resume_active_budget_exceeded');
  assert.equal(h.terminations.length, 0);
  // The absolute safety budget stays exceeded forever from here — proving the coordinator does not
  // busy-loop re-arming it (this would hang/OOM the fake-clock harness if it did).
  await h.clock.advance(10_000);
  assert.equal(h.terminations.length, 0);
});

test('new output invalidates an in-flight quiet-deadline evidence capture', async () => {
  let resolveViewport;
  const h = harness({
    viewportReadiness: false,
    getViewportText: () => new Promise((resolve) => { resolveViewport = resolve; }),
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'first', h.clock.now());

  const deadline = h.clock.advance(100);
  await Promise.resolve();
  h.coordinator.noteOutput(s, 'newer output', h.clock.now());
  resolveViewport('Old quiet viewport');
  await deadline;

  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(h.terminations.length, 0);
  assert.ok(h.diagnostics.some((entry) => (
    entry.type === 'resume-stale-event'
      && entry.detail.source === 'QUIET_DEADLINE'
  )));
});

test('settled choice enters awaiting_user and ten minutes cannot fire a kill deadline', async () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  assert.equal(s._resumeAttemptState.prompt.canSelectStructurally, true);
  assert.equal(h.clock.pending(), 0);
  await h.clock.advance(600_000);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  assert.equal(h.terminations.length, 0);
});

// Prove the record_awaiting_user_suspect effect is actually dispatched to the diagnostic
// sink (not silently dropped as an unknown effect type — see the applyEffect default branch, which
// records 'resume-unknown-effect' for anything unhandled).
test('sustained output while awaiting_user is recorded as a diagnostic, not swallowed', async () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');

  const startedAt = s._resumeAttemptState.awaitingUserStartedAt;
  h.coordinator.noteOutput(s, 'x'.repeat(2_048), startedAt + 3_100);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user', 'diagnostic must not change the phase');
  const suspect = h.diagnostics.find((d) => d.type === 'resume-awaiting-user-suspect');
  assert.ok(suspect, 'record_awaiting_user_suspect must reach the diagnostic sink');
  assert.equal(suspect.detail.generation, 7);
  assert.equal(suspect.detail.bytes, 2_048);
  assert.equal(suspect.detail.elapsedMs, 3_100);
  assert.equal(h.diagnostics.some((d) => d.type === 'resume-unknown-effect'), false);
});

test('answered prompt restarts loading deadlines and reaches ready composer', async () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  const fingerprint = s._resumeAttemptState.prompt.fingerprint;

  const answer = h.coordinator.promptAnswered(s, { generation: 7, fingerprint, at: h.clock.now() });
  assert.equal(answer.ok, true);
  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(h.clock.pending(), 3);

  h.setViewport('> \n? for shortcuts');
  h.coordinator.noteOutput(s, 'composer redraw', h.clock.now() + 1);
  await h.clock.advance(11);
  assert.equal(s._resumeAttemptState.phase, 'ready');
  assert.equal(h.clock.pending(), 0);
  assert.equal(h.terminations.length, 0);
});

test('active safety budget excludes human wait and resumes from its remaining duration', async () => {
  // Bytes flowed, so force the legacy kill path — the default is a downgrade (covered
  // elsewhere) and this test is specifically about the active-budget/human-wait TIMING math.
  const h = harness({ quietMs: 2_000, safetyMs: 500, watchdogKillEnabled: true });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  const fingerprint = s._resumeAttemptState.prompt.fingerprint;

  await h.clock.advance(600_000);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  h.setViewport('Still restoring after the answer');
  h.coordinator.promptAnswered(s, { generation: 7, fingerprint, at: h.clock.now() });
  await h.clock.advance(489);
  assert.equal(s._resumeAttemptState.phase, 'loading');
  await h.clock.advance(1);
  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'resume_active_budget_exceeded');
  assert.equal(h.terminations.length, 1);
});

test('late classifier and timer callbacks from an old generation are ignored', async () => {
  let resolveViewport;
  const h = harness({
    getViewportText: () => new Promise((resolve) => { resolveViewport = resolve; }),
  });
  const oldSession = session(7);
  h.sessions.set(oldSession.id, oldSession);
  h.coordinator.begin(oldSession, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(oldSession, 'startup', 110);
  const settle = h.clock.advance(10);

  const newSession = session(8);
  h.sessions.set(newSession.id, newSession);
  h.coordinator.begin(newSession, { generation: 8, provider: 'claude-code', startedAt: 120 });
  resolveViewport(RESUME_MENU);
  await settle;

  assert.equal(newSession._resumeAttemptState.phase, 'spawning');
  assert.equal(oldSession._resumeAttemptState.phase, 'loading');
  assert.equal(h.terminations.length, 0);
  assert.ok(h.diagnostics.some((entry) => entry.type === 'resume-stale-event'));
});

test('late output, deadline, and exit callbacks cannot mutate a replacement generation', async () => {
  let nextTimer = 1;
  const callbacks = new Map();
  const h = harness({
    setTimeout(fn) {
      const id = nextTimer++;
      callbacks.set(id, fn);
      return id;
    },
    clearTimeout(id) { callbacks.delete(id); },
  });
  const oldSession = session(7);
  h.sessions.set(oldSession.id, oldSession);
  h.coordinator.begin(oldSession, { generation: 7, provider: 'claude-code', startedAt: 100 });
  const oldDeadline = [...callbacks.values()][0];

  const newSession = session(8);
  h.sessions.set(newSession.id, newSession);
  h.coordinator.begin(newSession, { generation: 8, provider: 'claude-code', startedAt: 110 });
  h.coordinator.noteOutput(oldSession, 'late bytes', 120);
  h.coordinator.onExit(oldSession, { generation: 7, at: 121, exitCode: 1 });
  await oldDeadline();

  assert.equal(newSession._resumeAttemptState.phase, 'spawning');
  assert.equal(newSession._resumeAttemptState.generation, 8);
  assert.equal(h.terminations.length, 0);
  const sources = h.diagnostics
    .filter((entry) => entry.type === 'resume-stale-event')
    .map((entry) => entry.detail.source);
  assert.ok(sources.includes('PTY_BYTES'));
  assert.ok(sources.includes('PTY_EXIT'));
  assert.ok(sources.includes('noByte-timer'));
});

test('quiet unknown viewport blocks once with final settled evidence', async () => {
  // Bytes flowed, so force the legacy kill path — the default is a downgrade (covered by the
  // dedicated stalled-marker tests above).
  const h = harness({ watchdogKillEnabled: true });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('Initializing session state.');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, 'startup', 110);
  await h.clock.advance(100);

  assert.equal(s._resumeAttemptState.phase, 'blocked');
  assert.equal(s._resumeAttemptState.failure.reason, 'quiet_before_composer');
  assert.equal(s._resumeAttemptState.failure.evidence.viewport, 'Initializing session state.');
  assert.equal(h.terminations.length, 1);
  await h.clock.advance(1000);
  assert.equal(h.terminations.length, 1);
  assert.equal(h.clock.pending(), 0);
});

test('viewport readiness switch retains lifecycle but leaves readiness to the legacy adapter', async () => {
  const h = harness({ viewportReadiness: false });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(s._resumeAttemptState.prompt, null);
});

test('phase watchdog switch disables kill timers without disabling semantic classification', async () => {
  const h = harness({ watchdogsEnabled: false });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport('Restoring session state...');
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  assert.equal(h.clock.pending(), 0);
  h.coordinator.noteOutput(s, 'startup', 110);
  assert.equal(h.clock.pending(), 1);
  await h.clock.advance(1000);
  assert.equal(s._resumeAttemptState.phase, 'loading');
  assert.equal(h.terminations.length, 0);
});

// A resume-transition row for a choice prompt carries a non-empty promptKey. Driven
// entirely through the fake diagnostic recorder in harness() — no live server involved.
test('resume-transition diagnostic for a choice prompt carries a well-formed promptKey', async () => {
  const h = harness();
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');

  const transition = h.diagnostics.find((d) => d.type === 'resume-transition' && d.detail.to === 'awaiting_user');
  assert.ok(transition, 'expected a resume-transition diagnostic into awaiting_user');
  assert.match(transition.detail.promptKey, /^\d+:\d+:.+$/);
  assert.notEqual(transition.detail.promptKey, '');
});

// PROMPT_VACATED end-to-end through
// the coordinator, using deterministic fakes for the activelyGenerating/menuPresent probes (the
// real-detector safety criterion lives in tests/resume-prompt-vacate.test.js). The harness'
// base options() never wire these callbacks, so every OTHER test in this file continues to exercise
// promptVacateEnabled === false (both callbacks absent) — i.e. byte-identical pre-fix behaviour.

// A settled non-waiting frame with activelyGenerating:true and no menu vacates the prompt.
test('PROMPT_VACATED fires when generating with no menu after awaiting_user', async () => {
  const clearWaitCardCalls = [];
  const h = harness({
    activelyGenerating: () => true,
    menuPresent: () => false,
    clearWaitCard: (target) => clearWaitCardCalls.push(target.id),
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');

  h.setViewport('Working on something, no menu on screen.');
  h.coordinator.noteOutput(s, 'more bytes', 200);
  await h.clock.advance(10);

  assert.notEqual(s._resumeAttemptState.phase, 'awaiting_user', 'PROMPT_VACATED must leave awaiting_user');
  assert.equal(s._resumeAttemptState.prompt, null);
  const vacated = h.diagnostics.find((d) => d.type === 'resume-prompt-vacated');
  assert.ok(vacated, 'expected a resume-prompt-vacated diagnostic');
  assert.equal(vacated.detail.reason, 'generating-no-menu');
  assert.equal(clearWaitCardCalls.length, 1, 'clear_resume_wait_card effect must have fired');
});

// The vacated promptKey lands in answeredPromptKeys, so an immediate repaint of the same
// prompt instance is suppressed instead of re-opening awaiting_user (vacate cannot start a loop).
test('a vacated prompt cannot re-raise a new awaiting_user loop', async () => {
  const h = harness({
    activelyGenerating: () => true,
    menuPresent: () => false,
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  const vacatedKey = s._resumeAttemptState.prompt.promptKey;
  assert.ok(vacatedKey);

  h.setViewport('Working on something, no menu on screen.');
  h.coordinator.noteOutput(s, 'more bytes', 200);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase !== 'awaiting_user', true);
  assert.ok(s._resumeAttemptState.answeredPromptKeys.includes(vacatedKey), 'vacated key must enter the answered ring');

  // The exact same menu instance repaints (identical content -> identical fingerprint) well within
  // the re-ask window: this must be suppressed as an answered repaint, not re-opened as a new prompt.
  h.setViewport(RESUME_MENU);
  h.coordinator.noteOutput(s, RESUME_MENU, 300);
  await h.clock.advance(10);

  assert.notEqual(s._resumeAttemptState.phase, 'awaiting_user', 'a suppressed repaint must not re-open awaiting_user');
  const suppressed = h.diagnostics.find((d) => (
    d.type === 'resume-prompt-reraise-suppressed' && d.detail.promptKey === vacatedKey
  ));
  assert.ok(suppressed, 'the repaint of the vacated instance must be suppressed, not re-raised');
});

// promptVacateEnabled:false is byte-identical to before — the identical scenario
// must leave the prompt latched in awaiting_user.
test('promptVacateEnabled:false never vacates, even with generating:true and no menu', async () => {
  const h = harness({
    promptVacateEnabled: false,
    activelyGenerating: () => true,
    menuPresent: () => false,
  });
  const s = session();
  h.sessions.set(s.id, s);
  h.setViewport(RESUME_MENU);
  h.coordinator.begin(s, { generation: 7, provider: 'claude-code', startedAt: 100 });
  h.coordinator.noteOutput(s, RESUME_MENU, 110);
  await h.clock.advance(10);
  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');

  h.setViewport('Working on something, no menu on screen.');
  h.coordinator.noteOutput(s, 'more bytes', 200);
  await h.clock.advance(10);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user', 'disabled flag must preserve the pre-fix latch');
  assert.ok(s._resumeAttemptState.prompt, 'the prompt must still be present');
  const vacated = h.diagnostics.find((d) => d.type === 'resume-prompt-vacated');
  assert.equal(vacated, undefined);
});

// ─── Codex hook-review recurrence ────
// classifyNow's startup-dialog preemption synthesizes `options: []` / `canSelectStructurally: false`
// / a `startup-<kind>-<hash>` fingerprint. For a hook-consent menu that would erase the decision the
// user has to make, so 'hooks' deliberately falls through to the normal classification — while the
// seed-only demotion (never trust content CTM itself recomposed) still applies.
const CODEX_HOOK_REVIEW = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '\u276f 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  'enter confirm \u00b7 esc skip',
].join('\n');

const CODEX_HOOK_FINGERPRINT = classifyResumeViewport({
  providerId: 'codex',
  viewportText: CODEX_HOOK_REVIEW,
}).prompt.fingerprint;

test('a live codex hook menu latches awaiting_user WITH its parsed options', async () => {
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: '> stale composer\ngpt-5.6-sol xhigh - ~/repo',
      readinessText: CODEX_HOOK_REVIEW,
      seedProvenance: 'live',
      liveBytesSinceSeed: 54,
    }),
  });
  const s = {
    ...session(),
    _providerId: 'codex',
    _resumeLoadingFileSize: 600 * 1024 * 1024,
  };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'menu frame', 110);
  h.coordinator.dispatch(s, { type: RESUME_EVENT.RENDERED_FRAME, generation: 7, at: 111 });
  await h.clock.advance(10);

  assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
  assert.equal(s._resumeAttemptState.prompt.kind, 'hook-trust');
  assert.equal(s._resumeAttemptState.prompt.title, 'Codex hooks need review');
  assert.equal(s._resumeAttemptState.prompt.canSelectStructurally, true);
  assert.equal(s._resumeAttemptState.prompt.options.length, 3,
    'the preemption branch would have published zero options — the user could not answer it');
  assert.equal(s._resumeAttemptState.prompt.fingerprint, CODEX_HOOK_FINGERPRINT,
    'the menu keeps its own stable identity, not a startup-<kind>-<hash> synthetic one');
  assert.equal(s._resumeAttemptState.safeAutoAnswer || '', '');
  assert.equal(s._resumeAttemptState.inputReadyAt, 0, 'input stays held while the menu is up');
  assert.equal(h.terminations.length, 0);
});

test('stale trust/update prose above the live menu cannot steal the menu\'s options', async () => {
  for (const banner of [
    'Do you trust the contents of this directory?',
    'Update now with brew upgrade codex\nSkip until next version',
  ]) {
    const h = harness({
      getViewportText: async () => ({
        ok: true,
        text: '> stale composer\ngpt-5.6-sol xhigh - ~/repo',
        readinessText: `${banner}\n\n${CODEX_HOOK_REVIEW}`,
        seedProvenance: 'live',
        liveBytesSinceSeed: 54,
      }),
    });
    const s = { ...session(), _providerId: 'codex' };
    h.sessions.set(s.id, s);
    h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
    h.coordinator.noteOutput(s, 'menu frame', 110);
    await h.clock.advance(10);
    // The startup preemption would have latched `startup-trust` / `startup-update` with ZERO options.
    assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
    assert.equal(s._resumeAttemptState.prompt.kind, 'hook-trust');
    assert.equal(s._resumeAttemptState.prompt.options.length, 3);
  }
});

test('a stale hook menu above a newer composer does not latch an old choice', async () => {
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: '> stale composer\ngpt-5.6-sol xhigh - ~/repo',
      readinessText: `${CODEX_HOOK_REVIEW}\n\n\u203a \ngpt-5.6-sol xhigh \u00b7 ~/repo`,
      seedProvenance: 'live',
      liveBytesSinceSeed: 54,
    }),
  });
  const s = { ...session(), _providerId: 'codex' };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'menu frame', 110);
  await h.clock.advance(10);

  assert.notEqual(s._resumeAttemptState.phase, 'awaiting_user',
    'the newer composer is the live truth; the scrollback menu must not re-raise a choice');
  assert.equal(s._resumeAttemptState.inputReadyAt > 0, true, 'the composer is admitted instead');
});

test('a seed-only codex hook menu never latches an authoritative prompt', async () => {
  const h = harness({
    getViewportText: async () => ({
      ok: true,
      text: CODEX_HOOK_REVIEW,
      readinessText: '',
      seedProvenance: 'seed-only',
      liveBytesSinceSeed: 0,
    }),
  });
  const s = { ...session(), _providerId: 'codex' };
  h.sessions.set(s.id, s);
  h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
  h.coordinator.noteOutput(s, 'seeded menu', 110);
  await h.clock.advance(10);

  assert.notEqual(s._resumeAttemptState.phase, 'awaiting_user');
  assert.equal(s._resumeAttemptState.inputReadyAt, 0);
});

test('the pre-existing codex trust and update dialogs still preempt with no options', async () => {
  for (const [text, kind] of [
    ['Do you trust the contents of this directory?', 'startup-trust'],
    ['Update now with brew upgrade codex\nSkip until next version', 'startup-update'],
  ]) {
    const h = harness({
      getViewportText: async () => ({
        ok: true,
        text: '> stale composer\ngpt-5.6-sol xhigh - ~/repo',
        readinessText: text,
        seedProvenance: 'live',
        liveBytesSinceSeed: 54,
      }),
    });
    const s = { ...session(), _providerId: 'codex' };
    h.sessions.set(s.id, s);
    h.coordinator.begin(s, { generation: 7, provider: 'codex', startedAt: 100 });
    h.coordinator.noteOutput(s, 'dialog frame', 110);
    await h.clock.advance(10);
    assert.equal(s._resumeAttemptState.phase, 'awaiting_user');
    assert.equal(s._resumeAttemptState.prompt.kind, kind);
    assert.deepEqual(s._resumeAttemptState.prompt.options, []);
  }
});
