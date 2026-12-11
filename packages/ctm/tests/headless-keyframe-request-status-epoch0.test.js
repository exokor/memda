'use strict';

// Census:
// "headless-term-service.js:163-170 skips the diagnostic entirely" for an epoch-0
// keyframe request -- an epoch-0 request (the pre-activation nudge, or a livelock's FIRST
// request before any epoch has been minted) is exactly the case a cold-start diagnosis needs
// most, and it produced zero telemetry. This drives the REAL worker module end to end
// (bindHeadlessTerminalService + handleMessage) rather than a source-contract pin, because the
// brief requires a red-first proof against the base file, and a textual pin on the base file
// would just describe the bug rather than prove the behavior.
//
// Red-first proof: this test is run once against a scratch copy
// of lib/headless-term-service.js checked out at the pre-fix base (must FAIL) and once
// against the real file in this worktree (must PASS).

const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../lib/headless-term-service');

const statusMessages = [];
svc.bindHeadlessTerminalService({
  postMessage: (m) => { if (m && m.type === 'keyframe-request-status') statusMessages.push(m); },
});

test('a generic keyframe request against an existing mirror emits keyframe-request-status', async () => {
  const sessionId = 'epoch0-keyframe-req';
  statusMessages.length = 0;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  // A session with no declared viewer defers its keyframe request (the worker's own suppression;
  // see lib/headless-term-service.js's _deliverKeyframeRequest). A real client always
  // declares view before requesting a keyframe; mirror that here.
  await svc.handleMessage({
    type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-a', socketGeneration: 1 }],
  });

  await svc.handleMessage({
    type: 'keyframe-req',
    sessionId,
    clientId: 'client-a',
    socketGeneration: 1,
    requestToken: 'tok-epoch0',
  });

  assert.ok(
    statusMessages.length >= 1,
    'every keyframe request must emit a keyframe-request-status diagnostic',
  );
  const status = statusMessages[statusMessages.length - 1];
  assert.equal(status.sessionId, sessionId);
  assert.equal(status.requestToken, 'tok-epoch0');
  assert.equal(typeof status.emitted, 'boolean', 'emitted must be a boolean outcome, whatever the disposition');
  assert.ok(['emitted', 'declined'].includes(status.disposition));

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('a later generic keyframe request retains its request token', async () => {
  const sessionId = 'epoch1-keyframe-req';
  statusMessages.length = 0;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  await svc.handleMessage({
    type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-a', socketGeneration: 1 }],
  });

  await svc.handleMessage({
    type: 'keyframe-req',
    sessionId,
    clientId: 'client-a',
    socketGeneration: 1,
    requestToken: 'tok-epoch1',
  });

  assert.ok(statusMessages.length >= 1);
  const status = statusMessages[statusMessages.length - 1];
  assert.equal(status.requestToken, 'tok-epoch1');
  assert.equal(typeof status.emitted, 'boolean');

  await svc.handleMessage({ type: 'destroy', sessionId });
});
