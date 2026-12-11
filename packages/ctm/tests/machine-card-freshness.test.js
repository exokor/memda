'use strict';

// The machine card stops printing three freshness texts ("Showing stats from…", the "stats stale"
// pill at data-el="B7", the "History delayed" chip) and prints ONE freshness line followed by ONE ⓘ
// whose tooltip carries the rest. A row whose manifest this hub never read says "not read yet" —
// a SEEDED stats block is not a read.
//
// The card renders through the shipped builders (machines-view-model.js → machines-card-html.js) in
// plain Node, exactly as public/js/app/machines-page.js and public/m/machines.js call them.

const assert = require('node:assert/strict');
const test = require('node:test');

const VM = require('../public/js/machines-view-model.js');
const CARD = require('../public/js/machines-card-html.js');

const NOW = 1_750_000_000_000;
const STALE_MS = 3 * 60000;
const STALE_AT = NOW - STALE_MS - 1;                       // one millisecond past the shared window
const HISTORY_CACHED = { history: { state: 'cached', lastSampleAt: 500, checkedAt: STALE_AT }, samples: [] };
const HISTORY_LIVE = { history: { state: 'live', lastSampleAt: NOW, checkedAt: NOW }, samples: [] };

/** A registry row as /api/machines serves it: a member card with a stale host sample. */
function memberRow(extra) {
  return Object.assign({
    instanceId: 'box-1',
    displayName: 'Box A',
    url: 'http://192.0.2.2:3456',
    health: 'reachable',
    hostname: 'box-a.example',
    build: { sha: 'abc1234' },
    stats: { checkedAt: STALE_AT, sample: { cpuPct: 10, at: STALE_AT } },
  }, extra || {});
}

/** The member card's HTML, assembled the way the desktop page assembles it. */
function renderCard(row, history, classes) {
  const state = {
    machines: [row],
    histories: { [row.instanceId]: history },
    selfInstanceId: 'self-1',
    selfSettings: { displayName: 'This Mac' },
    self: { latest: { at: NOW } },
  };
  const view = VM.machinesViewModel(VM.machinesFleetFacts(state, NOW));
  const card = view.cards.find((c) => c.self === false);
  assert.ok(card, 'the member row produced a card');
  return CARD.machinesCardShellHtml({
    card, machineId: row.instanceId, health: row.health, name: row.displayName, ariaLabel: 'Machine name',
    favorite: false, cpuSeries: [], memSeries: [], history, store: {}, upgradeUrl: '',
  }, {
    details: CARD.machinesCardDetailsHtml(row, history, (row.stats && row.stats.sample) || null, CARD.machinesCardEls(false), NOW, classes || CARD.MACHINES_CARD_CLASSES),
  });
}

const count = (html, needle) => html.split(needle).length - 1;

test('a stale card renders ONE freshness text and ONE ⓘ — no B7 pill, no "History delayed" chip', () => {
  const row = memberRow({});
  const html = renderCard(row, HISTORY_CACHED);

  assert.equal(count(html, 'Showing stats from '), 1, 'exactly one always-visible freshness text');
  assert.equal(count(html, 'class="machine-info-icon"'), 1, 'exactly one ⓘ');
  assert.equal(count(html, 'role="tooltip"'), 1, 'and exactly one tooltip');
  assert.equal(count(html, 'data-el="B7"'), 0, 'the "stats stale" pill is gone');
  assert.equal(count(html, 'History delayed'), 0, 'the "History delayed" chip is gone');
  assert.equal(count(html, 'machine-history-note'), 0, 'its class is gone with it');
  assert.equal(count(html, 'mpc-stale'), 0, 'nothing on the card borrows the pill styling any more');
});

test('the ⓘ tooltip lists the stats age and the cached chart history', () => {
  const html = renderCard(memberRow({}), HISTORY_CACHED);
  assert.match(html, /<span class="machine-info-tip" id="machine-info-tip-box-1" role="tooltip"><div class="machine-info-line">Stats last read [^<]*<\/div><div class="machine-info-line">Chart history cached through 1970-01-01T00:00:00\.500Z\.<\/div><\/span>/,
    'the tooltip carries the age line then the chart line');
  assert.match(html, /aria-describedby="machine-info-tip-box-1"/, 'the trigger describes itself with the tooltip');
  assert.match(html, /aria-label="2 machine notices"/, 'the label counts the lines');
  // The tooltip is plain text: no markup is built from any row value.
  assert.doesNotMatch(html, /machine-info-tip"[^>]*>[^<]*<script/);
});

test('a fresh row with live history carries no ⓘ at all (nothing to say)', () => {
  const html = renderCard(memberRow({ stats: { checkedAt: NOW - 1000, sample: { cpuPct: 10, at: NOW - 1000 } } }), HISTORY_LIVE);
  assert.equal(count(html, 'machine-info-icon'), 0);
  assert.equal(count(html, 'Showing stats from '), 0);
  assert.match(html, /<span class="mpc-status"/, 'the card still states its own status line');
});

test('build:null + hub:null + hostname:"" + seeded stats reads "Box — not read yet"', () => {
  const row = memberRow({ hostname: '', build: null, hub: null, stats: { seeded: true, checkedAt: STALE_AT, sample: null } });
  const html = renderCard(row, null);
  assert.equal(count(html, 'Box — not read yet'), 1, 'a seeded stats block is NOT a manifest read');
  assert.equal(count(html, 'older version'), 0, 'and the hub never claims "older version" about it');
  assert.match(html, /<div class="machine-info-line">Not read by this hub since it started<\/div>/, 'the tooltip says so in words too');
});

test('a row that DID publish a manifest keeps "older version" (the honest distinction)', () => {
  const html = renderCard(memberRow({ build: null, hub: null, stats: { seeded: false, checkedAt: STALE_AT } }), null);
  assert.equal(count(html, 'Box (older version — update to change its role)'), 1);
  assert.equal(count(html, 'Not read by this hub since it started'), 0);
});

test('the phone surface uses the SAME helper — one ⓘ, no chip', () => {
  const phone = renderCard(memberRow({}), HISTORY_CACHED, CARD.MACHINES_CARD_CLASSES_PHONE);
  assert.equal(count(phone, 'class="machine-info-icon"'), 1, 'the shared helper renders on the phone too');
  assert.equal(count(phone, 'History delayed'), 0);
  assert.equal(count(phone, 'mp-stale'), 0, 'no phone chip survives');
  assert.equal(count(phone, 'Showing stats from '), 1);
});

test('machineHistoryNoteHtml returns the tooltip LINE, never a chip', () => {
  const SHARED = require('../public/js/machine-pool-shared.js');
  assert.equal(SHARED.machineHistoryNoteHtml({ history: { state: 'live', lastSampleAt: NOW } }), '');
  assert.equal(SHARED.machineHistoryNoteHtml(null), '');
  const cached = SHARED.machineHistoryNoteHtml({ history: { state: 'cached', lastSampleAt: 500 } });
  assert.equal(cached, 'Chart history cached through 1970-01-01T00:00:00.500Z.');
  assert.doesNotMatch(cached, /</, 'plain text — the caller places it inside the tooltip');
  assert.doesNotMatch(SHARED.machineHistoryNoteHtml({ history: { state: 'cached', lastSampleAt: 0 } }), /1970/);
});

test('machineInfoIconHtml is the one shared builder: escaped lines, "" when there is nothing to say', () => {
  const SHARED = require('../public/js/machine-pool-shared.js');
  assert.equal(typeof SHARED.machineInfoIconHtml, 'function');
  assert.equal(SHARED.machineInfoIconHtml([]), '');
  assert.equal(SHARED.machineInfoIconHtml(null), '');
  assert.equal(SHARED.machineInfoIconHtml(['', null]), '');
  const html = SHARED.machineInfoIconHtml(['<img src=x onerror=alert(1)>'], { id: 'tip-x', label: '1 machine notice' });
  assert.match(html, /<span class="machine-info"><button type="button" class="machine-info-icon" aria-describedby="tip-x" aria-label="1 machine notice">ⓘ<\/button>/);
  assert.match(html, /<span class="machine-info-tip" id="tip-x" role="tooltip"><div class="machine-info-line">&lt;img src=x onerror=alert\(1\)&gt;<\/div><\/span><\/span>/);
  assert.doesNotMatch(html, /<img/, 'a machine name can never introduce markup');
  // The default label is the line count, pluralised.
  assert.match(SHARED.machineInfoIconHtml(['a', 'b']), /aria-label="2 machine notices"/);
  assert.match(SHARED.machineInfoIconHtml(['a']), /aria-label="1 machine notice"/);
});

// ── Correction (lead browser check, defects 1 + 2): the ONE shared tooltip watcher ───────────
// `position: absolute; top:100%; right:0` ran the tooltip off the viewport — off the LEFT edge on the
// machine card, clipped at the bottom by the sidebar in the Recent Sessions header — and the Escape
// handler dismissed EVERY `.machine-info` in the document, so other cards could not show their tooltip
// on focus until the pointer left. Both are the shared watcher's job now; its math and its scoping are
// pinned here. The watcher itself is exercised against a two-card fake document.

function classListOf() {
  const set = new Set();
  return { set, add: (name) => set.add(name), remove: (name) => set.delete(name), contains: (name) => set.has(name) };
}

/** A document with two machine cards — only what the watcher touches (no jsdom in this repo). */
function tipDom(options) {
  const hoveredB = !!(options && options.hoveredB);
  const listeners = {};
  const listenerCount = {};
  const doc = {
    activeElement: null,
    defaultView: { innerWidth: 1200, innerHeight: 800 },
    listeners,
    listenerCount,
    addEventListener(type, handler) {
      const key = String(type);
      listeners[key] = handler;
      listenerCount[key] = (listenerCount[key] || 0) + 1;
    },
    querySelectorAll: () => [cardA.box, cardB.box],
  };
  const makeCard = (rect, hovered) => {
    const tip = {
      // A real CSSStyleDeclaration reads back '' for an unset property, so the positioner's
      // "remember, measure, put it back" pass is exercised the way the browser behaves.
      style: { display: '', visibility: '' },
      attrs: {},
      setAttribute(key, value) { this.attrs[key] = String(value); },
      getBoundingClientRect: () => ({ width: 300, height: 40, left: 0, top: 0, right: 300, bottom: 40 }),
    };
    const btn = { getBoundingClientRect: () => rect };
    const box = {
      className: 'machine-info',
      classList: classListOf(),
      ownerDocument: doc,
      querySelector: (sel) => (sel === '.machine-info-tip' ? tip : (sel === '.machine-info-icon' ? btn : null)),
      contains: (node) => node === btn || node === tip,
      matches: () => hovered,
    };
    return { box, btn, tip, target: { closest: () => box } };
  };
  // Card A is the machine card's ⓘ at the far LEFT of its row (the reported clipping); card B is a
  // trigger flush against the right edge.
  const cardA = makeCard({ left: -40, top: 300, right: -20, bottom: 318 }, false);
  const cardB = makeCard({ left: 1180, top: 300, right: 1200, bottom: 318 }, hoveredB);
  return { doc, a: cardA, b: cardB };
}

test('correction: the placement math keeps the tooltip 8px inside the viewport and flips above when it must', () => {
  const SHARED = require('../public/js/machine-pool-shared.js');
  const vp = { width: 1200, height: 800 };
  const tip = { width: 300, height: 40 };
  // Room to the right and below: left-aligned with the trigger, 4px under it.
  assert.deepEqual(SHARED.machineInfoTipPlacement({ left: 100, top: 50, right: 120, bottom: 68 }, tip, vp),
    { left: 100, top: 72, placement: 'below' });
  // A trigger at the right edge pulls the tooltip back so its right edge keeps the margin (1200-300-8).
  assert.deepEqual(SHARED.machineInfoTipPlacement({ left: 1195, top: 50, right: 1215, bottom: 68 }, tip, vp),
    { left: 892, top: 72, placement: 'below' });
  // A trigger off the LEFT edge (the machine card's ⓘ — the reported clipping) never starts before the margin.
  assert.equal(SHARED.machineInfoTipPlacement({ left: -240, top: 50, right: -220, bottom: 68 }, tip, vp).left, 8);
  // No room below (the sidebar footer): it flips above the icon instead of being cut off.
  assert.deepEqual(SHARED.machineInfoTipPlacement({ left: 100, top: 760, right: 120, bottom: 778 }, tip, vp),
    { left: 100, top: 716, placement: 'above' });
  // Nowhere to flip (taller than the window): the top is still clamped inside the viewport, never negative.
  assert.equal(SHARED.machineInfoTipPlacement({ left: 100, top: 4, right: 120, bottom: 22 }, { width: 300, height: 900 }, vp).top, 8);
  // Wider than the viewport: the LEFT edge stays visible rather than the right.
  assert.equal(SHARED.machineInfoTipPlacement({ left: 100, top: 10, right: 120, bottom: 28 }, { width: 900, height: 40 }, { width: 400, height: 800 }).left, 8);
  // An unknown viewport (0) clamps nothing and still returns numbers.
  assert.deepEqual(SHARED.machineInfoTipPlacement({ left: 12, top: 5, right: 30, bottom: 23 }, { width: 0, height: 0 }, { width: 0, height: 0 }),
    { left: 12, top: 27, placement: 'below' });
  assert.equal(SHARED.MACHINE_INFO_TIP_MARGIN, 8);
});

test('correction: opening the tooltip sets viewport-clamped fixed coordinates, once per document', () => {
  const SHARED = require('../public/js/machine-pool-shared.js');
  const d = tipDom();
  SHARED.machineInfoTipWatch(d.doc);
  SHARED.machineInfoTipWatch(d.doc);   // a re-render (or the second surface) must never stack listeners
  assert.deepEqual(Object.keys(d.doc.listenerCount).sort(), ['focusin', 'focusout', 'keydown', 'mouseout', 'mouseover']);
  assert.ok(Object.values(d.doc.listenerCount).every((count) => count === 1), 'one listener per event type');

  d.doc.listeners.mouseover({ target: d.a.target });
  assert.equal(d.a.tip.style.left, '8px', 'a card-edge trigger clamps to the 8px margin');
  assert.equal(d.a.tip.style.top, '322px', '4px under the trigger');
  assert.equal(d.a.tip.attrs['data-placement'], 'below');
  assert.equal(d.a.tip.style.display, '', 'JS sets coordinates only — the CSS :hover rule decides visibility');
  assert.equal(d.a.tip.style.visibility, '', 'and the measuring pass is handed back');

  d.doc.listeners.focusin({ target: d.b.target });
  assert.equal(d.b.tip.style.left, '892px', 'keyboard focus places it too');
  assert.equal(d.a.tip.style.left, '8px', 'the other card keeps its own coordinates');
});

test('correction: Escape dismisses only the wrapper the reader is ON, and leaving it releases it', () => {
  const SHARED = require('../public/js/machine-pool-shared.js');
  const DISMISSED = SHARED.MACHINE_INFO_DISMISSED_CLASS;
  assert.equal(DISMISSED, 'machine-info-dismissed');

  // The reader's focus is inside card B: Escape hides card B and NOTHING else.
  const focused = tipDom();
  SHARED.machineInfoTipWatch(focused.doc);
  focused.doc.activeElement = focused.b.target;
  focused.doc.listeners.keydown({ key: 'Enter' });
  assert.equal(focused.b.box.classList.contains(DISMISSED), false, 'only Escape dismisses');
  focused.doc.listeners.keydown({ key: 'Escape' });
  assert.equal(focused.b.box.classList.contains(DISMISSED), true);
  assert.equal(focused.a.box.classList.contains(DISMISSED), false, 'the card the reader is not on is untouched');

  // Leaving the wrapper releases it — and moving onto the tooltip itself (WCAG 1.4.13) does not.
  focused.doc.listeners.focusout({ target: focused.b.target, relatedTarget: null });
  assert.equal(focused.b.box.classList.contains(DISMISSED), false, 'focusout releases it');
  focused.b.box.classList.add(DISMISSED);
  focused.doc.listeners.mouseout({ target: focused.b.target, relatedTarget: focused.b.tip });
  assert.equal(focused.b.box.classList.contains(DISMISSED), true, 'the pointer may travel onto the text');
  focused.doc.listeners.mouseout({ target: focused.b.target, relatedTarget: focused.a.target });
  assert.equal(focused.b.box.classList.contains(DISMISSED), false, 'mouseleave releases it');

  // A hover-opened tooltip has no focus to key off: the hovered wrapper is "the open one".
  const hovered = tipDom({ hoveredB: true });
  SHARED.machineInfoTipWatch(hovered.doc);
  hovered.doc.listeners.keydown({ key: 'Escape' });
  assert.equal(hovered.b.box.classList.contains(DISMISSED), true);
  assert.equal(hovered.a.box.classList.contains(DISMISSED), false);

  // Nothing hovered, nothing focused: Escape is a no-op, never a document-wide sweep.
  const idle = tipDom();
  SHARED.machineInfoTipWatch(idle.doc);
  idle.doc.listeners.keydown({ key: 'Escape' });
  assert.equal(idle.a.box.classList.contains(DISMISSED), false);
  assert.equal(idle.b.box.classList.contains(DISMISSED), false);
});

test('correction: the three renderers install no listener of their own (one watcher, one place)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  for (const rel of ['public/js/core/recent-machine-source.js', 'public/js/machines-card-html.js']) {
    assert.doesNotMatch(read(rel), /addEventListener/, rel + ' leaves placement/Escape to the shared watcher');
  }
  // …and the shared watcher ships the two functions both surfaces (and this file) rely on.
  const SHARED = require('../public/js/machine-pool-shared.js');
  assert.equal(typeof SHARED.machineInfoTipPlacement, 'function');
  assert.equal(typeof SHARED.machineInfoTipWatch, 'function');
});
