'use strict';
// unit tests for public/js/prompt-outbox-confirm.js — the confirm loop that reads the
// OWNING machine's submission row instead of waiting for a relay ack frame.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PromptOutbox = require('../public/js/prompt-outbox');
const Confirm = require('../public/js/prompt-outbox-confirm');
const RelayStore = require('../lib/remote-relay-store');
const Contract = require('../lib/prompt-submission-contract');

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
    values,
  };
}

function seqRandom(values) {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One outbox + one confirm controller sharing one storage, with a controllable clock and
// call spies. The spies wrap the PUBLIC outbox API (append/list/retry/dismiss) — the module
// is still driven only through that API.
function createEnv(options = {}) {
  let currentNow = options.now == null ? 1_000_000 : Number(options.now);
  let outboxId = 0;
  let newId = 0;
  const storage = options.storage || memoryStorage();
  const calls = options.calls || { retry: [], dismiss: [], append: [], drain: [], events: [] };
  const outbox = PromptOutbox.createPromptOutbox({
    storage,
    now: () => currentNow,
    createId: () => `cmid-${++outboxId}`,
    random: options.outboxRandom || (() => 0.5),
    setTimer: () => 0,
    clearTimer: () => {},
  });
  const realRetry = outbox.retry.bind(outbox);
  const realDismiss = outbox.dismiss.bind(outbox);
  const realAppend = outbox.append.bind(outbox);
  outbox.retry = (sid, cmid) => {
    calls.retry.push([sid, cmid]);
    calls.events.push({ type: 'retry', sid, cmid });
    return realRetry(sid, cmid);
  };
  outbox.dismiss = (sid, cmid) => {
    calls.dismiss.push([sid, cmid]);
    calls.events.push({ type: 'dismiss', sid, cmid });
    return realDismiss(sid, cmid);
  };
  outbox.append = (sid, text, attachments, appendOptions) => {
    calls.append.push([sid, text, appendOptions && appendOptions.clientMessageId]);
    calls.events.push({ type: 'append', sid, cmid: appendOptions && appendOptions.clientMessageId });
    return realAppend(sid, text, attachments, appendOptions);
  };
  const confirm = Confirm.createPromptOutboxConfirm({
    outbox,
    storage,
    now: () => currentNow,
    random: options.random || (() => 0.5),
    setTimer: options.setTimer || (() => 0),
    clearTimer: options.clearTimer || (() => {}),
    locks: options.locks,
    fetchJson: options.fetchJson,
    isMemdaSession: options.isMemdaSession,
    drain: sid => {
      calls.drain.push(sid);
      calls.events.push({ type: 'drain', sid });
      return options.drain ? options.drain(sid) : Promise.resolve([]);
    },
    createId: () => (options.newIds ? options.newIds.shift() : `new-${++newId}`),
  });
  return {
    outbox, confirm, storage, calls,
    now: () => currentNow,
    setNow: value => { currentNow = Number(value); },
    advance: ms => { currentNow += Number(ms); },
  };
}

// Put one row into the outbox's own `unconfirmed` / `ack_deadline` state through the public
// API: append -> inflight -> let the 8 s ack deadline expire.
function seedUnconfirmed(env, sessionId, clientMessageId, extra = {}) {
  const appended = env.outbox.append(sessionId, extra.text || 'hello', extra.attachments || [], { clientMessageId });
  assert.ok(appended, 'row appended');
  // The seed append is fixture setup, not a module-initiated send: drop it from the spies so
  // `calls.append`/`calls.events` count only calls the confirm module made.
  env.calls.append.length = 0;
  env.calls.events.length = 0;
  env.outbox.markInflight(sessionId, clientMessageId);
  env.advance(9000);
  env.outbox.expireAckDeadlines(sessionId);
  const row = env.outbox.list(sessionId).find(entry => entry.clientMessageId === clientMessageId);
  assert.equal(row.state, 'unconfirmed');
  assert.equal(row.stateReason, 'ack_deadline');
  return row;
}

function ownerAnswer(clientMessageId, status, extra = {}) {
  return { status: 200, payload: { ok: true, submissions: [{ message_id: clientMessageId, status, ...extra }] } };
}
function absentAnswer() { return { status: 200, payload: { ok: true, submissions: [] } }; }
function unreachableAnswer(code = 'machine_unreachable', machineName = 'box-a') {
  return { status: 503, payload: { ok: false, code, machineName } };
}

test('classifyAnswer covers every branch', () => {
  const row = { clientMessageId: 'cmid-1', createdAt: 1_000_000 };
  const at = 1_500_000; // 500 s after createdAt, below the 600 s needs_attention threshold
  const find = answer => Confirm.classifyAnswer(row, answer, at);

  // HTTP not 200 / payload.ok !== true / fetch error -> cannot_check, nothing sent.
  assert.equal(find({ status: 0, payload: null, error: 'boom' }).kind, 'cannot_check');
  assert.equal(find({ status: 0, payload: null, error: 'boom' }).code, 'network');
  assert.equal(find({ status: 500, payload: { ok: false } }).kind, 'cannot_check');
  assert.equal(find({ status: 200, payload: null }).kind, 'cannot_check');
  const restarting = find({ status: 503, payload: { ok: false, code: 'machine_restarting', machineName: 'box-a' } });
  assert.equal(restarting.kind, 'cannot_check');
  assert.equal(restarting.code, 'machine_restarting');
  assert.equal(restarting.machineName, 'box-a');

  // Every DELIVERED_STATUSES value -> delivered.
  for (const status of Confirm.DELIVERED_STATUSES) {
    assert.equal(find(ownerAnswer('cmid-1', status)).kind, 'delivered', status);
  }
  // OWNER_FAILED_STATUSES -> owner_failed.
  for (const status of Confirm.OWNER_FAILED_STATUSES) {
    assert.equal(find(ownerAnswer('cmid-1', status)).kind, 'owner_failed', status);
  }
  // needs_attention: younger than the threshold -> delivering, at/after -> owner_failed.
  assert.equal(find(ownerAnswer('cmid-1', 'needs_attention')).kind, 'delivering');
  assert.equal(Confirm.classifyAnswer(row, ownerAnswer('cmid-1', 'needs_attention'), 1_600_000).kind, 'owner_failed');
  // Any other row status -> delivering.
  assert.equal(find(ownerAnswer('cmid-1', 'received')).kind, 'delivering');
  assert.equal(find(ownerAnswer('cmid-1', 'typed_to_pty')).kind, 'delivering');
  // No row for this id -> absent.
  assert.equal(find(absentAnswer()).kind, 'absent');
  assert.equal(find(ownerAnswer('some-other-id', 'accepted_by_terminal')).kind, 'absent');
});

test('a delivered owner row dismisses the unconfirmed outbox row', async () => {
  const env = createEnv({ fetchJson: async () => ownerAnswer('cmid-1', 'accepted_by_terminal') });
  seedUnconfirmed(env, 'sess-a', 'cmid-1', { text: 'do the thing' });
  const results = await env.confirm.checkSession('sess-a');
  assert.deepEqual(results, [{ clientMessageId: 'cmid-1', kind: 'delivered' }]);
  assert.equal(env.outbox.list('sess-a').length, 0, 'the row is dismissed');
  assert.deepEqual(env.calls.dismiss, [['sess-a', 'cmid-1']]);
  assert.equal(env.confirm.stateFor('sess-a', 'cmid-1').status, 'delivered');
});

test('two absences after the grace window retry once, same id, persisted across a reload', async () => {
  const env = createEnv({ fetchJson: async () => absentAnswer() });
  const row = seedUnconfirmed(env, 'sess-c', 'cmid-1', { text: 'ping' });

  await env.confirm.checkSession('sess-c');
  assert.equal(env.calls.retry.length, 0, 'the first absence is inside the grace window');

  env.setNow(row.createdAt + 16_000);
  await env.confirm.checkSession('sess-c');
  assert.deepEqual(env.calls.retry, [['sess-c', 'cmid-1']], 'exactly one automatic resend, same id');
  assert.equal(env.confirm.stateFor('sess-c', 'cmid-1').autoResends, 1);

  // The resend bounces back to unconfirmed (the outbox owns that transition); a NEW controller
  // on the SAME storage must not grant a second automatic resend.
  env.outbox.markUnconfirmed('sess-c', 'cmid-1', 'ack_deadline');
  env.advance(20_000);
  const reloaded = createEnv({ storage: env.storage, now: env.now(), fetchJson: async () => absentAnswer() });
  await reloaded.confirm.checkSession('sess-c');
  assert.equal(env.calls.retry.length, 1, 'a reload never grants a second automatic resend');
  assert.equal(reloaded.confirm.stateFor('sess-c', 'cmid-1').status, 'absent_final');
});

test('a 503 machine_unreachable sends nothing and lineFor names the machine', async () => {
  const env = createEnv({ fetchJson: async () => unreachableAnswer('machine_unreachable', 'box-a') });
  seedUnconfirmed(env, 'sess-d', 'cmid-1');
  env.advance(60_000);
  await env.confirm.checkSession('sess-d');
  await env.confirm.checkSession('sess-d');
  assert.equal(env.calls.retry.length, 0);
  assert.equal(env.calls.dismiss.length, 0);
  assert.equal(env.calls.append.length, 0);
  const line = env.confirm.lineFor(env.outbox.list('sess-d')[0]);
  assert.match(line.text, /can't reach box-a/);
  assert.equal(line.action, null);
  assert.equal(env.confirm.stateFor('sess-d', 'cmid-1').code, 'machine_unreachable');
});

test('owner_failed then sendAgain appends a new id and dismisses the old one', async () => {
  const env = createEnv({ fetchJson: async () => ownerAnswer('cmid-1', 'failed') });
  seedUnconfirmed(env, 'sess-e', 'cmid-1', { text: 'retry me' });
  await env.confirm.checkSession('sess-e');
  assert.equal(env.confirm.stateFor('sess-e', 'cmid-1').status, 'owner_failed');

  const before = env.outbox.list('sess-e');
  assert.equal(env.confirm.lineFor(before[0]).action, 'send_again');

  const ok = await env.confirm.sendAgain('sess-e', 'cmid-1');
  assert.equal(ok, true);
  assert.deepEqual(env.calls.dismiss, [['sess-e', 'cmid-1']]);
  const after = env.outbox.list('sess-e');
  assert.equal(after.length, 1);
  assert.match(after[0].clientMessageId, /^new-/);
  assert.notEqual(after[0].clientMessageId, 'cmid-1');
  assert.equal(after[0].text, 'retry me');
  assert.equal(after[0].state, 'pending');
});

test('sendAgain is refused for rows with no owner_failed/absent_final verdict', async () => {
  const env = createEnv({ fetchJson: async () => ownerAnswer('cmid-1', 'received') });
  seedUnconfirmed(env, 'sess-r', 'cmid-1');
  await env.confirm.checkSession('sess-r');
  assert.equal(await env.confirm.sendAgain('sess-r', 'cmid-1'), false);
  assert.equal(env.calls.append.length, 0);
  assert.equal(await env.confirm.sendAgain('sess-r', 'missing'), false);
});

test('watch keeps every scheduled delay inside [base*(1-j), cap*(1+j)]', async () => {
  const delays = [];
  let pendingFn = null;
  const env = createEnv({
    setTimer: (fn, ms) => { delays.push(ms); pendingFn = fn; return delays.length; },
    clearTimer: () => { pendingFn = null; },
    random: seqRandom([0, 1, 0, 1, 0, 1]),
    fetchJson: async () => ownerAnswer('cmid-1', 'received'),
  });
  seedUnconfirmed(env, 'sess-f', 'cmid-1');
  env.confirm.watch('sess-f');
  assert.equal(delays.length, 1, 'watch arms exactly one timer');
  let guard = 0;
  while (delays.length < 6 && pendingFn && guard < 20) {
    const fn = pendingFn;
    pendingFn = null;
    // eslint-disable-next-line no-await-in-loop
    await fn();
    guard += 1;
  }
  assert.ok(delays.length >= 4, `collected ${delays.length} delays`);
  const lo = 2000 * (1 - 0.3);
  const hi = 30000 * (1 + 0.3);
  for (const delay of delays) {
    assert.ok(delay >= lo - 0.5 && delay <= hi + 0.5, `delay ${delay} outside [${lo}, ${hi}]`);
  }
});

test('DELIVERED_STATUSES is in parity with lib/remote-relay-store SUBMISSION_SENT_STATUSES', () => {
  assert.ok(Array.isArray(RelayStore.SUBMISSION_SENT_STATUSES), 'SUBMISSION_SENT_STATUSES is exported');
  assert.deepEqual(Array.from(RelayStore.SUBMISSION_SENT_STATUSES), Array.from(Confirm.DELIVERED_STATUSES));
});

test('no lineFor text ever contains "Will send"', async () => {
  const cases = [
    { answer: () => ownerAnswer('cmid-1', 'received'), runs: 1 },          // delivering
    { answer: () => unreachableAnswer('machine_restarting'), runs: 2 },    // cannot_check / restarting
    { answer: () => unreachableAnswer('machine_unreachable'), runs: 2 },   // cannot_check / other
    { answer: () => absentAnswer(), runs: 2, advance: 60_000 },            // resent then absent_final
    { answer: () => ownerAnswer('cmid-1', 'failed'), runs: 1 },            // owner_failed
  ];
  for (const [index, entry] of cases.entries()) {
    const sessionId = `sess-h-${index}`;
    const env = createEnv({ fetchJson: async () => entry.answer() });
    seedUnconfirmed(env, sessionId, 'cmid-1');
    if (entry.advance) env.advance(entry.advance);
    for (let i = 0; i < (entry.runs || 1); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await env.confirm.checkSession(sessionId);
    }
    for (const row of env.outbox.list(sessionId)) {
      const line = env.confirm.lineFor(row);
      assert.ok(line.text.length > 0, 'an owned unconfirmed row always has text');
      assert.ok(!/Will send/.test(line.text), `"Will send" leaked into: ${line.text}`);
    }
  }
});

test('a private_continuity_changed row is never checked or sent', async () => {
  const storage = memoryStorage();
  const now = () => 1_000_000;
  const writer = PromptOutbox.createPromptOutbox({ storage, now, createId: () => 'cmid-1',
    privateContinuityKey: 'a'.repeat(64), setTimer: () => 0, clearTimer: () => {} });
  writer.append('sess-p', 'x', [], { clientMessageId: 'cmid-1' });
  const reader = PromptOutbox.createPromptOutbox({ storage, now, privateContinuityKey: 'b'.repeat(64),
    setTimer: () => 0, clearTimer: () => {} });
  let called = 0;
  const confirm = Confirm.createPromptOutboxConfirm({ outbox: reader, storage, now,
    fetchJson: async () => { called += 1; return absentAnswer(); } });
  const row = reader.list('sess-p')[0];
  assert.equal(row.state, 'unconfirmed');
  assert.equal(row.stateReason, 'private_continuity_changed');
  assert.deepEqual(await confirm.checkSession('sess-p'), []);
  assert.equal(called, 0, 'no request for a projection-only row');
  assert.equal(confirm.lineFor(row).text, '');
});

test('checkSession builds the owner submissions request with since_ms from the oldest row', async () => {
  const urls = [];
  const env = createEnv({ fetchJson: async url => { urls.push(url); return absentAnswer(); } });
  const row = seedUnconfirmed(env, 'sess u', 'cmid-1');
  await env.confirm.checkSession('sess u');
  assert.equal(urls.length, 1);
  assert.equal(urls[0], `/api/remote/submissions?session_id=sess%20u&since_ms=${row.createdAt - 120000}&limit=200`);
});

test('checkSession is single-flight per session', async () => {
  let calls = 0;
  let release = null;
  const gate = new Promise(resolve => { release = resolve; });
  const env = createEnv({ fetchJson: async () => { calls += 1; await gate; return absentAnswer(); } });
  seedUnconfirmed(env, 'sess-s', 'cmid-1');
  const first = env.confirm.checkSession('sess-s');
  const second = env.confirm.checkSession('sess-s');
  assert.equal(first, second, 'the same in-flight promise is returned');
  release();
  await first;
  assert.equal(calls, 1);
});

test('meta: 200 random interleavings of answers and reloads never resend a row twice', async () => {
  const rand = mulberry32(0x5eed);
  const pick = n => Math.floor(rand() * n);
  for (let iter = 0; iter < 200; iter += 1) {
    const sessionId = `meta-${iter}`;
    const cmid = 'row-1';
    const sharedCalls = { retry: [], dismiss: [], append: [], drain: [], events: [] };
    let answer = absentAnswer;
    let env = createEnv({ storage: memoryStorage(), now: 1_000_000, calls: sharedCalls, fetchJson: async () => answer() });
    env.outbox.append(sessionId, 'x', [], { clientMessageId: cmid });
    env.outbox.markInflight(sessionId, cmid);
    env.setNow(1_009_000);
    env.outbox.expireAckDeadlines(sessionId);

    for (let step = 0; step < 10; step += 1) {
      const roll = pick(5);
      answer = () => {
        if (roll === 0) return ownerAnswer(cmid, 'accepted_by_terminal');
        if (roll === 1) return absentAnswer();
        if (roll === 2) return unreachableAnswer();
        if (roll === 3) return ownerAnswer(cmid, 'needs_attention');
        return ownerAnswer(cmid, 'failed');
      };
      env.advance(20_000); // keep the cross-tab lease stale and the absence grace satisfied
      if (rand() < 0.25) {
        // reload: a brand-new controller on the same storage
        env = createEnv({ storage: env.storage, now: env.now(), calls: sharedCalls, fetchJson: async () => answer() });
      }
      // eslint-disable-next-line no-await-in-loop
      await env.confirm.checkSession(sessionId);
      const row = env.outbox.list(sessionId).find(entry => entry.clientMessageId === cmid);
      if (row && rand() < 0.5) env.outbox.markUnconfirmed(sessionId, cmid, 'ack_deadline');
    }

    const rowRetries = sharedCalls.events.filter(event => event.type === 'retry' && event.cmid === cmid);
    assert.ok(rowRetries.length <= 1, `iteration ${iter}: retried ${rowRetries.length} times`);
    const firstDismiss = sharedCalls.events.findIndex(event => event.type === 'dismiss' && event.cmid === cmid);
    if (firstDismiss >= 0) {
      const retryAfterDismiss = sharedCalls.events
        .slice(firstDismiss)
        .some(event => event.type === 'retry' && event.cmid === cmid);
      assert.equal(retryAfterDismiss, false, `iteration ${iter}: resent after delivered`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// settleDelivered — the ONE settle path shared by the push frame, the remote-submission-status frame
// and the poll.
// ---------------------------------------------------------------------------------------------

test('isDeliveredEvidence accepts the four sent signals and the four delivered statuses', () => {
  assert.deepEqual(Array.from(Confirm.SETTLE_SIGNALS).sort(), ['agent_queue', 'busy_status', 'durable_row', 'marker']);
  for (const signal of Confirm.SETTLE_SIGNALS) {
    assert.equal(Confirm.isDeliveredEvidence({ status: 'sent', signal }), true, signal);
  }
  assert.equal(Confirm.isDeliveredEvidence({ status: 'sent', signal: 'launch_argv' }), false, 'a non-sent signal never settles');
  for (const status of ['accepted', 'needs_attention', 'blocked', 'failed', '']) {
    assert.equal(Confirm.isDeliveredEvidence({ status }), false, status);
  }
  assert.equal(Confirm.isDeliveredEvidence(null), false);
  for (const status of Confirm.DELIVERED_STATUSES) {
    assert.equal(Confirm.isDeliveredEvidence({ status }), true, status);
  }
});

test('SETTLE_SIGNALS parity: it is exactly the set of signals whose public status is sent', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib/prompt-submission-contract.js'), 'utf8');
  const start = source.indexOf('const TERMINAL_STATUS_MAP = Object.freeze({');
  const end = source.indexOf('const SUBMISSION_SOURCES');
  assert.ok(start >= 0 && end > start, 'TERMINAL_STATUS_MAP boundary must remain identifiable');
  const body = source.slice(start, end);
  const keys = [...body.matchAll(/^\s{2}([a-z_][a-z0-9_]*):\s*Object\.freeze\(/gm)].map(match => match[1]);
  assert.ok(keys.length >= 4, `found ${keys.length} status keys`);
  const sentSignals = keys
    .map(key => Contract.publicSubmissionStatus(key))
    .filter(projected => projected.status === 'sent')
    .map(projected => projected.signal)
    .sort();
  assert.deepEqual(sentSignals, Array.from(Confirm.SETTLE_SIGNALS).sort(),
    'a new sent signal in lib/prompt-submission-contract.js must be added to SETTLE_SIGNALS');
});

test('a push {status:sent, signal:agent_queue} dismisses a terminal inflight row', () => {
  const env = createEnv();
  env.outbox.append('sess-t', 'do the thing', [], { clientMessageId: 'cmid-1' });
  env.outbox.markInflight('sess-t', 'cmid-1');
  assert.equal(env.confirm.settleDelivered('sess-t', 'cmid-1', { status: 'sent', signal: 'agent_queue' }), true);
  assert.equal(env.outbox.list('sess-t').length, 0, 'the row is dismissed');
  assert.equal(env.confirm.stateFor('sess-t', 'cmid-1').status, 'delivered');
  assert.equal(env.confirm.stateFor('sess-t', 'cmid-1').code, 'agent_queue');
});

test('an unconfirmed/ack_deadline row settles on marker and on busy_status', () => {
  for (const signal of ['marker', 'busy_status']) {
    const sessionId = `sess-${signal}`;
    const env = createEnv();
    seedUnconfirmed(env, sessionId, 'cmid-1');
    assert.equal(env.confirm.settleDelivered(sessionId, 'cmid-1', { status: 'sent', signal }), true, signal);
    assert.equal(env.outbox.list(sessionId).length, 0, `${signal}: the row is dismissed`);
    assert.equal(env.confirm.stateFor(sessionId, 'cmid-1').status, 'delivered');
    assert.equal(env.confirm.stateFor(sessionId, 'cmid-1').code, signal);
  }
});

test('a Memda session is never settled, even on agent_queue', () => {
  const env = createEnv({ isMemdaSession: sessionId => sessionId === 'sess-memda' });
  seedUnconfirmed(env, 'sess-memda', 'cmid-1');
  assert.equal(env.confirm.settleDelivered('sess-memda', 'cmid-1', { status: 'sent', signal: 'agent_queue' }), false);
  assert.equal(env.outbox.list('sess-memda').length, 1, 'the row waits for the durable_row ack rule');
  assert.equal(env.confirm.stateFor('sess-memda', 'cmid-1'), null, 'no delivered state written');
  // the per-call opt overrides the factory default.
  assert.equal(env.confirm.settleDelivered('sess-memda', 'cmid-1', { status: 'sent', signal: 'agent_queue' }, { isMemda: () => false }), true);
});

test('settleDelivered refuses non-delivered evidence, a missing row, and a failed row; is idempotent', () => {
  const env = createEnv();
  env.outbox.append('sess-r', 'text', [], { clientMessageId: 'cmid-1' });
  assert.equal(env.confirm.settleDelivered('sess-r', 'cmid-1', { status: 'needs_attention' }), false, 'non-delivered evidence');
  assert.equal(env.confirm.settleDelivered('sess-r', 'missing', { status: 'sent', signal: 'marker' }), false, 'no matching row');
  assert.equal(env.confirm.settleDelivered('', 'cmid-1', { status: 'sent', signal: 'marker' }), false, 'no session');
  // a failed row is the owner's, never settled
  env.outbox.fail('sess-r', 'cmid-1', 'submission_failed', false);
  assert.equal(env.outbox.list('sess-r')[0].state, 'failed');
  assert.equal(env.confirm.settleDelivered('sess-r', 'cmid-1', { status: 'sent', signal: 'marker' }), false, 'a failed row is left to the owner');
  assert.equal(env.outbox.list('sess-r').length, 1);
  // idempotent: repeated delivery evidence never double-sends and never throws
  env.outbox.markUnconfirmed('sess-r', 'cmid-1', 'ack_deadline');
  assert.equal(env.confirm.settleDelivered('sess-r', 'cmid-1', { status: 'sent', signal: 'marker' }), true);
  assert.equal(env.outbox.list('sess-r').length, 0, 'dismissed once');
  assert.equal(env.confirm.stateFor('sess-r', 'cmid-1').status, 'delivered');
  // With the row already gone, a repeat finds no matching row and is a harmless no-op — the delivered
  // state is untouched and nothing is resent.
  assert.equal(env.confirm.settleDelivered('sess-r', 'cmid-1', { status: 'sent', signal: 'marker' }), false);
  assert.equal(env.confirm.stateFor('sess-r', 'cmid-1').status, 'delivered');
  assert.equal(env.calls.retry.length, 0);
});

test('handleRemoteSubmissionStatus settles on a delivered status and ignores needs_attention', () => {
  const env = createEnv();
  seedUnconfirmed(env, 'sess-ws', 'cmid-1');
  assert.equal(env.confirm.handleRemoteSubmissionStatus({ type: 'remote-submission-status', sessionId: 'sess-ws', messageId: 'cmid-1', status: 'queued_by_agent' }), true);
  assert.equal(env.outbox.list('sess-ws').length, 0, 'dismissed by the fan-out frame');
  assert.equal(env.confirm.stateFor('sess-ws', 'cmid-1').code, 'queued_by_agent');

  const other = createEnv();
  seedUnconfirmed(other, 'sess-ws2', 'cmid-1');
  assert.equal(other.confirm.handleRemoteSubmissionStatus({ type: 'remote-submission-status', sessionId: 'sess-ws2', messageId: 'cmid-1', status: 'needs_attention' }), false);
  assert.equal(other.outbox.list('sess-ws2').length, 1, 'needs_attention changes nothing');
  assert.equal(other.confirm.handleRemoteSubmissionStatus(null), false);
  assert.equal(other.confirm.handleRemoteSubmissionStatus({ sessionId: 'sess-ws2' }), false);
});

test('the poll routes a delivered verdict through settleDelivered (state + dismiss once)', async () => {
  const env = createEnv({ fetchJson: async () => ownerAnswer('cmid-1', 'accepted_by_terminal') });
  seedUnconfirmed(env, 'sess-poll', 'cmid-1');
  await env.confirm.checkSession('sess-poll');
  assert.equal(env.confirm.stateFor('sess-poll', 'cmid-1').status, 'delivered');
  assert.equal(env.confirm.stateFor('sess-poll', 'cmid-1').code, 'accepted_by_terminal');
  assert.equal(env.outbox.list('sess-poll').length, 0);
  assert.equal(env.calls.dismiss.length, 1, 'exactly one dismiss');
});

test('defaultFetchJson resolves the cannot_check timeout shape on a hung fetch', async () => {
  assert.equal(Confirm.CONFIRM_FETCH_TIMEOUT_MS, 35000);
  assert.ok(Confirm.CONFIRM_FETCH_TIMEOUT_MS > 30000, 'above the server forward ceiling (FORWARD_BUDGET.ceilingMs)');
  const timers = [];
  let fire = null;
  let aborted = false;
  class FakeAbortController { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; aborted = true; } }
  const pending = Confirm.defaultFetchJson('/api/remote/submissions?session_id=x', {
    fetch: () => new Promise(() => {}),
    timeoutMs: 35000,
    setTimer: (fn, ms) => { timers.push(ms); fire = fn; return timers.length; },
    clearTimer: () => {},
    AbortController: FakeAbortController,
  });
  assert.deepEqual(timers, [35000], 'the deadline is CONFIRM_FETCH_TIMEOUT_MS');
  fire();
  assert.deepEqual(await pending, { status: 0, payload: null, error: 'timeout' });
  assert.equal(aborted, true, 'the hung request is aborted');
});

test('a timed-out check is cannot_check, sends nothing, and re-arms the loop', async () => {
  const delays = [];
  let pendingFn = null;
  const env = createEnv({
    setTimer: (fn, ms) => { delays.push(ms); pendingFn = fn; return delays.length; },
    clearTimer: () => { pendingFn = null; },
    fetchJson: async () => ({ status: 0, payload: null, error: 'timeout' }),
  });
  seedUnconfirmed(env, 'sess-timeout', 'cmid-1');
  env.confirm.watch('sess-timeout');
  assert.equal(delays.length, 1, 'watch arms exactly one timer');
  const fn = pendingFn;
  pendingFn = null;
  await fn();
  assert.equal(env.confirm.stateFor('sess-timeout', 'cmid-1').status, 'cannot_check');
  assert.equal(env.calls.retry.length, 0, 'a timeout never resends');
  assert.equal(env.calls.dismiss.length, 0);
  assert.ok(delays.length >= 2, 'the loop re-armed after the timeout');
  for (const delay of delays) {
    assert.ok(delay >= 2000 * 0.7 - 0.5 && delay <= 30000 * 1.3 + 0.5, `delay ${delay} outside the jitter bounds`);
  }
});

// ---------------------------------------------------------------------------------------------
// The queued-prompt row's card text and its button, driven through the composer's real DOM handlers.
//
// public/js/terminal/conv-composer.js renders the confirm loop's own sentence (this module's `lineFor`)
// for an `unconfirmed` row instead of the outbox's "Will send…" wait copy, and swaps Cancel for Dismiss
// (which never restores the text), plus Send again when the confirm loop says `send_again`. The
// DOM/global harness is the conv-composer test's own shim (tests/conv-composer.test/parts) — it installs
// the same globals the classic script reads and drives the composer through its REAL DOM handlers.
// ---------------------------------------------------------------------------------------------
const S = require('./conv-composer.test/state');
const harness = require('./conv-composer.test/parts/01-matches-selector');

S.ROOT = path.join(__dirname, '..');
S.capsById = new Map();
S.toasts = [];
S.submittedPrompts = [];
S.documentShim = null;
S.convComposer = require('../public/js/terminal/conv-composer.js');
S.AgentUIPrimitives = require('../public/js/agent-ui-primitives');
S.CtmClientPlatform = require('../public/js/core/client-platform.js');
S.PromptOutboxFactory = require('../public/js/prompt-outbox.js');
S.PromptOutboxDrain = require('../public/js/prompt-outbox-drain.js');
S.SessionPhase = require('../public/js/session-phase.js');
S.sendRefusalCopy = require('../public/js/send-refusal-copy.js');
S.phonePrincipalAccess = require('../public/m/principal-access');
S.phoneCommandOutcomePolicy = require('../public/m/command-outcome-policy');
S.phoneDeliveryStatusCopy = require('../public/m/delivery-status-copy');

global.window = global;
global.AgentUIPrimitives = S.AgentUIPrimitives;
global.CtmClientPlatform = S.CtmClientPlatform;
global.state = { sessions: new Map(), token: 'test-token' };
global._sessionClientCapsFor = (id) => S.capsById.get(id) || null;
global.toast = (message, options) => { S.toasts.push({ message, options }); };

test.afterEach(() => {
  S.PromptOutboxDrain.dispose();
  if (window.CTMPromptOutbox && typeof window.CTMPromptOutbox.dispose === 'function') window.CTMPromptOutbox.dispose();
  delete window.CTMPromptOutboxConfirm;
});

// Seed one `unconfirmed`/`ack_deadline` row through the outbox's public API, after the composer is
// mounted, so the outbox change stream re-renders the row (the same path a lost ack frame takes).
function seedComposerUnconfirmed(sessionId, clientMessageId, text) {
  const outbox = window.CTMPromptOutbox;
  outbox.append(sessionId, text, [], { clientMessageId });
  outbox.markUnconfirmed(sessionId, clientMessageId, 'ack_deadline');
}

function composerRowEl(composer) {
  const rows = composer.parentNode.querySelectorAll('.conv-outbox-row');
  assert.equal(rows.length, 1, 'exactly one queued-prompt row is rendered');
  return rows[0];
}

test('an unconfirmed row renders the confirm loop\'s lineFor text, never "Will send…"', () => {
  const { container } = harness.setup();
  window.CTMPromptOutboxConfirm = {
    lineFor: () => ({ text: 'Sent — confirming it reached the session.', action: null }),
  };
  const composer = S.convComposer.ensure('s-confirm-a', container(), {});
  seedComposerUnconfirmed('s-confirm-a', 'conv_a1', 'typed once');
  const row = composerRowEl(composer);
  assert.equal(row.dataset.state, 'unconfirmed');
  assert.equal(row.querySelector('.conv-outbox-row-reason').textContent, 'Sent — confirming it reached the session.');
  assert.ok(!/Will send/.test(row.querySelector('.conv-outbox-row-reason').textContent), 'no "Will send…" on an unconfirmed row');
});

test('with no confirm loop loaded, an unconfirmed row shows no reason line at all (waitReasonLine)', () => {
  const { container } = harness.setup();
  delete window.CTMPromptOutboxConfirm;
  const composer = S.convComposer.ensure('s-confirm-null', container(), {});
  seedComposerUnconfirmed('s-confirm-null', 'conv_n1', 'typed once');
  const row = composerRowEl(composer);
  assert.equal(row.querySelector('.conv-outbox-row-reason').textContent, '',
    'waitReasonLine returns "" for an unconfirmed row — never a claim it has not left');
});

test('an unconfirmed row shows Dismiss (no Cancel); clicking it drops the row and never restores the text', () => {
  const { container } = harness.setup();
  window.CTMPromptOutboxConfirm = {
    lineFor: () => ({ text: 'Sent — confirming it reached the session.', action: null }),
  };
  const composer = S.convComposer.ensure('s-dismiss', container(), {});
  seedComposerUnconfirmed('s-dismiss', 'conv_d1', 'do not resend me');
  const row = composerRowEl(composer);
  assert.ok(row.querySelector('.conv-outbox-dismiss'), 'Dismiss is the unconfirmed row button');
  assert.equal(row.querySelector('.conv-outbox-cancel'), null, 'Cancel is never shown on an unconfirmed row');
  composer.input.value = '';
  row.querySelector('.conv-outbox-dismiss').click();
  assert.equal(window.CTMPromptOutbox.list('s-dismiss').length, 0, 'Dismiss removes the row');
  assert.equal(composer.input.value, '', 'Dismiss never puts the text back into the composer');
  assert.equal(composer.parentNode.querySelectorAll('.conv-outbox-row').length, 0);
});

test('a send_again verdict adds "Send again", wired to CTMPromptOutboxConfirm.sendAgain', () => {
  const { container } = harness.setup();
  const sendAgainCalls = [];
  window.CTMPromptOutboxConfirm = {
    lineFor: () => ({ text: "Not delivered — the session doesn't have it.", action: 'send_again' }),
    sendAgain: (sessionId, clientMessageId) => { sendAgainCalls.push([sessionId, clientMessageId]); return Promise.resolve(true); },
  };
  const composer = S.convComposer.ensure('s-again', container(), {});
  seedComposerUnconfirmed('s-again', 'conv_g1', 'try me again');
  const row = composerRowEl(composer);
  const again = row.querySelector('.conv-outbox-send-again');
  assert.ok(again, 'the send_again verdict renders a Send again button');
  assert.equal(row.querySelector('.conv-outbox-cancel'), null, 'an unconfirmed row still has no Cancel');
  again.click();
  assert.deepEqual(sendAgainCalls, [['s-again', 'conv_g1']]);
});

test('a pending row keeps Cancel (with text restore) and shows neither Dismiss nor Send again', () => {
  const { container } = harness.setup();
  window.CTMPromptOutboxConfirm = {
    lineFor: () => ({ text: 'Sent — confirming it reached the session.', action: null }),
  };
  const composer = S.convComposer.ensure('s-pending', container(), {});
  window.CTMPromptOutbox.append('s-pending', 'pending please', [], { clientMessageId: 'conv_p1' });
  const row = composerRowEl(composer);
  assert.equal(row.dataset.state, 'pending');
  assert.equal(row.querySelector('.conv-outbox-dismiss'), null, 'Dismiss is only for unconfirmed');
  assert.equal(row.querySelector('.conv-outbox-send-again'), null, 'Send again is only for a send_again verdict');
  const cancel = row.querySelector('.conv-outbox-cancel');
  assert.ok(cancel, 'a pending row keeps Cancel');
  cancel.click();
  assert.equal(window.CTMPromptOutbox.list('s-pending').length, 0);
  assert.equal(composer.input.value, 'pending please', 'Cancel restores the text (unchanged behaviour)');
});
