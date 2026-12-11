'use strict';

// The hub-side LINK REFRESH after a host suspension.
//
//   *  A link with a pending reconnect timer and attempts=6: resume → the timer is cleared, the
//      dial happens NOW, attempts=0. A ready link → the socket that lived through the sleep is
//      force-reconnected, and the next backoff starts over at the BASE. A closed link is untouched.
//   *  Every successful open logs one `[machine-link] open id=<id> attempts=<n>` line (a resume
//      line minus an open line is the dial's latency, which is the only link measurement the census
//      has today).
//   *  A storm of 20 resumes (clock thrash) still leaves ONE live link per key and no duplicate
//      dial — a wake storm must not multiply sockets or timers.
//
// No wall clock, no real timer and no network: the injected timer harness owns every timer and
// `FakeBoxSocket` is the box. The resume itself is delivered by calling the exported
// `refreshLinksOnResume(deps)` directly (the detector that calls it in production is proved in
// tests/host-suspend-watch.test.js), so these cases are CAUSAL — a resume in, a dial out — and never
// a duration bound (tools/test-timing-lint.js TM-2).

// @test-inputs: ../lib/remote-machine-link.js ../lib/remote-machine-link-helpers.js ../lib/host-suspend-watch.js ../lib/restore-prepare-retry.js ../lib/remote-machine-link/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const link = require('../lib/remote-machine-link');
const { FakeBoxSocket, makeDeps, fakeCtx, BOX, BOX_URL } = require('./helpers/remote-machine-link-fixtures');
// The BOX's own de-dup, used by the meta-test below — the real module, not a re-implementation
// (`_restoreStartTimer`, lib/restore-prepare-retry.js:39).
const { createScheduleDeferredRestoreStart } = require('../lib/restore-prepare-retry');

const BOX2 = 'box-2';
const BASE_JITTER_MS = 250; // random()=0.5 on the 500 ms base: the FIRST backoff step, not attempt 6's

/** Two registered, reachable machines and the injected timers, with the module's link map dropped. */
function setup(overrides = {}) {
  FakeBoxSocket.reset();
  link._resetForTests();
  const { deps, timers } = makeDeps({
    machineRow: (id) => ((id === BOX || id === BOX2)
      ? { instanceId: id, displayName: id, url: BOX_URL, enabled: true, health: 'reachable' }
      : null),
    ...overrides,
  });
  return { deps, timers };
}

/** Sockets the box still holds open: neither terminated by a force-reconnect nor closed by a drop. */
function liveSockets() {
  return FakeBoxSocket.instances.filter((socket) => !socket.terminated && !socket.closed);
}

test.afterEach(() => { FakeBoxSocket.reset(); link._resetForTests(); });

test('a resume clears the pending reconnect timer and dials NOW, resetting attempts', () => {
  const { deps, timers } = setup();
  const l = link.openLink(BOX, deps);
  const dialsBefore = FakeBoxSocket.instances.length;

  FakeBoxSocket.last().close(); // the box went away while the hub was asleep: a backoff is pending
  assert.equal(timers.pendingTimeoutDelays().length, 1, 'one reconnect timer is armed (the sleep stranded it)');
  l.attempts = 6; // ... and the backoff had already grown

  assert.equal(link.refreshLinksOnResume(deps), 1, 'the resume refreshed exactly one link');

  assert.deepEqual(timers.pendingTimeoutDelays(), [], 'the stranded timer is cleared, not waited out');
  assert.equal(FakeBoxSocket.instances.length, dialsBefore + 1, 'the link dialled immediately');
  assert.equal(l.socket, FakeBoxSocket.last(), 'the new dial owns the link');
  assert.equal(l.reconnectTimer, null, 'no timer survives the wake');
  assert.equal(l.attempts, 0, 'the wake is a fresh start');
});

test('a READY link is force-reconnected and its next backoff starts over at the base', () => {
  const { deps, timers } = setup();
  const l = link.openLink(BOX, deps);
  const first = FakeBoxSocket.last();
  first.hello();
  assert.equal(l.ready, true, 'the box handshake completed');
  l.attempts = 6;
  const dialsBefore = FakeBoxSocket.instances.length;

  assert.equal(link.refreshLinksOnResume(deps), 1);

  assert.equal(first.terminated, true, 'the socket that lived through the sleep is not trusted');
  assert.equal(l.ready, false, 'the link is re-dialing');
  // `_forceReconnect` is the heartbeat's own path (retire the socket, regenerate, re-dial through the
  // backoff), so the new dial is armed — and armed at the BASE, which is the causal proof of the
  // reset: attempt 6 would have jittered to 0.5 × 30 s instead.
  assert.equal(FakeBoxSocket.instances.length, dialsBefore, 'the redial is armed, not taken in the same tick');
  assert.deepEqual(timers.pendingTimeoutDelays(), [BASE_JITTER_MS], 'the fresh dial backs off from attempt 0');

  timers.fireNextTimeout(); // ... and it really dials, without waiting for the 15 s heartbeat
  assert.equal(FakeBoxSocket.instances.length, dialsBefore + 1, 'one dial, on the next timer');
  assert.equal(l.socket, FakeBoxSocket.last());
  assert.equal(l.attempts, 1, 'this dial is itself a first attempt');
});

test('a closed link is untouched, and an idle one has nothing to refresh', () => {
  const { deps, timers } = setup();
  const l = link.openLink(BOX, deps);
  FakeBoxSocket.last().hello();
  l.attempts = 4;
  const dialsBefore = FakeBoxSocket.instances.length;

  link.closeLink(l); // the production release path: the link leaves the map
  assert.equal(l.closed, true);
  assert.equal(link.refreshLinksOnResume(deps), 0, 'nothing to refresh');
  assert.equal(FakeBoxSocket.instances.length, dialsBefore, 'no dial');
  assert.equal(l.attempts, 4, 'a closed link is not even touched by the attempts reset');
  assert.deepEqual(timers.pendingTimeoutDelays(), [], 'and it arms nothing');

  // The defensive half of the same guard: a closed link still IN the map (the module checks this
  // itself wherever a link is closed from inside a callback) is skipped too.
  const second = link.openLink(BOX2, deps);
  FakeBoxSocket.last().hello();
  second.attempts = 4;
  second.closed = true;
  assert.equal(link.refreshLinksOnResume(deps), 0, 'a closed link in the map is skipped');
  assert.equal(second.attempts, 4);
  assert.equal(FakeBoxSocket.instances.length, dialsBefore + 1, 'no dial for the closed link');
});

test('a successful open logs one [machine-link] open line with the attempts it cost', (t) => {
  // Pins today's "reset ON the hello" — the CTM_LINK_QUALITY_ADAPT=0 path. With the flag on the reset
  // waits for 10 s of stable link, pinned by the link-quality cases at the end of this file.
  const prevAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  t.after(() => { if (prevAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevAdapt; });
  const lines = [];
  const { deps } = setup({ log: { warn() {}, log: (line) => lines.push(line) } });
  const l = link.openLink(BOX, deps);
  const socket = FakeBoxSocket.last();

  socket.hello();
  assert.deepEqual(lines, [`[machine-link] open id=${BOX} kind=control attempts=0`], 'a first-try open costs no attempt');

  l.attempts = 3; // a reconnect that took three backoff steps
  l.ready = false;
  socket.hello();
  assert.deepEqual(lines.slice(1), [`[machine-link] open id=${BOX} kind=control attempts=3`], 'the line carries the cost, before the reset');
  assert.equal(l.attempts, 0, 'the reset still follows the line');
});

test('meta (under abuse): a storm of 20 resumes leaves ONE live link per key and no duplicate dial', () => {
  const { deps, timers } = setup();
  // Link A: dropped by the box → its reconnect timer is pending when the host wakes.
  const a = link.openLink(BOX, deps);
  FakeBoxSocket.last().close();
  a.attempts = 6;
  // Link B: ready, on a different key.
  const b = link.openLink(BOX2, deps);
  FakeBoxSocket.last().hello();
  b.attempts = 6;
  const dialsBefore = FakeBoxSocket.instances.length;

  for (let step = 0; step < 20; step += 1) {
    link.refreshLinksOnResume(deps);
    assert.equal(link.listLinks().length, 2, `a resume never mints a link (step ${step})`);
    assert.ok(liveSockets().length <= 2, `never more than one live socket per key (step ${step})`);
    assert.ok(timers.pendingTimeoutDelays().length <= 2, `never more than one reconnect timer per key (step ${step})`);
  }

  assert.equal(link.linkFor(BOX), a, 'the same link object is still the machine’s');
  assert.equal(link.linkFor(BOX2), b);
  assert.equal(FakeBoxSocket.instances.length, dialsBefore + 2, '20 resumes dialled each link exactly ONCE');
  assert.equal(liveSockets().length, 2, 'one live socket per key');
  assert.deepEqual(timers.pendingTimeoutDelays(), [], 'and no timer is left armed by the storm');
});

// ---------------------------------------------------------------------------------------------
// The hub WAKES a `deferred` remote session when its view opens.
//
// The viewer link's open sent {type:'attach',id} + {type:'keyframe-req',…} and nothing else, and
// the box answers a BARE attach with `session-restore-deferred{starting:false}` — its gate bails on
// `!msg.autoStartRestore` (server/parts/35-cached-snapshot.js:778), while the browser's own waking
// attach is dropped at the hop (lib/remote-machine-link.js:1212, deliberately). `wake` is the one
// shape that resumes a deferred session unconditionally (lib/ws/lifecycle.js:326 →
// server/parts/26-record-lifecycle.js:334 → server/parts/54-start-deferred.js:26) and the product's
// own Resume button already sends it (public/js/terminal/runtime-01.js:225). The wake frame is added as the third
// frame of the attach bundle; nothing else moves.
//
// Hermetic, like the rest of this file: an injected WebSocket, injected timers, an injected mirror
// lookup, no db.js / server.js, no port.
// ---------------------------------------------------------------------------------------------

const MIRROR = 'A';

/** A hub tab plus deps where `A` is a mirror on BOX and every other id is LOCAL (no mirror entry). */
function wakeSetup() {
  FakeBoxSocket.reset();
  link._resetForTests();
  const { deps } = makeDeps({
    mirrorFor: (id) => (id === MIRROR ? { machineInstanceId: BOX, machineName: 'Box Alpha' } : null),
  });
  return { deps, tab: fakeCtx('tab-wake') };
}

/** Open `A` on the tab's viewer link and complete the box handshake; returns the box socket. */
function openMirrorView(tab, deps) {
  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: [MIRROR], activeId: MIRROR }, deps), true,
    'the mirror id is relayed (the local-wins rule does not apply to it)');
  const socket = FakeBoxSocket.last();
  socket.hello();
  return socket;
}

test('a viewer-link open for a mirrored session sends attach + keyframe-req + wake, in that order', () => {
  const { deps, tab } = wakeSetup();
  const socket = openMirrorView(tab, deps);

  assert.deepEqual(socket.sent.map((f) => f.type), ['client-info', 'attach', 'keyframe-req', 'wake', 'view'],
    'the wake rides the attach bundle; client-info precedes it and the full-set view replay follows (both unchanged)');
  for (const frame of socket.sent.slice(1, 4)) assert.equal(frame.id, MIRROR, 'every attach-bundle frame names the viewed session');
  assert.deepEqual(socket.sent[3], { type: 'wake', id: MIRROR }, 'the exact frame the box wakes on');
});

test('(hub half): repeated opens of one session re-send the SAME single wake and never dial a second link', () => {
  const { deps, tab } = wakeSetup();
  for (let step = 0; step < 5; step += 1) {
    assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: [MIRROR], activeId: MIRROR }, deps), true, `open ${step}`);
  }
  assert.equal(FakeBoxSocket.instances.length, 1, 'one viewer link per hub socket, however many opens (no hub-side guard is added)');

  const socket = FakeBoxSocket.last();
  socket.sent.length = 0;
  socket.hello();

  assert.deepEqual(socket.sent.filter((f) => f.type === 'wake'), [{ type: 'wake', id: MIRROR }],
    'the hello replay re-attaches each viewer exactly once — five opens do not multiply the wake');
});

test('(box half, meta): delivering that wake N times starts exactly ONE restore — the box de-dups', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starts = [];
  const session = { id: 's-wake', _restoreDeferred: true };
  // The REAL box-side scheduler (`_restoreStartTimer`, lib/restore-prepare-retry.js:39) with the
  // activation it guards stubbed: the de-dup under test is its own bail, never a hub-side guard.
  const start = createScheduleDeferredRestoreStart({
    getSession: (id) => (id === session.id ? session : null),
    startDeferredRestoreSession: (s) => { starts.push(s.id); return Promise.resolve(true); },
  });

  const { deps, tab } = wakeSetup();
  const socket = openMirrorView(tab, deps);
  const wakes = socket.sent.filter((f) => f.type === 'wake');
  assert.equal(wakes.length, 1, 'one wake crossed the hop');
  // Replay the box's own receipt of that frame a burst of times (a re-dial burst / a user mashing
  // the tab), then let the armed timer run.
  for (let step = 0; step < 5; step += 1) {
    assert.equal(start(session, { source: 'remote-activate' }), true, `receipt ${step} is claimed, not dropped`);
  }
  t.mock.timers.tick(0);

  assert.deepEqual(starts, ['s-wake'], 'five receipts, exactly ONE activation start');
  assert.equal(session._restoreStartTimer, null, 'the armed timer is consumed, not left to fire twice');
});

test('(guard inventory): BOTH named de-dup mechanisms are the box\'s, and the hub added no third', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const startDeferred = read('server/parts/54-start-deferred.js');
  const prepareRetry = read('lib/restore-prepare-retry.js');

  assert.match(startDeferred, /if \(session\._activationStartPromise\) \{/,
    'the single lazy-resume entry point still coalesces onto the in-flight promise (54-start-deferred.js:36-38)');
  assert.match(startDeferred, /session\._activationStartPromise = pending;/,
    'and records it, so every later caller joins the SAME attempt');
  assert.match(prepareRetry, /if \(session\._restoreStarting \|\| session\._restoreStartTimer\)/,
    'the armed-timer bail is still the other half (lib/restore-prepare-retry.js:39)');

  // The hub half of this change is an EMISSION only: no wake-once ledger, no second guard.
  const helpers = read('lib/remote-machine-link-helpers.js');
  assert.match(helpers, /function upstreamAttachFrames\(sessionId, reason\) \{/, 'the bundle is built fresh per attach');
  assert.doesNotMatch(helpers, /wakeSent|wakeOnce|_wakeDedupe/, 'and carries no once-state of its own');
});

test('a LOCAL session id is never relayed — no dial, no wake (the local-wins rule, untouched)', () => {
  const { deps, tab } = wakeSetup();

  assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ['L'], activeId: 'L' }, deps), false,
    'an all-local declaration stays with the local handler');
  assert.equal(link.interceptRelay(tab.ctx, { type: 'wake', id: 'L' }, deps), false, 'a local wake is the local handler’s too');
  assert.deepEqual(FakeBoxSocket.instances, [], 'no upstream link is dialled for a local id');
  assert.deepEqual(tab.frames, [], 'and the browser is answered nothing by the relay');
});

test('typing into the session still crosses the hop verbatim (the other wake shape, unchanged)', () => {
  const { deps, tab } = wakeSetup();
  const socket = openMirrorView(tab, deps);
  socket.sent.length = 0;

  const keystroke = { type: 'input', id: MIRROR, data: 'h' };
  assert.equal(link.interceptRelay(tab.ctx, keystroke, deps), true, 'input is relayed as before');

  assert.deepEqual(socket.sent, [keystroke], 'byte-for-byte: an input frame with no socketGeneration is never rewritten');
});

// =============================================================================================
// Link-quality: liveness is "no inbound for 45 s", and the backoff ladder resets only after 10 s stable.
// Every timer runs on a VIRTUAL clock that fires in due order as the test advances it (no sleeps, no
// duration bounds — TM-2); the box is a FakeBoxSocket that answers pings on that clock, FIFO.
// =============================================================================================

const health = require('../lib/relay-upstream-health');
const lq = require('../lib/link-quality');
const lqWiring = require('../lib/link-quality-wiring');

function virtualTime(start = 5_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const add = (fn, ms, every) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, every, order: id }); return id; };
  return {
    now: () => now,
    setTimeoutFn: (fn, ms) => add(fn, ms, 0),
    clearTimeoutFn: (id) => { timers.delete(id); },
    setIntervalFn: (fn, ms) => add(fn, ms, Math.max(1, Number(ms) || 1)),
    clearIntervalFn: (id) => { timers.delete(id); },
    advanceTo(t) {
      for (;;) {
        let nextId = null;
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at > t) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order)) { next = timer; nextId = id; }
        }
        if (!next) break;
        now = next.at;
        if (next.every) { next.at += next.every; next.order = ++seq; } else timers.delete(nextId);
        next.fn();
      }
      now = Math.max(now, t);
    },
    advance(ms) { this.advanceTo(now + ms); },
    pendingTimeoutDelays: () => [...timers.values()].filter((x) => !x.every).map((x) => x.at - now),
  };
}

/** Flag + module state for one link-quality case; restored by t.after. */
function lqCase(t, adapt = '1') {
  const prev = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = adapt;
  lq._resetForTests();
  lqWiring._resetForTests();
  health.resetForTests();
  t.after(() => {
    if (prev === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prev;
    lq._resetForTests();
    lqWiring._resetForTests();
  });
}

function vtDeps(vt, lines, extra = {}) {
  return setup({
    now: vt.now,
    setTimeoutFn: vt.setTimeoutFn,
    clearTimeoutFn: vt.clearTimeoutFn,
    setIntervalFn: vt.setIntervalFn,
    clearIntervalFn: vt.clearIntervalFn,
    log: { warn() {}, log: (line) => lines.push(line) },
    ...extra,
  }).deps;
}

const reconnectReasons = (lines) => lines.filter((l) => l.startsWith('[machine-link] reconnect id=')).map((l) => /reason=(\S+)/.exec(l)[1]);

test('link-quality: no inbound for 45 000 ms reconnects with reason inbound-dead (before the ping-miss rule)', (t) => {
  lqCase(t);
  const vt = virtualTime();
  const lines = [];
  const deps = vtDeps(vt, lines);
  const t0 = vt.now();
  link.openLink(BOX, deps);
  FakeBoxSocket.last().hello(); // the last inbound frame; the fake box never pongs
  vt.advanceTo(t0 + 44_999);
  assert.deepEqual(reconnectReasons(lines), [], 'alive until 45 s of silence');
  vt.advanceTo(t0 + 45_000); // the third 15 s heartbeat tick
  assert.deepEqual(reconnectReasons(lines), ['inbound-dead'], 'one reconnect, named inbound-dead');
});

test('link-quality: inbound every 1 s and pongs at 6 s never reconnect in 10 minutes', (t) => {
  lqCase(t);
  const vt = virtualTime();
  const lines = [];
  class SixSecondBox extends FakeBoxSocket {
    ping(data) { super.ping(); const payload = data === undefined ? '' : String(data); vt.setTimeoutFn(() => this.emit('pong', Buffer.from(payload)), 6000); }
  }
  const deps = vtDeps(vt, lines, { WebSocket: SixSecondBox, env: { CTM_INSTANCE_TAG: 'ctm-hub' } }); // probe ON
  const l = link.openLink(BOX, deps);
  FakeBoxSocket.last().frame({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' }, relayInputDedupe: 1 });
  const tab = fakeCtx('tab-lq');
  link.viewSession(l, 'S1', tab.ctx, deps);
  const t0 = vt.now();
  for (let at = t0 + 1000; at <= t0 + 600_000; at += 1000) {
    vt.advanceTo(at);
    FakeBoxSocket.last().frame({ type: 'chatter', id: 'S1' });
    if (at % 2000 === 0) link.forward(l, { type: 'input', id: 'S1', data: 'k' }, tab.ctx, deps);
  }
  assert.deepEqual(reconnectReasons(lines), [], 'zero reconnects in 10 min');
  assert.equal(FakeBoxSocket.instances.length, 1, 'one dial');
  assert.ok(lq.peek(BOX).snapshot().samples > 50, 'the 6 s pongs were measured, not punished');
});

/** Dial, hello, then the box drops the socket (1006) — `killAfterMs` after each hello. */
function flapStorm(t, { adapt, random, durationMs, killAfterMs = 200 }) {
  lqCase(t, adapt);
  const vt = virtualTime();
  const lines = [];
  const deps = vtDeps(vt, lines, { random: () => random });
  const ceilings = [];
  const l = link.openLink(BOX, deps);
  const t0 = vt.now();
  let seen = 0;
  const serve = () => {
    while (seen < FakeBoxSocket.instances.length) {
      const socket = FakeBoxSocket.instances[seen++];
      socket.hello();
      vt.setTimeoutFn(() => {
        const attempts = l.attempts;
        socket.emit('close', 1006, Buffer.from(''));
        ceilings.push(Math.min(30000, 500 * (2 ** attempts)));
      }, killAfterMs);
    }
  };
  for (let at = t0; at <= t0 + durationMs; at += 50) { vt.advanceTo(at); serve(); }
  return { dials: FakeBoxSocket.instances.length, ceilings, l, vt, lines };
}

test('link-quality: attempts survives the hello until 10 s open; three kills within 10 s give ceilings 500, 1000, 2000 ms', (t) => {
  const storm = flapStorm(t, { adapt: '1', random: 1, durationMs: 4000 });
  assert.deepEqual(storm.ceilings.slice(0, 3), [500, 1000, 2000], 'the ladder climbs across hellos');

  // A link that stays open 10 s resets the ladder (lazily, at the next heartbeat or reconnect).
  FakeBoxSocket.reset();
  link._resetForTests();
  lqWiring._resetForTests();
  const vt = virtualTime();
  const deps = vtDeps(vt, [], { random: () => 1 });
  const l = link.openLink(BOX, deps);
  l.attempts = 3;
  FakeBoxSocket.last().hello();
  assert.equal(l.attempts, 3, 'the hello does NOT reset the ladder');
  vt.advance(9_999);
  FakeBoxSocket.last().emit('close', 1006, Buffer.from(''));
  assert.deepEqual(vt.pendingTimeoutDelays(), [4000], 'open 9.999 s: attempt 3 -> 4000 ms ceiling');
  vt.advance(4000);
  FakeBoxSocket.last().hello();
  vt.advance(10_000);
  FakeBoxSocket.last().emit('close', 1006, Buffer.from(''));
  assert.deepEqual(vt.pendingTimeoutDelays(), [500], 'open 10 s: the ladder reset -> 500 ms ceiling');
});

test('link-quality: a flap storm (killed on every hello for 5 min) climbs to 30 000 ms and dials <= 20 times', (t) => {
  const worst = flapStorm(t, { adapt: '1', random: 1, durationMs: 300_000 });
  assert.ok(worst.ceilings.includes(30000), `the ceilings climb to the 30 s cap (${worst.ceilings.join(',')})`);
  assert.ok(worst.dials <= 20, `<= 20 dials in 5 min at the ceiling schedule (${worst.dials})`);

  FakeBoxSocket.reset(); link._resetForTests();
  const jitter = flapStorm(t, { adapt: '1', random: 0.5, durationMs: 300_000 });
  FakeBoxSocket.reset(); link._resetForTests();
  const today = flapStorm(t, { adapt: '0', random: 0.5, durationMs: 300_000 });
  assert.ok(Math.max(...today.ceilings) === 500, 'flag OFF (today): every hello resets the ladder, the ceiling never leaves 500 ms');
  assert.ok(today.dials > 500, `flag OFF dials hundreds of times (${today.dials})`);
  // Full jitter at its mean (random 0.5) halves each delay, so the 5-minute count is ~26, not <= 20
  assert.ok(jitter.dials <= 30, `flag ON at mean jitter: ${jitter.dials} dials (vs ${today.dials} today)`);
});
