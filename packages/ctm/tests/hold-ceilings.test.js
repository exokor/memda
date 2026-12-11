'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readLogicalSource } = require('./helpers/source-slice');
const { readSessionCreateSource } = require('./helpers/session-create-source');
const { createBoundedOutputHold } = require('../lib/bounded-output-hold');

test('bounded output hold releases all buffered bytes by its fake-timer ceiling', () => {
  let timer = null;
  const released = [];
  const hold = createBoundedOutputHold({
    delayMs: 250,
    reason: 'approval-transition-ceiling',
    release: (data, reason) => released.push({ data, reason }),
    schedule(fn, delay) { timer = { fn, delay }; return timer; },
    cancel() { timer = null; },
  });
  hold.append('echo-');
  hold.append('frame');
  assert.equal(timer.delay, 250);
  assert.deepEqual(released, []);
  timer.fn();
  assert.deepEqual(released, [{ data: 'echo-frame', reason: 'approval-transition-ceiling' }]);
  assert.equal(hold.bufferedChars, 0);
});

test('all interactive and approval hold defaults release within 250ms', () => {
  // file-size cap: server.js is the split loader; read its PRE-SPLIT logical program and append
  // the moved session-create module text, exactly as tests/helpers/session-create-source.js composed it.
  const server = `${readLogicalSource('packages/ctm/server.js')}\n${readSessionCreateSource()}`;
  assert.match(server, /CTM_TORN_FRAME_HOLD_MS[^\n]*250/);
  assert.match(server, /CTM_APPROVAL_ECHO_RELEASE_MS[^\n]*250/);
  assert.match(server, /function _armInteractiveSyncFrameTimer\(delayMs = INTERACTIVE_SYNC_TORN_FRAME_MS\)/);
  assert.doesNotMatch(server, /_armInteractiveSyncFrameTimer\([^)]*2000/);
  assert.match(server, /session\._forceReleaseOutputHolds\?\.\(['"]output-gap-watchdog['"]\)/);
  assert.match(server, /session\._forceReleaseOutputHolds[\s\S]{0,500}_releaseApprovalTransitionOutput/);
  assert.doesNotMatch(server, /_discardCodexComposerSemanticHold/);
  const releaseReasons = [
    'approval-transition-ceiling',
    'approval-transition-ended',
    'codex-composer-semantic-hold',
    'codex-composer-semantic-superseded',
    'interactive-sync-frame',
  ];
  for (const reason of releaseReasons) assert.match(server, new RegExp(reason));
});
