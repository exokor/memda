'use strict';
// @test-inputs: ../public/js/history-prompt-header.js ../public/js/history-transcript-pages.js ../public/js/history-scroller.js ../public/js/history-painted-rows.js ../public/js/prompt-anchor-core.js ../public/js/terminal/runtime-13.js ../public/js/terminal/runtime-13-b.js

// The reader pinned prompt header's reason codes, the labelled
// latest fallback, and the reader's ownership of the Term prompt line. The reader harness is the one from
// tests/history-window-core.test.js (its fakes copied, then extended with `dataset`, `.classList` on class names, `insertBefore`
// and `querySelector`); that file's proven-mode header tests stay exactly as they were and are not duplicated here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Header = require('../public/js/history-prompt-header.js');
const Pages = require('../public/js/history-transcript-pages.js');
const Painted = require('../public/js/history-painted-rows.js');
const PromptAnchorCore = require('../public/js/prompt-anchor-core.js');

// The REAL recognizer functions, lifted from the classic script that defines them (runtime-13.js), so a change to them is seen here.
const runtime13 = fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-13-b.js'), 'utf8');
function lift(name) {
  const m = runtime13.match(new RegExp('^function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?^\\}\\n', 'm'));
  assert.ok(m, name + ' is still defined in runtime-13.js');
  return m[0];
}
const recognizers = vm.runInNewContext(
  ['_isTerminalPromptLine', '_terminalPromptMarkerRequiresNeedle', '_terminalPromptLineMatchesPreview'].map(lift).join('\n')
  + '\n({ isPromptLine: _isTerminalPromptLine, requiresNeedle: _terminalPromptMarkerRequiresNeedle, matchesPreview: _terminalPromptLineMatchesPreview })',
  { window: { PromptAnchorCore } },
);

// ---- governing()'s reason codes ----

test('governing pushes exactly ONE reason for each null path and pushes nothing when a prompt answers', () => {
  const transcriptOk = (row) => ({ kind: 'found', row: 3, text: 'transcript ' + row });
  const base = {
    U: 52, liveFrom: 50, liveRows: [{ kind: 'plain' }, { kind: 'prompt', text: 'live one' }, { kind: 'plain' }, { kind: 'plain' }],
    paintedFrom: 40, paintedCount: 8, paintedRow: () => ({ kind: 'prompt', text: 'painted' }), transcript: transcriptOk, dividerRow: 39,
  };
  const run = (input) => { const trace = []; return { value: Header.governing({ ...input, trace }), trace }; };

  // a prompt answers: the trace stays empty...
  const answered = run(base);
  assert.deepStrictEqual(answered.value, { row: 51, text: 'live one' }, 'the live prompt still answers for U');
  assert.deepStrictEqual(answered.trace, [], 'a proven walk pushes no reason');
  assert.deepStrictEqual(run({ ...base, U: 44, paintedRow: (o) => (o === 2 ? { kind: 'prompt', text: 'p@2' } : { kind: 'plain' }) }).trace, [], 'a painted prompt pushes no reason');

  // ...and one string per null path.
  const liveUnknown = run({ ...base, U: 53, liveRows: [{ kind: 'unknown' }, { kind: 'plain' }, { kind: 'plain' }, { kind: 'plain' }] });
  assert.strictEqual(liveUnknown.value, null);
  assert.deepStrictEqual(liveUnknown.trace, ['live-unknown']);

  const paintedBreak = run({ ...base, U: 44, paintedRow: (o) => (o === 3 ? { kind: 'break', reason: 'unproven' } : { kind: 'plain' }) });
  assert.strictEqual(paintedBreak.value, null);
  assert.deepStrictEqual(paintedBreak.trace, ['painted-break']);

  const unresident = run({ ...base, U: 44, paintedRow: (o) => (o === 3 ? { kind: 'unknown' } : { kind: 'plain' }) });
  assert.strictEqual(unresident.value, null);
  assert.deepStrictEqual(unresident.trace, ['painted-unresident']);

  const absent = run({ ...base, U: 44, paintedRow: (o) => (o === 3 ? null : { kind: 'plain' }) });
  assert.strictEqual(absent.value, null);
  assert.deepStrictEqual(absent.trace, ['painted-unresident'], 'a painted offset with no row at all is the same unknown');

  let transcriptCalls = 0;
  const cut = run({
    ...base, U: 44, paintedRow: () => ({ kind: 'plain' }), cutProven: false,
    transcript: () => { transcriptCalls += 1; return { kind: 'found', row: 1, text: 'x' }; },
  });
  assert.strictEqual(cut.value, null);
  assert.deepStrictEqual(cut.trace, ['cut-unproven']);
  assert.strictEqual(transcriptCalls, 0, 'an unproven cut never asks the transcript');

  const tUnknown = run({ ...base, U: 20, paintedCount: 0, transcript: () => ({ kind: 'unknown' }) });
  assert.strictEqual(tUnknown.value, null);
  assert.deepStrictEqual(tUnknown.trace, ['transcript-unknown']);

  const tNone = run({ ...base, U: 20, paintedCount: 0, transcript: () => ({ kind: 'none' }) });
  assert.strictEqual(tNone.value, null);
  assert.deepStrictEqual(tNone.trace, ['transcript-none']);

  const tNothing = run({ ...base, U: 20, paintedCount: 0, transcript: () => null });
  assert.strictEqual(tNothing.value, null);
  assert.deepStrictEqual(tNothing.trace, ['transcript-unknown'], 'no answer at all is unknown, never none');

  // a caller that passes no trace array is unchanged (the reason is optional)
  assert.strictEqual(Header.governing({ ...base, U: 20, paintedCount: 0, transcript: () => ({ kind: 'none' }) }), null);
});

// ---- the fake reader harness (copied from tests/history-window-core.test.js, then extended) ----

class FakeElement {
  constructor(doc, tag) {
    this.ownerDocument = doc; this.tagName = tag; this.children = []; this.parentNode = null; this.attrs = {};
    this.style = { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } };
    this.classes = new Set(); this.listeners = {}; this.hidden = false; this.textContent = ''; this.title = ''; this.className = '';
    this.dataset = {};
    const self = this;
    this.classList = { add: (n) => self.classes.add(n), remove: (n) => self.classes.delete(n), contains: (n) => self.classes.has(n) || String(self.className).split(/\s+/).includes(n) };
  }
  get isConnected() { return this.parentNode === null ? this.isRoot === true : this.parentNode.isConnected; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  insertBefore(child, ref) {
    child.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
    return child;
  }
  removeChild(child) { this.children = this.children.filter((x) => x !== child); child.parentNode = null; return child; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== fn); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20 }; }
  fire(type, event) { for (const fn of this.listeners[type] || []) fn(event); }
  // '.class' selectors only, matching both a classList addition and the className string -- the header only ever looks its own parts up.
  querySelector(selector) {
    const want = String(selector).replace(/^\./, '');
    const hit = (node) => {
      for (const kid of node.children) {
        if (kid.classes.has(want) || String(kid.className).split(/\s+/).includes(want)) return kid;
        const deep = hit(kid);
        if (deep) return deep;
      }
      return null;
    };
    return hit(this);
  }
}
const fakeDoc = { createElement: (tag) => new FakeElement(fakeDoc, tag) };

const RH = 20;
const SID = 'ph-session';

// A small document: transcript page 0 = rows [0, 9] (prompt "first ask" at row 2, "second ask" at row 6), the divider at row 10,
// painted region rows 11..13 (stored indexes 0..2), the live screen from row 14 (spacer 14 rows tall).
function makeReader({ paintedRows = ['plain a', 'plain b', 'plain c'], live = ['out 0', 'out 1', 'out 2', 'out 3'], scrollTop = 5 * RH, active = true, cols = 80, agentType = 'claude', previews = [], pageMarks } = {}) {
  const container = new FakeElement(fakeDoc, 'div');
  container.isRoot = true;
  container.classes.add('active');
  const model = Pages.createModel({ pageRows: 10, liveRows: live.length });
  Pages.insertPage(model, 0, {
    rows: new Array(10).fill('t'), olderCursor: null, reachedStart: true,
    prompts: pageMarks || [{ row: 2, text: 'first ask' }, { row: 6, text: 'second ask' }], leadPrompt: null, leadPromptState: 'none',
  });
  model.painted = { epoch: 'e1', join: 0, top: paintedRows.length, pinned: 0, revision: 1, breaks: [] };
  Painted.noteFrame({ id: SID }, { epoch: 'e1', top: paintedRows.length, pinned: 0, floor: 0, revision: 1, breaks: [], from: 0, rows: paintedRows });
  const rows = live.slice();
  const c = {
    sessionId: SID, active, _hs: {}, _liveLines: rows, rowHeight: RH, termCols: cols, _transcriptModel: model,
    scrollEl: { scrollTop, scrollHeight: 1000 },
    spacerEl: { style: { height: (Pages.dividerRow(model) + 1 + paintedRows.length) * RH + 'px' } },
    getLive: () => ({
      container,
      term: { rows: rows.length, options: { fontSize: 13 }, get buffer() { throw new Error('the header must read live rows through HistoryAppSeam.currentLiveLines, never term.buffer'); } },
    }),
  };
  return { c, container, model, rows, previews, agentType };
}

let frames = [];
const saved = {};
test.before(() => {
  for (const k of ['requestAnimationFrame', 'TerminalHistoryViewport', 'HistoryPromptHeader', 'HistoryAppSeam']) saved[k] = globalThis[k];
  globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  globalThis.HistoryAppSeam = { currentLiveLines: (c) => c._liveLines }; // the reader's sanctioned live-row reader (pinned rows already dropped)
});
test.after(() => {
  for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; }
  Painted.drop(SID);
});

function mountHeader(reader) {
  frames = [];
  globalThis.TerminalHistoryViewport = { get: (id) => (id === SID ? reader.c : null) };
  Header.configure({ ...recognizers, previewsFor: () => reader.previews, agentTypeFor: () => reader.agentType });
}
function flush() { const run = frames; frames = []; run.forEach((fn) => fn()); }
const headerOf = (container) => container.children.filter((x) => String(x.className).split(/\s+/).includes('ctm-reader-prompt-header'));
const labelOf = (el) => el.querySelector('.ctm-reader-prompt-header-label');
const textOf = (el) => el.querySelector('.ctm-reader-prompt-header-text');
const glyphOf = (el) => el.querySelector('.ctm-reader-prompt-header-glyph');

// A reader whose walk stops inside the painted region (the store is dropped, so every painted row is unknown) while the transcript
// still proves the latest prompt's row: U = 13 is the last painted row, the transcript's newest mark is row 6.
function makeUnprovenReader(opts = {}) {
  const r = makeReader({ scrollTop: 12 * RH, ...opts });
  mountHeader(r);
  Painted.drop(SID); // the store holds no rows the model says exist -> the walk stops at 'painted-unresident'
  return r;
}

// ---- The labelled latest render, and the proven render ----

test('an unproven walk renders the labelled latest fallback (class, label, text, dataset)', () => {
  const r = makeReader({ scrollTop: 8 * RH, previews: ['first', 'fix the flaky test'] }); // U = 9
  r.model.full.delete(0); // the transcript cannot answer for these rows -> the walk stops at 'transcript-unknown'
  mountHeader(r);
  Header.update(SID); flush();
  const el = headerOf(r.container)[0];
  assert.ok(el, 'the header is shown, not hidden');
  assert.strictEqual(el.hidden, false);
  assert.strictEqual(el.classList.contains('ctm-reader-prompt-header-latest'), true, 'the latest class is on the header');
  const label = labelOf(el);
  assert.ok(label, 'the label span is a child of the header');
  assert.strictEqual(label.hidden, false, 'the label is visible');
  assert.strictEqual(label.textContent, 'Latest');
  assert.strictEqual(label.className, 'ctm-reader-prompt-header-label');
  assert.strictEqual(el.firstChild, label, 'the label is the header\'s first child');
  assert.strictEqual(glyphOf(el).textContent, '❯');
  assert.strictEqual(textOf(el).textContent, 'fix the flaky test', 'the last non-empty preview is the text');
  assert.strictEqual(el.title, 'Latest prompt — the prompt for these rows is not loaded\nfix the flaky test');
  assert.strictEqual(r.container.dataset.promptHeader, 'latest:transcript-unknown');
  assert.ok(r.container.dataset.promptHeader.startsWith('latest:'));
  assert.ok(r.container.classes.has('ctm-reader-prompt-header-on'));
  assert.strictEqual(el.style.height, RH + 'px', 'one row tall, exactly as the proven mode');
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'latest', why: 'transcript-unknown', U: 9, govRow: null, latestRow: null });

  // the label is not re-appended (and the text not lost) on a later frame of the same state
  Header.update(SID); flush();
  const again = headerOf(r.container)[0];
  assert.strictEqual(again, el, 'the element is reused');
  assert.strictEqual(again.children.length, 3, 'label + glyph + text, once');
  assert.strictEqual(textOf(again).textContent, 'fix the flaky test');
});

test('a proven walk renders exactly as before -- no latest class, no label, dataset "proven"', () => {
  const r = makeReader({ scrollTop: 8 * RH, previews: ['first', 'fix the flaky test'] }); // U = 9, "second ask" (row 6) governs
  mountHeader(r);
  Header.update(SID); flush();
  const el = headerOf(r.container)[0];
  assert.strictEqual(el.hidden, false);
  assert.strictEqual(el.classList.contains('ctm-reader-prompt-header-latest'), false);
  assert.strictEqual(labelOf(el), null, 'no label child in proven mode (the brief\'s "hidden" label is detached)');
  assert.strictEqual(r.c._promptHeaderLabel.hidden, true, 'the label element itself is hidden');
  assert.strictEqual(el.children.length, 2, 'glyph + text, exactly as history-window-core.test.js asserts');
  assert.strictEqual(el.firstChild, glyphOf(el));
  assert.strictEqual(el.lastChild, textOf(el));
  assert.strictEqual(glyphOf(el).textContent, '❯');
  assert.strictEqual(textOf(el).textContent, 'second ask');
  assert.strictEqual(el.title, 'second ask', 'the title carries no Latest prefix');
  assert.strictEqual(r.container.dataset.promptHeader, 'proven');
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'proven', why: null, U: 9, govRow: 6, latestRow: null });

  // latest -> proven -> latest: the label is re-attached first and the class goes away and comes back
  r.model.full.delete(0);
  Header.update(SID); flush();
  assert.strictEqual(el.children.length, 3);
  assert.strictEqual(el.firstChild, labelOf(el));
  r.model.full.set(0, 10);
  Header.update(SID); flush();
  assert.strictEqual(r.container.dataset.promptHeader, 'proven');
  assert.strictEqual(el.children.length, 2);
  assert.strictEqual(labelOf(el), null);
});

// ---- The fallback's own hide paths ----

test('the fallback hides when the latest prompt is at or below U, and when there is no preview to label', () => {
  // the transcript's newest mark is row 8; U = 5 is above it, so "Latest" would name a prompt BELOW the rows in view.
  const above = makeReader({ scrollTop: 4 * RH, pageMarks: [{ row: 8, text: 'latest ask' }], previews: ['first', 'latest ask'] });
  mountHeader(above);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(above.container).length, 0, 'nothing is created for a hidden header');
  assert.strictEqual(above.container.dataset.promptHeader, 'hidden:above-latest');
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'hidden', why: 'above-latest', U: 5, govRow: null, latestRow: 8 });

  // the same reader one row further down (U = 10, the divider row) proves the transcript prompt at row 8 -> proven, not "latest"
  above.c.scrollEl.scrollTop = 9 * RH;
  Header.update(SID); flush();
  assert.strictEqual(above.container.dataset.promptHeader, 'proven');
  assert.strictEqual(Header.lastState(SID).govRow, 8);

  // ...and once the transcript can no longer answer for these rows, the label shows instead of nothing
  above.model.full.delete(0);
  Header.update(SID); flush();
  assert.strictEqual(above.container.dataset.promptHeader, 'latest:transcript-unknown');
  assert.strictEqual(textOf(headerOf(above.container)[0]).textContent, 'latest ask');

  // no preview at all: nothing to label -> hidden (and checked FIRST: an empty list wins over above-latest)
  const none = makeReader({ scrollTop: 4 * RH, pageMarks: [{ row: 8, text: 'latest ask' }], previews: [] });
  mountHeader(none);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(none.container).length, 0);
  assert.strictEqual(none.container.dataset.promptHeader, 'hidden:no-preview');

  // whitespace-only previews are not previews either
  const blank = makeReader({ scrollTop: 4 * RH, pageMarks: [{ row: 8, text: 'latest ask' }], previews: ['  ', '\t'] });
  mountHeader(blank);
  Header.update(SID); flush();
  assert.strictEqual(blank.container.dataset.promptHeader, 'hidden:no-preview');
});

// ---- Clicking a labelled latest header ----

test('clicking a latest header lands the latest prompt row when known, else drops to the reader bottom', () => {
  const r = makeUnprovenReader({ previews: ['first', 'fix the flaky test'] }); // U = 13; latestRow = 6
  Header.update(SID); flush();
  const el = headerOf(r.container)[0];
  assert.strictEqual(r.container.dataset.promptHeader, 'latest:painted-unresident');
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'latest', why: 'painted-unresident', U: 13, govRow: null, latestRow: 6 });
  r.container.fire('click', { clientX: 50, clientY: 10 });
  assert.strictEqual(r.c.scrollEl.scrollTop, (6 - 1) * RH, 'the latest prompt row 6 lands as the first row under the header');

  // no row for the latest prompt (a lead with no row above it, or a transcript that does not know): the reader drops to its bottom
  const bottom = makeUnprovenReader({ previews: ['fix the flaky test'], pageMarks: [] });
  bottom.model.leads.set(0, { state: 'none', text: null, rowsAbove: null });
  Header.update(SID); flush();
  assert.strictEqual(bottom.container.dataset.promptHeader, 'latest:painted-unresident');
  assert.strictEqual(Header.lastState(SID).latestRow, null);
  bottom.container.fire('click', { clientX: 50, clientY: 10 });
  assert.strictEqual(bottom.c.scrollEl.scrollTop, bottom.c.scrollEl.scrollHeight, 'scrollHeight = the live end of the reader');

  // a proven header keeps its own click rule ((row - 1) x rowHeight)
  const proven = makeReader({ scrollTop: 8 * RH });
  mountHeader(proven);
  Header.update(SID); flush();
  proven.container.fire('click', { clientX: 50, clientY: 10 });
  assert.strictEqual(proven.c.scrollEl.scrollTop, (6 - 1) * RH, 'unchanged for the proven mode');
});

// ---- lastState ----

test('lastState reports the mode/why/rows of the last compute, and every base-condition hide has its own why', () => {
  const r = makeReader({ scrollTop: 8 * RH, previews: ['first'] });
  mountHeader(r);
  Header.update(SID); flush();
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'proven', why: null, U: 9, govRow: 6, latestRow: null });
  assert.strictEqual(r.container.dataset.promptHeader, 'proven');

  r.c.scrollEl.scrollTop = 5 * RH; // U = 6 = the row of "second ask"
  Header.update(SID); flush();
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'hidden', why: 'at-prompt', U: 6, govRow: 6, latestRow: null });
  assert.strictEqual(r.container.dataset.promptHeader, 'hidden:at-prompt');

  r.container.classes.delete('active'); // setPaneVisible(container, false)
  Header.update(SID); flush();
  assert.strictEqual(Header.lastState(SID).mode, 'hidden');
  assert.strictEqual(Header.lastState(SID).why, 'not-visible');
  assert.strictEqual(r.container.dataset.promptHeader, 'hidden:not-visible');

  r.container.classes.add('active');
  r.c.termCols = 15;
  Header.update(SID); flush();
  assert.strictEqual(Header.lastState(SID).why, 'narrow');
  assert.strictEqual(r.container.dataset.promptHeader, 'hidden:narrow');

  r.c.termCols = 80;
  r.c._hs = null; // the reader is closed
  Header.update(SID); flush();
  assert.deepStrictEqual(Header.lastState(SID), { mode: 'hidden', why: 'not-mounted', U: null, govRow: null, latestRow: null });
  assert.strictEqual(r.container.dataset.promptHeader, 'hidden:not-mounted');

  // lastState hands out a copy, null for a session that never computed
  const state = Header.lastState(SID);
  state.why = 'mutated';
  assert.strictEqual(Header.lastState(SID).why, 'not-mounted');
  assert.strictEqual(Header.lastState('no-such-session'), null);
});

// ---- The reader owns the prompt line ----

test('owns() is true exactly while the reader is mounted and active', () => {
  const r = makeReader({ scrollTop: 8 * RH });
  mountHeader(r);
  assert.strictEqual(Header.owns(SID), true);
  r.c.active = false;
  assert.strictEqual(Header.owns(SID), false, 'an inactive reader owns nothing');
  r.c.active = true;
  r.c._hs = null; // the reader is closed
  assert.strictEqual(Header.owns(SID), false, 'not mounted');
  r.c._hs = {};
  assert.strictEqual(Header.owns(SID), true, 'mounted again');
  assert.strictEqual(Header.owns('no-such-session'), false);
  globalThis.TerminalHistoryViewport = { get: () => null };
  assert.strictEqual(Header.owns(SID), false, 'no reader for the id at all');
});

test('_terminalCurrentPromptChipShouldShow stands down while the reader owns the prompt line (runtime-13 guard)', () => {
  const body = lift('_terminalCurrentPromptChipShouldShow');
  const run = ({ historyPromptHeader, preview = 'fix the flaky test', baseY = 5, followBottom = false, conversation = false } = {}) => {
    const sandbox = {
      window: historyPromptHeader === undefined ? {} : { HistoryPromptHeader: historyPromptHeader },
      state: { activeTab: 'sess', splitRoot: null },
      _sessionConversationViewActive: () => conversation,
      isSessionVisibleInSplit: () => false,
      _isAtTerminalFollowBottom: () => followBottom,
    };
    const fn = vm.runInNewContext(body + '\n_terminalCurrentPromptChipShouldShow', sandbox);
    const s = { term: { buffer: { active: { baseY } } }, container: { classList: { contains: () => true } }, writer: { _userScrollLocked: false } };
    return fn('sess', s, preview);
  };
  assert.strictEqual(run(), true, 'no HistoryPromptHeader loaded: today\'s answer');
  assert.strictEqual(run({ historyPromptHeader: {} }), true, 'a module without owns() is inert');
  assert.strictEqual(run({ historyPromptHeader: { owns: () => false } }), true, 'the reader is not mounted: the chip still shows');
  assert.strictEqual(run({ historyPromptHeader: { owns: () => true } }), false, 'the mounted reader owns the prompt line');
  assert.strictEqual(run({ historyPromptHeader: { owns: () => true }, preview: null }), false);
});

// ---- meta: latestFallback against a brute-force oracle ----

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The oracle is written the other way round (filter, then take the last) so it is not the implementation restated.
function oracle({ previews, U, latestRow }) {
  const list = Array.isArray(previews) ? previews : [];
  const nonEmpty = list.map((p, i) => [p, i]).filter(([p]) => typeof p === 'string' && p.trim() !== '');
  if (nonEmpty.length === 0) return { hide: 'no-preview' };
  if (typeof latestRow === 'number' && Number.isFinite(latestRow) && latestRow >= U) return { hide: 'above-latest' };
  return { text: nonEmpty[nonEmpty.length - 1][0] };
}

test('meta: over 300 seeded random cases latestFallback agrees with a brute-force oracle, and never names a prompt at or below U', () => {
  const rand = mulberry32(20261107);
  const pool = ['', '   ', 'first ask', 'fix the flaky test', '\t\n', 'run the gate', 'x', 7, null];
  const rows = [null, undefined, NaN, Infinity, -Infinity, 0, 1, 5, 12, 13, 40.5];
  for (let n = 0; n < 300; n += 1) {
    const length = Math.floor(rand() * 6);
    const previews = [];
    for (let i = 0; i < length; i += 1) previews.push(pool[Math.floor(rand() * pool.length)]);
    const U = Math.floor(rand() * 40) + 1;
    const latestRow = rows[Math.floor(rand() * rows.length)];
    const input = { previews, U, latestRow };
    const got = Header.latestFallback(input);
    assert.deepStrictEqual(got, oracle(input), 'case ' + n + ': ' + JSON.stringify(input));
    if (typeof latestRow === 'number' && Number.isFinite(latestRow) && latestRow >= U) {
      assert.strictEqual('text' in got, false, 'case ' + n + ': never names a prompt at or below U');
    }
    if ('text' in got) {
      assert.strictEqual(typeof got.text, 'string');
      assert.notStrictEqual(got.text.trim(), '', 'case ' + n + ': never a blank label');
      assert.strictEqual(got.text, previews.filter((p) => typeof p === 'string' && p.trim() !== '').pop(), 'case ' + n + ': the last non-empty preview');
    }
  }
  // the document's own shapes, spelled out
  assert.deepStrictEqual(Header.latestFallback({ previews: ['first', 'fix the flaky test'], U: 9, latestRow: null }), { text: 'fix the flaky test' });
  assert.deepStrictEqual(Header.latestFallback({ previews: [], U: 9, latestRow: null }), { hide: 'no-preview' });
  assert.deepStrictEqual(Header.latestFallback({ previews: ['x'], U: 9, latestRow: 9 }), { hide: 'above-latest' });
  assert.deepStrictEqual(Header.latestFallback({ previews: ['x'], U: undefined, latestRow: 9 }), { text: 'x' }, 'no U: nothing to be above');
});
