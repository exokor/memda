'use strict';
// Perf fix: bound the synthesized Codex history a snapshot carries, so the CLIENT doesn't
// xterm-write + reflow a huge blob synchronously on every fp change (new output / rows-flap /
// width change). A very large composed history is re-applied by the client on each reflow, which
// blocks the main thread (typed input never echoes, since Codex has no local-echo fallback).
// capHistoryAnsiLines keeps only the most-RECENT N lines.
//
// Correctness invariants pinned here:
//   - under the cap → returned unchanged (capped:false); below-cap sessions are untouched;
//   - over the cap → keep the TAIL (most-recent N lines), drop the OLDEST (older scrollback stays
//     in the Conversation view; the de-dup tail-anchor in composeCodexHistorySnapshot uses the
//     history TAIL, which we preserve, so trimming downstream is unaffected);
//   - a slice that starts mid-SGR gets a leading \x1b[0m reset so it renders clean;
//   - a trailing newline is preserved (history must end in a newline so it doesn't merge with the
//     viewport when composed).

const { test } = require('node:test');
const assert = require('node:assert');
const { capHistoryAnsiLines } = require('../lib/codex-rollout-snapshot');

const lines = (...l) => l.join('\n') + '\n';
const crlf = (...l) => l.join('\r\n') + '\r\n';
const stripAnsi = (text) => String(text || '')
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

test('under the cap → unchanged, capped:false', () => {
  const hist = lines('• ran a tool', 'printed output', '› ready');
  const out = capHistoryAnsiLines(hist, 1000);
  assert.strictEqual(out.ansi, hist, 'below-cap history must pass through byte-identical');
  assert.strictEqual(out.capped, false);
  assert.strictEqual(out.lineCount, 3);
});

test('over the cap → keeps the most-recent N lines (tail preserved), drops the oldest', () => {
  const hist = lines('old 1', 'old 2', 'old 3', 'keep A', 'keep B');
  const out = capHistoryAnsiLines(hist, 2);
  assert.strictEqual(out.capped, true);
  assert.strictEqual(out.lineCount, 2);
  // tail kept, oldest dropped
  assert.ok(out.ansi.includes('keep A') && out.ansi.includes('keep B'), 'must keep the newest lines');
  assert.ok(!out.ansi.includes('old 1') && !out.ansi.includes('old 3'), 'must drop the oldest lines');
});

test('over-cap output starts with an SGR reset and preserves the trailing newline', () => {
  const hist = lines('a', 'b', 'c');
  const out = capHistoryAnsiLines(hist, 1);
  assert.ok(out.ansi.startsWith('\x1b[0m'), 'slice must reset SGR so mid-color slices render clean');
  assert.ok(out.ansi.endsWith('\n'), 'trailing newline must be preserved (else history merges into the viewport)');
  // Output normalizes row separators to CRLF (terminal-correct; see the staircase regression below).
  assert.strictEqual(out.ansi, '\x1b[0m' + 'c' + '\r\n');
});

test('empty / null history → empty, not capped', () => {
  for (const v of ['', null, undefined]) {
    const out = capHistoryAnsiLines(v, 1000);
    assert.strictEqual(out.ansi, '');
    assert.strictEqual(out.capped, false);
    assert.strictEqual(out.lineCount, 0);
  }
});

test('non-positive / missing maxLines → no cap', () => {
  const hist = lines('a', 'b', 'c', 'd');
  for (const m of [0, -5, undefined, NaN]) {
    const out = capHistoryAnsiLines(hist, m);
    assert.strictEqual(out.ansi, hist, 'maxLines<=0 must not trim');
    assert.strictEqual(out.capped, false);
  }
});

test('REGRESSION: over-cap output preserves CRLF row separators (no bare-LF staircase)', () => {
  // The real producer (renderCodexHistoryAnsi) joins rows with CRLF, because the
  // browser xterm has convertEol=false — a bare LF moves the cursor DOWN without a
  // carriage return, so each row starts where the previous one ended (a progressive
  // right-shift "staircase"). When the history exceeds the line cap, capHistoryAnsiLines
  // re-split + re-joined with bare '\n', stripping every CR and baking that staircase
  // into the persisted snapshot — unfixable by reflow/refresh (replays the same bytes).
  const hist = crlf('old 1', 'old 2', 'old 3', 'keep A', 'keep B');
  const out = capHistoryAnsiLines(hist, 2);
  assert.strictEqual(out.capped, true);
  assert.ok(out.ansi.includes('keep A\r\nkeep B'), 'kept rows must remain CRLF-separated');
  assert.ok(!/[^\r]\n/.test(out.ansi), 'no bare LF (every newline must be preceded by CR)');
  assert.ok(out.ansi.endsWith('\r\n'), 'trailing terminator must be CRLF, not bare LF');
});

test('cap roughly proportionally shrinks a large history', () => {
  const big = Array.from({ length: 5166 }, (_, i) => 'line ' + i).join('\n') + '\n';
  const out = capHistoryAnsiLines(big, 1000);
  assert.strictEqual(out.capped, true);
  assert.strictEqual(out.lineCount, 1000);
  assert.ok(out.ansi.includes('line 5165'), 'newest line kept');
  assert.ok(out.ansi.includes('line 4166'), 'kept window is the last 1000 (5166-1000=4166)');
  assert.ok(!out.ansi.includes('line 4165\n'), 'line just before the window is dropped');
});

test('message-aligned cap retains the newest whole messages and reports elided messages', () => {
  const hist = crlf('old A1', 'old A2', 'old A3', 'keep B1', 'keep B2');
  const spans = [
    { rowId: 'a', startLine: 0, endLine: 3 },
    { rowId: 'b', startLine: 3, endLine: 5 },
  ];
  const out = capHistoryAnsiLines(hist, 3, { spans });
  const flat = stripAnsi(out.ansi);

  assert.equal(out.capped, true);
  assert.equal(out.lineCount, 3, 'marker plus the two-line newest message fills the cap');
  assert.equal(out.elidedMessages, 1);
  assert.deepEqual(out.spans, [{ rowId: 'b', startLine: 1, endLine: 3 }]);
  assert.match(flat, /^… 1 message elided \(full transcript in Conversation\)\r\nkeep B1\r\nkeep B2\r\n$/);
  assert.ok(!flat.includes('old A'), 'the oldest message is removed whole');
});

test('message-aligned cap keeps CRLF and never exceeds the hard line ceiling', () => {
  const hist = crlf('old A1', 'old A2', 'keep B1', 'keep B2', 'keep B3');
  const spans = [
    { rowId: 'a', startLine: 0, endLine: 2 },
    { rowId: 'b', startLine: 2, endLine: 5 },
  ];
  const out = capHistoryAnsiLines(hist, 4, { messageSpans: spans });

  assert.ok(out.lineCount <= 4);
  assert.equal(out.lineCount, 4);
  assert.ok(!/[^\r]\n/.test(out.ansi), 'aligned cap emits no bare LF');
  assert.ok(out.ansi.endsWith('\r\n'));
  assert.deepEqual(out.spans, [{ rowId: 'b', startLine: 1, endLine: 4 }]);
});

test('a newest message larger than the cap is dropped whole instead of sliced', () => {
  const hist = crlf('old A1', 'old A2', 'new B1', 'new B2', 'new B3', 'new B4', 'new B5');
  const spans = [
    { rowId: 'a', startLine: 0, endLine: 2 },
    { rowId: 'b', startLine: 2, endLine: 7 },
  ];
  const out = capHistoryAnsiLines(hist, 4, { spans });
  const flat = stripAnsi(out.ansi);

  assert.equal(out.lineCount, 1, 'only the within-cap marker remains');
  assert.equal(out.elidedMessages, 2);
  assert.deepEqual(out.spans, []);
  assert.match(flat, /^… 2 messages elided \(full transcript in Conversation\)\r\n$/);
  assert.ok(!flat.includes('new B'), 'oversized newest message is never cut mid-message');
});

test('aligned under-cap history stays byte-identical and returns unchanged spans', () => {
  const hist = crlf('message A', 'message B');
  const spans = [
    { rowId: 'a', startLine: 0, endLine: 1 },
    { rowId: 'b', startLine: 1, endLine: 2 },
  ];
  const out = capHistoryAnsiLines(hist, 5, { spans });

  assert.equal(out.ansi, hist);
  assert.equal(out.capped, false);
  assert.equal(out.elidedMessages, 0);
  assert.deepEqual(out.spans, spans);
});

test('previously omitted messages force an in-cap marker even at the exact line ceiling', () => {
  const hist = crlf('message A', 'message B');
  const spans = [
    { rowId: 'a', startLine: 0, endLine: 1 },
    { rowId: 'b', startLine: 1, endLine: 2 },
  ];
  const out = capHistoryAnsiLines(hist, 2, { spans, elidedMessagesBefore: 3 });
  const flat = stripAnsi(out.ansi);

  assert.equal(out.capped, true);
  assert.equal(out.lineCount, 2);
  assert.equal(out.elidedMessages, 4, 'three omitted messages plus the locally dropped oldest message');
  assert.deepEqual(out.spans, [{ rowId: 'b', startLine: 1, endLine: 2 }]);
  assert.match(flat, /^… 4 messages elided \(full transcript in Conversation\)\r\nmessage B\r\n$/);
});

test('messageAligned:false preserves the exact legacy line-slice result', () => {
  const hist = lines('old 1', 'old 2', 'keep A', 'keep B');
  const spans = [
    { rowId: 'old', startLine: 0, endLine: 2 },
    { rowId: 'keep', startLine: 2, endLine: 4 },
  ];
  const legacy = capHistoryAnsiLines(hist, 2);
  const disabled = capHistoryAnsiLines(hist, 2, { spans, messageAligned: false });

  assert.deepEqual(disabled, legacy);
});
