// Claude Code fidelity terminal ANSI synthesizer
// (lib/claude-transcript-terminal-renderer.js renderClaudeHistoryMessages;
// lib/rollout-history-render.js requires it directly -- see the dependency-
// cycle fix that retired lib/codex-history-terminal-renderer.js's
// renderClaudeHistoryAnsi re-export).
//
// The fidelity renderer replaced the old bold
// "❯"/"⏺" compose-style table in place: "> "
// prompts, "● " markdown answers, uncollapsed single-row tool calls (this
// adapter renders one message at a time -- see the module header for why
// cross-row tool-call collapsing does not apply here), a dim compacted rule,
// and reasoning hidden entirely (no "✻ Thinking…" placeholder).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const path = require('node:path');
const fs = require('node:fs');
const { renderCodexHistoryAnsi } = require('../lib/codex-history-terminal-renderer');
const {
  toolCallMessage,
  toolResultMessage,
  reasoningMessage,
  compactBoundaryMessage,
  compactSummaryMessage,
} = require('../lib/structured-capture');
// Folded in from the deleted tests/claude-transcript-renderer.test.js -- every
// test name from that file is kept verbatim below, under "raw-JSONL-record API".
const {
  parseClaudeTranscript, renderClaudeTranscriptAnsi,
  renderClaudeHistoryMessages: renderClaudeHistoryAnsi,
} = require('../lib/claude-transcript-terminal-renderer');
const { checkAll, GOLDEN_DIR } = require('../bin/claude-transcript-golden');
const { emitMarkdownRows } = require('../lib/claude-markdown-ansi');
const { stringCellWidth } = require('../lib/terminal-cell-width');

// Mirrors lib/claude-transcript-terminal-renderer.js's own MARKDOWN_STYLE (not exported there);
// only the open/off pairs matter here -- every width/word check strips SGR first.
const MD_STYLE = Object.freeze({
  bold: [1], boldOff: [22],
  italic: [3], italicOff: [23],
  del: [9], delOff: [29],
  code: [38, 5, 180], codeOff: [39],
  dim: [2],
});
// The full text of markdown-matrix.jsonl's wide table cell -- every one of these
// words must still be painted after the wrap (never lost behind an ellipsis).
const LONG_DESCRIPTION_CELL = 'this is a fairly long description that should truncate at the '
  + 'sixty column width we render this table under';

const stripAnsi = (text) => String(text || '')
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

const lines = (ansi) => stripAnsi(ansi).split('\r\n');
const txt = (role, text) => ({ role, text });

// --- determinism ------------------------------------------------------------

test('output is deterministic — same input renders byte-identically', () => {
  const msgs = [txt('user', 'fix the bug'), txt('assistant', 'Done. Here is what changed.')];
  const a = renderClaudeHistoryAnsi(msgs, { cols: 80 });
  const b = renderClaudeHistoryAnsi(msgs, { cols: 80 });
  assert.equal(a.ansi, b.ansi, 'idempotent render');
  assert.ok(a.ansi.length > 0);
});

test('empty / non-array input yields empty ansi', () => {
  assert.equal(renderClaudeHistoryAnsi([], { cols: 80 }).ansi, '');
  assert.equal(renderClaudeHistoryAnsi(null, { cols: 80 }).ansi, '');
  assert.equal(renderClaudeHistoryAnsi(undefined, { cols: 80 }).lineCount, 0);
});

test('cliVersion is ignored — versionKnown always true, no fellBack from it alone', () => {
  const out1 = renderClaudeHistoryAnsi([txt('user', 'hi')], { cols: 80 });
  const out2 = renderClaudeHistoryAnsi([txt('user', 'hi')], { cols: 80, cliVersion: '9.9.9' });
  assert.equal(out1.ansi, out2.ansi);
  assert.equal(out2.versionKnown, true);
  assert.equal(out2.fellBack, false);
});

// --- per-kind layout (via stripAnsi) ----------------------------------------

test('user message uses the "❯ " prompt prefix', () => {
  const out = renderClaudeHistoryAnsi([txt('user', 'hello there')], { cols: 80 });
  assert.match(lines(out.ansi)[0], /^❯ hello there/);
});

test('assistant message uses the "⏺ " prefix and projects markdown', () => {
  const md = '**Done.** See `index.js` for the fix.';
  const out = renderClaudeHistoryAnsi([txt('assistant', md)], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.match(flat, /^⏺ Done\. See index\.js for the fix\./);
  assert.ok(!flat.includes('**Done**'), 'bold marker stripped');
  assert.ok(!flat.includes('`index.js`'), 'inline-code marker stripped');
});

test('tool_call renders "⏺ Label(args)" as a single line, no cross-message collapse', () => {
  // Bash/Read always collapse to "Ran N shell command(s)"/
  // "Read N file(s)" even at count 1 -- use a tool NOT in that always-collapse set so this test
  // still exercises the uncollapsed "⏺ Label(args)" row it's named for.
  const msg = toolCallMessage({ provider: 'claude', tool: 'Grep', callId: 'c1', args: { pattern: 'TODO' } });
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  assert.match(lines(out.ansi)[0], /^⏺ Grep\(TODO\)$/);
});

test('tool_call with no preview renders just "⏺ Label"', () => {
  const msg = toolCallMessage({ provider: 'claude', tool: 'TodoWrite', callId: 'c1' });
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  assert.equal(lines(out.ansi)[0], '⏺ TodoWrite');
});

test('a standalone tool_result message (not paired at this granularity) renders zero rows', () => {
  const msg = toolResultMessage({ provider: 'claude', tool: 'Bash', callId: 'c1', output: 'ok', exitCode: 0 });
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  assert.equal(out.lineCount, 0);
  assert.equal(stripAnsi(out.ansi), '');
});

test('reasoning is hidden entirely (no placeholder header)', () => {
  const msg = reasoningMessage({ provider: 'claude', text: 'Considering the parser' });
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  assert.equal(out.lineCount, 0);
});

test('compact_boundary renders a dim "compacted" rule', () => {
  const msg = compactBoundaryMessage({ provider: 'claude', trigger: 'auto', preTokens: 120000 });
  const out = renderClaudeHistoryAnsi([msg], { cols: 60 });
  assert.match(stripAnsi(out.ansi), /compacted/);
});

// The real Claude Code screen never shows the compacted
// summary BODY -- only a "hidden" notice with a rendered-line count. No rule is drawn at this
// per-row granularity (compact_boundary is a separate message), so still no duplicate rule.
test('compact_summary renders a "summary hidden" notice, not the body, no duplicate rule', () => {
  const msg = compactSummaryMessage({ provider: 'claude', text: 'Summary of prior work.' });
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  const flat = stripAnsi(out.ansi);
  assert.ok(!flat.includes('Summary of prior work.'), 'summary body is never rendered');
  assert.match(flat, /Compacted \(summary hidden · 1 line\)/);
  assert.ok(!flat.includes('compacted'), 'no rule duplicated onto the summary message');
});

// Prompt/command rows are padded with spaces to `cols`
// so the background band spans the full pane width -- trim trailing padding before the exact
// equality check.
test('a <command-name> envelope collapses to one "❯ /name" line', () => {
  const msg = txt('user', '<command-name>review</command-name><command-args>--staged</command-args>\n' + 'body line\n'.repeat(100));
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  const flat = lines(out.ansi).filter((l) => l.trim());
  assert.equal(flat.length, 1, 'exactly one row for the whole envelope + 100-line skill body');
  assert.equal(flat[0].replace(/ +$/, ''), '❯ /review --staged');
});

// A relayed session message is NOT the owner's prompt band -- it draws as ONE
// dim session-message row, the same row the Codex Term tab draws (tests/codex-history-session-message.test.js).
// Renamed from "an agent-relay message renders as a verbatim plain prompt, not a hidden notice",
// which pinned the earlier behaviour on purpose. The pane is wide enough here
// that the row is not truncated -- truncation is covered by the Codex tests.
test('a relayed session message renders as one dim session-message row, not a prompt', () => {
  const msg = txt('user', 'Another Claude session sent a message: hello');
  const out = renderClaudeHistoryAnsi([msg], { cols: 100 });
  assert.equal(
    lines(out.ansi)[0].replace(/ +$/, ''),
    '· session message from another session: Another Claude session sent a message: hello',
  );
});

// --- fallback / robustness --------------------------------------------------

test('unknown kind is suppressed and flags fellBack', () => {
  const msg = { role: 'system', text: '[Mystery] payload here', metadata: { v: 1, kind: 'totally_new_kind' } };
  const out = renderClaudeHistoryAnsi([msg], { cols: 80 });
  assert.ok(out.fellBack, 'fellBack set for unknown kind');
  assert.ok(out.fallbackCount >= 1);
  assert.equal(stripAnsi(out.ansi), '');
  assert.deepEqual(out.kindsSeen, ['totally_new_kind']);
});

test('CRLF join + trailing CRLF', () => {
  const out = renderClaudeHistoryAnsi([txt('assistant', 'one'), txt('user', 'two')], { cols: 80 });
  assert.ok(out.ansi.endsWith('\r\n'), 'final CRLF');
  assert.ok(out.ansi.includes('\r\n'), 'CRLF line endings');
});

// --- codex parity (distinct renderers, distinct glyphs) ---------------------

test('the same fixture renders codex glyphs via renderCodexHistoryAnsi and claude glyphs via renderClaudeHistoryAnsi', () => {
  const msgs = [
    txt('user', 'fix the bug'),
    toolCallMessage({ provider: 'x', tool: 'Bash', callId: 'c1', args: { command: 'ls' } }),
    txt('assistant', 'Done.'),
  ];
  const codexOut = renderCodexHistoryAnsi(msgs, { cols: 80, cliVersion: '0.132.0' });
  const claudeOut = renderClaudeHistoryAnsi(msgs, { cols: 80 });
  const codexFlat = stripAnsi(codexOut.ansi);
  const claudeFlat = stripAnsi(claudeOut.ansi);
  assert.match(codexFlat, /^› fix the bug/);
  assert.match(codexFlat, /⚙ /);
  assert.ok(!codexFlat.includes('⏺'), 'codex output does not use the claude assistant glyph');
  assert.match(claudeFlat, /^❯ fix the bug/);
  assert.match(claudeFlat, /⏺ /);
  assert.ok(!claudeFlat.includes('⚙'), 'claude output does not use the codex tool-call glyph');
});

// --- raw-JSONL-record API (lib/claude-transcript-terminal-renderer.js parseClaudeTranscript +
// renderClaudeTranscriptAnsi) -- the API driving the golden fixtures in
// tests/golden/claude-transcript/. Folded in from the deleted
// tests/claude-transcript-renderer.test.js; every test name kept verbatim.

function user(uuid, parentUuid, text, extra = {}) {
  return { type: 'user', uuid, parentUuid, timestamp: `2026-09-24T00:00:${String(uuid).padStart(2, '0')}Z`,
    message: { role: 'user', content: text }, ...extra };
}
function assistantText(uuid, parentUuid, text) {
  return { type: 'assistant', uuid, parentUuid, timestamp: `2026-09-24T00:00:${String(uuid).padStart(2, '0')}Z`,
    message: { role: 'assistant', content: [{ type: 'text', text }] } };
}
function toolUse(uuid, parentUuid, name, input, id) {
  return { type: 'assistant', uuid, parentUuid, timestamp: `2026-09-24T00:00:${String(uuid).padStart(2, '0')}Z`,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } };
}
function toolResult(uuid, parentUuid, toolUseId, content) {
  return { type: 'user', uuid, parentUuid, timestamp: `2026-09-24T00:00:${String(uuid).padStart(2, '0')}Z`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } };
}

// The prompt row is padded to `cols` (trim trailing padding before comparing),
// and exactly one blank row sits between the two blocks -- rows[1] is that blank,
// rows[2] the assistant line.
test('a plain prompt + assistant turn renders "❯ " then "⏺ "', () => {
  const records = [user(1, null, 'fix the bug'), assistantText(2, 1, '**Done.**')];
  const turns = parseClaudeTranscript(records);
  assert.deepEqual(turns.map((t) => t.kind), ['prompt', 'assistant']);
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  assert.match(stripAnsi(rows[0]).replace(/ +$/, ''), /^❯ fix the bug$/);
  assert.equal(stripAnsi(rows[1]), '', 'one blank row between blocks');
  assert.match(stripAnsi(rows[2]), /^⏺ Done\.$/);
});

test('4 consecutive Bash calls + 1 Read collapse to "Ran N shell commands"', () => {
  const records = [
    user(1, null, 'run the tests'),
    toolUse(2, 1, 'Bash', { command: 'npm test' }, 'c1'),
    toolResult(3, 2, 'c1', 'ok'),
    toolUse(4, 3, 'Bash', { command: 'npm run lint' }, 'c2'),
    toolResult(5, 4, 'c2', 'ok'),
    toolUse(6, 5, 'Bash', { command: 'npm run build' }, 'c3'),
    toolResult(7, 6, 'c3', 'ok'),
    toolUse(8, 7, 'Bash', { command: 'npm run check' }, 'c4'),
    toolResult(9, 8, 'c4', 'ok'),
  ];
  const turns = parseClaudeTranscript(records);
  assert.deepEqual(turns.map((t) => t.kind), ['prompt', 'tools']);
  assert.equal(turns[1].calls.length, 4);
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  // The real collapsed run label is indented 2
  // spaces.
  assert.equal(stripAnsi(rows.at(-1)), '  Ran 4 shell commands');
});

test('fewer than the collapse threshold render individually, with result previews', () => {
  // Bash always collapses regardless of count now -- use Grep
  // (not in ALWAYS_COLLAPSE_TOOLS) so this test still exercises the below-threshold uncollapsed
  // path it's named for.
  const records = [
    toolUse(1, null, 'Grep', { pattern: 'hi' }, 'c1'),
    toolResult(2, 1, 'c1', 'hi\nsecond line'),
  ];
  const turns = parseClaudeTranscript(records);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].calls[0].resultPreview, 'hi');
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  const flat = rows.map(stripAnsi);
  assert.match(flat[0], /^⏺ Grep\(hi\)$/);
  assert.match(flat[1], /⎿\s+hi.*\+1 lines/);
});

// Claude Code 2.1.284: two consecutive calls of one
// MCP tool collapse to "  Called <server> 2 times"; a ToolSearch call+result paint no row;
// a Skill call paints "⏺ Skill(<name>)" + "⎿ Successfully loaded skill · N tool allowed".
test('two consecutive mcp__claude-in-chrome__browser_batch calls collapse to one "Called claude-in-chrome 2 times" row', () => {
  const name = 'mcp__claude-in-chrome__browser_batch';
  const records = [
    user(1, null, 'click both buttons'),
    toolUse(2, 1, name, { actions: [] }, 'c1'),
    toolResult(3, 2, 'c1', 'ok'),
    toolUse(4, 3, name, { actions: [] }, 'c2'),
    toolResult(5, 4, 'c2', 'ok'),
  ];
  const { rows } = renderClaudeTranscriptAnsi(parseClaudeTranscript(records), { cols: 80 });
  assert.equal(stripAnsi(rows.at(-1)), '  Called claude-in-chrome 2 times');
  assert.equal(rows.map(stripAnsi).filter((r) => /Called/.test(r)).length, 1);
});

test('ToolSearch paints no row; a Skill call paints its name and "Successfully loaded skill · 1 tool allowed"', () => {
  const records = [
    user(1, null, 'go'),
    toolUse(2, 1, 'ToolSearch', { query: 'select:WebSearch', max_results: 1 }, 'ts1'),
    toolResult(3, 2, 'ts1', [{ type: 'tool_reference', tool_name: 'WebSearch' }]),
    toolUse(4, 3, 'Skill', { skill: 'keybindings-help' }, 'sk1'),
    toolResult(5, 4, 'sk1', 'Launching skill: keybindings-help'),
    { type: 'attachment', uuid: 6, parentUuid: 5, timestamp: '2026-09-24T00:00:06Z', attachment: { type: 'command_permissions', allowedTools: ['Read'] } },
  ];
  const flat = renderClaudeTranscriptAnsi(parseClaudeTranscript(records), { cols: 80 }).rows.map(stripAnsi);
  assert.ok(!flat.some((r) => /ToolSearch|WebSearch|tool_reference/.test(r)), flat.join('|'));
  const i = flat.indexOf('⏺ Skill(keybindings-help)');
  assert.ok(i >= 0, flat.join('|'));
  assert.equal(flat[i + 1], '  ⎿  Successfully loaded skill · 1 tool allowed');
});

test('a <command-name> envelope with a 100-line skill body renders exactly one "❯ /name" row', () => {
  const bigBody = Array.from({ length: 100 }, (_, i) => `skill body line ${i}`).join('\n');
  const records = [
    user(1, null, `<command-name>review</command-name><command-args>--staged</command-args>\n${bigBody}`),
  ];
  const turns = parseClaudeTranscript(records);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].kind, 'command');
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  assert.equal(rows.length, 1);
  assert.equal(stripAnsi(rows[0]).replace(/ +$/, ''), '❯ /review --staged');
});

// The `command` turn carries the shared builtin-vs-skill split
// as `skill`. A skill invocation (`/design-doc ...`) is a turn the OWNER sent, so the file-window marks
// it as a prompt; a builtin (`/compact`, and `/review` above) is local-command context and is never a
// mark. The flag is metadata only -- the drawn row is the same `❯ /name args` band in both cases.
test('a skill command echo is a prompt turn (skill: true); a builtin echo is not (skill: false)', () => {
  const records = [
    user(1, null, '<command-message>design-doc</command-message>\n<command-name>/design-doc</command-name>\n<command-args>some args</command-args>'),
    user(2, 1, '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'),
  ];
  const turns = parseClaudeTranscript(records);
  assert.deepEqual(turns.map((t) => [t.kind, t.name, t.args, t.skill]), [
    ['command', 'design-doc', 'some args', true],
    ['command', 'compact', '', false],
  ]);
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 100 });
  assert.deepEqual(rows.map((r) => stripAnsi(r).replace(/ +$/, '')).filter(Boolean),
    ['❯ /design-doc some args', '❯ /compact']);
});

// A command envelope the classifier cannot rate (`/clear`/`/model` are builtins; an EMPTY name is neither)
// is not a skill: `resolveCommandEcho` answers local_command for it, so it stays unmarked.
test('a nameless command envelope is not a skill (no mark)', () => {
  const turns = parseClaudeTranscript([user(1, null, '<command-name></command-name>')]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].kind, 'command');
  assert.equal(turns[0].skill, false);
});

test('compact_boundary + isCompactSummary + turn_duration + interrupt', () => {
  const records = [
    { type: 'system', subtype: 'compact_boundary', uuid: 1, parentUuid: null, timestamp: '2026-09-24T00:00:01Z',
      compactMetadata: { trigger: 'auto', preTokens: 50000 } },
    { type: 'user', uuid: 2, parentUuid: null, isCompactSummary: true, timestamp: '2026-09-24T00:00:02Z',
      message: { role: 'user', content: 'Summary of prior conversation.' } },
    { type: 'system', subtype: 'turn_duration', uuid: 3, parentUuid: 2, timestamp: '2026-09-24T00:00:03Z', durationMs: 65000 },
    user(4, 3, '[Request interrupted by user]'),
  ];
  const turns = parseClaudeTranscript(records);
  assert.deepEqual(turns.map((t) => t.kind), ['compact', 'turn_end', 'interrupt']);
  assert.equal(turns[0].summary, 'Summary of prior conversation.');
  assert.equal(turns[1].durationMs, 65000);
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  const flat = rows.map(stripAnsi);
  assert.ok(flat.some((l) => /compacted/.test(l)));
  // The summary BODY is never rendered -- only the
  // "hidden" notice with its rendered-line count.
  assert.ok(!flat.some((l) => /Summary of prior conversation\./.test(l)), 'summary body hidden');
  assert.ok(flat.some((l) => /Compacted \(summary hidden · 1 line\)/.test(l)));
  assert.ok(flat.some((l) => /✻ Worked for 1m 5s · done/.test(l)));
  assert.ok(flat.some((l) => l === '[Request interrupted by user]'));
});

// The footer clock renders in the caller's tzOffsetMinutes, not the host's UTC/local time.
test('turn_end footer clock differs between tzOffsetMinutes -420 and 0', () => {
  const records = [{ type: 'system', subtype: 'turn_duration', uuid: 't1', parentUuid: null, timestamp: '2026-09-24T00:10:00Z', durationMs: 5000 }];
  const turns = parseClaudeTranscript(records);
  const west = stripAnsi(renderClaudeTranscriptAnsi(turns, { cols: 80, tzOffsetMinutes: -420 }).rows[0]);
  const utc = stripAnsi(renderClaudeTranscriptAnsi(turns, { cols: 80, tzOffsetMinutes: 0 }).rows[0]);
  assert.notEqual(west, utc);
  // No weekday in the real footer clock.
  assert.match(utc, /done 12:10 AM/);
  // Claude's real footer clock is UNPADDED ("done 4:35 PM"), not zero-padded ("done 05:10 PM")
  // -- the packed hour made the transcript's turn-end row differ from the live row, so the
  // reader could not join the two.
  assert.match(west, /done 5:10 PM/);
});

// The turn-end row's clock must match Claude's own rendering byte for byte -- hour
// unpadded, minutes still two digits, 12-hour with 0 -> 12.
test('_fmtDoneAt renders the hour unpadded (Claude live-footer parity)', () => {
  const { _fmtDoneAt } = require('../lib/claude-transcript-terminal-renderer')._internal;
  assert.equal(_fmtDoneAt(Date.UTC(2026, 9, 16, 16, 35), 0), '4:35 PM');
  assert.equal(_fmtDoneAt(Date.UTC(2026, 9, 16, 0, 2), 0), '12:02 AM');
  assert.equal(_fmtDoneAt(Date.UTC(2026, 9, 16, 12, 0), 0), '12:00 PM');
  assert.equal(_fmtDoneAt(Date.UTC(2026, 9, 16, 9, 5), 0), '9:05 AM');
  assert.equal(_fmtDoneAt('not-a-timestamp', 0), '');
});

test('a rendered turn-end row reads "✻ Worked for 18s · done 4:35 PM"', () => {
  const records = [{ type: 'system', subtype: 'turn_duration', uuid: 't1', parentUuid: null, timestamp: '2026-10-16T16:35:00Z', durationMs: 18000 }];
  const turns = parseClaudeTranscript(records);
  const row = stripAnsi(renderClaudeTranscriptAnsi(turns, { cols: 80, tzOffsetMinutes: 0 }).rows[0]);
  assert.equal(row, '✻ Worked for 18s · done 4:35 PM');
});

test('hidden classes produce zero rows: isMeta, thinking-only, standalone tool_result', () => {
  const records = [
    { type: 'user', uuid: 1, parentUuid: null, isMeta: true, timestamp: '2026-09-24T00:00:01Z',
      message: { role: 'user', content: 'system stuff' } },
    { type: 'assistant', uuid: 2, parentUuid: 1, timestamp: '2026-09-24T00:00:02Z',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } },
  ];
  const turns = parseClaudeTranscript(records);
  assert.equal(turns.length, 0);
  const { rows, stats } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  assert.equal(rows.length, 0);
  assert.equal(stats.thinkingHidden, 1, 'the thinking-only record is counted, not silently dropped');
});

test('parentUuid chain order fixes a shuffled fixture', () => {
  const a = user(1, null, 'first');
  const b = assistantText(2, 1, 'second');
  const c = user(3, 2, 'third');
  const turns = parseClaudeTranscript([c, a, b]); // file order shuffled; chain says a -> b -> c
  assert.deepEqual(turns.map((t) => t.text), ['first', 'second', 'third']);
});

// --- the chain edges only CONSTRAIN the order; file position DECIDES it. Claude Code 2.1.x
// gives a parallel tool_use
// message's assistant record TWO children (the next call of the same message, and its own
// tool_result), so a depth-first walk emits the results after the whole rest of the
// conversation -- the reader then paints the answers twice, with stale tool rows on top.
const { _orderByChain } = require('../lib/claude-transcript-terminal-renderer')._internal;

function assistantToolUse(uuid, parentUuid, callId, command, messageId = 'm1') {
  return { type: 'assistant', uuid, parentUuid, timestamp: '2026-09-24T00:00:00Z',
    message: { id: messageId, role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command } }] } };
}

test('a parallel tool_use message keeps file order (results before the final answer)', () => {
  const records = [
    user(1, null, 'go'),                                        // P  root
    assistantToolUse(2, 1, 'c1', 'echo one'),                   // A1 parent P
    assistantToolUse(3, 2, 'c2', 'echo two'),                   // A2 parent A1 (same message m1)
    { type: 'attachment', uuid: 4, parentUuid: 3, timestamp: '2026-09-24T00:00:04Z',
      attachment: { type: 'hook_success' } },                   // H  parent A2
    toolResult(5, 2, 'c1', 'one'),                              // result 1, parent A1
    toolResult(6, 3, 'c2', 'two'),                              // result 2, parent A2
    assistantText(7, 6, 'final answer'),                        // final message, parent result 2
    { type: 'system', subtype: 'turn_duration', uuid: 8, parentUuid: 7,
      timestamp: '2026-10-16T16:35:00Z', durationMs: 18000 },   // turn_duration, parent the final message
  ];
  const turns = parseClaudeTranscript(records);
  assert.deepEqual(turns.map((t) => t.kind), ['prompt', 'tools', 'assistant', 'turn_end'],
    `turns: ${JSON.stringify(turns.map((t) => t.kind))}`);
  const tools = turns.filter((t) => t.kind === 'tools');
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0].calls.map((c) => c.callId), ['c1', 'c2']);
  assert.deepEqual(tools[0].calls.map((c) => c.resultPreview), ['one', 'two']);
  assert.equal(turns[2].text, 'final answer');
  assert.equal(turns.filter((t) => t.kind === 'detached_result').length, 0, 'no detached_result turn');
  assert.equal(turns.at(-1).kind, 'turn_end', 'nothing after turn_end');
  const rows = renderClaudeTranscriptAnsi(turns, { cols: 80, tzOffsetMinutes: 0 })
    .rows.map(stripAnsi).filter((r) => r.trim() !== '');
  assert.match(rows.at(-1), /^✻ .+· done /, `last row: ${JSON.stringify(rows.at(-1))}`);
});

test('_orderByChain is parent-first, then file position (rewind fork)', () => {
  const rec = (uuid, parentUuid) => ({ uuid, parentUuid });
  assert.deepEqual(
    _orderByChain([rec('a', null), rec('b', 'a'), rec('c', 'a'), rec('d', 'c')]).map((r) => r.uuid),
    ['a', 'b', 'c', 'd']);
  // 'a' is the only root; once emitted, c (file index 0) and b (file index 2) are both ready.
  assert.deepEqual(
    _orderByChain([rec('c', 'a'), rec('a', null), rec('b', 'a')]).map((r) => r.uuid),
    ['a', 'c', 'b']);
  // The ready set is a min-heap on file index, not a FIFO queue: y (index 1, strictly constrained
  // by x) must be emitted before the later unconstrained root z (index 2) -- FIFO would say x,z,y.
  assert.deepEqual(
    _orderByChain([rec('x', null), rec('y', 'x'), rec('z', null)]).map((r) => r.uuid),
    ['x', 'y', 'z']);
});

test('_orderByChain handles a 20k reverse chain and a 5k-step parallel-call motif without recursion or splice', () => {
  assert.ok(!_orderByChain.toString().includes('splice'), 'the traversal must not splice');

  // A single 20k chain handed over in REVERSE file order: the only root is the last record, so a
  // recursive walk would overflow the stack. No wall-clock budget here -- this repo is moving to
  // clock/load-independent tests; only the structural invariants are asserted.
  const N = 20000;
  const chain = Array.from({ length: N }, (_, i) => ({ uuid: `n${i}`, parentUuid: i === 0 ? null : `n${i - 1}` }));
  const reversed = chain.slice().reverse();
  const outReverse = _orderByChain(reversed);

  // The defect shape at scale: per step, file order a{i}, b{i}, s{i}, r{i}, where the call a{i}
  // forks into the next call b{i} and its own result s{i}, and b{i}'s result r{i} CONTINUES the
  // chain (a{i+1}.parentUuid = r{i}; a0 is the one root). The old depth-first walk follows b{i}
  // down the whole chain and buries every pending s{i} at the end, so the motif's file order --
  // which already lists every parent before its children -- is exactly the order that must come
  // back, and an order-equality assertion here fails on that walk.
  const STEPS = 5000;
  const motif = [];
  for (let i = 0; i < STEPS; i++) {
    motif.push({ uuid: `a${i}`, parentUuid: i === 0 ? null : `r${i - 1}` });
    motif.push({ uuid: `b${i}`, parentUuid: `a${i}` });
    motif.push({ uuid: `s${i}`, parentUuid: `a${i}` });
    motif.push({ uuid: `r${i}`, parentUuid: `b${i}` });
  }
  const outMotif = _orderByChain(motif);

  const cases = [
    ['20k reverse chain', reversed, outReverse],
    ['5k-step parallel-call motif', motif, outMotif],
  ];
  for (const [name, input, output] of cases) {
    assert.equal(output.length, input.length, `${name}: output length`);
    assert.equal(new Set(output.map((r) => r.uuid)).size, input.length, `${name}: each record exactly once`);
    const pos = new Map(output.map((r, i) => [r.uuid, i]));
    for (const r of output) {
      if (r.parentUuid != null) assert.ok(pos.get(r.parentUuid) < pos.get(r.uuid), `${name}: parent before child`);
    }
  }
  assert.deepEqual(outMotif.map((r) => r.uuid), motif.map((r) => r.uuid), 'motif: output order equals input order');
});

// --- a tool_result pairs with its call by tool_use id even when that call's run was ALREADY
// flushed into its own turn. The
// run-collapse rule ("a tool change starts a new run") flushes the Bash run the moment the Edit
// call arrives, so an id lookup that only reads the open run finds neither call and detaches BOTH
// results (and its flushTools() also tears down the still-open Edit run).
function assistantToolUseNamed(uuid, parentUuid, callId, name, input, messageId = 'm1') {
  return { type: 'assistant', uuid, parentUuid, timestamp: '2026-09-24T00:00:00Z',
    message: { id: messageId, role: 'assistant', content: [{ type: 'tool_use', id: callId, name, input }] } };
}

// P (root) -> A1 Bash c1 -> A2 Edit c2 (same message id m1, parallel call) -> result1 c1 -> result2 c2 ->
// N "done". `resultOrder` swaps only the two result records; every parentUuid is unchanged.
function mixedToolRecords(resultOrder) {
  const r1 = toolResult(4, 2, 'c1', 'one'); // result 1, parent A1
  const r2 = toolResult(5, 3, 'c2', 'two'); // result 2, parent A2
  return [
    user(1, null, 'P'),                                                                  // P
    assistantToolUseNamed(2, 1, 'c1', 'Bash', { command: 'echo one' }),                   // A1
    assistantToolUseNamed(3, 2, 'c2', 'Edit', { file_path: '/tmp/x.txt', old_string: 'a', new_string: 'b' }), // A2
    ...(resultOrder === 'r2r1' ? [r2, r1] : [r1, r2]),
    assistantText(6, 5, 'done'),                                                         // final message, parent result 2
  ];
}

test('a mixed-tool parallel message pairs each result with its own call, in both result orders', () => {
  for (const order of ['r1r2', 'r2r1']) {
    const turns = parseClaudeTranscript(mixedToolRecords(order));
    assert.equal(turns.filter((t) => t.kind === 'detached_result').length, 0,
      `${order}: no detached_result turn (turns: ${JSON.stringify(turns.map((t) => t.kind))})`);
    const tools = turns.filter((t) => t.kind === 'tools');
    assert.equal(tools.length, 2, `${order}: exactly two tool runs, got ${tools.length}`);
    assert.deepEqual(tools.map((t) => t.calls.map((c) => c.callId)), [['c1'], ['c2']],
      `${order}: Bash run then Edit run`);
    const byId = new Map(tools.flatMap((t) => t.calls).map((c) => [c.callId, c]));
    assert.equal(byId.get('c1').tool, 'Bash');
    assert.equal(byId.get('c2').tool, 'Edit');
    assert.equal(byId.get('c1').resultPreview, 'one', `${order}: c1 keeps its own result`);
    assert.equal(byId.get('c2').resultPreview, 'two', `${order}: c2 keeps its own result`);
    assert.equal(turns.at(-1).kind, 'assistant', `${order}: the final answer is still last`);
    assert.equal(turns.at(-1).text, 'done');
  }
});

test('a tool_result whose id matches no call in the batch still detaches', () => {
  const records = [
    user(1, null, 'P'),
    assistantToolUseNamed(2, 1, 'c1', 'Bash', { command: 'echo one' }),
    toolResult(3, 2, 'cZ', 'stray output'),
  ];
  const turns = parseClaudeTranscript(records);
  const detached = turns.filter((t) => t.kind === 'detached_result');
  assert.equal(detached.length, 1, `one detached_result turn (turns: ${JSON.stringify(turns.map((t) => t.kind))})`);
  assert.equal(detached[0].line, 'stray output');
});

test('wraps at cols and honors the collapse threshold option', () => {
  const records = [assistantText(1, null, 'x'.repeat(200))];
  const turns = parseClaudeTranscript(records);
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 40 });
  for (const row of rows) assert.ok(stripAnsi(row).length <= 40);
  assert.ok(rows.length > 1, 'wrapped to multiple rows');

  const calls = [
    toolUse(1, null, 'Bash', { command: 'a' }, 'c1'),
    toolUse(2, 1, 'Bash', { command: 'b' }, 'c2'),
  ];
  const twoCallTurns = parseClaudeTranscript(calls);
  const collapsedAtTwo = renderClaudeTranscriptAnsi(twoCallTurns, { cols: 80, toolCollapseAfter: 2 });
  assert.equal(stripAnsi(collapsedAtTwo.rows.at(-1)), '  Ran 2 shell commands');
});

// --- golden fixtures ---------------------------------------------------

test('golden check: all fixtures under tests/golden/claude-transcript/ match', () => {
  const result = checkAll();
  assert.equal(result.mismatches.length, 0, () => `golden mismatch(es): ${result.mismatches.map((m) => m.name).join(', ')}\n${result.mismatches.map((m) => m.diff).join('\n')}`);
  assert.ok(result.checked >= 3, `expected >= 3 golden fixtures under ${path.relative(process.cwd(), GOLDEN_DIR)}, found ${result.checked}`);
});

// --- gate: no raw envelope/markdown-marker leak into printed rows -------------------------------
//
// Folded into this existing file rather than a new tests/claude-transcript-raw-leak.test.js:
// tests/ is at its test-file-count-lint ceiling (see lint/test-file-count-baseline.json)
// and this test spawns no child process, so tests-integration/ (the spawn-tier escape hatch) is
// not the right home either -- adding test() cases here is exactly the ratchet lint's intended
// escape valve ("grow an existing file, don't proliferate"). If a future change wants this gate
// split into its own file, that's a one-line-reason ceiling-raise chore commit, not
// something bundled into an unrelated change.

function _renderGoldenFixture(name) {
  const jsonlPath = path.join(GOLDEN_DIR, `${name}.jsonl`);
  const records = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const turns = parseClaudeTranscript(records);
  return renderClaudeTranscriptAnsi(turns, { cols: 80, tzOffsetMinutes: 0 });
}

const LEAK_PATTERNS = [
  /^❯ \/\//, /<pasted_content/, /<task-notification/, /<system-reminder/, /<ide_selection/,
  /<bash-(input|stdout|stderr)/,
];

test('envelopes.jsonl leaks nothing except the verbatim agent-message row, and counts the one unknown tag', () => {
  const { rows, stats } = _renderGoldenFixture('envelopes');
  const flat = rows.map(stripAnsi);
  for (const line of flat) {
    if (/^❯ <agent-message/.test(line)) continue; // verbatim by design
    for (const pattern of LEAK_PATTERNS) assert.ok(!pattern.test(line), `${pattern} leaked in: ${line}`);
  }
  assert.deepEqual(stats.unknownEnvelopes, { 'weird-tag': 1 });
});

// The terminal renderer no longer holds its own paste regex -- it
// delegates to public/js/pasted-content.js. Two consequences the old liberal regex got wrong:
//   1. a lookalike opener INSIDE a paste body (`id="1"`, not 4 lowercase hex) is body text and
//      must come through verbatim;
//   2. a BARE closer (no id) is not a wrapper at all, so nothing is stripped.
test('paste wrapper: a lookalike inside the body stays verbatim; a bare closer is not unwrapped', () => {
  const PastedContent = require('../public/js/pasted-content.js');

  const lookalike = '<pasted_content id="ab12">\n'
    + 'see <pasted_content id="1">Read the <b>evidence</b></pasted_content>\n'
    + '</pasted_content id="ab12">';
  const lookalikeFlat = renderClaudeTranscriptAnsi(parseClaudeTranscript([user(1, null, lookalike)]), { cols: 80 })
    .rows.map(stripAnsi).join('\n');
  assert.ok(!lookalikeFlat.includes('<pasted_content id="ab12">'), 'the recognised wrapper must be stripped');
  assert.ok(lookalikeFlat.includes('see <pasted_content id="1">Read the <b>evidence</b></pasted_content>'),
    'a lookalike opener inside the body keeps its line verbatim');

  const bare = '<pasted_content id="ab12">\nhello\n</pasted_content>';
  assert.equal(PastedContent.hasWrapper(bare), false, 'a bare closer is not a wrapper');
  const bareFlat = renderClaudeTranscriptAnsi(parseClaudeTranscript([user(2, null, bare)]), { cols: 80 })
    .rows.map(stripAnsi).join('\n');
  assert.ok(bareFlat.includes('<pasted_content id="ab12">'), 'an unmatched opener is kept as typed text');
  assert.ok(bareFlat.includes('</pasted_content>'), 'a bare closer is kept as typed text');
});

test('markdown-matrix.jsonl leaks no envelope/markdown-marker row and reports no unknown envelopes', () => {
  const { rows, stats } = _renderGoldenFixture('markdown-matrix');
  const flat = rows.map(stripAnsi);
  for (const line of flat) {
    for (const pattern of LEAK_PATTERNS) assert.ok(!pattern.test(line), `${pattern} leaked in: ${line}`);
    assert.ok(!/^#{1,3} /.test(line), `raw heading marker leaked in: ${line}`);
    assert.ok(!/\*\*[^*]+\*\*/.test(line), `raw bold marker leaked in: ${line}`);
    assert.ok(!/```/.test(line), `raw fence marker leaked in: ${line}`);
  }
  assert.deepEqual(stats.unknownEnvelopes, {});
});

test('a table cell wider than the pane wraps inside its column at cols 60', () => {
  const jsonlPath = path.join(GOLDEN_DIR, 'markdown-matrix.jsonl');
  const records = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const turns = parseClaudeTranscript(records);
  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 60, tzOffsetMinutes: 0 });
  const flat = rows.map(stripAnsi);

  // The layout -- not this test -- decides
  // a table's FORM. Ask lib/claude-table-layout.js for it and assert what that form actually draws
  // (bordered -> a box; cards -> bold `Header:` keys with a rule between cards), instead of
  // assuming a box: a table the layout hands to the vertical form draws no border at all.
  const { layoutClaudeTable } = require('../lib/claude-table-layout');
  const cellText = (tokens) => (tokens || [])
    .map((t) => (t.tokens ? cellText(t.tokens) : (t.text != null ? t.text : (t.raw || '')))).join('');
  const tableMarkdown = records
    .flatMap((r) => (Array.isArray(r.message && r.message.content) ? r.message.content : []))
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => b.text)
    .find((text) => text.includes(LONG_DESCRIPTION_CELL));
  const tableToken = require('marked').lexer(tableMarkdown, { gfm: true, breaks: false })
    .find((t) => t.type === 'table');
  const tableInput = {
    header: tableToken.header.map((c) => cellText(c.tokens)),
    rows: tableToken.rows.map((r) => r.map((c) => cellText(c.tokens))),
    align: tableToken.align,
  };

  const form = layoutClaudeTable(tableInput, 60).kind;
  assert.equal(form, 'bordered', `the golden table's form at cols 60 changed to ${form}`);
  const tableRows = flat.filter((l) => l.includes('│'));
  assert.ok(tableRows.length >= 4, `expected a wrapped table (>= 4 rows), got ${tableRows.length}`);
  assert.ok(flat.some((l) => l.includes('┌')), 'table top border present');
  assert.ok(flat.some((l) => l.includes('┘')), 'table bottom border present');
  for (const row of flat) {
    assert.ok(stringCellWidth(row) <= 60, `row exceeds cols 60 (${stringCellWidth(row)} cells): ${row}`);
    assert.ok(!row.endsWith('…'), `row truncated with an ellipsis: ${row}`);
  }
  // Every word of the long description cell survives, in order, across the table's own lines.
  const drawnWords = tableRows.join(' ')
    .replace(/[│┌┐└┘├┤┬┴┼─]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const cellWords = LONG_DESCRIPTION_CELL.split(/\s+/);
  let at = 0;
  for (const word of drawnWords) {
    if (at < cellWords.length && word === cellWords[at]) at += 1;
  }
  assert.equal(at, cellWords.length,
    `the long description cell lost words (stopped at "${cellWords[at]}", ${at}/${cellWords.length} drawn)`);
});

// Word preservation is the whole point of wrap-never-truncate.
// A fixture table (short id / 9-char hash / ~60-word sentence with a hyphenated word / empty cell)
// must keep EVERY source word at every pane width -- nothing behind a "…", nothing chopped off.
const WRAP_TABLE_HEADER = ['id', 'hash', 'note', 'empty'];
const WRAP_TABLE_HASH = 'a1b2c3d4e'; // 9 chars: wider than the smallest pane column, still one word
const WRAP_TABLE_SENTENCE = 'the quick brown fox jumps over a lazy dog and then the dog runs back to '
  + 'the pen where a run-time check waits for the next step of the plan and the plan says wrap this '
  + 'long cell text at the pane width so no word is lost when the table is drawn narrow';
const WRAP_TABLE_MD = [
  `| ${WRAP_TABLE_HEADER.join(' | ')} |`,
  '| --- | --- | --- | --- |',
  `| r1 | ${WRAP_TABLE_HASH} | ${WRAP_TABLE_SENTENCE} |  |`,
].join('\n');

const _tableRowWords = (row) => String(row)
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
  .replace(/[│┌┐└┘├┤┬┴┼─]/g, ' ')
  .split(/\s+/)
  .filter(Boolean);

test('every word of a wrapped table survives -- no truncation at any pane width', () => {
  const expectedWords = [
    ...WRAP_TABLE_HEADER,
    'r1',
    WRAP_TABLE_HASH,
    ...WRAP_TABLE_SENTENCE.split(/\s+/),
  ].sort();
  // The long hash is the only word wider than the narrowest column; keep the rest short so no
  // hard break ever splits a word (a split word is a lost word for this check).
  assert.ok(WRAP_TABLE_SENTENCE.split(/\s+/).every((w) => w.length <= 8),
    'fixture words must be <= 8 chars so the check is about words, not about mid-word hard breaks');
  for (const cols of [40, 60, 80, 120, 196]) {
    const marked = require('marked');
    const rows = emitMarkdownRows(WRAP_TABLE_MD, cols, { markdown: marked, style: MD_STYLE });

    // The layout decides the FORM --
    // `bordered` while every cell wraps inside 4 lines and the box fits cols - 4, `cards` (stacked
    // bold `Header:` keys, a rule between cards) otherwise. This fixture crosses that line between
    // 80 and 120, so assert what each form actually draws rather than that a box is always there.
    const { layoutClaudeTable } = require('../lib/claude-table-layout');
    const cellText = (tokens) => (tokens || [])
      .map((t) => (t.tokens ? cellText(t.tokens) : (t.text != null ? t.text : (t.raw || '')))).join('');
    const token = marked.lexer(WRAP_TABLE_MD, { gfm: true, breaks: false }).find((t) => t.type === 'table');
    const layout = layoutClaudeTable({
      header: token.header.map((c) => cellText(c.tokens)),
      rows: token.rows.map((r) => r.map((c) => cellText(c.tokens))),
      align: token.align,
    }, cols);
    const tableRows = rows.filter((l) => l.includes('│'));

    if (layout.kind === 'bordered') {
      assert.ok(rows.some((l) => l.includes('┌')) && rows.some((l) => l.includes('┘')),
        `cols ${cols}: a bordered table draws its box`);
      assert.ok(tableRows.length >= 3, `cols ${cols}: expected header + wrapped body rows, got ${tableRows.length} row(s)`);
    } else {
      assert.equal(layout.kind, 'cards');
      assert.ok(!rows.some((l) => l.includes('┌') || l.includes('┘')), `cols ${cols}: cards draw no box`);
      for (const label of WRAP_TABLE_HEADER) {
        assert.ok(rows.some((l) => l.includes(`\x1b[1m${label}:\x1b[22m`)),
          `cols ${cols}: no bold "${label}:" card label`);
      }
      // A rule BETWEEN cards only -- never before the first, never after the last, so a one-row
      // table draws none.
      const rule = '─'.repeat(Math.min(cols - 1, 40));
      const rules = rows.filter((l) => stripAnsi(l).trim() === rule);
      assert.equal(rules.length, Math.max(0, layout.rows.length - 1),
        `cols ${cols}: expected ${Math.max(0, layout.rows.length - 1)} rule(s) between cards, got ${rules.length}`);
    }

    for (const row of rows) {
      assert.ok(stringCellWidth(row) <= cols, `cols ${cols}: row is ${stringCellWidth(row)} cells: ${stripAnsi(row)}`);
      assert.ok(!stripAnsi(row).endsWith('…'), `cols ${cols}: row truncated with an ellipsis: ${stripAnsi(row)}`);
    }

    // Every source word survives as a multiset, in whichever form the layout chose: bounded rows
    // carry the header words bare, cards carry them as the `Header:` label of their own line.
    const drawnWords = (layout.kind === 'bordered' ? tableRows : rows)
      .flatMap(_tableRowWords)
      .map((word) => word.replace(/:$/, ''))
      .sort();
    assert.deepEqual(drawnWords, expectedWords,
      `cols ${cols}: table words changed (missing: ${expectedWords.filter((w) => !drawnWords.includes(w)).join(',')})`);
  }
});

// A span that wraps inside a cell must be closed before the next "│" -- otherwise the
// cell border (and the cell beside it) is painted in the span's colour/weight and the box looks
// broken. The old check asserted one literal byte string (`\x1b[22;23;29;39m`, the retired
// SPAN_OFF) in front of every border, which only held while the emitter appended a blanket closer
// to each cell; this replays the row's SGR stream instead and asserts the STATE at every border,
// so it keeps holding when a span is spread over several drawn rows (the layout, not the
// emitter, now decides where a cell's lines break).
//
// Attribute state: `0` resets everything, `1`/`22` bold, `3`/`23` italic, `9`/`29` strike,
// `38;5;n` / `38;2;r;g;b` / `30..37` / `90..97` select a foreground colour, `39` restores the
// default. Returns the state at every "│" in the row, in order.
const CLOSED_ATTRS = Object.freeze({ bold: false, italic: false, strike: false, fg: null });
function statesAtBorders(row) {
  const state = { ...CLOSED_ATTRS };
  const out = [];
  const scanner = /\x1b\[([0-9;]*)m|([\s\S])/g;
  for (let m; (m = scanner.exec(row)); ) {
    if (m[1] === undefined) {
      if (m[2] === '│') out.push({ ...state });
      continue;
    }
    const codes = m[1] === '' ? [0] : m[1].split(';').map(Number);
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 0) Object.assign(state, CLOSED_ATTRS);
      else if (code === 1) state.bold = true;
      else if (code === 22) state.bold = false;
      else if (code === 3) state.italic = true;
      else if (code === 23) state.italic = false;
      else if (code === 9) state.strike = true;
      else if (code === 29) state.strike = false;
      else if (code === 39) state.fg = null;
      else if (code === 38) {
        const mode = codes[i + 1];
        if (mode === 5) { state.fg = `38;5;${codes[i + 2]}`; i += 2; } else if (mode === 2) {
          state.fg = `38;2;${codes.slice(i + 2, i + 5).join(';')}`; i += 4;
        } else state.fg = String(code);
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) state.fg = String(code);
    }
  }
  return out;
}

test('every cell border is drawn with no attribute left open, even mid-span wraps', () => {
  const render = (cell) => emitMarkdownRows(
    ['| label | note |', '| --- | --- |', `| ${cell} | tail |`].join('\n'),
    40, { markdown: require('marked'), style: MD_STYLE },
  ).filter((row) => row.includes('│'));

  // Each of these wraps over two drawn rows at cols 40 (the cell column lands at 25 cells), so the
  // border check below is exercised mid-span, not just at a span boundary.
  for (const [tag, cell, words] of [
    ['bold', `**${'bold text that is long enough to wrap'}**`, /\bbold\b|\bwrap\b/],
    ['italic', `*${'italic text that is long enough to wrap'}*`, /\bitalic\b|\bwrap\b/],
  ]) {
    const tableRows = render(cell);
    assert.equal(tableRows.filter((row) => words.test(stripAnsi(row))).length, 2,
      `${tag}: expected the cell to wrap over two rows, got: ${tableRows.map(stripAnsi).join(' / ')}`);
    for (const row of tableRows) {
      assert.ok(!stripAnsi(row).includes('…'), `${tag}: row truncated: ${stripAnsi(row)}`);
      assert.ok(stringCellWidth(row) <= 40, `${tag}: row is ${stringCellWidth(row)} cells: ${stripAnsi(row)}`);
      const states = statesAtBorders(row);
      assert.ok(states.length >= 3, `${tag}: not a bordered table row: ${JSON.stringify(row)}`);
      for (const state of states) {
        assert.deepEqual(state, CLOSED_ATTRS,
          `${tag}: an attribute is still open when "│" is drawn: ${JSON.stringify(row)}`);
      }
    }
    // The span really is open on at least one of these rows -- otherwise the check above would be
    // vacuous (a "│" outside any span is trivially clean).
    assert.ok(tableRows.some((row) => /\x1b\[(1|3)m/.test(row)), `${tag}: no span was ever opened`);
  }

  // wrap-ansi has no closer for an EXTENDED colour selector (`38;5;n`), so on its own a coloured span
  // that wraps would ride across the border into the next column. The live screen never does that
  // (painted-rows census: bordered rows with a 256-colour span close it before
  // every border), and lib/claude-table-layout.js `carryExtendedColour` closes it at the break and
  // re-opens it on the next line exactly as wrap-ansi does for bold/italic/strike -- so the invariant
  // is the same one for a code span, and the pinned rows below are what a regression would change.
  const codeRows = render('`code text that is long enough to wrap`');
  // (only the rows that carry a "│": the box's own top/bottom border uses ┌┬┐/└┴┘ and its middle
  // rule uses ┼, so those are not in this list)
  assert.deepEqual(codeRows, [
    '  │           label           │ note │',
    '  │ \x1b[38;5;180mcode text that is long \x1b[39m   │ tail │\x1b[0m',
    '  │ \x1b[38;5;180menough to wrap\x1b[39m            │      │\x1b[0m',
  ]);
  for (const row of codeRows) {
    for (const state of statesAtBorders(row)) {
      assert.deepEqual(state, CLOSED_ATTRS, `code: an attribute is still open when "│" is drawn: ${JSON.stringify(row)}`);
    }
  }
  // Two spans in one wrapping cell: the carry re-opens only the span that was open at the break.
  const twoSpanRows = render('`one` plain `two words that wrap here` end');
  assert.deepEqual(twoSpanRows.slice(1), [
    '  │ \x1b[38;5;180mone\x1b[39m plain \x1b[38;5;180mtwo words that \x1b[39m │ tail │\x1b[0m',
    '  │ \x1b[38;5;180mwrap here\x1b[39m end             │      │\x1b[0m',
  ]);
  for (const row of twoSpanRows) {
    for (const state of statesAtBorders(row)) {
      assert.deepEqual(state, CLOSED_ATTRS, `two spans: an attribute is still open when "│" is drawn: ${JSON.stringify(row)}`);
    }
  }
});

test('the renderer source no longer references renderMarkdownTextBlock or stripMarkdownInline', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'claude-transcript-terminal-renderer.js'), 'utf8');
  assert.ok(!source.includes('renderMarkdownTextBlock'), 'renderMarkdownTextBlock must not be referenced');
  assert.ok(!source.includes('stripMarkdownInline'), 'stripMarkdownInline must not be referenced');
});

// --- redraw list-item blocks ---
// A list item renders EVERY block, in source order, at the item's content
// column (marker column + marker width: 5 under `1. `, 4 under `- `). Before
// this change `emitListItem` kept one inline run per item -- a lead paragraph
// followed by a nested list and a tail paragraph rendered only the tail, on
// the marker line -- and nested blocks were indented by depth
// (`2 + 2 * (depth + 1)`), one column short under an ordered marker.

// The 4 bullet-only fixtures' rows were captured from the pre-change emitter
// and are hard-coded here: the point is that `- ` output does not move
// (c = 2 + 2 = 4 = today's depth-derived column).
test('bullet lists render byte-identically to before the content-column change', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  // nested bullets
  assert.deepEqual(mdRows('- a\n  - b\n    - c'), ['  - a', '    - b', '      - c']);
  // a loose bullet list (blank lines between single-paragraph items)
  assert.deepEqual(mdRows('- first\n\n- second'), ['  - first', '  - second']);
  // a task list
  assert.deepEqual(mdRows('- [ ] t\n- [x] u'), ['  - [ ] t', '  - [x] u']);
  // a bullet item containing a fenced code block
  assert.deepEqual(mdRows('- item\n  ```\n  code here\n  ```'), ['  - item', '    code here']);
});

test('a `space` token between an item\'s blocks draws exactly one blank row', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  // Pre-change this shape rendered `['  - item', '    code here']`: each block was walked
  // separately, so the item's own `space` token never reached the collapse rule. Routing the
  // whole item through that rule honours the source blank (Claude draws it).
  assert.deepEqual(mdRows('- item\n\n  ```\n  code here\n  ```'), ['  - item', '', '    code here']);
  // ...and it is never leading: no blank between the marker line and its first block.
  assert.deepEqual(mdRows('- item\n  ```\n  code here\n  ```'), ['  - item', '    code here']);
});

test('an ordered item renders its lead paragraph, nested list, blank and tail paragraph', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    '1. **A:** lead text:\n   - x one\n   - y two\n\n   Tail paragraph.\n2. Second item.',
    80, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  assert.deepEqual(rows, [
    '  1. A: lead text:',
    '     - x one',
    '     - y two',
    '',
    '     Tail paragraph.',
    '  2. Second item.',
  ]);
  // The lead paragraph is really styled (only SGR was stripped) and the tail
  // really is the tail -- the pre-change emitter printed the tail on the
  // marker line and dropped the lead entirely.
  assert.ok(rows[0].includes('A: lead text:'), 'marker line carries the LEAD paragraph');
  assert.ok(!rows[0].includes('Tail'), 'the tail paragraph never rides the marker line');
});

test('an ordered item\'s child sits at col 5 and wraps to col 7', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    '3. Migration:\n   - You: ' + 'word '.repeat(20),
    60, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  assert.equal(rows[0], '  3. Migration:');
  assert.ok(rows[1].startsWith('     - You: '), `child marker at col 5: ${JSON.stringify(rows[1])}`);
  assert.ok(rows.length > 2, 'the child text wraps at cols 60');
  for (const row of rows.slice(2)) {
    assert.ok(row.startsWith('       ') && !row.startsWith('        '),
      `wrap continuation at col 7: ${JSON.stringify(row)}`);
  }
});

test('a loose bullet item renders both paragraphs, the second at col 4 after one blank', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    '- First para.\n\n  Second para.\n- Next.',
    80, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  assert.deepEqual(rows, ['  - First para.', '', '    Second para.', '  - Next.']);
});

test('a later `text` token renders like a paragraph (nothing dropped, source order)', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    '- a\n  ```\n  x\n  ```\n  tail',
    80, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  // The pre-change emitter overwrote `a` with `tail` (last text token wins) and printed `tail` first.
  assert.deepEqual(rows, ['  - a', '    x', '    tail']);
});

test('a task item keeps `[ ]`/`[x]` on the marker line, tight and loose', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  // tight: marked emits the checkbox as its own item token
  assert.deepEqual(mdRows('- [x] done'), ['  - [x] done']);
  // loose: the checkbox rides the lead paragraph's inline tokens
  const loose = mdRows('- [ ] task one\n\n  tail');
  assert.equal(loose[0], '  - [ ] task one', 'checkbox stays on the marker line');
  assert.equal(loose[1], '', 'the source blank survives between the two paragraphs');
  assert.equal(loose[2], '    tail', 'the tail paragraph sits at the marker content column (col 4), not after the checkbox');
});

test('top-level blocks and blockquotes keep their old spacing and prefixes', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    '# h\n\npara\n\n> q one\n>\n> q two\n\n- l',
    80, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  assert.deepEqual(rows, [
    '  h',
    '',
    '  para',
    '',
    '│   q one',
    '│ ',
    '│   q two',
    '',
    '  - l',
  ]);
});

// --- a Markdown link renders exactly as Claude Code renders it -----------------------
//
// The re-render must print what Claude Code's own terminal renderer prints, read from the
// installed binary (2.1.332) the same way a synthetic commit read the table layout. The defect:
// CTM drew a bare e-mail autolink as `addr (mailto:addr)` while Claude draws `addr` alone, so
// the seam proof found no twin for that row. Fixtures are made-up addresses at example.com.

test('a bare e-mail autolink renders as the address alone (no `(mailto:…)`)', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    'write to someone@example.com today',
    80, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  // Old code printed `  write to someone@example.com (mailto:someone@example.com) today`.
  assert.deepEqual(rows, ['  write to someone@example.com today']);
});

test('an explicit mailto link prints the address without the `mailto:` prefix', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  // A named mailto link: Claude keeps the label, then the bare address.
  assert.deepEqual(mdRows('Contact [Sales](mailto:sales@example.com) now'),
    ['  Contact Sales (sales@example.com) now']);
  // The dominant real-world shape (`[addr](mailto:addr)`): label === address -> address alone.
  assert.deepEqual(mdRows('mail [help@example.com](mailto:help@example.com) please'),
    ['  mail help@example.com please']);
});

test('a label that is `http://`/`https://` + the href renders as the href alone', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  // Claude's cci(): label === href || label === 'http://'+href || label === 'https://'+href -> href.
  assert.deepEqual(mdRows('[http://example.com](example.com)'), ['  example.com']);
  assert.deepEqual(mdRows('[https://example.com](example.com)'), ['  example.com']);
});

test('a link/image title is appended as ` ("title")`', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  assert.deepEqual(mdRows('see [docs](https://example.com/x "Guide")'),
    ['  see docs (https://example.com/x) ("Guide")']);
  assert.deepEqual(mdRows('![alt](https://example.com/i.png "Pic")'),
    ['  alt (https://example.com/i.png "Pic")']);
});

test('an image with no alt text and no title renders as its url alone', () => {
  const marked = require('marked');
  const rows = emitMarkdownRows(
    '![](https://example.com/i.png)',
    80, { markdown: marked, style: MD_STYLE },
  ).map(stripAnsi);
  // Old code printed `   (https://example.com/i.png)` (empty alt, then the href).
  assert.deepEqual(rows, ['  https://example.com/i.png']);
});

test('the link shapes Claude renders unchanged keep their current text', () => {
  const marked = require('marked');
  const mdRows = (md) => emitMarkdownRows(md, 80, { markdown: marked, style: MD_STYLE }).map(stripAnsi);
  // Named link: `label (href)` in both renderers -- must not regress to something else.
  assert.deepEqual(mdRows('see [the docs](https://example.com/page) here'),
    ['  see the docs (https://example.com/page) here']);
  // label === href (named, bare URL, <url> autolink): the text alone, unchanged.
  assert.deepEqual(mdRows('[https://example.com/x](https://example.com/x)'), ['  https://example.com/x']);
  assert.deepEqual(mdRows('bare https://example.com/x link'), ['  bare https://example.com/x link']);
  assert.deepEqual(mdRows('<https://example.com/x>'), ['  https://example.com/x']);
  // www autolink: Claude prints `www.example.com (http://www.example.com)` -- href has a scheme.
  assert.deepEqual(mdRows('www.example.com here'), ['  www.example.com (http://www.example.com) here']);
  // Image with alt text: `alt (href)`, unchanged.
  assert.deepEqual(mdRows('![alt](https://example.com/i.png)'), ['  alt (https://example.com/i.png)']);
});
