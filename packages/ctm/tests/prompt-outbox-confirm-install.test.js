'use strict';
// unit tests for the boot wiring — Confirm.install(win, outbox, storage) — that
// root-private-state-runtime.js calls right after win.CTMPromptOutbox = outbox.
//
// The scenario is the incident: a prompt row went `unconfirmed` (the relay ack frame was lost),
// the page was reloaded, and nothing ever moved the row out. install() must arm the confirm loop
// for that session so the owning machine's `accepted_by_terminal` row dismisses it within baseMs.
const test = require('node:test');
const assert = require('node:assert/strict');
const PromptOutbox = require('../public/js/prompt-outbox');
const Confirm = require('../public/js/prompt-outbox-confirm');

// A localStorage-shaped store. `length`/`key(i)` are implemented so the outbox's own
// sessionsWithRows() enumerates it directly (that is the real boot shape, not a seenSessions hit).
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    get length() { return values.size; },
    key: i => Array.from(values.keys())[i] ?? null,
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
    values,
  };
}

// Write one row and drive it into the outbox's own `unconfirmed`/`ack_deadline` state through the
// public API (append -> inflight -> let the 8 s ack deadline expire), as a real page reload finds it.
function seedStuckRow(storage, sessionId, clientMessageId) {
  let nowMs = 1_000_000;
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: () => nowMs, createId: () => clientMessageId, setTimer: () => 0, clearTimer: () => {},
  });
  outbox.append(sessionId, 'hello', [], { clientMessageId });
  outbox.markInflight(sessionId, clientMessageId);
  nowMs += 9000;
  outbox.expireAckDeadlines(sessionId);
  const row = outbox.list(sessionId).find(entry => entry.clientMessageId === clientMessageId);
  assert.equal(row.state, 'unconfirmed');
  assert.equal(row.stateReason, 'ack_deadline');
  return row;
}

function deliveredAnswer(clientMessageId) {
  return { status: 200, payload: { ok: true, submissions: [{ message_id: clientMessageId, status: 'accepted_by_terminal' }] } };
}

test('install() on boot dismisses a stuck unconfirmed row within baseMs', async () => {
  const storage = memoryStorage();
  const sessionId = 'sess-boot';
  seedStuckRow(storage, sessionId, 'cmid-1');

  let nowMs = 1_009_000;
  // The reload: a fresh outbox reading the same storage still holds the stuck row.
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: () => nowMs, setTimer: () => 0, clearTimer: () => {},
  });
  assert.equal(outbox.list(sessionId).length, 1, 'the reloaded outbox sees the stuck row');

  let dismissCalls = 0;
  const realDismiss = outbox.dismiss.bind(outbox);
  outbox.dismiss = (sid, cmid) => { dismissCalls += 1; return realDismiss(sid, cmid); };

  const scheduled = [];
  const win = { CTMPromptOutboxConfirmFactory: Confirm };
  const controller = Confirm.install(win, outbox, storage, {
    now: () => nowMs,
    random: () => 0.5,
    setTimer: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; },
    clearTimer: () => {},
    fetchJson: async () => deliveredAnswer('cmid-1'),
  });

  assert.ok(controller, 'install returns the controller');
  assert.equal(scheduled.length, 1, 'boot watch arms exactly one check');
  assert.equal(scheduled[0].ms, 2000, 'the first check is at baseMs (jitter 0.5)');

  // The armed timer fires at baseMs; that check reads the owner row and retires the row.
  nowMs += scheduled[0].ms;
  await scheduled[0].fn();
  assert.equal(dismissCalls, 1, 'the stuck row was dismissed once');
  assert.equal(outbox.list(sessionId).length, 0, 'no row is left in the outbox');
  assert.equal(controller.stateFor(sessionId, 'cmid-1').status, 'delivered');
  controller.dispose();
});

test('install() start(): a row that enters unconfirmed after boot is armed by the outbox change stream', async () => {
  const storage = memoryStorage();
  let nowMs = 2_000_000;
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: () => nowMs, createId: () => 'cmid-live', setTimer: () => 0, clearTimer: () => {},
  });
  const scheduled = [];
  let fetchCount = 0;
  const win = { CTMPromptOutboxConfirmFactory: Confirm };
  const controller = Confirm.install(win, outbox, storage, {
    now: () => nowMs,
    random: () => 0.5,
    setTimer: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; },
    clearTimer: () => {},
    fetchJson: async () => { fetchCount += 1; return deliveredAnswer('cmid-live'); },
  });

  assert.equal(scheduled.length, 0, 'no rows at boot -> nothing armed yet');

  // A prompt sent in this page: the 8 s ack deadline expires and the outbox emits `unconfirmed`.
  outbox.append('sess-live', 'hi', [], { clientMessageId: 'cmid-live' });
  outbox.markInflight('sess-live', 'cmid-live');
  nowMs += 9000;
  outbox.expireAckDeadlines('sess-live');

  assert.equal(scheduled.length, 1, 'the change stream armed the newly-unconfirmed session');
  assert.equal(scheduled[0].ms, 0, 'armed immediately');
  await scheduled[0].fn();
  assert.equal(fetchCount, 1);
  assert.equal(outbox.list('sess-live').length, 0, 'dismissed from the live page too');
  controller.dispose();
});

test('install() returns null without a usable factory or outbox (never throws)', () => {
  assert.equal(Confirm.install({}, null, null), null, 'no outbox');
  assert.equal(Confirm.install(null, { list: () => [] }, null), null, 'no window');
  assert.equal(Confirm.install({ CTMPromptOutboxConfirmFactory: {} }, { list: () => [] }, null), null, 'factory without create');
});

test('install() survives an outbox whose sessionsWithRows/list/onChange throw', () => {
  const outbox = {
    list: () => { throw new Error('list boom'); },
    sessionsWithRows: () => { throw new Error('sessions boom'); },
    onChange: () => { throw new Error('onChange boom'); },
    retry: () => true, dismiss: () => true, append: () => true,
  };
  const controller = Confirm.install({ CTMPromptOutboxConfirmFactory: Confirm }, outbox, memoryStorage());
  assert.ok(controller, 'the controller is still returned');
  controller.dispose();
});

test('dispose() on a controller install() returned is idempotent', () => {
  const storage = memoryStorage();
  seedStuckRow(storage, 'sess-d', 'cmid-d');
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: () => 1_009_000, setTimer: () => 0, clearTimer: () => {},
  });
  const win = { CTMPromptOutboxConfirmFactory: Confirm };
  const controller = Confirm.install(win, outbox, storage, { now: () => 1_009_000, setTimer: () => 0, clearTimer: () => {} });
  controller.dispose();
  controller.dispose();
  assert.equal(outbox.list('sess-d').length, 1, 'dispose does not touch outbox rows');
});
