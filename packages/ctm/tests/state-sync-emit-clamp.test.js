'use strict';
// Option B state-sync — bottomAnchorClampRows (server-side held-shrink → emit clamp decision).
// Pins the engage/release boundary that keeps the agent composer visible during a held rows-only shrink
// (the "running Claude composer renders blank, reflow won't fix" bug). Inverse of the client's
// orphanRowsToClear (which handles the client-TALLER direction).
const { test } = require('node:test');
const assert = require('node:assert');
const { bottomAnchorClampRows } = require('../lib/state-sync/emit-clamp');

test('held rows-only SHRINK → clamp to the held target (the repro: PTY 43, client 41)', () => {
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 43, pendCols: 189, pendRows: 41 }), 41);
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 80, ptyRows: 30, pendCols: 80, pendRows: 29 }), 29);
});

test('no clamp when the held target is NOT shorter than the PTY (grow / equal)', () => {
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 41, pendCols: 189, pendRows: 43 }), 0); // grow: client-taller (orphan-rows path)
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 41, pendCols: 189, pendRows: 41 }), 0); // equal
});

test('no clamp on a cols change — that is a real resize handled via width arbitration', () => {
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 43, pendCols: 120, pendRows: 41 }), 0);
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 43, pendCols: 200, pendRows: 41 }), 0);
});

test('fail-safe: non-finite / non-positive dims → 0 (no clamp)', () => {
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: NaN, pendCols: 189, pendRows: 41 }), 0);
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 0, ptyRows: 43, pendCols: 189, pendRows: 41 }), 0);
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 43, pendCols: 189, pendRows: 0 }), 0);
  assert.strictEqual(bottomAnchorClampRows({ ptyCols: 189, ptyRows: 43, pendCols: 189, pendRows: -5 }), 0);
  assert.strictEqual(bottomAnchorClampRows(undefined), 0);
  assert.strictEqual(bottomAnchorClampRows({}), 0);
});
