// Renderer pins for the Claude transcript renderer (lib/claude-transcript-terminal-renderer.js):
// the platform-dependent assistant bullet, the legacy `messages` adapter, and the file-window
// helpers. These are pure in-process checks over literal record shapes -- no recorded screen
// capture, transcript file or fixture directory is read.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
// --- platform assistant bullet glyph ---
// Claude Code paints its assistant-text bullet and its uncollapsed tool-call bullet as U+23FA "⏺" on
// macOS and U+25CF "●" on every other platform (Claude Code 2.1.317: `P()==="macos"?"⏺":"●"`). The
// renderers take the platform explicitly; absent / non-string -> the macOS glyph, i.e. today's output.
//
// The records below mirror the raw-JSONL shapes the renderer's own tests use
// (tests/claude-history-terminal-renderer.test.js's user()/assistantText()/toolUse()): a plain user
// prompt, an assistant text message, and an uncollapsed tool_use (Write is not in
// ALWAYS_COLLAPSE_TOOLS and one call is below toolCollapseAfter).

const os = require('node:os');
const {
  parseClaudeTranscript, renderClaudeTranscriptAnsi, renderClaudeHistoryMessages, assistantBulletFor,
} = require('../lib/claude-transcript-terminal-renderer');
const FileWindow = require('../lib/claude-transcript-file-window');

const SGR_RE = /\x1b\[[0-9;]*m/g;

function rawRecords() {
  return [
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-09-24T00:00:01Z',
      message: { role: 'user', content: 'please wire the relay' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-09-24T00:00:02Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'The relay is wired up now.' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-09-24T00:00:03Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'edit-c1', name: 'Write', input: { file_path: '/tmp/edit-foo.md', content: 'x' } }] } },
  ];
}

// The legacy `messages` shape renderClaudeHistoryMessages adapts (parser messages -> rows): an
// assistant text message and an uncollapsed tool_call message. No test file held one to copy, so
// this is the adapter's own shape read from _renderLegacyMessage (lib/.../renderer.js:1057/1063).
function historyMessages() {
  return [
    { role: 'assistant', text: 'The relay is wired up now.' },
    { role: 'assistant', metadata: { kind: 'tool_call', tool: 'Write', label: 'Write(/tmp/edit-foo.md)' } },
  ];
}

test('assistantBulletFor is "⏺" for darwin/absent/non-string and "●" for every other platform', () => {
  assert.equal(assistantBulletFor('darwin'), '⏺');
  assert.equal(assistantBulletFor('linux'), '●');
  assert.equal(assistantBulletFor('win32'), '●');
  assert.equal(assistantBulletFor(undefined), '⏺');
  assert.equal(assistantBulletFor(null), '⏺');
  assert.equal(assistantBulletFor(42), '⏺');
});

test('the transcript renderer draws the platform bullet on the assistant row and the uncollapsed tool-call row', () => {
  const turns = parseClaudeTranscript(rawRecords());
  const linux = renderClaudeTranscriptAnsi(turns, { cols: 100, platform: 'linux' });
  const linuxRows = linux.rows.map((r) => r.replace(SGR_RE, ''));
  const assistantRow = linuxRows.find((r) => r.includes('The relay is wired up now.'));
  const toolCallRow = linuxRows.find((r) => r.includes('Write(/tmp/edit-foo.md)'));
  assert.ok(assistantRow, 'the assistant text row rendered');
  assert.ok(toolCallRow, 'the uncollapsed tool-call row rendered');
  assert.ok(assistantRow.startsWith('● '), `assistant row starts with "● " (got ${JSON.stringify(assistantRow)})`);
  assert.ok(toolCallRow.startsWith('● '), `tool-call row starts with "● " (got ${JSON.stringify(toolCallRow)})`);

  const def = renderClaudeTranscriptAnsi(turns, { cols: 100 });
  const defRows = def.rows.map((r) => r.replace(SGR_RE, ''));
  assert.ok(defRows.find((r) => r.includes('The relay is wired up now.')).startsWith('⏺ '), 'no platform -> assistant row starts with "⏺ "');
  assert.ok(defRows.find((r) => r.includes('Write(/tmp/edit-foo.md)')).startsWith('⏺ '), 'no platform -> tool-call row starts with "⏺ "');

  const darwin = renderClaudeTranscriptAnsi(turns, { cols: 100, platform: 'darwin' });
  assert.deepStrictEqual(def.rows, darwin.rows, 'no platform is byte-for-byte the darwin render');
});

test('renderClaudeHistoryMessages draws the same platform bullet on its assistant and tool-call rows', () => {
  const msgs = historyMessages();
  const linuxRows = renderClaudeHistoryMessages(msgs, { cols: 100, platform: 'linux' }).ansi.split('\r\n').map((r) => r.replace(SGR_RE, ''));
  assert.ok(linuxRows.find((r) => r.includes('The relay is wired up now.')).startsWith('● '), 'history assistant row starts with "● "');
  assert.ok(linuxRows.find((r) => r.includes('Write')).startsWith('● '), 'history tool-call row starts with "● "');

  const defRows = renderClaudeHistoryMessages(msgs, { cols: 100 }).ansi.split('\r\n').map((r) => r.replace(SGR_RE, ''));
  assert.ok(defRows.find((r) => r.includes('The relay is wired up now.')).startsWith('⏺ '), 'no platform -> history assistant row starts with "⏺ "');
  assert.ok(defRows.find((r) => r.includes('Write')).startsWith('⏺ '), 'no platform -> history tool-call row starts with "⏺ "');

  const darwin = renderClaudeHistoryMessages(msgs, { cols: 100, platform: 'darwin' });
  assert.deepStrictEqual(renderClaudeHistoryMessages(msgs, { cols: 100 }), darwin, 'no platform is byte-for-byte the darwin render');
});

test('the history file window renders the assistant bullet of THIS host (process.platform)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bullet-'));
  try {
    const file = path.join(dir, 'sess-1.jsonl');
    fs.writeFileSync(file, `${rawRecords().map((r) => JSON.stringify({ ...r, sessionId: 'sess-1' })).join('\n')}\n`);
    const res = FileWindow.getClaudeTranscriptFileWindow(
      [{ provider: 'claude', jsonl_path: file, mtime_ms: 1 }],
      { sessionId: 'sess-1', cursorSecret: 'secret-'.repeat(8), cols: 100, maxRows: 500, tzOffsetMinutes: 0, direction: 'older' },
    );
    const rows = res.rows.map((r) => r.replace(SGR_RE, ''));
    const assistantRow = rows.find((r) => r.includes('The relay is wired up now.'));
    assert.ok(assistantRow, `the file window rendered the assistant row (rows: ${JSON.stringify(rows)})`);
    assert.ok(assistantRow.startsWith(`${assistantBulletFor(process.platform)} `),
      `assistant row starts with the host bullet (got ${JSON.stringify(assistantRow)})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- bashEditDiff uncollapsing ---
// Since Claude Code 2.1.269 an interactive session stores `toolUseResult.bashEditDiff` on a Bash
// tool_result whose command changed files, and Claude's TUI pops that call OUT of its collapsed
// "Ran N shell commands" group and draws it in full: `● Bash(…)` header, the output preview, one
// `  ⎿  Updated <path> (+a -r)` row per file, and a numbered diff. The re-draw used to collapse
// every Bash call to one row, so those rows existed nowhere the reader could show them.

const SAMPLE_HEX = '0123456789abcdef0123456789abcdef01234567';
const SAMPLE_COMMAND = 'node tools/example-task.js --check --target example-target';

// A fully synthetic record list (invented ids, paths and outputs), in the raw-JSONL shape
// parseClaudeTranscript reads: a uuid/parentUuid chain, the Bash tool_use, its tool_result record
// carrying toolUseResult (stdout + bashEditDiff + the record's cwd), then the closing text.
function sampleRecords() {
  return [
    { type: 'assistant', uuid: 'inc-a1', parentUuid: null, timestamp: '2026-11-04T05:30:00Z', cwd: '/home/u/ws/x',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reporting the example result:' }] } },
    { type: 'assistant', uuid: 'inc-a2', parentUuid: 'inc-a1', timestamp: '2026-11-04T05:30:01Z', cwd: '/home/u/ws/x',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'inc-t1', name: 'Bash', input: { command: SAMPLE_COMMAND } }] } },
    { type: 'user', uuid: 'inc-u1', parentUuid: 'inc-a2', timestamp: '2026-11-04T05:30:02Z', cwd: '/home/u/ws/x',
      toolUseResult: {
        stdout: `${SAMPLE_HEX}\texample-target\nchecked the sample target 0123abc\nok`,
        stderr: '',
        bashEditDiff: {
          files: [{
            filePath: '/home/u/ws/x/.scratch/report.md',
            hunks: [{
              oldStart: 171,
              oldLines: 3,
              newStart: 171,
              newLines: 9,
              lines: [
                ' Started the example task.',
                ' The example task finished with no errors.',
                ' (two sample files and one index).',
                '+',
                '+## EXAMPLE TASK SUMMARY',
                '+The example task wrote three sample files.',
                '+No missing entries were found in the sample set.',
                '+Next: review the sample output, then archive it.',
                '+Waiting on: the example review.',
              ],
            }],
          }],
          moreFiles: 0,
          changedFiles: ['/home/u/ws/x/.scratch/report.md'],
        },
      },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'inc-t1', content: 'ok' }] } },
    { type: 'assistant', uuid: 'inc-a3', parentUuid: 'inc-u1', timestamp: '2026-11-04T05:30:03Z', cwd: '/home/u/ws/x',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reported.' }] } },
  ];
}

test('the sample Bash call re-draws its header, output and diff, never "Ran 1 shell command"', () => {
  const turns = parseClaudeTranscript(sampleRecords());
  const rows = renderClaudeTranscriptAnsi(turns, { cols: 187, platform: 'linux', home: '/home/u' })
    .rows.map((r) => r.replace(SGR_RE, ''));
  const start = rows.findIndex((r) => r.startsWith('● Bash('));
  assert.ok(start !== -1, `no ● Bash( header row\n${rows.map((r) => JSON.stringify(r)).join('\n')}`);
  assert.deepStrictEqual(rows.slice(start, start + 14), [
    `● Bash(${SAMPLE_COMMAND})`,
    `  ⎿  ${SAMPLE_HEX}        example-target`,
    '     checked the sample target 0123abc',
    '     ok',
    '  ⎿  Updated .scratch/report.md (+6 -0)',
    '      171  Started the example task.',
    '      172  The example task finished with no errors.',
    '      173  (two sample files and one index).',
    '      174 +',
    '      175 +## EXAMPLE TASK SUMMARY',
    '      176 +The example task wrote three sample files.',
    '      177 +No missing entries were found in the sample set.',
    '      178 +Next: review the sample output, then archive it.',
    '      179 +Waiting on: the example review.',
  ]);
  assert.ok(!rows.includes('  Ran 1 shell command'), 'the diff call must not stay collapsed');
});

const bashEdit = require('../lib/claude-bash-edit-diff');

// One Bash call: its assistant tool_use record plus the user tool_result record carrying
// `toolUseResult` (the raw-JSONL shape parseClaudeTranscript reads).
function bashCall(id, command, toolUseResult) {
  return [
    { type: 'assistant', uuid: `${id}-call`, timestamp: '2026-11-04T05:31:00Z', cwd: '/home/u/ws/x',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `${id}-t`, name: 'Bash', input: { command } }] } },
    { type: 'user', uuid: `${id}-res`, timestamp: '2026-11-04T05:31:01Z', cwd: '/home/u/ws/x',
      toolUseResult,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${id}-t`, content: 'ok' }] } },
  ];
}

// One parentUuid chain over a flat record list (parseClaudeTranscript orders by it).
function chainRecords(records) {
  let prev = null;
  return records.map((r) => { const next = { ...r, parentUuid: prev }; prev = r.uuid; return next; });
}

function renderRows(records, opts = {}) {
  return renderClaudeTranscriptAnsi(parseClaudeTranscript(chainRecords(records)), { cols: 120, platform: 'linux', home: '/home/u', ...opts })
    .rows.map((r) => r.replace(SGR_RE, ''));
}

function fileDiff(lines, over = {}) {
  return {
    files: [{
      filePath: '/home/u/ws/x/notes.md',
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines, ...over }],
    }],
    moreFiles: 0,
  };
}

test('a diff call pops out of its run; the calls around it still collapse', () => {
  const rows = renderRows([
    ...bashCall('b-a', 'echo a', { stdout: 'a\n', stderr: '' }),
    ...bashCall('b-b', 'node gen.js', { stdout: 'gen\n', stderr: '', bashEditDiff: fileDiff([' ctx', '+added']) }),
    ...bashCall('b-c', 'echo c', { stdout: 'c\n', stderr: '' }),
  ]);
  assert.equal(rows.filter((r) => r === '  Ran 1 shell command').length, 2,
    `two collapsed runs around the diff block (rows: ${JSON.stringify(rows)})`);
  const head = rows.findIndex((r) => r.startsWith('● Bash('));
  assert.ok(head > 0 && head < rows.lastIndexOf('  Ran 1 shell command'), 'the diff block sits between the two runs');
  assert.deepStrictEqual(rows.slice(head, head + 5), [
    '● Bash(node gen.js)',
    '  ⎿  gen',
    '  ⎿  Updated notes.md (+1 -0)',
    '      1  ctx',
    '      2 +added',
  ]);
});

test('a parallel run whose FIRST call carries a diff stays collapsed', () => {
  const records = [
    { type: 'assistant', uuid: 'p-call', timestamp: '2026-11-04T05:32:00Z', cwd: '/home/u/ws/x',
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'p-t1', name: 'Bash', input: { command: 'make a' } },
        { type: 'tool_use', id: 'p-t2', name: 'Bash', input: { command: 'make b' } },
      ] } },
    { type: 'user', uuid: 'p-res1', timestamp: '2026-11-04T05:32:01Z', cwd: '/home/u/ws/x',
      toolUseResult: { stdout: '', stderr: '', bashEditDiff: fileDiff(['+x']) },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p-t1', content: '' }] } },
    { type: 'user', uuid: 'p-res2', timestamp: '2026-11-04T05:32:02Z', cwd: '/home/u/ws/x',
      toolUseResult: { stdout: '', stderr: '' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p-t2', content: '' }] } },
  ];
  const rows = renderRows(records);
  assert.ok(rows.includes('  Ran 2 shell commands'), `still one collapsed run (rows: ${JSON.stringify(rows)})`);
  assert.ok(!rows.some((r) => r.startsWith('● Bash(')), 'a non-last call is never popped out');
});

test('a diff result for an already-flushed run draws nothing new -- the run stays collapsed', () => {
  // The tool_use's run is flushed by the assistant text BEFORE its result arrives, so the result
  // belongs to no current group. Claude's grouper pops a call only when the result is in the CURRENT
  // group (`PLe(Ee, G.toolUseIds)`) and its call is that group's last message; here it is neither, so
  // nothing pops, the earlier turn keeps the shape it already had, and the diff is never drawn.
  const [callRecord, resultRecord] = bashCall('x1', 'make a', { stdout: 'a\n', stderr: '', bashEditDiff: fileDiff(['+x']) });
  const rows = renderRows([
    callRecord,
    { type: 'assistant', uuid: 'x1-text', timestamp: '2026-11-04T05:33:00Z', cwd: '/home/u/ws/x',
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
    resultRecord,
  ]);
  assert.ok(rows.includes('  Ran 1 shell command'), `the flushed run keeps its collapsed row (rows: ${JSON.stringify(rows)})`);
  assert.ok(!rows.some((r) => r.startsWith('● Bash(')), 'an already-flushed call is never popped out');
  assert.ok(!rows.some((r) => r.includes('Updated')), 'and its diff is never drawn');
});

test('the empty-diff and verb shapes', () => {
  const collapsed = renderRows(bashCall('d0', 'git status', {
    stdout: 'x', stderr: '', bashEditDiff: { files: [], unavailable: true, moreFiles: 0 },
  }));
  assert.ok(collapsed.includes('  Ran 1 shell command'), `unavailable + nothing more stays collapsed (rows: ${JSON.stringify(collapsed)})`);
  assert.ok(!collapsed.some((r) => r.startsWith('● Bash(')));

  const shared = renderRows(bashCall('d1', 'git status', {
    stdout: '', stderr: '', bashEditDiff: { files: [], shared: true, moreFiles: 0 },
  }));
  assert.deepStrictEqual(shared, ['● Bash(git status)', `  ⎿  ${bashEdit.SHARED_NOTE}`]);

  const more = renderRows(bashCall('d2', 'git status', {
    stdout: '', stderr: '', bashEditDiff: { files: [], moreFiles: 3 },
  }));
  assert.deepStrictEqual(more, ['● Bash(git status)', '  ⎿  3 files changed (binary, mode only or too large to show)']);

  const created = renderRows(bashCall('d3', 'gen', {
    stdout: '', stderr: '',
    bashEditDiff: { files: [{ filePath: '/home/u/ws/x/new.md', created: true, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+hi'] }] }], moreFiles: 0 },
  }));
  assert.ok(created.includes('  ⎿  Created new.md (+1 -0)'), `created verb (rows: ${JSON.stringify(created)})`);

  const deleted = renderRows(bashCall('d4', 'gen', {
    stdout: '', stderr: '',
    bashEditDiff: { files: [{ filePath: '/home/u/ws/x/notes.md', deleted: true, hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-gone'] }] }], moreFiles: 0 },
  }));
  assert.ok(deleted.includes('  ⎿  Deleted notes.md (+0 -1)'), `deleted verb (rows: ${JSON.stringify(deleted)})`);
});

test('the 40-line cap, the hunk separator and each hunk\'s own gutter', () => {
  const hunk1 = { oldStart: 1, oldLines: 30, newStart: 1, newLines: 30, lines: Array.from({ length: 30 }, () => ' context') };
  const hunk2 = { oldStart: 990, oldLines: 0, newStart: 990, newLines: 30, lines: Array.from({ length: 30 }, () => '+added') };
  const rows = renderRows(bashCall('e', 'gen', {
    stdout: '', stderr: '',
    bashEditDiff: { files: [{ filePath: '/home/u/ws/x/notes.md', hunks: [hunk1, hunk2] }], moreFiles: 0 },
  }));
  const head = rows.findIndex((r) => r === '  ⎿  Updated notes.md (+30 -0)');
  assert.ok(head !== -1, `the per-file header row (rows: ${JSON.stringify(rows.slice(0, 3))})`);
  const body = rows.slice(head + 1);
  assert.equal(body.length, 30 + 1 + 10 + 1, `30 rows + separator + 10 rows + fold (got ${body.length})`);
  assert.equal(body[0], '     ' + '  1  context', `hunk 1's gutter (got ${JSON.stringify(body[0])})`);
  assert.equal(body[30], '     ...');
  // The cap runs BEFORE numbering (Claude cuts the crossing hunk to its first 10 lines), so hunk 2's
  // gutter comes from the numbers it actually draws -- 990..999 -> max 999 -> m = 4, not 5.
  assert.equal(body[31], '     ' + ' 990' + ' ' + '+' + 'added', `hunk 2's gutter (got ${JSON.stringify(body[31])})`);
  assert.equal(body[40], '     ' + ' 999' + ' ' + '+' + 'added');
  assert.equal(body[41], '     … 20 more lines');
});

test('a git step hides the hunks and draws MOVED_NOTE', () => {
  const moved = renderRows(bashCall('f', 'git -C repo checkout -- f && echo ok', {
    stdout: '', stderr: '', bashEditDiff: fileDiff([' ctx', '+added']),
  }));
  assert.deepStrictEqual(moved, [
    '● Bash(git -C repo checkout -- f && echo ok)',
    '  ⎿  Updated notes.md (+1 -0)',
    `  ⎿  ${bashEdit.MOVED_NOTE}`,
  ]);
  const log = renderRows(bashCall('f2', 'git log --oneline', {
    stdout: '', stderr: '', bashEditDiff: fileDiff([' ctx', '+added']),
  }));
  assert.ok(log.includes('      1  ctx'), `a non-moving git subcommand draws its hunks (rows: ${JSON.stringify(log)})`);

  assert.equal(bashEdit.gitStepMovesTree('git log --oneline'), false);
  assert.equal(bashEdit.gitStepMovesTree('sudo git reset --hard'), true);
  assert.equal(bashEdit.gitStepMovesTree('FOO=1 git stash'), true);
  assert.equal(bashEdit.gitStepMovesTree('git -c a=b pull'), true);
  assert.equal(bashEdit.gitStepMovesTree('echo git checkout'), false);
});

test('the Bash label caps at 2 lines / 160 chars and wraps with a 6-cell indent', () => {
  const three = renderRows(bashCall('g1', 'line one\nline two\nline three', {
    stdout: '', stderr: '', bashEditDiff: fileDiff(['+x']),
  }));
  const at = three.findIndex((r) => r.startsWith('● Bash('));
  assert.deepStrictEqual(three.slice(at, at + 2), ['● Bash(line one', '      line two…)']);

  const long = 'x'.repeat(200);
  const longRows = renderRows(bashCall('g2', long, { stdout: '', stderr: '', bashEditDiff: fileDiff(['+x']) }), { cols: 100 });
  const lh = longRows.findIndex((r) => r.startsWith('●'));
  assert.ok(lh !== -1, `the long command still draws a header (rows: ${JSON.stringify(longRows)})`);
  const headRows = longRows.slice(lh, longRows.findIndex((r) => r.startsWith('  ⎿  ')));
  assert.ok(headRows.length > 1, `a 167-cell header wraps at 100 cols (rows: ${JSON.stringify(headRows)})`);
  assert.ok(headRows.slice(1).every((r) => r.startsWith('      ')),
    `every wrapped head row indents 6 (rows: ${JSON.stringify(headRows)})`);
  assert.equal(headRows.map((r, i) => (i === 0 ? r.replace(/^●\s?/, '') : r.slice(6))).join(''), `Bash(${'x'.repeat(160)}…)`);
  assert.equal(bashEdit.bashCommandLabel('echo hi'), 'echo hi', 'a short command gains no ellipsis');
});

test('the output preview folds past 3 rows, slices to cells, and lifts the cwd reset out', () => {
  assert.deepStrictEqual(bashEdit.previewRows('a\nb\nc\nd', 100), ['  ⎿  a', '     b', '     c', '     d']);
  assert.deepStrictEqual(bashEdit.previewRows('a\nb\nc\nd\ne', 100), ['  ⎿  a', '     b', '     c', '     … +2 lines']);
  const wide = bashEdit.previewRows('y'.repeat(300), 100);
  assert.equal(wide.length, 4, `a 300-cell line slices into 90-cell pieces (got ${wide.length})`);
  assert.deepStrictEqual(wide.map((r) => r.replace(/^ {2}⎿ {2}|^ {5}/, '').length), [90, 90, 90, 30]);
  assert.equal(bashEdit.previewRows('', 100).length, 0);

  assert.deepStrictEqual(bashEdit.splitCwdReset('\nShell cwd was reset to /x'),
    { stderr: '', cwdReset: 'Shell cwd was reset to /x' });
  assert.deepStrictEqual(bashEdit.splitCwdReset('boom'), { stderr: 'boom', cwdReset: null });

  const rows = renderRows(bashCall('h', 'gen', {
    stdout: 'out1\nout2', stderr: '\nShell cwd was reset to /x', bashEditDiff: fileDiff(['+x']),
  }));
  assert.deepStrictEqual(rows.slice(0, 5), [
    '● Bash(gen)',
    '  ⎿  out1',
    '     out2',
    '  ⎿  Shell cwd was reset to /x',
    '  ⎿  Updated notes.md (+1 -0)',
  ]);
});

test('displayPath prefers a clean relative path, then ~, then the raw path', () => {
  assert.equal(bashEdit.displayPath('/home/u/ws/x/a.txt', '/home/u/ws/x', '/home/u'), 'a.txt');
  assert.equal(bashEdit.displayPath('/home/u/other/a.txt', '/home/u/ws/x', '/home/u'), '~/other/a.txt');
  assert.equal(bashEdit.displayPath('/etc/hosts', '/home/u/ws/x', '/home/u'), '/etc/hosts');
  assert.equal(bashEdit.displayPath('/home/u/ws/x/a.txt', '/home/u/ws/x', ''), 'a.txt');
  assert.equal(bashEdit.displayPath('/home/u/a.txt', '', ''), '/home/u/a.txt', 'no home -> raw');
});

test('meta: a 2,000-line hunk and a 50-file diff render fast and stay capped', () => {
  const bigLines = Array.from({ length: 2000 }, (_, i) => `+line ${i}`);
  const big = { files: [{ filePath: '/home/u/ws/x/big.md', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2000, lines: bigLines }] }], moreFiles: 0 };
  let started = Date.now();
  const bigRows = renderRows(bashCall('m1', 'gen', { stdout: '', stderr: '', bashEditDiff: big }));
  const bigMs = Date.now() - started;
  assert.deepStrictEqual(bigRows, [
    '● Bash(gen)',
    '  ⎿  Updated big.md (+2000 -0)',
    // The cap runs before numbering, so the gutter is the drawn numbers' own width: 1..40 -> m = 3.
    ...Array.from({ length: 40 }, (_, i) => `     ${String(i + 1).padStart(3)} +line ${i}`),
    '     … 1960 more lines',
  ]);

  const files = Array.from({ length: 50 }, (_, f) => ({
    filePath: `/home/u/ws/x/f${f}.md`,
    hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 50, lines: Array.from({ length: 50 }, () => '+x') }],
  }));
  const manyStarted = Date.now();
  const manyRows = renderRows(bashCall('m2', 'gen', { stdout: '', stderr: '', bashEditDiff: { files, moreFiles: 0 } }));
  const manyMs = Date.now() - manyStarted;
  // 50 × (1 header + 40 numbered + 1 fold), one row for the command header.
  assert.equal(manyRows.length, 1 + 50 * 42);
  assert.equal(manyRows.filter((r) => r === '     … 10 more lines').length, 50);
  // The budget is asserted once for both shapes (a site per render would raise the
  // test-timing ratchet's time-budget rule past its ceiling for no extra coverage).
  assert.ok(Math.max(bigMs, manyMs) < 50,
    `each abuse-shape diff renders in under 50ms (2000-line hunk ${bigMs}ms, 50-file diff ${manyMs}ms)`);
});
