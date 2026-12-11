'use strict';

// @test-inputs: ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-outcome.js ../public/js/core/owner-asks-cards.js

// "no silent inert control". This is
// the meta-test over the whole card: for EVERY kind × reach (`live` | `link_down` | `offline`) ×
// `sessionOnPage` (true/false), plus a queued row, the rendered panel must satisfy three invariants:
//
//   1. no bare `disabled` attribute anywhere — an unusable control is `aria-disabled="true"`, so it stays
//      focusable and can explain itself (a Nielsen heuristic);
//   2. every `aria-disabled="true"` control is explained by a NON-EMPTY
//      `<div class="owner-ask-detail" data-owner-ask-reason="1">…</div>` inside the SAME `.owner-ask-item`;
//   3. a `live` machine never renders "is offline" or "is back" — reach is the ONE verdict.
//
// Plus the unit cases below: the reply row, the reply
// controller's send leg (with a stub helper — never a real fetch, never `/api/owner-asks/decide`), the
// in-place update while the owner types (a re-render would drop the field's focus) and the queued
// row's reach-aware sentence + "last try HH:MM: …" line.
//
// Tier: unit. Pure renders plus hand-written DOM doubles; no port, no process, no browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const inbox = require('../public/js/core/owner-asks-inbox.js');
const outcome = require('../public/js/core/owner-asks-outcome.js');
const cards = require('../public/js/core/owner-asks-cards.js');

const BOX = 'instance-box-0002';
const KEY = BOX + '/ask:1';
const NOW = 1_700_000_000_000;
const REACHES = ['live', 'link_down', 'offline'];
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Every kind the merged payload can carry, with the actions the server sends for it. */
const KINDS = [
  { name: 'approval allow/deny/open', ask: { kind: 'approval', actions: ['allow', 'deny', 'open'] } },
  { name: 'approval open-only', ask: { kind: 'approval', actions: ['open'] } },
  { name: 'grant', ask: { kind: 'grant', actions: ['open'] } },
  { name: 'question reply/open', ask: { kind: 'question', actions: ['reply', 'open'] } },
  { name: 'access', ask: { kind: 'access', actions: ['allow', 'deny', 'open'] } },
  {
    name: 'choice',
    ask: {
      kind: 'choice', actions: ['choose', 'open'],
      choice: { fingerprint: 'f74c45ac', options: [{ value: '1', label: 'One' }, { value: '2', label: 'Two' }] },
    },
  },
];

function ask(overrides) {
  return Object.assign({
    id: 'ask:1', machine: BOX, machineName: 'box-beta', sessionId: 'sess-1', sessionLabel: 'lane 1',
    title: 'T', detail: 'd', createdAt: NOW, ref: { approvalId: 'a1' },
  }, overrides || {});
}

/** One combination's whole panel: `renderOwnerAskInbox` never mounts, so the page is a plain string. */
function render(askOverrides, reach, onPage, machineExtra) {
  const merged = {
    at: NOW,
    machines: [Object.assign({ machine: BOX, machineName: 'box-beta', reach: reach }, machineExtra || {})],
    asks: [ask(askOverrides)],
  };
  return inbox.renderOwnerAskInbox(merged, { sessionOnPage: () => onPage });
}

/** The `.owner-ask-item` blocks of a rendered panel — the scope the reason-line rule is asserted in. */
function items(html) {
  return html.split('<div class="owner-ask-item"').slice(1).map((part) => '<div class="owner-ask-item"' + part);
}

/** The EMPTY-draft reply Send is the ONE inert control
 *  allowed to draw no reason line — the `aria-disabled` Send already says an empty draft cannot be sent,
 *  and tapping it still toasts the reason. This matches ONLY that control: the reply-Send button (never an
 *  option button, which also carries `data-owner-ask-reply-option`) with the new "Send to <session>" label.
 *  An `offline` row's Send keeps its own line, so the row's `data-owner-ask-reply-offline="1"` marker is
 *  excluded below — a row that lost its offline line still fails. */
const EMPTY_DRAFT_SEND = /<button(?![^>]*data-owner-ask-reply-option)[^>]*data-owner-ask-reply-send="[^"]*"[^>]*aria-disabled="true"[^>]*>Send to [^<]*<\/button>/g;

/** Invariants 1 + 2 for one rendered panel. */
function assertNoSilentInert(html, label) {
  // 1. `aria-disabled` is fine; a bare `disabled` attribute is not (it may not follow `-`).
  const bare = html.match(/(?:^|[\s"'])disabled(?:[\s=>]|$)/g) || [];
  assert.deepEqual(bare, [], label + ': a bare `disabled` attribute was rendered');
  const block = items(html);
  assert.ok(block.length > 0, label + ': no .owner-ask-item rendered');
  // 2. every inert control explains itself, in the same item — EXCEPT the empty-draft reply Send.
  for (const item of block) {
    if (!/aria-disabled="true"/.test(item)) continue;
    const reason = item.match(/<div class="owner-ask-detail" data-owner-ask-reason="1">([\s\S]*?)<\/div>/);
    if (reason) {
      assert.ok(reason[1].trim().length > 0, label + ': the reason line is empty');
      continue;
    }
    // No reason line anywhere in the item: only the empty-draft reply Send may go unexplained. An `offline`
    // row always carries its line upstream, so one that lost it is caught by the marker assert below.
    assert.doesNotMatch(item, /data-owner-ask-reply-offline="1"/, label + ': the offline reason line is missing');
    const stripped = item.replace(EMPTY_DRAFT_SEND, '');
    assert.doesNotMatch(stripped, /aria-disabled="true"/, label + ': an aria-disabled="true" control has no data-owner-ask-reason line');
  }
}

// ===========================================================================================
// The matrix: every kind × reach × sessionOnPage, plus a queued row.
// ===========================================================================================

test('no kind × reach × sessionOnPage renders a bare `disabled` or an unexplained inert control', () => {
  for (const kind of KINDS) {
    for (const reach of REACHES) {
      for (const onPage of [true, false]) {
        assertNoSilentInert(render(kind.ask, reach, onPage), kind.name + ' / ' + reach + ' / onPage=' + onPage);
      }
    }
  }
});

test('a queued row obeys the same two invariants on every reach', () => {
  const entry = { id: 'ask:1', decision: 'allow', ttlSec: 3600, always: false, queuedAt: 1, expiresAt: 1_700_000_600_000 };
  for (const reach of REACHES) {
    for (const onPage of [true, false]) {
      const html = render({ kind: 'approval', actions: ['allow', 'deny', 'open'] }, reach, onPage, { queued: [entry] });
      assert.match(html, /data-owner-ask-queued="1"/, reach + ': the queued row rendered');
      assertNoSilentInert(html, 'queued / ' + reach + ' / onPage=' + onPage);
    }
  }
});

test('a `live` machine never says "is offline" or "is back" — on any kind', () => {
  for (const kind of KINDS) {
    const html = render(kind.ask, 'live', true);
    assert.doesNotMatch(html, /is offline/, kind.name + ': a live machine is never offline');
    assert.doesNotMatch(html, /is back/, kind.name + ': a live machine has nothing to wait for');
    assert.doesNotMatch(html, /can't reach/, kind.name + ': a live machine is reachable');
    assert.match(html, /data-owner-ask-machine-head="instance-box-0002"/);
  }
});

test('link_down and offline each say what is wrong, and only their own words', () => {
  const down = render({ kind: 'approval', actions: ['open'] }, 'link_down', true);
  assert.match(down, /can't reach box-beta right now — answers are held and sent when the link is back/);
  assert.match(down, /data-owner-ask-stale="1"/);
  assert.doesNotMatch(down, /is offline/);
  const off = render({ kind: 'approval', actions: ['open'] }, 'offline', true);
  assert.match(off, /box-beta is offline — answers are held and applied when it\'s back/);
  assert.match(off, /data-owner-ask-offline="1"/);
  assert.doesNotMatch(off, /can't reach/);
});

test('a payload with no `reach` still renders through the pre-reach fallback', () => {
  const stale = inbox.renderOwnerAskInbox({
    at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', stale: true }], asks: [ask({ actions: ['open'] })],
  }, {});
  assert.match(stale, /can't reach box-beta right now/);
  const fresh = inbox.renderOwnerAskInbox({
    at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', stale: false, health: 'reachable' }],
    asks: [ask({ actions: ['open'] })],
  }, {});
  assert.doesNotMatch(fresh, /can't reach/);
  assertNoSilentInert(fresh, 'no-reach / live');
});

// ===========================================================================================
// "Go to session" depends on the PAGE, never on reach.
// ===========================================================================================

test('an on-page session is enabled on a link-down machine (no disabled, no aria-disabled)', () => {
  const html = render({ kind: 'approval', actions: ['open'] }, 'link_down', true);
  assert.match(html, /data-owner-ask-open="sess-1"[^>]*>Go to session<\/button>/);
  assert.doesNotMatch(html, /data-owner-ask-open="sess-1"[^>]*aria-disabled/);
  assert.doesNotMatch(html, /data-owner-ask-reason=/);
});

test('an off-page session is aria-disabled with the reason, and live machines are unaffected', () => {
  for (const reach of REACHES) {
    const html = render({ kind: 'approval', actions: ['open'] }, reach, false);
    assert.match(html, /data-owner-ask-open="sess-1"[^>]*aria-disabled="true">Go to session<\/button>/, reach);
    // The reason names the SESSION LABEL the card shows ("lane 1") and the machine it lives on.
    assert.match(html, /<div class="owner-ask-detail" data-owner-ask-reason="1">lane 1 isn't listed on this page yet — open it from box-beta's own page<\/div>/, reach);
    assertNoSilentInert(html, 'off-page / ' + reach);
  }
});

test('a click on an inert Go to session shows the reason as a toast and does NOT open the session', () => {
  const panel = fakeEl('div');
  const opened = [];
  const toasts = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel, getMerged: () => ({
      at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', reach: 'link_down' }], asks: [ask({ actions: ['open'] })],
    }),
    notify: () => {}, notifyOutcome: (item, result) => toasts.push(result.text),
    sessionOnPage: () => false, onOpenSession: (id) => opened.push(id), now: () => NOW,
  });
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-open="sess-1"[^>]*aria-disabled="true"/);
  panel.fire('click', clickEvent({ 'data-owner-ask-open': 'sess-1', 'aria-disabled': 'true', 'data-owner-ask-machine': BOX, 'data-owner-ask-id': 'ask:1' }));
  assert.deepEqual(opened, [], 'an inert control never opens the session');
  assert.equal(toasts.length, 1);
  // The toast carries the SAME sentence as the card's reason line.
  assert.equal(toasts[0], "lane 1 isn't listed on this page yet — open it from box-beta's own page");
});

test('an ENABLED Go to session still opens the session through the caller (dismiss + open)', () => {
  const panel = fakeEl('div');
  const opened = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel, getMerged: () => ({
      at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', reach: 'link_down' }], asks: [ask({ actions: ['open'] })],
    }),
    notify: () => {}, notifyOutcome: () => {}, fetchImpl: () => Promise.resolve({ ok: true, status: 200, json: async () => ({}) }),
    sessionOnPage: () => true, onOpenSession: (id) => opened.push(id), now: () => NOW,
  });
  mount.sync();
  panel.fire('click', clickEvent({ 'data-owner-ask-open': 'sess-1' }));
  assert.deepEqual(opened, ['sess-1']);
});

// ===========================================================================================
// The reply row.
// ===========================================================================================

test('a question renders a field and a "Send to <session label>" button, with no hint line', () => {
  const html = render({ kind: 'question', actions: ['reply', 'open'] }, 'live', true);
  assert.match(html, /<input type="text" class="owner-ask-detail" data-owner-ask-reply-input="instance-box-0002\/ask:1"/);
  // The button names its destination — the ask's sessionLabel, never a bare "Send to session".
  assert.match(html, />Send to lane 1<\/button>/);
  // The "Sends your answer into …" hint line is GONE.
  assert.doesNotMatch(html, /data-owner-ask-reply-hint=/);
  assert.doesNotMatch(html, /Sends your answer into/);
  // A question is never answered by `/api/owner-asks/decide`.
  assert.doesNotMatch(html, /data-owner-ask-decision=/);
});

test('an empty field renders an aria-disabled Send with NO reason line; offline still says why', () => {
  const live = render({ kind: 'question', actions: ['reply', 'open'] }, 'live', true);
  assert.match(live, /data-owner-ask-reply-send="instance-box-0002\/ask:1" aria-disabled="true">Send to lane 1<\/button>/);
  // No "type an answer first" line — the disabled Send is the whole story.
  assert.doesNotMatch(live, /data-owner-ask-reason="1"/);
  assert.doesNotMatch(live, /type an answer first/);
  // The HTTP leg still works on link_down: Send stays inert (empty draft) but draws no line.
  const down = render({ kind: 'question', actions: ['reply', 'open'] }, 'link_down', true);
  assert.match(down, /data-owner-ask-reply-send="instance-box-0002\/ask:1" aria-disabled="true">Send to lane 1<\/button>/);
  assert.doesNotMatch(down, /data-owner-ask-reason="1"/);
  const off = render({ kind: 'question', actions: ['reply', 'open'] }, 'offline', true);
  assert.match(off, /data-owner-ask-reason="1">box-beta is offline — open the session when it's back<\/div>/);
});

// ===========================================================================================
// The reply controller's send leg, with a STUB helper (no fetch, no /decide).
// ===========================================================================================

function replyButton(key, ariaDisabled) {
  const attrs = { 'data-owner-ask-reply-send': key };
  if (ariaDisabled) attrs['aria-disabled'] = 'true';
  return {
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
}

function clickOn(button, selector) {
  return { target: { closest: (wanted) => (wanted === selector ? button : null) }, preventDefault() {} };
}

test('Send posts the text into the ask\'s session and the row then reads "Sent to <session>"', async () => {
  const requests = [];
  const ctrl = cards.ownerAskReplyController({
    getAsk: (key) => (key === KEY ? ask({ kind: 'question', actions: ['reply', 'open'] }) : null),
    render: () => {}, notifyOutcome: () => {}, sessionName: () => 'lane 1',
    queueSend: (req) => { requests.push(req); return Promise.resolve({ delivered: true, outcome: 'on-box' }); },
  });
  assert.equal(ctrl.onInput({ target: { getAttribute: () => KEY, value: 'use sqlite' } }), true);
  assert.equal(ctrl.rowState(KEY).text, 'use sqlite');
  assert.notEqual(ctrl.rowState(KEY).sent, true, 'a draft is not yet sent');
  assert.equal(ctrl.handleClick(clickOn(replyButton(KEY), '[data-owner-ask-reply-send]')), true);
  await flush();
  await flush();
  assert.equal(requests.length, 1, 'exactly one queue-send call');
  assert.equal(requests[0].sessionId, 'sess-1');
  assert.equal(requests[0].text, 'use sqlite');
  assert.deepEqual(ctrl.rowState(KEY), { text: '', sent: true, answer: 'use sqlite', error: '' });
});

test('a failed send KEEPS the text and shows the helper\'s plain reason', async () => {
  const ctrl = cards.ownerAskReplyController({
    getAsk: (key) => (key === KEY ? ask({ kind: 'question', actions: ['reply', 'open'] }) : null),
    render: () => {}, notifyOutcome: () => {}, sessionName: () => 'lane 1',
    queueSend: () => Promise.resolve({ delivered: false, outcome: 'not-sent', code: 'machine_unreachable', message: "couldn't reach box-beta" }),
  });
  ctrl.onInput({ target: { getAttribute: () => KEY, value: 'use sqlite' } });
  ctrl.handleClick(clickOn(replyButton(KEY), '[data-owner-ask-reply-send]'));
  await flush();
  await flush();
  const state = ctrl.rowState(KEY);
  assert.equal(state.text, 'use sqlite', 'the text is kept');
  assert.equal(state.sent, false);
  assert.match(state.error, /couldn't reach box-beta/);
});

test('an empty field never calls the helper — it toasts the reason instead', async () => {
  let calls = 0;
  const toasts = [];
  const ctrl = cards.ownerAskReplyController({
    getAsk: (key) => (key === KEY ? ask({ kind: 'question', actions: ['reply', 'open'] }) : null),
    render: () => {}, sessionName: () => 'lane 1',
    notifyOutcome: (item, result) => toasts.push(result.text),
    queueSend: () => { calls += 1; return Promise.resolve({ delivered: true }); },
  });
  ctrl.handleClick(clickOn(replyButton(KEY, true), '[data-owner-ask-reply-send]'));
  await flush();
  assert.equal(calls, 0, 'no send for an empty field');
  assert.deepEqual(toasts, ['type an answer first']);
});

test('the text is read back off the panel field — a re-render keeps the draft', async () => {
  const panel = fakeEl('div');
  const sent = [];
  const mount = inbox.mountOwnerAskInbox({
    root: fakeEl('span'), panel, notify: () => {}, now: () => NOW,
    getMerged: () => ({
      at: NOW, machines: [{ machine: BOX, machineName: 'box-beta', reach: 'live' }],
      asks: [ask({ kind: 'question', actions: ['reply', 'open'] })],
    }),
  });
  mount.sync();
  assert.match(panel.innerHTML, /data-owner-ask-reply-input="instance-box-0002\/ask:1"/);
  panel.fire('input', { target: { getAttribute: () => KEY, value: 'from the panel' } });
  assert.match(mount.render().listed.length ? panel.innerHTML : '', /data-owner-ask-reply-input/);
  assert.equal(sent.length, 0, 'nothing was posted by typing');
});

// ===========================================================================================
// The reply row updates IN PLACE as the owner types (a re-render would drop the field's focus).
// ===========================================================================================

/** A minimal DOM double: exactly `closest` / `querySelector(All)` / `insertBefore` / `removeChild` /
 *  `getAttribute` / `setAttribute` / `removeAttribute` / `nextSibling`, which is all
 *  `ownerAskReplyController.onInput` reaches for. No `document`, no HTML parsing — nodes are built by hand. */
function domNode(tag, attrs, text) {
  const node = {
    tagName: tag, attrs: Object.assign({}, attrs || {}), children: [], parentNode: null, textContent: text || '',
    getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
    setAttribute(name, value) { node.attrs[name] = String(value); },
    removeAttribute(name) { delete node.attrs[name]; },
    appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
    insertBefore(child, ref) {
      const at = ref ? node.children.indexOf(ref) : -1;
      if (at === -1) node.children.push(child); else node.children.splice(at, 0, child);
      child.parentNode = node;
      return child;
    },
    removeChild(child) {
      const at = node.children.indexOf(child);
      if (at !== -1) node.children.splice(at, 1);
      child.parentNode = null;
      return child;
    },
    matches(selector) {
      const found = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (!found) return false;
      const value = node.attrs[found[1]];
      if (value === undefined) return false;
      return found[2] === undefined || value === found[2];
    },
    closest(selector) {
      let at = node;
      while (at) { if (at.matches(selector)) return at; at = at.parentNode; }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (one) => { for (const child of one.children) { if (child.matches(selector)) out.push(child); walk(child); } };
      walk(node);
      return out;
    },
    querySelector(selector) { return node.querySelectorAll(selector)[0] || null; },
  };
  Object.defineProperty(node, 'nextSibling', {
    get() {
      if (!node.parentNode) return null;
      const at = node.parentNode.children.indexOf(node);
      return at === -1 || at === node.parentNode.children.length - 1 ? null : node.parentNode.children[at + 1];
    },
  });
  return node;
}

/** The reply row exactly as `ownerAskReplyHtml` nests it: `.owner-ask-item` > row(> input, Send), and — on
 *  an `offline` row only — its reason line. A live/link_down row draws NO reason line at all now. */
function replyRowDom(reach) {
  const item = domNode('div', { class: 'owner-ask-item' });
  const row = domNode('div', Object.assign({ 'data-owner-ask-reply': KEY },
    reach === 'offline' ? { 'data-owner-ask-reply-offline': '1' } : {}));
  const input = domNode('input', { 'data-owner-ask-reply-input': KEY });
  // The field starts EMPTY, so `ownerAskReplyHtml` marks Send inert on every reach (`offline` included).
  const send = domNode('button', { 'data-owner-ask-reply-send': KEY, 'aria-disabled': 'true' });
  const reason = reach === 'offline'
    ? domNode('div', { 'data-owner-ask-reason': '1' }, "box-beta is offline — open the session when it's back")
    : null;
  item.appendChild(row); row.appendChild(input); row.appendChild(send);
  if (reason) item.appendChild(reason);
  return { item, row, input, send, reason };
}

/** Type `value` into the field the way the panel does: the event target IS the input element. */
function typeInto(ctrl, input, value) {
  input.value = value;
  return ctrl.onInput({ target: input });
}

test('typing enables Send in place; clearing the field disables it again — no reason line either way', () => {
  const live = replyRowDom('live');
  const ctrl = cards.ownerAskReplyController({ getAsk: () => null, render: () => {}, notifyOutcome: () => {} });
  // As rendered with an empty draft: Send inert, and NO "type an answer first" line.
  assert.equal(live.send.getAttribute('aria-disabled'), 'true');
  assert.equal(live.item.querySelectorAll('[data-owner-ask-reason="1"]').length, 0);

  // Typing a draft: Send becomes usable — in place, no re-render — and still no reason line is drawn.
  assert.equal(typeInto(ctrl, live.input, 'use sqlite'), true);
  assert.equal(live.send.getAttribute('aria-disabled'), null);
  assert.equal(live.item.querySelectorAll('[data-owner-ask-reason="1"]').length, 0, 'no reason line is drawn');

  // Clearing the field disables Send again.
  typeInto(ctrl, live.input, '   ');
  assert.equal(live.send.getAttribute('aria-disabled'), 'true');
});

test('an `offline` row keeps Send inert with ITS own reason whatever is typed', () => {
  const off = replyRowDom('offline');
  const ctrl = cards.ownerAskReplyController({ getAsk: () => null, render: () => {}, notifyOutcome: () => {} });
  assert.equal(off.send.getAttribute('aria-disabled'), 'true');
  typeInto(ctrl, off.input, 'use sqlite');
  assert.equal(off.send.getAttribute('aria-disabled'), 'true', 'offline: Send stays inert');
  assert.equal(off.item.querySelectorAll('[data-owner-ask-reason="1"]').length, 1, 'the offline reason is untouched');
  assert.equal(off.item.querySelector('[data-owner-ask-reason="1"]'), off.reason);
  typeInto(ctrl, off.input, '');
  assert.equal(off.send.getAttribute('aria-disabled'), 'true');
  assert.doesNotMatch(off.reason.textContent, /type an answer first/);
});

test('a row re-rendered WITH a draft has an enabled Send; clearing it disables Send and draws no line', () => {
  // There is no empty-draft line to rebuild any more — Send's `aria-disabled` is the whole state, so
  // a row re-rendered with the kept draft only flips on input and never draws a `data-owner-ask-reason`.
  const item = domNode('div', { class: 'owner-ask-item' });
  const row = domNode('div', { 'data-owner-ask-reply': KEY });
  const input = domNode('input', { 'data-owner-ask-reply-input': KEY });
  input.value = 'use sqlite';
  const send = domNode('button', { 'data-owner-ask-reply-send': KEY });
  item.appendChild(row); row.appendChild(input); row.appendChild(send);
  assert.equal(item.querySelectorAll('[data-owner-ask-reason="1"]').length, 0, 'the re-render emitted no reason line');

  const ctrl = cards.ownerAskReplyController({ getAsk: () => null, render: () => {}, notifyOutcome: () => {} });
  typeInto(ctrl, input, 'use sqlite');
  assert.equal(send.getAttribute('aria-disabled'), null, 'a draft leaves Send usable');
  typeInto(ctrl, input, '');
  assert.equal(send.getAttribute('aria-disabled'), 'true', 'clearing the field disables Send');
  assert.equal(item.querySelectorAll('[data-owner-ask-reason="1"]').length, 0, 'no line is rebuilt');
});

test('the row carries its reach as a marker, and an event target with no DOM at all never throws', () => {
  const live = render({ kind: 'question', actions: ['reply', 'open'] }, 'live', true);
  const off = render({ kind: 'question', actions: ['reply', 'open'] }, 'offline', true);
  assert.doesNotMatch(live, /data-owner-ask-reply-offline/);
  assert.match(off, /data-owner-ask-reply="instance-box-0002\/ask:1" data-owner-ask-reply-offline="1"/);
  const ctrl = cards.ownerAskReplyController({ getAsk: () => null, render: () => {}, notifyOutcome: () => {} });
  // The vm/phone scaffolds fire bare targets: no `closest`, no `querySelector` — a no-op, never a throw.
  assert.equal(ctrl.onInput({ target: { getAttribute: () => KEY, value: 'x' } }), true);
  assert.equal(ctrl.onInput({}), false);
});

// ===========================================================================================
// The queued row's reach-aware sentence and its last-attempt line.
// ===========================================================================================

test('a live machine reads "Sending…", a link-down one keeps the promise', () => {
  const entry = { id: 'ask:1', decision: 'allow', ttlSec: 28800, always: false, queuedAt: 1, expiresAt: 1_700_000_600_000 };
  const live = render({ kind: 'approval', actions: ['allow', 'deny', 'open'] }, 'live', true, { queued: [entry] });
  assert.match(live, /Sending… Allow 8 h to box-beta/);
  assert.doesNotMatch(live, /is back/);
  const down = render({ kind: 'approval', actions: ['allow', 'deny', 'open'] }, 'link_down', true, { queued: [entry] });
  assert.match(down, /Queued — Allow 8 h will apply when box-beta is back \(until \d\d:\d\d\)/);
  assert.match(down, /data-owner-ask-decision="cancel-queued"/, 'Cancel is kept');
});

test('`lastAttempt` adds "last try HH:MM: <plain reason>" for every known code', () => {
  const cases = [
    ['machine_unreachable', "couldn't reach box-beta"],
    ['machine_restarting', 'box-beta was restarting'],
    ['machine_tls_pin_missing', 'no trusted address for box-beta'],
    ['weird_code', 'delivery failed (weird_code)'],
  ];
  for (const [code, reason] of cases) {
    const entry = { id: 'ask:1', decision: 'deny', ttlSec: null, always: false, queuedAt: 1, expiresAt: 0, lastAttempt: { at: 1_700_000_100_000, code: code } };
    const html = render({ kind: 'approval', actions: ['allow', 'deny', 'open'] }, 'link_down', true, { queued: [entry] });
    assert.ok(html.includes('last try '), code + ': the attempt line rendered');
    assert.ok(html.includes(reason), code + ': ' + reason);
  }
  // No attempt => no line (never a guessed time).
  const quiet = render({ kind: 'approval', actions: ['allow', 'deny', 'open'] }, 'link_down', true,
    { queued: [{ id: 'ask:1', decision: 'deny', ttlSec: null, always: false, queuedAt: 1, expiresAt: 0 }] });
  assert.doesNotMatch(quiet, /last try/);
});

// --- the DOM dust the mounted cases need (the owner-asks-inbox.test.js doubles) -----------------

function fakeEl(tag) {
  const el = {
    tagName: tag, className: '', hidden: false, innerHTML: '', attrs: {}, handlers: [],
    setAttribute(name, value) { el.attrs[name] = value; },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null; },
    addEventListener(type, fn) { el.handlers.push({ type: type, fn: fn }); },
    closest() { return null; },
    fire(type, event) { for (const handler of el.handlers) if (handler.type === type) handler.fn(event); },
  };
  return el;
}

function clickEvent(attrs) {
  const node = {
    disabled: false,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  const present = (selector, name) => selector === '[' + name + ']' && attrs[name] !== undefined && attrs[name] !== null;
  return {
    node: node,
    target: { closest: (selector) => (present(selector, 'data-owner-ask-decision') || present(selector, 'data-owner-ask-open')) ? node : null },
    preventDefault() {},
  };
}
