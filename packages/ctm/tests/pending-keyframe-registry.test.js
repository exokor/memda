'use strict';

// Repurposed from lib/state-sync/pending-keyframe-registry.js's unit tests --
// that module (and every deferral it backed) is deleted. There is nothing left to
// remember: `_deliverKeyframeRequest` has exactly one branch (hand the request straight to
// the frame emitter), so these drive the REAL worker module end to end and assert the
// keyframe-request-status wire contract that branch produces.

const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../lib/headless-term-service');

const statusMessages = [];
svc.bindHeadlessTerminalService({
  postMessage: (m) => { if (m && m.type === 'keyframe-request-status') statusMessages.push(m); },
});

test('a keyframe-req against a session with zero declared viewers is handed straight to the emitter (no deferral)', async () => {
  const sessionId = 't5a-zero-viewers';
  statusMessages.length = 0;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  // Deliberately no 'set-viewing' -- this session has zero declared viewers.

  await svc.handleMessage({
    type: 'keyframe-req', sessionId, clientId: 'client-a', socketGeneration: 1, requestToken: 't5a',
  });

  assert.ok(statusMessages.length >= 1, 'the request is handled synchronously, not remembered for later');
  const status = statusMessages[statusMessages.length - 1];
  assert.equal(status.requestToken, 't5a');
  // No more visibility-suppressed/nudge-suppressed deferral -- the request reached
  // the emitter, which attaches an unknown delivery and serves it.
  assert.notEqual(status.reason, 'visibility-suppressed');
  assert.notEqual(status.reason, 'nudge-suppressed');
  assert.equal(status.disposition, 'emitted');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('keyframe-request-status disposition is one of {emitted, declined, unknown-session} only', async () => {
  const knownSessionId = 't5b-known';
  const unknownSessionId = 't5b-unknown-never-created';
  statusMessages.length = 0;

  await svc.handleMessage({ type: 'create', sessionId: knownSessionId, cols: 80, rows: 24 });
  await svc.handleMessage({
    type: 'set-viewing', sessionId: knownSessionId, viewers: [{ clientId: 'client-a', socketGeneration: 1 }],
  });
  await svc.handleMessage({
    type: 'keyframe-req', sessionId: knownSessionId, clientId: 'client-a', socketGeneration: 1, requestToken: 'known',
  });
  await svc.handleMessage({
    type: 'keyframe-req', sessionId: unknownSessionId, clientId: 'client-b', socketGeneration: 1, requestToken: 'unknown',
  });

  assert.ok(statusMessages.length >= 2);
  const allowed = new Set(['emitted', 'declined', 'unknown-session']);
  for (const status of statusMessages) {
    assert.ok(allowed.has(status.disposition), `unexpected disposition: ${status.disposition}`);
  }
  const known = statusMessages.find((s) => s.requestToken === 'known');
  assert.equal(known.disposition, 'emitted');
  const unknown = statusMessages.find((s) => s.requestToken === 'unknown');
  assert.equal(unknown.disposition, 'unknown-session');
  assert.equal(unknown.emitted, false);

  await svc.handleMessage({ type: 'destroy', sessionId: knownSessionId });
});

test('_shrinkMirrorStepForTests is a no-op done:true for a viewed (visible) session', async () => {
  const sessionId = 't5c-viewed-never-shrinks';
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  await svc.handleMessage({
    type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-a', socketGeneration: 1 }],
  });

  const before = svc.getMirrorsReport().find((m) => m.sessionId === sessionId);
  assert.equal(before.visibility, 'visible');

  const result = svc._shrinkMirrorStepForTests(sessionId, 0);
  assert.deepEqual(result, { dropped: 0, done: true });

  const after = svc.getMirrorsReport().find((m) => m.sessionId === sessionId);
  assert.equal(after.scrollbackRows, before.scrollbackRows, 'a viewed mirror is never shrunk');

  await svc.handleMessage({ type: 'destroy', sessionId });
});
