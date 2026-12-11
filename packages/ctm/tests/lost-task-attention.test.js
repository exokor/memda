'use strict';

// The RESTORE holder's
// unit contract. Every dependency is injected, so this exercises the whole module with no
// server, no store, no transcript and no clock.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createLostTaskAttention, RESUME_WINDOW_MS } = require('../lib/program/lost-task-attention');
const { attentionId } = require('../lib/attention');

const NOW = 1_700_000_000_000;
const LOST_VERDICT = Object.freeze({
  interrupted: true,
  reason: 'background_task_lost_without_continuation',
  taskId: 'bso1zqk2r',
  status: 'stopped',
  summary: "Background shell command didn't finish before the previous session ended",
});
const EXPECTED_ID = attentionId({
  source: 'restore', item: 'bso1zqk2r', reason: 'background_task_lost', cause: 'bso1zqk2r',
});

/** A harness with the five injected deps; `verdicts` is id -> detectOffThread answer. */
function harness({ verdicts = {}, sessions = [], idle = () => true, now = NOW } = {}) {
  const calls = { detect: [], raised: [] };
  const clock = { now };
  const subject = createLostTaskAttention({
    detectOffThread: async (id) => {
      calls.detect.push(id);
      return Object.prototype.hasOwnProperty.call(verdicts, id) ? verdicts[id] : null;
    },
    raiseAttention: async (attention) => {
      calls.raised.push(attention);
      return calls.raised.length;
    },
    listRecentlyResumed: () => sessions,
    isIdle: (id) => idle(id),
    now: () => clock.now,
  });
  return { subject, calls, clock };
}

test('checkSession raises the attention for a lost background task', async () => {
  const { subject, calls } = harness({ verdicts: { s1: LOST_VERDICT } });

  assert.equal(await subject.checkSession('s1'), true);
  assert.equal(calls.raised.length, 1);
  const attention = calls.raised[0];
  assert.equal(attention.id, EXPECTED_ID);
  assert.equal(attention.session, 's1');
  assert.equal(attention.source, 'restore');
  assert.equal(attention.item, 'bso1zqk2r');
  assert.equal(attention.reason, 'background_task_lost');
  assert.equal(attention.next_step, 're-run it if it is still needed, then continue your plan.');
  assert.equal(attention.continues_when, '');
  assert.match(attention.detail, /^Background command bso1zqk2r was stopped when the previous process exited \(/);
  assert.match(attention.detail, /didn't finish before the previous session ended\)\.$/);
});

test('checkSession is silent for every verdict that is not a lost background task', async () => {
  const { subject, calls } = harness({
    verdicts: {
      none: null,
      clean: { interrupted: false, lastEventKind: 'assistant' },
      completed: { interrupted: true, reason: 'background_task_completed_without_assistant_continuation' },
      human: { interrupted: true, reason: 'user_prompt_without_assistant_response' },
    },
  });

  for (const id of ['none', 'clean', 'completed', 'human']) {
    assert.equal(await subject.checkSession(id), false, id);
  }
  assert.equal(await subject.checkSession(''), false);
  assert.equal(calls.raised.length, 0);
});

test('checkSession reports rather than throws when the tail read fails', async () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const subject = createLostTaskAttention({
      detectOffThread: async () => { throw new Error('read pool unavailable'); },
      raiseAttention: async () => { throw new Error('must not be reached'); },
    });
    assert.equal(await subject.checkSession('s1'), false);
    assert.match(errors.join('\n'), /\[lost-task-attention\] detect failed: read pool unavailable/);
  } finally {
    console.error = original;
  }
});

// "one attention per (session, task id) across repeated resumes" — the id is deterministic
// and the DEDUP is the router's (lib/program/attention-sweeps.js#createAttentionStore), so the
// holder re-raises the same id rather than trying to remember it.
test('a second checkSession for the same task raises the SAME attention id', async () => {
  const { subject, calls } = harness({ verdicts: { s1: LOST_VERDICT } });

  await subject.checkSession('s1');
  await subject.checkSession('s1');

  assert.equal(calls.raised.length, 2);
  assert.equal(calls.raised[0].id, calls.raised[1].id);
  assert.equal(calls.raised[0].id, EXPECTED_ID);
});

test('sweep skips a session resumed more than 10 minutes ago', async () => {
  const { subject, calls } = harness({
    verdicts: { s1: LOST_VERDICT },
    sessions: [{ id: 's1', readyAt: NOW - RESUME_WINDOW_MS - 1 }],
  });

  assert.deepEqual(await subject.sweep(), []);
  assert.deepEqual(calls.detect, []);
  assert.equal(calls.raised.length, 0);
});

test('sweep skips a busy session (its own turn will process the notification)', async () => {
  const { subject, calls } = harness({
    verdicts: { s1: LOST_VERDICT },
    sessions: [{ id: 's1', readyAt: NOW - 1000 }],
    idle: () => false,
  });

  assert.deepEqual(await subject.sweep(), []);
  assert.deepEqual(calls.detect, []);
});

test('sweep checks a recently resumed idle session once per readyAt, and again after a new resume', async () => {
  const sessions = [{ id: 's1', readyAt: NOW - 1000 }];
  const { subject, calls, clock } = harness({ verdicts: { s1: LOST_VERDICT }, sessions });

  assert.deepEqual(await subject.sweep(), []);
  assert.deepEqual(calls.detect, ['s1']);

  // Same (id, readyAt): nothing new can be learned, so no second read — and no second attention.
  clock.now += 4000;
  assert.deepEqual(await subject.sweep(), []);
  assert.deepEqual(calls.detect, ['s1']);

  // A NEW resume stamps a new readyAt: the transcript may carry a different tail now.
  sessions[0] = { id: 's1', readyAt: clock.now };
  await subject.sweep();
  assert.deepEqual(calls.detect, ['s1', 's1']);
  assert.equal(calls.raised.length, 2);
  assert.equal(calls.raised[0].id, calls.raised[1].id);
});

test('sweep reports a failing session list and an unreadable idle verdict without throwing', async () => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const broken = createLostTaskAttention({
      detectOffThread: async () => LOST_VERDICT,
      raiseAttention: async () => 1,
      listRecentlyResumed: () => { throw new Error('no session index'); },
      isIdle: () => true,
    });
    assert.deepEqual(await broken.sweep(), []);

    const busy = createLostTaskAttention({
      detectOffThread: async () => LOST_VERDICT,
      raiseAttention: async () => 1,
      listRecentlyResumed: () => [{ id: 's1', readyAt: Date.now() }],
      isIdle: () => { throw new Error('status ledger unavailable'); },
    });
    assert.deepEqual(await busy.sweep(), []);
    assert.match(errors.join('\n'), /\[lost-task-attention\] session list failed: no session index/);
    assert.match(errors.join('\n'), /\[lost-task-attention\] idle read failed: status ledger unavailable/);
  } finally {
    console.error = original;
  }
});
