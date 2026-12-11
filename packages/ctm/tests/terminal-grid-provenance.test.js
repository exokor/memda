'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  XTERM_DEFAULT_COLS,
  XTERM_DEFAULT_ROWS,
  classifyInboundGrid,
  looksLikeXtermDefault,
  mayDrivePtyResize,
  mayHoldGeometryFocus,
} = require('../lib/terminal-grid-provenance');

test('grid provenance policy covers every source and dimension class', () => {
  const dimensions = [
    { cols: 0, rows: 24, reason: 'nonpositive' },
    { cols: -1, rows: 24, reason: 'nonpositive' },
    { cols: 80, rows: 24, reason: '' },
    { cols: 218, rows: 48, reason: '' },
    { cols: 5000, rows: 48, reason: 'out-of-range' },
  ];
  for (const source of ['measured', 'default', 'inherited', 'restored']) {
    for (const dimensionsRow of dimensions) {
      const verdict = classifyInboundGrid({ source, gridSource: source, ...dimensionsRow });
      const gate = mayDrivePtyResize(verdict);
      const expectedReason = dimensionsRow.reason || (source === 'measured' ? 'measured' : 'unmeasured');
      assert.equal(gate.reason, expectedReason, `${source} ${dimensionsRow.cols}x${dimensionsRow.rows}`);
      assert.equal(gate.allow, source === 'measured' && !dimensionsRow.reason);
    }
  }
  assert.equal(mayDrivePtyResize(classifyInboundGrid({
    cols: XTERM_DEFAULT_COLS,
    rows: XTERM_DEFAULT_ROWS,
    gridSource: 'measured',
  })).allow, true, 'a genuinely measured 80x24 grid is valid');
});

test('unknown provenance fails closed while the absent-field compatibility is narrow', () => {
  for (const gridSource of ['', 'mesured', 'future-source']) {
    assert.deepEqual(
      classifyInboundGrid({ cols: 218, rows: 48, gridSource }).source,
      'default',
    );
  }
  assert.equal(classifyInboundGrid({ cols: 218, rows: 48 }).source, 'default');
  assert.equal(classifyInboundGrid({ cols: 218, rows: 48, terminalDimsMeasured: true }).source, 'measured');
  assert.equal(classifyInboundGrid({
    cols: 218,
    rows: 48,
    gridSource: '',
    terminalDimsMeasured: true,
  }).source, 'default', 'an explicit unknown source cannot use the compatibility escape hatch');
});

test('default-grid recognition and focus authority are provenance based', () => {
  assert.equal(looksLikeXtermDefault(80, 24), true);
  assert.equal(looksLikeXtermDefault(218, 48), false);
  assert.equal(mayHoldGeometryFocus({ cols: 218, rows: 48, source: 'measured' }), true);
  assert.equal(mayHoldGeometryFocus({ cols: 80, rows: 24, source: 'default' }), false);
  assert.equal(mayHoldGeometryFocus({ cols: 0, rows: 0, source: 'measured' }), false);
});
