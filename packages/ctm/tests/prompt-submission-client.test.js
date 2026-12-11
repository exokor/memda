'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PromptSubmissionClient = require('../public/js/prompt-submission-client');

function harness(options = {}) {
  const frames = [];
  const changes = [];
  let id = 0;
  const manager = PromptSubmissionClient.createManager({
    timeoutMs: options.timeoutMs || 1000,
    legacyTimeoutMs: options.legacyTimeoutMs || options.timeoutMs || 1000,
    attentionMs: options.attentionMs || 600000,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
    // An undefined value keeps the default same-id re-transmit budget;
    // the inactivity-ladder tests below opt out with 0 to pin the post-budget path.
    maxRetransmits: options.maxRetransmits,
    isAckTruthEnabled: () => options.ackTruthEnabled !== false,
    createId: () => `message-${++id}`,
    transport: frame => { frames.push(frame); return options.transportResult ?? true; },
    getSessionType: () => options.sessionType || 'claude',
    sendMemda: (sessionId, text, sendOptions) => {
      frames.push({ type: 'memda-message', id: sessionId, text, clientMessageId: sendOptions.clientMessageId });
      return true;
    },
    onChange: record => changes.push(record),
  });
  return { manager, frames, changes };
}

function fakeTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimer(callback, delay) {
      const timer = { id: ++nextId, callback, at: now + delay, cleared: false, ref: true,
        unref() { this.ref = false; return this; }, hasRef() { return this.ref; } };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) { timer.cleared = true; timers.delete(timer.id); }
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.values()].filter(timer => !timer.cleared && timer.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.callback();
      }
      now = target;
    },
    all() { return [...timers.values()]; },
  };
}

test('submission stays pending until an endpoint-derived sent status arrives', async () => {
  const { manager, frames, changes } = harness();
  const pending = manager.submit('session-1', 'first\nsecond', { source: 'prompts-tab' });
  assert.deepEqual(frames[0], {
    type: 'submit-prompt', id: 'session-1', clientMessageId: 'message-1', data: 'first\nsecond',
    attachments: [], source: 'prompts-tab',
  });
  assert.equal(changes.at(-1).status, 'pending');
  manager.handleStatus({ clientMessageId: 'message-1', status: 'accepted' });
  assert.equal(changes.at(-1).status, 'pending');
  manager.handleStatus({ clientMessageId: 'message-1', status: 'sent', signal: 'durable_row' });
  const result = await pending;
  assert.equal(result.status, 'sent');
  assert.equal(result.signal, 'durable_row');
});

test('inactivity expiry preserves the prompt without declaring failure or enabling retry', async () => {
  const timers = fakeTimers();
  const { manager, frames, changes } = harness({ timeoutMs: 100, maxRetransmits: 0, ...timers });
  const pending = manager.submit('session-2', 'preserve me', { source: 'review' });
  timers.advance(120);
  assert.equal(changes.at(-1).status, 'unconfirmed');
  assert.equal(changes.at(-1).reason, 'no_signal');
  assert.equal(changes.at(-1).text, 'preserve me');
  const retryResult = await manager.retry('message-1');
  assert.deepEqual(retryResult, { ok: false, status: 'unconfirmed', reason: 'submission_in_flight' });
  assert.equal(frames.length, 1);
  manager.handleStatus({ clientMessageId: 'message-1', status: 'sent', signal: 'marker' });
  assert.equal((await pending).status, 'sent');
});

test('correlated progress resets the inactivity deadline and later confirmation settles', async () => {
  const timers = fakeTimers();
  const { manager, changes } = harness({ timeoutMs: 100, maxRetransmits: 0, ...timers });
  const pending = manager.submit('session-late', 'eventually accepted', { source: 'review' });
  timers.advance(70);
  manager.handleStatus({ clientMessageId: 'message-1', status: 'accepted', message: 'Still checking' });
  timers.advance(70);
  assert.equal(changes.at(-1).status, 'pending');
  timers.advance(50);
  assert.equal(changes.at(-1).status, 'unconfirmed');
  assert.equal(manager.handleStatus({
    clientMessageId: 'message-1',
    status: 'sent',
    signal: 'durable_row',
    message: 'The agent transcript contains this prompt.',
  }), true);
  assert.equal((await pending).status, 'sent');
  assert.equal(changes.at(-1).status, 'sent');
  assert.equal(changes.at(-1).signal, 'durable_row');
  assert.equal(changes.at(-1).message, 'The agent transcript contains this prompt.');
});

test('an unconfirmed submission eventually becomes retryable without losing its text', async () => {
  const timers = fakeTimers();
  const { manager, changes } = harness({ timeoutMs: 100, attentionMs: 160, ...timers });
  const pending = manager.submit('session-aged', 'preserve until retry', { source: 'review' });
  timers.advance(180);
  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'confirmation_window_expired');
  assert.equal(result.retryable, true);
  assert.equal(changes.at(-1).text, 'preserve until retry');
});

test('the long attention deadline does not pin a Node test or server process open', async () => {
  const timers = fakeTimers();
  const { manager } = harness({ timeoutMs: 100, ...timers });
  manager.submit('session-unref', 'still durable', { source: 'review' });
  timers.advance(120);
  const record = manager.records.get('message-1');
  assert.equal(typeof record.attentionTimer.unref, 'function');
  assert.equal(record.attentionTimer.hasRef(), false);
  manager.dismiss('message-1');
});

// ---------------------------------------------------------------------------
// The attention cap is ABSOLUTE from submit. Non-terminal frames re-arm only the 20 s inactivity deadline, so a stream
// of them used to push the cap out for ever and leave the record pending ("Sending...").
// ---------------------------------------------------------------------------

test('a stream of non-terminal frames cannot push the attention cap past 600 s from submit', async () => {
  const timers = fakeTimers();
  const { manager, changes } = harness({ timeoutMs: 1000, attentionMs: 600000, ...timers });
  const pending = manager.submit('session-absolute', 'deliver me', { source: 'prompts-tab' });

  // 119 frames 5 s apart: 595 s of steady progress, all inside the cap.
  for (let i = 0; i < 119; i++) {
    timers.advance(5000);
    manager.handleStatus({ clientMessageId: 'message-1', status: 'accepted' });
  }
  assert.equal(manager.records.get('message-1').status, 'pending', 'still in flight just before the cap');

  timers.advance(5000); // t = 600000 exactly
  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'confirmation_window_expired');
  assert.equal(result.retryable, true);
  assert.equal(result.text, 'deliver me');

  // Frames keep arriving afterwards: a settled record stays settled.
  for (let i = 0; i < 20; i++) {
    timers.advance(5000);
    manager.handleStatus({ clientMessageId: 'message-1', status: 'accepted' });
  }
  assert.equal(changes.at(-1).status, 'needs_attention');
});

// The test above uses frames 5 s apart with a 1 s inactivity deadline, so the OLD code
// also happened to land on 600 s (the deadline fires, then arms attentionMs - timeoutMs). This
// variant is the reported symptom: frames closer together than the deadline below, which used to
// re-arm it for ever and leave the record pending ("Sending prompt...") with no cap at all.
test('frames closer together than the inactivity deadline never extend the cap', async () => {
  const timers = fakeTimers();
  const { manager, changes } = harness({ timeoutMs: 1000, attentionMs: 600000, ...timers });
  const pending = manager.submit('session-steady', 'stay with me', { source: 'prompts-tab' });
  for (let i = 0; i < 1199; i++) {
    timers.advance(500);
    manager.handleStatus({ clientMessageId: 'message-1', status: 'accepted' });
  }
  assert.equal(manager.records.get('message-1').status, 'pending', 'still in flight just before the cap');
  timers.advance(500); // t = 600000 exactly
  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'confirmation_window_expired');
  assert.equal(changes.at(-1).status, 'needs_attention');
});

test('a sent status before the cap ends the record and the cap never fires', async () => {
  const timers = fakeTimers();
  const { manager, changes } = harness({ timeoutMs: 1000, attentionMs: 600000, ...timers });
  const pending = manager.submit('session-sent-cap', 'send me', { source: 'prompts-tab' });
  timers.advance(30000);
  manager.handleStatus({ clientMessageId: 'message-1', status: 'sent', signal: 'durable_row' });
  const result = await pending;
  assert.equal(result.status, 'sent');

  timers.advance(900000);
  assert.equal(changes.at(-1).status, 'sent');
  assert.equal(changes.some(record => record.status === 'needs_attention'), false, 'the cap never fired');
});

test('pure silence arms exactly one cap, then unconfirmed -> needs_attention', async () => {
  const delays = [];
  const timers = fakeTimers();
  const wrapped = {
    ...timers,
    setTimer: (callback, delay) => { delays.push(delay); return timers.setTimer(callback, delay); },
  };
  const { manager, changes } = harness({ timeoutMs: 1000, attentionMs: 600000, maxRetransmits: 0, ...wrapped });
  const pending = manager.submit('session-silent', 'silence', { source: 'prompts-tab' });

  const armed = manager.records.get('message-1').attentionTimer;
  assert.ok(armed, 'the cap exists from submit, before any deadline fires');
  assert.equal(delays.filter(delay => delay === 600000).length, 1, 'armed once, at submit');

  timers.advance(1000);
  assert.equal(changes.at(-1).status, 'unconfirmed');
  assert.equal(changes.at(-1).reason, 'no_signal');
  assert.equal(manager.records.get('message-1').attentionTimer, armed,
    'the inactivity deadline never re-mints the cap');

  timers.advance(599000); // t = 600000 exactly
  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'confirmation_window_expired');
  assert.equal(delays.filter(delay => delay === 600000).length, 1, 'no second cap was ever scheduled');
});

test('durable sent evidence cannot regress on a delayed drop event', async () => {
  const { manager, changes } = harness();
  const pending = manager.submit('session-sent', 'accepted once', { source: 'prompts-tab' });
  manager.handleStatus({ clientMessageId: 'message-1', status: 'sent', signal: 'durable_row' });
  assert.equal((await pending).status, 'sent');

  manager.handleInputDropped({ clientMessageId: 'message-1', reason: 'stale_drop' });
  assert.equal(changes.at(-1).status, 'sent');
  assert.equal(changes.at(-1).signal, 'durable_row');
});

test('unavailable transport resolves immediately as needs attention', async () => {
  const { manager } = harness({ transportResult: false });
  const result = await manager.submit('session-3', 'do not lose this');
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'transport_unavailable');
  assert.equal(result.text, 'do not lose this');
});

test('an asynchronously refused transport preserves the prompt', async () => {
  const changes = [];
  const manager = PromptSubmissionClient.createManager({
    timeoutMs: 1000,
    createId: () => 'async-message',
    transport: async () => ({ ok: false, error: 'socket_closed', message: 'Socket closed.' }),
    onChange: record => changes.push(record),
  });
  const result = await manager.submit('session-async', 'keep this');
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'socket_closed');
  assert.equal(result.text, 'keep this');
  assert.equal('resolve' in changes.at(-1), false);
  assert.equal('timer' in changes.at(-1), false);
});

test('Memda targets use the structured message path and settle on durable echo', async () => {
  const { manager, frames } = harness({ sessionType: 'memda' });
  const pending = manager.submit('memda-1', 'structured', { source: 'prompts-tab' });
  assert.deepEqual(frames[0], { type: 'memda-message', id: 'memda-1', text: 'structured', clientMessageId: 'message-1' });
  manager.handleMemdaUser({ messageUuid: 'message-1' });
  assert.equal((await pending).status, 'sent');
});

test('Memda echo never treats the session id as a submission id', () => {
  const { manager } = harness({ sessionType: 'memda' });
  manager.submit('memda-1', 'structured', { source: 'prompts-tab' });
  assert.equal(manager.handleMemdaUser({ id: 'message-1' }), false);
});

test('kill switch restores the legacy terminal deadline and Memda id alias', async () => {
  const timers = fakeTimers();
  const { manager, changes } = harness({ ackTruthEnabled: false, legacyTimeoutMs: 100, sessionType: 'memda', ...timers });
  const pending = manager.submit('message-1', 'legacy behavior', { source: 'prompts-tab' });
  assert.equal(manager.handleMemdaUser({ id: 'message-1' }), true);
  assert.equal((await pending).status, 'sent');

  const second = manager.submit('session-2', 'legacy timeout', { clientMessageId: 'legacy-timeout' });
  timers.advance(120);
  assert.equal(changes.at(-1).status, 'needs_attention');
  assert.equal(changes.at(-1).reason, 'no_acceptance_signal');
  assert.equal((await second).status, 'needs_attention');
});

test('input-dropped resolves as needs attention without losing the draft', async () => {
  const { manager } = harness();
  const pending = manager.submit('session-4', 'retry this');
  manager.handleInputDropped({ clientMessageId: 'message-1', reason: 'input_ready_timeout' });
  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'input_ready_timeout');
  assert.equal(result.text, 'retry this');
});

test('shared session classifier accepts every server metadata field', () => {
  assert.equal(PromptSubmissionClient.classifySessionType({ type: 'MEMDA' }), 'memda');
  assert.equal(PromptSubmissionClient.classifySessionType({ agentType: 'claude' }), 'claude');
  assert.equal(PromptSubmissionClient.classifySessionType({ sessionType: 'codex' }), 'codex');
  assert.equal(PromptSubmissionClient.classifySessionType({ meta: { agentType: 'memda' } }), 'memda');
});

test('late sent evidence after a terminal alarm is counted once', async () => {
  const late = [];
  const manager = PromptSubmissionClient.createManager({
    createId: () => 'late-confirm',
    transport: () => true,
    onLateConfirmation: record => late.push(record),
  });
  const pending = manager.submit('session-late-confirm', 'keep it');
  manager.handleStatus({ clientMessageId: 'late-confirm', status: 'needs_attention', reason: 'no_acceptance_signal' });
  assert.equal((await pending).status, 'needs_attention');
  manager.handleStatus({ clientMessageId: 'late-confirm', status: 'sent', signal: 'durable_row' });
  manager.handleStatus({ clientMessageId: 'late-confirm', status: 'sent', signal: 'durable_row' });
  assert.equal(late.length, 1);
  assert.equal(late[0].clientMessageId, 'late-confirm');
});

test('a blocked lease prevents ID allocation, transport, and publication', async () => {
  let ids = 0;
  const frames = [];
  const changes = [];
  const manager = PromptSubmissionClient.createManager({
    isCurrent: () => false,
    createId: () => { ids++; return 'private-id'; },
    transport: frame => frames.push(frame),
    onChange: record => changes.push(record),
  });
  assert.deepEqual(await manager.submit('private-session', 'private text'), {
    ok: false, status: 'needs_attention', reason: 'private_scope_changed',
  });
  assert.equal(ids, 0);
  assert.deepEqual(frames, []);
  assert.deepEqual(changes, []);
  assert.equal(manager.records.size, 0);
});

test('a throwing or self-disposing lease predicate denies submission', async () => {
  let manager;
  manager = PromptSubmissionClient.createManager({ isCurrent: () => { manager.dispose(); return true; } });
  assert.deepEqual(await manager.submit('private-session', 'private text'), {
    ok: false, status: 'needs_attention', reason: 'private_scope_changed',
  });
  const throwing = PromptSubmissionClient.createManager({ isCurrent: () => { throw new Error('private'); } });
  assert.deepEqual(await throwing.submit('private-session', 'private text'), {
    ok: false, status: 'needs_attention', reason: 'private_scope_changed',
  });
});

test('invalidation from initial publication or session type lookup prevents transport', async () => {
  for (const invalidateAt of ['publish', 'type']) {
    let current = true;
    const frames = [];
    const manager = PromptSubmissionClient.createManager({
      isCurrent: () => current,
      createId: () => 'scoped-id',
      getSessionType: () => { if (invalidateAt === 'type') current = false; return 'claude'; },
      transport: frame => frames.push(frame),
      onChange: () => { if (invalidateAt === 'publish') current = false; },
    });
    const result = await manager.submit('private-session', 'private text');
    assert.deepEqual(result, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
    assert.deepEqual(frames, []);
    assert.equal(manager.records.size, 0);
  }
});

test('loss of scope while transport is pending settles neutrally on either completion', async () => {
  for (const reject of [false, true]) {
    let current = true;
    let complete;
    const changes = [];
    const late = [];
    const manager = PromptSubmissionClient.createManager({
      isCurrent: () => current,
      createId: () => 'pending-id',
      transport: () => new Promise((resolve, rejectPromise) => { complete = reject ? rejectPromise : resolve; }),
      onChange: record => changes.push(record),
      onLateConfirmation: record => late.push(record),
    });
    const pending = manager.submit('private-session', 'private text');
    current = false;
    complete(reject ? new Error('private failure') : true);
    assert.deepEqual(await pending, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
    assert.deepEqual(changes.map(record => record.status), ['pending']);
    assert.deepEqual(late, []);
    assert.equal(manager.records.size, 0);
  }
});

test('dispose clears both owned timers and records, settles neutrally, and stale callbacks no-op', async () => {
  const timers = fakeTimers();
  const changes = [];
  let current = true;
  const manager = PromptSubmissionClient.createManager({
    ...timers, timeoutMs: 100, attentionMs: 200,
    isCurrent: () => current,
    createId: () => 'dispose-id',
    transport: () => true,
    onChange: record => changes.push(record),
  });
  const pending = manager.submit('private-session', 'private text');
  const inactivity = timers.all()[0];
  timers.advance(100);
  const attention = timers.all()[0];
  assert.ok(attention);
  const before = changes.length;
  manager.dispose();
  current = false;
  assert.deepEqual(await pending, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
  assert.equal(manager.records.size, 0);
  assert.deepEqual(timers.all(), []);
  inactivity.callback();
  attention.callback();
  assert.equal(changes.length, before);
});

test('late confirmation callback that disposes prevents subsequent publication', async () => {
  const changes = [];
  const late = [];
  let manager;
  manager = PromptSubmissionClient.createManager({
    createId: () => 'late-dispose', transport: () => true,
    onChange: record => changes.push(record),
    onLateConfirmation: record => { late.push(record); manager.dispose(); },
  });
  const pending = manager.submit('session', 'text');
  manager.handleStatus({ clientMessageId: 'late-dispose', status: 'needs_attention', reason: 'timeout' });
  await pending;
  const count = changes.length;
  manager.handleStatus({ clientMessageId: 'late-dispose', status: 'sent' });
  assert.equal(late.length, 1);
  assert.equal(changes.length, count);
  assert.equal(manager.records.size, 0);
});

test('invalidation from the acknowledgement callback prevents timer scheduling', async () => {
  let current = true;
  let schedules = 0;
  let manager;
  manager = PromptSubmissionClient.createManager({
    isCurrent: () => current,
    createId: () => 'ack-invalidation',
    transport: () => true,
    isAckTruthEnabled: () => { current = false; return true; },
    setTimer: () => { schedules++; return 0; },
    clearTimer: () => {},
  });
  const pending = manager.submit('private-session', 'private text');
  assert.deepEqual(await pending, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
  assert.equal(schedules, 0);
  assert.equal(manager.records.size, 0);
});

test('invalidating callback throws preserve throw behavior and settle captured promise neutrally', async () => {
  for (const boundary of ['type', 'transport']) {
    let current = true;
    let captured;
    let manager;
    const invalidateAndThrow = () => { current = false; throw new Error(`${boundary} failed`); };
    manager = PromptSubmissionClient.createManager({
      isCurrent: () => current,
      createId: () => `throw-${boundary}`,
      getSessionType: boundary === 'type' ? invalidateAndThrow : () => {
        captured = manager.records.get(`throw-${boundary}`).promise;
        return 'claude';
      },
      transport: boundary === 'transport' ? () => {
        captured = manager.records.get(`throw-${boundary}`).promise;
        return invalidateAndThrow();
      } : () => true,
    });
    if (boundary === 'type') {
      manager = PromptSubmissionClient.createManager({
        isCurrent: () => current,
        createId: () => `throw-${boundary}`,
        onChange: () => { captured = manager.records.get(`throw-${boundary}`).promise; },
        getSessionType: invalidateAndThrow,
      });
    }
    assert.throws(() => manager.submit('private-session', 'private text'), new RegExp(`${boundary} failed`));
    assert.deepEqual(await captured, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
    assert.equal(manager.records.size, 0);
  }
});

async function assertRejectedTransportScopeInvalidation(boundary) {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let current = true;
    const changes = [];
    const manager = PromptSubmissionClient.createManager({
      isCurrent: () => current,
      createId: () => `reject-${boundary}`,
      getSessionType: () => boundary === 'sendMemda' ? 'memda' : 'claude',
      transport: () => {
        current = false;
        return Promise.reject(new Error('synthetic-private-marker'));
      },
      sendMemda: () => {
        current = false;
        return Promise.reject(new Error('synthetic-private-marker'));
      },
      onChange: record => changes.push(record),
    });
    const pending = manager.submit('private-session', 'private text');
    assert.deepEqual(await pending, {
      ok: false, status: 'needs_attention', reason: 'private_scope_changed',
    });
    const publicationCount = changes.length;
    assert.equal(manager.records.size, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(changes.map(record => record.status), ['pending']);
    assert.equal(changes.length, publicationCount);
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

test('rejected transport promise is consumed after transport invalidates scope', () =>
  assertRejectedTransportScopeInvalidation('transport'));

test('rejected sendMemda promise is consumed after it invalidates scope', () =>
  assertRejectedTransportScopeInvalidation('sendMemda'));

test('dispose clears an owned timer whose scheduler handle is zero', async () => {
  let captured;
  const cleared = [];
  const changes = [];
  const manager = PromptSubmissionClient.createManager({
    createId: () => 'zero-handle',
    transport: () => true,
    setTimer: callback => { captured = callback; return 0; },
    clearTimer: handle => cleared.push(handle),
    onChange: record => changes.push(record),
  });
  const pending = manager.submit('session', 'text');
  manager.dispose();
  assert.deepEqual(await pending, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
  // Submit now owns TWO timers -- the inactivity deadline and the absolute attention cap --
  // so dispose must release both handles (previously the cap did not exist until the deadline fired).
  assert.deepEqual(cleared, [0, 0]);
  captured();
  assert.deepEqual(changes.map(record => record.status), ['pending']);
});

test('scope loss during timer scheduling clears the returned handle and captured callback is inert', async () => {
  let current = true;
  let captured;
  const cleared = [];
  const changes = [];
  const manager = PromptSubmissionClient.createManager({
    isCurrent: () => current,
    createId: () => 'scheduler-invalidation',
    transport: () => true,
    setTimer: callback => { captured = callback; current = false; return 0; },
    clearTimer: handle => cleared.push(handle),
    onChange: record => changes.push(record),
  });
  const pending = manager.submit('session', 'text');
  assert.deepEqual(await pending, { ok: false, status: 'needs_attention', reason: 'private_scope_changed' });
  assert.deepEqual(cleared, [0]);
  captured();
  assert.deepEqual(changes.map(record => record.status), ['pending']);
});

// A refusal frame without its own message leaves the tray reading "Sending..."
// beside a Retry button, so a failed prompt looks like one still in flight.
test('a refusal without delivery proof reads as unconfirmed, never as sending', async () => {
  const { manager, changes } = harness();
  const pending = manager.submit('session-refused', 'refused prompt', { source: 'prompts-tab' });
  manager.handleStatus({ clientMessageId: 'message-1', status: 'blocked', reason: 'remote_command_auth_unavailable' });
  const result = await pending;
  assert.equal(result.status, 'blocked');
  assert.equal(changes.at(-1).message, 'Delivery unconfirmed: remote command auth unavailable');
  assert.equal(changes.at(-1).recoveryAction, 'review');
  assert.doesNotMatch(changes.at(-1).message, /Sending/);
});

// ---------------------------------------------------------------------------
// The manager's typed recovery vocabulary. `retry`
// repeats the SAME admitted request, `resend` is the one explicit new attempt, and `review`
// restores the preserved prompt without ever sending on its own.
// ---------------------------------------------------------------------------

test('the public record carries the typed recovery action and reason, and an unknown action is conservative', async () => {
  const { manager, changes } = harness();
  const pending = manager.submit('session-action', 'action prompt', { source: 'prompts-tab' });
  manager.handleStatus({
    clientMessageId: 'message-1', status: 'blocked', reason: 'root_job_unresolved',
    retryable: false, recoveryAction: 'resend',
  });
  const resolved = await pending;
  assert.equal(resolved.recoveryAction, 'resend');
  assert.equal(resolved.reason, 'root_job_unresolved');
  assert.equal(changes.at(-1).recoveryAction, 'resend');

  // An action outside the closed vocabulary, on a refusal that is not retryable, must never grant
  // a fresh attempt: the conservative verdict is review.
  const unknown = harness();
  const unknownPending = unknown.manager.submit('session-unknown', 'unknown prompt');
  unknown.manager.handleStatus({
    clientMessageId: 'message-1', status: 'failed', recoveryAction: 'definitely_resend_it', retryable: false,
  });
  assert.equal((await unknownPending).recoveryAction, 'review');
  const refused = await unknown.manager.resend('message-1');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'recovery_not_permitted');
  assert.equal(unknown.frames.length, 1, 'an unrecognized action cannot start a replacement');
});

test('a later empty duplicate frame for the same failure cannot erase the recovery verdict', async () => {
  const { manager, changes } = harness();
  const pending = manager.submit('session-dup', 'duplicate frame', { source: 'prompts-tab' });
  manager.handleStatus({
    clientMessageId: 'message-1', status: 'needs_attention', reason: 'root_job_unresolved',
    retryable: false, recoveryAction: 'resend', message: 'The original delivery permission is unavailable.',
  });
  await pending;
  // The direct reply and the broadcast race; the later frame carries only the status.
  manager.handleStatus({ clientMessageId: 'message-1', status: 'needs_attention' });
  assert.equal(changes.at(-1).recoveryAction, 'resend', 'the typed verdict survives the duplicate');
  assert.equal(changes.at(-1).reason, 'root_job_unresolved');
  assert.equal(changes.at(-1).message, 'The original delivery permission is unavailable.');
});

test('retry repeats the same admitted id only for the retry policy', async () => {
  const retryable = harness();
  const pending = retryable.manager.submit('session-retry', 'retry me');
  retryable.manager.handleStatus({ clientMessageId: 'message-1', status: 'blocked', retryable: true, recoveryAction: 'retry' });
  await pending;
  // The retry re-registers the same id synchronously; settle it so the test owns no pending timer.
  const retried = retryable.manager.retry('message-1');
  assert.equal(retryable.frames.length, 2, 'the same request is re-driven');
  assert.equal(retryable.frames[1].clientMessageId, 'message-1', 'retry keeps the admitted identity');
  retryable.manager.handleStatus({ clientMessageId: 'message-1', status: 'sent' });
  await retried;

  for (const recoveryAction of ['resend', 'review', 'none']) {
    const refusing = harness();
    const refusedPending = refusing.manager.submit('session-' + recoveryAction, 'do not repeat');
    refusing.manager.handleStatus({ clientMessageId: 'message-1', status: 'failed', retryable: false, recoveryAction });
    await refusedPending;
    const result = await refusing.manager.retry('message-1');
    assert.equal(result.ok, false, `${recoveryAction} must not be retried in place`);
    assert.equal(result.reason, 'recovery_action_not_retry');
    assert.equal(result.recoveryAction, recoveryAction);
    assert.equal(refusing.frames.length, 1, `${recoveryAction} starts no second request from Retry`);
  }
});

test('resend mints exactly one successor, preserves the payload, and needs the explicit gesture', async () => {
  const timers = fakeTimers();
  const { manager, frames } = harness({ ...timers });
  const pending = manager.submit('session-resend', 'line one\nline two', {
    source: 'queue-panel', attachments: [{ id: 'img-1' }],
  });
  manager.handleStatus({
    clientMessageId: 'message-1', status: 'needs_attention', retryable: false, recoveryAction: 'resend',
  });
  await pending;

  const first = manager.resend('message-1');
  const second = manager.resend('message-1');
  assert.equal(frames.length, 2, 'a double click starts one replacement, not two');
  assert.equal(second, first, 'the reentrant gesture gets the replacement that already started');
  assert.deepEqual(frames[1], {
    type: 'submit-prompt', id: 'session-resend', clientMessageId: 'message-2',
    data: 'line one\nline two', attachments: [{ id: 'img-1' }], source: 'queue-panel',
  });
  const successor = manager.records.get('message-2');
  assert.equal(successor.supersedesClientMessageId, 'message-1',
    'the successor names the record it replaces, for the queue/UI lanes only');
  assert.equal(manager.records.get('message-1').text, 'line one\nline two',
    'the original keeps its text until the successor is registered');
  assert.equal(manager.records.get('message-1').attachments.length, 1);

  // A genuine retry verdict is not a resend: it must be refused here even explicitly.
  const retryOnly = harness({ ...fakeTimers() });
  const retryPending = retryOnly.manager.submit('session-retry-only', 'keep id');
  retryOnly.manager.handleStatus({ clientMessageId: 'message-1', status: 'blocked', retryable: true, recoveryAction: 'retry' });
  await retryPending;
  const refused = await retryOnly.manager.resend('message-1');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'recovery_not_permitted');
  assert.equal(retryOnly.frames.length, 1);
});

test('an uncertain review verdict only becomes a replacement once the user confirms it', async () => {
  const timers = fakeTimers();
  const { manager, frames } = harness({ ...timers });
  const pending = manager.submit('session-review', 'review this', { source: 'prompts-tab' });
  manager.handleStatus({
    clientMessageId: 'message-1', status: 'needs_attention', retryable: false, recoveryAction: 'review',
    message: 'CTM could not safely confirm this desktop delivery.',
  });
  const settled = await pending;
  assert.equal(settled.text, 'review this', 'the prompt stays preserved for the review surface');

  const unconfirmed = await manager.resend('message-1');
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.recoveryAction, 'review');
  assert.equal(frames.length, 1, 'review alone never sends');

  manager.resend('message-1', { confirmUncertain: true });
  assert.equal(frames.length, 2, 'the explicit confirmation is what starts the possible duplicate');
  assert.equal(frames[1].clientMessageId, 'message-2');
  assert.equal(frames[1].data, 'review this');
});

test('no automatic path mints a new id: a silent expiry re-sends the SAME id, then the cap lands on retry', async () => {
  const timers = fakeTimers();
  const { manager, frames, changes } = harness({ timeoutMs: 100, attentionMs: 160, ...timers });
  const pending = manager.submit('session-auto', 'never auto-resend', { source: 'prompts-tab' });
  timers.advance(180);
  const settled = await pending;
  assert.equal(settled.status, 'needs_attention');
  // A legacy frame with no typed action keeps its historical `retryable: true` meaning — retrying
  // the SAME admitted request — and never becomes a fresh attempt.
  assert.equal(settled.recoveryAction, 'retry');
  assert.equal(settled.retryable, true, 'the legacy retryable verdict is untouched');
  // The one silent expiry before the cap re-sent the identical frame (same id, dup:true).
  assert.equal(frames.length, 2, 'one same-id re-transmit, nothing more');
  assert.equal(frames[1].clientMessageId, frames[0].clientMessageId, 'no replacement id was minted by a timer');
  assert.equal(frames[1].dup, true);
  assert.equal(manager.records.size, 1);
  assert.equal(changes.at(-1).supersedesClientMessageId, undefined);
});

test('a stale or disposed manager refuses to start a replacement', async () => {
  let current = true;
  const frames = [];
  const manager = PromptSubmissionClient.createManager({
    isCurrent: () => current,
    createId: (() => { let id = 0; return () => `stale-${++id}`; })(),
    transport: frame => frames.push(frame),
  });
  const pending = manager.submit('session-stale', 'owner-fenced text', { source: 'prompts-tab' });
  manager.handleStatus({ clientMessageId: 'stale-1', status: 'failed', retryable: false, recoveryAction: 'resend' });
  await pending;

  current = false;
  assert.deepEqual(await manager.resend('stale-1'), {
    ok: false, status: 'needs_attention', reason: 'private_scope_changed',
  });
  assert.deepEqual(await manager.retry('stale-1'), {
    ok: false, status: 'needs_attention', reason: 'private_scope_changed',
  });
  assert.equal(frames.length, 1, 'a retired owner can neither retry nor replace');

  current = true;
  manager.dispose();
  assert.deepEqual(await manager.resend('stale-1'), {
    ok: false, status: 'needs_attention', reason: 'private_scope_changed',
  });
  assert.equal(frames.length, 1, 'a disposed manager cannot act on its former records');
});

// ---------------------------------------------------------------------------
// The replacement operation is fenced BEFORE any caller-supplied callback runs.
// These are true synchronous re-entries -- the callback calls resend() for the SAME original while
// the first call is still on the stack -- not a second sequential gesture.
// ---------------------------------------------------------------------------

test('a resend re-entered from its own createId callback mints exactly one successor', async () => {
  const timers = fakeTimers();
  const frames = [];
  const minted = [];
  let reentrant = null;
  let manager;
  manager = PromptSubmissionClient.createManager({
    ...timers, timeoutMs: 1000, attentionMs: 600000,
    createId: () => {
      if (!reentrant) reentrant = manager.resend('original');
      minted.push(1);
      return `successor-${minted.length}`;
    },
    transport: frame => { frames.push(frame); return true; },
  });
  const admitted = manager.submit('session-reentry', 'reentry text', { clientMessageId: 'original', source: 'prompts-tab' });
  manager.handleStatus({ clientMessageId: 'original', status: 'blocked', retryable: false, recoveryAction: 'resend' });
  await admitted;

  const first = manager.resend('original');
  manager.handleStatus({ clientMessageId: 'successor-1', status: 'sent' });

  assert.equal(minted.length, 1, 'the re-entrant gesture mints exactly one id');
  assert.equal(frames.length, 2, 'the admitted frame plus exactly one successor frame');
  assert.equal(frames[1].clientMessageId, 'successor-1');
  assert.equal(frames[1].data, 'reentry text', 'the replacement carries the preserved text');
  assert.equal(typeof reentrant.then, 'function', 'the re-entrant call joins the pending operation');
  assert.equal(await reentrant, await first, 'both gestures resolve to the same replacement');
  assert.equal(manager.records.get('successor-1').supersedesClientMessageId, 'original');
  assert.equal(manager.records.get('original').text, 'reentry text', 'the original keeps its text');
});

test('a resend re-entered from the successor publish callback mints exactly one successor', async () => {
  const timers = fakeTimers();
  const frames = [];
  const published = [];
  let minted = 0;
  let reentrant = null;
  let manager;
  manager = PromptSubmissionClient.createManager({
    ...timers, timeoutMs: 1000, attentionMs: 600000,
    createId: () => { minted += 1; return `successor-${minted}`; },
    transport: frame => { frames.push(frame); return true; },
    onChange: record => {
      published.push(record.clientMessageId);
      if (!reentrant && record.supersedesClientMessageId) reentrant = manager.resend('original');
    },
  });
  const admitted = manager.submit('session-publish-reentry', 'publish text', { clientMessageId: 'original' });
  manager.handleStatus({ clientMessageId: 'original', status: 'failed', retryable: false, recoveryAction: 'resend' });
  await admitted;

  const first = manager.resend('original');

  assert.equal(minted, 1, 'the publish-driven re-entry mints exactly one id');
  assert.equal(frames.length, 2, 'one admitted frame, one successor frame');
  assert.deepEqual(published.filter(id => id !== 'original'), ['successor-1'], 'the successor is published once; original publishes admission and failure');
  manager.handleStatus({ clientMessageId: 'successor-1', status: 'sent' });
  assert.equal(await reentrant, await first);
  manager.dispose();
});

test('a resend that would re-use a tracked identity is refused without touching either record', async () => {
  const timers = fakeTimers();
  const frames = [];
  let nextId = 'other-record-id';
  const manager = PromptSubmissionClient.createManager({
    ...timers, timeoutMs: 1000, attentionMs: 600000,
    createId: () => nextId,
    transport: frame => { frames.push(frame); return true; },
  });
  const other = manager.submit('session-other', 'someone else text', { clientMessageId: 'other-record-id' });
  const admitted = manager.submit('session-original', 'do not overwrite', { clientMessageId: 'original' });
  manager.handleStatus({ clientMessageId: 'other-record-id', status: 'sent' });
  manager.handleStatus({ clientMessageId: 'original', status: 'failed', retryable: false, recoveryAction: 'resend' });
  await Promise.all([other, admitted]);

  const collides = await manager.resend('original');
  assert.deepEqual(collides, { ok: false, status: 'failed', reason: 'duplicate_client_message_id' });
  assert.equal(frames.length, 2, 'no replacement was dispatched');
  assert.equal(manager.records.get('other-record-id').text, 'someone else text',
    'a tracked record is never overwritten by a colliding candidate id');
  assert.equal(manager.records.get('original').text, 'do not overwrite', 'the original keeps its text');

  // The original's own id is refused for the same reason: it must never re-register over itself.
  nextId = 'original';
  const selfCollision = await manager.resend('original');
  assert.deepEqual(selfCollision, { ok: false, status: 'failed', reason: 'duplicate_client_message_id' });
  assert.equal(frames.length, 2);
  assert.equal(manager.records.size, 2);
  manager.dispose();
});

test('a throwing id callback leaves the original intact and does not wedge the gesture', async () => {
  const timers = fakeTimers();
  const frames = [];
  let failing = true;
  const manager = PromptSubmissionClient.createManager({
    ...timers, timeoutMs: 1000, attentionMs: 600000,
    createId: () => { if (failing) throw new Error('id callback failed'); return 'recovered-id'; },
    transport: frame => { frames.push(frame); return true; },
  });
  const admitted = manager.submit('session-throw', 'keep this text', { clientMessageId: 'original' });
  manager.handleStatus({ clientMessageId: 'original', status: 'blocked', retryable: false, recoveryAction: 'resend' });
  await admitted;

  assert.throws(() => manager.resend('original'), /id callback failed/);
  assert.equal(frames.length, 1, 'a failed setup dispatches nothing');
  assert.equal(manager.records.size, 1, 'no half-registered successor');
  assert.equal(manager.records.get('original').text, 'keep this text', 'the original is preserved');

  failing = false;
  const retried = manager.resend('original');
  manager.handleStatus({ clientMessageId: 'recovered-id', status: 'sent' });
  assert.equal(frames.length, 2, 'the fence was released: the next gesture can start');
  assert.equal(frames[1].clientMessageId, 'recovered-id');
  assert.equal((await retried).clientMessageId, 'recovered-id');
  manager.dispose();
});

// ---- folded from prompt-submission-retransmit.test.js (test-file-count ceiling) ----

// Same-id re-transmit of an unconfirmed submit frame.
//
// The frame producer used to send `{type:'submit-prompt', …}` exactly once and then only wait.
// If the middle hop (browser -> hub relay -> box) dropped that one copy, nothing ever re-sent it:
// the 20 s inactivity deadline only published `unconfirmed` ("Still confirming…") and the 600 s cap
// ended it as `needs_attention`. The box already dedupes on `clientMessageId`, so the client
// may safely re-send the IDENTICAL frame, bounded, on three triggers: each silent 20 s, a relay
// retry status, and a socket reconnect.
{

function harness(options = {}) {
  const frames = [];
  const changes = [];
  let id = 0;
  const manager = PromptSubmissionClient.createManager({
    timeoutMs: options.timeoutMs || 1000,
    legacyTimeoutMs: options.legacyTimeoutMs || options.timeoutMs || 1000,
    attentionMs: options.attentionMs || 600000,
    maxRetransmits: options.maxRetransmits,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
    isAckTruthEnabled: () => options.ackTruthEnabled !== false,
    createId: () => `message-${++id}`,
    transport: frame => { frames.push(frame); return options.transportResult ?? true; },
    getSessionType: sessionId => (typeof options.sessionType === 'function'
      ? options.sessionType(sessionId) : (options.sessionType || 'claude')),
    sendMemda: (sessionId, text, sendOptions) => {
      frames.push({ type: 'memda-message', id: sessionId, text, clientMessageId: sendOptions.clientMessageId });
      return true;
    },
    onChange: record => changes.push(record),
  });
  return { manager, frames, changes };
}

function fakeTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimer(callback, delay) {
      const timer = { id: ++nextId, callback, at: now + delay, cleared: false, ref: true,
        unref() { this.ref = false; return this; }, hasRef() { return this.ref; } };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) { timer.cleared = true; timers.delete(timer.id); }
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.values()].filter(timer => !timer.cleared && timer.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.callback();
      }
      now = target;
    },
    all() { return [...timers.values()]; },
  };
}

test('a silent expiry re-sends the identical frame until the budget is spent', async () => {
  const timers = fakeTimers();
  const { manager, frames, changes } = harness({ timeoutMs: 100, ...timers });
  const pending = manager.submit('session-silent', 'deliver me', { source: 'prompts-tab' });
  assert.equal(frames.length, 1);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    timers.advance(100);
    assert.equal(frames.length, attempt + 2, `re-send ${attempt + 1} reached transport`);
    assert.equal(changes.at(-1).status, 'pending', 'a re-send is not a confirmation verdict');
  }
  // Every re-send is byte-identical apart from the two replay markers.
  for (const frame of frames.slice(1)) {
    assert.deepEqual(frame, { ...frames[0], dup: true, retransmitReason: 'silence' });
  }
  for (const frame of frames) {
    assert.equal(frame.clientMessageId, 'message-1');
    assert.equal(frame.data, 'deliver me');
    assert.equal(frame.source, 'prompts-tab');
    assert.equal(frame.type, 'submit-prompt');
  }

  // The fourth expiry has no budget left and publishes `unconfirmed` exactly as it used to.
  timers.advance(100);
  assert.equal(frames.length, 4, 'no fourth re-send');
  assert.equal(changes.at(-1).status, 'unconfirmed');
  assert.equal(changes.at(-1).reason, 'no_signal');

  manager.handleStatus({ clientMessageId: 'message-1', status: 'sent', signal: 'durable_row' });
  assert.equal((await pending).status, 'sent');
});

test('maxRetransmits 0 keeps the legacy first-expiry behaviour', async () => {
  const timers = fakeTimers();
  const { manager, frames, changes } = harness({ timeoutMs: 100, maxRetransmits: 0, ...timers });
  manager.submit('session-no-budget', 'preserve me', { source: 'review' });
  timers.advance(120);
  assert.equal(frames.length, 1);
  assert.equal(changes.at(-1).status, 'unconfirmed');
  manager.dismiss('message-1');
});

test('a relay retry status re-sends instead of settling the record', async () => {
  const timers = fakeTimers();
  const { manager, frames, changes } = harness({ timeoutMs: 1000, ...timers });
  const pending = manager.submit('session-relay', 'relay prompt', { source: 'prompts-tab' });
  let settled = false;
  pending.then(() => { settled = true; });

  const handled = manager.handleStatus({
    clientMessageId: 'message-1', status: 'needs_attention', signal: 'relay',
    recoveryAction: 'retry', reason: 'relay_link_closed',
  });

  assert.equal(handled, true);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1], { ...frames[0], dup: true, retransmitReason: 'relay:relay_link_closed' });
  assert.equal(changes.at(-1).status, 'pending');
  assert.equal(changes.at(-1).message, 'Sending again...');
  await Promise.resolve();
  assert.equal(settled, false, 'the submission promise stays unresolved');
  assert.ok(!manager.records.get('message-1').settled, 'the record is still live');
  manager.dismiss('message-1');
});

test('once the budget is spent a relay retry status settles terminally', async () => {
  const timers = fakeTimers();
  const { manager, frames, changes } = harness({ timeoutMs: 100, ...timers });
  const pending = manager.submit('session-relay-spent', 'relay prompt', { source: 'prompts-tab' });
  timers.advance(100);
  timers.advance(100);
  timers.advance(100);
  assert.equal(frames.length, 4, 'the whole re-send budget was used on silence');

  manager.handleStatus({
    clientMessageId: 'message-1', status: 'needs_attention', signal: 'relay',
    recoveryAction: 'retry', reason: 'relay_link_closed',
  });

  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.recoveryAction, 'retry');
  assert.equal(result.reason, 'relay_link_closed');
  assert.equal(frames.length, 4, 'a spent budget mints no fifth send');
  assert.equal(changes.at(-1).status, 'needs_attention');
});

test('retransmitUnsettled re-sends every unsettled non-memda record once', async () => {
  const timers = fakeTimers();
  const { manager, frames } = harness({
    timeoutMs: 100000,
    ...timers,
    sessionType: sessionId => (sessionId === 'memda-1' ? 'memda' : 'claude'),
  });
  const first = manager.submit('session-a', 'A', { source: 'prompts-tab' });
  const second = manager.submit('session-b', 'B', { source: 'prompts-tab' });
  manager.submit('memda-1', 'W', { source: 'prompts-tab' });
  manager.handleStatus({ clientMessageId: 'message-2', status: 'sent', signal: 'durable_row' });
  assert.equal((await second).status, 'sent');

  const before = frames.length;
  const count = manager.retransmitUnsettled('reconnect');
  assert.equal(count, 1, 'only the one unsettled non-memda record was re-sent');
  assert.equal(frames.length, before + 1);
  assert.deepEqual(frames.at(-1), {
    type: 'submit-prompt', id: 'session-a', clientMessageId: 'message-1', data: 'A',
    attachments: [], source: 'prompts-tab', dup: true, retransmitReason: 'reconnect',
  });
  assert.equal(manager.records.get('message-3').retransmits, undefined, 'the memda record is untouched');
  assert.equal(manager.records.get('message-3').frame, undefined);

  // A second flush re-sends the still-unsettled record again, up to the same budget.
  assert.equal(manager.retransmitUnsettled(), 1, 'the default reason is reconnect');
  assert.equal(manager.retransmitUnsettled('reconnect'), 1);
  assert.equal(manager.retransmitUnsettled('reconnect'), 0, 'the budget (3) is spent');

  manager.dismiss('message-1');
  manager.dismiss('message-3');
  assert.equal(first instanceof Promise, true);
});

test('the 600 s attention cap fires at 600 s from submit whatever the re-sends did', async () => {
  const delays = [];
  const timers = fakeTimers();
  const wrapped = {
    ...timers,
    setTimer: (callback, delay) => { delays.push(delay); return timers.setTimer(callback, delay); },
  };
  const { manager, frames } = harness({ timeoutMs: 20000, attentionMs: 600000, ...wrapped });
  const pending = manager.submit('session-cap', 'cap', { source: 'prompts-tab' });

  timers.advance(599999);
  assert.equal(frames.length, 4, 'three silent expiries re-sent inside the window');
  assert.equal(delays.filter(delay => delay === 600000).length, 1, 'the cap was armed exactly once');

  timers.advance(1);
  const result = await pending;
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.reason, 'confirmation_window_expired');
  assert.equal(result.retryable, true);
});

test('resend mints a new id and retry repeats the same id, untouched by re-transmit', async () => {
  const timers = fakeTimers();
  const { manager, frames } = harness({ timeoutMs: 100000, ...timers });
  const first = manager.submit('session-gesture', 'gesture', { source: 'prompts-tab' });
  manager.handleStatus({
    clientMessageId: 'message-1', status: 'needs_attention', reason: 'root_job_unresolved',
    retryable: true, recoveryAction: 'resend',
  });
  await first;

  const before = frames.length;
  // resend() returns the successor's own (still pending) promise; the gesture itself is enough.
  manager.resend('message-1');
  assert.equal(frames.length, before + 1);
  assert.equal(frames[before].clientMessageId, 'message-2', 'resend mints a fresh identity');
  assert.equal(frames[before].dup, undefined, 'a gesture replacement is not a replay');

  manager.handleStatus({
    clientMessageId: 'message-2', status: 'needs_attention', reason: 'root_job_unresolved',
    retryable: true, recoveryAction: 'retry',
  });
  const retryFrom = frames.length;
  const retried = manager.retry('message-2');
  assert.equal(frames[retryFrom].clientMessageId, 'message-2', 'retry repeats the same admitted id');
  assert.equal(frames[retryFrom].dup, undefined);
  manager.handleStatus({ clientMessageId: 'message-2', status: 'sent', signal: 'durable_row' });
  await retried;
  manager.dismiss('message-1');
  manager.dismiss('message-2');
});

test('liveClientMessageIds reports only the records that are not settled', async () => {
  const timers = fakeTimers();
  const { manager } = harness({ timeoutMs: 100000, ...timers });
  const first = manager.submit('session-a', 'A', { source: 'prompts-tab' });
  manager.submit('session-b', 'B', { source: 'prompts-tab' });
  assert.deepEqual(manager.liveClientMessageIds().sort(), ['message-1', 'message-2']);

  manager.handleStatus({ clientMessageId: 'message-1', status: 'sent', signal: 'durable_row' });
  await first;
  assert.deepEqual(manager.liveClientMessageIds(), ['message-2']);

  manager.dismiss('message-2');
  assert.deepEqual(manager.liveClientMessageIds(), []);
});

// Meta-test: a frame dropped k times for k <= 3 is still delivered, every transport call
// carries the same clientMessageId, and the total number of transport calls never exceeds 4.
test('a frame dropped k <= 3 times is delivered with a constant clientMessageId', async () => {
  for (let k = 0; k <= 3; k += 1) {
    const timers = fakeTimers();
    const frames = [];
    let drops = k;
    let delivered = false;
    const manager = PromptSubmissionClient.createManager({
      timeoutMs: 100,
      attentionMs: 600000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      isAckTruthEnabled: () => true,
      createId: () => 'message-1',
      getSessionType: () => 'claude',
      transport: frame => {
        frames.push(frame);
        if (drops > 0) { drops -= 1; return true; }
        delivered = true;
        return true;
      },
      onChange: () => {},
    });
    manager.submit('session-drop', 'dropped k times', { source: 'prompts-tab' });
    for (let attempt = 0; attempt < k; attempt += 1) timers.advance(100);

    assert.equal(frames.length, k + 1, `k=${k}: every drop consumed one re-send`);
    assert.equal(delivered, true, `k=${k}: the frame is delivered inside the budget`);
    assert.ok(frames.length <= 4, `k=${k}: at most 4 transport calls in total`);
    for (const frame of frames) assert.equal(frame.clientMessageId, 'message-1');
    manager.dismiss('message-1');
  }
});
}
