'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { frameReceiptResizeDecision } = require('../lib/frame-receipt-resize-authority');

test('500 secondary receipt cycles cannot move the primary PTY grid', () => {
  const primary = { cols: 120, rows: 36, source: 'measured' };
  let pty = { cols: primary.cols, rows: primary.rows };
  let correctiveResizes = 0;
  for (let i = 0; i < 500; i += 1) {
    const secondary = frameReceiptResizeDecision({
      isPrimary: false,
      receiptCols: 120,
      receiptRows: 46,
      lastMeasured: { cols: 120, rows: 46, source: 'measured' },
    });
    if (secondary.action === 'converge') {
      pty = { cols: secondary.cols, rows: secondary.rows };
      correctiveResizes += 1;
    }
    const owner = frameReceiptResizeDecision({
      isPrimary: true,
      receiptCols: 120,
      receiptRows: 36,
      lastMeasured: primary,
    });
    if ((pty.cols !== owner.cols || pty.rows !== owner.rows) && owner.action === 'converge') {
      pty = { cols: owner.cols, rows: owner.rows };
      correctiveResizes += 1;
    }
  }
  assert.deepEqual(pty, { cols: 120, rows: 36 });
  assert.ok(correctiveResizes <= 1);
});
