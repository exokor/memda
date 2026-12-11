'use strict';

// Regression: the outbox ghost/durable-row reconcile.
//
// Symptom: one Memda prompt renders
// TWICE — once from the durable stored row and once from the outbox ghost that
// renderSession re-hydrates — whenever the durable row carries no `historyRowUuid`
// (a live `memda-user` echo row, or a page served from a degraded history read) even
// though the server DID hand the client its stored-row id: the `submit-prompt-status`
// `sent` frame (signal 'durable_row') is turned by prompt-outbox `ack()` into
// `entry.durableTurnId`. The fix seeds reconcileOutboxAgainstHistory's durable set with that
// server-issued id (public/js/memda-session-runtime-helpers.js `seedDurableTurnIds`);
// and it reconciles again when the ack lands after the durable row
// (memda-session.js `confirmPromptDelivery`). Neither ever matches on prompt TEXT.
//
// memda-session.js's reconcileOutboxAgainstHistory is closure-bound inside the
// window.MemdaSession IIFE with no DOM harness, so — following the precedent in
// tests/memda-conv-tail-truth.test.js — we slice the REAL function body out of the
// production source and instantiate it with `new Function`, injecting the REAL public/js
// modules (memda-session-runtime-helpers, prompt-outbox). `pre` mode reverts exactly the
// seed line, so every case can also show that its fixture genuinely exercises the fix.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const runtimeHelpers = require('../public/js/memda-session-runtime-helpers');
const { createPromptOutbox } = require('../public/js/prompt-outbox');
const { isOwnerPrompt } = require('../public/js/core/message-origin');

// public/js/core/message-origin.js is a browser global (index.html loads it and assigns the four
// names onto window) and a CommonJS module for Node. seedDurableTurnIds asks it by name when it is
// present; publish it here the way the page does, and take it back down afterwards.
before(() => { globalThis.isOwnerPrompt = isOwnerPrompt; });
after(() => { delete globalThis.isOwnerPrompt; });

const SESSION_ID = 'sess-1';
const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');

// The one seed line the fix added; `pre` mode puts the pre-fix expression back.
const SEED_LINE = 'var durableUuids = sessionRuntimeHelpers().seedDurableTurnIds(ws, outbox.list(id)); // durable-id seed';
const PRE_SEED_LINE = 'var durableUuids = new Set();';

function reconcileBody(fixMode) {
  const start = source.indexOf('  function reconcileOutboxAgainstHistory(');
  const end = source.indexOf('  function renderPromptOutboxEntries(', start + 1);
  assert.notEqual(start, -1, 'reconcileOutboxAgainstHistory must exist in memda-session.js');
  assert.notEqual(end, -1, 'renderPromptOutboxEntries must follow it');
  const body = source.slice(start, end);
  assert.ok(body.includes(SEED_LINE), 'the seed line must be present in the source');
  return fixMode === 'pre' ? body.replace(SEED_LINE, PRE_SEED_LINE) : body;
}

function buildReconcile(fixMode, ws, outbox) {
  const factory = new Function(
    'getState', 'promptOutbox', 'send', 'sessionRuntimeHelpers', 'window', 'CTM_CONV_TAIL_TRUTH_CLIENT',
    `${reconcileBody(fixMode)}\nreturn { reconcileOutboxAgainstHistory: reconcileOutboxAgainstHistory };`
  );
  return factory(
    () => ws,
    () => outbox,
    () => {},
    () => runtimeHelpers,
    undefined,
    true
  ).reconcileOutboxAgainstHistory;
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

// entries: [{ clientMessageId, text, ackTurnId? }] — an ackTurnId marks the entry acked
// with the server's `sent`/`durable_row` evidence, which is what sets entry.durableTurnId.
function buildOutbox(entries) {
  const outbox = createPromptOutbox({ storage: memoryStorage(), now: () => 1000 });
  entries.forEach((entry) => {
    outbox.append(SESSION_ID, entry.text, null, { clientMessageId: entry.clientMessageId });
    if (entry.ackTurnId) {
      outbox.ack(SESSION_ID, entry.clientMessageId, { status: 'sent', signal: 'durable_row', turnId: entry.ackTurnId });
    }
  });
  return outbox;
}

function world(rows) {
  return { messages: rows.map((row) => Object.assign({}, row)), messageCount: rows.length };
}

const userRows = (ws) => ws.messages.filter((message) => message.role === 'user');

test('a durable row with NO historyRowUuid still retires its acked ghost via the server turn id', () => {
  // The observed shape: a memda-user echo row (hashed turn id, no
  // historyRowUuid) plus the outbox ghost that names its clientMessageId.
  const turnId = 'c0de'.repeat(16);
  const clientMessageId = 'umsg-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const rows = [
    { role: 'user', uuid: turnId, content: 'fixture prompt one' },
    { role: 'user', uuid: clientMessageId, clientOutboxGhost: true, durableTurnId: turnId, content: 'fixture prompt one' },
  ];

  const ws = world(rows);
  const outbox = buildOutbox([{ clientMessageId, text: 'fixture prompt one', ackTurnId: turnId }]);
  buildReconcile('fixed', ws, outbox)(SESSION_ID);
  assert.equal(userRows(ws).length, 1, 'fixed: exactly one user row');
  assert.equal(ws.messages.some((message) => message.clientOutboxGhost === true), false, 'fixed: the ghost is retired');
  assert.deepEqual(outbox.list(SESSION_ID), [], 'fixed: the acked entry is retired');

  const preWs = world(rows);
  const preOutbox = buildOutbox([{ clientMessageId, text: 'fixture prompt one', ackTurnId: turnId }]);
  buildReconcile('pre', preWs, preOutbox)(SESSION_ID);
  assert.equal(userRows(preWs).length, 2, 'pre-fix: the duplicate row survives — the fixture exercises the fix');
  assert.equal(preOutbox.list(SESSION_ID).length, 1, 'pre-fix: the entry stays acked-pending-echo');
});

test('an ack landing after the durable row collapses to one row at confirm time', () => {
  const turnId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const clientMessageId = 'umsg-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rows = [
    { role: 'user', uuid: turnId, historyRowUuid: 'hru-1', content: 'fixture prompt two' },
    { role: 'user', uuid: clientMessageId, clientOutboxGhost: true, durableTurnId: turnId, content: 'fixture prompt two' },
  ];

  // Before the fix, confirmPromptDelivery paired but did not reconcile.
  const preWs = world(rows);
  const preOutbox = buildOutbox([{ clientMessageId, text: 'fixture prompt two', ackTurnId: turnId }]);
  runtimeHelpers.pairOptimisticPromptsWithStored(preWs, preOutbox.list(SESSION_ID));
  assert.equal(userRows(preWs).length, 2, 'pre-change: the ack alone leaves the ghost row');
  assert.equal(preOutbox.list(SESSION_ID).length, 1, 'pre-change: the entry stays acked-pending-echo');

  // With the fix: pair then reconcile, both from confirmPromptDelivery.
  const ws = world(rows);
  const outbox = buildOutbox([{ clientMessageId, text: 'fixture prompt two', ackTurnId: turnId }]);
  runtimeHelpers.pairOptimisticPromptsWithStored(ws, outbox.list(SESSION_ID));
  buildReconcile('fixed', ws, outbox)(SESSION_ID);
  assert.equal(userRows(ws).length, 1, 'post-change: one row after the ack');
  assert.deepEqual(outbox.list(SESSION_ID), [], 'post-change: the entry is retired');
});

test('two distinct submissions with IDENTICAL text each keep their own row', () => {
  const turnA = '1111111111111111111111111111111111111111111111111111111111111111';
  const turnB = '2222222222222222222222222222222222222222222222222222222222222222';
  const clientA = 'umsg-11111111-1111-4111-8111-111111111111';
  const clientB = 'umsg-22222222-2222-4222-8222-222222222222';
  const rows = [
    { role: 'user', uuid: turnA, historyRowUuid: 'hru-a', content: 'duplicate text' },
    { role: 'user', uuid: turnB, historyRowUuid: 'hru-b', content: 'duplicate text' },
  ];
  const entries = [
    { clientMessageId: clientA, text: 'duplicate text', ackTurnId: turnA },
    { clientMessageId: clientB, text: 'duplicate text', ackTurnId: turnB },
  ];

  const ws = world(rows);
  const outbox = buildOutbox(entries);
  buildReconcile('fixed', ws, outbox)(SESSION_ID);
  assert.equal(userRows(ws).length, 2, 'both submissions survive as two rows');
  assert.deepEqual(outbox.list(SESSION_ID), [], 'both entries are retired');

  const preWs = world(rows);
  const preOutbox = buildOutbox(entries);
  buildReconcile('pre', preWs, preOutbox)(SESSION_ID);
  assert.equal(userRows(preWs).length, 2, 'the pre-fix path is equally text-independent (guard, not a fix)');
});

test('never collapses on text alone — an older record and an unacked ghost for a different send survive', () => {
  const older = 'umsg-00000000-0000-4000-8000-000000000000';
  const other = 'umsg-99999999-9999-4999-8999-999999999999';
  const rows = [
    // A supported OLDER history record: user row with no historyRowUuid / orderKey / durableEcho
    // and no matching durableTurnId — it must never be removed.
    { role: 'user', uuid: older, content: 'same words' },
    // An outbox ghost for a DIFFERENT send that was never acked — it must not be retired.
    { role: 'user', uuid: other, clientOutboxGhost: true, content: 'same words' },
  ];
  const ws = world(rows);
  const outbox = buildOutbox([{ clientMessageId: other, text: 'same words' }]); // pending, never acked
  buildReconcile('fixed', ws, outbox)(SESSION_ID);
  assert.equal(userRows(ws).length, 2, 'the older record and the unacked ghost both survive');
  assert.equal(outbox.list(SESSION_ID).length, 1, 'the unacked entry is not retired');

  const preWs = world(rows);
  const preOutbox = buildOutbox([{ clientMessageId: other, text: 'same words' }]);
  buildReconcile('pre', preWs, preOutbox)(SESSION_ID);
  assert.equal(userRows(preWs).length, 2, 'pre-fix agrees: no text-only collapse either');
});
