'use strict';

// A Codex numbered approval menu marks its highlighted row with terminal STYLE only
// (inverse / colour / bold) — there is no `›`/`❯` glyph in the row text. CTM's parser
// reads plain text (the selector glyph is what `isSelectorRow` anchors on), so a
// style-only Codex menu parses to `null` and the phone shows no card. CTM forbids
// inventing an anchor: a card may only be shown from EVIDENCE of the highlight (row
// style metadata or a verified digit hotkey), and no key may ever be sent without a
// known highlight.
//
// Investigation result (file:line evidence, both sides):
//   (a) tail payload (the card): `lib/headless-visible-rows.js:31-35` `getVisibleRows`
//       emits `{ text, wrapped, dim }` per row; the `dim` flag is "the row's content is
//       dim", NOT "this row is the highlight". `server/parts/28-terminal-tail.js:46-48`
//       `_normalizeTerminalTailRows` preserves exactly those three fields. No inverse /
//       bold / fg-colour / selected flag crosses the worker boundary.
//   (b) select_choice re-read and post-arrow verify: `lib/api/remote-sessions/parts/
//       02-functions.js:221,333` call `_getHeadlessTextRead` → `server/parts/08-get-headless.js:202-224`
//       → worker `case 'getText'` (`lib/headless-term-service/parts/03-functions.js:743-753`)
//       → `getVisibleText(term)`, i.e. `translateToString`, which DROPS every style
//       attribute. There is no style-bearing read op on this path.
// Because neither side carries the evidence, this is a DOCUMENTED GAP: the only code
// change is this test, which pins today's behaviour — a style-only Codex menu yields
// `null`, so no arrow/digit/Enter frame is ever written.
//
// The one place CTM already computes a highlight is `lib/approval-logical-frame.js`
// (`lineStyled` at :15-22 reads cell fg/bg colour; `SELECTION_RE` at :13 reads a glyph),
// but that frame is assembled in the worker directly from the xterm term object and is
// wired to no production caller (only tests/approval-logical-frame.test.js and
// tests/approval-episode-v2.test.js require it). It is the shape a future style-aware
// read would have to expose.

const test = require('node:test');
const assert = require('node:assert/strict');

const tc = require('../lib/terminal-choice');
const { buildTailExtras } = require('../lib/terminal-tail-payload');

// The Codex approval widget recorded in the approval-liveness fixture. Its `logicalRows`
// carry `styled` (true when any cell has a non-default fg/bg colour — approval-logical-frame
// `lineStyled`) and `selected` (true on the highlighted row). Those two fields are the row
// style metadata the anchor would need; they are NOT part of what CTM reads today.
const fixture = require('./fixtures/approval-liveness/tall-codex-widget.json');
const ROWS = fixture.logicalRows;
// What the card side ACTUALLY has: the plain text of the visible rows, style stripped.
const TEXT = ROWS.map((row) => row.text).join('\n');

const SELECTOR_GLYPH_RE = /(?:›|❯|➜|▶|▸)/;

test('the Codex fixture is a numbered menu whose highlight is style-only (no selector glyph)', () => {
  assert.equal(fixture.provider, 'codex');
  assert.ok(ROWS.length >= 4, 'fixture carries the full widget');
  // The widget's own header and footer are present, so this really is the approval menu.
  assert.match(TEXT, /Would you like to run the following command\?/);
  assert.match(TEXT, /Press enter to confirm or esc to cancel/);
  // Exactly three numbered options, and NOT ONE carries the selector glyph CTM anchors on.
  const numbered = ROWS.filter((row) => /^\d+\.\s+/.test(row.text));
  assert.equal(numbered.length, 3);
  for (const row of ROWS) {
    assert.doesNotMatch(row.text, SELECTOR_GLYPH_RE, `row must be glyph-less: ${JSON.stringify(row.text)}`);
  }
  // The highlight evidence lives ONLY in the row metadata (row index 1, "1. Yes, proceed").
  const highlighted = ROWS.map((row, index) => ({ index, ...row })).filter((row) => row.selected === true);
  assert.deepEqual(highlighted.map((row) => row.text), ['1. Yes, proceed']);
  assert.equal(highlighted[0].styled, true, 'the highlighted row is style-marked, not glyph-marked');
});

test('extractTerminalChoice returns null for a glyph-less Codex menu (text-only call, unchanged)', () => {
  // This is the pre-change contract: a text-only caller (the phone tail, the select_choice
  // re-read) sees no anchor and gets null -> no card, and the caller must refuse.
  assert.equal(tc.extractTerminalChoice(TEXT), null);
});

test('the row style metadata is NOT consumed today: passing `rows` as a second arg changes nothing', () => {
  // Pins that no highlight-threading path exists yet. If a later change threads style
  // evidence through this signature, this test is the one that must be updated with the
  // paired select_choice re-read change (planner + verify).
  assert.equal(tc.extractTerminalChoice(TEXT, ROWS), null);
  // And the metadata the anchor would need is genuinely present on the rows we passed,
  // so the null above is "no consumer", not "no data".
  assert.ok(ROWS.some((row) => row.selected === true && row.styled === true));
});

test('no keys are ever planned for a style-only Codex menu', () => {
  const menu = tc.extractTerminalChoice(TEXT, ROWS);
  assert.equal(menu, null);
  // `_selectRemoteTerminalChoiceBody` (lib/api/remote-sessions/parts/02-functions.js:240-254)
  // returns `choice_prompt_not_found` on a null menu and returns BEFORE `planChoiceKeystrokes`
  // is ever called, so no arrow / digit / Enter frame reaches the PTY. Model that refusal here.
  const plan = menu
    ? tc.planChoiceKeystrokes({ options: menu.options, selectedIndex: menu.selectedIndex, targetValue: '1', targetLabel: 'Yes, proceed' })
    : null;
  assert.equal(plan, null);
});

test('the terminal-tail frame ships no choice card for a style-only Codex menu', () => {
  // buildTailExtras is the card producer (lib/terminal-tail-payload.js:64-70). With the same
  // `rows` + `providerId` the server already has, `choice` stays null — the phone renders nothing.
  const extras = buildTailExtras({ text: TEXT, rows: ROWS, providerId: 'codex' });
  assert.equal(extras.choice, null);
});

test('guard: a highlight-less menu the planner is handed must not type a digit blindly', () => {
  // The blind-digit hazard: with no known highlight and no `navOnly` marker the planner
  // would fall back to strategy 'number' and TYPE the option number. Today this is unreachable for
  // Codex because the parse is null (above); this test documents the exact plan shape a future
  // highlight-aware Codex path must NOT produce by accident.
  const options = [
    { value: '1', label: 'Yes, proceed', navOnly: false },
    { value: '2', label: 'Yes, and don\'t ask again for this exact command in this session', navOnly: false },
    { value: '3', label: 'No, tell the agent what to do differently', navOnly: false },
  ];
  const plan = tc.planChoiceKeystrokes({ options, selectedIndex: -1, targetValue: '1', targetLabel: 'Yes, proceed' });
  // No highlight known -> the only plan available is the blind digit. A Codex card must therefore
  // be gated on real highlight evidence, never on this fallback.
  assert.equal(plan && plan.strategy, 'number');
  assert.deepEqual(plan.navFrames, ['1']);
});
