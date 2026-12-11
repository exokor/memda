'use strict';

// Terminal clean copy -- unit tests for the pure copy helper: the row-collapse API,
// the abuse cases and the width-independence meta-test.
//
// The module under test is the pure half (`public/js/terminal/clean-copy.js`). The renderer below is
// CTM's OWN Claude-TUI re-draw (`lib/claude-transcript-terminal-renderer.js`), used to
// generate the `ctm-renderer` fixtures and by the meta-test to prove the source-span match is width-independent.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CleanCopy = require('../public/js/terminal/clean-copy.js');
const renderer = require('../lib/claude-transcript-terminal-renderer');

const {
  isCjk, needsJoinSpace, cleanRows, skeleton, matchSource, markdownToPlain, rowsFromStrings,
} = CleanCopy;

const GOLDEN_DIR = path.join(__dirname, 'golden', 'clean-copy');
const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const WIDTHS = [];
for (let w = 60; w <= 160; w += 10) WIDTHS.push(w);

// ------------------------------------------------------------------------------------------------
// The blockquote sample, verbatim. Kept as raw strings so the golden in
// tests/golden/clean-copy/synthetic-sample-cn.json and this test cannot drift apart silently: the
// golden is compared against these exact rows.
// ------------------------------------------------------------------------------------------------
const SAMPLE_ROWS = [
  '  ▎ 明天的天气整体不错，"多云转晴" 这个说法是准确的，最高气温大约 22 度（属于这个季节的正常范围，早晚会凉一些，出门记得带一件薄外套）。',
  '  ▎',
  '  ▎ 需要留意的是，午后山区可能有短时阵雨，城区大概只有三成概率。出门前再确认一次最新的预报会更稳妥，随身带把伞也不占地方，雨停之后气温会略降，夜里风也会小一些。周末两天以晴到多云为主，早',
  '  ▎ 晚温差有点大，出门时按体感穿。',
];
const SAMPLE_PARA_1 = '明天的天气整体不错，"多云转晴" 这个说法是准确的，最高气温大约 22 度（属于这个季节的正常范围，早晚会凉一些，出门记得带一件薄外套）。';
const SAMPLE_PARA_2 = '需要留意的是，午后山区可能有短时阵雨，城区大概只有三成概率。出门前再确认一次最新的预报会更稳妥，随身带把伞也不占地方，雨停之后气温会略降，夜里风也会小一些。周末两天以晴到多云为主，早晚温差有点大，出门时按体感穿。';

// ------------------------------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------------------------------

function loadFixtures() {
  return fs.readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => ({ file, ...JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, file), 'utf8')) }));
}

function renderRows(source, cols) {
  return renderer.renderClaudeHistoryMessages([{ role: 'assistant', text: source }], { cols })
    .ansi.split('\r\n')
    .map((row) => row.replace(SGR_RE, ''));
}

// Per the spec: "after collapsing runs of blank lines"; trailing blanks are noise on both sides of the
// comparison (the renderer right-trims, markdown sources need not).
function normalizeBlock(text) {
  return String(text).split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n(?:[ \t]*\n)+/g, '\n\n');
}

function cleanSource(source, cols) {
  return cleanRows(rowsFromStrings(renderRows(source, cols)));
}

// ------------------------------------------------------------------------------------------------
// The fixtures themselves
// ------------------------------------------------------------------------------------------------

test('the golden directory holds 9 fixtures, each with cols/rows/source/note and a wrapped paragraph', () => {
  const fixtures = loadFixtures();
  assert.equal(fixtures.length, 9, `expected 9 fixtures, got ${fixtures.length}: ${fixtures.map((f) => f.file).join(', ')}`);
  const notes = new Set();
  for (const fx of fixtures) {
    assert.ok(Number.isInteger(fx.cols) && fx.cols > 0, `${fx.file}: cols is a positive integer`);
    assert.ok(Array.isArray(fx.rows) && fx.rows.length >= 2, `${fx.file}: rows is a non-empty array`);
    assert.ok(fx.rows.every((r) => typeof r === 'string'), `${fx.file}: every row is a string`);
    assert.ok(!SGR_RE.test(fx.rows.join('\n')), `${fx.file}: rows carry no ANSI (the clean-copy path strips it)`);
    assert.equal(typeof fx.source, 'string', `${fx.file}: source is a string`);
    assert.ok(fx.source.length > 0, `${fx.file}: source is non-empty`);
    assert.equal(typeof fx.note, 'string', `${fx.file}: note records how it was produced`);
    notes.add(fx.note);
    // At least one wrapped paragraph: the screen has more rows than the cleaned text has lines.
    const cleaned = cleanRows(rowsFromStrings(fx.rows));
    assert.ok(
      cleaned.split('\n').length < fx.rows.length,
      `${fx.file}: at least one row pair was rejoined (a wrapped paragraph), got\n${JSON.stringify(cleaned)}`,
    );
  }
  assert.ok([...notes].some((n) => n === 'ctm-renderer'), 'the renderer-generated fixtures are marked ctm-renderer');
  assert.ok([...notes].some((n) => n.startsWith('synthetic-sample')), 'the blockquote sample is marked synthetic-sample*');
});

test('the blockquote sample fixture is the rows in this test, verbatim', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'synthetic-sample-cn.json'), 'utf8'));
  assert.deepStrictEqual(fx.rows, SAMPLE_ROWS);
  assert.equal(fx.source, `${SAMPLE_PARA_1}\n\n${SAMPLE_PARA_2}`);
  assert.strictEqual(cleanRows(rowsFromStrings(fx.rows)), fx.source, 'the fixture cleans to its own source');
});

// ------------------------------------------------------------------------------------------------
// The blockquote sample
// ------------------------------------------------------------------------------------------------

test('cleanRows on the blockquote sample yields two paragraphs, one blank line apart, no gutter, no indent', () => {
  const out = cleanRows(rowsFromStrings(SAMPLE_ROWS));
  const lines = out.split('\n');
  assert.equal(lines.length, 3, `two paragraphs separated by exactly one empty line:\n${JSON.stringify(out)}`);
  assert.equal(lines[1], '', 'the middle line is the single empty separator');
  assert.equal(lines[0], SAMPLE_PARA_1);
  assert.equal(lines[2], SAMPLE_PARA_2);
  assert.ok(!out.includes('▎'), 'no blockquote gutter survives');
  assert.ok(lines.every((l) => !/^ /.test(l)), 'no line keeps a leading space');
  assert.ok(lines[2].includes('早晚温差有点大'), 'the mid-sentence hard wrap is rejoined');
});

test('an explicit `edge` does not change the blockquote sample', () => {
  const rows = rowsFromStrings(SAMPLE_ROWS);
  assert.strictEqual(cleanRows(rows, { edge: 186 }), cleanRows(rows));
});

// ------------------------------------------------------------------------------------------------
// Every fixture cleans to its own source
// ------------------------------------------------------------------------------------------------

test('every golden fixture cleans to markdownToPlain(source)', () => {
  const limits = [];
  for (const fx of loadFixtures()) {
    const cleaned = normalizeBlock(cleanRows(rowsFromStrings(fx.rows)));
    const expected = normalizeBlock(markdownToPlain(fx.source));
    if (cleaned !== expected) limits.push(fx.file);
  }
  assert.deepStrictEqual(limits, [], 'no fixture hits an unlisted screen-tier limit');
});

// The known limit: a join across scripts gains one space that the source did not have.
// A Latin digit hard-wrapped just before a CJK glyph is exactly this shape and is NOT a failure --
// the space is the intended separator. This test names the case so the rule is explicit.
test('a mixed-script wrap gains exactly one join space', () => {
  const rows = rowsFromStrings([
    '  ▎ 出门前再确认一次最新的预报会更稳妥，随身带把伞也不占地方，夜里气温大约 22',
    '  ▎ 度左右。',
  ]);
  const out = cleanRows(rows);
  assert.equal(out, '出门前再确认一次最新的预报会更稳妥，随身带把伞也不占地方，夜里气温大约 22 度左右。');
  assert.ok(out.includes('22 度'), 'Latin digit + CJK joins with a space (needsJoinSpace("2","度") === true)');
});

// ------------------------------------------------------------------------------------------------
// Hanging indent: the list-only proof of a wrap
// ------------------------------------------------------------------------------------------------

// `edge` is the wrap width -- the terminal's real wrap column. The default (the largest lastCol over
// the selection) is a proxy that UNDER-estimates it whenever the selection never reaches the margin,
// so a hand-built short block states the terminal width explicitly. The point of these two tests is
// the hanging indent: a deeper indent is a wrap proof ONLY in
// the list shape, and the greedy test must not be able to produce the join by accident.
const TERMINAL_EDGE = 100;

test('an indented Python snippet stays line-for-line (indent is not a wrap proof)', () => {
  const rows = rowsFromStrings([
    '    def f():',
    '        return 1',
    '        x = 2',
  ]);
  assert.equal(
    cleanRows(rows, { edge: TERMINAL_EDGE }),
    'def f():\n    return 1\n    x = 2',
    'the block keeps its indent RELATIVE to its own left edge, and no row joins the row above',
  );
});

test('a 4-row JSON object stays line-for-line', () => {
  const rows = rowsFromStrings([
    '    {',
    '      "name": "memda",',
    '      "count": 3,',
    '      "ok": true',
  ]);
  assert.equal(
    cleanRows(rows, { edge: TERMINAL_EDGE }),
    '{\n  "name": "memda",\n  "count": 3,\n  "ok": true',
  );
});

test("a wrapped list item at the marker's hanging indent still joins", () => {
  // CTM's own re-draw emits an unbreakable item as a marker-only row (`⏺ 1.` -> `1.`) followed by its
  // content at the hanging indent (marker + one separator cell = 3). The marker row is 2 cells wide, so
  // the greedy test cannot prove this wrap -- `hungUnder` is the only proof, and it must still fire.
  const rows = rowsFromStrings([
    '  1.',
    '     第一个步骤的说明文字，长到在终端里必须换行显示，这里再补一些字凑够长度以便观察换行行为',
  ]);
  assert.equal(
    cleanRows(rows, { edge: TERMINAL_EDGE }),
    '1. 第一个步骤的说明文字，长到在终端里必须换行显示，这里再补一些字凑够长度以便观察换行行为',
    'a marker-only row is joined with its content at the hanging indent',
  );
});

test('a deeper indent is not a wrap proof outside the list shape, or off the hanging indent', () => {
  // (a) plain text, second row indented deeper (7 cells, 5 after the block's common indent of 2): the
  // row was indented deliberately, not wrapped, so it keeps its own line and its relative indent.
  assert.equal(
    cleanRows(rowsFromStrings(['  第一行文字', '       缩进更深的第二行']), { edge: TERMINAL_EDGE }),
    '第一行文字\n     缩进更深的第二行',
  );
  // (b) a marker row, but the next row is NOT at the hanging indent (2 cells after the common indent
  // is removed, not the marker's 3): no join.
  assert.equal(
    cleanRows(rowsFromStrings(['  1. 一条比较短的列表项', '    没有对齐到悬挂缩进的下一行']), { edge: TERMINAL_EDGE }),
    '1. 一条比较短的列表项\n  没有对齐到悬挂缩进的下一行',
  );
});

// ------------------------------------------------------------------------------------------------
// The row-start `|` rule
//
// The old `^\|` rule read ANY row
// whose content starts with a shell pipe as a table row, so a hard wrap that landed just before a
// `| awk ...` continuation was never rejoined. A row opens a table block only when it also
// CLOSES with `|`; a lone leading pipe is a shell continuation.
// ------------------------------------------------------------------------------------------------

// A monitoring one-liner, the shape of the command the clean-copy fixtures hold: one long line
// with a `| awk` stage the terminal wrap lands just before.
const CMD = "cd /srv/app; while :; do clear; date; ps -o pid,etime,%cpu,rss,command -p \"$(pgrep -f 'run-server.js serve' | paste -sd, -)\" 2>/dev/null | cut -c1-110; echo; ls -lhT /var/log/app/current/*/*.log /srv/app/state/*.json /srv/app/archive/2026/*/*.gz /srv/app/exports/*.csv 2>/dev/null | awk '{print $5, $8, $10}'; [ -f /var/log/app/server.err ] && tail -3 /var/log/app/server.err | cut -c1-150; sleep 10; done";

// A hard CHAR wrap: chunk the command every `width` cells, so a token may be split mid-word exactly
// as a terminal does when it runs out of columns.
function charWrapCommand(cmd, width, indent) {
  const rows = [];
  for (let i = 0; i < cmd.length; i += width) rows.push(indent + cmd.slice(i, i + width));
  return rows;
}

// A word wrap: break at the last space that fits, never mid-token (Claude Code's own PTY wrap).
function wordWrapCommand(cmd, width, indent) {
  const rows = [];
  let i = 0;
  while (i < cmd.length) {
    let end = Math.min(i + width, cmd.length);
    if (end < cmd.length) {
      const sp = cmd.lastIndexOf(' ', end);
      if (sp > i) end = sp;
    }
    rows.push(indent + cmd.slice(i, end));
    i = end;
    while (cmd[i] === ' ') i++;
  }
  return rows;
}

function pipeRowIndex(rows) {
  return rows.findIndex((r) => r.replace(/^ +/, '').startsWith('| '));
}

test('a char wrap landing on `| awk` rejoins to one line', () => {
  // Hard-wrap exactly at the `| awk` stage, so a continuation row's content IS the shell pipe
  // ("the row starts \" | awk\""), not a table row. This is the exact shape the old `^\|` rule broke.
  const awkAt = CMD.indexOf('| awk');
  assert.ok(awkAt > 0, 'the command has a `| awk` stage');
  const rows = charWrapCommand(CMD, awkAt, '  ');
  const pipeRow = pipeRowIndex(rows);
  assert.ok(pipeRow > 0, `a continuation row starts with \`| \`; rows:\n${rows.map((r, i) => `${i}: ${JSON.stringify(r.slice(0, 12))}`).join('\n')}`);
  assert.equal(rows[pipeRow].replace(/^ +/, '').slice(0, 2), '| ', 'that row opens with `| `');
  const out = cleanRows(rowsFromStrings(rows));
  assert.equal(out.split('\n').length, 1, `the wrapped command rejoins to one line:\n${JSON.stringify(out)}`);
  assert.ok(!out.includes('\n'), 'no newline survives the join');
  assert.ok(out.startsWith('cd /srv/app;'), 'the join keeps the command head');
  assert.ok(out.endsWith('done'), 'the join keeps the command tail');
});

test('a word wrap at 161 cols that breaks before `|` rejoins to the command exactly', () => {
  const rows = wordWrapCommand(CMD, 161, '  ');
  assert.ok(pipeRowIndex(rows) > 0, 'the wrap lands at the space before the `| awk` token');
  assert.strictEqual(cleanRows(rowsFromStrings(rows)), CMD, 'the word wrap rejoins to the command verbatim');
});

test('the synthetic 3 word-wrapped rows (cols 202) rejoin to the command exactly', () => {
  const rows = [
    "  cd /srv/app; while :; do clear; date; ps -o pid,etime,%cpu,rss,command -p \"$(pgrep -f 'run-server.js serve' | paste -sd, -)\" 2>/dev/null | cut -c1-110; echo; ls -lhT /var/log/app/current/*/*.log",
    "  /srv/app/state/*.json /srv/app/archive/2026/*/*.gz /srv/app/exports/*.csv 2>/dev/null | awk '{print $5, $8, $10}'; [ -f /var/log/app/server.err ] && tail -3 /var/log/app/server.err | cut -c1-150;",
    '  sleep 10; done',
  ];
  assert.strictEqual(cleanRows(rowsFromStrings(rows)), CMD, 'the 3 synthetic rows rejoin to the one-line command');
});

test('a table row that both opens and closes with `|` still breaks', () => {
  // `|a|b|` has no space after the first pipe, so it is not a blockquote gutter; only the new
  // PIPE_TABLE_RE can stop the greedy join from running (the block's own 4 cols make it fire).
  assert.equal(cleanRows(rowsFromStrings(['|a|b|', '|c|d|'])), '|a|b|\n|c|d|');
  // A space-separated pair IS a blockquote gutter (`| `), which the pass strips; the block's own
  // width is stated so the indent rule keeps them apart (no token fits the margin).
  assert.equal(cleanRows(rowsFromStrings(['| a | b |', '| c | d |']), { edge: 100 }), 'a | b |\nc | d |');
  // A separator row opens its own block too.
  assert.equal(
    cleanRows(rowsFromStrings(['| a | b |', '|---|---|', '| c | d |']), { edge: 100 }),
    '| a | b |\n|---|---|\n| c | d |',
  );
});

test('a lone leading pipe (a shell continuation) is NOT a table row', () => {
  // A row starting with a single `|` and no closing `|` must join the row above.
  // edge is the terminal width, so the first row genuinely reached the margin and wrapped.
  assert.equal(
    cleanRows(rowsFromStrings(['find /var/log -type f -name "*.log" 2>/dev/null', "| awk '{print $1}'"]), { edge: 40 }),
    "find /var/log -type f -name \"*.log\" 2>/dev/null | awk '{print $1}'",
  );
});

// ------------------------------------------------------------------------------------------------
// matchSource
// ------------------------------------------------------------------------------------------------

const REPLY = SAMPLE_PARA_2;

test('a whole-reply selection matches and spans the reply source', () => {
  const hit = matchSource(renderRows(REPLY, 100).join('\n'), [{ key: 'r1', text: REPLY }]);
  assert.ok(hit, 'the reply was found');
  assert.equal(hit.key, 'r1');
  assert.strictEqual(skeleton(REPLY.slice(hit.start, hit.end)).chars, skeleton(REPLY).chars, 'the span covers the whole skeleton');
});

test('a mid-paragraph partial selection matches the reply it came from', () => {
  // Render wide enough that the anchor stays on one row, then slice mid-paragraph.
  const raw = renderRows(REPLY, 1000).join('\n');
  const from = raw.indexOf('随身带把伞');
  assert.notEqual(from, -1, 'the fixture text contains the anchor');
  const sel = raw.slice(from, from + 40);
  const hit = matchSource(sel, [{ key: 'r1', text: REPLY }]);
  assert.ok(hit, 'a mid-paragraph slice matches');
  assert.equal(hit.key, 'r1');
  assert.ok(hit.start > 0, 'the span starts inside the source, not at 0');
  assert.ok(skeleton(REPLY.slice(hit.start, hit.end)).chars.includes(skeleton(sel).chars), 'the span covers the selection');
});

test('a selection starting mid-word still matches', () => {
  const latin = loadFixtures().find((f) => f.file === 'en-paragraph-100.json').source;
  const raw = renderRows(latin, 120).join('\n');
  const from = raw.indexOf('ewline');
  assert.notEqual(from, -1, 'the anchor is present');
  const hit = matchSource(raw.slice(from, from + 30), [{ key: 'en', text: latin }]);
  assert.ok(hit, 'a mid-word start still matches (the skeleton is subscripted, not word-aligned)');
  assert.equal(hit.key, 'en');
});

test('a selection spanning an ordered list matches that reply', () => {
  const listSource = loadFixtures().find((f) => f.file.startsWith('cn-list-')).source;
  const hit = matchSource(renderRows(listSource, 100).join('\n'), [{ key: 'list', text: listSource }]);
  assert.ok(hit, 'the list reply was found');
  assert.equal(hit.key, 'list');
  assert.strictEqual(skeleton(listSource.slice(hit.start, hit.end)).chars, skeleton(listSource).chars);
});

test('tool output matches nothing -> null', () => {
  const replies = [{ key: 'r1', text: REPLY }];
  assert.equal(matchSource('  ⎿  Ran 3 shell commands\n     git status --porcelain   ok', replies), null);
  assert.equal(matchSource('Bash(git push origin main)', replies), null);
});

test('a 5-character selection is below minChars -> null', () => {
  assert.equal(matchSource('随身带把伞', [{ key: 'r1', text: REPLY }]), null);
  // ... and it is the length rule, not a failure to find it: minChars can be lowered.
  assert.ok(matchSource('随身带把伞', [{ key: 'r1', text: REPLY }], { minChars: 1 }));
});

test('replies are searched newest-first', () => {
  const raw = renderRows(REPLY, 100).join('\n');
  const hit = matchSource(raw, [
    { key: 'newest', text: REPLY },
    { key: 'older', text: REPLY },
  ]);
  assert.equal(hit.key, 'newest');
});

test('a selection crossing two replies matches neither -> null', () => {
  const sel = `${renderRows(SAMPLE_PARA_1, 100).join('\n')}\n${renderRows(REPLY, 100).join('\n')}`;
  assert.equal(matchSource(sel, [{ key: 'a', text: SAMPLE_PARA_1 }, { key: 'b', text: REPLY }]), null);
});

// The span must end where the SELECTION ended. The old rule ran `end` on over
// spaces and any punctuation up to the next letter, so selecting `foo` out of `foo, bar` returned a
// span ending after `, ` -- text the owner never selected.
test('the span stops where the selection stopped -- `foo` in `foo, bar` stays `foo`', () => {
  const replies = [{ key: 'r', text: 'foo, bar' }];
  const bare = matchSource('foo', replies, { minChars: 3 });
  assert.ok(bare, 'the selection matched');
  assert.equal(replies[0].text.slice(bare.start, bare.end), 'foo', 'the trailing `, ` is NOT swallowed');
  const withComma = matchSource('foo,', replies, { minChars: 3 });
  assert.ok(withComma, 'the selection matched');
  assert.equal(replies[0].text.slice(withComma.start, withComma.end), 'foo,', 'a comma the owner did select is kept');
});

test('the sample paragraph keeps its closing 。） and does not run into the next line', () => {
  const sel = cleanRows(rowsFromStrings(SAMPLE_ROWS)).split('\n')[0]; // the cleaned-screen output of paragraph 1
  assert.equal(sel, SAMPLE_PARA_1, 'the cleaned screen produced the paragraph verbatim');
  const text = `前一句，${SAMPLE_PARA_1}\n\n后面一句`;
  const hit = matchSource(sel, [{ key: 'p1', text }]);
  assert.ok(hit, 'the paragraph matched inside the larger reply');
  assert.strictEqual(text.slice(hit.start, hit.end), SAMPLE_PARA_1, 'the span is exactly the paragraph, 。） included');
});

test('a selection starting with a quote keeps the opening quote', () => {
  const hit = matchSource('"多云转晴" 这个说法是准确的', [{ key: 'p1', text: SAMPLE_PARA_1 }]);
  assert.ok(hit, 'the selection matched');
  assert.strictEqual(SAMPLE_PARA_1.slice(hit.start, hit.end), '"多云转晴" 这个说法是准确的');
});

test('a `**bold**` word selected keeps both `**` pairs, and markdownToPlain strips them', () => {
  const text = 'This line has **emphasized** markup in it';
  const hit = matchSource('emphasized', [{ key: 'b', text }]);
  assert.ok(hit, 'the selection matched');
  assert.strictEqual(text.slice(hit.start, hit.end), '**emphasized**', 'the span grew over the inline markup');
  assert.strictEqual(markdownToPlain(text.slice(hit.start, hit.end)), 'emphasized', 'and cleans to the word alone');
});

// The same text sent twice is NOT ambiguous -- each copy holds the selection
// exactly once, so the first reply in the newest-first list wins, i.e. the newest copy. Ambiguity is
// judged per REPLY (how many times one reply holds the selection), never per conversation.
test('a duplicated reply resolves to the newest copy', () => {
  const sel = renderRows(REPLY, 100).join('\n');
  const hit = matchSource(sel, [
    { key: 'newest', text: REPLY },
    { key: 'older-copy', text: REPLY },
  ]);
  assert.ok(hit, 'the selection matched');
  assert.equal(hit.key, 'newest', 'the newest copy of the same text wins');
});

// A reply holding the selection TWICE cannot say which occurrence was copied, so
// it is skipped and the search FALLS THROUGH to the next, older reply; it returns null only when no
// reply can disambiguate.
test('a reply holding the selection twice falls through to the next reply', () => {
  const doubled = `${REPLY}\n\n${REPLY}`;
  const sel = renderRows(REPLY, 100).join('\n');
  const hit = matchSource(sel, [{ key: 'dup', text: doubled }, { key: 'ok', text: REPLY }]);
  assert.ok(hit, 'the search fell through instead of giving up');
  assert.equal(hit.key, 'ok', 'the unambiguous reply wins');
  assert.equal(matchSource(sel, [{ key: 'dup', text: doubled }]), null, 'with no other reply it gives up');
});

test('markdown markup in the source does not stop the match (bold, heading, quote, list)', () => {
  const source = '## Heading here\n\nThis is **bold** text and `inline code` too.\n\n> A quoted sentence with words.\n\n- a bullet item with words';
  const hit = matchSource(renderRows(source, 100).join('\n'), [{ key: 'md', text: source }]);
  assert.ok(hit, 'the reply was found through its rendered decoration');
  assert.strictEqual(skeleton(source.slice(hit.start, hit.end)).chars, skeleton(source).chars);
});

// ------------------------------------------------------------------------------------------------
// needsJoinSpace
// ------------------------------------------------------------------------------------------------

test('needsJoinSpace is false only for two CJK characters', () => {
  assert.equal(needsJoinSpace('中', '文'), false);
  assert.equal(needsJoinSpace('a', 'b'), true);
  assert.equal(needsJoinSpace('4', '小'), true);
  assert.equal(needsJoinSpace('。', 'A'), true);
  assert.equal(needsJoinSpace('가', '나'), true, 'Hangul is excluded from the CJK join rule');
});

test('isCjk covers Han, Kana, CJK punctuation and fullwidth forms, and excludes Hangul', () => {
  for (const ch of ['中', 'あ', 'ア', '。', '，', '（', 'Ａ', '１']) assert.equal(isCjk(ch), true, `${ch} is CJK`);
  for (const ch of ['A', '1', '가', '나', ' ', '', ' ']) assert.equal(isCjk(ch), false, `${JSON.stringify(ch)} is not CJK`);
});

// ------------------------------------------------------------------------------------------------
// Loadable both ways, no DOM at load
// ------------------------------------------------------------------------------------------------

test('the module loads through require()', () => {
  for (const name of ['isCjk', 'needsJoinSpace', 'cleanRows', 'skeleton', 'matchSource', 'markdownToPlain', 'rowsFromStrings']) {
    assert.equal(typeof CleanCopy[name], 'function', `exports ${name}`);
  }
});

test('the module installs the browser global TerminalCleanCopy without touching the DOM', () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  assert.doesNotThrow(() => {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'clean-copy.js'), 'utf8'), sandbox);
  }, 'loading the file needs no DOM');
  assert.ok(sandbox.TerminalCleanCopy, 'global TerminalCleanCopy is installed');
  assert.equal(typeof sandbox.TerminalCleanCopy.cleanRows, 'function');
  assert.equal(typeof sandbox.document, 'undefined', 'the sandbox never grew a document');
  assert.strictEqual(sandbox.TerminalCleanCopy.rowsFromStrings(['x'])[0].cells[0].ch, 'x');
});

// ------------------------------------------------------------------------------------------------
// Meta-test: width independence of the source-span match, and of the cleaned screen, measured across widths
// ------------------------------------------------------------------------------------------------

test('meta: matchSource recovers the exact source span from every rendering at every width 60..160', () => {
  const sources = loadFixtures().filter((fx) => fx.note === 'ctm-renderer');
  assert.equal(sources.length, 8, 'the 4 sources at 2 widths');
  const unique = [...new Map(sources.map((fx) => [fx.source, fx])).values()];
  assert.equal(unique.length, 4, '4 distinct sources');
  for (const fx of unique) {
    for (const cols of WIDTHS) {
      const selection = renderRows(fx.source, cols).join('\n');
      const hit = matchSource(selection, [{ key: 'src', text: fx.source }]);
      assert.ok(hit, `cols=${cols}: the rendered reply matched (source: ${JSON.stringify(fx.source.slice(0, 24))}...)`);
      assert.strictEqual(
        skeleton(fx.source.slice(hit.start, hit.end)).chars,
        skeleton(fx.source).chars,
        `cols=${cols}: the recovered span carries the reply's whole skeleton`,
      );
    }
  }
});

test('meta: cleanRows recovers the paragraphs of the pure-Latin and pure-CJK fixtures at every width', () => {
  const fixtures = loadFixtures();
  for (const file of ['en-paragraph-100.json', 'cn-paragraph-100.json']) {
    const fx = fixtures.find((f) => f.file === file);
    assert.ok(fx, `${file} exists`);
    const expected = normalizeBlock(markdownToPlain(fx.source));
    for (const cols of WIDTHS) {
      assert.strictEqual(
        normalizeBlock(cleanSource(fx.source, cols)),
        expected,
        `${file} at cols=${cols} recovers the paragraph`,
      );
    }
  }
});

test('meta: the list fixture recovers its items at every width', () => {
  const fx = loadFixtures().find((f) => f.file === 'cn-list-100.json');
  const expected = normalizeBlock(markdownToPlain(fx.source));
  for (const cols of WIDTHS) {
    assert.strictEqual(normalizeBlock(cleanSource(fx.source, cols)), expected, `list at cols=${cols}`);
  }
});

// ------------------------------------------------------------------------------------------------
// Abuse test
// ------------------------------------------------------------------------------------------------

function uniqueBigReply(length) {
  let seed = 987654321;
  let out = '';
  while (out.length < length) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    out += `w${seed.toString(36)} `;
  }
  return out.slice(0, length);
}

test('abuse: a 50,000-char reply and a 2,000-row selection are handled whole', () => {
  // No wall-clock budget: both functions are linear passes, so the
  // contract checked here is that a huge input completes with the right result.
  const reply = uniqueBigReply(50000);
  assert.equal(reply.length, 50000);
  const selection = reply.slice(1000, 5000);

  const rows = [];
  for (let i = 0; i < 2000; i++) {
    rows.push(`row number ${i} with enough text to look like a wrapped continuation of the paragraph above it`);
  }

  const cleaned = cleanRows(rowsFromStrings(rows));
  const hit = matchSource(selection, [{ key: 'k', text: reply }]);

  assert.ok(hit, 'the 4,000-char selection matched the 50,000-char reply');
  assert.equal(hit.key, 'k');
  assert.equal(reply.slice(hit.start, hit.end).length >= 3900, true, 'the span covers the selection');
  assert.ok(cleaned.length > 100000, 'the 2,000-row selection produced real output');
});

// ------------------------------------------------------------------------------------------------
// Details that the fixtures do not reach
// ------------------------------------------------------------------------------------------------

test('a bare message bullet, an NBSP-padded row and a gutter-only row are all handled', () => {
  const rows = rowsFromStrings([
    '⏺ First line of the reply that is long enough to be interesting',
    '  second line that continues the same sentence here',
  ]);
  // U+00A0 padding is folded to a space and then trimmed.
  const nbsp = rowsFromStrings(['  trailing padded row  ']);
  assert.equal(nbsp[0].lastCol, 22, 'NBSP cells count as painted columns');
  assert.strictEqual(cleanRows(nbsp), 'trailing padded row');
  assert.strictEqual(
    cleanRows(rows),
    'First line of the reply that is long enough to be interesting second line that continues the same sentence here',
    'the message bullet is dropped and the Ink indent does not become a double space',
  );
});

test('a gutter-only row becomes an empty line, not a gutter line', () => {
  const out = cleanRows(rowsFromStrings([
    '  │ first quoted line with words',
    '  │',
    '  │ second quoted paragraph with words',
  ]));
  assert.equal(out, 'first quoted line with words\n\nsecond quoted paragraph with words');
});

test('rowsFromStrings: a wide glyph is two cells, the second a width-0 trailing half', () => {
  const [row] = rowsFromStrings(['中a']);
  assert.deepStrictEqual(row.cells, [
    { ch: '中', width: 2 },
    { ch: '', width: 0 },
    { ch: 'a', width: 1 },
  ]);
  assert.equal(row.lastCol, 2);
  const [hangul] = rowsFromStrings(['가']);
  assert.equal(hangul.cells[0].width, 2, 'Hangul is wide (the renderer width authority agrees)');
});

test('markdownToPlain strips line-leading markup and keeps list markers and inline code', () => {
  assert.equal(markdownToPlain('> quoted line'), 'quoted line');
  assert.equal(markdownToPlain('> > nested quote'), 'nested quote');
  assert.equal(markdownToPlain('### A heading'), 'A heading');
  assert.equal(markdownToPlain('a **bold** and __also__ and ~~gone~~'), 'a bold and also and gone');
  assert.equal(markdownToPlain('- a bullet'), '- a bullet');
  assert.equal(markdownToPlain('1. a numbered item'), '1. a numbered item');
  assert.equal(markdownToPlain('use `code` here'), 'use `code` here');
  assert.equal(markdownToPlain('```js\nconst x = 1;\n```'), 'const x = 1;', 'fence markers go, bodies stay');
  assert.equal(markdownToPlain('see [the docs](https://example.com/x)'), 'see [the docs](https://example.com/x)');
});

test('skeleton keeps letters and digits after NFKC + lowercase, and maps back to source indices', () => {
  const { chars, map } = skeleton('A B-中1：ｆｕｌｌ');
  assert.equal(chars, 'ab中1full');
  assert.equal(map.length, chars.length);
  assert.equal('A B-中1：ｆｕｌｌ'.slice(map[0], map[0] + 1), 'A');
  assert.equal('A B-中1：ｆｕｌｌ'.slice(map[2], map[2] + 1), '中');
});

// ------------------------------------------------------------------------------------------------
// With NO seam selection, the copy wire behaves exactly as it did before this change
//
// A cross-seam
// branch to `public/js/terminal/clean-copy-wire.js`. The contract is "never worse than today": with
// no seam controller mounted, with one that holds no selection, and even with one that throws
// mid-teardown, the Cmd+C path, the context menu and the four menu actions must be whatever they
// were. The file's own 16 tests above are the unchanged-failure-set evidence for the pure module;
// the tests below load the WIRE (the changed file) with no `SeamSelectionWire` global at all.
// ------------------------------------------------------------------------------------------------

const WIRE_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'clean-copy-wire.js'), 'utf8');
const WIRE_EXPORTS_BASE = [
  'installTerminalCleanCopy', 'terminalCleanCopyText', 'terminalCopyReply', 'terminalReplySource',
  'terminalReplyForRow', 'terminalCleanCopyMenuHtml', 'terminalContextMenuItems',
  'terminalContextMenuHtml', 'terminalCleanCopyMenuAction', 'terminalAppendCopyReplyButton',
];
const WIRE_EXPORTS_COPY_SEAMS = ['terminalCleanCopyFromRows', 'terminalCellsInRange', 'terminalWriteClipboard'];
// `activateTab` warms the newly VIEWED session's reply cache through this one new export,
// so an install (sessions list / reconnect) no longer warms every session at once.
const WIRE_EXPORTS_WARM_REPLY = ['terminalWarmReplySource'];

// A minimal classic-script page: the globals the wire reads, and no `SeamSelectionWire` unless a test
// asks for one. `document`/`marked`/`DOMPurify` stay absent -- the wire already guards them.
function loadCopyWire(extra) {
  const ctx = {
    console,
    TerminalCleanCopy: CleanCopy,
    CtmClientPlatform: { copyText: (text) => { ctx.writes.push(String(text == null ? '' : text)); return Promise.resolve({ ok: true }); } },
    showToast: (message) => { ctx.toasts.push(String(message)); },
    localStorage: { value: '1', getItem() { return this.value; }, setItem(_k, v) { this.value = String(v); } },
    writes: [],
    toasts: [],
  };
  Object.assign(ctx, extra || {});
  const before = new Set(Object.keys(ctx));
  vm.createContext(ctx);
  vm.runInContext(WIRE_SRC, ctx, { filename: 'clean-copy-wire.js' });
  ctx.addedGlobals = Object.keys(ctx).filter((name) => !before.has(name));
  return ctx;
}

// One buffer row per '\n'-separated line, one cell per column, exactly what xterm's IBuffer offers.
function fakeTerm(text) {
  const lines = String(text).split('\n');
  const cols = Math.max(1, ...lines.map((line) => line.length));
  const getLine = (y) => {
    const source = lines[y];
    if (source == null) return null;
    return { getCell: (x) => ({ getChars: () => source[x] || '', getWidth: () => 1 }) };
  };
  return {
    cols,
    buffer: { active: { cols, getLine } },
    hasSelection: () => true,
    getSelection: () => String(text),
    getSelectionPosition: () => ({ start: { x: 0, y: 0 }, end: { x: cols, y: lines.length - 1 } }),
  };
}

function fakeContainer() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const list = listeners.get(type) || []; const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
    fire(type, event) { for (const fn of [...(listeners.get(type) || [])]) fn(event); },
  };
}

function wireCopyEvent() {
  const event = {
    data: {},
    prevented: false,
    stopped: false,
    clipboardData: { setData: (type, value) => { event.data[type] = String(value); } },
    preventDefault() { event.prevented = true; },
    stopPropagation() { event.stopped = true; },
    stopImmediatePropagation() { event.stopped = true; },
  };
  return event;
}

test('with no seam controller mounted, Cmd+C writes exactly terminalCleanCopyText\'s bytes', () => {
  const wire = loadCopyWire();
  assert.equal(wire.SeamSelectionWire, undefined, 'no seam controller is mounted in this page');
  const term = fakeTerm('the quick brown fox\njumps over the lazy dog');
  const container = fakeContainer();
  wire.installTerminalCleanCopy(term, container, 'ac2g-a');
  const event = wireCopyEvent();
  container.fire('copy', event);
  const expected = wire.terminalCleanCopyText(term, 'ac2g-a');
  assert.equal(expected.tier, 'screen', 'the wire still cleans the selection (T2)');
  assert.equal(event.data['text/plain'], expected.text);
  assert.equal(event.data['text/html'], undefined, 'T2 writes text/plain only, as before');
  assert.equal(event.prevented, true, 'the wire still owns the event');
  assert.equal(wire.writes.length, 0, 'a copy event never touches the async writer');
});

test('with no seam controller and the pref OFF, the event is still left to xterm', () => {
  const wire = loadCopyWire();
  wire.localStorage.value = '0';
  const term = fakeTerm('a live selection');
  const container = fakeContainer();
  wire.installTerminalCleanCopy(term, container, 'ac2g-off');
  const event = wireCopyEvent();
  container.fire('copy', event);
  assert.equal(event.prevented, false, 'the pref OFF path returns before claiming the event');
  assert.equal(event.data['text/plain'], undefined);
});

test('a mounted seam controller holding no selection -- or throwing -- changes nothing', () => {
  const stubs = [
    ['selectionless', {
      hasSelection: () => false,
      copyTextSync: () => { throw new Error('copyTextSync must not run without a seam selection'); },
      copyAsync: () => { throw new Error('copyAsync must not run without a seam selection'); },
    }],
    ['throwing', { hasSelection: () => { throw new Error('torn down mid-copy'); } }],
  ];
  for (const [name, SeamSelectionWire] of stubs) {
    const wire = loadCopyWire({ SeamSelectionWire });
    const term = fakeTerm('hello seam reader');
    const container = fakeContainer();
    wire.installTerminalCleanCopy(term, container, `ac2g-${name}`);
    const event = wireCopyEvent();
    container.fire('copy', event);
    assert.equal(event.data['text/plain'], wire.terminalCleanCopyText(term, `ac2g-${name}`).text, `${name}: same bytes as today`);
    assert.equal(event.prevented, true, `${name}: still the wire's own event`);
    const items = wire.terminalContextMenuItems(term, `ac2g-${name}`, { clientY: 0 });
    assert.equal(items[0].action, 'copy', `${name}: the clean-copy items still lead a selection menu`);
    assert.equal(items[0].enabled, true, name);
    assert.equal(items[items.length - 1].action, 'copy-image-urls', `${name}: the tail is unchanged`);
    assert.equal(wire.terminalCleanCopyMenuAction('paste', term, `ac2g-${name}`), false, `${name}: an action this file does not own is still declined`);
    assert.equal(wire.writes.length, 0, `${name}: no clipboard write ran`);
  }
});

test('the wire exports its surface plus the three seams, and nothing else', () => {
  const wire = loadCopyWire();
  const expected = new Set([
    ...WIRE_EXPORTS_BASE, ...WIRE_EXPORTS_COPY_SEAMS, ...WIRE_EXPORTS_WARM_REPLY,
    // The keyboard
    // shortcut's predicate and its handler -- the two globals index.html's keyboard sites call.
    'terminalHasCopySelection', 'terminalCopySelectionShortcut',
  ]);
  for (const name of expected) assert.equal(typeof wire[name], 'function', `exports ${name}`);
  const actual = wire.addedGlobals.filter((name) => typeof wire[name] === 'function');
  assert.deepEqual(actual.sort(), [...expected].sort(), 'no global function is installed beyond its surface plus the three seams');
});

test('the extracted ladder is the live path -- one run of the selection rows: source, then screen, then shown', () => {
  const wire = loadCopyWire();
  const term = fakeTerm('alpha beta gamma');
  const container = fakeContainer();
  wire.installTerminalCleanCopy(term, container, 'ac2g-ladder');
  const live = wire.terminalCleanCopyText(term, 'ac2g-ladder');
  const rows = [{ cells: [...'alpha beta gamma'].map((ch) => ({ ch, width: 1 })) }];
  assert.deepEqual(live, wire.terminalCleanCopyFromRows('alpha beta gamma', [rows], 'ac2g-ladder', 'clean'), 'the live path is exactly the one-run caller of the shared ladder');
  assert.deepEqual(wire.terminalCleanCopyFromRows('as shown', [], 'ac2g-ladder', 'shown'), { text: 'as shown', html: null, tier: 'shown', markdown: null });
  assert.deepEqual(wire.terminalCleanCopyFromRows('as shown', [rows], 'ac2g-ladder', 'shown'), { text: 'as shown', html: null, tier: 'shown', markdown: null }, 'shown skips both tiers, runs or not');
  assert.deepEqual(wire.terminalCleanCopyFromRows('', [], 'ac2g-ladder', 'clean'), { text: '', html: null, tier: 'shown', markdown: null }, 'no rows falls back to shown, as the `!rows.length` return did');
});

test('the load itself needs no DOM and installs nothing outside its own globals', () => {
  const wire = loadCopyWire();
  assert.equal(wire.document, undefined, 'no document was created or required');
  assert.equal(typeof wire.terminalCleanCopyFromRows, 'function');
  assert.equal(typeof wire.SeamSelectionWire, 'undefined', 'the wire does not invent a seam controller');
});
