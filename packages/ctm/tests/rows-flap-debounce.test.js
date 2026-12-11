'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  rowsFlapResizeDecision,
  SMALL_ROWS_DELTA,
  DEBOUNCE_MS,
  MAX_HOLD_MS,
} = require('../lib/rows-flap-debounce');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { createClientDiagHandler } = require('../lib/client-diag-handler');

test('rows-only micro-flap is debounced (the 64<->66 resume jitter)', () => {
  const d = rowsFlapResizeDecision({ reqCols: 403, reqRows: 66, ptyCols: 403, ptyRows: 64 });
  assert.equal(d.action, 'debounce');
  assert.equal(d.reason, 'rows-only-micro-flap');
  assert.equal(d.deltaRows, 2);

  const back = rowsFlapResizeDecision({ reqCols: 403, reqRows: 64, ptyCols: 403, ptyRows: 66 });
  assert.equal(back.action, 'debounce');
  assert.equal(back.deltaRows, -2);
});

test('proposal equal to the current PTY grid is a noop (bounce back)', () => {
  const d = rowsFlapResizeDecision({ reqCols: 403, reqRows: 64, ptyCols: 403, ptyRows: 64 });
  assert.equal(d.action, 'noop');
  assert.equal(d.reason, 'equal');
});

test('a cols change is a genuine resize — apply immediately, never debounced', () => {
  const d = rowsFlapResizeDecision({ reqCols: 200, reqRows: 66, ptyCols: 403, ptyRows: 64 });
  assert.equal(d.action, 'apply-now');
  assert.equal(d.reason, 'cols-change');
});

test('a large rows delta (beyond the flap band) applies immediately', () => {
  const d = rowsFlapResizeDecision({ reqCols: 403, reqRows: 80, ptyCols: 403, ptyRows: 64 });
  assert.equal(d.action, 'apply-now');
  assert.equal(d.reason, 'large-rows-delta');
  // exactly at the band edge is still a flap
  const edge = rowsFlapResizeDecision({ reqCols: 403, reqRows: 64 + SMALL_ROWS_DELTA, ptyCols: 403, ptyRows: 64 });
  assert.equal(edge.action, 'debounce');
  // one past the band edge is genuine
  const past = rowsFlapResizeDecision({ reqCols: 403, reqRows: 64 + SMALL_ROWS_DELTA + 1, ptyCols: 403, ptyRows: 64 });
  assert.equal(past.action, 'apply-now');
});

test('no baseline (fresh/zero dims) applies immediately', () => {
  assert.equal(rowsFlapResizeDecision({ reqCols: 0, reqRows: 66, ptyCols: 403, ptyRows: 64 }).action, 'apply-now');
  assert.equal(rowsFlapResizeDecision({ reqCols: 403, reqRows: 66, ptyCols: 0, ptyRows: 0 }).reason, 'no-baseline');
});

test('a micro-flap pending past max-hold converges (apply-now) instead of stranding', () => {
  const queuedAt = 1_000_000;
  // still inside the hold window → keep debouncing
  const held = rowsFlapResizeDecision({
    reqCols: 403, reqRows: 66, ptyCols: 403, ptyRows: 64,
    pendingQueuedAt: queuedAt, now: queuedAt + MAX_HOLD_MS - 1,
  });
  assert.equal(held.action, 'debounce');
  // past the hold window → force it through
  const converged = rowsFlapResizeDecision({
    reqCols: 403, reqRows: 66, ptyCols: 403, ptyRows: 64,
    pendingQueuedAt: queuedAt, now: queuedAt + MAX_HOLD_MS,
  });
  assert.equal(converged.action, 'apply-now');
  assert.equal(converged.reason, 'max-hold');
});

test('custom smallRowsDelta / maxHoldMs overrides are honoured', () => {
  // widen the band so a 5-row delta counts as a flap
  const d = rowsFlapResizeDecision({ reqCols: 403, reqRows: 69, ptyCols: 403, ptyRows: 64, smallRowsDelta: 5 });
  assert.equal(d.action, 'debounce');
  // shrink the hold so it converges sooner
  const c = rowsFlapResizeDecision({
    reqCols: 403, reqRows: 66, ptyCols: 403, ptyRows: 64,
    pendingQueuedAt: 100, now: 100 + 50, maxHoldMs: 50,
  });
  assert.equal(c.action, 'apply-now');
  assert.equal(c.reason, 'max-hold');
});

test('exports sane defaults', () => {
  assert.equal(SMALL_ROWS_DELTA, 3);
  assert.ok(DEBOUNCE_MS > 0 && MAX_HOLD_MS > DEBOUNCE_MS);
});

test('server transfers the first rows-flap queue time into the streaming policy', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const defer = source.slice(source.indexOf('function _deferPrimaryPtyResizeIfStreaming'), source.indexOf('function _armPtyResizeGuard'));
  assert.match(defer, /rowsFlapQueuedAt/);
  assert.match(defer, /queuedAt: prev \? prev\.queuedAt : rowsFlapQueuedAt/);
  assert.match(defer, /flapMaxHoldMs:[\s\S]*?ROWS_FLAP_MAX_HOLD_MS/);
});

// Layout census beacon (half-height container incident).
const censusSrc = fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-04.js'), 'utf8');
const fnText = extractFunctionSource(censusSrc, '_terminalAreaLayoutCensus', { kind: 'function' }).text;
// The census's label rule and its in-flow test were factored out to top-level helpers so the
// shared-area beacon shares one predicate; the census slice needs them alongside it.
const labelFnText = extractFunctionSource(censusSrc, '_terminalAreaElementLabel', { kind: 'function' }).text;
const inFlowFnText = extractFunctionSource(censusSrc, '_terminalAreaInFlowBox', { kind: 'function' }).text;

const SECRET = 'sk-SECRET-token-123';
function el(o) {
  const attrs = Object.assign({}, o.attrs);
  if (o.cls !== undefined && attrs.class === undefined) attrs.class = o.cls;
  if (o.sid !== undefined && attrs['data-session-id'] === undefined) attrs['data-session-id'] = o.sid;
  const e = { id: o.id || '', className: o.cls || '', children: [], parentElement: null, nodeType: 1,
    textContent: SECRET, _h: o.h == null ? 100 : o.h, _display: o.display || 'block', _pos: o.pos || 'static',
    _opacity: o.opacity, _attrs: attrs, _sid: o.sid,
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n); },
    getBoundingClientRect() { return { height: this._h }; } };
  return e;
}
function adopt(p, ...kids) { for (const k of kids) { k.parentElement = p; p.children.push(k); } return p; }
function run(area, container, { throwing = false } = {}) {
  const actives = [];
  (function walk(n) { for (const c of n.children) { if (/\bterm-container\b/.test(c.className) && /\bactive\b/.test(c.className)) actives.push(c); walk(c); } })(area);
  const ctx = { document: { getElementById: (id) => (id === 'terminal-area' ? area : null),
    querySelectorAll: () => actives },
    getComputedStyle: (e) => { if (throwing) throw new Error('boom'); return { display: e._display, position: e._pos }; } };
  vm.createContext(ctx);
  vm.runInContext(fnText + '\n' + labelFnText + '\n' + inFlowFnText + '\nthis.f = _terminalAreaLayoutCensus;', ctx);
  return ctx.f(container);
}

function scenario() {
  const area = el({ id: 'terminal-area', h: 766 });
  const welcome = el({ id: 'welcome', h: 383, display: 'flex' });
  const tc = el({ cls: 'term-container active', h: 383, sid: 'abcdef123456' });
  const wsess = el({ cls: 'memda-session', h: 766, pos: 'absolute' });
  const hidden = el({ cls: 'panel', h: 500, display: 'none' });
  adopt(area, welcome, tc, wsess, hidden);
  adopt(tc, el({ cls: 'reader-pane extra', h: 200 }));
  return { area, tc };
}

test('case 1: names in-flow children only', () => {
  const { area, tc } = scenario();
  const r = run(area, tc);
  assert.equal(r.layoutAreaInFlow, 2);
  assert.ok(r.layoutArea.includes('#welcome:383:flex'));
  assert.ok(r.layoutArea.includes('.term-container.active:383:block'));
  assert.ok(!r.layoutArea.includes('memda-session') && !r.layoutArea.includes('panel'));
  assert.equal(r.layoutActive, 1);
  assert.equal(r.layoutActiveIds, 'abcdef12');
  assert.equal(r.layoutParent, '#terminal-area');
  assert.equal(r.layoutInner, '.reader-pane.extra:200:block');
});

test('case 2: two active containers', () => {
  const area = el({ id: 'terminal-area' });
  const a = el({ cls: 'term-container active', sid: '1111111122222222' });
  const b = el({ cls: 'term-container active', sid: '33333333444' });
  adopt(area, a, b);
  const r = run(area, a);
  assert.equal(r.layoutActive, 2);
  assert.equal(r.layoutActiveIds, '11111111,33333333');
});

test('case 3: throwing getComputedStyle returns layoutError', () => {
  const { area, tc } = scenario();
  const r = run(area, tc, { throwing: true });
  assert.deepEqual(Object.keys(r), ['layoutError']);
  assert.equal(r.layoutError, 'boom');
});

test('case 4: textContent never leaks', () => {
  const { area, tc } = scenario();
  assert.ok(!JSON.stringify(run(area, tc)).includes(SECRET));
});

test('case 5: bounded strings and key count', () => {
  const area = el({ id: 'terminal-area' });
  const tc = el({ cls: 'term-container active', sid: 'x'.repeat(50) });
  adopt(area, tc);
  for (let i = 0; i < 20; i++) adopt(area, el({ cls: 'aaaaaaaaaaaaaaaaaaaaaaaa-' + i + ' bbbbbbbbbbbbbbbbbbbbbbbbbbbb' }));
  for (let i = 0; i < 20; i++) adopt(tc, el({ id: 'i'.repeat(60) + i }));
  const r = run(area, tc);
  assert.ok(Object.keys(r).length <= 6);
  for (const v of Object.values(r)) if (typeof v === 'string') assert.ok(v.length <= 120);
  assert.ok(r.layoutParent.length <= 40);
  assert.equal(r.layoutAreaInFlow, 21);
});

test('census survives the real client-diag sanitizer with rows-flap fields', () => {
  const { area, tc } = scenario();
  const census = run(area, tc);
  const recorded = [];
  const session = {};
  const handler = createClientDiagHandler({
    getSession: () => session,
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
  });
  const base = { phase: 'stream-hold:x', cols: 120, fromRows: 43, toRows: 21, cellH: 17.8,
    termAreaH: 766, tabbarH: 36, queueBarH: 0, containerH: 383, innerH: 900, dpr: 2 };
  assert.equal(Object.keys(base).length, 11);
  handler({}, { id: 's1', event: 'rows-flap', details: { ...base, ...census } });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].event, 'client-rows-flap');
  for (const [k, v] of Object.entries(census)) assert.equal(recorded[0].details[k], v, k);
  for (const [k, v] of Object.entries(base)) assert.equal(recorded[0].details[k], v, k);
});

// ── shared-terminal-area beacon ──
//
// The module under test is a classic browser script, so the whole file runs in a bare vm context:
// `document`/`window` are absent at load (the file's self-install therefore stays inert), and each
// test installs the watch itself with injected observers, clock, frames and send.

function loadRuntimeSource() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(censusSrc, sandbox);
  return sandbox;
}

// Fake MutationObserver/ResizeObserver: construction is recorded, callbacks are driven by hand.
function fakeObservers() {
  const mutation = [];
  const resize = [];
  function FakeMutationObserver(cb) { this.cb = cb; this.observed = []; mutation.push(this); }
  FakeMutationObserver.prototype.observe = function (target, options) { this.observed.push({ target, options }); };
  FakeMutationObserver.prototype.disconnect = function () { this.observed = []; };
  function FakeResizeObserver(cb) { this.cb = cb; this.observed = []; resize.push(this); }
  FakeResizeObserver.prototype.observe = function (target) { this.observed.push(target); };
  FakeResizeObserver.prototype.disconnect = function () { this.observed = []; };
  return { mutation, resize, MutationObserver: FakeMutationObserver, ResizeObserver: FakeResizeObserver };
}

function fakeClock() {
  let clock = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => clock,
    setTimer(fn, ms) { const id = nextId; nextId += 1; timers.set(id, { fn, at: clock + (Number(ms) || 0) }); return id; },
    clearTimer(id) { timers.delete(id); },
    advance(ms) {
      const target = clock + ms;
      for (let guard = 0; guard < 50; guard += 1) {
        let due = null;
        for (const [id, timer] of timers) if (timer.at <= target && (!due || timer.at < due.timer.at)) due = { id, timer };
        if (!due) break;
        timers.delete(due.id);
        clock = due.timer.at;
        due.timer.fn();
      }
      clock = target;
    },
    pending: () => timers.size,
  };
}

function fakeFrames() {
  const queue = [];
  return {
    raf(fn) { queue.push(fn); return queue.length; },
    flush() { for (let guard = 0; queue.length && guard < 20; guard += 1) queue.shift()(); },
    pending: () => queue.length,
  };
}

function watchScenario(opts = {}) {
  const sandbox = loadRuntimeSource();
  const observers = fakeObservers();
  const clock = fakeClock();
  const frames = fakeFrames();
  const sent = [];
  const activeTab = opts.activeTab === undefined ? 'abcdef123456' : opts.activeTab;
  const state = { activeTab, sessions: new Map() };
  if (opts.knownSessions === undefined) state.sessions.set('abcdef123456', { id: 'abcdef123456' });
  else for (const id of opts.knownSessions) state.sessions.set(id, { id });

  const area = el({ id: 'terminal-area', h: 821 });
  const welcome = el({ id: 'welcome', h: 410, display: 'flex', attrs: { class: 'welcome', style: 'display:flex' } });
  const tc = el({ id: 'term-abcdef123456', cls: 'term-container active', h: 411, sid: 'abcdef123456' });
  adopt(area, welcome, tc);

  const env = { throwing: false };
  const doc = {
    hidden: false,
    listeners: [],
    getElementById: (id) => (id === 'terminal-area' ? area : (id === 'term-abcdef123456' ? tc : null)),
    querySelectorAll: () => [tc],
    addEventListener(type, fn) { if (type === 'visibilitychange') this.listeners.push(fn); },
  };
  sandbox.document = doc;
  sandbox.window = { MutationObserver: observers.MutationObserver, ResizeObserver: observers.ResizeObserver, _ctmState: state };
  sandbox.getComputedStyle = (node) => {
    if (env.throwing) throw new Error('boom');
    return { display: node._display, position: node._pos, opacity: node._opacity == null ? '1' : node._opacity };
  };

  const installed = sandbox._installTerminalAreaShareWatch({
    doc, win: sandbox.window, send: (message) => sent.push(message), now: clock.now,
    raf: frames.raf, setTimer: clock.setTimer, clearTimer: clock.clearTimer, getState: () => state,
  });

  return {
    sandbox, observers, clock, frames, sent, state, doc, area, welcome, tc, env, installed,
    mutate(records) { for (const observer of observers.mutation) observer.cb(records); },
    flush() { frames.flush(); },
  };
}

function styleMutation(target, oldValue = 'display:none') {
  return { type: 'attributes', attributeName: 'style', oldValue, target };
}

test('details name the stray in-flow child, and null when the area is not shared', () => {
  const sandbox = loadRuntimeSource();
  sandbox.getComputedStyle = (node) => ({ display: node._display, position: node._pos, opacity: '1' });
  const area = el({ id: 'terminal-area', h: 766 });
  const welcome = el({ id: 'welcome', h: 383, display: 'flex' });
  const tc = el({ id: 'term-abcdef123456', cls: 'term-container active', h: 383, sid: 'abcdef123456' });
  adopt(area, welcome, tc);
  sandbox.document = { getElementById: (id) => (id === 'terminal-area' ? area : tc), querySelectorAll: () => [tc] };

  const census = sandbox._terminalAreaLayoutCensus(tc);
  assert.equal(census.layoutAreaInFlow, 2);
  const details = sandbox._terminalAreaSharedDetails(area, 'abcdef123456', census,
    [{ t: 1000, text: '.term-container.active class +active' }], 1500, new Map([['abcdef123456', {}]]));
  assert.ok(details);
  assert.equal(details.layoutAreaInFlow, 2);
  assert.equal(details.extraCount, 1);
  assert.equal(details.extra1Label, '#welcome');
  assert.equal(details.extra2Label, '');
  assert.equal(details.selected, 'abcdef12');
  assert.equal(details.mut1, '500ms .term-container.active class +active');
  assert.equal(details.mut2, '');

  welcome._h = 0;   // the stray child is out of flow → the rule does not hold
  const single = sandbox._terminalAreaLayoutCensus(tc);
  assert.equal(single.layoutAreaInFlow, 1);
  assert.equal(sandbox._terminalAreaSharedDetails(area, 'abcdef123456', single, [], 0, new Map()), null);
});

test('the extra term-container is named by sid, flags and session membership', () => {
  const sandbox = loadRuntimeSource();
  sandbox.getComputedStyle = (node) => ({ display: node._display, position: node._pos, opacity: '1' });
  const area = el({ id: 'terminal-area', h: 821 });
  const selected = el({ id: 'term-abcdef123456', cls: 'term-container active', h: 410, sid: 'abcdef123456' });
  const extra = el({ id: 'term-99887766aaaa', cls: 'term-container active', h: 411, sid: '99887766aaaa',
    attrs: { inert: '', 'aria-hidden': 'false' } });
  adopt(area, selected, extra);
  const census = { layoutAreaInFlow: 2, layoutArea: '#term-abcdef123456:410:block;#term-99887766aaaa:411:block',
    layoutActive: 2, layoutActiveIds: 'abcdef12,99887766', layoutParent: '#terminal-area', layoutInner: '' };

  const known = sandbox._terminalAreaSharedDetails(area, 'abcdef123456', census, [], 0, new Map([['99887766aaaa', {}]]));
  assert.equal(known.extraCount, 1);
  assert.equal(known.extra1Sid, '99887766');
  assert.equal(known.extra1Classes, 'term-container active');
  assert.ok(known.extra1Flags.includes('inert=1'), known.extra1Flags);
  assert.ok(known.extra1Flags.includes('hidden=0'), known.extra1Flags);
  assert.ok(known.extra1Flags.includes('ariaHidden=false'), known.extra1Flags);
  assert.equal(known.extra1Style, 'display:block,opacity:1,h:411');
  assert.equal(known.extra1Known, true);

  const unknown = sandbox._terminalAreaSharedDetails(area, 'abcdef123456', census, [], 0, new Map());
  assert.equal(unknown.extra1Sid, '99887766');
  assert.equal(unknown.extra1Known, false);
});

test('mutation labels name the class/attribute/child change but never text', () => {
  const sandbox = loadRuntimeSource();
  const label = sandbox._terminalAreaMutationLabel;

  const classLabel = label({ type: 'attributes', attributeName: 'class',
    oldValue: 'term-container warm-retained-hidden', target: el({ cls: 'term-container active' }) }, 0);
  assert.ok(classLabel.includes('+active'), classLabel);
  assert.ok(classLabel.includes('-warm-retained-hidden'), classLabel);
  assert.ok(classLabel.includes('.term-container.active'), classLabel);

  const styleLabel = label({ type: 'attributes', attributeName: 'style', oldValue: 'x'.repeat(60),
    target: el({ attrs: { style: 'y'.repeat(60) } }) }, 0);
  assert.ok(styleLabel.includes('style ' + 'x'.repeat(30) + '>' + 'y'.repeat(30)), styleLabel);
  assert.ok(!styleLabel.includes('x'.repeat(31)) && !styleLabel.includes('y'.repeat(31)));
  assert.ok(styleLabel.length <= 120);

  const added = label({ type: 'childList', addedNodes: [el({ id: 'welcome' })], removedNodes: [],
    target: el({ id: 'terminal-area' }) }, 0);
  assert.ok(added.includes('+child #welcome'), added);
  const removed = label({ type: 'childList', addedNodes: [], removedNodes: [el({ cls: 'reader-pane extra' })],
    target: el({ id: 'terminal-area' }) }, 0);
  assert.ok(removed.includes('-child .reader-pane.extra'), removed);

  assert.equal(label({ type: 'childList', addedNodes: [], removedNodes: [], target: el({ id: 'x' }) }, 0), '');
  assert.equal(label(null, 0), '');
  assert.ok(!JSON.stringify([classLabel, styleLabel, added, removed]).includes(SECRET));
});

test('the 500 ms confirmation gates one start/end pair per episode', () => {
  // (1) shared for 499 ms and then unshared → nothing is sent
  const early = watchScenario();
  early.mutate([styleMutation(early.welcome)]);
  early.flush();
  assert.equal(early.clock.pending(), 1, 'a shared check arms exactly one confirm timer');
  early.clock.advance(499);
  early.welcome._h = 0;
  early.mutate([styleMutation(early.welcome)]);
  early.flush();
  assert.equal(early.clock.pending(), 0, 'going unshared clears the pending confirm');
  early.clock.advance(5000);
  assert.equal(early.sent.length, 0);

  // (2) shared past 500 ms → exactly one start, and further mutations while shared send nothing more
  const s = watchScenario();
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);
  assert.equal(s.sent.length, 1, JSON.stringify(s.sent));
  assert.equal(s.sent[0].type, 'client-diag');
  assert.equal(s.sent[0].id, 'abcdef123456');
  assert.equal(s.sent[0].event, 'terminal-area-shared');
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(1000);
  assert.equal(s.sent.length, 1);

  // (3) unshared → exactly one end beacon whose durationMs is the fake elapsed time
  s.welcome._h = 0;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].event, 'terminal-area-shared-end');
  assert.equal(s.sent[1].details.durationMs, 1000);

  // (4) shared again → a new episode (a second start)
  s.welcome._h = 410;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);
  assert.equal(s.sent.length, 3);
  assert.equal(s.sent[2].event, 'terminal-area-shared');
  assert.equal(s.clock.pending(), 0);
});

test('every beacon survives the real client-diag sanitizer unchanged', () => {
  const s = watchScenario();
  s.mutate([{ type: 'attributes', attributeName: 'class', oldValue: 'term-container warm-retained-hidden', target: s.welcome }]);
  s.flush();
  s.clock.advance(500);
  s.welcome._h = 0;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  assert.equal(s.sent.length, 2);

  const recorded = [];
  const handler = createClientDiagHandler({
    getSession: () => ({ id: 'abcdef123456' }),
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
  });
  for (const message of s.sent) {
    const keys = Object.keys(message.details);
    assert.ok(keys.length <= 32, 'key count ' + keys.length);
    for (const [key, value] of Object.entries(message.details)) {
      assert.ok(['number', 'boolean', 'string'].includes(typeof value), key + ' is ' + typeof value);
      if (typeof value === 'string') assert.ok(value.length <= 120, key + ' length ' + value.length);
    }
    handler({}, message);
  }
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].event, 'client-terminal-area-shared');
  assert.equal(recorded[1].event, 'client-terminal-area-shared-end');
  // Copied out of the vm realm so the comparison is on the payload, not on a foreign prototype.
  assert.deepEqual({ ...recorded[0].details }, { ...s.sent[0].details });
  assert.deepEqual({ ...recorded[1].details }, { ...s.sent[1].details });
});

test('no selected session sends nothing, but the episode still opens and closes', () => {
  const s = watchScenario({ activeTab: null, knownSessions: [] });
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);            // episode opens
  assert.equal(s.sent.length, 0);
  s.welcome._h = 0;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();                       // episode closes
  assert.equal(s.sent.length, 0);
  s.clock.advance(1000);
  assert.equal(s.sent.length, 0);
  assert.equal(s.clock.pending(), 0);

  // ...and a panel id is not a session either
  s.state.activeTab = 'review';
  s.welcome._h = 410;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);
  s.welcome._h = 0;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  assert.equal(s.sent.length, 0);

  // a second cycle with a real selection still produces its pair → the machine was not wedged
  s.state.activeTab = 'abcdef123456';
  s.state.sessions.set('abcdef123456', { id: 'abcdef123456' });
  s.welcome._h = 410;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].event, 'terminal-area-shared');
  s.welcome._h = 0;
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].event, 'terminal-area-shared-end');
});

test('a throwing getComputedStyle reports layoutError and never escapes a callback', () => {
  const s = watchScenario();
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);
  assert.equal(s.sent.length, 1);

  s.env.throwing = true;
  assert.doesNotThrow(() => s.mutate([styleMutation(s.welcome)]));
  assert.doesNotThrow(() => s.flush());
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].event, 'terminal-area-shared-end');
  assert.equal(s.sent[1].details.layoutError, 'boom');
  assert.equal(s.sent[1].details.durationMs, 0);

  // and a fresh install on a throwing DOM must not throw either
  const fresh = watchScenario();
  fresh.env.throwing = true;
  assert.doesNotThrow(() => fresh.mutate([styleMutation(fresh.welcome)]));
  assert.doesNotThrow(() => fresh.flush());
  assert.equal(fresh.sent.length, 0);
});

test('the watch observes precisely (no subtree), is idempotent, and refuses a page without #terminal-area', () => {
  const ATTRIBUTE_FILTER = ['class', 'style', 'hidden', 'inert', 'aria-hidden'];
  const s = watchScenario();
  assert.equal(s.installed, true);
  assert.equal(s.observers.mutation.length, 1);
  assert.equal(s.observers.resize.length, 1);
  assert.equal(s.doc.listeners.length, 1);

  // (a) the area itself is observed for childList only -- observation must NOT be transitive.
  const observed = s.observers.mutation[0].observed;
  assert.equal(observed[0].target, s.area);
  assert.equal(observed[0].options.childList, true);
  assert.equal(observed[0].options.subtree, undefined);
  assert.equal(observed[0].options.attributes, undefined);

  // (b) every current direct child is observed for the attribute set, and nothing more.
  assert.equal(observed.length, 1 + s.area.children.length);
  for (let i = 1; i < observed.length; i += 1) {
    assert.equal(observed[i].target, s.area.children[i - 1]);
    assert.equal(observed[i].options.attributes, true);
    assert.equal(observed[i].options.attributeOldValue, true);
    assert.equal(observed[i].options.subtree, undefined);
    assert.deepEqual([...observed[i].options.attributeFilter], ATTRIBUTE_FILTER);
  }
  // no observe call anywhere in the watch may be transitive
  for (const call of observed) assert.equal(call.options.subtree, undefined);

  // (c) a child added later is observed from the childList record that announced it.
  const added = el({ id: 'term-99887766aaaa', cls: 'term-container', h: 200, sid: '99887766aaaa' });
  adopt(s.area, added);
  s.mutate([{ type: 'childList', target: s.area, addedNodes: [added], removedNodes: [] }]);
  const forAdded = observed.filter((call) => call.target === added);
  assert.equal(forAdded.length, 1);
  assert.deepEqual([...forAdded[0].options.attributeFilter], ATTRIBUTE_FILTER);
  assert.equal(forAdded[0].options.subtree, undefined);

  // idempotent: a second install constructs no second observer and re-registers nothing.
  const observedBefore = observed.length;
  const second = s.sandbox._installTerminalAreaShareWatch({
    doc: s.doc, win: s.sandbox.window, send: () => {}, now: s.clock.now, raf: s.frames.raf,
    setTimer: s.clock.setTimer, clearTimer: s.clock.clearTimer, getState: () => s.state,
  });
  assert.equal(second, true);
  assert.equal(s.observers.mutation.length, 1);
  assert.equal(s.observers.resize.length, 1);
  assert.equal(observed.length, observedBefore);

  const bare = loadRuntimeSource();
  bare.document = { getElementById: () => null };
  assert.equal(bare._installTerminalAreaShareWatch({}), false);
});

test('meta: the half-height container geometry (area 821, children 410/411) starts a beacon naming both', () => {
  const s = watchScenario();
  s.mutate([styleMutation(s.welcome)]);
  s.flush();
  s.clock.advance(500);
  assert.equal(s.sent.length, 1);
  const details = s.sent[0].details;
  assert.equal(details.layoutAreaInFlow, 2);
  assert.equal(details.layoutActive, 1);
  assert.ok(details.layoutArea.includes('#welcome:410:flex'), details.layoutArea);
  assert.ok(details.layoutArea.includes('#term-abcdef123456:411:block'), details.layoutArea);
  assert.equal(details.extraCount, 1);
  assert.equal(details.extra1Label, '#welcome');
  assert.equal(details.extra1Style, 'display:flex,opacity:1,h:410');
  assert.ok(details.mut1.includes('#welcome style display:none>display:flex'), details.mut1);
});

test('constants: the confirmation window and ring depth are the designed ones', () => {
  const sandbox = loadRuntimeSource();
  assert.equal(vm.runInContext('TERMINAL_AREA_SHARED_CONFIRM_MS', sandbox), 500);
  assert.equal(vm.runInContext('TERMINAL_AREA_MUTATION_RING', sandbox), 8);
});
