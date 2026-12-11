'use strict';

// @test-inputs: ../public/js/core/grant-card.js ../public/js/core/grant-card-hub-asks.js

// Decided-state contract. Three reported defects, pinned
// here as FAILING tests before any product change:
//   1. a decided (approved/denied) card keeps its live Approve/Deny;
//   2. the group head count (`other ×N`) and the `Approve all N / Deny all N / Show N` labels keep
//      counting DECIDED grants — they never drop as decisions land, and the head text never drops at all;
//   3. the phone group-item row is a wrapping flex line, so a decided row's outcome line breaks onto its
//      own line and sits flush against the next card's title with no separator.
//
// Tier: unit. No port, no process, no browser — the DOM is the same hand-written double style as
// tests/grant-card-groups.test.js (which copies tests/grant-card.test.js:145-330), and the network is a
// stub fetch. Every markup assertion reads either `renderGrantCards`'s own HTML (the real renderer the
// desktop page, the hub view and the phone all share) or the double that mirrors that HTML.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
// the served URL is the only executable form, so a node consumer runs the CAPTURED program in a vm realm
// whose `module` object receives the file's own `module.exports` and whose `require` resolves its sibling
// scripts (grant-failure-text.js, grant-card-util.js, grant-card-hub-asks.js) — the same seam as
// tests/grant-card-groups.test.js. A plain `require('../public/js/core/grant-card.js')` reads the 2-line
// split descriptor and yields {}.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
let cardModule;
test.before(async () => {
  const program = await captureFrontendProgram('js/core/grant-card.js');
  const context = { module: { exports: {} }, console };
  context.require = Module.createRequire(CARD_FILE);
  runFrontendProgram(program, context);
  cardModule = context.module.exports;
});

// A decided card schedules its own removal after GRANT_CARD_DISMISS_MS (1.5 s). Passing this no-op seam
// keeps the decided row (and its group) in the DOM so the assertions below see exactly the moment the
// owner does — a real ref'd timer would also outlive the test (see grant-card-groups.test.js:19-23).
const noDismissTimer = () => {};

const EM = 'sess-em';
const TL = 'sess-tl';
const QUOTE = 'yes, run it';
const NOW = Date.parse('2026-12-03T02:00:00.000Z');
const EXPIRES = '2026-12-03T04:00:00.000Z';

/** N pending grants of ONE action ("other", scope ''), so they are exactly one group. */
function otherGrants(count, overrides = {}) {
  return Array.from({ length: count }, (_unused, index) => ({
    id: 'g' + (index + 1),
    action: 'other',
    grantee_session_id: TL,
    lane_slug: 'lane',
    quote: QUOTE,
    target: { description: 'walk other grant ' + (index + 1) },
    created_at: '2026-12-03T01:59:00.000Z',
    expires_at: EXPIRES,
    ...overrides,
  }));
}

// --- the DOM double (mirrors tests/grant-card-groups.test.js) -------------------------------------

function matches(node, selector) {
  // `:not(...)` first — my helpers ask for LIVE controls (`[data-grant-decision]:not([disabled])`).
  // The module itself never uses `:not`, so this is the double's own convenience, and evaluating the
  // inner selector and negating it keeps both forms honest.
  for (const raw of selector.match(/:not\([^)]*\)/g) || []) {
    if (matches(node, raw.slice(5, -1))) return false;
  }
  selector = selector.replace(/:not\([^)]*\)/g, '');
  for (const raw of selector.match(/\[[^\]]*\]/g) || []) {
    const inner = raw.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq === -1) {
      if (!Object.prototype.hasOwnProperty.call(node.attributes, inner)) return false;
      continue;
    }
    const name = inner.slice(0, eq);
    let want = inner.slice(eq + 1);
    if ((want.startsWith('"') && want.endsWith('"')) || (want.startsWith("'") && want.endsWith("'"))) want = want.slice(1, -1);
    if (node.getAttribute(name) !== want) return false;
  }
  const rest = selector.replace(/\[[^\]]*\]/g, '');
  const owned = String(node.attributes.class || '').split(/\s+/);
  for (const raw of rest.match(/\.([A-Za-z0-9_-]+)/g) || []) if (!owned.includes(raw.slice(1))) return false;
  const tag = rest.replace(/\.[A-Za-z0-9_-]+/g, '').trim();
  return !tag || tag === '*' || node.tagName === tag.toUpperCase();
}

function descendants(node, out = []) {
  for (const child of node.children) { out.push(child); descendants(child, out); }
  return out;
}

function el(tag, attributes, children = []) {
  const node = {
    tagName: String(tag).toUpperCase(),
    attributes: { ...attributes },
    children: [],
    parentNode: null,
    disabled: false,
    hidden: false,
    open: false,
    textContent: '',
    innerHTML: '',
    listeners: [],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const at = this.children.indexOf(child); if (at >= 0) this.children.splice(at, 1); child.parentNode = null; return child; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    matches(selector) { return matches(this, selector); },
    querySelectorAll(selector) { return descendants(this).filter((n) => matches(n, selector)); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    closest(selector) { let at = this; while (at) { if (matches(at, selector)) return at; at = at.parentNode; } return null; },
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    dispatch(type, event) { for (const listener of this.listeners) if (listener.type === type) listener.fn(event); },
    click(target) { this.dispatch('click', { target, preventDefault() {} }); },
    toggle(target) { this.dispatch('toggle', { target }); },
  };
  for (const child of children) node.appendChild(child);
  return node;
}

/**
 * The group card's DOM exactly as `_groupCardHtml` writes it: the shared head carries `other ×N`, the
 * bulk row reads `Approve all N` / `Deny all N`, the `<summary>` reads `Show N`, and every item row is
 * its own `[data-grant-card]` block with its own summary, Approve, Deny and status.
 */
function groupDom(ids, opts = {}) {
  const key = opts.key || 'k';
  // The real page's rows carry an EMPTY data-grant-lane for these `other` grants: the recorded outcome
  // line is "Approved — sent to the lane", which is `_decisionLine`'s own `_text(lane) || 'the lane'`
  // form (grant-card.js:633-635) for an empty lane. Keeping the lane empty here is what makes the double
  // reproduce that exact string instead of the module's other form ("Approved — sent to lane").
  const lane = opts.lane === undefined ? '' : opts.lane;
  const session = opts.session || EM;
  const kind = opts.kind || 'other';
  const details = el('details', { class: 'grant-group-list', 'data-grant-group-list': '' });
  details.open = true; // the walk opens the disclosure; the collapse must be observable as open -> closed
  const summary = el('summary', {});
  summary.textContent = 'Show ' + ids.length;
  details.appendChild(summary);
  for (const id of ids) {
    const row = el('div', {
      class: 'grant-group-item', 'data-grant-card': '', 'data-grant-id': id,
      'data-grant-session': session, 'data-grant-lane': lane, 'data-grant-action': kind,
      style: 'display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;padding:4px 0;',
    }, [
      el('span', { class: 'grant-group-item-summary', 'data-grant-summary': '', style: 'flex:1 1 auto;' }),
      el('button', { type: 'button', class: 'grant-card-btn', 'data-grant-decision': 'approve' }),
      el('button', { type: 'button', class: 'grant-card-btn', 'data-grant-decision': 'deny' }),
      el('span', { class: 'grant-card-status', 'data-grant-status': '', role: 'status', 'aria-live': 'polite' }),
    ]);
    details.appendChild(row);
  }
  const kindEl = el('span', { class: 'grant-card-kind', 'data-grant-kind': '', style: 'font-weight:600;' });
  kindEl.textContent = kind + ' ×' + ids.length;
  const head = el('div', { class: 'grant-card-head' }, [kindEl]);
  const groupStatus = el('div', { class: 'grant-card-status', 'data-grant-group-status': '', role: 'status', 'aria-live': 'polite' });
  const quote = el('blockquote', { class: 'grant-card-quote' });
  const meta = el('div', { class: 'grant-card-meta' });
  meta.textContent = 'expires in 1 h · Dec 3, 5:00 AM PT';
  const bulkApprove = el('button', { type: 'button', class: 'grant-card-btn', 'data-grant-bulk': 'approve' });
  bulkApprove.textContent = 'Approve all ' + ids.length;
  const bulkDeny = el('button', { type: 'button', class: 'grant-card-btn', 'data-grant-bulk': 'deny' });
  bulkDeny.textContent = 'Deny all ' + ids.length;
  const group = el('div', {
    class: 'grant-card grant-group', 'data-grant-group': key, 'data-grant-session': session,
    'data-grant-lane': lane, 'data-grant-action': kind,
  }, [head, quote, meta, groupStatus, el('div', { class: 'grant-card-actions' }, [bulkApprove, bulkDeny]), details]);
  return {
    group, details, head, kindEl, groupStatus, bulkApprove, bulkDeny, summary, quote, meta,
    rows: () => details.querySelectorAll('[data-grant-card]'),
  };
}

/** A single card's DOM, as `_singleCardHtml` writes it (its own actions row + its own status node). */
function singleDom(id, opts = {}) {
  const session = opts.session || EM;
  const actions = el('div', { class: 'grant-card-actions' }, [
    el('button', { type: 'button', class: 'grant-card-btn', 'data-grant-decision': 'approve' }),
    el('button', { type: 'button', class: 'grant-card-btn', 'data-grant-decision': 'deny' }),
  ]);
  const status = el('div', { class: 'grant-card-status', 'data-grant-status': '', role: 'status', 'aria-live': 'polite' });
  const card = el('div', {
    class: 'grant-card', 'data-grant-card': '', 'data-grant-id': id, 'data-grant-session': session,
    'data-grant-action': 'other', 'data-grant-lane': '',
  }, [actions, status]);
  return { card, actions, status, approve: actions.children[0], deny: actions.children[1] };
}

function flush(times = 16) {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  return chain;
}

function fakeResponse({ ok = true, status = 200, body = {} } = {}) {
  return { ok, status, json: async () => body };
}

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch #${calls.length}: ${url}`);
    if (next instanceof Error) throw next;
    return next;
  };
  impl.calls = calls;
  return impl;
}

const cardOk = (nonce) => fakeResponse({ body: { ok: true, nonce } });
const okBody = fakeResponse({ body: { ok: true, state: 'active' } });

/** Decision controls the owner could still tap. */
function liveDecisionControls(node) {
  return node.querySelectorAll('[data-grant-decision]:not([disabled])');
}

/** Every decision control at all — live or not, the reported defect is that they are still SHOWN. */
function anyDecisionControls(node) {
  return node.querySelectorAll('[data-grant-decision]');
}

// --- 1. a decided card shows its outcome and no live Approve/Deny ---------------------------------
//
// Reproduces on the real page (desktop and phone viewports, a dev CTM instance): every step
// records statusText "Approved — sent to the lane" with
// buttons ["approve [disabled]","deny [disabled]"] — the card is decided, yet the buttons are still on
// screen. Root cause: public/js/core/grant-card.js:667-668 (`_decide` disables them, never removes them)
// and the decided-state render at :684-686 which only sets the status line.

test('decided: an approved single card shows its outcome and offers no live Approve/Deny', async () => {
  const dom = singleDom('g1');
  const root = el('div', {});
  root.appendChild(dom.card);
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.approve);
  await flush();

  assert.equal(dom.status.textContent, 'Approved — sent to the lane', 'the outcome line is the card\'s');
  assert.equal(liveDecisionControls(dom.card).length, 0, 'a decided card offers no live Approve/Deny');
  assert.equal(anyDecisionControls(dom.card).length, 0, 'and no decision control is shown at all — the buttons are gone');
});

test('decided: a denied single card shows "Denied" and offers no live Approve/Deny', async () => {
  const dom = singleDom('g1');
  const root = el('div', {});
  root.appendChild(dom.card);
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.deny);
  await flush();

  assert.equal(dom.status.textContent, 'Denied');
  assert.equal(liveDecisionControls(dom.card).length, 0, 'a denied card offers no live Approve/Deny');
  assert.equal(anyDecisionControls(dom.card).length, 0, 'and no decision control is shown at all');
});

test('decided: a FAILED decision keeps its buttons live and shows the failure line (the fix must not eat this)', async () => {
  const dom = singleDom('g1');
  const root = el('div', {});
  root.appendChild(dom.card);
  const fetchImpl = fakeFetch([cardOk('n_g1'), fakeResponse({ ok: false, status: 403, body: { code: 'owner_auth_required' } })]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.approve);
  await flush();

  // The owner-gate refusal copy is grant-failure-text.js's ("Approve failed — Approve this on your phone…").
  assert.match(dom.status.textContent, /Could not|Owner|failed/, 'the failure is reported on the card');
  assert.equal(liveDecisionControls(dom.card).length, 2, 'the owner can tap again — the buttons come back');
});

// --- 2. the group counts count only undecided grants ----------------------------------------------
//
// Reproduces on the real page: with 10 seeded `other` grants the group head reads "other ×10" and the
// bulk row "Approve all 10 / Deny all 10 / Show 10"; after 5 (mid) and after all 10 (after) decisions
// the labels still read 10 — even though the cards show their outcomes (afterImmediate.bulkLabels =
// ["Approve all 10","Deny all 10"], summaryTexts = ["Show 10"],
// groupKindTexts = ["other ×10"]). Root cause: `_relabelGroup` (:728-736) runs only when a row is
// removed at GRANT_CARD_DISMISS_MS, and it rewrites only the bulk + summary text — the head count at
// :466 (`${esc(kind)} ×${count}`) is render-time only and is never touched.

test('group: the head count and the bulk labels drop as each decision lands (10-grant group)', async () => {
  const ids = otherGrants(10).map((g) => g.id);
  const dom = groupDom(ids);
  const root = el('div', {});
  root.appendChild(dom.group);
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.rows()[0].querySelector('[data-grant-decision="approve"]'));
  await flush();

  assert.equal(dom.rows()[0].querySelector('[data-grant-status]').textContent, 'Approved — sent to the lane');
  assert.equal(dom.bulkApprove.textContent, 'Approve all 9', 'the bulk count excludes the decided grant');
  assert.equal(dom.bulkDeny.textContent, 'Deny all 9');
  assert.equal(dom.summary.textContent, 'Show 9');
  assert.equal(dom.kindEl.textContent, 'other ×9', 'the head count excludes the decided grant too');
});

test('group: the head count tracks undecided grants after a decided row leaves the DOM', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el('div', {});
  root.appendChild(dom.group);
  const timers = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: (fn) => { timers.push(fn); } });

  root.click(dom.rows()[0].querySelector('[data-grant-decision="approve"]'));
  await flush();
  assert.equal(dom.rows().length, 3, 'the decided row lingers for its own outcome line');
  for (const fn of timers) fn();
  assert.equal(dom.rows().length, 2, 'then it leaves');

  assert.equal(dom.bulkApprove.textContent, 'Approve all 2');
  assert.equal(dom.summary.textContent, 'Show 2');
  assert.equal(dom.kindEl.textContent, 'other ×2', 'the head count is not a render-time value the row removal forgets');
});

test('group: with every grant decided the group collapses to one line — no bulk, summary labelled, expiry gone', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const container = el('div', { id: cardModule.GRANT_CARD_CONTAINER_ID });
  container.appendChild(dom.group);
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody, cardOk('n_g2'), okBody, cardOk('n_g3'), okBody]);
  cardModule.bindGrantCards(container, { fetchImpl, setTimeoutImpl: noDismissTimer });

  // Clicking three rows synchronously starts three concurrent decide flows, so the positional fetch stub
  // is consumed in interleaved order — drive each row to completion before the next click.
  for (const row of dom.rows()) {
    root_click(container, row.querySelector('[data-grant-decision="approve"]'));
    await flush();
  }

  assert.equal(dom.rows().length, 3, 'each decided row still shows its own outcome line');
  assert.equal(liveDecisionControls(dom.group).length, 0, 'nothing live is left to decide');
  // The fix removes the bulk controls at 0 (they are no longer in the DOM), so the stale node
  // reference is not what to read — the group's own descendants are.
  assert.equal(dom.group.querySelectorAll('[data-grant-bulk]').length, 0, 'nor a bulk action left to press');
  assert.equal(dom.kindEl.textContent, 'other — all 3 decided', 'the head names the action and the group total');
  assert.equal(dom.details.open, false, 'the group disclosure closes');
  assert.equal(dom.summary.textContent, 'Show 3 decided', 'the summary always carries a label — never empty (no lone "▼")');
  assert.equal(dom.group.querySelector('.grant-card-meta'), null, 'the group-level expiry line is gone');
  assert.equal(dom.group.querySelector('.grant-card-quote'), null, 'and the shared quote is gone with it');
});

// Item 1 (reviewer): the mid-run count is NOT stale — with a group of 5, decided ONE BY ONE through the
// real click path, N drops 4,3,2,1 as each decision lands, and the last one collapses the group. This
// is impossible to misread: the count and the decided rows move together at every step.
test('group: deciding one row at a time drops head/bulk/summary by one each time, then collapses (5 rows)', async () => {
  const ids = otherGrants(5).map((g) => g.id);
  const dom = groupDom(ids);
  const root = el('div', {});
  root.appendChild(dom.group);
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody, cardOk('n_g2'), okBody, cardOk('n_g3'), okBody, cardOk('n_g4'), okBody, cardOk('n_g5'), okBody,
  ]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  const pendingRow = () => dom.rows().find((row) => !row.getAttribute('data-grant-decided'));
  for (const n of [4, 3, 2, 1]) {
    root.click(pendingRow().querySelector('[data-grant-decision="approve"]'));
    await flush();
    assert.equal(dom.kindEl.textContent, 'other ×' + n, 'head reads other ×' + n + ' after ' + (5 - n) + ' decision(s)');
    assert.equal(dom.bulkApprove.textContent, 'Approve all ' + n, 'bulk Approve all ' + n);
    assert.equal(dom.bulkDeny.textContent, 'Deny all ' + n, 'bulk Deny all ' + n);
    assert.equal(dom.summary.textContent, 'Show ' + n, 'summary Show ' + n);
    assert.equal(dom.details.open, true, 'the group is still open while rows remain');
  }

  // The 5th decision is the last: the group collapses to one line.
  root.click(pendingRow().querySelector('[data-grant-decision="approve"]'));
  await flush();
  assert.equal(dom.rows().length, 5, 'every decided row is still shown (its own outcome line)');
  assert.equal(dom.kindEl.textContent, 'other — all 5 decided', 'the head names the group total');
  assert.equal(dom.group.querySelectorAll('[data-grant-bulk]').length, 0, 'no bulk action is left to press');
  assert.equal(dom.details.open, false, 'the disclosure closes');
  assert.equal(dom.summary.textContent, 'Show 5 decided', 'the summary label never goes empty');
  assert.equal(dom.group.querySelector('.grant-card-meta'), null, 'the group expiry line is gone');
  assert.equal(dom.group.querySelector('.grant-card-quote'), null, 'the shared quote is gone');
});

// The collapsed count is the GROUP's total, not the rows still in the DOM. Each
// decided row's own 1.5 s dismiss re-runs the collapse branch, so without a freeze the head ticked down
// 9, 8, … as the rows left (a live probe showed "all 2 decided" then "all 1 decided").
test('group: the collapsed "all N decided" is frozen — a row leaving does not tick the total down', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el('div', {});
  root.appendChild(dom.group);
  const timers = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody, cardOk('n_g2'), okBody, cardOk('n_g3'), okBody]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: (fn) => { timers.push(fn); } });

  for (const row of dom.rows()) {
    root.click(row.querySelector('[data-grant-decision="approve"]'));
    await flush();
  }
  assert.equal(dom.kindEl.textContent, 'other — all 3 decided', 'the head names the group total');
  assert.equal(timers.length, 3, 'each decided row scheduled its own dismissal');

  // Fire each row's own dismiss one at a time: the total stays 3 all the way to the last row, then the
  // group card itself leaves.
  for (let i = 0; i < timers.length - 1; i += 1) {
    timers[i]();
    assert.equal(dom.kindEl.textContent, 'other — all 3 decided', 'the total does not tick down as row ' + (i + 1) + ' leaves');
    assert.equal(dom.summary.textContent, 'Show 3 decided', 'nor does the summary label');
  }
  timers[timers.length - 1]();
  assert.equal(dom.rows().length, 0, 'every decided row has left the DOM');
  assert.equal(dom.group.parentNode, null, 'and the emptied group card leaves too');
});

test('group: a bulk decision that fails on one row keeps counting only the rows that are left', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el('div', {});
  root.appendChild(dom.group);
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody,
    cardOk('n_g2'), fakeResponse({ ok: false, status: 403, body: { code: 'owner_auth_required' } }),
    cardOk('n_g3'), okBody,
  ]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.bulkApprove);
  await flush();

  assert.equal(dom.rows().length, 1, 'only the failed row is left');
  assert.equal(dom.bulkApprove.textContent, 'Approve remaining 1');
  assert.equal(dom.bulkDeny.textContent, 'Deny remaining 1');
});

// --- 3. the phone card markup: one card is one block unit -----------------------------------------
//
// Reproduces on the real phone page at 390x844: every
// group item row is a wrapping flex line (inline `display:flex;gap:8px;align-items:baseline;
// flex-wrap:wrap;padding:4px 0;` — grant-card.js:457), so while a pending row is 52 px tall a DECIDED
// row is 79 px: the 229 px outcome span cannot fit beside the two buttons and the flex algorithm breaks
// it onto a second line (status y=62..81 inside a row box y=6..85, buttons y=10..54). The next row's
// box starts 4 px later with no border (rows report border-bottom 0), so the outcome line reads as the
// next card's subtitle. No phone CSS counters this: public/m/app.css has no `.grant-group-item` /
// `.grant-card-status` / `.program-grant-cards` rule (only `.grant-card-recent*` at :10299-10303), and
// the phone container's only style is the inline `flex:0 0 auto;max-height:45%;overflow:auto;`
// (public/m/index.html:200). The fix belongs at the row that lets the outcome break: one block per
// card, with the outcome on its own full-width line inside that card and a separator between cards.

/** Split the group HTML into the opening tag + body of each item row, in order. */
function groupItemRows(html) {
  const parts = html.split('<div class="grant-group-item"');
  return parts.slice(1).map((part) => '<div class="grant-group-item"' + part);
}

test('phone markup: a group row is one block unit — its actions never wrap and its outcome is a block in its own card', () => {
  const html = cardModule.renderGrantCards(otherGrants(3), { sessionId: EM, nowMs: NOW });
  const rows = groupItemRows(html);
  assert.equal(rows.length, 3, 'three grants, three rows — each row is one card');

  for (const rowHtml of rows) {
    const openTag = rowHtml.slice(0, rowHtml.indexOf('>') + 1);
    assert.match(openTag, /class="grant-group-item"/, 'the row keeps its own class identity');
    assert.doesNotMatch(openTag, /flex-wrap:\s*wrap/, 'the row must not be a wrapping flex line: the outcome can never share a line with the next card');
    assert.match(rowHtml, /class="grant-group-item-summary"[^>]*data-grant-summary/, 'the row owns its summary');
    assert.match(rowHtml, /data-grant-decision="approve"/, 'the row owns its Approve');
    assert.match(rowHtml, /data-grant-decision="deny"/, 'the row owns its Deny');
    // The outcome cannot share a line with anything else in the row (it is a block, or it takes the
    // whole line), and it is the row's LAST element, so it always reads under its own title.
    const statusTag = (rowHtml.match(/<span class="grant-card-status"[^>]*>/) || [])[0];
    assert.ok(statusTag, 'the row owns its status node');
    assert.match(statusTag, /flex-basis:\s*100%|display:\s*block/, 'the outcome is a full-line block inside its own card');
    const lastClose = rowHtml.lastIndexOf('</span>');
    assert.ok(rowHtml.indexOf('data-grant-status') < lastClose, 'the outcome is the row\'s last element');
  }
});

test('phone markup: consecutive rows are separated so a decided outcome cannot read as the next card', () => {
  const html = cardModule.renderGrantCards(otherGrants(3), { sessionId: EM, nowMs: NOW });
  const rows = groupItemRows(html);
  rows.forEach((rowHtml, index) => {
    const openTag = rowHtml.slice(0, rowHtml.indexOf('>') + 1);
    const separator = /border-(top|bottom):|class="[^"]*\b(grant-group-item--separated|grant-card--separated)\b/;
    if (index === 0) {
      assert.doesNotMatch(openTag, separator, 'the FIRST row carries no separator (nothing above it to separate from)');
    } else {
      assert.match(openTag, separator, 'every row after the first carries its own separator');
    }
  });
});

/** Click a node through a bound root, the way the delegated handler sees it. */
function root_click(root, node) {
  root.click(node);
}

// --- 4. the buttons carry the app's existing primary/secondary classes ----------------------------
//
// Approve (and "Approve all") = CTM's existing
// primary button style, Deny (and "Deny all") = secondary. One renderer serves both pages, so each
// button carries BOTH pages' existing classes: the desktop's `.btn` / `.btn.primary`
// (public/css/app.css:1508-1536) and the phone's `.primary-btn` / `.secondary-btn`
// (public/m/app.css:1046-1107). No new colours; `grant-card-btn` stays as the hook.

test('classes: Approve/Approve-all carry the primary classes, Deny/Deny-all the secondary', () => {
  const single = cardModule.renderGrantCards(otherGrants(1), { sessionId: EM, nowMs: NOW });
  assert.match(single, /class="grant-card-btn btn primary primary-btn" data-grant-decision="approve">Approve</);
  assert.match(single, /class="grant-card-btn btn secondary-btn" data-grant-decision="deny">Deny</);

  const group = cardModule.renderGrantCards(otherGrants(3), { sessionId: EM, nowMs: NOW });
  assert.match(group, /class="grant-card-btn btn primary primary-btn" data-grant-bulk="approve">Approve all 3</);
  assert.match(group, /class="grant-card-btn btn secondary-btn" data-grant-bulk="deny">Deny all 3</);
  assert.equal((group.match(/class="grant-card-btn btn primary primary-btn" data-grant-decision="approve"/g) || []).length, 3,
    'every item row\'s own Approve carries the primary classes');
  assert.equal((group.match(/class="grant-card-btn btn secondary-btn" data-grant-decision="deny"/g) || []).length, 3,
    'and every item row\'s Deny the secondary');
  // `grant-card-btn` stays the hook on every button (the phone CSS and any future rule key on it).
  assert.equal((group.match(/class="grant-card-btn /g) || []).length, 8, 'hook kept on 2 bulk + 3 Approve + 3 Deny');
});

// --- hub-ask rows: the same decided-state shape, in grant-card-hub-asks.js ------------------------
//
// The second home. `_decideHubAsk` disables both `[data-hub-ask-decision]` buttons, decides, then —
// on success (200 or 202) and on the settled 409 — shows the outcome and leaves the row for its own
// dismiss; a real failure keeps the buttons live. This module is loaded beside grant-card.js (its
// helpers resolve through `_ghaDep`), so require it directly and drive its exported decider.

const hubModule = require('../public/js/core/grant-card-hub-asks.js');

/** A hub-ask row as `_hubAskCardHtml` writes it, but with the double's real `remove()`. */
function hubRowDom() {
  const status = el('div', { class: 'grant-card-status', 'data-grant-status': '', role: 'status', 'aria-live': 'polite' });
  const allow = el('button', { type: 'button', class: 'grant-card-btn', 'data-hub-ask-decision': 'allow' });
  const deny = el('button', { type: 'button', class: 'grant-card-btn', 'data-hub-ask-decision': 'deny' });
  const row = el('div', {
    class: 'grant-card grant-hub-ask', 'data-grant-card': '', 'data-hub-ask': '', 'data-hub-ask-id': 'access:pend_1',
    'data-hub-ask-machine': 'example-box-1', 'data-hub-ask-name': 'example-box-1', 'data-hub-ask-session': EM,
  }, [allow, deny, status]);
  return { row, allow, deny, status };
}

test('hub-ask: a successful decision removes the row\'s decision buttons and shows the outcome', async () => {
  const dom = hubRowDom();
  const fetchImpl = fakeFetch([fakeResponse({ status: 200, body: { ok: true } })]);
  await hubModule._decideHubAsk(dom.row, 'allow', fetchImpl, { setTimeoutImpl: noDismissTimer });

  assert.equal(dom.row.querySelectorAll('[data-hub-ask-decision]').length, 0, 'no decision control is left on a decided row');
  assert.equal(dom.status.textContent, 'Allowed — sent to example-box-1');
});

test('hub-ask: a failed decision keeps its two buttons live', async () => {
  const dom = hubRowDom();
  const fetchImpl = fakeFetch([fakeResponse({ ok: false, status: 503, body: { error: 'machine_unreachable' } })]);
  await hubModule._decideHubAsk(dom.row, 'allow', fetchImpl, { setTimeoutImpl: noDismissTimer });

  const buttons = dom.row.querySelectorAll('[data-hub-ask-decision]');
  assert.equal(buttons.length, 2, 'the row keeps both buttons — the owner can tap again');
  assert.deepEqual(buttons.map((button) => button.disabled), [false, false], 'and they are usable again');
  assert.equal(dom.status.textContent, 'machine_unreachable');
});
