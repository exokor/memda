'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const indexHtml = readDashboardClientSource(path.join(__dirname, '..'));
// Moved the toast block (TOAST_ICONS..showApprovalToast) out of
// index.html's inline script into public/js/core/02-toast.js.
// sourceBetween's anchors now resolve inside the core file; keep
// reading index.html for everything else by concatenating the core file's
// body after it (same pattern as the css/app.css repoints).
const coreToast = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', '02-toast.js'), 'utf8');
// toast() schedules its show-frame through requestOwnerFrame (core/frame-slot.js).
const frameSlot = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');
// Slices 1-3 moved the Models tab, training review, provider dialogs, backups,
// worktrees and approvals UI into public/js/app/*.js — same concatenation pattern.
const appDir = path.join(__dirname, '..', 'public', 'js', 'app');
const appModules = fs.readdirSync(appDir).filter(f => f.endsWith('.js')).sort()
  .map(f => fs.readFileSync(path.join(appDir, f), 'utf8')).join('\n');
const index = indexHtml + '\n' + coreToast + '\n' + appModules;

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.classList = { add() {}, remove() {} };
    this.isConnected = false;
    this.hidden = false;
    this._selectors = new Map();
  }

  set innerHTML(value) {
    this._innerHTML = value;
    const body = new FakeElement();
    const message = new FakeElement();
    const close = new FakeElement('button');
    const progress = new FakeElement();
    body.appendChild(message);
    this._selectors.set('.toast-body', body);
    this._selectors.set('.toast-msg', message);
    this._selectors.set('.toast-close', close);
    this._selectors.set('.toast-progress', progress);
    if (value.includes('toast-title')) this._selectors.set('.toast-title', new FakeElement());
  }

  appendChild(child) {
    child.parent = this;
    child.isConnected = true;
    this.children.push(child);
    if (child.className) this._selectors.set('.' + child.className, child);
    return child;
  }

  append(...children) {
    children.forEach(child => this.appendChild(child));
  }

  replaceChildren(...children) {
    this.children = [];
    this._selectors.clear();
    this.append(...children);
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

  querySelectorAll(selector) {
    if (selector === '.toast[data-toast-key]') {
      return this.children.filter(child => child.dataset.toastKey);
    }
    return [];
  }

  addEventListener() {}
  setAttribute(name, value) { this[name] = value; }
  remove() {
    this.isConnected = false;
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
  }
}

function sourceBetween(start, end) {
  const from = index.indexOf(start);
  const to = index.indexOf(end, from);
  assert.notEqual(from, -1);
  assert.notEqual(to, -1);
  return index.slice(from, to);
}

function loadToastApi() {
  const toastContainer = new FakeElement();
  const degraded = new FakeElement();
  const timers = [];
  const context = {
    Map,
    Date,
    Array,
    Math,
    Number,
    Object,
    String,
    document: {
      createElement: tag => new FakeElement(tag),
      getElementById(id) {
        if (id === 'toast-container') return toastContainer;
        if (id === 'qp-degraded') return degraded;
        return null;
      },
    },
    escHtml: value => String(value),
    requestAnimationFrame: fn => fn(),
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout() {},
  };
  vm.runInNewContext(
    `${frameSlot}
     ${sourceBetween('const TOAST_ICONS', '// Backward-compat alias')}
     this.toast = toast;
     this.setIndicator = setDegradedIndicator;
     this.clearIndicator = clearDegradedIndicator;`,
    context,
  );
  return { context, toastContainer, degraded, timers };
}

test('same-key warning inside the rate window updates in place without restarting dismissal', () => {
  const { context, toastContainer, timers } = loadToastApi();
  const first = context.toast('first', { type: 'warning', key: 'same' });
  const timerCount = timers.length;
  const second = context.toast('second', { type: 'warning', key: 'same' });

  assert.equal(first, second);
  assert.equal(toastContainer.children.length, 1);
  assert.equal(second.querySelector('.toast-msg').textContent, 'second');
  assert.equal(second.querySelector('.toast-count').textContent, '\u00d72');
  assert.equal(timers.length, timerCount);
});

test('keyless notifications preserve append behavior', () => {
  const { context, toastContainer } = loadToastApi();
  context.toast('one', { type: 'error' });
  context.toast('two', { type: 'error' });
  assert.equal(toastContainer.children.length, 2);
});

test('degraded indicator set-update-clear is idempotent', () => {
  const { context, degraded } = loadToastApi();
  context.setIndicator('queue-draft', {
    label: 'Draft unavailable',
    detail: 'HTTP 503',
    count: 2,
    recoveryHint: 'Retry on reconnect.',
  });
  assert.equal(degraded.style.display, 'flex');
  assert.match(degraded.children[1].textContent, /HTTP 503.*\u00d72.*Retry on reconnect/);
  context.setIndicator('queue-draft', { label: 'Draft not saved', detail: 'Waiting.' });
  assert.equal(degraded.children.length, 2);
  context.clearIndicator('queue-draft');
  context.clearIndicator('queue-draft');
  assert.equal(degraded.style.display, 'none');
  assert.equal(degraded.children.length, 0);
});

// Migrated to source pins lint/source-pins.json#b2-toast-notification-site-domain-keys*
// -- pure text-only, no execution.

// A keyed toast
// with `rateLimitMs: 0` is not rate-limited, so a repeated user-action guard/validation
// toast always renders again; a keyed error/warning at the default 30 s rate limit does
// not re-mint -- a repeat while the toast is live folds into the one node (xN count), and a
// repeat after it has closed re-renders a fresh toast rather than nothing.
test('rateLimitMs 0 re-shows a repeated user-action toast; the default keyed error does not re-mint', () => {
  const action = loadToastApi();
  const firstAction = action.context.toast('Stop Memda before editing history.', {
    type: 'warning', key: 'memda-stop-memda-edit-history', rateLimitMs: 0,
  });
  const secondAction = action.context.toast('Stop Memda before editing history.', {
    type: 'warning', key: 'memda-stop-memda-edit-history', rateLimitMs: 0,
  });
  assert.notStrictEqual(firstAction, secondAction, 'a keyed toast with rateLimitMs 0 renders a fresh node on repeat (replace dismisses the old one)');
  assert.equal(action.toastContainer.children.length, 2);

  const live = loadToastApi();
  const firstError = live.context.toast('Failed to group', { type: 'error', key: 'prompts-group-failed' });
  const secondError = live.context.toast('Failed to group', { type: 'error', key: 'prompts-group-failed' });
  assert.strictEqual(firstError, secondError, 'the default 30 s key folds a repeat into the live toast');
  assert.equal(live.toastContainer.children.length, 1);
  assert.equal(secondError.querySelector('.toast-count').textContent, '\u00d72');

  const closed = loadToastApi();
  const only = closed.context.toast('Failed to group', { type: 'error', key: 'prompts-group-failed' });
  only._ctmDismissToast();
  const afterClose = closed.context.toast('Failed to group', { type: 'error', key: 'prompts-group-failed' });
  assert.notStrictEqual(afterClose, null, 'a repeat after the toast closed re-renders a fresh toast');
  assert.notStrictEqual(afterClose, only, 'the fresh toast is a new node, not the dismissed one');
  assert.equal(afterClose.isConnected, true, 'the fresh toast is attached to the container');
});

test('a repeat after the keyed toast closed re-renders a fresh toast instead of nothing', () => {
  // released reference: the close button and the duration timer both call dismiss(), which sets
  // the retained record's el to null. A repeat inside the 30 s window must still render.
  const released = loadToastApi();
  const first = released.context.toast('m', { type: 'error', key: 'k' });
  first._ctmDismissToast();
  const again = released.context.toast('m', { type: 'error', key: 'k' });
  assert.notStrictEqual(again, null, 'a repeat after the retained reference was released renders a fresh toast');
  assert.notStrictEqual(again, first, 'the fresh toast is a new node');
  assert.equal(again.isConnected, true, 'the fresh toast is attached to the container');
  assert.equal(again.dataset.toastCount, '1', 'a fresh toast restarts the xN count');

  // detached node: the 400 ms-later DOM detach removes the node while the retained reference is
  // still set. A repeat must drop the stale record and render a fresh toast, not stack onto it.
  const detached = loadToastApi();
  const el = detached.context.toast('m', { type: 'error', key: 'k' });
  el.remove();
  const fresh = detached.context.toast('m', { type: 'error', key: 'k' });
  assert.notStrictEqual(fresh, null, 'a repeat after the node detached renders a fresh toast');
  assert.notStrictEqual(fresh, el, 'the fresh toast is a new node');
  assert.equal(detached.toastContainer.children.length, 1, 'the stale detached node is not stacked under the fresh one');
});
