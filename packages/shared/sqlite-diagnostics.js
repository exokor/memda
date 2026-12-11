'use strict';

const { assertSqliteOwnerToken } = require('./sqlite-owner-token');

function nonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

function createSqliteDiagnostics({
  databaseId,
  ownerToken,
  queue = null,
  readers = () => [],
  walBytes = () => 0,
  checkpoint = () => ({}),
  now = Date.now,
} = {}) {
  const owner = assertSqliteOwnerToken(ownerToken, databaseId);
  let activeTransaction = null;
  let lastTransactionDurationMs = 0;

  function beginTransaction(label = 'transaction') {
    if (activeTransaction) throw new Error(`SQLite transaction already active: ${activeTransaction.label}`);
    const record = { label: String(label), startedAt: Number(now()), terminal: false };
    activeTransaction = record;
    return function finishTransaction() {
      if (record.terminal) return lastTransactionDurationMs;
      record.terminal = true;
      lastTransactionDurationMs = Math.max(0, Number(now()) - record.startedAt);
      if (activeTransaction === record) activeTransaction = null;
      return lastTransactionDurationMs;
    };
  }

  function snapshot() {
    const at = Number(now());
    const queueStatus = typeof queue?.getStatus === 'function' ? queue.getStatus() : {};
    const readerRows = typeof readers === 'function' ? readers() : [];
    const openReaders = (readerRows || []).filter((row) => row && row.closed !== true);
    return Object.freeze({
      schemaVersion: 1,
      databaseId: owner.databaseId,
      ownerId: owner.ownerId,
      queueDepth: nonNegative(queueStatus.pending),
      oldestWriteAgeMs: queueStatus.oldestPendingAt == null ? 0 : Math.max(0, at - Number(queueStatus.oldestPendingAt)),
      activeTransaction: activeTransaction?.label || null,
      activeTransactionAgeMs: activeTransaction ? Math.max(0, at - activeTransaction.startedAt) : 0,
      lastTransactionDurationMs,
      readerLeaseCount: openReaders.length,
      oldestReaderLeaseAgeMs: openReaders.reduce((max, row) => Math.max(max, nonNegative(row.ageMs)), 0),
      walBytes: nonNegative(walBytes()),
      checkpoint: Object.freeze({ ...(checkpoint() || {}) }),
    });
  }

  return Object.freeze({ beginTransaction, snapshot });
}

module.exports = { createSqliteDiagnostics };
