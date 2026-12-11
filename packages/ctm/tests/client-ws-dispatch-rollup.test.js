'use strict';

// The per-wire-type ws-dispatch rollup.
//
// The hub's LoAF bursts (`client-loaf-burst`, invoker `DOMWebSocket.onmessage`) are 7-8 consecutive
// onmessage scripts of ~13 ms each, and nothing anywhere said which WIRE TYPE spent that time
// (index.html's `ws.onmessage` does JSON.parse -> dispatchMessage unmeasured). ClientHealth carries
// the measurement now: `recordWsDispatch(type, ms, bytes)` accumulates per type and the 60 s flush
// sends ONE `ws-dispatch-rollup` client-diag beacon through the same `window.send` transport the
// other client rollups use.
//
// The rollup itself lives in public/js/client-ws-dispatch-rollup.js (client-health-main.js is frozen
// at 1572 lines and may only shrink); it attaches `recordWsDispatch` onto the EXISTING
// `window.ClientHealth`, which is why the page's call site is unchanged.
//
// This drives the REAL module (`require`, not source text) and reads the beacon the REAL flush
// sends. The page's two ambient seams are injected: `window.send` (the transport) and
// `requestOwnerFrame` (public/js/core/frame-slot.js's coalescing frame primitive, which the rollup
// uses so a hidden tab cannot queue one frame-close per message).

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Rollup = require('../public/js/client-ws-dispatch-rollup');

// The rollup installs its own 60 s interval on the first message. Capturing it (instead of holding a
// real one) keeps the process honest AND lets a test fire the window boundary by hand.
const scheduledIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, ms) => {
  scheduledIntervals.push({ callback, ms });
  return { unref() {} };
};

test.after(() => { globalThis.setInterval = realSetInterval; });

function withWindow(options, fn) {
  const visible = !(options && options.visible === false);
  const sent = [];
  const frames = [];
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousRequestOwnerFrame = globalThis.requestOwnerFrame;
  globalThis.window = { send: (message) => { sent.push(message); return true; } };
  globalThis.document = { visibilityState: visible ? 'visible' : 'hidden' };
  globalThis.requestOwnerFrame = (owner, key, callback) => { frames.push(callback); return 1; };
  Rollup._resetWsDispatchRollup();
  try {
    return fn({ sent, frames });
  } finally {
    Rollup._resetWsDispatchRollup();
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    if (previousRequestOwnerFrame === undefined) delete globalThis.requestOwnerFrame;
    else globalThis.requestOwnerFrame = previousRequestOwnerFrame;
  }
}

test('five dispatches inside one frame roll up per type and flush one beacon', () => {
  withWindow(undefined, ({ sent, frames }) => {
    for (let index = 0; index < 3; index += 1) Rollup.recordWsDispatch('frame', 2, 100);
    for (let index = 0; index < 2; index += 1) Rollup.recordWsDispatch('session-activity', 20, 40);

    const details = Rollup._flushWsDispatchRollup();

    assert.equal(sent.length, 1, 'exactly one beacon for the window');
    assert.equal(sent[0].type, 'client-diag');
    assert.equal(sent[0].event, 'ws-dispatch-rollup');
    assert.equal(details.msgs, 5);
    assert.equal(details.totalMs, 46);
    assert.equal(details.maxPerFrame, 5);
    assert.equal(details.windowMs, 60000);
    assert.equal(sent[0].details.msgs, 5, 'the beacon carries the rollup it owns');

    assert.equal(details.top.length, 2, 'one row per distinct type');
    assert.equal(details.top[0].type, 'session-activity');
    assert.equal(details.top[0].n, 2);
    assert.equal(details.top[0].ms, 40);
    assert.equal(details.top[0].over16, 2);
    assert.equal(details.top[0].bytes, 80);
    assert.equal(details.top[1].type, 'frame');
    assert.equal(details.top[1].n, 3);
    assert.equal(details.top[1].ms, 6);
    assert.equal(details.top[1].over16, 0);
    assert.equal(details.top[1].bytes, 300);

    assert.equal(frames.length, 1, 'one pending frame-close for the frame, not one per message');
  });
});

test('the frame boundary closes the count and the histogram buckets it', () => {
  withWindow(undefined, ({ sent, frames }) => {
    for (let index = 0; index < 8; index += 1) Rollup.recordWsDispatch('frame', 1, 10);
    assert.equal(frames.length, 1, 'the first record scheduled it and the rest coalesced');
    const closeFrame = frames.shift();
    closeFrame(); // the browser's frame boundary

    Rollup.recordWsDispatch('frame', 1, 10);
    Rollup.recordWsDispatch('frame', 1, 10);

    const details = Rollup._flushWsDispatchRollup();

    assert.equal(details.msgs, 10);
    assert.equal(details.maxPerFrame, 8);
    assert.deepEqual(details.perFrame, { '1': 0, '2-3': 1, '4-7': 0, '8+': 1 });
    assert.equal(details.top[0].n, 10);
    assert.equal(sent.length, 1);
  });
});

test('an idle window is silent and resets its counters', () => {
  withWindow(undefined, ({ sent }) => {
    assert.equal(Rollup._flushWsDispatchRollup(), null);
    assert.equal(sent.length, 0);
    Rollup.recordWsDispatch('frame', 1, 10);
    assert.equal(Rollup._flushWsDispatchRollup().msgs, 1);
    assert.equal(Rollup._flushWsDispatchRollup(), null, 'the flush reset the counters');
    assert.equal(sent.length, 1);
  });
});

test('a window recorded entirely while hidden, and still hidden at flush, is not beaconed', () => {
  withWindow({ visible: false }, ({ sent }) => {
    Rollup.recordWsDispatch('frame', 5, 10);
    assert.equal(Rollup._flushWsDispatchRollup(), null);
    assert.equal(sent.length, 0);
  });
});

test('the rollup flushes on its own 60 s cadence once a message arrives', () => {
  withWindow(undefined, ({ sent }) => {
    Rollup.recordWsDispatch('frame', 3, 10);
    assert.equal(scheduledIntervals.length, 1, 'one interval for the page, armed on the first message');
    assert.equal(scheduledIntervals[0].ms, 60000);

    scheduledIntervals[0].callback();

    assert.equal(sent.length, 1);
    assert.equal(sent[0].event, 'ws-dispatch-rollup');
    assert.equal(sent[0].details.msgs, 1);

    scheduledIntervals[0].callback();
    assert.equal(sent.length, 1, 'an idle window adds no beacon');
  });
});

test('bytes stay per type and a type count over the cap folds into other', () => {
  withWindow(undefined, ({ sent }) => {
    Rollup.recordWsDispatch('frame', 1, 5);
    Rollup.recordWsDispatch('frame', 9, 7);
    for (let index = 0; index < 200; index += 1) Rollup.recordWsDispatch(`synthetic-${index}`, 1, 1);

    const details = Rollup._flushWsDispatchRollup();

    assert.equal(sent.length, 1);
    assert.equal(details.msgs, 202);
    assert.equal(details.top.length, 12, 'the beacon carries at most twelve rows');
    const other = details.top.find((row) => row.type === 'other');
    assert.ok(other, 'the overflow bucket is reported');
    // The 64-type cap holds 'frame' plus synthetic-0..62; every later type folds into 'other'.
    assert.equal(other.n, 202 - 65);
    assert.equal(other.bytes, 202 - 65);
    const frame = details.top.find((row) => row.type === 'frame');
    assert.equal(frame.bytes, 12);
    assert.equal(frame.max, 9);
  });
});

test('the module attaches its recordWsDispatch onto the existing window.ClientHealth', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'client-ws-dispatch-rollup.js'), 'utf8');

  // The page's `window` IS its global, so the sandbox models the page: the UMD wrapper resolves
  // `window` as its root (falling back to `globalThis` only in a plain node require), and the
  // module's beacon goes out through `window.send` from there. client-health-main.js is loaded
  // first, so this pins the contract index.html's `window.ClientHealth?.recordWsDispatch?.(...)`
  // call site depends on.
  const sent = [];
  const win = {
    ClientHealth: { recordWake() {} },
    send: (message) => { sent.push(message); return true; },
  };
  const sandbox = { window: win };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  assert.equal(typeof win.ClientHealth.recordWsDispatch, 'function');
  assert.equal(win.ClientHealth.recordWsDispatch, win.ClientWsDispatchRollup.recordWsDispatch,
    'the page keeps its one ClientHealth namespace');

  win.ClientHealth.recordWsDispatch('frame', 2, 100);
  const details = win.ClientWsDispatchRollup._flushWsDispatchRollup();
  assert.equal(details.msgs, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].event, 'ws-dispatch-rollup');
});
