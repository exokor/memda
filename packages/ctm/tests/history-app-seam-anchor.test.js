'use strict';

// joinSeamPage's wiring of the painted anchor -- the case-A
// shape end to end, every refusal reason (each one byte-identical to today's landing), the landings it must NOT touch, and the
// two beacon fields the cut record and joinDiag gained. The rule itself is unit-tested in tests/row-join-anchor.test.js; the
// harness here is the joinSeamPage one (the raw page body in, the joined landing out), with a stub controller for the two
// cut-record assertions.

const test = require('node:test');
const assert = require('node:assert/strict');
const PaintedRows = require('../public/js/history-painted-rows');
const RowJoin = require('../public/js/row-join');
const HistoryAppSeam = require('../public/js/history-app-seam');
const Pages = require('../public/js/history-transcript-pages');

const plain = (v) => JSON.parse(JSON.stringify(v));
const TOP = 130;
const FROM = 100;
const ANCHOR = '⏺ Rebuilt. The sample job reported a done state and then a clean state, so I am confirming it is actually serving and checking the health endpoint (a carried-over check):';

// The shortened case: the transcript's own tail (a prompt, filler, the anchor narration row, then blank / tool summary /
// blank -- what the transcript holds for a block Claude's fullscreen screen expands), the row the live screen's foreign rows came
// from, and the final answer. `a` = 4, findJoin's cut = 8, so rows 5..7 between them owe no words.
function caseRows() {
  return [
    'prompt row: rebuild the sample index and run its parity check first', // 0 prompt
    'filler row one of the transcript, long enough to vote', // 1 text
    'filler row two of the transcript, long enough to vote', // 2 text
    'filler row three of the transcript, long enough to vote', // 3 text
    ANCHOR, // 4 text  <- a
    '', // 5 blank
    '  Ran 4 shell commands', // 6 tool
    '', // 7 blank
    'RUN mkdir -p /srv chown 1024:1024 USER 1024', // 8 text  <- findJoin's cut
    '⏺ The sample service is rebuilt and serving, and I am checking the rest of the checklist now.', // 9
    '⏺ Second answer row of the final answer, long enough to be evidence.', // 10
    '⏺ Third answer row of the final answer, long enough to be evidence.', // 11
    '⏺ Fourth answer row of the final answer, long enough to be evidence.', // 12
  ];
}
const caseKinds = () => ['prompt', 'text', 'text', 'text', 'text', 'blank', 'tool', 'blank', 'text', 'text', 'text', 'text', 'text'];
// The live screen: three rows the transcript never wrote (the expanded form of the block it collapsed), a blank, then T[9..].
const caseLive = (T) => ['RUN mkdir -p /srv', 'chown 1024:1024', 'USER 1024', '', T[9], T[10], T[11], T[12]];
// The painted store's rows [from, top): unrelated rows with ONE of them the anchor row (at from + 4).
function casePainted(top, from) {
  const rows = Array.from({ length: top - from }, (_, i) => `painted store row ${i} of the session, unrelated text`);
  rows[4] = ANCHOR;
  return rows;
}

// The store, the raw page body and the live rows for one landing. A spec: { rows, kinds, live, painted, top, from, breaks, noItems,
// rowsOfHole }. `noItems` = an older host (no kinds on the wire); `rowsOfHole` = an absolute painted index the store answers as
// undefined (the store's own contract keeps [contiguousFrom, top) resident, so this is how a wider caller's range is exercised).
function prepare(sid, spec) {
  const top = spec.top === undefined ? TOP : spec.top;
  const from = spec.from === undefined ? FROM : spec.from;
  const rows = spec.painted === undefined ? casePainted(top, from) : spec.painted;
  PaintedRows.drop(sid);
  PaintedRows.noteFrame({ id: sid }, { epoch: 4, top, pinned: 0, floor: 0, from, rows, breaks: spec.breaks || [] });
  const items = spec.noItems ? undefined : spec.rows.map((r, i) => ({ id: `r:${i}`, kind: spec.kinds[i] }));
  return { rawBody: { ok: true, rows: spec.rows, items, olderCursor: 'oc', newerCursor: null, reachedStart: false }, live: spec.live };
}
// Swap the join module's anchor function (the same global-swap seam the meta test uses for findJoin), so the landing can be
// read BOTH ways: with the rule refused by a stub (today's landing byte for byte) and with the real one.
function withAnchor(stub, fn) {
  if (!stub) return fn();
  const before = globalThis.RowJoin;
  globalThis.RowJoin = Object.freeze(Object.assign({}, RowJoin, { anchorPaintedTail: stub }));
  try { return fn(); } finally { if (before === undefined) delete globalThis.RowJoin; else globalThis.RowJoin = before; }
}
function landing(sid, spec, stub) {
  const p = prepare(sid, spec);
  const beforeStore = globalThis.HistoryPaintedRows;
  if (spec.rowsOfHole !== undefined) {
    globalThis.HistoryPaintedRows = Object.freeze(Object.assign({}, PaintedRows, {
      rowsOf: (s, from, to) => { const out = PaintedRows.rowsOf(s, from, to); const at = spec.rowsOfHole - from; if (at >= 0 && at < out.length) out[at] = undefined; return out; },
    }));
  }
  try {
    return withAnchor(stub, () => HistoryAppSeam.joinSeamPage({ sessionId: sid, _transcriptModel: null }, p.rawBody, p.live, { fresh: true }));
  } finally {
    if (beforeStore === undefined) delete globalThis.HistoryPaintedRows; else globalThis.HistoryPaintedRows = beforeStore;
    PaintedRows.drop(sid);
  }
}

test('a live proof keeps the painted rows back to the anchor row -- join = p + 1, cut = a + 1, hidden counts the rest', () => {
  const spec = { rows: caseRows(), kinds: caseKinds(), live: caseLive(caseRows()) };
  const sid = 'ac1a';
  const joined = landing(sid, spec);
  assert.deepEqual(plain(joined.anchor), { ok: true, cut: 5, join: 105, anchored: 25, anchorRow: 4 });
  assert.equal(joined.painted.join, 105, 'the painted join is the anchor row + 1');
  assert.equal(joined.cutRow, 5, 'the transcript cut is a + 1');
  assert.equal(joined.join.hidden, spec.rows.length - 5, 'hidden counts the rows the painted region replaces');
  assert.equal(joined.join.kind, 'proven');
  assert.equal(joined.join.cut, 5);
  // Kind, by, run and verified are findJoin's own, unchanged
  const found = PaintedRows.findJoin({ transcriptRows: spec.rows, transcriptKinds: spec.kinds, painted: { from: FROM, rows: casePainted(TOP, FROM) }, liveRows: spec.live, appBelow: 0 });
  assert.deepEqual([found.kind, found.by, found.cut, found.index, found.run], ['proven', 'words', 8, TOP, 4], 'without the anchor the painted join is top and every painted row is dropped');
  assert.deepEqual([joined.join.by, joined.join.run, joined.join.verified], [found.by, found.run, true]);
});

// One refusal per test. For each: the rule triggered (a live proof with a painted state), the reason is the one it names, and the
// landing's join / painted / cutRow deep-equal the pre-change landing, taken from the same input with the rule stubbed to refuse.
function expectRefusal(sid, spec) {
  const baseline = landing(sid, spec, () => ({ ok: false, why: 'stub' }));
  const real = landing(sid, spec);
  assert.equal(baseline.anchor.why, 'stub', `${sid}: the stub refused, so the baseline is today's landing`);
  assert.equal(baseline.join.kind, 'proven', `${sid}: a live proof is required`);
  assert.ok(baseline.join.index >= TOP, `${sid}: the proof is on the LIVE screen (index >= top)`);
  assert.equal(real.anchor.ok, false, `${sid}: refused`);
  assert.equal(real.anchor.why, spec.why, `${sid}: the reason`);
  assert.deepEqual(plain(real.join), plain(baseline.join), `${sid}: the join is byte-identical to today's`);
  assert.deepEqual(plain(real.painted), plain(baseline.painted), `${sid}: and so is the painted region`);
  assert.equal(real.cutRow, baseline.cutRow, `${sid}: and so is the transcript cut`);
}

test('an older host sends no kinds at all -- no-evidence, landing unchanged', () => {
  expectRefusal('ac1b-old-host', { rows: caseRows(), kinds: null, noItems: true, live: caseLive(caseRows()), why: 'no-evidence' });
});

test('every row above the cut is tool/chrome/blank -- no-evidence, landing unchanged', () => {
  const kinds = ['tool', 'blank', 'chrome', 'blank', 'tool', 'blank', 'tool', 'blank', 'text', 'text', 'text', 'text', 'text'];
  expectRefusal('ac1b-no-evidence', { rows: caseRows(), kinds, live: caseLive(caseRows()), why: 'no-evidence' });
});

test('the anchor row is under RUN_MIN_CHARS -- short, landing unchanged', () => {
  const rows = caseRows();
  rows[4] = 'short ⏺ ok';
  expectRefusal('ac1b-short', { rows, kinds: caseKinds(), live: caseLive(rows), why: 'short' });
});

test('the anchor row occurs twice in the transcript -- t-not-unique, landing unchanged', () => {
  const rows = caseRows();
  rows[1] = ANCHOR;
  expectRefusal('ac1b-t-not-unique', { rows, kinds: caseKinds(), live: caseLive(rows), why: 't-not-unique' });
});

test('no resident painted row equals the anchor row -- p-absent, landing unchanged', () => {
  expectRefusal('ac1b-p-absent', { rows: caseRows(), kinds: caseKinds(), live: caseLive(caseRows()), painted: casePainted(TOP, FROM).map((r) => (r === ANCHOR ? 'painted store row 4 of the session, unrelated text' : r)), why: 'p-absent' });
});

test('two painted rows equal the anchor row -- p-not-unique, landing unchanged', () => {
  const painted = casePainted(TOP, FROM);
  painted[9] = ANCHOR;
  expectRefusal('ac1b-p-not-unique', { rows: caseRows(), kinds: caseKinds(), live: caseLive(caseRows()), painted, why: 'p-not-unique' });
});

test('no hit and a non-resident entry in the range -- holes, landing unchanged', () => {
  const painted = casePainted(TOP, FROM).map((r) => (r === ANCHOR ? 'painted store row 4 of the session, unrelated text' : r));
  expectRefusal('ac1b-holes', { rows: caseRows(), kinds: caseKinds(), live: caseLive(caseRows()), painted, rowsOfHole: 110, why: 'holes' });
});

test('a stretch boundary inside the kept range -- break, landing unchanged', () => {
  expectRefusal('ac1b-break', { rows: caseRows(), kinds: caseKinds(), live: caseLive(caseRows()), breaks: [{ at: 110, reason: 'gapBreak' }], why: 'break' });
});

test('a kept painted row equals another evidence row -- dup, landing unchanged', () => {
  const rows = caseRows();
  const painted = casePainted(TOP, FROM);
  painted[10] = rows[10];
  expectRefusal('ac1b-dup', { rows, kinds: caseKinds(), live: caseLive(rows), painted, why: 'dup' });
});

test('a painted-twin proof, an overlap and a none landing never call the anchor', () => {
  let calls = 0;
  const counting = (args) => { calls += 1; return RowJoin.anchorPaintedTail(args); };
  const rows = Array.from({ length: 30 }, (_, i) => `transcript row ${i} of the session, long enough to vote`);
  const kinds = rows.map(() => 'text');
  // (i) a painted twin: the painted rows ARE transcript rows, so findJoin proves BELOW top (index 57 < top 60)
  const twin = landing('ac1c-twin', { rows, kinds, live: Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`), painted: rows.slice(20, 30), top: 60, from: 50 }, counting);
  assert.equal(twin.join.kind, 'proven');
  assert.equal(twin.join.index, 57);
  assert.equal(twin.anchor, null);
  assert.equal(calls, 0);
  // (ii) an overlap: nothing the transcript covers above the twin, so the divider counts the repeated rows
  const overlap = landing('ac1c-overlap', { rows, kinds, live: ['unrelated live a with enough characters', 'unrelated live b with enough characters', '', ...rows.slice(20, 30)], painted: Array.from({ length: 10 }, (_, i) => `painted row ${i} with enough characters`), top: 60, from: 50 }, counting);
  assert.equal(overlap.join.kind, 'overlap');
  assert.equal(overlap.anchor, null);
  assert.equal(calls, 0);
  // (iii) a none: no proof at all (the live rows hold words the transcript window never wrote)
  const none = landing('ac1c-none', { rows, kinds, live: ['a row the transcript does not hold at all, long enough', ''], painted: casePainted(TOP, FROM) }, counting);
  assert.equal(none.join.kind, 'none');
  assert.equal(none.anchor, null);
  assert.equal(calls, 0, 'anchorPaintedTail is never called off a live proof');
});

// The two cut-record fields, through landSeamPage. A minimal controller: the scroller is resolved through globalThis first
// (history-app-seam.js:49), so a stub keeps the DOM out of this file; nothing else the landing calls is stubbed.
function controller(sid, t) {
  const before = globalThis.HistoryScroller;
  globalThis.HistoryScroller = {
    REST_EPSILON: 0.5, isAtRest: () => true, isMounted: () => false, unmountScroller() {}, applyClip() {},
    captureAnchor: () => null, anchoredScrollTop: () => 0, neededRowWindow: () => ({ topRow: 0, bottomRow: 0 }),
    applyAnchor() {}, restOf: () => 0, scheduleFetchAhead() {},
  };
  t.after(() => { if (before === undefined) delete globalThis.HistoryScroller; else globalThis.HistoryScroller = before; });
  return { sessionId: sid, _generation: 1, _transcriptModel: Pages.createModel({ pageRows: 25 }), _transcriptAborters: new Map(), _renderTranscript() {}, _paintedResume: null };
}

test('the cut record carries anchored/anchorWhy, and joinDiag publishes them as joinAnchored/joinAnchorWhy', (t) => {
  // (i) an anchored landing
  const rows = caseRows();
  const spec = { rows, kinds: caseKinds(), live: caseLive(rows) };
  const p = prepare('ac1e-anchored', spec);
  const anchored = HistoryAppSeam.joinSeamPage({ sessionId: 'ac1e-anchored', _transcriptModel: null }, p.rawBody, p.live, { fresh: true });
  const ca = controller('ac1e-anchored', t);
  HistoryAppSeam.landSeamPage(ca, p.rawBody, { reason: 'entry', joined: anchored });
  assert.equal(ca._continuousCut.anchored, 25);
  assert.equal(ca._continuousCut.anchorWhy, null);
  assert.equal(ca._continuousCut.cut, 5);
  assert.equal(ca._continuousCut.hidden, rows.length - 5);
  assert.equal(ca._continuousCut.kind, 'proven');
  const da = HistoryAppSeam.joinDiag(ca);
  assert.equal(da.joinAnchored, 25);
  assert.equal(da.joinAnchorWhy, null);
  assert.equal(da.joinHidden, rows.length - 5);
  assert.equal(da.joinKind, 'proven');

  // (ii) a refused one: anchored 0 and the reason (the landing itself is today's)
  const shortRows = caseRows();
  shortRows[4] = 'short ⏺ ok';
  const ps = prepare('ac1e-refused', { rows: shortRows, kinds: caseKinds(), live: caseLive(shortRows) });
  const refused = HistoryAppSeam.joinSeamPage({ sessionId: 'ac1e-refused', _transcriptModel: null }, ps.rawBody, ps.live, { fresh: true });
  assert.equal(refused.anchor.why, 'short');
  const cr = controller('ac1e-refused', t);
  HistoryAppSeam.landSeamPage(cr, ps.rawBody, { reason: 'entry', joined: refused });
  assert.equal(cr._continuousCut.anchored, 0);
  assert.equal(cr._continuousCut.anchorWhy, 'short');
  assert.equal(cr._continuousCut.cut, 8, 'the cut is findJoin\'s own');
  const dr = HistoryAppSeam.joinDiag(cr);
  assert.equal(dr.joinAnchored, 0);
  assert.equal(dr.joinAnchorWhy, 'short');

  // (iii) the rule did not trigger (no painted state): neither key is written and joinDiag reports null
  const offline = HistoryAppSeam.joinSeamPage({ sessionId: 'ac1e-none', _transcriptModel: null }, { ok: true, rows, items: rows.map((r, i) => ({ id: `r:${i}`, kind: caseKinds()[i] })), olderCursor: null, newerCursor: null, reachedStart: true }, caseLive(rows), { fresh: true });
  assert.equal(offline.anchor, null);
  const cn = controller('ac1e-none', t);
  HistoryAppSeam.landSeamPage(cn, { ok: true, rows, items: rows.map((r, i) => ({ id: `r:${i}`, kind: caseKinds()[i] })), olderCursor: null, newerCursor: null, reachedStart: true }, { reason: 'entry', joined: offline });
  assert.equal('anchored' in cn._continuousCut, false);
  assert.equal('anchorWhy' in cn._continuousCut, false);
  const dn = HistoryAppSeam.joinDiag(cn);
  assert.equal(dn.joinAnchored, null);
  assert.equal(dn.joinAnchorWhy, null);
});

// The ONE history-seam-band beacon per seam landing. The
// controller is the stub plus the two callbacks the beacon reads -- a recording `sendDiag` and a `getLive` that answers the live
// terminal -- and a render that leaves a real band hash on the record (the real renderTranscript writes bandLastHash/bandContentRows;
// this file keeps the DOM out, so the stub record stands in for it).
function beaconController(t, sid, opts) {
  const o = opts || {};
  const c = controller(sid, t);
  const diags = [];
  c.sendDiag = (details, event) => diags.push({ details, event });
  c.getLive = () => (o.live === undefined ? { term: { rows: 44 } } : o.live);
  c._renderTranscript = () => { c._renderDiagnostics = o.record === undefined ? { bandLastHash: RowJoin.hashRow('last content row drawn'), bandContentRows: 7 } : o.record; };
  return { c, diags };
}
const BAND_KEYS = ['reason', 'joinKind', 'joinBy', 'cut', 'tLen', 'cutPrevHash', 'bandLastHash', 'bandContentRows', 'liveFirstHash', 'liveRowsUsed', 'liveTermRows', 'appRows', 'paintedFrom', 'paintedTop'];

test('exactly ONE history-seam-band diag per landing, with the expected key set and row hashes only', (t) => {
  const rows = caseRows();
  const spec = { rows, kinds: caseKinds(), live: caseLive(rows) };
  const p = prepare('ac0a', spec);
  const joined = HistoryAppSeam.joinSeamPage({ sessionId: 'ac0a', _transcriptModel: null }, p.rawBody, p.live, { fresh: true });
  const { c, diags } = beaconController(t, 'ac0a');
  HistoryAppSeam.landSeamPage(c, p.rawBody, { reason: 'entry', joined });
  assert.equal(diags.length, 1, 'one beacon per landing, even though this landing renders twice (painted rows)');
  const { details, event } = diags[0];
  assert.equal(event, 'history-seam-band');
  assert.deepEqual(Object.keys(details).sort(), BAND_KEYS.slice().sort());
  for (const k of ['cutPrevHash', 'bandLastHash', 'liveFirstHash']) assert.match(details[k], /^[0-9a-f]{8}$/);
  assert.equal(details.cutPrevHash, RowJoin.hashRow(rows[joined.join.cut - 1]), 'the transcript row the (anchored) cut names is hashed');
  assert.equal(details.liveFirstHash, RowJoin.hashRow(p.live[0]), 'and the first live row the join used');
  assert.equal(details.cut, joined.join.cut);
  assert.equal(details.tLen, rows.length);
  assert.equal(details.liveRowsUsed, p.live.length);
  assert.equal(details.liveTermRows, 44);
  assert.equal(details.appRows, null, 'no store field carries an app row count today (emit null)');
  assert.equal(details.paintedFrom, joined.from);
  assert.equal(details.paintedTop, joined.painted.top);
  assert.equal(details.reason, 'entry');
  assert.equal(details.joinKind, 'proven');
  assert.equal(details.joinBy, 'words');
  // exactly one per landing: a second, independent landing beacons once more
  const p2 = prepare('ac0a-2', spec);
  const joined2 = HistoryAppSeam.joinSeamPage({ sessionId: 'ac0a-2', _transcriptModel: null }, p2.rawBody, p2.live, { fresh: true });
  const b2 = beaconController(t, 'ac0a-2');
  HistoryAppSeam.landSeamPage(b2.c, p2.rawBody, { reason: 'entry', joined: joined2 });
  assert.equal(b2.diags.length, 1);
});

test('with no live rows and no store state the beacon still fires once, with the unanswerable fields null', (t) => {
  const rows = caseRows();
  PaintedRows.drop('ac0a-null');
  const rawBody = { ok: true, rows, items: rows.map((r, i) => ({ id: `r:${i}`, kind: caseKinds()[i] })), olderCursor: null, newerCursor: null, reachedStart: true };
  const joined = HistoryAppSeam.joinSeamPage({ sessionId: 'ac0a-null', _transcriptModel: null }, rawBody, [], { fresh: true });
  assert.equal(joined.painted, null, 'no store state -> no painted region');
  const { c, diags } = beaconController(t, 'ac0a-null', { live: null, record: null });
  HistoryAppSeam.landSeamPage(c, rawBody, { reason: 'rejoin', joined });
  assert.equal(diags.length, 1);
  const { details } = diags[0];
  assert.equal(details.liveFirstHash, null, 'no live rows -> no first-row hash');
  assert.equal(details.liveRowsUsed, 0);
  assert.equal(details.liveTermRows, null, 'getLive answered nothing -> null, never a guessed number');
  assert.equal(details.bandLastHash, null, 'no render record -> no band hash');
  assert.equal(details.bandContentRows, null);
  assert.equal(details.paintedTop, null, 'no painted state -> null (the store never answered)');
  assert.equal(details.reason, 'rejoin');
});

test('no beacon value is a string longer than 16 characters -- row text never leaves the client', (t) => {
  const rows = caseRows();
  const p = prepare('ac0c', { rows, kinds: caseKinds(), live: caseLive(rows) });
  const joined = HistoryAppSeam.joinSeamPage({ sessionId: 'ac0c', _transcriptModel: null }, p.rawBody, p.live, { fresh: true });
  const { c, diags } = beaconController(t, 'ac0c');
  HistoryAppSeam.landSeamPage(c, p.rawBody, { reason: 'entry', joined });
  assert.equal(diags.length, 1);
  for (const [k, v] of Object.entries(diags[0].details)) if (typeof v === 'string') assert.ok(v.length <= 16, `${k} carries ${v.length} characters`);
});

test('joinDiag keeps its own fields and stays under the 32-key passthrough cap on the anchored landing', (t) => {
  const rows = caseRows();
  const p = prepare('ac0d', { rows, kinds: caseKinds(), live: caseLive(rows) });
  const joined = HistoryAppSeam.joinSeamPage({ sessionId: 'ac0d', _transcriptModel: null }, p.rawBody, p.live, { fresh: true });
  const { c } = beaconController(t, 'ac0d');
  HistoryAppSeam.landSeamPage(c, p.rawBody, { reason: 'entry', joined });
  const d = HistoryAppSeam.joinDiag(c);
  assert.ok(Object.values(d).filter((v) => v !== null).length <= 32, 'the crossing beacon stays under the generic passthrough cap');
  // the join fields the crossing beacon carried before are all still there, unchanged
  for (const k of ['joinKind', 'joinVerified', 'joinHidden', 'joinAnchored', 'joinAnchorWhy', 'joinDup', 'joinBlk', 'joinWhy']) assert.ok(k in d, `${k} is still published`);
  assert.equal(d.joinKind, 'proven');
  assert.equal(d.joinAnchored, 25);
  assert.equal(d.joinAnchorWhy, null);
});

// ===========================================================================
// The reader's ONE extent write
// (setSpacerHeightAnchored) is anchored, so a render that SHRINKS the band -- the shape that let the browser clamp scrollTop
// under the reader and produced the reported jump -- now moves the reader itself, deterministically, and names the commit.
//
// The harness below is COPIED from tests/history-app-seam.test.js (that file is size-frozen): the same hand-rolled element
// tree, the same vm-loaded history-scroller.js, the same pane stand-in -- plus one addition, a scrollTop getter that
// clamps on READ the way a browser does once a reflow has shrunk the band under the reader.
// ===========================================================================
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const HistoryPageFetch = require('../public/js/history-page-fetch');
const { renderTranscript, landSeamPage, resetContinuous } = HistoryAppSeam;

// Every row carries a marker no beacon field may ever hold and enough characters to vote if a join ever looked at them.
const rowLine = (i, tag) => `${tag || 'line'} ${String(i).padStart(4, '0')} of the transcript, long enough to vote`;
const rowLines = (n, tag) => Array.from({ length: n }, (_, i) => rowLine(i, tag));
const pageBody = (n, tag) => ({ ok: true, rows: rowLines(n, tag), olderCursor: 'oc-' + (tag || 'line'), newerCursor: null, reachedStart: false });

function fakeEl(tag) {
  const listeners = {};
  const el = {
    tagName: tag, style: {}, dataset: {}, children: [], parentNode: null, className: '', tabIndex: 0, _listeners: listeners,
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    removeChild(child) { const at = el.children.indexOf(child); if (at >= 0) el.children.splice(at, 1); child.parentNode = null; },
    addEventListener(type, fn, capture) { (listeners[type] = listeners[type] || []).push({ fn, capture: !!capture }); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((l) => l.fn !== fn); },
    focus() { el._focused = true; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      for (const child of el.children) {
        if (child.className === cls) return child;
        const deep = child.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    },
    fire(type, ev) { for (const l of (listeners[type] || []).slice()) l.fn(ev); },
  };
  return el;
}

// The module installs its gesture listeners on `scroller.ownerDocument || document`;
// the fake pane's scroller has no ownerDocument, so they land here. add/remove are counted, and `fire` dispatches to exactly
// the listeners a real document would offer.
function fakeDocument() {
  const listeners = {};
  const doc = {
    _added: 0, _removed: 0, _listeners: listeners,
    createElement: (tag) => fakeEl(tag),
    addEventListener(type, fn, opts) { doc._added += 1; (listeners[type] = listeners[type] || []).push({ fn, opts }); },
    removeEventListener(type, fn) {
      const list = listeners[type] || [];
      const at = list.findIndex((l) => l.fn === fn);
      if (at < 0) return;
      list.splice(at, 1);
      doc._removed += 1;
    },
    fire(type, ev) { for (const l of (listeners[type] || []).slice()) l.fn(ev); },
    count() { return Object.values(listeners).reduce((n, l) => n + l.length, 0); },
  };
  return doc;
}

// Time: `Date` inside the vm is the CONTEXT's own intrinsic, so a stub on this realm's Date cannot reach the module. The box
// therefore gets an explicit Date whose now() answers the caller's clock (history-scroller.js reads nothing else off Date --
// every layout-move decision is a pair of timestamps).
function vmDate(nowFn) {
  class BoxDate extends Date { static now() { return nowFn(); } }
  return BoxDate;
}

function loadScroller(opts) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8');
  const box = Object.assign({
    console, document: fakeDocument(), Date: vmDate((opts && opts.now) || Date.now),
    setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a), // resolved per call so node's mock timers apply
    HistoryTranscriptPages: Pages, HistoryAppSeam, HistoryPageFetch,
  });
  vm.createContext(box);
  vm.runInContext(source, box, { filename: 'history-scroller.js' });
  return { HS: box.HistoryScroller, box };
}

// A live pane: container > .ctm-term-scroller (browser scroll clamping) > .xterm.
const paneOwners = new WeakMap();
function paneRestorer(t, restore) {
  const owner = paneOwners.get(t);
  assert.ok(owner, 'a stateful pane must register ownership before its restorer');
  owner.restorers.push(restore);
}
function fakeScrollerPane({ pane = 432, rh = 18, liveRows = 24 } = {}, t) {
  assert.equal(typeof (t && t.after), 'function', 'fakeScrollerPane requires an owning TestContext as its second argument');
  const container = fakeEl('div');
  const scroller = fakeEl('div');
  scroller.className = 'ctm-term-scroller';
  const xterm = fakeEl('div');
  xterm.className = 'xterm';
  xterm.style.flex = '1'; xterm.style.height = '0';
  scroller.appendChild(xterm); container.appendChild(scroller);
  let top = 0;
  let scrollQueued = false;
  scroller.clientHeight = pane;
  Object.defineProperty(scroller, 'scrollHeight', { get() {
    const spacer = scroller.children.find((ch) => ch.className === 'ctm-history-spacer');
    return (spacer ? parseFloat(spacer.style.height) || 0 : 0) + pane;
  } });
  // (cases A/B): Chromium clamps a scroller whose content shrank under it on the NEXT READ of scrollTop, and dispatches
  // the scroll event for that clamp. The frozen helper clamps on WRITE only; a clamp the READER did not make is exactly the
  // incident's shape, so this copy has to reproduce it. The dispatch is QUEUED rather than fired inside the getter, because a
  // browser dispatches scroll at the next rendering opportunity: firing it synchronously would run onReaderScroll from inside a
  // read the reader itself made after its own height write -- a moment no browser can produce. Flush it with `p.flushScroll()`.
  const queueScroll = () => {
    if (scrollQueued) return;
    scrollQueued = true;
    queueMicrotask(() => { scrollQueued = false; scroller.fire('scroll', { type: 'scroll' }); });
  };
  Object.defineProperty(scroller, 'scrollTop', {
    get() {
      const max = Math.max(0, scroller.scrollHeight - pane);
      if (top > max) { top = max; queueScroll(); }
      return top;
    },
    set(v) { top = Math.max(0, Math.min(scroller.scrollHeight - pane, Number(v) || 0)); },
  });
  scroller.scrollBy = ({ top: dy }) => { scroller.scrollTop = scroller.scrollTop + dy; };
  scroller.scrollTo = ({ top: y }) => { scroller.scrollTop = y; };
  const flushScroll = async () => { for (let i = 0; i < 3; i += 1) await new Promise((resolve) => queueMicrotask(resolve)); };
  const live = { container, term: { rows: liveRows, cols: 80, blur() {}, focus() {}, input() {}, onWriteParsed() { return { dispose() {} }; } } };
  const c = {
    sessionId: 'sess-scroll-1', active: false, cfg: { pageRows: 25 }, rowHeight: rh, termCols: 80, blockedKeystrokes: 0,
    _generation: 1, _transcriptDone: false, _transcriptModel: Pages.createModel({ pageRows: 25 }), _continuousSegment: true,
    getLive() { return live; },
    _syncAffordanceChip() {}, _notifySegmentChange() {}, _emitSeamCrossing() {},
    _mountChipText() { return null; },
    _onScroll() {},
    _buildHistoryTerm() {
      c.term = { rows: 1, cols: 80, resize(cols, rows) { this.cols = cols; this.rows = rows; }, write() {}, dispose() {} };
      c.rowHeight = rh;
    },
    _queueAcknowledgedPaint(payload) { c._lastPayload = payload; },
    _renderTranscript() { renderTranscript(c); },
    exit() { c.active = false; resetContinuous(c); },
  };
  let owned = paneOwners.get(t);
  if (!owned) {
    owned = { panes: [], restorers: [] };
    paneOwners.set(t, owned);
    t.after(async () => {
      const errors = [];
      try {
        for (const pane of owned.panes) {
          if (pane.active || pane._hs) { try { pane.exit({ silent: true }); } catch (error) { errors.push(error); } } // REPORT: kept for the aggregate below
          if (pane._transcriptAborters) {
            for (const index of Array.from(pane._transcriptAborters.keys())) { try { HistoryPageFetch.abortTranscriptPage(pane, index); } catch (error) { errors.push(error); } } // REPORT: same
          }
        }
        for (const pane of owned.panes) {
          assert.equal(pane.active, false, 'the fixture owner must close its reader');
          assert.equal(!!pane._hs, false, 'the fixture owner must unmount its reader');
          assert.ok(pane._seamRetryTimer == null, 'the fixture owner must cancel its seam retry');
        }
      } finally {
        for (let index = owned.restorers.length - 1; index >= 0; index -= 1) {
          try { await owned.restorers[index](); } catch (error) { errors.push(error); } // REPORT: restoration failures are retained while the remaining restorers still run
        }
        owned.panes.length = 0;
        owned.restorers.length = 0;
        paneOwners.delete(t);
      }
      if (errors.length) throw new AggregateError(errors, 'owned history pane teardown failed');
    });
  }
  owned.panes.push(c);
  return { c, live, container, scroller, xterm, flushScroll };
}

// A mounted reader. `opts.before(c)` runs after the pane exists and before the mount, so a test can seed the model (a painted
// region, a sessionId of its own) the mount then lays out.
function mountedPane(opts, t) {
  assert.equal(typeof (t && t.after), 'function', 'mountedPane requires an owning TestContext as its second argument');
  const { HS, box } = loadScroller({ now: opts && opts.now });
  const pane = fakeScrollerPane(opts, t);
  // history-app-seam.js resolves the scroller through globalThis first (history-app-seam.js:49): pinning THIS test's instance
  // there keeps the render path, the write path and the assertions on one instance (and one `c._hs`), and restores whatever
  // an earlier test in this file left behind.
  const savedScroller = globalThis.HistoryScroller;
  globalThis.HistoryScroller = HS;
  paneRestorer(t, () => { if (savedScroller === undefined) delete globalThis.HistoryScroller; else globalThis.HistoryScroller = savedScroller; });
  box.TerminalHistoryViewport = { get: () => pane.c };
  if (opts && typeof opts.before === 'function') opts.before(pane.c);
  const result = HS.mountScroller(pane.c, pane.live, Object.assign({ deltaYPx: 120 }, (opts && opts.mount) || {}));
  pane.c.active = true;
  // A scroll event is dispatched by the browser, never by the reader's own writes: counting them is how "nothing went native"
  // is measured rather than assumed.
  pane.scrollEvents = [];
  pane.scroller.addEventListener('scroll', () => pane.scrollEvents.push(1));
  return Object.assign(pane, { HS, box, result });
}

function recordDiags(c) {
  c.beacons = [];
  c.sendDiag = (details, event) => c.beacons.push({ event, details });
}
const scrollWriteBeacons = (c) => (c.beacons || []).filter((b) => b.event === 'history-reader-scroll-write');
const spacerPx = (c) => parseFloat(c.spacerEl.style.height) || 0;
// The sites of the episode in progress, in order -- 'native' is the one entry NO instrumented write makes (a movement past a
// pane that only the browser could have caused), so "nothing went native" is read off this rather than off the timer.
// Array.from (not .map) so the result is an array of THIS realm: the entries array is built inside the vm context.
const writeSites = (c) => Array.from((c._bigScrollDiag && c._bigScrollDiag.entries) || [], (entry) => String(entry).split(':')[0]);

// A painted region [join, top) on the model under test, with its rows resident in the shared store (so the render draws the
// real rows rather than the dim hole row), and the store dropped again when the test ends.
function paintRegion(c, spec, t) {
  const { epoch = 1, join, top, revision = 1, breaks = [] } = spec;
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch, top, pinned: 0, floor: 0, revision, breaks, from: join, rows: rowLines(top - join, 'painted') });
  c._transcriptModel.painted = { epoch, join, top, pinned: 0, revision, breaks };
  paneRestorer(t, () => PaintedRows.drop(c.sessionId));
}
// A seeded PRNG -- 200 iterations, the same sequence every run.
function seededRng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
}

test('the copied fake scroller clamps on READ too -- one scroll event for the clamp a reflow forced on it', async (t) => {
  const p = fakeScrollerPane({ pane: 400, rh: 20 }, t); // the helper alone: no reader mounted
  const events = [];
  p.scroller.addEventListener('scroll', () => events.push(1));
  const spacer = fakeEl('div');
  spacer.className = 'ctm-history-spacer';
  p.scroller.appendChild(spacer);
  spacer.style.height = '2000px';
  p.scroller.scrollTop = 1500;
  await p.flushScroll();
  assert.equal(p.scroller.scrollTop, 1500, 'inside the band: no clamp');
  assert.equal(events.length, 0);
  spacer.style.height = '100px'; // a reflow shrank the band under the reader (no write of ours ran)
  assert.equal(p.scroller.scrollTop, 100, 'scrollHeight - pane = 100: the READ clamps');
  await p.flushScroll();
  assert.equal(events.length, 1, 'and the clamp dispatches the scroll event a browser dispatches');
  assert.equal(p.scroller.scrollTop, 100, 'already inside the band: no second clamp');
  await p.flushScroll();
  assert.equal(events.length, 1);
  p.scroller.scrollTop = 5000;
  assert.equal(p.scroller.scrollTop, 100, 'the write path clamps as well');
  await p.flushScroll();
  assert.equal(events.length, 1, 'and a programmatic write dispatches nothing (the reader refreshes its snapshot itself)');
});

test('a band that collapses and regrows leaves the reader where it was -- the incident replay', async (t) => {
  const RH = 18;
  const p = mountedPane({
    pane: 788, rh: RH,
    mount: { deltaYPx: 120, prefetched: pageBody(2219) },
    before: (c) => { c.sessionId = 'wpx-t1'; paintRegion(c, { join: 100, top: 150 }, t); },
  }, t);
  const c = p.c;
  recordDiags(c);
  const original = c._transcriptModel;
  const top0 = p.scroller.scrollTop;
  const rest0 = p.HS.restOf(c);
  const dist0 = rest0 - top0;
  assert.equal(dist0, 120, 'the mount lands the reader one pane-detent above rest');
  assert.ok(Math.abs(top0 - 41198) <= 20, `and at the incident's own top (${top0})`);
  // The incident: a fresh model with no known page -- the skeleton state -- keeping the painted region, rendered.
  const shrunk = Pages.createModel({ pageRows: 25, liveRows: 24 });
  shrunk.painted = original.painted;
  c._transcriptModel = shrunk;
  c._renderTranscript();
  const restShrunk = p.HS.restOf(c);
  assert.ok(restShrunk < rest0, 'the band really did collapse');
  assert.ok(p.scroller.scrollTop >= 0, 'the write never leaves a negative scrollTop');
  assert.ok(p.scroller.scrollTop < restShrunk, 'and never sits at rest, where the reader would close');
  assert.ok(Math.abs((restShrunk - p.scroller.scrollTop) - dist0) <= 1, 'the collapsed band still holds the live terminal the same distance below the top edge');
  // The regrow: the same model back, rendered again. The clamp the old code let the browser make is what stranded the reader.
  c._transcriptModel = original;
  c._renderTranscript();
  const topBack = p.scroller.scrollTop;
  assert.ok(Math.abs((p.HS.restOf(c) - topBack) - dist0) <= RH, `the distance to rest is back within one row (got ${p.HS.restOf(c) - topBack}, want ${dist0})`);
  assert.ok(Math.abs(topBack - top0) <= 0.01, `the top edge is exactly where it was (got ${topBack}, want ${top0})`);
  // Any scroll event the transient clamp queued has run by now: onReaderScroll measures every movement it sees against the
  // position the last instrumented write settled on, so a reader that held its row reports no site of its own and no native one.
  await p.flushScroll();
  assert.equal(c._hs && c._hs.lastTop, topBack, 'the reader is still mounted, settled on the restored top');
  assert.deepEqual(writeSites(c).filter((site) => site === 'native'), [], 'no native entry was recorded by onReaderScroll');
});

test('a rebase -- empty model, render, then landSeamPage -- keeps the reader and the landing holds its distance', (t) => {
  const RH = 18;
  const rows = rowLines(60, 'rebase');
  const p = mountedPane({
    pane: 432, rh: RH, liveRows: 24,
    mount: { deltaYPx: 120 },
    before: (c) => { c.sessionId = 'wpx-t2'; },
  }, t);
  const c = p.c;
  c._aborters = new Set(); c._transcriptAborters = new Map();
  c._transcriptUrl = () => '/h';
  p.live.term.buffer = { active: { viewportY: 0 } };
  recordDiags(c);
  const serializer = globalThis.LiveRowsSerializer;
  globalThis.LiveRowsSerializer = { serializeLiveRows: () => rows.slice(0, 24) };
  paneRestorer(t, () => { if (serializer === undefined) delete globalThis.LiveRowsSerializer; else globalThis.LiveRowsSerializer = serializer; });
  // A skeleton mount that has proved 250 painted rows below the divider, then page 0 lands through the seam.
  paintRegion(c, { epoch: 5, join: 50, top: 300, revision: 1 }, t);
  c._renderTranscript();
  landSeamPage(c, pageBody(rows.length, 'rebase'), { reason: 'entry' });
  const dist0 = p.HS.restOf(c) - p.scroller.scrollTop;
  const topBefore = p.scroller.scrollTop;
  // The painted row riding the top edge before the rebase render (the landing anchored by rule b/rule a: the top is inside
  // the painted region, so the row identity is what has to survive the empty-model render).
  const model0 = c._transcriptModel;
  const rowBefore = Pages.paintedEntry(model0, Math.floor(topBefore / RH) - Pages.paintedRange(model0).from);
  assert.equal(rowBefore.kind, 'row');
  // rebaseSeamPage's own swap (a fresh model that keeps the painted region) and the render before the probe answers.
  const empty = Pages.createModel({ pageRows: c._transcriptModel.pageRows, liveRows: c._transcriptModel.liveRows });
  empty.painted = model0.painted;
  c._transcriptModel = empty;
  c._renderTranscript();
  const model = c._transcriptModel;
  const topRebased = p.scroller.scrollTop;
  assert.ok(topRebased > 0, 'the empty-model render never strands the reader at the top of the document');
  assert.ok(topRebased !== topBefore, 'the band moved the reader rather than letting the browser clamp it');
  // Rule (b): the painted row that rode the top edge before the render still rides it. Its DOCUMENT row changed (the model
  // lost every page above it), so the identity to assert is the painted row's own index -- what the user is looking at.
  const after = Pages.paintedEntry(model, Math.floor(topRebased / RH) - Pages.paintedRange(model).from);
  assert.deepEqual(plain(after), { kind: 'row', index: rowBefore.index });
  const distBeforeLanding = p.HS.restOf(c) - topRebased;
  // The rebase landing itself: its snapshot is distance-only by construction, so it can only hold the distance to rest.
  landSeamPage(c, pageBody(rows.length, 'rebase'), { reason: 'rebase' });
  const distAfter = p.HS.restOf(c) - p.scroller.scrollTop;
  assert.ok(Math.abs(distAfter - distBeforeLanding) <= RH, `the rebase landing holds the distance to rest (got ${distAfter}, want ${distBeforeLanding})`);
  assert.ok(p.scroller.scrollTop > 0, 'and it never lands the reader on row 0');
  assert.deepEqual(p.scrollEvents, [], 'no scroll event: nothing went native');
  // The one measured residual of this flow, reported rather than hidden: the band's own `_skeletonRows` are rows the MODEL
  // does not carry (renderTranscript sizes a skeleton band by `_skeletonRows + 1 + paintedCount` while totalRows counts 1 +
  // paintedCount), so a painted anchor resolved across the skeleton render is off by exactly those rows.
  const skelRows = Number(c._skeletonRows) || 0;
  assert.ok(Math.abs((distBeforeLanding - dist0) - skelRows * RH) <= 2 * RH,
    `the empty-model render costs exactly the skeleton rows the model does not carry (got ${Math.round(distBeforeLanding - dist0)} px, skeleton rows ${skelRows})`);
});

test('a move whose scroll event was never dispatched survives a render that changes nothing in view', (t) => {
  const p = mountedPane({ pane: 432, rh: 18, mount: { deltaYPx: 120, prefetched: pageBody(300) } }, t);
  const c = p.c;
  const model = c._transcriptModel;
  Pages.insertPage(model, 1, pageBody(40, 'older'));
  c._renderTranscript(); // the band grew above the viewport: the anchored write holds the top row
  const settled = p.scroller.scrollTop;
  const moved = settled - 300; // a fling: the browser moved the scroller, its scroll event has not been dispatched
  p.scroller.scrollTop = moved;
  const fromBefore = Pages.rangeOfPage(model, 0).from;
  const heightBefore = spacerPx(c);
  // A page far above the reader's window is dropped: its rowCount survives (rowCounts outlive residency), so the band's
  // height and every page offset are unchanged -- "a model change that is nothing above the viewport".
  const evicted = Pages.evict(model, { topRow: 1e6, bottomRow: 1e6 });
  assert.deepEqual(evicted, [1], 'the far page is the one evicted');
  assert.equal(Pages.rangeOfPage(model, 0).from, fromBefore, 'page 0 kept its offset: nothing above the viewport moved');
  c._renderTranscript();
  assert.equal(spacerPx(c), heightBefore, 'the render wrote the same extent');
  assert.ok(Math.abs(p.scroller.scrollTop - moved) <= 0.01, `the unobserved travel is kept (got ${p.scroller.scrollTop}, want ${moved})`);
  assert.equal(c._hs.snap.top, moved, 'and the settled snapshot is the moved position');
  assert.deepEqual(p.scrollEvents, []);
});

test('the painted row under the top edge stays under it, and the divider stays the divider', (t) => {
  const RH = 18;
  const p = mountedPane({
    pane: 788, rh: RH,
    mount: { deltaYPx: 120, prefetched: pageBody(2219) },
    before: (c) => { c.sessionId = 'wpx-t4'; paintRegion(c, { join: 100, top: 150 }, t); },
  }, t);
  const c = p.c;
  const model = c._transcriptModel;
  const offsetOf = (k) => Pages.paintedOffset(model, k);
  // (i) the viewport's top edge on painted row 125 (an inner row of the region)
  const k = 125;
  p.HS.applyAnchor(c, (Pages.paintedRange(model).from + offsetOf(k)) * RH + 7);
  const topK = p.scroller.scrollTop;
  assert.equal(Math.floor(topK / RH) - Pages.paintedRange(model).from, offsetOf(k), 'the top edge rides painted row 125');
  // the region grows by 40 rows in the same epoch (the commitPainted shape): the top row is still row 125
  paintRegion(c, { join: 100, top: 190, revision: 2 }, t);
  c._renderTranscript();
  assert.ok(Math.abs(p.scroller.scrollTop - topK) <= 0.01, `a painted row under the top edge does not move (got ${p.scroller.scrollTop}, want ${topK})`);
  const grown = Pages.paintedEntry(model, Math.floor(p.scroller.scrollTop / RH) - Pages.paintedRange(model).from);
  assert.deepEqual([grown.kind, grown.index], ['row', k]);
  // (ii) the divider: an older page landing above it leaves the divider row under the top edge. (With page 0 known, the top
  // edge on the divider row IS page 0's seam row, so captureAnchor reports it as a page anchor and anchoredScrollTop rejects
  // that rule (row === shown) -- the divider rule and the distance rule then agree to the pixel, because the divider's
  // distance to rest is constant while paintedCount is. The divider kind itself is reachable when no page matched at all:
  // the skeleton band, where the model holds no pages and dividerRow is 0.)
  const divider = Pages.dividerRow(model);
  p.HS.applyAnchor(c, divider * RH + 9);
  assert.equal(Math.floor(p.scroller.scrollTop / RH), divider, 'the top edge rides the divider row');
  Pages.insertPage(model, 1, pageBody(40, 'above'));
  c._renderTranscript();
  assert.equal(Pages.dividerRow(model), divider + 40, 'the page landed above: the divider moved down by its own rows');
  assert.equal(Math.floor(p.scroller.scrollTop / RH), Pages.dividerRow(model), 'and the divider is still the row under the top edge');
  assert.equal(p.scroller.scrollTop - Pages.dividerRow(model) * RH, 9, 'with the px inside it unchanged');
  {
    const skeleton = Pages.createModel({ pageRows: 25, liveRows: 24 });
    skeleton.painted = { epoch: 1, join: 100, top: 150, pinned: 0, revision: 1, breaks: [] };
    const saved = c._transcriptModel;
    c._transcriptModel = skeleton;
    assert.equal(Pages.dividerRow(skeleton), 0, 'a skeleton band has no known pages: its divider row is 0');
    p.HS.applyAnchor(c, 5); // the top edge on that divider row
    const snap = p.HS.captureAnchor(c);
    assert.equal(snap.page, null, 'no page matched');
    assert.deepEqual(plain(snap.divider), { withinPx: 5 }, 'so the divider anchor is the one captured');
    assert.equal(p.HS.anchoredScrollTop(c, snap), Pages.dividerRow(skeleton) * RH + 5, 'and it resolves as dividerRow x rh + withinPx');
    c._transcriptModel = saved;
  }
  // (iii) a break row: its position is exactly one before the row at its `at` (the identity the rule relies on)
  paintRegion(c, { join: 100, top: 190, revision: 3, breaks: [{ at: 140, reason: 'gapBreak' }] }, t);
  assert.equal(Pages.paintedOffset(model, 140) - 1, 40 - 0, 'paintedOffset(at) - 1 is the break row itself');
  assert.deepEqual(plain(Pages.paintedEntry(model, 40)), { kind: 'break', reason: 'gapBreak', at: 140 });
  for (const o of [0, 39, 41, 89]) {
    const e = Pages.paintedEntry(model, o);
    assert.equal(e.kind, 'row');
    assert.equal(Pages.paintedOffset(model, e.index), o, `offset ${o} round-trips through paintedOffset`);
  }
  // the top edge parked on the break row survives a render that grows the region past it
  const brkRow = Pages.paintedRange(model).from + 40;
  p.HS.applyAnchor(c, brkRow * RH + 3);
  const topBrk = p.scroller.scrollTop;
  paintRegion(c, { join: 100, top: 200, revision: 4, breaks: [{ at: 140, reason: 'gapBreak' }] }, t);
  c._renderTranscript();
  assert.ok(Math.abs(p.scroller.scrollTop - topBrk) <= 0.01, 'the break row stays under the top edge');
  const after = Pages.paintedEntry(model, Math.floor(p.scroller.scrollTop / RH) - Pages.paintedRange(model).from);
  assert.deepEqual(plain(after), { kind: 'break', reason: 'gapBreak', at: 140 });
});

test('the collapsed-band commit names itself in the scroll-write beacon -- caller, anchor, row counts, never text', async (t) => {
  const RH = 18;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = mountedPane({
    pane: 788, rh: RH,
    mount: { deltaYPx: 120, prefetched: pageBody(2219) },
    before: (c) => { c.sessionId = 'wpx-t5'; paintRegion(c, { join: 100, top: 150 }, t); },
  }, t);
  paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  recordDiags(c);
  const top0 = p.scroller.scrollTop;
  const rest0 = p.HS.restOf(c);
  const rows0 = Pages.totalRows(c._transcriptModel, { separator: true });
  const shrunk = Pages.createModel({ pageRows: 25, liveRows: 24 });
  shrunk.painted = c._transcriptModel.painted;
  c._transcriptModel = shrunk;
  c._renderTranscript();
  assert.equal(scrollWriteBeacons(c).length, 0, 'nothing is sent before the coalescing window closes');
  t.mock.timers.tick(1100);
  const beacons = scrollWriteBeacons(c);
  assert.equal(beacons.length, 1, 'one beacon for the episode');
  const details = plain(beacons[0].details);
  // The incident commit is a SHRINK, so the one read writeScrollTop makes for its own beacon happens after our height write --
  // a read a browser clamps. What the entry list can see is therefore the residue (this shrink is corrected to one detent),
  // which is why the coalescing timer is armed in noteExtent itself: the commit is named by `extent`, with count 0.
  assert.equal(details.count, 0, 'no movement past a pane was measured (the transient clamp corrects it inside the same write)');
  assert.deepEqual(details.entries, []);
  const extent = details.extent;
  assert.ok(extent, 'the commit carries an extent record');
  assert.equal(extent.anchor, 'painted', 'the top edge rode the painted region when the render started');
  assert.ok(typeof extent.caller === 'string' && extent.caller.length > 0 && extent.caller.length <= 80, `the caller names functions (got ${JSON.stringify(extent.caller)})`);
  assert.match(extent.caller, /^[\w$.<>]+$/, 'the caller is function names only');
  // The band collapsed from 41,310px to 918px under a top edge at 41,190px: that px pair IS the incident shape (the old code
  // let the browser clamp it away). rowsBefore equals rowsAfter BY CONSTRUCTION -- the caller swaps the model before it calls
  // the render, so both componentsOf reads see the post-swap model, and neither could report the pre-swap extent
  // (rows0 above) that the reader was actually holding. Reported as such rather than papered over.
  assert.ok(rows0 > extent.rowsAfter.total, `the extent the reader was holding (${rows0}) is not the one the model reports (${extent.rowsAfter.total})`);
  assert.equal(extent.rowsAfter.total, Pages.totalRows(c._transcriptModel, { separator: true }));
  assert.deepEqual(extent.rowsBefore, extent.rowsAfter, 'one model, read twice: the row-count pair is the model at commit time');
  assert.equal(extent.rowsAfter.skeleton, true, 'the model the caller swapped in has no known page');
  assert.equal(extent.rowsAfter.painted, 50, 'the painted region survived the collapse');
  assert.equal(extent.topBefore, Math.round(top0));
  assert.equal(extent.restBefore, Math.round(rest0), 'restBefore is the pre-write rest');
  assert.ok(extent.restAfter < extent.restBefore, 'the band really shrank');
  // no row text: every string in the beacon is a short token, and no transcript row appears anywhere in it
  const json = JSON.stringify(details);
  assert.equal(json.includes('of the transcript'), false, 'no row text leaves the client');
  for (const [key, value] of Object.entries(extent)) {
    if (typeof value === 'string') assert.ok(value.length <= 80 && !value.includes(' '), `${key} carries the short token "${value}"`);
  }
  // A GROW past a pane names itself too: a page lands above the viewport, the anchored write moves the reader by its rows, and
  // that movement is what the entry list is for (`extent`, never `native`).
  const before = p.scroller.scrollTop;
  const model = c._transcriptModel;
  const distBefore = p.HS.restOf(c) - before;
  Pages.insertPage(model, 1, pageBody(200, 'above-t5'));
  c._renderTranscript();
  assert.ok(p.scroller.scrollTop !== before, 'the landed page moved the reader: the write is a real one');
  assert.equal(p.HS.restOf(c) - p.scroller.scrollTop, distBefore, 'and it kept the distance to the live terminal');
  const stillPainted = Pages.paintedEntry(model, Math.floor(p.scroller.scrollTop / RH) - Pages.paintedRange(model).from);
  assert.deepEqual(plain(stillPainted), { kind: 'row', index: 143 }, 'with the same painted row under the top edge');
  t.mock.timers.tick(1100);
  assert.equal(scrollWriteBeacons(c).length, 2, 'the second episode beacon is out');
  const grown = plain(scrollWriteBeacons(c)[1].details);
  assert.equal(grown.entries[0].split(':')[0], 'extent', 'the anchored extent write names its own site');
  assert.equal(grown.extent, undefined, 'a grow is not the incident shape: no extent record');
  await p.flushScroll();
  assert.deepEqual(writeSites(c), [], 'and nothing went native');
});

test('200 seeded shrink/regrow mutations of the band -- the top row never moves, or the distance to rest is kept', (t) => {
  const RH = 18;
  const p = mountedPane({ pane: 432, rh: RH, mount: { deltaYPx: 120, prefetched: pageBody(300) } }, t);
  const c = p.c;
  const model = c._transcriptModel;
  const rng = seededRng(0x5eed);
  // A model mutation that moves the band by 0..3,000 rows: the unloaded estimate's own page-size fallback, plus 0..2 known
  // pages above the viewport of 0..170 rows each (a page that vanishes is a rebase-shaped hole, not a re-layout of what is in view).
  const mutate = () => {
    model.pageRows = 1 + Math.floor(rng() * 3000);
    for (const k of [1, 2]) {
      model.rowCounts.delete(k); model.full.delete(k); model.pages.delete(k); model.cursors.delete(k);
      model.marks.delete(k); model.leads.delete(k); model.raw.delete(k); model.kinds.delete(k);
      if (rng() < 0.5) Pages.insertPage(model, k, pageBody(Math.floor(rng() * 170), 'p' + k));
    }
  };
  for (let i = 0; i < 200; i += 1) {
    const snap = p.HS.captureAnchor(c);
    const topBefore = p.scroller.scrollTop;
    const distBefore = p.HS.restOf(c) - topBefore;
    mutate();
    c._renderTranscript();
    const topAfter = p.scroller.scrollTop;
    const keepsRow = !!(snap.page && model.rowCounts.has(snap.page.index) && snap.page.row < Math.min(snap.page.shown, model.rowCounts.get(snap.page.index)));
    if (keepsRow) {
      const want = Pages.rangeOfPage(model, snap.page.index).from * RH + snap.page.withinPx;
      assert.ok(Math.abs(topAfter - want) <= 0.01, `iteration ${i}: the row under the top edge moved (${topAfter} vs ${want})`);
    } else {
      const distAfter = p.HS.restOf(c) - topAfter;
      assert.ok(Math.abs(distAfter - distBefore) <= RH, `iteration ${i}: the distance to rest moved (${distAfter} vs ${distBefore})`);
    }
    assert.ok(topAfter >= 0 && topAfter <= p.HS.restOf(c), `iteration ${i}: scrollTop stays inside the band`);
    assert.deepEqual(p.scrollEvents, [], `iteration ${i}: nothing went native`);
  }
});

test('the band height is written in exactly three places, and each is the anchored write or the mount', () => {
  const hits = (file) => {
    const lines = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n');
    const out = [];
    lines.forEach((line, i) => {
      if (!/(\bspacerEl|\bspacer)\.style\.height\s*=/.test(line)) return;
      let fn = '?';
      for (let j = i; j >= 0; j -= 1) { const m = /^\s*(?:async\s+)?function\s+([\w$]+)/.exec(lines[j]); if (m) { fn = m[1]; break; } }
      out.push({ file, line: i + 1, fn, text: line.trim() });
    });
    return out;
  };
  const all = hits('public/js/history-scroller.js').concat(hits('public/js/history-app-seam.js'));
  assert.deepEqual(all.map((h) => `${h.file}:${h.fn}`), [
    'public/js/history-scroller.js:setSpacerHeightAnchored', // the anchored write itself
    'public/js/history-scroller.js:setSpacerHeightAnchored', // its unmounted fallback (a mount in progress, case a)
    'public/js/history-scroller.js:mountScroller', // the mount's first layout, before scrollTop exists
    'public/js/history-app-seam.js:enterAboveApp', // the OVERLAY reader resets the spacer it shares (not the band)
    'public/js/history-app-seam.js:renderTranscript', // the hs-less host fallback: no scroller module loaded at all
  ]);
  // The one seam hit inside the band's own render is the no-scroller fallback, and it is guarded by `if (hs)`.
  const fallback = all[4];
  assert.equal(fallback.text, "else c.spacerEl.style.height = (total * rh) + 'px';");
  const seamLines = fs.readFileSync(path.join(__dirname, '..', 'public/js/history-app-seam.js'), 'utf8').split('\n');
  assert.match(seamLines[fallback.line - 2], /if \(hs\) hs\.setSpacerHeightAnchored\(/, 'the fallback is only reached with no scroller module');
  assert.ok(fallback.line - 2 < seamLines.length);
});

// ===========================================================================
// A scroll the reader did not make is
// restored, never adopted. The harness is this file's own fake pane (it clamps on READ and dispatches the scroll event
// for that clamp), plus a fake document the module installs its seven gesture listeners on, and a clock the module's own
// realm can read (the vm context has its own Date intrinsic, so a host-side stub cannot reach it).
// ===========================================================================
const LAYOUT_RH = 18;

function testClock(start) {
  const clock = { ms: Number.isFinite(start) ? Number(start) : 1e9 };
  clock.now = () => clock.ms;
  clock.advance = (ms) => { clock.ms += Number(ms) || 0; };
  return clock;
}
// A mounted reader with a controllable clock and the fake document it installed its listeners on.
function layoutPane(t, opts) {
  const clock = testClock(opts && opts.start);
  const p = mountedPane(Object.assign({}, opts, { now: clock.now }), t);
  p.clock = clock;
  p.doc = p.box.document;
  p.spacerEl = p.c.spacerEl; // the band itself (the mount creates it once)
  return p;
}
// The incident, exactly: a writer OUTSIDE the anchored commit shrinks the band, so the next READ of scrollTop is clamped
// and one scroll event is dispatched for that clamp at the next rendering opportunity (the harness reproduces both). The
// caller regrows the band before flushing when the restore is meant to land.
function shrinkBand(p, heightPx) {
  const h0 = spacerPx(p.c);
  p.spacerEl.style.height = heightPx + 'px';
  return { h0, clamped: p.scroller.scrollTop };
}
// "The exit check runs" observed without dragging the boundary-chip DOM in: the module resolves the seam per call.
function spyExit(p) {
  const exits = [];
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, {
    exitContinuous: (c, by) => { exits.push(by === undefined ? 'key' : by); return true; },
  });
  return exits;
}

test('a clamp to 0 is restored to the row the reader held, and the next landing keeps it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const N = 300;
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  recordDiags(c);
  const top0 = p.scroller.scrollTop;
  assert.equal(p.HS.restOf(c) - top0, 4, 'the reader opens just above live');
  assert.ok(top0 > 10000, `and far from the top of the document (${top0})`);
  // The incident (a native scroll offset above zero): the band shrinks under the reader with no write of ours, the read
  // clamps scrollTop to 0, and the band is back before the clamp's own scroll event runs.
  const { h0, clamped } = shrinkBand(p, 0);
  assert.equal(clamped, 0, 'the layout read clamps the scroller to 0');
  p.spacerEl.style.height = h0 + 'px';
  await p.flushScroll();
  const sites = writeSites(c);
  const snapped = c._hs && c._hs.snap && c._hs.snap.top;
  // The older page the chain fetches from there then lands through the anchored commit.
  Pages.insertPage(c._transcriptModel, 1, pageBody(N, 'older'));
  c._renderTranscript();
  const rest = p.HS.restOf(c);
  const want = Math.min(top0 + N * LAYOUT_RH, rest - 1);
  assert.ok(Math.abs(p.scroller.scrollTop - want) <= 0.01,
    `the reader keeps the row it held (want ${want}, got ${p.scroller.scrollTop}; a snapshot taken at the clamped top would leave ${N * LAYOUT_RH} = N*rh); sites=${JSON.stringify(sites)}`);
  assert.deepEqual(sites, ['native', 'restore'], 'the clamp is named native and corrected by exactly one restore write');
  assert.equal(snapped, top0, 'and the restore settled the snapshot back on the pre-clamp row');
});

test('a 300 px wheel budget cannot explain a 22,982 px move 57 ms later', (t) => {
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  const c = p.c;
  recordDiags(c);
  const top0 = p.scroller.scrollTop;
  p.doc.fire('wheel', { deltaY: 300, deltaMode: 0 });
  p.clock.advance(57);
  p.scroller.scrollTop = top0 - 22982; // the browser's own clamp (or any native move of that size)
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.deepEqual(writeSites(c), ['native', 'restore'], 'the move is corrected, never adopted');
  assert.equal(p.scroller.scrollTop, top0, 'the reader is back at the row it held');
  assert.equal(c._hs.snap.top, top0, 'and that row is the snapshot again');
});

test('a 3,000 px wheel budget accepts a 2,900 px move -- snap refreshed, nothing restored', (t) => {
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  const c = p.c;
  recordDiags(c);
  const top0 = p.scroller.scrollTop;
  for (let i = 0; i < 10; i += 1) p.doc.fire('wheel', { deltaY: 300, deltaMode: 0 });
  p.scroller.scrollTop = top0 - 2900;
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.deepEqual(writeSites(c), ['native'], 'the user\'s own move: named native, never corrected');
  assert.equal(c._hs.snap.top, top0 - 2900, 'and it settles where the browser left it');
  assert.equal(c._hs.input.wheelPx, 100, 'the accepted move consumed its own px of the budget');
});

test('a held pointer owns any move, and so does the first 1.5 s of momentum after it', (t) => {
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  const c = p.c;
  recordDiags(c);
  const top0 = p.scroller.scrollTop;
  p.doc.fire('pointerdown', {});
  p.scroller.scrollTop = 0;
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.equal(c._hs.snap.top, 0, 'pointer held: a 50,000 px move is the user\'s, never a layout move');
  assert.deepEqual(writeSites(c), ['native']);
  p.doc.fire('pointerup', {});
  p.clock.advance(1499);
  p.scroller.scrollTop = top0;
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.equal(c._hs.snap.top, top0, '1,499 ms after the lift the fling is still the user\'s');
  assert.equal(writeSites(c).filter((s) => s === 'restore').length, 0, 'and nothing was restored');
  p.clock.advance(2); // 1,501 ms after the lift, with no wheel since
  p.scroller.scrollTop = 0;
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.deepEqual(writeSites(c).slice(-2), ['native', 'restore'], 'past the release grace the same move is a layout move');
  assert.equal(p.scroller.scrollTop, top0, 'and the reader is put back on the row it held');
});

test('a move of one pane or less is untouched -- snap refreshed, the exit check still runs', (t) => {
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  const c = p.c;
  recordDiags(c);
  const exits = spyExit(p);
  const top0 = p.scroller.scrollTop;
  p.scroller.scrollTop = top0 - 100;
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.equal(c._hs.snap.top, top0 - 100, 'a sub-pane move is the reader\'s new position');
  assert.deepEqual(writeSites(c), [], 'and not even a beacon entry');
  p.scroller.scrollTop = p.HS.restOf(c); // the scroller's own maximum: exactly at rest
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.deepEqual(exits, ['scroll'], 'a sub-pane move that reaches rest still exits the reader');
});

test('a layout move that lands at rest does not exit the reader', async (t) => {
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  const c = p.c;
  recordDiags(c);
  const exits = spyExit(p);
  const top0 = p.scroller.scrollTop;
  const { clamped } = shrinkBand(p, 400); // the band is still short when the clamp's scroll event runs
  assert.equal(clamped, p.HS.restOf(c), 'the top the clamp reports IS rest for the band it clamped into');
  assert.ok(p.HS.isAtRest(c), 'so today\'s handler would close the reader on this very event');
  await p.flushScroll();
  assert.deepEqual(exits, [], 'the layout move is corrected instead: no exit');
  assert.equal(c.active, true, 'the reader is still open');
  assert.ok(c._hs, 'and still mounted');
  // The restore is capped at rest - 1, so the write moves the single pixel to the clamp: the reader ends inside the
  // band, never AT rest -- the one position that closes it.
  assert.equal(p.scroller.scrollTop, Math.min(top0, 399), 'the restore put the reader just inside the band');
  assert.equal(p.HS.isAtRest(c), false, 'and not at rest, where it would close');
});

test('a restore the band clamps holds the pre-clamp snapshot; the next commit lands it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  const top0 = p.scroller.scrollTop;
  // The band loses its layout box entirely: the scroller's range is 0, so the restore's write cannot land.
  p.scroller.removeChild(p.spacerEl);
  assert.equal(p.scroller.scrollTop, 0, 'the read clamps: nothing to scroll in');
  await p.flushScroll();
  assert.equal(c._hs.hold, true, 'the restore was clamped: the reader is held at the kept row');
  assert.equal(c._hs.snap.top, top0, 'and the kept snapshot is the pre-clamp one, not the clamped top');
  // The band is back: the next extent commit lands the held row with travel 0 and clears the hold.
  p.scroller.appendChild(p.spacerEl);
  c._renderTranscript();
  assert.equal(p.scroller.scrollTop, top0, 'the commit landed the row the reader held');
  assert.equal(c._hs.hold, false, 'and the hold is cleared');
});

test('the flushed beacon carries layoutMoves and the first layout move, and neither without one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  recordDiags(c);
  const { h0 } = shrinkBand(p, 0);
  p.spacerEl.style.height = h0 + 'px';
  await p.flushScroll();
  assert.equal(scrollWriteBeacons(c).length, 0, 'nothing is sent before the coalescing window closes');
  t.mock.timers.tick(1100);
  const beacons = scrollWriteBeacons(c);
  assert.equal(beacons.length, 1, 'one beacon for the episode');
  const details = plain(beacons[0].details);
  assert.equal(details.layoutMoves, 1, 'the episode carried exactly one layout move');
  assert.match(details.layoutMove, /^\d+ms \d+>\d+ t\d+ a\d+ b(\d+|inf) sp\d+ sh\d+ ch\d+ m(\d+|-)$/, `the layout move names itself (${details.layoutMove})`);
  assert.ok(details.layoutMove.length <= 120, `and stays under the cap (${details.layoutMove.length})`);
  assert.equal(details.entries[0].split(':')[0], 'native', 'the clamp is still named in the entries');
  assert.equal(details.entries[1].split(':')[0], 'restore');
  // An episode with no layout move carries neither key.
  Pages.insertPage(c._transcriptModel, 1, pageBody(300, 'older'));
  c._renderTranscript();
  t.mock.timers.tick(1100);
  const grown = scrollWriteBeacons(c)[1];
  assert.ok(grown, 'the landing beacons');
  assert.equal('layoutMoves' in plain(grown.details), false, 'no layout move: no count');
  assert.equal('layoutMove' in plain(grown.details), false, 'and no string');
});

test('a mount whose first render writes 18 px through the early branch reports m18', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // An empty transcript page (reachedStart, no rows): totalRows is the divider alone, so the mount's first render writes one
  // row through setSpacerHeightAnchored's early branch -- the smallest band the mount can ever hold.
  const empty = { ok: true, rows: [], olderCursor: null, newerCursor: null, reachedStart: true };
  const p = layoutPane(t, {
    pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: empty },
    before: (c) => { c._transcriptModel.reachedStart = true; },
  });
  paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  recordDiags(c);
  assert.equal(c._hs.mountMinPx, LAYOUT_RH, 'the mount recorded the 18 px write the early branch made');
  // Grow the band, then replay the clamp: the layout move names the mount's own floor.
  Pages.insertPage(c._transcriptModel, 1, pageBody(300, 'older'));
  c._renderTranscript();
  const { h0 } = shrinkBand(p, 400);
  p.spacerEl.style.height = h0 + 'px';
  await p.flushScroll();
  t.mock.timers.tick(1100);
  const details = plain(scrollWriteBeacons(c)[0].details);
  assert.equal(details.layoutMoves, 1);
  assert.match(details.layoutMove, /^(\d+)ms (\d+)>(\d+) t(\d+) a(\d+) b(\d+) sp(\d+) sh(\d+) ch(\d+) m(\d+)$/, `the layout move carries the mount floor (${details.layoutMove})`);
  assert.equal(details.layoutMove.endsWith(' m' + LAYOUT_RH), true, `m${LAYOUT_RH} names the mount's own 18 px write`);
});

test('unmountScroller removes every document listener the reader added', (t) => {
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  assert.equal(p.doc.count(), 7, 'the reader added its seven gesture listeners to the document');
  assert.equal(p.doc._added, 7);
  p.c.exit({ silent: true });
  assert.equal(p.doc.count(), 0, 'and removed every one of them');
  assert.equal(p.doc._removed, 7);
});

// The second half: a HELD reader must survive the scroll event its own restore write dispatches. writeScrollTop records the
// position the write landed on as `lastTop` (a programmatic write is never travel), so the event that write causes reports
// move 0 -- and a move of 0 is exactly what the accepted path settles on: it clears the hold, re-captures the snapshot at the
// clamped position and runs the exit check. That is the clamp being adopted a second time, through the back door, on a
// scroller whose box is still short. Only a held reader is spared it: an unheld one has nothing to preserve.
test('the restore\'s own scroll event settles nothing while the reader is held', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const p = layoutPane(t, { pane: 788, rh: LAYOUT_RH, mount: { deltaYPx: 4, prefetched: pageBody(2219) } });
  paneRestorer(t, () => t.mock.timers.reset());
  const c = p.c;
  recordDiags(c);
  const exits = spyExit(p);
  const top0 = p.scroller.scrollTop;
  p.scroller.removeChild(p.spacerEl); // the band loses its box: the restore's write cannot land (as in the held-reader case)
  assert.equal(p.scroller.scrollTop, 0, 'the read clamps: nothing to scroll in');
  await p.flushScroll();
  assert.equal(c._hs.hold, true, 'the restore was clamped: the reader is held at the kept row');
  const keptTop = c._hs.snap.top;
  const keptPage = plain(c._hs.snap.page);
  assert.equal(keptTop, top0, 'and the held snapshot is the pre-clamp row, not the clamped top');
  assert.equal(c._hs.lastTop, 0, 'the restore\'s write recorded where it landed (the clamp) as lastTop');
  // The browser's own event for that write: same task, top == lastTop, so move 0.
  p.scroller.fire('scroll', { type: 'scroll' });
  assert.equal(c._hs.hold, true, 'the restore\'s own event settled nothing: the reader is still held');
  assert.equal(c._hs.snap.top, keptTop, 'the kept row is still the snapshot');
  assert.deepEqual(plain(c._hs.snap.page), keptPage, 'and the kept page with it');
  assert.deepEqual(exits, [], 'a held reader is not closed by its own restore event');
  // The band is back: the next extent commit still lands the held row with travel 0 and clears the hold.
  p.scroller.appendChild(p.spacerEl);
  c._renderTranscript();
  assert.equal(p.scroller.scrollTop, top0, 'the commit landed the row the reader held');
  assert.equal(c._hs.hold, false, 'and the hold is cleared');
});
