'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveRestoreSpawnGrid,
  resolveRestoredHeadlessRequestGrid,
  resolveRestoreSeedEffectiveGrid,
} = require('../lib/restore-terminal-dims');

test('restore spawn prefers saved snapshot grid over unmeasured fallback request', () => {
  const grid = resolveRestoreSpawnGrid({
    requestedCols: 120,
    requestedRows: 30,
    terminalDimsMeasured: false,
    seedCols: 189,
    seedRows: 41,
  });
  assert.equal(grid.cols, 189);
  assert.equal(grid.rows, 41);
  assert.equal(grid.source, 'restore-seed');
  assert.equal(grid.overridden, true);
});

test('restore spawn accepts measured visible browser dimensions', () => {
  const grid = resolveRestoreSpawnGrid({
    requestedCols: 172,
    requestedRows: 37,
    terminalDimsMeasured: true,
    seedCols: 189,
    seedRows: 41,
  });
  assert.equal(grid.cols, 172);
  assert.equal(grid.rows, 37);
  assert.equal(grid.source, 'measured-request');
  assert.equal(grid.overridden, false);
});

test('hidden prewarm cannot reflow restored headless state away from authoritative grid', () => {
  const grid = resolveRestoredHeadlessRequestGrid({
    requestedCols: 120,
    requestedRows: 30,
    terminalDimsMeasured: false,
    prewarm: true,
    hasRestoredHeadlessSeed: true,
    authoritativeCols: 189,
    authoritativeRows: 41,
  });
  assert.equal(grid.cols, 189);
  assert.equal(grid.rows, 41);
  assert.equal(grid.source, 'restored-authoritative-prewarm');
  assert.equal(grid.overridden, true);
});

test('non-restored sessions keep requested snapshot dimensions', () => {
  const grid = resolveRestoredHeadlessRequestGrid({
    requestedCols: 120,
    requestedRows: 30,
    terminalDimsMeasured: false,
    hasRestoredHeadlessSeed: false,
    authoritativeCols: 189,
    authoritativeRows: 41,
  });
  assert.equal(grid.cols, 120);
  assert.equal(grid.rows, 30);
  assert.equal(grid.source, 'request');
  assert.equal(grid.overridden, false);
});

// W3 restore-seed dims consistency — production incident: restore-create spawned the
// PTY at 39 rows (a MEASURED client request, see "restore spawn accepts measured visible browser
// dimensions" above) while the persisted seed was captured at 40 rows. Tracking the seed's OWN
// dims downstream made every consumer believe the mirror was at 40 while the PTY/headless were
// actually at 39 — the resize deferral guard could then never see them converge.
test('resolveRestoreSeedEffectiveGrid: seed and PTY agree — seed dims pass through unchanged', () => {
  const g = resolveRestoreSeedEffectiveGrid({ seedCols: 189, seedRows: 41, ptyCols: 189, ptyRows: 41 });
  assert.equal(g.cols, 189);
  assert.equal(g.rows, 41);
  assert.equal(g.mismatch, false);
});

test('resolveRestoreSeedEffectiveGrid: seed/PTY disagree — aligns to the PTY dims and flags the mismatch', () => {
  const g = resolveRestoreSeedEffectiveGrid({ seedCols: 80, seedRows: 40, ptyCols: 80, ptyRows: 39 });
  assert.equal(g.cols, 80);
  assert.equal(g.rows, 39, 'PTY rows win, not the seed rows');
  assert.equal(g.mismatch, true);
});

test('resolveRestoreSeedEffectiveGrid: no PTY dims yet — falls back to the seed dims, no mismatch flagged', () => {
  const g = resolveRestoreSeedEffectiveGrid({ seedCols: 80, seedRows: 40, ptyCols: 0, ptyRows: 0 });
  assert.equal(g.cols, 80);
  assert.equal(g.rows, 40);
  assert.equal(g.mismatch, false);
});

test('resolveRestoreSeedEffectiveGrid: no seed dims — zero grid, no mismatch flagged', () => {
  const g = resolveRestoreSeedEffectiveGrid({ seedCols: 0, seedRows: 0, ptyCols: 80, ptyRows: 39 });
  assert.equal(g.cols, 0);
  assert.equal(g.rows, 0);
  assert.equal(g.mismatch, false);
});
