'use strict';

// No-loss prune for the conversation-storage rebuild (blocker 5).
//
// rebuildMemdaFromCtm used to hard-delete every brain projection row with origin='ctm' that the
// current run did not re-derive from CTM. That destroys rows whose content no
// CTM table holds and that the post-rebuild rollback copy cannot restore either: the brain
// is the only copy. A rebuild projects CTM; it is not an authority that may destroy content
// CTM does not hold. So a stale CTM-origin row is pruned ONLY when an equal-content row (same
// session_id + kind + text) survives the rebuild; every other stale row is PRESERVED in place
// (origin stays 'ctm', so a later native backfill cannot silently rewrite it) and counted.
//
// The shadow comparison (shadowCtmToMemda, and through it the background reconcile verify)
// uses the SAME content identity: a CTM-origin row whose content CTM no longer holds anywhere
// is a preserved row, never divergence -- otherwise every verify would request a reconcile that
// (correctly) keeps the row, forever. An extra row whose content CTM still holds under another
// key stays a real divergence.

const crypto = require('node:crypto');
const placement = require('./conversation-storage-v2-placement');

// The exact content identity of a projection row / CTM item: session + kind + text.
function projectionContentDigest(row) {
  return crypto.createHash('sha256')
    .update(String(row.session_id == null ? '' : row.session_id))
    .update('\u0000')
    .update(String(row.kind == null ? '' : row.kind))
    .update('\u0000')
    .update(String(row.text == null ? '' : row.text))
    .digest('hex');
}

// Every PLACED projectable CTM item's content digest, read in stable_key batches.
//
// Reconcile-converge: the set is deliberately the SAME set rebuildMemdaFromCtm projects
// (tools/conversation-storage-v2-placement.js owns that definition). A projectable CTM item with
// no placement row is one no rebuild can ever project, so its content must NOT appear here -- if it
// did, a leftover brain origin='ctm' row with that content would read as a real divergence on every
// verify, which no rebuild could ever fix (the exact non-convergence this fixes). It is classified a
// preserved row instead, and the rebuild's own prune leaves it in place (its survivor test is
// brain-content based).
function ctmProjectableContentDigests(ctmDb, { kindsSql, batchLimit = 500, cancelled = () => false } = {}) {
  const digests = new Set();
  for (const row of placement.placedProjectableRows(ctmDb, { kindsSql, batchLimit, cancelled })) {
    digests.add(projectionContentDigest(row));
  }
  return digests;
}

// The rebuild keeps its two working sets in REAL tables of the MEMDA brain, not `temp.` ones.
// One rebuild attempt is a sequence of separately-dispatched slices, each opening its own handles,
// so a temp table's contents are gone by the next slice; a keyset cursor into a persisted table is
// what makes the walk resumable. Both tables are created by the rebuild, cleared when a fresh
// attempt starts, and dropped the moment the attempt completes.
const REBUILD_DESIRED_TABLE = 'conversation_rebuild_desired_v2';
const REBUILD_SURVIVOR_DIGEST_TABLE = 'conversation_rebuild_survivor_digest_v2';

// One keyset page of the content digests of every brain projection row that is NOT a stale-prune
// candidate of this rebuild: rows the run wanted (REBUILD_DESIRED_TABLE), rows the brain owns
// natively, and rows with no origin mark. The keep/prune decision must never depend on batch order,
// so the whole survivor set is materialised BEFORE the first prune -- but in pages, with the digests
// persisted in REBUILD_SURVIVOR_DIGEST_TABLE, so no single slice walks the whole corpus.
//
// The predicate is exactly the whole-corpus query it replaces; `p.stable_key>?` only windows it.
// the SQL is built here, once, so the plan meta-test
// (packages/ctm/tests/conversation-storage-verify-cost.test.js) reads the exact statement
// this module prepares instead of asserting a drifted copy.
function survivorContentDigestPageSql() {
  return `SELECT p.stable_key AS stable_key,p.session_id AS session_id,p.kind AS kind,p.text AS text
      FROM conversation_projection_v2 p
      LEFT JOIN conversation_projection_origins_v2 o ON o.stable_key=p.stable_key
      LEFT JOIN ${REBUILD_DESIRED_TABLE} d ON d.stable_key=p.stable_key
     WHERE (d.stable_key IS NOT NULL OR o.stable_key IS NULL OR o.origin IS NOT 'ctm')
       AND p.stable_key>? ORDER BY p.stable_key LIMIT ?`;
}

function survivorContentDigestPage(memdaDb, { afterKey = '', limit = 500 } = {}) {
  return memdaDb.prepare(survivorContentDigestPageSql()).all(String(afterKey || ''), limit);
}

// every keyset-paged statement this module prepares, for the EXPLAIN QUERY PLAN
// meta-test.
function _keysetQueriesForTest() {
  return [
    {
      name: 'survivorContentDigestPage',
      sql: survivorContentDigestPageSql(),
      params: ['', 500],
      db: 'memda',
    },
  ];
}

// The subscriber-bootstrap twin of the survivor reader above: same content identity, but the
// "wanted" set is the bootstrap walk's own conversation_subscriber_desired_v2, and the rows the
// bootstrap itself is about to DELETE (path-B rows: no origins row and a *-jsonl:* session id)
// are NOT survivors. That exclusion is the load-bearing difference from the migration's version:
// counting a path-B row here would let the CTM-origin row with the same content be pruned a few
// statements before the path-B row is deleted -- both copies gone. The migration never deletes a
// path-B row, so there its copy really does survive and it stays in the set.
//
// A row with no origins row that is NOT path-B counts as a survivor (evidence: every current writer
// marks an origin -- native writes through conversation-projection-v2.js commitConversationProjectionBatchV2
// / adoptProjectionPositionsV2 mark 'memda', CTM writes through loops/brain-custom-writes.js
// _upsertCtmItems / the migration's markCtm mark 'ctm' -- so an unmarked non-path-B row is a legacy
// row the brain may be the only copy of). tests-integration/conversation-subscriber.test.js:281
// ("memda and unmarked non-jsonl rows survive bootstrap, prune and session-wide deletes") already
// fixes that contract.
function bootstrapSurvivorContentDigests(memdaDb) {
  const digests = new Set();
  for (const row of memdaDb.prepare(`SELECT p.session_id AS session_id,p.kind AS kind,p.text AS text
      FROM conversation_projection_v2 p
      LEFT JOIN conversation_projection_origins_v2 o ON o.stable_key=p.stable_key
      LEFT JOIN conversation_subscriber_desired_v2 d ON d.stable_key=p.stable_key
     WHERE d.stable_key IS NOT NULL
        OR (o.origin IS NOT 'ctm' AND NOT (o.stable_key IS NULL AND p.session_id GLOB '*-jsonl:*'))`).iterate()) {
    digests.add(projectionContentDigest(row));
  }
  return digests;
}

// The shadow's CTM-origin comparison with preserved rows set aside. `compare` is the migration's
// own comparator, and BOTH sides arrive as re-iterable SOURCES -- a zero-argument function
// returning a fresh paged generator -- because this pass reads each of them (the CTM side
// alone is large, and it is walked twice).
// The CTM content digests are read only when the plain comparison found an extra, so a healthy
// pair never pays for them.
function compareCtmOriginRows(ctmDb, {
  compare, ctmSource, originSource, kindsSql, batchLimit = 500, cancelled = () => false,
} = {}) {
  let comparison = compare(ctmSource(), originSource(), { allowMissing: true });
  let preservedCtmCount = 0;
  if (comparison.extra > 0 && !cancelled()) {
    const ctmDigests = ctmProjectableContentDigests(ctmDb, { kindsSql, batchLimit, cancelled });
    if (cancelled()) return { comparison, preservedCtmCount };
    const comparable = function* () {
      for (const row of originSource()) {
        if (ctmDigests.has(projectionContentDigest(row))) yield row;
        else preservedCtmCount += 1;
      }
    };
    comparison = compare(ctmSource(), comparable(), { allowMissing: true });
  }
  return { comparison, preservedCtmCount };
}

// The journal record of one rebuild, plus one stderr line so a boot that kept rows says so.
// `unplacedCtmCount` (reconcile-converge) is additive: the existing keys and their order are
// unchanged, so the checked-in `rebuild_memda rows={...}` prefix assertions still hold.
function rebuildJournalRecord(rebuilt = {}, { log = (line) => process.stderr.write(line) } = {}) {
  const record = {
    sourceCount: Number(rebuilt.sourceCount || 0),
    batches: Number(rebuilt.batches || 0),
    prunedCtmCount: Number(rebuilt.prunedCtmCount || 0),
    preservedCtmCount: Number(rebuilt.preservedCtmCount || 0),
    preservedNativeCount: Number(rebuilt.preservedNativeCount || 0),
    unplacedCtmCount: Number(rebuilt.comparison?.unplacedCtmCount || 0),
  };
  log(`[conversation-storage-migration] rebuild_memda rows=${JSON.stringify(record)}\n`);
  return record;
}

// The bootstrap's own completing-call record, shaped like rebuildJournalRecord's line above so a
// boot that kept rows says so on stderr exactly the way the migration does.
function bootstrapJournalRecord(counts = {}, { log = (line) => process.stderr.write(line) } = {}) {
  const record = {
    pruned: Number(counts.pruned || 0),
    kept: Number(counts.kept || 0),
    pathb_deleted: Number(counts.pathb_deleted || 0),
  };
  log(`[conversation-bootstrap] finish rows=${JSON.stringify(record)}\n`);
  return record;
}

module.exports = {
  REBUILD_DESIRED_TABLE,
  REBUILD_SURVIVOR_DIGEST_TABLE,
  bootstrapJournalRecord,
  bootstrapSurvivorContentDigests,
  compareCtmOriginRows,
  ctmProjectableContentDigests,
  _keysetQueriesForTest,
  projectionContentDigest,
  rebuildJournalRecord,
  survivorContentDigestPage,
};
