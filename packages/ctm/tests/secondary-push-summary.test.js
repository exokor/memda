'use strict';

// `_pushSecondarySnapshots` can fire many times a second while a primary is fenced --
// logging every push would itself be a storm. `_noteSecondaryPushWindow` is the pure helper
// factored out of that (async, many-deps) function so the 10 s coalescing window is testable
// without vm-slicing the whole push pipeline.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function buildContext() {
  const ctx = { Set, Map, Number, String, Date };
  vm.runInNewContext(
    `${extractFunctionSource(server, '_noteSecondaryPushWindow', { kind: 'function' }).text}\n`
      + 'this._noteSecondaryPushWindow = _noteSecondaryPushWindow;\n',
    ctx,
  );
  return ctx;
}

function makeWs() { return {}; }

test('3 pushes inside 10s produce no flush and accumulate counts', () => {
  const ctx = buildContext();
  const session = {};
  const primaryWs = makeWs();
  const otherWs = makeWs();
  const plainWs = makeWs();

  let result = ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: primaryWs }, { ws: otherWs }],
    primaryWs,
    grids: ['80x24'],
    reason: 'output',
    now: 0,
  });
  assert.equal(result.flushed, null);

  result = ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: plainWs }],
    primaryWs,
    grids: ['100x30'],
    reason: 'resize',
    now: 3000,
  });
  assert.equal(result.flushed, null);

  result = ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: primaryWs }],
    primaryWs,
    grids: ['80x24'],
    reason: 'output',
    now: 9000,
  });
  assert.equal(result.flushed, null);

  const window = session._secondaryPushWindow;
  assert.equal(window.pushes, 3);
  assert.equal(window.primaryRecipients, 2, 'primaryWs was a recipient on push 1 and push 3');
  assert.deepEqual(Array.from(window.grids).sort(), ['100x30', '80x24']);
  assert.deepEqual(Array.from(window.reasons).sort(), ['output', 'resize']);
});

test('the first push at/after 10s flushes the prior window and starts a fresh one containing only itself', () => {
  const ctx = buildContext();
  const session = {};
  const primaryWs = makeWs();

  ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: primaryWs }],
    primaryWs,
    grids: ['80x24'],
    reason: 'output',
    now: 0,
  });
  ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: primaryWs }],
    primaryWs,
    grids: ['80x24'],
    reason: 'output',
    now: 4000,
  });
  ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: primaryWs }],
    primaryWs,
    grids: ['80x24'],
    reason: 'output',
    now: 8000,
  });

  const otherWs2 = makeWs();
  const result = ctx._noteSecondaryPushWindow(session, 'sess-1', {
    recipients: [{ ws: otherWs2 }],
    primaryWs,
    grids: ['120x40'],
    reason: 'resize',
    now: 10001,
  });

  assert.ok(result.flushed, 'push landing at >= 10s must flush the PRIOR window');
  assert.equal(result.flushed.pushes, 3, 'flushed summary reflects the 3 pushes from before the flush');
  assert.equal(result.flushed.primaryRecipients, 3);
  assert.deepEqual(Array.from(result.flushed.grids), ['80x24']);
  assert.deepEqual(Array.from(result.flushed.reasons), ['output']);
  assert.equal(result.flushed.windowMs, 10001);

  // The window reset for the CURRENT (4th) push -- it must contain only that push.
  const window = session._secondaryPushWindow;
  assert.equal(window.startedAt, 10001);
  assert.equal(window.pushes, 1);
  assert.equal(window.primaryRecipients, 0);
  assert.deepEqual(Array.from(window.grids), ['120x40']);
  assert.deepEqual(Array.from(window.reasons), ['resize']);
});
