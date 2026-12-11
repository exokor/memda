'use strict';

// A deliberately narrow snapshot reader.  The caller owns the selected handle
// and transaction; this module never establishes, changes, or interprets that
// ownership beyond rejecting an obvious missing snapshot.
const { normalizeHistoryViewProof } = require('../public/js/history-view-proof');
const { classifySqliteError } = require('./sqlite-driver');

function unqualified(reason) {
  return { status: 'unqualified', proof: null, reason };
}

function readerContext(options) {
  try {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
    const fields = {};
    for (const key of ['serverBootId', 'canonicalSessionId', 'view']) {
      const descriptor = Object.getOwnPropertyDescriptor(options, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')
        || typeof descriptor.value !== 'string') return null;
      fields[key] = descriptor.value;
    }
    if (!/\S/.test(fields.canonicalSessionId)) return null;
    return fields;
  } catch {
    // Descriptor inspection is the only intentionally handled untrusted-input
    // failure: no accessor or inherited value is ever read.
    return null;
  }
}

function readHistoryViewProof(db, options = {}) {
  if (db?.inTransaction !== true) {
    const error = new Error('A caller-owned SQLite snapshot is required');
    error.code = 'CTM_HISTORY_SNAPSHOT_REQUIRED';
    throw error;
  }
  const context = readerContext(options);
  if (!context) return unqualified('invalid_reader_context');

  let epochRow;
  let generationRow;
  try {
    epochRow = db.prepare('SELECT epoch FROM conversation_store_epoch_v2 WHERE id = 1;').get();
    if (!epochRow) return unqualified('store_epoch_missing');
    generationRow = db.prepare('SELECT history_lifetime_id, CAST(generation AS TEXT) AS ordering_revision FROM conversation_session_generation_v2 WHERE session_id = ?;')
      .get(context.canonicalSessionId);
    if (!generationRow) return unqualified('history_row_missing');
  } catch (error) {
    if (classifySqliteError(error) === 'sqlite_missing_relation') return unqualified('history_schema_unavailable');
    throw error;
  }

  const proof = normalizeHistoryViewProof({
    version: 1,
    serverBootId: context.serverBootId,
    storeEpoch: epochRow.epoch,
    canonicalSessionId: context.canonicalSessionId,
    view: context.view,
    population: 'materialized',
    historyLifetimeId: generationRow.history_lifetime_id,
    orderingRevision: generationRow.ordering_revision,
  });
  return proof ? { status: 'qualified', proof } : unqualified('invalid_history_view_proof');
}

module.exports = { readHistoryViewProof };
