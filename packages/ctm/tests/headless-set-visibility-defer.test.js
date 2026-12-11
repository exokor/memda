'use strict';

// P1 integration: drive the REAL headless terminal service through the worker's viewer-set
// contract --
// the server posts the FULL per-session viewer set via 'set-viewing' { sessionId, viewers:
// [{clientId, socketGeneration}] }; there is no 'set-visibility' message any more, and the worker
// never defers a keyframe ("blank deferral" -- the bug this file's name refers to -- is deleted).
// Two states only, viewed (>=1 viewer, a gained viewer forces an immediate, unconditional
// keyframe) or not (no frames scheduled, nothing remembered). This locks the wiring end to end:
// set-viewing -> onKeyframeReq (forced, no defer) on gain, and zero frame work while unviewed.
//
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../../../tools/wait-for');
const svc = require('../lib/headless-term-service');

const frames = [];
const service = svc.bindHeadlessTerminalService({ postMessage: (m) => { if (m && m.type === 'frame') frames.push(m); } });

// Wait for a new frame past `sinceCount` (the settle-debounce timer that used to be papered over
// with a fixed 350ms sleep — see STATE_SYNC_SETTLE_MS). `sinceCount` must be captured by the
// caller BEFORE the triggering action.
test.after(async () => { await service.close(); });

const settle = (sinceCount) =>
  waitFor(() => frames.length > sinceCount, { intervalMs: 10, label: 'settled frame emitted' });

// Drain deferred dispatch from the live clock origin instead of observing one event-loop turn.
// The sentinel proves the mocked queue advanced after the trigger; a frame scheduled through the
// emitter's bounded setTimeout path would dispatch before the zero-frame assertion below.
async function assertNoFrameAfterTimerDrain(t, sinceCount, trigger, message) {
  let clockAdvanced = false;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    setTimeout(() => { clockAdvanced = true; }, 1);
    await trigger();
    t.mock.timers.tick(1000);
    assert.equal(clockAdvanced, true, 'fake clock drained the deferred-dispatch queue');
    assert.equal(frames.length, sinceCount, message);
  } finally {
    t.mock.timers.reset();
  }
}

test('set-viewing emits a keyframe immediately for a gained viewer (no defer), holds while unviewed, and re-emits with fed content on regain', async (t) => {
  const id = 'sv-defer-1';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 20, rows: 6 });

  // Gaining a viewer forces an immediate, unconditional keyframe -- the blank-deferral
  // heal this file used to pin no longer exists at all.
  frames.length = 0;
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sv-client', socketGeneration: 1 }],
  });
  assert.ok(frames.length >= 1, 'gaining a viewer emits a keyframe promptly, no defer');
  const first = frames[frames.length - 1];
  assert.equal(first.baseSeq, 0, 'the gained-viewer keyframe is a full keyframe');

  // Declaring zero viewers means nothing is scheduled -- a feed while unviewed must not
  // dispatch any frame work, not even after the deferred-dispatch queue drains.
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [] });
  frames.length = 0;
  await assertNoFrameAfterTimerDrain(t, 0,
    () => svc.handleMessage({ type: 'feed', sessionId: id, data: 'line one\r\nline two\r\nmore\r\n> ' }),
    'no frame is dispatched while the session has zero declared viewers');

  // Re-adding the viewer is a fresh gain -- it forces a keyframe carrying the content fed
  // while the session had no viewer.
  frames.length = 0;
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sv-client', socketGeneration: 1 }],
  });
  assert.ok(frames.length >= 1, 'regaining a viewer emits a keyframe promptly, no defer');
  const kf = frames[frames.length - 1];
  assert.equal(kf.baseSeq, 0, 'it is a full keyframe');
  assert.ok(/line one|line two|>/.test(kf.ansiPatch || ''), 'keyframe carries the content fed while unviewed');
});

test('hidden provider output is attributed to its process on the visible keyframe', async (t) => {
  const id = 'sv-hidden-provenance';
  frames.length = 0;
  await svc.handleMessage({
    type: 'create', sessionId: id, cols: 30, rows: 6, outputEpoch: 'process-epoch-1',
  });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [] });
  await assertNoFrameAfterTimerDrain(t, 0,
    () => svc.handleMessage({ type: 'feed', sessionId: id, data: 'provider ready\r\n> ' }),
    'output with zero declared viewers does not dispatch frame work');

  frames.length = 0;
  await svc.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sv-hidden-client', socketGeneration: 1 }],
  });
  assert.ok(frames.length >= 1, 'gaining a viewer emits the current mirror promptly');
  const frame = frames.at(-1);
  assert.equal(frame.outputEpoch, 'process-epoch-1');
  assert.ok(frame.liveOutputSeq > 0, 'the keyframe proves live output from this process');
});
