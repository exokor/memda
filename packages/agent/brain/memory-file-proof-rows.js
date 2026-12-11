'use strict';

// The storage-layer home for the ONE query the native memory-file proof walk needs: every ACTIVE
// `memory-file` row on this machine. adapters/memory-file-knowledge.js#stampNativeProofs reads them to
// prove (or unprove) each row against the repository folders CTM reports, and it hands the same rows to
// brain/agent-memory-native.js#validateNativeRow.
//
// WHY IT LIVES HERE. Raw `FROM knowledge` SQL belongs to the storage layer (tests/knowledge-read-bounds
// .test.js) — `brain/` is inside it, an adapter is not. Keeping the statement here means the read
// predicate (extraction_method/status) has exactly one definition, and a later migration that changes
// how a native row is marked updates one string, not every caller.

/**
 * Every ACTIVE native memory-file row, exactly as stored. `SELECT *` on purpose: the proof walk reads
 * the row's OWN identity columns (predicate/object/source_memory_ids) as well as its metadata, so a
 * partial projection would refuse every row with `source_unresolved`.
 *
 * @param {object} db a better-sqlite3 handle (the caller owns it; this never opens one)
 * @returns {Array<object>} the matching rows (empty when there are none)
 */
function listActiveMemoryFileRows(db) {
  return db.prepare("SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND status = 'active'").all();
}

module.exports = { listActiveMemoryFileRows };
