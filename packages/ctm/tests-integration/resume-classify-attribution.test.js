'use strict';

// Coverage for recordClassifyMiss and
// its wiring into lib/resume-session-coordinator.js's classifyNow(). Drives the REAL classifyNow
// (via createResumeSessionCoordinator) with viewports that never classify ready, and asserts the
// miss counters/fingerprint it leaves on session._classifyMisses.
//
// This exercises the real classifier/detector code (workers/state-detectors, lib/input-readiness)
// rather than re-implementing their logic — none of that
// is touched or stubbed; only the counting is new.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResumeSessionCoordinator, recordClassifyMiss } = require('../lib/resume-session-coordinator');
const { createResumeAttempt } = require('../lib/resume-attempt-state');

function makeCoordinator(sessionsById, overrides = {}) {
  return createResumeSessionCoordinator({
    getCurrentSession: (id) => sessionsById.get(id),
    getViewportText: overrides.getViewportText,
    recordDiagnostic: () => {},
    publish: () => {},
    inputReadySizeGateBytes: overrides.inputReadySizeGateBytes,
    ...overrides,
  });
}

function makeSession(id, provider) {
  return {
    id,
    _providerId: provider,
    _resumeAgentType: provider,
    _launchPlanGeneration: 1,
    _resumeLifecycleClassifierEpoch: 0,
    _resumeLoadingFileSize: 0,
    _resumeAttemptState: createResumeAttempt({ sessionId: id, generation: 1, provider, startedAt: Date.now() }),
  };
}

test('a viewport that never classifies ready (unrecognized provider/text) accumulates a classify miss with a shape-only fingerprint', async () => {
  const id = 'classify-unknown';
  const session = makeSession(id, 'nonexistent-provider-xyz');
  const sessionsById = new Map([[id, session]]);
  const viewportText = 'some real transcript content that must never leak\nline two';
  const coordinator = makeCoordinator(sessionsById, { getViewportText: async () => viewportText });

  await coordinator.classifyNow(session, 1, 0);

  assert.ok(session._classifyMisses, 'expected _classifyMisses to be populated');
  assert.equal(session._classifyMisses.total, 1);
  assert.equal(session._classifyMisses.lastReason, 'unknown');
  assert.equal(session._classifyMisses.byReason.unknown, 1);
  // Fingerprint is shape-only — every non-whitespace char replaced with 'x'.
  assert.match(session._classifyMisses.fingerprint, /^[x |]*$/);
  assert.ok(!session._classifyMisses.fingerprint.includes('real'), 'must not leak transcript content');
});

test('repeated misses accumulate byReason counts and update lastReason', async () => {
  const id = 'classify-repeat';
  const session = makeSession(id, 'nonexistent-provider-xyz');
  const sessionsById = new Map([[id, session]]);
  const coordinator = makeCoordinator(sessionsById, { getViewportText: async () => 'unclassifiable text' });

  await coordinator.classifyNow(session, 1, 0);
  await coordinator.classifyNow(session, 1, 0);
  await coordinator.classifyNow(session, 1, 0);

  assert.equal(session._classifyMisses.total, 3);
  assert.equal(session._classifyMisses.byReason.unknown, 3);
  assert.equal(session._classifyMisses.lastReason, 'unknown');
});

test('a classified-ready pass is admitted optimistically without recording a size-gate miss', async () => {
  const id = 'classify-ready-not-input-ready';
  const session = makeSession(id, 'claude');
  session._resumeAttemptState = {
    ...session._resumeAttemptState,
    phase: 'loading',
    spawnedAt: Date.now() - 10,
    firstByteAt: Date.now() - 5,
  };
  // Transcript size is deliberately huge: it must not affect input admission.
  session._resumeLoadingFileSize = 999_999_999;
  const sessionsById = new Map([[id, session]]);
  // A composer prompt line + idle footer line — recognized as a ready composer by the real
  // claude-code state detector (workers/state-detectors/claude-code.js), with no waiting/busy
  // signal present.
  const readyViewport = '❯ \n? for shortcuts';
  const coordinator = makeCoordinator(sessionsById, {
    getViewportText: async () => readyViewport,
  });

  await coordinator.classifyNow(session, 1, 0);

  assert.equal(session._resumeAttemptState.phase, 'ready');
  assert.equal(session._resumeAttemptState.evidenceSource, 'optimistic');
  assert.equal(session._classifyMisses, undefined);
});

test('recordClassifyMiss counts one miss per pass over a production-shaped viewport', () => {
  const session = { id: 'bench' };
  // Pass the RAW viewport string, exactly as the three call sites in
  // lib/resume-session-coordinator.js do. A pre-split 3-element array would exercise the
  // function in isolation while the real per-pass cost (splitting a full terminal viewport)
  // sat at the call site; size it like a real viewport — ~50 rows of ~160 cols — so the
  // accounting is exercised against production shape.
  //
  // This case used to bound `elapsedMs / iterations <= 1ms` with process.hrtime. That is a
  // benchmark, not a contract: on a loaded host the same code can miss a wall-clock budget
  // while doing identical work, and no behaviour depends on it. The deterministic contract is
  // the accounting below (one miss per pass, tallied by reason); the ms/call budget lives in
  // tests-slow/ as a bench.
  const viewport = Array.from({ length: 50 }, (_, row) => `${'x'.repeat(150)} row${row}`).join('\n');
  const iterations = 20_000;
  for (let i = 0; i < iterations; i += 1) {
    recordClassifyMiss(session, { reason: i % 2 === 0 ? 'floor-not-met' : 'awaiting-live-evidence' }, viewport);
  }
  assert.equal(session._classifyMisses.total, iterations);
  assert.equal(session._classifyMisses.byReason['floor-not-met'], iterations / 2);
  assert.equal(session._classifyMisses.byReason['awaiting-live-evidence'], iterations / 2);
  assert.equal(session._classifyMisses.lastReason, 'awaiting-live-evidence');
});

test('recordClassifyMiss defaults an unlabeled reason to no-prompt-match', () => {
  const session = { id: 'default-reason' };
  recordClassifyMiss(session, {}, ['x']);
  assert.equal(session._classifyMisses.lastReason, 'no-prompt-match');
  recordClassifyMiss(session, null, ['x']);
  assert.equal(session._classifyMisses.byReason['no-prompt-match'], 2);
});

test('the fingerprint only refreshes at most once per 5s (rate-limited so it stays cheap on the 80ms settle timer)', () => {
  const session = { id: 'rate-limit' };
  recordClassifyMiss(session, { reason: 'floor-not-met' }, ['aaaa']);
  const firstFingerprint = session._classifyMisses.fingerprint;
  const firstFingerprintAt = session._classifyMisses.lastFingerprintAt;
  recordClassifyMiss(session, { reason: 'floor-not-met' }, ['bbbbbbbbbbbb']);
  assert.equal(session._classifyMisses.fingerprint, firstFingerprint, 'fingerprint must not refresh within the 5s window');
  assert.equal(session._classifyMisses.lastFingerprintAt, firstFingerprintAt);
  assert.equal(session._classifyMisses.total, 2, 'the count must still accumulate even when the fingerprint does not refresh');
});
