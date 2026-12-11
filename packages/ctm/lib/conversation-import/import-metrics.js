'use strict';

function createImportMetrics() {
  return {
    sourceBytesRead: 0,
    prefixBytesRead: 0,
    guardBytesRead: 0,
    fsReadCalls: 0,
    recordsParsed: 0,
    rowsCommitted: 0,
    sqlStatements: 0,
    maxTransactionHoldMs: 0,
    fullScanReason: '',
    statMs: 0,
    readMs: 0,
    parseMs: 0,
    totalMs: 0,
  };
}

module.exports = { createImportMetrics };
