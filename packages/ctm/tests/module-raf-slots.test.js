'use strict';

// The seven hidden-unbounded animation-frame sites in the NON-terminal client
// modules move onto the per-owner slot.
//
//   02-toast.js              `toast`                        -> _toastFrameSlots.showRaf
//   native-subagent-review.js `scrollToBottom` (settle loop) -> state.scrollSettleRaf
//   stream-view.js           `_scheduleConversationEdgeRecheck` -> convView._ctmEdgeRecheckRaf (frames:2)
//   memda-session.js         `focusInput`                   -> <session|container>._focusInputRaf
//   memda-session.js         `renderLiveActivity`           -> _liveActivityScrollSlots[sessionId]._liveActivityScrollRaf
//   memda-session.js         `scrollToBottom`               -> el._memdaFollowBottomRaf
//   memda-session.js         `scrollEditCardIntoView`       -> messagesArea._memdaEditRevealRaf
//
// A hidden page never runs animation-frame callbacks, so every bare requestAnimationFrame
// from a server-push handler or promise continuation accumulates until wake. The slot keeps
// ONE pending frame per (owner, slotKey) and runs the latest callback; visible behaviour is
// unchanged except that N requests between frames collapse to one callback.
//
// Each site is exercised through its real extracted source (tests/helpers/source-slice), with
// public/js/core/frame-slot.js compiled in and a HELD requestAnimationFrame (rAF does not run
// while hidden, so callbacks accumulate in `held` and only run when flush() splices a batch --
// exactly how a wake frame drains the real queue).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const TOAST_SRC = fs.readFileSync(path.join(ROOT, 'public/js/core/02-toast.js'), 'utf8');
const REVIEW_SRC = fs.readFileSync(path.join(ROOT, 'public/js/native-subagent-review.js'), 'utf8');
const STREAM_SRC = fs.readFileSync(path.join(ROOT, 'public/js/stream-view.js'), 'utf8');
const MEMDA_SRC = fs.readFileSync(path.join(ROOT, 'public/js/memda-session.js'), 'utf8');
const FRAME_SLOT_SRC = fs.readFileSync(path.join(ROOT, 'public/js/core/frame-slot.js'), 'utf8');

// Held-rAF stub: callbacks accumulate and only run when flush() splices the batch. A callback
// requested during a flush therefore lands in `held` for the NEXT flush -- how a wake drains.
function makeHeldRaf() {
  const held = [];
  let id = 0;
  return {
    held,
    request: (fn) => { held.push(fn); return (id += 1); },
    flush() {
      const batch = held.splice(0, held.length);
      for (let i = 0; i < batch.length; i += 1) batch[i]();
      return batch.length;
    },
  };
}

// Minimal element: enough surface for the four sites' DOM reads (classList, querySelector on a
// per-element stub map, appendChild/append, attributes, dataset, style, scroll metrics).
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '', textContent: '', innerHTML: '', title: '', hidden: false, disabled: false,
    open: false, isConnected: true, scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    style: {}, dataset: {}, attributes: {}, children: [], _classes: new Set(), _listeners: {},
    _query: {},
  };
  el.classList = {
    add: (...names) => { names.forEach((name) => el._classes.add(name)); },
    remove: (...names) => { names.forEach((name) => el._classes.delete(name)); },
    contains: (name) => el._classes.has(name),
    toggle: (name, force) => {
      const want = force === undefined ? !el._classes.has(name) : !!force;
      if (want) el._classes.add(name); else el._classes.delete(name);
      return want;
    },
  };
  el.appendChild = (child) => { el.children.push(child); return child; };
  el.append = (...children) => { children.forEach((child) => el.children.push(child)); };
  el.replaceChildren = (...children) => { el.children = children.slice(); };
  el.setAttribute = (name, value) => { el.attributes[name] = String(value); };
  el.removeAttribute = (name) => { delete el.attributes[name]; };
  el.addEventListener = (type, handler) => { (el._listeners[type] || (el._listeners[type] = [])).push(handler); };
  el.removeEventListener = () => {};
  Object.defineProperty(el, 'className', {
    get: () => el._className,
    set: (value) => { el._className = String(value); el._classes = new Set(el._className.split(/\s+/).filter(Boolean)); },
    configurable: true,
  });
  el.querySelector = (selector) => el._query[selector] || null;
  el.querySelectorAll = () => [];
  el.closest = () => null;
  el.remove = () => { el.removed = true; };
  el.focus = () => { el.focused = true; };
  el.scrollIntoView = () => { el.scrolledIntoView = true; };
  return el;
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) { count += 1; index = haystack.indexOf(needle, index + needle.length); }
  return count;
}

// --- the frame-slot primitive, compiled from its real source ------------------------------------
const loadFrameSlot = new Function(
  'requestAnimationFrame', 'cancelAnimationFrame',
  `${FRAME_SLOT_SRC}\nreturn { requestOwnerFrame, cancelOwnerFrame };`,
);
const makeFrameSlot = (raf) => loadFrameSlot(raf.request, () => {});

// --- toast() -------------------------------------------------------------------------------
const TOAST_SLICE = extractFunctionSource(TOAST_SRC, 'toast', { kind: 'function', sourcePath: 'public/js/core/02-toast.js' });
const loadToast = new Function(
  'document', 'Date', 'setTimeout', 'clearTimeout', 'escHtml', 'TOAST_ICONS',
  '_toastLastShownByKey', '_toastFrameSlots', '_toastPendingShow', 'clearToastByKey',
  'requestAnimationFrame', 'cancelAnimationFrame',
  `${FRAME_SLOT_SRC}\n${TOAST_SLICE.text}\nreturn toast;`,
);

const TOAST_ICONS_STUB = { success: '<svg></svg>', error: '<svg></svg>', warning: '<svg></svg>', info: '<svg></svg>' };

function makeToastWorld() {
  const container = makeElement('div');
  const created = [];
  const document = {
    getElementById: (id) => (id === 'toast-container' ? container : null),
    createElement: (tag) => {
      const el = makeElement(tag);
      el._query['.toast-progress'] = makeElement('div');
      created.push(el);
      return el;
    },
    activeElement: null,
  };
  return { container, created, document };
}

test('toast(): 50 calls hold one show frame; the flush shows every queued toast', () => {
  const raf = makeHeldRaf();
  const { container, created, document } = makeToastWorld();
  const frameSlots = {};
  const pending = [];
  const toast = loadToast(
    document, Date, () => 1, () => {}, (value) => String(value), TOAST_ICONS_STUB,
    new Map(), frameSlots, pending, () => {},
    raf.request, () => {},
  );
  for (let i = 0; i < 50; i += 1) toast(`message ${i}`, { type: 'info' });
  assert.equal(created.length, 50, 'every call built its own toast element');
  assert.equal(container.children.length, 50, 'every toast is in the container');
  assert.equal(raf.held.length, 1, '50 toasts hold exactly one show frame');
  assert.equal(pending.length, 50, 'all 50 elements are queued on the pending list');
  assert.equal(container.children.filter((el) => el._classes.has('show')).length, 0, 'nothing is shown before the frame');
  raf.flush();
  assert.equal(container.children.filter((el) => el._classes.has('show')).length, 50, 'every one of the 50 got .show');
  assert.equal(pending.length, 0, 'the pending list drained');
  assert.equal(raf.held.length, 50, 'each toast still starts its own inner progress-bar frame');
  raf.flush();
  assert.equal(created.filter((el) => el._query['.toast-progress'].style.width === '0%').length, 50, 'every progress bar got its width');
});

test('source contract: the show frame is the module-level slot and the bar frame stays inner', () => {
  assert.ok(TOAST_SLICE.text.includes('requestOwnerFrame(_toastFrameSlots, \'showRaf\''), 'toast queues on the module showRaf slot');
  assert.ok(TOAST_SLICE.text.includes('_toastPendingShow.push('), 'the element is queued at request time');
  assert.equal(countOccurrences(TOAST_SLICE.text, 'requestAnimationFrame('), 1, 'only the inner progress-bar frame stays bare');
});

// --- native-subagent-review scrollToBottom settle loop --------------------------------------
const REVIEW_SLICE = extractFunctionSource(REVIEW_SRC, 'scrollToBottom', { kind: 'function', sourcePath: 'public/js/native-subagent-review.js' });
const loadReviewScrollToBottom = new Function(
  'state', 'ui', 'requestAnimationFrame', 'requestOwnerFrame',
  `${REVIEW_SLICE.text}\nreturn scrollToBottom;`,
);

test('review scrollToBottom: 20 suspended loops share one settle frame and all are released', async () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const state = { generation: 7, userScrolled: false, scrollSettleResolvers: null };
  const ui = { content: makeElement('div') };
  ui.content.scrollHeight = 1000;
  ui.content.clientHeight = 200;
  const scrollToBottom = loadReviewScrollToBottom(state, ui, raf.request, requestOwnerFrame);

  const loops = [];
  for (let i = 0; i < 20; i += 1) loops.push(scrollToBottom());
  assert.equal(state.scrollSettleResolvers.length, 20, 'all 20 loops suspend on the one pending frame');
  assert.equal(raf.held.length, 1, '20 loops hold exactly one settle frame');
  assert.equal(ui.content.scrollTop, 1000, 'each loop snapped to the bottom before awaiting');

  let flushes = 0;
  while (raf.held.length && flushes < 40) {
    raf.flush();
    flushes += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all(loops);
  assert.ok(flushes >= 2, `the settle loop needed more than one wake flush (saw ${flushes})`);
  assert.equal(state.scrollSettleResolvers, null, 'the resolver list is drained and cleared');
  assert.equal(raf.held.length, 0, 'no frame is left pending');
  assert.equal(ui.content.scrollTop, 1000, 'the reader ended pinned to the bottom');
});

test('source contract: the settle frame is the state slot and releases every resolver', () => {
  assert.ok(REVIEW_SLICE.text.includes('requestOwnerFrame(state, \'scrollSettleRaf\''), 'the settle frame uses the state slot');
  assert.ok(REVIEW_SLICE.text.includes('state.scrollSettleResolvers = []'), 'a newer loop joins the pending resolver list');
  assert.ok(REVIEW_SLICE.text.includes('for (const release of pending) release()'), 'the single callback releases every suspended loop');
});

// --- stream-view conversation edge recheck (frames: 2) ---------------------------------------
const STREAM_SLICE = extractFunctionSource(STREAM_SRC, '_scheduleConversationEdgeRecheck', { kind: 'function', sourcePath: 'public/js/stream-view.js' });
const loadScheduleRecheck = new Function(
  'requestAnimationFrame', 'requestOwnerFrame', '_conversationViewIsVisible', '_conversationOlderLane', '_recheckConversationNewer',
  `${STREAM_SLICE.text}\nreturn _scheduleConversationEdgeRecheck;`,
);

test('conversation edge recheck: 100 calls on one convView hold one two-frame pair', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const calls = [];
  const convView = { isConnected: true };
  const schedule = loadScheduleRecheck(
    raf.request, requestOwnerFrame,
    () => true,
    () => ({ recheck: () => calls.push('older') }),
    () => calls.push('newer'),
  );
  for (let i = 0; i < 100; i += 1) schedule('s1', convView);
  assert.equal(raf.held.length, 1, '100 edge rechecks hold exactly one outer frame');
  raf.flush();
  assert.deepEqual(calls, [], 'nothing runs in the outer flush');
  assert.equal(raf.held.length, 1, 'the outer flush holds the inner frame');
  raf.flush();
  assert.deepEqual(calls, ['older', 'newer'], 'both edges are asked once, on the second flush');
  assert.equal(convView._ctmEdgeRecheckRaf, 0, 'the slot is cleared');
  assert.equal(convView._ctmEdgeRecheckRafFn, null, 'the pending fn is cleared');
});

test('source contract: the nested pair is gone and the two-frame delay is preserved', () => {
  assert.equal(STREAM_SRC.includes('requestAnimationFrame(() => requestAnimationFrame('), false, 'no bare nested pair remains in stream-view.js');
  assert.ok(STREAM_SLICE.text.includes('requestOwnerFrame(convView, \'_ctmEdgeRecheckRaf\''), 'the recheck uses the convView slot');
  assert.ok(STREAM_SLICE.text.includes('{ frames: 2 }'), 'the two-frame delay is preserved');
});

// --- memda-session focusInput ----------------------------------------------------------------
const FOCUS_SLICE = extractFunctionSource(MEMDA_SRC, 'focusInput', { kind: 'function', sourcePath: 'public/js/memda-session.js' });
const loadFocusInput = new Function(
  'document', 'state', 'requestOwnerFrame',
  'shouldFocusComposer', 'shouldPreserveExternalEditingFocus', 'shouldPreserveSessionHeaderFocus',
  `${FOCUS_SLICE.text}\nreturn focusInput;`,
);

test('focusInput: 100 requests on one session hold one focus frame; a second session is separate', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const containers = new Map();
  const makeSessionDom = (id) => {
    const input = makeElement('input');
    let focuses = 0;
    input.focus = () => { focuses += 1; input.focused = true; };
    const container = makeElement('div');
    container._query['.memda-input'] = input;
    containers.set(`memda-session-${id}`, container);
    return { input, container, focusCount: () => focuses };
  };
  const a = makeSessionDom('a');
  const b = makeSessionDom('b');
  const sessions = new Map([['a', {}], ['b', {}]]);
  const state = { sessions };
  const document = { getElementById: (id) => containers.get(id) || null, activeElement: null };
  const focusInput = loadFocusInput(document, state, requestOwnerFrame, () => true, () => false, () => false);

  for (let i = 0; i < 100; i += 1) focusInput('a', {});
  assert.equal(raf.held.length, 1, '100 focus requests on one session hold one frame');
  assert.ok(sessions.get('a')._focusInputRaf > 0, 'the slot lives on the session object');
  focusInput('b', {});
  assert.equal(raf.held.length, 2, 'a different session holds its own frame');
  raf.flush();
  assert.equal(a.focusCount(), 1, 'the coalesced frame focused the input exactly once');
  assert.equal(b.focusCount(), 1, 'the other session focused its own input');
  assert.equal(a.input.focused, true);
});

test('focusInput: the container is the owner when the session object is already gone', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const input = makeElement('input');
  const container = makeElement('div');
  container._query['.memda-input'] = input;
  const state = { sessions: new Map() };
  const document = { getElementById: () => container, activeElement: null };
  const focusInput = loadFocusInput(document, state, requestOwnerFrame, () => true, () => false, () => false);
  focusInput('gone', {});
  assert.equal(raf.held.length, 1);
  assert.ok(container._focusInputRaf > 0, 'the frame is held on the container fallback');
  raf.flush();
  assert.equal(input.focused, true);
});

test('source contract: the focus frame is the slot, not a bare requestAnimationFrame', () => {
  assert.ok(FOCUS_SLICE.text.includes('requestOwnerFrame(focusSession || container, \'_focusInputRaf\''), 'focusInput uses the session slot');
  assert.equal(FOCUS_SLICE.text.includes('requestAnimationFrame('), false, 'focusInput carries no bare requestAnimationFrame');
});

// --- memda-session renderLiveActivity --------------------------------------------------------
const LIVE_SLICE = extractFunctionSource(MEMDA_SRC, 'renderLiveActivity', { kind: 'function', sourcePath: 'public/js/memda-session.js' });
const loadRenderLiveActivity = new Function(
  'document', 'window', 'requestAnimationFrame', 'requestOwnerFrame', '_liveActivityScrollSlots',
  'renderableToolCalls', 'codingSummaryHasFacts', 'settleTerminalToolCalls', 'terminalPresentation',
  'activityChangedFileCount', 'activityHeaderCopy', 'appendSegmentedActivityItems', 'liveActivitySummary',
  'fmtTime', 'isThinkToolCall', 'liveToolActionState', 'reasoningSegmentLabel', 'reasoningStateCopy',
  'toolPreviewText', 'providerAttemptClasses', 'providerAttemptSummary', 'providerAttemptClassLabel',
  'renderTerminalActionsRow', 'sessionRuntimeHelpers',
  `${LIVE_SLICE.text}\nreturn renderLiveActivity;`,
);

function makeLiveActivityDeps(document, raf, requestOwnerFrame) {
  return [
    document, {}, raf.request, requestOwnerFrame, {},
    () => [], () => false, () => {}, () => null,
    () => 0, () => 'Activity', () => {}, () => '',
    () => '', () => false, () => null, () => '', () => '',
    () => '', () => [], () => '', () => '',
    () => null, () => ({ buildRetryHistory: () => null }),
  ];
}

test('renderLiveActivity: one call schedules one scroll frame on its list and pins it to the bottom', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const created = [];
  const document = { createElement: (tag) => { const el = makeElement(tag); created.push(el); return el; }, getElementById: () => null, activeElement: null };
  const renderLiveActivity = loadRenderLiveActivity(...makeLiveActivityDeps(document, raf, requestOwnerFrame));
  const panel = renderLiveActivity([], { turnState: { state: 'running', kind: 'action', label: 'Working' } });
  assert.ok(panel, 'the live-activity panel was built');
  const list = created.find((el) => el._classes.has('memda-live-activity-list'));
  assert.ok(list, 'the activity list element was created');
  assert.equal(raf.held.length, 1, 'exactly one scroll frame is pending');
  list.scrollHeight = 480;
  list.scrollTop = 0;
  raf.flush();
  assert.equal(list.scrollTop, 480, 'the frame pinned the list to its bottom');
});

test('source contract + coalescing: 100 renders for one session hold one frame and the latest list is pinned', () => {
  assert.ok(LIVE_SLICE.text.includes("requestOwnerFrame(liveSlot, '_liveActivityScrollRaf'"), 'renderLiveActivity uses the per-session slot');
  assert.ok(LIVE_SLICE.text.includes('_liveActivityScrollSlots[options.sessionId'), 'the slot owner is keyed by session');
  assert.equal(LIVE_SLICE.text.includes('requestAnimationFrame('), false, 'renderLiveActivity carries no bare requestAnimationFrame');
  // The list element is rebuilt by every render, so a per-list owner could never coalesce (every
  // server push while hidden would still queue its own frame). The owner is a per-session object;
  // the latest render's list is the one the single frame pins to the bottom.
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const created = [];
  const document = { createElement: (tag) => { const el = makeElement(tag); created.push(el); return el; }, getElementById: () => null, activeElement: null };
  const renderLiveActivity = loadRenderLiveActivity(...makeLiveActivityDeps(document, raf, requestOwnerFrame));
  for (let i = 0; i < 100; i += 1) renderLiveActivity([], { sessionId: 'ws-1', turnState: { state: 'running', kind: 'action', label: 'Working' } });
  const lists = created.filter((el) => el._classes.has('memda-live-activity-list'));
  assert.equal(lists.length, 100, '100 calls built 100 lists');
  assert.equal(raf.held.length, 1, 'one session holds one stick-to-bottom frame across 100 renders');
  for (const list of lists) list.scrollHeight = 500;
  raf.flush();
  assert.equal(lists[99].scrollTop, 500, 'the latest list is pinned to the bottom');
  assert.equal(lists[0].scrollTop, 0, 'superseded lists are left alone');
  renderLiveActivity([], { sessionId: 'ws-2', turnState: { state: 'running', kind: 'action', label: 'Working' } });
  renderLiveActivity([], { sessionId: 'ws-1', turnState: { state: 'running', kind: 'action', label: 'Working' } });
  assert.equal(raf.held.length, 2, 'two sessions hold two frames');
});

// --- memda-session scrollToBottom ------------------------------------------------------------
const FOLLOW_SLICE = extractFunctionSource(MEMDA_SRC, 'scrollToBottom', { kind: 'function', sourcePath: 'public/js/memda-session.js' });
const loadMemdaScrollToBottom = new Function(
  'requestAnimationFrame', 'requestOwnerFrame',
  `${FOLLOW_SLICE.text}\nreturn scrollToBottom;`,
);

function makeScrollElement(scrollHeight) {
  const el = makeElement('div');
  el.scrollHeight = scrollHeight;
  el._top = 0;
  el._setCount = 0;
  Object.defineProperty(el, 'scrollTop', {
    get: () => el._top,
    set: (value) => { el._top = value; el._setCount += 1; },
    configurable: true,
  });
  return el;
}

test('scrollToBottom(el): 100 calls hold one follow frame and the newest intent wins', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const scrollToBottom = loadMemdaScrollToBottom(raf.request, requestOwnerFrame);
  const el = makeScrollElement(500);
  for (let i = 0; i < 100; i += 1) scrollToBottom(el);
  assert.equal(raf.held.length, 1, '100 follow requests hold one frame');
  assert.equal(el.scrollTop, 500, 'the latest request captured its own top');
  el.scrollHeight = 900;
  scrollToBottom(el);
  assert.equal(el.scrollTop, 900, 'the newer request re-captured the intent');
  const before = el._setCount;
  raf.flush();
  assert.equal(el._setCount - before, 1, 'the coalesced frame assigns scrollTop once');
  assert.equal(el.scrollTop, 900, 'the newest scheduled top won');
});

test('scrollToBottom(el): a user scroll after the request keeps the stale frame from moving it', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const scrollToBottom = loadMemdaScrollToBottom(raf.request, requestOwnerFrame);
  const el = makeScrollElement(500);
  scrollToBottom(el);
  el.scrollTop = 120; // the user scrolled up into history after the request
  const before = el._setCount;
  raf.flush();
  assert.equal(el._setCount, before, 'the stale follow intent did not touch scrollTop');
  assert.equal(el.scrollTop, 120, 'the user position is kept');
});

test('source contract: the frame is the element slot compared against the newest top', () => {
  assert.ok(FOLLOW_SLICE.text.includes('requestOwnerFrame(el, \'_memdaFollowBottomRaf\''), 'scrollToBottom uses the element slot');
  assert.ok(FOLLOW_SLICE.text.includes('el._memdaFollowBottomTop = el.scrollTop'), 'the newest request re-captures the intent at request time');
  assert.ok(FOLLOW_SLICE.text.includes('if (el.scrollTop !== el._memdaFollowBottomTop) return;'), 'the stale-intent guard reads the newest top');
  assert.equal(FOLLOW_SLICE.text.includes('requestAnimationFrame('), false, 'scrollToBottom carries no bare requestAnimationFrame');
});

// --- memda-session scrollEditCardIntoView -----------------------------------------------------
const EDIT_SLICE = extractFunctionSource(MEMDA_SRC, 'scrollEditCardIntoView', { kind: 'function', sourcePath: 'public/js/memda-session.js' });
const loadScrollEditCardIntoView = new Function(
  'requestAnimationFrame', 'requestOwnerFrame',
  `${EDIT_SLICE.text}\nreturn scrollEditCardIntoView;`,
);

test('scrollEditCardIntoView: 100 calls hold one reveal frame; the card is revealed once', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = makeFrameSlot(raf);
  const scrollEditCardIntoView = loadScrollEditCardIntoView(raf.request, requestOwnerFrame);
  const card = makeElement('div');
  let reveals = 0;
  card.scrollIntoView = () => { reveals += 1; };
  const messagesArea = makeElement('div');
  messagesArea._query['.memda-edit-card'] = card;
  for (let i = 0; i < 100; i += 1) scrollEditCardIntoView(messagesArea);
  assert.equal(raf.held.length, 1, '100 reveal requests hold one frame');
  assert.equal(reveals, 0, 'nothing is revealed before the frame');
  raf.flush();
  assert.equal(reveals, 1, 'the card is revealed exactly once');
  assert.equal(messagesArea._memdaEditRevealRaf, 0, 'the slot is cleared');
});

test('source contract: the reveal frame is the messagesArea slot', () => {
  assert.ok(EDIT_SLICE.text.includes('requestOwnerFrame(messagesArea, \'_memdaEditRevealRaf\''), 'scrollEditCardIntoView uses the messagesArea slot');
  assert.equal(EDIT_SLICE.text.includes('requestAnimationFrame('), false, 'scrollEditCardIntoView carries no bare requestAnimationFrame');
});
