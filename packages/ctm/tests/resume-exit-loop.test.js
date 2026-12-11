'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResumeAttemptTracker } = require('../lib/resume-attempts');

test('three exit-before-ready failures converge and a fourth attempt is blocked', () => {
  const tracker = createResumeAttemptTracker({ maxFailures: 3 });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const started = tracker.begin('s1', { agentType: 'claude', startedAt: attempt * 100 });
    assert.equal(started.attempt, attempt);
    const failed = tracker.fail('s1', { detail: `failure ${attempt}`, endedAt: attempt * 100 + 5 });
    assert.equal(failed.failures, attempt);
    assert.equal(failed.blocked, attempt === 3);
  }
  assert.equal(tracker.canAttempt('s1'), false);
  assert.equal(tracker.begin('s1', { agentType: 'claude' }), null);
});

test('ready and explicit retry both reset consecutive failures', () => {
  const tracker = createResumeAttemptTracker({ maxFailures: 3 });
  tracker.begin('s1', { agentType: 'claude' });
  tracker.fail('s1', { detail: 'one' });
  assert.equal(tracker.begin('s1', { agentType: 'claude' }).attempt, 2);
  tracker.ready('s1');
  assert.equal(tracker.begin('s1', { agentType: 'claude' }).attempt, 1);
  tracker.fail('s1', { detail: 'again' });
  tracker.reset('s1');
  assert.equal(tracker.canAttempt('s1'), true);
  assert.equal(tracker.begin('s1', { agentType: 'claude' }).attempt, 1);
});

test('attempt state retains timing and bounded failure detail for diagnostics', () => {
  const tracker = createResumeAttemptTracker({ maxFailures: 3, detailChars: 12 });
  tracker.begin('s1', { agentType: 'codex', startedAt: 100, fileSize: 1024 });
  const failed = tracker.fail('s1', { detail: '0123456789abcdef', endedAt: 180, exitCode: 1 });
  assert.equal(failed.detail, '456789abcdef');
  assert.equal(failed.durationMs, 80);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.fileSize, 1024);
});

test('snapshot persistence is held only while an attempt is unresolved or failed', () => {
  const tracker = createResumeAttemptTracker({ maxFailures: 3 });
  assert.equal(tracker.shouldPersistSnapshot('s1'), true);
  tracker.begin('s1', { agentType: 'claude' });
  assert.equal(tracker.shouldPersistSnapshot('s1'), false);
  tracker.ready('s1');
  assert.equal(tracker.shouldPersistSnapshot('s1'), true);
  tracker.begin('s1', { agentType: 'claude' });
  tracker.fail('s1', { detail: 'bad' });
  assert.equal(tracker.shouldPersistSnapshot('s1'), false);
  tracker.reset('s1');
  assert.equal(tracker.shouldPersistSnapshot('s1'), true);
});

test('process callbacks are rejected when their generation is stale', () => {
  const tracker = createResumeAttemptTracker({ maxFailures: 3 });
  tracker.begin('s1', { agentType: 'claude', generation: 1, startedAt: 100 });
  tracker.fail('s1', { generation: 1, detail: 'first process exited', endedAt: 120 });
  const current = tracker.begin('s1', { agentType: 'claude', generation: 2, startedAt: 200 });
  assert.equal(current.generation, 2);

  assert.equal(tracker.noteFirstByte('s1', 210, 1), null);
  assert.equal(tracker.fail('s1', { generation: 1, detail: 'late exit', endedAt: 220 }), null);
  assert.equal(tracker.ready('s1', { generation: 1, reason: 'late frame' }), null);

  const stillCurrent = tracker.get('s1', 2);
  assert.equal(stillCurrent.active, true);
  assert.equal(stillCurrent.firstByteAt, 0);
  assert.equal(stillCurrent.failed, false);
});

test('same logical session can publish identical work in a new generation', () => {
  const tracker = createResumeAttemptTracker({ maxFailures: 3 });
  tracker.begin('s1', { agentType: 'claude', generation: 4 });
  tracker.fail('s1', { generation: 4, detail: 'prompt timed out' });
  const next = tracker.begin('s1', { agentType: 'claude', generation: 5 });

  assert.equal(next.generation, 5);
  assert.equal(next.attempt, 2);
  assert.equal(tracker.get('s1', 4), null);
  assert.equal(tracker.get('s1', 5).generation, 5);
});
