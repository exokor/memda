// @test-inputs: ../lib/relay-link-state.js ../lib/remote-machine-link.js ../lib/relay-input-ledger.js ../lib/relay-input-rollup.js ../lib/env-flags.js ../public/js/terminal/relay-held-keys.js ../public/js/terminal/relay-link-state.js ../lib/remote-machine-link/

'use strict';

// The hub frame's held/refused TEXT and the pure page renderer for it.
//
// Three things are proved here, all hermetic (an injected clock, an injected sender, an injected
// document; nothing loads db.js / server.js):
//   1. HUB (lib/relay-link-state.js): `held`/`refused` ride the frame ONLY while the link is not
//      open and only for the session the receiving viewer views; the counts stay on the
//      frame for rollups/diagnostics and the payload NEVER reaches them; the flag off is
//      the original shape (no held/refused key at all).
//   2. LEDGER (lib/relay-input-ledger.js): `refusedForSession` is the only source of the refused text
//      and returns `{seq, data}` — never a frame. It is AGE-bounded on the hub's MONO clock (a refused
//      password does not sit in hub memory), and with `consume: true` it HANDS the returned text over,
//      once, so the same characters never ride a second refusal frame.
//   3. PAGE RENDERER (public/js/terminal/relay-held-keys.js): the token table, the per-state
//      sentences, the fuzz and paste-privacy proofs, and the two
//      requirements — `hunter2-MARKER` never renders (`14 characters ⏎`) and a paste marker never
//      renders. `OTHER_KEY`/`‹key›` is gone.
//   4. PAGE CONTROLLER (public/js/terminal/relay-link-state.js): the strip is a child of the focused
//      pane and never of `body`, each state's sentence/tone/action, Discard sends once
//      and L6 follows the `discardedKeys` frame, Dismiss is local and machine-scoped,
//      focus returns to the terminal, and the per-SESSION text filing that replaces the older split.
//   5. The wiring/frame-shape tests MOVED here from remote-machine-link-upstream-refused.test.js
//      (they pinned the original seven-field frame, which this change deliberately changes)
//      and have since moved ON to tests/relay-held-keys-hub-frame.test.js, which had grown this file
//      past the 1500-line cap. Section 1 below (the flag-ON `held`/`refused` frame behaviour) stays;
//      the frame-SHAPE pins and the original hub harness now live in that file, unchanged.
//
// The characters are DOM text only: every assertion below reads a Node the composer owns, and none of
// them touches a terminal. No client-local echo of any kind is introduced.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const hub = require('../lib/relay-link-state');
const link = require('../lib/remote-machine-link');
const { createRelayInputLedger, RELAY_INPUT_REPLAY_MAX_AGE_MS } = require('../lib/relay-input-ledger');
const rollup = require('../lib/relay-input-rollup');
const renderer = require('../public/js/terminal/relay-held-keys.js');
const banner = require('../public/js/terminal/relay-link-state.js');

// The frame-shape pins below are the held-keys ones. The link-quality fields (tier, srttMs, rtoMs,
// cause, boxLoad1) ride the frame only with
// CTM_LINK_QUALITY_ADAPT on; that shape is pinned in tests/link-quality.test.js, so this file
// runs the flag-OFF frame.
let prevLinkQualityAdapt;
beforeEach(() => {
  prevLinkQualityAdapt = process.env.CTM_LINK_QUALITY_ADAPT;
  process.env.CTM_LINK_QUALITY_ADAPT = '0';
  hub.resetForTests();
  rollup._resetForTests();
  link._resetForTests();
});

afterEach(() => {
  if (prevLinkQualityAdapt === undefined) delete process.env.CTM_LINK_QUALITY_ADAPT; else process.env.CTM_LINK_QUALITY_ADAPT = prevLinkQualityAdapt;
});

// ---------------------------------------------------------------------------------------------
// Harness (the same shapes tests/remote-machine-link-upstream-refused.test.js uses)
// ---------------------------------------------------------------------------------------------

/** A mutable injected clock (the module's ONE clock is `d.now`). */
function unitClock(start = 1_000_000) {
  const state = { t: start };
  return { now: () => state.t, set: (t) => { state.t = t; }, advance: (ms) => { state.t += ms; } };
}

/** A viewer ctx (the relay's per-socket handle; here just an identity). */
function unitViewer(id) { return { id }; }

/** A deps object whose `sendFrame` records `{ctx, frame}` and whose refusal window is drained by hand. */
function unitSender(clk) {
  const sent = [];
  const flush = flushQueue();
  return {
    sent,
    flush,
    d: {
      now: clk.now,
      scheduleFlush: flush.schedule,
      sendFrame: (c, frame) => { sent.push({ ctx: c, frame }); },
    },
  };
}

/** A drainable scheduler for the 250 ms refusal window: never a real timer, never a real wait. */
function flushQueue() {
  const q = new Map();
  let seq = 0;
  return {
    schedule: (fn) => { const id = (seq += 1); q.set(id, fn); return () => { q.delete(id); }; },
    drain: () => { const pending = [...q.values()]; q.clear(); for (const fn of pending) fn(); },
    size: () => q.size,
  };
}

/**
 * A viewer link keyed per (machine, hub socket): `viewers` is sessionId -> Set<ctx>. `ledger` is a real
 * ledger; `held` is the count-only stub the moved frame-shape tests use (no text source, so `held`/`refused`
 * are null on every frame those tests see).
 */
function unitLink({ machine = 'box-h2', viewers = [], ledger = null, held = null } = {}) {
  const map = new Map();
  for (const [sessionId, ctxs] of viewers) map.set(sessionId, new Set(ctxs));
  const inputLedger = ledger || (held == null ? null : { stats: () => ({ held }) });
  return { machineInstanceId: machine, viewers: map, inputLedger };
}

/** A ledger whose refusals are recorded (the refused-text source) and whose events are observed. */
function unitLedger(clk, events = []) {
  const led = createRelayInputLedger({
    lineage: 'lineage-h2',
    now: clk.now,
    onEvent: (kind, sessionId, n, reason) => events.push({ kind, sessionId, n, reason }),
  });
  led._events = events;
  return led;
}

/**
 * A minimal DOM double with exactly what the strip touches: createElement, appendChild/removeChild
 * (with `parentNode`), setAttribute/removeAttribute, addEventListener + click, `disabled`, `focus`,
 * `querySelector`, and `getElementById` (the controller's DEFAULT `findPane`).
 */
function makeEl(tag, doc) {
  return {
    tagName: String(tag || '').toUpperCase(), ownerDocument: doc, parentNode: null,
    children: [], style: {}, attributes: {}, listeners: {}, focusCount: 0,
    id: '', className: '', type: '', textContent: '', disabled: false,
    setAttribute(k, v) { this.attributes[k] = v; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    removeAttribute(k) { delete this.attributes[k]; },
    appendChild(c) { if (c.parentNode && typeof c.parentNode.removeChild === 'function') c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    click() { if (typeof this.listeners.click === 'function') this.listeners.click({ target: this }); },
    focus() { this.focusCount += 1; if (doc) doc.activeElement = this; },
    querySelector(sel) {
      const wanted = String(sel).replace(/^\./, '');
      const walk = (node) => {
        for (const child of node.children) {
          if (String(sel).startsWith('.') && String(child.className || '').split(/\s+/).includes(wanted)) return child;
          if (wanted === child.tagName.toLowerCase()) return child;
          const hit = walk(child);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    },
  };
}

function fakeDocument() {
  const created = [];
  const panes = new Map();
  const doc = {
    body: null, activeElement: null, _created: created, _panes: panes,
    createElement(tag) { const el = makeEl(tag, doc); created.push(el); return el; },
    getElementById(id) {
      if (panes.has(id)) return panes.get(id);
      return created.find((e) => e.id === id) || null;
    },
    /**
     * The controller's DEFAULT `findToolbar` looks the session's own `.session-toolbar` (or its
     * `.memda-session-header`) up by `[data-session-id]`, exactly as the page does. Only that one selector
     * shape needs to resolve here.
     */
    querySelector(sel) {
      const m = /^\.([\w-]+)\[data-session-id="(.*)"\]$/.exec(String(sel));
      if (!m) return null;
      const cls = m[1];
      const sid = m[2].replace(/\\(["\\])/g, '$1');
      const walk = (n) => {
        if (n && n.getAttribute && String(n.className || '').split(/\s+/).includes(cls)
            && n.getAttribute('data-session-id') === sid) return n;
        for (const c of (n && n.children) || []) { const hit = walk(c); if (hit) return hit; }
        return null;
      };
      const roots = [...panes.values(), ...created];
      for (const root of roots) { const hit = walk(root); if (hit) return hit; }
      return null;
    },
    /** Register the session pane the page would already have in the DOM (`#term-<id>`) + its toolbar. */
    addPane(sessionId) {
      const pane = makeEl('div', doc);
      pane.id = `term-${sessionId}`;
      pane.className = 'term-container';
      const ta = makeEl('textarea', doc);
      ta.className = 'xterm-helper-textarea';
      pane.appendChild(ta);
      // Every PTY session carries a `.session-toolbar[data-session-id]` (createTerminal).
      const toolbar = makeEl('div', doc);
      toolbar.className = 'session-toolbar';
      toolbar.setAttribute('data-session-id', String(sessionId));
      pane.appendChild(toolbar);
      panes.set(pane.id, pane);
      created.push(pane);
      return pane;
    },
    /** The session's toolbar, as the controller would find it. */
    toolbar(sessionId) {
      const pane = panes.get(`term-${sessionId}`);
      return pane ? pane.querySelector('.session-toolbar') : null;
    },
    byId(id) { return created.find((e) => e.id === id) || null; },
    /** The strip node itself, wherever it currently hangs. */
    strip() { return created.find((e) => e.id === banner.BANNER_ID) || null; },
  };
  doc.body = makeEl('div', doc);
  doc.body.id = 'body';
  return doc;
}

/**
 * A fake `window._ctmState`. Default: session `s1`, focused, on `machine`. `spec.all` lists every
 * session the page views; `spec.tab` is the focused one. Agent and shell tabs render the same
 * sentence, so `agentType` is only carried to prove a shell session is NOT treated differently.
 */
function ctmState(machine, spec) {
  const s = spec || { tab: 's1', all: ['s1'], agent: ['s1'] };
  const sessions = new Map();
  for (const id of s.all || [s.tab]) {
    sessions.set(id, {
      id,
      meta: { machine, machineName: 'Box Alpha', agentType: (s.agent || []).includes(id) ? 'claude' : 'shell' },
    });
  }
  return { activeTab: s.tab, sessions };
}

/**
 * Build a controller whose timers are captured — a tick and a 4 s transient are explicit calls, never a
 * real wait — and whose discard frames are recorded. The controller owns NO `setTimeout`: the 4 s is a
 * DEADLINE on the injected clock, retired by the injected ticker (see `fireTransients`).
 */
function bannerController(fakeWindow, doc, clk, opts = {}) {
  const timers = { tick: null, ticks: 0 };
  const sent = [];
  const c = banner.createBannerController({
    root: fakeWindow,
    document: doc,
    now: clk.now,
    setInterval: (fn) => { timers.tick = fn; return 1; },
    clearInterval: () => { timers.tick = null; },
    relayHeldKeys: renderer,
    presentMachine: opts.presentMachine,
    metric: opts.metric,
    send: (frame) => sent.push(frame),
  });
  /** One of the controller's own 1 s ticks (its ONLY timer surface). */
  function tick() { if (typeof c.render === 'function') c.render(); timers.ticks += 1; }
  /** The 4 s transient: hop the injected clock past the transient deadline and run the ticker, as the page would. */
  function fireTransients() { clk.advance(banner.TRANSIENT_MS); tick(); }
  return { c, timers, sent, fireTransients, tick };
}

/**
 * The HUB half of the held-keys strip adds three integer fields to
 * the flag-ON frame — `replayedKeys`, `heldExpiresInMs`, `discardedKeys`. The assertions in section 1
 * pin the nine fields THAT package owns, so this helper drops the three additive ints to keep the pin exact.
 * (The additive-int form of that pin lives with the moved frame-shape tests in
 * tests/relay-held-keys-hub-frame.test.js.)
 */
const ADDITIVE_FRAME_FIELDS = ['replayedKeys', 'heldExpiresInMs', 'discardedKeys'];

function stripAdditive(frame) {
  const out = {};
  for (const k of Object.keys(frame)) if (!ADDITIVE_FRAME_FIELDS.includes(k)) out[k] = frame[k];
  return out;
}

/**
 * Strip `//` line and block comments, so a source scan tests CODE and not the prose that documents the
 * very rule being checked — both modules' own headers name `‹key›` and `FitAddon` while forbidding them.
 */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"\\])\/\/[^\n]*/gm, '$1');
}

// =============================================================================================
// 1. HUB — held/refused on the frame
// =============================================================================================

test('an OPEN link carries no held/refused text (the ~4 s in flight are not rendered)', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's1', data: 'b' });
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]], ledger: led });

  const frame = hub.frameOf(link, hub.stateOf(link), 's1');

  assert.equal(frame.held, null, 'held is null while the link is open (non-null only while not open)');
  assert.equal(frame.refused, null, 'refused is null while nothing was refused');
  assert.deepEqual(Object.keys(stripAdditive(frame)), ['type', 'machine', 'state', 'silentForMs', 'heldKeys', 'refusedKeys', 'refusedReason', 'held', 'refused'],
    'with the flag on, the two optional fields are present-and-null');
});

test('a silent frame carries held text for the viewed session only', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's1', data: '\r' });
  led.stamp({ type: 'input', id: 's2', data: 'x' });
  const tab1 = unitViewer('tab-1');
  const tab2 = unitViewer('tab-2');
  const link = unitLink({ viewers: [['s1', [tab1]], ['s2', [tab2]]], ledger: led });
  const { sent, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4200 }, d);

  assert.equal(sent.length, 2, 'one frame per viewed session');
  const forS1 = sent.find((s) => s.frame.held && s.frame.held.sessionId === 's1');
  const forS2 = sent.find((s) => s.frame.held && s.frame.held.sessionId === 's2');
  assert.ok(forS1 && forS2, 'each viewed session gets a frame naming it');
  assert.deepEqual(forS1.frame.held, { sessionId: 's1', keys: [{ seq: 1, data: 'a' }, { seq: 2, data: '\r' }], total: 2, truncated: false },
    'the held block is the ledger\'s {seq, data} for that session, in seq order');
  assert.deepEqual(forS2.frame.held, { sessionId: 's2', keys: [{ seq: 3, data: 'x' }], total: 1, truncated: false });
  assert.equal(forS1.frame.heldKeys, 3, 'the COUNT stays the link-level ledger reading (rollups read this, not the text)');
});

test('a viewer that views two sessions gets one frame per session, never the other\'s text', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's2', data: 'b' });
  const tab1 = unitViewer('tab-1');
  const link = unitLink({ viewers: [['s1', [tab1]], ['s2', [tab1]]], ledger: led });
  const { sent, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d);

  assert.equal(sent.length, 2, 'one frame per viewed SESSION (the text is per session)');
  assert.deepEqual(sent.map((s) => s.frame.held.sessionId).sort(), ['s1', 's2']);
  assert.deepEqual(sent.map((s) => s.ctx.id), ['tab-1', 'tab-1'], 'both go to the one viewer socket that views them');
  const s1Frame = sent.find((s) => s.frame.held.sessionId === 's1').frame;
  const s2Frame = sent.find((s) => s.frame.held.sessionId === 's2').frame;
  assert.deepEqual(s1Frame.held.keys.map((k) => k.data), ['a'], 's1\'s frame carries only s1\'s characters');
  assert.deepEqual(s2Frame.held.keys.map((k) => k.data), ['b'], 's2\'s frame carries only s2\'s characters');
});

test('a frame\'s `held` is only ever the session that frame is delivered for', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's2', data: 'b' });
  const tab1 = unitViewer('tab-1');
  const link = unitLink({ viewers: [['s1', [tab1]], ['s2', [tab1]]], ledger: led });
  const { sent, d } = unitSender(clk);

  hub.noteState(link, { state: 'silent', silentForMs: 4000 }, d);

  assert.equal(sent.length, 2, 'one frame per viewed session');
  for (const { frame } of sent) {
    assert.deepEqual(frame.held, { sessionId: frame.held.sessionId, ...led.heldForSession(frame.held.sessionId) },
      'the block is exactly THAT session\'s ledger view — never another session\'s text');
  }
  assert.deepEqual(sent.map((s) => s.frame.held.keys.map((k) => k.data)).sort(), [['a'], ['b']],
    'both sessions were delivered, each with its own character');
});

test('a refused key\'s text rides the refusal frame (reason in the frame\'s own vocabulary)', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's1', data: 'b' });
  // The box refused seq 1 because newer direct input won: the ledger frees it as refused.
  assert.equal(led.refuseSeq(1, 'relay_superseded'), true);
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]], ledger: led });
  const { sent, flush, d } = unitSender(clk);

  hub.noteRefusal(link, 1, 'relay_superseded', d);
  flush.drain();

  assert.equal(sent.length, 1, 'the coalesced refusal window emits one frame');
  const frame = sent[0].frame;
  assert.equal(frame.refusedKeys, 1);
  assert.equal(frame.refusedReason, 'relay_superseded');
  assert.deepEqual(frame.refused, { sessionId: 's1', keys: [{ seq: 1, data: 'a' }], total: 1, truncated: false },
    'the refused text is the ledger\'s {seq, data}, never a frame');
  assert.equal(hub.REFUSAL_REASONS.includes('relay_superseded'), true, 'the reason is a known one');
});

test('the refusal text is handed over ONCE — a later refusal frame carries only the NEW keys\' text', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's1', data: 'b' });
  led.refuseSeq(1, 'relay_superseded');
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]], ledger: led });
  const { sent, flush, d } = unitSender(clk);

  hub.noteRefusal(link, 1, 'relay_superseded', d);
  flush.drain();
  assert.deepEqual(sent.at(-1).frame.refused, { sessionId: 's1', keys: [{ seq: 1, data: 'a' }], total: 1, truncated: false },
    'the first frame hands the refused character to the page');
  assert.equal(led.refusedForSession('s1').total, 0, 'and the hub no longer holds it — the page owns it until dismissed');

  led.refuseSeq(2, 'relay_superseded');
  hub.noteRefusal(link, 1, 'relay_superseded', d);
  flush.drain();
  assert.deepEqual(sent.at(-1).frame.refused, { sessionId: 's1', keys: [{ seq: 2, data: 'b' }], total: 1, truncated: false },
    'the second frame carries ONLY the new key — the first never rides a later frame again');
});

test('two viewers of ONE session get the IDENTICAL refused text in the same emit (one read per emit)', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'x' });
  led.stamp({ type: 'input', id: 's1', data: 'y' });
  led.refuseSeq(1, 'relay_link_lost');
  led.refuseSeq(2, 'relay_link_lost');
  const tab1 = unitViewer('tab-1');
  const tab2 = unitViewer('tab-2');
  // Both sockets view the SAME session: the hub sends each of them the frame for that session.
  const link = unitLink({ viewers: [['s1', [tab1, tab2]]], ledger: led });
  const { sent, flush, d } = unitSender(clk);

  hub.noteRefusal(link, 2, 'relay_link_lost', d);
  flush.drain();

  assert.equal(sent.length, 2, 'one frame per viewer socket of the session');
  assert.deepEqual(sent.map((s) => s.ctx.id).sort(), ['tab-1', 'tab-2']);
  for (const { frame } of sent) {
    assert.deepEqual(frame.refused, { sessionId: 's1', keys: [{ seq: 1, data: 'x' }, { seq: 2, data: 'y' }], total: 2, truncated: false },
      'EVERY socket of the session gets the same block — the hand-over is per emit, never per ctx');
  }
  assert.equal(sent[1].frame.refused.keys.length, 2, 'the socket delivered SECOND is not the one that paid for the read');
  assert.equal(led.refusedForSession('s1').total, 0, 'read once, handed to both, then gone');
});

test('the hand-over never moves the CUMULATIVE refusedKeys count (the page\'s dismiss rule still works)', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]], ledger: led });
  const { sent, flush, d } = unitSender(clk);
  const data = ['a', 'b', 'c'];

  for (let i = 0; i < 3; i += 1) {
    led.stamp({ type: 'input', id: 's1', data: data[i] });
    led.refuseSeq(i + 1, 'relay_replay_overflow');
    hub.noteRefusal(link, 1, 'relay_replay_overflow', d);
    flush.drain();
    const frame = sent.at(-1).frame;
    assert.equal(frame.refusedKeys, i + 1, 'the count is cumulative: it sums every refusal of the link, consumed text or not');
    assert.deepEqual(frame.refused.keys, [{ seq: i + 1, data: data[i] }], 'while the TEXT is only ever what this page has not seen');
  }
  assert.deepEqual(sent.map((s) => s.frame.refusedKeys), [1, 2, 3], 'a monotone count across frames');
  assert.equal(led.stats().refused, 3, 'the ledger\'s own refusal tally is a count — the hand-over never decrements it');
  assert.equal(led.refusedForSession('s1').total, 0, 'and the text is all handed over');
});

test('the flag off is the original shape — no held/refused key, counts untouched', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  const link = unitLink({ viewers: [['s1', [unitViewer('tab-1')]]], ledger: led });
  const st = hub.stateOf(link);
  st.state = 'silent';
  st.silentForMs = 4000;
  st.heldKeys = 1;

  const prev = process.env.CTM_RELAY_HELD_KEYS;
  try {
    process.env.CTM_RELAY_HELD_KEYS = '0';
    const frame = hub.frameOf(link, st, 's1');
    assert.equal(Object.prototype.hasOwnProperty.call(frame, 'held'), false, 'flag off: no held text');
    assert.equal(Object.prototype.hasOwnProperty.call(frame, 'refused'), false, 'flag off: no refused text');
    assert.deepEqual(Object.keys(frame), ['type', 'machine', 'state', 'silentForMs', 'heldKeys', 'refusedKeys', 'refusedReason'],
      'flag off is byte-identical to the original seven-field frame');
    assert.equal(frame.heldKeys, 1, 'the count is still the ledger\'s reading');
  } finally {
    if (prev === undefined) delete process.env.CTM_RELAY_HELD_KEYS; else process.env.CTM_RELAY_HELD_KEYS = prev;
  }
});

test('the flag defaults ON in source (registered in the one CTM_* file)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'env-flags.js'), 'utf8');
  assert.match(src, /flags\.relayHeldKeysEnabled = \(\) => flags\.boolFlag\('CTM_RELAY_HELD_KEYS', true\)/);
  assert.match(src, /flags\.registerFlag\('CTM_RELAY_HELD_KEYS'/);
  assert.equal(hub.REFUSAL_REASONS.length >= 3, true);
});

test('rollups carry COUNTS ONLY: no held/refused payload ever reaches a diagnostics row or an event sink', () => {
  const clk = unitClock();
  const events = [];
  const led = unitLedger(clk, events);
  const SECRET = 'Zq7';
  led.stamp({ type: 'input', id: 's1', data: SECRET });
  led.refuseSeq(1, 'relay_replay_overflow'); // the refused text is remembered inside the ledger

  // The ledger's own observation seam (the rollup's input) never sees the characters.
  assert.equal(JSON.stringify(events).includes(SECRET), false, 'the text is not observable through onEvent');
  for (const e of events) {
    assert.deepEqual(Object.keys(e).sort(), ['kind', 'n', 'reason', 'sessionId'], 'an event is a kind and a count');
  }

  // The per-minute row is counts only — the same seven-key hub shape (no `held`, no `refused`, no data).
  const rows = [];
  const deps = { now: clk.now, recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }) };
  rollup.noteRelayInputRollup(deps, { side: 'hub', machine: 'box-h2', lineage: 'lineage-h2', sessionId: 's1', kind: 'refused', n: 1, reason: 'relay_replay_overflow' });
  clk.advance(rollup.ROLLUP_BUCKET_MS + 1);
  assert.equal(rollup.flushRelayInputRollups(), 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'relay-input-rollup');
  assert.deepEqual(Object.keys(rows[0].details), ['side', 'machine', 'lineage', 'stamped', 'confirmed', 'replayed', 'refused']);
  assert.equal(JSON.stringify(rows).includes(SECRET), false, 'no row carries the typed characters');
});

// =============================================================================================
// 2. LEDGER — refusedForSession ({seq, data}, never a frame)
// =============================================================================================

test('refusedForSession: newest-last {seq, data} for one session, bounded by maxBytes with a truncated flag', () => {
  const clk = unitClock();
  const led = createRelayInputLedger({ lineage: 'L', now: clk.now });
  led.stamp({ type: 'input', id: 's1', data: 'a' });
  led.stamp({ type: 'input', id: 's1', data: 'bb' });
  led.stamp({ type: 'input', id: 's2', data: 'zz' });
  led.refuseSeq(1, 'relay_superseded');
  led.refuseSeq(3, 'relay_link_lost');

  const view = led.refusedForSession('s1', { maxBytes: 512 });
  assert.deepEqual(view, { keys: [{ seq: 1, data: 'a' }], total: 1, truncated: false }, 'only s1\'s refusal, with its text');
  assert.equal(Object.prototype.hasOwnProperty.call(view.keys[0], 'frame'), false, 'never the frame');

  const all = led.refusedForSession('s2', { maxBytes: 512 });
  assert.deepEqual(all, { keys: [{ seq: 3, data: 'zz' }], total: 1, truncated: false });

  // A one-byte budget: the first matching key already exceeds it -> truncated, but total is the truth.
  const tight = led.refusedForSession('s2', { maxBytes: 1 });
  assert.equal(tight.total, 1);
  assert.equal(tight.truncated, true);
});

test('refusedForSession: empty for a session with no refusal; refuseAll feeds the same list', () => {
  const clk = unitClock();
  const led = createRelayInputLedger({ lineage: 'L', now: clk.now });
  led.stamp({ type: 'input', id: 's1', data: 'q' });
  assert.deepEqual(led.refusedForSession('s1'), { keys: [], total: 0, truncated: false });
  assert.equal(led.refuseAll('relay_link_lost'), 1);
  assert.deepEqual(led.refusedForSession('s1'), { keys: [{ seq: 1, data: 'q' }], total: 1, truncated: false });
});

test('refused text older than the 60 s bound is GONE — the bound is the MONO clock, never the wall clock', () => {
  const clk = unitClock();                    // the hub WALL clock
  const mono = unitClock(500_000);            // the hub MONO clock (its own origin, an unrelated magnitude)
  const led = createRelayInputLedger({ lineage: 'L', now: clk.now, monoNow: mono.now });
  led.stamp({ type: 'input', id: 's1', data: 'pw' });
  led.refuseSeq(1, 'relay_link_lost');
  assert.deepEqual(led.refusedForSession('s1'), { keys: [{ seq: 1, data: 'pw' }], total: 1, truncated: false },
    'a fresh refusal is handed over');

  // An hour of WALL time expires nothing: a wall clock crossing (an NTP step) is not a duration.
  clk.advance(RELAY_INPUT_REPLAY_MAX_AGE_MS * 60);
  assert.equal(led.refusedForSession('s1').total, 1, 'the wall clock is not the bound — the refused password is still there');

  // Exactly at the bound it is still worth handing over; one millisecond later it is gone.
  mono.advance(RELAY_INPUT_REPLAY_MAX_AGE_MS);
  assert.deepEqual(led.refusedForSession('s1'), { keys: [{ seq: 1, data: 'pw' }], total: 1, truncated: false },
    'at the bound the text is still returned');
  mono.advance(1);
  assert.deepEqual(led.refusedForSession('s1'), { keys: [], total: 0, truncated: false },
    '61 s on the mono clock: the refused text is out of hub memory, and it is no longer counted either');
  assert.equal(led.refusedForSession('s1').truncated, false, 'an empty read is not a truncation');
});

test('consume drops EXACTLY the text it returned — what the byte bound left out stays for the next frame', () => {
  const clk = unitClock();
  const led = createRelayInputLedger({ lineage: 'L', now: clk.now });
  for (const data of ['aa', 'bb', 'cc']) led.stamp({ type: 'input', id: 's1', data });
  led.refuseSeq(1, 'relay_link_lost');
  led.refuseSeq(2, 'relay_link_lost');
  led.refuseSeq(3, 'relay_link_lost');

  // A one-byte budget hands over the first key (set truncated) and leaves the rest where they are.
  const first = led.refusedForSession('s1', { maxBytes: 1, consume: true });
  assert.deepEqual(first, { keys: [{ seq: 1, data: 'aa' }], total: 3, truncated: true });
  const rest = led.refusedForSession('s1');
  assert.deepEqual(rest, { keys: [{ seq: 2, data: 'bb' }, { seq: 3, data: 'cc' }], total: 2, truncated: false },
    'the entries nobody was handed are still there — consumption is exact, never a blanket clear');

  // A read that is NOT consuming changes nothing.
  assert.equal(led.refusedForSession('s1').total, 2);
  assert.equal(led.refusedForSession('s1', { consume: true }).total, 2);
  assert.deepEqual(led.refusedForSession('s1'), { keys: [], total: 0, truncated: false }, 'and the consuming read emptied it');
});

// =============================================================================================
// 3. PAGE RENDERER — public/js/terminal/relay-held-keys.js
//
// Typed CHARACTERS are never rendered, in any session and on any
// tab. A printable run is its LENGTH (`8 characters`, `1 character`); named keys (⏎, Ctrl-C, ↑) still
// render, because a held Enter is exactly what the owner must act on. Agent and shell tabs render the
// SAME sentence — an older agent/shell split no longer matters for text.
// =============================================================================================

/** The pure sentence for one state, with the fields every state shares. */
function stripFor(state, held, extra) {
  return renderer.stripText(Object.assign({
    state, machine: 'box-a', seconds: 12, expiresInSec: 48,
    count: held ? held.keys : 0, held, reason: 'relay_superseded', replayed: 9, discarded: 9,
  }, extra || {}));
}

test('the token table — one describeKeys case per row', () => {
  const cases = [
    ['deploy t', { keys: 8, preview: '8 characters' }, 'a printable run is its LENGTH, never its characters'],
    ['a', { keys: 1, preview: '1 character' }, 'the singular'],
    ['\r', { keys: 1, preview: '⏎' }, 'Enter'],
    ['\t', { keys: 1, preview: '⇥' }, 'Tab'],
    ['\x7f', { keys: 1, preview: '⌫' }, 'DEL'],
    ['\b', { keys: 1, preview: '⌫' }, 'Backspace'],
    ['\x1b', { keys: 1, preview: '⎋' }, 'bare Escape'],
    ['\x1b[Z', { keys: 1, preview: '⇤' }, 'Shift-Tab'],
    ['\x1b[3~', { keys: 1, preview: '⌦' }, 'Delete'],
    ['\x1b[A', { keys: 1, preview: '↑' }, 'arrow up (CSI)'],
    ['\x1bOB', { keys: 1, preview: '↓' }, 'arrow down (SS3)'],
    ['\x1bOC', { keys: 1, preview: '→' }, 'arrow right (SS3)'],
    ['\x1b[D', { keys: 1, preview: '←' }, 'arrow left (CSI)'],
    ['\x1b[H', { keys: 1, preview: 'Home' }, 'Home (CSI)'],
    ['\x1bOH', { keys: 1, preview: 'Home' }, 'Home (SS3)'],
    ['\x1b[1~', { keys: 1, preview: 'Home' }, 'Home (tilde)'],
    ['\x1b[F', { keys: 1, preview: 'End' }, 'End'],
    ['\x1b[2~', { keys: 1, preview: 'Ins' }, 'Insert'],
    ['\x1b[5~', { keys: 1, preview: 'PgUp' }, 'PageUp'],
    ['\x1b[6~', { keys: 1, preview: 'PgDn' }, 'PageDown'],
    ['\x1bOP', { keys: 1, preview: 'F1' }, 'F1'],
    ['\x1b[24~', { keys: 1, preview: 'F12' }, 'F12'],
    ['\x03', { keys: 1, preview: 'Ctrl-C' }, 'a C0 byte is Ctrl-X, never the old caret ^C'],
    ['\x00', { keys: 1, preview: 'Ctrl-@' }, 'NUL'],
    ['\x1f', { keys: 1, preview: 'Ctrl-_' }, 'US'],
  ];
  for (const [data, want, why] of cases) {
    const got = renderer.describeKeys(data);
    assert.equal(got.keys, want.keys, `${JSON.stringify(data)}: key count (${why})`);
    assert.equal(got.preview, want.preview, `${JSON.stringify(data)}: rendered form (${why})`);
    for (const k of ['pastes', 'pastedChars', 'mouse', 'other']) {
      assert.equal(got[k], 0, `${JSON.stringify(data)}: ${k} stays 0 (${why})`);
    }
  }
});

test('a modified CSI uses the xterm modifier bitmask (N−1: 1 Shift, 2 Alt, 4 Ctrl)', () => {
  assert.equal(renderer.keyName('\x1b[1;5C'), 'Ctrl-→', 'the case the old test pinned as ‹key› is now a real name');
  assert.equal(renderer.keyName('\x1b[1;2A'), 'Shift-↑');
  assert.equal(renderer.keyName('\x1b[1;3B'), 'Alt-↓');
  assert.equal(renderer.keyName('\x1b[1;6D'), 'Shift-Ctrl-←');
  assert.equal(renderer.keyName('\x1b[3;5~'), 'Ctrl-⌦', 'the tilde form of a modified CSI');
  assert.equal(renderer.keyName('\x1b[1;9A'), null, 'N outside 2..8 is not a modified CSI');
  assert.equal(renderer.keyName('\x1bx'), 'Alt-x', 'Meta: ESC + a printable');
  assert.equal(renderer.keyName('\x1b[99X'), null, 'an unnamed CSI is null — never a placeholder');
  assert.equal(renderer.describeKeys('\x1b[1;5C').keys, 1, 'a modified CSI is one key');
});

test('mouse, focus and paste are counted APART — never drawn as keys', () => {
  const sgr = renderer.describeKeys('\x1b[<0;3;4M\x1b[<0;3;4m');
  assert.deepEqual(sgr, { preview: '', keys: 0, pastes: 0, pastedChars: 0, mouse: 2, other: 0 },
    'a SGR mouse press + release is two mouse events and no key');

  const x10 = renderer.describeKeys('\x1b[M \x21\x22');
  assert.equal(x10.mouse, 1, 'X10 mouse: one report plus its three bytes');
  assert.equal(x10.keys, 0, '…and never a key');

  const focus = renderer.describeKeys('\x1b[I\x1b[O');
  assert.deepEqual(focus, { preview: '', keys: 0, pastes: 0, pastedChars: 0, mouse: 0, other: 0 },
    'a focus report is never counted and never drawn');

  const osc = renderer.describeKeys('\x1b]0;title\x07z');
  assert.equal(osc.other, 1, 'an unnamed OSC is counted as other');
  assert.equal(osc.keys, 1, 'and the trailing printable is one key');
  assert.equal(osc.preview, '1 character', 'the unnamed sequence is counted, never drawn');

  const paste = renderer.describeKeys('\x1b[200~abc\x1b[201~');
  assert.deepEqual(paste, { preview: '', keys: 0, pastes: 1, pastedChars: 3, mouse: 0, other: 0 },
    'a paste is its SIZE only — not in the preview, not in the key count');
});

test('the preview keeps the newest 80 rendered characters, with a leading …', () => {
  const got = renderer.describeKeys('\r'.repeat(100));
  assert.equal(got.keys, 100);
  assert.equal(got.preview.startsWith('…'), true, 'a cut preview is marked with a leading …');
  assert.equal(got.preview.length, 81, '… plus the newest 80 characters');
  assert.equal(renderer.PREVIEW_MAX, 80);
});

test('stripText produces the exact sentence of every state', () => {
  const machine = 'box-a';
  const held9 = renderer.describeKeys('deploy t\r'); // 8 characters + ⏎

  assert.equal(renderer.stripText({ state: 'reconnecting', machine, seconds: 12 }),
    'box-a not responding — reconnecting · 12s', 'the reconnecting state\'s base sentence');
  assert.equal(renderer.stripText({ state: 'reconnecting', machine, seconds: 3, linkState: 'closed' }),
    'Link to box-a closed — reconnecting · 3s',
    'a link that is still CLOSED says so — e.g. a closed-link refusal the owner dismissed');
  assert.equal(renderer.stripText({ state: 'waiting', machine, seconds: 3, count: 0, linkState: 'closed', expiresInSec: null }),
    'Link to box-a closed — reconnecting · 3s',
    'the count-free waiting view renders the same closed transport line');
  assert.equal(stripFor('reconnecting', renderer.describeKeys('\x1b[<0;3;4M'), { seconds: 3, linkState: 'closed' }),
    'Link to box-a closed — reconnecting · 3s',
    'a mouse-only held list names no mouse count');
  assert.equal(stripFor('reconnecting', renderer.describeKeys('\x1b[<0;3;4M\x1b[<0;3;4m'), { seconds: 10 }),
    'box-a not responding — reconnecting · 10s',
    'mouse/focus are never counted and never named (the owner\'s screenshot case)');

  assert.equal(renderer.stripText({ state: 'waiting', machine, seconds: 12, expiresInSec: 48, held: held9, count: 9 }),
    'box-a not responding · 12s · 9 keys waiting — sent in order when it reconnects (48s left) · 8 characters ⏎', 'the waiting state with a held block');
  assert.equal(renderer.stripText({ state: 'waiting', machine, seconds: 12, expiresInSec: 48, held: null, count: 9 }),
    'box-a not responding · 12s · 9 keys waiting — sent in order when it reconnects (48s left)',
    'no block for this session -> the count sentence');
  assert.equal(renderer.stripText({ state: 'waiting', machine, seconds: 12, expiresInSec: 48, held: null, count: 9, truncated: true }),
    'box-a not responding · 12s · 9+ keys waiting — sent in order when it reconnects (48s left)',
    'a truncated hub block gets a +');
  assert.equal(renderer.stripText({ state: 'waiting', machine, seconds: 12, expiresInSec: 0, held: held9, count: 9 }),
    'box-a not responding · 12s · 9 keys waiting — the oldest are past 60s and will not be sent; retype after it reconnects · 8 characters ⏎', 'the waiting state past the 60s age bound');
  assert.equal(renderer.stripText({ state: 'waiting', machine, seconds: 12, expiresInSec: null, held: held9, count: 9 }),
    'box-a not responding · 12s · 9 keys waiting — sent in order when it reconnects · 8 characters ⏎',
    'a hub that never said how long is left gets NO countdown — and never the past-deadline sentence');

  assert.equal(renderer.stripText({ state: 'closed', machine, count: 9, held: held9 }),
    'Link to box-a closed · 9 keys not sent — retype after it reconnects · 8 characters ⏎', 'the closed state with a held block');
  assert.equal(renderer.stripText({ state: 'closed', machine, count: 9 }),
    'Link to box-a closed · 9 keys not sent — retype after it reconnects', 'the closed state with no block');
  assert.equal(renderer.stripText({ state: 'refused', machine, count: 9, held: held9, reason: 'relay_superseded' }),
    '9 keys not sent (newer input on box-a won) — retype · 8 characters ⏎', 'the refused state with a reason');
  assert.equal(renderer.stripText({ state: 'refused', machine, count: 9, reason: 'something_else' }),
    '9 keys not sent — retype', 'an unknown reason renders as no parenthesis at all');

  assert.equal(renderer.stripText({ state: 'reconnected', machine, replayed: 9 }),
    'Reconnected to box-a · sent 9 waiting keys', 'the reconnected state');
  assert.equal(renderer.stripText({ state: 'reconnected', machine, replayed: 0 }),
    'Reconnected to box-a', 'L5 with nothing replayed');
  assert.equal(renderer.stripText({ state: 'discarded', machine, discarded: 9 }),
    'Discarded 9 waiting keys — nothing will be sent', 'the discarded state');

  assert.deepEqual(renderer.REASON_WORDS, {
    relay_superseded: 'newer input on <machine> won', relay_link_lost: 'link lost',
    relay_replay_overflow: 'too many keys waiting', relay_box_no_dedupe: '<machine> is running an older CTM',
    rate_limited: 'rate limited',
  }, 'five reasons, `<machine>` substituted at render time');
});

test('5,000 seeded-random inputs never yield ‹key›, <key>, ESC or a C0 byte', () => {
  let seed = 0x2f6e2b1;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const alphabet = ['\x1b', '[', ']', 'P', '^', '_', 'O', '<', ';', 'M', 'm', '~', '?', '0', '5', 'A', 'D', 'Z',
    '\x07', '\\', '\x00', '\x03', '\x1a', '\x7f', '\r', '\t', 'a', 'Z', ' ', '9', '2'];
  const states = ['reconnecting', 'waiting', 'closed', 'refused', 'reconnected', 'discarded'];
  for (let i = 0; i < 5000; i += 1) {
    let data = '';
    const n = 1 + Math.floor(rand() * 24);
    for (let j = 0; j < n; j += 1) data += alphabet[Math.floor(rand() * alphabet.length)];
    const desc = renderer.describeKeys(data);
    assert.equal(JSON.stringify(desc).includes('\x1b'), false, 'no raw ESC in the description');
    for (const state of states) {
      const out = stripFor(state, desc);
      assert.equal(out.includes('‹'), false, `no ‹ in ${state}: ${JSON.stringify(out)}`);
      assert.equal(out.includes('<key>'), false, `no <key> in ${state}: ${JSON.stringify(out)}`);
      assert.equal(out.includes('\x1b'), false, `no ESC in ${state}: ${JSON.stringify(out)}`);
      assert.equal(/[\u0000-\u001f\u007f]/.test(out), false, `no C0 byte in ${state}: ${JSON.stringify(out)}`);
    }
  }
});

test('`hunter2-MARKER` never renders — the line reads `14 characters ⏎`', () => {
  const desc = renderer.describeKeys('hunter2-MARKER\r');
  assert.equal(desc.keys, 15, '14 printable characters + the Enter');
  assert.equal(desc.preview, '14 characters ⏎', 'the length, then the named Enter');
  for (const state of ['reconnecting', 'waiting', 'closed', 'refused', 'reconnected', 'discarded']) {
    const out = stripFor(state, desc);
    assert.equal(out.includes('hunter2'), false, `no typed character in ${state}: ${out}`);
    assert.equal(out.includes('MARKER'), false, `no typed character in ${state}: ${out}`);
  }
  assert.equal(stripFor('waiting', desc),
    'box-a not responding · 12s · 15 keys waiting — sent in order when it reconnects (48s left) · 14 characters ⏎',
    'this is the AGENT form and the SHELL form — the old split is gone');
});

test('paste privacy: PASTE-MARKER-123 never appears in any stripText output', () => {
  const desc = renderer.describeKeys('\x1b[200~PASTE-MARKER-123\x1b[201~');
  assert.equal(desc.pastedChars, 16);
  assert.equal(desc.pastes, 1);
  assert.equal(JSON.stringify(desc).includes('PASTE-MARKER-123'), false,
    'the pasted content is not even held in the description');
  for (const state of ['reconnecting', 'waiting', 'closed', 'refused', 'reconnected', 'discarded']) {
    const out = stripFor(state, desc);
    assert.equal(out.includes('PASTE-MARKER'), false, `no paste content in ${state}: ${out}`);
    assert.equal(out.includes('PASTE'), false, `not even a fragment in ${state}: ${out}`);
  }
  const withKeys = renderer.describeKeys('\x1b[200~PASTE-MARKER-123\x1b[201~\r');
  assert.equal(stripFor('waiting', withKeys).includes('PASTE-MARKER'), false, 'a paste beside a held Enter stays private');
  assert.equal(stripFor('waiting', withKeys),
    'box-a not responding · 12s · 1 key waiting — sent in order when it reconnects (48s left) · ⏎ · +pasted 16 chars',
    'the paste is its SIZE, beside the key count (and the composition is the tail)');
});

test('`OTHER_KEY`, `‹key›` and the whole old renderer surface are gone', () => {
  assert.equal(typeof renderer.OTHER_KEY, 'undefined', 'the catch-all placeholder is deleted');
  for (const gone of ['renderHeldLine', 'notDeliveredText', 'glyphsFor', 'pasteGlyph', 'sequenceGlyph', 'charGlyph', 'reasonWords']) {
    assert.equal(typeof renderer[gone], 'undefined', `${gone} is deleted, not shadowed`);
  }
  assert.equal(typeof renderer.describeKeys, 'function');
  assert.equal(typeof renderer.keyName, 'function');
  assert.equal(typeof renderer.stripText, 'function');
  assert.equal(typeof renderer.escapeEnd, 'function', 'the runtime-06 tokenizer scan is kept');

  // This is a property of the SOURCE tree, not just of the paths a test happens to drive: no file under
  // public/ may carry the placeholder again.
  const root = path.join(__dirname, '..', 'public');
  const offenders = [];
  for (const rel of fs.readdirSync(root, { recursive: true })) {
    const file = path.join(root, String(rel));
    if (!/\.(js|html|css)$/.test(file)) continue;
    let text = '';
    try { text = stripComments(fs.readFileSync(file, 'utf8')); } catch { continue; /* expected: a directory or an unreadable entry is skipped */ }
    if (text.includes('‹key›') || text.includes('OTHER_KEY')) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], 'no ‹key› placeholder and no OTHER_KEY anywhere under public/');
});

test('hub half: a HEALTHY link with 50 keys typed pushes no state frame at all', () => {
  const clk = unitClock();
  const led = unitLedger(clk);
  for (let i = 0; i < 50; i += 1) led.stamp({ type: 'input', id: 's1', data: String.fromCharCode(97 + (i % 26)) });

  // The hub says nothing about a healthy link: state OPEN -> no held block, and no frame is pushed.
  const tab1 = unitViewer('tab-1');
  const link = unitLink({ viewers: [['s1', [tab1]]], ledger: led });
  const st = hub.stateOf(link);
  st.heldKeys = led.stats().held;
  assert.equal(hub.frameOf(link, st, 's1').held, null, 'an open link carries no held text');
  const { sent, d } = unitSender(clk);
  hub.noteState(link, { state: 'open' }, d);
  assert.equal(sent.length, 0, 'a healthy link pushes no state frame at all');
});

// =============================================================================================
// 4. PAGE CONTROLLER — public/js/terminal/relay-link-state.js
//
// The strip is ONE element, a child of the FOCUSED session's own pane (never `document.body`),
// re-parented on every render, with one text span and one action button. The text is per SESSION, so a
// frame for another session never paints the active tab (the security property that matters here).
// =============================================================================================

/** A hub frame with the standard fields plus whatever the case adds. */
function frame(machine, fields) {
  return { type: 'relay-link-state', machine, state: 'silent', silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '', ...fields };
}

/** A held/refused block for session `id` from a data string. */
function block(id, data) {
  const chars = [...String(data)];
  return { sessionId: id, keys: chars.map((d, i) => ({ seq: i + 1, data: d })), total: chars.length, truncated: false };
}

test('the strip is a CHILD of the session\'s .session-toolbar — never of body — and moves on a tab switch', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  const paneA = doc.addPane('A');
  const paneB = doc.addPane('B');
  const toolbarA = doc.toolbar('A');
  const toolbarB = doc.toolbar('B');
  const state = ctmState('box-l3', { tab: 'A', all: ['A', 'B'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 2, held: block('A', 'hi') }));

  const strip = doc.strip();
  assert.ok(strip, 'the strip exists');
  assert.equal(strip.parentNode, toolbarA, 'mounted as a child of the session\'s own .session-toolbar');
  assert.equal(String(strip.parentNode.className).split(/\s+/).includes('session-toolbar'), true,
    'the strip is a descendant of the session toolbar');
  assert.equal(paneA.children.includes(strip), false, 'the strip is NOT an in-pane band of .term-container (no SIGWINCH)');
  assert.equal(doc.body.children.includes(strip), false, 'never a child of document.body');
  assert.equal(strip.className, 'relay-link-strip');
  assert.equal(strip.id, 'relay-link-state-banner', 'the id is kept so existing selectors keep working');
  assert.equal(strip.getAttribute('role'), 'status');
  assert.equal(strip.getAttribute('aria-live'), 'polite');
  assert.equal(strip.getAttribute('data-tone'), 'warn');
  assert.equal(strip.children.length, 2, 'exactly one text span + one action button');
  assert.equal(strip.children[0].className, 'relay-link-strip-text');
  assert.equal(strip.children[1].className, 'relay-link-strip-action');
  assert.equal(strip.children[0].children.length, 0, 'textContent only — no markup node inside the label');

  // A tab switch re-parents the SAME node into the new session's toolbar (re-parented on every render).
  state.activeTab = 'B';
  c.render();
  assert.equal(strip.parentNode, toolbarB, 'the strip follows the active tab (into its toolbar)');
  assert.equal(doc._created.filter((e) => e.id === banner.BANNER_ID).length, 1, 'ONE element, re-parented');

  // A tab switch to a session with no machine state hides the strip; never body.
  state.activeTab = 'C';
  doc.addPane('C');
  c.render();
  assert.equal(strip.style.display, 'none', 'no state for the focused session -> the strip hides');
  state.activeTab = 'B';
  c.render();
  assert.equal(strip.style.display, '', '…and a pane that still has state shows it again');
});

test('every state renders its sentence, its data-tone and its action button', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);
  const text = () => doc.strip().children[0].textContent;
  const button = () => doc.strip().children[1];

  // L1 — silent, nothing held for this session.
  c.handleMessage(frame('box-l3', { silentForMs: 4000 }));
  assert.equal(text(), 'Box Alpha not responding — reconnecting · 4s', 'L1');
  assert.equal(doc.strip().getAttribute('data-tone'), 'warn', 'waiting is yellow');
  assert.equal(button().style.display, 'none', 'L1 has no action button');

  // The count ticks LOCALLY, with no second frame (silentForMs 4000 + 5 s of local time).
  clk.advance(5000);
  c.render();
  assert.equal(text(), 'Box Alpha not responding — reconnecting · 9s', 'the client counts on from the hub reading');
  clk.set(1_000_000);

  // L2 — held keys for this session, with a real Discard.
  c.handleMessage(frame('box-l3', { heldKeys: 3, heldExpiresInMs: 48000, held: block('A', 'de\r') }));
  assert.equal(text(), 'Box Alpha not responding · 0s · 3 keys waiting — sent in order when it reconnects (48s left) · 2 characters ⏎', 'L2');
  assert.equal(button().textContent, 'Discard');
  assert.equal(button().style.display, '');

  // L2′ — the hub says the oldest held key is already past the 60 s age.
  c.handleMessage(frame('box-l3', { heldKeys: 3, heldExpiresInMs: 0, held: block('A', 'de\r') }));
  assert.equal(text(), 'Box Alpha not responding · 0s · 3 keys waiting — the oldest are past 60s and will not be sent; retype after it reconnects · 2 characters ⏎', 'L2′');

  // L5 — the open frame that closes the run the L2′ frame was holding. L5 shows the count the strip
  // DISPLAYED (3), not the hub's raw replayedKeys (9).
  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 0, refusedReason: '', replayedKeys: 9 }));
  assert.equal(text(), 'Reconnected to Box Alpha · sent 3 waiting keys', 'L5 (the displayed count)');
  assert.equal(doc.strip().getAttribute('data-tone'), 'ok', 'sent is green');
  assert.equal(button().style.display, 'none', 'L5 has no action button');

  // L4 — a refusal that is not a link loss (state `open`, reason named in words). It replaces L5 at once.
  // The count is the CLASSIFIED owner-key count (2), not the raw refusedKeys (6).
  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 6, refusedReason: 'relay_superseded', refused: block('A', 'zw') }));
  assert.equal(text(), '2 keys not sent (newer input on Box Alpha won) — retype · 2 characters', 'L4');
  assert.equal(doc.strip().getAttribute('data-tone'), 'error', 'not sent is red');
  assert.equal(button().textContent, 'Dismiss');

  // L3 — a closed link whose refusal is `relay_link_lost`. Same classified count.
  c.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 4, refusedReason: 'relay_link_lost', refused: block('A', 'xy') }));
  assert.equal(text(), 'Link to Box Alpha closed · 2 keys not sent — retype after it reconnects · 2 characters', 'L3');
  assert.equal(doc.strip().getAttribute('data-tone'), 'error');

  // L6 — the hub confirmed the discard.
  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 0, refusedReason: '', discardedKeys: 9 }));
  assert.equal(text(), 'Discarded 9 waiting keys — nothing will be sent', 'L6');
  assert.equal(doc.strip().getAttribute('data-tone'), 'muted', 'discarded is muted');
});

test('L5 and L6 hide after 4 s (the injected clock + ticker), and a new outage replaces them at once', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c, timers, fireTransients } = bannerController({ _ctmState: state }, doc, clk);

  // L5 first: an open after an outage that held keys, with the count the strip DISPLAYED (2, not
  // the hub's raw replayedKeys 9).
  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 2, held: block('A', 'ab') }));
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, replayedKeys: 9 }));
  assert.equal(doc.strip().children[0].textContent, 'Reconnected to Box Alpha · sent 2 waiting keys');
  assert.equal(banner.TRANSIENT_MS, 4000, '4 s');
  const t5 = c._transients.get('box-l3');
  assert.ok(t5, 'L5 arms its hide');
  assert.equal(t5.until - clk.now(), banner.TRANSIENT_MS, 'the hide is a 4 s DEADLINE on the injected clock');
  clk.advance(banner.TRANSIENT_MS - 1);
  timers.tick();
  assert.equal(doc.strip().style.display, '', 'still up at 3999 ms');
  fireTransients();
  assert.equal(doc.strip().style.display, 'none', 'L5 hides itself after 4 s');

  // An open after an outage that held NOTHING says nothing at all (L1: "or hide if nothing was ever held").
  c.handleMessage(frame('box-l3', { silentForMs: 4000 }));
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, replayedKeys: 0 }));
  assert.equal(doc.strip().style.display, 'none', 'an open after an empty outage renders nothing');

  // L6 next: the discarded frame arms its own 4 s hide.
  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 3, held: block('A', 'abc') }));
  c.handleMessage(frame('box-l3', { state: 'open', discardedKeys: 3 }));
  assert.equal(doc.strip().children[0].textContent, 'Discarded 3 waiting keys — nothing will be sent');
  assert.equal(doc.strip().getAttribute('data-tone'), 'muted');
  assert.ok(c._transients.get('box-l3'), 'L6 arms its own hide');
  fireTransients();
  assert.equal(doc.strip().style.display, 'none', 'L6 hides after 4 s too');

  // A new outage replaces L5/L6 AT ONCE — it does not wait out the 4 s.
  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 3, held: block('A', 'abc') }));
  c.handleMessage(frame('box-l3', { state: 'open', discardedKeys: 3 }));
  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 1, held: block('A', 'a') }));
  assert.match(doc.strip().children[0].textContent, /^Box Alpha not responding · /, 'a new outage replaces the transient at once');
  assert.equal(c._transients.size, 0, 'and the transient deadline is cleared');
});

test('Discard sends the c2s frame ONCE, disables the button, and L6 follows the discardedKeys frame', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c, sent } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { heldKeys: 2, heldExpiresInMs: 48000, held: block('A', 'hi') }));
  const button = () => doc.strip().children[1];
  assert.equal(button().textContent, 'Discard');

  button().click();
  assert.deepEqual(sent, [{ type: 'relay-held-discard', id: 'A' }], 'the page asks the hub to drop the entries');
  assert.equal(button().textContent, 'Discarding…', 'the button says what is happening');
  assert.equal(button().disabled, true, '…and is disabled while the frame is on the wire');

  // A second click while the frame is in flight must NOT send a second frame.
  button().click();
  assert.equal(sent.length, 1, 'the discard frame is sent ONCE');

  // The hub's confirmation arrives: the button is released and L6 shows.
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, discardedKeys: 2 }));
  assert.equal(doc.strip().children[0].textContent, 'Discarded 2 waiting keys — nothing will be sent', 'L6 on the hub\'s confirmation');
  assert.equal(doc.strip().getAttribute('data-tone'), 'muted');

  // The NEXT outage offers a fresh Discard.
  c.handleMessage(frame('box-l3', { heldKeys: 1, heldExpiresInMs: 40000, held: block('A', 'x') }));
  assert.equal(button().textContent, 'Discard');
  assert.equal(button().disabled, false);
});

test('an OWNED discard answer flips the held record, records ONE metric, and shows no strip', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  // The held record the engage path parked on the SESSION's draft — not the session object itself.
  const held = { relayDiscard: 'pending' };
  state.sessions.get('A')._terminalAttachmentDraft = { heldSubmission: held };
  const metrics = [];
  const { c } = bannerController({ _ctmState: state }, doc, clk, { metric: (id, ev, d) => metrics.push([id, ev, d]) });

  // The outage the held episode belongs to: the held line is up first.
  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 2, held: block('A', 'hi') }));
  assert.match(doc.strip().children[0].textContent, /^Box Alpha not responding · /, 'the held line is up before the answer');

  // The hub answers the ENGAGE discard, naming this session.
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, discardedKeys: 2, discardedFor: 'A' }));
  assert.equal(held.relayDiscard, 'done', 'the owned answer flips the record (the release gate opens)');
  assert.deepEqual(metrics, [['A', 'held_owned_relay_discarded', { count: 2 }]], 'exactly ONE metric, carrying the hub count');
  assert.equal(c._transients.size, 0, 'no L6 "Discarded N waiting keys" transient for the owned discard');
  assert.equal(doc.strip().style.display, 'none', 'no strip either — the owner never pressed Discard');
});

test('a discard answer for a session with NO pending held record renders exactly as today', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  // The owner's own Discard button: a held record that never asked (relayDiscard absent — the earlier shape,
  // e.g. the flag OFF or a local session). It must render L6, not go silent.
  state.sessions.get('A')._terminalAttachmentDraft = { heldSubmission: { phase: 'held' } };
  const metrics = [];
  const { c } = bannerController({ _ctmState: state }, doc, clk, { metric: (id, ev, d) => metrics.push([id, ev, d]) });

  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 3, held: block('A', 'abc') }));
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, discardedKeys: 3, discardedFor: 'A' }));
  assert.equal(doc.strip().children[0].textContent, 'Discarded 3 waiting keys — nothing will be sent', 'L6 unchanged for an unowned discard');
  assert.equal(doc.strip().getAttribute('data-tone'), 'muted');
  assert.deepEqual(metrics, [], 'no held-owned metric for an unowned discard');
});

// The hub's BARE acknowledgement -- `discardedFor` and NO `state` -- settles the
// held episode's own discard and NOTHING else. It must not reach normalizeFrame (a state-less, machine-less
// frame would otherwise read as an `open` frame and repaint the strip). The strip/view stays byte-identical.
test('a BARE discard answer (no `state`) flips the held record, records ONE metric, and leaves the strip untouched', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const held = { relayDiscard: 'pending' };
  state.sessions.get('A')._terminalAttachmentDraft = { heldSubmission: held };
  const metrics = [];
  const { c } = bannerController({ _ctmState: state }, doc, clk, { metric: (id, ev, d) => metrics.push([id, ev, d]) });

  // The outage the held episode belongs to: the held line is up first.
  c.handleMessage(frame('box-l3', { silentForMs: 4000, heldKeys: 2, held: block('A', 'hi') }));
  const textBefore = doc.strip().children[0].textContent;
  const displayBefore = doc.strip().style.display;
  const framesBefore = c._frames.size;

  // (a) machine resolved, no `state` -- the no-link / non-viewer bare answer.
  c.handleMessage({ type: 'relay-link-state', machine: 'box-l3', discardedKeys: 0, discardedFor: 'A' });
  assert.equal(held.relayDiscard, 'done', 'the bare answer flips the record (the release gate opens)');
  assert.deepEqual(metrics, [['A', 'held_owned_relay_discarded', { count: 0 }]], 'exactly ONE metric');
  assert.equal(doc.strip().children[0].textContent, textBefore, 'the strip text is unchanged');
  assert.equal(doc.strip().style.display, displayBefore, 'the strip stays exactly as before the frame');
  assert.equal(c._transients.size, 0, 'no L5/L6 transient from the bare frame');
  assert.equal(c._frames.size, framesBefore, 'the bare frame is NOT filed as a link-state frame');

  // (b) machine '' (nothing to resolve) and no pending record -> a harmless no-op, still no repaint.
  c.handleMessage({ type: 'relay-link-state', machine: '', discardedKeys: 0, discardedFor: 'A' });
  assert.equal(metrics.length, 1, 'a second bare answer for the settled record records nothing new');
  assert.equal(doc.strip().children[0].textContent, textBefore, 'still no strip change');
  assert.equal(c._frames.size, framesBefore, 'still not filed');
});

// The page-side sender marks the frame `owned:true` (the held episode's own ask)
// and returns the SEND verdict -- true only when the frame actually left the page. A closed socket must
// yield false, so the held record is never marked pending and the release is never blocked.
test('discardFor sends an owned frame and returns the open-socket verdict', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const sent = [];
  const open = banner.createBannerController({
    root: { _ctmState: state }, document: doc, now: clk.now,
    send: (f) => { sent.push(f); return true; },
  });
  assert.equal(open.discardFor('A'), true, 'an OPEN socket sends the frame and reports true');
  assert.deepEqual(sent, [{ type: 'relay-held-discard', id: 'A', owned: true }],
    'the frame is marked `owned:true` (the owner\'s Discard button stays bare)');

  const closed = banner.createBannerController({
    root: { _ctmState: state }, document: doc, now: clk.now, send: () => false,
  });
  assert.equal(closed.discardFor('A'), false, 'a page with NO open socket reports false (no pending mark)');

  const localState = ctmState('', { tab: 'L', all: ['L'] });
  let calls = 0;
  const local = banner.createBannerController({
    root: { _ctmState: localState }, document: doc, now: clk.now, send: () => { calls += 1; return true; },
  });
  assert.equal(local.discardFor('L'), false, 'a local session never asks');
  assert.equal(calls, 0, 'and sends nothing');
});

test('focus returns to the terminal textarea after Discard and after Dismiss', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  const pane = doc.addPane('A');
  const ta = pane.querySelector('.xterm-helper-textarea');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { heldKeys: 1, heldExpiresInMs: 40000, held: block('A', 'a') }));
  const before = ta.focusCount;
  doc.strip().children[1].click();
  assert.equal(ta.focusCount, before + 1, 'Discard returns focus to the terminal');
  assert.equal(doc.activeElement, ta);

  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 3, refusedReason: 'relay_link_lost', refused: block('A', 'ab') }));
  const mid = ta.focusCount;
  doc.strip().children[1].click();
  assert.equal(ta.focusCount, mid + 1, 'Dismiss returns focus to the terminal too');
  assert.equal(doc.activeElement, ta);
});

test('Dismiss is local, machine-scoped, and resets when the refusal count goes BACKWARDS', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 2, refusedReason: 'relay_link_lost', refused: block('A', 'ab') }));
  assert.match(doc.strip().children[0].textContent, /^Link to Box Alpha closed · 2 keys not sent/);

  // A later OPEN must not clear an undismissed refusal …
  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 2, refusedReason: 'relay_link_lost' }));
  assert.match(doc.strip().children[0].textContent, /^Link to Box Alpha closed · 2 keys not sent/, 'the refusal outlives a later open');

  // … only Dismiss does.
  assert.equal(c.dismissCurrent(), true);
  assert.equal(doc.strip().style.display, 'none');
  assert.equal(c._refusedText.size, 0, 'dismissing drops the machine\'s refused text, not just the sentence');

  // A count that goes BACKWARDS is a replacement link, so its refusals are news again.
  c.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 1, refusedReason: 'relay_link_lost', refused: block('A', 'z') }));
  assert.match(doc.strip().children[0].textContent, /^Link to Box Alpha closed · 1 key not sent — retype after it reconnects · 1 character/,
    'a fresh, lower count is not hidden behind the old dismissal');
});

test('the stream bar renders its own sentence, keeps the countdown, is Dismissable (the same path), and a later open retires it', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-stream', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);
  const text = () => doc.strip().children[0].textContent;
  const button = () => doc.strip().children[1];

  // A viewer link died while the hub's control link to this machine is up — NOT "not responding".
  c.handleMessage(frame('box-stream', { state: 'stream_unavailable', cause: 'tls_refused', silentForMs: 0 }));
  assert.equal(text(), 'Session stream to Box Alpha can\'t open — hub link is up (the relay refused a new connection) · 0s');
  assert.equal(doc.strip().getAttribute('data-tone'), 'warn', 'a warning, never the red "not sent" line');
  assert.equal(button().textContent, 'Dismiss', 'the owner can dismiss it (all warnings are dismissable)');

  // The reconnect counter ticks locally, with no second frame — exactly as L1's does.
  clk.advance(7000);
  c.render();
  assert.equal(text(), 'Session stream to Box Alpha can\'t open — hub link is up (the relay refused a new connection) · 7s');

  // The SAME dismiss path a refusal uses: local, and the bar hides at once.
  assert.equal(c.dismissCurrent(), true, 'Dismiss reuses the existing dismiss path — no new action');
  assert.equal(doc.strip().style.display, 'none');

  // A repeat of the SAME state stays dismissed (the episode was dismissed, not just one frame) …
  c.handleMessage(frame('box-stream', { state: 'stream_unavailable', cause: 'tls_refused', silentForMs: 7000 }));
  assert.equal(doc.strip().style.display, 'none', 'a dismissed stream episode stays dismissed');

  // … and the viewer's own later OPEN has nothing to say, so the bar stays hidden.
  c.handleMessage(frame('box-stream', { state: 'open' }));
  assert.equal(doc.strip().style.display, 'none');
  // A NEW episode (the frame after an open) is news again.
  c.handleMessage(frame('box-stream', { state: 'stream_unavailable', cause: '', silentForMs: 0 }));
  assert.equal(text(), 'Session stream to Box Alpha can\'t open — hub link is up · 0s', 'a fresh stream failure is shown again');
  assert.equal(doc.strip().getAttribute('data-tone'), 'warn');
});

test('the strip shows the ACTIVE session\'s own text — a frame for another session never paints it', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A', 'B'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  // A's own frame first …
  c.handleMessage(frame('box-l3', { heldKeys: 3, heldExpiresInMs: 48000, held: block('A', 'hi\r') }));
  assert.equal(doc.strip().children[0].textContent,
    'Box Alpha not responding · 0s · 3 keys waiting — sent in order when it reconnects (48s left) · 2 characters ⏎');

  // … then B's, which moves the machine-level counts but must never replace A's text.
  c.handleMessage(frame('box-l3', { heldKeys: 1, heldExpiresInMs: 48000, held: block('B', 'zzzz') }));
  assert.equal(doc.strip().children[0].textContent,
    'Box Alpha not responding · 0s · 3 keys waiting — sent in order when it reconnects (48s left) · 2 characters ⏎',
    'a frame for another session never replaces the active tab\'s own text');

  // A CONFIRMED open drops every session's held text for that machine.
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0 }));
  assert.equal(c._heldText.size, 0, 'a confirmed open clears the machine\'s held text');
});

// The STRIP half of the same rule the toast half is pinned in
// tests/input-dropped-read-only-reclaim.test.js — one set of bytes, two owners.
// A `relay_link_lost` refusal of keys a session's held episode already owns is not "keys not
// sent": the machine's refusal count loses exactly the keys that session's own refused block names
// (`_heldOwnedRefusedKeys`, which asks the draft module's `heldOwnedInputBytes`), and when nothing is
// left `bannerFor` falls through to the truthful transport sentence. Narrow by construction: a session
// with no held episode keeps the ordinary sentence byte for byte.
test('a relay_link_lost refusal of a HELD episode\'s own keys leaves the strip', () => {
  const AttachmentDraft = require('../public/js/terminal-attachment-draft');
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const draft = AttachmentDraft.createDraft();
  AttachmentDraft.beginHeldSubmission(draft, { machineId: 'box-l3', processGeneration: 1, textSnapshot: 'say hi' });
  state.sessions.get('A')._terminalAttachmentDraft = draft;
  const { c } = bannerController({ _ctmState: state, TerminalAttachmentDraft: AttachmentDraft }, doc, clk);

  c.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 6, refusedReason: 'relay_link_lost', refused: block('A', 'say hi') }));
  const owned = doc.strip().children[0].textContent;
  assert.match(owned, /^Link to Box Alpha closed — reconnecting · 0s$/,
    'the held episode owns those keys, so the transport sentence shows through');
  assert.doesNotMatch(owned, /not sent/, 'nothing is "not sent" — the hold is carrying them');

  // The same refusal for a session with NO held episode is untouched: the ordinary warning stays exact.
  const plainDoc = fakeDocument();
  plainDoc.addPane('A');
  const plainState = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const plain = bannerController({ _ctmState: plainState, TerminalAttachmentDraft: AttachmentDraft }, plainDoc, clk).c;
  plain.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 6, refusedReason: 'relay_link_lost' }));
  assert.equal(plainDoc.strip().children[0].textContent,
    'Link to Box Alpha closed · 6 keys not sent — retype after it reconnects',
    'no held episode -> today\'s sentence, unchanged');
});

test('the release mark covers its own refusal frame, then that machine\'s next frame clears it', () => {
  const AttachmentDraft = require('../public/js/terminal-attachment-draft');
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const draft = AttachmentDraft.createDraft();
  AttachmentDraft.beginHeldSubmission(draft, { machineId: 'box-l3', processGeneration: 1, textSnapshot: 'say hi' });
  AttachmentDraft.markHeldReleased(draft, 6);
  draft.heldSubmission = null;
  state.sessions.get('A')._terminalAttachmentDraft = draft;
  const { c } = bannerController({ _ctmState: state, TerminalAttachmentDraft: AttachmentDraft }, doc, clk);

  // Render happens BEFORE the clear, so the refusal the hub already held when it destroyed the link
  // (the one this release just took ownership of) is still suppressed on the frame that carries it.
  c.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 6, refusedReason: 'relay_link_lost', refused: block('A', 'say hi') }));
  assert.match(doc.strip().children[0].textContent, /^Link to Box Alpha closed — reconnecting · 0s$/,
    'the released episode\'s own refusal frame is still suppressed');

  // From the NEXT frame on, the hub\'s word on this machine is newer than that refusal: a genuinely new
  // `relay_link_lost` keeps the ordinary honest warning.
  c.handleMessage(frame('box-l3', { state: 'closed', refusedKeys: 6, refusedReason: 'relay_link_lost' }));
  assert.equal(doc.strip().children[0].textContent,
    'Link to Box Alpha closed · 6 keys not sent — retype after it reconnects · 6 characters',
    'the machine\'s next frame clears the mark, so the refusal (with A\'s own refused text) is back');
});

test('`title` and `aria-label` carry the FULL sentence, so an ellipsized line loses nothing', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { silentForMs: 4000 }));
  assert.equal(doc.strip().getAttribute('title'), 'Box Alpha not responding — reconnecting · 4s', 'L1 title = the sentence');
  assert.equal(doc.strip().getAttribute('aria-label'), 'Box Alpha not responding — reconnecting · 4s', 'L1 aria-label = the sentence');
  c.handleMessage(frame('box-l3', { heldKeys: 1, heldExpiresInMs: 40000, held: block('A', 'a') }));
  assert.equal(doc.strip().getAttribute('title'),
    'Box Alpha not responding · 0s · 1 key waiting — sent in order when it reconnects (40s left) · 1 character', 'L2 title = the sentence');
  assert.equal(doc.strip().getAttribute('title'), doc.strip().children[0].textContent, 'title === the visible text');
  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 1, refusedReason: 'relay_link_lost' }));
  assert.equal(doc.strip().getAttribute('title'),
    'Link to Box Alpha closed · 1 key not sent — retype after it reconnects', 'L3 title = the sentence too');
});

test('heldExpiresInMs ticks down locally between frames, like silentSeconds', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { heldKeys: 1, heldExpiresInMs: 60000, held: block('A', 'a') }));
  assert.match(doc.strip().children[0].textContent, /\(60s left\) · 1 character$/);
  clk.advance(12000);
  c.render();
  assert.match(doc.strip().children[0].textContent, /\(48s left\) · 1 character$/, 'the deadline counts down locally, from the hub\'s own reading');
  clk.advance(48000);
  c.render();
  assert.equal(doc.strip().children[0].textContent,
    'Box Alpha not responding · 60s · 1 key waiting — the oldest are past 60s and will not be sent; retype after it reconnects · 1 character',
    'at 0 ms left the local countdown produces the same L2′ form the hub\'s heldExpiresInMs = 0 gives');
});

test('#relay-link-state-notdelivered is gone — the not-delivered line is folded into the sentence', () => {
  assert.equal(banner.NOT_DELIVERED_ID, undefined, 'the second node\'s id no longer exists');
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);

  c.handleMessage(frame('box-l3', { state: 'open', refusedKeys: 2, refusedReason: 'relay_superseded', refused: block('A', 'yz') }));
  assert.equal(doc._created.filter((e) => e.className === 'relay-link-state-notdelivered').length, 0,
    'no separate detail node is ever created');
  assert.equal(doc.strip().children.length, 2, 'one text span + one action button, nothing else');
  assert.equal(doc.strip().children[0].textContent, '2 keys not sent (newer input on Box Alpha won) — retype · 2 characters');
});

test('mouse/focus are never counted or named; L5/L6 reuse the displayed count', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);
  const text = () => doc.strip().children[0].textContent;
  const button = () => doc.strip().children[1];

  // (a) 8 characters + Enter + a mouse press/release. The hub's raw heldKeys (4) counts frames; the strip
  // shows the owner's own 9 keys and NEVER says "mouse".
  c.handleMessage(frame('box-l3', {
    heldKeys: 4, heldExpiresInMs: 48000,
    held: block('A', 'deploy t\r\x1b[<0;3;4M\x1b[<0;3;4m'),
  }));
  assert.equal(text(),
    'Box Alpha not responding · 0s · 9 keys waiting — sent in order when it reconnects (48s left) · 8 characters ⏎',
    '(a) 8 characters + ⏎ (mouse excluded from the count)');
  assert.equal(text().includes('mouse'), false, '(a) the word "mouse" never appears');
  assert.equal(button().textContent, 'Discard');

  // (b) a mouse-only held list: the L1 transport line, no count, no Discard.
  c.handleMessage(frame('box-l3', { heldKeys: 2, held: block('A', '\x1b[<0;3;4M\x1b[<0;3;4m') }));
  assert.equal(text(), 'Box Alpha not responding — reconnecting · 0s', '(b) mouse-only -> L1, no "0 keys waiting"');
  assert.equal(text().includes('mouse'), false, '(b) never names mouse');
  assert.equal(button().style.display, 'none', '(b) no Discard for a mouse-only held list');

  // (c) L5 shows the count the strip DISPLAYED (9), not the hub's raw replayedKeys (12).
  c.handleMessage(frame('box-l3', { heldKeys: 3, heldExpiresInMs: 48000, held: block('A', 'deploy t\r') }));
  assert.match(text(), /· 9 keys waiting —/, '(c) the strip displays 9');
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, replayedKeys: 12 }));
  assert.equal(text(), 'Reconnected to Box Alpha · sent 9 waiting keys', '(c) L5 uses the displayed count');

  // (c) L6 shows the same displayed count, not the hub's raw discardedKeys.
  c.handleMessage(frame('box-l3', { heldKeys: 3, heldExpiresInMs: 48000, held: block('A', 'deploy t\r') }));
  c.handleMessage(frame('box-l3', { state: 'open', heldKeys: 0, discardedKeys: 12 }));
  assert.equal(text(), 'Discarded 9 waiting keys — nothing will be sent', '(c) L6 uses the displayed count');
});

test('neither module writes to a terminal, and nothing here resizes it', () => {
  const clk = unitClock();
  const doc = fakeDocument();
  doc.addPane('A');
  const state = ctmState('box-l3', { tab: 'A', all: ['A'] });
  const { c } = bannerController({ _ctmState: state }, doc, clk);
  c.handleMessage(frame('box-l3', { heldKeys: 1, heldExpiresInMs: 40000, held: block('A', 'a') }));

  const strip = doc.strip();
  assert.equal(String(strip.parentNode.className).split(/\s+/).includes('session-toolbar'), true,
    'the strip hangs off the session toolbar, never inside the terminal');
  assert.equal(typeof strip.children[0].textContent, 'string', 'the label is plain text');
  assert.equal(strip.children[0].children.length, 0, 'no child node under the label — textContent only');

  for (const raw of [fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'relay-held-keys.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'relay-link-state.js'), 'utf8')]) {
    const src = stripComments(raw);
    assert.equal(/term\s*\.\s*write\s*\(/.test(src), false, 'no terminal write');
    assert.equal(/\.innerHTML\s*=/.test(src), false, 'textContent only, never markup');
    assert.equal(/FitAddon|\.fit\s*\(/.test(src), false, 'nothing here resizes the terminal (no FitAddon, no fit())');
  }
});

// ---- (client half): what the page draws for a dying VIEWER link — folded in to keep the test-file count and test-reach ratchets flat ----
{
  // (the client half): `normalizeFrame`/`bannerFor` accept the stream state and the whitelisted
  // `tls_refused` cause; `silent` keeps rendering "not responding — reconnecting". The hub half lives in
  // tests/relay-held-keys-hub-frame.test.js. Tier: UNIT — pure functions over an untrusted frame.

  // `rawFrame` builds a raw `relay-link-state` frame as the hub sends it (untrusted input to `normalizeFrame`).
  function rawFrame(fields) {
    return Object.assign({
      type: 'relay-link-state', machine: 'box-a', state: 'stream_unavailable',
      silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '',
    }, fields);
  }

  test('normalizeFrame accepts the new state and the tls_refused cause; anything else is unchanged', () => {
    const tls = banner.normalizeFrame(rawFrame({ cause: 'tls_refused' }), 1000);
    assert.equal(tls.state, 'stream_unavailable');
    assert.equal(tls.cause, 'tls_refused');
    assert.equal(tls.machine, 'box-a');

    assert.equal(banner.normalizeFrame(rawFrame({ cause: 'gremlins' }), 1000).cause, '', 'an unknown cause is dropped');
    assert.equal(banner.normalizeFrame(rawFrame({ state: 'gremlins' }), 1000).state, 'open', 'an unknown state is still open');

    const silent = banner.normalizeFrame(rawFrame({ state: 'silent' }), 1000);
    assert.equal(silent.state, 'silent', 'the existing states are untouched');
    assert.equal(silent.cause, '', 'and carry no stream cause');
  });

  test('bannerFor renders the stream sentence with and without the cause, warn tone, dismissable, countdown kept', () => {
    const withCause = banner.bannerFor(banner.normalizeFrame(rawFrame({ cause: 'tls_refused' }), 1000), 1000, 'Box Alpha');
    assert.equal(withCause.state, 'stream_unavailable');
    assert.equal(withCause.tone, 'warn', 'a warning, never the red "not sent" line');
    assert.equal(withCause.action, 'dismiss', 'the bar reuses the ONE existing dismiss path');
    assert.equal(typeof withCause.text, 'string', 'the sentence is prebuilt — `_viewFor` returns it as-is');
    assert.equal(withCause.text, 'Session stream to Box Alpha can\'t open — hub link is up (the relay refused a new connection) · 0s');
    assert.equal(withCause.text.indexOf('not responding'), -1, 'the machine is never called unreachable while the hub link is up');
    assert.equal(withCause.seconds, 0, 'the reconnect counter is kept');

    const noCause = banner.bannerFor(banner.normalizeFrame(rawFrame({}), 1000), 1000, 'Box Alpha');
    assert.equal(noCause.text, 'Session stream to Box Alpha can\'t open — hub link is up · 0s');
    assert.equal(noCause.cause, '', 'no cause -> no parenthetical');

    // The countdown ticks locally from the frame, exactly as L1's does (no second frame needed).
    const later = banner.bannerFor(banner.normalizeFrame(rawFrame({ silentForMs: 3000 }), 1000), 6000, 'Box Alpha');
    assert.equal(later.seconds, 8, '3 s from the hub + 5 s local');

    // An unknown cause renders the no-cause sentence, never a made-up reason.
    const unknown = banner.bannerFor(banner.normalizeFrame(rawFrame({ cause: 'gremlins' }), 1000), 1000, 'Box Alpha');
    assert.equal(unknown.text, 'Session stream to Box Alpha can\'t open — hub link is up · 0s');
  });

  test('a silent link still renders "not responding — reconnecting"', () => {
    const silent = banner.normalizeFrame(rawFrame({ state: 'silent', silentForMs: 4000 }), 1000);
    const view = banner.bannerFor(silent, 1000, 'Box Alpha');
    assert.equal(view.state, 'waiting', 'L1/L2 are untouched');
    assert.equal(view.linkState, 'silent');
    assert.equal(renderer.stripText(Object.assign({}, view, { seconds: banner.silentSeconds(silent, 1000) })),
      'Box Alpha not responding — reconnecting · 4s');
    // A downstream tier never applies to the new state: it is not the quality axis.
    assert.equal(banner.bannerFor(banner.normalizeFrame(rawFrame({ tier: 'fair' }), 1000), 1000, 'Box Alpha').tone, 'warn');
  });

  test('a dismissed stream bar is suppressed by bannerFor and a later open has nothing to say', () => {
    const entry = banner.normalizeFrame(rawFrame({ cause: 'tls_refused' }), 1000);
    assert.equal(banner.bannerFor(entry, 1000, 'Box Alpha', 0, null, null, true), null,
      'the 7th argument is the owner\'s dismissal of the current episode');
    const reopened = banner.normalizeFrame(rawFrame({ state: 'open' }), 1000);
    assert.equal(banner.bannerFor(reopened, 1000, 'Box Alpha'), null, 'an open link has no transport sentence');
  });
}
