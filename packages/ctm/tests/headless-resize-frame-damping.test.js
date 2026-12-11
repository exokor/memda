'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const svc = require('../lib/headless-term-service');

const frames = [];
const messages = [];
const service = svc.bindHeadlessTerminalService({
  postMessage: (message) => {
    messages.push(message);
    if (message?.type === 'frame') frames.push({ message, at: Date.now() });
  },
});

test.after(async () => { await service.close(); });

const settle = (since) => waitFor(() => frames.length > since, { intervalMs: 10, label: 'headless frame emitted' });

async function assertNoFrameAfterTimerDrain(t, sinceCount, trigger) {
  let clockAdvanced = false;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    setTimeout(() => { clockAdvanced = true; }, 1);
    await trigger();
    t.mock.timers.tick(1000);
    assert.equal(clockAdvanced, true, 'fake clock drained the deferred-dispatch queue');
    assert.equal(frames.length, sinceCount, 'same-dims resize messages do not dispatch keyframes');
  } finally {
    t.mock.timers.reset();
  }
}

test('same-dims resize is inert while a real resize emits one paced keyframe', async (t) => {
  const id = 'resize-frame-damping';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 8 });
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'resize-test-client', socketGeneration: 1 });
  // The server posts the FULL per-session viewer set via 'set-viewing' -- there is no
  // 'set-visibility'/create-time 'visible' flag any more; the viewer must exist before the feed
  // below or nothing is scheduled (two states only, viewed or not).
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'resize-test-client', socketGeneration: 1 }],
  });
  // The set-viewing gain above already forced its own keyframe -- capture the count AFTER it so
  // settle() waits for the feed's own (possibly debounced) frame, not the gain's.
  const beforeFeed = frames.length;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'stable terminal content\r\n> ' });
  await settle(beforeFeed);
  await svc.handleMessage({
    type: 'ack', sessionId: id, seq: frames[frames.length - 1].message.seq, clientId: 'resize-test-client',
  });

  frames.length = 0;
  await assertNoFrameAfterTimerDrain(t, 0, async () => {
    await svc.handleMessage({ type: 'resize', sessionId: id, cols: 40, rows: 8 });
    await svc.handleMessage({ type: 'resize', sessionId: id, cols: 40, rows: 8 });
  });

  const beforeResize = frames.length;
  await svc.handleMessage({ type: 'resize', sessionId: id, cols: 44, rows: 9 });
  await settle(beforeResize);
  assert.equal(frames.length, beforeResize + 1, 'one dimension change produces one keyframe');
  assert.equal(frames[0].message.baseSeq, 0);

  await svc.handleMessage({ type: 'serialize', sessionId: id, requestId: 'stable-grid', scrollback: 0 });
  const serialized = messages.find((message) => message?.type === 'serialized'
    && message.requestId === 'stable-grid');
  assert.equal(serialized?.gridStable, true, 'serialize reports a stable before/after grid sample');
});
