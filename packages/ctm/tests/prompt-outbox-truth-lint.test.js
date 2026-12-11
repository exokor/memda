'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');

// The carve-out: public/js/prompt-outbox-confirm.js must NAME the four public push signals —
// `durable_row` among them (SETTLE_SIGNALS) — to classify a delivered TERMINAL prompt from a
// `submit-prompt-status` frame. It is NOT a second forging site: it never calls outbox.ack(), which
// this test proves below, so the only durable acceptance path stays index.html's
// `_handlePromptOutboxStatus`. Do not add a file to this list without the same proof.
const ALLOWED = new Set([path.join(ROOT, 'public/js/prompt-outbox-confirm.js')]);

test('client code cannot forge durable outbox evidence outside the status handler', () => {
  const files = [
    path.join(ROOT, 'public/js/memda-session.js'),
    path.join(ROOT, 'public/js/prompt-outbox-confirm.js'),
    path.join(ROOT, 'public/index.html'),
  ];
  const violations = [];
  for (const file of files) {
    if (ALLOWED.has(file)) continue;
    let source = fs.readFileSync(file, 'utf8');
    if (file.endsWith('index.html')) {
      const allowedStart = source.indexOf('function _handlePromptOutboxStatus(');
      const allowedEnd = source.indexOf('\nfunction ', allowedStart + 1);
      assert.ok(allowedStart >= 0 && allowedEnd > allowedStart, 'status handler boundary must remain identifiable');
      source = source.slice(0, allowedStart) + source.slice(allowedEnd);
    }
    if (/durable_(?:row|user_message_appended)/.test(source)) violations.push(path.relative(ROOT, file));
  }
  assert.deepEqual(violations, []);
});

test('the prompt-outbox-confirm.js carve-out holds: the confirm loop settles by dismiss, never ack', () => {
  // Behavioural, not a text scan: the module is LOADED and driven against the REAL outbox, whose `ack`
  // is wrapped to record every call. The carve-out to NAME `durable_row` is only legitimate while the
  // ONE durable acceptance path stays index.html's `_handlePromptOutboxStatus`.
  const Confirm = require('../public/js/prompt-outbox-confirm');
  const PromptOutbox = require('../public/js/prompt-outbox');
  const values = new Map();
  const storage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
  };
  const outbox = PromptOutbox.createPromptOutbox({
    storage, now: () => 1, createId: () => 'cmid-carveout', setTimer: () => 0, clearTimer: () => {},
  });
  const acks = [];
  const realAck = outbox.ack.bind(outbox);
  outbox.ack = (...args) => { acks.push(args); return realAck(...args); };
  const SESSION = 's-carveout';
  assert.ok(outbox.append(SESSION, 'synthetic carve-out probe', [], { clientMessageId: 'cmid-carveout' }));
  assert.equal(outbox.markUnconfirmed(SESSION, 'cmid-carveout', 'ack_deadline'), true);

  const confirm = Confirm.createPromptOutboxConfirm({
    outbox, storage, now: () => 1, random: () => 0.5, setTimer: () => 0, clearTimer: () => {}, locks: null,
  });

  // A delivered fan-out frame settles the row.
  assert.equal(confirm.handleRemoteSubmissionStatus({
    type: 'remote-submission-status', sessionId: SESSION, messageId: 'cmid-carveout', status: 'accepted_by_terminal',
  }), true, 'the fan-out frame settles the row');
  assert.equal(outbox.list(SESSION).length, 0, 'settling retires the row through outbox.dismiss');
  assert.deepEqual(acks, [],
    'prompt-outbox-confirm.js names durable_row but never calls outbox.ack() — the durable acceptance path stays index.html');
});
