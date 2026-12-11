'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
const { fingerprintRows, EMPTY_FINGERPRINT } = require('../lib/terminal-fingerprint');
const { waitFor } = require('../../../tools/wait-for');

function makeService() {
  const replies = [];
  let dispatch;
  bindHeadlessTerminalService({
    postMessage: (m) => replies.push(m),
    onMessage: (fn) => { dispatch = fn; },
  });
  return { replies, send: (m) => dispatch(m) };
}

async function waitForReply(replies, type, requestId) {
  return waitFor(() => replies.find((r) => r.type === type && r.requestId === requestId), {
    label: `${type} reply (requestId ${requestId})`,
  });
}

test('fingerprint op is deterministic for identical content', async () => {
  const { send, replies } = makeService();
  const sid = 'fp-worker-1';
  send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
  send({ type: 'feed', sessionId: sid, data: 'line one\r\nline two\r\n' });
  send({ type: 'fingerprint', sessionId: sid, requestId: 1, cols: 80, rows: 24 });
  const r1 = await waitForReply(replies, 'fingerprinted', 1);
  assert.ok(typeof r1.fp === 'string' && r1.fp.length > 0);
  assert.strictEqual(r1.cols, 80);
  assert.strictEqual(r1.rows, 24);
  send({ type: 'fingerprint', sessionId: sid, requestId: 2, cols: 80, rows: 24 });
  const r2 = await waitForReply(replies, 'fingerprinted', 2);
  assert.strictEqual(r2.fp, r1.fp);
  send({ type: 'destroy', sessionId: sid });
});

test('fingerprint changes when content changes', async () => {
  const { send, replies } = makeService();
  const sid = 'fp-worker-2';
  send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
  send({ type: 'feed', sessionId: sid, data: 'first\r\n' });
  send({ type: 'fingerprint', sessionId: sid, requestId: 1, cols: 80, rows: 24 });
  const before = await waitForReply(replies, 'fingerprinted', 1);
  send({ type: 'feed', sessionId: sid, data: 'second\r\n' });
  send({ type: 'fingerprint', sessionId: sid, requestId: 2, cols: 80, rows: 24 });
  const after = await waitForReply(replies, 'fingerprinted', 2);
  assert.notStrictEqual(after.fp, before.fp);
  send({ type: 'destroy', sessionId: sid });
});

test('fingerprint for unknown session is the EMPTY sentinel', async () => {
  const { send, replies } = makeService();
  send({ type: 'fingerprint', sessionId: 'nope', requestId: 9, cols: 80, rows: 24 });
  const r = await waitForReply(replies, 'fingerprinted', 9);
  assert.strictEqual(r.fp, EMPTY_FINGERPRINT);
});

test('worker fp equals fingerprintRows over the same viewport rows', async () => {
  const { send, replies } = makeService();
  const sid = 'fp-worker-3';
  send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
  send({ type: 'feed', sessionId: sid, data: 'alpha\r\nbravo\r\n' });
  send({ type: 'fingerprint', sessionId: sid, requestId: 1, cols: 80, rows: 24 });
  const fpReply = await waitForReply(replies, 'fingerprinted', 1);
  send({ type: 'getViewportText', sessionId: sid, requestId: 2 });
  const vt = await waitForReply(replies, 'viewport-text', 2);
  // Reconstruct the exact rowStrings array the op used: split viewport text into
  // lines and pad to `rows` length with '' (op pushes '' for missing lines).
  const rowStrings = String(vt.text).split('\n');
  while (rowStrings.length < fpReply.rows) rowStrings.push('');
  rowStrings.length = fpReply.rows;
  const expected = fingerprintRows(rowStrings, {
    cols: fpReply.cols, rows: fpReply.rows, scrollbackLen: fpReply.scrollbackLen,
  });
  assert.strictEqual(fpReply.fp, expected);
  send({ type: 'destroy', sessionId: sid });
});

test('serialize reply carries a non-empty fp equal to fingerprintRows over the viewport', async () => {
  const { send, replies } = makeService();
  const sid = 'fp-worker-serialize';
  send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
  send({ type: 'feed', sessionId: sid, data: 'charlie\r\ndelta\r\n' });
  send({ type: 'serialize', sessionId: sid, requestId: 1 });
  const ser = await waitForReply(replies, 'serialized', 1);
  assert.ok(typeof ser.fp === 'string' && ser.fp.length > 0, 'serialize reply has a non-empty fp');
  assert.notStrictEqual(ser.fp, EMPTY_FINGERPRINT);
  // Cross-check: the serialize fp must equal fingerprintRows over the same viewport
  // (mirror of the fingerprint-op cross-check). Reconstruct rowStrings from the
  // viewport text at the serialize dims.
  send({ type: 'getViewportText', sessionId: sid, requestId: 2 });
  const vt = await waitForReply(replies, 'viewport-text', 2);
  const rowStrings = String(vt.text).split('\n');
  while (rowStrings.length < ser.rows) rowStrings.push('');
  rowStrings.length = ser.rows;
  // scrollbackLen for a fresh small session is 0 (content fits the viewport).
  const expected = fingerprintRows(rowStrings, { cols: ser.cols, rows: ser.rows, scrollbackLen: 0 });
  assert.strictEqual(ser.fp, expected);
  send({ type: 'destroy', sessionId: sid });
});

test('serialize reply for unknown session carries the EMPTY fingerprint', async () => {
  const { send, replies } = makeService();
  send({ type: 'serialize', sessionId: 'nope-serialize', requestId: 7 });
  const ser = await waitForReply(replies, 'serialized', 7);
  assert.strictEqual(ser.fp, EMPTY_FINGERPRINT);
});

test('fingerprint at mismatched dims does not permanently change canonical dims', async () => {
  const { send, replies } = makeService();
  const sid = 'fp-worker-4';
  send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
  send({ type: 'feed', sessionId: sid, data: 'canonical width content\r\n' });
  // Fingerprint at a DIFFERENT width than the terminal's canonical 80.
  send({ type: 'fingerprint', sessionId: sid, requestId: 1, cols: 100, rows: 30 });
  const fpReply = await waitForReply(replies, 'fingerprinted', 1);
  // The fp was measured at the requested client dims...
  assert.strictEqual(fpReply.cols, 100);
  assert.strictEqual(fpReply.rows, 30);
  // ...but a subsequent serialize must still report the ORIGINAL canonical dims,
  // proving the probe resized back.
  send({ type: 'serialize', sessionId: sid, requestId: 2 });
  const ser = await waitForReply(replies, 'serialized', 2);
  assert.strictEqual(ser.cols, 80);
  assert.strictEqual(ser.rows, 24);
  send({ type: 'destroy', sessionId: sid });
});
