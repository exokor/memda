'use strict';

// Conv view UX chrome unit tests.
// One file for the three small desktop modules, so the tests/ file-count
// ratchet does not grow per module (tools/test-file-count-lint.js):
//   • conversation-follow.js       — follow-bottom state and its pure helpers (fake scroller + RO)
//   • conversation-jump-latest.js  — Jump button label/visibility/count, outline actions, current row
//   • conversation-update-pill.js  — the delayed "Updating…" overlay (injected timer, no clock)
// Everything is pure/fake: no DOM, no real timers, no server.

const assert = require('node:assert/strict');
const test = require('node:test');

const Follow = require('../public/js/conversation-follow');
const Jump = require('../public/js/conversation-jump-latest');
const Pill = require('../public/js/conversation-update-pill');

// ── conversation-follow.js ───────────────────────────────────────────────────────────────────────

function fakeScroller({ scrollHeight = 2000, clientHeight = 600, scrollTop = 0, clientWidth = 900, offsetWidth = 900 } = {}) {
  const listeners = new Map();
  const el = {
    scrollHeight, clientHeight, clientWidth, offsetWidth,
    _top: scrollTop,
    get scrollTop() { return this._top; },
    set scrollTop(value) { this._top = Math.max(0, Math.min(Number(value), this.scrollHeight - this.clientHeight)); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    fire(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ type, target: el, ...event }); },
    listenerCount(type) { return listeners.get(type)?.size || 0; },
  };
  return el;
}

function fakeResizeObserverClass() {
  const instances = [];
  class FakeRO {
    constructor(callback) { this.callback = callback; this.targets = []; this.disconnected = false; instances.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.disconnected = true; }
    trigger() { if (!this.disconnected) this.callback([]); }
  }
  return { FakeRO, instances };
}

test('distanceFromBottom is scrollHeight - scrollTop - clientHeight, never negative', () => {
  assert.equal(Follow.distanceFromBottom({ scrollHeight: 2650, scrollTop: 1012, clientHeight: 644 }), 994);
  assert.equal(Follow.distanceFromBottom({ scrollHeight: 500, scrollTop: 0, clientHeight: 600 }), 0);
  assert.equal(Follow.distanceFromBottom(null), 0);
});

test('isUserScrollUpIntent: wheel up, up keys and a scrollbar grab are intents; the rest are not', () => {
  const scroller = fakeScroller({ clientWidth: 885, offsetWidth: 900 });
  const is = (event) => Follow.isUserScrollUpIntent(event, scroller);
  assert.equal(is({ type: 'wheel', deltaY: -40 }), true);
  assert.equal(is({ type: 'wheel', deltaY: 40 }), false);
  assert.equal(is({ type: 'wheel', deltaY: -40, ctrlKey: true }), false, 'a ctrl-wheel is a zoom');
  for (const key of ['PageUp', 'ArrowUp', 'Home']) assert.equal(is({ type: 'keydown', key, target: {} }), true, key);
  assert.equal(is({ type: 'keydown', key: ' ', shiftKey: true, target: {} }), true);
  assert.equal(is({ type: 'keydown', key: ' ', target: {} }), false);
  assert.equal(is({ type: 'keydown', key: 'End', target: {} }), false);
  assert.equal(is({ type: 'keydown', key: 'ArrowUp', target: { tagName: 'TEXTAREA' } }), false, 'typing is not scrolling');
  assert.equal(is({ type: 'pointerdown', target: scroller, offsetX: 890 }), true, 'a press on the scrollbar gutter');
  assert.equal(is({ type: 'pointerdown', target: scroller, offsetX: 100 }), false);
  assert.equal(is({ type: 'pointerdown', target: {}, offsetX: 890 }), false, 'a press on content');
  assert.equal(is(null), false);
});

test('attachFollow starts following; a resize re-pins in the same callback', () => {
  const { FakeRO, instances } = fakeResizeObserverClass();
  const scroller = fakeScroller({ scrollHeight: 1656, clientHeight: 600, scrollTop: 0 });
  const list = {};
  const follow = Follow.attachFollow(scroller, list, { ResizeObserver: FakeRO });
  assert.equal(follow.isFollowing(), true);
  assert.deepEqual(instances[0].targets, [scroller, list], 'observes the scroller and the list');
  follow.follow();
  assert.equal(scroller.scrollTop, 1056);
  // Placeholders resolve to their real heights: the list grows by 994 px after the pin.
  scroller.scrollHeight = 2650;
  assert.equal(Follow.distanceFromBottom(scroller), 994);
  instances[0].trigger();
  assert.equal(Follow.distanceFromBottom(scroller), 0, 'the re-pin closes the gap');
  scroller.fire('scroll');
  assert.equal(follow.isFollowing(), true, 'its own pin is not reader movement');
});

test('a user scroll-up intent releases; growth then never moves the reader', () => {
  const { FakeRO, instances } = fakeResizeObserverClass();
  const changes = [];
  const scroller = fakeScroller({ scrollHeight: 3000, clientHeight: 600 });
  const follow = Follow.attachFollow(scroller, {}, { ResizeObserver: FakeRO, onFollowChange: (value) => changes.push(value) });
  follow.follow();
  scroller.fire('wheel', { deltaY: -120 });
  assert.equal(follow.isFollowing(), false);
  scroller.scrollTop = 2280; // the wheel moved the reader 120 px up
  scroller.fire('scroll');
  assert.equal(follow.isFollowing(), false, 'inside the threshold, but moving up: still released');
  scroller.scrollHeight = 4000;
  instances[0].trigger();
  assert.equal(scroller.scrollTop, 2280, 'no pin while released');
  assert.deepEqual(changes, [false]);
});

test('reaching the bottom, or moving down into the threshold, resumes following', () => {
  const scroller = fakeScroller({ scrollHeight: 3000, clientHeight: 600, scrollTop: 1000 });
  const follow = Follow.attachFollow(scroller, {}, { ResizeObserver: null });
  follow.release();
  scroller.scrollTop = 2350; // moved down to 50 px from the bottom
  scroller.fire('scroll');
  assert.equal(follow.isFollowing(), true);
  follow.release();
  scroller.scrollTop = 1000;
  scroller.fire('scroll');
  scroller.scrollTop = 2400; // at the bottom
  scroller.fire('scroll');
  assert.equal(follow.isFollowing(), true);
});

test('a scroll that moves the reader up past the threshold with no resize releases (scrollbar drag, prompt jump)', () => {
  const scroller = fakeScroller({ scrollHeight: 3000, clientHeight: 600 });
  const follow = Follow.attachFollow(scroller, {}, { ResizeObserver: null });
  follow.follow();
  scroller.fire('scroll');
  scroller.scrollTop = 1500;
  scroller.fire('scroll');
  assert.equal(follow.isFollowing(), false);
});

test('a scroll that coincides with a content resize is scroll anchoring, not the reader', () => {
  const scroller = fakeScroller({ scrollHeight: 3000, clientHeight: 600 });
  const follow = Follow.attachFollow(scroller, {}, { ResizeObserver: null });
  follow.follow();
  scroller.fire('scroll');
  // The 400-turn cap trimmed the top while a turn landed below: scrollTop dropped and the height changed.
  scroller.scrollHeight = 3400;
  scroller.scrollTop = 2000;
  scroller.fire('scroll');
  assert.equal(follow.isFollowing(), true);
});

test('touch: a finger dragging down releases; a hidden (zero-height) surface is ignored', () => {
  const { FakeRO, instances } = fakeResizeObserverClass();
  const scroller = fakeScroller({ scrollHeight: 3000, clientHeight: 600 });
  const follow = Follow.attachFollow(scroller, {}, { ResizeObserver: FakeRO });
  follow.follow();
  scroller.fire('touchstart', { touches: [{ clientY: 100 }] });
  scroller.fire('touchmove', { touches: [{ clientY: 101 }] });
  assert.equal(follow.isFollowing(), true, 'a 1 px jitter is not a drag');
  scroller.fire('touchmove', { touches: [{ clientY: 160 }] });
  assert.equal(follow.isFollowing(), false);
  follow.follow();
  scroller.clientHeight = 0;
  scroller.scrollTop = 0;
  scroller.fire('scroll');
  instances[0].trigger();
  assert.equal(follow.isFollowing(), true, 'a hidden surface neither releases nor pins');
});

test('onLayout runs after every resize, a hidden surface included (floating chrome takes itself down)', () => {
  const { FakeRO, instances } = fakeResizeObserverClass();
  const scroller = fakeScroller({ scrollHeight: 3000, clientHeight: 600 });
  let layouts = 0;
  Follow.attachFollow(scroller, {}, { ResizeObserver: FakeRO, onLayout: () => { layouts += 1; } });
  instances[0].trigger();
  scroller.clientHeight = 0;
  instances[0].trigger();
  assert.equal(layouts, 2);
});

test('detach disconnects the observer and every listener', () => {
  const { FakeRO, instances } = fakeResizeObserverClass();
  const scroller = fakeScroller();
  const follow = Follow.attachFollow(scroller, {}, { ResizeObserver: FakeRO });
  follow.detach();
  assert.equal(instances[0].disconnected, true);
  for (const type of ['scroll', 'wheel', 'keydown', 'pointerdown', 'touchstart', 'touchmove']) assert.equal(scroller.listenerCount(type), 0, type);
});

test('turnAtTop returns the turn at the scroller top edge', () => {
  const turn = (top, id, setup) => ({ dataset: { turnId: id }, classList: { contains: (c) => c === 'prompt-turn' || (setup && c === 'setup-turn') }, getBoundingClientRect: () => ({ top }) });
  const scroller = { getBoundingClientRect: () => ({ top: 100 }) };
  const sentinel = { classList: { contains: () => false } };
  const list = { children: [sentinel, turn(-400, 'a'), turn(40, 'b'), turn(105, 'c'), turn(600, 'd')] };
  assert.equal(Follow.turnAtTop(scroller, list).dataset.turnId, 'c');
  const below = { children: [turn(300, 'x'), turn(900, 'y')] };
  assert.equal(Follow.turnAtTop(scroller, below).dataset.turnId, 'x', 'none passed the edge: the first');
  assert.equal(Follow.turnAtTop(scroller, { children: [] }), null);
});

// ── conversation-jump-latest.js ──────────────────────────────────────────────────────────────────

function jumpFakeEl(tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(), hidden: false, textContent: '', title: '', type: '', className: '',
    dataset: {}, style: {}, children: [], parentNode: null,
    classList: {
      contains(name) { return String(el.className).split(/\s+/).includes(name); },
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    fire(type, event = {}) { for (const fn of listeners.get(type) || []) fn({ type, target: el, preventDefault() {}, stopPropagation() { this.stopped = true; }, ...event }); },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
    remove() { if (el.parentNode) el.parentNode.children = el.parentNode.children.filter(c => c !== el); el.parentNode = null; },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, height: 0, width: 0 }; },
  };
  return el;
}

function withJumpDocument(fn) {
  const prior = global.document;
  global.document = { createElement: (tag) => jumpFakeEl(tag) };
  try { return fn(); } finally { if (prior === undefined) delete global.document; else global.document = prior; }
}

function jumpTurn(key, setup) {
  const el = jumpFakeEl('section');
  el.className = 'prompt-turn conversation-turn' + (setup ? ' setup-turn' : '');
  el.dataset.turnKey = key;
  el.dataset.turnId = key;
  return el;
}

function jumpScrollerWith(host, metrics) {
  const scroller = jumpFakeEl('div');
  Object.assign(scroller, metrics);
  scroller.closest = (sel) => (sel === '.term-container' ? host : null);
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 200, right: 1100, width: 900, height: 600 });
  host.getBoundingClientRect = () => ({ top: 60, bottom: 860, left: 200, right: 1140, width: 940, height: 800 });
  return scroller;
}

test('jumpLabel / jumpAriaLabel carry the count only when it is positive', () => {
  assert.equal(Jump.jumpLabel(0), '↓ Jump to latest');
  assert.equal(Jump.jumpLabel(3), '↓ Jump to latest · 3 new');
  assert.equal(Jump.jumpLabel(-1), '↓ Jump to latest');
  assert.equal(Jump.jumpAriaLabel(0), 'Jump to latest turn');
  assert.equal(Jump.jumpAriaLabel(1), 'Jump to latest turn, 1 new');
});

test('shouldShowJump: hidden while following; else > 1 viewport above the bottom or newer pages exist', () => {
  assert.equal(Jump.shouldShowJump({ following: true, distance: 5000, clientHeight: 600 }), false);
  // A detached window's own bottom edge is not the latest: newer pages keep the button shown.
  assert.equal(Jump.shouldShowJump({ following: true, distance: 0, clientHeight: 600, hasNewer: true }), true);
  assert.equal(Jump.shouldShowJump({ following: false, distance: 601, clientHeight: 600 }), true);
  assert.equal(Jump.shouldShowJump({ following: false, distance: 600, clientHeight: 600 }), false);
  assert.equal(Jump.shouldShowJump({ following: false, distance: 10, clientHeight: 600, hasNewer: true }), true);
  assert.equal(Jump.shouldShowJump({ following: false, distance: 5000, clientHeight: 0 }), false, 'a hidden surface');
});

test('countTurnsAfter counts non-setup turns below the baseline; -1 when the baseline left', () => {
  const list = { children: [jumpTurn('setup', true), jumpTurn('t1'), jumpTurn('t2'), jumpTurn('t3')] };
  assert.equal(Jump.lastTurnKey(list), 't3');
  assert.equal(Jump.countTurnsAfter(list, 't1'), 2);
  assert.equal(Jump.countTurnsAfter(list, 't3'), 0);
  assert.equal(Jump.countTurnsAfter(list, 'gone'), -1);
  assert.equal(Jump.countTurnsAfter(list, ''), -1);
});

test('mountJumpLatest: shown when scrolled up, positioned in the host, counts a turn appended below', () => withJumpDocument(() => {
  const host = jumpFakeEl('div');
  const list = { children: [jumpTurn('t1'), jumpTurn('t2')] };
  const scroller = jumpScrollerWith(host, { scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  let following = true;
  const jump = Jump.mountJumpLatest(null, scroller, {
    follow: { isFollowing: () => following, follow() { following = true; scroller.scrollTop = 2400; } },
    list, hasNewer: () => false, unseenCount: () => 7, jumpLatest: async () => {},
  });
  jump.update();
  assert.equal(jump.button.hidden, true, 'following: hidden');
  assert.equal(jump.button.parentNode, null, 'never mounted while it was not needed');

  following = false;
  scroller.scrollTop = 1200;
  scroller.fire('scroll');
  assert.equal(jump.button.hidden, false);
  assert.equal(jump.button.parentNode, host);
  assert.equal(jump.button.textContent, '↓ Jump to latest', 'attached window: the per-row counter is not the label');
  assert.equal(jump.button.style.right, '64px');
  assert.equal(jump.button.style.bottom, '176px');
  assert.equal(jump.button.type, 'button');
  assert.equal(jump.button.className, 'conversation-jump-latest');

  list.children.push(jumpTurn('t3'));
  jump.update();
  assert.equal(jump.button.textContent, '↓ Jump to latest · 1 new');
  assert.equal(jump.button.getAttribute('aria-label'), 'Jump to latest turn, 1 new');

  // No newer pages: the click pins and resumes following.
  jump.button.fire('click');
  assert.equal(following, true);
  assert.equal(jump.button.hidden, true);
  assert.equal(jump.button.textContent, '↓ Jump to latest', 'the count resets once the reader follows again');
  jump.unmount();
  assert.equal(host.children.length, 0);
}));

test('mountJumpLatest: a detached window shows the declined-row count and the click jumps to the tail', async () => {
  await withJumpDocument(async () => {
    const host = jumpFakeEl('div');
    const scroller = jumpScrollerWith(host, { scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
    let jumped = 0;
    const errors = [];
    const jump = Jump.mountJumpLatest(null, scroller, {
      follow: { isFollowing: () => false, follow() { throw new Error('must not pin a detached window'); } },
      list: { children: [] }, hasNewer: () => true, unseenCount: () => 2,
      jumpLatest: async () => { jumped += 1; throw new Error('offline'); },
      reportError: (error) => errors.push(error.message),
    });
    jump.update();
    assert.equal(jump.button.hidden, false, 'newer pages exist: shown even near the bottom');
    assert.equal(jump.button.textContent, '↓ Jump to latest · 2 new');
    jump.button.fire('click');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(jumped, 1);
    assert.deepEqual(errors, ['offline'], 'a failed jump is reported, never swallowed');
  });
});

test('setAllTurnsExpanded sets and records every loaded turn', () => {
  const t1 = jumpTurn('t1');
  const t2 = jumpTurn('t2');
  const sentinel = jumpFakeEl('div');
  const set = [];
  const remembered = [];
  const count = Jump.setAllTurnsExpanded({ children: [sentinel, t1, t2] }, true, {
    setExpanded: (node, open) => set.push([node.dataset.turnKey, open]),
    // The caller owns the identity — remember gets the TURN element for both turns, so a
    // turn whose node carries no disclosure dataset is still recorded (stream-view routes it to
    // MR.rememberPromptTurnChoice, which keys on dataset.turnKey).
    remember: (turn, open) => remembered.push([turn, open]),
  });
  assert.equal(count, 2);
  assert.deepEqual(set, [['t1', true], ['t2', true]]);
  assert.deepEqual(remembered, [[t1, true], [t2, true]]);
  assert.equal(Jump.setAllTurnsExpanded({ children: [sentinel, t1] }, false, {}), 1,
    'no callbacks is still safe: the count is the contract the outline reports');
});

test('createOutlineActions: two real buttons that never toggle the <details>', () => withJumpDocument(() => {
  const calls = [];
  const wrap = Jump.createOutlineActions({ onExpandAll: (open) => calls.push(open), onCollapseAll: (open) => calls.push(open) });
  assert.equal(wrap.className, 'conversation-outline-actions');
  const [expand, collapse] = wrap.children;
  assert.equal(expand.type, 'button');
  assert.equal(expand.getAttribute('aria-label'), 'Expand every loaded turn');
  assert.equal(expand.dataset.label, 'Expand all');
  assert.equal(expand.textContent, '', 'the visible label is CSS content, so the summary text stays "Outline · N turns"');
  assert.equal(collapse.dataset.outlineAction, 'collapse-all');
  let stopped = false;
  expand.fire('click', { stopPropagation() { stopped = true; } });
  collapse.fire('click');
  assert.deepEqual(calls, [true, false]);
  assert.equal(stopped, true);
}));

test('markCurrentOutlineRow marks one row aria-current and scrolls only the list', () => {
  const row = (id, top) => {
    const el = jumpFakeEl('button');
    el.dataset.turnId = id;
    el.getBoundingClientRect = () => ({ top, height: 20 });
    return el;
  };
  const rows = [row('a', 10), row('b', 300), row('c', 320)];
  rows[0].setAttribute('aria-current', 'true');
  const listEl = {
    scrollTop: 0, clientHeight: 200,
    querySelectorAll: () => rows,
    getBoundingClientRect: () => ({ top: 0 }),
  };
  const marked = Jump.markCurrentOutlineRow(listEl, 'b');
  assert.equal(marked, rows[1]);
  assert.equal(rows[1].getAttribute('aria-current'), 'true');
  assert.equal(rows[0].getAttribute('aria-current'), null);
  assert.equal(listEl.scrollTop, 210, 'the row is centred in the list');
  assert.equal(Jump.markCurrentOutlineRow(listEl, 'missing'), null);
  assert.equal(rows[1].getAttribute('aria-current'), null);
});

// ── conversation-update-pill.js ──────────────────────────────────────────────────────────────────

function pillFakeEl() {
  const attrs = new Map();
  const el = {
    hidden: false, textContent: '', className: '', style: {}, children: [], parentNode: null, isConnected: true,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
  };
  return el;
}

function pillHarness({ clientHeight = 600 } = {}) {
  const host = pillFakeEl();
  host.getBoundingClientRect = () => ({ top: 50, left: 200 });
  const surface = pillFakeEl();
  surface.clientHeight = clientHeight;
  surface.closest = (sel) => (sel === '.term-container' ? host : null);
  surface.getBoundingClientRect = () => ({ top: 80, left: 260, width: 800 });
  const timers = [];
  const cleared = [];
  const opts = {
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => cleared.push(id),
  };
  return { host, surface, timers, cleared, opts };
}

function withPillDocument(fn) {
  const prior = global.document;
  global.document = { createElement: () => pillFakeEl() };
  try { return fn(); } finally { if (prior === undefined) delete global.document; else global.document = prior; }
}

test('updatePillText: "Updating…" with the pending count when positive', () => {
  assert.equal(Pill.updatePillText(0), 'Updating…');
  assert.equal(Pill.updatePillText(4), 'Updating… (4 pending)');
  assert.equal(Pill.updatePillText(undefined), 'Updating…');
});

test('only catching-up and refreshing are pill states; every other state keeps its banner', () => {
  assert.equal(Pill.isPillState('catching-up'), true);
  assert.equal(Pill.isPillState('refreshing'), true);
  for (const state of ['idle', 'initial-loading', 'initial-error', 'retrying', 'slow', 'older-failed', 'backfilling', 'awaiting-first-message']) {
    assert.equal(Pill.isPillState(state), false, state);
  }
});

test('hidden before the delay elapses; hide cancels the pending pill', () => withPillDocument(() => {
  const { surface, host, timers, cleared, opts } = pillHarness();
  assert.equal(Pill.showUpdatePill(surface, 'Updating…', opts), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, Pill.DEFAULT_DELAY_MS);
  assert.equal(Pill.DEFAULT_DELAY_MS, 1000);
  assert.equal(Pill.isUpdatePillShown(surface), false);
  assert.equal(host.children.length, 0, 'nothing is mounted during the delay');
  Pill.hideUpdatePill(surface);
  assert.deepEqual(cleared, [1]);
  assert.equal(surface._ctmUpdatePill.timer, null);
}));

test('after the delay it is an overlay in the host (never the scroller), top-centre, role=status', () => withPillDocument(() => {
  const { surface, host, timers, opts } = pillHarness();
  Pill.showUpdatePill(surface, 'Updating… (2 pending)', opts);
  // Re-presenting the same state while the delay runs updates the text, never restarts the delay.
  Pill.showUpdatePill(surface, 'Updating… (3 pending)', opts);
  assert.equal(timers.length, 1);
  timers[0].fn();
  assert.equal(Pill.isUpdatePillShown(surface), true);
  const el = host.children[0];
  assert.equal(el.className, 'conversation-update-pill');
  assert.equal(el.getAttribute('role'), 'status');
  assert.equal(el.textContent, 'Updating… (3 pending)');
  assert.equal(el.style.top, '38px');
  assert.equal(el.style.left, '460px');
  assert.equal(surface.children.length, 0, 'the scroller gains no child (its size cannot change)');
  Pill.showUpdatePill(surface, 'Updating…', opts);
  assert.equal(el.textContent, 'Updating…');
  assert.equal(timers.length, 1, 'already shown: no new delay');
  Pill.hideUpdatePill(surface);
  assert.equal(el.hidden, true);
}));

test('a surface hidden when the delay elapses shows nothing', () => withPillDocument(() => {
  const { surface, host, timers, opts } = pillHarness({ clientHeight: 0 });
  Pill.showUpdatePill(surface, 'Updating…', opts);
  timers[0].fn();
  assert.equal(Pill.isUpdatePillShown(surface), false);
  assert.equal(host.children.length, 0);
  Pill.hideUpdatePill(surface);
  Pill.hideUpdatePill(null);
}));
