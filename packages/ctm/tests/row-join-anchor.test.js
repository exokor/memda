'use strict';

// The ONE pure rule that keeps painted rows back to the last
// transcript evidence row above a LIVE proof's cut. Every refusal reason gets its own case, and the case-A shape is built
// rather than quoted: the anchor row is equal on both sides, a `tool` summary row sits between the anchor row and the cut, and the
// live screen starts with rows the transcript does not hold (they are the expanded form the transcript collapsed).

const test = require('node:test');
const assert = require('node:assert/strict');
const RowJoin = require('../public/js/row-join');

const { anchorPaintedTail, ANCHOR_SEARCH_ROWS, RUN_MIN_CHARS } = RowJoin;
const TOP = 130;
const FROM = 100;
const ANCHOR = '⏺ Deployed. The sample service reported reached stopped state and then good state, so I am confirming it is actually running and checking the TCP health check (carried check F4):';

// The transcript's own tail, oldest first: a prompt, filler, the anchor narration row, then blank / tool-summary / blank (the rows
// the transcript holds for a block the screen expands), the row the live screen's foreign rows came from, and the final answer.
const T = () => [
  'prompt row: deploy the relay and check its TCP health check first', // 0 prompt
  'filler row one of the transcript, long enough to vote', // 1 text
  'filler row two of the transcript, long enough to vote', // 2 text
  'filler row three of the transcript, long enough to vote', // 3 text
  ANCHOR, // 4 text  <- a
  '', // 5 blank
  '  Ran 4 shell commands', // 6 tool
  '', // 7 blank
  'RUN mkdir -p /srv/app && chown 10001:10001 /srv/app', // 8 text  <- findJoin's cut
  '⏺ The sample service is deployed and running, and I am checking the rest of the checklist now.', // 9
  '⏺ Second answer row of the final answer, long enough to be evidence.', // 10
  '⏺ Third answer row of the final answer, long enough to be evidence.', // 11
  '⏺ Fourth answer row of the final answer, long enough to be evidence.', // 12
];
const KINDS = ['prompt', 'text', 'text', 'text', 'text', 'blank', 'tool', 'blank', 'text', 'text', 'text', 'text', 'text'];
// The painted store's rows [FROM, TOP): 30 unrelated rows with ONE of them the anchor row at index 104 (p).
const painted = (mutate) => {
  const rows = Array.from({ length: TOP - FROM }, (_, i) => `painted store row ${i} of the session, unrelated text`);
  rows[4] = ANCHOR;
  if (mutate) mutate(rows);
  return rows;
};
const call = (over) => anchorPaintedTail(Object.assign({
  transcriptRows: T(), transcriptKinds: KINDS, cut: 8, painted: { from: FROM, rows: painted() }, top: TOP, breaks: [],
}, over || {}));

test('the case-A shape -- the anchor row on both sides, a tool row between it and the cut -- keeps 25 painted rows', () => {
  assert.deepEqual(call(), { ok: true, cut: 5, join: 105, anchored: 25, anchorRow: 4 });
});

test('ANCHOR_SEARCH_ROWS is the seam-replay window and the function is on the frozen export', () => {
  assert.equal(ANCHOR_SEARCH_ROWS, 400);
  assert.equal(Object.isFrozen(RowJoin), true);
  assert.equal(typeof RowJoin.anchorPaintedTail, 'function');
  assert.equal(RUN_MIN_CHARS, 24);
});

// The row hash the history-seam-band beacon names a row by. FNV-1a 32-bit
// over the UTF-8 bytes of stripForCompare(text); the algorithm is LIB/painted-row-recorder.js:91's, which hashes plainRow(text).
// The two agree for a row of plain text plus SGR sequences (no OSC, no U+00A0), so a beacon hash and a store-trace hash can be read
// against each other. 20 fixture rows: plain text, SGR-styled rows and non-ASCII glyphs.
test('hashRow(\'\') is the FNV offset basis, and it agrees with lib/painted-row-recorder over 20 fixture rows', () => {
  const Recorder = require('../lib/painted-row-recorder');
  assert.equal(typeof RowJoin.hashRow, 'function');
  assert.equal(RowJoin.hashRow(''), '811c9dc5');
  const fixtures = [
    'plain ascii row of text',
    '\x1b[1mbold text\x1b[0m',
    '\x1b[32mgreen text\x1b[0m   ',
    '\x1b[0m\x1b[2mdim\x1b[0m',
    '\x1b[38;5;208m256-colour text\x1b[0m',
    '\x1b[1;31mbold red\x1b[0m with plain tail',
    '⏺ The sample service is deployed and running.',
    '│ quoted line of the transcript',
    '  ⎿  Ran 4 shell commands',
    '✻ Worked for 18s · done 4:35 PM',
    'café résumé naïve — em dash',
    '日本語の行',
    'emoji 🚀 and ✓ check',
    '  Ran 4 shell commands',
    'a',
    '',
    '   ',
    'RUN mkdir -p /srv/app && chown 10001:10001 /srv/app',
    'tab\there and "quotes"',
    'x'.repeat(300),
  ];
  assert.equal(fixtures.length, 20);
  for (const row of fixtures) assert.equal(RowJoin.hashRow(row), Recorder.hashRow(row), `parity for ${JSON.stringify(row).slice(0, 40)}`);
  assert.match(RowJoin.hashRow('⏺ box'), /^[0-9a-f]{8}$/);
  assert.match(RowJoin.hashRow('\x1b[1mbold\x1b[0m'), /^[0-9a-f]{8}$/);
});

test('no-evidence: an older host (no kinds at all) names no anchor row', () => {
  assert.deepEqual(call({ transcriptKinds: undefined }), { ok: false, why: 'no-evidence' });
});

test('no-evidence: every row above the cut is tool/chrome/blank -- the transcript holds no evidence to anchor on', () => {
  assert.deepEqual(call({ transcriptKinds: ['tool', 'blank', 'chrome', 'blank', 'tool', 'blank', 'tool', 'blank', 'text', 'text', 'text', 'text', 'text'] }), { ok: false, why: 'no-evidence' });
});

test('short: the anchor row is thinner than one twin run\'s character floor', () => {
  const rows = T();
  rows[4] = 'short ⏺ ok';
  assert.deepEqual(call({ transcriptRows: rows }), { ok: false, why: 'short' });
});

test('t-not-unique: the anchor row occurs twice in the transcript', () => {
  const rows = T();
  rows[1] = ANCHOR; // a second copy, above the walk's reach
  assert.deepEqual(call({ transcriptRows: rows }), { ok: false, why: 't-not-unique' });
});

test('p-absent: no resident painted row equals the anchor row', () => {
  assert.deepEqual(call({ painted: { from: FROM, rows: painted((rows) => { rows[4] = 'painted store row 4 of the session, unrelated text'; }) } }), { ok: false, why: 'p-absent' });
});

test('p-not-unique: two painted rows equal the anchor row, so there is no single anchor', () => {
  assert.deepEqual(call({ painted: { from: FROM, rows: painted((rows) => { rows[9] = ANCHOR; }) } }), { ok: false, why: 'p-not-unique' });
});

test('holes: no hit AND a non-resident entry in the range -- not resident is a different fact from absent', () => {
  const rows = painted((r) => { r[4] = 'painted store row 4 of the session, unrelated text'; r[10] = undefined; });
  assert.deepEqual(call({ painted: { from: FROM, rows } }), { ok: false, why: 'holes' });
  // and with no hole at all the same shape is honestly 'p-absent'
  const solid = painted((r) => { r[4] = 'painted store row 4 of the session, unrelated text'; });
  assert.deepEqual(call({ painted: { from: FROM, rows: solid } }), { ok: false, why: 'p-absent' });
});

test('break: a stretch boundary inside the kept range refuses; at `p` or at `top` it does not', () => {
  assert.deepEqual(call({ breaks: [{ at: 110, reason: 'gapBreak' }] }), { ok: false, why: 'break' });
  assert.deepEqual(call({ breaks: [{ at: TOP - 1, reason: 'gapBreak' }] }), { ok: false, why: 'break' });
  assert.equal(call({ breaks: [{ at: 104, reason: 'gapBreak' }] }).ok, true, 'a break at p has no row on one side of it');
  assert.equal(call({ breaks: [{ at: TOP, reason: 'gapBreak' }] }).ok, true, 'nor at top');
  assert.equal(call({ breaks: [{ at: 103, reason: 'gapBreak' }] }).ok, true, 'nor below p');
  assert.equal(call({ breaks: [null, {}] }).ok, true, 'a malformed entry is not a boundary');
});

test('dup: a kept painted row equal to a DIFFERENT transcript evidence row would be drawn twice', () => {
  assert.deepEqual(call({ painted: { from: FROM, rows: painted((rows) => { rows[10] = T()[10]; }) } }), { ok: false, why: 'dup' });
  // the anchor row itself is exempt (i === a) -- but a second painted copy is the p-not-unique refusal, never a `dup`
  assert.deepEqual(call({ painted: { from: FROM, rows: painted((rows) => { rows[20] = ANCHOR; }) } }), { ok: false, why: 'p-not-unique' });
  // a short evidence row (under RUN_MIN_CHARS) or a non-evidence row is not an anchor-strength duplicate
  const rows = painted((r) => { r[10] = '  Ran 4 shell commands'; r[11] = 'tiny'; });
  assert.equal(call({ painted: { from: FROM, rows } }).ok, true);
});

test('the anchor comparisons use stripForCompare: SGR and trailing blanks are invisible on both sides', () => {
  const rows = T();
  rows[4] = `\x1b[32m${ANCHOR}\x1b[0m   `;
  assert.deepEqual(call({ transcriptRows: rows, painted: { from: FROM, rows: painted((r) => { r[4] = `${ANCHOR} \x1b[0m`; }) } }), { ok: true, cut: 5, join: 105, anchored: 25, anchorRow: 4 });
});

test('the range is [from, top) only, and a cut at the transcript end is still answered', () => {
  // a copy above `from` (an older stretch) is outside the search range joinSeamPage passes
  const rows = painted((r) => { r[4] = 'painted store row 4 of the session, unrelated text'; });
  assert.deepEqual(call({ painted: { from: 106, rows: rows.slice(6) }, top: TOP }), { ok: false, why: 'p-absent' }, 'from 106 the anchor row at 104 is out of range');
  // cut = T.length (a transcript that ends on the tool row): still answered, hidden counts what it hides
  const shorter = T().slice(0, 8);
  const anchored = anchorPaintedTail({ transcriptRows: shorter, transcriptKinds: KINDS.slice(0, 8), cut: 8, painted: { from: FROM, rows: painted() }, top: TOP, breaks: [] });
  assert.deepEqual(anchored, { ok: true, cut: 5, join: 105, anchored: 25, anchorRow: 4 });
  // no inputs at all is a refusal, never a throw (the rule reads nothing but its arguments)
  assert.deepEqual(anchorPaintedTail(), { ok: false, why: 'no-evidence' });
  assert.deepEqual(anchorPaintedTail({}), { ok: false, why: 'no-evidence' });
  assert.deepEqual(call({ top: undefined }), { ok: false, why: 'p-absent' });
});

// ------------------
// The re-draw must paint the platform's own bullet: with the Linux glyph "●" the transcript rows are the
// same document the live screen shows, so findJoin proves; the very same live rows against a macOS render
// ("⏺") are foreign to it and the join refuses (the failure mode being rows drawn twice).

const { parseClaudeTranscript, renderClaudeTranscriptAnsi } = require('../lib/claude-transcript-terminal-renderer');
const Lane = require('../lib/claude-transcript-file-window');
const SGR_ONLY = /\x1b\[[0-9;]*m/g;

// Three assistant TEXT turns, each long enough to wrap to 2 rows at cols 80, with per-turn-unique wording
// (identical wording would let one live row stand in for another transcript row and hide the loss).
function wpTurns(cols, platform) {
  const para = (n) => `Turn ${n}: I inspected the ${['relay', 'scorecard', 'loader'][n - 1]} module and then rewrote `
    + `its ${['retry', 'threshold', 'queue'][n - 1]} handling so the ${['timeout', 'budget', 'backlog'][n - 1]} path is now deterministic.`;
  const records = [];
  let parent = null;
  for (let n = 1; n <= 3; n += 1) {
    const u = `wp-u${n}`;
    const a = `wp-a${n}`;
    records.push({ type: 'user', uuid: u, parentUuid: parent, timestamp: `2026-09-24T00:00:0${n}Z`,
      message: { role: 'user', content: `prompt number ${n}` } });
    records.push({ type: 'assistant', uuid: a, parentUuid: u, timestamp: `2026-09-24T00:00:1${n}Z`,
      message: { role: 'assistant', content: [{ type: 'text', text: para(n) }] } });
    parent = a;
  }
  const turns = parseClaudeTranscript(records);
  const rendered = platform
    ? renderClaudeTranscriptAnsi(turns, { cols, platform })
    : renderClaudeTranscriptAnsi(turns, { cols });
  const kinds = rendered.rows.map((row, ri) => (rendered.rowChrome[ri]
    ? 'chrome'
    : Lane._internal.historyRowKindOfTurn(turns[rendered.rowTurns[ri]]?.kind, row)));
  return { turns, rendered, kinds };
}

// The live screen: the rendered rows from the first row of the 2nd assistant turn to the end, plus the
// idle composer band (rule / bare "❯ " / rule / status line).
function wpLiveRows(rendered, turns) {
  const assistantIdx = turns.map((t, i) => (t.kind === 'assistant' ? i : -1)).filter((i) => i >= 0);
  const secondAssistantTurn = assistantIdx[1];
  const start = rendered.rowTurns.indexOf(secondAssistantTurn);
  return rendered.rows.slice(start).concat([
    '─'.repeat(80), '❯ ', '─'.repeat(80), '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ]);
}

test('live "●" rows prove against a Linux render but refuse against the default (macOS) render', () => {
  const cols = 80;
  const linux = wpTurns(cols, 'linux');
  const mac = wpTurns(cols, undefined);
  // The fixture is what its own comment claims: exactly three assistant turns, each wrapping to >= 2 rows.
  const assistantTurns = linux.turns.map((t, i) => (t.kind === 'assistant' ? i : -1)).filter((i) => i >= 0);
  assert.equal(assistantTurns.length, 3);
  for (const turn of assistantTurns) {
    const rows = linux.rendered.rows.filter((_, ri) => linux.rendered.rowTurns[ri] === turn);
    assert.ok(rows.length >= 2, `assistant turn ${turn} wraps to >= 2 rows (got ${rows.length})`);
    assert.match(rows[0].replace(SGR_ONLY, ''), /^● /, 'and its first row carries the Linux bullet');
  }

  const liveRows = wpLiveRows(linux.rendered, linux.turns);
  const start = linux.rendered.rowTurns.indexOf(assistantTurns[1]);

  const proven = RowJoin.findJoin({
    transcriptRows: linux.rendered.rows, transcriptKinds: linux.kinds, painted: { from: 0, rows: [] }, liveRows,
  });
  assert.equal(proven.kind, 'proven', `Linux render must prove (got ${JSON.stringify(proven)})`);
  assert.equal(proven.cut, start, 'the cut is the first live row\'s index in the transcript');

  const refused = RowJoin.findJoin({
    transcriptRows: mac.rendered.rows, transcriptKinds: mac.kinds, painted: { from: 0, rows: [] }, liveRows,
  });
  assert.equal(refused.kind, 'none', `the same live rows must refuse against a ⏺ render (got ${JSON.stringify(refused)})`);
});

test('isLiveChrome accepts both platform bullets on the observed chrome shapes and neither on prose/footer rows', () => {
  for (const glyph of ['●', '⏺']) {
    assert.equal(RowJoin.isLiveChrome(`${glyph} Ran 2 shell commands`), true, `${glyph} Ran ...`);
    assert.equal(RowJoin.isLiveChrome(`${glyph} Background command "x" completed (exit code 0)`), true, `${glyph} Background command ...`);
    assert.equal(RowJoin.isLiveChrome(`${glyph} Read foo.md (21 lines)`), true, `${glyph} Read ...`);
  }
  assert.equal(RowJoin.isLiveChrome('● high · /effort'), false, 'the macOS effort footer is not chrome under either glyph');
  assert.equal(RowJoin.isLiveChrome('● This is the scheduled fallback firing'), false, 'a ● prose row is not chrome');
});

// ---------------
// The wrap-tolerant seam comparison. Claude and CTM wrap the SAME paragraph at different columns, so a token
// that straddles a wrap boundary differs on the two sides even though every character is identical (one side
// breaks at a hyphen, the other inside the hyphenated token itself).
// A transcript row counts as shown when the shipped word test says so (arm 1, unchanged) OR -- for a row of at
// least WTC_MIN_FRAGMENT non-space characters -- when its whitespace-free text occurs in the whitespace-free,
// in-order concatenation of the window's rows (arm 2). Fixtures are made-up rows, never
// transcript text.
const { shownByText, WTC_MIN_FRAGMENT } = RowJoin;
const WT_KINDS = (rows) => rows.map(() => 'text');
const WT_TWIN = [
  '  - Alpha twin row of the transcript, long enough to be evidence here',
  '  - Bravo twin row of the transcript, long enough to be evidence here',
  '  - Charlie twin row of the transcript, long enough to be evidence',
  '  - Delta twin row of the transcript, long enough to be evidence',
];
const WT_JOIN = (transcriptRows, liveRows, over) => RowJoin.findJoin(Object.assign({
  transcriptRows, transcriptKinds: WT_KINDS(transcriptRows), painted: { from: 0, rows: [] }, liveRows,
}, over || {}));

test('a hyphenated URL bullet the transcript wraps into 3 rows and the screen into 2 proves (was an overlap)', () => {
  // The transcript draws the bullet at 3 rows (wrapping INSIDE the token `foxtrot-`: `…echo-fox` / `trot-golf…`), the
  // screen at 2 (wrapping at the hyphen: `…delta-echo-` / `foxtrot-golf…`). Both draw the same character stream. Today
  // the word test cannot cover the screen's `foxtrot-` and the transcript's wrap rows hold `fox`/`trot-` the screen never
  // shows as words, so wordCut refuses and the join falls back to an overlap that only labels the repeat. With arm 2 the
  // wrap rows are recognised and the cut lands on the first transcript row the screen shows (T[1]).
  const T = [
    '  - An earlier row of the transcript page, long enough to be evidence',
    '  - Sample fixture post (wrap demo)',
    '    (https://example.com/sample-wrap-demo-alpha-bravo-charlie-delta-echo-fox',
    '    trot-golf-hotel-india-juliett-kilo)',
    ...WT_TWIN,
  ];
  const live = [
    '  - Sample fixture post (wrap demo) (https://example.com/sample-wrap-demo-alpha-bravo-charlie-delta-echo-',
    'foxtrot-golf-hotel-india-juliett-kilo)',
    ...WT_TWIN,
  ];
  assert.deepEqual(WT_JOIN(T, live), { kind: 'proven', by: 'words', cut: 1, index: 0, run: 4, verified: true, hidden: 7, below: 0 });
});

test('the painted-twin path verifies against the redrawn window rows P.slice(twin.p).concat(live)', () => {
  // The painted rows ARE the screen: they redraw the bullet in its 2-row wrap, so the transcript's 3-row wrap sits
  // below the twin and every one of its wrap rows holds a word the terminal does not show. Today every twin is
  // refused (`none`/`unverified`); with the painted-twin call site passing its window rows through, the first twin
  // proves.
  const T = [
    '  - An earlier row of the transcript page, long enough to be evidence here',
    ...WT_TWIN,
    '  - Sample fixture post (wrap demo)',
    '    (https://example.com/sample-wrap-demo-alpha-bravo-charlie-delta-echo-fox',
    '    trot-golf-hotel-india-juliett-kilo)',
  ];
  const paintedRows = [
    ...WT_TWIN,
    '  - Sample fixture post (wrap demo) (https://example.com/sample-wrap-demo-alpha-bravo-charlie-delta-echo-',
    'foxtrot-golf-hotel-india-juliett-kilo)',
  ];
  const join = RowJoin.findJoin({ transcriptRows: T, transcriptKinds: WT_KINDS(T), painted: { from: 40, rows: paintedRows }, liveRows: [] });
  assert.deepEqual(join, { kind: 'proven', by: 'twin', cut: 2, index: 41, run: 3, verified: true, hidden: 6, below: 0 });
});

test('a row thinner than WTC_MIN_FRAGMENT that occurs inside a longer screen row is still a loss', () => {
  const T = [
    '  - The batch looks graded as reported in the write-up, long enough to vote',
    'ok',
    ...WT_TWIN,
  ];
  const live = [
    '  - The batch looks graded as reported in the write-up, long enough to vote',
    ...WT_TWIN,
  ];
  // `ok` is literally inside the screen row (`looks`) -- but it is 2 characters, under the floor, so arm 2 must NOT
  // rescue it: the join stays an overlap, and wordCut names the loss at the `ok` row (index 1).
  assert.equal(shownByText('ok', live), false, 'the 2-character row is below WTC_MIN_FRAGMENT');
  assert.equal(WT_JOIN(T, live).kind, 'overlap');
  const why = {};
  assert.equal(RowJoin.wordCut(T, 2, live.slice(0, 1), why), null);
  assert.deepEqual(why, { rule: 'loss', at: 1 });
});

test('a row whose characters are genuinely absent from the screen stays a loss', () => {
  const T = [
    '  - The batch looks graded as reported in the write-up, long enough to vote',
    '  - zzzz absent row of the transcript, long enough to be evidence',
    ...WT_TWIN,
  ];
  const live = [
    '  - The batch looks graded as reported in the write-up, long enough to vote',
    ...WT_TWIN,
  ];
  assert.equal(shownByText(T[1], live), false, 'the row is long enough for the floor but its text is not on the screen');
  assert.equal(WT_JOIN(T, live).kind, 'overlap');
  const why = {};
  assert.equal(RowJoin.wordCut(T, 2, live.slice(0, 1), why), null);
  assert.deepEqual(why, { rule: 'loss', at: 1 });
});

test('shownByText and WTC_MIN_FRAGMENT ride the frozen export, and seam-replay requires the same one', () => {
  assert.equal(Object.isFrozen(RowJoin), true);
  assert.equal(typeof shownByText, 'function');
  assert.equal(WTC_MIN_FRAGMENT, 8);
  // The corpus metric must not re-implement arm 2: it calls RowJoin.shownByText.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'bin', 'seam-replay.js'), 'utf8');
  assert.match(src, /RowJoin\.shownByText\(/, 'bin/seam-replay.js calls RowJoin.shownByText, not its own copy');
  assert.doesNotMatch(src, /const WTC_MIN_FRAGMENT\b/, 'no second WTC_MIN_FRAGMENT in the harness');
});

// --- compaction-boundary and turn-separator event rows ----------------------------
// The Codex reader now classifies the `• Context compacted · Ns` and `  Worked for Ns • H:MM PM` rows as
// EVIDENCE (kind `text`) by their `metadata.kind` (lib/raw-codex-history-window.js), and the renderer draws
// the TUI-parity text (lib/codex-owned-cells.js). Before that these rows were `tool` and contributed no words,
// so a live screen holding only them joined `none`/`noknown` and CTM re-drew the transcript above it with
// "join not proven · rows may repeat". The fixtures are made-up rows in the TUI's own formats.
const CX_BLOCK = [
  '• Context compacted · 5s',
  '',
  '  Worked for 9s • 7:53 PM',
  '',
];
const CX_EV = ['text', 'blank', 'text', 'blank'];
const CX_TOOL = ['tool', 'blank', 'tool', 'blank'];
const cxJoin = (transcriptRows, transcriptKinds, liveRows) =>
  RowJoin.findJoin({ transcriptRows, transcriptKinds, painted: { from: 0, rows: [] }, liveRows });

test('a block of 4 compaction/separator event rows classified as evidence proves against a live screen that shows them', () => {
  assert.deepEqual(cxJoin(CX_BLOCK, CX_EV, CX_BLOCK),
    { kind: 'proven', by: 'words', cut: 0, index: 0, run: 3, verified: true, hidden: 4, below: 0 });
  // The same proof survives the idle composer band the real screen carries below the newest event rows.
  const live = CX_BLOCK.concat(['─'.repeat(80), '❯ ', '─'.repeat(80), '  ⏵⏵ auto mode on (shift+tab to cycle)']);
  assert.deepEqual(cxJoin(CX_BLOCK, CX_EV, live),
    { kind: 'proven', by: 'words', cut: 0, index: 0, run: 3, verified: true, hidden: 4, below: 0 });
});

test('counterfactual: the SAME rows classified `tool` refuse -- the join is `none`/`noknown`', () => {
  // This is the pre-fix behaviour: promote only the two event kinds, never every `system` row.
  assert.deepEqual(cxJoin(CX_BLOCK, CX_TOOL, CX_BLOCK),
    { kind: 'none', cut: 4, reason: 'noknown', verified: false, hidden: 0, below: 0 });
});

test('two distinct compactions with different durations are NOT merged', () => {
  const second = [
    '• Context compacted · 12s',
    '',
    '  Worked for 20s • 7:54 PM',
    '',
  ];
  const T = CX_BLOCK.concat(second);
  const K = CX_EV.concat(CX_EV);
  // The screen shows the SECOND block only: the join cuts at transcript row 4 (the second compaction), never
  // row 0 -- the two blocks are told apart by their own durations, so the block the reader is looking at is
  // the block that proves.
  assert.deepEqual(cxJoin(T, K, second),
    { kind: 'proven', by: 'words', cut: 4, index: 0, run: 3, verified: true, hidden: 4, below: 0 });
  // A screen showing only the FIRST block refuses (the second block's rows are genuinely gone -- a loss),
  // rather than silently joining the wrong, identical-looking block.
  assert.deepEqual(cxJoin(T, K, CX_BLOCK),
    { kind: 'none', cut: 8, reason: 'loss', verified: false, hidden: 0, below: 0 });
});
