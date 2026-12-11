'use strict';

// RED-3 (part 2): the `never-returned` reads of `knowledge` live here, in the shared layer.
//   lib/memory-review.js `neverReturned()` counts the ACTIVE recall notes never exposed in the
//   window and lists up to NEVER_RETURNED_LIMIT of their ids; its two `knowledge` reads used to be
//   raw `ctx.db.prepare('… FROM knowledge k …')` calls in that file, which
//   tests/knowledge-read-bounds.test.js forbids outside the storage layer. This module is the MOVE —
//   same SQL, same bindings, same rows out.
//
//   It also carries `knowledgeNoteById`, the single-row read memory/memory-judge.js `readNotes()`
//   needs when its caller holds only a `getDb`-shaped handle (the `memory-judge-review` CLI's
//   read-only brain seam) rather than the brain module itself.
//
//   WHY HERE and not packages/agent/brain/: `packages/shared/` is the ONE place that satisfies both static rules at
//   once. The storage-layer rule lists `packages/shared/` in SQL_OK_PREFIXES (so the raw SQL is legitimate),
//   and the dependency ladder lets `packages/agent/lib` import the `shared` layer — which is THIS directory,
//   not packages/agent/shared/ (that one classifies as layer `memda`, so importing it would be the very
//   violation this move exists to avoid). It is the established neighbourhood for memory-domain
//   reads: packages/shared/memory-report-reads.js and shared/agent-memory-*.js are the same shape.
//
// Built like packages/shared/memory-report-reads.js: a factory over the brain functions it needs. It must NOT
// reach for a database of its own — the caller passes `getDb`.

function createMemoryReviewNoteReads({ getDb }) {
  // The recall corpus the coverage / never-returned question is about — the two extraction methods
  // the exposure and store_health sections already count, so the three cannot drift. `id NOT IN
  // (…)` is the never-exposed filter; one parameter: the `day >= ?` prefix of the exposure window.
  const ELIGIBLE_NEVER_RETURNED = `
    FROM knowledge k
   WHERE k.status = 'active' AND k.extraction_method IN ('agent-memory', 'memory-file')
     AND k.id NOT IN (SELECT note_id FROM memory_note_exposure WHERE day >= ?)`;

  // Feeds the never-returned count. One parameter: the window's `day` prefix.
  function neverReturnedCount(day) {
    const row = getDb().prepare(`SELECT COUNT(*) AS n ${ELIGIBLE_NEVER_RETURNED}`).get(day);
    return Number(row && row.n) || 0;
  }

  // Feeds the never-returned id sample: up to `limit` eligible ids, ascending. Two parameters: the
  // `day` prefix and the row limit.
  function neverReturnedIds(day, limit) {
    return getDb()
      .prepare(`SELECT k.id AS id ${ELIGIBLE_NEVER_RETURNED} ORDER BY k.id ASC LIMIT ?`)
      .all(day, limit)
      .map((row) => row.id);
  }

  // The single `knowledge` row for an id — the same columns memory/memory-judge.js `noteTextFromRow`
  // reads (id, subject, predicate, object, metadata_json), metadata_json left UNPARSED exactly as
  // the raw read left it. Absent id -> null.
  function knowledgeNoteById(id) {
    return getDb().prepare('SELECT id, subject, predicate, object, metadata_json FROM knowledge WHERE id = ?').get(id) || null;
  }

  return { neverReturnedCount, neverReturnedIds, knowledgeNoteById };
}

module.exports = createMemoryReviewNoteReads;
