'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildWakeManifest } = require('../lib/wake-manifest');

test('wake manifest dirty gates on seq only — epoch is diagnostic-only, never a dirty signal', () => {
  const result = buildWakeManifest({
    requestedSessions: [
      { id: 'clean', lastSeq: 9, epoch: 3 },
      { id: 'behind', lastSeq: 4, epoch: 3 },
      // Client always reports epoch 0; server epoch (_terminalLifecycleCounter) bumps on every
      // turn boundary. A seq-match with an epoch mismatch must NOT be dirty — the bug this
      // regression test guards against turned nearly every wake into a full keyframe storm.
      { id: 'old-epoch-seq-match', lastSeq: 9, epoch: 0 },
    ],
    currentSession: id => ({ id, seq: 9, epoch: 3, status: id === 'clean' ? 'idle' : 'running' }),
  });
  assert.deepEqual(result.sessions, [
    { id: 'clean', seq: 9, epoch: 3, dirty: false, status: 'idle' },
    { id: 'behind', seq: 9, epoch: 3, dirty: true, status: 'running' },
    { id: 'old-epoch-seq-match', seq: 9, epoch: 3, dirty: false, status: 'running' },
  ]);
});

test('wake manifest dirty is forced true when the server marks the session dirty regardless of seq match', () => {
  const result = buildWakeManifest({
    requestedSessions: [{ id: 'forced', lastSeq: 9, epoch: 3 }],
    currentSession: id => ({ id, seq: 9, epoch: 3, status: 'running', dirty: true }),
  });
  assert.deepEqual(result.sessions, [
    { id: 'forced', seq: 9, epoch: 3, dirty: true, status: 'running' },
  ]);
});

test('wake manifest is bounded to 64 sessions and ignores malformed ids', () => {
  const requestedSessions = [{ id: '' }, ...Array.from({ length: 80 }, (_, i) => ({ id: `s${i}`, lastSeq: i, epoch: 1 }))];
  const result = buildWakeManifest({
    requestedSessions,
    currentSession: id => ({ id, seq: Number(id.slice(1)), epoch: 1, status: 'idle' }),
  });
  assert.equal(result.sessions.length, 64);
  assert.equal(result.sessions[0].id, 's0');
  assert.equal(result.sessions[63].id, 's63');
});

