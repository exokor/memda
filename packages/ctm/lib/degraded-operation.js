'use strict';

function createDegradedOperationRegistry(options = {}) {
  const maxOps = Math.max(1, Number(options.maxOps) || 64);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const byOp = new Map();
  let total = 0;

  function degradeInsteadOfMain(op, staleValue, reason = 'worker_unavailable') {
    const name = String(op || 'unknown').slice(0, 120);
    total += 1;
    let row = byOp.get(name);
    if (!row && byOp.size < maxOps) {
      row = { op: name, count: 0, lastAt: 0, lastReason: '' };
      byOp.set(name, row);
    }
    if (row) {
      row.count += 1;
      row.lastAt = now();
      row.lastReason = String(reason || 'worker_unavailable').slice(0, 120);
    }
    return { value: staleValue, stale: true, degraded: true, reason };
  }

  function getStatus() {
    return {
      total,
      distinctOps: byOp.size,
      top: [...byOp.values()].map((row) => ({ ...row })).sort((a, b) => b.count - a.count),
    };
  }

  return { degradeInsteadOfMain, getStatus };
}

module.exports = { createDegradedOperationRegistry };
