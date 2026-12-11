'use strict';
// Option B state-sync — cell-diff pure core. Computes the minimal positioned-ANSI patch to transform
// the client's last-acked row-serialized grid into the current one (row granularity for Phase 1).
// Server-authored against KNOWN state at KNOWN dims ⇒ cannot shear like raw PTY bytes.
const { test } = require('node:test');
const assert = require('node:assert');
const { computeAnsiPatch, computeScrollbackAppendPatch } = require('../lib/state-sync/cell-diff');

const grid = (rows) => ({ cols: 20, rows: rows.length, rowAnsi: rows });
// baseRow-carrying grid: the LIVE viewport window keys off the headless mirror's buf.baseY, so a
// normal-buffer agent (codex) that renders taller-than-viewport SCROLLS the mirror and advances baseRow.
const gridB = (rows, baseRow) => ({ cols: 20, rows: rows.length, rowAnsi: rows, baseRow });

test('identical grids → empty patch', () => {
  const out = computeAnsiPatch(grid(['hello', 'world']), grid(['hello', 'world']));
  assert.strictEqual(out.ansi, '');
  assert.strictEqual(out.changedRowCount, 0);
});

test('one changed row → CUP+clear+content for that row only, sync-wrapped', () => {
  const out = computeAnsiPatch(grid(['a', 'b', 'c']), grid(['a', 'B', 'c']));
  assert.strictEqual(out.changedRowCount, 1);
  assert.ok(out.ansi.startsWith('\x1b[?2026h'), 'opens synchronized update');
  assert.ok(out.ansi.endsWith('\x1b[?2026l'), 'closes synchronized update');
  assert.ok(out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2KB'), 'rewrites row 2 (1-based) only, SGR-reset');
  assert.ok(!out.ansi.includes('\x1b[1;1H') && !out.ansi.includes('\x1b[3;1H'), 'untouched rows skipped');
});

test('row count grew → new rows are all "changed"', () => {
  const out = computeAnsiPatch(grid(['a']), grid(['a', 'b']));
  assert.strictEqual(out.changedRowCount, 1);
  assert.ok(out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2Kb'));
});

test('row count shrank → trailing rows cleared', () => {
  const out = computeAnsiPatch(grid(['a', 'b']), grid(['a']));
  assert.ok(out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2K'), 'clears the now-absent row 2');
  assert.strictEqual(out.changedRowCount, 1);
});

// --- Scroll-aware diffing (baseRow shift) ---
// When the headless mirror scrolls (baseY advances by delta), index-wise diffing would compare
// MISALIGNED absolute rows and rewrite (almost) the whole viewport in place — the codex "flash" — AND
// never carry the scrolled-off rows into client scrollback (stale/duplicated history). A scroll-aware
// patch instead emits a real client scroll (LF×delta at the viewport bottom, pushing top rows into
// scrollback) and then diffs only the genuinely-new rows.
test('pure scroll-up by 1 (baseRow 0→1) → emits a scroll + writes ONLY the new bottom row', () => {
  const prev = gridB(['a', 'b', 'c', 'd'], 0);
  const next = gridB(['b', 'c', 'd', 'e'], 1); // same content shifted up one row; 'e' is new at the bottom
  const out = computeAnsiPatch(prev, next);
  // A real scroll: position to the bottom row and line-feed once so 'a' flows into client scrollback.
  assert.ok(out.ansi.includes('\x1b[4;1H\n'), 'emits a bottom-row scroll (LF) for the 1-row shift');
  // Only the new bottom row is rewritten; the scrolled rows are NOT redrawn (no flash).
  assert.ok(out.ansi.includes('\x1b[4;1H\x1b[0m\x1b[2Ke'), 'writes the new bottom row content');
  assert.ok(!out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2K') && !out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2K') && !out.ansi.includes('\x1b[3;1H\x1b[0m\x1b[2K'),
    'does NOT rewrite the rows that merely scrolled (no full-viewport repaint)');
  assert.ok(out.ansi.startsWith('\x1b[?2026h') && out.ansi.endsWith('\x1b[?2026l'), 'still atomic');
});

test('scroll-up by 2 (baseRow 0→2) → LF×2 + writes the two new bottom rows only', () => {
  const prev = gridB(['a', 'b', 'c', 'd'], 0);
  const next = gridB(['c', 'd', 'e', 'f'], 2);
  const out = computeAnsiPatch(prev, next);
  assert.ok(out.ansi.includes('\x1b[4;1H\n\n'), 'two line-feeds for the 2-row shift');
  assert.ok(out.ansi.includes('\x1b[3;1H\x1b[0m\x1b[2Ke') && out.ansi.includes('\x1b[4;1H\x1b[0m\x1b[2Kf'), 'writes both new rows');
  assert.ok(!out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2K') && !out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2K'), 'scrolled rows not redrawn');
});

test('burst scroll delta >= viewport rows streams recovered rows into scrollback, then repaints', () => {
  const prev = gridB(['a', 'b', 'c', 'd'], 0);
  const next = gridB(['e', 'f', 'g', 'h'], 4);
  const out = computeAnsiPatch(prev, next, { scrolledOutRows: ['a', 'b', 'c', 'd'] });
  const aAt = out.ansi.indexOf('\x1b[1;1H\x1b[0m\x1b[2Ka\x1b[4;1H\n');
  const dAt = out.ansi.indexOf('\x1b[1;1H\x1b[0m\x1b[2Kd\x1b[4;1H\n');
  const repaintAt = out.ansi.indexOf('\x1b[1;1H\x1b[0m\x1b[2Ke');
  assert.ok(aAt >= 0 && dAt > aAt, 'recovered rows stream in order through xterm scrollback');
  assert.ok(repaintAt > dAt, 'final viewport repaint happens after the synthetic scroll stream');
  assert.ok(out.ansi.includes('\x1b[4;1H\x1b[0m\x1b[2Kh'), 'final bottom row is repainted');
});

test('row-count change with baseRow advance streams recovered rows and repaints new viewport height', () => {
  const prev = gridB(['a', 'b', 'c'], 0);
  const next = gridB(['c', 'd', 'e', 'f'], 2);
  const out = computeAnsiPatch(prev, next, { scrolledOutRows: ['a', 'b'] });
  assert.ok(out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2Ka\x1b[4;1H\n'), 'streams first recovered row into scrollback');
  assert.ok(out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2Kb\x1b[4;1H\n'), 'streams second recovered row into scrollback');
  assert.ok(out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2Kc'), 'repaints row 1 after a row-count flap');
  assert.ok(out.ansi.includes('\x1b[4;1H\x1b[0m\x1b[2Kf'), 'repaints final row after a row-count flap');
});

test('capped burst scroll emits visible elision before recovered tail rows', () => {
  const prev = gridB(['old1', 'old2', 'old3'], 0);
  const next = gridB(['new1', 'new2', 'new3'], 6);
  const out = computeAnsiPatch(prev, next, { scrolledOutElidedCount: 3, scrolledOutRows: ['tail-a', 'tail-b', 'tail-c'] });
  const flat = out.ansi.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  assert.ok(flat.includes('3 rows elided (full transcript in Conversation)'), 'visible elision row is present');
  assert.ok(out.ansi.indexOf('3 rows elided') < out.ansi.indexOf('tail-a'), 'elision precedes recovered tail rows');
});

test('scrollback append patch preserves history then restores the exact latest viewport', () => {
  const next = gridB(['live-a', 'live-b', 'INPUT:typed'], 7);
  const out = computeScrollbackAppendPatch(next, {
    scrolledOutRows: ['history-a', 'history-b'],
    scrolledOutElidedCount: 3,
  });
  assert.ok(out.ansi.startsWith('\x1b[?2026h') && out.ansi.endsWith('\x1b[?2026l'));
  assert.ok(out.ansi.indexOf('3 rows elided') < out.ansi.indexOf('history-a'));
  assert.ok(out.ansi.indexOf('history-b') < out.ansi.indexOf('live-a'));
  assert.ok(out.ansi.includes('\x1b[3;1H\x1b[0m\x1b[2K'), 'replacement clears the bottom row');
  assert.ok(out.ansi.includes('\x1b[3;1H\x1b[0mINPUT:typed'), 'replacement then paints bottom content');
  assert.strictEqual(out.scrollbackRows, 5);
});

test('baseRow shift with a content change on a surviving row → scroll + only the changed/new rows', () => {
  const prev = gridB(['a', 'b', 'c', 'd'], 0);
  const next = gridB(['b', 'X', 'd', 'e'], 1); // scrolled up 1; what was 'c' is now 'X' at row 2
  const out = computeAnsiPatch(prev, next);
  assert.ok(out.ansi.includes('\x1b[4;1H\n'), 'still scrolls');
  assert.ok(out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2KX'), 'rewrites the genuinely-changed surviving row');
  assert.ok(out.ansi.includes('\x1b[4;1H\x1b[0m\x1b[2Ke'), 'rewrites the new bottom row');
  assert.ok(!out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2K') && !out.ansi.includes('\x1b[3;1H\x1b[0m\x1b[2K'), 'unchanged scrolled rows skipped');
});

test('no baseRow (legacy/keyframe: prev empty) → unchanged full-rewrite behavior, never scrolls', () => {
  // force/keyframe path passes an empty prev grid; a length mismatch must NOT be treated as a scroll.
  const out = computeAnsiPatch(grid([]), gridB(['a', 'b', 'c'], 4));
  assert.ok(!out.ansi.includes('\n'), 'no scroll injected on a keyframe-style full repaint');
  assert.strictEqual(out.changedRowCount, 3);
});

test('baseRow decreases without clearScrollback → no ESC[3J, all rows repainted', () => {
  const out = computeAnsiPatch(gridB(['a', 'b'], 5), gridB(['x', 'y'], 0));
  assert.ok(!out.ansi.includes('\n'), 'a baseRow decrease is a repaint, not a scroll');
  assert.ok(!out.ansi.includes('\x1b[3J'), 'a baseRow decrease alone must NOT erase the client scrollback');
  assert.ok(out.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2Kx'), 'repaints row 1 as a keyframe-style row replacement');
  assert.ok(out.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2Ky'), 'repaints row 2 as a keyframe-style row replacement');
  assert.strictEqual(out.changedRowCount, 2);
});

test('baseRow decreases WITH clearScrollback → ESC[3J present', () => {
  const out = computeAnsiPatch(gridB(['a', 'b'], 5), gridB(['x', 'y'], 0), { clearScrollback: true });
  assert.ok(!out.ansi.includes('\n'), 'a baseRow decrease is a repaint, not a scroll');
  assert.ok(out.ansi.includes('\x1b[3J'), 'explicit clearScrollback still propagates the mirror scrollback erase');
  assert.strictEqual(out.changedRowCount, 2);
});

test('explicit clearScrollback emits ESC[3J even when visible rows are unchanged', () => {
  const out = computeAnsiPatch(gridB(['a', 'b'], 0), gridB(['a', 'b'], 0), { clearScrollback: true });
  assert.ok(out.ansi.startsWith('\x1b[?2026h'), 'still sync-wrapped');
  assert.ok(out.ansi.includes('\x1b[3J'), 'explicit clear propagates to client scrollback');
  assert.strictEqual(out.changedRowCount, 0);
});

test('empty/dim grids → empty patch, no throw', () => {
  assert.strictEqual(computeAnsiPatch(grid([]), grid([])).ansi, '');
  assert.strictEqual(computeAnsiPatch(null, null).ansi, '');
  assert.strictEqual(computeAnsiPatch(undefined, grid([])).changedRowCount, 0);
});
