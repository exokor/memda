'use strict';

// @test-inputs: ../public/index.html ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-cards.js ../public/js/core/owner-waiting-rule.js

// Correction (owner-ask-card one-unit), item 3: the sidebar must never disagree with the
// pill — not after a reload, not for a frame longer than the payload takes to land.
//
// The sidebar's "NEEDS YOU (n)" header is painted by renderSessionList's own paint site through
// CtmOwnerAsks.ownerAskPaintNeedsYouHeader() → needsYouAskTotal() (the SAME function the pill draws from).
// On a reload that paint happens BEFORE /api/owner-asks answers, so the header starts at the bare needs-you
// session count while the pill already reads the ask unit. public/index.html wires the fix in one line each
// and public/js/core/owner-asks-inbox.js owns it: the module records the count the sidebar PAINTED
// (`CtmOwnerAsks._askUnitPainted`) and repaints the list (a) in the frame the pill draws the payload — a
// MutationObserver on the frozen `#pending-grant-pill` container, the element the module writes
// (OWNER_ASK_PILL_ID) — and (b) from the existing 3 s page tick, which compares the current unit against
// what was painted instead of against its own previous reading. No second timer, no extra request, and the
// tick's 3000 ms cadence is unchanged.
//
// This file runs the REAL module helpers (installed on globalThis.CtmOwnerAsks) over DOM doubles, and pins
// the page's one-line wiring text, so it fails if the comparison, the observer target, the paint-site
// record, the sweep's ask-chip guard, or the tick's cadence is changed back. Tier: unit (no port, no
// process, no browser).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { readLogicalSource } = require('./helpers/source-slice');

// Count = cards. `ownerAskUnit` counts a needs-you session the payload
// lists NO ask item for as ONE ask (the terminal's own CLI approval), but `renderOwnerAskInbox` drew only
// ask items — so a phone could read "1 ask" over nothing. The card is drawn here too; the invariant is
// count([data-owner-ask-card]) === ownerAskUnit(...).total. The core is shared by the phone and the desktop
// sidebar, so these core-rendering cases sit beside the desktop count-sync ones; the phone's own tab wiring
// stays in tests/phone-owner-asks.test.js. Both files are at the 1500-line cap
// (owner-asks-inbox.test.js is exactly at it), which is why this section is HERE and not there.
const cardCount = (html) => (html.match(/data-owner-ask-card="1"/g) || []).length;
// The session shape: `{ id, title, machineName }`.
const needYouRow = (id, title, machineName) => ({ id: id, title: title, machineName: machineName });
// A RAW phone session card (its box under `meta.machineName`) — what app.js pushes before owner-asks.js
// normalizes it, and what the core must also read so the two shapes can never disagree.
const cardRow = (id, title, machineName) => ({ id: id, title: title, meta: { machineName: machineName } });
const mergedWith = (asks) => ({ at: 0, machines: [{ machine: 'box', machineName: 'box-beta', stale: false, derived: false }], asks: asks });
const oneAsk = (over) => Object.assign({
  id: 'approval:a1', kind: 'approval', machine: 'box', machineName: 'box-beta', sessionId: 'sess-1',
  title: 'Bash: git push', createdAt: 1, actions: ['allow', 'deny'], ref: { approvalId: 'a1' },
}, over || {});

const ROOT = path.resolve(__dirname, '..');
const html = readLogicalSource(path.join(ROOT, 'public', 'index.html'));
const inboxSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'owner-asks-inbox.js'), 'utf8');

// The real module: it installs globalThis.CtmOwnerAsks, whose helpers the page wiring line calls.
const inbox = require('../public/js/core/owner-asks-inbox.js');
const A = globalThis.CtmOwnerAsks;

// The whole physical line that carries `needle` (the page's one-line wiring, executed by the browser).
function lineWith(needle) {
  const at = html.indexOf(needle);
  assert.ok(at >= 0, `public/index.html no longer carries the line: ${needle}`);
  const start = html.lastIndexOf('\n', at) + 1;
  const end = html.indexOf('\n', at);
  return html.slice(start, end < 0 ? html.length : end);
}

const occurrences = (needle) => html.split(needle).length - 1;

const WIRE_LINE = lineWith('globalThis.CtmOwnerAsks?.ownerAskCatchUpUnit?.(renderSessionList)');
const PAINT_LINE = lineWith('globalThis.CtmOwnerAsks?.ownerAskPaintNeedsYouHeader?.(rootCountBySection');
const CHIP_LINE = lineWith('globalThis.CtmOwnerAsks?.ownerAskRowChipHtml?.(id, s, escHtml)');

const escHtml = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Each test drives the count unit through a stub on the module's needsYouAskTotal/noteNeedsYouSessions, the
// same way the payload landing does, and restores the real functions afterwards.
function withUnit(value, fn) {
  const real = { total: A.needsYouAskTotal, note: A.noteNeedsYouSessions };
  A.needsYouAskTotal = () => value.value;
  A.noteNeedsYouSessions = () => {};
  try { return fn(); } finally { A.needsYouAskTotal = real.total; A.noteNeedsYouSessions = real.note; }
}

// A DOM-double observer: install the module's real observer helper and hand back what it created.
function installObserver() {
  const observers = [];
  const realDoc = globalThis.document, realMO = globalThis.MutationObserver;
  globalThis.document = { getElementById: (id) => (id === 'pending-grant-pill' ? { id } : null) };
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe(node, opts) { this.node = node; this.opts = opts; }
  };
  return {
    observers,
    restore() { globalThis.document = realDoc; globalThis.MutationObserver = realMO; },
  };
}

// A renderer double that paints through the REAL module paint helper, then records what it showed.
function makeRenderer() {
  const calls = [];
  const render = (force) => {
    const rootCountBySection = new Map();
    A.ownerAskPaintNeedsYouHeader(rootCountBySection, [['s1', {}]], () => 'waiting');
    calls.push({ force: !!force, waiting: rootCountBySection.get('waiting') });
  };
  return { render, calls, lastWait: () => calls.at(-1).waiting };
}

test('the pill\'s own draw catches the sidebar up in that frame — the reload path, no tick needed', () => {
  withUnit({ value: 1 }, () => { // ask data absent: the bare needs-you count is what the first paint can read
    A._askUnitPainted = null;
    const { render, calls } = makeRenderer();
    render(true);
    assert.equal(calls.at(-1).waiting, 1, 'the reload paint can only show the unit the module has right now');
    assert.equal(A._askUnitPainted, 1, 'the paint site records what it showed');

    const dom = installObserver();
    try {
      A.ownerAskInstallUnitSync(render);
      assert.equal(dom.observers.length, 1, 'exactly one observer — no polling timer was added');

      A.needsYouAskTotal = () => 2; // the ask payload lands (two open asks on one session)
      dom.observers[0].cb();        // public/js/core/owner-asks-inbox.js writes #pending-grant-pill

      assert.equal(calls.length, 2, 'the observer repainted the list');
      assert.equal(calls.at(-1).waiting, 2, 'the header now reads the SAME unit the pill shows');
      assert.equal(A._askUnitPainted, 2);
    } finally { dom.restore(); }
  });
});

test('one tick catches a unit no paint ever saw, and the next tick is a no-op', () => {
  withUnit({ value: 2 }, () => {
    A._askUnitPainted = null;
    const { render, calls } = makeRenderer();
    render(true);
    assert.equal(calls.at(-1).waiting, 2);
    A.needsYouAskTotal = () => 3; // payload landed with no pill draw observed (e.g. before the observer attached)
    A.ownerAskCatchUpUnit(render);
    assert.equal(calls.at(-1).waiting, 3, 'one tick is enough to match the pill');
    const paints = calls.length;
    A.ownerAskCatchUpUnit(render);
    A.ownerAskCatchUpUnit(render);
    assert.equal(calls.length, paints, 'a tick with the sidebar already showing the unit does not churn');
  });
});

test('the comparison reads the count the sidebar PAINTED, so a tick that cannot paint does not swallow the fix', () => {
  withUnit({ value: 1 }, () => {
    A._askUnitPainted = null;
    const { render, calls } = makeRenderer();
    render(true);
    assert.equal(A._askUnitPainted, 1);
    A.needsYouAskTotal = () => 2;

    A.ownerAskCatchUpUnit(() => {}); // a tick whose repaint does not land
    assert.equal(A._askUnitPainted, 1, 'the tick itself never advances the painted record (a "previous unit" seen-value would have)');
    A.ownerAskCatchUpUnit(render);
    assert.equal(calls.at(-1).waiting, 2, 'the next tick still sees the sidebar is stale and corrects it');
  });
});

test('the moved wiring lives in owner-asks-inbox.js, and public/index.html only calls it in one line each', () => {
  // The three call sites are single lines on the page…
  assert.match(PAINT_LINE, /globalThis\.CtmOwnerAsks\?\.ownerAskPaintNeedsYouHeader\?\.\(/);
  assert.match(CHIP_LINE, /globalThis\.CtmOwnerAsks\?\.ownerAskRowChipHtml\?\.\(id, s, escHtml\)/);
  assert.match(WIRE_LINE, /globalThis\.CtmOwnerAsks\?\.ownerAskCatchUpUnit\?\.\(renderSessionList\)/);
  assert.match(WIRE_LINE, /globalThis\.CtmOwnerAsks\?\.ownerAskInstallUnitSync\?\.\(renderSessionList\)/);
  assert.match(WIRE_LINE, /setInterval\(\(\) => \{ if \(_ctmDesktopAuthGateBlocked\(\)\) return;/);
  assert.match(WIRE_LINE, /, 3000\)/, 'the tick cadence is untouched');
  assert.ok(!WIRE_LINE.includes('fetch(') && !CHIP_LINE.includes('fetch('), 'no request was added');

  // …and none of the moved state/comparison is left in the page.
  for (const gone of ['_askUnitPainted', '_oqAskN', '_oqN', '_needsYouAskTotal', '_askUnitNow', '_askUnitSeen']) {
    assert.equal(occurrences(gone), 0, `public/index.html must no longer carry ${gone}`);
  }

  // …because the module owns them: the record, the paint-site write and the comparisons.
  assert.match(inboxSrc, /_askUnitPainted/, 'the module records what the sidebar painted');
  assert.match(inboxSrc, /rootCountBySection\.set\('waiting', total\)/, 'the paint site writes the header count');
  assert.match(inboxSrc, /ownerAskCatchUpUnit:[\s\S]{0,400}needsYouAskTotal[\s\S]{0,200}render\(true\)/,
    'the catch-up comparison reads the shared unit and repaints on a change');
  assert.ok(!inboxSrc.includes('_askUnitSeen'), 'the previous-unit change detection is retired');
});

test('the observer watches the container owner-asks-inbox.js actually writes, and only when it exists', () => {
  const id = /const OWNER_ASK_PILL_ID = '([^']+)'/.exec(inboxSrc);
  assert.ok(id, 'owner-asks-inbox.js still declares OWNER_ASK_PILL_ID');
  assert.ok(inboxSrc.includes('document.getElementById(OWNER_ASK_PILL_ID)'),
    `the observer targets ${id[1]}, the container the module draws the pill into`);
  assert.ok(inboxSrc.includes("typeof MutationObserver !== 'function'"), 'a non-DOM/older engine still loads the page');
  assert.match(inboxSrc, /\{ childList: true, subtree: true, characterData: true \}/, 'a text-only pill redraw is caught');
  assert.match(inboxSrc, /ownerAskInstallUnitSync:[\s\S]{0,200}typeof document === 'undefined'/,
    'the install is a no-op without a document');

  // The real helper, over DOM doubles: one observer on the pill, none without one.
  const dom = installObserver();
  try {
    A.ownerAskInstallUnitSync(() => {});
    assert.equal(dom.observers.length, 1, 'one observer installed for the existing pill');
    assert.equal(dom.observers[0].node.id, id[1]);
    assert.deepEqual({ ...dom.observers[0].opts }, { childList: true, subtree: true, characterData: true });
    globalThis.document = { getElementById: () => null };
    A.ownerAskInstallUnitSync(() => {});
    assert.equal(dom.observers.length, 1, 'a page without the pill installs nothing');
    delete globalThis.document;
    A.ownerAskInstallUnitSync(() => {});
    assert.equal(dom.observers.length, 1, 'a realm without a document does not throw');
  } finally { dom.restore(); }
});

test('the status sweep leaves the ask chip alone, so the row cannot paint a second "Needs You" badge', () => {
  const sweep = lineWith("el.querySelector('.status-tag:not([data-owner-ask-count])')");
  assert.match(sweep, /const tag = el\.querySelector\('\.status-tag:not\(\[data-owner-ask-count\]\)'\)/);
  // The chip is built by the module now; it still marks itself and still names the one unit — asks.
  assert.match(inboxSrc, /ownerAskRowChipHtml:[\s\S]{0,900}?data-owner-ask-count="1"[\s\S]{0,200}?ask\$\{n === 1 \? '' : 's'\}/,
    'the ask chip marks itself and names the one unit — asks');

  const realAskCount = A.askCountForSession;
  try {
    A.askCountForSession = () => 0;
    // The count falls back to the server list before the first owner-ask sync, and the title escapes.
    assert.equal(A.ownerAskRowChipHtml('s', { ownerQuestions: [{ question: 'a<b' }, { question: 'c&d' }] }, escHtml),
      '<span class="status-tag waiting" data-owner-ask-count="1" title="a&lt;b&#10;c&amp;d">2 asks</span>',
      'the count falls back to the server list before the first owner-ask sync');
    assert.equal(A.ownerAskRowChipHtml('s', {}, escHtml), '', 'no asks, no chip');
    A.askCountForSession = () => 1;
    assert.match(A.ownerAskRowChipHtml('s', { ownerQuestions: [{ question: 'q' }] }, escHtml), />1 ask</, 'one ask reads singular');
    A.askCountForSession = () => 3;
    assert.match(A.ownerAskRowChipHtml('s', { ownerQuestions: [{ question: 'q' }] }, escHtml), />3 asks</,
      'the chip counts every ask the session holds, not the rows');
    // A caller with no escaper still gets escaped markup (the module's own fallback).
    assert.match(A.ownerAskRowChipHtml('s', { ownerQuestions: [{ question: '<img>' }] }, undefined), /title="&lt;img&gt;"/,
      'the module escapes the title even without a caller escaper');
    assert.match(A.ownerAskRowChipHtml('s', { ownerQuestions: [{ question: '<img>' }] }, null), /title="&lt;img&gt;"/,
      'a null escaper also falls back');
  } finally { A.askCountForSession = realAskCount; }
});

// ── One card per unit `ownerAskUnit` counts. ──────────────────────
test('a needs-you session with no ask item gets ONE session card — title, box, "Open session"', () => {
  const payload = mergedWith([]);
  const rows = [needYouRow('sess-cli', 'lane 7', 'box-beta')];
  const html = inbox.renderOwnerAskInbox(payload, { needsYouSessions: rows });
  assert.equal(inbox.ownerAskUnit(payload, rows).total, 1, 'the unit counts the uncovered session as one ask');
  assert.equal(cardCount(html), 1, 'and the list draws exactly one card for it');
  assert.match(html, /class="owner-ask-card owner-ask-session-card" data-owner-ask-card="1" data-owner-ask-session="sess-cli">lane 7 · Open it: CTM can't tell what it needs — reason: unknown · box-beta <button type="button" class="owner-ask-action" data-open-session="sess-cli">Open session<\/button>/);
  assert.doesNotMatch(html, /is waiting for you/, 'the bare "is waiting for you" sentence is gone from the card');
  assert.doesNotMatch(html, /data-owner-ask-empty/, 'a counted ask is never an empty list');
  // A RAW phone session card (box under `meta.machineName`) draws the SAME card — the phone normalizes
  // before it renders, so both the normalized row and the raw card must reach one card.
  assert.equal(inbox.ownerAskUncoveredSessionIds(payload, [cardRow('sess-cli', 'lane 7', 'box-beta')]).join(','), 'sess-cli');
  assert.match(inbox.renderOwnerAskInbox(payload, { needsYouSessions: [cardRow('sess-cli', 'lane 7', 'box-beta')] }),
    /lane 7 · Open it: CTM can't tell what it needs — reason: unknown · box-beta/, 'the raw card shape labels its card too');
  // A row that names no title/box still shows its id and never a blank, and a covered session is not named.
  assert.match(inbox.renderOwnerAskInbox(payload, { needsYouSessions: ['sess-bare'] }),
    /data-owner-ask-session="sess-bare">sess-bare · Open it: CTM can't tell what it needs — reason: unknown <button/, 'a bare id row labels itself');
  assert.deepEqual(inbox.ownerAskUncoveredSessionIds(payload, ['sess-cli', '']), ['sess-cli'], 'an id-less row is not a unit');
});

test('a needs-you session that already has an ask item gets NO extra card', () => {
  const payload = mergedWith([oneAsk({})]);
  const rows = [needYouRow('sess-1', 'lane 1', 'box-beta')];
  const html = inbox.renderOwnerAskInbox(payload, { needsYouSessions: rows });
  assert.doesNotMatch(html, /owner-ask-session-card/, 'the ask item IS the card — nothing is added');
  assert.equal(cardCount(html), inbox.ownerAskUnit(payload, rows).total, 'invariant: 1 === 1');
});

test('a Dismissed ask whose session still waits shows one session card, never a phantom number', () => {
  // `visibleAsks()` drops the Dismissed ask, so the drawn payload holds none while its session is
  // still re-added by `extra` — the same shape reached from the Dismiss route.
  const payload = mergedWith([]);
  const rows = [needYouRow('sess-1', 'lane 1', 'box-beta')];
  const html = inbox.renderOwnerAskInbox(payload, { needsYouSessions: rows });
  assert.equal(cardCount(html), 1, 'one session card');
  assert.match(html, /data-owner-ask-session="sess-1"/);
  assert.equal(cardCount(html), inbox.ownerAskUnit(payload, rows).total, 'invariant: count === cards');
});

test('invariant: covered, uncovered-by-ref and deduped fixtures each keep count === cards', () => {
  const fixtures = [
    { asks: [oneAsk({ id: 'approval:a1', sessionId: 's1' }), oneAsk({ id: 'grant:g1', sessionId: 's2', kind: 'grant', actions: ['open'] })], rows: ['s1', 's2', 's-cli'] },
    { asks: [oneAsk({ id: 'access:p1', sessionId: '', ref: { openSessionId: 'cs-9' } })], rows: ['cs-9', 'cs-8'] },
    { asks: [], rows: ['a', 'b', 'a'] },
  ];
  for (const f of fixtures) { const p = mergedWith(f.asks); const rs = f.rows.map((id) => needYouRow(id, id, 'box')); assert.equal(cardCount(inbox.renderOwnerAskInbox(p, { needsYouSessions: rs })), inbox.ownerAskUnit(p, rs).total, JSON.stringify(f.rows)); }
});

// ── ONE unit with two
// named parts feeds the pill ("1 ask · 1 waiting") and the popover's two sections; the desktop hands the
// renderer ROWS (title + machine), not bare ids, so its session card names the session. ────────────────
// An ask ITEM is `[data-owner-ask-item]`; a "waiting for you" SESSION card is `[data-owner-ask-session]`.
// `[data-owner-ask-card="1"]` counts both — the union the pill's `total` names.
const askCardCount = (html) => (html.match(/data-owner-ask-item="/g) || []).length;
const sessionCardCount = (html) => (html.match(/data-owner-ask-session="/g) || []).length;

test('one ask + one uncovered row is {asks:1, waiting:1, total:2}; the pill reads "1 ask · 1 waiting"', () => {
  const payload = mergedWith([oneAsk({})]);
  const unit = inbox.ownerAskUnit(payload, [needYouRow('sess-cli', 'lane 7', 'box-beta')]);
  assert.deepEqual({ asks: unit.asks, waiting: unit.waiting, total: unit.total }, { asks: 1, waiting: 1, total: 2 });
  assert.deepEqual(unit.waitingIds, ['sess-cli']);
  assert.deepEqual(inbox.ownerAskPillLabel(unit, {}), { text: '1 ask · 1 waiting', aria: '1 ask and 1 session waiting for you' });
  assert.match(inbox.renderOwnerAskPill(unit, {}), /aria-label="1 ask and 1 session waiting for you"/);
  assert.match(inbox.renderOwnerAskPill(unit, {}), />1 ask · 1 waiting<\/button>$/);
});

test('waiting===0 keeps today\'s label; asks===0 reads "N waiting"; countNoun keeps the single noun', () => {
  assert.equal(inbox.ownerAskPillLabel({ total: 2, asks: 2, waiting: 0 }, {}).text, '2 asks');
  assert.equal(inbox.ownerAskPillLabel({ total: 1, asks: 1, waiting: 0 }, {}).text, '1 ask');
  assert.equal(inbox.ownerAskPillLabel({ total: 3, asks: 0, waiting: 3 }, {}).text, '3 waiting');
  assert.equal(inbox.ownerAskPillLabel({ total: 1, asks: 0, waiting: 1 }, {}).text, '1 waiting');
  // countNoun: today's single-noun label, and no spelled-out aria (byte-identical to the old output).
  assert.deepEqual(inbox.ownerAskPillLabel({ total: 2, asks: 1, waiting: 1 }, { countNoun: 'request' }), { text: '2 requests', aria: '' });
  assert.equal(inbox.renderOwnerAskPill({ total: 2, asks: 1, waiting: 1, oldest: null }, { countNoun: 'request' }),
    inbox.renderOwnerAskPill({ total: 2, oldest: null }, { countNoun: 'request' }), 'a countNoun caller renders byte-identically');
});

test('the list draws one ask card + one session card, under the waiting heading', () => {
  const payload = mergedWith([oneAsk({})]);
  const rows = [needYouRow('sess-cli', 'lane 7', 'box-beta')];
  const unit = inbox.ownerAskUnit(payload, rows);
  const html = inbox.renderOwnerAskInbox(payload, { needsYouSessions: rows });
  assert.equal(askCardCount(html), unit.asks, 'one ask card per ask');
  assert.equal(sessionCardCount(html), unit.waiting, 'one session card per uncovered row');
  assert.match(html, />Waiting on you \(1\)</);
  assert.match(html, /data-owner-ask-waiting-heading/);
  // No waiting rows: no heading at all (a caller with no uncovered session is byte-identical to before).
  assert.doesNotMatch(inbox.renderOwnerAskInbox(payload, { needsYouSessions: [] }), /data-owner-ask-waiting-heading/);
});

test('the desktop paint hands the renderer ROWS (title + machine), never a bare id', () => {
  const sessions = [['oss-1', { meta: { titleView: { text: 'example-security', base: 'example-security', prefix: '', source: 'user', rank: 50, fallback: '' }, machineName: 'box-a' } }]];
  let captured = null;
  const realNote = A.noteNeedsYouSessions, realTotal = A.needsYouAskTotal;
  A.noteNeedsYouSessions = (rows) => { captured = rows; };
  A.needsYouAskTotal = () => 1;
  try { A.ownerAskPaintNeedsYouHeader(new Map(), sessions, () => 'waiting'); }
  finally { A.noteNeedsYouSessions = realNote; A.needsYouAskTotal = realTotal; }
  assert.deepEqual(captured, [{ id: 'oss-1', title: 'example-security', meta: { machineName: 'box-a' }, program: null, wait: null, waitingReason: '', statusReason: '', worker: false }]);
  assert.match(inbox.renderOwnerAskInbox(mergedWith([]), { needsYouSessions: captured }),
    /example-security · Open it: CTM can't tell what it needs — reason: unknown · box-a/);
  // Only sessions the surface marked `waiting` are handed over.
  let only = null;
  A.noteNeedsYouSessions = (rows) => { only = rows; };
  A.needsYouAskTotal = () => 0;
  try { A.ownerAskPaintNeedsYouHeader(new Map(), [['a', { meta: { label: 'A' } }], ['b', { meta: { label: 'B' } }]], (id) => (id === 'b' ? 'waiting' : 'idle')); }
  finally { A.noteNeedsYouSessions = realNote; A.needsYouAskTotal = realTotal; }
  assert.deepEqual(only, [{ id: 'b', title: 'B', meta: { machineName: '' }, program: null, wait: null, waitingReason: '', statusReason: '', worker: false }], 'only the waiting row is pushed');
});

test('meta: pill parts equal the section counts over every fixture and 50 random mixes', () => {
  const fixtures = [
    { asks: [], rows: [] },
    { asks: [oneAsk({})], rows: [] },
    { asks: [], rows: [needYouRow('a', 'A', 'box')] },
    { asks: [oneAsk({ id: 'approval:x', sessionId: 'a' })], rows: [needYouRow('a', 'A', 'box')] },
    { asks: [oneAsk({})], rows: [needYouRow('a', 'A', 'box'), needYouRow('b', 'B', 'box')] },
  ];
  for (let i = 0; i < 50; i++) {
    const askN = i % 5, rowN = (i * 7) % 6;
    const asks = []; for (let k = 0; k < askN; k++) asks.push(oneAsk({ id: 'ask:' + i + ':' + k, sessionId: 's:' + i + ':' + k }));
    const rows = []; for (let k = 0; k < rowN; k++) rows.push(needYouRow(k % 3 === 0 ? 's:' + i + ':' + k : 'r:' + i + ':' + k, k % 2 ? 'T' + k : '', 'box'));
    fixtures.push({ asks: asks, rows: rows });
  }
  for (const f of fixtures) {
    const payload = mergedWith(f.asks);
    const unit = inbox.ownerAskUnit(payload, f.rows);
    const html = inbox.renderOwnerAskInbox(payload, { needsYouSessions: f.rows });
    assert.equal(unit.total, unit.asks + unit.waiting, JSON.stringify(f));
    assert.equal(askCardCount(html), unit.asks, 'pill asks == ask cards: ' + JSON.stringify(f));
    assert.equal(sessionCardCount(html), unit.waiting, 'pill waiting == session cards: ' + JSON.stringify(f));
    assert.equal(askCardCount(html) + sessionCardCount(html), unit.total, JSON.stringify(f));
    const label = inbox.ownerAskPillLabel(unit, {});
    if (unit.waiting > 0) assert.ok(label.text.includes(String(unit.waiting)) || unit.asks === 0, 'the waiting count is in the label: ' + label.text);
    if (unit.asks > 0) assert.ok(label.text.includes(String(unit.asks)), 'the ask count is in the label: ' + label.text);
    if (unit.waiting > 0) assert.match(html, new RegExp('Waiting on you \\(' + unit.waiting + '\\)'));
  }
});
