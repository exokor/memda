'use strict';

// (composer-typing-freeze-keystroke-slo Enforcement, Part 2):
// _sendStateSyncFrameReceipt (public/js/terminal/runtime-16.js) gains two TEST-ONLY hooks, both
// gated behind the same `window.__CTM_RENDER_TEST__` marker the render-test harness already
// stamps (lib/api/static.js -> CTM_TEST_DIAGNOSTICS=1, tests/rendering/helpers/dev-server.js) so
// neither can fire against the primary instance. The hook logic itself lives in its own module,
// state-sync-receipt-test-hook.js, extracted out of runtime-16.js because that file sits exactly
// at its file-size ceiling (lint/file-size-baseline.json) -- see the brief's Code
// Organization section. This test covers both halves: the module's own behavior (loaded via its
// CommonJS export), and that runtime-16.js's real source actually wires it in.
//   1. window.__ctmStateSyncReceipts -- every receipt actually sent is appended as
//      {id, seq, disposition, at}, capped at 5,000 entries (oldest dropped).
//   2. window.__ctmStateSyncReceiptGate -- if set to a function and it returns false for a
//      disposition, the receipt is NOT sent at all (used by the supersede-chain bites variant to
//      prove a suppressed receipt surfaces as a server-side stall, not a silently healed gap).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const HOOK_MODULE_PATH = path.join(__dirname, '..', 'public', 'js', 'terminal', 'state-sync-receipt-test-hook.js');
const RUNTIME_16_PATH = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js');
const { recordAndGate } = require(HOOK_MODULE_PATH);

test('without the marker, nothing is recorded and the caller is told to proceed', () => {
  const root = {};
  const allowed = recordAndGate(root, { id: 's1', seq: 1 }, 'received');
  assert.equal(allowed, true);
  assert.equal(root.__ctmStateSyncReceipts, undefined);
});

test('with the marker, receipts are appended with the documented shape', () => {
  const root = { __CTM_RENDER_TEST__: true };
  const before = Date.now();
  recordAndGate(root, { id: 's1', seq: 1 }, 'received');
  recordAndGate(root, { id: 's1', seq: 2 }, 'apply-started');
  assert.equal(root.__ctmStateSyncReceipts.length, 2);
  const [first, second] = root.__ctmStateSyncReceipts;
  assert.equal(first.id, 's1');
  assert.equal(first.seq, 1);
  assert.equal(first.disposition, 'received');
  assert.ok(first.at >= before);
  assert.equal(second.seq, 2);
  assert.equal(second.disposition, 'apply-started');
});

test('the array is capped at 5000 entries, oldest dropped first', () => {
  const root = { __CTM_RENDER_TEST__: true };
  for (let i = 0; i < 5010; i += 1) {
    recordAndGate(root, { id: 's1', seq: i }, 'received');
  }
  assert.equal(root.__ctmStateSyncReceipts.length, 5000);
  assert.equal(root.__ctmStateSyncReceipts[0].seq, 10, 'the oldest 10 entries must have been dropped');
  assert.equal(root.__ctmStateSyncReceipts[root.__ctmStateSyncReceipts.length - 1].seq, 5009);
});

test('the gate function can suppress one disposition, and the caller is told not to send', () => {
  const root = { __CTM_RENDER_TEST__: true, __ctmStateSyncReceiptGate: (disposition) => disposition !== 'superseded' };
  const allowedSuperseded = recordAndGate(root, { id: 's1', seq: 1 }, 'superseded');
  const allowedReceived = recordAndGate(root, { id: 's1', seq: 2 }, 'received');
  assert.equal(allowedSuperseded, false);
  assert.equal(allowedReceived, true);
  assert.equal(root.__ctmStateSyncReceipts.length, 1, 'only the non-suppressed disposition is recorded');
  assert.equal(root.__ctmStateSyncReceipts[0].disposition, 'received');
});

test('a gate that throws fails open (receipt still recorded and sent)', () => {
  const root = { __CTM_RENDER_TEST__: true, __ctmStateSyncReceiptGate: () => { throw new Error('boom'); } };
  const allowed = recordAndGate(root, { id: 's1', seq: 1 }, 'received');
  assert.equal(allowed, true);
  assert.equal(root.__ctmStateSyncReceipts.length, 1);
});

test('runtime-16.js actually wires the hook into _sendStateSyncFrameReceipt, gating the rest of the function', () => {
  const source = fs.readFileSync(RUNTIME_16_PATH, 'utf8');
  const fnStart = source.indexOf('function _sendStateSyncFrameReceipt(');
  assert.ok(fnStart >= 0, '_sendStateSyncFrameReceipt must still exist under this name');
  const body = source.slice(fnStart, fnStart + 1200);
  assert.match(body, /CTMStateSyncReceiptTestHook\?\.recordAndGate\(window, msg, disposition\)/);
  // The hook call must sit BEFORE the 'applied' bookkeeping and the nack send below it -- a false
  // return must skip both, not just the receipt itself (this is what lets the bites variant prove
  // a suppressed receipt surfaces as a server-side stall).
  const hookIdx = body.indexOf('CTMStateSyncReceiptTestHook');
  const appliedIdx = body.indexOf("disposition === 'applied'");
  assert.ok(hookIdx >= 0 && appliedIdx >= 0 && hookIdx < appliedIdx);
});
