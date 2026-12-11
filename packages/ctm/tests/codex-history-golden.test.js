// Golden end-to-end fidelity: a comprehensive Codex rollout (every record type)
// parsed by the REAL importer (parseCodexJsonlIntoMessages) and rendered by the
// synthesizer, pinned to an exact native-styled layout. This is the "golden
// frame" — it locks the full rollout→terminal contract so an unintended styling
// or parsing regression fails loudly, and a deliberate change updates the golden.
//
// Layout is asserted via stripAnsi (robust); colors are spot-checked separately
// (soft) so a palette tweak doesn't require re-baselining the whole layout.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { parseCodexJsonlIntoMessages } = require('../lib/session-history');
const { renderCodexHistoryAnsi, _internal } = require('../lib/codex-history-terminal-renderer');

const L = (o) => JSON.stringify(o);
const stripAnsi = (t) => String(t).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

// One rollout exercising every kind the synthesizer renders.
const ROLLOUT = [
  L({ timestamp: '2026-06-09T10:00:00Z', type: 'session_meta', payload: { id: 'thread-1', cwd: '/repo', originator: 'codex-tui', cli_version: '0.132.0' } }),
  L({ timestamp: '2026-06-09T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'Fix the failing wrap test and explain why it broke.' } }),
  L({ timestamp: '2026-06-09T10:00:02Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'The wrapper double-counted whitespace; I will rewrite it to be width-aware.' }], content: [] } }),
  L({ timestamp: '2026-06-09T10:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'rg -n wrapToWidth lib', workdir: '/repo' }) } }),
  L({ timestamp: '2026-06-09T10:00:04Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'lib/x.js:42: function wrapToWidth(text, cols) {', metadata: { exit_code: 0, duration_seconds: 0.2 } }) } }),
  L({ timestamp: '2026-06-09T10:00:05Z', type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', call_id: 'c2', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: lib/x.js\n@@\n-  return text\n+  return wrapped\n*** End Patch' }) } }),
  L({ timestamp: '2026-06-09T10:00:06Z', type: 'response_item', payload: { type: 'web_search_call', action: { query: 'ratatui synchronized output mode' } } }),
  L({ timestamp: '2026-06-09T10:00:07Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed: the wrapper now preserves internal whitespace and only breaks at width.' }] } }),
].join('\n');

// The pinned golden layout (stripAnsi, 80 cols). Update DELIBERATELY when the
// native styling is intentionally changed.
const GOLDEN_LAYOUT = [
  '› Fix the failing wrap test and explain why it broke.',
  '',
  '',
  'thinking',
  '  The wrapper double-counted whitespace; I will rewrite it to be width-aware.',
  '',
  '⚙ exec_command',
  '  rg -n wrapToWidth lib',
  '  ⎿ lib/x.js:42: function wrapToWidth(text, cols) {',
  '  200ms',
  'update lib/x.js  +1 -1',
  '-  return text',
  '+  return wrapped',
  '',
  '🔎 ratatui synchronized output mode',
  '• Fixed: the wrapper now preserves internal whitespace and only breaks at width.',
];

function render() {
  const msgs = [];
  parseCodexJsonlIntoMessages(ROLLOUT, msgs);
  return { msgs, out: renderCodexHistoryAnsi(msgs, { cols: 80, cliVersion: '0.132.0' }) };
}

test('golden: comprehensive rollout renders the pinned native-styled layout', () => {
  const { out } = render();
  const lines = stripAnsi(out.ansi).replace(/\r\n$/, '').split('\r\n');
  assert.deepEqual(lines, GOLDEN_LAYOUT);
});

test('golden: every kind is present, no fallback, version recognized', () => {
  const { out } = render();
  for (const k of ['user', 'reasoning', 'tool_call', 'tool_result', 'patch', 'web_search', 'assistant']) {
    assert.ok(out.kindsSeen.includes(k), `kind ${k} rendered`);
  }
  assert.equal(out.fellBack, false, 'no fallback for a fully-known rollout');
  assert.equal(out.versionKnown, true, '0.132.0 is a recognized style-table version');
});

test('golden: color spot-checks (soft — palette, not layout)', () => {
  const { out } = render();
  const { SGR } = _internal;
  const raw = out.ansi;
  // user prompt: bold + cyan
  assert.ok(raw.includes(`\x1b[${SGR.bold};${SGR.fgCyan}m› `) || raw.includes('\x1b[1;36m› '), 'user prompt is bold cyan');
  // assistant bullet: green
  assert.ok(raw.includes('\x1b[32m• ') , 'assistant bullet is green');
  // diff add line green, del line red
  assert.ok(raw.includes('\x1b[32m+  return wrapped') || /\x1b\[32m\+/.test(raw), 'added diff line green');
  assert.ok(raw.includes('\x1b[31m-  return text') || /\x1b\[31m-/.test(raw), 'removed diff line red');
});

test('golden: deterministic + width-bounded', () => {
  const a = render().out;
  const b = render().out;
  assert.equal(a.ansi, b.ansi, 'byte-identical across renders');
  for (const l of stripAnsi(a.ansi).split('\r\n')) {
    assert.ok(_internal.strWidth(l) <= 80, `line within 80 cells: "${l}"`);
  }
});

test('golden: kill switch parity — the importer kept structured kinds (sanity)', () => {
  // If structured capture were off, the rollout would collapse to user/assistant
  // text only; this guards that the golden fixture exercises the structured path.
  const { msgs } = render();
  const kinds = new Set(msgs.map((m) => (m.metadata && m.metadata.kind) || m.role));
  assert.ok(kinds.has('reasoning') && kinds.has('tool_call') && kinds.has('patch'), 'structured kinds present in parsed messages');
});
