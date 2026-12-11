'use strict';

// Every lost-ack recovery is reported.
//
// Two halves, both driven against production source:
//   1. lib/state-sync/frame-emitter.js's `sweepStalledInFlight` (pure/injectable: fake extractGrid,
//      fake send, injected clock) must call `opts.onRecovered(id, {...})` exactly once per
//      recovered delivery, with the in-flight kind and age captured BEFORE the slot is cleared, and
//      a throwing hook must not break the recovery.
//   2. lib/headless-term-service.js is a worker module (it loads @xterm/headless and starts PTY
//      machinery), so its `_noteInflightRecovered` reporter is extracted by name and run in a `vm`
//      context with `postMessage` and a pinned `Date` — the same idiom
//      tests/ws-message-rate-limited-diagnostic.test.js uses for server.js. The report must be
//      throttled per session per 30 s and carry the count accumulated in the window.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { extractFunctionSource } = require('./helpers/source-slice');

const grid = (...rows) => ({ cols: 10, rows: rows.length, rowAnsi: rows, cursor: { row: 1, col: 1, visible: true } });
const C1 = { clientId: 'c1', socketGeneration: 1 };
const BLANK_GRID = { cols: 10, rows: 1, rowAnsi: [''], cursor: { row: 1, col: 1, visible: true } };

function harness(scriptedGrids) {
  const sent = [];
  let t = 1000;
  let gi = -1;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : scriptedGrids[Math.min(gi, scriptedGrids.length - 1)]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
  });
  em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration });
  gi = 0;
  return { em, sent, setGrid: (i) => { gi = i; }, advance: (ms) => { t += ms; }, now: () => t };
}

/** Keyframe (acked), then a DELTA left in flight past stallMs -- the shape under test. */
function stalledDeltaHarness() {
  const h = harness([grid('a', 'x'), grid('a', 'y')]);
  h.em.onMirrorUpdated('s', {});   // keyframe seq 1
  h.em.onAck('s', 1, C1);
  h.setGrid(1);
  h.advance(20);
  h.em.onMirrorUpdated('s', {});   // delta seq 2, never acked
  h.advance(3001);
  return h;
}

function collector() {
  const calls = [];
  return { calls, onRecovered: (id, info) => calls.push({ id, info: { ...info } }) };
}

test('an in-flight delta older than stallMs calls onRecovered exactly once, naming the kind, the age and the stall', () => {
  const h = stalledDeltaHarness();
  const { calls, onRecovered } = collector();

  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000, onRecovered }), 1, 'the delivery is recovered');

  assert.equal(calls.length, 1, 'exactly one onRecovered call per recovered delivery');
  assert.equal(calls[0].id, 's');
  assert.equal(calls[0].info.inFlightKind, 'delta', 'the KIND of the frame the sweep gave up on');
  // The reported stall is the per-delivery one actually used — the harness acked seq 1, so this
  // delivery has an RTT sample and sits at the 250 ms floor, not the 3000 ms ceiling.
  assert.equal(calls[0].info.stallMs, 250);
  assert.equal(calls[0].info.hidden, false);
  assert.ok(calls[0].info.inFlightAgeMs > calls[0].info.stallMs,
    `the age captured before the slot was cleared is past the stall (${calls[0].info.inFlightAgeMs}ms)`);
});

test('a fresh in-flight frame is not swept, so onRecovered is never called for it', () => {
  const h = stalledDeltaHarness();
  h.advance(-3000); // back to 21 ms of in-flight age
  const { calls, onRecovered } = collector();

  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000, onRecovered }), 0);
  assert.equal(calls.length, 0);
});

test('the hidden branch (no viewers) reports hidden:true and still re-sends nothing', () => {
  const h = stalledDeltaHarness();
  const sentBefore = h.sent.length;
  const { calls, onRecovered } = collector();

  assert.equal(h.em.sweepStalledInFlight(h.now(), { stallMs: 3000, hasViewers: () => false, onRecovered }), 0,
    'a hidden session recovers nothing on the wire');
  assert.equal(h.sent.length, sentBefore, 'nothing is re-sent to a hidden session');
  assert.equal(calls.length, 1, 'the recovery is still reported — that is the point');
  assert.deepEqual({ ...calls[0], info: { ...calls[0].info, inFlightAgeMs: undefined } }, {
    id: 's',
    info: { inFlightKind: 'delta', inFlightAgeMs: undefined, stallMs: 250, hidden: true },
  });
  assert.ok(calls[0].info.inFlightAgeMs > calls[0].info.stallMs, 'the age is still the captured span');
});

test('a throwing onRecovered never breaks the recovery', () => {
  const h = stalledDeltaHarness();
  const sentBefore = h.sent.length;
  let calls = 0;

  let recovered = 0;
  assert.doesNotThrow(() => {
    recovered = h.em.sweepStalledInFlight(h.now(), {
      stallMs: 3000,
      onRecovered: () => { calls += 1; throw new Error('diagnostics hook blew up'); },
    });
  }, 'a hook fault must never escape the sweep');

  assert.equal(calls, 1, 'the hook was still called');
  assert.equal(recovered, 1, 'and the recovery it was told about really happened');
  assert.equal(h.sent.length, sentBefore + 1, 'the forced keyframe went out anyway');
});

// ---------------------------------------------------------------------------------------------
// The worker-side reporter (extracted from lib/headless-term-service.js)
// ---------------------------------------------------------------------------------------------

const WORKER_PATH = path.resolve(__dirname, '..', 'lib', 'headless-term-service.js');
const WORKER_SOURCE = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(WORKER_PATH));

function reporterBlockSource() {
  const fn = extractFunctionSource(WORKER_SOURCE, '_noteInflightRecovered', { kind: 'function', sourcePath: WORKER_PATH });
  const start = WORKER_SOURCE.indexOf('const STATE_SYNC_INFLIGHT_RECOVERED_THROTTLE_MS');
  assert.ok(start > 0, 'headless-term-service.js must declare the throttle constant');
  assert.ok(start < fn.start, 'the throttle const must be declared above _noteInflightRecovered');
  return WORKER_SOURCE.slice(start, fn.end);
}

function buildReporter() {
  const posts = [];
  let t = 5_000_000;
  const context = {
    // The message is minted inside the vm realm; re-home it so a strict deepEqual compares values.
    postMessage: (message) => posts.push({ ...message }),
    Date: { now: () => t },
  };
  vm.runInNewContext(`${reporterBlockSource()}\nthis.note = _noteInflightRecovered;`, context);
  return { posts, note: context.note, advance: (ms) => { t += ms; } };
}

const RECOVERY = Object.freeze({ inFlightKind: 'delta', inFlightAgeMs: 3021, stallMs: 3000, hidden: false });

test('the worker reports the first recovery immediately, then throttles per session per 30 s with the accumulated count', () => {
  const { posts, note, advance } = buildReporter();

  note('s1', RECOVERY);
  assert.equal(posts.length, 1, 'the first recovery reports immediately (no 30 s wait to see it)');
  assert.deepEqual(posts[0], {
    type: 'state-sync-inflight-recovered',
    sessionId: 's1',
    count: 1,
    inFlightKind: 'delta',
    lastInFlightAgeMs: 3021,
    stallMs: 3000,
    hiddenCount: 0,
  });

  note('s1', RECOVERY);
  note('s1', { ...RECOVERY, inFlightAgeMs: 4100, hidden: true });
  assert.equal(posts.length, 1, 'recoveries inside the window are counted, never re-reported');

  advance(30_000);
  note('s1', { ...RECOVERY, inFlightAgeMs: 5000 });
  assert.equal(posts.length, 2, 'the next window reports exactly once');
  assert.deepEqual(posts[1], {
    type: 'state-sync-inflight-recovered',
    sessionId: 's1',
    count: 3,
    inFlightKind: 'delta',
    lastInFlightAgeMs: 5000,
    stallMs: 3000,
    hiddenCount: 1,
  }, 'the report carries the window accumulation, the last frame details and how many were hidden');

  note('s2', RECOVERY);
  assert.equal(posts.length, 3, 'a different session has its own window');
  assert.equal(posts[2].sessionId, 's2');
  assert.equal(posts[2].count, 1);

  note('', RECOVERY);
  assert.equal(posts.length, 3, 'an empty session id is a no-op');
});

test('the sweep call site wires onRecovered to the reporter, and main records the reported fields', () => {
  const sweep = WORKER_SOURCE.slice(WORKER_SOURCE.indexOf('_stateSyncEmitter.sweepStalledInFlight'));
  assert.match(sweep, /onRecovered: \(id, info\) => _noteInflightRecovered\(id, info\)/,
    'the sweep passes every recovery to the worker reporter');

  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const handler = server.slice(server.indexOf("msg.type === 'state-sync-inflight-recovered'"));
  assert.ok(handler.length > 0, 'server.js must handle the worker report');
  for (const field of ['count', 'inFlightKind', 'lastInFlightAgeMs', 'stallMs', 'hiddenCount']) {
    assert.match(handler.slice(0, 600), new RegExp(`${field}: Number\\(|${field}: String\\(`),
      `the durable row must carry ${field}`);
  }
});
