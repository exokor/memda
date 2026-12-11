'use strict';

// The page-initiated viewer-link recycle.
//
// Two halves, both unit-tested here with an injected clock and no real socket:
//   * the HUB handler (lib/remote-machine-link-recycle.js) — driven through the REAL pre-dispatch
//     seam (`lib/ws-router.js` `dispatchWs`, which lib/remote-machine-link.js's `installIntercept()`
//     registers into) over the shared fixtures in tests/helpers/remote-machine-link-fixtures.js
//     (their env sets CTM_RELAY_DELIVERY_PROBE:'0', so the probe never arms here);
//   * the PAGE core (public/js/relay-recycle.js) — the pure watcher, whose clock/transport/cue sink
//     are all injected, so no case sleeps and no browser is required.
//
// Real-browser rendering is deliberately NOT covered here: it needs a hub and a box, both
// dev instances, and moves to live acceptance.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const link = require('../lib/remote-machine-link');
const recycle = require('../lib/remote-machine-link-recycle');
const { dispatchWs } = require('../lib/ws-router');
const transportState = require('../public/js/session-transport-state');
const relayRecycle = require('../public/js/relay-recycle');
const { makeDeps, fakeCtx, BOX, FakeBoxSocket } = require('./helpers/remote-machine-link-fixtures');

const SESSION = 'mirror-session-1';
const OTHER_SESSION = 'mirror-session-2';
const MIRROR = Object.freeze({ machineInstanceId: BOX, machineName: 'Box Alpha', machineId: BOX });
const RESULT_TYPE = 'relay-recycle-result';

let clock = { t: 0 };
let rows = [];

/** The fixtures' deps plus the clock and the diagnostics recorder this file reads. */
function harness(overrides = {}) {
  return makeDeps({
    now: () => clock.t,
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    mirrorFor: (id) => (id === SESSION || id === OTHER_SESSION ? MIRROR : null),
    ...overrides,
  });
}

/** Fresh module state + a configured, INSTALLED intercept for every hub case. */
function setupHub(overrides) {
  clock = { t: 10_000 };
  rows = [];
  FakeBoxSocket.reset();
  link._resetForTests(); // also clears lib/remote-machine-link-recycle.js's throttle ledger
  const h = harness(overrides);
  link.configure(h.deps);
  link.installIntercept();
  return h;
}

/** A hub page socket viewing the mirror session, with its link dialled and greeted. */
function viewerFor(ctx, sessionId = SESSION) {
  link.interceptRelay(ctx, { type: 'attach', id: sessionId });
  const viewer = link.linkFor(BOX, ctx);
  assert.ok(viewer, 'the viewer link exists');
  FakeBoxSocket.last().hello();
  return viewer;
}

const resultsTo = (page) => page.frames.filter((frame) => frame.type === RESULT_TYPE);

before(() => setupHub());
after(() => { link._resetForTests(); link.configure(null); });

// ---------------------------------------------------------------------------------------------
// The hub recycles exactly one page socket's viewer link
// ---------------------------------------------------------------------------------------------

test('the recycle closes and reopens ONLY the asking page socket link for that machine', async () => {
  setupHub();
  const a = fakeCtx('A');
  const b = fakeCtx('B');
  const linkA = viewerFor(a.ctx);
  const linkB = viewerFor(b.ctx);
  const control = link.openLink(BOX);
  assert.ok(linkB && control, 'the second viewer and the control link exist');
  assert.notEqual(linkA, linkB, 'two page sockets = two viewer links');

  const dialsBefore = FakeBoxSocket.instances.length;
  const handled = await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, reason: 'terminal_ack_gap', gapMs: 5000 });
  assert.equal(handled, true, 'the recycle is claimed by the pre-dispatch hook');

  assert.equal(linkA.closed, true, "A's stale link is closed");
  const fresh = link.linkFor(BOX, a.ctx);
  assert.ok(fresh && fresh !== linkA, 'A has a NEW viewer link');
  assert.equal(fresh.attempts, 0, 'the new link is a fresh dial (attempts 0)');
  assert.equal(fresh.closed, false, 'the new link is open');
  assert.equal(FakeBoxSocket.instances.length, dialsBefore + 1, 'exactly one new dial');

  assert.equal(linkB.closed, false, "another page socket's link is untouched");
  assert.equal(link.linkFor(BOX, b.ctx), linkB, "B still owns the same link");
  assert.equal(control.closed, false, 'the control link is untouched');
  assert.equal(link.linkFor(BOX), control, 'the control link is still the map entry');

  assert.deepEqual(resultsTo(a), [{ type: RESULT_TYPE, id: SESSION, ok: true, code: 'recycled' }], 'the reply lands on the asking socket');
  assert.deepEqual(resultsTo(b), [], 'no other page socket is answered');

  assert.deepEqual(rows.filter((row) => row.event === 'relay-recycle'), [{
    sessionId: SESSION,
    event: 'relay-recycle',
    details: { machine: BOX, gapMs: 5000, reason: 'terminal_ack_gap', priorLinkAgeMs: 0, code: 'recycled' },
  }], 'one diagnostic row naming the machine and the gap');
});

test('a viewer link that has been up for a while reports its age in the row', async () => {
  setupHub();
  const a = fakeCtx('A');
  viewerFor(a.ctx);
  clock.t += 42_000; // the link has been open 42 s
  await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  const row = rows.find((r) => r.event === 'relay-recycle');
  assert.equal(row.details.priorLinkAgeMs, 42_000);
});

// ---------------------------------------------------------------------------------------------
// The hub's throttles and codes
// ---------------------------------------------------------------------------------------------

test('the hub accepts one recycle per (machine, page socket) per 10 s and replies `throttled`', async () => {
  setupHub();
  const a = fakeCtx('A');
  viewerFor(a.ctx);

  await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  clock.t += 9000; // still inside the 10 s window
  await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  assert.deepEqual(resultsTo(a).map((r) => [r.ok, r.code]), [[true, 'recycled'], [false, 'throttled']]);

  clock.t += 2000; // 11 s after the accepted one
  await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  assert.deepEqual(resultsTo(a).map((r) => [r.ok, r.code]), [
    [true, 'recycled'], [false, 'throttled'], [true, 'recycled'],
  ], 'the window is per 10 s, not a one-shot');
});

test('the throttle is per page socket — a second socket 1 ms later is still accepted', async () => {
  setupHub();
  const a = fakeCtx('A');
  const b = fakeCtx('B');
  viewerFor(a.ctx);
  viewerFor(b.ctx);

  await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  await dispatchWs(b.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  assert.deepEqual(resultsTo(a).map((r) => r.code), ['recycled']);
  assert.deepEqual(resultsTo(b).map((r) => r.code), ['recycled']);
});

test('an unknown session is `not-mirrored` and the flag `0` is `disabled`', async () => {
  setupHub();
  const a = fakeCtx('A');
  await dispatchWs(a.ctx, { type: 'relay-recycle', id: 'ghost', gapMs: 5000 });
  assert.deepEqual(resultsTo(a), [{ type: RESULT_TYPE, id: 'ghost', ok: false, code: 'not-mirrored' }]);
  assert.deepEqual(rows.filter((r) => r.event === 'relay-recycle'),
    [{ sessionId: 'ghost', event: 'relay-recycle', details: { code: 'not-mirrored' } }],
    'the refusal is recorded too — it names the id the page asked about, with no machine to name');

  setupHub({ env: { ...harness().deps.env, CTM_RELAY_PAGE_RECYCLE: '0' } });
  const b = fakeCtx('B');
  viewerFor(b.ctx);
  const before = link.linkFor(BOX, b.ctx);
  await dispatchWs(b.ctx, { type: 'relay-recycle', id: SESSION, gapMs: 5000 });
  assert.deepEqual(resultsTo(b), [{ type: RESULT_TYPE, id: SESSION, ok: false, code: 'disabled' }]);
  assert.equal(before.closed, false, 'the flag being off means nothing is touched');
  assert.equal(link.linkFor(BOX, b.ctx), before);
});

// ---------------------------------------------------------------------------------------------
// The type never crosses to a box
// ---------------------------------------------------------------------------------------------

test('`relay-recycle` is absent from RELAY_TYPES and never reaches forward()/a box', async () => {
  setupHub();
  assert.equal(link.RELAY_TYPES.has('relay-recycle'), false, 'not a relayable type');
  assert.equal(link.RELAY_TYPES.has(RESULT_TYPE), false, 'nor is the reply');

  const a = fakeCtx('A');
  viewerFor(a.ctx);
  const before = FakeBoxSocket.instances.length;
  await dispatchWs(a.ctx, { type: 'relay-recycle', id: SESSION, reason: 'terminal_ack_gap', gapMs: 5000 });

  for (const socket of FakeBoxSocket.instances) {
    assert.equal(socket.sentTypes().includes('relay-recycle'), false, 'nothing named relay-recycle was sent to a box');
  }
  const fresh = FakeBoxSocket.instances[before];
  assert.ok(fresh, 'the recycle dialled a new link');
  assert.deepEqual(fresh.sentTypes(), [], 'the fresh dial carries no recycle frame');

  // The hook claims its own type only: every other type is left exactly as it was.
  assert.equal(recycle.interceptRecycle(a.ctx, { type: 'input', id: SESSION }, {}), false);
  assert.equal(recycle.interceptRecycle(a.ctx, { type: 'attach', id: SESSION }, {}), false);
  assert.equal(recycle.interceptRecycle(a.ctx, null, {}), false);
});

// ---------------------------------------------------------------------------------------------
// The page core's 5 s continuous gap
// ---------------------------------------------------------------------------------------------

function pageWatcher(options = {}) {
  const now = { t: 0 };
  const sent = [];
  const cues = [];
  const remote = options.remote || new Set([SESSION]);
  const watcher = relayRecycle.createRelayRecycleWatcher({
    now: () => now.t,
    send: (frame) => sent.push(frame),
    isRemoteSession: (id) => remote.has(id),
    onCue: (id, cue) => cues.push([id, cue]),
    ...options.extra,
  });
  return { now, watcher, sent, cues };
}

test('a remote session sends exactly one recycle after a 5 s CONTINUOUS gap', () => {
  const { now, watcher, sent } = pageWatcher();
  watcher.observe(SESSION, { ackSentSeq: 7, ackReceivedSeq: 7 }); // in sync
  for (const t of [1000, 2000, 3000, 4000, 5000]) {
    now.t = t;
    watcher.observe(SESSION, { ackSentSeq: 7, ackReceivedSeq: 6 });
    assert.equal(sent.length, 0, `nothing is sent before the gap has held 5 s (t=${t})`);
  }
  now.t = 6000; // the gap opened at t=1000
  watcher.observe(SESSION, { ackSentSeq: 7, ackReceivedSeq: 6 });
  assert.deepEqual(sent, [{ type: 'relay-recycle', id: SESSION, reason: 'terminal_ack_gap', gapMs: 5000 }]);

  now.t = 7000;
  watcher.observe(SESSION, { ackSentSeq: 7, ackReceivedSeq: 6 });
  assert.equal(sent.length, 1, 'a continuing gap does not re-send inside the 30 s window');
});

test('a LOCAL session never sends one, however long the gap holds', () => {
  const { now, watcher, sent } = pageWatcher({ remote: new Set() });
  for (const t of [0, 1000, 5000, 60_000, 120_000]) {
    now.t = t;
    watcher.observe(SESSION, { ackSentSeq: 9, ackReceivedSeq: 1 });
  }
  assert.deepEqual(sent, [], 'a session this hub owns is never recycled');
});

test('a gap that closes before 5 s never sends (the timer restarts)', () => {
  const { now, watcher, sent } = pageWatcher();
  now.t = 0;
  watcher.observe(SESSION, { ackSentSeq: 5, ackReceivedSeq: 4 });
  now.t = 4000;
  watcher.observe(SESSION, { ackSentSeq: 5, ackReceivedSeq: 5 }); // caught up at 4 s
  now.t = 8000;
  watcher.observe(SESSION, { ackSentSeq: 6, ackReceivedSeq: 5 }); // a NEW gap starts here
  assert.deepEqual(sent, [], 'the second gap has only held 0 s');
  now.t = 13_000;
  watcher.observe(SESSION, { ackSentSeq: 6, ackReceivedSeq: 5 });
  assert.equal(sent.length, 1, 'the new gap sends on its own 5 s mark');
});

test('steady output with an ack always in flight never recycles while confirmations advance', () => {
  const { now, watcher, sent } = pageWatcher();
  // Every sample shows sent > received (one ack outstanding), but the box confirms each one: progress.
  for (let i = 0; i <= 30; i += 1) {
    now.t = i * 500;
    watcher.observe(SESSION, { ackSentSeq: i + 1, ackReceivedSeq: i });
  }
  assert.deepEqual(sent, [], '15 s of a moving confirmation stream is not a stall');
  // The confirmations stop advancing: the 5 s clock starts at the last advance.
  for (let t = 15_500; t <= 20_000; t += 500) {
    now.t = t;
    watcher.observe(SESSION, { ackSentSeq: 33, ackReceivedSeq: 30 });
  }
  assert.equal(sent.length, 1, 'five seconds with no confirmation progress recycles once');
});

test('the page sends at most one recycle per session per 30 s', () => {
  const { now, watcher, sent } = pageWatcher();
  now.t = 0;
  watcher.observe(SESSION, { ackSentSeq: 1, ackReceivedSeq: 0 });
  now.t = 5000;
  watcher.observe(SESSION, { ackSentSeq: 1, ackReceivedSeq: 0 });
  assert.equal(sent.length, 1);
  for (const t of [10_000, 20_000, 34_999]) {
    now.t = t;
    watcher.observe(SESSION, { ackSentSeq: 1, ackReceivedSeq: 0 });
  }
  assert.equal(sent.length, 1, 'inside the 30 s window nothing more is sent');
  now.t = 35_000;
  watcher.observe(SESSION, { ackSentSeq: 1, ackReceivedSeq: 0 });
  assert.equal(sent.length, 2, 'the throttle is 30 s, not a one-shot');
});

// ---------------------------------------------------------------------------------------------
// The cue state machine (pure core)
// ---------------------------------------------------------------------------------------------

test('the cue goes up `reconnecting` on send and clears on the first frame after it', () => {
  const { now, watcher, cues } = pageWatcher();
  now.t = 0;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  now.t = 5000;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  assert.deepEqual(cues, [[SESSION, 'reconnecting']], 'the cue is immediate, not awaited');
  watcher.noteFrame(SESSION);
  assert.deepEqual(cues, [[SESSION, 'reconnecting'], [SESSION, null]]);
  assert.equal(watcher.cueOf(SESSION), null);
  watcher.noteFrame(SESSION);
  assert.equal(cues.length, 2, 'a later frame is not a second clear');
});

test('the cue clears after 15 s even with no frame (the gap closed but nothing arrived)', () => {
  const { now, watcher, cues } = pageWatcher();
  now.t = 0;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  now.t = 5000;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  now.t = 6000;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 3 }); // the ledger caught up, no frame seen yet
  now.t = 19_999;
  watcher.tick();
  assert.equal(watcher.cueOf(SESSION), 'reconnecting', 'still inside the 15 s cap');
  now.t = 20_000;
  watcher.tick();
  assert.equal(watcher.cueOf(SESSION), null, 'cleared at 15 s after the send');
  assert.deepEqual(cues, [[SESSION, 'reconnecting'], [SESSION, null]]);
});

test('if the gap still holds 5 s after the recycle the cue becomes `undelivered`', () => {
  const { now, watcher, cues } = pageWatcher();
  now.t = 0;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  now.t = 5000;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  now.t = 9999;
  watcher.tick();
  assert.equal(watcher.cueOf(SESSION), 'reconnecting');
  now.t = 10_001;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 }); // the gap is still there
  assert.deepEqual(cues, [[SESSION, 'reconnecting'], [SESSION, 'undelivered']]);
  now.t = 25_000;
  watcher.tick();
  assert.equal(watcher.cueOf(SESSION), null, 'and the episode still ends at 15 s');
});

test('a hub reply of `not-mirrored` or `disabled` takes the cue down (nothing is happening)', () => {
  const { now, watcher } = pageWatcher();
  now.t = 0;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  now.t = 5000;
  watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  assert.equal(watcher.cueOf(SESSION), 'reconnecting');
  watcher.noteResult({ type: 'relay-recycle-result', id: SESSION, ok: false, code: 'not-mirrored' });
  assert.equal(watcher.cueOf(SESSION), null);

  const second = pageWatcher();
  second.now.t = 0;
  second.watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  second.now.t = 5000;
  second.watcher.observe(SESSION, { ackSentSeq: 3, ackReceivedSeq: 0 });
  second.watcher.noteResult({ type: 'relay-recycle-result', id: SESSION, ok: true, code: 'recycled' });
  assert.equal(second.watcher.cueOf(SESSION), 'reconnecting', 'an accepted recycle keeps the cue');
});

test('the cue sentences are the shared presenter\'s, and the one-fall-back path agrees', () => {
  assert.equal(transportState.relayRecycleCueText('reconnecting', 'Box Alpha'), 'Reconnecting to Box Alpha…');
  assert.equal(transportState.relayRecycleCueText('undelivered', 'Box Alpha'), 'Keys may not have reached Box Alpha');
  assert.equal(transportState.relayRecycleCueText(null, 'Box Alpha'), '');
  // js/relay-recycle.js prefers the shared presenter and falls back to the same two sentences when a
  // page snapshot has not loaded it (it is inserted dynamically, so the order is not guaranteed).
  assert.equal(relayRecycle.cueTextFor({}, 'reconnecting', 'Box Alpha'), 'Reconnecting to Box Alpha…');
  assert.equal(relayRecycle.cueTextFor({}, 'undelivered', 'Box Alpha'), 'Keys may not have reached Box Alpha');
  assert.equal(relayRecycle.cueTextFor({ CtmSessionTransportState: transportState }, 'undelivered', 'Box Alpha'),
    'Keys may not have reached Box Alpha');
});

test('the loader is inert without a DOM (public/index.html cannot grow, so the tag is inserted at runtime)', () => {
  assert.equal(transportState.loadRelayRecycleScript(null), null);
  assert.equal(transportState.loadRelayRecycleScript({}), null);
  assert.equal(typeof relayRecycle.installRelayRecycle, 'function');
  assert.equal(relayRecycle.installRelayRecycle(null), null);
});
