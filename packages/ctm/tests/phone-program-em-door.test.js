'use strict';
// The "Open main session" DOOR on a phone program head.
//
// The phone draws a program as `<details class="phone-program"><summary ...>…</summary>BODY</details>`
// (`_phoneProgramRows` in public/js/core/program-group-render.js). When the program's EM card is NOT
// among this head's rows (filtered out by a chip/search, idle while its lanes run, or homed in another
// section) nothing under the head opened the program's main session. `_phoneProgramRows` now prepends
// ONE `<button class="phone-program-em-door" data-open-session="<em id>">` to the BODY — after
// `</summary>`, never inside it (WHATWG html#2272 / W3C APG: a summary stays a pure toggle).
//
// The EM id comes from the program stamp `card.program.emSessionId` (or `card.meta.program.emSessionId`),
// which every row of the program carries. The helper is `_phoneProgramEmId(rows, programOf)`.
//
// Pure module tests — no server, no browser. The renderer resolves its grouping rule
// (public/js/core/program-groups.js, which in turn requires public/js/core/worker-tree.js) through
// node's `require`; the browser gets the same functions as globals, so loading the renderer alone is
// the node-correct equivalent of the phone's script order.

const test = require('node:test');
const assert = require('node:assert/strict');

const renderer = require('../public/js/core/program-group-render.js');

// The app's own escaper (public/m/app.js `escHtml`), reduced to its contract: the five entities.
const esc = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The phone's own unit renderer (public/m/app.js homeCardUnitHtml), reduced to the bytes this spec
// cares about: one element per row carrying the card id and the role the row was drawn with.
const unit = (card, role) => `<div data-row="${card.id}" data-role="${role == null ? '' : role}"></div>`;

// A phone card carrying the program stamp under the plain `card.program` key.
const card = (id, program) => ({ id, agentRole: '', program: program || null });
// A phone card carrying the program stamp under `card.meta.program` (the other accepted shape).
const metaCard = (id, program) => ({ id, agentRole: '', meta: { program } });

const program = (extra = {}) => ({ id: 'p1', label: 'alpha', role: 'tl', ...extra });

// The exact `<details>` head `_phoneProgramRows` emits, so a byte change is visible here rather than
// hidden behind a regex. `body` is the rows' own markup.
function head({ id = 'p1', label = 'alpha', count, open = true }) {
  return `<details class="phone-program" data-program-id="${esc(id)}" data-program-label="${esc(label)}"`
    + `${open ? ' open' : ''}><summary class="phone-program-summary">`
    + '<span class="program-sep-glyph" aria-hidden="true">◆</span>'
    + `<span class="program-sep-label" title="${esc(label)}">${esc(label)}</span>`
    + `<span class="phone-program-count">${esc(count)}</span></summary>`;
}

const DOOR = (id) => `<button type="button" class="phone-program-em-door" data-open-session="${esc(id)}">Open main session</button>`;

const render = (cards, opts = {}) => renderer.phoneProgramRowsHtml(cards, {
  itemHtml: unit, escHtml: esc, ...opts,
});

// ── the EM IS among the rows → byte-identical to today (no door) ─────────────────────────────────

test('with the EM among the rows there is no door and the bytes are the pre-change ones', () => {
  const em = card('em', { id: 'p1', label: 'alpha', role: 'em', emSessionId: 'em' });
  const tl = card('t1', program({ emSessionId: 'em' }));
  const worker = { id: 'w1', agentRole: 'worker', parentId: 't1', program: null };
  const out = render([em, tl, worker]);
  assert.equal(out.length, 1);
  const body = unit(em, 'em') + unit(tl, 'tl') + unit(worker, 'worker');
  assert.equal(out[0], `${head({ count: 3 })}${body}</details>`);
  assert.ok(!out[0].includes('phone-program-em-door'), 'the EM is on screen: no door');
});

test('the whole program block is unchanged when the EM row is present (no interaction with the door)', () => {
  // The SAME rows with an emSessionId on a lane and WITHOUT one must render identically — the door is
  // suppressed by `entry.em` being set, not by the absence of the emSessionId key.
  const em = card('em', { id: 'p1', label: 'alpha', role: 'em', emSessionId: 'em' });
  const worker = { id: 'w1', agentRole: 'worker', parentId: 't1', program: null };
  const withKey = render([em, card('t1', program({ emSessionId: 'em' })), worker]);
  const withoutKey = render([em, card('t1', program()), worker]);
  assert.deepEqual(withKey, withoutKey);
});

// ── the EM is absent and a row names it → exactly one door, after </summary> ─────────────────────

test('a card.program.emSessionId with the EM absent puts one door after </summary>', () => {
  const out = render([card('t1', program({ emSessionId: 'em-x' }))]);
  assert.equal(out.length, 1);
  const html = out[0];
  assert.equal((html.match(/phone-program-em-door/g) || []).length, 1, 'exactly one door');
  assert.ok(html.includes(`</summary>${DOOR('em-x')}`), 'the door is the first thing in the body');
  // ... and the summary itself stays a pure toggle — no button inside it.
  const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>') + '</summary>'.length);
  assert.ok(!summary.includes('<button'), 'no button inside <summary> (WHATWG html#2272)');
});

test('a card.meta.program.emSessionId also opens the door', () => {
  const out = render([metaCard('t1', program({ emSessionId: 'em-meta' }))]);
  assert.ok(out[0].includes(`</summary>${DOOR('em-meta')}`));
});

test('the door leads the BODY, before the rows', () => {
  const out = render([
    card('t1', program({ emSessionId: 'em-x' })),
    { id: 'w1', agentRole: 'worker', parentId: 't1', program: null },
  ]);
  const html = out[0];
  assert.ok(html.indexOf(DOOR('em-x')) < html.indexOf('data-row="t1"'), 'the door precedes its rows');
  assert.equal(html, `${head({ count: 2 })}${DOOR('em-x')}${unit(card('t1', program()), 'tl')}${unit({ id: 'w1' }, 'worker')}</details>`);
});

test('an id that IS one of the head\'s row ids is never a door (the EM is on screen)', () => {
  // The TL's program stamp names `w1`, and `w1` IS a row of this head — so the program is not missing.
  const out = render([
    card('t1', program({ emSessionId: 'w1' })),
    { id: 'w1', agentRole: 'worker', parentId: 't1', program: null },
  ]);
  assert.ok(!out[0].includes('phone-program-em-door'));
});

test('the first row with a non-empty id decides the door', () => {
  const out = render([
    card('t1', program({ emSessionId: '' })),
    card('t2', program({ emSessionId: 'em-first' })),
    card('t3', program({ emSessionId: 'em-second' })),
  ]);
  assert.ok(out[0].includes(`</summary>${DOOR('em-first')}`));
  assert.ok(!out[0].includes('em-second'));
});

// ── no id known → no door, bytes as today ────────────────────────────────────────────────────────

test('null, empty and absent emSessionId all render the pre-change bytes', () => {
  const worker = { id: 'w1', agentRole: 'worker', parentId: 't1', program: null };
  const expected = `${head({ count: 2 })}${unit(card('t1', program()), 'tl')}${unit(worker, 'worker')}</details>`;
  const cases = [
    render([card('t1', program()), worker]),                    // key absent
    render([card('t1', program({ emSessionId: null })), worker]), // null
    render([card('t1', program({ emSessionId: '' })), worker]),   // empty string
  ];
  for (const out of cases) {
    assert.equal(out.length, 1);
    assert.equal(out[0], expected);
  }
  // A program head with no EM row and no program stamp at all is unchanged too.
  const noStamp = render([{ id: 'x', agentRole: '', program: null }]);
  assert.equal(noStamp.length, 1);
  assert.equal(noStamp[0], unit({ id: 'x' }, null));
});

// ── the id is escaped through the caller's escHtml ───────────────────────────────────────────────

test('an id with markup is escaped, never emitted raw', () => {
  const out = render([card('t1', program({ emSessionId: 'em"><script>alert(1)</script>' }))]);
  const html = out[0];
  assert.ok(!html.includes('<script>'), 'no raw <script> reaches the document');
  assert.ok(html.includes(`data-open-session="${esc('em"><script>alert(1)</script>')}"`), 'the id is escaped');
  assert.ok(html.includes(DOOR('em"><script>alert(1)</script>')));
});

// ── the desktop Recent output is untouched ───────────────────────────────────────────────────────

test('recentProgramRowsHtml never emits the door', () => {
  const tl = { id: 't1', agentRole: '', program: { id: 'p1', label: 'alpha', role: 'tl', emSessionId: 'em-x' } };
  const html = renderer.recentProgramRowsHtml([tl], { itemHtml: unit, escHtml: esc });
  assert.ok(!String(html).includes('phone-program-em-door'), 'the desktop renderer has no door');
});

// ── the helper itself ────────────────────────────────────────────────────────────────────────────

test('_phoneProgramEmId picks the first non-empty id that no row already shows', () => {
  const helper = renderer._phoneProgramEmId;
  assert.equal(typeof helper, 'function', 'the helper is exported for its own unit test');
  const programOf = (row) => (row && row.program) || null;
  assert.equal(helper([], programOf), '');
  assert.equal(helper([{ row: { id: 'a', program: null } }], programOf), '');
  assert.equal(helper([{ row: { id: 'a', program: { emSessionId: 'em' } } }], programOf), 'em');
  // a row that already shows the id is not a door
  assert.equal(helper([
    { row: { id: 'em', program: { emSessionId: 'em' } } },
    { row: { id: 'a', program: { emSessionId: 'other' } } },
  ], programOf), 'other');
  // a bare card (no `{row}` wrapper) is accepted too
  assert.equal(helper([{ id: 'a', program: { emSessionId: 'bare' } }], programOf), 'bare');
  // never throws on a hostile programOf
  assert.equal(helper([{ row: { id: 'a' } }], () => { throw new Error('boom'); }), '');
});
