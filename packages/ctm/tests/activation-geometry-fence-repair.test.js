'use strict';

// activationGeometryVerdict is the pure decision behind _validateTerminalActivationGeometry.
// It must prefer repair over refusal ONLY when the fence is valid, the live PTY grid
// disagrees with the grid the activation record was authored at, AND the validated lease's
// cols/rows already equal that record grid (never resize to a grid the lease didn't commit).
// The lib is env-free: repairEnabled is passed in, server.js resolves CTM_FENCE_RESIZE_REPAIR
// once and threads it through.

const test = require('node:test');
const assert = require('node:assert/strict');
const { activationGeometryVerdict } = require('../lib/activation-geometry-verdict');

function baseInput(overrides = {}) {
  return {
    protocolVersion: 2,
    fence: { ok: true, reason: 'accepted' },
    ptyCols: 80,
    ptyRows: 24,
    gridCols: 80,
    gridRows: 24,
    leaseCols: 80,
    leaseRows: 24,
    repairEnabled: true,
    ...overrides,
  };
}

test('(a) fence ok + grid match -> ok', () => {
  const verdict = activationGeometryVerdict(baseInput());
  assert.deepEqual(verdict, { ok: true });
});

test('(b) fence ok + PTY mismatch + lease==request grid + repairEnabled -> repair:resize (THE GUARD)', () => {
  // The activation record was authored at 100x30 (gridCols/gridRows), the validated lease
  // committed to that same 100x30, but the live PTY hasn't caught up yet (still 80x24).
  const verdict = activationGeometryVerdict(baseInput({
    ptyCols: 80,
    ptyRows: 24,
    gridCols: 100,
    gridRows: 30,
    leaseCols: 100,
    leaseRows: 30,
    repairEnabled: true,
  }));
  assert.deepEqual(verdict, { ok: false, repair: 'resize' });
});

test('(c) same as (b) but repairEnabled=false -> refuse (flag-off = today\'s behavior)', () => {
  const verdict = activationGeometryVerdict(baseInput({
    ptyCols: 80,
    ptyRows: 24,
    gridCols: 100,
    gridRows: 30,
    leaseCols: 100,
    leaseRows: 30,
    repairEnabled: false,
  }));
  assert.deepEqual(verdict, { ok: false, refuse: 'grid-stale' });
});

test('(d) fence ok + PTY mismatch + lease grid != request grid -> refuse (never resize to a grid the lease didn\'t commit)', () => {
  const verdict = activationGeometryVerdict(baseInput({
    ptyCols: 80,
    ptyRows: 24,
    gridCols: 100,
    gridRows: 30,
    leaseCols: 90,
    leaseRows: 28,
    repairEnabled: true,
  }));
  assert.deepEqual(verdict, { ok: false, refuse: 'grid-stale' });
});

test('(e) fence invalid -> refuse regardless of grid/lease agreement', () => {
  const verdict = activationGeometryVerdict(baseInput({
    fence: { ok: false, reason: 'owner-generation-stale' },
    ptyCols: 80,
    ptyRows: 24,
    gridCols: 80,
    gridRows: 24,
    leaseCols: 80,
    leaseRows: 24,
    repairEnabled: true,
  }));
  assert.deepEqual(verdict, { ok: false, refuse: 'owner-generation-stale' });
});

test('(e) fence invalid + PTY mismatch too -> still refuse with fence reason (never a repair path)', () => {
  const verdict = activationGeometryVerdict(baseInput({
    fence: { ok: false, reason: 'measurement-stale' },
    ptyCols: 80,
    ptyRows: 24,
    gridCols: 100,
    gridRows: 30,
    leaseCols: 100,
    leaseRows: 30,
    repairEnabled: true,
  }));
  assert.deepEqual(verdict, { ok: false, refuse: 'measurement-stale' });
});

test('(e) fence invalid with no reason -> refuse falls back to measurement-stale', () => {
  const verdict = activationGeometryVerdict(baseInput({
    fence: { ok: false },
  }));
  assert.deepEqual(verdict, { ok: false, refuse: 'measurement-stale' });
});

test('(f) protocolVersion !== 2 -> ok, independent of fence/grid state', () => {
  const verdict = activationGeometryVerdict(baseInput({
    protocolVersion: 1,
    fence: { ok: false, reason: 'owner-missing' },
    ptyCols: 1,
    ptyRows: 1,
    gridCols: 999,
    gridRows: 999,
  }));
  assert.deepEqual(verdict, { ok: true });
});

test('protocolVersion undefined -> ok (same as !== 2)', () => {
  const verdict = activationGeometryVerdict(baseInput({ protocolVersion: undefined }));
  assert.deepEqual(verdict, { ok: true });
});

test('repair guard only fires on the PTY-mismatch axis: rows-only mismatch still repairs', () => {
  const verdict = activationGeometryVerdict(baseInput({
    ptyCols: 100,
    ptyRows: 24,
    gridCols: 100,
    gridRows: 30,
    leaseCols: 100,
    leaseRows: 30,
    repairEnabled: true,
  }));
  assert.deepEqual(verdict, { ok: false, repair: 'resize' });
});
