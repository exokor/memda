// @test-inputs: ../public/js/terminal/relay-link-state.js ../public/js/terminal/relay-held-keys.js ../public/js/core/session-selectors.js ../public/js/session-phase.js ../public/js/terminal/runtime-10.js ../public/js/terminal/runtime-01.js ../public/index.html ../public/js/index/
'use strict';

// The desktop page side of the per-box link tier the hub now puts on the `relay-link-state` frame.
//
// Everything below drives the REAL code: the page module public/js/terminal/relay-link-state.js
// (required — it is a UMD-style browser script), the REAL session-selectors.js in a vm context, the
// REAL `_declareView` / `_collectVisibleSessionIds` sliced out of public/index.html, and the REAL
// `_holdTerminalBootstrapInput` sliced out of runtime-10.js. The only fakes are the collaborators those
// functions reach (send, timers, the presentation sink, a DOM double). Nothing waits on a real clock.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const banner = require('../public/js/terminal/relay-link-state.js');
const {
  createBoxComposer, shouldShow, isBoxSession, defaultOpen, downHint, STORAGE_PREFIX, SOURCE,
} = require('../public/js/terminal/box-composer');
// The merged module builds every transport sentence through this PURE renderer (`stripText`), the same
// module main's tests/relay-held-keys-render.test.js drives — so this harness wires it in too.
const renderer = require('../public/js/terminal/relay-held-keys.js');
// The pure delay-view primitive the strip's per-machine store and the composer both read.
const delayView_ = require('../public/js/core/link-delay-view.js');
const SessionPhase = require('../public/js/session-phase.js');
const SESSION_SELECTORS = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
const RUNTIME_10 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-10.js'), 'utf8');
const RUNTIME_01 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-01.js'), 'utf8');
const html = readDashboardClientSource(root);

const BOX = 'box-instance-a';
const OTHER_BOX = 'box-instance-dd';

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function unitClock(start = 1_000_000) {
  const st = { t: start };
  return { now: () => st.t, set: (t) => { st.t = t; }, advance: (ms) => { st.t += ms; } };
}

/**
 * A DOM double shaped like tests/relay-held-keys-render.test.js's: `createElement`, `appendChild`/
 * `removeChild` with `parentNode`, `setAttribute`/`getAttribute`, `click`. It ALSO carries the session
 * HOST the page's `createTerminal` would already have built: a
 * `.session-toolbar[data-session-id]` inside `#term-<id>`. The controller's `findToolbar`/`findPane`
 * resolve them (below), so the strip mounts into the toolbar — never `document.body` — exactly as on the
 * page. `pane`/`toolbar` build their node on first ask (the page's DOM already has them).
 */
function fakeDocument() {
  const created = [];
  const panes = new Map();
  function makeEl(tag) {
    const el = {
      tagName: String(tag || '').toUpperCase(), parentNode: null,
      children: [], style: {}, attributes: {}, listeners: {},
      id: '', className: '', type: '', textContent: '', disabled: false,
      setAttribute(k, v) { this.attributes[k] = v; },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
      removeAttribute(k) { delete this.attributes[k]; },
      appendChild(c) { if (c.parentNode && typeof c.parentNode.removeChild === 'function') c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      click() { if (typeof this.listeners.click === 'function') this.listeners.click({ target: this }); },
      querySelector() { return null; },
      focus() {},
    };
    created.push(el);
    return el;
  }
  const doc = {
    createElement(tag) { return makeEl(tag); },
    byId(id) { return created.find((e) => e.id === id) || null; },
    /** The session pane the page already has in the DOM (`#term-<id>`), made on first ask. */
    pane(sessionId) {
      const key = `term-${sessionId}`;
      let pane = panes.get(key);
      if (!pane) { pane = makeEl('div'); pane.id = key; pane.className = 'term-container'; panes.set(key, pane); }
      return pane;
    },
    /** The session's own `.session-toolbar[data-session-id]` host, made on first ask. */
    toolbar(sessionId) {
      const pane = doc.pane(sessionId);
      let t = pane.children.find((c) => String(c.className || '').split(/\s+/).includes('session-toolbar'));
      if (!t) {
        t = makeEl('div');
        t.className = 'session-toolbar';
        t.setAttribute('data-session-id', String(sessionId));
        pane.appendChild(t);
      }
      return t;
    },
  };
  doc.body = makeEl('div');
  doc.body.id = 'body';
  return doc;
}

/** Session rows: `spec` maps id -> machine ('' = a local row) and optional extra meta. */
function ctmState(activeTab, spec) {
  const sessions = new Map();
  for (const [id, row] of Object.entries(spec)) {
    const machine = typeof row === 'string' ? row : row.machine;
    const extra = typeof row === 'string' ? {} : row.meta || {};
    sessions.set(id, { _id: id, id, meta: { ...(machine ? { machine, machineName: 'box-b' } : {}), ...extra } });
  }
  return { activeTab, sessions };
}

/**
 * A controller whose intervals and timeouts are captured (each fires only by an explicit call) and
 * whose tier-change hooks are recorded.
 */
function controller(win, opts = {}) {
  const clk = opts.clock || unitClock();
  const intervals = new Map();
  const timeouts = [];
  const hooks = { declared: [], reconciled: [], settled: [], keyframes: [] };
  let seq = 0;
  const doc = fakeDocument();
  const c = banner.createBannerController({
    root: win,
    document: doc,
    now: clk.now,
    setInterval: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { intervals.delete(id); },
    setTimeout: (fn, ms) => { const t = { fn, ms, id: ++seq }; timeouts.push(t); return t.id; },
    clearTimeout: (id) => { const i = timeouts.findIndex((t) => t.id === id); if (i >= 0) timeouts.splice(i, 1); },
    // The merged module renders every transport sentence through the pure renderer and mounts the strip
    // into the focused session's own toolbar — so both seams are wired here, as on the page.
    relayHeldKeys: renderer,
    // On the page this is the `window.CtmLinkDelayView` global the script tag installs.
    linkDelayView: delayView_,
    findToolbar: (id) => doc.toolbar(id),
    findPane: (id) => doc.pane(id),
    presentMachine: () => null,
    declareView: (reason) => { hooks.declared.push(reason); return true; },
    reconcileLifecycle: (row) => { hooks.reconciled.push(row._id); },
    settleEpisode: (s, reason) => {
      hooks.settled.push(reason);
      if (s._switchPaintEpisode) s._switchPaintEpisode.settled = true;
      s._switchPaintEpisode = null;
    },
    requestKeyframe: (id, o) => { hooks.keyframes.push({ id, reason: o && o.reason }); return true; },
    ...(opts.deps || {}),
  });
  return { c, clk, doc, intervals, timeouts, hooks };
}

const frame = (extra) => ({ type: 'relay-link-state', machine: BOX, state: 'open', silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '', ...extra });
const tiered = (tier, rtoMs, extra) => frame({ tier, srttMs: Math.round(rtoMs / 3), rtoMs, cause: '', boxLoad1: null, ...extra });

function bannerText(doc) {
  const el = doc.byId(banner.BANNER_ID);
  if (!el || el.style.display === 'none') return null;
  return el.children[0].textContent;
}

/** session-selectors.js loaded for real, with the projection sink and `window` under test control. */
function loadSelectors(win) {
  const projections = [];
  const cleared = [];
  const sandbox = {};
  sandbox.window = win || sandbox;
  sandbox.globalThis = sandbox;
  sandbox.console = console;
  sandbox._resumeClientSessionId = () => 's1';
  sandbox._presentationStore = {
    updateSessionPresentation(id, patch) { projections.push({ id, ...patch }); },
    getSessionState() { return null; },
  };
  sandbox._clearSessionLifecycle = (s, family) => { cleared.push(family); };
  sandbox.SessionPhase = SessionPhase;
  sandbox.state = { _lastStatusFrameAt: Date.now() };
  sandbox.statusAfterAttentionDismissal = (s, st) => st;
  sandbox._applyLoopingBadge = (s, st) => st;
  sandbox._applyBackgroundBadge = (s, st) => st;
  vm.createContext(sandbox);
  vm.runInContext(SESSION_SELECTORS, sandbox, { filename: 'session-selectors.js' });
  return { sandbox, projections, cleared };
}

/** A page-shaped `window.CTMRelayLinkState` backed by a real controller. */
function pageApi(c) {
  return {
    tierFor: (m) => c.tierFor(m),
    tierForSession: (row) => c.tierForSession(row),
    filterViewIds: (ids, a, s) => c.filterViewIds(ids, a, s),
    bootstrapHoldMs: (row) => c.bootstrapHoldMs(row),
    armWarmSelectDeadline: (s, id) => c.armWarmSelectDeadline(s, id),
  };
}

const reconnectingCopy = (name) => `Runs on ${name}. Reconnecting to it now — this updates by itself when the connection is back.`;
const unreachableCopy = (name) => `Runs on ${name}, which is not reachable right now. This is its last known state; it updates when that machine is back.`;
const MIRROR = (health) => ({ machine: BOX, machineName: 'box-b', parkReason: 'remote-mirror', lifecycleState: 'parked', machineHealth: health });

// ---------------------------------------------------------------------------------------------
// The tier store (one per-machine read API)
// ---------------------------------------------------------------------------------------------

describe('per-machine tier store', () => {
  test('tierFor returns the last frame\'s {tier, srttMs, rtoMs, cause}; null without a tier', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c } = controller(win);
    assert.equal(c.tierFor(BOX), null, 'no frame yet');
    c.handleMessage(frame());
    assert.equal(c.tierFor(BOX), null, 'a frame without `tier` (flag off) is no tier at all');
    c.handleMessage(tiered('poor', 4200, { cause: 'box-busy' }));
    assert.deepEqual(c.tierFor(BOX), { tier: 'poor', srttMs: 1400, rtoMs: 4200, cause: 'box-busy' });
    assert.equal(c.tierFor(OTHER_BOX), null, 'per machine');
    assert.deepEqual(c.tierForSession(win._ctmState.sessions.get('s1')), c.tierFor(BOX), 'a row resolves through meta.machine');
    assert.equal(c.tierForSession({ meta: {} }), null, 'a local row has no tier');
    c.handleMessage(frame());
    assert.equal(c.tierFor(BOX), null, 'the LAST frame wins: an untiered frame clears it');
  });

  test('junk tier/cause values are dropped, never guessed', () => {
    const e = banner.normalizeFrame(frame({ tier: 'excellent', cause: 'gremlins', rtoMs: -5 }), 1);
    assert.equal(e.tier, '');
    assert.equal(e.cause, '');
    assert.equal(e.rtoMs, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// The chip text
// ---------------------------------------------------------------------------------------------

describe('the unanswered-wait chip text', () => {
  test('a 2.5 s overdue probe on a busy box reads "No reply from box-b for 2 s", never the RTO', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win);
    c.handleMessage(frame({ state: 'slow', silentForMs: 2_500, srttMs: 5, rtoMs: 112, cause: 'box-busy', tier: 'poor' }));
    assert.equal(bannerText(doc), 'No reply from box-b for 2 s');
    assert.equal(doc.byId(banner.BANNER_ID).attributes['data-tone'], 'slow', 'one CSS hook for the wait, whatever the cause said');
    assert.equal(/0\.1 s/.test(bannerText(doc)), false, 'never the 100 ms RTO floor');
    assert.equal(/\d\.\d/.test(bannerText(doc)), false, 'never a decimal');
  });

  test('the sentence never names the cause — box-busy and network read exactly the same', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win);
    c.handleMessage(frame({ state: 'slow', silentForMs: 2_100, srttMs: 5, rtoMs: 4_200, cause: 'network', tier: 'poor' }));
    assert.equal(bannerText(doc), 'No reply from box-b for 2 s');
    assert.equal(/busy|network|Slow link/.test(bannerText(doc)), false, 'no cause clause, no "busy", no "Slow link"');
  });

  test('held keys while the wait is live are counted on the chip', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win);
    c.handleMessage(frame({ state: 'slow', silentForMs: 4_000, srttMs: 5, heldKeys: 3, tier: 'poor' }));
    assert.equal(bannerText(doc), 'No reply from box-b for 4 s · 3 keystrokes waiting to send');
  });

  test('an open link of any tier — poor, fair, or a 1200 ms srtt — shows nothing (srtt is not read)', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win);
    c.handleMessage(tiered('poor', 2_100));          // srtt 700: real, but an open link never waits
    assert.equal(bannerText(doc), null, 'a poor tier alone says nothing');
    c.handleMessage(tiered('fair', 1_400));          // srtt 467
    assert.equal(bannerText(doc), null, 'a fair tier alone says nothing');
    c.handleMessage(frame({ state: 'open', srttMs: 1_200, rtoMs: 4_200, tier: 'poor' }));
    assert.equal(bannerText(doc), null, 'a 1.2 s srtt on an OPEN link is not an unanswered wait');
    assert.equal(doc.byId(banner.BANNER_ID), null, 'nothing was even mounted — no delay chip for a live link');
    c.handleMessage(tiered('good', 300));
    assert.equal(bannerText(doc), null, 'good shows nothing');
  });

  test('output heard after the slow frame keeps the chip hidden', () => {
    const clk = unitClock();
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win, { clock: clk });
    c.noteTyped(BOX);                        // the owner typed at T
    clk.advance(1_000);
    c.noteHeard(BOX);                        // terminal output answered at T+1.0 s
    clk.advance(200);
    c.handleMessage(frame({ state: 'slow', silentForMs: 2_500, srttMs: 5, rtoMs: 112, cause: 'box-busy', tier: 'poor' }));
    assert.equal(bannerText(doc), null, 'the ping anchor was answered by output heard after it');
  });

  test('after the pong the chip hides on the SAME render — no dwell, no peak held', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc, clk, intervals } = controller(win);
    c.handleMessage(frame({ state: 'slow', silentForMs: 2_500, srttMs: 5, cause: 'box-busy', tier: 'poor' }));
    assert.equal(bannerText(doc), 'No reply from box-b for 2 s');
    clk.advance(500);
    c.handleMessage(frame({ state: 'open', srttMs: 317, tier: 'poor' })); // the overdue probe was answered
    assert.equal(bannerText(doc), null, 'the pong drops the chip at once — the 317 ms srtt is not held');
    assert.equal(intervals.size, 0, 'and the ticker is released with it');
  });

  test('down: "<box> unreachable since HH:MM", stable across repeated down frames', () => {
    const clk = unitClock(new Date(2026, 10, 23, 16, 28, 30).getTime());
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win, { clock: clk });
    c.handleMessage(tiered('down', 9000, { state: 'closed' }));
    assert.equal(bannerText(doc), 'box-b unreachable since 16:28');
    clk.advance(5 * 60_000);
    c.handleMessage(tiered('down', 9000, { state: 'closed' }));
    assert.equal(bannerText(doc), 'box-b unreachable since 16:28', 'the since-time does not move');
    c.handleMessage(tiered('down', 9000, { state: 'closed', heldKeys: 1 }));
    assert.equal(bannerText(doc), 'box-b unreachable since 16:28 · 1 keystroke waiting to send', 'singular, plain words');
    c.handleMessage(tiered('down', 9000, { state: 'closed', heldKeys: 2 }));
    assert.equal(bannerText(doc), 'box-b unreachable since 16:28 · 2 keystrokes waiting to send');
  });

  test('a refusal still outranks every chip; the chip only shows on its own box\'s tab', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX, s2: '' }) };
    const { c, doc } = controller(win);
    c.handleMessage(tiered('poor', 4000, { refusedKeys: 2 }));
    assert.equal(bannerText(doc), '2 keys not sent — retype');
    win._ctmState.activeTab = 's2';
    c.render();
    assert.equal(bannerText(doc), null, 'a local tab never shows another box\'s chip');
  });

  test('frames without a tier render exactly today\'s banners', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc } = controller(win);
    c.handleMessage(frame());
    assert.equal(bannerText(doc), null);
    c.handleMessage(frame({ state: 'silent', silentForMs: 4200, heldKeys: 3 }));
    assert.equal(bannerText(doc), 'box-b not responding · 4s · 3 keys waiting — sent in order when it reconnects');
    // With no `tier` on the frame the state view is exactly main's transport view for a closed link
    // — the same object the renderer feeds `stripText`, never a tier chip.
    assert.deepEqual(banner.bannerFor(banner.normalizeFrame(frame({ state: 'closed' }), 1000), 1000, 'Box Alpha'),
      { machine: 'Box Alpha', state: 'waiting', linkState: 'closed', tone: 'warn', count: 0, truncated: false, seconds: 0, expiresInSec: null, action: 'discard' });
  });
});

// ---------------------------------------------------------------------------------------------
// The parked card
// ---------------------------------------------------------------------------------------------

describe('the remote-mirror parked card follows the tier', () => {
  function parked(tierFrame, health) {
    const win = { _ctmState: ctmState('s1', { s1: { machine: BOX, meta: MIRROR(health) } }) };
    const ctl = controller(win);
    if (tierFrame) ctl.c.handleMessage(tierFrame);
    win.CTMRelayLinkState = pageApi(ctl.c);
    const h = loadSelectors(win);
    h.sandbox._projectSessionParked({ _id: 's1', id: 's1', meta: MIRROR(health) });
    return h;
  }

  for (const tier of ['good', 'fair', 'poor']) {
    test(`tier ${tier} -> no lifecycle card (the park family is cleared instead)`, () => {
      const h = parked(tiered(tier, 4000), 'unknown');
      assert.equal(h.projections.length, 0, 'no "Session parked" projection');
      assert.deepEqual(h.cleared, ['park'], 'a card already up is taken down');
    });
  }

  test('tier down -> the existing parked card text, byte for byte', () => {
    for (const [health, copy] of [['unreachable', unreachableCopy('box-b')], ['unknown', reconnectingCopy('box-b')]]) {
      const h = parked(tiered('down', 9000, { state: 'closed' }), health);
      assert.equal(h.projections.length, 1);
      assert.equal(h.projections[0].lifecycle, 'parked');
      assert.equal(h.projections[0].detail.title, 'Session parked');
      assert.equal(h.projections[0].detail.detail, copy);
    }
  });

  test('no tier known -> today\'s card for every health (flag off is byte-identical)', () => {
    for (const [health, copy] of [['unreachable', unreachableCopy('box-b')], ['unknown', reconnectingCopy('box-b')], ['restarting', reconnectingCopy('box-b')]]) {
      const withModule = parked(frame(), health);
      const withoutModule = (() => {
        const h = loadSelectors(null);
        h.sandbox._projectSessionParked({ _id: 's1', id: 's1', meta: MIRROR(health) });
        return h;
      })();
      assert.equal(JSON.stringify(withModule.projections), JSON.stringify(withoutModule.projections));
      assert.equal(withModule.projections[0].detail.detail, copy);
      assert.deepEqual(withModule.cleared, []);
    }
  });

  test('a failed Resume keeps its card at any tier (it is about the resume, not the link)', () => {
    const win = { _ctmState: ctmState('s1', { s1: { machine: BOX, meta: MIRROR('unknown') } }) };
    const ctl = controller(win);
    ctl.c.handleMessage(tiered('poor', 4000));
    win.CTMRelayLinkState = pageApi(ctl.c);
    const h = loadSelectors(win);
    h.sandbox._projectSessionParked({ _id: 's1', id: 's1', meta: MIRROR('unknown') }, { failed: true, failureDetail: 'box said no.' });
    assert.equal(h.projections.length, 1);
    assert.match(h.projections[0].detail.detail, /^Resume failed — box said no\./);
  });

  test('a tier change re-projects that box\'s remote-mirror rows and re-declares the view', () => {
    const win = { _ctmState: ctmState('m1', {
      m1: { machine: BOX, meta: MIRROR('unknown') },
      m2: { machine: OTHER_BOX, meta: { ...MIRROR('unknown'), machine: OTHER_BOX } },
      live: BOX,
    }) };
    const { c, hooks } = controller(win);
    c.handleMessage(tiered('poor', 4000));
    assert.deepEqual(hooks.reconciled, ['m1'], 'only remote-mirror rows of THAT box');
    assert.deepEqual(hooks.declared, ['link-tier']);
    c.handleMessage(tiered('poor', 4500));
    assert.deepEqual(hooks.declared, ['link-tier'], 'same tier: no hook');
    c.handleMessage(tiered('down', 9000));
    assert.deepEqual(hooks.reconciled, ['m1', 'm1']);
    assert.deepEqual(hooks.declared, ['link-tier', 'link-tier']);
  });
});

// ---------------------------------------------------------------------------------------------
// A parked row never renders "running"
// ---------------------------------------------------------------------------------------------

describe('a parked row never renders a "running" pill', () => {
  function statusOf(meta) {
    const h = loadSelectors(null);
    const s = { _id: 's1', meta, _statusRow: { status: 'running', verdictAt: Date.now() - 1000 } };
    return { st: h.sandbox.getSessionStatus(s), h, s };
  }

  test('a parked remote-mirror row + a running verdict kept from before -> not running', () => {
    for (const meta of [MIRROR('unknown'), MIRROR('unreachable'), { lifecycle_state: 'parked', park_reason: 'remote-mirror', machine: BOX }]) {
      const { st } = statusOf(meta);
      assert.notEqual(st.cls, 'running');
      assert.notEqual(st.text, 'Running');
    }
  });

  test('a live row with the same verdict still renders running (no collateral)', () => {
    const { st } = statusOf({ lifecycleState: 'live' });
    assert.equal(st.cls, 'running');
    assert.equal(st.text, 'Running');
  });

  test('_statusRowNeverStale is false for remote-mirror rows, true for other parked rows', () => {
    const h = loadSelectors(null);
    assert.equal(h.sandbox._statusRowNeverStale({ meta: MIRROR('unknown') }), false);
    assert.equal(h.sandbox._statusRowNeverStale({ meta: { lifecycleState: 'parked', parkReason: 'idle' } }), true);
    assert.equal(h.sandbox._statusRowNeverStale({ meta: { lifecycleState: 'deferred' } }), true);
  });

  test('the list-hydration restore of a previous live status is skipped for a parked incoming row', () => {
    // index.html's sessions-list hydration: the restore branch is gated on the incoming row.
    const src = extractFunctionSource(html, 'onSessionsList', { kind: 'function' }).text;
    assert.match(src, /const incomingParked = String\(sess\.lifecycleState \|\| sess\.lifecycle_state \|\| ''\) === 'parked';/);
    assert.match(src, /if \(\(hasIncomingLiveStatus \? !acceptedStatusVerdict : hadStampedVerdict\) && !incomingParked\) \{\s*if \(previousLiveStatus\.present\)/);
  });
});

// ---------------------------------------------------------------------------------------------
// The ticker stops at steady state; labels are cached
// ---------------------------------------------------------------------------------------------

describe('the 1 s ticker', () => {
  test('runs while something changes by itself; stops with no banner and no held keys', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, doc, clk, intervals } = controller(win);
    assert.equal(intervals.size, 0, 'baseline: no interval');
    c.handleMessage(frame({ state: 'silent', silentForMs: 4200, heldKeys: 2 }));
    assert.equal(intervals.size, 1, 'a silent link ticks');
    // The recovery holds the L5 "Reconnected" transient for 4 s — the ticker keeps running
    // until it retires, so the steady-state stop is asserted only after that deadline passes.
    c.handleMessage(frame());
    assert.equal(bannerText(doc), 'Reconnected to box-b · sent 2 waiting keys', 'the L5 transient shows');
    assert.equal(intervals.size, 1, 'the pending transient still ticks');
    clk.advance(banner.TRANSIENT_MS);
    const [[, tick]] = [...intervals.entries()];
    tick.fn();
    assert.equal(intervals.size, 0, 'transient retired at steady state: back to baseline');
    c.handleMessage(tiered('poor', 4000, { state: 'slow' }));
    assert.equal(intervals.size, 1, 'slow ticks');
    // No hide dwell — the first render that is not a live wait drops the chip AND releases the ticker.
    c.handleMessage(tiered('good', 200));
    assert.equal(intervals.size, 0, 'recovered: the chip is gone on the same render, so no ticker is needed');
    assert.equal(bannerText(doc), null, 'and the line is back to nothing');
  });

  test('an open link with held keys keeps ticking until they drain', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, intervals } = controller(win);
    c.handleMessage(frame({ heldKeys: 4 }));
    assert.equal(intervals.size, 1);
    c.handleMessage(frame({ heldKeys: 0 }));
    assert.equal(intervals.size, 0);
  });

  test('an undismissed refusal ticks; dismissing it stops the ticker', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, intervals } = controller(win);
    c.handleMessage(frame({ refusedKeys: 2 }));
    assert.equal(intervals.size, 1);
    c.dismissCurrent();
    assert.equal(intervals.size, 0);
  });

  test('a tick stops the ticker itself once nothing is left to show', () => {
    const win = { _ctmState: ctmState('s1', { s1: BOX }) };
    const { c, intervals } = controller(win);
    c.handleMessage(frame({ state: 'silent', silentForMs: 4200 }));
    const [[, tick]] = [...intervals.entries()];
    c._frames.set(BOX, { ...c._frames.get(BOX), state: 'open' }); // drained without a frame
    tick.fn();
    assert.equal(intervals.size, 0);
  });

  test('the label lookup does not walk the session rows on every tick', () => {
    let walks = 0;
    const rows = ctmState('s1', { s1: BOX, s2: '', s3: '' }).sessions;
    const counted = { get: (id) => rows.get(id), forEach: (fn) => { walks += 1; rows.forEach(fn); } };
    const win = { _ctmState: { activeTab: 's1', sessions: counted } };
    const { c, intervals } = controller(win);
    c.handleMessage(frame({ state: 'silent', silentForMs: 1000 }));
    const before = walks;
    const [[, tick]] = [...intervals.entries()];
    for (let i = 0; i < 10; i += 1) tick.fn();
    assert.equal(walks, before, 'ten ticks, zero row walks (label cached per machine)');
    c.handleMessage(frame({ state: 'silent', silentForMs: 2000 }));
    assert.equal(walks, before + 1, 'a new frame for the machine refreshes its label once');
  });
});

// ---------------------------------------------------------------------------------------------
// _declareView drops poor/down split leaves, re-declares on upgrade
// ---------------------------------------------------------------------------------------------

function loadDeclareView(win, state) {
  const src = [
    extractFunctionSource(html, '_collectVisibleSessionIds', { kind: 'function' }).text,
    // _declareView also declares the open reader tabs (_collectReviewIds reads
    // window.CTMNativeSubagentReview.tabInfo); without it the sliced body throws ReferenceError.
    extractFunctionSource(html, '_collectReviewIds', { kind: 'function' }).text,
    extractFunctionSource(html, '_declareView', { kind: 'function' }).text,
  ].join('\n');
  const sent = [];
  const factory = new Function(
    'state', 'send', 'window', 'allLeaves', 'document', '_scheduleActiveTerminalWebglUpgrade', '_retireDepartedTerminalBootstrapAwaitingLive',
    `let _lastDeclaredViewKey = null;
     let _lastDeclaredViewSocketGeneration = null;
     let _lastDeclaredView = { ids: new Set(), activeId: '' };
     ${src}
     return { declareView: _declareView, ledger: () => _lastDeclaredView };`,
  );
  const api = factory(state, (msg) => { sent.push(msg); return true; }, win,
    (node) => node.leaves.map((sessionId) => ({ sessionId })), { visibilityState: 'visible' }, () => true, () => {});
  return { ...api, sent };
}

function splitState() {
  const st = ctmState('B1', { A: '', B1: BOX, B2: BOX });
  return { ...st, splitRoot: { leaves: ['A', 'B1', 'B2'] }, _socketGeneration: 1 };
}

describe('view declaration at tier poor', () => {
  test('a split of [A-local, B1, B2] at poor declares [A-local, active B1]; fair re-declares the leaves', () => {
    const state = splitState();
    const win = { _ctmState: state };
    let dv = null;
    const ctl = controller(win, { deps: { declareView: (reason) => dv.declareView(reason) } });
    win.CTMRelayLinkState = pageApi(ctl.c);
    dv = loadDeclareView(win, state);

    dv.declareView('activate');
    assert.deepEqual(dv.sent[0].ids, ['A', 'B1', 'B2'], 'no tier yet: every leaf');

    ctl.c.handleMessage(tiered('poor', 4000));
    assert.equal(dv.sent.length, 2, 'the tier change re-declared');
    assert.deepEqual(dv.sent[1], { type: 'view', ids: ['A', 'B1'], activeId: 'B1', reason: 'link-tier', reviewIds: [] });
    assert.deepEqual([...dv.ledger().ids].sort(), ['A', 'B1'], 'the local ledger follows what was declared');

    ctl.c.handleMessage(tiered('fair', 2000));
    assert.equal(dv.sent.length, 3);
    assert.deepEqual(dv.sent[2], { type: 'view', ids: ['A', 'B1', 'B2'], activeId: 'B1', reason: 'link-tier', reviewIds: [] });
  });

  test('down drops the same leaves; the active id is never dropped', () => {
    const state = splitState();
    state.activeTab = 'A';
    const win = { _ctmState: state };
    const ctl = controller(win);
    ctl.c.handleMessage(tiered('down', 9000));
    win.CTMRelayLinkState = pageApi(ctl.c);
    const dv = loadDeclareView(win, state);
    dv.declareView('activate');
    assert.deepEqual(dv.sent[0].ids, ['A']);
    state.activeTab = 'B2';
    dv.declareView('activate');
    assert.deepEqual(dv.sent[1].ids, ['A', 'B2'], 'the box\'s active pane is always asked for');
  });

  test('frames without a tier -> _declareView output byte-identical to no module at all', () => {
    for (const activeTab of ['A', 'B1', 'B2']) {
      const withState = splitState(); withState.activeTab = activeTab;
      const win = { _ctmState: withState };
      const ctl = controller(win);
      ctl.c.handleMessage(frame());
      ctl.c.handleMessage(frame({ machine: OTHER_BOX }));
      win.CTMRelayLinkState = pageApi(ctl.c);
      const a = loadDeclareView(win, withState);
      const bareState = splitState(); bareState.activeTab = activeTab;
      const b = loadDeclareView({}, bareState);
      a.declareView('activate');
      b.declareView('activate');
      assert.equal(JSON.stringify(a.sent), JSON.stringify(b.sent));
    }
  });

  test('good/fair keep every leaf', () => {
    const state = splitState();
    const win = { _ctmState: state };
    const ctl = controller(win);
    for (const tier of ['good', 'fair']) {
      ctl.c.handleMessage(tiered(tier, 800));
      assert.deepEqual(ctl.c.filterViewIds(['A', 'B1', 'B2'], 'B1', state.sessions), ['A', 'B1', 'B2']);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The warm-select first-frame deadline
// ---------------------------------------------------------------------------------------------

describe('warm-select deadline', () => {
  test('max(5000, 2·rto): no frame by then -> settle "timeout" + exactly one keyframe-req', () => {
    const state = ctmState('s1', { s1: BOX });
    const win = { _ctmState: state };
    const { c, timeouts, hooks } = controller(win);
    c.handleMessage(tiered('poor', 4000));
    const s = state.sessions.get('s1');
    s._switchPaintEpisode = { sessionId: 's1', settled: false };
    assert.equal(c.armWarmSelectDeadline(s, 's1'), true);
    assert.equal(timeouts.length, 1);
    assert.equal(timeouts[0].ms, 8000, '2·4000');
    timeouts[0].fn();
    assert.deepEqual(hooks.settled, ['timeout']);
    assert.deepEqual(hooks.keyframes, [{ id: 's1', reason: 'warm-select-deadline' }]);
    timeouts[0].fn();
    assert.equal(hooks.keyframes.length, 1, 'a second firing (already settled) sends nothing');
  });

  test('the floor is 5000 ms on a fast box', () => {
    const state = ctmState('s1', { s1: BOX });
    const { c, timeouts } = controller({ _ctmState: state });
    c.handleMessage(tiered('good', 300));
    const s = state.sessions.get('s1');
    s._switchPaintEpisode = { settled: false };
    c.armWarmSelectDeadline(s, 's1');
    assert.equal(timeouts[0].ms, 5000);
    assert.equal(c.warmSelectDeadlineMs(s), 5000);
  });

  test('a frame that settles the episode first (or a later switch) disarms it', () => {
    const state = ctmState('s1', { s1: BOX });
    const { c, timeouts, hooks } = controller({ _ctmState: state });
    c.handleMessage(tiered('poor', 6000));
    const s = state.sessions.get('s1');
    const ep = { settled: false };
    s._switchPaintEpisode = ep;
    c.armWarmSelectDeadline(s, 's1');
    ep.settled = true; s._switchPaintEpisode = null; // the warm frame arrived
    timeouts[0].fn();
    assert.deepEqual(hooks.settled, []);
    assert.deepEqual(hooks.keyframes, []);
  });

  test('re-arming replaces the previous deadline (one timer per session)', () => {
    const state = ctmState('s1', { s1: BOX });
    const { c, timeouts } = controller({ _ctmState: state });
    c.handleMessage(tiered('poor', 6000));
    const s = state.sessions.get('s1');
    s._switchPaintEpisode = { settled: false };
    c.armWarmSelectDeadline(s, 's1');
    s._switchPaintEpisode = { settled: false };
    c.armWarmSelectDeadline(s, 's1');
    assert.equal(timeouts.length, 1);
  });

  test('local and untiered sessions arm nothing (today\'s path)', () => {
    const state = ctmState('s1', { s1: '', s2: BOX });
    const { c, timeouts } = controller({ _ctmState: state });
    c.handleMessage(frame());
    for (const id of ['s1', 's2']) {
      const s = state.sessions.get(id);
      s._switchPaintEpisode = { settled: false };
      assert.equal(c.armWarmSelectDeadline(s, id), false);
    }
    assert.equal(timeouts.length, 0);
  });

  test('_selectWarmSession arms it right after the warm episode begins', () => {
    const src = extractFunctionSource(html, '_selectWarmSession', { kind: 'function' }).text;
    const begin = src.indexOf('s._switchPaintEpisode.warmSelect = true');
    const arm = src.indexOf('window.CTMRelayLinkState?.armWarmSelectDeadline?.(s, id)');
    assert.ok(begin > 0 && arm > begin, 'armed after warmSelect is set, inside the same switch guard');
    assert.ok(arm < src.indexOf('state.activeTab = id;'), 'armed before the selection is committed');
  });
});

// ---------------------------------------------------------------------------------------------
// Bootstrap-held keys
// ---------------------------------------------------------------------------------------------

function loadHoldInput(win) {
  const constSrc = RUNTIME_10.match(/^const TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_(?:BYTES|MS) = [^;]+;$/gm).join('\n');
  const fnSrc = extractFunctionSource(RUNTIME_10, '_holdTerminalBootstrapInput', { kind: 'function' }).text;
  const timers = [];
  const factory = new Function('window', 'setTimeout', '_dropTerminalBootstrapHeldInput', '_clearTerminalBootstrapHeldInputTimer', '_noteTerminalInputRefused',
    `${constSrc}\n${fnSrc}\nreturn _holdTerminalBootstrapInput;`);
  const hold = factory(win, (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, () => true, () => {}, () => {});
  return { hold, timers };
}

describe('bootstrap-held key deadline', () => {
  test('a box with rto 4000 holds 8000 ms, not 3000', () => {
    const state = ctmState('s1', { s1: BOX });
    const win = { _ctmState: state };
    const ctl = controller(win);
    ctl.c.handleMessage(tiered('poor', 4000));
    win.CTMRelayLinkState = pageApi(ctl.c);
    const { hold, timers } = loadHoldInput(win);
    assert.equal(hold(state.sessions.get('s1'), 's1', 'a'), true);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 8000);
  });

  test('clamped to [3000, 15000]', () => {
    assert.equal(controller({ _ctmState: ctmState('s1', { s1: BOX }) }).c.bootstrapHoldMs({ meta: {} }), 0);
    for (const [rto, want] of [[200, 3000], [1000, 3000], [4000, 8000], [9000, 15000], [30000, 15000]]) {
      const state = ctmState('s1', { s1: BOX });
      const { c } = controller({ _ctmState: state });
      c.handleMessage(tiered('poor', rto));
      assert.equal(c.bootstrapHoldMs(state.sessions.get('s1')), want, `rto ${rto}`);
    }
  });

  test('a local session keeps 3000 ms; so does an untiered remote one; so does no module', () => {
    const state = ctmState('s1', { s1: '', s2: BOX });
    const win = { _ctmState: state };
    const ctl = controller(win);
    ctl.c.handleMessage(frame());
    win.CTMRelayLinkState = pageApi(ctl.c);
    for (const id of ['s1', 's2']) {
      const { hold, timers } = loadHoldInput(win);
      hold(state.sessions.get(id), id, 'a');
      assert.equal(timers[0].ms, 3000, id);
    }
    const bare = loadHoldInput({});
    bare.hold({ meta: { machine: BOX } }, 'x', 'a');
    assert.equal(bare.timers[0].ms, 3000);
  });
});

// ---------------------------------------------------------------------------------------------
// The parked card's "Resume requested..." latch always releases
// ---------------------------------------------------------------------------------------------

function el(tag) {
  const node = {
    tagName: tag, className: '', children: [], attributes: {}, dataset: {}, listeners: {}, textContent: '', disabled: false, type: '',
    append(...nodes) { node.children.push(...nodes); },
    appendChild(n) { node.children.push(n); return n; },
    replaceChildren(...nodes) { node.children = [...nodes]; },
    setAttribute(k, v) { node.attributes[k] = String(v); },
    addEventListener(ev, fn) { node.listeners[ev] = fn; },
  };
  return node;
}

/**
 * The REAL card painter and latch helpers from runtime-01.js. The presentation store is a tiny double
 * whose empty-patch update repaints the card exactly as the page's renderer would (same overlay, same
 * entry), so a released latch is visible as the button's text.
 */
function loadLatch(win) {
  const names = ['_paintSessionLifecycleCard', '_lifecycleWakeLatchMs', '_armLifecycleWakeLatch',
    '_lifecycleWakeLatchSpent', '_releaseLifecycleWakeLatch', '_releaseLifecycleWakeLatchesForMachine'];
  const latchStore = RUNTIME_01.match(/^const _lifecycleWakeLatches = new WeakMap\(\);$/m);
  assert.ok(latchStore, 'runtime-01.js keeps the latch bookkeeping in its module-scope WeakMap');
  const src = [latchStore[0], ...names.map((n) => extractFunctionSource(RUNTIME_01, n, { kind: 'function' }).text)].join('\n');
  const timers = [];
  const sent = [];
  const sessions = new Map();
  const mounted = new Map(); // id -> { overlay, entry }
  let sendOk = true;
  const store = {
    updateSessionPresentation(id, patch) {
      const m = mounted.get(id);
      if (m && Object.keys(patch).length === 0) api.paint(m.overlay, sessions.get(id), m.entry);
    },
  };
  const factory = new Function('document', 'window', 'state', 'send', 'setTimeout', 'clearTimeout', '_presentationStore', '_resumeClientSessionId',
    `${src}\nreturn { paint: _paintSessionLifecycleCard, releaseForMachine: _releaseLifecycleWakeLatchesForMachine, release: _releaseLifecycleWakeLatch };`);
  const api = factory({ createElement: el }, win, { sessions }, (m) => { sent.push(m); return sendOk; },
    (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    (t) => { if (t) t.live = false; },
    store, (s) => s._id);
  function mount(id, meta) {
    const s = { _id: id, id, meta: { lifecycleState: 'parked', ...meta } };
    sessions.set(id, s);
    const overlay = el('div');
    const entry = { lifecycle: 'parked', detail: { title: 'Session parked', detail: 'x' } };
    mounted.set(id, { overlay, entry });
    api.paint(overlay, s, entry);
    return { s, overlay, entry, button: () => overlay.children[0].children[3] };
  }
  return { api, mount, timers, sent, sessions, mounted, setSendOk: (v) => { sendOk = v; } };
}

describe('the "Resume requested..." latch releases', () => {
  test('(c) after max(10000, 3·rto) with no verdict -> "Resume session" again; one click = one wake', () => {
    const state = ctmState('r1', { r1: BOX });
    const win = { _ctmState: state };
    const ctl = controller(win);
    ctl.c.handleMessage(tiered('poor', 4000));
    win.CTMRelayLinkState = pageApi(ctl.c);
    const h = loadLatch(win);
    const card = h.mount('r1', { machine: BOX });
    card.button().listeners.click();
    assert.equal(card.button().textContent, 'Resume requested...');
    card.button().listeners.click(); // a second click on the latched card
    assert.equal(h.sent.length, 1, 'never more than one wake send per latch');
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 12000, '3·4000 beats the 10 s floor');
    h.timers[0].fn();
    assert.equal(card.s._lifecycleWakeRequestedAt, 0);
    assert.equal(card.button().textContent, 'Resume session');
    assert.equal(card.button().disabled, false);
    card.button().listeners.click();
    assert.equal(h.sent.length, 2, 'a NEW latch may send once more');
  });

  test('(c) a local session uses the 10 s floor', () => {
    const h = loadLatch({});
    const card = h.mount('l1', {});
    card.button().listeners.click();
    assert.equal(h.timers[0].ms, 10000);
  });

  test('(b) the box\'s relay-link-state going back to open releases its rows (and only its rows)', () => {
    const state = ctmState('r1', { r1: BOX, r2: OTHER_BOX });
    const win = { _ctmState: state };
    let h = null;
    const ctl = controller(win, { deps: { releaseWakeLatches: (m) => h.api.releaseForMachine(m) } });
    win.CTMRelayLinkState = pageApi(ctl.c);
    h = loadLatch(win);
    const a = h.mount('r1', { machine: BOX });
    const b = h.mount('r2', { machine: OTHER_BOX });
    a.button().listeners.click();
    b.button().listeners.click();
    ctl.c.handleMessage(frame({ state: 'silent', silentForMs: 5000 }));
    assert.equal(a.button().textContent, 'Resume requested...', 'not open yet');
    ctl.c.handleMessage(frame({ state: 'open' }));
    assert.equal(a.button().textContent, 'Resume session');
    assert.equal(b.button().textContent, 'Resume requested...', 'another box is untouched');
    assert.equal(h.timers[0].live, false, 'the deadline timer is cancelled with the latch');
    assert.equal(h.sent.length, 2, 'releasing never sends');
  });

  test('(a) a cleared + re-mounted card, a live row, or the server\'s "waking" each release it', () => {
    const h = loadLatch({});
    const card = h.mount('l1', {});
    card.button().listeners.click();
    const fresh = el('div'); // the card was cleared and a new overlay mounted
    h.api.paint(fresh, card.s, card.entry);
    assert.equal(fresh.children[0].children[3].textContent, 'Resume session');

    const live = h.mount('l2', {});
    live.button().listeners.click();
    live.s.meta.lifecycleState = 'live';
    h.api.paint(live.overlay, live.s, { lifecycle: 'parked', detail: { title: 'Session parked', detail: 'y' } });
    assert.equal(live.s._lifecycleWakeRequestedAt, 0);

    const waking = h.mount('l3', {});
    waking.button().listeners.click();
    h.api.paint(waking.overlay, waking.s, { lifecycle: 'waking' });
    h.api.paint(waking.overlay, waking.s, waking.entry); // the wake failed silently: parked again
    assert.equal(waking.button().textContent, 'Resume session');
  });

  test('a send that never left does not latch and arms no timer', () => {
    const h = loadLatch({});
    h.setSendOk(false);
    const card = h.mount('l1', {});
    card.button().listeners.click();
    assert.equal(Number(card.s._lifecycleWakeRequestedAt || 0), 0);
    assert.equal(h.timers.length, 0);
  });

  test('a stale deadline from an earlier latch never releases a newer one', () => {
    const h = loadLatch({});
    const card = h.mount('l1', {});
    card.button().listeners.click();
    const first = h.timers[0];
    h.api.release(card.s, 'verdict');
    card.s._lifecycleWakeRequestedAt = 0;
    card.button().listeners.click();
    const at = card.s._lifecycleWakeRequestedAt;
    first.fn(); // the old timer fires late
    assert.equal(card.s._lifecycleWakeRequestedAt, at);
  });
});

// =================================================================================================
describe('box-composer', () => {
  // The box-session composer bar (public/js/terminal/box-composer.js), driven through its injected-deps
  // factory with a small fake DOM that bubbles events, so the visibility rule, the one-shot send through
  // submitPrompt, the per-box hide memory and the no-focus / no-terminal-write rules run as shipped.

  const ROOT = path.join(__dirname, '..');

  // ---- fake DOM: listeners + bubbling + focus spy -------------------------------------------------
  function fakeElement(tag, calls) {
    const el = {
      tagName: String(tag).toUpperCase(), children: [], parentNode: null, style: {}, attrs: {}, listeners: {},
      textContent: '', value: '', disabled: false, id: '',
      get nextSibling() { const p = this.parentNode; if (!p) return null; const i = p.children.indexOf(this); return i >= 0 ? (p.children[i + 1] || null) : null; },
      get previousSibling() { const p = this.parentNode; if (!p) return null; const i = p.children.indexOf(this); return i > 0 ? p.children[i - 1] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this; this.children.push(child); return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, child); else this.children.push(child);
        child.parentNode = this; return child;
      },
      removeChild(child) { this.children = this.children.filter(c => c !== child); child.parentNode = null; return child; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      focus() { calls.focus.push(this); },
    };
    return el;
  }
  function dispatch(target, type, init) {
    const ev = Object.assign({ type, target, stopped: false, defaultPrevented: false }, init || {});
    ev.stopPropagation = () => { ev.stopped = true; };
    ev.preventDefault = () => { ev.defaultPrevented = true; };
    for (let node = target; node && !ev.stopped; node = node.parentNode) {
      for (const fn of (node.listeners && node.listeners[type]) || []) fn(ev);
    }
    return ev;
  }

  function memoryStorage() {
    const map = new Map();
    return {
      map,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: k => { map.delete(k); },
    };
  }
  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); },
  };

  const BOX_A = { machine: 'box-a.example', machineSelf: false };
  const BOX_B = { machine: 'box-b', machineSelf: false };

  // The composer reads the strip's per-machine delay view, so the harness feeds a FRAME through the
  // real public/js/core/link-delay-view.js and stores the view exactly as relay-link-state.js's store
  // does — no hand-written view literals to drift from the module.
  const NOW = 1_000_000;
  const SLOW = Object.freeze({ state: 'slow', silentForMs: 2_500, srttMs: 5, cause: 'box-busy', tier: 'poor' });   // an overdue probe on a busy box
  const FAST = Object.freeze({ state: 'open', silentForMs: 0, srttMs: 5, cause: '', tier: 'poor' });               // an answered probe
  const DOWN = Object.freeze({ state: 'closed', silentForMs: 9_000, srttMs: 0, cause: '', tier: 'down' });         // a down box

  function makeHarness(opts) {
    const o = opts || {};
    const calls = { focus: [], submit: [], docListeners: [], refit: [] };
    const panes = new Map();
    const toolbars = new Map();
    const frames = new Map(Object.entries(o.frames || { 'box-a.example': SLOW }));
    const views = new Map();   // machine -> the strip store's linkDelayView result
    const heard = new Map();   // machine -> {heardAt, typedAt}: what the page's output/input handlers stamped
    const machineOf = row => String(((row && row.meta) || {}).machine || '');
    let clock = NOW;   // the harness IS the strip's store: `tick()` advances its view memory
    const viewFor = (machine, entry) => delayView_.linkDelayView(views.get(machine) || null, entry, clock, heard.get(machine) || null);
    const setFrame = (machine, entry) => {
      // relay-link-state.js stamps `receivedAt` when the frame ARRIVES (the `entry.receivedAt - silentForMs`
      // probe anchor), so the harness must stamp it too: without it every `slow` frame anchors at 0 and no
      // view is ever visible.
      const norm = { machine, heldKeys: 0, refusedKeys: 0, ...entry, receivedAt: entry.receivedAt || clock };
      frames.set(machine, norm);
      const view = viewFor(machine, norm);
      views.set(machine, view);
      return view;
    };
    for (const [machine, entry] of [...frames]) setFrame(machine, entry);
    /** The strip's 1 s ticker, as far as the store goes: rebuild every machine's view at +ms. */
    const tick = (ms = 1_000) => {
      clock += ms;
      for (const [machine, entry] of frames) views.set(machine, viewFor(machine, entry));
    };
    /** The page's own stamps (relay-link-state.js `noteHeard` / `noteTyped`), then re-read. */
    const stamp = (machine, kind, at = clock) => {
      heard.set(machine, { ...(heard.get(machine) || {}), [kind]: at });
      views.set(machine, viewFor(machine, frames.get(machine) || null));
    };
    const document = {
      createElement: tag => fakeElement(tag, calls),
      getElementById: id => panes.get(id) || null,
      addEventListener: (type) => { calls.docListeners.push(type); },
    };
    const root = { CTM_AGENT_UI_FLAGS: o.flags || { sharedRenderer: true } };
    const sessions = new Map();
    const state = { activeTab: null, sessions };
    let submitImpl = o.submit || (() => Promise.resolve({ status: 'sent' }));
    const composer = createBoxComposer({
      root,
      document,
      storage: o.storage === undefined ? memoryStorage() : o.storage,
      tierForSession: row => {
        const entry = frames.get(machineOf(row));
        return entry ? { tier: entry.tier, srttMs: entry.srttMs, rtoMs: 2_100, cause: entry.cause } : null;
      },
      delayViewForSession: row => views.get(machineOf(row)) || null,
      linkDelayView: delayView_,
      presentMachine: o.presentMachine || null,
      findToolbar: id => (o.noToolbar ? null : toolbars.get(id) || null),
      refit: () => { calls.refit.push(1); },
      submitPrompt: (...args) => { calls.submit.push(args); return submitImpl(...args); },
    });
    // The page's DOM already holds the session's own `.session-toolbar` inside `#term-<id>` (where the
    // slow-link chip mounts), so the harness builds one; `sopts.banner` pre-mounts the chip stand-in.
    const addSession = (id, meta, sopts) => {
      const pane = fakeElement('div', calls);
      panes.set('term-' + id, pane);
      const toolbar = fakeElement('div', calls);
      toolbar.className = 'session-toolbar';
      toolbar.setAttribute('data-session-id', id);
      pane.appendChild(toolbar);
      toolbars.set(id, toolbar);
      if (sopts && sopts.banner) { const b = fakeElement('div', calls); b.id = 'relay-link-state-banner'; toolbar.appendChild(b); }
      const terminalEl = fakeElement('div', calls); // stands in for .xterm inside the pane
      pane.appendChild(terminalEl);
      const term = { write() { throw new Error('the composer must never write into the terminal'); } };
      sessions.set(id, { meta: { type: 'claude', ...(meta || {}) }, term, terminalEl });
      return pane;
    };
    return {
      composer, calls, state, frames, views, setFrame, tick, stamp, root, addSession, document,
      setSubmit: fn => { submitImpl = fn; },
      activate: id => { state.activeTab = id; return composer.sync(state); },
      bar: () => composer._bar(),
      reopen: () => composer._reopen(),
      toolbar: id => toolbars.get(id),
      textarea: () => composer._textarea(),
      status: () => composer._status(),
    };
  }
  const shown = h => !!h.bar() && h.bar().style.display === 'flex';
  const pillShown = h => !!h.reopen() && h.reopen().style.display === '';

  // ---- visibility and placement ------------------------------------------------------------------

  test('a visible delay view or a down tier opens the bar; a hidden view shows nothing at all', () => {
    // The incident frame (2.5 s overdue probe, box busy) is the surface.
    const h = makeHarness({ frames: { 'box-a.example': SLOW } });
    const pane = h.addSession('s1', BOX_A);
    assert.equal(h.activate('s1'), true);
    assert.ok(shown(h), 'a visible delay view opens the bar');
    assert.equal(h.bar().parentNode, pane, 'mounted inside #term-s1');
    assert.equal(h.bar().getAttribute('data-session-id'), 's1');
    assert.equal(h.textarea().placeholder, 'another machine is slow to answer: type here to send in one go');
    // A down box still opens the bar, worded by the module's own down sentence.
    const hd = makeHarness({ frames: { 'box-a.example': DOWN } });
    hd.addSession('s1', BOX_A);
    assert.equal(hd.activate('s1'), true, 'down opens the bar');
    assert.equal(hd.textarea().placeholder, 'another machine unreachable: type here to send when it is back.');
    // A poor tier at 5 ms says nothing — no bar AND no pill.
    const hf = makeHarness({ frames: { 'box-a.example': FAST } });
    hf.addSession('s1', BOX_A);
    assert.equal(hf.activate('s1'), false, 'a hidden delay view opens no bar');
    assert.equal(shown(hf), false, 'bar hidden');
    assert.equal(hf.bar(), null, 'the bar is never even built');
    assert.equal(pillShown(hf), false, 'the pill is gone too — the surface only exists while the delay is real');
    const h2 = makeHarness({ frames: { 'box-a.example': FAST } });
    h2.addSession('good', BOX_A);
    h2.addSession('untiered', { machine: 'box-c', machineSelf: false });
    h2.addSession('local', {});
    h2.addSession('self', { machine: 'box-a.example', machineSelf: true });
    h2.addSession('memda', { ...BOX_A, type: 'memda' });
    for (const id of ['good', 'untiered', 'local', 'self', 'memda']) {
      assert.equal(h2.activate(id), false, id);
      assert.equal(shown(h2), false, id + ' bar hidden');
      assert.equal(pillShown(h2), false, id + ' pill hidden');
    }
    assert.equal(shouldShow({ meta: BOX_A }, { tier: 'poor' }, { visible: true }), true);
    assert.equal(shouldShow({ meta: BOX_A }, { tier: 'poor' }, { visible: false }), false, 'a tier alone never shows it');
    assert.equal(shouldShow({ meta: BOX_A }, { tier: 'down' }, null), true, 'down shows it without a view');
    assert.equal(shouldShow({ meta: BOX_A }, null, null), false);
    assert.equal(isBoxSession({ meta: {} }), false);
  });

  test('defaultOpen is the one show rule: a visible delay view or a down tier, nothing else', () => {
    assert.equal(defaultOpen({ visible: true }, 'poor'), true);
    assert.equal(defaultOpen({ visible: false }, 'poor'), false);
    assert.equal(defaultOpen(null, 'down'), true);
    assert.equal(defaultOpen({ visible: false }, 'down'), true);
    assert.equal(defaultOpen({ visible: false }, 'good'), false);
    assert.equal(defaultOpen(null, ''), false);
    assert.equal(defaultOpen(null, null), false);
    assert.equal(downHint('Box Alpha'), 'Box Alpha unreachable: type here to send when it is back.');
  });

  test('the open bar is an in-flow row inside #term-<active id> (no overlay) and follows the active session', () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW, 'box-b': SLOW } });
    const paneA = h.addSession('a', BOX_A);
    const paneB = h.addSession('b', BOX_B);
    h.addSession('local', {});
    h.activate('a');
    assert.equal(h.bar().parentNode, paneA);
    assert.equal(h.bar().style.cssText.includes('position:absolute'), false, 'no overlay positioning');
    assert.ok(h.bar().style.cssText.includes('flex:0 0 auto'), 'an in-flow row, not a floating box');
    h.activate('b');
    assert.equal(h.bar().parentNode, paneB, 're-parented into the new pane');
    // box-b recovers (an `open` frame is not a live wait): the view hides at once and the bar closes.
    h.setFrame('box-b', FAST);
    h.tick(6_000);
    h.composer.sync(h.state);
    assert.equal(shown(h), false);
    h.activate('local');
    assert.equal(shown(h), false);
  });

  test('output heard after the slow frame keeps the bar (and the chip) hidden', () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW } });
    h.addSession('s1', BOX_A);
    h.activate('s1');
    assert.ok(shown(h), 'the unanswered wait opens the bar while nothing has been heard');
    // The owner typed at T, terminal output answered at T+1.0 s, and the hub's slow frame landed at T+1.2 s.
    h.stamp('box-a.example', 'typedAt', NOW);
    h.tick(1_000);
    h.stamp('box-a.example', 'heardAt', NOW + 1_000);
    h.tick(200);
    assert.equal(h.composer.sync(h.state), false, 'the ping anchor was answered by output heard after it');
    assert.equal(shown(h), false, 'the bar hides on the frame that answers the wait');
    assert.equal(h.bar().style.display, 'none');
    assert.equal(pillShown(h), false, 'the pill is gone too');
  });

  test('the open bar sits after the .xterm stand-in (a row under the terminal, never over its text)', () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW } });
    const pane = h.addSession('s1', BOX_A);
    h.activate('s1');
    const kids = pane.children;
    assert.equal(kids[kids.length - 1], h.bar(), 'the bar is the LAST child of the pane');
    assert.ok(kids.indexOf(h.state.sessions.get('s1').terminalEl) < kids.indexOf(h.bar()), 'after .xterm');
  });

  test('the pill rides the toolbar right after the slow-link chip and never inside the pane', () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_PREFIX + 'box-a.example', '1'); // the owner hid the bar: the pill is the surface
    const h = makeHarness({ storage, frames: { 'box-a.example': SLOW } });
    const pane = h.addSession('s1', BOX_A, { banner: true });
    h.activate('s1');
    const toolbar = h.toolbar('s1');
    assert.equal(h.reopen().parentNode, toolbar, 'the pill is a child of the session toolbar');
    assert.notEqual(h.reopen().parentNode, pane, 'never the pane');
    assert.equal(toolbar.children[0].id, 'relay-link-state-banner');
    assert.equal(toolbar.children[1], h.reopen(), 'immediately AFTER the chip');
    assert.equal(h.reopen().getAttribute('title'), 'another machine is slow to answer: type here to send in one go');
  });

  test('the pill title names the box; the hide button says why (its own title)', () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_PREFIX + 'box-a.example', '1');
    const h = makeHarness({ storage, frames: { 'box-a.example': SLOW } });
    h.addSession('s1', { machine: 'box-a.example', machineSelf: false, machineName: 'Box Alpha' });
    h.activate('s1');
    assert.equal(h.reopen().getAttribute('title'), 'Box Alpha is slow to answer: type here to send in one go');
    assert.equal(h.textarea().placeholder, 'Box Alpha is slow to answer: type here to send in one go');
    // A down box has no delay view to word it — the module's own static sentence.
    h.setFrame('box-a.example', DOWN);
    h.composer.sync(h.state);
    assert.equal(h.reopen().getAttribute('title'), 'Box Alpha unreachable: type here to send when it is back.');
    assert.equal(h.textarea().placeholder, 'Box Alpha unreachable: type here to send when it is back.');
    const hideButton = h.bar().children.find(c => c.attrs['aria-label'] === 'Hide');
    assert.equal(hideButton.getAttribute('title'), 'Hide the slow-link composer for Box Alpha');
  });

  test('no toolbar -> no pill; the bar still opens', () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_PREFIX + 'box-a.example', '1');
    const hf = makeHarness({ storage, frames: { 'box-a.example': SLOW }, noToolbar: true });
    hf.addSession('s1', BOX_A);
    hf.activate('s1');
    assert.equal(hf.reopen().style.display, 'none', 'no toolbar -> no pill');
    const hp = makeHarness({ frames: { 'box-a.example': SLOW }, noToolbar: true });
    hp.addSession('s1', BOX_A);
    assert.equal(hp.activate('s1'), true, 'the bar still opens without a toolbar');
    assert.equal(hp.reopen().style.display, 'none', 'and no pill is placed');
  });

  // ---- show rule + refit ------------------------------------------------------

  test('show rule: a hidden delay view shows nothing and never refits; a visible one opens the bar and refits once', () => {
    const hf = makeHarness({ frames: { 'box-a.example': FAST } });
    hf.addSession('s1', BOX_A);
    assert.equal(hf.activate('s1'), false, 'a 5 ms link opens no bar');
    assert.equal(pillShown(hf), false, 'and no pill: the surface only exists while the delay is real');
    assert.equal(hf.calls.refit.length, 0, 'no bar opened -> no refit');
    hf.composer.sync(hf.state);
    assert.equal(hf.calls.refit.length, 0, 'a repeat sync that changes nothing never refits');
    const hp = makeHarness({ frames: { 'box-a.example': SLOW } });
    hp.addSession('s1', BOX_A);
    assert.equal(hp.activate('s1'), true, 'a 2.5 s delay opens the bar');
    assert.equal(hp.calls.refit.length, 1, 'exactly one refit on open');
    hp.composer.sync(hp.state);
    assert.equal(hp.calls.refit.length, 1, 'a repeat sync changes nothing -> no refit');
  });

  test('a sync never moves the open bar while the owner is typing in it (a moved node would lose focus)', () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW } });
    const pane = h.addSession('s1', BOX_A);
    h.activate('s1');
    assert.equal(pane.children[pane.children.length - 1], h.bar(), 'the bar starts last');
    const late = pane.appendChild({ children: [], parentNode: null, style: {} }); // e.g. a late overlay node
    h.document.activeElement = h.textarea();
    h.activate('s1');
    assert.equal(pane.children[pane.children.length - 1], late, 'typing: the bar is not re-appended');
    assert.equal(h.bar().parentNode, pane);
    h.document.activeElement = null;
    h.activate('s1');
    assert.equal(pane.children[pane.children.length - 1], h.bar(), 'not typing: the bar is last again');
  });

  test('the owner choice holds within a real delay: \'1\' hides the bar and leaves the pill as the surface', () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_PREFIX + 'box-a.example', '0');
    const hf = makeHarness({ storage, frames: { 'box-a.example': SLOW } });
    hf.addSession('s1', BOX_A);
    assert.equal(hf.activate('s1'), true, '\'0\' opens the bar on a real delay');
    assert.equal(pillShown(hf), false, 'an open bar hides the pill');

    const storage2 = memoryStorage();
    storage2.setItem(STORAGE_PREFIX + 'box-a.example', '1');
    const hp = makeHarness({ storage: storage2, frames: { 'box-a.example': SLOW } });
    hp.addSession('s1', BOX_A);
    assert.equal(hp.activate('s1'), false, '\'1\' keeps the bar hidden while the delay is real');
    assert.equal(pillShown(hp), true, 'the pill is the surface instead');
  });

  test('a refit fires once per open/close flip, and on a move to another pane while open', () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW, 'box-b': SLOW } });
    h.addSession('a', BOX_A);
    h.addSession('b', BOX_B);
    h.activate('a');
    assert.equal(h.calls.refit.length, 1, 'open -> one refit');
    h.activate('b');
    assert.equal(h.calls.refit.length, 2, 'moved to another pane while open -> one refit');
    h.composer.sync(h.state);
    h.composer.sync(h.state);
    assert.equal(h.calls.refit.length, 2, 'no flip -> no refit');
    h.setFrame('box-b', FAST);
    h.tick(6_000);                 // No dwell — the recovered frame's view is hidden immediately
    h.composer.sync(h.state);
    assert.equal(h.calls.refit.length, 3, 'close -> one refit');
  });

  test('the pill click opens the bar and writes \'0\'; × hides it and writes \'1\'', () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_PREFIX + 'box-a.example', '1');
    const h = makeHarness({ storage, frames: { 'box-a.example': SLOW } });
    h.addSession('s1', BOX_A);
    h.activate('s1');
    dispatch(h.reopen(), 'click');
    assert.ok(shown(h), 'the pill opens the bar');
    assert.equal(pillShown(h), false, 'the pill hides once the bar is open');
    assert.equal(storage.getItem(STORAGE_PREFIX + 'box-a.example'), '0');
    assert.equal(h.calls.refit.length, 1, 'opening via the pill refits once');
    const hideButton = h.bar().children.find(c => c.attrs['aria-label'] === 'Hide');
    dispatch(hideButton, 'click');
    assert.equal(shown(h), false);
    assert.equal(pillShown(h), true);
    assert.equal(storage.getItem(STORAGE_PREFIX + 'box-a.example'), '1');
    assert.equal(h.calls.refit.length, 2, 'closing refits once');
  });

  test('flag off (CTM_HUB_DESKTOP_PARITY=0 -> CTM_AGENT_UI_FLAGS.hubDesktopParity false): never shown', () => {
    const h = makeHarness({ flags: { sharedRenderer: true, hubDesktopParity: false } });
    h.addSession('s1', BOX_A);
    assert.equal(h.activate('s1'), false);
    assert.equal(h.bar(), null, 'not even built');
  });

  // ---- sending ------------------------------------------------------------------------------------

  test('Enter calls submitPrompt(sessionId, text, {source:"box-composer"}) once; the bar shows Sending…, then Sent', async () => {
    let resolve;
    const h = makeHarness({ submit: () => new Promise(r => { resolve = r; }) });
    h.addSession('s1', BOX_A);
    h.activate('s1');
    h.textarea().value = 'run the tests please';
    const ev = dispatch(h.textarea(), 'keydown', { key: 'Enter' });
    assert.equal(ev.defaultPrevented, true, 'Enter does not insert a newline');
    dispatch(h.textarea(), 'keydown', { key: 'Enter' }); // a second Enter while in flight
    assert.equal(h.calls.submit.length, 1, 'exactly one submit');
    assert.deepEqual(h.calls.submit[0], ['s1', 'run the tests please', { source: SOURCE }]);
    assert.equal(SOURCE, 'box-composer');
    assert.equal(h.status().textContent, 'Sending…');
    assert.equal(h.status().getAttribute('data-state'), 'sending');
    resolve({ status: 'sent', clientMessageId: 'c1' });
    await new Promise(r => setImmediate(r));
    assert.equal(h.status().textContent, 'Sent');
    assert.equal(h.status().getAttribute('data-state'), 'sent');
    assert.equal(h.textarea().value, '', 'sent text is cleared');
  });

  test('Shift+Enter, IME composition and empty text never send', () => {
    const h = makeHarness();
    h.addSession('s1', BOX_A);
    h.activate('s1');
    h.textarea().value = 'line one';
    assert.equal(dispatch(h.textarea(), 'keydown', { key: 'Enter', shiftKey: true }).defaultPrevented, false);
    dispatch(h.textarea(), 'keydown', { key: 'Enter', isComposing: true });
    h.textarea().value = '   ';
    dispatch(h.textarea(), 'keydown', { key: 'Enter' });
    assert.equal(h.calls.submit.length, 0);
  });

  test('a refusal keeps the text and says why; a thrown submit is handled the same way', async () => {
    const h = makeHarness({ submit: () => Promise.resolve({ status: 'needs_attention', message: 'The agent is not ready yet.' }) });
    h.addSession('s1', BOX_A);
    h.activate('s1');
    h.textarea().value = 'hello';
    await h.composer.send();
    assert.equal(h.status().textContent, 'Not sent — The agent is not ready yet.');
    assert.equal(h.status().getAttribute('data-state'), 'failed');
    assert.equal(h.textarea().value, 'hello', 'nothing typed is lost');
    h.setSubmit(() => { throw new Error('socket closed'); });
    await h.composer.send();
    assert.equal(h.status().textContent, 'Not sent — socket closed');
    assert.equal(h.calls.submit.length, 2);
  });

  test('each session keeps its own unsent text and status when the bar moves between panes', async () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW, 'box-b': DOWN } });
    h.addSession('a', BOX_A);
    h.addSession('b', BOX_B);
    h.activate('a');
    h.textarea().value = 'draft for a';
    dispatch(h.textarea(), 'input');
    h.activate('b');
    assert.equal(h.textarea().value, '', 'b starts empty');
    h.textarea().value = 'for b';
    await h.composer.send();
    assert.equal(h.calls.submit[0][0], 'b', 'sent to the session the bar is showing');
    h.activate('a');
    assert.equal(h.textarea().value, 'draft for a');
    assert.equal(h.status().textContent, '', 'b\'s "Sent" is not shown on a');
  });

  // ---- focus and terminal isolation ---------------------------------------------------------------

  test('a key typed into the focused terminal never reaches the bar; the bar listens on its own nodes only', () => {
    const h = makeHarness();
    h.addSession('s1', BOX_A);
    h.activate('s1');
    const terminalEl = h.state.sessions.get('s1').terminalEl;
    for (const key of ['a', 'Enter', 'Escape', '/']) dispatch(terminalEl, 'keydown', { key });
    dispatch(terminalEl, 'input', { data: 'abc' });
    assert.equal(h.textarea().value, '', 'terminal keys do not land in the bar');
    assert.equal(h.calls.submit.length, 0, 'and send nothing');
    assert.deepEqual(h.calls.docListeners, [], 'no document-level key handler');
  });

  test('keys and clicks inside the bar stop at the bar (a pane handler cannot pull focus to the terminal)', () => {
    const h = makeHarness();
    const pane = h.addSession('s1', BOX_A);
    h.activate('s1');
    const paneSaw = [];
    for (const type of ['mousedown', 'click', 'keydown', 'input']) pane.addEventListener(type, () => paneSaw.push(type));
    dispatch(h.textarea(), 'mousedown');
    dispatch(h.textarea(), 'click');
    dispatch(h.textarea(), 'keydown', { key: 'x' });
    dispatch(h.textarea(), 'input');
    assert.deepEqual(paneSaw, []);
  });

  test('the bar never takes focus on its own and never writes into the terminal', async () => {
    const h = makeHarness({ frames: { 'box-a.example': SLOW, 'box-b': FAST } });
    h.addSession('a', BOX_A);
    h.addSession('b', BOX_B);
    h.activate('a');
    h.activate('b');
    h.composer.sync(h.state);
    h.textarea().value = 'go';
    await h.composer.send(); // term.write would throw (see addSession)
    assert.deepEqual(h.calls.focus, [], 'focus() is never called');
    const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'terminal', 'box-composer.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\.focus\s*\(/.test(src), false, 'no focus() call in the module');
    assert.equal(/\.write\s*\(/.test(src), false, 'no write() call in the module');
  });

  // ---- hide memory -------------------------------------------------------------------------------

  test('hide is remembered per box across reloads; the Compose pill brings it back', () => {
    const storage = memoryStorage();
    const h = makeHarness({ storage, frames: { 'box-a.example': SLOW, 'box-b': SLOW } });
    h.addSession('a', BOX_A);
    h.addSession('b', BOX_B);
    h.activate('a');
    const hideButton = h.bar().children.find(c => c.attrs['aria-label'] === 'Hide');
    dispatch(hideButton, 'click');
    assert.equal(shown(h), false);
    assert.equal(h.composer._reopen().style.display, '', 'the Compose pill shows instead');
    assert.equal(storage.getItem(STORAGE_PREFIX + 'box-a.example'), '1');
    h.activate('b');
    assert.ok(shown(h), 'another box is not hidden');

    const reloaded = makeHarness({ storage, frames: { 'box-a.example': SLOW } });
    reloaded.addSession('a', BOX_A);
    assert.equal(reloaded.activate('a'), false, 'still hidden after a reload');
    dispatch(reloaded.composer._reopen(), 'click');
    assert.ok(shown(reloaded));
    assert.equal(storage.getItem(STORAGE_PREFIX + 'box-a.example'), '0', 'the pill click remembers the OPEN choice');
  });

  test('with storage throwing, hide still works for the page and nothing throws', () => {
    for (const storage of [throwingStorage, null]) {
      const h = makeHarness({ storage });
      h.addSession('s1', BOX_A);
      assert.equal(h.activate('s1'), true, 'unreadable storage = not hidden');
      const hideButton = h.bar().children.find(c => c.attrs['aria-label'] === 'Hide');
      assert.doesNotThrow(() => dispatch(hideButton, 'click'));
      assert.equal(shown(h), false);
      assert.equal(h.composer.sync(h.state), false, 'the in-memory copy keeps it hidden');
    }
  });

  // ---- page wiring -------------------------------------------------------------------------------

  test('index.html loads the module with one script tag; relay-link-state.js syncs it from _render', () => {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.equal((html.match(/<script src="js\/terminal\/box-composer\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/g) || []).length, 1);
    const rls = fs.readFileSync(path.join(ROOT, 'public', 'js', 'terminal', 'relay-link-state.js'), 'utf8');
    assert.equal((rls.match(/CTMBoxComposer\.sync\(/g) || []).length, 1, 'exactly one call');
  });
});
