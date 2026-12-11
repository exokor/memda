// Codex rollout -> native-styled terminal ANSI synthesizer
// (lib/codex-history-terminal-renderer.js).
//
// These pin the engine's CONTRACT: deterministic bytes, width-correct wrapping
// (incl. wide chars), faithful per-kind layout (asserted via stripAnsi so a
// later style/color tweak doesn't break them), and graceful fallback for
// unknown kinds/versions. Golden color/pixel parity vs real Codex frames is a
// separate fixture suite.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  STYLE_TABLE_VERSION,
  renderCodexHistoryAnsi,
  _internal,
} = require('../lib/codex-history-terminal-renderer');
const {
  toolCallMessage,
  toolResultMessage,
  shellMessage,
  patchMessage,
  reasoningMessage,
  webSearchMessage,
  compactBoundaryMessage,
  compactSummaryMessage,
} = require('../lib/structured-capture');

// Layout oracle: strip SGR/OSC so assertions test glyphs/indent/wrap, not color.
const stripAnsi = (text) => String(text || '')
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

const lines = (ansi) => stripAnsi(ansi).split('\r\n');
const txt = (role, text) => ({ role, text });

// --- determinism ------------------------------------------------------------

test('output is deterministic — same input renders byte-identically', () => {
  const msgs = [txt('user', 'fix the bug'), txt('assistant', 'Done. Here is what changed.')];
  const a = renderCodexHistoryAnsi(msgs, { cols: 80, cliVersion: '0.132.0' });
  const b = renderCodexHistoryAnsi(msgs, { cols: 80, cliVersion: '0.132.0' });
  assert.equal(a.ansi, b.ansi, 'idempotent render');
  assert.ok(a.ansi.length > 0);
});

test('renderer style table version is bumped for the renderer fidelity contract', () => {
  assert.equal(STYLE_TABLE_VERSION, 2);
});

test('empty / non-array input yields empty ansi', () => {
  assert.equal(renderCodexHistoryAnsi([], { cols: 80 }).ansi, '');
  assert.equal(renderCodexHistoryAnsi(null, { cols: 80 }).ansi, '');
  assert.equal(renderCodexHistoryAnsi(undefined, { cols: 80 }).lineCount, 0);
});

// --- width correctness ------------------------------------------------------

test('every physical line fits within cols (ascii + wrap)', () => {
  const long = 'lorem ipsum dolor sit amet '.repeat(20).trim();
  const out = renderCodexHistoryAnsi([txt('assistant', long)], { cols: 40 });
  for (const l of lines(out.ansi)) {
    assert.ok(_internal.strWidth(l) <= 40, `line over 40 cells: "${l}" (${_internal.strWidth(l)})`);
  }
  assert.ok(out.lineCount > 1, 'long text wrapped to multiple lines');
});

test('wide (CJK) characters are wrapped by cell width, not char count', () => {
  const cjk = '你好世界'.repeat(10); // each char = 2 cells
  const out = renderCodexHistoryAnsi([txt('assistant', cjk)], { cols: 20 });
  for (const l of lines(out.ansi)) {
    assert.ok(_internal.strWidth(l) <= 20, `wide line over 20 cells: width ${_internal.strWidth(l)}`);
  }
});

test('a single token wider than the line is hard-broken', () => {
  const out = renderCodexHistoryAnsi([txt('assistant', 'x'.repeat(100))], { cols: 30 });
  const body = lines(out.ansi).filter((l) => l.trim());
  assert.ok(body.length >= 4, 'long unbroken token split across lines');
  for (const l of body) assert.ok(_internal.strWidth(l) <= 30);
});

// --- per-kind layout (via stripAnsi) ----------------------------------------

test('user message uses the "› " prompt prefix', () => {
  const out = renderCodexHistoryAnsi([txt('user', 'hello there')], { cols: 80 });
  assert.match(lines(out.ansi)[0], /^› hello there/);
});

test('the user prompt block matches the rows live Codex 0.159.2 paints', () => {
  // Codex 0.159.2 at 120x40 paints a blank row on either side of the user prompt block (rows 5..9 of the screen).
  const painted = [
    '',
    '',
    '› Reply with the integers 1 through 160, one per line, as plain text and nothing else. Do not run any commands.',
    '',
    '',
  ];
  const prompt = painted[2].slice(2);
  const out = renderCodexHistoryAnsi([txt('assistant', 'earlier answer'), txt('user', prompt), txt('assistant', '1\n2')], { cols: 120 });
  const rows = lines(out.ansi);
  const at = rows.indexOf(painted[2]);
  assert.ok(at > 0, 'the prompt row equals the painted row exactly');
  assert.deepEqual(rows.slice(at - 2, at + 3), painted, 'two blank rows before and after the prompt');
  assert.equal(rows[at + 3], '• 1', 'the answer starts right after the blank rows, as Codex paints it');
  assert.equal(rows[at + 4], '  2');
  // Already-blank rows before the prompt count toward the two.
  const after = renderCodexHistoryAnsi([txt('assistant', 'a'), txt('user', 'p')], { cols: 120 });
  assert.deepEqual(lines(after.ansi).slice(0, 5), ['• a', '', '', '› p', '']);
  // At the very start of the history there is no leading blank row.
  assert.equal(lines(renderCodexHistoryAnsi([txt('user', 'p')], { cols: 120 }).ansi)[0], '› p');
  // Spans keep covering every row contiguously.
  const spans = renderCodexHistoryAnsi([txt('assistant', 'a'), txt('user', 'p'), txt('assistant', 'b')], { cols: 120 });
  for (let i = 1; i < spans.messageSpans.length; i++) assert.equal(spans.messageSpans[i].startLine, spans.messageSpans[i - 1].endLine);
});

test('assistant message uses the bullet prefix', () => {
  const out = renderCodexHistoryAnsi([txt('assistant', 'all set')], { cols: 80 });
  assert.match(lines(out.ansi)[0], /^• all set/);
});

test('assistant markdown is projected to terminal text instead of raw markdown', () => {
  const md = [
    '## Root Cause',
    '',
    '- **Renderer** used `renderTextBlock` for assistant prose.',
    '- [Design doc](file:///tmp/design.html)',
    '',
    '```js',
    'const sample = "**kept inside code**";',
    '```',
  ].join('\n');
  const out = renderCodexHistoryAnsi([txt('assistant', md)], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.equal(out.displayMode, 'terminal-markdown');
  assert.match(flat, /Root Cause/);
  // `• ` bullets, not `- `: the Codex TUI draws unordered items as `• ` (Codex PR #47322, on by
  // default); CTM must paint the row the screen paints or the reader's seam join refuses it.
  assert.match(flat, /• Renderer used renderTextBlock for assistant prose\./);
  // A local link draws Codex's display target, not the raw destination. A `file://` URL
  // names the path itself, and with no session cwd an absolute path stays absolute.
  assert.match(flat, /Design doc \(\/tmp\/design\.html\)/);
  assert.match(flat, /const sample = "\*\*kept inside code\*\*";/);
  assert.ok(!flat.includes('## Root Cause'), 'heading marker stripped');
  assert.ok(!flat.includes('**Renderer**'), 'bold marker stripped');
  assert.ok(!flat.includes('`renderTextBlock`'), 'inline-code marker stripped');
  assert.ok(!flat.includes('```'), 'fence markers stripped');
});

test('assistant markdown tables stay readable in terminal projection', () => {
  const md = [
    '| File | Status |',
    '| --- | --- |',
    '| `index.html` | **fixed** |',
  ].join('\n');
  const out = renderCodexHistoryAnsi([txt('assistant', md)], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  const rows = flat.split('\r\n');
  assert.match(rows[0], /File\s+Status/, 'header cells share one row');
  assert.match(rows[1], /^ +━+ +━+$/, 'the header is ruled with a heavy line');
  assert.match(rows[2], /index\.html\s+fixed/, 'inline markdown is stripped inside cells');
  assert.ok(!flat.includes('| --- | --- |'), 'table separator row is render syntax, not content');
  assert.ok(!flat.includes('|'), 'no pipe survives in the grid');
});

// --- markdown tables are drawn as Codex 0.160 draws them (lib/codex-markdown-table.js) --------------------------------
const tableRows = (md, cols, extra = {}) => {
  const ansi = renderCodexHistoryAnsi([txt('assistant', `Intro.\n\n${md}`)], { cols, ...extra }).ansi;
  return { ansi, rows: stripAnsi(ansi).split('\r\n').slice(2).filter((r, i, all) => !(i === all.length - 1 && r === '')) };
};
const MESSAGE_INDENT = 2;
// Split a rule row into [start, end) segments (runs of one rule glyph).
const ruleSegments = (row, glyph) => [...row.matchAll(new RegExp(`${glyph}+`, 'g'))].map((m) => [m.index, m.index + m[0].length]);

test('the Codex table test renders A/B with a heavy rule at widths 16, 80 and 188; the header is bold', () => {
  for (const cols of [16, 80, 188]) {
    const { ansi, rows } = tableRows('| A | B |\n|---|---|\n| 1 | 2 |', cols);
    assert.deepEqual(rows.map((r) => r.slice(MESSAGE_INDENT)), [' A      B', '━━━━━  ━━━━━', ' 1      2'], `width ${cols}`);
    assert.ok(ansi.includes('\x1b[1mA\x1b[0m'), 'the header cell carries the bold SGR');
    assert.ok(ansi.includes('\x1b[2m━━━━━  ━━━━━\x1b[0m'), 'the rule is dim');
  }
});

function assertGrid(rows, cols, { rightColumns = [], centerColumns = [] } = {}) {
  assert.ok(rows.every((r) => _internal.strWidth(r) <= cols), 'no row exceeds the width');
  const heavy = rows.findIndex((r) => /━/.test(r));
  assert.equal(heavy, 1, 'the heavy rule sits right under the one-line header');
  const segments = ruleSegments(rows[heavy], '━');
  const light = rows.map((r, i) => (/─/.test(r) ? i : -1)).filter((i) => i >= 0);
  for (const i of light) assert.deepEqual(ruleSegments(rows[i], '─'), segments, 'every rule has the same segments');
  for (let c = 1; c < segments.length; c += 1) assert.equal(segments[c][0] - segments[c - 1][1], 2, 'segments are joined by two spaces');
  assert.equal(segments[0][0], MESSAGE_INDENT, 'the first segment starts at the message indent');
  for (const r of rows.filter((x) => !/[━─]/.test(x) && x.trim())) {
    segments.forEach(([start, end], c) => {
      const cell = r.slice(start + 1, end - 1).replace(/\s+$/, '');
      assert.ok(cell === '' || !/^\s/.test(cell) || rightColumns.includes(c) || centerColumns.includes(c), `column ${c} is left aligned: "${cell}"`);
    });
  }
  return segments;
}

test('a 3-column table with right-aligned numbers keeps rule segments (width + 2), a rule between body rows, right alignment', () => {
  const md = '| Item | Qty | Price |\n|---|---:|---:|\n| Widget | 3 | 4.50 |\n| Gadget | 12 | 19.00 |\n| Thing | 100 | 0.25 |';
  const { rows } = tableRows(md, 80);
  assert.equal(rows.length, 7, 'header, heavy rule, three body rows, two light rules');
  const segments = assertGrid(rows, 80, { rightColumns: [1, 2] });
  assert.deepEqual(segments.map(([a, b]) => b - a), [8, 5, 7], 'segment = column width + 2');
  assert.deepEqual(rows.filter((r) => !/[━─]/.test(r)), ['   Item      Qty    Price', '   Widget      3     4.50', '   Gadget     12    19.00', '   Thing     100     0.25']);
  assert.ok(ruleSegments(rows[3], '─').length === 3 && ruleSegments(rows[5], '─').length === 3);
});

test('a 4-column mixed table aligns left and right columns and no row exceeds the width', () => {
  const md = '| Name | Count | Note | Cost |\n|:---|---:|:---:|---:|\n| Alpha | 7 | ok | 1.5 |\n| Bravo beta | 1200 | fine | 20.25 |';
  const { rows } = tableRows(md, 60);
  const segments = assertGrid(rows, 60, { rightColumns: [1, 3], centerColumns: [2] });
  assert.equal(segments.length, 4);
  const body = rows.filter((r) => !/[━─]/.test(r));
  const [, countStart, , costStart] = segments.map(([a]) => a);
  assert.equal(body[1].slice(countStart + 1, segments[1][1] - 1), '    7', 'right aligned count');
  assert.equal(body[2].slice(costStart + 1, segments[3][1] - 1), '20.25');
  const noteStart = segments[2][0] + 1;
  assert.equal(body[1].slice(noteStart, segments[2][1] - 1), ' ok ', 'a centered cell carries its remaining space on both sides');
});

test('a Narrative column wraps inside its column at width 60; the rule follows the last line of the record', () => {
  const md = [
    '| Key | Description | Note |',
    '|---|---|---|',
    '| alpha | The quick brown fox jumps over the lazy dog and keeps running far away | short |',
    '| beta | Pack my box with five dozen liquor jugs and then some more words here | ok |',
  ].join('\n');
  const { rows } = tableRows(md, 60);
  assert.deepEqual(rows, [
    '   Key      Description                               Note',
    '  ━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  ━━━━━━━',
    '   alpha    The quick brown fox jumps over the        short',
    '            lazy dog and keeps running far away',
    '  ───────  ────────────────────────────────────────  ───────',
    '   beta     Pack my box with five dozen liquor        ok',
    '            jugs and then some more words here',
  ]);
  assert.ok(rows.every((r) => _internal.strWidth(r) <= 60));
});

test('width is measured in cells, not characters (CJK cells keep the grid aligned)', () => {
  const { rows } = tableRows('| 名前 | N |\n|---|---|\n| 你好 | 1 |', 40);
  assert.deepEqual(rows.map((r) => r.slice(MESSAGE_INDENT)), [' 名前    N', '━━━━━━  ━━━━━', ' 你好    1']);
});

test('the table is deterministic and never changes with the style-table version lane', () => {
  const md = '| A | B |\n|---|---|\n| 1 | 2 |';
  assert.equal(tableRows(md, 80).ansi, tableRows(md, 80).ansi);
});

test('the transcript rows of a message with a 6-row table join PROVEN (overlap 0) to the screen\'s table rows -- the rows are the rows Codex paints', () => {
  const { findJoin } = require('../public/js/row-join.js');
  const table = ['| Metric | Owner | Score |', '|---|---|---:|'];
  for (let i = 0; i < 6; i += 1) table.push(`| metric number ${i} | owner-${i}-team | ${i * 11 + 3} |`);
  const answers = Array.from({ length: 20 }, (_, i) => `- Answer row ${String(i).padStart(2, '0')}: the values moved by ${i * 3 + 7} steps.`);
  const text = ['Paragraph one: the platform team shipped the change on time.', '', 'Paragraph two: the values below are final.', '', ...table, '', ...answers].join('\n');
  const out = renderCodexHistoryAnsi([txt('user', 'Please summarise the release notes'), txt('assistant', text)], { cols: 100 });
  const transcriptRows = stripAnsi(out.ansi).split('\r\n');
  const at = transcriptRows.findIndex((r) => /metric number 0/.test(r));
  assert.ok(at > 0);
  const tableBlock = transcriptRows.slice(at - 2, at + 11); // header, heavy rule, 6 rows with 5 light rules
  assert.equal(tableBlock.length, 13);
  const lastFive = tableBlock.slice(-9); // the last five body rows with the rules between them
  const afterTable = transcriptRows.slice(at + 11).filter((r) => r !== '');
  const liveRows = lastFive.concat([''], afterTable);
  const join = findJoin({ transcriptRows, painted: { from: 0, rows: [] }, liveRows, notAfter: null });
  assert.equal(join.kind, 'proven');
  assert.equal(join.overlap || 0, 0);
});

test('a header-only table is pipe rows when the grid cannot fit (Codex pipe fallback) and header + heavy rule when it fits', () => {
  assert.deepEqual(tableRows('| A | B |\n|:---|---:|', 10).rows.map((r) => r.slice(MESSAGE_INDENT)), ['| A | B |', '|:---|---:|']);
  assert.deepEqual(tableRows('| A | B |\n|---|---|', 80).rows.map((r) => r.slice(MESSAGE_INDENT)), [' A      B', '━━━━━  ━━━━━']);
  const { renderMarkdownTable } = require('../lib/codex-markdown-table');
  assert.deepEqual(renderMarkdownTable({ headerCells: ['a|b', 'C'], alignments: ['center', 'none'], rows: [], width: 5, strWidth: _internal.strWidth }), ['| a\\|b | C |', '|:---:|---|']);
});

test('a table too cramped for the grid at width 40 renders through the key/value records layout', () => {
  const md = [
    '| Name | Path | Detail |',
    '|---|---|---|',
    '| one | /very/long/path/segment/that/never/ends/anywhere/file.js | words words words words words words |',
    '| two | /another/very/long/path/segment/that/never/ends/anywhere/file2.js | more more more more more more more |',
  ].join('\n');
  const { rows } = tableRows(md, 40);
  assert.deepEqual(rows.slice(0, 5).map((r) => r.slice(MESSAGE_INDENT)), [
    ' Name    one',
    ' Path    /very/long/path/segment/that/',
    '         never/ends/anywhere/file.js',
    ' Detail  words words words words words',
    '         words',
  ]);
  assert.equal(rows[5].slice(MESSAGE_INDENT), '─'.repeat(38), 'records are separated by a rule the width of the message');
  assert.ok(rows.every((r) => _internal.strWidth(r) <= 40));
  const { shouldRenderRecords, KIND } = require('../lib/codex-markdown-table');
  assert.equal(KIND.TOKEN_HEAVY, 'token-heavy');
  assert.equal(shouldRenderRecords([], [], [], _internal.strWidth), false, 'no body rows never switch to records');
});

test('reasoning renders a thinking header + dim body, marker line stripped', () => {
  const msg = reasoningMessage({ provider: 'codex', text: 'Considering the parser' });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const l = lines(out.ansi);
  assert.equal(l[0], 'thinking');
  assert.match(l[1], /Considering the parser/);
  assert.ok(!stripAnsi(out.ansi).includes('[Reasoning]'), 'marker line not shown');
});

test('encrypted-only reasoning renders no terminal placeholder text', () => {
  const msg = reasoningMessage({ provider: 'codex', encrypted: true });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.equal(flat, '');
  assert.equal(out.lineCount, 0);
  assert.ok(!flat.includes('encrypted by the provider'), 'Term does not render CTM-only encrypted placeholder');
  assert.ok(!flat.includes('[Reasoning'), 'marker line not shown');
});

test('shell command renders with a $ prefix', () => {
  const msg = shellMessage({ provider: 'codex', command: 'ls -la /tmp' });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  assert.match(lines(out.ansi)[0], /^\$ ls -la \/tmp/);
});

test('tool_call renders the prettified tool name + preview', () => {
  const msg = toolCallMessage({ provider: 'codex', tool: 'mcp__github__search', callId: 'c1', args: { query: 'bug' } });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.match(flat, /github: search/);
  assert.match(flat, /bug/);
});

test('tool_result shows output + an exit/duration status, and (truncated) note', () => {
  const big = 'x'.repeat(5000); // exceeds TOOL_RESULT_TEXT_CAP
  const msg = toolResultMessage({ provider: 'codex', tool: 'Bash', callId: 'c1', output: big, exitCode: 2, durationMs: 1500 });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.match(flat, /exit 2/);
  assert.match(flat, /1\.5s/);
  assert.match(flat, /\(truncated\)/);
});

test('Codex tool_result keeps five body lines plus the Conversation marker', () => {
  const msg = {
    role: 'tool',
    text: `[Tool result: Bash]\n${Array.from({ length: 9 }, (_, i) => `output line ${i + 1}`).join('\n')}`,
    metadata: { v: 1, kind: 'tool_result', tool: 'Bash' },
  };
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const body = lines(out.ansi).filter(Boolean);

  assert.equal(out.lineCount, 6, 'five retained body lines plus one marker');
  assert.equal(body.length, 6);
  assert.match(body.at(-1), /… \+4 lines \(full output in Conversation\)$/);
  assert.ok(!stripAnsi(out.ansi).includes('output line 6'), 'overflow body is not rendered');
});

test('fidelity kill switch restores the uncapped Codex tool-result contract', () => {
  const msg = {
    role: 'tool',
    text: `[Tool result: Bash]\n${Array.from({ length: 9 }, (_, i) => `output line ${i + 1}`).join('\n')}`,
    metadata: { v: 1, kind: 'tool_result', tool: 'Bash' },
  };
  const out = renderCodexHistoryAnsi([msg], { cols: 80, fidelity: false });
  assert.equal(out.lineCount, 9);
  assert.match(stripAnsi(out.ansi), /output line 9/);
  assert.doesNotMatch(stripAnsi(out.ansi), /full output in Conversation/);
});

test('capped tool_result reserves room for status footers within six total lines', () => {
  const msg = {
    role: 'tool',
    text: `[Tool result: Bash]\n${Array.from({ length: 9 }, (_, i) => `output line ${i + 1}`).join('\n')}`,
    metadata: {
      v: 1,
      kind: 'tool_result',
      tool: 'Bash',
      exitCode: 2,
      durationMs: 1500,
      truncated: true,
    },
  };
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);

  assert.ok(out.lineCount <= 6, `capped tool result exceeded six lines (${out.lineCount})`);
  assert.match(flat, /full output in Conversation/);
  assert.match(flat, /exit 2 · 1\.5s/);
  assert.match(flat, /\(truncated\)/);
});

test('JSON-looking tool_result renders a bounded first-line and top-level key count', () => {
  const huge = JSON.stringify({
    alpha: 'x'.repeat(5000),
    beta: 2,
    gamma: 3,
    delta: 4,
    epsilon: 5,
    zeta: 6,
  });
  const msg = {
    role: 'tool',
    text: `[Tool result: MCP]\n${huge}`,
    metadata: { v: 1, kind: 'tool_result', tool: 'mcp__memory__lookup' },
  };
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);

  assert.ok(out.lineCount <= 2, `JSON preview must stay bounded, got ${out.lineCount} lines`);
  assert.match(flat, /6 top-level keys/);
  assert.ok(flat.length < 240, `JSON preview leaked a raw dump (${flat.length} chars)`);
  assert.ok(!flat.includes('x'.repeat(200)), 'large JSON value is not dumped');
});

test('structured tool_result patches remain uncapped', () => {
  const patchLines = Array.from({ length: 9 }, (_, i) => `+added patch line ${i + 1}`);
  const msg = {
    role: 'tool',
    text: '[Tool result: apply_patch]\nDone!',
    metadata: {
      v: 1,
      kind: 'tool_result',
      tool: 'apply_patch',
      structuredPatch: [{
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: patchLines.length,
        lines: patchLines,
      }],
      filePath: 'src/example.js',
    },
  };
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);

  assert.ok(out.lineCount > 6, 'patch content is not subject to the tool-result body cap');
  assert.match(flat, /\+added patch line 9/);
  assert.ok(!flat.includes('full output in Conversation'));
});

test('apply_patch renders a real +/- diff with file header', () => {
  const PATCH = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-const x = 1\n+const x = 2\n*** End Patch';
  const msg = patchMessage({ provider: 'codex', patchText: PATCH, files: ['src/a.js'] });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.match(flat, /update src\/a\.js/);
  assert.match(flat, /-const x = 1/);
  assert.match(flat, /\+const x = 2/);
});

test('web_search renders the query', () => {
  const msg = webSearchMessage({ provider: 'codex', query: 'ratatui alternate screen' });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  assert.match(stripAnsi(out.ansi), /ratatui alternate screen/);
});

test('compact_boundary renders a centered rule label', () => {
  const msg = compactBoundaryMessage({ provider: 'codex', trigger: 'auto', preTokens: 120000 });
  const out = renderCodexHistoryAnsi([msg], { cols: 60 });
  const flat = stripAnsi(out.ansi);
  assert.match(flat, /Context compacted/);
  assert.match(flat, /120k tokens/);
});

test('compact_summary renders header + body', () => {
  const msg = compactSummaryMessage({ provider: 'codex', text: 'Summary of prior work.' });
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  const l = lines(out.ansi);
  assert.equal(l[0], 'Compacted context');
  assert.match(stripAnsi(out.ansi), /Summary of prior work\./);
});

test('token_chip renders an ↑tokens chip', () => {
  const msg = { role: 'system', metadata: { v: 1, kind: 'token_chip', totalTokens: 41900 } };
  const out = renderCodexHistoryAnsi([msg], { cols: 80 });
  assert.match(stripAnsi(out.ansi), /↑41\.9k tokens|↑42k tokens/);
});

// --- fallback / robustness --------------------------------------------------

test('unknown kind is suppressed in Term and flags fellBack', () => {
  const msg = { role: 'system', text: '[Mystery] payload here', metadata: { v: 1, kind: 'totally_new_kind' } };
  const out = renderCodexHistoryAnsi([msg], { cols: 80, cliVersion: '0.132.0' });
  assert.ok(out.fellBack, 'fellBack set for unknown kind');
  assert.ok(out.fallbackCount >= 1);
  assert.equal(stripAnsi(out.ansi), '');
  assert.deepEqual(out.kindsSeen, ['totally_new_kind']);
  assert.ok(!stripAnsi(out.ansi).includes('[Mystery]'), 'marker line stripped on fallback');
});

test('unknown Codex version uses the default table but flags versionKnown=false', () => {
  const out = renderCodexHistoryAnsi([txt('assistant', 'hi')], { cols: 80, cliVersion: '9.9.9' });
  assert.equal(out.versionKnown, false);
  assert.ok(out.fellBack, 'unknown version counts as fell-back');
});

test('known Codex version marks versionKnown=true and (no unknown kinds) not fellBack', () => {
  const out = renderCodexHistoryAnsi([txt('assistant', 'hi'), txt('user', 'yo')], { cols: 80, cliVersion: '0.132.0' });
  assert.equal(out.versionKnown, true);
  assert.equal(out.fellBack, false);
});

test('absent version (live session) trusts the default table — versionKnown=true, not fellBack', () => {
  // The live wiring passes cliVersion:'' because cli_version is not cached on the
  // session; that must NOT read as a styling fallback.
  const out = renderCodexHistoryAnsi([txt('assistant', 'hi'), txt('user', 'yo')], { cols: 80, cliVersion: '' });
  assert.equal(out.versionKnown, true);
  assert.equal(out.fellBack, false);
});

test('a row that throws during render does not sink the whole history', () => {
  // metadata getter throws when read inside renderMessage
  const bad = { role: 'system', text: 'recovered text', get metadata() { throw new Error('boom'); } };
  const out = renderCodexHistoryAnsi([txt('assistant', 'before'), bad, txt('assistant', 'after')], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.match(flat, /before/);
  assert.match(flat, /after/);
  assert.ok(!flat.includes('recovered text'), 'bad row is suppressed in Term');
  assert.ok(out.fallbackCount >= 1);
});

test('consecutive blank lines are collapsed and leading/trailing blanks trimmed', () => {
  const out = renderCodexHistoryAnsi([txt('assistant', 'a\n\n\n\nb')], { cols: 80 });
  const l = lines(out.ansi);
  assert.equal(l[0].replace(/^• /, ''), 'a');
  assert.ok(!/^\s*$/.test(l[l.length - 1]) || l[l.length - 1] === '', 'no dangling content');
  // no run of 2+ blank lines
  for (let i = 1; i < l.length; i++) assert.ok(!(l[i] === '' && l[i - 1] === ''), 'no double blank');
});

test('returns stable half-open message spans after blank collapse', () => {
  const msgs = [
    { ...txt('assistant', 'alpha'), historyRowUuid: 'row-alpha', id: 'ignored-alpha', historyIndex: 10 },
    { ...txt('user', 'beta\nbeta continuation'), message_uuid: 'row-beta', id: 'ignored-beta' },
    { ...txt('assistant', 'gamma'), id: 'row-gamma' },
    { ...txt('assistant', 'delta'), historyIndex: 44 },
    txt('assistant', 'epsilon'),
  ];
  const out = renderCodexHistoryAnsi(msgs, { cols: 80 });

  assert.deepEqual(out.messageSpans, [
    { rowId: 'row-alpha', startLine: 0, endLine: 2, kind: 'assistant' },
    // The prompt owns the blank row it adds before itself (alpha's own blank row makes the second) and its two after.
    { rowId: 'row-beta', startLine: 2, endLine: 7, kind: 'meta' },
    { rowId: 'row-gamma', startLine: 7, endLine: 9, kind: 'assistant' },
    { rowId: '44', startLine: 9, endLine: 11, kind: 'assistant' },
    { rowId: 'render:4', startLine: 11, endLine: 12, kind: 'assistant' },
  ]);
  assert.equal(out.messageSpans.at(-1).endLine, out.lineCount, 'trailing blank trim adjusts the final span');

  const physical = lines(out.ansi);
  for (const [index, span] of out.messageSpans.entries()) {
    const ownText = physical.slice(span.startLine, span.endLine).join(' ');
    assert.match(ownText, new RegExp(['alpha', 'beta', 'gamma', 'delta', 'epsilon'][index]));
    const next = out.messageSpans[index + 1];
    if (next) {
      const nextText = physical.slice(next.startLine, next.endLine).join(' ');
      assert.ok(!ownText.includes(nextText.trim()), 'half-open span does not include the next message');
    }
  }
});

test('ansi output terminates every line with CRLF', () => {
  const out = renderCodexHistoryAnsi([txt('assistant', 'one'), txt('user', 'two')], { cols: 80 });
  assert.ok(out.ansi.endsWith('\r\n'), 'final CRLF');
  assert.ok(out.ansi.includes('\r\n'), 'CRLF line endings');
});

// --- The owned shape draws item records in Codex's own cell shapes (items lane) ---------------------
// A cell is a header row, up to three detail rows and a hint row, clipped never wrapped.
const { classifyCodexEntry: classifyItem } = require('../lib/raw-history-block');
const itemRecord = (item) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item } });
const ownedAnsi = (item, cols = 80) => {
  const decoded = classifyItem(itemRecord(item), { lane: 'items', owned: true });
  return renderCodexHistoryAnsi(decoded.messages, { cols, shape: 'owned' }).ansi;
};
const ownedRows = (item, cols = 80) => lines(ownedAnsi(item, cols)).slice(0, -1);
const exec = (command, output, extra = {}) => ({ type: 'CommandExecution', command, exit_code: 0, status: 'completed', formatted_output: output, ...extra });
const numbered = (n) => Array.from({ length: n }, (_, i) => `l${i + 1}`).join('\n') + '\n';
const HINT = '    + Show details';

test('command cells draw header, the last three output lines and the hint at 80 and 188 columns', () => {
  for (const cols of [80, 188]) {
    assert.deepEqual(ownedRows(exec('ls', ''), cols), ['• Ran ls', '  └ (no output)'], 'no output');
    assert.deepEqual(ownedRows(exec('ls', 'a\n'), cols), ['• Ran ls', '  └ a'], '1 line');
    assert.deepEqual(ownedRows(exec('ls', numbered(3)), cols), ['• Ran ls', '  └ l1', '    l2', '    l3'], '3 lines');
    assert.deepEqual(ownedRows(exec('ls', numbered(4)), cols), ['• Ran ls', '  └ l2', '    l3', '    l4', '    + 1 line (ctrl+t to expand)'], '4 lines');
    assert.deepEqual(ownedRows(exec('ls', numbered(400)), cols), ['• Ran ls', '  └ l398', '    l399', '    l400', '    + 397 lines (ctrl+t to expand)'], '400 lines');
    assert.deepEqual(ownedRows(exec(['/bin/zsh', '-lc', 'echo a\necho b'], 'x\n'), cols), ['• Ran echo a …', '  └ x', HINT], 'multi-line script');
    assert.deepEqual(ownedRows(exec('false', '', { exit_code: 2, status: 'failed' }), cols), ['• Failed (exit 2) false', '  └ (no output)'], 'failed exit 2');
    assert.deepEqual(ownedRows(exec('false', 'boom\n', { exit_code: undefined, status: 'failed' }), cols), ['• Failed (exit 1) false', '  └ boom'], 'failed without a code');
    assert.deepEqual(ownedRows(exec('ls', 'a\n', { exit_code: 0, status: 'failed' }), cols), ['• Ran ls', '  └ a'], 'exit 0 is not a failure');
  }
});

test('command text forms: string, array, shell prefixes stripped, other argv joined', () => {
  const header = (command) => ownedRows(exec(command, 'o\n'))[0];
  assert.equal(header('ls -la'), '• Ran ls -la');
  assert.equal(header(['ls', '-la']), '• Ran ls -la');
  assert.equal(header(['/bin/zsh', '-lc', 'echo hi && ls']), '• Ran echo hi && ls');
  assert.equal(header(['bash', '-c', 'echo hi']), '• Ran echo hi');
  assert.equal(header(['sh', '-lc', 'echo hi']), '• Ran echo hi');
  assert.equal(header(['python3', '-c', 'print(1)']), '• Ran python3 -c print(1)', 'only a shell is stripped');
  assert.equal(header(['/usr/bin/bash', '-x', 'a']), '• Ran /usr/bin/bash -x a', 'only -lc and -c are stripped');
  assert.equal(header('/bin/bash -lc echo hi there'), '• Ran echo hi there', 'a string command with a shell prefix');
  assert.equal(header('zsh -c "a b"'), '• Ran "a b"');
  assert.equal(header('echo -c hi'), '• Ran echo -c hi', 'a string that does not start with a shell');
});

test('a header wider than the columns is clipped with an ellipsis and offers the details; so is a wide output line', () => {
  for (const cols of [80, 188]) {
    const long = ownedRows(exec('x'.repeat(300), 'o\n'), cols);
    assert.equal(long[0], '• Ran ' + 'x'.repeat(cols - 1 - 6) + '…');
    assert.equal(long[0].length, cols);
    assert.deepEqual(long.slice(1), ['  └ o', HINT]);
    const wide = ownedRows(exec('ls', 'y'.repeat(100) + '\nshort\n'), cols);
    if (cols === 80) assert.deepEqual(wide, ['• Ran ls', '  └ ' + 'y'.repeat(75) + '…', '    short', HINT]);
    else assert.deepEqual(wide, ['• Ran ls', '  └ ' + 'y'.repeat(100), '    short']);
    // a line that just fits needs no hint, one cell more does
    assert.deepEqual(ownedRows(exec('ls', 'z'.repeat(cols - 4) + '\n'), cols).length, 2);
    assert.deepEqual(ownedRows(exec('ls', 'z'.repeat(cols - 3) + '\n'), cols).slice(2), [HINT]);
  }
});

test('output tabs become four spaces, blank lines count, SGR and CRLF are dropped', () => {
  assert.deepEqual(ownedRows(exec('ls', '\u001b[31mred\u001b[0m\tx\n\nlast\n')), ['• Ran ls', '  └ red    x', '    ', '    last']);
  assert.deepEqual(ownedRows(exec('ls', 'a\r\nb\r\n')), ['• Ran ls', '  └ a', '    b']);
  assert.deepEqual(ownedRows(exec('ls', '\n')), ['• Ran ls', '  └ '], 'one blank line');
  assert.deepEqual(ownedRows(exec('ls', undefined, { aggregated_output: 'agg\n', stdout: 'out' })), ['• Ran ls', '  └ agg'], 'aggregated before stdout');
  assert.deepEqual(ownedRows(exec('ls', '', { formatted_output: '', aggregated_output: '', stdout: 'out\n', stderr: 'err' })), ['• Ran ls', '  └ out', '    ', '    err'],
    'stdout (with its newline) and stderr are one result joined by a newline');
});

test('SGR of a command cell: bold green bullet, bold title, dim details; a failure is a red bullet', () => {
  assert.equal(ownedAnsi(exec('ls', 'a\n')), '\u001b[1;38;5;2m•\u001b[0m \u001b[1mRan\u001b[0m ls\r\n\u001b[2m  └ a\u001b[0m\r\n');
  assert.ok(ownedAnsi(exec('ls', 'a\n', { exit_code: 3 })).startsWith('\u001b[1;31m•\u001b[0m \u001b[1mFailed (exit 3)\u001b[0m ls\r\n'));
  assert.ok(ownedAnsi(exec('ls', numbered(5))).endsWith('\u001b[2m    + 2 lines (ctrl+t to expand)\u001b[0m\r\n'));
});

test('MCP cells: completed with 2 and 10 text lines, isError, a one-line and a long error, no content, tool colour', () => {
  const mcp = (extra) => ({ type: 'McpToolCall', server: 'srv', tool: 'do', status: 'completed', ...extra });
  const text = (...parts) => ({ content: parts.map(part => ({ type: 'text', text: part })) });
  assert.deepEqual(ownedRows(mcp({ result: text('one\ntwo') })), ['• Called srv.do', '  └ one', '    two', HINT]);
  assert.deepEqual(ownedRows(mcp({ result: text(Array.from({ length: 10 }, (_, i) => `  r${i + 1}`).join('\n') + '\n') })),
    ['• Called srv.do', '  └   r8', '      r9', '      r10', HINT], 'last three lines, leading spaces kept');
  assert.deepEqual(ownedRows(mcp({ result: text('a', 'b') })), ['• Called srv.do', '  └ a', '    b', HINT], 'blocks are joined by a newline');
  assert.deepEqual(ownedRows(mcp({ result: { ...text('bad'), isError: true } })), ['• Failed srv.do', '  └ bad', HINT]);
  assert.deepEqual(ownedRows(mcp({ status: 'failed', error: { message: 'boom' } })), ['• Failed srv.do', '  └ Error: boom', HINT]);
  assert.deepEqual(ownedRows(mcp({ status: 'failed', error: { message: 'e1\ne2\ne3' } })), ['• Failed srv.do', '  └ Error: e1', '    e2', '    e3', HINT]);
  assert.deepEqual(ownedRows(mcp({ status: 'failed', error: { message: 'e1\ne2\ne3\ne4' } })), ['• Failed srv.do', '  └ e2', '    e3', '    e4', HINT], 'a long message has no prefix');
  assert.deepEqual(ownedRows(mcp({ status: 'failed', error: { message: 'boom' }, result: text('ignored') }))[1], '  └ Error: boom', 'the message wins on failure');
  assert.deepEqual(ownedRows(mcp({ result: { content: [] } })), ['• Called srv.do']);
  assert.deepEqual(ownedRows(mcp({})), ['• Called srv.do']);
  assert.deepEqual(ownedRows(mcp({ result: { content: [{ type: 'image', data: 'x' }] } })), ['• Called srv.do'], 'only text blocks');
  const ansi = ownedAnsi(mcp({ result: text('one') }));
  assert.ok(ansi.startsWith('\u001b[1;38;5;2m•\u001b[0m \u001b[1mCalled\u001b[0m \u001b[38;5;75msrv.do\u001b[0m\r\n'), ansi);
  assert.ok(ownedAnsi(mcp({ status: 'failed' })).startsWith('\u001b[1;31m•\u001b[0m \u001b[1mFailed\u001b[0m '));
});

test('AgentMessage with Text parts (commentary, final_answer) and UserMessage text parts draw their blocks; Reasoning draws nothing', () => {
  for (const phase of ['commentary', 'final_answer']) {
    const decoded = classifyItem(itemRecord({ type: 'AgentMessage', id: 'a', phase, content: [{ type: 'Text', text: 'hello **world**' }] }), { lane: 'items', owned: true });
    assert.equal(decoded.messages.length, 1);
    const out = renderCodexHistoryAnsi(decoded.messages, { cols: 80, shape: 'owned' });
    assert.deepEqual(lines(out.ansi).slice(0, -1), ['• hello world'], phase);
    assert.ok(out.ansi.startsWith('\u001b[2m• \u001b[0m'), 'a dim bullet');
  }
  assert.equal(classifyItem(itemRecord({ type: 'AgentMessage', content: [{ type: 'Text', text: 'x' }] })).messages.length, 0, 'legacy lane: Text is not a text type');
  const user = classifyItem(itemRecord({ type: 'UserMessage', content: [{ type: 'text', text: 'do the thing', text_elements: [] },
    { type: 'skill', name: 'k', path: '/p' }, { type: 'local_image', path: '/i.png' }] }), { lane: 'items', owned: true });
  assert.deepEqual(user.messages.map(message => message.text), ['do the thing']);
  assert.deepEqual(lines(renderCodexHistoryAnsi(user.messages, { cols: 80, shape: 'owned' }).ansi).slice(0, -1), ['› do the thing']);
  const reasoning = classifyItem(itemRecord({ type: 'Reasoning', summary_text: ['why'], raw_content: [] }), { lane: 'items', owned: true });
  assert.deepEqual(reasoning.messages, []);
});

test('web search, sub-agent, image and compaction cells; hidden kinds draw nothing', () => {
  const web = (item) => ownedRows({ type: 'Extension', kind: 'web.search', ...item });
  assert.deepEqual(web({ action: { type: 'search', query: 'q', queries: ['one', 'two'] } }), ['• Searched the web for one, two']);
  assert.deepEqual(web({ action: { type: 'search', query: 'only q', queries: [] } }), ['• Searched the web for only q']);
  assert.deepEqual(web({ query: 'top q' }), ['• Searched the web for top q']);
  assert.deepEqual(web({}), ['• Searched the web']);
  assert.deepEqual(web({ action: { queries: ['a\nb\tc'] } }), ['• Searched the web for a b c'], 'newlines and tabs become spaces');
  assert.deepEqual(web({ query: 'z'.repeat(200) }).map(row => row.length), [80], 'one clipped row');
  assert.equal(ownedAnsi({ type: 'Extension', kind: 'web.search', query: 'q' }), '\u001b[2m•\u001b[0m \u001b[1mSearched the web\u001b[0m for q\r\n');
  assert.deepEqual(ownedRows({ type: 'Extension', kind: 'clock.sleep' }), []);
  assert.deepEqual(ownedRows({ type: 'Extension', kind: 'other.thing', query: 'q' }), []);
  const sub = (kind) => ownedRows({ type: 'SubAgentActivity', kind, agent_path: '/root/helper' });
  assert.deepEqual(sub('started'), ['• Started `/root/helper`']);
  assert.deepEqual(sub('interacted'), ['• Interacted with `/root/helper`']);
  assert.deepEqual(sub('completed'), ['• Completed `/root/helper`']);
  assert.deepEqual(sub('interrupted'), ['• Interrupted `/root/helper`']);
  assert.deepEqual(sub('mystery'), []);
  assert.equal(ownedAnsi({ type: 'SubAgentActivity', kind: 'started', agent_path: 'p' }), '\u001b[2m•\u001b[0m \u001b[1mStarted\u001b[0m `p`\r\n');
  assert.deepEqual(ownedRows({ type: 'ImageView', path: '/tmp/shots/a.png' }), ['• Viewed image a.png']);
  assert.deepEqual(ownedRows({ type: 'ContextCompaction', id: 'c' }), ['• Context compacted'], 'no span on the record: the bare label');
  assert.deepEqual(ownedRows({ type: 'CollabAgentToolCall', tool: 't' }), []);
  assert.deepEqual(classifyItem({ type: 'compacted', payload: { message: 'summary' } }, { lane: 'items', owned: true }).messages, [], 'a compacted record draws nothing in the items lane');
  assert.equal(classifyItem({ type: 'compacted', payload: { message: 'summary' } }).messages.length > 0, true, 'the legacy lane still draws it');
});

// Follow-up: the Codex TUI draws `• Context compacted · 7s` (observed in
// the painted-row store), the span coming from the record payload's `started_at_ms` /
// `completed_at_ms`. Under a minute the seconds are bare; at a minute or more they are zero-padded
// (`· 1m 00s`, `· 1m 05s`, `· 2m 09s`), which differs from the separator's own `Worked for 1m 1s`.
const compactRecord = (startedMs, completedMs) => ({ type: 'event_msg', timestamp: '2026-12-01T03:39:40.468Z',
  payload: { type: 'item_completed', turn_id: 't', item: { type: 'ContextCompaction', id: 'c' },
    ...(startedMs !== undefined ? { started_at_ms: startedMs } : {}), ...(completedMs !== undefined ? { completed_at_ms: completedMs } : {}) } });
const compactRows = (startedMs, completedMs) => lines(renderCodexHistoryAnsi(
  classifyItem(compactRecord(startedMs, completedMs), { lane: 'items', owned: true }).messages, { cols: 80, shape: 'owned' }).ansi).slice(0, -1);

test('the ContextCompaction cell matches the Codex TUI — `• Context compacted · <span>` from the record payload, bare when the span is unknown', () => {
  assert.deepEqual(compactRows(1_000_000, 1_005_811), ['• Context compacted · 5s'], 'floors the span to whole seconds');
  assert.deepEqual(compactRows(1_000_000, 1_003_400), ['• Context compacted · 3s']);
  assert.deepEqual(compactRows(1_000_000, 1_060_000), ['• Context compacted · 1m 00s'], 'zero-padded seconds at a minute');
  assert.deepEqual(compactRows(1_000_000, 1_065_000), ['• Context compacted · 1m 05s']);
  assert.deepEqual(compactRows(1_000_000, 1_129_000), ['• Context compacted · 2m 09s']);
  assert.deepEqual(compactRows(1_000_000, 4_723_000), ['• Context compacted · 1h 02m 03s'], '3 723 s is 1h 02m 03s: zero-padded minutes and seconds');
  assert.deepEqual(compactRows(1_000_000, 1_000_000), ['• Context compacted · 0s'], 'a zero-length span is still a known span');
  assert.deepEqual(compactRows(undefined, 1_003_400), ['• Context compacted'], 'a missing start keeps the bare label');
  assert.deepEqual(compactRows(1_000_000, undefined), ['• Context compacted'], 'a missing completion keeps the bare label');
  assert.deepEqual(compactRows(900_000, 800_000), ['• Context compacted · 0s'], 'a backwards span clamps, never negative');
});

test('one blank row separates cells; a cell with no rows adds none; a prompt keeps its two blank rows', () => {
  const messages = (...items) => items.flatMap(item => classifyItem(itemRecord(item), { lane: 'items', owned: true }).messages);
  const rows = (...items) => lines(renderCodexHistoryAnsi(messages(...items), { cols: 80, shape: 'owned' }).ansi).slice(0, -1);
  assert.deepEqual(rows(exec('a', ''), { type: 'Reasoning', summary_text: ['x'] }, exec('b', 'o\n')),
    ['• Ran a', '  └ (no output)', '', '• Ran b', '  └ o']);
  assert.deepEqual(rows({ type: 'UserMessage', content: [{ type: 'text', text: 'hi' }] }, exec('a', ''), { type: 'AgentMessage', content: [{ type: 'Text', text: 'done' }] }),
    ['› hi', '', '', '• Ran a', '  └ (no output)', '', '• done']);
});

test('without the owned shape the new kinds are unknown to the classic renderer and the classic output is unchanged', () => {
  const decoded = classifyItem(itemRecord(exec('ls', 'a\n')), { lane: 'items', owned: true });
  const classic = renderCodexHistoryAnsi(decoded.messages, { cols: 80 });
  assert.equal(classic.ansi, '');
  assert.equal(classic.fallbackCount, 1);
  const messages = [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }];
  assert.equal(renderCodexHistoryAnsi(messages, { cols: 80, shape: 'classic' }).ansi, renderCodexHistoryAnsi(messages, { cols: 80 }).ansi);
  assert.notEqual(renderCodexHistoryAnsi(messages, { cols: 80, shape: 'owned' }).ansi, renderCodexHistoryAnsi(messages, { cols: 80 }).ansi, 'only the bullet differs');
});

test('the owned assistant block fills a row to exactly cols; a word that would make cols + 1 wraps; classic is unchanged', () => {
  const owned = (text, cols) => lines(renderCodexHistoryAnsi([txt('assistant', text)], { cols, shape: 'owned' }).ansi).slice(0, -1);
  for (const cols of [80, 188]) {
    // "• " + (cols - 2) cells ending in a word, then another word
    const fill = 'a'.repeat(cols - 2 - 4) + ' bbb';
    assert.equal(fill.length, cols - 2);
    const rows = owned(`${fill} next`, cols);
    assert.deepEqual(rows, ['• ' + fill, '  next']);
    assert.equal(rows[0].length, cols);
    // a continuation row fills to cols as well
    const cont = owned(`${'x'.repeat(cols - 2 - 1)} ${'c'.repeat(cols - 2 - 4)} ddd tail`, cols);
    assert.equal(cont[1].length, cols);
    assert.equal(cont[2], '  tail');
    // one cell more than fits wraps the word
    assert.deepEqual(owned(`${'a'.repeat(cols - 2 - 3)} bbb`, cols), ['• ' + 'a'.repeat(cols - 5), '  bbb'], 'the row would be cols + 1');
    assert.deepEqual(owned(`${'a'.repeat(cols - 2 - 3)} bbbb`, cols), ['• ' + 'a'.repeat(cols - 5), '  bbbb']);
    // list items use the same full width after their own indent
    const item = owned(`- ${'a'.repeat(cols - 4 - 4)} bbb tail`, cols);
    assert.equal(item[0].length, cols);
    assert.equal(item[1], '    tail');
  }
  const classic = lines(renderCodexHistoryAnsi([txt('assistant', `${'a'.repeat(74)} bbb next`)], { cols: 80 }).ansi).slice(0, -1);
  assert.deepEqual(classic, ['• ' + 'a'.repeat(74), '  bbb next'], 'classic still breaks one word early');
});

// --- The file change cell (diff_render.rs create_diff_preview_with_links) and the turn separator (separators.rs) ---
const fileCell = (changes, { cols = 80, cwd, status = 'completed' } = {}) => {
  const decoded = classifyItem(itemRecord({ type: 'FileChange', id: 'f', changes, status }), { lane: 'items', owned: true });
  return lines(renderCodexHistoryAnsi(decoded.messages, { cols, shape: 'owned', cwd }).ansi).slice(0, -1);
};
const TWO_HUNKS = '@@ -1,3 +1,3 @@\n one\n-two\n+two changed\n three\n@@ -20,2 +20,3 @@\n ctx\n+added\n tail\n';
const LONG = '0123456789'.repeat(20);

test('a file edited in two hunks draws the + and - rows, the hunk separator and the hint, relative to the cwd', () => {
  const changes = { '/w/src/a.txt': { type: 'update', unified_diff: TWO_HUNKS, move_path: null } };
  for (const cols of [80, 188]) {
    // context rows are skipped; the gutter is as wide as the largest line number (21); the 3-row limit ends at the separator
    assert.deepEqual(fileCell(changes, { cols, cwd: '/w' }), ['• Edited src/a.txt (+2 -1)', '     2 -two', '     2 +two changed', '       ⋮', HINT], `cols ${cols}`);
    assert.deepEqual(fileCell(changes, { cols })[0], '• Edited /w/src/a.txt (+2 -1)', 'no cwd: the absolute path');
    assert.equal(fileCell(changes, { cols, cwd: '/w/src' })[0], '• Edited a.txt (+2 -1)');
    assert.equal(fileCell(changes, { cols, cwd: '/w/sr' })[0], '• Edited /w/src/a.txt (+2 -1)', 'a cwd is a directory, not a name prefix');
    assert.equal(fileCell(changes, { cols, cwd: '/elsewhere' })[0], '• Edited /w/src/a.txt (+2 -1)', 'outside the cwd: absolute');
  }
});

test('added, deleted and moved files', () => {
  for (const cols of [80, 188]) {
    assert.deepEqual(fileCell({ '/w/new.txt': { type: 'add', content: 'alpha\nbeta\n' } }, { cols, cwd: '/w' }),
      ['• Added new.txt (+2 -0)', '    1 +alpha', '    2 +beta', HINT]);
    assert.deepEqual(fileCell({ '/w/old.txt': { type: 'delete', content: 'first\nsecond\nthird\nfourth\n' } }, { cols, cwd: '/w' }),
      ['• Deleted old.txt (+0 -4)', '    1 -first', '    2 -second', '    3 -third', HINT], 'the first three rows of four lines');
    assert.deepEqual(fileCell({ '/w/old.txt': { type: 'delete' } }, { cols, cwd: '/w' }), ['• Deleted old.txt (+0 -0)', HINT], 'a delete without content');
    assert.deepEqual(fileCell({ '/w/old_name.rs': { type: 'update', unified_diff: '@@ -1,3 +1,3 @@\n A\n-B\n+B changed\n C\n', move_path: '/w/new_name.rs' } }, { cols, cwd: '/w' }),
      ['• Edited old_name.rs → new_name.rs (+1 -1)', '    2 -B', '    2 +B changed', HINT]);
    // a last line without a newline counts; the gutter follows the line count (10 lines: two digits)
    assert.deepEqual(fileCell({ '/w/t.txt': { type: 'add', content: Array.from({ length: 10 }, (_, i) => `r${i + 1}`).join('\n') } }, { cols, cwd: '/w' }),
      ['• Added t.txt (+10 -0)', '     1 +r1', '     2 +r2', '     3 +r3', HINT]);
  }
});

test('several files: a summary header, per file a row and its diff rows, a blank row between files, sorted by path component', () => {
  const changes = {
    '/w/a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-one\n+one changed\n' },
    '/w/b.txt': { type: 'add', content: 'new\n' },
    '/w/a/c.txt': { type: 'delete', content: 'x\ny\n' },
    '/other/z.txt': { type: 'add', content: 'z' },
  };
  const expected = [
    '• Edited 4 files (+3 -3)',
    '  └ /other/z.txt (+1 -0)', '    1 +z', '',
    '  └ a/c.txt (+0 -2)', '    1 -x', '    2 -y', '',
    '  └ a.txt (+1 -1)', '    1 -one', '    1 +one changed', '',
    '  └ b.txt (+1 -0)', '    1 +new',
    HINT,
  ];
  for (const cols of [80, 188]) assert.deepEqual(fileCell(changes, { cols, cwd: '/w' }), expected, `cols ${cols}`);
});

test('a removed line longer than the columns wraps with a blank continuation gutter, and the limit counts the wrapped rows', () => {
  const changes = { '/w/long.txt': { type: 'update', unified_diff: `@@ -1,2 +1,2 @@\n-${LONG}\n+short\n ctx\n` } };
  // room per row = cols - 4 (indent) - 1 (number) - 2 = cols - 7
  assert.deepEqual(fileCell(changes, { cols: 80, cwd: '/w' }), [
    '• Edited long.txt (+1 -1)',
    `    1 -${LONG.slice(0, 73)}`, `       ${LONG.slice(73, 146)}`, `       ${LONG.slice(146)}`,
    HINT,
  ]);
  assert.deepEqual(fileCell(changes, { cols: 188, cwd: '/w' }), [
    '• Edited long.txt (+1 -1)', `    1 -${LONG.slice(0, 181)}`, `       ${LONG.slice(181)}`, '    1 +short', HINT,
  ]);
  // an exact fill takes no empty continuation row; a wide character that does not fit moves down whole
  assert.deepEqual(fileCell({ '/w/f.txt': { type: 'add', content: 'x'.repeat(73) + '\n' } }, { cwd: '/w' }), ['• Added f.txt (+1 -0)', `    1 +${'x'.repeat(73)}`, HINT]);
  assert.deepEqual(fileCell({ '/w/f.txt': { type: 'add', content: 'x'.repeat(72) + '雪\n' } }, { cwd: '/w' }), ['• Added f.txt (+1 -0)', `    1 +${'x'.repeat(72)}`, '       雪', HINT]);
});

test('a status other than completed, an empty changes map and an unknown change type draw nothing; tabs become four spaces', () => {
  const changes = { '/w/a.txt': { type: 'add', content: 'x\n' } };
  assert.deepEqual(fileCell(changes, { status: 'in_progress' }), []);
  assert.deepEqual(fileCell(changes, { status: 'failed' }), []);
  assert.deepEqual(fileCell({}), []);
  assert.deepEqual(fileCell({ '/w/a.txt': { type: 'rename' } }), []);
  assert.deepEqual(fileCell({ '/w/t.txt': { type: 'add', content: '\ta\n' } }, { cwd: '/w' }), ['• Added t.txt (+1 -0)', '    1 +    a', HINT]);
  assert.deepEqual(fileCell({ '/w/c.txt': { type: 'add', content: 'a\r\nb\r\n' } }, { cwd: '/w' }), ['• Added c.txt (+2 -0)', '    1 +a', '    2 +b', HINT], 'CRLF lines');
});

test('a header wider than the columns is clipped with an ellipsis; counts open (not scanned) are left out', () => {
  const rows = fileCell({ '/w/some/very/long/directory/name/that/goes/on/and/on/file.txt': { type: 'add', content: 'x\n' } }, { cols: 40, cwd: '/w' });
  assert.equal(rows[0], '• Added some/very/long/directory/name/t…');
  assert.equal(rows[0].length, 40);
  const open = (files, cols = 80) => lines(renderCodexHistoryAnsi([{ role: 'system', text: 'x', metadata: { kind: 'file_change', files } }], { cols, shape: 'owned', cwd: '/w' }).ansi).slice(0, -1);
  assert.deepEqual(open([{ path: '/w/a.txt', kind: 'add', open: true, added: 5, removed: 0, lnWidth: 1, entries: [{ ln: 1, sign: '+', text: 'x' }] }]), ['• Added a.txt', '    1 +x', HINT]);
  assert.equal(open([{ path: '/w/a.txt', kind: 'add', open: true, entries: [] }, { path: '/w/b.txt', kind: 'add', added: 1, removed: 0, lnWidth: 1, entries: [] }])[0], '• Edited 2 files');
});

test('SGR of a file change: dim bullet, bold verb, green + and red - counts, dim line numbers, green added and red removed text', () => {
  const decoded = classifyItem(itemRecord({ type: 'FileChange', id: 'f', status: 'completed', changes: { '/w/a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n' } } }), { lane: 'items', owned: true });
  const ansi = renderCodexHistoryAnsi(decoded.messages, { cols: 80, shape: 'owned', cwd: '/w' }).ansi.split('\r\n');
  assert.equal(ansi[0], '\x1b[2m• \x1b[0m\x1b[1mEdited\x1b[0m a.txt (\x1b[32m+1\x1b[0m \x1b[31m-1\x1b[0m)');
  assert.equal(ansi[1], '    \x1b[2m1 \x1b[0m\x1b[31m-old\x1b[0m');
  assert.equal(ansi[2], '    \x1b[2m1 \x1b[0m\x1b[32m+new\x1b[0m');
  assert.equal(ansi[3], '\x1b[2m    + Show details\x1b[0m');
});

// The turn separator: Worked for {elapsed} for any known duration of a whole second or more (the TUI
// draws `Worked for 1s`/`Worked for 12s` -- separators.rs / separators_tests.rs -- as well as the long
// forms), and the completion time in the request's offset. A sub-second or absent duration draws the
// time alone; an unparseable task_complete draws nothing.
const separator = (payload, { cols = 80, tzOffsetMinutes } = {}) => {
  const decoded = classifyItem({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', last_agent_message: 'done', ...payload } }, { lane: 'items', owned: true });
  return lines(renderCodexHistoryAnsi(decoded.messages, { cols, shape: 'owned', tzOffsetMinutes }).ansi).slice(0, -1);
};
const AT = (hour, minute) => Date.UTC(2024, 0, 15, hour, minute) / 1000;

test('separator rows by duration: any whole second shows Worked for (59 s, 60.9 s, 61 s, 2414 s, 3723 s); no rows without a time and a duration', () => {
  const done = AT(7, 38);
  assert.deepEqual(separator({ completed_at: done, duration_ms: 59_000 }), ['  Worked for 59s • 7:38 AM']);
  assert.deepEqual(separator({ completed_at: done, duration_ms: 60_999 }), ['  Worked for 1m 0s • 7:38 AM'], 'floor(60.999 s) = 60 is 1m 0s, no zero padding');
  assert.deepEqual(separator({ completed_at: done, duration_ms: 61_000 }), ['  Worked for 1m 1s • 7:38 AM']);
  assert.deepEqual(separator({ completed_at: done, duration_ms: 2_414_000 }), ['  Worked for 40m 14s • 7:38 AM']);
  assert.deepEqual(separator({ completed_at: done, duration_ms: 3_723_000 }), ['  Worked for 1h 2m 3s • 7:38 AM']);
  assert.deepEqual(separator({ completed_at: done, duration_ms: 3_600_000 }), ['  Worked for 1h 0m 0s • 7:38 AM']);
  assert.deepEqual(separator({ completed_at: done, duration_ms: 1_000 }), ['  Worked for 1s • 7:38 AM'], 'one whole second is Worked for');
  assert.deepEqual(separator({ completed_at: done, duration_ms: 999 }), ['  7:38 AM'], 'a sub-second duration floors to 0 s: the time alone (tests-integration/raw-history-block.test.js pins this)');
  assert.deepEqual(separator({ completed_at: done }), ['  7:38 AM'], 'no duration: the time alone');
  assert.deepEqual(separator({ duration_ms: 61_000 }), ['  Worked for 1m 1s'], 'no completed_at');
  assert.deepEqual(separator({ duration_ms: 59_000 }), ['  Worked for 59s'], 'no completed_at: the elapsed alone');
  assert.deepEqual(separator({}), []);
  assert.deepEqual(separator({ completed_at: null, duration_ms: null }), []);
  const dim = renderCodexHistoryAnsi(classifyItem({ type: 'event_msg', payload: { type: 'task_complete', completed_at: done, duration_ms: 61_000 } }, { lane: 'items', owned: true }).messages, { cols: 80, shape: 'owned' }).ansi;
  assert.equal(dim, '\x1b[2m  Worked for 1m 1s • 7:38 AM\x1b[0m\r\n');
});

test('the completion time follows tzOffsetMinutes (minutes east of UTC), across midnight, with 12:05 AM and 12:05 PM', () => {
  assert.deepEqual(separator({ completed_at: AT(0, 5) }), ['  12:05 AM']);
  assert.deepEqual(separator({ completed_at: AT(12, 5) }), ['  12:05 PM']);
  assert.deepEqual(separator({ completed_at: AT(23, 59) }), ['  11:59 PM']);
  assert.deepEqual(separator({ completed_at: AT(14, 7) }, { tzOffsetMinutes: -420 }), ['  7:07 AM']);
  assert.deepEqual(separator({ completed_at: AT(0, 10) }, { tzOffsetMinutes: -420 }), ['  5:10 PM'], 'the previous day');
  assert.deepEqual(separator({ completed_at: AT(7, 35) }, { tzOffsetMinutes: -420 }), ['  12:35 AM'], 'local midnight hour');
  assert.deepEqual(separator({ completed_at: AT(19, 35) }, { tzOffsetMinutes: -420 }), ['  12:35 PM']);
  assert.deepEqual(separator({ completed_at: AT(23, 50) }, { tzOffsetMinutes: 330 }), ['  5:20 AM'], 'the next day');
  assert.deepEqual(separator({ completed_at: AT(6, 30) }, { tzOffsetMinutes: 330 }), ['  12:00 PM']);
  assert.deepEqual(separator({ completed_at: AT(18, 30) }, { tzOffsetMinutes: 330 }), ['  12:00 AM']);
  assert.deepEqual(separator({ completed_at: AT(7, 38) }, { tzOffsetMinutes: undefined }), ['  7:38 AM'], 'no offset: UTC');
});

test('a label wider than the columns wraps at the words with the two-space indent on every row; two columns or fewer have no indent', () => {
  const payload = { completed_at: AT(7, 38), duration_ms: 3_723_000 };
  assert.deepEqual(separator(payload, { cols: 20 }), ['  Worked for 1h 2m', '  3s • 7:38 AM']);
  assert.deepEqual(separator(payload, { cols: 188 }), ['  Worked for 1h 2m 3s • 7:38 AM']);
  assert.deepEqual(separator(payload, { cols: 29 }), ['  Worked for 1h 2m 3s • 7:38', '  AM'], 'a row is at most cols wide, indent included');
  assert.deepEqual(separator(payload, { cols: 31 }), ['  Worked for 1h 2m 3s • 7:38 AM']);
  assert.ok(separator(payload, { cols: 8 }).every(row => row.length <= 8 && row.startsWith('  ')), 'the narrowest the renderer draws');
});

test('a cell blank row stands before the separator and after it', () => {
  const messages = [txt('assistant', 'answer'), ...classifyItem({ type: 'event_msg', payload: { type: 'task_complete', completed_at: AT(7, 38), duration_ms: 61_000 } }, { lane: 'items', owned: true }).messages,
    ...classifyItem(itemRecord(exec('ls', 'a\n')), { lane: 'items', owned: true }).messages];
  assert.deepEqual(lines(renderCodexHistoryAnsi(messages, { cols: 80, shape: 'owned' }).ansi).slice(0, -1),
    ['• answer', '', '  Worked for 1m 1s • 7:38 AM', '', '• Ran ls', '  └ a']);
});

// --- Codex's break opportunities in owned assistant and user text, and the interrupt / error notices ---
const ownedText = (role, text, cols) => lines(renderCodexHistoryAnsi([txt(role, text)], { cols, shape: 'owned' }).ansi).slice(0, -1);
const classicText = (role, text, cols) => lines(renderCodexHistoryAnsi([txt(role, text)], { cols, shape: 'classic' }).ansi).slice(0, -1);
const SIX = `${'w'.repeat(44)} alpha-beta-gamma tail`;
const SLASH = 'Edit the module (/srv/app/lib/module/file.js) next to 1/2 and a/3 with --flag on';
const ORDERED = '1. Review the worker-runtime-design notes under /srv/app/docs/model-capability and keep the follow-up list short';
const PROMPT = 'Please read /srv/app/docs/design-2026 before you start';

test('an owned paragraph breaks after the last hyphen that fits (alpha-beta- | gamma)', () => {
  assert.deepEqual(ownedText('assistant', SIX, 60), [`• ${'w'.repeat(44)} alpha-beta-`, '  gamma tail']);
  // a hyphen between two alphanumerics only: the second of `--` is not a break opportunity, the single one after beta is
  assert.deepEqual(ownedText('assistant', `${'w'.repeat(44)} alpha--beta-gamma`, 60), [`• ${'w'.repeat(44)} alpha--beta-`, '  gamma']);
  assert.deepEqual(ownedText('assistant', `${'w'.repeat(44)} alpha--betagamma`, 60), [`• ${'w'.repeat(44)}`, '  alpha--betagamma']);
});

test('an owned row breaks after a slash followed by a letter, never at ( / or before ), 1/2, a/3 or --flag', () => {
  const rows = ownedText('assistant', SLASH, 30);
  assert.deepEqual(rows, ['• Edit the module (/srv/app/', '  lib/module/file.js) next to', '  1/2 and a/3 with --flag on']);
  for (const row of rows) { assert.ok(!row.endsWith('('), row); assert.ok(!row.startsWith(')'), row); }
  assert.deepEqual(ownedText('assistant', 'see (/srv/app/lib/module/file.js) here', 25), ['• see (/srv/app/lib/', '  module/file.js) here']);
  assert.deepEqual(ownedText('assistant', '1/2/3/4 and a/3/b', 18), ['• 1/2/3/4 and a/3/', '  b'], 'a slash before a digit is no break; before a letter it is');
  assert.deepEqual(ownedText('assistant', 'wwwwwwwwwwwwwwwwwwww --flag-name x', 28), ['• wwwwwwwwwwwwwwwwwwww', '  --flag-name x']);
});

test('an ordered list item keeps its hanging indent over three rows and a user prompt uses the same breaks', () => {
  assert.deepEqual(ownedText('assistant', ORDERED, 40), [
    '• 1. Review the worker-runtime-design', '     notes under /srv/app/docs/model-', '     capability and keep the follow-up', '     list short',
  ]);
  assert.deepEqual(ownedText('user', PROMPT, 30), ['› Please read /srv/app/docs/', '  design-2026 before you start']);
});

test('text whose only break opportunities are spaces renders byte-identically to before the break-opportunity change', () => {
  const text = 'The quick brown fox jumps over the lazy dog and keeps running through the long field until night falls and everyone goes home to rest. '.repeat(3);
  // captured from the renderer before this change
  const before = ["\u001b[2m• \u001b[0mThe quick brown fox jumps over the", "  lazy dog and keeps running through the", "  long field until night falls and", "  everyone goes home to rest. The quick", "  brown fox jumps over the lazy dog and", "  keeps running through the long field", "  until night falls and everyone goes", "  home to rest. The quick brown fox", "  jumps over the lazy dog and keeps", "  running through the long field until", "  night falls and everyone goes home to", "  rest. ", ""];
  assert.deepEqual(renderCodexHistoryAnsi([txt('assistant', text)], { cols: 40, shape: 'owned' }).ansi.split('\r\n'), before);
});

test('the classic shape draws the classic texts unchanged', () => {
  // captured from the renderer before this change
  assert.deepEqual(classicText('assistant', SIX, 60), [`• ${'w'.repeat(44)}`, '  alpha-beta-gamma tail']);
  assert.deepEqual(classicText('assistant', SLASH, 30), ['• Edit the module', '  (/srv/app/lib/module/file.js', '  ) next to 1/2 and a/3 with', '  --flag on']);
  assert.deepEqual(classicText('assistant', ORDERED, 40), ['• 1. Review the worker-runtime-design', '     notes under', '     /srv/app/docs/model-capability and', '     keep the follow-up list short']);
  assert.deepEqual(classicText('user', PROMPT, 30), ['› Please read', '  /srv/app/docs/design-2026', '  before you start']);
});

const NOTICE = 'Conversation interrupted - use /feedback if something went wrong';
const RED = (text) => `\x1b[31m${text}\x1b[0m`;
const turnRecord = (payload) => ({ type: 'event_msg', payload: { turn_id: 't', ...payload } });
const noticeAnsi = (records, { cols = 80, lane = 'items' } = {}) => {
  const owned = lane === 'items';
  const messages = records.flatMap(record => (record.role ? [record] : classifyItem(record, { lane, owned }).messages));
  return renderCodexHistoryAnsi(messages, { cols, shape: owned ? 'owned' : 'classic' }).ansi.split('\r\n').slice(0, -1);
};

test('an interrupted turn between two turns draws one red row after one blank row; the legacy lane draws nothing', () => {
  const aborted = turnRecord({ type: 'turn_aborted', reason: 'interrupted' });
  assert.deepEqual(noticeAnsi([txt('assistant', 'one'), aborted, txt('assistant', 'two')]), ['\x1b[2m• \x1b[0mone', '', RED(`■ ${NOTICE}`), '', '\x1b[2m• \x1b[0mtwo']);
  assert.deepEqual(noticeAnsi([txt('assistant', 'one'), aborted, txt('assistant', 'two')], { cols: 40 }).slice(2, -2), [RED('■ Conversation interrupted - use /'), RED('feedback if something went wrong')]);
  assert.deepEqual(noticeAnsi([txt('assistant', 'one'), aborted, txt('assistant', 'two')], { lane: 'legacy' }).map(stripAnsi), ['• one', '', '• two']);
  assert.deepEqual(classifyItem(turnRecord({ type: 'turn_aborted', reason: 'replaced' }), { lane: 'items', owned: true }).messages, []);
});

test('a task_complete with an error is a red notice at full width (continuation at column 0) and no separator; without one it is the separator', () => {
  const message = `${'stream disconnected before completion '.repeat(4)}end`.slice(0, 150);
  assert.equal(message.length, 150);
  const rows = noticeAnsi([txt('assistant', 'one'), turnRecord({ type: 'task_complete', last_agent_message: null, completed_at: AT(7, 38), duration_ms: 90_000, error: { message, codex_error_info: 'other' } })]).slice(2);
  assert.equal(rows.length, 2);
  const unit = 'stream disconnected before completion';
  assert.deepEqual(rows.map(stripAnsi), [`■ ${unit} ${unit}`, `${unit} ${unit.slice(0, -1)}`]);
  assert.ok(rows.every(row => row.startsWith('\x1b[31m') && row.endsWith('\x1b[0m')));
  assert.ok(!rows.some(row => row.includes('Worked for')));
  const plain = noticeAnsi([txt('assistant', 'one'), turnRecord({ type: 'task_complete', last_agent_message: 'x', completed_at: AT(7, 38), duration_ms: 90_000, error: null })]).map(stripAnsi);
  assert.deepEqual(plain, ['• one', '', '  Worked for 1m 30s • 7:38 AM']);
});

// --- list markers at Codex parity ---
// The rows below are the rows the Codex TUI draws, from
// codex-rs/tui/src/markdown_render_tests.rs (list_unordered_single, list_unordered_multiple
//     list_ordered, list_ordered_custom_start, list_nested, nested_unordered_in_ordered,
//     nested_ordered_in_unordered, nested_five_levels_mixed_lists,
//     wrapped_list_item_is_separated_from_next_sibling) and
//   codex-rs/tui/src/markdown_render/snapshots/codex_tui__markdown_render__task_list_tests__lists_preserve_layout.snap
// plus the agent-message prefix of codex-rs/tui/src/history_cell/messages.rs:594-619
// (`prefix_hyperlink_lines(lines, "• ", " ")`): `• ` on the message's FIRST row, ` ` on every
// later row. The wrapper here is ONE assistant message, so row 0 carries `• ` and
// every other row carries the 2-column hang — `listRows[i].slice(2)` is therefore the bare item
// row. The `- `/`1. ` markers below are source markdown, not expected output.
const listRows = (md, cols = 80) => stripAnsi(renderCodexHistoryAnsi([txt('assistant', md)], { cols }).ansi).split('\r\n').slice(0, -1);
const itemRows = (md, cols = 80) => listRows(md, cols).map((row) => row.slice(2));

test('an unordered item draws `• ` (Codex PR #47322), not `- `', () => {
  const md = '- List item 1\n- List item 2\n';
  // Item rows: `• List item 1`, `• List item 2`. Row 0 carries the message prefix.
  assert.deepEqual(listRows(md), ['• • List item 1', '  • List item 2']);
  assert.deepEqual(itemRows(md), ['• List item 1', '• List item 2']);
});

test('a nested unordered item is its own marker at depth 2 (`    • `), not cumulative', () => {
  const md = '- List item 1\n  - Nested list item 1\n';
  // widths: depth 1 -> 1, depth 2 -> 5; the outer level contributes nothing (prefix_spans skips
  // every list context but the innermost). Rows: `• • List item 1`, then 2 + 4 spaces + `• `.
  assert.deepEqual(listRows(md), ['• • List item 1', '      • Nested list item 1']);
  assert.deepEqual(itemRows(md), ['• List item 1', '    • Nested list item 1']);
});

test('an unordered sublist inside an ordered item keeps the source spacing; the next sibling is `2. `', () => {
  const md = '1. Outer\n    - Inner A\n    - Inner B\n2. Next\n';
  // Codex draws a blank row before `2. Next` (ListSpacing:AfterMultiline); CTM does not
  // so the four non-blank rows are asserted in order.
  const rows = listRows(md).filter((row) => row !== '');
  assert.deepEqual(rows, ['• 1. Outer', '      • Inner A', '      • Inner B', '  2. Next']);
});

test('an ordered sublist inside an unordered item is `    N. `, and numbering is per list', () => {
  const md = '- Outer\n    1. One\n    2. Two\n- Last\n';
  assert.deepEqual(listRows(md).filter((row) => row !== ''), ['• • Outer', '      1. One', '      2. Two', '  • Last']);
});

test('five levels of mixed lists nest by a fixed 4-column step (nested_five_levels_mixed_lists)', () => {
  const md = '1. First\n   - Second level\n     1. Third level (ordered)\n        - Fourth level (bullet)\n          - Fifth level to test indent consistency\n';
  assert.deepEqual(itemRows(md), [
    '1. First',
    '    • Second level',
    '        1. Third level (ordered)',
    '            • Fourth level (bullet)',
    '                • Fifth level to test indent consistency',
  ]);
});

test('ordered numbering starts at the source number and a `)` marker becomes `.`', () => {
  assert.deepEqual(itemRows('3. First\n4) Second\n'), ['3. First', '4. Second']);
});

test('task checkboxes replace the bullet and keep an ordered prefix (lists_preserve_layout.snap)', () => {
  const md = '- [ ] Unchecked\n- [x] Checked\n- [X] Uppercase\n- Ordinary\n';
  // `[X]` counts as checked (task_lists.rs).
  assert.deepEqual(itemRows(md), ['☐ Unchecked', '☑ Checked', '☑ Uppercase', '• Ordinary']);
});

test('a wrapped ordered task hangs at the display width of its whole marker (5 for `9. ☐ `)', () => {
  const rows = listRows('9. [ ] Numbered task with enough words to wrap\n', 30);
  assert.ok(rows.length > 1, 'the item wrapped');
  assert.match(rows[0], /^• 9\. ☐ Numbered task with/);
  for (const row of rows.slice(1)) assert.match(row.slice(2), /^ {5}\S/, `continuation "${row}" hangs 5`);
});

test('a wrapped unordered depth-1 item hangs 2, an ordered one 3', () => {
  const body = `${'word '.repeat(12).trim()}`;
  const bullet = listRows(`- ${body}\n`, 30);
  const ordered = listRows(`1. ${body}\n`, 30);
  assert.deepEqual(bullet.map((row) => row.slice(2)).slice(0, 3), ['• word word word word word', '  word word word word word', '  word word']);
  assert.deepEqual(ordered.map((row) => row.slice(2)).slice(0, 3), ['1. word word word word word', '   word word word word word', '   word word']);
});

test('depth comes from the container stack, not floor(spaces/2)', () => {
  assert.deepEqual(itemRows('1. a\n   - b\n'), ['1. a', '    • b']); // 3 spaces after `1. ` -> depth 2
  assert.deepEqual(itemRows('- a\n - b\n'), ['• a', '• b']); // 1 space -> two depth-1 siblings
});

test('a wrapped multi-digit ordered task hangs at its whole marker width (6 for `10. ☑ `)', () => {
  const rows = listRows('10. [x] Done with enough words to wrap here\n', 30);
  assert.ok(rows.length > 1, 'the item wrapped');
  assert.match(rows[0], /^• 10\. ☑ Done/);
  for (const row of rows.slice(1)) assert.match(row.slice(2), /^ {6}\S/, `continuation "${row}" hangs 6`);
});

test('a table inside a list item still renders as a table, not as continuation text', () => {
  const rows = listRows('1. Step\n\n   | a | b |\n   | --- | --- |\n   | 1 | 2 |\n');
  assert.ok(!rows.some((row) => row.includes('| --- |')), 'the separator row is table syntax, not content');
  assert.ok(rows.some((row) => /\ba\b/.test(row) && /\bb\b/.test(row)), 'the header row carries both cells');
});

test('a continuation paragraph of a depth-1 item hangs 2 under it', () => {
  assert.deepEqual(itemRows('- a\n\n  more text here\n').filter((row) => row.trim()), ['• a', '  more text here']);
});

// --- local link targets (local_links_tests.rs port) ---
// A local link keeps its label and ALSO shows its target (codex-rs/tui/src/markdown_render/
// local_links.rs): the destination shortened relative to the session cwd when the path lies
// strictly under it, with its `:line[:col]` / `#L..` location kept; `target` alone when the label
// is blank; every other destination keeps `label (url)`. The `#L..` -> `:line[:col]` normalisation
// is codex-rs/utils/string/src/lib.rs:73-104. CTM's rows must equal the rows the Codex screen
// paints or the reader's seam join refuses them.
//
// The table is EVERY case of codex-rs/tui/src/markdown_render/local_links_tests.rs
// (trailing_separator_trimming_preserves_local_roots), the two
// normalize_markdown_hash_location_suffix cases (codex-rs/utils/string/src/lib.rs:155-169), and the
// destination cases pinned by the file_link_* tests of markdown_render_tests.rs.
const localLinks = require('../lib/codex-local-links');
const localLinkFn = Object.assign({}, localLinks._internal, {
  renderLocalLinkTarget: localLinks.renderLocalLinkTarget,
  isLocalPathLikeLink: localLinks.isLocalPathLikeLink,
});
const LOCAL_LINK_CASES = [
  // local_links_tests.rs::trailing_separator_trimming_preserves_local_roots
  { name: 'trailing_separator_trimming_preserves_local_roots', call: 'trimTrailingLocalPathSeparator',
    over: ['/', '//', 'C:/', 'dir/', '//server/share/', 'C:/dir/'],
    expect: ['/', '//', 'C:/', 'dir', '//server/share', 'C:/dir'] },
  // codex-rs/utils/string/src/lib.rs:155-169
  { name: 'normalize_markdown_hash_location_suffix_converts_single_location', call: 'normalizeMarkdownHashLocationSuffix', args: ['#L74C3'], expect: ':74:3' },
  { name: 'normalize_markdown_hash_location_suffix_converts_ranges', call: 'normalizeMarkdownHashLocationSuffix', args: ['#L74C3-L76C9'], expect: ':74:3-76:9' },
  { name: 'normalize_hash_line_only', call: 'normalizeMarkdownHashLocationSuffix', args: ['#L12'], expect: ':12' },
  { name: 'normalize_hash_range_line_only', call: 'normalizeMarkdownHashLocationSuffix', args: ['#L12-L14'], expect: ':12-14' },
  { name: 'normalize_hash_without_marker_is_not_a_suffix', call: 'normalizeMarkdownHashLocationSuffix', args: ['L12'], expect: null },
  { name: 'normalize_hash_not_a_location_is_not_a_suffix', call: 'normalizeMarkdownHashLocationSuffix', args: ['#nope'], expect: null },
  // is_local_path_like_link (local_links.rs:29-41)
  { name: 'is_local_path_like: absolute', call: 'isLocalPathLikeLink', args: ['/a'], expect: true },
  { name: 'is_local_path_like: home', call: 'isLocalPathLikeLink', args: ['~/a'], expect: true },
  { name: 'is_local_path_like: here', call: 'isLocalPathLikeLink', args: ['./a'], expect: true },
  { name: 'is_local_path_like: parent', call: 'isLocalPathLikeLink', args: ['../a'], expect: true },
  { name: 'is_local_path_like: unc', call: 'isLocalPathLikeLink', args: ['\\\\srv\\share'], expect: true },
  { name: 'is_local_path_like: drive', call: 'isLocalPathLikeLink', args: ['C:/a'], expect: true },
  { name: 'is_local_path_like: drive backslash', call: 'isLocalPathLikeLink', args: ['C:\\a'], expect: true },
  { name: 'is_local_path_like: file url', call: 'isLocalPathLikeLink', args: ['file:///a'], expect: true },
  { name: 'is_local_path_like: web url', call: 'isLocalPathLikeLink', args: ['https://a'], expect: false },
  { name: 'is_local_path_like: relative', call: 'isLocalPathLikeLink', args: ['a/b'], expect: false },
  { name: 'is_local_path_like: bare drive', call: 'isLocalPathLikeLink', args: ['C:'], expect: false },
  { name: 'is_local_path_like: one-slash file scheme', call: 'isLocalPathLikeLink', args: ['file:/a'], expect: false },
  // render_local_link_target (local_links.rs:47-54, display at :191-205); `cwd` is the session cwd.
  { name: 'under cwd keeps the location suffix', call: 'renderLocalLinkTarget', args: ['/Users/example-x/w/tests/bin/test-input-digest.js:326', '/Users/example-x/w/tests'], expect: 'bin/test-input-digest.js:326' },
  { name: 'file_link_appends_line_number_when_label_lacks_it', call: 'renderLocalLinkTarget', args: ['/Users/example/code/codex/codex-rs/tui/src/markdown_render.rs:74', '/Users/example/code/codex'], expect: 'codex-rs/tui/src/markdown_render.rs:74' },
  { name: 'file_link_keeps_absolute_paths_outside_cwd', call: 'renderLocalLinkTarget', args: ['/Users/example/code/codex/README.md:74', '/Users/example/code/codex/codex-rs/tui'], expect: '/Users/example/code/codex/README.md:74' },
  { name: 'a sibling prefix is not a prefix', call: 'renderLocalLinkTarget', args: ['/repos/x.md', '/repo'], expect: '/repos/x.md' },
  { name: 'the path equal to cwd stays whole', call: 'renderLocalLinkTarget', args: ['/repo', '/repo'], expect: '/repo' },
  { name: 'a root cwd strips only the leading separator', call: 'renderLocalLinkTarget', args: ['/tmp/x.md', '/'], expect: 'tmp/x.md' },
  { name: 'file url with no cwd stays absolute', call: 'renderLocalLinkTarget', args: ['file:///tmp/design.html', undefined], expect: '/tmp/design.html' },
  { name: 'file_link_uses_target_path_for_hash_range', call: 'renderLocalLinkTarget', args: ['file:///Users/example/code/codex/codex-rs/tui/src/markdown_render.rs#L74C3-L76C9', '/Users/example/code/codex'], expect: 'codex-rs/tui/src/markdown_render.rs:74:3-76:9' },
  { name: 'file_link_appends_hash_anchor_when_label_lacks_it', call: 'renderLocalLinkTarget', args: ['file:///Users/example/code/codex/codex-rs/tui/src/markdown_render.rs#L74C3', '/Users/example/code/codex'], expect: 'codex-rs/tui/src/markdown_render.rs:74:3' },
  { name: 'file_link_appends_range_when_label_lacks_it', call: 'renderLocalLinkTarget', args: ['/Users/example/code/codex/codex-rs/tui/src/markdown_render.rs:74:3-76:9', '/Users/example/code/codex'], expect: 'codex-rs/tui/src/markdown_render.rs:74:3-76:9' },
  { name: 'file_link_preserves_labels_with_invalid_percent_encoding', call: 'renderLocalLinkTarget', args: ['/tmp/', '/repo'], expect: '/tmp/' },
  { name: 'a directory outside cwd keeps its trailing separator', call: 'renderLocalLinkTarget', args: ['/outside/dir/', '/repo'], expect: '/outside/dir/' },
  { name: 'a hash fragment is used before the trailing colon form', call: 'renderLocalLinkTarget', args: ['/repo/x.md:10#L12', '/repo'], expect: 'x.md:10:12' },
  { name: 'a non-location fragment stays in the path text', call: 'renderLocalLinkTarget', args: ['/repo/x.md#anchor', '/repo'], expect: 'x.md#anchor' },
  { name: 'an unparseable file url has no target', call: 'renderLocalLinkTarget', args: ['file://[', undefined], expect: null },
  { name: 'file_link_decodes_percent_encoded_bare_path_destination', call: 'renderLocalLinkTarget', args: ['/repo/Example%20Folder/R%C3%A9sum%C3%A9/report.md', '/repo'], expect: 'Example Folder/Résumé/report.md' },
  { name: 'percent decoding happens exactly once', call: 'renderLocalLinkTarget', args: ['/repo/percent%2520.rs', '/repo'], expect: 'percent%20.rs' },
  { name: 'an invalid percent escape stays literal', call: 'renderLocalLinkTarget', args: ['/repo/a%2zb.md', '/repo'], expect: 'a%2zb.md' },
  { name: 'file_link_preserves_tilde_destinations', call: 'renderLocalLinkTarget', args: ['~/notes', '/home/example-alice/project'], expect: '~/notes' },
  { name: 'a relative destination stays relative', call: 'renderLocalLinkTarget', args: ['../analysis.md', '/tmp/codex-link-repro'], expect: '../analysis.md' },
  { name: 'file_link_preserves_directory_labels_and_destinations', call: 'renderLocalLinkTarget', args: ['./dir/', '/repo'], expect: './dir/' },
  { name: 'a trailing separator is trimmed under cwd', call: 'renderLocalLinkTarget', args: ['/repo/dir/', '/repo'], expect: 'dir' },
  { name: 'a windows drive destination shortens under a windows cwd', call: 'renderLocalLinkTarget', args: ['C:/Repo/Src/Lib.rs', 'C:/Repo'], expect: 'Src/Lib.rs' },
  { name: 'file_links_preserve_foreign_windows_paths', call: 'renderLocalLinkTarget', args: ['file:///C:/repo/Garden%20Notes.txt#L4C2', 'C:/repo'], expect: 'Garden Notes.txt:4:2' },
  { name: 'file_links_preserve_foreign_windows_unc_paths', call: 'renderLocalLinkTarget', args: ['file://server/share/Garden%20Notes.txt#L4C2', '//server/share'], expect: 'Garden Notes.txt:4:2' },
  { name: 'a file url is parsed independently of the host separators', call: 'renderLocalLinkTarget', args: ['file:///repo/src/lib.rs', '/repo'], expect: 'src/lib.rs' },
];

test('the Codex local-link case table (local_links_tests.rs, hash-suffix and file_link_* cases)', () => {
  assert.ok(LOCAL_LINK_CASES.length >= 40, 'the table is the ported case population');
  for (const entry of LOCAL_LINK_CASES) {
    const fn = localLinkFn[entry.call];
    assert.equal(typeof fn, 'function', `${entry.call} is exported`);
    const actual = entry.over ? entry.over.map((value) => fn(value)) : fn(...entry.args);
    assert.deepEqual(actual, entry.expect, `${entry.call} ${entry.name}`);
  }
});

// --- local file links at Codex parity ---
// The rendered row, not the module output. These are the rows the Codex TUI draws for the
// same message at the same cwd (markdown_render.rs push_link/pop_link,:2163-2260).
const codexRows = (md, opts) => stripAnsi(renderCodexHistoryAnsi([txt('assistant', md)], opts).ansi).split('\r\n').slice(0, -1);

test('a local markdown link draws `label (cwd-relative target)`, or the target alone when the label is blank', () => {
  const message = (md) => codexRows(md, { cols: 120, cwd: '/Users/example-x/w/tests' });
  assert.deepEqual(message('See [test-input-digest.js](/Users/example-x/w/tests/bin/test-input-digest.js:326) now.'),
    ['• See test-input-digest.js (bin/test-input-digest.js:326) now.']);
  assert.ok(stripAnsi(renderCodexHistoryAnsi([txt('assistant', 'See [test-input-digest.js](/Users/example-x/w/tests/bin/test-input-digest.js:326) now.')], { cols: 120, cwd: '/Users/example-x/w/tests' }).ansi)
    .includes('See test-input-digest.js (bin/test-input-digest.js:326) now.'), 'the row carries the Codex target');
  // A cwd the path is not under leaves the destination absolute.
  assert.deepEqual(message('See [test-input-digest.js](/Users/example-x/w/tests/bin/test-input-digest.js:326) now.').length, 1);
  assert.deepEqual(codexRows('See [test-input-digest.js](/Users/example-x/w/tests/bin/test-input-digest.js:326) now.', { cols: 120, cwd: '/Users/example-x/other' }),
    ['• See test-input-digest.js (/Users/example-x/w/tests/bin/test-input-digest.js:326) now.']);
  // A web destination is untouched.
  assert.deepEqual(message('[docs](https://example.com/a)'), ['• docs (https://example.com/a)']);
  // A blank label draws the target alone, with the `#L..` fragment normalised to `:line`.
  assert.deepEqual(message('[](/Users/example-x/w/tests/a.js#L12)'), ['• a.js:12']);
  // A whitespace-only label counts as blank.
  assert.deepEqual(message('[   ](/Users/example-x/w/tests/a.js#L12)'), ['• a.js:12']);
});

test('a local link inside a heading, a quote and a table cell draws the same target', () => {
  const opts = { cols: 120, cwd: '/Users/example-x/w/tests' };
  assert.deepEqual(codexRows('# [a.js](/Users/example-x/w/tests/a.js:3)', opts), ['• a.js (a.js:3)']);
  assert.deepEqual(codexRows('> [a.js](/Users/example-x/w/tests/a.js:3)', opts), ['• | a.js (a.js:3)']);
  const table = codexRows('| File |\n| --- |\n| [a.js](/Users/example-x/w/tests/a.js:3) |', opts);
  assert.ok(table.some((row) => row.includes('a.js (a.js:3)')), `the cell carries the target: ${JSON.stringify(table)}`);
  assert.ok(!table.some((row) => row.includes('/Users/example-x/w/tests/a.js')), 'no cell paints the absolute destination');
});

test('an image with a local path draws its url through the same rule', () => {
  const opts = { cols: 120, cwd: '/Users/example-x/w/tests' };
  assert.deepEqual(codexRows('![shot](/Users/example-x/w/tests/docs/shot.png)', opts), ['• shot (docs/shot.png)']);
  assert.deepEqual(codexRows('![shot](https://example.com/s.png)', opts), ['• shot (https://example.com/s.png)']);
});

test('markdown_render_tests.rs local_file_link list cases keep the cwd-relative target inline', () => {
  // The three markdown_render_tests.rs tests whose names carry `local_file_link`. The renderer owns the
  // TARGET on each; the wrap column and the soft-break join of the prose that follows are CTM's
  // list/prose layout, so only the target-bearing rows are pinned here.
  const opts = { cols: 72, cwd: '/Users/example/code/codex' };
  const rows = (md) => codexRows(md, opts).map((row) => row.slice(2));
  assert.deepEqual(rows('- [binary](/Users/example/code/codex/codex-rs/README.md:93): core is the agent/business logic, tui is the terminal UI, exec is the headless automation surface, and cli is the top-level multitool binary.')
    .filter((row) => row.includes('(codex-rs/README.md:93)')), ['• binary (codex-rs/README.md:93): core is the agent/business logic,']);
  assert.deepEqual(rows('- [binary](/Users/example/code/codex/codex-rs/README.md:93)\n  : core is the agent/business logic.')
    .filter((row) => row.includes('(codex-rs/README.md:93)')), ['• binary (codex-rs/README.md:93)']);
  const consecutive = rows('- [binary](/Users/example/code/codex/codex-rs/README.md:93)\n  : cli is the top-level multitool binary.\n- [expectations](/Users/example/code/codex/codex-rs/core/README.md:1)\n  : codex-core owns the real runtime behavior.');
  assert.deepEqual(consecutive.filter((row) => /\((?:codex-rs\/README\.md:93|codex-rs\/core\/README\.md:1)\)/.test(row)),
    ['• binary (codex-rs/README.md:93)', '• expectations (codex-rs/core/README.md:1)']);
});

test('the rollout session_meta cwd reaches the renderer through the legacy raw lane', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { getRawCodexHistoryWindow } = require('../lib/raw-codex-history-window');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rollout-cwd-'));
  try {
    const file = path.join(dir, 'rollout.jsonl');
    // First record: session_meta with a cwd and NO history_mode -> the LEGACY lane (raw-history-block.js).
    fs.writeFileSync(file, [
      { type: 'session_meta', payload: { id: 'rollout-cwd-fixture', cwd: '/Users/example-x/w/tests' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'See [test-input-digest.js](/Users/example-x/w/tests/bin/test-input-digest.js:326) now.' }] } },
    ].map((record) => `${JSON.stringify(record)}\n`).join(''));
    const page = getRawCodexHistoryWindow([{ jsonl_path: file, provider: 'codex' }], {
      sessionId: 'rollout-cwd-fixture', provider: 'codex', cursorSecret: 'r'.repeat(40),
      cols: 120, maxRows: 200, maxBytes: 64 * 1024, direction: 'older',
    });
    assert.equal(page.ok, true);
    const flat = stripAnsi(page.items.map((item) => item.content).join('\n'));
    assert.match(flat, /See test-input-digest\.js \(bin\/test-input-digest\.js:326\) now\./);
    assert.ok(!flat.includes('/Users/example-x/w/tests/bin/test-input-digest.js'), 'the legacy lane does not paint the absolute destination');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The reader's own rows for the two Codex event cells are EVIDENCE (`text`) and carry the
// TUI-parity text, so the content-authority join can prove a live screen that shows them (row-join-anchor.test.js
// holds the pure rule; this is the reader end of it). The classification is NARROW -- an owned tool cell and a
// reasoning cell keep the kinds they had, so a `system` row is never promoted wholesale.
test('reader rows for a ContextCompaction item, a task_complete and a tool call: the two event cells are evidence text, the tool cell stays non-evidence', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const RowJoin = require('../public/js/row-join');
  const { getRawCodexHistoryWindow } = require('../lib/raw-codex-history-window');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-compact-loop-'));
  try {
    const file = path.join(dir, 'rollout.jsonl');
    // The two records are the rollout file's own shape:
    // ContextCompaction carries its span beside `item`, task_complete its own duration and completion stamp.
    const records = [
      { type: 'session_meta', payload: { id: 'compact-loop', cwd: '/w', history_mode: 'paginated' } },
      { type: 'event_msg', timestamp: '2026-12-01T03:53:44.322Z', payload: { type: 'item_completed', turn_id: 't1',
        item: { type: 'ContextCompaction', id: 'cc1' }, started_at_ms: 1_796_097_215_998, completed_at_ms: 1_796_097_224_322 } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'done',
        started_at: 1_796_097_215, completed_at: 1_796_097_225, duration_ms: 8_324, time_to_first_token_ms: 5 } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1',
        item: { type: 'CommandExecution', id: 'x1', command: ['bash', '-lc', 'echo hi'], exit_code: 0, aggregated_output: 'hi\n' } } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'Reasoning', id: 'r1', summary_text: 'thinking' } } },
    ];
    fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    const page = getRawCodexHistoryWindow([{ jsonl_path: file, provider: 'codex' }], {
      sessionId: 'compact-loop', provider: 'codex', cursorSecret: 'c'.repeat(40),
      cols: 80, maxRows: 200, maxBytes: 64 * 1024, direction: 'older', tzOffsetMinutes: -480,
    });
    assert.equal(page.ok, true);
    const rows = page.items.map((item) => stripAnsi(item.content));
    const kinds = page.items.map((item) => item.kind);
    // 8 324 ms -> `· 8s`; the separator's own 8 324 ms -> `Worked for 8s`, and 03:53:44.322Z at -480 -> 7:53 PM.
    assert.deepEqual(rows, ['• Context compacted · 8s', '', '  Worked for 8s • 7:53 PM', '', '• Ran echo hi', '  └ hi', '']);
    assert.deepEqual(kinds, ['text', 'blank', 'text', 'blank', 'tool', 'tool', 'blank'], 'the two event cells are evidence; the exec cell and its output stay transparent');
    assert.equal(page.items.some((item) => stripAnsi(item.content).includes('thinking')), false, 'a reasoning cell draws no row');
    // The join over the reader's OWN rows: a live screen holding just the two event rows proves by words.
    const event = [rows[0], rows[1], rows[2], rows[3]];
    const proven = RowJoin.findJoin({ transcriptRows: event, transcriptKinds: ['text', 'blank', 'text', 'blank'], painted: { from: 0, rows: [] }, liveRows: event });
    assert.equal(proven.kind, 'proven');
    assert.equal(proven.by, 'words');
    assert.equal(proven.verified, true);
    // Counterfactual, the pre-fix reading: the same rows as the reader classified them before (`tool`) refuse.
    const refused = RowJoin.findJoin({ transcriptRows: event, transcriptKinds: ['tool', 'blank', 'tool', 'blank'], painted: { from: 0, rows: [] }, liveRows: event });
    assert.equal(refused.kind, 'none');
    assert.equal(refused.reason, 'noknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- a wrapped CTM notice draws its notice body, never the raw marker -----------------
//
// A CTM notice typed into a CODEX
// lead's PTY is wrapped WHOLE as `<codex_internal_context source="ctm_program">\n…\n
// </codex_internal_context>` (packages/shared/conversation-provenance.js#wrapCodexContextFragment, which
// lib/program/events-render.js re-exports) and Codex stores the wrapper verbatim as a role=user row.
// `sessionMessageRow` takes the row's FIRST non-empty line as its body, so before this change the
// wrapped row drew the raw open marker. The renderer now reads the ONE shared unwrap
// (packages/shared/conversation-provenance.js#codexNoticeBody — the store classifier's own predicate, never a
// copy), so a wrapped notice renders BYTE-IDENTICAL to its unwrapped control at every width.
const { wrapCodexContextFragment } = require('@memda/shared/conversation-provenance');

const NOTICE_TEXT = '[program example-app] 1 update - lane 3 needs a ruling';
const WRAPPED_NOTICE = wrapCodexContextFragment(NOTICE_TEXT);
const renderRow = (text, cols) => renderCodexHistoryAnsi([txt('user', text)], { cols, cliVersion: '0.132.0' });

test('the producer really wraps (the control is not accidentally the same string)', () => {
  assert.notEqual(WRAPPED_NOTICE, NOTICE_TEXT);
  assert.ok(WRAPPED_NOTICE.startsWith('<codex_internal_context source="ctm_program">\n'));
  assert.ok(WRAPPED_NOTICE.endsWith('\n</codex_internal_context>'));
});

test('a wrapped CTM notice renders byte-identically to its unwrapped control', () => {
  for (const cols of [100, 60, 41, 24]) {
    assert.equal(renderRow(WRAPPED_NOTICE, cols).ansi, renderRow(NOTICE_TEXT, cols).ansi,
      `cols=${cols}: byte-identical to the unwrapped control`);
  }
  // The failure this pins: the row body was the wrapper's first line (`<codex_internal_context …`).
  const out = renderRow(WRAPPED_NOTICE, 100);
  assert.equal(out.lineCount, 1, 'the whole fragment is one row');
  assert.equal(stripAnsi(out.ansi).replace(/\r\n$/, ''),
    '· session message from program example-app: ' + NOTICE_TEXT);
  assert.ok(!stripAnsi(out.ansi).includes('<codex_internal_context'), 'the raw open marker is never drawn');
  assert.ok(!stripAnsi(out.ansi).includes('>'), 'no trace of the fragment syntax at all');
});

test('a wrapped [CTM] notice and a wrapped session-ask draw their bodies too', () => {
  const cases = [
    ['[CTM] Delegated worker "abc" stopped: build failed', 'ctm'],
    ['[session asks] 2 messages\n\n── 1/2 · ask from "abcdef01" ──', 'abcdef01'],
  ];
  for (const [text, sender] of cases) {
    const out = renderRow(wrapCodexContextFragment(text), 100);
    const control = renderRow(text, 100);
    assert.equal(out.ansi, control.ansi, `wrapped === unwrapped for ${JSON.stringify(text.slice(0, 18))}`);
    assert.ok(stripAnsi(out.ansi).startsWith(`· session message from ${sender}: `), sender);
    assert.equal(out.lineCount, 1);
  }
});

test('leading whitespace is trimmed first — the classifier reads it, so the row draws it', () => {
  // The classifier's unwrap runs on the LEADING-TRIMMED text (message-origin#_soleBodyOrText), so a
  // row that reaches `session` must not fall back to drawing its raw marker: the row body is the
  // notice, exactly as the same row written without the indent draws it.
  assert.equal(renderRow(`  ${WRAPPED_NOTICE}`, 100).ansi, renderRow(`  ${NOTICE_TEXT}`, 100).ansi,
    'an indented wrapped notice renders as its indented unwrapped control');
  assert.ok(!stripAnsi(renderRow(`  ${WRAPPED_NOTICE}`, 100).ansi).includes('<codex_internal_context'));
});

test('only the exact source ctm_program is unwrapped — every other fragment is unchanged', () => {
  // source=user_goal is a different runtime-owned fragment: it is NOT CTM's text and stays exactly
  // as today (messageOrigin rates it the owner's row, so the `› ` band draws the raw text).
  const userGoal = `<codex_internal_context source="user_goal">\n${NOTICE_TEXT}\n</codex_internal_context>`;
  const userGoalRows = stripAnsi(renderRow(userGoal, 100).ansi).split('\r\n').filter((l) => l !== '');
  assert.equal(userGoalRows[0], '› <codex_internal_context source="user_goal">',
    'a non-CTM fragment is still the owner prompt band (multi-line owner prompt keeps its own layout)');
  assert.ok(userGoalRows.some((l) => l.includes(NOTICE_TEXT)), 'the body is drawn as written, not unwrapped');
  assert.ok(!userGoalRows.some((l) => l.includes('session message')), 'never a session row');
  // Owner words around the fragment and a bare open marker are unchanged too: neither is the exact
  // whole fragment, so the row keeps today's reading (the `› ` band with the raw text).
  const cases = [
    `${WRAPPED_NOTICE}\nthanks`,
    `hi ${WRAPPED_NOTICE}`,
    `<codex_internal_context source="ctm_program">\n${NOTICE_TEXT}`,
  ];
  for (const text of cases) {
    assert.ok(stripAnsi(renderRow(text, 100).ansi).startsWith('› '),
      `still the owner's row for ${JSON.stringify(text.slice(-24))}`);
  }
  // A bare close marker is the notice with a trailing tag line: it classified `session` BEFORE this
  // change (the notice body itself matches a delivery header) and still draws that same row — the
  // unwrap correctly declines, because the text does not start at the open marker.
  assert.equal(renderRow(`${NOTICE_TEXT}\n</codex_internal_context>`, 100).ansi, renderRow(NOTICE_TEXT, 100).ansi,
    'the bare-close row is the notice row, unchanged');
});
