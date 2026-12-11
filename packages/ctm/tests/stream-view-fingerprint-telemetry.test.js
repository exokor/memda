'use strict';

// Strangler telemetry for the client fingerprint dedup. When the server-stamped
// id does NOT dedup a turn but the role+ts+text fingerprint does, that is the
// "fingerprint was the sole catcher" signal — the evidence that gates removal.
// stream-view.js runs under Node via the DOM/global shims set up the same way as
// tests/stream-view-prime.test.js.

const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

let SV;
before(() => {
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
  // message-renderer is a dependency of stream-view's module load.
  require(path.resolve(__dirname, '../public/js/message-renderer.js'));
  SV = require(path.resolve(__dirname, '../public/js/stream-view.js'));
});

beforeEach(() => {
  // fresh telemetry per test
  delete globalThis.window._ctmFingerprintOnlyDedup;
});

function userEvt({ id, ts, text }) {
  return { type: 'user', id, role: 'user', timestamp: ts, data: { type: 'user', text } };
}

test('fingerprint-only catch increments the counter', () => {
  const sid = 'sess-fp-1';
  // Copy A (e.g. live): server id p:user:own, ts/text T.
  const a = userEvt({ id: 'p:user:own', ts: '2026-06-20T10:00:00.000Z', text: 'hello' });
  SV._markConversationEventSeen(sid, a);
  // Copy B (e.g. durable): DIFFERENT server id, SAME role+ts+text.
  const b = userEvt({ id: 'p:user:prev', ts: '2026-06-20T10:00:00.000Z', text: 'hello' });
  assert.equal(SV._conversationEventAlreadySeen(sid, b), true);
  const t = globalThis.window._ctmFingerprintOnlyDedup;
  assert.ok(t, 'telemetry object created');
  assert.equal(t.count, 1);
  assert.equal(t.byRole.user, 1);
});

test('server-id match does NOT increment the counter', () => {
  const sid = 'sess-fp-2';
  const a = userEvt({ id: 'p:user:same', ts: '2026-06-20T10:00:00.000Z', text: 'hello' });
  SV._markConversationEventSeen(sid, a);
  // Same server id → clean id-dedup, fingerprint not the sole catcher.
  const b = userEvt({ id: 'p:user:same', ts: '2026-06-20T10:00:30.000Z', text: 'hello changed' });
  assert.equal(SV._conversationEventAlreadySeen(sid, b), true);
  assert.equal(globalThis.window._ctmFingerprintOnlyDedup, undefined);
});

test('a genuinely new event is not seen and does not increment', () => {
  const sid = 'sess-fp-3';
  const a = userEvt({ id: 'p:user:a', ts: '2026-06-20T10:00:00.000Z', text: 'hello' });
  SV._markConversationEventSeen(sid, a);
  const c = userEvt({ id: 'p:user:c', ts: '2026-06-20T10:05:00.000Z', text: 'different' });
  assert.equal(SV._conversationEventAlreadySeen(sid, c), false);
  assert.equal(globalThis.window._ctmFingerprintOnlyDedup, undefined);
});
