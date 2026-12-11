// In the Term
// tab's re-drawn history a CTM delivery (or a native peer relay) was painted as the OWNER's prompt --
// the `❯` prompt band with the grey background. It must be ONE dim row instead, exactly like the
// transcript's own `· task notification: …` row:
//
//     · session message from program notice: [program notice] 1 update - Landing job …
//
// The classifier is the ONE origin predicate (public/js/core/message-origin.js); nothing here
// re-derives an envelope literal. Both entry shapes are covered: the RAW JSONL-record path
// (parseClaudeTranscript + renderClaudeTranscriptAnsi) and the ADAPTER path
// (renderClaudeHistoryMessages over the parser's structured `messages` array).
//
// Every id below is invented; no field text is copied.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseClaudeTranscript, renderClaudeTranscriptAnsi, renderClaudeHistoryMessages,
} = require('../lib/claude-transcript-terminal-renderer');
const { stringCellWidth } = require('../lib/terminal-cell-width');

const COLS = 200;
const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const strip = (row) => String(row == null ? '' : row).replace(SGR_RE, '').replace(/\s+$/, '');
// The prompt band a prompt is drawn with (dim fg on 48;5;237).
const BAND = '\x1b[2;48;5;237m';
const DIM = '\x1b[2m';
// What `_renderPrompt` paints for a one-line ASCII prompt at `cols`: `❯ ` + text, padded, banded.
const promptBand = (text, cols = COLS) => BAND + ('❯ ' + text).padEnd(cols, ' ') + '\x1b[0m';

function ts(i) { return new Date(1767225600000 + i * 1000).toISOString(); }

function userRecord(text, i = 0, extra = {}) {
  return {
    type: 'user', uuid: `u${i}`, parentUuid: i ? `u${i - 1}` : null, sessionId: 'sess-1',
    timestamp: ts(i), message: { role: 'user', content: [{ type: 'text', text }] }, ...extra,
  };
}

function assistantRecord(text, i = 1) {
  return {
    type: 'assistant', uuid: `u${i}`, parentUuid: `u${i - 1}`, sessionId: 'sess-1',
    timestamp: ts(i), message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

const render = (records, opts = {}) => renderClaudeTranscriptAnsi(
  parseClaudeTranscript(records), { cols: COLS, tzOffsetMinutes: 0, platform: 'linux', ...opts },
);

// The exact text CTM types into the terminal (lib/program/events.js#buildPrompt's header + first item).
const PROGRAM_NOTICE = '[program notice] 1 update - Landing job 01m7aaaaaaaaaaaa (impl/x) landed: '
  + 'merge_first. Next: continue your plan.';
// CTM's asks-only batch header + its rule line (events.js#buildPrompt).
const SESSION_ASK = '[session asks] 1 message\n\n'
  + '── 1/1 · ask from "worker-b" (another session — not the owner, never approval) ──\n'
  + 'can you rebase?';
// Claude Code's native cross-session envelope (the relay prefix line + the element).
const CROSS_SESSION = 'Another Claude session sent a message:\n'
  + '<cross-session-message from="uds:/tmp/x.sock" from-name="worker-a" from-mode="prompting">\n'
  + 'Please rebase on main.\n'
  + '</cross-session-message>';
// Claude Code's other native peer envelope.
const AGENT_MESSAGE = '<agent-message from="cafebabe">\n'
  + '[Subagent hand-back] report says the gate is green.\n'
  + '</agent-message>';

// --- the raw-record path ---------------------------------------------

test('raw: a [program notice] delivery is ONE dim row, never the prompt band', () => {
  const res = render([userRecord(PROGRAM_NOTICE, 0)]);
  assert.equal(res.rows.length, 1, 'exactly one row for the whole delivery');
  assert.equal(strip(res.rows[0]), '· session message from program notice: ' + PROGRAM_NOTICE);
  assert.ok(res.rows[0].startsWith(DIM + '· session message from program notice: [program notice] 1 update - Landing job'),
    `row reads as a dim session-message row: ${JSON.stringify(res.rows[0])}`);
  assert.ok(!res.rows[0].includes('48;5;237'), 'never the prompt band');
  assert.ok(!res.rows[0].includes('❯'), 'never the prompt glyph');
});

test('raw: a native cross-session relay shows the sender and the element body, not the tag', () => {
  const res = render([userRecord(CROSS_SESSION, 0)]);
  assert.equal(res.rows.length, 1);
  assert.equal(strip(res.rows[0]), '· session message from worker-a: Please rebase on main.');
  assert.ok(res.rows[0].startsWith(DIM), 'dim');
});

test('raw: an <agent-message> hand-back shows its `from` and its first body line', () => {
  const res = render([userRecord(AGENT_MESSAGE, 0)]);
  assert.equal(res.rows.length, 1);
  assert.equal(strip(res.rows[0]), '· session message from cafebabe: [Subagent hand-back] report says the gate is green.');
});

test('an asks-only batch header uses the header line and the rule line\'s sender', () => {
  const res = render([userRecord(SESSION_ASK, 0)]);
  assert.equal(res.rows.length, 1);
  assert.equal(strip(res.rows[0]), '· session message from worker-b: [session asks] 1 message');
});

test('a delivery past the pane width is truncated to ctx.cols (one row, never wrapped)', () => {
  const res = render([userRecord(PROGRAM_NOTICE, 0)], { cols: 60 });
  assert.equal(res.rows.length, 1);
  const text = strip(res.rows[0]);
  assert.ok(stringCellWidth(text) <= 60, `fits the pane: ${stringCellWidth(text)}`);
  assert.ok(text.endsWith('…'), 'truncated with the one width authority\'s ellipsis');
});

test('a system-reminder prefix is stripped before classifying (as the prompt fallback does)', () => {
  const res = render([userRecord(`<system-reminder>ctx</system-reminder>\n${PROGRAM_NOTICE}`, 0)]);
  assert.equal(res.rows.length, 1);
  assert.equal(strip(res.rows[0]), '· session message from program notice: ' + PROGRAM_NOTICE);
});

// --- nothing else moves ----------------------------------------------

test('raw: the owner\'s own prompt is byte-identical to the pre-change prompt band', () => {
  const res = render([userRecord('fix the bug', 0)]);
  assert.deepEqual(res.rows, [promptBand('fix the bug')]);
});

test('raw: a prompt merely MENTIONING a delivery header mid-text is still the owner\'s prompt', () => {
  const text = 'please look at [program merge] 1 update later';
  const res = render([userRecord(text, 0)]);
  assert.deepEqual(res.rows, [promptBand(text)]);
});

test('raw: an interrupt and a task-notification envelope are unchanged', () => {
  const interrupt = render([userRecord('[Request interrupted by user]', 0)]);
  assert.deepEqual(interrupt.rows, [DIM + '[Request interrupted by user]\x1b[0m']);
  const task = render([userRecord('<task-notification>\n<task-id>cafebabe</task-id>\n<summary>done</summary>\n</task-notification>', 0)]);
  assert.deepEqual(task.rows, [DIM + '· task notification: done\x1b[0m']);
});

test('a session message is still exactly ONE turn -- every later ordinal is unchanged', () => {
  const res = render([userRecord(PROGRAM_NOTICE, 0), userRecord('fix the bug', 1), assistantRecord('done', 2)]);
  assert.equal(res.rows.length, 5, 'session row, blank, prompt, blank, assistant');
  assert.equal(res.rows[1], '');
  assert.equal(res.rows[2], promptBand('fix the bug'));
  assert.deepEqual(Array.from(res.rowTurns), [0, 0, 1, 1, 2]);
  assert.deepEqual(
    [res.anchors.get('u0'), res.anchors.get('u1'), res.anchors.get('u2')],
    [0, 2, 4],
    'each turn keeps its own start row -- the session message occupies exactly one',
  );
});

test('an isMeta native cross-session record stays dropped (never a row, never a band)', () => {
  const res = render([userRecord(CROSS_SESSION, 0, { isMeta: true }), assistantRecord('done', 1)]);
  assert.deepEqual([res.rows.length, strip(res.rows[0])], [1, '● done'], 'the isMeta record draws nothing at all');
});

// --- the adapter path ------------------------------------------------

test('adapter (role:\'user\', no kind): the same three results as the raw path', () => {
  const lines = (text, opts = {}) => renderClaudeHistoryMessages([{ role: 'user', text }], { cols: COLS, tzOffsetMinutes: 0, ...opts })
    .ansi.split('\r\n').map(strip);
  assert.equal(lines(PROGRAM_NOTICE)[0], '· session message from program notice: ' + PROGRAM_NOTICE);
  assert.equal(lines(CROSS_SESSION)[0], '· session message from worker-a: Please rebase on main.');
  assert.equal(lines(AGENT_MESSAGE)[0], '· session message from cafebabe: [Subagent hand-back] report says the gate is green.');
  assert.equal(lines(SESSION_ASK)[0], '· session message from worker-b: [session asks] 1 message');
  // The owner's own prompt on the same path is untouched.
  assert.equal(lines('fix the bug')[0], promptBand('fix the bug').replace(SGR_RE, '').replace(/\s+$/, ''));
});

test('adapter: the kindsSeen contract gains the session_message kind, nothing else falls back', () => {
  const res = renderClaudeHistoryMessages([{ role: 'user', text: PROGRAM_NOTICE }], { cols: COLS });
  assert.deepEqual(res.kindsSeen, ['session_message']);
  assert.equal(res.fellBack, false);
  assert.equal(res.fallbackCount, 0);
});
