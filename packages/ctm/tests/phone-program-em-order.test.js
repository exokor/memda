'use strict';
// On the phone, a COLLAPSED program's EM (main) row must sit UNDER ITS OWN header, never above it.
//
// Drawing a folded program's EM BEFORE the `<details>` is correct for ONE group but wrong for several:
// with adjacent collapsed programs each EM landed at the end of the PREVIOUS group, and its own header
// looked empty. The EM (and the door) now moves AFTER the head, in a `.phone-program-em-outside`
// wrapper the stylesheet indents like a member row. An OPEN group is unchanged byte for byte.
//
// Pure module tests — no server, no browser. The renderer resolves its grouping rules through node's
// `require`; the browser gets the same functions as globals, so loading the renderer alone is the
// node-correct equivalent of the phone's script order (the shape tests/phone-program-em-door.test.js
// already uses).

const test = require('node:test');
const assert = require('node:assert/strict');

const renderer = require('../public/js/core/program-group-render.js');

// The app's own escaper (public/m/app.js `escHtml`), reduced to its contract: the five entities.
const esc = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The phone's own unit renderer (public/m/app.js `homeCardUnitHtml`), reduced to the bytes this spec
// cares about: one `.session-row` element per row carrying the card id and the role it was drawn with.
// A top-level `.session-row` is what the CSS rules in public/m/app.css target, so the test's unit
// matches the real renderer's top element — see the unit-wrapper finding in the report.
const unit = (card, role) => `<div class="session-row" data-row="${card.id}" data-role="${role == null ? '' : role}"></div>`;

const render = (cards, opts = {}) => renderer.phoneProgramRowsHtml(cards, { itemHtml: unit, escHtml: esc, ...opts });

// A program-stamped phone card. `program` takes the phone payload shape `{id, label, role, emSessionId}`.
const em = (rowId, program) => ({ id: rowId, agentRole: '', program: { role: 'em', ...program } });
const lane = (rowId, program, extra = {}) => ({ id: rowId, agentRole: '', program: { role: 'tl', ...program, ...extra } });
const plain = (rowId) => ({ id: rowId, agentRole: '', program: null });

const program = (id, label) => ({ id, label });

/** The exact `<summary>` head `_phoneProgramRows` emits (no rollup chip, no spend: all-idle, no bucket). */
function head({ id, label, count, open = false }) {
  return `<details class="phone-program" data-program-id="${esc(id)}" data-program-label="${esc(label)}"`
    + `${open ? ' open' : ''}><summary class="phone-program-summary">`
    + '<span class="program-sep-glyph" aria-hidden="true">◆</span>'
    + `<span class="program-sep-label" title="${esc(label)}">${esc(label)}</span>`
    + `<span class="phone-program-count">${esc(count)}</span></summary>`;
}

const DOOR = (id) => `<button type="button" class="phone-program-em-door" data-open-session="${esc(id)}">Open main session</button>`;

// ── Document order as a token stream, so "under its own header" is checkable without a DOM ─────

/**
 * The visible tokens of the rendered HTML, in document order: each program `<details>` head (kind
 * 'head'), each `.phone-program-em-outside` wrapper (kind 'wrapper') and each `data-row` (kind 'row').
 * Sorting by byte index is what makes "after its own head, before the next" a sequence check.
 */
function tokens(html) {
  const out = [];
  const collect = (re, kind) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(html))) out.push({ idx: m.index, kind, id: m[1] });
  };
  collect(/data-program-id="([^"]*)"/g, 'head');
  collect(/data-program-em-of="([^"]*)"/g, 'wrapper');
  collect(/data-row="([^"]*)"/g, 'row');
  out.sort((a, b) => a.idx - b.idx);
  return out;
}

/**
 * The per-program invariants over the joined HTML. `groups` is one entry per program, in the order the
 * renderer drew them: `{id, label, members: [rowId], em: rowId|null, collapsed: bool}`. `rowProgram`
 * maps every row id to the program id its card was stamped with (`undefined` for a non-program card).
 */
function checkOrder(html, groups, rowProgram, rest = []) {
  const ev = tokens(html);
  assert.ok(ev.length, 'the renderer emitted something');
  assert.equal(ev[0].kind, 'head', 'nothing of a program is emitted before the first head');

  const headIds = ev.filter((e) => e.kind === 'head').map((e) => e.id);
  assert.deepEqual(headIds, groups.map((g) => g.id), 'one head per program, in the renderer\'s order');

  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    const headIdx = ev.findIndex((e) => e.kind === 'head' && e.id === g.id);
    const nextHeadIdx = i + 1 < groups.length
      ? ev.findIndex((e) => e.kind === 'head' && e.id === groups[i + 1].id)
      : ev.length;

    // The head count is the number of member rows emitted (wrapper + body), EM included.
    const countRe = new RegExp(`data-program-id="${g.id}"[\\s\\S]*?<span class="phone-program-count">(\\d+)</span>`);
    const countMatch = countRe.exec(html);
    assert.ok(countMatch, `${g.id}: the head carries its count`);
    assert.equal(Number(countMatch[1]), g.members.length, `${g.id}: count == member rows emitted`);

    const between = ev.slice(headIdx + 1, nextHeadIdx).filter((e) => e.kind === 'row');
    const betweenIds = between.map((e) => e.id);
    for (const member of g.members) {
      assert.ok(betweenIds.includes(member), `${g.id}: member ${member} sits AFTER its own head`);
    }
    // No head is immediately followed by another head while its program has rows in the list.
    assert.ok(betweenIds.length >= 1, `${g.id}: its head is never immediately followed by another head`);

    if (g.em) {
      const emIdx = ev.findIndex((e) => e.kind === 'row' && e.id === g.em);
      assert.ok(emIdx > headIdx, `${g.id}: EM ${g.em} is AFTER its own head, not before`);
      if (i + 1 < groups.length) {
        assert.ok(emIdx < nextHeadIdx, `${g.id}: EM ${g.em} is BEFORE the next head`);
      }
      if (g.collapsed) {
        const wrapIdx = ev.findIndex((e) => e.kind === 'wrapper' && e.id === g.id);
        assert.ok(wrapIdx > headIdx && wrapIdx < emIdx,
          `${g.id}: the collapsed EM sits in its own after-head wrapper`);
      } else {
        assert.ok(!ev.some((e) => e.kind === 'wrapper' && e.id === g.id),
          `${g.id}: an OPEN group has no out-of-fold wrapper`);
      }
    }

    // Every row between this head and the next belongs to THIS program; after the last head the
    // non-program rows (model.rest) are allowed too.
    for (const e of between) {
      if (i === groups.length - 1) {
        assert.ok(rowProgram[e.id] === g.id || rowProgram[e.id] === undefined,
          `trailing row ${e.id} is a member of ${g.id} or a non-program row`);
      } else {
        assert.equal(rowProgram[e.id], g.id, `row ${e.id} between head ${g.id} and the next belongs to ${g.id}`);
      }
    }
  }
  // The non-program rows are still drawn, after every program block, in their original order.
  const tail = ev.slice(ev.findIndex((e) => e.kind === 'head' && e.id === groups[groups.length - 1].id) + 1)
    .filter((e) => e.kind === 'row' && rowProgram[e.id] === undefined).map((e) => e.id);
  assert.deepEqual(tail, rest, 'non-program rows keep their order after the last program block');
}

// ── The Pinned section — three collapsed programs + one non-program card ─────────────────

test('several collapsed programs each draw their EM UNDER their own header', () => {
  const A = program('prg_a', 'alpha-program');
  const B = program('prg_b', 'bravo-program');
  const C = program('prg_c', 'charlie-program');
  const cards = [
    em('em-a', A), lane('t-a1', A), lane('t-a2', A),  // program A: EM + 2 lanes
    em('em-b', B),                                     // program B: EM alone
    em('em-c', C),                                     // program C: EM alone
    plain('n1'),
  ];
  const out = render(cards, { expandedProgramIds: new Set() });
  const html = out.join('');
  assert.doesNotMatch(html, / open>/, 'every program is collapsed');

  checkOrder(html, [
    { id: A.id, label: A.label, members: ['em-a', 't-a1', 't-a2'], em: 'em-a', collapsed: true },
    { id: B.id, label: B.label, members: ['em-b'], em: 'em-b', collapsed: true },
    { id: C.id, label: C.label, members: ['em-c'], em: 'em-c', collapsed: true },
  ], { 'em-a': A.id, 't-a1': A.id, 't-a2': A.id, 'em-b': B.id, 'em-c': C.id }, ['n1']);

  // The guarded invariant: EM n+1 must NOT sit directly under head n's fold.
  assert.ok(html.indexOf('data-row="em-a"') > html.indexOf(`data-program-id="${A.id}"`));
  assert.ok(html.indexOf('data-row="em-b"') > html.indexOf(`data-program-id="${B.id}"`));
  assert.ok(html.indexOf('data-row="em-c"') > html.indexOf(`data-program-id="${C.id}"`));
  // The EM rides in the wrapper, right after `</details>`.
  assert.ok(html.includes(`</details><div class="phone-program-em-outside" data-program-em-of="${A.id}">${unit({ id: 'em-a' }, 'em')}</div>`),
    'the EM is the wrapper\'s content, after the head');
});

// ── The door (EM absent, id known) also moves into the after-head wrapper ──────────────────

test('a collapsed program whose EM is elsewhere puts the door in the after-head wrapper', () => {
  const D = program('prg_d', 'delta-program');
  const out = render([lane('t-d', D, { emSessionId: 'em-x' })], { expandedProgramIds: new Set() });
  assert.equal(out.length, 1);
  const html = out[0];
  assert.ok(html.includes(`</details><div class="phone-program-em-outside" data-program-em-of="${D.id}">${DOOR('em-x')}</div>`),
    'the door follows the head, inside the wrapper');
  assert.ok(html.indexOf(`data-program-id="${D.id}"`) < html.indexOf('phone-program-em-door'),
    'the door is never emitted before its own head');
});

// ── An OPEN group is byte-identical to the pre-change bytes ──────────────────────────────────

test('an open group keeps its EM as the first body row and emits no wrapper', () => {
  const A = program('prg_a', 'alpha-program');
  const out = render([em('em-a', A), lane('t-a1', A)], { expandedProgramIds: new Set([A.id]) });
  assert.equal(out.length, 1);
  const expected = `${head({ id: A.id, label: A.label, count: 2, open: true })}`
    + `${unit({ id: 'em-a' }, 'em')}${unit({ id: 't-a1' }, 'tl')}</details>`;
  assert.equal(out[0], expected, 'open bytes unchanged (EM first body row, no wrapper)');
  assert.ok(!out[0].includes('phone-program-em-outside'), 'no wrapper on an open group');
});

// ── An OPEN group between collapsed ones ──────────────────────────

test('a collapsed EM after an OPEN group comes after its OWN header, not after the open body', () => {
  const ECHO = program('prg_echo', 'echo-program');
  const ALPHA = program('prg_alpha', 'alpha-program');
  const FOXTROT = program('prg_foxtrot', 'foxtrot-program');
  const BRAVO = program('prg_bravo', 'bravo-program');
  const cards = [
    em('em-echo', ECHO), lane('echo-1', ECHO), lane('echo-2', ECHO), lane('echo-3', ECHO),   // collapsed, 4 members
    em('em-alpha', ALPHA), lane('alpha-surface', ALPHA), lane('alpha-boxnames', ALPHA),      // OPEN, 3 members
    em('em-foxtrot', FOXTROT), lane('foxtrot-1', FOXTROT), lane('foxtrot-2', FOXTROT), lane('foxtrot-3', FOXTROT), lane('foxtrot-4', FOXTROT), lane('foxtrot-5', FOXTROT), lane('foxtrot-6', FOXTROT), // collapsed, 7
    em('em-bravo', BRAVO),                                                                 // collapsed, 1
  ];
  const out = render(cards, { expandedProgramIds: new Set([ALPHA.id]) });
  const html = out.join('');

  checkOrder(html, [
    { id: ECHO.id, label: ECHO.label, members: ['em-echo', 'echo-1', 'echo-2', 'echo-3'], em: 'em-echo', collapsed: true },
    { id: ALPHA.id, label: ALPHA.label, members: ['em-alpha', 'alpha-surface', 'alpha-boxnames'], em: 'em-alpha', collapsed: false },
    { id: FOXTROT.id, label: FOXTROT.label, members: ['em-foxtrot', 'foxtrot-1', 'foxtrot-2', 'foxtrot-3', 'foxtrot-4', 'foxtrot-5', 'foxtrot-6'], em: 'em-foxtrot', collapsed: true },
    { id: BRAVO.id, label: BRAVO.label, members: ['em-bravo'], em: 'em-bravo', collapsed: true },
  ], {
    'em-echo': ECHO.id, 'echo-1': ECHO.id, 'echo-2': ECHO.id, 'echo-3': ECHO.id,
    'em-alpha': ALPHA.id, 'alpha-surface': ALPHA.id, 'alpha-boxnames': ALPHA.id,
    'em-foxtrot': FOXTROT.id, 'foxtrot-1': FOXTROT.id, 'foxtrot-2': FOXTROT.id, 'foxtrot-3': FOXTROT.id, 'foxtrot-4': FOXTROT.id, 'foxtrot-5': FOXTROT.id, 'foxtrot-6': FOXTROT.id,
    'em-bravo': BRAVO.id,
  });

  // The precise defect: the foxtrot-program EM must not be the row right after ALPHA's open body.
  assert.ok(html.indexOf('data-row="em-foxtrot"') > html.indexOf(`data-program-id="${FOXTROT.id}"`),
    'the foxtrot-program EM is under its own header');
  assert.ok(html.indexOf(`data-program-id="${FOXTROT.id}"`) > html.indexOf(`data-program-id="${ALPHA.id}"`),
    'and the foxtrot-program head comes after the open ALPHA head');
  assert.match(html, new RegExp(`data-program-id="${ALPHA.id}"[^>]* open>`), 'ALPHA is drawn open');
});

// ── a mixed open/collapsed order is stable across the renderer's own rule switch ──────────────────

test('flipping one program open never moves another program\'s EM out of order', () => {
  const A = program('prg_a', 'alpha-program');
  const B = program('prg_b', 'bravo-program');
  const cards = [em('em-a', A), lane('t-a', A), em('em-b', B)];
  const rowProgram = { 'em-a': A.id, 't-a': A.id, 'em-b': B.id };
  checkOrder(render(cards, { expandedProgramIds: new Set([A.id]) }).join(''), [
    { id: A.id, label: A.label, members: ['em-a', 't-a'], em: 'em-a', collapsed: false },
    { id: B.id, label: B.label, members: ['em-b'], em: 'em-b', collapsed: true },
  ], rowProgram);
  checkOrder(render(cards, { expandedProgramIds: new Set([B.id]) }).join(''), [
    { id: A.id, label: A.label, members: ['em-a', 't-a'], em: 'em-a', collapsed: true },
    { id: B.id, label: B.label, members: ['em-b'], em: 'em-b', collapsed: false },
  ], rowProgram);
});

// ── The same output comes through the pinned-section caller shape ────────────────────────

test('the pinned-section caller (allCards + bucket) obeys the same after-head order', () => {
  const A = program('prg_a', 'alpha-program');
  const B = program('prg_b', 'foxtrot-program');
  const cards = [em('em-a', A), lane('t-a', A), em('em-b', B)];
  const out = render(cards, {
    expandedProgramIds: new Set(), bucket: 'pinned', allCards: cards,
  });
  const html = out.join('');
  checkOrder(html, [
    { id: A.id, label: A.label, members: ['em-a', 't-a'], em: 'em-a', collapsed: true },
    { id: B.id, label: B.label, members: ['em-b'], em: 'em-b', collapsed: true },
  ], { 'em-a': A.id, 't-a': A.id, 'em-b': B.id });
});

// ── the escaped wrapper id opens no injection (the id goes through the caller's esc) ──────────────

test('the wrapper id is escaped through the caller\'s escHtml', () => {
  const X = program('p"><script>alert(1)</script>', 'x');
  const html = render([em('em-x', X), lane('t-x', X)], { expandedProgramIds: new Set() }).join('');
  assert.ok(!html.includes('<script>'), 'no raw <script> reaches the document');
  assert.ok(html.includes(`data-program-em-of="${esc(X.id)}"`), 'the wrapper id is escaped');
});
