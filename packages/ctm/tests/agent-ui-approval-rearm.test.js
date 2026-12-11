'use strict';

// A
// createApprovalCard() whose onResolve answers {pending:true} used to leave
// dataset.status='resolving' (and every Allow/Deny button disabled) forever
// if the authoritative outcome never arrived out of band — a card that
// reached 'resolving' with no ack was dead permanently. This exercises the
// re-arm timer directly against the shared primitive module, with a minimal
// fake DOM (no browser/puppeteer needed — createApprovalCard takes its
// document via options.document, so a plain object graph is enough).

const test = require('node:test');
const assert = require('node:assert/strict');
const primitives = require('../public/js/agent-ui-primitives.js');

function fakeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    children: [],
    get childNodes() { return el.children; },
    attributes: {},
    dataset: {},
    hidden: false,
    textContent: '',
    _listeners: {},
    classList: {
      add(...names) { for (const n of names) if (n) el._classes().add(n); },
      remove(...names) { for (const n of names) el._classes().delete(n); },
      contains(name) { return el._classes().has(name); },
    },
    _classSet: new Set(),
    _classes() { return el._classSet; },
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el.attributes, name) ? el.attributes[name] : null; },
    removeAttribute(name) { delete el.attributes[name]; },
    addEventListener(type, handler) {
      el._listeners[type] = el._listeners[type] || [];
      el._listeners[type].push(handler);
    },
    dispatch(type, evt) {
      (el._listeners[type] || []).forEach((h) => h(evt || {}));
    },
    querySelectorAll(selector) {
      const tagWanted = String(selector || '').trim().toLowerCase();
      const out = [];
      (function walk(node) {
        for (const child of node.children || []) {
          if (child.tagName && child.tagName.toLowerCase() === tagWanted) out.push(child);
          walk(child);
        }
      }(el));
      return out;
    },
  };
  return el;
}

function fakeDoc() {
  return { createElement: (tag) => fakeElement(tag) };
}

function buildCard(options) {
  const doc = fakeDoc();
  const card = primitives.createApprovalCard(
    { id: 'perm-1', title: 'Permission Required', detail: 'rm -rf /tmp/x' },
    Object.assign({ document: doc }, options),
  );
  const buttons = card.querySelectorAll('button');
  return { card, buttons };
}

function clickDecision(buttons, decision) {
  const btn = buttons.find((b) => b.dataset.decision === decision) || buttons[0];
  btn.dispatch('click');
  return btn;
}

// The card arms its re-arm timer with the global setTimeout (public/js/agent-ui-primitives.js:320)
// for the production ackTimeoutMs default (:293). Tests fake only setTimeout, so setImmediate
// still flushes the onResolve promise chain that arms the timer.
const ACK_TIMEOUT_DEFAULT_MS = 10_000;
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('createApprovalCard exists and is a function (baseline)', () => {
  assert.equal(typeof primitives.createApprovalCard, 'function');
});

test('a {pending:true} outcome that never gets an ack re-arms to pending with a visible error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { card, buttons } = buildCard({
    onResolve: () => Promise.resolve({ pending: true }),
  });
  clickDecision(buttons, 'allow_once');
  assert.equal(card.dataset.status, 'resolving');
  await flush(); // the {pending:true} outcome arms the re-arm timer
  t.mock.timers.tick(ACK_TIMEOUT_DEFAULT_MS - 1);
  assert.equal(card.dataset.status, 'resolving', 'the timer has not fired before ackTimeoutMs');
  t.mock.timers.tick(1);
  assert.equal(card.dataset.status, 'pending', 'must recover to pending, not stay resolving forever');
  assert.ok(card.dataset.error, 'must carry a truthful inline error');
  const errorNode = card.children.find((c) => c.className === 'perm-error');
  assert.ok(errorNode, 'must render an inline .perm-error node');
  assert.equal(errorNode.hidden, false);
  for (const btn of buttons) assert.equal(btn.disabled, false, 'buttons must re-enable after the re-arm');
});

test('card.noteAckReceived() disarms the timer so a later authoritative outcome is never clobbered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { card, buttons } = buildCard({
    onResolve: () => Promise.resolve({ pending: true }),
  });
  clickDecision(buttons, 'allow_once');
  assert.equal(card.dataset.status, 'resolving');
  await flush(); // the re-arm timer is armed before the ack lands
  // Simulate the caller's ONE matcher (invalidatePermissionSurfaces) applying
  // the true outcome out of band, the same way it would on an expiry
  // push or a memda-permission-ack.
  card.noteAckReceived();
  t.mock.timers.tick(ACK_TIMEOUT_DEFAULT_MS);
  assert.equal(card.dataset.status, 'resolving', 'a disarmed timer never resets the card to pending');
  assert.equal(card.dataset.error, undefined);
  card.dataset.status = 'resolved';
  t.mock.timers.tick(ACK_TIMEOUT_DEFAULT_MS);
  assert.equal(card.dataset.status, 'resolved', 'the re-arm timer must not fire after noteAckReceived()');
});

test('an immediate resolved outcome (no pending) still resolves normally — no regression', async () => {
  const { card, buttons } = buildCard({
    onResolve: () => Promise.resolve({ ok: true }),
  });
  const btn = clickDecision(buttons, 'deny');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(card.dataset.status, 'resolved');
  assert.equal(card.dataset.decision, 'deny');
  assert.equal(btn.textContent, 'Denied');
});

test('a rejected onResolve promise sets a visible inline error immediately (no regression)', async () => {
  const { card, buttons } = buildCard({
    onResolve: () => Promise.reject(new Error('permission_transport_unavailable')),
  });
  clickDecision(buttons, 'allow_once');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(card.dataset.status, 'pending');
  assert.equal(card.dataset.error, 'permission_transport_unavailable');
  const errorNode = card.children.find((c) => c.className === 'perm-error');
  assert.ok(errorNode);
  assert.equal(errorNode.textContent, 'permission_transport_unavailable');
  for (const btn of buttons) assert.equal(btn.disabled, false);
});

test('keepOpen restores pending immediately and clears any armed timer (no regression)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { card, buttons } = buildCard({
    onResolve: () => Promise.resolve({ keepOpen: true }),
  });
  clickDecision(buttons, 'allow_once');
  await flush();
  assert.equal(card.dataset.status, 'pending');
  // Tick past ackTimeoutMs — keepOpen must have cleared the timer, so no
  // dataset.error should ever appear.
  t.mock.timers.tick(ACK_TIMEOUT_DEFAULT_MS);
  assert.equal(card.dataset.error, undefined);
});

test('card.expire() clears any armed re-arm timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { card, buttons } = buildCard({
    onResolve: () => Promise.resolve({ pending: true }),
  });
  clickDecision(buttons, 'allow_once');
  await flush(); // the re-arm timer is armed before expire()
  card.expire();
  assert.equal(card.dataset.status, 'expired');
  t.mock.timers.tick(ACK_TIMEOUT_DEFAULT_MS);
  assert.equal(card.dataset.status, 'expired', 'expire() must win over a stale re-arm timer');
  assert.equal(card.dataset.error, undefined, 'a cleared timer never shows the no-response error');
});
