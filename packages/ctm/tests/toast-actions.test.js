'use strict';
// @test-inputs: ../public/js/core/02-toast.js ../public/js/core/owner-asks-inbox.js

// `opts.actions`: real buttons
// inside a toast, so a caller can act in place instead of being navigated away. The generic toast
// feature is kept; the ONE pairing action that used it was removed (hub-browser-approve), so no
// desktop surface hands `toast()` an actions list.
//
// Two layers, both against real code:
//   1. `toast()` itself (public/js/core/02-toast.js) — rendered as `button.toast-action` inside
//      `.toast-actions`, click runs `action.run()` once, and the toast is dismissed ONLY on a truthy
//      answer; a toast with actions is NOT "click anywhere" and does NOT time out under the owner.
//   2. the real owner-ask outcome notifier (public/js/core/owner-asks-inbox.js
//      `defaultOwnerAskOutcomeNotify`) handing a `pairNow` action to the real `toast()` as `actions`.
//
// The toast body is extracted from source and run in a vm, the same harness tests/toast-escalation.test.js
// uses, but with a FakeElement that records listeners so a click can be fired.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const inbox = require('../public/js/core/owner-asks-inbox.js');

const coreToast = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', '02-toast.js'), 'utf8');
const frameSlot = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.textContent = '';
    this._classes = new Set();
    this.classList = {
      add: (name) => this._classes.add(name),
      remove: (name) => this._classes.delete(name),
      contains: (name) => this._classes.has(name),
    };
    this.isConnected = false;
    this.hidden = false;
    this.listeners = [];
    this._selectors = new Map();
  }

  set innerHTML(value) {
    this._innerHTML = value;
    const body = new FakeElement();
    const message = new FakeElement();
    // The real template's text, so the assertions read the rendered copy rather than an empty node.
    const messageText = /<div class="toast-msg">([\s\S]*?)<\/div>/.exec(value);
    if (messageText) message.textContent = messageText[1];
    const titleText = /<div class="toast-title">([\s\S]*?)<\/div>/.exec(value);
    const close = new FakeElement('button');
    const progress = new FakeElement();
    body.appendChild(message);
    this._selectors.set('.toast-body', body);
    this._selectors.set('.toast-msg', message);
    this._selectors.set('.toast-close', close);
    this._selectors.set('.toast-progress', progress);
    if (titleText) {
      const title = new FakeElement();
      title.textContent = titleText[1];
      this._selectors.set('.toast-title', title);
    }
  }

  appendChild(child) {
    child.parent = this;
    child.isConnected = true;
    this.children.push(child);
    if (child.className) this._selectors.set('.' + child.className, child);
    return child;
  }

  querySelector(selector) {
    const direct = this._selectors.get(selector);
    if (direct) return direct;
    for (const child of this._selectors.values()) {
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    for (const child of this.children) {
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll() { return []; }
  addEventListener(type, fn) { this.listeners.push({ type: type, fn: fn }); }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return name in this ? this[name] : null; }
  focus() {}
  scrollIntoView() {}
  fire(type, event) { for (const listener of [...this.listeners]) if (listener.type === type) listener.fn(event || {}); }
  remove() {
    this.isConnected = false;
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
}

function sourceBetween(start, end) {
  const from = coreToast.indexOf(start);
  const to = coreToast.indexOf(end, from);
  assert.notEqual(from, -1, 'the toast source moved: ' + start);
  assert.notEqual(to, -1, 'the toast source moved: ' + end);
  return coreToast.slice(from, to);
}

function loadToastApi() {
  const toastContainer = new FakeElement();
  const timers = [];
  const doc = {
    createElement: (tag) => new FakeElement(tag),
    getElementById(id) { return id === 'toast-container' ? toastContainer : null; },
  };
  const context = {
    Map, Date, Array, Math, Number, Object, String, Promise, Set,
    document: doc,
    escHtml: (value) => String(value),
    requestAnimationFrame: (fn) => fn(),
    setTimeout(fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; },
    clearTimeout() {},
    console: { warn() {} },
  };
  vm.runInNewContext(
    `${frameSlot}\n${sourceBetween('const TOAST_ICONS', '// Backward-compat alias')}\nthis.toast = toast;`,
    context,
  );
  return { context, toastContainer, doc, timers };
}

/** The one toast just rendered. */
function onlyToast(toastContainer) {
  assert.equal(toastContainer.children.length, 1);
  return toastContainer.children[0];
}

// --- the rendered buttons --------------------------------------------------------------------------

test('`actions` renders one real button per action inside the toast body', () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('This browser is not paired as the owner on this computer yet.', {
    type: 'error',
    actions: [{ label: 'Pair now', run: () => true }],
  });

  const el = onlyToast(toastContainer);
  const row = el.querySelector('.toast-actions');
  assert.ok(row, 'an actions row was rendered');
  assert.equal(row.children.length, 1);
  const button = row.children[0];
  assert.equal(button.tagName, 'button');
  assert.equal(button.type, 'button');
  assert.equal(button.className, 'toast-action');
  assert.equal(button.textContent, 'Pair now');
  assert.equal(el.querySelector('.toast-body').children.includes(row), true, 'inside the toast body');
  assert.equal(el.style.pointerEvents, 'auto', 'the toast takes the pointer back from `.toast`');
});

test('the message still renders above the actions row', () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('the message', { type: 'info', actions: [{ label: 'Pair now', run: () => true }] });
  const el = onlyToast(toastContainer);
  const body = el.querySelector('.toast-body');
  assert.equal(body.children[0], el.querySelector('.toast-msg'));
  assert.equal(body.children[1], el.querySelector('.toast-actions'));
});

test('extra declarations on an action (primary, href) do not leak into the button label', () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('x', { type: 'info', actions: [{ label: 'Pair now', primary: true, pairNow: true, href: '/pair-browser.html', run: () => true }] });
  const button = onlyToast(toastContainer).querySelector('.toast-actions').children[0];
  assert.equal(button.textContent, 'Pair now');
  assert.equal(button.classList.contains('primary'), true);
  assert.equal(button.classList.contains('pairNow'), false);
});

test('a non-function entry (or a missing label) is filtered out; no actions renders no row', () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('x', { type: 'info', actions: [null, { label: 'no run' }] });
  assert.equal(toastContainer.children.length, 1, 'the toast still renders');
  assert.equal(onlyToast(toastContainer).querySelector('.toast-actions'), null, 'nothing runnable → no row');
});

// --- the click: run once, dismiss only on a truthy answer -------------------------------------------

test('clicking the button runs the action once and dismisses the toast on a truthy answer', async () => {
  const { context, toastContainer } = loadToastApi();
  const calls = [];
  context.toast('x', { type: 'error', actions: [{ label: 'Pair now', run: () => { calls.push('run'); return true; } }] });
  const el = onlyToast(toastContainer);
  const button = el.querySelector('.toast-actions').children[0];

  button.fire('click', { stopPropagation() {} });
  await flush();
  assert.deepEqual(calls, ['run'], 'the action ran exactly once');
  assert.equal(el.classList.contains('hide'), true, 'a truthy answer dismisses the toast');
});

test('a FALSE answer keeps the toast (the action still owes something)', async () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('x', { type: 'info', actions: [{ label: 'Pair now', run: () => false }] });
  const el = onlyToast(toastContainer);
  el.querySelector('.toast-actions').children[0].fire('click', { stopPropagation() {} });
  await flush();
  assert.equal(el.classList.contains('hide'), false, 'a falsy answer leaves the toast up');
});

test('a promise answer dismisses only when it resolves truthy', async () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('x', { type: 'info', actions: [{ label: 'Pair now', run: () => Promise.resolve(false) }] });
  const kept = onlyToast(toastContainer);
  kept.querySelector('.toast-actions').children[0].fire('click', { stopPropagation() {} });
  await flush();
  await flush();
  assert.equal(kept.classList.contains('hide'), false, 'a pending/falsy promise keeps the toast');

  const second = loadToastApi();
  second.context.toast('x', { type: 'info', actions: [{ label: 'Pair now', run: () => Promise.resolve(true) }] });
  const gone = onlyToast(second.toastContainer);
  gone.querySelector('.toast-actions').children[0].fire('click', { stopPropagation() {} });
  await flush();
  await flush();
  assert.equal(gone.classList.contains('hide'), true, 'a truthy promise dismisses the toast');
});

test('a throwing action is a spent action — the toast stays so the owner can try again', async () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('x', { type: 'error', actions: [{ label: 'Pair now', run: () => { throw new Error('boom'); } }] });
  const el = onlyToast(toastContainer);
  el.querySelector('.toast-actions').children[0].fire('click', { stopPropagation() {} });
  await flush();
  assert.equal(el.classList.contains('hide'), false);
});

test('the click does not bubble — a click-anywhere handler is never wired when there are actions', () => {
  const { context, toastContainer } = loadToastApi();
  let anywhere = 0;
  const el = context.toast('x', {
    type: 'info',
    onClick: () => { anywhere += 1; },
    actions: [{ label: 'Pair now', run: () => true }],
  });
  assert.equal(el.querySelector('.toast-actions').children.length, 1);
  assert.equal(el.classList.contains('interactive'), false, 'NOT click-anywhere');
  el.fire('click', {});
  assert.equal(anywhere, 0, 'the toast-level onClick is ignored while buttons are present');
  assert.equal(toastContainer.children.length, 1);
});

test('the Dismiss (×) control still dismisses a toast that has actions', () => {
  const { context, toastContainer } = loadToastApi();
  const el = context.toast('x', { type: 'info', actions: [{ label: 'Pair now', run: () => false }] });
  el.querySelector('.toast-close').fire('click', {});
  assert.equal(el.classList.contains('hide'), true);
});

// --- duration ---------------------------------------------------------------------------------------

test('a toast with actions does not time out under the owner (no dismissal timer)', () => {
  const { context, timers } = loadToastApi();
  context.toast('x', { type: 'error', actions: [{ label: 'Pair now', run: () => true }] });
  assert.equal(timers.length, 0, 'nothing is scheduled to slide the toast away');
});

test('an explicit duration still wins — a caller that wants both can have both', () => {
  const { context, timers } = loadToastApi();
  context.toast('x', { type: 'error', duration: 5000, actions: [{ label: 'Pair now', run: () => true }] });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 5000);
});

test('a toast with NO actions keeps today\'s behaviour: the type default and no action row', () => {
  const { context, timers, toastContainer } = loadToastApi();
  context.toast('plain', { type: 'error' });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 6000, 'the error default is unchanged');
  assert.equal(onlyToast(toastContainer).querySelector('.toast-actions'), null);
});

// --- end to end: the real owner-ask outcome notifier -> the real toast ------------------------------

test('the outcome notifier never forwards an `actions` list — no pairing toast button', () => {
  const { context, toastContainer, doc } = loadToastApi();
  const previous = { window: global.window, document: global.document };
  global.window = { toast: context.toast, location: { href: '/status' } };
  global.document = doc;
  try {
    inbox.defaultOwnerAskOutcomeNotify(
      { id: 'access:req-3', machine: 'hub-a', sessionId: '', kind: 'access' },
      { text: 'Approve this on your phone or type your go in the session.', type: 'error' },
      // A caller may still pass an `actions` list; the outcome path never forwards it (the one
      // pairing toast action that used it was removed).
      { kind: 'decision', actions: [{ label: 'x', run: () => true }], action: { label: 'Go to Machines', run: () => true } },
    );
  } finally {
    global.window = previous.window;
    global.document = previous.document;
  }

  const el = onlyToast(toastContainer);
  assert.equal(el.dataset.toastKind, 'owner-ask-outcome');
  assert.equal(el.querySelector('.toast-msg').textContent, 'Approve this on your phone or type your go in the session.');
  assert.equal(el.querySelector('.toast-actions'), null, 'no toast-action row is ever rendered for an outcome');
  assert.equal(el.classList.contains('interactive'), true, 'the outcome is click-anywhere');
  assert.equal(el.querySelector('.toast-title').textContent, 'Go to Machines', 'the label rides as the title');
});

test('the real outcome notifier keeps every other follow-up as it was: label as title, click-anywhere', () => {
  const { context, toastContainer, doc } = loadToastApi();
  const previous = { window: global.window, document: global.document };
  global.window = { toast: context.toast, location: { href: '/status' } };
  global.document = doc;
  let ran = 0;
  try {
    inbox.defaultOwnerAskOutcomeNotify(
      { id: 'access:req-2', machine: 'hub-a', sessionId: '', kind: 'access' },
      { text: 'Choose a browser on this computer.', type: 'info' },
      { kind: 'decision', action: { label: 'Go to Machines', run: () => { ran += 1; } } },
    );
  } finally {
    global.window = previous.window;
    global.document = previous.document;
  }

  const el = onlyToast(toastContainer);
  assert.equal(el.querySelector('.toast-actions'), null, 'a non-pairing follow-up gets no buttons');
  assert.equal(el.querySelector('.toast-title').textContent, 'Go to Machines');
  assert.equal(el.classList.contains('interactive'), true, 'still click-anywhere');
  el.fire('click', {});
  assert.equal(ran, 1);
  assert.equal(el.classList.contains('hide'), true);
});
