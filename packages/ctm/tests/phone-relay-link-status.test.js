'use strict';
// @test-inputs: ../public/m/relay-link-status.js ../public/m/app.js ../lib/remote-machine-link.js ../public/m/sw.js ../lib/remote-machine-link/

// Two halves, both hermetic (no port, no db, no child process, nothing written):
//
//   *      THE MEASUREMENT. Does a phone page socket viewing a MIRRORED session become a
//          `link.viewers` member and so receive `relay-link-state`? The relay answers by reading, and
//          the test DRIVES the real relay (`lib/remote-machine-link.js`) with the exact frames the
//          phone sends for its open detail session, then inspects `link.viewers`. The phone's
//          view-declaring frame is `attach` (public/m/app.js `sendActiveStreamSubscription`), and
//          `attach` is a VIEW_TYPE (lib/remote-machine-link-helpers.js); `subscribe-stream` /
//          `subscribe-terminal-tail` are NOT relay types at all and never reach the relay.
//
//   *      THE LINE. `public/m/relay-link-status.js` spells it into `#composer-status`, ticks the
//          seconds locally, retires the "Reconnected" line at 4 s on the SAME 1 s tick, and never
//          lets a byte of the frame's held/refused text near the DOM.
//
//   *      the shared sentences:
//          a LIVE link the hub calls `slow` shows the shared sentence from
//          public/js/core/link-delay-view.js — `No reply from <box> for N s` — only when the owner's
//          wait is still UNANSWERED (>= 1.0 s). Terminal output heard from the box (`noteHeard`, or an
//          `open` frame) cancels the wait; a later keystroke (`noteTyped`) re-anchors it. There is no
//          peak hold, no dwell, and `srttMs`/`rtoMs` are never read.
//
// Clock/timer/deps are injected (a fake `now`, a captured `setInterval`), so no test sleeps and no
// real timer is armed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const module_ = require('../public/m/relay-link-status');
const delayView_ = require('../public/js/core/link-delay-view.js');

const MACHINE = 'box-a';

/** A fake `#composer-status`: `textContent` only — any `innerHTML` write shows up as a new property. */
function statusElement(initial = '') {
  return { textContent: initial };
}

/**
 * The module wired to a fake element, a fake clock and captured timers. `tick(n)` advances the clock
 * by `n` seconds and runs every armed interval once per second, exactly what a browser would do;
 * `advance(ms)` moves the clock without firing a tick (to place two frames apart inside one second).
 */
function harness({ machine = MACHINE, label } = {}) {
  const el = statusElement();
  let now = 1_000_000;
  let seq = 0;
  const intervals = new Map();
  const api = module_.create({
    element: () => el,
    machineOf: () => machine,
    labelFor: label === undefined ? (id) => id : label,
    now: () => now,
    setInterval: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { intervals.delete(id); },
    linkDelayView: delayView_,
  });
  return {
    el,
    api,
    intervals,
    armed: () => [...intervals.values()],
    advance(ms) { now += ms; },
    tick(n = 1) { for (let i = 0; i < n; i += 1) { now += module_.TICK_MS; for (const t of [...intervals.values()]) t.fn(); } },
  };
}

const silentFrame = (extra = {}) => ({ type: 'relay-link-state', machine: MACHINE, state: 'silent', silentForMs: 12_000, ...extra });

// ── The words, the tick, the restore ──────────────────────────────────────────────────────

test('a silent frame writes the status sentence, count-free, and ticks the seconds locally', () => {
  const h = harness();
  assert.equal(h.api.handleRelayLinkState(silentFrame()), true);
  assert.equal(h.el.textContent, 'box-a not responding — reconnecting · 12s');
  assert.equal(h.armed().length, 1, 'one ticking interval');
  assert.equal(h.armed()[0].ms, module_.TICK_MS, 'the tick is one second');
  h.tick();
  assert.equal(h.el.textContent, 'box-a not responding — reconnecting · 13s', 'seconds tick locally');
  h.tick();
  assert.equal(h.el.textContent, 'box-a not responding — reconnecting · 14s');
  assert.equal(h.armed().length, 1, 'still exactly one interval');
});

test('a closed frame uses the closed wording', () => {
  const h = harness();
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'closed', silentForMs: 3_000 }), true);
  assert.equal(h.el.textContent, 'Link to box-a closed — reconnecting · 3s');
  h.tick();
  assert.equal(h.el.textContent, 'Link to box-a closed — reconnecting · 4s');
});

test('open after a line update shows Reconnected for 4 s (same tick, no new timer) then restores the line', () => {
  const h = harness();
  h.el.textContent = 'Sent 3 characters.';
  h.api.handleRelayLinkState(silentFrame());
  assert.equal(h.el.textContent, 'box-a not responding — reconnecting · 12s');

  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open' }), true);
  assert.equal(h.el.textContent, 'Reconnected to box-a');
  assert.equal(h.armed().length, 1, 'the 4 s expiry rides the SAME interval — no second timer');

  h.tick(3);
  assert.equal(h.el.textContent, 'Reconnected to box-a', 'still up before the deadline');
  h.tick();
  assert.equal(h.el.textContent, 'Sent 3 characters.', 'restored to what the line showed before');
  assert.equal(h.armed().length, 0, 'the timer is released once nothing is owned');
});

test('open clears an empty prior line when there was nothing there', () => {
  const h = harness();
  h.api.handleRelayLinkState(silentFrame());
  h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open' });
  h.tick(4);
  assert.equal(h.el.textContent, '');
});

test('an open frame for a link this module never flagged writes nothing', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open' }), false);
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 0, 'no timer armed for a non-event');
});

test('a frame for another machine is ignored', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: 'other-box', state: 'silent', silentForMs: 9_000 }), false);
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 0);
});

test('no session open (no machine) means the frame is ignored', () => {
  const h = harness({ machine: '' });
  assert.equal(h.api.handleRelayLinkState(silentFrame()), false);
  assert.equal(h.el.textContent, '');
});

test('an unknown state is not news', () => {
  const h = harness();
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'flapping' }), false);
  assert.equal(h.el.textContent, '');
  assert.equal(h.armed().length, 0);
});

test('a second outage replaces the Reconnected line at once', () => {
  const h = harness();
  h.el.textContent = 'Ready.';
  h.api.handleRelayLinkState(silentFrame());
  h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open' });
  assert.equal(h.el.textContent, 'Reconnected to box-a');
  h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'silent', silentForMs: 2_000 });
  assert.equal(h.el.textContent, 'box-a not responding — reconnecting · 2s');
  // The one episode keeps its captured prior text across the flap.
  h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open' });
  h.tick(4);
  assert.equal(h.el.textContent, 'Ready.');
});

test('an unnamed machine reads the generic word, never its id', () => {
  const h = harness({ label: () => '' });
  h.api.handleRelayLinkState(silentFrame());
  assert.equal(h.el.textContent, 'another machine not responding — reconnecting · 12s');
  assert.equal(h.el.textContent.includes(MACHINE), false, 'the raw instance id never reaches the status line');
});

test('key text and counts from held/refused never reach the status line', () => {
  const h = harness({ machine: 'box-1', label: () => 'Box One' });
  const frame = {
    type: 'relay-link-state',
    machine: 'box-1',
    state: 'silent',
    silentForMs: 12_000,
    heldKeys: 9,
    refusedKeys: 4,
    refusedReason: 'relay_superseded',
    held: { sessionId: 's1', keys: [{ seq: 1, data: 'hunter2' }, { seq: 2, data: '\r' }], total: 9, truncated: true },
    refused: { sessionId: 's1', text: 'hunter2\r' },
  };
  h.api.handleRelayLinkState(frame);
  const text = h.el.textContent;
  assert.equal(text, 'Box One not responding — reconnecting · 12s');
  assert.equal(/hunter2/.test(text), false, 'no typed characters');
  assert.equal(text.includes('\r'), false, 'no raw control byte');
  assert.equal(/held|refused|discarded|key/i.test(text), false, 'no key bookkeeping words');
  // The line is written with textContent only: touching innerHTML would have created the property.
  assert.equal('innerHTML' in h.el, false, 'never written through innerHTML');
});

test('the module reports what it owns (mode, machine, text)', () => {
  const h = harness();
  assert.deepEqual(h.api.state(), { mode: null, waitingKind: '', machine: '', text: '' });
  h.api.handleRelayLinkState(silentFrame());
  assert.deepEqual(h.api.state(), { mode: 'waiting', waitingKind: 'silent', machine: MACHINE, text: 'box-a not responding — reconnecting · 12s' });
  h.api.destroy();
  assert.deepEqual(h.api.state(), { mode: null, waitingKind: '', machine: '', text: '' });
  assert.equal(h.armed().length, 0, 'destroy releases the timer');
});

// ── The phone says the UNANSWERED wait, never the RTO ─────────────────────────
//
// The frame the hub pushes carries the link-quality estimate (`tier`, `srttMs`, `cause` and `rtoMs` —
// lib/relay-link-state.js `_qualityFields`), but the sentence is the shared one from
// public/js/core/link-delay-view.js and reads only the hub's `slow` verdict, the probe age, and the
// page's own `heard` facts: `<box>` and the seconds of UNANSWERED wait. `srttMs`, `cause` and `rtoMs`
// are never printed, and the phone's
// `noteHeard` / `noteTyped` stamps come from its own tail/input handlers (public/m/app.js).

test('a slow frame with a 2.5 s overdue probe reads "No reply from box-a for 2 s"', () => {
  const h = harness();
  h.el.textContent = 'Sent 3 characters.';
  assert.equal(h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 2_500, srttMs: 5, rtoMs: 112, cause: 'box-busy', tier: 'poor',
  }), true);
  assert.equal(h.el.textContent, 'No reply from box-a for 2 s');
  assert.equal(/busy|Slow link|network/.test(h.el.textContent), false, 'no "busy", no "Slow link", no cause clause');
  assert.equal(/\d\.\d/.test(h.el.textContent), false, 'never a decimal');
  assert.equal(/0\.1 s|112/.test(h.el.textContent), false, 'never the RTO floor');
  assert.equal(h.armed().length, 1, 'the delay line ticks while the view can still change');
});

test('the wait is the probe age, not the SRTT', () => {
  const h = harness();
  assert.equal(h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 3_000, srttMs: 5, rtoMs: 112, cause: 'network', tier: 'poor',
  }), true);
  assert.equal(h.el.textContent, 'No reply from box-a for 3 s');
});

test('a poor tier on a live link with a 5 ms delay writes nothing', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open', tier: 'poor', srttMs: 5, rtoMs: 4_200 }), false);
  assert.equal(h.el.textContent, 'Idle.', 'no chip for a 5 ms link, whatever the tier says');
  assert.equal(h.armed().length, 0);
});

test('a fair tier with a 300 ms srtt writes nothing (the dim fair chip is gone)', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open', tier: 'fair', srttMs: 300, rtoMs: 1_500 }), false);
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 0);
});

test('an srtt of 1200 on an OPEN frame writes nothing — the wait is unanswered output, not srtt', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open', tier: 'poor', srttMs: 1_200, rtoMs: 4_200 }), false);
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 0);
});

test('output heard after the slow frame keeps the chip hidden', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  h.api.noteTyped(MACHINE);      // the owner typed at T
  h.advance(1_000);
  h.api.noteHeard(MACHINE);      // terminal output answered at T+1.0 s
  h.advance(200);
  assert.equal(h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 2_500, srttMs: 5, cause: 'box-busy', tier: 'poor',
  }), false, 'the ping anchor was answered by output heard after it');
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 1, 'the link is still slow, so the ticker runs: a later keystroke must be able to re-arm the wait');
  h.advance(5_000);
  assert.equal(h.el.textContent, 'Idle.', 'ticking alone never shows an answered wait');
});

test('a keystroke after that output re-arms the wait, counted from the keystroke', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  h.api.noteTyped(MACHINE);
  h.advance(1_000);
  h.api.noteHeard(MACHINE);      // output at T+1.0 s
  h.advance(200);
  h.api.noteTyped(MACHINE);      // the owner types again at T+1.2 s
  const slow = { type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 2_500, srttMs: 5, cause: 'box-busy', tier: 'poor' };
  h.api.handleRelayLinkState(slow);
  assert.equal(h.el.textContent, 'Idle.', '400 ms after the keystroke is under the 1.0 s floor');
  assert.equal(h.armed().length, 1, 'but the anchored wait keeps the ticker honest');
  h.advance(2_100);              // T+3.3 s: 2.1 s since the keystroke
  h.api.handleRelayLinkState(slow);
  assert.equal(h.el.textContent, 'No reply from box-a for 2 s', 'the wait is counted from the keystroke');
});

test('after the pong the line is dropped on the SAME render — no dwell, no peak held', () => {
  const h = harness();
  h.el.textContent = 'Sent 3 characters.';
  h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 2_500, srttMs: 5, cause: 'box-busy', tier: 'poor',
  });
  assert.equal(h.el.textContent, 'No reply from box-a for 2 s');

  h.advance(500);   // the pong, half a second later
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open', srttMs: 317, tier: 'poor' }), true);
  assert.equal(h.el.textContent, 'Sent 3 characters.', 'the covered line comes straight back — nothing is held');
  assert.equal(h.armed().length, 0, 'nothing is owned, so the timer is released');
});

test('an unanswered probe that ages past 1.0 s raises the line on the ticker alone', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 900, srttMs: 5, tier: 'poor' }), false);
  assert.equal(h.el.textContent, 'Idle.', '900 ms is below the 1.0 s show threshold');
  assert.equal(h.armed().length, 1, 'but the tick is armed while the probe can still be late');
  h.tick();
  assert.equal(h.el.textContent, 'No reply from box-a for 1 s', 'the probe aged past 1.0 s with no new frame');
});

test('a frame with no tier (older hub / flag off) never shows the delay line', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'open', srttMs: 4_200, rtoMs: 4_200 }), false);
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 0);
});

test('silent/closed keep today\'s sentences exactly, even after a delay line', () => {
  const h = harness();
  assert.equal(h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: MACHINE, state: 'slow', silentForMs: 2_500, srttMs: 5, cause: 'box-busy', tier: 'poor',
  }), true);
  assert.equal(h.el.textContent, 'No reply from box-a for 2 s');
  assert.equal(h.api.handleRelayLinkState(silentFrame()), true);
  assert.equal(h.el.textContent, 'box-a not responding — reconnecting · 12s');
  assert.equal(h.api.handleRelayLinkState({ type: 'relay-link-state', machine: MACHINE, state: 'closed', silentForMs: 3_000 }), true);
  assert.equal(h.el.textContent, 'Link to box-a closed — reconnecting · 3s');
});

test('the delay line carries no held/refused text and never writes through innerHTML', () => {
  const h = harness({ machine: 'box-1', label: () => 'Box One' });
  assert.equal(h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: 'box-1', state: 'slow', silentForMs: 4_200, srttMs: 5, cause: 'box-busy', tier: 'poor',
    heldKeys: 9, refusedKeys: 4, refusedReason: 'relay_superseded',
    held: { sessionId: 's1', keys: [{ seq: 1, data: 'hunter2' }], total: 9 },
    refused: { sessionId: 's1', text: 'hunter2' },
  }), true);
  const text = h.el.textContent;
  assert.equal(text, 'No reply from Box One for 4 s', 'the phone sends whole prompts, so no held count is printed');
  assert.equal(/hunter2/.test(text), false, 'no typed characters');
  assert.equal(/held|refused|discarded|key/i.test(text), false, 'no key bookkeeping words');
  assert.equal('innerHTML' in h.el, false, 'never written through innerHTML');
});

test('a delay episode for another machine is ignored, and the memory is per machine', () => {
  const h = harness();
  h.el.textContent = 'Idle.';
  assert.equal(h.api.handleRelayLinkState({
    type: 'relay-link-state', machine: 'other-box', state: 'slow', silentForMs: 2_500, srttMs: 5, tier: 'poor',
  }), false);
  assert.equal(h.el.textContent, 'Idle.');
  assert.equal(h.armed().length, 0, 'another machine\'s overdue probe arms nothing');
});

// ── Measurement — does a phone page socket become a `link.viewers` member? ────────────────
//
// Driven against the REAL relay (the same hermetic harness tests/remote-machine-link-view-intercept
// .test.js uses: an injected WebSocket, injected timers, an injected mirror lookup — no db, no
// server, no socket). The browser ctx carries no `peerLink` and no `peer-control` scope, which is
// exactly what the phone's upgraded socket is (lib/remote-machine-link-helpers.js `isPeerSocket`).

const relay = require('../lib/remote-machine-link');

const MIRROR_MACHINE = 'box-instance-ac4a';
const BOX_URL = 'http://127.0.0.1:9';

class FakeBoxSocket extends EventEmitter {
  constructor(url, options) { super(); this.url = url; this.options = options; this.sent = []; FakeBoxSocket.instances.push(this); }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  ping() {}
  close() { this.emit('close'); }
  terminate() {}
}
FakeBoxSocket.instances = [];

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    setIntervalFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearIntervalFn: (id) => { timeouts.delete(id); },
  };
}

/** A hub browser socket — the phone's own shape: no `peerLink`, no `peer-control` scope. */
function browserCtx() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.clientId = 'phone-tab';
  ws.bufferedAmount = 0;
  ws.send = () => {};
  return { ws, send: () => {} };
}

function relayDeps() {
  return {
    env: { CTM_INSTANCE_TAG: 'ctm-hub' },
    random: () => 0.5,
    WebSocket: FakeBoxSocket,
    authHeaders: () => ({}),
    machineRow: (id) => (id === MIRROR_MACHINE
      ? { instanceId: id, displayName: 'Box A Box', url: BOX_URL, enabled: true, health: 'reachable' }
      : null),
    mirrorFor: (id) => (id === 'memda-coding' || id === 'claude-coding' ? { machineInstanceId: MIRROR_MACHINE, machineName: 'Box A Box' } : null),
    log: { warn() {} },
    ...timerHarness(),
  };
}

test('the phone\'s `attach` for a mirrored session registers the socket in `link.viewers`', () => {
  relay._resetForTests();
  FakeBoxSocket.instances = [];
  const deps = relayDeps();
  const phone = browserCtx();

  // The phone's self-declaration for its open detail session (public/m/app.js sendActiveStreamSubscription).
  assert.equal(relay.interceptRelay(phone, { type: 'attach', id: 'memda-coding' }, deps), true,
    'the relay claims an attach naming a mirror');
  const link = relay.linkFor(MIRROR_MACHINE, phone);
  assert.ok(link, 'a viewer link to the box exists');
  const viewers = link.viewers.get('memda-coding');
  assert.ok(viewers && viewers.has(phone), 'this socket is a `link.viewers` member — so `deliver` pushes relay-link-state to it');
});

test('the phone\'s other subscription frames never reach the relay and register no viewer', () => {
  relay._resetForTests();
  FakeBoxSocket.instances = [];
  const deps = relayDeps();
  const phone = browserCtx();

  // subscribe-stream / subscribe-terminal-tail are NOT relay types (RELAY_TYPES), so the pre-dispatch
  // hook returns false at its first gate and no viewer link is ever dialled for them.
  assert.equal(relay.interceptRelay(phone, { type: 'subscribe-stream', sessionId: 'memda-coding', lastSeq: 0 }, deps), false);
  assert.equal(relay.interceptRelay(phone, { type: 'subscribe-terminal-tail', sessionId: 'memda-coding' }, deps), false);
  assert.equal(FakeBoxSocket.instances.length, 0, 'nothing was dialled');
  assert.equal(relay.linkFor(MIRROR_MACHINE, phone), null, 'no viewer link, so no relay-link-state');
});

// ── The mobile shell precaches this module (mirrors tests/phone-wake-status.test.js's last assertion) ──

test('public/m/sw.js precaches the phone status module at the mobile asset epoch', () => {
  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  assert.ok(swJs.includes('/m/relay-link-status.js?v=__CTM_MOBILE_ASSET__'), 'sw.js precaches relay-link-status.js');
});
