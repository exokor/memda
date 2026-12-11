'use strict';

// Sliced, cursor-based
// temporal-validity backfill, extracted from brain.js (file-size ratchet).
// The base implementation was an unbounded `while (true)` loop holding the
// brain write lock for seconds at a time — with the main thread on a 0ms
// fail-fast lock tier that manufactured SQLITE_BUSY storms → the scheduler's
// zombie-heal exit(9) → the Memda restart storm. Here:
// ONE bounded transaction per slice, cooperative yields between slices, and
// a wall-clock budget; the caller (agent.js deferred job) re-arms until
// done:true. Keyset cursor (rowid) means an early stop resumes forward on
// the next invocation instead of re-scanning.

const { runSliced } = require('./cooperative-slice');

async function backfillTemporalValidity(db, { sliceRows = 500, sliceBudgetMs = 200, maxMs = 30000 } = {}) {
  // `Number(x) || fallback` would treat an explicit 0 (maxMs:0, used by tests)
  // as "not provided" — Number.isFinite guards against that.
  const rows = Math.max(1, Math.min(5000, Number.isFinite(Number(sliceRows)) ? Number(sliceRows) : 500));
  const budgetMs = Math.max(0, Number.isFinite(Number(sliceBudgetMs)) ? Number(sliceBudgetMs) : 200);
  const wallClockMaxMs = Math.max(0, Number.isFinite(Number(maxMs)) ? Number(maxMs) : 30000);
  const startedAt = Date.now();

  const selectBatch = db.prepare(`
    SELECT rowid FROM knowledge WHERE valid_from IS NULL AND rowid > ? ORDER BY rowid LIMIT ?
  `);
  const updateOne = db.prepare('UPDATE knowledge SET valid_from = first_seen WHERE rowid = ?');
  const runBatch = db.transaction((rowids) => {
    let n = 0;
    for (const rowid of rowids) n += updateOne.run(rowid).changes;
    return n;
  });

  let cursor = 0;
  let exhausted = false;
  const { processed } = await runSliced({ sliceBudgetMs: budgetMs }, () => {
    if (Date.now() - startedAt >= wallClockMaxMs) return { done: true, processed: 0 };
    const candidates = selectBatch.all(cursor, rows);
    if (candidates.length === 0) {
      exhausted = true;
      return { done: true, processed: 0 };
    }
    const rowids = candidates.map((r) => r.rowid);
    cursor = rowids[rowids.length - 1];
    const changed = runBatch(rowids);
    if (candidates.length < rows) exhausted = true;
    return { done: exhausted, processed: changed };
  });

  if (processed > 0) console.log(`[brain] Backfilled temporal validity for ${processed} knowledge entries`);
  return { processed, done: exhausted };
}

module.exports = { backfillTemporalValidity };
