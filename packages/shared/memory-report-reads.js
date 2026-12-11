'use strict';

// RED-3: the report-health reads of `knowledge` live here, in the shared layer.
//   lib/memory-report-health.js computes the memory-usage report's `store_health` section; its four
//   `knowledge` reads used to be raw `db.prepare('… FROM knowledge …')` calls in that file, which
//   tests/knowledge-read-bounds.test.js forbids outside the storage layer. This module is the MOVE —
//   same SQL, same bindings, same rows out.
//
//   WHY HERE and not packages/agent/brain/: `packages/shared/` is the ONE place that satisfies both static rules at
//   once. The storage-layer rule lists `packages/shared/` in SQL_OK_PREFIXES (so the raw SQL is legitimate),
//   and the dependency ladder lets `packages/agent/lib` import the `shared` layer — which is THIS directory,
//   not packages/agent/shared/ (that one classifies as layer `memda`, so importing it would be the very
//   violation this move exists to avoid). It is also the established neighbourhood for memory-domain
//   reads: shared/agent-memory-*.js and packages/shared/usage-store.js are the same shape.
//
// Built like packages/shared/db-migration-runner.js and brain/knowledge-upsert.js: a factory over the brain
// functions it needs. It must NOT reach for a database of its own — the caller passes `getDb`.

function createMemoryReportReads({ getDb }) {
  // Feeds store_health.staleness: the `last_confirmed` stamp of every ACTIVE eligible note, bucketed by
  // age against report time. No parameters — the corpus and status filter are fixed.
  function activeRecallLastConfirmed() {
    return getDb().prepare(`
    SELECT k.last_confirmed AS last_confirmed
      FROM knowledge k
     WHERE k.status = 'active' AND k.extraction_method IN ('agent-memory', 'memory-file')
  `).all();
  }

  // Feeds store_health.counts / store_health.superseded_share: the row count per status over the recall
  // corpus (active + superseded, extraction_method in the two recall methods). No parameters.
  function recallStatusCounts() {
    return getDb().prepare(`
    SELECT k.status AS status, COUNT(*) AS n
      FROM knowledge k
     WHERE k.status IN ('active', 'superseded')
       AND k.extraction_method IN ('agent-memory', 'memory-file')
     GROUP BY k.status
  `).all();
  }

  // Feeds store_health.max_supersede_chain: every row's `id` and `superseded_by` link, which the caller
  // walks (bounded) to find the longest chain. No parameters.
  function recallSupersedeLinks() {
    return getDb().prepare('SELECT id, superseded_by FROM knowledge').all();
  }

  // Feeds store_health.untrusted_only: the `source_memory_ids` of knowledge rows confirmed on/after
  // `since` (date prefix), which the caller resolves against `memories`. One parameter: the `since` day.
  function confirmedRecallSourceMemoryIds(since) {
    return getDb().prepare(`
    SELECT k.source_memory_ids AS source_memory_ids
      FROM knowledge k
     WHERE substr(COALESCE(k.last_confirmed, ''), 1, 10) >= ?
  `).all(since);
  }

  return {
    activeRecallLastConfirmed,
    recallStatusCounts,
    recallSupersedeLinks,
    confirmedRecallSourceMemoryIds,
  };
}

module.exports = createMemoryReportReads;
