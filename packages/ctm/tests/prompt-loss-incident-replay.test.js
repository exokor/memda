'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PromptOutbox = require('../public/js/prompt-outbox');

function storage() {
  const rows = new Map();
  return { getItem: key => rows.get(key) || null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) };
}

// Fix round 1 (process epoch): this pins TWO guarantees at once that a single
// "replay on every drain" assertion used to conflate.
// (1) A row left 'inflight' by a CRASHED page (a DIFFERENT process epoch) must be
//     replayed after restart -- the outbox prompt-loss guarantee.
// (2) A second drain in the SAME process/epoch must NOT re-send an un-acked inflight
//     row -- that churn is exactly what the fix removed (the successful-send-races-its-
//     own-retry bug).
// Three instances share one storage: A appends (crash before any send). B (first
// restart) drains it, sends once, and stays 'inflight' under ITS epoch -- draining
// again in B does not resend. C (second restart, a new epoch, same storage) finds
// B's inflight row stale (B's process is gone) and replays it exactly once more --
// two frames total, same clientMessageId -- then acking on C clears it.
test('a crash after composer clear but before websocket construction replays the exact prompt once', async () => {
  const persisted = storage();
  const instanceA = PromptOutbox.createPromptOutbox({
    storage: persisted, createId: () => 'incident-message', setTimer: () => 0, processEpoch: 'epoch-a',
  });
  instanceA.append('incident-session', 'fix the italic font', [{ path: '/tmp/reference.png' }]);

  const instanceB = PromptOutbox.createPromptOutbox({ storage: persisted, setTimer: () => 0, processEpoch: 'epoch-b' });
  const frames = [];
  await instanceB.drain('incident-session', { send: entry => { frames.push(entry); return true; } });
  assert.equal(frames.length, 1, 'the first (B) drain sends exactly one frame');
  assert.equal(instanceB.list('incident-session')[0].state, 'inflight');

  // Same process, same epoch, still awaiting ack: draining again must not resend.
  await instanceB.drain('incident-session', { send: entry => { frames.push(entry); return true; } });
  assert.equal(frames.length, 1, 'a second same-process drain while awaiting ack must not resend');

  // B "crashes" (page reload) without ever acking. C is a new process/epoch over the
  // SAME storage -- B's inflight row is stale and must be replayed exactly once.
  const instanceC = PromptOutbox.createPromptOutbox({ storage: persisted, setTimer: () => 0, processEpoch: 'epoch-c' });
  await instanceC.drain('incident-session', { send: entry => { frames.push(entry); return true; } });
  assert.equal(frames.length, 2, 'the crashed-B row is replayed exactly once by C');
  assert.equal(new Set(frames.map(frame => frame.clientMessageId)).size, 1);
  assert.equal(frames[0].text, 'fix the italic font');
  assert.equal(frames[1].text, 'fix the italic font');

  assert.equal(instanceC.ack('incident-session', 'incident-message', {
    status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
  }), true);
  assert.equal(instanceC.listPending('incident-session').length, 0);
});
