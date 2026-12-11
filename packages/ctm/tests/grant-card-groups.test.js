'use strict';

// @test-inputs: ../public/js/core/grant-card.js ../public/m/private-queue-actions.js

// pending program
// grants that share the key render as ONE group card with "Approve all N" / "Deny all N" and a
// `<details>` list whose rows keep their own Approve/Deny; a bulk click runs the existing per-grant
// flow for each id, one at a time, and reports a partial result honestly.
//
// Tier: unit. No port, no process, no browser — the DOM is a small hand-written double (the same
// style as tests/grant-card.test.js:145-330) and the network is a stub fetch. The existing
// tests/grant-card.test.js must stay green UNCHANGED: that is the meta-test for it.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
// public/js/core/grant-card.js is a browser-classic V3 served program (docs/contributing/split-files.md):
// the served URL is the only executable form, so a node consumer runs the CAPTURED program in a vm realm
// whose `module` object receives the file's own `module.exports` and whose `require` resolves its sibling
// scripts (grant-failure-text.js, grant-card-hub-asks.js). The old `require('../public/js/core/grant-card')`
// now reads the 2-line split descriptor and yields {}.
const CARD_FILE = path.join(__dirname, '..', 'public', 'js', 'core', 'grant-card.js');
let cardModule;
test.before(async () => {
  const program = await captureFrontendProgram('js/core/grant-card.js');
  const context = { module: { exports: {} }, console };
  context.require = Module.createRequire(CARD_FILE);
  runFrontendProgram(program, context);
  cardModule = context.module.exports;
});

// The served program runs in a vm realm, so a value it returns carries that realm's Array/Object
// prototypes; deepStrictEqual would then reject two structurally identical values. `realmCopy` copies
// the value into this realm (values only, no realm identity) before comparing.
const realmCopy = (value) => structuredClone(value);

// A decided card schedules its own removal after GRANT_CARD_DISMISS_MS (1.5 s). A test that does not
// assert on that removal passes this no-op seam so no real ref'd timer outlives the test: such timers
// otherwise keep a whole unit bundle alive past its 1 s leaked-handle backstop
// (TEST_BUNDLE_CLEANUP_FAILED active={"PipeWrap":2,"Timeout":4}) and fail the whole bundle.
const noDismissTimer = () => {};

const EM = 'sess-em';
const TL = 'sess-tl';
const REMOTE = 'git@github.com:owner/repo.git';
const QUOTE = 'yes prune the stale branches';
// The pinned clock: 2026-11-19T02:00:00.000Z, so +23 min / +125 min expiry cases are exact.
const NOW = Date.parse('2026-11-19T02:00:00.000Z');
const EXPIRES_23MIN = '2026-11-19T02:23:00.000Z';
const EXPIRES_125MIN = '2026-11-19T04:05:00.000Z';

/** N git_push grants that share action, grantee, quote and remote — the batch. */
function gitGrants(count, overrides = {}) {
  return Array.from({ length: count }, (_unused, index) => {
    const n = index + 1;
    return {
      id: 'g_' + n,
      action: 'git_push',
      grantee_session_id: TL,
      lane_slug: 'lane',
      quote: QUOTE,
      target: { remote_url: REMOTE, ref: 'refs/stranded/example/' + n, sha: String(n).repeat(40) },
      created_at: '2026-11-19T01:59:00.000Z',
      expires_at: EXPIRES_23MIN,
      ...overrides,
    };
  });
}

// the group key -------------------------------------------------------------------------

test('six git_push grants that share action, grantee, quote and remote are one group of six', () => {
  const six = gitGrants(6);
  const groups = cardModule.groupGrants(six);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].grants.length, 6);
  assert.deepEqual(realmCopy(groups[0].grants.map((g) => g.id)), six.map((g) => g.id), 'items keep server order');
  assert.equal(groups[0].key, cardModule.grantGroupKey(six[0]));
});

test('a different quote, grantee or remote_url splits off a new group — and order is preserved', () => {
  const six = gitGrants(6);
  const seventh = gitGrants(1)[0];

  const byQuote = cardModule.groupGrants([...six, { ...seventh, id: 'g_q', quote: 'a different go' }]);
  assert.equal(byQuote.length, 2, 'a different quote is a different owner instruction');
  assert.deepEqual(realmCopy(byQuote.map((g) => g.grants.length)), [6, 1]);

  const byGrantee = cardModule.groupGrants([...six, { ...seventh, id: 'g_g', grantee_session_id: 'sess-other' }]);
  assert.equal(byGrantee.length, 2, 'never bulk across two lanes');

  const byRemote = cardModule.groupGrants([...six, {
    ...seventh, id: 'g_r', target: { ...seventh.target, remote_url: 'git@github.com:owner/other.git' },
  }]);
  assert.equal(byRemote.length, 2, 'never bulk across two remotes');

  // Groups keep the order of their FIRST member, and items keep their own order inside a group.
  const mixed = [
    { ...seventh, id: 'g_2', quote: 'b' },
    { ...seventh, id: 'g_1' },
    { ...seventh, id: 'g_3', quote: 'b' },
  ];
  assert.deepEqual(
    realmCopy(cardModule.groupGrants(mixed).map((group) => group.grants.map((g) => g.id))),
    [['g_2', 'g_3'], ['g_1']],
  );
});

test('the owner is grantee_session_id, falling back to lane_slug; scope is per action', () => {
  const base = gitGrants(1)[0];
  // No grantee session: the lane is the owner identity.
  assert.equal(
    cardModule.grantGroupKey({ ...base, grantee_session_id: null }),
    cardModule.grantGroupKey({ ...base, grantee_session_id: undefined, lane_slug: 'lane' }),
  );
  // npm_publish scopes on the package, restart_primary on the machine, anything else on ''.
  assert.equal(
    cardModule.grantGroupKey({ action: 'npm_publish', quote: 'q', target: { package: 'p', version: '1' } }),
    cardModule.grantGroupKey({ action: 'npm_publish', quote: 'q', target: { package: 'p', version: '2' } }),
    'a version bump never splits a package group',
  );
  assert.notEqual(
    cardModule.grantGroupKey({ action: 'npm_publish', quote: 'q', target: { package: 'p' } }),
    cardModule.grantGroupKey({ action: 'npm_publish', quote: 'q', target: { package: 'other' } }),
  );
  assert.equal(
    cardModule.grantGroupKey({ action: 'restart_primary', quote: 'q', target: { machine: 'box-a', service: 'ctm' } }),
    cardModule.grantGroupKey({ action: 'restart_primary', quote: 'q', target: { machine: 'box-a', service: 'other' } }),
  );
  assert.equal(cardModule.groupGrants(null).length, 0, 'a non-list is no groups');
});

// a group of one is byte-for-byte the single card ---------------------------------------

// Captured from the code with the pinning clock below (owner-auth-banner follow-up: the
// meta line is now the relative window PLUS the absolute Pacific instant, never the raw UTC ISO):
//   cardModule.renderGrantCards([{ id: 'g_1', action: 'git_push',
//     target: { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) },
//     quote: 'push it', expires_at: '2026-11-19T02:00:00.000Z', lane_slug: 'lane' }],
//     { sessionId: 'sess-em', nowMs: Date.parse('2026-11-19T01:40:00.000Z') })
// The literal below is that output, character for character.
const SINGLE_CARD_HTML = '<div class="grant-card" data-grant-card data-grant-id="g_1" data-grant-session="sess-em" data-grant-action="git_push" data-grant-lane="lane" style="border:1px solid var(--border, #3a3f4b);border-radius:6px;padding:8px 10px;margin:6px 8px;background:var(--bg-elevated, #22252c);">'
  + '<div class="grant-card-head" style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;">'
  + '<span class="grant-card-kind" data-grant-kind style="font-weight:600;">git_push</span>'
  + '<span class="grant-card-target" data-grant-summary>git@github.com:owner/repo.git aaaaaaaaaaaa → refs/heads/main</span>'
  + '<span class="grant-card-lane" style="opacity:.75;">lane lane</span>'
  + '</div>'
  + '<blockquote class="grant-card-quote" style="margin:6px 0;padding-left:8px;border-left:2px solid var(--border, #3a3f4b);">push it</blockquote>'
  + '<div class="grant-card-meta" style="opacity:.75;font-size:12px;" title="2026-11-19T02:00:00.000Z">expires in 20 min · Nov 18, 6:00 PM PT</div>'
  + '<div class="grant-card-actions" style="display:flex;gap:8px;margin-top:6px;">'
  + '<button type="button" class="grant-card-btn btn primary primary-btn" data-grant-decision="approve">Approve</button>'
  + '<button type="button" class="grant-card-btn btn secondary-btn" data-grant-decision="deny">Deny</button>'
  + '</div>'
  + '<div class="grant-card-status" data-grant-status role="status" aria-live="polite"></div>'
  + '</div>';

test('a single grant renders byte-for-byte the pinned golden card, and a group of one is not a group', () => {
  const g = {
    id: 'g_1',
    action: 'git_push',
    target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    quote: 'push it',
    expires_at: '2026-11-19T02:00:00.000Z',
    lane_slug: 'lane',
  };
  assert.equal(cardModule.renderGrantCards([g], { sessionId: 'sess-em', nowMs: Date.parse('2026-11-19T01:40:00.000Z') }), SINGLE_CARD_HTML);
  // A group of one is not a group: no group wrapper.
  assert.doesNotMatch(SINGLE_CARD_HTML, /data-grant-group/);
  assert.match(SINGLE_CARD_HTML, /expires in 20 min · Nov 18, 6:00 PM PT/, 'the visible line is relative plus Pacific');
  assert.match(SINGLE_CARD_HTML, /title="2026-11-19T02:00:00\.000Z"/, 'the raw ISO is kept in the title');
  assert.doesNotMatch(SINGLE_CARD_HTML, />[^<]*\d{4}-\d{2}-\d{2}T[^<]*</, 'no raw ISO in the visible text');
  // Two DIFFERENT actions stay two single cards, in order.
  const two = cardModule.renderGrantCards([
    g,
    { id: 'g_2', action: 'other', target: { description: 'delete the old bucket' }, quote: 'ok' },
  ], {});
  assert.equal((two.match(/class="grant-card" data-grant-card/g) || []).length, 2);
});

// the group card -----------------------------------------------------------------------

test('a group of six is ONE group card with six item rows, one quote, and counted buttons', () => {
  const six = gitGrants(6);
  const html = cardModule.renderGrantCards(six, { sessionId: EM, nowMs: NOW, openGroups: new Set() });

  assert.equal((html.match(/ data-grant-group="/g) || []).length, 1, 'exactly one group card');
  assert.equal((html.match(/class="grant-group-item" data-grant-card/g) || []).length, 6, 'six item rows, each its own card');
  assert.equal((html.match(/>yes prune the stale branches</g) || []).length, 1, 'the owner quote renders ONCE');
  assert.match(html, /Approve all 6/);
  assert.match(html, /Deny all 6/);
  assert.match(html, /git_push ×6/, 'the head names the action and the count');
  assert.equal((html.match(/<summary>Show 6<\/summary>/g) || []).length, 1, 'the disclosure says how many');
  assert.equal((html.match(/data-grant-decision="approve"/g) || []).length, 6, 'each row keeps its own Approve');
  assert.equal((html.match(/data-grant-decision="deny"/g) || []).length, 6);
  assert.equal((html.match(/data-grant-group-status/g) || []).length, 1, 'the group has its own status node');
  assert.equal((html.match(/role="status" aria-live="polite"/g) || []).length, 7, 'group status plus six row statuses');
  assert.match(html, /expires in 23 min/, 'the earliest expiry is written as text');
  assert.match(html, /title="2026-11-19T02:23:00\.000Z"/, 'with the ISO time as the title');
  // The shared scope is in the head once; each row shows only what differs.
  assert.match(html, /data-grant-summary>git@github\.com:owner\/repo\.git</);
  assert.match(html, /data-grant-summary style="flex:1 1 auto;">111111111111 → refs\/stranded\/example\/1</);
  // Things that must NOT appear in a group card.
  assert.doesNotMatch(html, /class="grant-card" data-grant-card/, 'no single-card wrapper');
});

test('the disclosure is closed unless the key is in openGroups', () => {
  const six = gitGrants(6);
  const key = cardModule.grantGroupKey(six[0]);
  const closed = cardModule.renderGrantCards(six, { sessionId: EM });
  assert.doesNotMatch(closed, /data-grant-group-list open/);
  const open = cardModule.renderGrantCards(six, { sessionId: EM, openGroups: new Set([key]) });
  assert.match(open, /<details class="grant-group-list" data-grant-group-list open>/);
  // A DIFFERENT key in the set does not open it.
  const other = cardModule.renderGrantCards(six, { sessionId: EM, openGroups: new Set(['nope']) });
  assert.doesNotMatch(other, /data-grant-group-list open/);
  // The group card carries the EM session, so an item row's own click names it.
  assert.match(closed, /data-grant-group="[^"]*" data-grant-session="sess-em"/);
});

// grantExpiryText ----------------------------------------------------------------------

test('grantExpiryText reads minutes/hours plus the absolute Pacific instant, "expired", and "" for garbage', () => {
  // NOW is 2026-11-19T02:00:00Z = Nov 18, 6:00 PM PST.
  assert.deepEqual(realmCopy(cardModule.grantExpiryText(EXPIRES_23MIN, NOW)), { text: 'expires in 23 min · Nov 18, 6:23 PM PT', title: EXPIRES_23MIN });
  assert.equal(cardModule.grantExpiryText(EXPIRES_125MIN, NOW).text, 'expires in 2 h · Nov 18, 8:05 PM PT');
  assert.equal(cardModule.grantExpiryText(EXPIRES_125MIN, NOW).title, EXPIRES_125MIN);
  // The leading verb is caller-supplied (the single card says "first window ends" for a renewable row).
  assert.equal(cardModule.grantExpiryText(EXPIRES_23MIN, NOW, { verb: 'first window ends' }).text, 'first window ends in 23 min · Nov 18, 6:23 PM PT');
  assert.deepEqual(realmCopy(cardModule.grantExpiryText('2026-11-19T01:00:00.000Z', NOW)), { text: 'expired', title: '2026-11-19T01:00:00.000Z' });
  assert.deepEqual(realmCopy(cardModule.grantExpiryText('not-a-date', NOW)), { text: '', title: '' });
  assert.deepEqual(realmCopy(cardModule.grantExpiryText('', NOW)), { text: '', title: '' });
  assert.deepEqual(realmCopy(cardModule.grantExpiryText(null, NOW)), { text: '', title: '' });
  // Exactly at the boundary is already expired, not "in 0 min".
  assert.equal(cardModule.grantExpiryText(new Date(NOW).toISOString(), NOW).text, 'expired');
  // A group whose expiry is unreadable simply drops the meta line.
  const six = gitGrants(6, { expires_at: 'nope' });
  assert.doesNotMatch(cardModule.renderGrantCards(six, { sessionId: EM }), /grant-card-meta/);
});

test('the single card shows "expires in … · <Pacific>" in December (PST) and July (PDT), with no raw ISO in the visible text', () => {
  // December is PST (UTC-8): 15:10Z -> Dec 4, 7:10 AM PT.
  const pst = cardModule.renderGrantCards([{
    id: 'g_pst', action: 'git_push', target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    quote: 'q', expires_at: '2026-12-04T15:10:00.446Z', lane_slug: 'lane',
  }], { sessionId: EM, nowMs: Date.parse('2026-12-04T14:00:00.000Z') });
  assert.match(pst, /class="grant-card-meta"[^>]*>expires in 1 h · Dec 4, 7:10 AM PT</, 'December renders PST as "PT"');
  assert.match(pst, /title="2026-12-04T15:10:00\.446Z"/, 'the raw ISO stays in the title');
  // July is PDT (UTC-7): 20:10Z -> Jul 15, 1:10 PM PT.
  const pdt = cardModule.renderGrantCards([{
    id: 'g_pdt', action: 'git_push', target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    quote: 'q', expires_at: '2026-07-15T20:10:00.000Z', lane_slug: 'lane',
  }], { sessionId: EM, nowMs: Date.parse('2026-07-15T19:00:00.000Z') });
  assert.match(pdt, />expires in 1 h · Jul 15, 1:10 PM PT</, 'July renders PDT as "PT"');
  // No `\d{4}-\d{2}-\d{2}T` ISO string in the VISIBLE text (the title attribute is not visible text).
  for (const html of [pst, pdt]) {
    const visible = html.replace(/ title="[^"]*"/g, '');
    assert.doesNotMatch(visible, /\d{4}-\d{2}-\d{2}T/, 'no raw ISO timestamp is shown to the owner');
  }
  // A renewable row says "first window ends", never "expires".
  const renew = cardModule.renderGrantCards([{
    id: 'g_r', action: 'git_push', target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    quote: 'q', expires_at: '2026-12-04T15:10:00.446Z', lane_slug: 'lane', renews_on_use: true,
  }], { sessionId: EM, nowMs: Date.parse('2026-12-04T14:00:00.000Z') });
  assert.match(renew, />first window ends in 1 h · Dec 4, 7:10 AM PT</);
  // A stamp the formatter cannot read keeps the raw string (data is never hidden).
  const garbage = cardModule.renderGrantCards([{
    id: 'g_bad', action: 'other', target: { description: 'x' }, quote: 'q', expires_at: 'not-a-date',
  }], {});
  assert.match(garbage, />expires not-a-date</, 'an unparseable stamp is shown as-is');
});

// escaping ------------------------------------------------------------------------------

test('every interpolated value is escaped, including the group key and the quote', () => {
  const hostile = {
    id: 'g_1"><img onerror>',
    action: 'git_push',
    grantee_session_id: '"<b>',
    lane_slug: '"><script>',
    quote: '<img onerror>',
    target: { remote_url: '"><img onerror>', ref: '<i>', sha: 'a'.repeat(40) },
    expires_at: EXPIRES_23MIN,
  };
  const html = cardModule.renderGrantCards([{ ...hostile }, { ...hostile, id: 'g_2' }], { sessionId: '<em>' });
  assert.doesNotMatch(html, /<img onerror>/, 'the quote is never raw markup');
  assert.doesNotMatch(html, /<script>/, 'nor the lane');
  assert.match(html, /&lt;img onerror&gt;/);
  assert.match(html, /data-grant-session="&lt;em&gt;"/);
  // The single-card path escapes too (unchanged behaviour).
  assert.match(cardModule.renderGrantCards([hostile], {}), /&lt;img onerror&gt;/);
});

// --- the DOM double -------------------------------------------------------------------------------

// A tiny element tree with just enough of the DOM the module touches: attribute presence and
// `[name="value"]` and class selectors, closest(), removal, listener dispatch, and the `open` state a
// `<details>` exposes.
function matches(node, selector) {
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

/** A group card's DOM: 1..N item rows, its own status, its two bulk buttons, and the disclosure. */
function groupDom(ids, { key = 'k', lane = 'lane', session = EM } = {}) {
  const details = el('details', { class: 'grant-group-list', 'data-grant-group-list': '' });
  details.appendChild(el('summary', {}));
  for (const id of ids) {
    const row = el('div', {
      class: 'grant-group-item', 'data-grant-card': '', 'data-grant-id': id, 'data-grant-session': session, 'data-grant-lane': lane,
    }, [
      el('button', { 'data-grant-decision': 'approve' }),
      el('button', { 'data-grant-decision': 'deny' }),
      el('span', { 'data-grant-status': '', role: 'status', 'aria-live': 'polite' }),
    ]);
    details.appendChild(row);
  }
  const groupStatus = el('div', { 'data-grant-group-status': '', role: 'status', 'aria-live': 'polite' });
  const bulkApprove = el('button', { 'data-grant-bulk': 'approve' });
  bulkApprove.textContent = 'Approve all ' + ids.length;
  const bulkDeny = el('button', { 'data-grant-bulk': 'deny' });
  bulkDeny.textContent = 'Deny all ' + ids.length;
  const group = el('div', {
    class: 'grant-card grant-group', 'data-grant-group': key, 'data-grant-lane': lane, 'data-grant-session': session,
  }, [groupStatus, bulkApprove, bulkDeny, details]);
  return {
    group, details, groupStatus, bulkApprove, bulkDeny,
    rows: () => details.querySelectorAll('[data-grant-card]'),
  };
}

/** The item row for one grant id, or undefined once it has left the DOM. */
function rowFor(dom, id) {
  return dom.rows().find((row) => row.getAttribute('data-grant-id') === id);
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

function cardOk(nonce) {
  return fakeResponse({ body: { ok: true, nonce } });
}

const okBody = fakeResponse({ body: { ok: true, state: 'active' } });

/** The 403 a card read returned when the server still asked for a step-up — now just a plain refusal. */
function stepUpRefusal() {
  return fakeResponse({ ok: false, status: 403, body: { ok: false, error: 'step_up_required' } });
}

// the bulk order ------------------------------------------------------------------------

test('Approve all issues card/approve per id, in order, each POST carrying its own nonce', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el("div", {});
  root.appendChild(dom.group);
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody,
    cardOk('n_g2'), okBody,
    cardOk('n_g3'), okBody,
  ]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.bulkApprove);
  await flush();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    `/api/programs/grants/g1/card?session=${EM}`,
    `/api/programs/grants/g1/approve?session=${EM}`,
    `/api/programs/grants/g2/card?session=${EM}`,
    `/api/programs/grants/g2/approve?session=${EM}`,
    `/api/programs/grants/g3/card?session=${EM}`,
    `/api/programs/grants/g3/approve?session=${EM}`,
  ], 'sequential, one grant at a time — never two at once');
  for (const [index, nonce] of [['1', 'n_g1'], ['3', 'n_g2'], ['5', 'n_g3']]) {
    assert.equal(fetchImpl.calls[Number(index)].options.method, 'POST');
    assert.deepEqual(JSON.parse(fetchImpl.calls[Number(index)].options.body), { nonce });
  }
  assert.equal(dom.rows().length, 0, 'every decided row left through _dismissCard');
});

// partial failure -----------------------------------------------------------------------

test('a 403 on g2 leaves g1/g3 approved, g2 failing, and the group honest', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el("div", {});
  root.appendChild(dom.group);
  const decided = [];
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody,
    cardOk('n_g2'), fakeResponse({ ok: false, status: 403, body: { code: 'owner_auth_required' } }),
    cardOk('n_g3'), okBody,
  ]);
  cardModule.bindGrantCards(root, { fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: noDismissTimer });

  root.click(dom.bulkApprove);
  await flush();

  assert.deepEqual(decided, ['g1', 'g3'], 'onDecided fires for the successes only');
  assert.equal(dom.rows().length, 1, 'only the failed row is left');
  assert.equal(dom.rows()[0].getAttribute('data-grant-id'), 'g2');
  assert.equal(
    dom.rows()[0].querySelector('[data-grant-status]').textContent,
    cardModule.grantFailureText('approve', { status: 403, body: { code: 'owner_auth_required' } }),
    'the failed row keeps its own failure line',
  );
  assert.equal(dom.rows()[0].querySelector('[data-grant-status]').attributes['data-error'], '1');
  assert.equal(dom.groupStatus.textContent, 'Approved 2 of 3 — 1 failed');
  assert.equal(dom.bulkApprove.textContent, 'Approve remaining 1');
  assert.equal(dom.bulkDeny.textContent, 'Deny remaining 1');
  assert.equal(dom.bulkApprove.disabled, false, 'the bulk buttons work again');
  assert.equal(dom.bulkDeny.disabled, false);
  assert.equal(dom.details.open, true, 'the disclosure opens so the failed row is visible');
  // The failed row keeps its own buttons too.
  const rowButtons = dom.rows()[0].querySelectorAll('[data-grant-decision]');
  assert.deepEqual(rowButtons.map((b) => b.disabled), [false, false]);
});

test('a re-clicked bulk button retries only the rows left', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el("div", {});
  root.appendChild(dom.group);
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody,
    cardOk('n_g2'), fakeResponse({ ok: false, status: 409, body: { error: 'grant_not_pending' } }),
    cardOk('n_g3'), okBody,
    // the retry — only g2 is left:
    cardOk('n_g2b'), okBody,
  ]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.bulkApprove);
  await flush();
  assert.equal(dom.bulkApprove.textContent, 'Approve remaining 1');
  assert.equal(dom.rows().length, 1);
  assert.equal(fetchImpl.calls.length, 6);

  root.click(dom.bulkApprove);
  await flush();
  assert.deepEqual(fetchImpl.calls.slice(6).map((call) => call.url), [
    `/api/programs/grants/g2/card?session=${EM}`,
    `/api/programs/grants/g2/approve?session=${EM}`,
  ], 'the retry touches only the row that is left');
  assert.equal(dom.groupStatus.textContent, 'Approved 1 — sent to lane');
  assert.equal(dom.rows().length, 0);
});

// a thrown network error stops the loop -------------------------------------------------

test('a thrown fetch on g2 stops the loop and reports {ok:1, failed:1, notTried:1}', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el("div", {});
  root.appendChild(dom.group);
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody,
    new Error('ECONNREFUSED'),
  ]);
  cardModule.bindGrantCards(root, { fetchImpl, setTimeoutImpl: noDismissTimer });

  root.click(dom.bulkApprove);
  await flush();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    `/api/programs/grants/g1/card?session=${EM}`,
    `/api/programs/grants/g1/approve?session=${EM}`,
    `/api/programs/grants/g2/card?session=${EM}`,
  ], 'g3 is never requested once the network throws');
  const failedRow = rowFor(dom, 'g2');
  assert.match(failedRow.querySelector('[data-grant-status]').textContent, /Could not reach CTM: ECONNREFUSED/);
  assert.equal(dom.groupStatus.textContent, 'Approved 1 of 3 — 1 failed, 1 not tried');
  assert.equal(dom.bulkApprove.textContent, 'Approve remaining 2');
  assert.deepEqual(dom.rows().map((row) => row.getAttribute('data-grant-id')), ['g2', 'g3'], 'g1 left; g2 and the untried g3 stay');

  // The unit-level contract, called directly.
  const direct = groupDom(['a', 'b', 'c']);
  const directFetch = fakeFetch([cardOk('n_a'), okBody, new Error('boom')]);
  const result = await cardModule.decideGrantGroup(direct.group, 'approve', directFetch, { setTimeoutImpl: noDismissTimer });
  assert.deepEqual(realmCopy(result), { ok: 1, failed: 1, notTried: 1 });
});

// the all-green path, and the empty container -------------------------------------------

test('all-green reads "Approved 3 — sent to lane", then the group card leaves at dismissMs', async () => {
  const container = el('div', { id: cardModule.GRANT_CARD_CONTAINER_ID });
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el("div", {});
  container.appendChild(dom.group);
  const timers = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody, cardOk('n_g2'), okBody, cardOk('n_g3'), okBody]);
  cardModule.bindGrantCards(container, {
    fetchImpl, setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }), dismissMs: 1500,
  });

  container.click(dom.bulkApprove);
  await flush();

  assert.equal(dom.groupStatus.textContent, 'Approved 3 — sent to lane');
  assert.equal(dom.groupStatus.attributes['data-error'], undefined);
  assert.equal(timers.length, 1, 'one timer: the group card itself');
  assert.equal(timers[0].ms, 1500);
  assert.equal(container.querySelectorAll('[data-grant-card]').length, 0, 'the item rows are already gone');
  timers[0].fn();
  assert.equal(container.querySelector('[data-grant-group]'), null, 'the group card is removed');
  assert.equal(container.hidden, true, 'the emptied container is hidden');
  assert.equal(container.innerHTML, '');
});

// no repaint while a decision is in flight ----------------------------------------------

test('sync during a decision answers {reason:"deciding"} and fetches nothing', async () => {
  let clock = 1000;
  const six = gitGrants(6);
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: six } }), // the poll that renders the group
    cardOk('n1'), okBody, cardOk('n2'), okBody, cardOk('n3'), okBody, cardOk('n4'), okBody,
    cardOk('n5'), okBody, cardOk('n6'), okBody,
    fakeResponse({ body: { ok: true, grants: [] } }), // the poll AFTER the decision
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => clock, setTimeoutImpl: noDismissTimer });
  const container = el("div", {});
  const em = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' } };

  await controller.sync(em, container);
  assert.match(container.innerHTML, /data-grant-group=/);

  // The click goes through the container's own delegated listener, so onBusy is the controller's.
  const dom = groupDom(six.map((g) => g.id), { key: cardModule.grantGroupKey(six[0]) });
  container.click(dom.bulkApprove);
  const inFlight = fetchImpl.calls.length;

  clock += 10_000; // well past the throttle window: only `deciding` may hold it
  const held = await controller.sync(em, container);
  assert.deepEqual(realmCopy(held), { polled: false, reason: 'deciding' });
  assert.equal(fetchImpl.calls.length, inFlight, 'no fetch was issued while deciding');

  await flush();
  const after = await controller.sync(em, container);
  assert.equal(after.polled, true, 'the next tick after the decision settles fetches again');
  assert.equal(after.count, 0);
});

test('a single-card decision holds the poll the same way', async () => {
  let clock = 0;
  const one = gitGrants(1);
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: one } }), // the poll that binds the container
    cardOk('n_g1'), okBody, // the single-card decision
    fakeResponse({ body: { ok: true, grants: [] } }),
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => clock, setTimeoutImpl: noDismissTimer });
  const container = el("div", {});
  const em = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' } };
  await controller.sync(em, container);
  assert.equal(fetchImpl.calls.length, 1);

  const single = el('div', { 'data-grant-card': '', 'data-grant-id': 'g_1', 'data-grant-session': EM, 'data-grant-lane': 'lane' });
  const approve = el('button', { 'data-grant-decision': 'approve' });
  single.appendChild(approve);
  single.appendChild(el('span', { 'data-grant-status': '' }));
  container.click(approve);
  const inFlight = fetchImpl.calls.length;

  clock += 10_000; // past the throttle window: only `deciding` may hold it
  const held = await controller.sync(em, container);
  assert.equal(held.reason, 'deciding');
  assert.equal(fetchImpl.calls.length, inFlight, 'a single-card decision holds the poll too');

  await flush();
  assert.equal((await controller.sync(em, container)).polled, true);
});

// the disclosure survives a repaint -----------------------------------------------------

test('a group toggled open stays open across a repaint', async () => {
  let clock = 0;
  const six = gitGrants(6);
  const key = cardModule.grantGroupKey(six[0]);
  // Three syncs below → three real 200 reads. (a failed poll no longer wipes the container, so a
  // missing third answer would make the last assertion pass for the wrong reason.)
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: six } }),
    fakeResponse({ body: { ok: true, grants: six } }),
    fakeResponse({ body: { ok: true, grants: six } }),
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 0, now: () => clock });
  const container = el("div", {});
  const em = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' } };

  await controller.sync(em, container);
  assert.doesNotMatch(container.innerHTML, /data-grant-group-list open/);

  // The disclosure is toggled open; the capture listener reports it by the GROUP's key.
  const dom = groupDom(six.map((g) => g.id), { key });
  dom.details.open = true;
  container.toggle(dom.details);

  clock += 1;
  await controller.sync(em, container);
  assert.match(container.innerHTML, /data-grant-group-list open/, 'the open disclosure survived the repaint');

  // Toggling it closed forgets it again.
  dom.details.open = false;
  container.toggle(dom.details);
  clock += 1;
  await controller.sync(em, container);
  assert.doesNotMatch(container.innerHTML, /data-grant-group-list open/);
});

// an item row's own Approve inside a group ----------------------------------------------

test('an item row decides on its own and the group labels then count what is left', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el("div", {});
  root.appendChild(dom.group);
  const timers = [];
  const decided = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody]);
  cardModule.bindGrantCards(root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }), dismissMs: 1500,
  });

  const approve = dom.rows()[0].querySelector('[data-grant-decision="approve"]');
  root.click(approve);
  await flush();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    `/api/programs/grants/g1/card?session=${EM}`,
    `/api/programs/grants/g1/approve?session=${EM}`,
  ], 'the existing single-item path, unchanged');
  assert.equal(dom.rows()[0].querySelector('[data-grant-status]').textContent, 'Approved — sent to lane');
  assert.deepEqual(decided, ['g1']);
  assert.equal(timers.length, 1, 'the row leaves after dismissMs');
  // The decided row is still in the DOM for its outcome
  // line but is no longer UNDECIDED, so the labels already exclude it — this is the label-drop the fix
  // adds (was: the row counted until it left at dismissMs).
  assert.equal(dom.bulkApprove.textContent, 'Approve all 2', 'the labels count what is left to decide');
  timers[0].fn();
  assert.equal(dom.rows().length, 2);
  assert.equal(dom.bulkApprove.textContent, 'Approve all 2', 'the labels count the remaining rows');
  assert.equal(dom.bulkDeny.textContent, 'Deny all 2');
  assert.equal(dom.details.querySelector('summary'), dom.details.children[0], 'the disclosure keeps its summary');
});

// --- the extracted decideGrant --------------------------------------------------------------------

test('decideGrant never throws and reports the same lines the card showed', async () => {
  const refused = await cardModule.decideGrant('g', 'approve', EM, fakeFetch([
    fakeResponse({ ok: false, status: 403, body: { code: 'owner_auth_required' } }),
  ]));
  assert.deepEqual(realmCopy(refused), {
    ok: false, text: cardModule.grantFailureText('card', { status: 403, body: { code: 'owner_auth_required' } }), network: false,
  });

  const noNonce = await cardModule.decideGrant('g', 'deny', EM, fakeFetch([fakeResponse({ body: {} })]));
  assert.equal(noNonce.text, 'Could not read the card (missing nonce)');
  assert.equal(noNonce.network, false);

  const thrown = await cardModule.decideGrant('g', 'deny', EM, async () => { throw new Error('offline'); });
  assert.deepEqual(realmCopy(thrown), { ok: false, text: 'Could not reach CTM: offline', network: true });

  const ok = await cardModule.decideGrant('g', 'approve', EM, fakeFetch([cardOk('n'), okBody]));
  assert.deepEqual(realmCopy(ok), { ok: true, text: 'Approved', network: false });

  const noFetch = await cardModule.decideGrant('g', 'approve', EM, null);
  assert.equal(noFetch.ok, false);
  assert.equal(noFetch.network, false);
  const noId = await cardModule.decideGrant('', 'approve', EM, fakeFetch([]));
  assert.deepEqual(realmCopy(noId), { ok: false, text: '', network: false });
});

test('decideGrantGroup on an element with no item rows is a no-op result', async () => {
  const empty = el('div', { 'data-grant-group': 'k' });
  assert.deepEqual(realmCopy(await cardModule.decideGrantGroup(empty, 'approve', fakeFetch([]), {})), { ok: 0, failed: 0, notTried: 0 });
  assert.deepEqual(realmCopy(await cardModule.decideGrantGroup(null, 'approve', fakeFetch([]), {})), { ok: 0, failed: 0, notTried: 0 });
});

test('every new export is reachable from module.exports', () => {
  for (const name of ['grantGroupKey', 'groupGrants', 'grantExpiryText', 'decideGrant', 'decideGrantGroup']) {
    assert.equal(typeof cardModule[name], 'function', `${name} must be exported`);
  }
});

// --- the phone's grant tap is ONE plain send ---------------------------------------------------------
//
// Incident: the owner tapped Approve on a git_push card several times and every
// tap's `GET /api/programs/grants/<gid>/card` was refused `403 step_up_required` — the card dead-ended and
// no POST was ever sent. The passkey step-up ceremony was removed on the owner's request: a tap
// is ONE plain authorized send (`fetchImpl`), never routed through a ceremony. These tests pass the phone's
// runner exactly as production's mount does — with the ceremony gone it is inert, and one tap is one request.

const privateQueueActions = require('../public/m/private-queue-actions.js');

/** The phone's runner over a stable lease — passed exactly as `mountPhoneGrantCards` passes it. */
function phoneRunner() {
  const api = privateQueueActions.createPrivateQueueActions({
    captureLease: () => ({ id: 'lease' }),
    isLeaseCurrent: () => true,
    setConnection: () => {},
  });
  return { runAuthorizedAction: (action, options) => api.runMutation(action, options) };
}

/** A root holding ONE grant row (the same DOM the group tests use) and that row's Approve button. */
function singleGrantRoot(id = 'g1') {
  const dom = groupDom([id]);
  const root = el('div', {});
  root.appendChild(dom.group);
  return { dom, root, approve: dom.rows()[0].querySelector('[data-grant-decision="approve"]') };
}

test('single send (a): a card read refused 403 reports the refusal once and never retries', async () => {
  const { dom, root, approve } = singleGrantRoot('g1');
  const phone = phoneRunner();
  const fetchImpl = fakeFetch([stepUpRefusal()]);
  cardModule.bindGrantCards(root, {
    fetchImpl, setTimeoutImpl: noDismissTimer, runAuthorizedAction: phone.runAuthorizedAction,
  });

  root.click(approve);
  await flush();

  assert.equal(fetchImpl.calls.length, 1, 'exactly one request — no retry and no ceremony');
  const status = rowFor(dom, 'g1').querySelector('[data-grant-status]');
  assert.equal(
    status.textContent,
    cardModule.grantFailureText('card', { status: 403, body: { error: 'step_up_required' } }),
  );
  assert.equal(status.attributes['data-error'], '1');
  assert.deepEqual(
    rowFor(dom, 'g1').querySelectorAll('[data-grant-decision]').map((b) => b.disabled), [false, false],
    'Approve and Deny work again for the next tap',
  );
});

test('single send (b): a good card read approves with ONE read and ONE POST', async () => {
  const { dom, root, approve } = singleGrantRoot('g1');
  const phone = phoneRunner();
  const fetchImpl = fakeFetch([cardOk('n_g1'), okBody]);
  cardModule.bindGrantCards(root, {
    fetchImpl, setTimeoutImpl: noDismissTimer, runAuthorizedAction: phone.runAuthorizedAction,
  });

  root.click(approve);
  await flush();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    `/api/programs/grants/g1/card?session=${EM}`,
    `/api/programs/grants/g1/approve?session=${EM}`,
  ], 'one read, one POST');
  assert.equal(fetchImpl.calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(fetchImpl.calls[1].options.body), { nonce: 'n_g1' });
  assert.equal(rowFor(dom, 'g1').querySelector('[data-grant-status]').textContent, 'Approved — sent to lane');
  assert.equal(rowFor(dom, 'g1').querySelector('[data-grant-status]').attributes['data-error'], undefined);
});

test('single send (c): with no runner the card keeps today\'s exact line', async () => {
  // No runner at all: the desktop, an older shell, a test.
  const bare = singleGrantRoot('g1');
  const bareFetch = fakeFetch([stepUpRefusal()]);
  cardModule.bindGrantCards(bare.root, { fetchImpl: bareFetch, setTimeoutImpl: noDismissTimer });
  bare.root.click(bare.approve);
  await flush();
  const status = rowFor(bare.dom, 'g1').querySelector('[data-grant-status]');
  assert.equal(
    status.textContent,
    cardModule.grantFailureText('card', { status: 403, body: { error: 'step_up_required' } }),
  );
  assert.equal(status.attributes['data-error'], '1');
  assert.equal(bareFetch.calls.length, 1, 'no retry and no POST: the plain flow is byte for byte today\'s');
  assert.deepEqual(
    rowFor(bare.dom, 'g1').querySelectorAll('[data-grant-decision]').map((b) => b.disabled), [false, false],
  );
});

test('single send (d): a bulk approve is ONE read and ONE POST per row — no ceremony, no retry pass', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el('div', {});
  root.appendChild(dom.group);
  const phone = phoneRunner();
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody, cardOk('n_g2'), okBody, cardOk('n_g3'), okBody,
  ]);
  cardModule.bindGrantCards(root, {
    fetchImpl, setTimeoutImpl: noDismissTimer, runAuthorizedAction: phone.runAuthorizedAction,
  });

  root.click(dom.bulkApprove);
  await flush();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    `/api/programs/grants/g1/card?session=${EM}`,
    `/api/programs/grants/g1/approve?session=${EM}`,
    `/api/programs/grants/g2/card?session=${EM}`,
    `/api/programs/grants/g2/approve?session=${EM}`,
    `/api/programs/grants/g3/card?session=${EM}`,
    `/api/programs/grants/g3/approve?session=${EM}`,
  ], 'one read + one POST per row through the runner — never a second pass');
  assert.equal(dom.rows().length, 0, 'every row was decided');
  assert.equal(dom.groupStatus.textContent, 'Approved 3 — sent to lane');

  // The unit-level contract: the tally counts the whole batch in ONE pass.
  const direct = groupDom(['a', 'b']);
  const directPhone = phoneRunner();
  const directFetch = fakeFetch([cardOk('n_a'), okBody, cardOk('n_b'), okBody]);
  const result = await cardModule.decideGrantGroup(direct.group, 'approve', directFetch, {
    setTimeoutImpl: noDismissTimer, runAuthorizedAction: directPhone.runAuthorizedAction,
  });
  assert.deepEqual(realmCopy(result), { ok: 2, failed: 0, notTried: 0 });
  assert.equal(directFetch.calls.length, 4, 'four requests for two rows — the runner never retries');
});

test('single send (e): a refusal on the SECOND row still reports the whole batch (no undercount)', async () => {
  const dom = groupDom(['g1', 'g2', 'g3']);
  const root = el('div', {});
  root.appendChild(dom.group);
  const phone = phoneRunner();
  const fetchImpl = fakeFetch([
    cardOk('n_g1'), okBody,  // g1 is decided
    stepUpRefusal(),         // g2's read refuses — a plain failure, never a ceremony
    cardOk('n_g3'), okBody,  // the loop carries on to g3
  ]);
  cardModule.bindGrantCards(root, {
    fetchImpl, setTimeoutImpl: noDismissTimer, runAuthorizedAction: phone.runAuthorizedAction,
  });

  root.click(dom.bulkApprove);
  await flush();

  assert.deepEqual(fetchImpl.calls.map((call) => call.url), [
    `/api/programs/grants/g1/card?session=${EM}`, `/api/programs/grants/g1/approve?session=${EM}`,
    `/api/programs/grants/g2/card?session=${EM}`,
    `/api/programs/grants/g3/card?session=${EM}`, `/api/programs/grants/g3/approve?session=${EM}`,
  ], 'g2 was read exactly once — a 403 is never retried and never re-read');
  assert.equal(dom.rows().length, 1, 'only the refused row is left');
  assert.equal(dom.rows()[0].getAttribute('data-grant-id'), 'g2');
  assert.equal(dom.groupStatus.textContent, 'Approved 2 of 3 — 1 failed', 'the batch line counts all three');
});

//
// Incident: the owner clicked Approve and the card "keeps on coming back". A decision the server reports
// as ALREADY SETTLED (409 `{settled:true}`, or 200 `{already:<state>}`) was treated as a failure
// so the card stayed for the 10 s poll to repaint. This change makes both a success: the card leaves and its id
// is remembered, so a poll that still names the row never paints it back. A stale row past its own
// `pending_until` window also renders no Approve. These live here (not grant-card.test.js) because that
// file is at its 1,500-line cap.

const DENY_SETTLED = () => fakeResponse({ ok: false, status: 409, body: { ok: false, code: 'denied', settled: true } });

test('decideGrant reads a 409 {settled:true} as a decided card, not a failure', async () => {
  const settled = await cardModule.decideGrant('g', 'approve', EM, fakeFetch([cardOk('n'), DENY_SETTLED()]));
  assert.equal(settled.ok, true, 'a settled 409 is a success');
  assert.equal(settled.settled, true, 'and is flagged as settled');
  assert.equal(settled.network, false);
  assert.equal(settled.text, 'Already denied', 'the line names the settled state, never a false "Approved"');
});

test('a 409 {settled:true} removes the card and remembers the id', async () => {
  const { dom, root, approve } = singleGrantRoot('g1');
  const decided = [];
  const timers = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), DENY_SETTLED()]);
  cardModule.bindGrantCards(root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }),
  });

  root.click(approve);
  await flush();

  assert.deepEqual(decided, ['g1'], 'the settled id is remembered so a stale poll never paints it back');
  const status = rowFor(dom, 'g1').querySelector('[data-grant-status]');
  assert.equal(status.attributes['data-error'], undefined, 'a settled card is not an error');
  assert.equal(timers.length, 1, 'the card leaves on the dismiss timer');
  timers[0].fn();
  assert.equal(rowFor(dom, 'g1'), undefined, 'the card is gone');
});

test('the next poll does not repaint a settled id, even when its payload still names the row', async () => {
  const pending = {
    id: 'g_1', action: 'git_push', target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: 'a'.repeat(40) },
    quote: QUOTE, expires_at: EXPIRES_23MIN, lane_slug: 'lane',
  };
  let clock = NOW;
  const fetchImpl = fakeFetch([
    fakeResponse({ body: { ok: true, grants: [pending] } }),
    fakeResponse({ body: { ok: true, grants: [pending] } }), // the stale list still names the settled row
    fakeResponse({ body: { ok: true, grants: [] } }),
  ]);
  const controller = cardModule.createGrantCardsController({ fetchImpl, intervalMs: 10_000, now: () => clock });
  const em = { id: EM, program: { id: 'p', slug: 'prog', role: 'em' } };
  const container = { innerHTML: '', hidden: true, addEventListener() {} };

  await controller.sync(em, container);
  assert.match(container.innerHTML, /data-grant-card/, 'the card is painted first');
  container._grantCardHooks.onDecided('g_1'); // the settled success fires exactly this callback
  const stale = await controller.sync(em, container);
  assert.equal(stale.polled, true, 'the decision ends the throttle window');
  assert.equal(stale.count, 0, 'a settled id is filtered from a list that still names it');
  assert.equal(container.hidden, true);
  assert.equal(container.innerHTML, '');

  // A later poll that no longer names the row prunes the id — the guard does not grow forever.
  clock += 20_000;
  await controller.sync(em, container);
  assert.equal(fetchImpl.calls.length, 3, 'the settled row is gone from the third read');
});

test('a 200 {already:"active"} removes the card', async () => {
  const { dom, root, approve } = singleGrantRoot('g1');
  const decided = [];
  const timers = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), fakeResponse({ body: { ok: true, id: 'g1', already: 'active' } })]);
  cardModule.bindGrantCards(root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }),
  });

  root.click(approve);
  await flush();

  assert.deepEqual(decided, ['g1'], 'an already-active row is remembered so a stale poll never paints it back');
  assert.equal(timers.length, 1, 'the card leaves on the dismiss timer');
  timers[0].fn();
  assert.equal(rowFor(dom, 'g1'), undefined, 'the card is gone');
});

test('unchanged: a plain 409 without `settled` keeps today\'s failure line and stays on screen', async () => {
  const { dom, root, approve } = singleGrantRoot('g1');
  const decided = [];
  const timers = [];
  const fetchImpl = fakeFetch([cardOk('n_g1'), fakeResponse({ ok: false, status: 409, body: { error: 'grant_not_pending' } })]);
  cardModule.bindGrantCards(root, {
    fetchImpl, onDecided: (id) => decided.push(id), setTimeoutImpl: (fn, ms) => timers.push({ fn, ms }),
  });

  root.click(approve);
  await flush();

  assert.deepEqual(decided, [], 'a plain 409 is not a decided card');
  assert.equal(timers.length, 0, 'nothing is scheduled — the row stays');
  const status = rowFor(dom, 'g1').querySelector('[data-grant-status]');
  assert.equal(status.textContent, cardModule.grantFailureText('approve', { status: 409, body: { error: 'grant_not_pending' } }));
  assert.equal(status.attributes['data-error'], '1');
  assert.notEqual(rowFor(dom, 'g1'), undefined, 'the card is still there');
});

test('a row past its own pending_until renders no Approve (single card)', () => {
  const past = { ...gitGrants(1)[0], pending_until: '2026-11-19T01:00:00.000Z' }; // before NOW
  const pastHtml = cardModule.renderGrantCards([past], { sessionId: EM, nowMs: NOW });
  assert.match(pastHtml, /data-grant-decision="deny"/, 'the row still renders');
  assert.doesNotMatch(pastHtml, /data-grant-decision="approve"/, 'but it offers no Approve');

  const future = { ...gitGrants(1)[0], id: 'g_future', pending_until: EXPIRES_125MIN };
  assert.match(cardModule.renderGrantCards([future], { sessionId: EM, nowMs: NOW }), /data-grant-decision="approve"/,
    'a live pending window keeps Approve');

  // An unreadable or absent pending_until is today's card: no window the card can judge, so Approve stays.
  assert.match(cardModule.renderGrantCards([gitGrants(1)[0]], { sessionId: EM, nowMs: NOW }), /data-grant-decision="approve"/,
    'a legacy row (no pending_until) keeps Approve');
  assert.match(cardModule.renderGrantCards([{ ...gitGrants(1)[0], id: 'g_bad', pending_until: 'not-a-date' }], { sessionId: EM, nowMs: NOW }),
    /data-grant-decision="approve"/, 'an unreadable clock is not "expired"');
  // Exactly at the boundary is expired (grant-clocks.js#pendingWindowExpired uses <=).
  assert.doesNotMatch(cardModule.renderGrantCards([{ ...gitGrants(1)[0], id: 'g_edge', pending_until: new Date(NOW).toISOString() }], { sessionId: EM, nowMs: NOW }),
    /data-grant-decision="approve"/, 'exactly at the boundary is expired');
  // The camelCase shape (a row off readGrant) is judged by the same rule.
  assert.doesNotMatch(cardModule.renderGrantCards([{ ...gitGrants(1)[0], id: 'g_camel', pendingUntil: '2026-11-19T01:00:00.000Z' }], { sessionId: EM, nowMs: NOW }),
    /data-grant-decision="approve"/, 'the camelCase pendingUntil is honoured too');
});

test('in a group, only the live row keeps its own Approve', () => {
  const past = { ...gitGrants(2)[0], id: 'g_past', pending_until: '2026-11-19T01:00:00.000Z' };
  const live = { ...gitGrants(2)[1], id: 'g_live', pending_until: EXPIRES_125MIN };
  const html = cardModule.renderGrantCards([past, live], { sessionId: EM, nowMs: NOW });
  assert.match(html, /data-grant-group=/, 'the two rows share the group');
  assert.equal((html.match(/data-grant-decision="approve"/g) || []).length, 1, 'only the live item row offers Approve');
  assert.equal((html.match(/data-grant-decision="deny"/g) || []).length, 2, 'both item rows keep Deny');
});

