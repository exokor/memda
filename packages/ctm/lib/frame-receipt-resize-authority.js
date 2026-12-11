'use strict';

function positiveDimension(value) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function frameReceiptResizeDecision(facts = {}) {
  const cols = positiveDimension(facts.receiptCols);
  const rows = positiveDimension(facts.receiptRows);
  const mirrorCols = positiveDimension(facts.mirrorCols);
  const mirrorRows = positiveDimension(facts.mirrorRows);
  if (facts.viewerRegistered === true
      && cols > 0 && rows > 0
      && cols === mirrorCols && rows === mirrorRows) {
    return { action: 'converge', cols, rows };
  }
  return { action: 'snapshot', delivery: 'receipt-grid' };
}

module.exports = { frameReceiptResizeDecision };
