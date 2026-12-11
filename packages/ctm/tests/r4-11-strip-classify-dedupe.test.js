'use strict';

// PTY strip/classify whole-batch cost (careful — approval detection). Conservative fix:
// (1) stripAnsi gets a small keyed LRU (cap 8) so the SAME batch/tail stripped by several
//     classifiers in one flush is stripped once — byte-identical output, so NO classification
//     outcome can change;
// (2) classifiers were verified to strip a bounded TAIL internally (markerTailText slices then
//     strips), so a hoisted whole-batch pre-strip would change the text they see — the memo is
//     the correct "strip once per flush" form (documented at the definition site);
// (3) a probed `pty:classify` span wraps the classify pass; fast-path threshold and tail bounds
//     are deliberately unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readSessionCreateSource } = require('./helpers/session-create-source');
const { readLogicalSource } = require('./helpers/source-slice');
const vm = require('node:vm');

// server.js is the split loader; read its PRE-SPLIT logical program and append
// the moved session-create module text, exactly as tests/helpers/session-create-source.js composed it.
const serverSource = `${readLogicalSource('packages/ctm/server.js')}\n${readSessionCreateSource()}`;
const { stripReplies } = require('../lib/terminal-query-protocol');

function extractBlock(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = serverSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return serverSource.slice(start, end);
}

function buildStripSandbox() {
  let uncachedCalls = 0;
  const sandbox = {
    Map,
    String,
    stripTerminalReplies: (value) => {
      uncachedCalls++;
      return stripReplies(value);
    },
    calls: () => uncachedCalls,
  };
  vm.createContext(sandbox);
  const block = extractBlock(
    'const _stripAnsiMemo = new Map();',
    '\n// A serialized snapshot whose printable content',
  );
  vm.runInContext(`${block}\nthis.stripAnsi = stripAnsi; this._stripAnsiUncached = _stripAnsiUncached;`, sandbox);
  return sandbox;
}

// A corpus of recorded-style claude/codex frames: synchronized-frame markers, cursor moves,
// OSC titles, SGR runs, control chars, and plain text — the shapes the classifiers see.
const CORPUS = [
  '\x1b[?2026h\x1b[2J\x1b[H\x1b[38;5;208m› Working on it…\x1b[0m\x1b[?2026l',
  '\x1b[?2026h\x1b[1;1H\x1b[K› type $skill \x1b[7m[Skill]\x1b[27m Press enter to insert, esc to close\x1b[?2026l',
  '\x1b]0;codex — session\x07\x1b[3J\x1b[H\x1b[2J plain codex clear',
  '\x1b[2A\x1b[0G\x1b[38;2;255;100;0m⏺ Bash(ls -la)\x1b[0m\r\n  ⎿ 12 files',
  'Do you want to proceed?\r\n \x1b[36m❯ 1. Yes\x1b[0m\r\n   2. No, and tell Claude what to do differently',
  '\x1b(B\x1b[m\x1b>\x1b=\x1b<A\x1b \x00\x07\x7fmixed control salad',
  'no escapes at all — just text\nwith newlines\n',
  '',
];

test('LRU-memoized stripAnsi is byte-identical to the uncached strip on the corpus', () => {
  const sandbox = buildStripSandbox();
  for (const frame of CORPUS) {
    const expected = sandbox._stripAnsiUncached(String(frame));
    const got = sandbox.stripAnsi(frame);
    assert.equal(got, expected, `memoized output must equal the pure strip for frame: ${JSON.stringify(frame.slice(0, 40))}`);
    // And a repeat call (memo hit) returns the identical bytes again.
    assert.equal(sandbox.stripAnsi(frame), expected);
  }
});

test('The same flush-cluster of strings strips ONCE each, even interleaved (the 1-entry memo failed this)', () => {
  const sandbox = buildStripSandbox();
  const tailA = '\x1b[?2026h\x1b[2JA-frame\x1b[?2026l';
  const tailB = '\x1b[?2026hB-frame\x1b[H\x1b[K';
  const blankCheck = '\x1b[2J\x1b[H   ';
  const before = sandbox.calls();
  // Simulates one flush: several classifiers strip tailA, an interleaved blank-snapshot check
  // strips a different string, then more classifiers re-strip tailA and tailB.
  sandbox.stripAnsi(tailA); // classifier 1
  sandbox.stripAnsi(blankCheck); // interleaved different input (evicted the old 1-entry memo)
  sandbox.stripAnsi(tailA); // classifier 2 — must be a memo hit now
  sandbox.stripAnsi(tailB); // classifier 3
  sandbox.stripAnsi(tailA); // classifier 4
  sandbox.stripAnsi(tailB); // classifier 5
  const stripsPerformed = sandbox.calls() - before;
  assert.equal(stripsPerformed, 3, 'three distinct strings → exactly three real strips (six calls)');
});

test('LRU stays bounded at 8 entries and evicts oldest-first without changing outputs', () => {
  const sandbox = buildStripSandbox();
  const frames = Array.from({ length: 12 }, (_, i) => `\x1b[2Jframe-${i}\x1b[0m`);
  for (const f of frames) sandbox.stripAnsi(f);
  const before = sandbox.calls();
  // frame-11 .. frame-4 should still be memoized (cap 8); frame-0 was evicted.
  sandbox.stripAnsi(frames[11]);
  sandbox.stripAnsi(frames[4]);
  assert.equal(sandbox.calls() - before, 0, 'recent entries within the cap are memo hits');
  sandbox.stripAnsi(frames[0]);
  assert.equal(sandbox.calls() - before, 1, 'the oldest entry was evicted and re-strips');
  assert.equal(sandbox.stripAnsi(frames[0]), sandbox._stripAnsiUncached(frames[0]), 'evict/re-strip is still byte-identical');
});

test('Source guard: the fast path is lowered while the classifier family is retained', () => {
  // (3) probed span present, wrapping the classify pass.
  assert.match(serverSource, /runSyncProbed\('pty:classify'/, 'pty:classify probed span exists');
  // Supersedes the original threshold freeze so capped 64KB batches
  // can reach the fast path; the legacy opt-out still retains its 1.5s gate.
  assert.match(serverSource, /runtime\.OUTPUT_BULK_FAST_PATH_BYTES = 64 \* 1024/, 'fast-path threshold is reachable');
  assert.match(serverSource, /Date\.now\(\) - recentInputAt > 1500/, 'recent-input gate unchanged');
  // The classifier family is intact and still consulted in the same order.
  const detectIdx = serverSource.indexOf('const stages = runTerminalOutputStages({');
  assert.notEqual(detectIdx, -1);
  const detect = serverSource.slice(detectIdx, detectIdx + 2200);
  for (const name of [
    '_isRecentCodexNativeSkillRedraw',
    '_isCodexComposerInputRedraw',
    '_isCodexSynchronizedTuiRedraw',
    '_isCodexNativeRedrawContinuation',
    '_isClaudeTuiRedraw',
    '_isClaudeTuiRedrawContinuation',
  ]) {
    assert.match(detect, new RegExp(name.replace(/[$_]/g, '\\$&')), `${name} still consulted`);
  }
  // Classifiers still strip via the tail-bounded markerTailText (no hoisted whole-batch pre-strip).
  assert.match(serverSource, /runtime\._flushRedrawMarkers\.markerTailText\(raw, runtime\.stripAnsi, runtime\.REDRAW_CLASSIFY_TAIL_BYTES\)/);
});
