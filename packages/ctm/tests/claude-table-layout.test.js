'use strict';

// Unit tests for lib/claude-table-layout.js, the table-layout algorithm.
//
// One case per branch and per constant, with the numbers hand-computed from the algorithm (the
// algorithm's worked values, cross-checked against the reference port).
// Nothing here is a snapshot of the implementation: every width, branch and reason is written out
// as a literal, so changing a constant or a rounding rule fails a named test.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { emitMarkdownRows } = require('../lib/claude-markdown-ansi');
const {
  CLAUDE_TABLE, wrapCell, layoutClaudeTable, cardLines, inkWrapLines,
} = require('../lib/claude-table-layout');
const { stringCellWidth } = require('../lib/terminal-cell-width');

const TABLE_DIR = path.join(__dirname, 'golden', 'claude-transcript', 'synthetic-tables');
const capture = (name) => JSON.parse(fs.readFileSync(path.join(TABLE_DIR, `${name}.json`), 'utf8'));

const SGR_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

// The card label's span, exactly as lib/claude-transcript-terminal-renderer.js's MARKDOWN_STYLE
// spells it (bold open 1 / close 22). Only these two matter to cardLines.
const CARD_STYLE = Object.freeze({ bold: [1], boldOff: [22] });

// The layout only ever measures VISIBLE text, so a plain (SGR-free) rendering of a cell is
// enough here -- a link still counts as `label (href)`, which is the one place where the
// rendering (and not the raw markdown) decides a width.
function cellText(tokens) {
  let out = '';
  for (const token of tokens || []) {
    switch (token.type) {
      case 'text': case 'escape': out += token.text; break;
      case 'strong': case 'em': case 'del': out += cellText(token.tokens); break;
      case 'codespan': out += token.text; break;
      case 'link': {
        const label = cellText(token.tokens);
        out += label === token.href ? label : `${label} (${token.href})`;
        break;
      }
      case 'image': out += `${token.text} (${token.href})`; break;
      case 'br': out += ' '; break;
      case 'checkbox': break;
      default: out += token.text != null ? token.text : (token.raw || '');
    }
  }
  return out;
}

const marked = require('marked');

// token -> the { header, rows, align } shape layoutClaudeTable takes.
function tableInput(markdown) {
  const table = marked.lexer(markdown, { gfm: true, breaks: false }).find((token) => token.type === 'table');
  return {
    header: table.header.map((cell) => cellText(cell.tokens)),
    rows: table.rows.map((row) => row.map((cell) => cellText(cell.tokens))),
    align: table.align,
  };
}

const mdTable = (header, rows) => [
  `| ${header.join(' | ')} |`,
  `| ${header.map(() => '---').join(' | ')} |`,
  ...rows.map((r) => `| ${r.join(' | ')} |`),
].join('\n');

// An invented four-column table whose per-column longest "words" (long links and code spans)
// overflow the content width at 196 cols, so it takes the hard branch and is painted as cards.
const HARD_TABLE = [
  '| | Approach | Trade-offs | Verdict |',
  '|---|---|---|---|',
  '| **A. Upload a zip of the built folder** - content-addressed ([notes](https://example.test/notes/content-addressed-release-artifacts)) | The build script zips the `dist` directory and labels the zip by a hash of its contents, then uploads it to the host over HTTPS; the host keeps one copy per hash and serves the files from the unpacked folder. | **Recommended.** One artifact per release; a rollback re-deploys an older hash (see `retain-one-artifact-per-content-hash-and-roll-back`). Nothing is written outside the release folder, and it reuses the upload path that already exists. | Recommended (`deploy-by-content-hash-not-by-release-timestamp`) |',
  '| B. Copy over rsync | The build script syncs changed files to the host with `rsync --archive --delete-excluded --filter=dir-merge,.rsync-filter` and deletes stale files the same way. | Needs a shell account on the host and a delete flag (`rsync-delete-stale-files-before-copying-new-ones`); a failed run can leave half of the folder updated. | Only with a shell account |',
  '| C. Mount the source folder over the network | The host reads the working tree directly through a network mount and serves whatever happens to be on disk at the moment of the request. | Static files are read once at startup, so a live mount gains little; a dropped mount breaks the site, and the mount adds a failure mode to every request. | Reject |',
  '| D. Serve straight from the build machine | The host proxies every request to a long-running local dev server on the build machine. | The dev server is not built for traffic and leaks its source map to anyone who asks for it; a reboot of the build machine takes the site down. | Reject |',
].join('\n');

// The layout numbers, recomputed independently of the module under test.
function constants(input, p) {
  const word = (cell) => {
    const words = String(cell).split(/\s+/).filter(Boolean);
    return words.length ? Math.max(...words.map((w) => stringCellWidth(w)), CLAUDE_TABLE.MIN_COL) : CLAUDE_TABLE.MIN_COL;
  };
  const cell = (value) => Math.max(stringCellWidth(String(value)), CLAUDE_TABLE.MIN_COL);
  const E = input.header.map((h, i) => {
    let w = word(h);
    for (const row of input.rows) w = Math.max(w, word(row[i] || ''));
    return w;
  });
  const H = input.header.map((h, i) => {
    let w = cell(h);
    for (const row of input.rows) w = Math.max(w, cell(row[i] || ''));
    return w;
  });
  const K = input.header.length;
  const M = 1 + 3 * K;
  return {
    K, M, E, H,
    C: Math.max(p - M - CLAUDE_TABLE.MARGIN, K * CLAUDE_TABLE.MIN_COL),
    W: E.reduce((a, b) => a + b, 0),
    z: H.reduce((a, b) => a + b, 0),
  };
}

const widestLine = (lines) => Math.max(...lines.map((line) => stringCellWidth(line)));

test('the ported constants are Claude 2.1.310\'s own', () => {
  assert.deepEqual(CLAUDE_TABLE, {
    MARGIN: 4, MIN_COL: 3, MAX_CELL_LINES: 4, MAX_ROWS: 200, RULE_MAX: 40, VERSION: '2.1.310',
  });
  assert.ok(Object.isFrozen(CLAUDE_TABLE));
});

test('wrapCell is Claude\'s `ce`: trimEnd, empty lines dropped, [\'\'] when nothing is left', () => {
  // `trim: false` is Claude's own flag: the space a soft wrap breaks ON stays at the end of the
  // line it left. Invisible in the pane (every bordered row is padded, every capture right-trimmed)
  // but it is what wrap-ansi hands back, so the layout keeps it rather than inventing a trim.
  assert.deepEqual(wrapCell('alpha beta gamma', 6, false), ['alpha ', 'beta ', 'gamma']);
  assert.deepEqual(wrapCell('  padded out  ', 20, false), ['  padded out']);
  assert.deepEqual(wrapCell('', 20, false), ['']);
  assert.deepEqual(wrapCell('   ', 20, false), ['']);
  // A word longer than the column soft-overflows unless `hard` is set (wrap-ansi's own rule).
  assert.deepEqual(wrapCell('supercalifragilistic', 5, false), ['supercalifragilistic']);
  assert.deepEqual(wrapCell('supercalifragilistic', 5, true), ['super', 'calif', 'ragil', 'istic']);
  // width <= 0 is Claude's early return: the text comes back untouched.
  assert.deepEqual(wrapCell('untouched', 0, false), ['untouched']);
});

test('natural: a small table is a box with the natural widths, byte-for-byte', () => {
  const input = tableInput(mdTable(['Name', 'Type', 'Description'],
    [['id', 'integer', 'Unique identifier'], ['name', 'string', 'Display name'], ['active', 'boolean', 'Status flag']]));
  const m = constants(input, 80);
  assert.equal(m.z <= m.C, true, `z ${m.z} must fit C ${m.C}`);
  const layout = layoutClaudeTable(input, 80);
  assert.equal(layout.kind, 'bordered');
  assert.equal(layout.branch, 'natural');
  assert.equal(layout.hard, false);
  assert.deepEqual(layout.widths, [6, 7, 17]);
  // These are the exact bytes the earlier fitting path emitted for this table; the port to the
  // natural-width branch kept them byte-for-byte.
  assert.deepEqual(layout.lines, [
    '┌────────┬─────────┬───────────────────┐',
    '│  Name  │  Type   │    Description    │',
    '├────────┼─────────┼───────────────────┤',
    '│ id     │ integer │ Unique identifier │',
    '├────────┼─────────┼───────────────────┤',
    '│ name   │ string  │ Display name      │',
    '├────────┼─────────┼───────────────────┤',
    '│ active │ boolean │ Status flag       │',
    '└────────┴─────────┴───────────────────┘',
  ]);
  assert.ok(widestLine(layout.lines) <= 80 - CLAUDE_TABLE.MARGIN);
});

test('proportional: the inject-ways table at 196 -> 20/95/65, at 195 -> 20/95/64', () => {
  const input = tableInput(capture('inject-ways-196').markdown);
  const at196 = constants(input, 196);
  assert.deepEqual(at196.E, [10, 9, 12], 'E is the per-column longest word');
  assert.equal(at196.C, 182, 'C = max(p - (1 + 3K) - 4, 3K)');
  assert.equal(at196.W, 31);
  assert.equal(at196.z, 498);
  assert.ok(at196.z > at196.C && at196.W <= at196.C, 'the proportional branch');

  const layout196 = layoutClaudeTable(input, 196);
  assert.equal(layout196.kind, 'bordered');
  assert.equal(layout196.branch, 'proportional');
  assert.equal(layout196.hard, false);
  assert.deepEqual(layout196.widths, [20, 95, 65]);
  // The proportional branch FLOORS each share, so the columns can sum to less than C
  // (20 + 95 + 65 = 180 against C = 182) -- never more. Claude does not hand the remainder on.
  const sum196 = layout196.widths.reduce((a, b) => a + b, 0);
  assert.ok(sum196 <= at196.C && sum196 >= at196.W, `sum ${sum196} must sit in [W, C] = [${at196.W}, ${at196.C}]`);

  const at195 = constants(input, 195);
  assert.equal(at195.C, 181);
  const layout195 = layoutClaudeTable(input, 195);
  assert.equal(layout195.branch, 'proportional');
  assert.deepEqual(layout195.widths, [20, 95, 64]);
});

test('vertical centring: a 1-line cell beside a 3-line cell lands on line index 1', () => {
  const input = tableInput(mdTable(['a', 'b'],
    [['one two three four five six seven eight nine ten eleven twelve', 'mid']]));
  const layout = layoutClaudeTable(input, 40);
  assert.equal(layout.kind, 'bordered');
  assert.equal(layout.branch, 'proportional');
  assert.deepEqual(layout.widths, [26, 3]);
  // lines = [top, header, middle, body x3, bottom]; off = floor((3 - n)/2) = 1 for the 1-line cell.
  assert.deepEqual(layout.lines.slice(3, 6), [
    '│ one two three four five    │     │',
    '│ six seven eight nine ten   │ mid │',
    '│ eleven twelve              │     │',
  ]);
});

test('hard: the invented four-column table at 196 -> E 65/32/52/49, C 179, W 198, widths 58/28/47/44, then cards', () => {
  const input = tableInput(HARD_TABLE);
  const m = constants(input, 196);
  assert.deepEqual(m.E, [65, 32, 52, 49]);
  assert.equal(m.C, 179);
  assert.equal(m.W, 198);
  assert.ok(m.W > m.C, 'W > C is the hard branch');
  assert.deepEqual(m.E.map((e) => Math.max(Math.floor((e * m.C) / m.W), CLAUDE_TABLE.MIN_COL)), [58, 28, 47, 44]);

  const layout = layoutClaudeTable(input, 196);
  // The hard widths leave a cell wrapping past 4 lines, so the table never becomes a box.
  assert.equal(layout.kind, 'cards');
  assert.equal(layout.branch, 'hard');
  assert.equal(layout.reason, 'cellLines');
  assert.equal(layout.truncated, 0);
  assert.deepEqual(layout.headers, ['', 'Approach', 'Trade-offs', 'Verdict']);
  assert.equal(layout.rows.length, 4);
});

test('tooWide: six one-cell columns are cards at 20 and 40, a box at 41', () => {
  const input = tableInput(mdTable(['a', 'b', 'c', 'd', 'e', 'f'], [['a', 'b', 'c', 'd', 'e', 'f']]));
  for (const cols of [20, 40]) {
    const m = constants(input, cols);
    assert.equal(m.C, 18, `C floors at 3K at cols ${cols}`);
    assert.equal(m.z, 18, 'H is 3 per column');
    const layout = layoutClaudeTable(input, cols);
    assert.equal(layout.kind, 'cards', `cols ${cols}`);
    assert.equal(layout.branch, 'natural');
    assert.equal(layout.reason, 'tooWide');
  }
  // The boxes lose only to p - 4: 37 visible cells against 36.
  const at41 = layoutClaudeTable(input, 41);
  assert.equal(at41.kind, 'bordered');
  assert.deepEqual(at41.widths, [3, 3, 3, 3, 3, 3]);
  assert.equal(widestLine(at41.lines), 37);
  assert.equal(widestLine(at41.lines), 41 - CLAUDE_TABLE.MARGIN);
});

test('header-only: a table with no body rows draws unlabeled card lines', () => {
  const headerText = 'header words that are long enough to wrap over several lines here '
    + 'header words that are long enough to wrap over several lines here';
  const input = { header: [headerText], rows: [], align: null };
  const layout = layoutClaudeTable(input, 30);
  assert.equal(layout.kind, 'cards');
  assert.equal(layout.reason, 'headerOnly');
  assert.deepEqual(layout.headers, [], 'there is no key to label the value with');
  assert.deepEqual(layout.rows, [[headerText]], 'the header is the one card row');
  assert.deepEqual(cardLines(layout, 30, CARD_STYLE), [
    'header words that are long ',
    'enough to wrap over several',
    ' lines here header words ',
    'that are long enough to ',
    'wrap over several lines ',
    'here',
  ]);
});

test('250 rows: 200 kept, cards then a rule then the footnote; a box puts the footnote last', () => {
  const rows = Array.from({ length: 250 }, (_, i) => [`r${i}`, `v${i}`]);
  const input = tableInput(mdTable(['key', 'value'], rows));

  const cardsLayout = layoutClaudeTable(input, 16);
  assert.equal(cardsLayout.kind, 'cards');
  assert.equal(cardsLayout.reason, 'tooWide');
  assert.equal(cardsLayout.truncated, 50);
  assert.equal(cardsLayout.rows.length, 200, 'rows beyond 200 are dropped');
  const cards = cardLines(cardsLayout, 16, CARD_STYLE);
  assert.equal(cards.at(-1), '… 50 more rows not shown');
  assert.equal(cards.at(-2), '─'.repeat(15), 'rule = min(cols - 1, 40) = 15 at cols 16');
  assert.equal(cards.filter((line) => /^─+$/.test(line)).length, 200, '199 between the cards + the one before the footnote');

  const boxLayout = layoutClaudeTable(input, 196);
  assert.equal(boxLayout.kind, 'bordered');
  assert.equal(boxLayout.branch, 'natural');
  assert.equal(boxLayout.lines.at(-1), '… 50 more rows not shown', 'the footnote follows the bottom border');
  assert.equal(boxLayout.lines.at(-2), '└──────┴───────┘');
});

test('inkWrapLines: the tasks capture\'s card line splits at 169 exactly as painted', () => {
  const input = tableInput(capture('tasks-steps-171').markdown);
  const layout = layoutClaudeTable(input, 171);
  assert.equal(layout.kind, 'cards');
  const needle = /segmentation literature/;
  const cards = cardLines(layout, 171, CARD_STYLE);
  const label = cards.find((line) => needle.test(line));
  assert.equal(stringCellWidth(label), 170, 'the card line is one cell wider than the box');

  const wrapped = inkWrapLines(cards, 169);
  const plain = (line) => line.replace(SGR_RE, '').replace(/\s+$/, '');
  // The capture's rows are the same card lines at one cell narrower (Ink re-wraps the 170-cell line
  // at 169); they line up index-for-index with `wrapped`, so the split is proven line by line.
  const at = wrapped.findIndex((line) => needle.test(line));
  const painted = capture('tasks-steps-171').rows.map((row) => row.slice(2)).map(plain);
  const start = painted.findIndex((line) => needle.test(line));
  assert.equal(start, at, 'the painted rows carry the same card line at the same index');
  assert.deepEqual(wrapped.slice(at, at + 3).map(plain), painted.slice(start, start + 3));
  assert.deepEqual(painted.slice(start, start + 3).map((line) => line.trim().split(' ').at(-1)),
    ['see', '', '(https://example.test/papers/sample-segmentation-study-2025.pdf).']);
});

test('the card rule is min(cols - 1, 40) long', () => {
  const input = tableInput(HARD_TABLE);
  for (const [cols, length] of [[196, 40], [30, 29]]) {
    const layout = layoutClaudeTable(input, cols);
    assert.equal(layout.kind, 'cards', `cols ${cols}`);
    const rules = cardLines(layout, cols, CARD_STYLE).filter((line) => /^─+$/.test(line));
    assert.ok(rules.length > 0, `cols ${cols}: no rule`);
    assert.deepEqual([...new Set(rules.map((rule) => rule.length))], [length], `cols ${cols}`);
  }
});

test('align: header cells are always centred, body cells follow align[c]', () => {
  const input = tableInput('| h1 | h2 |\n| :--: | --: |\n| ab | 12 |\n| c | 3 |');
  assert.deepEqual(input.align, ['center', 'right']);
  const layout = layoutClaudeTable(input, 40);
  assert.equal(layout.branch, 'natural');
  assert.deepEqual(layout.lines, [
    '┌─────┬─────┐',
    '│ h1  │ h2  │',
    '├─────┼─────┤',
    '│ ab  │  12 │',
    '├─────┼─────┤',
    '│  c  │   3 │',
    '└─────┴─────┘',
  ]);
  // No align array at all: every body cell is left-aligned (Claude's `?? 'left'`), header centred.
  const plain = layoutClaudeTable({ header: ['h1', 'h2'], rows: [['ab', '12'], ['c', '3']], align: null }, 40);
  assert.deepEqual(plain.lines.slice(3), [
    '│ ab  │ 12  │',
    '├─────┼─────┤',
    '│ c   │ 3   │',
    '└─────┴─────┘',
  ]);
});

// No wall-clock budget here: tools/test-timing-lint.js TM-2 refuses a clock-tainted bound, and under
// gate load (load1 24-34 observed) a budget is a flake, not a proof. The abuse case is a shape proof
// instead: the 200-row cap (Or) bounds the work, every emitted row stays inside the pane, and the
// layout is a pure function of its input (two runs, identical rows). The measured cost lives in the
// design: ~22 ms per 50-row x 8-column table at cols 40, all of it wrap-ansi's.
test('(meta, abuse): a 300-row x 8-column table at cols 40 is capped at 200 rows, stays inside the pane, and is deterministic', () => {
  const header = Array.from({ length: 8 }, (_, c) => `h${c}${'x'.repeat(c)}`);
  const cell = Array.from({ length: 8 }, (_, c) => `w${c}${'y'.repeat(c)}${c % 3 ? '' : ' **bold**'}`);
  const rows = Array.from({ length: 300 }, (_, r) => cell.map((text) => `${text}${r}`));
  const markdown = mdTable(header, rows);
  const style = {
    bold: [1], boldOff: [22], italic: [3], italicOff: [23],
    del: [9], delOff: [29], code: [38, 5, 180], codeOff: [39], dim: [2],
  };

  const layout = layoutClaudeTable({ header, rows }, 40);
  assert.equal(layout.kind, 'cards', 'hard-wrapped 3-wide cells exceed 4 lines, so the table goes vertical');
  assert.equal(layout.rows.length, CLAUDE_TABLE.MAX_ROWS, 'rows beyond Or=200 are dropped');
  assert.equal(layout.truncated, 100, '...and counted for the footnote');

  const first = emitMarkdownRows(markdown, 40, { markdown: marked, style });
  const second = emitMarkdownRows(markdown, 40, { markdown: marked, style });
  assert.ok(first.length > 0, 'emitted nothing');
  assert.deepEqual(second, first, 'the layout is a pure function of its input');
  for (const row of first) {
    assert.ok(stringCellWidth(row) <= 40, `row is ${stringCellWidth(row)} cells: ${JSON.stringify(row.slice(0, 80))}`);
  }
});
