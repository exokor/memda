'use strict';

// Codex rollout-backed snapshot composition / seam.
//
// The terminal projection contract is intentionally strict: durable rows own
// recomposed history, the seam declares the renderer boundary, and exactly one
// source owns the live viewport (state-sync keyframe or durable native bytes).

const { test } = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');

const {
  composeCodexHistorySnapshot,
  codexViewportLooksSettled,
  viewportEntersAltScreen,
  shouldSuppressMidTurnRestore,
  cachedSnapshotServeDecision,
  durableScrollbackSeedDecision,
  frameOwnedCacheReplayDecision,
  liveRolloutSnapshotComposeDecision,
  snapshotScrollbackFingerprint,
  _internal,
} = require('../lib/codex-rollout-snapshot');
const { computeAnsiPatch } = require('../lib/state-sync/cell-diff');
const StateSyncClient = require('../public/js/state-sync-client');

const CRLF = '\r\n';
const join = (...lines) => lines.join(CRLF) + CRLF;
const occurrences = (text, needle) => String(text).split(needle).length - 1;

function contentTrimFixture() {
  const earlier = 'Earlier history remains above the live-content seam.';
  const matched = 'The settled renderer now preserves this distinctive assistant message across every resume.';
  const short = 'Done now.';
  const historyAnsi = join(`• ${earlier}`, `• ${matched}`, `• ${short}`);
  const messageSpans = [
    { rowId: 'earlier', startLine: 0, endLine: 1 },
    { rowId: 'matched', startLine: 1, endLine: 2 },
    { rowId: 'short', startLine: 2, endLine: 3 },
  ];
  const viewportAnsi = join(
    `\x1b[1m${matched.replace(/ /g, '  ')}\x1b[0m`,
    short.replace(' ', '   '),
    '',
    '› next prompt',
    'gpt-5.5 xhigh · ~/ws/example',
  );
  return { earlier, matched, short, historyAnsi, messageSpans, viewportAnsi };
}

test('suppresses a deferrable mid-turn restore (mid-stream reflow, not settled)', () => {
  assert.equal(shouldSuppressMidTurnRestore({ deferrableSource: true, settled: false }), true);
});

test('does NOT suppress a forced mid-turn repair snapshot', () => {
  assert.equal(shouldSuppressMidTurnRestore({
    deferrableSource: true,
    settled: false,
    forceMidTurnSnapshot: true,
  }), false);
});

test('does NOT suppress once the turn has settled', () => {
  assert.equal(shouldSuppressMidTurnRestore({ deferrableSource: true, settled: true }), false);
});

test('does NOT suppress a non-deferrable source even mid-turn', () => {
  assert.equal(shouldSuppressMidTurnRestore({ deferrableSource: false, settled: false }), false);
});

test('defaults are safe: unknown/missing inputs never suppress', () => {
  assert.equal(shouldSuppressMidTurnRestore({}), false);
  assert.equal(shouldSuppressMidTurnRestore({ deferrableSource: true }), false);
  assert.equal(shouldSuppressMidTurnRestore(), false);
});

test('settled viewport predicate recognizes the native Codex status line only', () => {
  const settled = join('› fix rendering', '', '  gpt-5.5 xhigh · ~/ws/example');
  const midTurn = join('Working (12s)', 'reading files and editing');
  assert.equal(codexViewportLooksSettled(settled), true);
  assert.equal(codexViewportLooksSettled(midTurn), false);
  assert.equal(codexViewportLooksSettled(''), false);
});

test('empty history passes the native viewport through unchanged', () => {
  const vp = join('┌─ composer ─┐', '│ > hi      │', '└───────────┘');
  const out = composeCodexHistorySnapshot({ historyAnsi: '', viewportAnsi: vp });
  assert.equal(out.data, vp);
  assert.equal(out.composed, false);
  // No scrollback section exists, so its fingerprint and boundary are empty/zero.
  assert.equal(out.snapshotScrollbackFp, '');
  assert.equal(out.snapshotViewportOffset, 0);
});

test('empty viewport yields history alone', () => {
  const hist = join('• done', 'all set here');
  const out = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: '' });
  assert.equal(out.data, hist);
  assert.equal(out.composed, true);
  // History-only compose: the scrollback fingerprint covers the entire payload and the
  // viewport boundary is at its end (nothing follows it in this branch).
  assert.equal(out.snapshotScrollbackFp, snapshotScrollbackFingerprint(out.data));
  assert.equal(out.snapshotViewportOffset, out.data.length);
  assert.equal(out.trimSkipReason, 'no-grid');
  assert.equal(out.witnessed, null);
});

test('seam row is opt-in and separates recomposed history from native live viewport', () => {
  const hist = join('• done', 'all set here');
  const vp = join('› next task', 'gpt-5.5 xhigh · ~/ws/example');
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist,
    viewportAnsi: vp,
    opts: { seam: true, cols: 177 },
  });
  const flat = _internal.stripAnsi(out.data);
  assert.match(flat, /── history re-rendered at 177 cols · full transcript in Conversation ──/);
  assert.ok(flat.indexOf('all set here') < flat.indexOf('history re-rendered at 177 cols'), 'seam follows history');
  assert.ok(flat.indexOf('history re-rendered at 177 cols') < flat.indexOf('› next task'), 'seam precedes live viewport');
  assert.deepEqual(out.seam, {
    present: true,
    text: 'history re-rendered at 177 cols · full transcript in Conversation',
  });
});

test('stale seam declares that older row history may be missing', () => {
  const out = composeCodexHistorySnapshot({
    historyAnsi: join('• old row'),
    viewportAnsi: join('Working (2s)'),
    opts: { seam: true, cols: 80, stale: true },
  });
  assert.match(_internal.stripAnsi(out.data), /⟳ history catching up — older rows may be missing · full transcript in Conversation/);
  assert.equal(out.seam.text, '⟳ history catching up — older rows may be missing · full transcript in Conversation');
});

test('overlapping native viewport bytes are preserved verbatim after the seam', () => {
  const hist = join(
    '> fix the parser',
    '• I updated the tokenizer and added a regression test.',
    '  The wrapper now preserves internal whitespace correctly.',
    '  Verified with the new unit suite - all green.'
  );
  const vp = join(
    '• I updated the tokenizer and added a regression test.',
    '  The wrapper now preserves internal whitespace correctly.',
    '  Verified with the new unit suite - all green.',
    '',
    '› next prompt',
    'gpt-5.5 xhigh · ~/ws/example'
  );
  const out = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: vp, opts: { seam: true, cols: 100 } });
  const flat = _internal.stripAnsi(out.data);
  assert.equal(out.trimmed, 0);
  assert.equal(flat.split('Verified with the new unit suite').length - 1, 2, 'history and live overlap are both present');
  assert.ok(out.data.endsWith(vp), 'native live viewport is byte-for-byte the suffix');
  // This is the one branch with a genuinely concatenated viewport section — the boundary
  // points exactly at where the native viewport bytes begin.
  assert.equal(out.snapshotViewportOffset, out.data.length - vp.length);
  assert.equal(out.data.slice(out.snapshotViewportOffset), vp);
  assert.equal(out.snapshotScrollbackFp, snapshotScrollbackFingerprint(out.data.slice(0, out.snapshotViewportOffset)));
});

test('settled content trim removes an ordered trailing message suffix', () => {
  const fixture = contentTrimFixture();
  const out = composeCodexHistorySnapshot({
    historyAnsi: fixture.historyAnsi,
    viewportAnsi: fixture.viewportAnsi,
    messageSpans: fixture.messageSpans,
    settled: true,
    opts: { seam: true },
  });
  const flat = _internal.stripAnsi(out.data).replace(/\s+/g, ' ');

  assert.equal(out.trimmed, 2, 'two physical history lines in the matched suffix are removed');
  assert.match(flat, new RegExp(fixture.earlier));
  assert.equal(occurrences(flat, fixture.matched), 1, 'the distinctive message text appears exactly once');
  assert.equal(occurrences(flat, fixture.short), 1, 'the short trailing message is included in the matched suffix');
  assert.equal(occurrences(flat, '↓ live view continues below'), 1, 'the content seam text appears exactly once');
  assert.ok(out.data.endsWith(fixture.viewportAnsi), 'viewport bytes are preserved verbatim');
  assert.equal(out.data.slice(out.snapshotViewportOffset), fixture.viewportAnsi);
  assert.equal(out.snapshotScrollbackFp, snapshotScrollbackFingerprint(out.data.slice(0, out.snapshotViewportOffset)));
});

test('grid suffix trim anchors on assistant prose while collapsed tool rows are wildcards', () => {
  const earlier = 'Earlier history remains available above the authoritative live-grid boundary.';
  const tool = 'Expanded shell output that the Claude terminal deliberately collapses in its visible grid.';
  const assistant = [
    'The final assistant explanation is distinctive enough to establish the content boundary safely.',
    'Its second physical line keeps the evidence tied to a real terminal layout.',
    'A third line satisfies the conservative overlap threshold without trusting tool output.',
  ];
  const historyAnsi = join(earlier, tool, ...assistant);
  const out = composeCodexHistorySnapshot({
    historyAnsi,
    viewportAnsi: '',
    gridLines: ['Ran 2 shell commands', ...assistant, '❯'],
    messageSpans: [
      { rowId: 'old', startLine: 0, endLine: 1, kind: 'meta' },
      { rowId: 'tool', startLine: 1, endLine: 2, kind: 'tool' },
      { rowId: 'answer', startLine: 2, endLine: 5, kind: 'assistant' },
    ],
    settled: true,
    opts: { seam: true, frameOwnedViewport: true, padRows: 3 },
  });

  assert.equal(out.trimmed, 3);
  assert.equal(out.witnessed.anchorRowId, 'answer');
  assert.equal(out.trimSkipReason, '');
  assert.match(_internal.stripAnsi(out.data), /live view continues below/);
  assert.equal(occurrences(_internal.stripAnsi(out.data), assistant[0]), 0,
    'the frame-owned grid, not the history seed, owns the final answer');
});

test('grid suffix trim is rewrap tolerant and conservative', () => {
  const historyAnsi = join(
    'older',
    'This assistant paragraph wraps at a different width but still',
    'represents exactly the same settled content across the terminal',
    'and preserves a conservative three-line matching witness.',
  );
  const spans = [
    { rowId: 'older', startLine: 0, endLine: 1, kind: 'meta' },
    { rowId: 'answer', startLine: 1, endLine: 4, kind: 'assistant' },
  ];
  const trimmed = _internal.trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: spans,
    gridLines: [
      'This assistant paragraph wraps at a different',
      'width but still represents exactly the same settled content',
      'across the terminal and preserves a conservative three-line matching witness.',
    ],
    settled: true,
  });
  assert.equal(trimmed.trimmed, 3);
  assert.equal(trimmed.anchorRowId, 'answer');

  const short = _internal.trimHistoryAtGridSuffix({
    historyAnsi: join('Done.'),
    messageSpans: [{ rowId: 'short', startLine: 0, endLine: 1, kind: 'assistant' }],
    gridLines: ['Done.'], settled: true,
  });
  assert.equal(short.trimmed, 0);
  assert.equal(short.trimSkipReason, 'no-distinctive-match');
  assert.equal(_internal.trimHistoryAtGridSuffix({
    historyAnsi, messageSpans: spans, gridLines: ['one', 'two', 'three'], settled: false,
  }).trimSkipReason, 'unsettled');
  assert.equal(_internal.trimHistoryAtGridSuffix({
    historyAnsi, messageSpans: spans, gridLines: ['one', 'two', 'three'], settled: true, gridStable: false,
  }).trimSkipReason, 'grid-unstable');
});

test('grid suffix trim matches Claude TUI decorations and probes an earlier assistant span', () => {
  const earlier = [
    'The schema migration completed and the new terminal guard is active.',
    'Latency remains within the expected range after the repair was applied.',
    'All targeted regression tests pass without changing terminal ownership.',
  ];
  // A trailing TOOL span cannot be the anchor (tool-only evidence is not distinctive), so the
  // probe must walk back to the assistant span before it. The tool rows are still on the live
  // grid — the removal stays bounded by what the keyframe repaints.
  const later = [
    'Ran 2 shell commands',
    '⎿ npm test — 51 passing',
    '⎿ npm run lint — clean',
  ];
  const historyAnsi = join('older history', ...earlier, ...later);
  const out = _internal.trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: [
      { rowId: 'older', startLine: 0, endLine: 1, kind: 'meta' },
      { rowId: 'earlier-answer', startLine: 1, endLine: 4, kind: 'assistant' },
      { rowId: 'later-tool', startLine: 4, endLine: 7, kind: 'tool' },
    ],
    gridLines: [
      '┌────────────────────────────────────────────────────────────┐',
      `⏺ ${earlier[0]}`,
      `│ ${earlier[1]} │`,
      `✳ ${earlier[2]}`,
      ...later,
      '❯',
    ],
    settled: true,
    gridStable: true,
  });

  assert.equal(out.anchorRowId, 'earlier-answer');
  assert.equal(out.trimmed, 6, 'the trim snaps to the matched assistant span boundary');
  assert.equal(out.trimSkipReason, '');

  const shuffled = _internal.trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: [
      { rowId: 'earlier-answer', startLine: 1, endLine: 4, kind: 'assistant' },
      { rowId: 'later-answer', startLine: 4, endLine: 7, kind: 'assistant' },
    ],
    gridLines: [earlier[1], earlier[0], earlier[2]],
    settled: true,
    gridStable: true,
  });
  assert.equal(shuffled.trimmed, 0);
  assert.equal(shuffled.trimSkipReason, 'no-distinctive-match');
});

// A settled compose can report
// contentTrimmedLines=46 / matchedMessages=1 against a 46-ROW mirror grid whose bottom rows are
// Claude's composer box and footer. A 46-row grid cannot witness 46 lines of message content, so
// the head of that answer was deleted from the seed and repainted by nothing — the user saw the
// history stop mid-turn at the seam. The matcher only ever needs 3 witnessed lines; the cut must
// remove exactly what was witnessed, never a whole span on the strength of its tail.
test('grid suffix trim removes only the lines the live grid witnessed', () => {
  const answer = [
    'The first paragraph of a long assistant answer that scrolled off the top of the live grid.',
    'A second unwitnessed line describing the census methodology in enough detail to be distinctive.',
    'A third unwitnessed line that the mirror viewport has no room left to display at this height.',
    'A fourth unwitnessed line continuing the same answer well beyond the visible terminal rows.',
    'The tail of the answer begins here and this line is the first one still on the live screen.',
    'The second visible tail line remains identical in the seed and in the mirror grid sample.',
    'The third visible tail line completes a conservative three-line matching witness.',
  ];
  const historyAnsi = join('older history', ...answer);
  const out = _internal.trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: [
      { rowId: 'older', startLine: 0, endLine: 1, kind: 'meta' },
      { rowId: 'answer', startLine: 1, endLine: 8, kind: 'assistant' },
    ],
    gridLines: [...answer.slice(4), '', '❯ ', '  ⏵⏵ accept edits on'],
    settled: true,
    gridStable: true,
  });

  assert.equal(out.trimmed, 3, 'only the three witnessed tail lines are grid-owned');
  assert.equal(out.anchorRowId, 'answer');
  const kept = _internal.stripAnsi(out.historyAnsi);
  for (const unwitnessed of answer.slice(0, 4)) {
    assert.ok(kept.includes(unwitnessed),
      `unwitnessed line must survive in history: ${unwitnessed.slice(0, 40)}…`);
  }
  for (const witnessed of answer.slice(4)) {
    assert.ok(!kept.includes(witnessed),
      `witnessed line must be grid-owned, not duplicated: ${witnessed.slice(0, 40)}…`);
  }
});

// The backward probe over assistant spans can anchor many messages before the end of history
// (production: contentTrimmedLines=134 with matchedMessages=14, and 129/19, against a grid at most
// ~46 rows tall). Anchoring on an OLD span then cutting to the end deletes every later message too,
// witnessed or not. The removal must be bounded by what the live sample can actually repaint.
test('grid suffix trim refuses to delete a tail the live grid never showed', () => {
  const older = [
    'An older assistant answer whose three lines are the only region still visible on screen.',
    'Its second line gives the probe a distinctive multi-line witness to anchor on.',
    'Its third line completes the conservative three-line matching evidence floor.',
  ];
  const newer = [
    'A newer assistant answer that the mirror grid has not repainted yet at this sample time.',
    'Its second line exists only in the durable row history, nowhere on the live screen.',
    'Its third line would be destroyed by an anchor-to-end-of-history cut.',
  ];
  const historyAnsi = join(...older, ...newer);
  const out = _internal.trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: [
      { rowId: 'older-answer', startLine: 0, endLine: 3, kind: 'assistant' },
      { rowId: 'newer-answer', startLine: 3, endLine: 6, kind: 'assistant' },
    ],
    gridLines: [...older, '', '❯ '],
    settled: true,
    gridStable: true,
  });

  assert.equal(out.trimmed, 0, 'no cut is safe while the tail is unwitnessed');
  assert.equal(out.trimSkipReason, 'tail-unwitnessed');
  const kept = _internal.stripAnsi(out.historyAnsi);
  for (const line of newer) assert.ok(kept.includes(line), 'unwitnessed newer answer survives');
});

test('a mirror grid produces an explicit zero-trim witness and named skip reason', () => {
  const out = composeCodexHistorySnapshot({
    historyAnsi: join('Older history remains intact.'),
    viewportAnsi: '',
    gridLines: ['❯'],
    messageSpans: [{ rowId: 'old', startLine: 0, endLine: 1, kind: 'meta' }],
    settled: true,
    opts: { seam: true, frameOwnedViewport: true },
  });
  assert.deepEqual(out.witnessed, {
    trimmedLines: 0,
    matchedMessages: 0,
    anchorRowId: null,
  });
  assert.equal(out.trimSkipReason, 'no-distinctive-match');
});

test('grid suffix trim skips a drifted span instead of abandoning valid post-cap spans', () => {
  const answer = [
    'A valid assistant suffix after an elision marker must still trim without losing earlier content.',
    'The matcher retains the span boundary while comparing normalized physical lines.',
    'This final line makes the suffix distinctive enough for conservative trimming.',
  ];
  const historyAnsi = join('… 4 messages elided', ...answer);
  const out = _internal.trimHistoryAtGridSuffix({
    historyAnsi,
    messageSpans: [
      { rowId: 'drifted', startLine: -2, endLine: -1, kind: 'assistant' },
      { rowId: 'answer', startLine: 1, endLine: 4, kind: 'assistant' },
    ],
    gridLines: answer,
    settled: true,
  });
  assert.equal(out.trimmed, 3);
  assert.equal(out.anchorRowId, 'answer');
});

test('settled content trim rejects an out-of-order viewport suffix', () => {
  const fixture = contentTrimFixture();
  const viewportAnsi = join(fixture.short, fixture.matched, 'gpt-5.5 xhigh · ~/ws/example');
  const out = composeCodexHistorySnapshot({
    historyAnsi: fixture.historyAnsi,
    viewportAnsi,
    messageSpans: fixture.messageSpans,
    settled: true,
    opts: { seam: true },
  });

  assert.equal(out.trimmed, 0);
  assert.ok(out.data.includes(fixture.historyAnsi), 'history is untouched when suffix order does not match');
  assert.ok(out.data.endsWith(viewportAnsi));
});

test('busy content trim never removes history even when the viewport text matches', () => {
  const fixture = contentTrimFixture();
  const out = composeCodexHistorySnapshot({
    historyAnsi: fixture.historyAnsi,
    viewportAnsi: fixture.viewportAnsi,
    messageSpans: fixture.messageSpans,
    settled: false,
    opts: { seam: true },
  });
  const flat = _internal.stripAnsi(out.data).replace(/\s+/g, ' ');

  assert.equal(out.trimmed, 0);
  assert.equal(occurrences(flat, fixture.matched), 2, 'busy viewport preserves both independently-owned copies');
});

test('a matching short message alone is not distinctive enough to trim', () => {
  const short = 'Done now.';
  const historyAnsi = join(`• ${short}`);
  const viewportAnsi = join(short, 'gpt-5.5 xhigh · ~/ws/example');
  const out = composeCodexHistorySnapshot({
    historyAnsi,
    viewportAnsi,
    messageSpans: [{ rowId: 'short', startLine: 0, endLine: 1 }],
    settled: true,
    opts: { seam: true },
  });

  assert.equal(out.trimmed, 0);
  assert.ok(out.data.includes(historyAnsi));
});

test('contentTrim:false explicitly preserves matching history', () => {
  const fixture = contentTrimFixture();
  const out = composeCodexHistorySnapshot({
    historyAnsi: fixture.historyAnsi,
    viewportAnsi: fixture.viewportAnsi,
    messageSpans: fixture.messageSpans,
    settled: true,
    contentTrim: false,
    opts: { seam: true },
  });

  assert.equal(out.trimmed, 0);
  assert.ok(out.data.includes(fixture.historyAnsi));
});

test('durable composition applies the same settled content trim', () => {
  const fixture = contentTrimFixture();
  const out = composeCodexHistorySnapshot({
    historyAnsi: fixture.historyAnsi,
    viewportAnsi: fixture.viewportAnsi,
    messageSpans: fixture.messageSpans,
    settled: true,
    durable: true,
    opts: { seam: true },
  });
  const flat = _internal.stripAnsi(out.data).replace(/\s+/g, ' ');

  assert.equal(out.trimmed, 2);
  assert.equal(occurrences(flat, fixture.matched), 1);
  assert.ok(out.data.endsWith(fixture.viewportAnsi), 'durable viewport section stays byte-identical');
});

test('frame-owned viewport compose reports snapshot segmentation over scrollback+seam only', () => {
  const hist = join('• done', 'all set here');
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist,
    viewportAnsi: '',
    opts: { seam: true, cols: 100, frameOwnedViewport: true, padRows: 5 },
  });
  assert.equal(out.frameOwnedViewport, true);
  // padRows appends blank lines AFTER the history+seam section; the viewport boundary marks where
  // that reserved (live-keyframe-owned) region begins, not the end of the padded data.
  assert.ok(out.snapshotViewportOffset < out.data.length);
  assert.equal(out.snapshotScrollbackFp, snapshotScrollbackFingerprint(out.data.slice(0, out.snapshotViewportOffset)));
});

test('frame-owned history reserves the live viewport without matching provider text', async () => {
  const prompt = 'sync latest from main. debug this session:';
  const hist = join(
    '• Earlier answer line one.',
    '  Earlier answer line two.',
    '  Earlier answer line three.',
    '  Earlier answer line four.',
    '  Earlier answer line five.',
    '  Earlier answer line six.',
    '  Earlier answer line seven.',
    `› ${prompt} [Image #1]`
  );
  const viewportRows = [
    '', '', '', '', '',
    `› ${prompt} /Users/example-test/.memda/data/images/example.png`,
    '',
    '  gpt-5.6-sol xhigh · ~/ws/example',
  ];
  const vp = join(...viewportRows);
  const composed = composeCodexHistorySnapshot({
    historyAnsi: hist,
    viewportAnsi: '',
    opts: { seam: true, cols: 100, frameOwnedViewport: true, padRows: viewportRows.length },
  });

  const term = new Terminal({ cols: 100, rows: viewportRows.length, scrollback: 1000, allowProposedApi: true });
  await new Promise((resolve) => term.write(composed.data, resolve));

  const grid = {
    cols: 100,
    rows: viewportRows.length,
    baseRow: 0,
    rowAnsi: viewportRows,
    cursor: { row: 6, col: viewportRows[5].length + 1, visible: true },
  };
  const patch = computeAnsiPatch({ cols: 0, rows: 0, baseRow: 0, rowAnsi: [], cursor: null }, grid);
  await new Promise((resolve) => {
    StateSyncClient.applyFrame({}, term, {
      seq: 1,
      baseSeq: 0,
      ansiPatch: patch.ansi,
      cursor: grid.cursor,
    }, { onRendered: resolve });
  });

  const buffer = term.buffer.active;
  let rendered = '';
  for (let y = 0; y < buffer.length; y++) {
    rendered += (buffer.getLine(y)?.translateToString(true) || '') + '\n';
  }
  assert.equal(rendered.split(prompt).length - 1, 2,
    'row history and the native viewport remain independent across the explicit seam');
  assert.match(rendered, /example\.png/, 'the authoritative native prompt rendering wins');
  assert.match(rendered, /\[Image #1\]/, 'the row-rendered history tail is not overwritten by the keyframe');
  assert.equal(composed.frameOwnedViewport, true);
  assert.equal(composed.paddedRows, viewportRows.length);
});

test('native ANSI viewport is not replaced by lower-fidelity markdown history', () => {
  const hist = join(
    '• Earlier settled answer that must remain in history.',
    '  4. **Workspace and local capability mapping**',
    '     - Remote needs workspace bindings like `tools=/srv/repos/example`.'
  );
  const vp = join(
    '  \x1b[1m4. Workspace and local capability mapping\x1b[0m',
    '     - Remote needs workspace bindings like tools=/srv/repos/example.',
    '',
    '› next prompt'
  );
  const out = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: vp, opts: { seam: true, cols: 120 } });
  assert.equal(out.overlapReplaced, undefined);
  assert.equal(out.historyTrimmed, undefined);
  assert.match(out.data, /\x1b\[1m4\. Workspace and local capability mapping/, 'native ANSI heading survives');
  assert.ok(out.data.includes('**Workspace and local capability mapping**'), 'history remains unchanged above the seam');
});

test('deterministic: identical inputs compose byte-identically', () => {
  const hist = join('• alpha beta gamma delta epsilon', '  zeta eta theta iota kappa');
  const vp = join('alpha beta gamma delta epsilon', '  zeta eta theta iota kappa', '', '> ');
  const a = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: vp });
  const b = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: vp });
  assert.equal(a.data, b.data);
});

test('viewportEntersAltScreen: detects a net alt-screen frame', () => {
  assert.equal(viewportEntersAltScreen('\x1b[?1049h\x1b[H frame body\r\n'), true);
  assert.equal(viewportEntersAltScreen('\x1b[?47h body'), true);
  assert.equal(viewportEntersAltScreen('\x1b[?1047h body'), true);
});

test('viewportEntersAltScreen: a frame that enters then leaves the alt buffer is net-normal', () => {
  assert.equal(viewportEntersAltScreen('\x1b[?1049h frame \x1b[?1049l back to main'), false);
});

test('viewportEntersAltScreen: a plain main-buffer frame is not alt-screen', () => {
  assert.equal(viewportEntersAltScreen(join('• Working (3s)', '┌─┐', '│>│', '└─┘')), false);
  assert.equal(viewportEntersAltScreen(''), false);
  assert.equal(viewportEntersAltScreen(null), false);
});

test('transient alt-screen native viewport is dropped while history remains visible', () => {
  const hist = join(
    '• the full clean transcript from the rollout',
    '  line two of settled work',
    '› Find and fix a bug in @filename',
    'gpt-5.5 xhigh · ~/ws/example/.claude/worktrees/codex-a'
  );
  const altViewport =
    '\x1b[?1049h\x1b[H' +
    join('  TL review readout so far', '  Commit: 0123abc example: a neutral commit subject', '4') +
    '\x1b[?2004h\x1b[?1004h';
  const out = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: altViewport });
  assert.ok(!/\x1b\[\?1049h/.test(out.data), 'alt-screen enter stripped from composed snapshot');
  assert.ok(!/\x1b\[\?2004h/.test(out.data) && !/\x1b\[\?1004h/.test(out.data), 'paste/focus modes not leaked');
  assert.equal(out.droppedAltViewport, true, 'flagged that an alt-screen viewport was dropped');
  const flat = _internal.stripAnsi(out.data);
  assert.match(flat, /the full clean transcript/, 'synth history present');
  assert.match(flat, /gpt-5\.5 xhigh · ~\/ws/, 'composer/input line present');
  assert.ok(!/TL review readout so far/.test(flat), 'stale alt-screen frame dropped');
});

test('an alt-screen transcript pager viewport is kept for live sends', () => {
  const hist = join(
    '• settled work line alpha here',
    '  settled work line beta here',
    '› Find and fix a bug in @filename',
    'gpt-5.5 xhigh · ~/ws/example/.claude/worktrees/codex-a'
  );
  const pagerViewport =
    '\x1b[?1049h\x1b[H' +
    join(
      '/ TRANSCRIPT',
      '  - Mirrored canonicalization in the session model helper',
      '↑/↓ to scroll  pgup/pgdn to page  home/end to jump  q to quit  esc/← to edit prev  → to edit next  enter to edit message'
    ) +
    '\x1b[?2004h\x1b[?1004h';
  const out = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: pagerViewport });
  assert.ok(!out.droppedAltViewport, 'transcript pager must not be dropped as a transient alt frame');
  assert.match(out.data, /\x1b\[\?1049h/, 'alt-screen enter preserved so the pager renders');
  const flat = _internal.stripAnsi(out.data);
  assert.match(flat, /TRANSCRIPT/, 'pager heading present in served frame');
  assert.match(flat, /q to quit/, 'pager nav hint present');
});

test('frame ownership does not suppress an interactive alt-screen pager', () => {
  const hist = join('• settled work line alpha here', '  settled work line beta here');
  const pagerViewport =
    '\x1b[?1049h\x1b[H' +
    join(
      '/ TRANSCRIPT',
      '  - some transcript body line',
      '↑/↓ to scroll  pgup/pgdn to page  home/end to jump  q to quit  esc/← to edit prev  → to edit next  enter to edit message'
    ) +
    '\x1b[?2004h\x1b[?1004h';
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist,
    viewportAnsi: pagerViewport,
    opts: { frameOwnedViewport: true },
  });
  assert.equal(out.frameOwnedViewport, undefined);
  assert.match(out.data, /\x1b\[\?1049h/, 'the pager keeps its buffer transition');
  assert.match(_internal.stripAnsi(out.data), /q to quit/, 'the interactive pager remains authoritative');
});

test('durable composition ignores frame ownership and persists the native viewport', () => {
  const hist = join('• settled history line');
  const viewport = join('› current native prompt', '  gpt-5.6-sol xhigh · ~/ws/example');
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist,
    viewportAnsi: viewport,
    durable: true,
    opts: { frameOwnedViewport: true },
  });
  assert.equal(out.frameOwnedViewport, undefined);
  assert.ok(out.data.endsWith(viewport), 'cold restore remains self-contained without a frame handshake');
});

test('frame-owned cache replay requires a complete snapshot at matching dimensions', () => {
  assert.equal(frameOwnedCacheReplayDecision({ frameOwnedViewport: true, cachedInterim: false, dimensionsMatch: true }), 'serve');
  assert.equal(frameOwnedCacheReplayDecision({ frameOwnedViewport: true, cachedInterim: true, dimensionsMatch: true }), 'skip');
  assert.equal(frameOwnedCacheReplayDecision({ frameOwnedViewport: true, cachedInterim: false, dimensionsMatch: false }), 'skip');
  assert.equal(frameOwnedCacheReplayDecision({ frameOwnedViewport: true, cachedInterim: false, dimensionsMatch: true, dimensionsKnown: false }), 'skip');
  assert.equal(frameOwnedCacheReplayDecision({ frameOwnedViewport: false, cachedInterim: true, dimensionsMatch: false }), 'serve');
});

test('live rollout composition requires the gate at request and callback time', () => {
  assert.equal(liveRolloutSnapshotComposeDecision({ requestedWithRolloutHistory: true, currentlyActive: true }), true);
  assert.equal(liveRolloutSnapshotComposeDecision({ requestedWithRolloutHistory: false, currentlyActive: true }), false);
  assert.equal(liveRolloutSnapshotComposeDecision({ requestedWithRolloutHistory: true, currentlyActive: false }), false);
  assert.equal(liveRolloutSnapshotComposeDecision({ requestedWithRolloutHistory: false, currentlyActive: false }), false);
});

test('durable persist drops an alt-screen transcript pager', () => {
  const hist = join(
    '• settled work line alpha here',
    '  settled work line beta here',
    '› Find and fix a bug in @filename',
    'gpt-5.5 xhigh · ~/ws/example/.claude/worktrees/codex-a'
  );
  const pagerViewport =
    '\x1b[?1049h\x1b[H' +
    join(
      '/ TRANSCRIPT',
      '  - some transcript body line',
      '↑/↓ to scroll  pgup/pgdn to page  home/end to jump  q to quit  esc/← to edit prev  → to edit next  enter to edit message'
    ) +
    '\x1b[?2004h\x1b[?1004h';
  const out = composeCodexHistorySnapshot({ historyAnsi: hist, viewportAnsi: pagerViewport, durable: true });
  assert.equal(out.droppedAltViewport, true, 'durable persist drops the pager');
  assert.ok(!/\x1b\[\?1049h/.test(out.data), 'no alt-screen enter persisted to the durable file');
  const flat = _internal.stripAnsi(out.data);
  assert.ok(!/q to quit/.test(flat), 'pager body not persisted');
  assert.match(flat, /gpt-5\.5 xhigh · ~\/ws/, 'clean composer/history persisted instead');
});

// ---- blank-viewport padding when the alt viewport is dropped (live sends) ----
// With the alt-screen live region dropped (claude fullscreen), a live composed send
// that ends AT the seam puts the seam + history tail in the visible viewport, where
// the next state-sync keyframe paints the live screen over them. padRows appends a
// blank viewport so frames land on the blank region and history + seam stay in
// scrollback. Durable persists stay unpadded (a stopped session viewed cold should
// show the history tail, not a blank screen).
test('live send with dropped alt viewport pads a blank viewport (padRows)', () => {
  const hist = '❯ do the thing\r\n⏺ done\r\n';
  const altViewport = '\x1b[?1049h\x1b[Hlive claude screen';
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist, viewportAnsi: altViewport, durable: false,
    opts: { seam: true, cols: 80, padRows: 5 },
  });
  assert.equal(out.droppedAltViewport, true);
  assert.equal(out.paddedRows, 5);
  assert.ok(out.data.endsWith('\r\n'.repeat(5)), 'five blank rows appended after the seam');
  assert.ok(/history re-rendered/.test(_internal.stripAnsi(out.data)), 'seam retained above the padding');
});

test('durable persist ignores padRows (history tail stays visible on cold view)', () => {
  const hist = '❯ do the thing\r\n⏺ done\r\n';
  const altViewport = '\x1b[?1049h\x1b[Hlive claude screen';
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist, viewportAnsi: altViewport, durable: true,
    opts: { seam: true, cols: 80, padRows: 5 },
  });
  assert.equal(out.droppedAltViewport, true);
  assert.equal(out.paddedRows, 0);
  assert.ok(!out.data.endsWith('\r\n\r\n'), 'no blank-viewport padding persisted');
});

test('inlined (non-alt) viewport never pads', () => {
  const hist = '❯ do the thing\r\n⏺ done\r\n';
  const out = composeCodexHistorySnapshot({
    historyAnsi: hist, viewportAnsi: 'plain normal-buffer viewport', durable: false,
    opts: { seam: true, cols: 80, padRows: 5 },
  });
  assert.ok(!out.droppedAltViewport);
  assert.equal(out.paddedRows, undefined);
  assert.ok(out.data.endsWith('plain normal-buffer viewport'));
});

// ---- cachedSnapshotServeDecision: the composed bit must survive a cached-snapshot replay ----
test('cachedSnapshotServeDecision: rollout history inactive always serves', () => {
  assert.equal(cachedSnapshotServeDecision({ rolloutHistoryActive: false, cachedComposed: false, cachedInterim: false }), 'serve');
});

test('cachedSnapshotServeDecision: active + composed cache serves', () => {
  assert.equal(cachedSnapshotServeDecision({ rolloutHistoryActive: true, cachedComposed: true, cachedInterim: false }), 'serve');
});

test('cachedSnapshotServeDecision: active + interim (bootstrap) cache serves — something to show, a fresh composed snapshot rescues later', () => {
  assert.equal(cachedSnapshotServeDecision({ rolloutHistoryActive: true, cachedComposed: false, cachedInterim: true }), 'serve');
});

test('cachedSnapshotServeDecision: active + composed AND interim serves', () => {
  assert.equal(cachedSnapshotServeDecision({ rolloutHistoryActive: true, cachedComposed: true, cachedInterim: true }), 'serve');
});

test('cachedSnapshotServeDecision: active + raw settled (non-composed, non-interim) cache is withheld', () => {
  assert.equal(cachedSnapshotServeDecision({ rolloutHistoryActive: true, cachedComposed: false, cachedInterim: false }), 'skip-noncomposed');
});

// ---- durableScrollbackSeedDecision: a stale raw fullscreen file must not poison a client ----
test('durableScrollbackSeedDecision: rollout history inactive always sends, uncomposed', () => {
  assert.deepEqual(durableScrollbackSeedDecision({ rolloutHistoryActive: false, data: '\x1b[?1049h anything' }), { send: true, composed: false });
});

test('durableScrollbackSeedDecision: active + raw alt-entering file is withheld (falls through to a fresh composed serialize)', () => {
  assert.deepEqual(durableScrollbackSeedDecision({ rolloutHistoryActive: true, data: '\x1b[?1049h stale fullscreen frame' }), { send: false, composed: false });
});

test('durableScrollbackSeedDecision: active + seam-marker data sends, tagged composed', () => {
  const data = join('❯ do the thing', '⏺ done', '── history re-rendered at 80 cols · full transcript in Conversation ──', 'live viewport');
  assert.deepEqual(durableScrollbackSeedDecision({ rolloutHistoryActive: true, data }), { send: true, composed: true });
});

test('durableScrollbackSeedDecision recognizes the content seam marker', () => {
  const data = join('❯ do the thing', '⏺ done', '── ↓ live view continues below ──', 'live viewport');
  assert.deepEqual(durableScrollbackSeedDecision({ rolloutHistoryActive: true, data }), { send: true, composed: true });
});

test('durableScrollbackSeedDecision: active + plain main-buffer data (no seam marker) sends, uncomposed', () => {
  assert.deepEqual(durableScrollbackSeedDecision({ rolloutHistoryActive: true, data: 'plain normal-buffer scrollback' }), { send: true, composed: false });
});
